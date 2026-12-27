// «печатает…» under the bot's name in the owner's private chat: from the
// accepted message to the end of the turn. Fake clock, fake Telegram.

import { describe, expect, test } from 'bun:test'

import type { LivePhraseDeps } from '../../src/status/live-phrase.js'
import { createRateLimitedTelegramApi } from '../../src/safety/rate-limited-telegram-api.js'
import type { TelegramApi } from '../../src/channel/tools.js'
import { toActivityEvent, type ActivityStatusEvent } from '../../src/hooks/claude-events.js'
import type { ClaudeHookPayload } from '../../src/schemas.js'
import { GROUP, OWNER, flood, silentLog, toolEnd, toolStart } from './helpers/live-rig.js'
import { PhraseApi, makePhraseRig, prompt, stop } from './helpers/phrase-rig.js'
import { FakeClock } from './helpers/live-rig.js'

const TTL = 60_000

function rig(over: Partial<LivePhraseDeps> & { settings?: Record<string, unknown> } = {}) {
  const clock = new FakeClock()
  const pulses: number[] = []
  const net: { fail: Error | null } = { fail: null }
  const api = Object.assign(new PhraseApi(clock), {
    sendChatAction: async (chatId: string, action: string): Promise<void> => {
      expect([chatId, action]).toEqual([OWNER, 'typing'])
      pulses.push(clock.t)
      if (net.fail !== null) throw net.fail
    },
  })
  const { settings, ...deps } = over
  const { phrase } = makePhraseRig({
    settings: { ttl_ms: TTL, ...settings },
    telegramApi: api,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    ...deps,
  })
  /** How many pulses the next `ms` bring. */
  const during = async (ms: number): Promise<number> => {
    const n = pulses.length
    await clock.advance(ms)
    return pulses.length - n
  }
  return { clock, api, phrase, pulses, net, during }
}

const ofTurn = <T extends object>(event: T, turnId: string): T => ({ ...event, turnId })

describe('start', () => {
  test('at once with the accepted message, before any hook (a voice being transcribed), then every 4 s', async () => {
    const r = rig()
    r.phrase.onQuestion(OWNER, 1)
    expect(r.pulses).toHaveLength(1)
    expect(await r.during(12_000)).toBe(3)
  })

  test('nothing in another chat, for a turn nobody asked for, with the setting off or the phrase off', async () => {
    const r = rig()
    r.phrase.onQuestion(GROUP, 1)
    r.phrase.handleEvent(OWNER, prompt('t0'))
    r.phrase.handleEvent(OWNER, ofTurn(toolStart('Bash'), 't0'))
    expect(await r.during(20_000)).toBe(0)
    for (const settings of [{ typing: false }, { enabled: false }]) {
      const off = rig({ settings })
      off.phrase.onQuestion(OWNER, 1)
      expect(await off.during(20_000)).toBe(0)
    }
  })
})

