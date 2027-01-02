// A flood ban is waited out to its end and the replies made meanwhile are kept
// (issue #123: retry_after 6775 s, ~220 replies lost, each after a useless
// round trip into the active ban). The real layers are stacked; only the
// Telegram end, the clock and the timers are fake.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { SendMessageOpts, TelegramApi } from '../../src/channel/tools.js'
import type { MultichatPolicy } from '../../src/chats/policy-loader.js'
import type { AppConfig } from '../../src/config.js'
import type { Logger } from '../../src/log.js'
import { HeldOutbox, type HeldOutboxOptions } from '../../src/safety/held-outbox.js'
import { FloodBans } from '../../src/safety/flood-bans.js'
import { isAnswerableChat } from '../../src/telegram/gate.js'
import { createRateLimitedTelegramApi } from '../../src/safety/rate-limited-telegram-api.js'
import { createReliableTelegramApi, type OutboundDeadLetter } from '../../src/safety/reliable-telegram-api.js'

const log = { debug() {}, info() {}, warn() {}, error() {} } as unknown as Logger
const CHAT = '100'
const BAN_S = 6775
const KEEP: SendMessageOpts = { keepOnFlood: 'reply' }

function tgError(code: number, description: string, retryAfter?: number): Error {
  return Object.assign(new Error(description), {
    error_code: code,
    description,
    ...(retryAfter !== undefined ? { parameters: { retry_after: retryAfter } } : {}),
  })
}

class Clock {
  t = 1_000_000
  private timers: Array<{ at: number; cb: () => void }> = []
  now = (): number => this.t
  setTimer = (cb: () => void, ms: number): NodeJS.Timeout => {
    const timer = { at: this.t + Math.max(0, ms), cb }
    this.timers.push(timer)
    return timer as unknown as NodeJS.Timeout
  }
  clearTimer = (h: NodeJS.Timeout): void => {
    this.timers = this.timers.filter((x) => x !== (h as unknown))
  }
  sleep = (ms: number): Promise<void> => new Promise((r) => void this.setTimer(r, ms))
  /** The process is gone: none of its timers fires. */
  kill(): void {
    this.timers = []
  }
  async advance(ms: number): Promise<void> {
    const end = this.t + ms
    await settle()
    for (;;) {
      const due = this.timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0]
      if (due === undefined) break
      this.timers = this.timers.filter((x) => x !== due)
      this.t = Math.max(this.t, due.at)
      due.cb()
      await settle()
    }
    this.t = end
  }
}
const settle = (): Promise<void> => new Promise((r) => setImmediate(r))

interface Call { method: string; chatId: string; body: string; opts: Record<string, unknown>; at: number; content?: string }

/** Telegram with a ban: every call until `bannedUntil` is a 429 with the time left. */
class FakeTelegram {
  attempts: Call[] = []
  delivered: Call[] = []
  bannedUntil = 0
  /** Errors for the next calls outside a ban. */
  next: Array<Error | undefined> = []
  constructor(private readonly clock: Clock) {}
  private take(method: string, chatId: string, body: string, opts: object, content?: string) {
    const call: Call = { method, chatId, body, opts: { ...opts }, at: this.clock.t, ...(content !== undefined ? { content } : {}) }
    this.attempts.push(call)
    const left = this.bannedUntil - this.clock.t
    if (left > 0) throw tgError(429, 'Too Many Requests', Math.ceil(left / 1000))
    const err = this.next.shift()
    if (err !== undefined) throw err
    this.delivered.push(call)
    return { message_id: this.delivered.length }
  }
  api = {
    sendMessage: async (c: string, t: string, o: object) => this.take('sendMessage', c, t, o),
    sendRichMessage: async (c: string, t: string, o: object) => this.take('sendRichMessage', c, t, o),
    sendDocument: async (c: string, f: string, o: object) =>
      this.take('sendDocument', c, f, o, readFileSync(f, 'utf8')),
    sendPhoto: async (c: string, f: string, o: object) => this.take('sendPhoto', c, f, o),
    editMessageText: async (c: string, _m: number, t: string, o: object) => {
      this.take('editMessageText', c, t, o)
    },
    setMessageReaction: async (c: string, _m: number, e: string) => {
      this.take('setMessageReaction', c, e, {})
    },
  } as unknown as TelegramApi
}

let root: string
let clock: Clock
let tg: FakeTelegram
let dead: OutboundDeadLetter[]
let stamps: number

