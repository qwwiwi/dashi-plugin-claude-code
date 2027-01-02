// Durable Telegram long-poller.
//
// Replaces the legacy bot.start() retry loop from refs/telegram-official.
// Differences from grammY's built-in polling:
//   1. We own the offset cursor: read from disk before polling, persist
//      AFTER each successful handler (or dead-letter write). Survives
//      crashes between updates without re-delivering already-handled ones.
//   2. We dispatch through an injectable onUpdate hook so tests can stub
//      grammY entirely. In server.ts, onUpdate delegates to bot.handleUpdate.
//   3. Token-lock (bot.pid) is acquired BEFORE polling — second instance
//      with same token bails out cleanly instead of hitting 409 storms.
//
// Error policy:
//   - 409 Conflict: backoff Math.min(1000*attempt, 15000); after 8 attempts
//     give up (another consumer holds the token — operator action required).
//   - 401 Unauthorized: backoff briefly, give up after 3 attempts (token
//     revoked — no point retrying).
//   - 429 Too Many Requests: honour Telegram's `parameters.retry_after`
//     (seconds); sleep that long + 100..500ms jitter, capped at 600s. Falls
//     back to linear backoff when the field is missing.
//   - Network / transient: backoff and retry indefinitely; attempt counter
//     resets after any successful getUpdates round.
//   - Handler errors NEVER stop polling. Each thrown handler goes to
//     dead-letter/updates/ and offset advances past the bad update.

import { accessSync, constants as fsConstants, closeSync, openSync, readFileSync, rmSync, unlinkSync, writeSync } from 'fs'
import { Database } from 'bun:sqlite'
import type { Bot } from 'grammy'
import { GrammyError, HttpError } from 'grammy'
import type { Update } from 'grammy/types'

import type { AppConfig, StatePaths } from '../config.js'
import type { Logger } from '../log.js'
import { errorCode, errorForLog, mayKeepWhole } from '../safety/diagnostics.js'
import { TelegramUpdateSchema } from '../schemas.js'
import {
  readHandedTo, readUpdateOffset, writeDeadLetter, writeHandedTo, writeUpdateOffset,
} from '../state/store.js'
import { describePidHolder, isPluginThatWrote } from './pid-inspect.js'
import type { UpdateTap } from './update-tap.js'

// ─────────────────────────────────────────────────────────────────────
// Public types
// ─────────────────────────────────────────────────────────────────────

/**
 * Thrown by the poller loop when retry budget for a fatal-class error is
 * exhausted (409 Conflict — another consumer owns the token; 401 Unauthorized
 * — token revoked). server.ts's start() wrapper catches this and triggers
 * shutdown — otherwise the MCP server would stay alive with no active
 * Telegram consumer, silently dropping every inbound update.
 */
export class PollerFatalError extends Error {
  readonly kind: 'conflict' | 'unauthorized'
  readonly attempts: number
  constructor(kind: 'conflict' | 'unauthorized', message: string, attempts: number) {
    super(message)
    this.name = 'PollerFatalError'
    this.kind = kind
    this.attempts = attempts
  }
}

export interface PollerDeps {
  bot: Bot
  config: AppConfig
  statePaths: StatePaths
  log: Logger
  onUpdate: (update: Update) => Promise<void>
  // Leaves updates of chats as files for another program. Absent unless
  // config.update_tap is set and its folder is safe.
  tap?: UpdateTap
  // Whose timers stand still while the poller waits for the tap.
  albums?: { hold(): () => void }
}

export interface PollResult {
  handled: number
  errors: number
  offsetAfter: number | undefined
}

// Minimal subset of bot.api.getUpdates we rely on. Lets tests inject a
// fake without spinning up a real Bot. Keep this narrow — anything else
// the poller needs from grammY goes through deps.bot.handleUpdate via
// onUpdate.
type GetUpdatesFn = (params: {
  offset?: number
  timeout: number
  allowed_updates?: ReadonlyArray<Exclude<keyof Update, 'update_id'>>
}, signal?: AbortSignal) => Promise<Update[]>

/**
 * Asks for proof that no press of the owner is waiting in Telegram's queue.
 * True only when a round of updates that STARTED after this call came back and
 * was handled completely, and nothing was lost since the watch began. False when
 * that is impossible, or when `signal` fires first: the caller owns the limit.
 */
export type ProveNoPress = (signal: AbortSignal) => Promise<boolean>

interface ProofWaiter {
  readonly finish: (proven: boolean) => void
}