describe('stop', () => {
  const working = async (): Promise<ReturnType<typeof rig>> => {
    const r = rig()
    r.phrase.onQuestion(OWNER, 1)
    r.phrase.handleEvent(OWNER, prompt('t1'))
    expect(await r.during(8000)).toBe(2)
    return r
  }

  test('the final answer: nothing between its delivery and the end of the turn, nor after', async () => {
    const r = await working()
    r.phrase.handleEvent(OWNER, ofTurn(toolStart('mcp__dashi-channel__reply', {}, { toolUseId: 'a' }), 't1'))
    r.phrase.answer(OWNER)()
    r.phrase.handleEvent(OWNER, ofTurn(toolEnd('mcp__dashi-channel__reply', 'a'), 't1'))
    r.phrase.handleDisplayText(OWNER, { turnId: 't1' })
    expect(await r.during(10_000)).toBe(0)
    r.phrase.handleEvent(OWNER, stop('t1'))
    expect(await r.during(20_000)).toBe(0)
  })

  test('an answer in the middle of the turn: the next tool call brings it back', async () => {
    const r = await working()
    r.phrase.answer(OWNER)()
    expect(await r.during(10_000)).toBe(0)
    r.phrase.handleEvent(OWNER, ofTurn(toolStart('Bash'), 't1'))
    expect(await r.during(8000)).toBe(2)
    r.phrase.handleEvent(OWNER, stop('t1'))
    expect(await r.during(20_000)).toBe(0)
  })

  test('/stop, an error, the end of the turn without an answer, a message that did not get through', async () => {
    for (const end of ['stop', 'error'] as const) {
      const r = await working()
      r.phrase.finish(OWNER, end)
      // A late event of the interrupted turn changes nothing.
      r.phrase.handleEvent(OWNER, ofTurn(toolStart('Bash'), 't1'))
      expect(await r.during(20_000)).toBe(0)
    }
    const ended = await working()
    ended.phrase.handleEvent(OWNER, stop('t1'))
    expect(await ended.during(20_000)).toBe(0)
    const lost = rig()
    lost.phrase.onQuestion(OWNER, 1)
    lost.phrase.onQuestionLost(OWNER, [1])
    expect(await lost.during(20_000)).toBe(0)
  })

  test('the session ended or was started again', async () => {
    const dead = await working()
    dead.phrase.handleEvent(OWNER, { kind: 'session_stop', chatId: OWNER })
    expect(await dead.during(20_000)).toBe(0)
    const again = await working()
    again.phrase.handleEvent(OWNER, { kind: 'session_start', chatId: OWNER })
    expect(await again.during(20_000)).toBe(0)
  })

  // The hooks as the webhook maps them: an end of the session is not an end of a turn.
  const hook = (session_id: string, rest: Record<string, unknown>): ActivityStatusEvent =>
    toActivityEvent({ chatId: OWNER, session_id, transcript_path: '/t', cwd: '/', ...rest } as unknown as ClaudeHookPayload)
  const bash = { tool_name: 'Bash', tool_use_id: 'u1', tool_input: {} }

  test('the session ends while a message waits for its turn', async () => {
    const r = rig()
    r.phrase.handleEvent(OWNER, hook('s1', { hook_event_name: 'SessionStart' }))
    r.phrase.onQuestion(OWNER, 1)
    r.phrase.handleEvent(OWNER, hook('s1', { hook_event_name: 'SessionEnd' }))
    expect(await r.during(20_000)).toBe(0)
    expect(r.api.visible()).toEqual([])
  })

  test('a late hook of the old session after SessionStart of a new one brings nothing back', async () => {
    for (const ended of [true, false]) {
      const r = rig()
      r.phrase.onQuestion(OWNER, 1)
      r.phrase.handleEvent(OWNER, hook('s1', { hook_event_name: 'UserPromptSubmit' }))
      if (ended) r.phrase.handleEvent(OWNER, hook('s1', { hook_event_name: 'SessionEnd' }))
      r.phrase.handleEvent(OWNER, hook('s2', { hook_event_name: 'SessionStart' }))
      r.phrase.handleEvent(OWNER, hook('s1', { hook_event_name: 'PostToolUse', ...bash }))
      r.phrase.handleDisplayText(OWNER, { sessionId: 's1' })
      expect(await r.during(20_000)).toBe(0)
      // The new session works as ever, a late end of the old one means nothing.
      r.phrase.onQuestion(OWNER, 2)
      r.phrase.handleEvent(OWNER, hook('s2', { hook_event_name: 'UserPromptSubmit' }))
      r.phrase.handleEvent(OWNER, hook('s1', { hook_event_name: 'SessionEnd' }))
      expect(await r.during(8000)).toBe(2)
    }
  })

  test('the same session compacted in the middle of a turn goes on', async () => {
    const r = rig()
    r.phrase.onQuestion(OWNER, 1)
    r.phrase.handleEvent(OWNER, hook('s1', { hook_event_name: 'UserPromptSubmit' }))
    r.phrase.handleEvent(OWNER, hook('s1', { hook_event_name: 'SessionStart', source: 'compact' }))
    r.phrase.handleEvent(OWNER, hook('s1', { hook_event_name: 'PreToolUse', ...bash }))
    expect(await r.during(8000)).toBe(2)
  })

  test('shutdown', async () => {
    const r = await working()
    const stopped = r.phrase.stop()
    await r.clock.advance(5000)
    await stopped
    r.phrase.onQuestion(OWNER, 2)
    expect(await r.during(20_000)).toBe(0)
  })

  test('a message that came during the turn keeps it through the end of that turn', async () => {
    const r = await working()
    r.phrase.onQuestion(OWNER, 2)
    r.phrase.handleEvent(OWNER, stop('t1'))
    expect(await r.during(8000)).toBe(2)
  })
})

