// A flood ban is waited out to its end and the replies made meanwhile are kept
// (issue #123: retry_after 6775 s, ~220 replies lost, each after a useless
// round trip into the active ban). The real layers are stacked; only the
// Telegram end, the clock and the timers are fake.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { SendMessageOpts, TelegramApi } from '../../src/channel/tools.js'
import type { Logger } from '../../src/log.js'
import { HeldOutbox, type HeldOutboxOptions } from '../../src/safety/held-outbox.js'
import { createRateLimitedTelegramApi } from '../../src/safety/rate-limited-telegram-api.js'
import { createReliableTelegramApi, type OutboundDeadLetter } from '../../src/safety/reliable-telegram-api.js'

const log = { debug() {}, info() {}, warn() {}, error() {} } as unknown as Logger
const CHAT = '100'
const BAN_S = 6775
const KEEP: SendMessageOpts = { keepOnFlood: true }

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
  const held = new HeldOutbox({
    dir: join(root, 'held'),
    log,
    redact: (s) => s.replaceAll('SECRET', '***'),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    ...extra,
  })
  const limited = createRateLimitedTelegramApi(tg.api, log, { now: clock.now, sleep: clock.sleep, jitterMaxMs: 0 })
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
    await api.sendDocument(CHAT, src, { keepOnFlood: true })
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

  test('a process killed in the middle of a send repeats it once, marked', async () => {
    const first = boot()
    tg.bannedUntil = clock.t + 100_000
    await first.api.sendMessage(CHAT, 'a', KEEP)
    await first.held.stop()
    const name = files()[0]!
    const path = join(root, 'held', name)
    writeFileSync(path.replace(/\.json$/, '.sending'), readFileSync(path))
    rmSync(path)
    boot()
    await clock.advance(200_000)
    expect(texts()).toEqual(['Возможный повтор:\na'])
    expect(files()).toEqual([])
  })

  test('stop waits for the send in flight and starts no other', async () => {
    const { api, held } = boot()
    tg.bannedUntil = clock.t + 100_000
    await api.sendMessage(CHAT, 'a', KEEP)
    await api.sendMessage(CHAT, 'b', KEEP)
    expect(held.sending).toBe(false)
    let finish = (): void => {}
    const gate = new Promise<void>((r) => (finish = r))
    const send = tg.api.sendMessage
    tg.api.sendMessage = async (...args) => {
      await gate
      return send(...args)
    }
    await clock.advance(102_000)
    expect(held.sending).toBe(true)
    const stopped = held.stop()
    finish()
    await stopped
    expect(held.sending).toBe(false)
    await clock.advance(60_000)
    expect(texts()).toEqual(['a'])
    expect(files().length).toBe(1)
  })

  test('a broken file is set aside and does not stop the rest', async () => {
    const first = boot()
    tg.bannedUntil = clock.t + 100_000
    await first.api.sendMessage(CHAT, 'good', KEEP)
    await first.held.stop()
    writeFileSync(join(root, 'held', '000000000000001-000000.json'), '{oops')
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

describe('errors while the queue is sent', () => {
  async function kept(text: string, opts: SendMessageOpts = {}): Promise<void> {
    const { api } = boot()
    tg.bannedUntil = clock.t + 100_000
    await api.sendMessage(CHAT, text, { ...opts, keepOnFlood: true })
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
})
