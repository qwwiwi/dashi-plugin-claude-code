// Outbound rate-limit wrapper around TelegramApi.
//
// Goal: make Telegram's per-chat / per-bot rate limits invisible to callers.
// A burst of replies (e.g. a multi-part report) used to surface as a 429
// from Bot API with retry_after ≈ 300s — long enough that the owner lost
// sight of what the agent was doing. This wrapper enforces pacing BEFORE
// the request leaves the process and transparently retries on 429.
//
// Layers (independent, all consulted on every text-send):
//   1. Per-chat token bucket (default: 1 msg/sec sustained, burst 3).
//      Same-chat ordering is preserved via a FIFO tail-promise chain — a
//      second sendMessage to the same chat awaits the first before checking
//      its bucket. Different chats run in parallel.
//   2. Global token bucket (default: 25 msg/sec, burst 25). Caps total
//      throughput across all chats under Telegram's 30/sec bot-wide limit.
//   3. 429 retry: on a grammY-shaped 429 (`error_code: 429`, optional
//      `parameters.retry_after`), sleep the requested seconds + a small
//      jitter and retry the SAME call. Bounded by `maxRetries` (default 3).
//      A retry_after above MAX_RETRY_AFTER_S is NOT slept on in-process: the
//      error surfaces immediately (sleeping 60s into a multi-hour ban only
//      queued more doomed attempts — incident 2026-10-16, ~7h ban).
//   4. Bot-wide flood gate: every 429 (any method) closes the gate until
//      now + the REAL retry_after (uncapped). While it is closed:
//        • `background` calls (mirror / status / progress edits, chat-action
//          pulses) are skipped WITHOUT hitting the API — they throw a local
//          429 whose retry_after is the remaining gate time, so callers'
//          flood-pause logic parks them until the gate opens;
//        • user-facing calls get exactly ONE attempt (no in-process retry),
//          and none once that attempt met the ban itself (layer 5).
//      Background calls are never 429-retried in-process either: they fail
//      fast so the caller pauses instead of holding a sleep.
//
//   5. Ban per chat and method (flood-bans.ts): after a 429 of ANY call the same
//      method is not called in that chat until the retry_after has passed;
//      every call into an active ban would only be a useless round trip
//      (issue #123: ~220 of them). A user-facing call waits for the end of a
//      ban of at most MAX_RETRY_AFTER_S; otherwise the call is refused locally
//      (a flood-gate 429 with the time left), and the reliable layer keeps a
//      reply meanwhile. All sends of a chat count as one method; an edit or
//      another chat learns about its own ban by its own attempt, because
//      Telegram limits them apart.
//
// Methods that don't consume the send-bucket: editMessageText (Telegram's
// edit limits are far more lenient), setMessageReaction, sendChatAction,
// deleteMessage, downloadFile. They still get the 429 retry wrapper so a
// stray 429 on an edit can recover without the caller seeing it (unless the
// edit is `background`, see layer 4).
//
// Test seams: `opts.now` and `opts.sleep` replace the real clock and
// setTimeout-based sleep, so tests can run instantly with deterministic
// virtual time.

import type { Logger } from '../log.js'
import { FloodBans, MAX_BAN_S } from './flood-bans.js'
import type {
  AnswerGuestQueryOpts,
  BackgroundCallOpts,
  ChatAction,
  DownloadResult,
  EditOpts,
  SendDocumentOpts,
  SendMessageOpts,
  SendRichMessageOpts,
  SendRichMessageResult,
  SendStickerOpts,
  SendWidgetParams,
  StickerSource,
  TelegramApi,
} from '../channel/tools.js'

interface TokenBucket {
  tokens: number
  capacity: number
  refillPerMs: number
  lastRefill: number
}

function makeBucket(capacity: number, refillPerSec: number, now: number): TokenBucket {
  return {
    tokens: capacity,
    capacity,
    refillPerMs: refillPerSec / 1000,
    lastRefill: now,
  }
}

