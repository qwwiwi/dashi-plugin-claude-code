// Silence allows only with a proof gathered AFTER the deadline: a round of
// updates that started after it, came back and was handled completely.
//
// Real relay and real poller; Telegram is a fake queue and the time is driven
// by hand. The last test runs grammY against a local HTTP server.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Bot, GrammyError } from 'grammy'
import type { Update } from 'grammy/types'

import { createPermissionGateRelay } from '../../src/channel/permission-gate-relay.js'
import { getStatePaths, loadConfig, type AppConfig, type StatePaths } from '../../src/config.js'
import { createLogger } from '../../src/log.js'
import { ensureStateDirs } from '../../src/state/store.js'
import { TelegramPoller } from '../../src/telegram/poller.js'
import { Clock } from '../helpers/fake-clock.js'

const TOKEN = '123456789:AAH-fake_test_token_with_at_least_thirty_chars'
const OWNER = 111222333
const WAIT = 120_000
const log = createLogger('t-proof')

let dir: string
let paths: StatePaths
let config: AppConfig
let pollers: TelegramPoller[]

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dashi-proof-'))
  const env = { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_ALLOWED_USER_IDS: String(OWNER), TELEGRAM_STATE_DIR: dir }
  config = loadConfig(env)
  paths = getStatePaths(config, env)
  ensureStateDirs(paths)
  pollers = []
})
afterEach(() => {
  for (const p of pollers) void p.stop()
  rmSync(dir, { recursive: true, force: true })
})

const apiError = (code: number, retryAfter?: number): GrammyError =>
  new GrammyError(
    'x',
    { ok: false, error_code: code, description: 'x', ...(retryAfter !== undefined ? { parameters: { retry_after: retryAfter } } : {}) },
    'getUpdates',
    {},
  )

/** Telegram: a queue that keeps every update until a later offset confirms it. */
class FakeTelegram {
  queue: Update[] = []
  offline = false
  errors: Error[] = []
  calls: { timeout: number; offset: number | undefined; at: number }[] = []
  active = 0
  maxActive = 0
  private wake: (() => void)[] = []
  constructor(private readonly now: () => number) {}

  push(id: number, text: string): void {
    this.queue.push({ update_id: id, message: { text } } as unknown as Update)
    for (const w of this.wake.splice(0)) w()
  }

  getUpdates = async (p: { offset?: number; timeout: number }, signal?: AbortSignal): Promise<Update[]> => {
    this.calls.push({ timeout: p.timeout, offset: p.offset, at: this.now() })
    this.active++
    this.maxActive = Math.max(this.maxActive, this.active)
    try {
      const err = this.errors.shift()
      if (err) throw err
      this.queue = this.queue.filter((u) => u.update_id >= (p.offset ?? 0))
      if (this.offline || (p.timeout > 0 && this.queue.length === 0)) {
        await new Promise<void>((resolve, reject) => {
          if (!this.offline) this.wake.push(resolve)
          signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
      }
      return this.queue.slice(0, 100)
    } finally {
      this.active--
    }
  }
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 1))
}

function rig(onUpdate?: (u: Update, act: (id: string, b: 'allow' | 'deny') => void) => Promise<void>) {
  const clock = new Clock()
  const tg = new FakeTelegram(clock.now)
  const handled: number[] = []
  const answers: string[] = []
  // An update is «deny <request id>» or any other text.
  const act = (id: string, b: 'allow' | 'deny'): void => { answers.push(relay.answer(id, b)) }
  const poller = new TelegramPoller(
    {
      bot: { isInited: () => true, botInfo: { id: config.bot_id, username: 'b' } } as unknown as Bot,
      config,
      statePaths: paths,
      log,
      onUpdate: async (u) => {
        handled.push(u.update_id)
        if (onUpdate) return onUpdate(u, act)
        const [what, id] = (u.message?.text ?? '').split(' ')
        if (what === 'deny' || what === 'allow') act(id!, what)
      },
    },
    { getUpdates: tg.getUpdates, sleep: clock.sleep },
  )
  pollers.push(poller)
  const relay = createPermissionGateRelay({
    log,
    now: clock.now,
    schedule: clock.schedule,
    defaultTimeoutMs: WAIT,
    silenceAllow: { afterMs: WAIT, watch: () => poller.watchForPress() },
  })
  let n = 0
  const card = (): { id: string; status: () => string | undefined } => {
    n++
    const { requestId, result } = relay.submit({
      toolUseId: `tu-${n}`, sessionId: 's', toolName: 'Bash', preview: 'x', reason: '', chatId: String(OWNER),
      timeoutMs: WAIT, limitMs: WAIT + 30_000,
    })
    relay.setTelegramMessageId(requestId!, n)
    let status: string | undefined
    void result.then((r) => { status = r.status })
    return { id: requestId!, status: () => status }
  }
  return { clock, tg, poller, relay, card, handled, answers }
}