function boot(extra: Partial<HeldOutboxOptions> = {}): { api: TelegramApi; held: HeldOutbox } {
  const bans = new FloodBans({ file: join(root, 'bans.json'), botId: '1', log, now: clock.now })
  const held = new HeldOutbox({
    dir: join(root, 'held'),
    log,
    botId: '1',
    bans,
    isAllowed: () => true,
    redact: (s) => s.replaceAll('SECRET', '***'),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    ...extra,
  })
  const limited = createRateLimitedTelegramApi(tg.api, log, { now: clock.now, sleep: clock.sleep, jitterMaxMs: 0, bans })
  const api = createReliableTelegramApi(limited, log, {
    now: clock.now,
    sleep: clock.sleep,
    deadLetter: (r) => dead.push(r),
    recordOutbound: () => (stamps += 1),
    held,
  })
  return { api, held }
}
const files = (): string[] => (existsSync(join(root, 'held')) ? readdirSync(join(root, 'held')).sort() : [])
const texts = (): string[] => tg.delivered.map((c) => c.body)

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'held-'))
  clock = new Clock()
  tg = new FakeTelegram(clock)
  dead = []
  stamps = 0
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('a long flood ban', () => {
  test('replies are kept, one probe reaches the ban, all arrive in order after its end', async () => {
    const { api } = boot()
    tg.bannedUntil = clock.t + BAN_S * 1000
    for (let i = 0; i < 50; i++) {
      const res = await api.sendMessage(CHAT, `reply ${i}`, KEEP)
      expect(res.held_s).toBeGreaterThan(0)
      await clock.advance(120_000)
    }
    expect(tg.attempts.length).toBe(1)
    expect(tg.delivered.length).toBe(0)
    await clock.advance(BAN_S * 1000)
    expect(texts()).toEqual(Array.from({ length: 50 }, (_, i) => `reply ${i}`))
    // The first one goes out after the ban, not into it.
    expect(tg.attempts.length).toBe(51)
    expect(tg.delivered[0]!.at).toBeGreaterThanOrEqual(tg.bannedUntil)
    expect(dead).toEqual([])
    expect(files()).toEqual([])
    expect(stamps).toBe(50)
  })

  test('a send without the flag fails locally, without a call into the ban', async () => {
    const { api } = boot()
    tg.bannedUntil = clock.t + BAN_S * 1000
    await expect(api.sendMessage(CHAT, 'card', {})).rejects.toMatchObject({ error_code: 429 })
    await clock.advance(60_000)
    await expect(api.sendMessage(CHAT, 'card 2', {})).rejects.toMatchObject({
      error_code: 429,
      parameters: { retry_after: BAN_S - 60 },
    })
    expect(tg.attempts.length).toBe(1)
  })

  test('a ban on edits or in one chat does not hold the replies of another method or chat', async () => {
    const { api } = boot()
    tg.next = [tgError(429, 'Too Many Requests', BAN_S)]
    await expect(api.editMessageText(CHAT, 1, 'x', {})).rejects.toMatchObject({ error_code: 429 })
    await expect(api.editMessageText(CHAT, 1, 'y', {})).rejects.toMatchObject({ error_code: 429 })
    expect(tg.attempts.length).toBe(1)
    await api.sendMessage(CHAT, 'reply', KEEP)
    tg.next = [tgError(429, 'Too Many Requests', BAN_S)]
    await api.sendMessage(CHAT, 'kept', KEEP)
    await api.sendMessage('200', 'other chat', KEEP)
    expect(texts()).toEqual(['reply', 'other chat'])
  })

  test('a ban that grew is waited out again', async () => {
    const { api } = boot()
    tg.bannedUntil = clock.t + BAN_S * 1000
    await api.sendMessage(CHAT, 'a', KEEP)
    tg.bannedUntil += 500_000
    await clock.advance(BAN_S * 1000 + 400_000)
    expect(tg.attempts.length).toBe(2)
    await clock.advance(200_000)
    expect(texts()).toEqual(['a'])
  })

  test('a rich answer is kept as HTML: no second call into the ban', async () => {
    const { api } = boot()
    tg.bannedUntil = clock.t + BAN_S * 1000
    expect(await api.sendRichMessage(CHAT, '| a |', {})).toEqual({ fallback: true })
    await api.sendMessage(CHAT, 'table', KEEP)
    expect(tg.attempts.length).toBe(1)
    // After the ban, too, a rich answer must not overtake what waits.
    tg.bannedUntil = 0
    expect(await api.sendRichMessage(CHAT, '| b |', {})).toEqual({ fallback: true })
  })

  test('an attachment is kept as it was when it was sent', async () => {
    const { api } = boot()
    const src = join(root, 'report.txt')
    writeFileSync(src, 'v1')
    tg.bannedUntil = clock.t + BAN_S * 1000
    await api.sendMessage(CHAT, 'see file', KEEP)
    await api.sendDocument(CHAT, src, { keepOnFlood: 'reply' })
    writeFileSync(src, 'v2')
    await clock.advance(BAN_S * 1000 + 10_000)
    expect(tg.delivered.map((c) => c.method)).toEqual(['sendMessage', 'sendDocument'])
    expect(tg.delivered[1]!.content).toBe('v1')
    expect(tg.delivered[1]!.body.endsWith('/report.txt')).toBe(true)
    expect(files()).toEqual([])
  })
})