const LONG_POLL_TIMEOUT_SEC = 25
// The most updates Telegram returns at once: after a full batch more may wait.
const FULL_BATCH = 100
const MAX_409_ATTEMPTS = 8
const MAX_401_ATTEMPTS = 3
const BACKOFF_CAP_MS = 15_000
// Reconnect backoff for transient errors (network drops, 5xx, 429 without
// retry_after). Exponential 1s → 2s → 4s → ... capped at 60s, plus jitter to
// avoid retry-synchronization across replicas. Reset to attempt=1 on every
// successful getUpdates round (see loop()).
const EXPONENTIAL_BACKOFF_BASE_MS = 1_000
const RECONNECT_BACKOFF_CAP_MS = 60_000
const RECONNECT_JITTER_MIN_MS = 100
const RECONNECT_JITTER_MAX_MS = 1_000
// Hard upper bound on the exponent so `2 ** exp` never overflows even if a
// pathological stuck-transient run reaches very high attempt counters.
const RECONNECT_MAX_EXPONENT = 30
// Cap honour-retry_after at 10 minutes. If Telegram asks for longer the
// answer is "operator action" rather than "sleep for hours".
const FLOOD_BACKOFF_CAP_MS = 600_000
const FLOOD_JITTER_MIN_MS = 100
const FLOOD_JITTER_MAX_MS = 500

// Update types we want from Telegram. Anything else is silently dropped
// by the API. Mirrors the grammY default plus what canary handlers use.
const ALLOWED_UPDATES: ReadonlyArray<Exclude<keyof Update, 'update_id'>> = [
  'message',
  'edited_message',
  'channel_post',
  'edited_channel_post',
  'callback_query',
  // Guest Mode (Bot API 10.0): requesting the update type is harmless when
  // the BotFather toggle is off — Telegram simply never emits it. The
  // handler itself is only registered when config.guest_mode.enabled.
  'guest_message',
]
// Who added the bot to a chat, or put it out: only the reader of the tap asks.
const ALLOWED_WITH_TAP: typeof ALLOWED_UPDATES = [...ALLOWED_UPDATES, 'my_chat_member']

// ─────────────────────────────────────────────────────────────────────
// Token lock: a lock of the operating system, and bot.pid that names its holder.
//
// The pid file alone is not enough: between the reading of a stale pid and the
// unlink another process may have taken the lock. So an exclusive SQLite
// transaction on `bot.pid.lock` comes first: fcntl underneath, freed by the
// system when the process ends in any way. Bun has no flock of its own. The pid
// file is written under it; it still keeps out a process of an older version,
// which is told from a reused pid by its command line and its start time. Where
// the lock cannot be used, the pid file alone decides, as it did before.
// ─────────────────────────────────────────────────────────────────────

export interface TokenLock {
  acquire(statePaths: StatePaths, log?: Logger): boolean
  /** Does this process hold it right now? */
  held(statePaths: StatePaths): boolean
  release(statePaths: StatePaths): void
}

function pidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 1) return false
  try {
    // Signal 0 sends no signal but throws ESRCH if pid is gone, EPERM if
    // alive but owned by another user. Either way EPERM means alive.
    process.kill(pid, 0)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'EPERM') return true
    return false
  }
}

// Try to atomically create `path` with `O_WRONLY|O_CREAT|O_EXCL` ('wx') and
// write `pid` into it. Returns true on success, false if the file already
// exists (EEXIST). Any other error is rethrown — disk/perm issues must not
// be silently treated as "lock acquired".
function tryExclusiveCreate(path: string, pid: number): boolean {
  let fd: number
  try {
    fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw err
  }
  try {
    writeSync(fd, String(pid))
  } finally {
    closeSync(fd)
  }
  return true
}

// FIX-B: Replace stale via unlink + O_EXCL retry loop instead of
// renameSync(tmp, path). renameSync is atomic but DOES NOT fail when the
// target exists — two processes that both observed the same dead pid would
// each rename their own tmp file over the lock and BOTH return true.
//
// The unlink + O_EXCL pattern narrows the race to a tight CAS-like window:
//   1. unlinkSync(path) — may ENOENT if a competitor already unlinked; that
//      is fine.
//   2. tryExclusiveCreate(path, pid) — exactly one process wins O_EXCL; the
//      other sees EEXIST and must re-inspect (someone else now holds the
//      lock, and if THAT pid is alive we refuse).
//
// Bounded by MAX_REPLACE_ATTEMPTS=3: after 3 EEXIST collisions we give up
// and return false instead of livelocking. In practice 1 attempt is enough;
// 3 is generous slack for pathological scheduling.
const MAX_REPLACE_ATTEMPTS = 3

// Filesystem seams. Production passes real fs functions; tests inject
// interleaving stubs to drive the hard-race scenario deterministically.
export interface AcquireHooks {
  tryExclusiveCreate: (path: string, pid: number) => boolean
  readPidFile: (path: string) => number
  unlinkLock: (path: string) => void
  pidAlive: (pid: number) => boolean
  selfPid: number
}