describe('the proof after the deadline', () => {
  test('quiet chat: the held long poll is dropped, one short round proves the silence, one request at a time', async () => {
    const r = rig()
    void r.poller.start()
    await settle()
    const c = r.card()
    r.clock.advance(WAIT)
    expect(c.status()).toBeUndefined()
    await settle()
    expect(c.status()).toBe('silence_allow')
    expect(r.tg.calls.map((x) => x.timeout)).toEqual([25, 0, 25])
    expect(r.tg.calls[1]!.at).toBe(r.clock.t)
    expect(r.tg.maxActive).toBe(1)
  })

  test('R1: the network dies before the deadline, Deny waits in the queue → a refusal, never an allow', async () => {
    const r = rig()
    void r.poller.start()
    await settle()
    const c = r.card()
    r.clock.advance(WAIT - 20_000)
    // The poll in flight never comes back, and no new one does either.
    r.tg.offline = true
    r.tg.queue.push({ update_id: 1, message: { text: `deny ${c.id}` } } as unknown as Update)
    r.clock.advance(20_000)
    await settle()
    expect(c.status()).toBeUndefined()
    r.clock.advance(10_000)
    await settle()
    expect(c.status()).toBe('timeout')
    // The network is back: the press is delivered, once, and is too late.
    r.tg.offline = false
    r.clock.advance(5_000)
    await settle()
    expect(r.handled).toEqual([1])
    expect(r.answers).toEqual(['idempotent'])
    expect(r.tg.maxActive).toBe(1)
  })

  test('the network is back in time: the press fetched in the last round wins', async () => {
    for (const what of ['deny', 'allow'] as const) {
      const r = rig()
      void r.poller.start()
      await settle()
      const c = r.card()
      r.clock.advance(WAIT - 1)
      // The held poll is dead: the press does not wake it.
      r.tg.queue.push({ update_id: 1, message: { text: `${what} ${c.id}` } } as unknown as Update)
      r.clock.advance(1)
      await settle()
      expect(c.status()).toBe(what)
      expect(r.handled).toEqual([1])
      rmSync(paths.updateOffset, { force: true })
    }
  })

  test('a press behind a full batch of a hundred updates is still found', async () => {
    const r = rig()
    void r.poller.start()
    await settle()
    const c = r.card()
    r.clock.advance(WAIT - 1)
    for (let i = 1; i <= 100; i++) r.tg.queue.push({ update_id: i, message: { text: 'hi' } } as unknown as Update)
    r.tg.queue.push({ update_id: 101, message: { text: `deny ${c.id}` } } as unknown as Update)
    r.clock.advance(1)
    await settle()
    expect(c.status()).toBe('deny')
    expect(r.handled).toEqual(Array.from({ length: 101 }, (_, i) => i + 1))
  })

  test('an update whose handler hangs or fails is no proof', async () => {
    const hang = rig(() => new Promise<void>(() => {}))
    void hang.poller.start()
    await settle()
    const c1 = hang.card()
    hang.clock.advance(WAIT - 1)
    hang.tg.push(1, 'hi')
    await settle()
    hang.clock.advance(1 + 10_000)
    await settle()
    expect(c1.status()).toBe('timeout')

    rmSync(paths.updateOffset, { force: true })
    // The lost update came long before the deadline: it may have been the press.
    const fail = rig(async () => { throw new Error('boom') })
    void fail.poller.start()
    await settle()
    const c2 = fail.card()
    fail.tg.push(1, 'hi')
    await settle()
    fail.clock.advance(WAIT)
    await settle()
    expect(c2.status()).toBe('timeout')
    const c3 = fail.card()
    fail.clock.advance(WAIT)
    await settle()
    expect(c3.status()).toBe('silence_allow')
  })

  test('409: another consumer (or a webhook) may have taken the press → refusal, even when the next round succeeds', async () => {
    const r = rig()
    void r.poller.start()
    await settle()
    const c = r.card()
    r.tg.errors.push(apiError(409))
    r.clock.advance(WAIT)
    await settle()
    // The ordinary back-off, then a clean round within the limit of the proof.
    r.clock.advance(1_000)
    await settle()
    expect(c.status()).toBe('timeout')
    expect(r.tg.calls.map((x) => x.timeout)).toEqual([25, 0, 0, 25])
  })

  test('429 during the proof: no request before retry_after is over, then the proof goes on', async () => {
    const r = rig()
    void r.poller.start()
    await settle()
    const c = r.card()
    r.tg.errors.push(apiError(429, 3))
    r.clock.advance(WAIT)
    await settle()
    r.clock.advance(2_999)
    await settle()
    expect(r.tg.calls).toHaveLength(2)
    expect(c.status()).toBeUndefined()
    r.clock.advance(600)
    await settle()
    expect(c.status()).toBe('silence_allow')
    expect(r.tg.calls[2]!.at - r.tg.calls[1]!.at).toBeGreaterThanOrEqual(3_000)
  })

  test('429 longer than the proof may take → refusal, and still nothing is sent early', async () => {
    const r = rig()
    void r.poller.start()
    await settle()
    const c = r.card()
    r.tg.errors.push(apiError(429, 60))
    r.clock.advance(WAIT)
    await settle()
    r.clock.advance(10_000)
    await settle()
    expect(c.status()).toBe('timeout')
    r.clock.advance(49_999)
    await settle()
    expect(r.tg.calls).toHaveLength(2)
  })

  test('two cards with close deadlines share one proof', async () => {
    const r = rig()
    void r.poller.start()
    await settle()
    const a = r.card()
    r.clock.advance(500)
    const b = r.card()
    // Both deadlines pass before the connection can be used again.
    r.clock.advance(WAIT - 500)
    r.clock.advance(500)
    await settle()
    expect([a.status(), b.status()]).toEqual(['silence_allow', 'silence_allow'])
    expect(r.tg.calls.map((x) => x.timeout)).toEqual([25, 0, 25])
    expect(r.tg.maxActive).toBe(1)
  })

  test('a round that started before the deadline of the second card is no proof for it', async () => {
    let release!: () => void
    const r = rig(() => new Promise<void>((done) => { release = done }))
    void r.poller.start()
    await settle()
    const a = r.card()
    r.clock.advance(500)
    const b = r.card()
    r.clock.advance(WAIT - 501)
    r.tg.queue.push({ update_id: 1, message: { text: 'hi' } } as unknown as Update)
    r.clock.advance(1)
    await settle()
    // The round of the first card is being handled when the second deadline comes.
    r.clock.advance(500)
    release()
    await settle()
    expect([a.status(), b.status()]).toEqual(['silence_allow', 'silence_allow'])
    expect(r.tg.calls.map((x) => x.timeout)).toEqual([25, 0, 0, 25])
  })

  test('the poller is stopped or never ran → refusal', async () => {
    const r = rig()
    const c = r.card()
    r.clock.advance(WAIT + 10_000)
    await settle()
    expect(c.status()).toBe('timeout')
    const s = rig()
    void s.poller.start()
    await settle()
    const d = s.card()
    void s.poller.stop()
    s.clock.advance(WAIT)
    await settle()
    expect(d.status()).toBe('timeout')
  })

  test('an update that arrives while the long poll is dropped is delivered exactly once', async () => {
    const r = rig()
    void r.poller.start()
    await settle()
    r.card()
    r.clock.advance(WAIT)
    r.tg.push(1, 'one')
    await settle()
    r.tg.push(2, 'two')
    await settle()
    expect(r.handled).toEqual([1, 2])
    expect(r.tg.maxActive).toBe(1)
  })
})

