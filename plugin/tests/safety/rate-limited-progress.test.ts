// Progress calls (the live message) and the foreground queue of the
// rate-limited Telegram wrapper (review 4bfc, B1 + B2).
//
// A progress call lives OUTSIDE the per-chat foreground queue: it goes out
// only when no reply waits and the chat has spare budget, it never takes a
// token a reply needs, and a reply never waits for one in flight. Its own 429
// silences progress (and other background calls) for retry_after and changes
// nothing for a reply: no wait before its first attempt, all its attempts.

import { describe, expect, test } from 'bun:test'

import type { TelegramApi } from '../../src/channel/tools.js'
import type { Logger } from '../../src/log.js'
import {
  createRateLimitedTelegramApi,
  isFloodGateError,
  isProgressBusyError,
  type RateLimitOptions,
} from '../../src/safety/rate-limited-telegram-api.js'

const CHAT = '100'
const PROGRESS = { background: true, progress: true } as const

class FakeClock {
  private t = 0
  private pending: Array<{ wakeAt: number; resolve: () => void }> = []
  now = (): number => this.t
  sleep = (ms: number): Promise<void> => {
    if (ms <= 0) return Promise.resolve()
    return new Promise<void>((resolve) => {
      this.pending.push({ wakeAt: this.t + ms, resolve })
    })
  }
  // Move time forward in small steps so chained sleeps wake at their own time.
  async tick(ms: number): Promise<void> {
    const target = this.t + ms
    for (;;) {
      await flush()
      const next = this.pending.map((p) => p.wakeAt).sort((a, b) => a - b)[0]
      if (next === undefined || next > target) break
      this.t = Math.max(this.t, next)
      const due = this.pending.filter((p) => p.wakeAt <= this.t)
      this.pending = this.pending.filter((p) => p.wakeAt > this.t)
      for (const p of due) p.resolve()
    }
    this.t = target
    await flush()
  }
}

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

function make429(retryAfter: number): Error {
  const err = new Error('Too Many Requests') as Error & {
    error_code: number
    parameters: { retry_after: number }
  }
  err.error_code = 429
  err.parameters = { retry_after: retryAfter }
  return err
}

interface Sent {
  method: string
  text: string
  ts: number
}

interface Stub {
  api: TelegramApi
  sent: Sent[]
  // Errors thrown by the next calls of a method, oldest first.
  errors: Map<string, Error[]>
  // When set, a call whose text matches waits for the promise.
  hold: { text: string; gate: Promise<void> } | null
}

