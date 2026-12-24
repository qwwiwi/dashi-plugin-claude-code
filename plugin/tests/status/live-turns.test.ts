// Live message: events of another turn, duplicates, an endless step (review
// 4bfc, N1) and bounds, cleanup, recovery (N2).

import { describe, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'

import type { ActivityStatusEvent } from '../../src/hooks/claude-events.js'
import { INTERRUPTED_TEXT } from '../../src/status/live-renderer.js'
import {
  OWNER,
  bash,
  flood,
  flushMicrotasks,
  makeRig,
  messageGone,
  toolEnd,
  type Rig,
} from './helpers/live-rig.js'

const MINUTE = 60_000

function inTurn(event: ActivityStatusEvent, turnId: string): ActivityStatusEvent {
  return { ...event, turnId } as ActivityStatusEvent
}

function prompt(turnId: string): ActivityStatusEvent {
  return { kind: 'reasoning', chatId: OWNER, turnId }
}

function stop(turnId: string): ActivityStatusEvent {
  return { kind: 'session_stop', chatId: OWNER, turnId }
}

function step(rig: Rig, description: string, turnId: string, id: string): void {
  rig.live.handleEvent(OWNER, inTurn(bash(description, id), turnId))
  rig.live.handleEvent(OWNER, inTurn(toolEnd('Bash', id), turnId))
}

function openRecords(rig: Rig): unknown[] {
  return (JSON.parse(readFileSync(rig.stateFile, 'utf8')) as { open: unknown[] }).open
}

function lastText(rig: Rig): string {
  const texts = rig.api.texts().filter((t) => t.length > 0)
  return texts[texts.length - 1] ?? ''
}

// A local refusal of the rate-limited layer: a reply waits, nothing reached Telegram.
function busy(): Error {
  const err = new Error('Too Many Requests: skipped locally') as Error & {
    error_code: number
    parameters: { retry_after: number }
    progress_busy: true
  }
  err.error_code = 429
  err.parameters = { retry_after: 1 }
  err.progress_busy = true
  return err
}

describe('events of another turn (N1)', () => {
  test('a repeated start of the same tool call counts once', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    rig.live.handleEvent(OWNER, bash('Проверить состояние сервера', 'toolu_a'))
    rig.live.handleEvent(OWNER, bash('Проверить состояние сервера', 'toolu_a'))
    rig.live.handleEvent(OWNER, toolEnd('Bash', 'toolu_a'))
    rig.live.handleEvent(OWNER, toolEnd('Bash', 'toolu_a'))
    rig.live.handleEvent(OWNER, bash('Проверить состояние сервера', 'toolu_a'))
    await rig.clock.advance(10_000)
    expect(lastText(rig)).toContain('1 шаг')
    expect(lastText(rig)).not.toContain('(2)')
    // The duplicate start after the end did not reopen the step.
    expect(lastText(rig)).not.toContain('▸')
  })

  test('a repeated reply call closes the segment once', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    step(rig, 'Первый шаг', 'A', 'a1')
    step(rig, 'Второй шаг', 'A', 'a2')
    step(rig, 'Третий шаг', 'A', 'a3')
    const reply: ActivityStatusEvent = {
      kind: 'tool_start',
      toolName: 'mcp__dashi-channel__reply',
      toolInput: { chat_id: OWNER, text: 'Готово.' },
      toolUseId: 'reply_1',
      chatId: OWNER,
    }
    rig.live.handleEvent(OWNER, inTurn(reply, 'A'))
    step(rig, 'Четвёртый шаг', 'A', 'a4')
    // The same reply event again must not close the new segment.
    rig.live.handleEvent(OWNER, inTurn(reply, 'A'))
    step(rig, 'Пятый шаг', 'A', 'a5')
    await rig.clock.advance(30_000)
    expect(lastText(rig)).toContain('Четвёртый шаг')
    expect(lastText(rig)).toContain('Пятый шаг')
  })

  test('a late Stop of an older turn changes nothing', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    rig.live.handleEvent(OWNER, prompt('A'))
    step(rig, 'Первый шаг', 'A', 'a1')
    rig.live.handleEvent(OWNER, stop('A'))
    await rig.clock.advance(10_000)

    rig.live.onOwnerMessage(OWNER)
    rig.live.handleEvent(OWNER, prompt('B'))
    step(rig, 'Шаг новой работы', 'B', 'b1')
    await rig.clock.advance(10_000)
    const before = rig.api.calls.length

    rig.live.handleEvent(OWNER, stop('A'))
    await rig.clock.advance(10_000)
    // Nothing folded, nothing deleted.
    expect(rig.api.calls).toHaveLength(before)
    step(rig, 'Ещё один шаг', 'B', 'b2')
    await rig.clock.advance(10_000)
    expect(lastText(rig)).toContain('Шаг новой работы')
    expect(lastText(rig)).toContain('Ещё один шаг')
  })

  test('a Stop of an older turn that is first seen late changes nothing either', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    rig.live.handleEvent(OWNER, prompt('A'))
    step(rig, 'Первый шаг', 'A', 'a1')
    await rig.clock.advance(10_000)
    rig.live.onOwnerMessage(OWNER)
    rig.live.handleEvent(OWNER, prompt('B'))
    step(rig, 'Шаг новой работы', 'B', 'b1')
    await rig.clock.advance(10_000)
    rig.live.handleEvent(OWNER, stop('A'))
    step(rig, 'Ещё один шаг', 'B', 'b2')
    await rig.clock.advance(10_000)
    expect(lastText(rig)).toContain('Ещё один шаг')
  })

  test('late events of a finished turn make no step', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    rig.live.handleEvent(OWNER, prompt('A'))
    step(rig, 'Первый шаг', 'A', 'a1')
    rig.live.handleEvent(OWNER, stop('A'))
    await rig.clock.advance(10_000)
    rig.live.onOwnerMessage(OWNER)
    const before = rig.api.calls.length
    // A feeder of the finished turn arrives after the new owner message.
    rig.live.handleEvent(OWNER, inTurn(bash('Опоздавший шаг', 'a2'), 'A'))
    await rig.clock.advance(10_000)
    expect(rig.api.calls).toHaveLength(before)
  })

  test('a turn nobody asked for after a missing Stop shows nothing', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    rig.live.handleEvent(OWNER, prompt('A'))
    step(rig, 'Первый шаг', 'A', 'a1')
    await rig.clock.advance(40_000)
    // Turn A was interrupted: no Stop. A scheduled turn starts.
    rig.live.handleEvent(OWNER, prompt('C'))
    await rig.clock.advance(10_000)
    const afterFold = rig.api.calls.length
    expect(rig.api.methods()).toContain('editRichMessage')
    step(rig, 'Работа по расписанию', 'C', 'c1')
    await rig.clock.advance(MINUTE)
    expect(rig.api.calls).toHaveLength(afterFold)
  })

  test('an owner message that arrives while a turn runs arms the next turn', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    rig.live.handleEvent(OWNER, prompt('A'))
    await rig.clock.advance(5_000)
    rig.live.onOwnerMessage(OWNER)
    rig.live.handleEvent(OWNER, stop('A'))
    rig.live.handleEvent(OWNER, prompt('B'))
    step(rig, 'Шаг по новому сообщению', 'B', 'b1')
    await rig.clock.advance(10_000)
    expect(lastText(rig)).toContain('Шаг по новому сообщению')
  })

  test('a prompt whose id differs from the id of its tool calls does not hide the steps', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    // The prompt event names one id, the tool events of the same turn another.
    rig.live.handleEvent(OWNER, prompt('P'))
    step(rig, 'Шаг по сообщению владельца', 'T', 't1')
    await rig.clock.advance(10_000)
    expect(lastText(rig)).toContain('Шаг по сообщению владельца')
  })

  test('a helper event of a turn nobody knows does not replace the running turn', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    rig.live.handleEvent(OWNER, prompt('B'))
    step(rig, 'Первый шаг', 'B', 'b1')
    // A background helper started many turns ago is still working.
    rig.live.handleEvent(OWNER, {
      ...(inTurn(bash('Чужой шаг', 'old1'), 'OLD') as Extract<ActivityStatusEvent, { kind: 'tool_start' }>),
      subagent: true,
    })
    step(rig, 'Второй шаг', 'B', 'b2')
    await rig.clock.advance(10_000)
    expect(lastText(rig)).toContain('Первый шаг')
    expect(lastText(rig)).toContain('Второй шаг')
  })

  test('an event without a turn id does not use up the owner message that waits for the next turn', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    rig.live.handleEvent(OWNER, prompt('A'))
    await rig.clock.advance(5_000)
    rig.live.onOwnerMessage(OWNER)
    rig.live.handleCompact(OWNER)
    await rig.clock.advance(1_000)
    rig.live.handleEvent(OWNER, stop('A'))
    await rig.clock.advance(10_000)
    rig.live.handleEvent(OWNER, prompt('B'))
    step(rig, 'Шаг по новому сообщению', 'B', 'b1')
    await rig.clock.advance(10_000)
    expect(lastText(rig)).toContain('Шаг по новому сообщению')
  })

  test('a Stop of a turn that began before the plugin was watching keeps the owner message', async () => {
    const rig = makeRig()
    // The plugin restarted in the middle of turn P0; the owner writes.
    rig.live.onOwnerMessage(OWNER)
    rig.live.handleEvent(OWNER, stop('P0'))
    rig.live.handleEvent(OWNER, prompt('P1'))
    step(rig, 'Шаг по сообщению владельца', 'P1', 'p1')
    await rig.clock.advance(10_000)
    expect(lastText(rig)).toContain('Шаг по сообщению владельца')
  })

  test('the end of the session forgets the running turn: the next turn inherits nothing', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    rig.live.handleEvent(OWNER, prompt('A'))
    // SessionEnd: a stop without a turn id.
    rig.live.handleEvent(OWNER, { kind: 'session_stop', chatId: OWNER })
    rig.live.handleEvent(OWNER, prompt('C'))
    step(rig, 'Работа по расписанию', 'C', 'c1')
    await rig.clock.advance(MINUTE)
    expect(rig.api.calls).toHaveLength(0)
  })

  test('a step without an end is closed after 15 minutes without any event, and the message folds', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    rig.live.handleEvent(OWNER, bash('Долгая сборка', 'toolu_long'))
    await rig.clock.advance(14 * MINUTE)
    expect(rig.api.methods()).toEqual(['sendMessage'])
    expect(openRecords(rig)).toHaveLength(1)

    await rig.clock.advance(MINUTE + 10_000)
    expect(rig.api.methods()).toEqual(['sendMessage', 'editRichMessage'])
    expect(lastText(rig)).toContain('Ход работы: 1 шаг, 15 мин')
    expect(openRecords(rig)).toEqual([])
    // No timer is left behind.
    expect(rig.clock.pendingTimers()).toBe(0)
  })

  test('an event restarts the 15 minutes', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    rig.live.handleEvent(OWNER, bash('Долгая сборка', 'toolu_long'))
    await rig.clock.advance(10 * MINUTE)
    rig.live.handleEvent(OWNER, bash('Проверка после сборки', 'toolu_next'))
    await rig.clock.advance(10 * MINUTE)
    expect(rig.api.methods()).not.toContain('editRichMessage')
  })
})