const realHooks: AcquireHooks = {
  tryExclusiveCreate,
  readPidFile(path: string): number {
    try {
      const raw = readFileSync(path, 'utf8').trim()
      return Number.parseInt(raw, 10)
    } catch {
      return NaN
    }
  },
  unlinkLock(path: string): void {
    try {
      unlinkSync(path)
    } catch (err) {
      // ENOENT: a competitor already unlinked it — fine, fall through to
      // tryExclusiveCreate which will either succeed or report EEXIST.
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ENOENT') return
      throw err
    }
  },
  pidAlive,
  get selfPid(): number {
    return process.pid
  },
}

// Core acquire algorithm, parameterised over fs hooks for testability.
// Returns true iff WE hold the lock (file contains our pid) on return.
export function acquireWithHooks(statePaths: StatePaths, hooks: AcquireHooks): boolean {
  // Fast path: no lock file at all → atomically create it. The 'wx' flag
  // guarantees that two competing acquire() calls cannot both succeed:
  // exactly one openSync returns a fd, the other gets EEXIST.
  if (hooks.tryExclusiveCreate(statePaths.pid, hooks.selfPid)) return true

  for (let attempt = 0; attempt < MAX_REPLACE_ATTEMPTS; attempt++) {
    const existing = hooks.readPidFile(statePaths.pid)

    // Our own pid (re-acquire in the same process) → no-op success: we
    // already hold the lock.
    if (Number.isFinite(existing) && existing === hooks.selfPid) {
      return true
    }
    // Live foreign pid → refuse.
    if (Number.isFinite(existing) && hooks.pidAlive(existing)) {
      return false
    }

    // Stale (dead pid or unparseable). Unlink and try to claim.
    try {
      hooks.unlinkLock(statePaths.pid)
    } catch (err) {
      // Permission or other IO error on unlink — we can't prove we own
      // anything; bail safely.
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ENOENT') {
        // Already gone; fall through to tryExclusiveCreate.
      } else {
        return false
      }
    }

    if (hooks.tryExclusiveCreate(statePaths.pid, hooks.selfPid)) return true
    // EEXIST: another process beat us to the create. Re-inspect: if its
    // pid is alive we refuse; if it's also stale we try again, up to
    // MAX_REPLACE_ATTEMPTS.
  }

  // All retries exhausted — give up. Refusing here is safe: another
  // process either holds the lock or is racing us so aggressively that
  // we cannot prove ownership.
  return false
}

// Kept here for the life of the process: a handle that is garbage collected
// gives the lock up. The file is never opened twice and never deleted.
const systemLocks = new Map<string, Database>()
// Folders whose missing lock has been reported: a start tries many times.
const reportedNoLock = new Set<string>()

/** The open handle that holds the lock, or 'busy'. Throws when there is no lock to be had. */
function lockFile(file: string): Database | 'busy' {
  const db = new Database(file, { create: true })
  try {
    // SQLite opens a file it may not write for reading, and then BEGIN EXCLUSIVE
    // succeeds without any lock.
    accessSync(file, fsConstants.W_OK)
    db.exec('BEGIN EXCLUSIVE')
    return db
  } catch (err) {
    db.close()
    if (String((err as { code?: unknown }).code).startsWith('SQLITE_BUSY')) return 'busy'
    throw err
  }
}

export type SystemLock = { state: 'held' } | { state: 'busy' } | { state: 'unavailable'; reason: string }

export function takeSystemLock(pidFile: string, lock: typeof lockFile = lockFile): SystemLock {
  if (systemLocks.has(pidFile)) return { state: 'held' }
  try {
    const db = lock(`${pidFile}.lock`)
    if (db !== 'busy') {
      systemLocks.set(pidFile, db)
      return { state: 'held' }
    }
  } catch (err) {
    return { state: 'unavailable', reason: err instanceof Error ? err.message : String(err) }
  }
  // SQLite says «busy» also for a disk without locks (ENOLCK of a network
  // disk). There a file of our own, which nobody else opens, is busy too.
  const probe = `${pidFile}.lock.${process.pid}`
  try {
    const db = lock(probe)
    if (db === 'busy') return { state: 'unavailable', reason: 'the disk does not support locks' }
    db.close()
  } catch {
    // No proof against the lock: somebody holds it.
  } finally {
    try {
      rmSync(probe, { force: true })
    } catch {
      // An empty file stays behind; the answer about the lock stands.
    }
  }
  return { state: 'busy' }
}

function dropSystemLock(pidFile: string): void {
  systemLocks.get(pidFile)?.close()
  systemLocks.delete(pidFile)
}