function refill(b: TokenBucket, now: number): void {
  const dt = now - b.lastRefill
  if (dt <= 0) return
  b.tokens = Math.min(b.capacity, b.tokens + dt * b.refillPerMs)
  b.lastRefill = now
}

// ms to wait before consuming one token; 0 means available now.
function waitMs(b: TokenBucket, now: number): number {
  refill(b, now)
  if (b.tokens >= 1) return 0
  return Math.ceil((1 - b.tokens) / b.refillPerMs)
}

function consume(b: TokenBucket): void {
  b.tokens -= 1
}

interface ChatState {
  bucket: TokenBucket
  // FIFO tail: every enqueued op awaits this before checking the bucket.
  // Replaced with a fresh deferred at each enqueue. Errors do NOT propagate
  // (we use `.catch(() => {})` on the await) so one failed send cannot
  // permanently break the chain for a chat.
  //
  // HEAD-OF-LINE BLOCKING: a slow op (e.g. a 429 retry holding the lock)
  // delays all subsequent sends to the SAME chat. That's intentional —
  // ordering matters more than throughput for a conversational channel.
  // Different chats run in parallel (separate ChatState entries) so a stuck
  // chat does not affect others. Worst-case per-chat stall is bounded by
  // `maxRetries * MAX_RETRY_AFTER_S`.
  tail: Promise<void>
  // Foreground sends of this chat that wait in the FIFO or are in flight.
  // While it is above zero no progress call goes out.
  foreground: number
}

export interface RateLimitOptions {
  perChatRefillPerSec?: number
  perChatBurstCapacity?: number
  globalRefillPerSec?: number
  globalBurstCapacity?: number
  maxRetries?: number
  jitterMaxMs?: number
  /** Known bans, shared with the queue of kept replies. Default: in memory. */
  bans?: FloodBans
  /** Test seam: replace Date.now() for deterministic virtual time. */
  now?: () => number
  /** Test seam: replace setTimeout-based sleep. */
  sleep?: (ms: number) => Promise<void>
}

interface Grammy429 {
  error_code: 429
  parameters?: { retry_after?: number }
}

// Longest retry_after we are willing to SLEEP on in-process. The per-chat
// tail-promise chain blocks all subsequent sends to the same chat until the
// in-flight op finishes, so worst-case stall = maxRetries × MAX_RETRY_AFTER_S.
// A longer retry_after is not slept on at all: the caller sees the 429 at
// once and the flood gate (layer 4) holds background traffic for the REAL
// retry_after.
const MAX_RETRY_AFTER_S = 60

// `retryAfter` = REAL value (seconds, ≥1, ceiling MAX_BAN_S);
// callers decide whether it is short enough to sleep on in-process.
function parse429(err: unknown): { retryAfter: number } | null {
  if (typeof err !== 'object' || err === null) return null
  const e = err as Grammy429
  if (e.error_code !== 429) return null
  const after = e.parameters?.retry_after
  // Telegram's retry_after is in seconds. Coerce to a sane positive integer.
  if (typeof after !== 'number' || !Number.isFinite(after) || after < 1) {
    return { retryAfter: 1 }
  }
  return { retryAfter: Math.min(MAX_BAN_S, Math.ceil(after)) }
}

/** Marker on the locally-built 429 thrown while the flood gate is closed. */
export interface FloodGateError extends Error {
  error_code: 429
  description: string
  parameters: { retry_after: number }
  flood_gate: true
}

export function isFloodGateError(err: unknown): err is FloodGateError {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { flood_gate?: unknown }).flood_gate === true
  )
}

/**
 * Local refusal of a `progress` call: a reply waits in this chat or the chat
 * has no spare budget. Shaped like a 429 so the layers above treat it as a
 * pause signal for a non-essential surface; nothing reached the API.
 */
export interface ProgressBusyError extends Error {
  error_code: 429
  description: string
  parameters: { retry_after: number }
  progress_busy: true
}

export function isProgressBusyError(err: unknown): err is ProgressBusyError {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { progress_busy?: unknown }).progress_busy === true
  )
}

