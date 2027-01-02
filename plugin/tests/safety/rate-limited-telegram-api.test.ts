// Tests for createRateLimitedTelegramApi — the wrapper that enforces
// per-chat FIFO ordering, a per-chat token bucket, a global token bucket,
// and 429 retry-after backoff on every outbound API call.
//
// The wrapper is transport-agnostic; we feed it a hand-rolled stub
// TelegramApi that records every call and can be programmed to throw
// grammY-shaped 429 errors. A fake clock + fake sleep give deterministic
// tests with no real wall-clock waits.

import { describe, expect, test } from 'bun:test'
import type {
  ChatAction,
  DownloadResult,
  EditOpts,
  SendDocumentOpts,
  SendMessageOpts,
  TelegramApi,
} from '../../src/channel/tools.js'
import type { Logger } from '../../src/log.js'
import {
  createRateLimitedTelegramApi,
  isFloodGateError,
  type RateLimitOptions,
} from '../../src/safety/rate-limited-telegram-api.js'

interface SentCall {
  method:
    | 'sendMessage'
    | 'editMessageText'
    | 'setMessageReaction'
    | 'sendChatAction'
    | 'sendDocument'
    | 'sendPhoto'
    | 'deleteMessage'
    | 'downloadFile'
    | 'answerGuestQuery'
  chatId?: string
  messageId?: number
  text?: string
  emoji?: string
  action?: ChatAction
  filePath?: string
  fileId?: string
  opts?: SendMessageOpts | EditOpts | SendDocumentOpts
  ts: number
}

class FakeClock {
  // ms since start of test. Tests advance by calling `tick(ms)`.
  private t = 0
  now = (): number => this.t
  // Pending sleep resolvers, keyed by absolute wake time.
  private pending: Array<{ wakeAt: number; resolve: () => void }> = []
  sleep = (ms: number): Promise<void> => {
    if (ms <= 0) return Promise.resolve()
    return new Promise<void>((resolve) => {
      this.pending.push({ wakeAt: this.t + ms, resolve })
    })
  }
  async tick(ms: number): Promise<void> {
    this.t += ms
    // Resolve any sleeps whose wake time has passed. Resolve in order so
    // FIFO ordering is preserved.
    const due = this.pending
      .filter((p) => p.wakeAt <= this.t)
      .sort((a, b) => a.wakeAt - b.wakeAt)
    this.pending = this.pending.filter((p) => p.wakeAt > this.t)
    for (const p of due) p.resolve()
    // Yield to event loop so resolved promises propagate.
    await flushMicrotasks()
  }
}

// Drain microtask queue so awaiting code can advance.
function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

// Build a grammY-shaped 429 error.
function make429Error(retryAfter: number | undefined): Error {
  const err = new Error('Too Many Requests') as Error & {
    error_code: number
    parameters: { retry_after?: number }
  }
  err.error_code = 429
  err.parameters = retryAfter !== undefined ? { retry_after: retryAfter } : {}
  return err
}

interface StubApi {
  api: TelegramApi
  calls: SentCall[]
  // Programmed errors per method/chat. When an error is set, the next
  // matching call throws it and the entry is consumed.
  queueError(method: SentCall['method'], err: Error): void
}