describe('bounds, cleanup and recovery (N2)', () => {
  test('a turn of 500 steps keeps the last 50 and counts the earlier ones', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    for (let i = 0; i < 500; i++) {
      // Two labels in turn, so no two neighbours merge into one line.
      step(rig, i % 2 === 0 ? 'Чётный шаг' : 'Нечётный шаг', 'A', `t${i}`)
    }
    rig.live.handleEvent(OWNER, stop('A'))
    await rig.clock.advance(MINUTE)
    const folded = rig.api.calls.filter((c) => c.method === 'editRichMessage').pop()
    const text = folded !== undefined && 'text' in folded ? folded.text : ''
    expect(text).toContain('Ход работы: 500 шагов')
    expect(text).toContain('… раньше: 450 шагов')
    expect(text.split('\n').filter((line) => line.startsWith('- '))).toHaveLength(50)
  })

  test('folding is paced like edits: at least 6 seconds after the previous call', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    step(rig, 'Первый шаг', 'A', 'a1')
    step(rig, 'Второй шаг', 'A', 'a2')
    step(rig, 'Третий шаг', 'A', 'a3')
    await flushMicrotasks()
    rig.live.handleEvent(OWNER, stop('A'))
    await rig.clock.advance(5_999)
    expect(rig.api.methods()).toEqual(['sendMessage'])
    await rig.clock.advance(1)
    expect(rig.api.methods()).toEqual(['sendMessage', 'editRichMessage'])
    expect(rig.api.calls[1]!.at - rig.api.calls[0]!.at).toBe(6_000)
  })

  test('a fold that Telegram did not confirm keeps the record, and the next start folds the message', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    step(rig, 'Первый шаг', 'A', 'a1')
    step(rig, 'Второй шаг', 'A', 'a2')
    step(rig, 'Третий шаг', 'A', 'a3')
    await rig.clock.advance(7_000)
    rig.api.fail.editRichMessage = [flood(10), flood(10)]
    rig.live.handleEvent(OWNER, stop('A'))
    await rig.clock.advance(10 * MINUTE)
    // Both attempts failed: the message still says «работаю», so it stays recoverable.
    expect(rig.api.calls.filter((c) => c.method === 'editRichMessage')).toHaveLength(2)
    expect(openRecords(rig)).toHaveLength(1)

    const next = makeRig({ stateFile: rig.stateFile })
    await next.live.recoverOrphans()
    await flushMicrotasks()
    expect(next.api.texts()).toEqual([INTERRUPTED_TEXT])
    expect(openRecords(next)).toEqual([])
  })

  test('the next owner message gives a fold that was given up one more attempt', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    step(rig, 'Первый шаг', 'A', 'a1')
    step(rig, 'Второй шаг', 'A', 'a2')
    step(rig, 'Третий шаг', 'A', 'a3')
    await rig.clock.advance(7_000)
    rig.api.fail.editRichMessage = [flood(10), flood(10)]
    rig.live.handleEvent(OWNER, stop('A'))
    await rig.clock.advance(10 * MINUTE)
    rig.live.onOwnerMessage(OWNER)
    await rig.clock.advance(MINUTE)
    expect(rig.api.calls.filter((c) => c.method === 'editRichMessage')).toHaveLength(3)
    expect(openRecords(rig)).toEqual([])
  })

  test('recovery drops a record only on a confirmation or when the message does not exist', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    rig.live.handleEvent(OWNER, bash('Первый шаг'))
    await flushMicrotasks()

    const failed = makeRig({ stateFile: rig.stateFile })
    failed.api.fail.editMessageText = [new Error('socket hang up')]
    await failed.live.recoverOrphans()
    await flushMicrotasks()
    expect(openRecords(failed)).toHaveLength(1)

    const gone = makeRig({ stateFile: rig.stateFile })
    gone.api.fail.editMessageText = [messageGone()]
    await gone.live.recoverOrphans()
    await flushMicrotasks()
    expect(openRecords(gone)).toEqual([])
  })

  test('a chat that refuses the bot gets no more calls for the segment, and the record stays', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    rig.live.handleEvent(OWNER, bash('Первый шаг', 'f1'))
    await rig.clock.advance(7_000)
    const forbidden = new Error('Forbidden: bot was blocked by the user') as Error & {
      error_code: number
      description: string
    }
    forbidden.error_code = 403
    forbidden.description = 'Forbidden: bot was blocked by the user'
    rig.api.fail.editMessageText = [forbidden]
    rig.live.handleEvent(OWNER, toolEnd('Bash', 'f1'))
    await rig.clock.advance(7_000)
    const before = rig.api.calls.length
    rig.live.handleEvent(OWNER, bash('Второй шаг', 'f2'))
    rig.live.handleEvent(OWNER, bash('Третий шаг', 'f3'))
    await rig.clock.advance(MINUTE)
    expect(rig.api.calls).toHaveLength(before)
    // Telegram did not say the message is gone: it stays recoverable.
    expect(openRecords(rig)).toHaveLength(1)
  })

  test('recovery refused locally because replies come first keeps trying', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    rig.live.handleEvent(OWNER, bash('Первый шаг'))
    await flushMicrotasks()

    const next = makeRig({ stateFile: rig.stateFile })
    next.api.fail.editMessageText = [busy(), busy(), busy(), busy(), busy()]
    await next.live.recoverOrphans()
    await next.clock.advance(MINUTE)
    expect(next.api.calls).toHaveLength(6)
    expect(openRecords(next)).toEqual([])
  })

  test('recovery of several messages is paced like edits', async () => {
    const seed = makeRig()
    writeFileSync(
      seed.stateFile,
      JSON.stringify({
        version: 1,
        switched_off: false,
        open: [
          { chat_id: OWNER, message_id: 11, started_at: 1 },
          { chat_id: OWNER, message_id: 12, started_at: 2 },
          { chat_id: OWNER, message_id: 13, started_at: 3 },
        ],
      }),
    )
    const rig = makeRig({ stateFile: seed.stateFile })
    await rig.live.recoverOrphans()
    await flushMicrotasks()
    expect(rig.api.calls).toHaveLength(1)
    await rig.clock.advance(MINUTE)
    expect(rig.api.calls).toHaveLength(3)
    expect(rig.api.calls[1]!.at - rig.api.calls[0]!.at).toBeGreaterThanOrEqual(6_000)
    expect(rig.api.calls[2]!.at - rig.api.calls[1]!.at).toBeGreaterThanOrEqual(6_000)
    expect(openRecords(rig)).toEqual([])
  })

  test('with the feature off nothing is recovered and the file is left alone', async () => {
    const seed = makeRig()
    const content = JSON.stringify({
      version: 1,
      switched_off: false,
      open: [{ chat_id: OWNER, message_id: 11, started_at: 1 }],
    })
    writeFileSync(seed.stateFile, content)
    const rig = makeRig({ stateFile: seed.stateFile, live: { enabled: false } })
    await rig.live.recoverOrphans()
    await rig.clock.advance(MINUTE)
    expect(rig.api.calls).toHaveLength(0)
    expect(readFileSync(seed.stateFile, 'utf8')).toBe(content)
    expect(rig.clock.pendingTimers()).toBe(0)
  })
})