export const tokenLock: TokenLock = {
  acquire(statePaths: StatePaths, log?: Logger): boolean {
    const lock = takeSystemLock(statePaths.pid)
    if (lock.state === 'busy') return false
    if (lock.state === 'unavailable') {
      if (!reportedNoLock.has(statePaths.pid)) {
        reportedNoLock.add(statePaths.pid)
        log?.warn('bot.pid.lock cannot be used: only bot.pid keeps a second process out', {
          file: `${statePaths.pid}.lock`,
          reason: lock.reason,
        })
      }
      return acquireWithHooks(statePaths, realHooks)
    }
    let ok = false
    try {
      ok = acquireWithHooks(statePaths, {
        ...realHooks,
        // We hold the lock, so a live pid matters only if it is a plugin that
        // does not: an old version, or one that could not use the lock.
        pidAlive: (pid) => {
          if (!pidAlive(pid)) return false
          if (isPluginThatWrote(statePaths.pid, pid)) return true
          log?.warn('bot.pid is stale: its number belongs to another program now, taking over', {
            holder: describePidHolder(pid),
          })
          return false
        },
      })
    } finally {
      if (!ok) dropSystemLock(statePaths.pid)
    }
    return ok
  },

  held(statePaths: StatePaths): boolean {
    return realHooks.readPidFile(statePaths.pid) === process.pid
  },

  release(statePaths: StatePaths): void {
    try {
      const raw = readFileSync(statePaths.pid, 'utf8').trim()
      const owner = Number.parseInt(raw, 10)
      if (owner === process.pid) {
        rmSync(statePaths.pid)
      }
      // Foreign pid -- leave it, not ours to delete.
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ENOENT') return // Already gone -- nothing to do.
      // Unreadable for another reason -- swallow; release is best-effort.
    } finally {
      dropSystemLock(statePaths.pid)
    }
  },
}

