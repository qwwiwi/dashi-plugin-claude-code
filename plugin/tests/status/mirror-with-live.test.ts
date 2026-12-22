// The terminal mirror and the live message in the same private chat
// (`live_progress.with_mirror`). Real LiveProgress and TmuxMirror over the
// real Telegram wrappers (reliable → safe → rate-limited) on one fake clock.
// No network, no tmux.

import { describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import type { TelegramApi } from '../../src/channel/tools.js'
import type { MultichatPolicy } from '../../src/chats/policy-loader.js'
import { handleOobCommand, parseOobCommand, type OobContext } from '../../src/commands/oob.js'
import { createRateLimitedTelegramApi } from '../../src/safety/rate-limited-telegram-api.js'
import { createReliableTelegramApi } from '../../src/safety/reliable-telegram-api.js'
import { createRichLatch } from '../../src/safety/rich-latch.js'
import { createSafeTelegramApi } from '../../src/safety/safe-telegram-api.js'
import { ContextHud } from '../../src/status/context-hud.js'
import { LiveProgress, mirrorOptionsForLive, selectMirrorChat, startMirrorUnlessLive } from '../../src/status/live-progress.js'
import { TmuxMirror } from '../../src/status/tmux-mirror.js'
import { FakeClock, OWNER, bash, flood, liveConfig, silentLog, toolEnd } from './helpers/live-rig.js'

interface Wire {
  method: 'sendMessage' | 'editMessageText' | 'editRichMessage' | 'deleteMessage'
  id: number
  text: string
  surface: 'mirror' | 'live' | 'reply'
  at: number
}

interface RigOptions {
  withMirror?: boolean
  stateFile?: string
  chatId?: string
  policy?: MultichatPolicy | null
  log?: typeof silentLog
}

function makeRig(opts: RigOptions = {}) {
  const clock = new FakeClock()
  const wire: Wire[] = []
  const surfaceById = new Map<number, Wire['surface']>()
  // One-shot failures by surface and method.
  const failures: Array<{ surface: Wire['surface']; method: Wire['method']; err: Error }> = []
  const holds: Array<{ surface: Wire['surface']; method: Wire['method']; until: Promise<void> }> = []
  let nextId = 100
  const chatId = opts.chatId ?? OWNER
  const unused = (): never => {
    throw new Error('not used in this test')
  }
  const record = async (method: Wire['method'], surface: Wire['surface'], id: number, text: string): Promise<void> => {
    wire.push({ method, surface, id, text, at: clock.t })
    const hold = holds.findIndex((h) => h.surface === surface && h.method === method)
    if (hold >= 0) await holds.splice(hold, 1)[0]!.until
    const i = failures.findIndex((f) => f.surface === surface && f.method === method)
    if (i >= 0) throw failures.splice(i, 1)[0]!.err
  }
  const surfaceOf = (id: number): Wire['surface'] => surfaceById.get(id) ?? 'reply'
  const raw: TelegramApi = {
    async sendMessage(_chat, text) {
      const surface = text.includes('<pre>') ? 'mirror' : text.startsWith('reply') ? 'reply' : 'live'
      const id = nextId++
      surfaceById.set(id, surface)
      await record('sendMessage', surface, id, text)
      return { message_id: id }
    },
    async editMessageText(_chat, id, text) {
      await record('editMessageText', surfaceOf(id), id, text)
    },
    async editRichMessage(_chat, id, text) {
      await record('editRichMessage', surfaceOf(id), id, text)
      return { ok: true } as const
    },
    async deleteMessage(_chat, id) {
      await record('deleteMessage', surfaceOf(id), id, '')
    },
    sendRichMessage: unused,
    sendWidget: unused,
    editWidgetData: unused,
    setMessageReaction: unused,
    sendChatAction: unused,
    sendDocument: unused,
    sendPhoto: unused,
    downloadFile: unused,
    answerGuestQuery: unused,
  }
  const sleep = (ms: number): Promise<void> =>
    ms <= 0 ? Promise.resolve() : new Promise<void>((resolve) => clock.setTimer(resolve, ms))
  const limited = createRateLimitedTelegramApi(raw, silentLog, { now: clock.now, sleep, jitterMaxMs: 0 })
  const safe = createSafeTelegramApi(limited, silentLog, [], createRichLatch())
  const api = createReliableTelegramApi(safe, silentLog, { now: clock.now, sleep })

  const config = liveConfig({
    enabled: true,
    ...(opts.withMirror === undefined ? {} : { with_mirror: opts.withMirror }),
  })
  const stateFile = opts.stateFile ?? join(mkdtempSync(join(tmpdir(), 'mirror-live-')), 'live-progress.json')
  const live = new LiveProgress({
    telegramApi: api,
    config,
    log: silentLog,
    policy: opts.policy ?? null,
    stateFile,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  })
  let pane = 0
  const mirror = new TmuxMirror({
    api,
    log: opts.log ?? silentLog,
    chatId,
    paneTarget: 'test:0.0',
    // The tests drive onPoll themselves.
    pollIntervalMs: 2_000_000_000,
    lineCount: 50,
    exec: async () => ({ stdout: `pane line ${pane}`, stderr: '', exitCode: 0 }),
    mode: 'full_pane',
    hideSegments: [],
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    policy: opts.policy ?? null,
    ...mirrorOptionsForLive(config),
  })

  let tool = 0
  const step = (): void => {
    const id = `toolu_${++tool}`
    live.handleEvent(chatId, bash(tool % 2 === 0 ? 'Чётный шаг' : 'Нечётный шаг', id))
    live.handleEvent(chatId, toolEnd('Bash', id))
  }
  // What the inbound handler does for an owner message: live first, then bump.
  const ownerMessage = async (): Promise<void> => {
    live.onOwnerMessage(chatId)
    const bumped = mirror.bump()
    await clock.advance(0)
    await bumped
  }
  // Agent work: the pane changes, a step arrives, the mirror polls.
  const work = async (times: number, everyMs = 10_000): Promise<void> => {
    for (let i = 0; i < times; i++) {
      pane += 1
      step()
      await mirror.onPoll()
      await clock.advance(everyMs)
    }
  }
  const boot = async (): Promise<void> => {
    const started = startMirrorUnlessLive(mirror, live, chatId, silentLog)
    await clock.advance(0)
    await started
  }
  const command = async (text: string): Promise<string> => {
    const ctx: OobContext = {
      chatId,
      senderId: chatId,
      config,
      telegramApi: api,
      log: silentLog,
      tmuxMirror: mirror,
      liveProgress: live,
    }
    const done = handleOobCommand(parseOobCommand(text)!, ctx)
    await clock.advance(0)
    return (await done).replyToTelegram!.text
  }
  const of = (surface: Wire['surface'], method?: Wire['method']): Wire[] =>
    wire.filter((w) => w.surface === surface && (method === undefined || w.method === method))
  const failNext = (surface: Wire['surface'], method: Wire['method'], err: Error): void => {
    failures.push({ surface, method, err })
  }
  const holdNext = (surface: Wire['surface'], method: Wire['method']): (() => void) => {
    let release!: () => void
    const until = new Promise<void>((resolve) => { release = resolve })
    holds.push({ surface, method, until })
    return release
  }
  return { clock, api, live, mirror, wire, of, boot, work, step, ownerMessage, command, failNext, holdNext, stateFile }
}

describe('start', () => {
  test('with_mirror: the mirror and the live message both run', async () => {
    const rig = makeRig({ withMirror: true })
    await rig.boot()
    await rig.ownerMessage()
    await rig.work(6)
    expect(rig.mirror.status().enabled).toBe(true)
    expect(rig.of('mirror', 'editMessageText').length).toBeGreaterThan(0)
    expect(rig.of('live', 'sendMessage')).toHaveLength(1)
    expect(rig.of('live', 'editMessageText').length).toBeGreaterThan(0)
    await rig.mirror.stop()
  })

  test('default: the live message keeps the mirror stopped', async () => {
    const rig = makeRig()
    await rig.boot()
    await rig.ownerMessage()
    await rig.work(3)
    expect(rig.mirror.status().enabled).toBe(false)
    expect(rig.of('mirror')).toEqual([])
    expect(rig.of('live', 'sendMessage')).toHaveLength(1)
  })

  for (const withMirror of [false, true]) {
    test(`restart after /live off starts the mirror (with_mirror=${withMirror})`, async () => {
      const first = makeRig({ withMirror })
      first.live.setRuntimeEnabled(false)
      const second = makeRig({ withMirror, stateFile: first.stateFile })
      await second.boot()
      await second.ownerMessage()
      await second.work(3)
      expect(second.mirror.status().enabled).toBe(true)
      expect(second.of('live')).toEqual([])
      await second.mirror.stop()
    })
  }

  test('with_mirror gives a group neither surface', async () => {
    const group = '-1001234567890'
    const policy = { chats: { [group]: { tmux_mirror: false, live_progress: true } } } as unknown as MultichatPolicy
    const rig = makeRig({ withMirror: true, chatId: group, policy })
    await rig.boot()
    await rig.ownerMessage()
    await rig.work(3)
    expect(rig.wire).toEqual([])
  })
})

describe('switches with with_mirror', () => {
  test('/live off and /live on leave the mirror alone and say only what they did', async () => {
    const rig = makeRig({ withMirror: true })
    await rig.boot()
    await rig.ownerMessage()
    await rig.work(2)
    const messageId = rig.mirror.status().messageId
    expect(messageId).toBeDefined()

    expect(await rig.command('/live off')).toBe('<b>Ход работы</b> — выключен. Зеркало терминала не менялось.')
    expect(await rig.command('/live on')).toBe('<b>Ход работы</b> — включён. Зеркало терминала не менялось.')
    // Idempotent: a repeat changes nothing either.
    expect(await rig.command('/live on')).toBe('<b>Ход работы</b> — включён. Зеркало терминала не менялось.')
    expect(rig.mirror.status().messageId).toBe(messageId!)
    // Only the boot message and the bump of the owner message.
    expect(rig.of('mirror', 'sendMessage')).toHaveLength(2)
    expect(rig.of('mirror', 'deleteMessage')).toHaveLength(1)
    await rig.mirror.stop()
  })

  test('/live off while a segment is open closes only the live message', async () => {
    const rig = makeRig({ withMirror: true })
    await rig.boot()
    await rig.ownerMessage()
    await rig.work(4)
    await rig.command('/live off')
    await rig.work(4)
    // The open segment was folded once; nothing live came after it.
    expect(rig.of('live', 'editRichMessage')).toHaveLength(1)
    expect(rig.of('live').at(-1)!.method).toBe('editRichMessage')
    // The one delete is the bump of the owner message, not the switch.
    expect(rig.of('mirror', 'deleteMessage')).toHaveLength(1)
    expect(rig.mirror.status().enabled).toBe(true)
    // Back on: the next owner message opens a new live message.
    await rig.command('/live on')
    await rig.ownerMessage()
    await rig.work(2)
    expect(rig.of('live', 'sendMessage')).toHaveLength(2)
    await rig.mirror.stop()
  })

  test('/mirror off and /mirror on work while the live message is active', async () => {
    const rig = makeRig({ withMirror: true })
    await rig.boot()
    await rig.ownerMessage()
    await rig.work(2)
    expect(await rig.command('/mirror off')).toContain('<code>off</code>')
    const liveEdits = rig.of('live', 'editMessageText').length
    await rig.work(2)
    // The open live message goes on.
    expect(rig.of('live', 'editMessageText').length).toBeGreaterThan(liveEdits)
    expect(rig.of('live', 'editRichMessage')).toEqual([])

    expect(await rig.command('/mirror on')).toBe('<b>зеркало терминала</b> — <code>on</code>')
    expect(await rig.command('/mirror on')).toBe('<b>зеркало терминала</b> — <code>on</code>')
    expect(rig.mirror.status().enabled).toBe(true)
    // Boot, owner-message bump, one after the switch; the repeat sent nothing.
    expect(rig.of('mirror', 'sendMessage')).toHaveLength(3)
    await rig.mirror.stop()
  })

  test('/help says the two are switched separately', async () => {
    const rig = makeRig({ withMirror: true })
    const help = await rig.command('/help')
    expect(help).toContain('/live on|off')
    expect(help).not.toContain('вместо зеркала')
  })

  test('default: /mirror on is refused and /live on stops the mirror', async () => {
    const rig = makeRig()
    expect(await rig.command('/mirror on')).toContain('не включено')
    await rig.command('/live off')
    expect(rig.mirror.status().enabled).toBe(true)
    expect(await rig.command('/live on')).toBe('<b>Ход работы</b> — включён. Зеркало терминала остановлено.')
    expect(rig.mirror.status().enabled).toBe(false)
    // The default help line is the one released before with_mirror, unchanged.
    expect(await rig.command('/help')).toContain(
      '<code>/live on|off</code> — ход работы: шаги одним тихим сообщением вместо зеркала терминала\n',
    )
  })
})

describe('pending mirror deletions on bump', () => {
  test('the next bump retries a failed deletion before moving the mirror', async () => {
    const rig = makeRig({ withMirror: true })
    await rig.boot()
    try {
      const old = rig.mirror.status().messageId!
      rig.failNext('mirror', 'deleteMessage', new Error('network error'))
      await rig.ownerMessage()
      const current = rig.mirror.status().messageId!
      expect(current).not.toBe(old)
      expect(rig.of('mirror', 'deleteMessage').map((call) => call.id)).toEqual([old])

      await rig.clock.advance(2_000)
      await rig.mirror.onPoll()
      expect(rig.of('mirror', 'deleteMessage').map((call) => call.id)).toEqual([old])

      const before = rig.of('mirror').length
      await rig.ownerMessage()
      const moved = rig.mirror.status().messageId!
      expect(moved).not.toBe(current)
      expect(rig.of('mirror').slice(before).map(({ method, id }) => [method, id])).toEqual([
        ['deleteMessage', old],
        ['sendMessage', moved],
        ['deleteMessage', current],
      ])
    } finally {
      await rig.mirror.stop()
    }
  })

  test('the next bump moves the mirror and forgets a deletion refused twice', async () => {
    const rig = makeRig({ withMirror: true })
    await rig.boot()
    const old = rig.mirror.status().messageId!
    const refusal = Object.assign(new Error("Bad Request: message can't be deleted"), { error_code: 400 })
    try {
      rig.failNext('mirror', 'deleteMessage', refusal)
      await rig.ownerMessage()
      const current = rig.mirror.status().messageId!
      expect(current).not.toBe(old)

      await rig.clock.advance(2_000)
      rig.failNext('mirror', 'deleteMessage', refusal)
      await rig.ownerMessage()
      expect(rig.mirror.status().messageId).not.toBe(current)
      expect(rig.of('mirror', 'deleteMessage').map((call) => call.id)).toEqual([old, old, current])
    } finally {
      await rig.mirror.stop()
    }
    expect(rig.of('mirror', 'deleteMessage').filter((call) => call.id === old)).toHaveLength(2)
  })

  test('a 429 on the retry keeps the pending deletion and skips the bump', async () => {
    const rig = makeRig({ withMirror: true })
    await rig.boot()
    try {
      const old = rig.mirror.status().messageId!
      rig.failNext('mirror', 'deleteMessage', new Error('network error'))
      await rig.ownerMessage()
      const current = rig.mirror.status().messageId!
      const sent = rig.of('mirror', 'sendMessage').length

      await rig.clock.advance(2_000)
      rig.failNext('mirror', 'deleteMessage', flood(120))
      await rig.ownerMessage()
      expect(rig.of('mirror', 'deleteMessage').map((call) => call.id)).toEqual([old, old])
      expect(rig.mirror.status().pausedUntil).toBe(rig.clock.now() + 120_000)
      expect(rig.of('mirror', 'sendMessage')).toHaveLength(sent)
      expect(rig.mirror.status().messageId).toBe(current)

      await rig.clock.advance(120_000)
      await rig.ownerMessage()
      expect(rig.of('mirror', 'deleteMessage').map((call) => call.id)).toEqual([old, old, old, current])
      expect(rig.of('mirror', 'sendMessage')).toHaveLength(sent + 1)
    } finally {
      await rig.mirror.stop()
    }
  })
})

describe('429 with both running', () => {
  // Both messages are on screen, then one surface gets a 429 on its next edit.
  for (const surface of ['mirror', 'live'] as const) {
    test(`a 429 on a ${surface} edit pauses both until retry_after ends; a reply still goes`, async () => {
      const rig = makeRig({ withMirror: true })
      await rig.boot()
      await rig.ownerMessage()
      await rig.work(3)

      rig.failNext(surface, 'editMessageText', flood(120))
      let refusedAt: number | undefined
      for (let i = 0; i < 6 && refusedAt === undefined; i++) {
        const seen = rig.wire.length
        await rig.work(1, 1_000)
        await rig.clock.advance(5_000)
        const hit = rig.wire.slice(seen).find((w) => w.surface === surface && w.method === 'editMessageText')
        refusedAt = hit?.at
        if (hit === undefined) await rig.clock.advance(20_000)
      }
      expect(refusedAt).toBeDefined()
      const after = rig.wire.length

      // Until the pause ends: no mirror or live call of any kind.
      await rig.work(10, 10_000)
      expect(rig.wire.slice(after).filter((w) => w.at < refusedAt! + 120_000)).toEqual([])

      // A normal reply is not held back.
      const sentAt = rig.clock.t
      await rig.api.sendMessage(OWNER, 'reply now', {})
      expect(rig.of('reply', 'sendMessage').map((w) => w.at)).toEqual([sentAt])

      await rig.clock.advance(120_000)
      const resumed = rig.wire.length
      await rig.work(4)
      const later = rig.wire.slice(resumed)
      expect(later.some((w) => w.surface === 'mirror' && w.method === 'editMessageText')).toBe(true)
      expect(later.some((w) => w.surface === 'live')).toBe(true)
      await rig.mirror.stop()
    })
  }

  // The mirror has not polled since the live message got the 429, so it does
  // not know about the pause yet.
  test('an owner message during a live 429 does not take the mirror off the screen', async () => {
    const rig = makeRig({ withMirror: true })
    await rig.boot()
    await rig.ownerMessage()
    await rig.work(1)
    const messageId = rig.mirror.status().messageId!
    const deleted = rig.of('mirror', 'deleteMessage').length
    rig.failNext('live', 'editMessageText', flood(120))
    rig.step()
    await rig.clock.advance(7_000)
    expect(rig.wire.at(-1)).toMatchObject({ surface: 'live', method: 'editMessageText' })
    const after = rig.wire.length

    await rig.ownerMessage()
    await rig.work(2)
    expect(rig.wire.slice(after)).toEqual([])
    expect(rig.mirror.status().messageId).toBe(messageId)

    // After the pause the next owner message re-anchors it as usual.
    await rig.clock.advance(120_000)
    await rig.ownerMessage()
    expect(rig.of('mirror', 'deleteMessage').slice(deleted).map((w) => w.id)).toEqual([messageId])
    expect(rig.of('mirror', 'sendMessage')).toHaveLength(3)
    await rig.mirror.stop()
  })
})

describe('message order', () => {
  test('neither message is re-posted because of the other', async () => {
    const rig = makeRig({ withMirror: true })
    await rig.boot()
    await rig.ownerMessage()
    await rig.work(8)
    // Only the mirror's boot message and its owner-message bump, and one live
    // message: however long both keep editing.
    expect(rig.of('mirror', 'sendMessage')).toHaveLength(2)
    expect(rig.of('mirror', 'deleteMessage')).toHaveLength(1)
    expect(rig.of('live', 'sendMessage')).toHaveLength(1)

    await rig.clock.advance(2_000)
    await rig.ownerMessage()
    await rig.work(8)
    expect(rig.of('mirror', 'sendMessage')).toHaveLength(3)
    expect(rig.of('mirror', 'deleteMessage')).toHaveLength(2)
    expect(rig.of('live', 'sendMessage')).toHaveLength(2)
    // The new mirror is re-posted before the new live message opens.
    const lastMirror = rig.of('mirror', 'sendMessage').at(-1)!
    const lastLive = rig.of('live', 'sendMessage').at(-1)!
    expect(lastLive.id).toBeGreaterThan(lastMirror.id)
    await rig.mirror.stop()
  })
})

describe('deferred coexistence work', () => {
  test('a poll moves the mirror once after repeated HUD bumps use the chat token', async () => {
    const rig = makeRig({ withMirror: true })
    const pins: Array<{ id: number; at: number }> = []
    const hud = new ContextHud({
      api: {
        ...rig.api,
        async pinChatMessage(_chatId, id) { pins.push({ id, at: rig.clock.now() }) },
        async unpinChatMessage() {},
      },
      log: silentLog,
      sessionInfo: { get: () => ({}) },
      windowTokens: 200_000,
      ownerChatIds: [OWNER],
      stateDir: dirname(rig.stateFile),
      enabled: true,
    })
    const now = spyOn(Date, 'now').mockImplementation(rig.clock.now)
    await rig.boot()
    try {
      const old = rig.mirror.status().messageId!
      for (let i = 0; i < 2; i++) {
        const at = rig.clock.now()
        await hud.bump(OWNER)
        const sent = rig.wire.find((call) => call.at === at && call.method === 'sendMessage' && call.id !== old)!
        expect(pins.at(-1)).toEqual({ id: sent.id, at })
        await rig.mirror.bump()
        expect(rig.mirror.status().messageId).toBe(old)
        if (i === 0) await rig.clock.advance(5_000)
      }

      await rig.clock.advance(1_000)
      await rig.mirror.onPoll()
      expect(rig.of('mirror', 'sendMessage')).toHaveLength(2)
      expect(rig.mirror.status().messageId).not.toBe(old)
      expect(rig.of('mirror', 'deleteMessage').map((call) => call.id)).toEqual([old])
      await rig.clock.advance(5_000)
      await rig.mirror.onPoll()
      expect(rig.of('mirror', 'sendMessage')).toHaveLength(2)
    } finally {
      now.mockRestore()
      await rig.mirror.stop()
    }
  })

  test('a bump requested in a known 429 pause runs on the first eligible poll', async () => {
    const rig = makeRig({ withMirror: true })
    await rig.boot()
    try {
      const old = rig.mirror.status().messageId!
      rig.failNext('mirror', 'editMessageText', flood(120))
      await rig.work(1, 0)
      expect(rig.mirror.status().pausedUntil).toBe(rig.clock.now() + 120_000)
      await rig.mirror.bump()
      await rig.clock.advance(119_999)
      await rig.mirror.onPoll()
      expect(rig.of('mirror', 'sendMessage')).toHaveLength(1)

      await rig.clock.advance(1)
      await rig.mirror.onPoll()
      expect(rig.of('mirror', 'sendMessage')).toHaveLength(2)
      expect(rig.of('mirror', 'deleteMessage').map((call) => call.id)).toEqual([old])
    } finally {
      await rig.mirror.stop()
    }
  })

  test('/mirror off retries deletion after an ordinary reply completes', async () => {
    const rig = makeRig({ withMirror: true })
    await rig.boot()
    const old = rig.mirror.status().messageId!
    const release = rig.holdNext('reply', 'sendMessage')
    const reply = rig.api.sendMessage(OWNER, 'reply held', {})
    try {
      await rig.clock.advance(0)
      expect(rig.of('reply', 'sendMessage')).toHaveLength(1)
      expect(await rig.command('/mirror off')).toContain('<code>off</code>')
      expect(rig.of('mirror', 'deleteMessage')).toEqual([])
    } finally {
      release()
      await reply
    }
    await rig.clock.advance(4_999)
    expect(rig.of('mirror', 'deleteMessage')).toEqual([])
    await rig.clock.advance(1)
    expect(rig.of('mirror', 'deleteMessage').map((call) => call.id)).toEqual([old])
    expect(rig.clock.pendingTimers()).toBe(0)
    expect(rig.mirror.status().enabled).toBe(false)
  })

  test('stopped cleanup waits for each 429 pause before retrying', async () => {
    const rig = makeRig({ withMirror: true })
    await rig.boot()
    const old = rig.mirror.status().messageId!
    const stoppedAt = rig.clock.now()
    rig.failNext('mirror', 'deleteMessage', flood(120))
    rig.failNext('mirror', 'deleteMessage', flood(60))
    await rig.mirror.stop()
    await rig.clock.advance(119_999)
    expect(rig.of('mirror', 'deleteMessage')).toHaveLength(1)
    await rig.clock.advance(1)
    expect(rig.of('mirror', 'deleteMessage')).toHaveLength(2)
    await rig.clock.advance(59_999)
    expect(rig.of('mirror', 'deleteMessage')).toHaveLength(2)
    await rig.clock.advance(1)
    expect(rig.of('mirror', 'deleteMessage').map(({ id, at }) => [id, at - stoppedAt])).toEqual([
      [old, 0], [old, 120_000], [old, 180_000],
    ])
    expect(rig.clock.pendingTimers()).toBe(0)
  })

  test('stopped cleanup gives up after ten busy retries and an explicit stop can delete the ID', async () => {
    const warnings: string[] = []
    const rig = makeRig({ withMirror: true, log: { ...silentLog, warn: (message) => { warnings.push(message) } } })
    await rig.boot()
    const old = rig.mirror.status().messageId!
    const release = rig.holdNext('reply', 'sendMessage')
    const reply = rig.api.sendMessage(OWNER, 'reply held', {})
    try {
      await rig.clock.advance(0)
      await rig.mirror.stop()
      await rig.clock.advance(49_999)
      expect(rig.clock.pendingTimers()).toBe(1)
      expect(warnings).toEqual([])
      await rig.clock.advance(1)
      expect(rig.clock.pendingTimers()).toBe(0)
      await rig.clock.advance(50_000)
      expect(warnings).toEqual(['tmux mirror cleanup retries exhausted'])
    } finally {
      release()
      await reply
    }
    await rig.mirror.stop()
    expect(rig.of('mirror', 'deleteMessage').map((call) => call.id)).toEqual([old])
  })

  test('start cancels the stopped cleanup timer and a pending bump', async () => {
    const rig = makeRig({ withMirror: true })
    await rig.boot()
    const old = rig.mirror.status().messageId!
    await rig.api.sendMessage(OWNER, 'reply now', {})
    await rig.mirror.bump()
    await rig.mirror.stop()
    expect(rig.clock.pendingTimers()).toBe(1)
    await rig.clock.advance(1_000)
    await rig.mirror.start()
    try {
      expect(rig.clock.pendingTimers()).toBe(0)
      expect(rig.of('mirror', 'deleteMessage').map((call) => call.id)).toEqual([old])
      expect(rig.mirror.status().messageId).not.toBe(old)
      await rig.clock.advance(5_000)
      await rig.mirror.onPoll()
      expect(rig.of('mirror', 'sendMessage')).toHaveLength(2)
    } finally {
      await rig.mirror.stop()
    }
  })
})

describe('coexistence review regressions', () => {
  test('F1: boot prefers the live-enabled allowlisted private chat', () => {
    const rig = makeRig({ withMirror: true })
    const config = liveConfig({ enabled: true, with_mirror: true })
    config.allowed_chat_ids = [-10001, 71, OWNER]
    expect(selectMirrorChat(config, rig.live)).toBe(OWNER)
    rig.live.setRuntimeEnabled(false)
    expect(selectMirrorChat(config, rig.live)).toBe(OWNER)

    config.allowed_chat_ids = [-10001, 71]
    expect(selectMirrorChat(config, rig.live)).toBe('71')
    config.allowed_chat_ids = [-10001, 0]
    expect(selectMirrorChat(config, rig.live)).toBe('')
    const legacy = liveConfig({ enabled: true })
    legacy.allowed_chat_ids = [-10001, OWNER]
    expect(selectMirrorChat(legacy, rig.live)).toBe('-10001')
  })

  test('F2: a reply reaches Telegram while a mirror send is pending', async () => {
    const rig = makeRig({ withMirror: true })
    const release = rig.holdNext('mirror', 'sendMessage')
    const boot = rig.boot()
    try {
      await rig.clock.advance(0)
      expect(rig.of('mirror', 'sendMessage')).toHaveLength(1)
      const reply = rig.api.sendMessage(OWNER, 'reply now', {})
      await rig.clock.advance(0)
      const repliesWhileMirrorPending = rig.of('reply', 'sendMessage')
      release()
      await reply
      expect(repliesWhileMirrorPending).toHaveLength(1)
    } finally {
      release()
      await boot
      await rig.mirror.stop()
    }
  })

  test('F2: a mirror edit 429 preserves an ordinary reply retry', async () => {
    const rig = makeRig({ withMirror: true })
    await rig.boot()
    try {
      rig.failNext('mirror', 'editMessageText', flood(120))
      await rig.work(1)
      expect(rig.of('mirror', 'editMessageText')).toHaveLength(1)
      rig.failNext('reply', 'sendMessage', flood(1))
      const reply = rig.api.sendMessage(OWNER, 'reply with retry', {}).catch((err: unknown) => err)
      await rig.clock.advance(1000)
      expect(await reply).toMatchObject({ message_id: expect.any(Number) })
      expect(rig.of('reply', 'sendMessage')).toHaveLength(2)
    } finally {
      await rig.mirror.stop()
    }
  })

  test('F3: /mirror on reports the policy refusal and status remains off', async () => {
    const policy = { chats: { [OWNER]: { tmux_mirror: false, live_progress: true } } } as unknown as MultichatPolicy
    const rig = makeRig({ withMirror: true, policy })
    expect(await rig.command('/mirror on')).toContain('политик')
    expect(await rig.command('/mirror status')).toContain('<code>off</code>')
    expect(rig.of('mirror')).toEqual([])
  })

  test('F5: bump keeps the old message on refusal and sends before deleting on success', async () => {
    const rig = makeRig({ withMirror: true })
    await rig.boot()
    try {
      const old = rig.mirror.status().messageId!
      rig.failNext('mirror', 'sendMessage', flood(120))
      await rig.ownerMessage()
      expect(rig.of('mirror', 'deleteMessage')).toEqual([])
      expect(rig.mirror.status().messageId).toBe(old)

      await rig.clock.advance(120_000)
      const after = rig.wire.length
      await rig.ownerMessage()
      expect(rig.wire.slice(after).map((call) => call.method)).toEqual(['sendMessage', 'deleteMessage'])
      expect(rig.wire.at(-1)?.id).toBe(old)
    } finally {
      await rig.mirror.stop()
    }
  })

  test('F6: stop waits for a bump send and deletes both messages', async () => {
    const rig = makeRig({ withMirror: true })
    await rig.boot()
    const old = rig.mirror.status().messageId!
    const release = rig.holdNext('mirror', 'sendMessage')
    const bump = rig.mirror.bump()
    await rig.clock.advance(0)
    const replacement = rig.of('mirror', 'sendMessage').at(-1)?.id as number
    let stopped = false
    const stop = rig.mirror.stop().then(() => { stopped = true })
    await rig.clock.advance(0)
    const stoppedBeforeAcceptance = stopped
    release()
    await Promise.all([bump, stop])
    expect(stoppedBeforeAcceptance).toBe(false)
    expect(rig.of('mirror', 'deleteMessage').map((call) => call.id)).toEqual([old, replacement])
    expect(rig.mirror.status().messageId).toBeUndefined()
  })

  for (const next of ['start', 'stop'] as const) {
    test(`F6: stop retries every unconfirmed deletion on the next ${next}`, async () => {
      const rig = makeRig({ withMirror: true })
      await rig.boot()
      const old = rig.mirror.status().messageId!
      const release = rig.holdNext('mirror', 'deleteMessage')
      rig.failNext('mirror', 'deleteMessage', flood(120))
      const bump = rig.mirror.bump()
      await rig.clock.advance(0)
      const stop = rig.mirror.stop()
      release()
      await Promise.all([bump, stop])

      expect(rig.of('mirror', 'deleteMessage').map((call) => call.id)).toEqual([old])
      const replacement = rig.of('mirror', 'sendMessage').at(-1)?.id as number
      expect(replacement).not.toBe(old)
      await rig.clock.advance(120_000)
      try {
        await rig.mirror[next]()
        expect(rig.of('mirror', 'deleteMessage').map((call) => call.id)).toEqual([old, old, replacement])
        if (next === 'start') {
          expect(rig.mirror.status().messageId).toBe(rig.of('mirror', 'sendMessage').at(-1)?.id)
          expect(rig.mirror.status().messageId).not.toBe(replacement)
        } else {
          expect(rig.mirror.status().messageId).toBeUndefined()
        }
      } finally {
        await rig.mirror.stop()
      }
      expect(rig.of('mirror', 'deleteMessage')).toHaveLength(next === 'start' ? 4 : 3)
    })
  }
})