describe('the queue on disk', () => {
  test('survives a restart, is private and holds no secrets', async () => {
    const first = boot()
    tg.bannedUntil = clock.t + BAN_S * 1000
    await first.api.sendMessage(CHAT, 'token SECRET', { ...KEEP, parse_mode: 'HTML', reply_to_message_id: 7 })
    await first.api.sendMessage(CHAT, 'second', KEEP)
    await first.held.stop()
    const name = files()[0]!
    expect(statSync(join(root, 'held', name)).mode & 0o777).toBe(0o600)
    expect(readFileSync(join(root, 'held', name), 'utf8')).not.toContain('SECRET')

    boot()
    await clock.advance((BAN_S - 100) * 1000)
    expect(tg.attempts.length).toBe(1)
    await clock.advance(200_000)
    expect(texts()).toEqual(['token ***', 'second'])
    expect(tg.delivered[0]!.opts).toMatchObject({ parse_mode: 'HTML', reply_to_message_id: 7 })
    expect(tg.delivered[0]!.opts).not.toHaveProperty('keepOnFlood')
  })

  // The process is killed while the call hangs: nobody learns its outcome.
  async function killedInTheMiddle(): Promise<void> {
    const send = tg.api.sendMessage
    tg.api.sendMessage = (c, t, o) => {
      void send(c, t, o)
      return new Promise(() => {})
    }
    boot()
    await clock.advance(200_000)
    tg.api.sendMessage = send
    clock.kill()
  }

  test('a process killed in the middle of a send repeats it once, marked; never a third time', async () => {
    const first = boot()
    tg.bannedUntil = clock.t + 100_000
    await first.api.sendMessage(CHAT, 'a', KEEP)
    await first.api.sendMessage(CHAT, 'b', KEEP)
    await first.held.stop()
    await killedInTheMiddle()
    await killedInTheMiddle()
    expect(texts()).toEqual(['a', 'Возможный повтор:\na'])
    boot()
    await clock.advance(200_000)
    expect(texts()).toEqual(['a', 'Возможный повтор:\na', 'b'])
    // Given up, but not lost: the text stays on disk.
    expect(dead.length).toBe(1)
    expect(files().length).toBe(1)
    expect(files()[0]).toEndWith('.dead')
  })

  test('a message has one file at any moment', async () => {
    const { api } = boot()
    tg.bannedUntil = clock.t + 100_000
    await api.sendMessage(CHAT, 'a', KEEP)
    const seen: number[] = [files().length]
    const send = tg.api.sendMessage
    tg.api.sendMessage = async (...args) => {
      seen.push(files().length)
      return send(...args)
    }
    tg.next = [tgError(429, 'Too Many Requests', 300)]
    await clock.advance(150_000)
    seen.push(files().length)
    await clock.advance(400_000)
    expect(seen).toEqual([1, 1, 1, 1])
    expect(texts()).toEqual(['a'])
  })

  test('a disk that takes no new file strands nothing, neither now nor after a restart', async () => {
    const first = boot()
    tg.bannedUntil = clock.t + 100_000
    await first.api.sendMessage(CHAT, 'a', KEEP)
    await first.api.sendMessage(CHAT, 'b', KEEP)
    // Every new file of this message fails, as with ENOSPC.
    const id = files()[0]!.split('.')[0]!
    mkdirSync(join(root, 'held', `${id}.tmp`, 'x'), { recursive: true })
    tg.next = [tgError(429, 'Too Many Requests', 300)]
    await clock.advance(150_000)
    await first.held.stop()
    boot()
    await clock.advance(400_000)
    expect(texts()).toEqual(['a', 'b'])
    expect(files().filter((f) => !f.endsWith('.tmp'))).toEqual([])
  })

  test('a record that cannot be read now is left alone, not taken for a broken one', async () => {
    const first = boot()
    tg.bannedUntil = clock.t + 100_000
    await first.api.sendMessage(CHAT, 'good', KEEP)
    await first.held.stop()
    const unreadable = files()[0]!.replace(/^\d+/, '000000000000001')
    mkdirSync(join(root, 'held', unreadable)) // read fails with EISDIR
    boot()
    await clock.advance(200_000)
    expect(texts()).toEqual(['good'])
    expect(files()).toEqual([unreadable])
  })

  test('nothing goes to a chat that is no longer allowed or from another bot; it waits on disk', async () => {
    const first = boot()
    tg.bannedUntil = clock.t + 100_000
    await first.api.sendMessage(CHAT, 'a', KEEP)
    await first.api.sendMessage('200', 'b', KEEP)
    await first.held.stop()
    clock.kill()
    for (const extra of [{ isAllowed: (c: string) => c !== CHAT }, { botId: '2' }]) {
      const { held } = boot(extra)
      await clock.advance(200_000)
      expect(held.has(CHAT)).toBe(false)
      expect(texts()).toEqual(['b'])
      await held.stop()
    }
    expect(files().length).toBe(1)
    boot()
    await clock.advance(200_000)
    expect(texts()).toEqual(['b', 'a'])
  })

  test('the permission is checked at the moment of the send', async () => {
    let allowed = true
    const { api } = boot({ isAllowed: () => allowed })
    tg.bannedUntil = clock.t + 100_000
    await api.sendMessage(CHAT, 'a', KEEP)
    allowed = false
    await clock.advance(200_000)
    expect(tg.attempts.length).toBe(1)
    expect(files().length).toBe(1)
    expect(dead).toMatchObject([{ chat_id: CHAT, method: 'held:message', error_class: 'refused' }])
  })

  test('an answer refused at a start leaves a dead letter too', async () => {
    const first = boot()
    tg.bannedUntil = clock.t + 100_000
    await first.api.sendMessage(CHAT, 'a', KEEP)
    await first.held.stop()
    boot({ isAllowed: () => false })
    expect(dead).toMatchObject([{ chat_id: CHAT, error_class: 'refused' }])
    expect(files().length).toBe(1)
  })

  test('the gate of the route that accepted the answer decides, also after a restart', async () => {
    // Multichat: the direct chat is in the config only, the group in the policy.
    const config = { allowed_chat_ids: [Number(CHAT)] } as unknown as AppConfig
    const policy = { allowlist: { chats: ['-7'] }, chats: { '-7': {} } } as unknown as MultichatPolicy
    const gate = { isAllowed: (c: string, r: 'reply' | 'fallback' | 'outbox') => isAnswerableChat(c, r, config, policy) }
    const first = boot(gate)
    tg.bannedUntil = clock.t + 120_000
    await first.api.sendMessage(CHAT, 'tool, revoked', { keepOnFlood: 'reply' })
    await first.api.sendMessage(CHAT, 'fallback', { keepOnFlood: 'fallback' })
    await first.api.sendMessage('-7', 'group', { keepOnFlood: 'outbox' })
    await first.held.stop()
    clock.kill()
    boot(gate)
    await clock.advance(200_000)
    expect(texts().sort()).toEqual(['fallback', 'group'])
    expect(dead.length).toBe(1)
    expect(files().length).toBe(1)
  })

  test('a file that somebody removed does not block the ones behind it', async () => {
    const { api } = boot()
    tg.bannedUntil = clock.t + 100_000
    await api.sendMessage(CHAT, 'a', KEEP)
    await api.sendMessage(CHAT, 'b', KEEP)
    rmSync(join(root, 'held', files()[0]!))
    await clock.advance(200_000)
    expect(texts()).toEqual(['b'])
    expect(dead.length).toBe(1)
  })

  test('what cannot be sent is removed after 30 days', async () => {
    const first = boot()
    tg.bannedUntil = clock.t + 100_000
    await first.api.sendMessage(CHAT, 'a', KEEP)
    await first.held.stop()
    clock.kill()
    clock.t += 31 * 86_400_000
    boot({ isAllowed: () => false })
    expect(files()).toEqual([])
  })

  test('a process that runs for months removes them too, once a day', async () => {
    let allowed = true
    let unrefs = 0
    const daily = 86_400_000
    const { api, held } = boot({
      isAllowed: () => allowed,
      setTimer: (cb, ms) => {
        const timer = clock.setTimer(cb, ms)
        if (ms === daily) Object.assign(timer, { unref: () => (unrefs += 1) })
        return timer
      },
    })
    expect(unrefs).toBe(1)
    const src = join(root, 'report.txt')
    writeFileSync(src, 'v1')
    tg.bannedUntil = clock.t + 100_000
    await api.sendDocument(CHAT, src, { keepOnFlood: 'reply' })
    allowed = false
    await clock.advance(200_000)
    // Given up by Telegram: its text is there as .dead.
    allowed = true
    tg.bannedUntil = clock.t + 100_000
    await api.sendMessage(CHAT, 'b', KEEP)
    tg.next = [tgError(403, 'Forbidden')]
    await clock.advance(200_000)
    expect(files().filter((f) => f.endsWith('.dead')).length).toBe(1)
    const letters = dead.length
    allowed = false
    await clock.advance(29 * daily)
    expect(files().length).toBe(3)
    await clock.advance(2 * daily)
    expect(files()).toEqual([])
    expect(dead.length).toBe(letters)
    await held.stop()
    const before = unrefs
    await clock.advance(3 * daily)
    expect(unrefs).toBe(before)
  })

  test('the daily removal leaves alone what waits in the queue', async () => {
    const { api } = boot()
    const src = join(root, 'report.txt')
    writeFileSync(src, 'v1')
    tg.bannedUntil = clock.t + 29 * 86_400_000
    await api.sendDocument(CHAT, src, { keepOnFlood: 'reply' })
    await clock.advance(28 * 86_400_000)
    tg.bannedUntil = clock.t + 20 * 86_400_000
    await clock.advance(10 * 86_400_000)
    expect(files().length).toBe(2)
    await clock.advance(20 * 86_400_000)
    expect(tg.delivered.map((c) => c.content)).toEqual(['v1'])
  })

  test('a record that cannot be read is not removed by age, nor is its attachment', async () => {
    const first = boot()
    tg.bannedUntil = clock.t + 100_000
    const file = join(root, 'report.txt')
    writeFileSync(file, 'v1')
    await first.api.sendDocument(CHAT, file, { keepOnFlood: 'reply' })
    await first.held.stop()
    clock.kill()
    clock.t += 31 * 86_400_000
    const before = files()
    const record = join(root, 'held', before.find((f) => f.endsWith('.json'))!)
    const body = readFileSync(record, 'utf8')
    rmSync(record)
    mkdirSync(record) // read fails with EISDIR
    await boot().held.stop()
    clock.kill()
    expect(files()).toEqual(before)
    // The disk is well again: the answer goes out.
    rmSync(record, { recursive: true })
    writeFileSync(record, body)
    boot()
    await clock.advance(200_000)
    expect(tg.delivered.map((c) => c.content)).toEqual(['v1'])
  })

  test('stop waits for the send in flight and starts no other', async () => {
    const { api, held } = boot()
    tg.bannedUntil = clock.t + 100_000
    await api.sendMessage(CHAT, 'a', KEEP)
    await api.sendMessage(CHAT, 'b', KEEP)
    let finish = (): void => {}
    const gate = new Promise<void>((r) => (finish = r))
    const send = tg.api.sendMessage
    tg.api.sendMessage = async (...args) => {
      await gate
      return send(...args)
    }
    await clock.advance(102_000)
    let stopped = false
    const stop = held.stop().then(() => (stopped = true))
    await settle()
    expect(stopped).toBe(false)
    finish()
    await stop
    await clock.advance(60_000)
    expect(texts()).toEqual(['a'])
    expect(files().length).toBe(1)
  })

  test('a broken file is set aside and does not stop the rest', async () => {
    const first = boot()
    tg.bannedUntil = clock.t + 100_000
    await first.api.sendMessage(CHAT, 'good', KEEP)
    await first.held.stop()
    writeFileSync(join(root, 'held', '000000000000001-000000.0.json'), '{oops')
    boot()
    await clock.advance(200_000)
    expect(texts()).toEqual(['good'])
    expect(files()).toEqual(['000000000000001-000000.broken'])
  })

  test('when it is full the send fails loudly, as before', async () => {
    const { api } = boot({ maxItems: 2 })
    tg.bannedUntil = clock.t + BAN_S * 1000
    await api.sendMessage(CHAT, 'a', KEEP)
    await api.sendMessage(CHAT, 'b', KEEP)
    await expect(api.sendMessage(CHAT, 'c', KEEP)).rejects.toMatchObject({ error_code: 429 })
    expect(dead.length).toBe(1)
    expect(tg.attempts.length).toBe(1)
  })
})