function makeStubApi(clock: FakeClock): StubApi {
  const calls: SentCall[] = []
  const errorQueue: Map<SentCall['method'], Error[]> = new Map()
  const maybeThrow = (method: SentCall['method']): void => {
    const list = errorQueue.get(method)
    if (list && list.length > 0) {
      const err = list.shift()
      if (err) throw err
    }
  }
  const api: TelegramApi = {
    async sendMessage(chatId, text, opts) {
      maybeThrow('sendMessage')
      calls.push({ method: 'sendMessage', chatId, text, opts, ts: clock.now() })
      return { message_id: calls.length }
    },
    async sendRichMessage(_chatId, _rawMarkdown, _opts) {
      // Pass-through stub; the rich path's own coverage lives in
      // tests/safety/rich-path.test.ts. Routes through the same enqueue here.
      maybeThrow('sendMessage')
      return { message_id: calls.length + 1 }
    },
    async editRichMessage() { return { fallback: true } as const },
    async editMessageText(chatId, messageId, text, opts) {
      maybeThrow('editMessageText')
      calls.push({ method: 'editMessageText', chatId, messageId, text, opts, ts: clock.now() })
    },
    async setMessageReaction(chatId, messageId, emoji) {
      maybeThrow('setMessageReaction')
      calls.push({ method: 'setMessageReaction', chatId, messageId, emoji, ts: clock.now() })
    },
    async sendChatAction(chatId, action) {
      maybeThrow('sendChatAction')
      calls.push({ method: 'sendChatAction', chatId, action, ts: clock.now() })
    },
    async sendDocument(chatId, filePath, opts) {
      maybeThrow('sendDocument')
      calls.push({ method: 'sendDocument', chatId, filePath, opts, ts: clock.now() })
      return { message_id: calls.length }
    },
    async sendPhoto(chatId, filePath, opts) {
      maybeThrow('sendPhoto')
      calls.push({ method: 'sendPhoto', chatId, filePath, opts, ts: clock.now() })
      return { message_id: calls.length }
    },
    async downloadFile(fileId, _destDir) {
      maybeThrow('downloadFile')
      calls.push({ method: 'downloadFile', fileId, ts: clock.now() })
      return { path: '/tmp/x', size: 0 } satisfies DownloadResult
    },
    async deleteMessage(chatId, messageId) {
      maybeThrow('deleteMessage')
      calls.push({ method: 'deleteMessage', chatId, messageId, ts: clock.now() })
    },
    async sendWidget() { return { message_id: 0 } },
    async editWidgetData() {},
    async answerGuestQuery(_guestQueryId, text, _opts) {
      maybeThrow('answerGuestQuery')
      calls.push({ method: 'answerGuestQuery', text, ts: clock.now() })
    },
  }
  return {
    api,
    calls,
    queueError(method, err) {
      const list = errorQueue.get(method) ?? []
      list.push(err)
      errorQueue.set(method, list)
    },
  }
}

const stubLog: Logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
}

function defaultOpts(clock: FakeClock): RateLimitOptions {
  return {
    perChatRefillPerSec: 1,
    perChatBurstCapacity: 3,
    globalRefillPerSec: 25,
    globalBurstCapacity: 25,
    maxRetries: 3,
    jitterMaxMs: 0, // deterministic
    now: clock.now,
    sleep: clock.sleep,
  }
}

describe('createRateLimitedTelegramApi — per-chat token bucket', () => {
  test('single send passes through immediately', async () => {
    const clock = new FakeClock()
    const stub = makeStubApi(clock)
    const api = createRateLimitedTelegramApi(stub.api, stubLog, defaultOpts(clock))
    const result = await api.sendMessage('100', 'hi', {})
    expect(result.message_id).toBe(1)
    expect(stub.calls.length).toBe(1)
    expect(stub.calls[0]?.ts).toBe(0)
  })

  test('first 3 sends to same chat consume burst capacity without waiting', async () => {
    const clock = new FakeClock()
    const stub = makeStubApi(clock)
    const api = createRateLimitedTelegramApi(stub.api, stubLog, defaultOpts(clock))
    await Promise.all([
      api.sendMessage('100', 'a', {}),
      api.sendMessage('100', 'b', {}),
      api.sendMessage('100', 'c', {}),
    ])
    expect(stub.calls.map((c) => c.text)).toEqual(['a', 'b', 'c'])
    expect(stub.calls.every((c) => c.ts === 0)).toBe(true)
  })

  test('4th send to same chat waits for refill (1s)', async () => {
    const clock = new FakeClock()
    const stub = makeStubApi(clock)
    const api = createRateLimitedTelegramApi(stub.api, stubLog, defaultOpts(clock))
    // Drain the burst.
    await api.sendMessage('100', 'a', {})
    await api.sendMessage('100', 'b', {})
    await api.sendMessage('100', 'c', {})
    expect(stub.calls.length).toBe(3)
    // Fourth send must wait ~1000ms for refill.
    const p = api.sendMessage('100', 'd', {})
    await flushMicrotasks()
    expect(stub.calls.length).toBe(3) // still queued
    await clock.tick(999)
    expect(stub.calls.length).toBe(3)
    await clock.tick(1)
    await p
    expect(stub.calls.length).toBe(4)
    expect(stub.calls[3]?.text).toBe('d')
  })

  test('sends to different chats run in parallel up to global cap', async () => {
    const clock = new FakeClock()
    const stub = makeStubApi(clock)
    const api = createRateLimitedTelegramApi(stub.api, stubLog, defaultOpts(clock))
    // 5 different chats — global cap is 25, per-chat each gets a fresh
    // bucket, so all 5 should fire at t=0.
    await Promise.all([
      api.sendMessage('100', 'a', {}),
      api.sendMessage('200', 'b', {}),
      api.sendMessage('300', 'c', {}),
      api.sendMessage('400', 'd', {}),
      api.sendMessage('500', 'e', {}),
    ])
    expect(stub.calls.length).toBe(5)
    expect(stub.calls.every((c) => c.ts === 0)).toBe(true)
  })

  test('FIFO order preserved within a single chat under concurrency', async () => {
    const clock = new FakeClock()
    const stub = makeStubApi(clock)
    const api = createRateLimitedTelegramApi(stub.api, stubLog, defaultOpts(clock))
    // Fire 5 sends concurrently — first 3 burst through, 4th waits 1s, 5th waits 2s.
    const p = Promise.all([
      api.sendMessage('100', '1', {}),
      api.sendMessage('100', '2', {}),
      api.sendMessage('100', '3', {}),
      api.sendMessage('100', '4', {}),
      api.sendMessage('100', '5', {}),
    ])
    await flushMicrotasks()
    expect(stub.calls.length).toBe(3)
    await clock.tick(1000)
    expect(stub.calls.length).toBe(4)
    await clock.tick(1000)
    await p
    expect(stub.calls.length).toBe(5)
    expect(stub.calls.map((c) => c.text)).toEqual(['1', '2', '3', '4', '5'])
  })
})