test('a hung turn: over after ttl_ms without an event; events push the bound away', async () => {
  const r = rig()
  r.phrase.onQuestion(OWNER, 1)
  r.phrase.handleEvent(OWNER, prompt('t1'))
  await r.during(TTL - 8000)
  r.phrase.handleEvent(OWNER, ofTurn(toolStart('Bash', {}, { toolUseId: 'b' }), 't1'))
  expect(await r.during(TTL - 8000)).toBeGreaterThan(10)
  await r.during(8000)
  expect(await r.during(10 * TTL)).toBe(0)
  // The long command ended after all: the work goes on.
  r.phrase.handleEvent(OWNER, ofTurn(toolEnd('Bash', 'b'), 't1'))
  expect(await r.during(4000)).toBeGreaterThan(0)
})

test('quiet while the session waits for the person, back after the answer', async () => {
  let waits = false
  const r = rig({ waitsForPerson: () => waits })
  r.phrase.onQuestion(OWNER, 1)
  r.phrase.handleEvent(OWNER, prompt('t1'))
  waits = true
  expect(await r.during(20_000)).toBe(0)
  waits = false
  expect(await r.during(8000)).toBe(2)
})

describe('Telegram refuses', () => {
  test('a failed action raises nothing and the phrase goes on', async () => {
    const r = rig()
    r.net.fail = new Error('network down')
    r.phrase.onQuestion(OWNER, 1)
    expect(await r.during(8000)).toBe(2)
    expect(r.api.visible()).toEqual(['Думаю'])
  })

  test('after a 429 it is silent for its retry_after', async () => {
    const r = rig()
    r.net.fail = flood(30)
    r.phrase.onQuestion(OWNER, 1)
    await r.during(0)
    r.net.fail = null
    expect(await r.during(29_000)).toBe(0)
    expect(await r.during(8000)).toBeGreaterThan(0)
  })

  test('its 429 costs a reply nothing: no wait and every attempt', async () => {
    const tries: string[] = []
    let refuse = 1
    const raw = {
      sendChatAction: async () => {
        throw flood(20)
      },
      sendMessage: async () => {
        tries.push('send')
        if (refuse-- > 0) throw flood(1)
        return { message_id: 1 }
      },
    } as unknown as TelegramApi
    const clock = { t: 1_000_000 }
    const api = createRateLimitedTelegramApi(raw, silentLog, {
      now: () => clock.t,
      sleep: async (ms: number) => {
        clock.t += ms
      },
    })
    await expect(api.sendChatAction(OWNER, 'typing')).rejects.toThrow()
    const at = clock.t
    await api.sendMessage(OWNER, 'ответ', {})
    // One 429 of the reply's own, repeated as ever: the reply is delivered.
    expect(tries).toEqual(['send', 'send'])
    expect(clock.t - at).toBeLessThan(5000)
  })

  test('skipped while a reply is on its way and until the budget of the chat is full again', async () => {
    const clock = { t: 1_000_000 }
    let actions = 0
    let deliver = (): void => {}
    const raw = {
      sendChatAction: async () => {
        actions++
      },
      sendMessage: () =>
        new Promise((resolve) => {
          deliver = () => resolve({ message_id: 1 })
        }),
    } as unknown as TelegramApi
    const api = createRateLimitedTelegramApi(raw, silentLog, { now: () => clock.t })
    const reply = api.sendMessage(OWNER, 'ответ', {})
    await Bun.sleep(1)
    await expect(api.sendChatAction(OWNER, 'typing')).rejects.toThrow('replies come first')
    deliver()
    await reply
    await expect(api.sendChatAction(OWNER, 'typing')).rejects.toThrow('replies come first')
    clock.t += 4000
    await api.sendChatAction(OWNER, 'typing')
    expect(actions).toBe(1)
  })
})
