// «печатает…» under the bot's name, kept alive while the agent works.
//
// Telegram clears a chat action about 5 s after it is sent, so it is sent
// again every 4 s until `stop`. A chat whose loop is not renewed for
// `maxTicks` rounds is dropped: a session that never answers must not show the
// indicator for ever.
//
// It is decoration: nothing waits for a call, nothing is thrown, a failed call
// is not repeated, and after a 429 the loop is silent for its retry_after.
//
// Used by the multichat router (groups) and by the live phrase (the owner's
// private chat).

import { isProgressBusyError } from '../safety/rate-limited-telegram-api.js'

export const TYPING_INTERVAL_MS = 4000

export interface TypingLoopDeps {
  send(chatId: string): Promise<void>
  /** Rounds without `renew` after which a chat is dropped. */
  maxTicks: number
  /** While true nothing is sent, but the loop goes on (the agent waits for the person). */
  quiet?: (chatId: string) => boolean
  onCapped?: (chatId: string) => void
  onError?: (chatId: string, err: unknown) => void
  now?: () => number
  setTimer?: (cb: () => void, ms: number) => NodeJS.Timeout
  clearTimer?: (handle: NodeJS.Timeout) => void
}

interface Entry {
  timer: NodeJS.Timeout
  ticks: number
}

export class TypingLoop {
  private readonly deps: TypingLoopDeps
  private readonly now: () => number
  private readonly setTimer: (cb: () => void, ms: number) => NodeJS.Timeout
  private readonly clearTimer: (handle: NodeJS.Timeout) => void
  private readonly entries = new Map<string, Entry>()
  private readonly inFlight = new Set<string>()
  private notBeforeMs = 0

  constructor(deps: TypingLoopDeps) {
    this.deps = deps
    this.now = deps.now ?? (() => Date.now())
    this.setTimer = deps.setTimer ?? ((cb, ms) => setTimeout(cb, ms))
    this.clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h))
  }

  /** Show it now and keep it. No-op when the chat already has a loop. */
  start(chatId: string): void {
    if (this.entries.has(chatId)) return
    this.entries.set(chatId, { timer: this.arm(chatId), ticks: 0 })
    this.pulse(chatId)
  }

  /** The work is alive: count the rounds from zero again. */
  renew(chatId: string): void {
    const entry = this.entries.get(chatId)
    if (entry !== undefined) entry.ticks = 0
  }

  stop(chatId: string): void {
    const entry = this.entries.get(chatId)
    if (entry === undefined) return
    this.clearTimer(entry.timer)
    this.entries.delete(chatId)
  }

  stopAll(): void {
    for (const chatId of [...this.entries.keys()]) this.stop(chatId)
  }

  private arm(chatId: string): NodeJS.Timeout {
    const timer = this.setTimer(() => this.tick(chatId), TYPING_INTERVAL_MS)
    // Must not keep the process alive on its own. (A test clock has no unref.)
    ;(timer as { unref?: () => void }).unref?.()
    return timer
  }

  private tick(chatId: string): void {
    const entry = this.entries.get(chatId)
    if (entry === undefined) return
    entry.ticks += 1
    if (entry.ticks >= this.deps.maxTicks) {
      this.stop(chatId)
      this.deps.onCapped?.(chatId)
      return
    }
    entry.timer = this.arm(chatId)
    this.pulse(chatId)
  }

  private pulse(chatId: string): void {
    if (this.inFlight.has(chatId) || this.now() < this.notBeforeMs) return
    try {
      if (this.deps.quiet?.(chatId) === true) return
      this.inFlight.add(chatId)
      void this.deps
        .send(chatId)
        .catch((err: unknown) => this.failed(chatId, err))
        .finally(() => this.inFlight.delete(chatId))
    } catch (err) {
      this.inFlight.delete(chatId)
      this.failed(chatId, err)
    }
  }

  private failed(chatId: string, err: unknown): void {
    // Skipped locally, a reply of this chat comes first: only this round is lost.
    if (isProgressBusyError(err)) return
    const after = (err as { parameters?: { retry_after?: unknown } } | null)?.parameters?.retry_after
    if (typeof after === 'number' && after > 0) {
      this.notBeforeMs = Math.max(this.notBeforeMs, this.now() + after * 1000)
    }
    this.deps.onError?.(chatId, err)
  }
}