describe('replies come first: a local refusal is not a call', () => {
  test('every call is marked as progress', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    step(rig, 'Первый шаг', 'A', 'a1')
    await rig.clock.advance(7_000)
    step(rig, 'Второй шаг', 'A', 'a2')
    step(rig, 'Третий шаг', 'A', 'a3')
    await rig.clock.advance(7_000)
    rig.live.handleEvent(OWNER, stop('A'))
    await rig.clock.advance(MINUTE)
    expect(new Set(rig.api.methods())).toEqual(new Set(['sendMessage', 'editMessageText', 'editRichMessage']))
    for (const call of rig.api.calls) {
      expect(call.opts).toMatchObject({ background: true, progress: true })
    }
  })

  test('a refused first send is tried again a little later, without a new event', async () => {
    const rig = makeRig()
    rig.api.fail.sendMessage = [busy(), busy()]
    rig.live.onOwnerMessage(OWNER)
    rig.live.handleEvent(OWNER, bash('Проверить состояние сервера'))
    await rig.clock.advance(5_000)
    expect(rig.api.methods()).toEqual(['sendMessage', 'sendMessage', 'sendMessage'])
    expect(rig.api.calls[2]!.at - rig.api.calls[0]!.at).toBe(2_000)
    expect(openRecords(rig)).toHaveLength(1)
  })

  test('a refused fold is tried again and the record is dropped only after it went through', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    step(rig, 'Первый шаг', 'A', 'a1')
    step(rig, 'Второй шаг', 'A', 'a2')
    step(rig, 'Третий шаг', 'A', 'a3')
    await rig.clock.advance(7_000)
    rig.api.fail.editRichMessage = [busy(), busy(), busy()]
    rig.live.handleEvent(OWNER, stop('A'))
    await rig.clock.advance(2_500)
    expect(openRecords(rig)).toHaveLength(1)
    await rig.clock.advance(MINUTE)
    expect(rig.api.calls.filter((c) => c.method === 'editRichMessage')).toHaveLength(4)
    expect(openRecords(rig)).toEqual([])
  })

  test('refusals do not use up the edit budget', async () => {
    const rig = makeRig()
    rig.api.fail.sendMessage = Array.from({ length: 10 }, () => busy())
    rig.live.onOwnerMessage(OWNER)
    rig.live.handleEvent(OWNER, bash('Проверить состояние сервера'))
    await rig.clock.advance(15_000)
    // Ten refusals in ten seconds, then the send: the cap of 6 a minute did not stop it.
    expect(rig.api.calls).toHaveLength(11)
  })
})