export function makeFloodGateError(method: string, remainingMs: number): FloodGateError {
  const retryAfter = Math.max(1, Math.ceil(remainingMs / 1000))
  const err = new Error(
    `Too Many Requests: flood gate closed, ${method} skipped locally (retry after ${retryAfter})`,
  ) as FloodGateError
  err.error_code = 429
  err.description = err.message
  err.parameters = { retry_after: retryAfter }
  err.flood_gate = true
  return err
}

function makeProgressBusyError(method: string, retryAfterMs: number): ProgressBusyError {
  const retryAfter = Math.max(1, Math.ceil(retryAfterMs / 1000))
  const err = new Error(
    `Too Many Requests: ${method} skipped locally, replies come first (retry after ${retryAfter})`,
  ) as ProgressBusyError
  err.error_code = 429
  err.description = err.message
  err.parameters = { retry_after: retryAfter }
  err.progress_busy = true
  return err
}

type CallMode = 'normal' | 'background'

function isProgress(o: { progress?: boolean } | undefined): boolean {
  return o?.progress === true
}

export function createRateLimitedTelegramApi(
  raw: TelegramApi,
  log: Logger,
  opts: RateLimitOptions = {},
): TelegramApi {
  const cfg = {
    perChatRefillPerSec: opts.perChatRefillPerSec ?? 1,
    perChatBurstCapacity: opts.perChatBurstCapacity ?? 3,
    globalRefillPerSec: opts.globalRefillPerSec ?? 25,
    globalBurstCapacity: opts.globalBurstCapacity ?? 25,
    maxRetries: opts.maxRetries ?? 3,
    jitterMaxMs: opts.jitterMaxMs ?? 150,
  }
  const now = opts.now ?? ((): number => Date.now())
  const sleep =
    opts.sleep ??
    ((ms: number): Promise<void> =>
      ms <= 0 ? Promise.resolve() : new Promise((r) => setTimeout(r, ms)))

  const globalBucket = makeBucket(cfg.globalBurstCapacity, cfg.globalRefillPerSec, now())
  const chatState = new Map<string, ChatState>()
  // Bot-wide flood gate (layer 4): epoch ms until which Telegram told us to
  // back off. 0 / past = open. Only ever extended, never shortened.
  let floodUntil = 0
  // The part of the gate that costs a user-facing call its retries: closed by
  // every 429 except one answered to a progress call (the live message). That
  // one closes `floodUntil` only, so it silences progress and background
  // traffic for its retry_after, however long, and changes nothing for a
  // reply: no wait before the first attempt and the full number of attempts.
  // If Telegram refuses the reply too, the reply's own 429 is handled as ever.
  let strictUntil = 0

  function noteFlood(method: string, retryAfterS: number, fromProgress = false): void {
    const until = now() + retryAfterS * 1000
    if (!fromProgress && until > strictUntil) strictUntil = until
    if (until > floodUntil) {
      floodUntil = until
      log.warn('telegram 429, flood gate closed', {
        method,
        retry_after_s: retryAfterS,
      })
    }
  }

  const bans = opts.bans ?? new FloodBans({ now })

  // Layer 5: returns when the method may be called in this chat.
  async function passBan(method: string, chatId: string, mode: CallMode): Promise<void> {
    // Again after the sleep: a sibling call may have met a longer ban meanwhile.
    for (let left = bans.leftMs(method, chatId); left > 0; left = bans.leftMs(method, chatId)) {
      if (mode === 'background' || left > MAX_RETRY_AFTER_S * 1000) throw makeFloodGateError(method, left)
      await sleep(left)
    }
  }

  function gateRemainingMs(): number {
    return Math.max(0, floodUntil - now())
  }

  function getChatState(chatId: string): ChatState {
    let s = chatState.get(chatId)
    if (!s) {
      s = {
        bucket: makeBucket(cfg.perChatBurstCapacity, cfg.perChatRefillPerSec, now()),
        tail: Promise.resolve(),
        foreground: 0,
      }
      chatState.set(chatId, s)
    }
    return s
  }

  // Wait until both the per-chat and global buckets have a token, then
  // consume one from each. Caller is responsible for holding the per-chat
  // FIFO lock so two enqueues for the same chat can't race this check.
  async function waitForCapacity(state: ChatState): Promise<void> {
    // Loop because after waking from sleep, another global consumer may
    // have stolen the token we expected. Recompute and re-sleep if so.
    // In single-threaded JS this is rare but the loop keeps invariants
    // robust against future async interleaving.
    for (;;) {
      const t = now()
      const chatWait = waitMs(state.bucket, t)
      const globalWait = waitMs(globalBucket, t)
      const w = Math.max(chatWait, globalWait)
      if (w === 0) {
        consume(state.bucket)
        consume(globalBucket)
        return
      }
      await sleep(w)
    }
  }

  // `maxRetries` is the MAX NUMBER OF ATTEMPTS including the initial call.
  // Semantically: budget of how many times we hit Telegram for this op.
  // maxRetries=3 → up to 3 attempts (2 retries after the first failure).
  //
  // Flood gate (layer 4): `background` calls are skipped outright while the
  // gate is closed and are never retried; `normal` calls made while the gate
  // is closed get a single attempt, unless only a progress call closed it
  // (see `strictUntil`). Every 429 extends the gate.
  async function withRetry<T>(
    method: string,
    chatId: string,
    op: () => Promise<T>,
    mode: CallMode = 'normal',
  ): Promise<T> {
    const gated = gateRemainingMs()
    if (mode === 'background' && gated > 0) {
      throw makeFloodGateError(method, gated)
    }
    const strict = strictUntil - now() > 0
    const maxAttempts = mode === 'background' || strict ? 1 : cfg.maxRetries
    let attempt = 0
    let lastErr: unknown
    while (true) {
      await passBan(method, chatId, mode)
      attempt += 1
      try {
        return await op()
      } catch (err) {
        const r = parse429(err)
        if (r === null) throw err
        noteFlood(method, r.retryAfter)
        bans.note(method, chatId, r.retryAfter)
        lastErr = err
        // A long ban is not slept on in-process — the caller sees the 429
        // now, and the gate keeps everything else off the API meanwhile.
        if (attempt >= maxAttempts || r.retryAfter > MAX_RETRY_AFTER_S) break
        const jitter =
          cfg.jitterMaxMs > 0 ? Math.floor(Math.random() * cfg.jitterMaxMs) : 0
        const waitTotalMs = r.retryAfter * 1000 + jitter
        log.warn('telegram 429, backing off', {
          method,
          retry_after_s: r.retryAfter,
          attempt,
          wait_ms: waitTotalMs,
        })
        await sleep(waitTotalMs)
      }
    }
    throw lastErr
  }

  // Serialize per-chat outbound work: each new op awaits the previous op
  // (without inheriting its error), then runs under the rate-limit gate.
  async function enqueueSend<T>(
    chatId: string,
    op: () => Promise<T>,
    mode: CallMode = 'normal',
  ): Promise<T> {
    // Background sends never queue behind the per-chat FIFO while the gate
    // is closed — skip before taking a token.
    const gated = gateRemainingMs()
    if (mode === 'background' && gated > 0) {
      throw makeFloodGateError('send', gated)
    }
    const state = getChatState(chatId)
    const prev = state.tail
    let release!: () => void
    state.tail = new Promise<void>((r) => {
      release = r
    })
    state.foreground += 1
    try {
      await prev.catch(() => {})
      // Before a token is taken: a banned chat must not spend the global budget.
      await passBan('send', chatId, mode)
      await waitForCapacity(state)
      return await withRetry('send', chatId, op, mode)
    } finally {
      state.foreground -= 1
      release()
    }
  }

  // A progress call (the live message). It never enters the per-chat FIFO and
  // never takes a token, so a reply neither waits for it nor finds the bucket
  // short because of it. It goes out only when it is in nobody's way:
  //   * the flood gate is open;
  //   * no foreground send of this chat waits or is in flight;
  //   * the chat bucket is full (no reply burst is draining) and the global
  //     bucket is at least half full.
  // Otherwise it is refused locally. One attempt, never retried; its own 429
  // closes the gate for progress and background traffic.
  // `ignoreBudget` leaves only the flood gate: a delete spends no send budget and
  // must not wait for the second part of an answer whose first part is there.
  async function runProgress<T>(
    chatId: string,
    method: string,
    op: () => Promise<T>,
    ignoreBudget = false,
  ): Promise<T> {
    const gated = gateRemainingMs()
    if (gated > 0) throw makeFloodGateError(method, gated)
    // No await: the order with a reply made in the same moment must not change.
    const banned = bans.leftMs(method, chatId)
    if (banned > 0) throw makeFloodGateError(method, banned)
    if (!ignoreBudget) {
      const state = getChatState(chatId)
      if (state.foreground > 0) throw makeProgressBusyError(method, 1000)
      const t = now()
      refill(state.bucket, t)
      refill(globalBucket, t)
      if (state.bucket.tokens < state.bucket.capacity) {
        throw makeProgressBusyError(
          method,
          (state.bucket.capacity - state.bucket.tokens) / state.bucket.refillPerMs,
        )
      }
      if (globalBucket.tokens < globalBucket.capacity / 2) throw makeProgressBusyError(method, 1000)
    }
    try {
      return await op()
    } catch (err) {
      const r = parse429(err)
      if (r !== null) {
        noteFlood(method, r.retryAfter, true)
        bans.note(method, chatId, r.retryAfter)
      }
      throw err
    }
  }

  // A sticker is one more outbound bubble, sent by the live phrase only, so as
  // a rule it takes the progress path.
  const rawSendSticker = raw.sendSticker?.bind(raw)
  const sendSticker = rawSendSticker === undefined
    ? undefined
    : (chatId: string, sticker: StickerSource, stickerOpts: SendStickerOpts) => {
        const op = () => rawSendSticker(chatId, sticker, stickerOpts)
        if (isProgress(stickerOpts)) return runProgress(chatId, 'sendSticker', op)
        return enqueueSend(chatId, op, stickerOpts.background === true ? 'background' : 'normal')
      }

  return {
    ...(sendSticker !== undefined ? { sendSticker } : {}),

    async sendMessage(
      chatId: string,
      text: string,
      sendOpts: SendMessageOpts,
    ): Promise<{ message_id: number }> {
      if (isProgress(sendOpts)) {
        return runProgress(chatId, 'send', () => raw.sendMessage(chatId, text, sendOpts))
      }
      return enqueueSend(
        chatId,
        () => raw.sendMessage(chatId, text, sendOpts),
        sendOpts.background === true ? 'background' : 'normal',
      )
    },

    // Rich messages consume the same per-chat send budget as a normal
    // sendMessage (one outbound bubble), so they route through the identical
    // FIFO + token-bucket + 429-retry path. Ordering with sibling sends to
    // the same chat is preserved.
    async editRichMessage(
      chatId: string,
      messageId: number,
      rawMarkdown: string,
      richEditOpts?: BackgroundCallOpts,
    ) {
      // A background rich edit (the live message fold) obeys the flood gate
      // like a background editMessageText: skipped while the gate is closed,
      // one attempt, and its own 429 closes the gate.
      if (isProgress(richEditOpts)) {
        return runProgress(chatId, 'editRichMessage', () =>
          raw.editRichMessage(chatId, messageId, rawMarkdown),
        )
      }
      // Edits target a message already on screen — they do not create a new
      // one, so they do not go through the per-chat send queue, exactly like
      // editMessageText.
      return withRetry(
        'editRichMessage',
        chatId,
        () => raw.editRichMessage(chatId, messageId, rawMarkdown),
        richEditOpts?.background === true ? 'background' : 'normal',
      )
    },

    async sendRichMessage(
      chatId: string,
      rawMarkdown: string,
      richOpts: SendRichMessageOpts,
    ): Promise<SendRichMessageResult> {
      return enqueueSend(chatId, () => raw.sendRichMessage(chatId, rawMarkdown, richOpts))
    },

    // A widget is one new outbound bubble: same per-chat FIFO + bucket + 429
    // retry as sendMessage. The state edit targets a message already on
    // screen, so it skips the send queue like editMessageText.
    async sendWidget(chatId: string, params: SendWidgetParams): Promise<{ message_id: number }> {
      return enqueueSend(chatId, () => raw.sendWidget(chatId, params))
    },

    async editWidgetData(chatId: string, messageId: number, chatData: string): Promise<void> {
      return withRetry('editWidgetData', chatId, () => raw.editWidgetData(chatId, messageId, chatData))
    },

    async editMessageText(
      chatId: string,
      messageId: number,
      text: string,
      editOpts: EditOpts,
    ): Promise<void> {
      if (isProgress(editOpts)) {
        return runProgress(chatId, 'editMessageText', () =>
          raw.editMessageText(chatId, messageId, text, editOpts),
        )
      }
      return withRetry(
        'editMessageText',
        chatId,
        () => raw.editMessageText(chatId, messageId, text, editOpts),
        editOpts.background === true ? 'background' : 'normal',
      )
    },

    async setMessageReaction(
      chatId: string,
      messageId: number,
      emoji: string,
    ): Promise<void> {
      return withRetry('setMessageReaction', chatId, () =>
        raw.setMessageReaction(chatId, messageId, emoji),
      )
    },

    async sendChatAction(chatId: string, action: ChatAction): Promise<void> {
      // Typing pulses are pure decoration: skipped while the flood gate is
      // closed, a reply is on its way or the budget is spent; one attempt, and
      // their own 429 costs a reply nothing (no wait, the full number of attempts).
      return runProgress(chatId, 'sendChatAction', () => raw.sendChatAction(chatId, action))
    },

    async sendDocument(
      chatId: string,
      filePath: string,
      docOpts: SendDocumentOpts,
    ): Promise<{ message_id: number }> {
      return enqueueSend(chatId, () => raw.sendDocument(chatId, filePath, docOpts))
    },

    async sendPhoto(
      chatId: string,
      filePath: string,
      photoOpts: SendDocumentOpts,
    ): Promise<{ message_id: number }> {
      return enqueueSend(chatId, () => raw.sendPhoto(chatId, filePath, photoOpts))
    },

    async downloadFile(fileId: string, destDir: string): Promise<DownloadResult> {
      return raw.downloadFile(fileId, destDir)
    },

    async deleteMessage(
      chatId: string,
      messageId: number,
      deleteOpts?: BackgroundCallOpts,
    ): Promise<void> {
      if (isProgress(deleteOpts)) {
        return runProgress(
          chatId,
          'deleteMessage',
          () => raw.deleteMessage(chatId, messageId),
          deleteOpts?.ignoreBudget === true,
        )
      }
      return withRetry(
        'deleteMessage',
        chatId,
        () => raw.deleteMessage(chatId, messageId),
        deleteOpts?.background === true ? 'background' : 'normal',
      )
    },

    async answerGuestQuery(
      guestQueryId: string,
      text: string,
      guestOpts: AnswerGuestQueryOpts,
    ): Promise<void> {
      // No per-chat FIFO: guest queries have no allowlisted chat id and are
      // one-shot by contract — there is never a second send to order after.
      // The 429-retry wrapper still applies (a retry of a FAILED call does
      // not double-answer; Telegram only consumes the query on success).
      // A ban counts for the chat of the query, not for every guest answer.
      return withRetry('answerGuestQuery', guestOpts.chat_id ?? 'guest', () =>
        raw.answerGuestQuery(guestQueryId, text, guestOpts),
      )
    },
  }
}