describe('grammY itself', () => {
  test('the dropped long poll really closes its HTTP request, and the short round is the proof', async () => {
    const seen: number[] = []
    let open = 0
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        const body = (await req.json()) as { timeout: number }
        seen.push(body.timeout)
        if (body.timeout > 0) {
          open++
          await new Promise<void>((r) => { req.signal.addEventListener('abort', () => r(), { once: true }) })
          open--
        }
        return Response.json({ ok: true, result: [] })
      },
    })
    try {
      const bot = new Bot(TOKEN, {
        client: { apiRoot: `http://127.0.0.1:${server.port}` },
        botInfo: { id: config.bot_id, is_bot: true, first_name: 'b', username: 'b' } as never,
      })
      const poller = new TelegramPoller({ bot, config, statePaths: paths, log, onUpdate: async () => {} })
      void poller.start()
      const until = async (c: () => boolean): Promise<void> => {
        const end = Date.now() + 3_000
        while (!c()) {
          if (Date.now() > end) throw new Error('timed out')
          await new Promise((r) => setTimeout(r, 2))
        }
      }
      await until(() => open === 1)
      expect(await poller.watchForPress()(new AbortController().signal)).toBe(true)
      expect(seen.slice(0, 2)).toEqual([25, 0])
      // Only the new long poll is open: the dropped one is gone on the server too.
      await until(() => seen.length === 3 && open === 1)
      void poller.stop()
    } finally {
      await server.stop(true)
    }
  })
})