function makeStub(clock: FakeClock): Stub {
  const stub: Stub = { api: undefined as unknown as TelegramApi, sent: [], errors: new Map(), hold: null }
  const run = async (method: string, text: string): Promise<void> => {
    stub.sent.push({ method, text, ts: clock.now() })
    if (stub.hold !== null && stub.hold.text === text) await stub.hold.gate
    const err = stub.errors.get(method)?.shift()
    if (err !== undefined) throw err
  }
  const unused = (): never => {
    throw new Error('not used in this test')
  }
  stub.api = {
    async sendMessage(_chat, text) {
      await run('sendMessage', text)
      return { message_id: stub.sent.length }
    },
    async editMessageText(_chat, _id, text) {
      await run('editMessageText', text)
    },
    async editRichMessage(_chat, _id, text) {
      await run('editRichMessage', text)
      return { ok: true } as const
    },
    async deleteMessage() {
      await run('deleteMessage', '')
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
  return stub
}

const log: Logger = { debug() {}, info() {}, warn() {}, error() {} }

function opts(clock: FakeClock): RateLimitOptions {
  return {
    perChatRefillPerSec: 1,
    perChatBurstCapacity: 3,
    globalRefillPerSec: 25,
    globalBurstCapacity: 25,
    maxRetries: 3,
    jitterMaxMs: 0,
    now: clock.now,
    sleep: clock.sleep,
  }
}

function queueError(stub: Stub, method: string, err: Error): void {
  stub.errors.set(method, [...(stub.errors.get(method) ?? []), err])
}

// A burst of replies around live-message traffic; returns when each reply
// reached the transport.
async function replyBurstTimes(withProgress: boolean): Promise<number[]> {
  const clock = new FakeClock()
  const stub = makeStub(clock)
  const api = createRateLimitedTelegramApi(stub.api, log, opts(clock))
  const swallow = (p: Promise<unknown>): void => {
    void p.catch(() => {})
  }
  if (withProgress) {
    // The live message opens and is edited right before the burst.
    swallow(api.sendMessage(CHAT, 'progress', PROGRESS))
    swallow(api.editMessageText(CHAT, 1, 'progress edit', PROGRESS))
  }
  const replies: Array<Promise<unknown>> = []
  for (let i = 0; i < 6; i++) replies.push(api.sendMessage(CHAT, `reply ${i}`, {}))
  for (let step = 0; step < 8; step++) {
    if (withProgress) {
      // The live message keeps trying while the burst drains.
      swallow(api.editMessageText(CHAT, 1, `progress edit ${step}`, PROGRESS))
      swallow(api.editRichMessage(CHAT, 1, `fold ${step}`, PROGRESS))
      swallow(api.sendMessage(CHAT, `progress ${step}`, PROGRESS))
    }
    await clock.tick(500)
  }
  await Promise.all(replies)
  return stub.sent.filter((c) => c.text.startsWith('reply')).map((c) => c.ts)
}

describe('rate-limited Telegram API: progress calls stay out of the foreground queue (B1)', () => {
  test('a burst of replies has the same timing with progress on and off', async () => {
    const off = await replyBurstTimes(false)
    const on = await replyBurstTimes(true)
    expect(off).toEqual([0, 0, 0, 1000, 2000, 3000])
    expect(on).toEqual(off)
  })

  test('a delete with ignoreBudget goes right after a reply; without it, it is refused', async () => {
    const clock = new FakeClock()
    const api = createRateLimitedTelegramApi(makeStub(clock).api, log, opts(clock))
    await api.sendMessage(CHAT, 'reply', {})
    const refused = await api.deleteMessage(CHAT, 1, PROGRESS).catch((err: unknown) => err)
    expect(isProgressBusyError(refused)).toBe(true)
    await api.deleteMessage(CHAT, 1, { ...PROGRESS, ignoreBudget: true })
  })

  test('a delete with ignoreBudget goes while a reply hangs', async () => {
    const clock = new FakeClock()
    const stub = makeStub(clock)
    const api = createRateLimitedTelegramApi(stub.api, log, opts(clock))
    stub.hold = { text: 'reply', gate: new Promise<void>(() => {}) }
    void api.sendMessage(CHAT, 'reply', {})
    await flush()
    await api.deleteMessage(CHAT, 1, { ...PROGRESS, ignoreBudget: true })
  })

  test('a reply does not wait for a progress send in flight', async () => {
    const clock = new FakeClock()
    const stub = makeStub(clock)
    const api = createRateLimitedTelegramApi(stub.api, log, opts(clock))
    let release!: () => void
    stub.hold = { text: 'progress', gate: new Promise<void>((r) => { release = r }) }

    const progress = api.sendMessage(CHAT, 'progress', PROGRESS)
    await flush()
    await api.sendMessage(CHAT, 'reply', {})
    // The reply reached the transport while the progress send still hangs.
    expect(stub.sent.map((c) => c.text)).toEqual(['progress', 'reply'])
    release()
    await progress
  })

  test('a progress call is skipped locally while a reply waits', async () => {
    const clock = new FakeClock()
    const stub = makeStub(clock)
    const api = createRateLimitedTelegramApi(stub.api, log, opts(clock))
    const replies = [0, 1, 2, 3].map((i) => api.sendMessage(CHAT, `reply ${i}`, {}))
    await flush()
    // Three went out; the fourth waits for a token.
    expect(stub.sent.length).toBe(3)

    for (const call of [
      api.sendMessage(CHAT, 'progress', PROGRESS),
      api.editMessageText(CHAT, 1, 'progress', PROGRESS),
      api.editRichMessage(CHAT, 1, 'progress', PROGRESS),
      api.deleteMessage(CHAT, 1, PROGRESS),
    ]) {
      const err = await call.catch((e: unknown) => e)
      expect(isProgressBusyError(err)).toBe(true)
    }
    expect(stub.sent.length).toBe(3)
    await clock.tick(1000)
    await Promise.all(replies)
  })

  test('a progress call needs spare budget and takes no token a reply needs', async () => {
    const clock = new FakeClock()
    const stub = makeStub(clock)
    const api = createRateLimitedTelegramApi(stub.api, log, opts(clock))
    await api.sendMessage(CHAT, 'reply 0', {})
    // One token of three is spent: no spare budget for the live message.
    const busy = await api.sendMessage(CHAT, 'progress', PROGRESS).catch((e: unknown) => e)
    expect(isProgressBusyError(busy)).toBe(true)

    await clock.tick(1000)
    await api.sendMessage(CHAT, 'progress', PROGRESS)
    await api.editMessageText(CHAT, 1, 'progress', PROGRESS)
    // The full burst is still there for replies.
    await Promise.all([1, 2, 3].map((i) => api.sendMessage(CHAT, `reply ${i}`, {})))
    expect(stub.sent.filter((c) => c.text.startsWith('reply')).map((c) => c.ts)).toEqual([0, 1000, 1000, 1000])
  })
})

describe('rate-limited Telegram API: a 429 on a progress call (B2)', () => {
  test('silences progress for retry_after without touching the API', async () => {
    const clock = new FakeClock()
    const stub = makeStub(clock)
    const api = createRateLimitedTelegramApi(stub.api, log, opts(clock))
    queueError(stub, 'editRichMessage', make429(5))
    await expect(api.editRichMessage(CHAT, 1, 'fold', PROGRESS)).rejects.toMatchObject({
      error_code: 429,
      parameters: { retry_after: 5 },
    })
    expect(clock.now()).toBe(0)

    await clock.tick(4000)
    const skipped = await api.editMessageText(CHAT, 1, 'x', PROGRESS).catch((e: unknown) => e)
    expect(isFloodGateError(skipped)).toBe(true)
    expect(stub.sent.length).toBe(1)

    await clock.tick(1000)
    await api.editMessageText(CHAT, 1, 'y', PROGRESS)
    expect(stub.sent.length).toBe(2)
  })

  test('a reply after it goes out at once and keeps its full number of attempts', async () => {
    const clock = new FakeClock()
    const stub = makeStub(clock)
    const api = createRateLimitedTelegramApi(stub.api, log, opts(clock))
    queueError(stub, 'editRichMessage', make429(1))
    await expect(api.editRichMessage(CHAT, 1, 'fold', PROGRESS)).rejects.toMatchObject({ error_code: 429 })

    // The reply itself is refused twice and must still be delivered: three
    // attempts, exactly as without the live message.
    queueError(stub, 'sendMessage', make429(1))
    queueError(stub, 'sendMessage', make429(1))
    let delivered = false
    const reply = api.sendMessage(CHAT, 'reply', {}).then(() => { delivered = true })
    await flush()
    // The first attempt does not wait for the retry_after of the fold.
    expect(stub.sent.filter((c) => c.text === 'reply').map((c) => c.ts)).toEqual([0])
    await clock.tick(5000)
    await reply
    expect(delivered).toBe(true)
    expect(stub.sent.filter((c) => c.text === 'reply').map((c) => c.ts)).toEqual([0, 1000, 2000])
  })

  // Review ctl13 (B2), second case.
  test('a long 429 on a fold leaves a reply all its attempts', async () => {
    const clock = new FakeClock()
    const stub = makeStub(clock)
    const api = createRateLimitedTelegramApi(stub.api, log, opts(clock))
    queueError(stub, 'editRichMessage', make429(61))
    await api.editRichMessage(CHAT, 1, 'fold', PROGRESS).catch(() => {})
    queueError(stub, 'sendMessage', make429(1))
    const reply = api.sendMessage(CHAT, 'reply', {})
    await clock.tick(3000)
    await expect(reply).resolves.toMatchObject({ message_id: expect.any(Number) })
    expect(stub.sent.filter((c) => c.text === 'reply').map((c) => c.ts)).toEqual([0, 1000])
    // Progress itself stays silent for the whole ban.
    const skipped = await api.editMessageText(CHAT, 1, 'x', PROGRESS).catch((e: unknown) => e)
    expect(isFloodGateError(skipped)).toBe(true)
  })

  test('a long 429 on a reply: later replies are refused locally until it ends (#123)', async () => {
    const clock = new FakeClock()
    const stub = makeStub(clock)
    const api = createRateLimitedTelegramApi(stub.api, log, opts(clock))
    queueError(stub, 'sendMessage', make429(61))
    await api.sendMessage(CHAT, 'first', {}).catch(() => {})
    await expect(api.sendMessage(CHAT, 'second', {})).rejects.toMatchObject({
      flood_gate: true,
      parameters: { retry_after: 61 },
    })
    expect(stub.sent.filter((c) => c.text === 'second').length).toBe(0)
    await clock.tick(61_000)
    await api.sendMessage(CHAT, 'third', {})
    expect(stub.sent.filter((c) => c.text === 'third').length).toBe(1)
  })

  test('the review case: fold 429, then a 429 on the first reply attempt, the reply arrives on the second', async () => {
    const clock = new FakeClock()
    const stub = makeStub(clock)
    const api = createRateLimitedTelegramApi(stub.api, log, opts(clock))
    queueError(stub, 'editRichMessage', make429(1))
    await api.editRichMessage(CHAT, 1, 'fold', PROGRESS).catch(() => {})
    queueError(stub, 'sendMessage', make429(1))
    const reply = api.sendMessage(CHAT, 'reply', {})
    await clock.tick(3000)
    await expect(reply).resolves.toMatchObject({ message_id: expect.any(Number) })
  })

  test('a long ban from a progress call is not slept on: the reply goes out at once', async () => {
    const clock = new FakeClock()
    const stub = makeStub(clock)
    const api = createRateLimitedTelegramApi(stub.api, log, opts(clock))
    queueError(stub, 'editMessageText', make429(3600))
    await api.editMessageText(CHAT, 1, 'x', PROGRESS).catch(() => {})
    await api.sendMessage(CHAT, 'reply', {})
    expect(stub.sent.filter((c) => c.text === 'reply').map((c) => c.ts)).toEqual([0])
  })
})