describe('order', () => {
  test('a reply that cannot queue behind the waiting ones fails, it does not overtake them', async () => {
    const { api } = boot({ maxItems: 1 })
    tg.bannedUntil = clock.t + 100_000
    await api.sendMessage(CHAT, 'a', KEEP)
    // The ban is over, the queue has not moved yet (its margin).
    await clock.advance(100_500)
    await expect(api.sendMessage(CHAT, 'b', KEEP)).rejects.toMatchObject({ error_code: 429 })
    expect(dead.length).toBe(1)
    await clock.advance(10_000)
    expect(texts()).toEqual(['a'])
    await api.sendMessage(CHAT, 'c', KEEP)
    expect(texts()).toEqual(['a', 'c'])
  })

  test('a reply made while the one before it is refused goes after it', async () => {
    const { api } = boot()
    tg.next = [1, 1, 1].map((s) => tgError(429, 'Too Many Requests', s))
    const both = Promise.all([api.sendMessage(CHAT, 'a', KEEP), api.sendMessage(CHAT, 'b', KEEP)])
    await clock.advance(60_000)
    await both
    expect(texts()).toEqual(['a', 'b'])
  })
})

describe('errors while the queue is sent', () => {
  async function kept(text: string, opts: SendMessageOpts = {}): Promise<void> {
    const { api } = boot()
    tg.bannedUntil = clock.t + 100_000
    await api.sendMessage(CHAT, text, { ...opts, keepOnFlood: 'reply' })
    await api.sendMessage(CHAT, 'next', KEEP)
  }

  test('refused markup or a deleted original: once more as plain text', async () => {
    await kept('<b>x</b> &amp; y', { parse_mode: 'HTML', reply_to_message_id: 5 })
    tg.next = [tgError(400, "Bad Request: can't parse entities")]
    await clock.advance(200_000)
    expect(texts()).toEqual(['x & y', 'next'])
    expect(tg.delivered[0]!.opts).toEqual({})
  })

  test('refused for good: dead letter, and the next one goes', async () => {
    await kept('x')
    tg.next = [tgError(403, 'Forbidden')]
    await clock.advance(200_000)
    expect(texts()).toEqual(['next'])
    expect(dead.length).toBe(1)
    expect(readFileSync(join(root, 'held', files()[0]!), 'utf8')).toContain('"x"')
  })

  test('no network: waits and sends the same text, in order', async () => {
    await kept('x')
    tg.next = [Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })]
    await clock.advance(200_000)
    expect(texts()).toEqual(['x', 'next'])
  })

  test('the answer was lost: one repeat, marked; then a dead letter', async () => {
    await kept('x')
    const reset = (): Error => Object.assign(new Error('reset'), { code: 'ECONNRESET' })
    tg.next = [reset(), reset()]
    await clock.advance(300_000)
    expect(tg.attempts.slice(1).map((c) => c.body)).toEqual(['x', 'Возможный повтор:\nx', 'next'])
    expect(dead.length).toBe(1)
  })
  test.each([
    ['message', 4096],
    ['photo', 1024],
  ] as const)('the repeat mark never makes a %s longer than Telegram takes', async (kind, limit) => {
    const { api } = boot()
    const src = join(root, 'p.png')
    writeFileSync(src, 'v1')
    const send = async (text: string): Promise<unknown> =>
      kind === 'message'
        ? api.sendMessage(CHAT, text, KEEP)
        : api.sendPhoto(CHAT, src, { caption: text, keepOnFlood: 'reply' })
    const mark = 'Возможный повтор:\n'
    const fits = 'a'.repeat(limit - mark.length)
    const full = 'b'.repeat(limit)
    tg.bannedUntil = clock.t + 100_000
    await send(fits)
    await send(full)
    const reset = (): Error => Object.assign(new Error('reset'), { code: 'ECONNRESET' })
    tg.next = [reset(), undefined, reset()]
    await clock.advance(300_000)
    expect(tg.attempts.slice(1).map((c) => (kind === 'message' ? c.body : c.opts.caption)))
      .toEqual([fits, mark + fits, full, full])
    expect(dead).toEqual([])
  })
})