describe('createRateLimitedTelegramApi — global token bucket', () => {
  test('global cap caps parallel sends across chats', async () => {
    const clock = new FakeClock()
    const stub = makeStubApi(clock)
    const opts = defaultOpts(clock)
    opts.globalBurstCapacity = 2
    opts.globalRefillPerSec = 1
    const api = createRateLimitedTelegramApi(stub.api, stubLog, opts)
    // 3 different chats, each chat has fresh per-chat bucket. Global cap=2
    // means only 2 fire at t=0; the third waits 1s for global refill.
    const p = Promise.all([
      api.sendMessage('100', 'a', {}),
      api.sendMessage('200', 'b', {}),
      api.sendMessage('300', 'c', {}),
    ])
    await flushMicrotasks()
    expect(stub.calls.length).toBe(2)
    await clock.tick(1000)
    await p
    expect(stub.calls.length).toBe(3)
  })

  test('answerGuestQuery bypasses the send bucket but retries on 429', async () => {
    const clock = new FakeClock()
    const stub = makeStubApi(clock)
    const opts = defaultOpts(clock)
    opts.perChatBurstCapacity = 1
    const api = createRateLimitedTelegramApi(stub.api, stubLog, opts)
    // Exhaust the per-chat bucket — guest answers must not care (no chat).
    await api.sendMessage('100', 'a', {})
    stub.queueError('answerGuestQuery', make429Error(1))
    const p = api.answerGuestQuery('gq', 'ответ', {})
    await flushMicrotasks()
    await clock.tick(1200)
    await p
    expect(stub.calls.filter((c) => c.method === 'answerGuestQuery').length).toBe(1)
  })
})

describe('createRateLimitedTelegramApi — guest answers', () => {
  test('a ban met in one chat does not hold the guest answers of another', async () => {
    const clock = new FakeClock()
    const stub = makeStubApi(clock)
    const api = createRateLimitedTelegramApi(stub.api, stubLog, defaultOpts(clock))
    stub.queueError('answerGuestQuery', make429Error(600))
    await expect(api.answerGuestQuery('q1', 'a', { chat_id: '-1' })).rejects.toMatchObject({ error_code: 429 })
    await api.answerGuestQuery('q2', 'b', { chat_id: '-2' })
    expect(stub.calls.length).toBe(1)
    // The banned chat itself is still spared the call.
    await expect(api.answerGuestQuery('q3', 'c', { chat_id: '-1' })).rejects.toMatchObject({ flood_gate: true })
  })
})