/** Like tokenLock.acquire(), but waits for a former process that is just ending. */
export async function acquireTokenLock(statePaths: StatePaths, waitMs: number, log?: Logger): Promise<boolean> {
  for (const until = performance.now() + waitMs; ;) {
    if (tokenLock.acquire(statePaths, log)) return true
    if (performance.now() >= until) return false
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

// ─────────────────────────────────────────────────────────────────────
// TelegramPoller
// ─────────────────────────────────────────────────────────────────────

interface ErrorClass {
  kind: 'conflict' | 'unauthorized' | 'flood' | 'transient' | 'fatal'
  message: string
  retriable: boolean
  // Populated only for 'flood': Telegram's parameters.retry_after, in
  // seconds. May be undefined when Telegram omitted the hint and we still
  // got a 429 -- caller falls back to linear backoff.
  retryAfterSec?: number
}

function classifyError(err: unknown): ErrorClass {
  if (err instanceof GrammyError) {
    if (err.error_code === 409) {
      return { kind: 'conflict', message: err.description, retriable: true }
    }
    if (err.error_code === 401) {
      return { kind: 'unauthorized', message: err.description, retriable: true }
    }
    if (err.error_code === 429) {
      const raw = err.parameters?.retry_after
      const retryAfterSec =
        typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : undefined
      const cls: ErrorClass = {
        kind: 'flood',
        message: `429 ${err.description}`,
        retriable: true,
      }
      if (retryAfterSec !== undefined) cls.retryAfterSec = retryAfterSec
      return cls
    }
    return { kind: 'transient', message: `${err.error_code} ${err.description}`, retriable: true }
  }
  if (err instanceof HttpError) {
    return { kind: 'transient', message: err.message, retriable: true }
  }
  if (err instanceof Error) {
    // Network errors carry .code (ETIMEDOUT/ECONNRESET/ENOTFOUND/EAI_AGAIN).
    return { kind: 'transient', message: err.message, retriable: true }
  }
  return { kind: 'fatal', message: String(err), retriable: false }
}

// Exponential reconnect backoff used by the `transient` and (since
// task #17) `flood`-without-retry_after paths.
//
// Sequence for attempt = 1, 2, 3, …: 1s, 2s, 4s, 8s, 16s, 32s, 60s, 60s, …
// with [100..1000)ms jitter added to each step, hard-capped at
// RECONNECT_BACKOFF_CAP_MS (inclusive of jitter).
//
// `attempt` is 1-based — the loop increments before calling this. We clamp
// the exponent to RECONNECT_MAX_EXPONENT so that a stuck-transient run with
// attempt counters running into the thousands never produces `Infinity` or
// `NaN`. The rng parameter is injectable so unit tests can pin the jitter.
export function reconnectSleepMs(
  attempt: number,
  rng: () => number = Math.random,
): number {
  // Coerce attempt at the API boundary: NaN/Infinity/fractional inputs from
  // a hostile caller (or future drift in the counter type) collapse to a
  // safe integer in [0, RECONNECT_MAX_EXPONENT].
  const safeAttempt = Number.isFinite(attempt) ? Math.floor(attempt) : 0
  const exp = Math.min(Math.max(0, safeAttempt - 1), RECONNECT_MAX_EXPONENT)
  const base = Math.min(
    EXPONENTIAL_BACKOFF_BASE_MS * 2 ** exp,
    RECONNECT_BACKOFF_CAP_MS,
  )
  // Clamp the rng roll into [0, 1) so a hostile rng returning negative /
  // NaN / >= 1 can't push the jitter below RECONNECT_JITTER_MIN_MS or
  // produce NaN. Math.random's contract is already [0, 1); this is purely
  // defensive for the exported helper signature.
  const raw = rng()
  const roll = Number.isFinite(raw) ? Math.min(Math.max(raw, 0), 0.999_999) : 0
  const jitterRange = RECONNECT_JITTER_MAX_MS - RECONNECT_JITTER_MIN_MS
  const jitter = RECONNECT_JITTER_MIN_MS + Math.floor(roll * jitterRange)
  return Math.min(base + jitter, RECONNECT_BACKOFF_CAP_MS)
}

// Compute the actual sleep duration for a 429 response. Adds 100..500ms
// jitter so concurrent retries don't dogpile, caps at FLOOD_BACKOFF_CAP_MS.
// When `retryAfterSec` is undefined (Telegram omitted the hint), falls back
// to the exponential reconnect backoff (task #17 — was linear cap 15s
// before, which under-handled real flood-control bursts).
function floodSleepMs(
  retryAfterSec: number | undefined,
  attempt: number,
  rng: () => number = Math.random,
): number {
  if (retryAfterSec !== undefined) {
    const jitter =
      FLOOD_JITTER_MIN_MS + Math.floor(rng() * (FLOOD_JITTER_MAX_MS - FLOOD_JITTER_MIN_MS))
    const base = Math.max(0, retryAfterSec) * 1000
    return Math.min(base + jitter, FLOOD_BACKOFF_CAP_MS)
  }
  return reconnectSleepMs(attempt, rng)
}

/**
 * Validate one update from the wire against `TelegramUpdateSchema`. Returns
 * either {ok: true, update_id} so the caller can advance the offset, or
 * {ok: false, update_id?} when validation fails — in which case the caller
 * MUST dead-letter the raw update and advance past it (returning to poll
 * again would loop on the same malformed payload forever).
 */
function validateUpdate(
  raw: unknown,
): { ok: true; update_id: number } | { ok: false; error: string; update_id: number | undefined } {
  const parsed = TelegramUpdateSchema.safeParse(raw)
  if (parsed.success) {
    return { ok: true, update_id: parsed.data.update_id }
  }
  // Best-effort: pull update_id off the raw object for offset bookkeeping
  // even when the rest of the shape is bad. If we can't, the caller will
  // skip the update entirely (offset stays put — next poll moves on).
  let probedId: number | undefined
  if (raw && typeof raw === 'object' && 'update_id' in raw) {
    const v = (raw as Record<string, unknown>).update_id
    if (typeof v === 'number' && Number.isFinite(v)) probedId = v
  }
  return { ok: false, error: parsed.error.message, update_id: probedId }
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null
}

/**
 * What dead-letter may keep of an update: all of it when `whole` says so of its
 * private chat, otherwise what it is and where it came from.
 */
function withoutTexts(update: unknown, whole: (chatId: number) => boolean): unknown {
  if (!isObj(update)) return { kind: typeof update }
  const kind = Object.keys(update).find((key) => key !== 'update_id' && isObj(update[key]))
  const event = kind === undefined ? undefined : update[kind]
  if (!isObj(event)) return { update_id: Number(update.update_id) }
  const message = isObj(event.message) ? event.message : event // a press carries its message
  const chat = isObj(message.chat) ? message.chat : {}
  const from = isObj(event.from) ? event.from : {}
  if (chat.type === 'private' && typeof chat.id === 'number' && chat.id === from.id && whole(chat.id)) return update
  return { update_id: Number(update.update_id), kind, chat_id: Number(chat.id) }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export class TelegramPoller {
  private readonly deps: PollerDeps
  private readonly getUpdates: GetUpdatesFn
  private readonly sleepFn: (ms: number, signal: AbortSignal) => Promise<void>
  private stopping = false
  // Updates that failed or may have gone to another consumer: each one could
  // have been a press.
  private lostUpdates = 0
  private readonly proofWaiters = new Set<ProofWaiter>()
  // The getUpdates call in flight and the waiters it is a proof for.
  private request: { readonly ctl: AbortController; readonly serves: ReadonlyArray<ProofWaiter> } | undefined
  private offset: number | undefined
  // With the tap `offset` runs ahead of the disk until the batch is safe; this
  // is what the disk says.
  private savedOffset: number | undefined
  // Updates from the saved offset up to this were handed over by a process that
  // died before it could save the offset. Only the first round can bring them
  // again; a number below the offset is a new one (Telegram may begin anew).
  private handedTo: number | undefined
  private readonly stopCtl = new AbortController()
  private runningLoop: Promise<void> | undefined

  constructor(
    deps: PollerDeps,
    overrides?: {
      getUpdates?: GetUpdatesFn
      // Test seam: replace the backoff sleep so retry-loop tests don't pay
      // real wall-clock time (1+2+…+7s adds 28s to the 409 fatal test).
      sleep?: (ms: number, signal: AbortSignal) => Promise<void>
    },
  ) {
    this.deps = deps
    this.offset = this.savedOffset = readUpdateOffset(deps.statePaths)
    if (deps.config.update_tap !== undefined) this.handedTo = readHandedTo(deps.statePaths, this.offset)
    this.sleepFn = overrides?.sleep ?? sleep
    // Default: real grammY API. Test seam: override.
    this.getUpdates = overrides?.getUpdates
      ?? ((params, signal): Promise<Update[]> => {
        // grammY's getUpdates signature accepts a single options object;
        // we shape ours to match.
        const options: {
          offset?: number
          timeout: number
          allowed_updates?: ReadonlyArray<Exclude<keyof Update, 'update_id'>>
        } = { timeout: params.timeout }
        if (params.offset !== undefined) options.offset = params.offset
        if (params.allowed_updates !== undefined) options.allowed_updates = params.allowed_updates
        // grammY types its signal after its own Node shim; at run time it takes
        // the standard one.
        return deps.bot.api.getUpdates(options, signal as Parameters<Bot['api']['getUpdates']>[1])
      })
  }

  /**
   * Validate the bot token via getMe (also a cheap health-check before
   * entering the long-poll loop) and start the polling loop. Resolves
   * when stop() is called and the loop exits, or when fatal errors
   * exceed retry budgets.
   */
  async start(): Promise<void> {
    const { bot, config, log } = this.deps

    // 1. getMe sanity check — verify token is valid and bot_id matches.
    //    grammY's bot.init() does the same getMe internally; we call it
    //    explicitly so we can compare ids before any handler fires.
    if (!bot.isInited()) {
      await bot.init()
    }
    const me = bot.botInfo
    if (me.id !== config.bot_id) {
      throw new Error(
        `telegram bot_id mismatch: token belongs to ${me.id}, config expects ${config.bot_id}`,
      )
    }
    log.info('poller bot identity verified', { id: me.id, username: me.username })

    // 2. Enter the polling loop. We track the loop promise so stop()
    //    can await it.
    this.runningLoop = this.loop()
    await this.runningLoop
  }

  /** Starts watching for lost updates; the result asks for the proof itself. */
  watchForPress(): ProveNoPress {
    const lostBefore = this.lostUpdates
    return async (signal) => (await this.nextRoundHandled(signal)) && this.lostUpdates === lostBefore
  }

  // The loop stays the only caller of getUpdates: it is told to drop a long poll
  // that nobody can trust any more and to run a short round instead. A back-off
  // is never cut short, so retry_after holds; the proof waits or fails. Updates
  // of a dropped request are not confirmed, Telegram sends them again.
  private nextRoundHandled(signal: AbortSignal): Promise<boolean> {
    if (this.stopping || signal.aborted) return Promise.resolve(false)
    return new Promise((resolve) => {
      const waiter: ProofWaiter = {
        finish: (proven) => {
          this.proofWaiters.delete(waiter)
          signal.removeEventListener('abort', onAbort)
          resolve(proven)
        },
      }
      const onAbort = (): void => {
        waiter.finish(false)
        const { request } = this
        // A short round that hangs for nobody is a dead connection: let it go.
        if (request?.serves.includes(waiter) && !request.serves.some((w) => this.proofWaiters.has(w))) {
          request.ctl.abort()
        }
      }
      signal.addEventListener('abort', onAbort, { once: true })
      this.proofWaiters.add(waiter)
      if (this.request?.serves.length === 0) this.request.ctl.abort()
    })
  }

  private allowedUpdates(): typeof ALLOWED_UPDATES {
    return this.deps.tap === undefined ? ALLOWED_UPDATES : ALLOWED_WITH_TAP
  }

  private wasHanded(updateId: number): boolean {
    return this.handedTo !== undefined && updateId < this.handedTo && updateId >= (this.savedOffset ?? 0)
  }

  /** An update is handled. With the tap the offset waits for finishRound(). */
  private advance(updateId: number): void {
    const again = this.wasHanded(updateId)
    this.offset = updateId + 1
    if (this.deps.tap === undefined) {
      writeUpdateOffset(this.deps.statePaths, this.offset)
    } else if (!again) {
      try {
        writeHandedTo(this.deps.statePaths, this.savedOffset, this.offset)
      } catch {
        // It only matters after a crash. A batch must not be cut short here:
        // the next request would confirm updates the tap still writes.
        this.deps.log.warn('what was handed over could not be noted')
      }
    }
  }

  /**
   * Before the next request confirms a round to Telegram: the files of the tap
   * come first. The updates are handled by now, and the tap has a limit.
   */
  private async finishRound(): Promise<void> {
    this.handedTo = undefined
    const { tap, albums } = this.deps
    if (tap === undefined) return
    const release = tap.busy ? albums?.hold() : undefined
    await tap.done()
    release?.()
    if (this.offset === undefined || this.offset === this.savedOffset) return
    writeUpdateOffset(this.deps.statePaths, this.offset)
    this.savedOffset = this.offset
  }

  /** Logs an update that failed and keeps it in dead-letter. */
  private putAside(message: string, update: unknown, updateId: number | undefined, err: unknown, prefix = ''): void {
    const { config, log, statePaths } = this.deps
    let error = err instanceof Error ? err.message : String(err)
    let kept = update
    if (config.update_tap !== undefined) {
      kept = withoutTexts(update, (chatId) => mayKeepWhole(config, chatId))
      if (kept !== update) error = errorCode(err)
    }
    log.error(message, { update_id: updateId, error: errorForLog(config, err) })
    try {
      writeDeadLetter(statePaths, 'updates', { update: kept, error: `${prefix}${error}` })
    } catch (dlErr) {
      log.error('dead-letter write failed', { error: errorForLog(config, dlErr) })
    }
  }

  /**
   * Signal the loop to exit. Safe to call multiple times. Returns when
   * the loop has actually stopped.
   */
  async stop(): Promise<void> {
    this.stopping = true
    if (!this.stopCtl.signal.aborted) {
      this.stopCtl.abort()
    }
    for (const waiter of [...this.proofWaiters]) waiter.finish(false)
    // The next process waits for this one: do not sit out the long poll.
    if (this.deps.tap !== undefined) this.request?.ctl.abort()
    if (this.runningLoop) {
      try {
        await this.runningLoop
      } catch {
        // start() already logged; stop() is best-effort.
      }
    }
  }

  /**
   * Test helper: run exactly one getUpdates round and dispatch the
   * returned updates. Does NOT apply backoff or retry — caller (start
   * loop) is responsible for that.
   */
  async pollOnce(): Promise<PollResult> {
    const getUpdatesParams: {
      offset?: number
      timeout: number
      allowed_updates: ReadonlyArray<Exclude<keyof Update, 'update_id'>>
    } = { timeout: 0, allowed_updates: this.allowedUpdates() }
    if (this.offset !== undefined) getUpdatesParams.offset = this.offset

    const updates = await this.getUpdates(getUpdatesParams)
    this.deps.tap?.take(updates)

    let handled = 0
    let errors = 0
    for (const update of updates as unknown[]) {
      const v = validateUpdate(update)
      if (!v.ok) {
        errors++
        this.putAside('update failed Zod validation — dead-letter, advancing offset', update, v.update_id, v.error, 'invalid update schema: ')
        if (v.update_id !== undefined) {
          this.advance(v.update_id)
        }
        continue
      }
      try {
        if (!this.wasHanded(v.update_id)) await this.deps.onUpdate(update as Update)
        handled++
      } catch (err) {
        errors++
        this.putAside('update handler threw — writing to dead-letter, advancing offset', update, v.update_id, err)
      }
      // ALWAYS advance offset, even on handler error. Otherwise a single
      // bad update poisons the queue forever.
      this.advance(v.update_id)
    }
    await this.finishRound()

    return { handled, errors, offsetAfter: this.offset }
  }

  // ─────────────────────────────────────────────────────────────────
  // Internal loop
  // ─────────────────────────────────────────────────────────────────

  private async loop(): Promise<void> {
    const { log } = this.deps
    let attempt = 0
    let conflict401Counter = 0
    let unauthorizedCounter = 0
    // Track sequential 429s separately from `attempt` so the linear-backoff
    // fallback only kicks in when Telegram omits `retry_after`. Counter
    // resets on any successful getUpdates round below.
    let floodCounter = 0

    while (!this.stopping) {
      // Whoever waits for a proof now is served by the round that starts here.
      const serves = [...this.proofWaiters]
      const ctl = new AbortController()
      try {
        const getUpdatesParams: {
          offset?: number
          timeout: number
          allowed_updates: ReadonlyArray<Exclude<keyof Update, 'update_id'>>
        } = {
          timeout: serves.length > 0 ? 0 : LONG_POLL_TIMEOUT_SEC,
          allowed_updates: this.allowedUpdates(),
        }
        if (this.offset !== undefined) getUpdatesParams.offset = this.offset

        this.request = { ctl, serves }
        let updates: Update[]
        try {
          updates = await this.getUpdates(getUpdatesParams, ctl.signal)
        } finally {
          this.request = undefined
        }

        // Success — reset error counters.
        attempt = 0
        conflict401Counter = 0
        unauthorizedCounter = 0
        floodCounter = 0
        this.deps.tap?.take(updates)

        for (const update of updates as unknown[]) {
          if (this.stopping) break
          const v = validateUpdate(update)
          if (!v.ok) {
            this.lostUpdates++
            this.putAside('update failed Zod validation — dead-letter, advancing offset', update, v.update_id, v.error, 'invalid update schema: ')
            if (v.update_id !== undefined) {
              this.advance(v.update_id)
            }
            continue
          }
          try {
            if (!this.wasHanded(v.update_id)) await this.deps.onUpdate(update as Update)
          } catch (err) {
            this.lostUpdates++
            this.putAside('handler error — dead-letter, advancing offset', update, v.update_id, err)
          }
          this.advance(v.update_id)
        }
        if (!this.stopping && updates.length < FULL_BATCH) {
          for (const waiter of serves) waiter.finish(true)
        }
        await this.finishRound()
      } catch (err) {
        if (this.stopping) return
        // Our own cut of the long poll, not a failure: the short round is next.
        if (ctl.signal.aborted && serves.length === 0 && !(err instanceof GrammyError)) continue
        const cls = classifyError(err)
        attempt++

        if (cls.kind === 'conflict') {
          conflict401Counter++
          // Whoever else reads the queue may have taken a press with it.
          this.lostUpdates++
          this.deps.tap?.end('another program asks for the updates')
          if (conflict401Counter >= MAX_409_ATTEMPTS) {
            log.error('409 Conflict persists — another poller owns the token; giving up', {
              attempts: conflict401Counter,
            })
            // Throw so server.ts's start() wrapper triggers shutdown. Returning
            // would leave the MCP server alive with no active consumer.
            throw new PollerFatalError(
              'conflict',
              `409 Conflict persisted across ${conflict401Counter} attempts: ${cls.message}`,
              conflict401Counter,
            )
          }
          const delay = Math.min(1000 * attempt, BACKOFF_CAP_MS)
          log.warn('409 Conflict from getUpdates, backing off', {
            attempt: conflict401Counter,
            delay_ms: delay,
            description: cls.message,
          })
          await this.sleepFn(delay, this.stopCtl.signal)
          continue
        }

        if (cls.kind === 'unauthorized') {
          unauthorizedCounter++
          if (unauthorizedCounter >= MAX_401_ATTEMPTS) {
            log.error('401 Unauthorized — token rejected; exiting poller', {
              attempts: unauthorizedCounter,
            })
            // Throw so server.ts shuts down rather than running as a zombie
            // MCP server with a revoked token.
            throw new PollerFatalError(
              'unauthorized',
              `401 Unauthorized after ${unauthorizedCounter} attempts: ${cls.message}`,
              unauthorizedCounter,
            )
          }
          const delay = Math.min(1000 * attempt, BACKOFF_CAP_MS)
          log.warn('401 Unauthorized from getUpdates, retrying briefly', {
            attempt: unauthorizedCounter,
            delay_ms: delay,
            description: cls.message,
          })
          await this.sleepFn(delay, this.stopCtl.signal)
          continue
        }

        if (cls.kind === 'flood') {
          floodCounter++
          const delay = floodSleepMs(cls.retryAfterSec, floodCounter)
          log.warn('429 Too Many Requests from getUpdates, honouring retry_after', {
            attempt: floodCounter,
            delay_ms: delay,
            retry_after_sec: cls.retryAfterSec,
            description: cls.message,
          })
          await this.sleepFn(delay, this.stopCtl.signal)
          continue
        }

        if (cls.kind === 'fatal') {
          log.error('fatal poller error; exiting', { error: cls.message })
          return
        }

        // Transient network / Telegram 5xx: exponential reconnect backoff,
        // retry forever (task #17). Counter resets on any successful round
        // above, so a single good poll brings us back to the 1s step.
        const delay = reconnectSleepMs(attempt)
        log.warn('transient poller error, retrying', {
          attempt,
          delay_ms: delay,
          error: cls.message,
        })
        await this.sleepFn(delay, this.stopCtl.signal)
      }
    }
  }
}