describe('review ctl13: the last notes', () => {
  // N1.
  test('an event without a turn id later than 15 minutes after the owner message opens nothing', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    await rig.clock.advance(16 * MINUTE)
    rig.live.handleEvent(OWNER, bash('Проверить состояние сервера', 'late_1'))
    rig.live.handleEvent(OWNER, toolEnd('Bash', 'late_1'))
    await rig.clock.advance(30_000)
    expect(rig.api.calls).toHaveLength(0)
    // The stale mark is gone: later events of that unknown work stay silent too.
    rig.live.handleEvent(OWNER, bash('Проверить состояние сервера', 'late_2'))
    await rig.clock.advance(30_000)
    expect(rig.api.calls).toHaveLength(0)
  })

  test('an event without a turn id inside the 15 minutes still opens the message', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    await rig.clock.advance(14 * MINUTE)
    rig.live.handleEvent(OWNER, bash('Проверить состояние сервера', 'in_time'))
    await rig.clock.advance(10_000)
    expect(rig.api.methods()).toEqual(['sendMessage'])
  })

  // N2.
  test('the HTML form of a fold waits for its turn like any other call', async () => {
    const rig = makeRig()
    rig.api.richFallback = true
    rig.live.onOwnerMessage(OWNER)
    step(rig, 'Первый шаг', 'A', 'a1')
    step(rig, 'Второй шаг', 'A', 'a2')
    step(rig, 'Третий шаг', 'A', 'a3')
    await flushMicrotasks()
    rig.live.handleEvent(OWNER, stop('A'))
    await rig.clock.advance(60_000)
    expect(rig.api.methods()).toEqual(['sendMessage', 'editRichMessage', 'editMessageText'])
    const at = rig.api.calls.map((c) => c.at)
    expect(at[1]! - at[0]!).toBeGreaterThanOrEqual(6_000)
    expect(at[2]! - at[1]!).toBeGreaterThanOrEqual(6_000)
    expect(lastText(rig)).toContain('Ход работы')
    expect(openRecords(rig)).toHaveLength(0)
  })

  test('the HTML form of a fold stays inside the per-minute cap', async () => {
    const rig = makeRig()
    rig.api.richFallback = true
    rig.live.onOwnerMessage(OWNER)
    // Five calls in 24 seconds: the first send and four edits.
    for (let i = 0; i < 5; i++) {
      rig.live.handleEvent(OWNER, inTurn(bash(`Шаг номер ${['один', 'два', 'три', 'четыре', 'пять'][i]}`, `c${i}`), 'A'))
      await rig.clock.advance(6_000)
    }
    expect(rig.api.calls).toHaveLength(5)
    expect(rig.api.calls[4]!.at - rig.api.calls[0]!.at).toBe(24_000)
    rig.live.handleEvent(OWNER, stop('A'))
    await rig.clock.advance(3 * MINUTE)
    const at = rig.api.calls.map((c) => c.at)
    expect(rig.api.methods().slice(5)).toEqual(['editRichMessage', 'editMessageText'])
    // Never more than six calls in any minute.
    for (let i = 6; i < at.length; i++) expect(at[i]! - at[i - 6]!).toBeGreaterThanOrEqual(MINUTE)
  })
})