describe('createRateLimitedTelegramApi — 429 retry-after', () => {
  test('429 with retry_after triggers single backoff and retries', async () => {
    const clock = new FakeClock()
    const stub = makeStubApi(clock)
    const api = createRateLimitedTelegramApi(stub.api, stubLog, defaultOpts(clock))
    stub.queueError('sendMessage', make429Error(2))
    const p = api.sendMessage('100', 'hi', {})
    await flushMicrotasks()
    // First call threw 429 — no recorded call yet (error path skips push).
    expect(stub.calls.length).toBe(0)
    // Advance < retry_after — still waiting.
    await clock.tick(1999)
    expect(stub.calls.length).toBe(0)
    await clock.tick(1)
    const r = await p
    expect(stub.calls.length).toBe(1)
    expect(r.message_id).toBe(1)
  })

  test('429 without retry_after falls back to 1s', async () => {
    const clock = new FakeClock()
    const stub = makeStubApi(clock)
    const api = createRateLimitedTelegramApi(stub.api, stubLog, defaultOpts(clock))
    stub.queueError('sendMessage', make429Error(undefined))
    const p = api.sendMessage('100', 'hi', {})
    await flushMicrotasks()
    await clock.tick(999)
    expect(stub.calls.length).toBe(0)
    await clock.tick(1)
    await p
    expect(stub.calls.length).toBe(1)
  })

  test('two consecutive 429s succeed on the third attempt', async () => {
    const clock = new FakeClock()
    const stub = makeStubApi(clock)
    const api = createRateLimitedTelegramApi(stub.api, stubLog, defaultOpts(clock))
    stub.queueError('sendMessage', make429Error(1))
    stub.queueError('sendMessage', make429Error(2))
    const p = api.sendMessage('100', 'hi', {})
    await flushMicrotasks()
    await clock.tick(1000) // first retry-after
    await flushMicrotasks()
    await clock.tick(2000) // second retry-after
    await p
    expect(stub.calls.length).toBe(1)
  })

  test('after maxRetries 429s, error propagates', async () => {
    const clock = new FakeClock()
    const stub = makeStubApi(clock)
    const opts = defaultOpts(clock)
    opts.maxRetries = 2
    const api = createRateLimitedTelegramApi(stub.api, stubLog, opts)
    stub.queueError('sendMessage', make429Error(1))
    stub.queueError('sendMessage', make429Error(1))
    const p = api.sendMessage('100', 'hi', {}).catch((e: unknown) => e)
    await flushMicrotasks()
    await clock.tick(1000)
    await flushMicrotasks()
    const result = await p
    expect(result).toBeInstanceOf(Error)
    expect((result as { error_code?: number }).error_code).toBe(429)
    expect(stub.calls.length).toBe(0)
  })

  test('non-429 errors propagate immediately without retry', async () => {
    const clock = new FakeClock()
    const stub = makeStubApi(clock)
    const api = createRateLimitedTelegramApi(stub.api, stubLog, defaultOpts(clock))
    const err = new Error('boom') as Error & { error_code?: number }
    err.error_code = 400
    stub.queueError('sendMessage', err)
    await expect(api.sendMessage('100', 'hi', {})).rejects.toMatchObject({ message: 'boom' })
    expect(stub.calls.length).toBe(0)
  })

  test('429 on editMessageText also retries (lighter bucket)', async () => {
    const clock = new FakeClock()
    const stub = makeStubApi(clock)
    const api = createRateLimitedTelegramApi(stub.api, stubLog, defaultOpts(clock))
    stub.queueError('editMessageText', make429Error(1))
    const p = api.editMessageText('100', 42, 'edited', {})
    await flushMicrotasks()
    await clock.tick(1000)
    await p
    expect(stub.calls.length).toBe(1)
  })
})

describe('createRateLimitedTelegramApi — retry_after clamp & edge values', () => {
  test('retry_after over 60s is not slept on: the 429 surfaces at once', async () => {
    const clock = new FakeClock()
    const stub = makeStubApi(clock)
    const api = createRateLimitedTelegramApi(stub.api, stubLog, defaultOpts(clock))
    stub.queueError('sendMessage', make429Error(300))
    // Sleeping 60s into a 300s (or 7h) ban only queues doomed retries —
    // the caller sees the 429 immediately, no virtual time passes.
    await expect(api.sendMessage('100', 'hi', {})).rejects.toMatchObject({ error_code: 429 })
    expect(stub.calls.length).toBe(0)
    expect(clock.now()).toBe(0)
  })

  test('retry_after = 0 is treated as 1s fallback', async () => {
    const clock = new FakeClock()
    const stub = makeStubApi(clock)
    const api = createRateLimitedTelegramApi(stub.api, stubLog, defaultOpts(clock))
    stub.queueError('sendMessage', make429Error(0))
    const p = api.sendMessage('100', 'hi', {})
    await flushMicrotasks()
    await clock.tick(1000)
    await p
    expect(stub.calls.length).toBe(1)
  })

  test('FIFO: second send waits for first retry to finish, then runs in order', async () => {
    const clock = new FakeClock()
    const stub = makeStubApi(clock)
    const api = createRateLimitedTelegramApi(stub.api, stubLog, defaultOpts(clock))
    // First call gets a 429 (retry_after=1), then succeeds.
    stub.queueError('sendMessage', make429Error(1))
    const p = Promise.all([
      api.sendMessage('100', 'first', {}),
      api.sendMessage('100', 'second', {}),
    ])
    await flushMicrotasks()
    // First call threw 429; second is still waiting on the chat tail.
    expect(stub.calls.length).toBe(0)
    await clock.tick(1000)
    await p
    expect(stub.calls.map((c) => c.text)).toEqual(['first', 'second'])
  })
})

describe('createRateLimitedTelegramApi — pass-through methods', () => {
  test('downloadFile is not rate-limited', async () => {
    const clock = new FakeClock()
    const stub = makeStubApi(clock)
    const api = createRateLimitedTelegramApi(stub.api, stubLog, defaultOpts(clock))
    // 10 parallel downloads should all fire at t=0.
    await Promise.all(
      Array.from({ length: 10 }, () => api.downloadFile('f', '/tmp')),
    )
    expect(stub.calls.length).toBe(10)
    expect(stub.calls.every((c) => c.ts === 0)).toBe(true)
  })

  test('editMessageText does not consume the per-chat send bucket', async () => {
    const clock = new FakeClock()
    const stub = makeStubApi(clock)
    const opts = defaultOpts(clock)
    opts.perChatBurstCapacity = 1
    const api = createRateLimitedTelegramApi(stub.api, stubLog, opts)
    // Use up the per-chat send bucket.
    await api.sendMessage('100', 'a', {})
    // Now do many edits — they must not be throttled by the send bucket.
    await Promise.all(
      Array.from({ length: 5 }, () => api.editMessageText('100', 42, 'edit', {})),
    )
    expect(stub.calls.filter((c) => c.method === 'editMessageText').length).toBe(5)
  })

  test('setMessageReaction is not gated by send bucket', async () => {
    const clock = new FakeClock()
    const stub = makeStubApi(clock)
    const opts = defaultOpts(clock)
    opts.perChatBurstCapacity = 1
    const api = createRateLimitedTelegramApi(stub.api, stubLog, opts)
    await api.sendMessage('100', 'a', {})
    await Promise.all(
      Array.from({ length: 5 }, () => api.setMessageReaction('100', 42, 'eyes')),
    )
    expect(stub.calls.filter((c) => c.method === 'setMessageReaction').length).toBe(5)
  })

  test('sendDocument and sendPhoto share the per-chat send bucket', async () => {
    const clock = new FakeClock()
    const stub = makeStubApi(clock)
    const opts = defaultOpts(clock)
    opts.perChatBurstCapacity = 2
    const api = createRateLimitedTelegramApi(stub.api, stubLog, opts)
    // Fire send + document + photo — third must wait since burst=2.
    const p = Promise.all([
      api.sendMessage('100', 'a', {}),
      api.sendDocument('100', '/tmp/d.pdf', {}),
      api.sendPhoto('100', '/tmp/p.jpg', {}),
    ])
    await flushMicrotasks()
    expect(stub.calls.length).toBe(2)
    await clock.tick(1000)
    await p
    expect(stub.calls.length).toBe(3)
  })
})

describe('createRateLimitedTelegramApi — bot-wide flood gate', () => {
  const BAN_S = 7 * 3600

  test('background edit 429: one attempt, no retry sleep, real retry_after surfaces', async () => {
    const clock = new FakeClock()
    const stub = makeStubApi(clock)
    const api = createRateLimitedTelegramApi(stub.api, stubLog, defaultOpts(clock))
    stub.queueError('editMessageText', make429Error(BAN_S))
    await expect(
      api.editMessageText('100', 1, 'x', { background: true }),
    ).rejects.toMatchObject({ error_code: 429, parameters: { retry_after: BAN_S } })
    // No virtual time consumed → no sleep-and-retry happened.
    expect(clock.now()).toBe(0)
  })

  test('while the gate is closed, background calls are skipped without touching the API', async () => {
    const clock = new FakeClock()
    const stub = makeStubApi(clock)
    const api = createRateLimitedTelegramApi(stub.api, stubLog, defaultOpts(clock))
    stub.queueError('editMessageText', make429Error(BAN_S))
    await expect(api.editMessageText('100', 1, 'x', { background: true })).rejects.toBeDefined()

    // 1h later — still inside the real (uncapped) 7h window.
    await clock.tick(3600_000)
    const err = await api
      .editMessageText('100', 1, 'y', { background: true })
      .catch((e: unknown) => e)
    expect(isFloodGateError(err)).toBe(true)
    expect((err as { parameters: { retry_after: number } }).parameters.retry_after).toBe(BAN_S - 3600)
    await expect(api.sendChatAction('100', 'typing')).rejects.toMatchObject({ flood_gate: true })
    await expect(
      api.sendMessage('100', 'mirror', { background: true }),
    ).rejects.toMatchObject({ flood_gate: true })
    expect(stub.calls.length).toBe(0)

    // Gate opens at retry_after → background traffic flows again.
    await clock.tick((BAN_S - 3600) * 1000)
    await api.editMessageText('100', 1, 'z', { background: true })
    expect(stub.calls.map((c) => c.method)).toEqual(['editMessageText'])
  })

  test('background rich edit and delete (the live message) obey the gate and are never retried', async () => {
    const clock = new FakeClock()
    const stub = makeStubApi(clock)
    let richAttempts = 0
    const withRich: TelegramApi = {
      ...stub.api,
      async editRichMessage() {
        richAttempts += 1
        if (richAttempts === 1) throw make429Error(120)
        return { ok: true } as const
      },
    }
    const api = createRateLimitedTelegramApi(withRich, stubLog, defaultOpts(clock))

    // Its own 429: one attempt, no sleep, and the gate closes.
    await expect(
      api.editRichMessage('100', 1, 'fold', { background: true }),
    ).rejects.toMatchObject({ error_code: 429, parameters: { retry_after: 120 } })
    expect(clock.now()).toBe(0)
    expect(richAttempts).toBe(1)

    // Gate closed: both background calls are skipped without touching the API.
    await expect(
      api.editRichMessage('100', 1, 'fold', { background: true }),
    ).rejects.toMatchObject({ flood_gate: true })
    await expect(
      api.deleteMessage('100', 1, { background: true }),
    ).rejects.toMatchObject({ flood_gate: true })
    expect(richAttempts).toBe(1)
    expect(stub.calls.length).toBe(0)

    // A user-facing delete is not a background call and still goes out.
    await api.deleteMessage('100', 2)
    expect(stub.calls.map((c) => c.method)).toEqual(['deleteMessage'])
  })

  test('user-facing sends still go out while the gate is closed, with a single attempt', async () => {
    const clock = new FakeClock()
    const stub = makeStubApi(clock)
    let attempts = 0
    const counting: TelegramApi = {
      ...stub.api,
      async sendMessage(chatId, text, opts) {
        attempts += 1
        return stub.api.sendMessage(chatId, text, opts)
      },
    }
    const api = createRateLimitedTelegramApi(counting, stubLog, defaultOpts(clock))
    stub.queueError('editMessageText', make429Error(BAN_S))
    await expect(api.editMessageText('100', 1, 'x', { background: true })).rejects.toBeDefined()

    // A reply is attempted (not skipped) …
    await api.sendMessage('100', 'reply', {})
    expect(attempts).toBe(1)
    // … but a 429 on it is not retried while the gate is closed.
    stub.queueError('sendMessage', make429Error(5))
    await expect(api.sendMessage('100', 'reply 2', {})).rejects.toMatchObject({ error_code: 429 })
    expect(attempts).toBe(2)
    expect(clock.now()).toBe(0)
  })

  test('a 429 on a user-facing call also closes the gate for background calls', async () => {
    const clock = new FakeClock()
    const stub = makeStubApi(clock)
    const api = createRateLimitedTelegramApi(stub.api, stubLog, defaultOpts(clock))
    stub.queueError('sendMessage', make429Error(BAN_S))
    await expect(api.sendMessage('100', 'hi', {})).rejects.toMatchObject({ error_code: 429 })
    await expect(
      api.editMessageText('100', 1, 'x', { background: true }),
    ).rejects.toMatchObject({ flood_gate: true })
    expect(stub.calls.length).toBe(0)
  })
})
