// TmuxMirror — read-only «what is the agent doing right now» surface.
//
// Polls `tmux capture-pane` for a configured pane, strips ANSI/control
// sequences, runs the bytes through the same secret redactor used for
// Telegram-bound text, then re-renders the result into ONE rolling
// Telegram message via editMessageText. Identical poll output (same hash)
// is a no-op: we never spam Telegram when the pane is idle.
//
// Lifecycle:
//   start() — sets enabled=true, captures the pane, sends the initial
//     message, arms the internal interval.
//   onPoll() — public for tests; the interval also calls this. Captures,
//     diffs against the last hash, and either edits or skips.
//   stop()  — clears the interval, attempts to deleteMessage (best effort),
//     forgets the messageId so a future start() begins clean.
//
// Failure modes:
//   tmux exec fails (session gone, binary missing) → render an «unavailable»
//     state into the rolling message and keep polling. Self-heals on the
//     next successful capture.
//   editMessageText returns 4xx «message not found» → forget messageId so
//     the next poll re-sends. (Tests cover error_code 400.)
//   429 (real, or the rate-limited layer's local flood-gate skip) → pause
//     ALL mirror I/O until now + the REAL retry_after. Mirror calls are
//     `background`, so the rate-limited layer never retries them in-process.
//
// Flood control (incident 2026-10-16: ~12 edits/min to one message earned a
// ~7h bot-wide 429 ban that the mirror then kept hitting):
//   • the dedup hash runs over a NORMALISED body (normalizeForHash). Only
//     Claude Code's own volatile status rows are touched — the spinner row,
//     rows carrying "esc to interrupt", agent rows "<elapsed> · ↓ <n>k
//     tokens", and an elapsed column at a row's tail. Inside those rows the
//     counters are masked; every other line is hashed verbatim, so a real
//     change like "Timeout: 20s" → "Timeout: 30s" still edits;
//   • safety net: when only masked counters moved, the mirror still refreshes
//     once every `forceRefreshMs` (default 5 min) so the counters never go
//     stale for long;
//   • at most one edit per `minEditIntervalMs` (default 20s) and at most
//     `maxEditsPerMinute` (default 3) in any rolling 60s window. A change that
//     arrives inside the window is NOT dropped — lastHash stays stale, so the
//     first poll after the window opens ships the latest pane.
//   safe-telegram-api already applies a redactor on the outbound path, but
//     we run our own pass first so the queued payload is already redacted
//     by the time it sits in the rate-limit queue.
//
// What this module DOES NOT do (deliberate out-of-scope):
//   • Telegram → tmux keystroke injection (control surface, future PR).
//   • Voice transcription / screenshots.
//   • Multiple panes per session.

import { createHash } from 'crypto'

import type { Logger } from '../log.js'
import type { TelegramApi } from '../channel/tools.js'
import {
  shouldMirrorTmuxForChat,
  type MultichatPolicy,
} from '../chats/policy-loader.js'
import { isProgressBusyError } from '../safety/rate-limited-telegram-api.js'
import { classifyEditError } from '../safety/telegram-edit-classifier.js'
import {
  filterPane,
  capLines,
  DEFAULT_HIDDEN_SEGMENTS,
  type RenderMode,
  type SegmentType,
} from './tmux-pane-filter.js'
// The capture-pane exec seams + ANSI strip live in the shared pane-capture
// module so TmuxMirror and TaskRealityMirror never duplicate the capture code
// path. Re-exported below for backward-compat (tests import them from here).
import {
  defaultTmuxExec,
  socketArgs,
  stripAnsi,
  type TmuxExec,
  type TmuxExecResult,
} from './pane-capture.js'

export type { TmuxExec, TmuxExecResult }

/**
 * @deprecated Use {@link shouldMirrorTmuxForChat} from
 *   `chats/policy-loader` directly. This symbol stays exported for
 *   backward compatibility ONLY — any caller still wired to it would
 *   otherwise re-introduce the fail-OPEN regression HIGH #9 (codex
 *   review 2026-05-27) eliminated: pre-fix this function returned
 *   `true` for chats absent from `policy.chats`, leaking warchief
 *   pane content into misconfigured public groups. Re-implemented as
 *   a thin shim around the fail-CLOSED primitive so legacy imports
 *   get the correct semantics automatically (FIX-C bug #4, codex
 *   status #4).
 *
 * Signature delta vs. the new primitive: this helper accepts
 * `policy?: MultichatPolicy` (optional) for source-compat with the old
 * call sites. An omitted policy is forwarded as `null`, preserving
 * the "legacy single-DM mode" branch in `shouldMirrorTmuxForChat`.
 */
export function shouldEnableMirror(
  chatId: string,
  policy?: MultichatPolicy,
): boolean {
  return shouldMirrorTmuxForChat(policy ?? null, chatId)
}

export interface TmuxMirrorOptions {
  api: TelegramApi
  log: Logger
  chatId: string
  // tmux target spec, e.g. `channel-myagent:0.0` (session:window.pane).
  paneTarget: string
  // Optional tmux socket name (`tmux -L <name>`). Empty/omitted = default
  // socket. Channel units on a dedicated socket (boot-race isolation)
  // need every capture-pane addressed to that socket.
  socketName?: string
  // Optional tmux socket path (`tmux -S <path>`), used instead of socketName.
  socketPath?: string
  // Polling cadence. Tests usually drive `onPoll()` directly and pass a
  // long interval so the interval never fires within the test window.
  pollIntervalMs: number
  // -S argument to capture-pane: N most recent lines.
  lineCount: number
  // Optional: replace the default child-process driver. Default uses
  // execFile + promisify. Tests inject a function returning canned output.
  exec?: TmuxExec
  // Optional: replace redactSecrets pipeline. Default = identity (the
  // safe-telegram-api wrapper still redacts on the send path, so this
  // second pass is defence-in-depth). Wiring callers (server.ts) pass
  // the same redactor that the safe-telegram-api uses.
  redact?: (text: string) => string
  // Optional: clock override for status timestamps. Default Date.now.
  now?: () => number
  setTimer?: (cb: () => void, ms: number) => NodeJS.Timeout
  clearTimer?: (handle: NodeJS.Timeout) => void
  // Telegram body cap. Defaults to 4096 — the hard limit on sendMessage.
  maxBodyChars?: number
  // Optional: segment types to hide from the rendered mirror. When
  // omitted, `DEFAULT_HIDDEN_SEGMENTS` from tmux-pane-filter is used —
  // boot banner, inbound-injection warning, footer hints, AND the input
  // box — so the rolling message only carries semantically useful pane
  // content. Pass an empty array to disable filtering entirely (raw
  // pane mirror).
  hideSegments?: ReadonlyArray<SegmentType>
  // Optional: anchor mode for the mirror (see `RenderMode`). Default
  // `latest_inbound_only` — show only the activity that came AFTER the
  // warchief's last inbound message. Use `full_pane` for the legacy
  // whole-pane mirror (debugging or wide-terminal screenshots).
  mode?: RenderMode
  // Optional: cap on the number of lines surfaced into the rendered
  // body. Default 14 (≈70% of an iPhone Telegram screen at the moment).
  // Set to 0 to disable. Trimming removes from the top (oldest content)
  // and prepends a `… +N lines` marker; see `capLines`.
  maxLines?: number
  // Multichat policy reference. Evaluated against `this.chatId` at
  // every public entry point (start / onPoll / bump / stop) via
  // {@link shouldMirrorTmuxForChat}, which is fail-CLOSED for chats
  // absent from `policy.chats`. Pass `null` (or omit) to preserve
  // legacy single-DM behaviour where the mirror always runs.
  //
  // Migrated from the boolean `enabled` option (codex review
  // 2026-05-27, HIGH #9): a construction-time boolean computed from a
  // global `shouldEnableMirror(warchiefChatId, policy)` would leak the
  // warchief's mirror permission across the wrong chat instance, and
  // would not react if the chat-id field of TmuxMirror diverged from
  // the chat used to compute `enabled`.
  policy?: MultichatPolicy | null
  // Minimum gap between two editMessageText calls. Default 20_000 ms. 0
  // disables the gap (tests / debugging only).
  minEditIntervalMs?: number
  // Hard edit budget per rolling 60s window. Default 3. 0 disables.
  maxEditsPerMinute?: number
  // Counter-only refresh cadence: when the normalised body is unchanged but
  // the raw one differs, refresh after this long anyway. Default 300_000.
  // 0 disables the refresh.
  forceRefreshMs?: number
  // Use the live message's reply-safe path and replace before deleting.
  withLiveProgress?: boolean
}

export interface TmuxMirrorStatus {
  enabled: boolean
  // Permanently disabled by a Telegram error class (forbidden / parse).
  // While `disabled` is true the mirror does no I/O even if `enabled`
  // is still true (stop() hasn't been called). Exposed so operators
  // and tests can distinguish "the mirror is off because we asked it
  // to stop" from "the mirror is off because Telegram refuses".
  disabled?: boolean
  policyBlocked?: boolean
  messageId?: number
  lastHash?: string
  lastError?: string
  lastPollAt?: number
  // Epoch ms until which the mirror is parked after a 429. Present only
  // while the pause is active.
  pausedUntil?: number
}

// Telegram HTML parse mode keeps `<pre>` formatting intact. `background`
// marks every mirror call as non-essential for the rate-limited layer's
// flood gate (skipped while a 429 is active, never retried in-process).
const HTML_OPTS = { parse_mode: 'HTML' as const, background: true }
const PROGRESS_OPTS = { background: true, progress: true }
const PROGRESS_HTML_OPTS = { ...HTML_OPTS, ...PROGRESS_OPTS }

export const DEFAULT_MIN_EDIT_INTERVAL_MS = 20_000
export const DEFAULT_MAX_EDITS_PER_MINUTE = 3
export const DEFAULT_FORCE_REFRESH_MS = 5 * 60_000
const EDIT_WINDOW_MS = 60_000
// Pause applied when Telegram's 429 carried no retry_after.
const DEFAULT_FLOOD_PAUSE_S = 30
const CLEANUP_RETRY_MS = 5_000
const MAX_CLEANUP_RETRIES = 10

// Debounce window for bump(). A burst of inbound messages within this
// window collapses to a single delete+resend, avoiding both Telegram
// rate-limit pressure and visible flicker for the warchief.
const BUMP_DEBOUNCE_MS = 1500
// Max time bump() will wait for a concurrent interval poll to release
// the inFlight slot before kicking its own poll anyway. 2s is well
// above a healthy poll round-trip (<200ms) but below the 5s tmux exec
// timeout, so a stuck poll won't strand the bump caller indefinitely.
const BUMP_WAIT_MAX_MS = 2000
const BUMP_WAIT_TICK_MS = 25

// ANSI / control stripping is provided by the shared pane-capture module
// (imported above as `stripAnsi`) so the capture code path is single-sourced.

// Claude Code's pane decorates output with glyphs that iOS Telegram renders
// with EMOJI presentation (⏺ U+23FA tool bullet, ⚠ U+26A0 warning). The
// owner's style forbids emoji in any surface, so the mirror swaps them for
// text-presentation equivalents and drops variation selectors entirely
// (U+FE0E/U+FE0F would re-toggle presentation on some clients).
const GLYPH_MAP: ReadonlyArray<readonly [RegExp, string]> = [
  [/⏺/g, '●'], // ⏺ -> ● (BLACK CIRCLE renders as text)
  [/⚠/g, '(!)'], // ⚠ -> (!)
  [/[\uFE0E\uFE0F]/g, ''], // variation selectors (invisible — keep as escapes)
]

function sanitizeTerminalGlyphs(text: string): string {
  let out = text
  for (const [re, repl] of GLYPH_MAP) out = out.replace(re, repl)
  return out
}

function htmlEscape(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function hash(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16)
}

// Spinner frames Claude Code (and braille spinners) draw at a row's start.
const SPINNER_CLASS = '[\\u2800-\\u28FF✻✽✶✳✢✺✹✸✷⋆∗*·●]'
// One elapsed-time unit: "3m", "38s", "1d", "450ms", "2.4s".
const UNIT = String.raw`\d+(?:\.\d+)?(?:ms|[dhms])\b`

// Rows Claude Code rewrites on every tick. Only these are normalised.
const VOLATILE_ROW_PATTERNS: ReadonlyArray<RegExp> = [
  // Spinner / status row: "✻ Cogitating… (3m 38s · ↓ 214.9k tokens …)".
  /esc to interrupt/i,
  // (`<pre>` may prefix the body's first row.)
  new RegExp(String.raw`^(?:<pre>)?\s*${SPINNER_CLASS}\s+[A-Z][A-Za-z]*…`),
  // Agent row: "<elapsed> · ↓ <n>k tokens".
  new RegExp(String.raw`${UNIT}(?:\s+${UNIT})*\s*·\s*[↑↓]\s*\d[\d.,]*\s*[kKmM]?\s+tokens?\b`),
  // Elapsed column at the row's tail, ≥2 units, set off by "·" or a column
  // gap: "agent-2   1d 0h 17m". A single unit after one space
  // ("Timeout: 20s") is deliberately NOT matched.
  // (`</pre>` may close the body's last row.)
  new RegExp(String.raw`(?:·|\s{2,})\s*${UNIT}(?:\s+${UNIT})+\s*(?:</pre>)?$`),
]

// Masks applied INSIDE a volatile row. Order matters: token counters and
// durations run before the bare-number rules they would otherwise feed.
const ROW_MASKS: ReadonlyArray<readonly [RegExp, string]> = [
  [/[↑↓]?\s*\d[\d.,]*\s*[kKmM]?\s+tokens?\b/g, '#tok'],
  [new RegExp(String.raw`${UNIT}(?:\s+${UNIT})*`, 'g'), '#t'],
  [/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, '#clk'],
  [/\b\d+(?:\.\d+)?\s*%/g, '#pct'],
  [/\b[A-Z][A-Za-z]*…/g, '#verb'],
  [new RegExp(SPINNER_CLASS, 'g'), ''],
]

function isVolatileRow(line: string): boolean {
  return VOLATILE_ROW_PATTERNS.some((re) => re.test(line))
}

/**
 * Normalise a rendered mirror body for change detection only (the body that
 * ships to Telegram is untouched). Only Claude Code's volatile status rows
 * (spinner row, "esc to interrupt", agent "<elapsed> · ↓ <n>k tokens" rows,
 * a trailing elapsed column) get their counters masked; every other line is
 * kept verbatim, so real content changes always alter the hash.
 */
export function normalizeForHash(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      if (!isVolatileRow(line)) return line
      let out = line
      for (const [re, repl] of ROW_MASKS) out = out.replace(re, repl)
      return out.replace(/\s+/g, ' ').trim()
    })
    .join('\n')
}

// Default exec lives in pane-capture (shared with TaskRealityMirror), imported
// above as `defaultTmuxExec`.

// Render the body. Wraps content in a `<pre>` block and enforces the body
// cap by trimming from the TOP (oldest lines) — the warchief almost always
// cares about the most recent output. No header: the mirror opens as just
// the terminal window. An error, when present, surfaces as a single italic
// line above the pane so failures stay visible.
function renderBody(rawPane: string, errorMsg: string | undefined, maxChars: number): string {
  const header = errorMsg ? `<i>${htmlEscape(errorMsg)}</i>\n` : ''
  const footer = '' // reserved for future state lines
  const overhead = '<pre></pre>'.length
  const reserved = header.length + footer.length + overhead + 32 // safety
  const budget = Math.max(256, maxChars - reserved)

  let payload = htmlEscape(rawPane)
  let truncated = false
  if (payload.length > budget) {
    payload = payload.slice(payload.length - budget)
    // Try to break on the next newline so we don't slice mid-line.
    const nl = payload.indexOf('\n')
    if (nl >= 0 && nl < 200) {
      payload = payload.slice(nl + 1)
    }
    truncated = true
  }
  const prefix = truncated ? '… [truncated]\n' : ''
  return `${header}<pre>${prefix}${payload}</pre>${footer}`
}

export class TmuxMirror {
  private readonly api: TelegramApi
  private readonly log: Logger
  private readonly chatId: string
  private readonly paneTarget: string
  private readonly socketFlags: string[]
  private readonly pollIntervalMs: number
  private readonly lineCount: number
  private readonly exec: TmuxExec
  private readonly redact: (text: string) => string
  private readonly now: () => number
  private readonly setTimer: NonNullable<TmuxMirrorOptions['setTimer']>
  private readonly clearTimer: NonNullable<TmuxMirrorOptions['clearTimer']>
  private readonly maxBodyChars: number
  private readonly hideSegments: ReadonlyArray<SegmentType>
  private readonly mode: RenderMode
  private readonly maxLines: number
  private readonly minEditIntervalMs: number
  private readonly maxEditsPerMinute: number

  private timer: ReturnType<typeof setInterval> | null = null
  private enabled = false
  // Permanent disable. Set when Telegram returns 401/403 (forbidden)
  // OR when a parse_mode failure happens — both signal that the chat
  // cannot accept the mirror content, and retrying would loop forever.
  // Distinct from `enabled` (which tracks "polling armed"): a disabled
  // mirror can still be `enabled` until stop() runs, but every public
  // entry-point bails on `disabled` before performing any I/O.
  private disabled = false
  // Multichat policy reference. Re-evaluated against `this.chatId` on
  // every public entry point (`shouldMirrorTmuxForChat(policy,
  // chatId)`) so the mirror gates fail-closed for chats absent from
  // policy. Distinct from `enabled`, which tracks the runtime
  // "is the polling loop currently armed" state.
  private readonly policy: MultichatPolicy | null
  private messageId: number | undefined
  private lastHash: string | undefined
  private lastError: string | undefined
  private lastPollAt: number | undefined
  private lastBumpAt: number | undefined
  private pendingBump = false
  // In-flight guard: while a poll is processing (capture + send/edit),
  // overlapping calls return early. Combined with hash-dedup this keeps
  // Telegram traffic O(1) per pane change rather than O(N) per poll.
  private activePoll: Promise<void> | undefined
  private stopping: Promise<void> | undefined
  private cleanupTimer: NodeJS.Timeout | undefined
  private cleanupInFlight: Promise<void> | undefined
  // Retired messages remain here until Telegram confirms their absence.
  private readonly pendingDeletes = new Set<number>()
  // 429 pause: no Telegram I/O (and no capture) while now() < pausedUntil.
  private pausedUntil = 0
  // Timestamps (this.now()) of recent edit ATTEMPTS — every attempt hits the
  // API, so failed ones count against the budget too.
  private editTimes: number[] = []
  // Last edit attempt, kept apart from editTimes (which is pruned to the
  // 60s window) so a minEditIntervalMs above 60s is still honoured.
  private lastEditAttemptAt: number | undefined
  // Raw (un-normalised) hash and time of the body currently on screen —
  // drive the counter-only refresh safety net.
  private lastRawHash: string | undefined
  private lastShownAt: number | undefined
  private readonly forceRefreshMs: number
  private readonly withLiveProgress: boolean

  constructor(opts: TmuxMirrorOptions) {
    this.api = opts.api
    this.log = opts.log
    this.chatId = opts.chatId
    this.paneTarget = opts.paneTarget
    this.socketFlags = socketArgs(opts)
    this.pollIntervalMs = opts.pollIntervalMs
    this.lineCount = opts.lineCount
    this.exec = opts.exec ?? defaultTmuxExec
    this.redact = opts.redact ?? ((s) => s)
    this.now = opts.now ?? ((): number => Date.now())
    this.setTimer = opts.setTimer ?? setTimeout
    this.clearTimer = opts.clearTimer ?? clearTimeout
    this.maxBodyChars = opts.maxBodyChars ?? 4096
    this.hideSegments = opts.hideSegments ?? DEFAULT_HIDDEN_SEGMENTS
    this.mode = opts.mode ?? 'latest_inbound_only'
    this.maxLines = opts.maxLines ?? 14
    this.policy = opts.policy ?? null
    this.minEditIntervalMs = opts.minEditIntervalMs ?? DEFAULT_MIN_EDIT_INTERVAL_MS
    this.maxEditsPerMinute = opts.maxEditsPerMinute ?? DEFAULT_MAX_EDITS_PER_MINUTE
    this.forceRefreshMs = opts.forceRefreshMs ?? DEFAULT_FORCE_REFRESH_MS
    this.withLiveProgress = opts.withLiveProgress ?? false
  }

  private isPaused(): boolean {
    return this.now() < this.pausedUntil
  }

  // Park the mirror for the REAL retry_after (no cap). Only ever extends.
  private pauseForFlood(retryAfterSec: number | undefined): number {
    const sec =
      retryAfterSec !== undefined && retryAfterSec > 0 ? retryAfterSec : DEFAULT_FLOOD_PAUSE_S
    const until = this.now() + sec * 1000
    if (until > this.pausedUntil) this.pausedUntil = until
    return sec * 1000
  }

  // Edit budget: min gap since the last attempt AND rolling-window cap.
  private editBudgetAvailable(t: number): boolean {
    const last = this.lastEditAttemptAt
    if (this.minEditIntervalMs > 0 && last !== undefined && t - last < this.minEditIntervalMs) {
      return false
    }
    this.editTimes = this.editTimes.filter((x) => t - x < EDIT_WINDOW_MS)
    if (this.maxEditsPerMinute > 0 && this.editTimes.length >= this.maxEditsPerMinute) {
      return false
    }
    return true
  }

  // Per-chat fail-closed gate. Returns `false` when the configured
  // chatId is not allowed to receive the rolling tmux mirror — every
  // operation that posts or edits pane content bails out on this signal.
  private isMirrorAllowed(): boolean {
    return shouldMirrorTmuxForChat(this.policy, this.chatId)
  }

  // Pure rendering: turn a tmux exec result into the final body. Side
  // effects are confined to `this.lastError` so the caller can surface the
  // last failure reason via status() without re-parsing. Never throws —
  // a failing redact callback is caught and rendered as an error state.
  private buildRendered(result: TmuxExecResult): string {
    if (result.exitCode !== 0) {
      this.lastError = result.stderr.trim() || `tmux exited ${result.exitCode}`
      const errMsg = `tmux unavailable: ${this.lastError.slice(0, 200)}`
      return renderBody('(no output)', errMsg, this.maxBodyChars)
    }
    const cleaned = stripAnsi(result.stdout)
    // Drop banner / warning / footer / input-box BEFORE redaction — the
    // filter's anchors look at the raw textual structure (box corners,
    // specific phrases, U+2500 separators) and must not be perturbed by
    // token replacement. We also need the `latest_inbound_only` mode to
    // see the verbatim `← <channel>:` pivot line. Empty hide list +
    // `full_pane` mode short-circuits to raw cleaned text (raw mirror
    // debug path).
    const needsFilter = this.hideSegments.length > 0 || this.mode !== 'full_pane'
    let filtered = needsFilter
      ? filterPane(cleaned, { hide: this.hideSegments, mode: this.mode })
      : cleaned
    // Glyph sanitization runs AFTER the structural pane filter (its anchors
    // read the raw pane layout) and BEFORE redaction/rendering, so no
    // emoji-presentation glyph survives into the Telegram message.
    filtered = sanitizeTerminalGlyphs(filtered)
    // Line cap runs AFTER the segment filter so the warchief's iPhone
    // sees a tidy ~14-line tail of the post-filter content, not a
    // 14-line slice of raw tmux output that includes hidden segments.
    // `capLines(_, 0)` is a no-op — keeps the existing 4096-char body
    // cap as the only safety net for callers that opt out.
    if (this.maxLines > 0) {
      filtered = capLines(filtered, this.maxLines)
    }
    // Telegram rejects `<pre></pre>` with no inner text as "message
    // text is empty" (400). If the filter (or line cap, or mode pivot)
    // consumed everything (idle pane / fresh session / over-aggressive
    // hide list), render a placeholder so the rolling message stays
    // visible and the self-heal path can still fire on next poll.
    if (filtered.trim() === '') {
      filtered = '(no visible output)'
    }
    let redacted: string
    try {
      redacted = this.redact(filtered)
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err)
      this.log.warn('tmux mirror redact threw (rendered as error)', {
        error: this.lastError,
      })
      const errMsg = `redactor failed: ${this.lastError.slice(0, 200)}`
      return renderBody('(redacted suppressed)', errMsg, this.maxBodyChars)
    }
    this.lastError = undefined
    return renderBody(redacted, undefined, this.maxBodyChars)
  }

  status(): TmuxMirrorStatus {
    // Use conditional spread to honour `exactOptionalPropertyTypes: true`:
    // optional fields must be omitted when unset rather than explicitly
    // undefined.
    const out: TmuxMirrorStatus = { enabled: this.enabled }
    if (this.disabled) out.disabled = true
    if (!this.isMirrorAllowed()) out.policyBlocked = true
    if (this.messageId !== undefined) out.messageId = this.messageId
    if (this.lastHash !== undefined) out.lastHash = this.lastHash
    if (this.lastError !== undefined) out.lastError = this.lastError
    if (this.lastPollAt !== undefined) out.lastPollAt = this.lastPollAt
    if (this.isPaused()) out.pausedUntil = this.pausedUntil
    return out
  }

  async start(): Promise<void> {
    if (this.cleanupInFlight) {
      this.cancelCleanupRetry()
      await this.cleanupInFlight
    }
    if (this.stopping) await this.stopping
    this.cancelCleanupRetry()
    if (!this.isMirrorAllowed()) {
      // Policy says no mirror for this chat (typically a public group).
      // Log once on the first start() so an operator can see why the
      // pane never appears, then return — no timers, no Telegram I/O.
      this.log.info('tmux mirror disabled for this chat (policy)', {
        chat_id: this.chatId,
      })
      await this.runPoll('cleanup')
      return
    }
    if (this.disabled || this.enabled) {
      await this.runPoll('cleanup')
      return
    }
    this.enabled = true
    // First poll runs synchronously inside start() so the caller can
    // observe the initial message_id (and tests can assert on it without
    // waiting on the interval).
    await this.runPoll('start')
    // stop() could have been called while the first poll was awaiting.
    // Don't arm the interval in that case — it would just spin forever
    // bailing out at the enabled-check inside onPoll.
    //
    // Same guard for `disabled`: if the first poll's send/edit hit a
    // permanent error (403, parse), handleSendError/handleEditError
    // already flipped `disabled=true` and called disarmTimer() — but
    // disarmTimer is a no-op when the timer hasn't been armed yet.
    // Without this extra check, setInterval would arm AFTER the
    // disable transition, defeating FIX-C bug #5 in the start path.
    if (!this.enabled) return
    if (this.disabled) return
    this.timer = setInterval(() => {
      this.onPoll().catch((err: unknown) => {
        // Should never reach here — onPoll catches everything internally —
        // but guard the interval callback anyway so a bug here can't crash
        // the host process.
        this.log.warn('tmux mirror onPoll uncaught', {
          error: err instanceof Error ? err.message : String(err),
        })
      })
    }, this.pollIntervalMs)
  }

  // Re-anchor the rolling message at the bottom of the chat. Coexistence
  // keeps the current message until Telegram accepts the replacement.
  // Triggered by Telegram-side events (e.g. an incoming warchief
  // message scrolled the mirror up the conversation). The method is
  // idempotent on a disabled or empty mirror — both states are no-ops.
  //
  // Debounce: a burst of inbound messages (multi-part voice replies,
  // album bursts) would otherwise issue one replacement per message
  // and hit safe-telegram-api's per-chat rate limit. We collapse calls
  // within BUMP_DEBOUNCE_MS to a single bump.
  //
  // Concurrency: if an interval poll is already in flight we wait a
  // bounded amount of time for it to finish before our forced poll
  // grabs the slot — otherwise the inFlight guard would silently
  // degrade bump() to "delete now, recreate on next interval tick",
  // breaking the «immediately re-send» contract (review 2026-05-20).
  async bump(): Promise<void> {
    if (!this.isMirrorAllowed()) return
    if (!this.enabled) return
    if (this.disabled) return
    // During a 429 pause the mirror stays where it is.
    if (this.isPaused()) {
      if (this.withLiveProgress) this.pendingBump = true
      return
    }
    // Debounce: skip if we just bumped. Note: we DO clear the inbound
    // signal even when skipping — the goal is just to coalesce.
    const t = this.now()
    if (this.lastBumpAt !== undefined && t - this.lastBumpAt < BUMP_DEBOUNCE_MS) {
      return
    }
    this.lastBumpAt = t

    if (!this.withLiveProgress && this.messageId !== undefined) {
      const old = this.messageId
      this.messageId = undefined
      this.lastHash = undefined
      this.lastRawHash = undefined
      try {
        await this.api.deleteMessage(this.chatId, old)
      } catch (err) {
        this.log.warn('tmux mirror bump delete failed (ignored)', {
          chat_id: this.chatId,
          message_id: old,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
    // stop() may have flipped `enabled` during the delete await; bail
    // before sending anything so we don't resurrect a disabled mirror.
    if (!this.enabled) return

    // Force the next poll to acquire the inFlight slot — wait briefly
    // for any concurrent interval poll to finish so our send goes
    // through. Bounded by BUMP_WAIT_MAX_MS to avoid hanging on a stuck
    // poll (e.g. tmux exec hanging for the full 5s timeout).
    //
    // MED-A #3: this wait-bound uses Date.now() rather than this.now()
    // — it is a REAL-TIME backstop against a stuck poll, not part of
    // the mirror's logical clock. With a fake `now()` injected for
    // tests, the loop with this.now() never advanced (the clock
    // doesn't tick on its own) and the test process could hang for
    // BUMP_WAIT_MAX_MS of wall-clock real-setTimeout sleeps anyway —
    // worse, if the test pinned `now` to a single value the loop
    // could spin in a way the fake setTimeout never released. Wall-
    // clock Date.now() makes the bound deterministic and unrelated
    // to the test clock.
    const waitStart = Date.now()
    while (this.activePoll && Date.now() - waitStart < BUMP_WAIT_MAX_MS) {
      await new Promise<void>((r) => setTimeout(r, BUMP_WAIT_TICK_MS))
      if (!this.enabled) return
    }
    await this.runPoll(this.withLiveProgress ? 'bump' : 'poll')
  }

  // Re-arm a mirror that flipped `disabled=true` due to a permanent
  // Telegram error (forbidden / parse). Clears the disabled flag,
  // resets lastError, AND flips `enabled` back to false so the
  // caller's subsequent start() can re-arm the polling loop.
  // Idempotent on a healthy mirror (no-op when not disabled). Wire
  // `/mirror on` to call this before start() so the warchief doesn't
  // have to restart the plugin to recover from a 403/parse error
  // (MED-A #2).
  //
  // Sequence: reset() -> start(). reset() clears the permanent-
  // disable latch and the enabled flag so start()'s early-return
  // guards both fall through; start() then runs the initial poll
  // and (if it succeeds) arms the interval. If the underlying
  // condition that caused the original disable is still present,
  // the next send/edit will re-flip `disabled=true` via
  // handleSendError / handleEditError exactly as before — reset()
  // is a recovery primitive, not a force-override.
  reset(): void {
    if (!this.disabled) return
    this.disabled = false
    this.enabled = false
    this.lastError = undefined
  }

  async stop(): Promise<void> {
    // FIX-C bug #3 (codex status #3) — stop() must always be cleanup,
    // never a no-op gated by policy.
    //
    // Pre-fix: if the chat was REVOKED from policy mid-life (warchief
    // edits policy.yaml while the mirror is running), the early-return
    // gate fired and stop() exited without disarming the interval
    // timer or attempting to delete the rolling message. The interval
    // kept waking up — every tick still bailed inside onPoll() on the
    // same gate, so no Telegram writes, but the host process held an
    // orphan timer until SIGTERM, and the rolling pane message stayed
    // permanently visible in the chat (no way to clean it up after
    // the policy edit).
    //
    // Post-fix: stop() is unconditional cleanup — always disarm the
    // timer + best-effort delete the message. The policy gate stays on
    // start() / onPoll() / bump() (entry points that perform Telegram
    // writes), where fail-closed is correct.
    this.enabled = false
    this.disarmTimer()
    if (this.withLiveProgress) {
      this.pendingBump = false
      // Wait for the accepted ID before taking the cleanup snapshot.
      if (this.stopping) return this.stopping
      this.stopping = this.stopWithLiveProgress()
      try {
        await this.stopping
      } finally {
        this.stopping = undefined
      }
      return
    }
    if (this.messageId !== undefined) {
      try {
        await this.api.deleteMessage(this.chatId, this.messageId)
      } catch (err) {
        // Best-effort; deletion is cosmetic.
        this.log.warn('tmux mirror delete failed (ignored)', {
          chat_id: this.chatId,
          message_id: this.messageId,
          error: err instanceof Error ? err.message : String(err),
        })
      }
      this.messageId = undefined
    }
    this.lastHash = undefined
    this.lastRawHash = undefined
  }

  private async stopWithLiveProgress(): Promise<void> {
    this.cancelCleanupRetry()
    if (this.cleanupInFlight) await this.cleanupInFlight
    await this.activePoll?.catch(() => {
      // A failed pane capture cannot prevent cleanup of known IDs.
    })
    if (this.messageId !== undefined) this.pendingDeletes.add(this.messageId)
    this.messageId = undefined
    this.lastHash = undefined
    this.lastRawHash = undefined
    if (await this.deletePendingMessages()) this.scheduleCleanupRetry(1)
  }

  private cancelCleanupRetry(): void {
    if (this.cleanupTimer === undefined) return
    this.clearTimer(this.cleanupTimer)
    this.cleanupTimer = undefined
  }

  private scheduleCleanupRetry(attempt: number): void {
    const pauseRemaining = this.pausedUntil - this.now()
    const delay = pauseRemaining > 0 ? pauseRemaining : CLEANUP_RETRY_MS
    const timer = this.setTimer(() => {
      this.cleanupInFlight = this.deletePendingMessages('retry').then((retryable) => {
        // An explicit start or stop may have cancelled this retry during I/O.
        if (this.cleanupTimer !== timer) return
        this.cleanupTimer = undefined
        if (!retryable) return
        if (attempt < MAX_CLEANUP_RETRIES) {
          this.scheduleCleanupRetry(attempt + 1)
        } else {
          this.log.warn('tmux mirror cleanup retries exhausted', {
            chat_id: this.chatId,
            pending_deletes: this.pendingDeletes.size,
          })
        }
      }).catch((err: unknown) => {
        this.cleanupTimer = undefined
        this.log.warn('tmux mirror cleanup retry failed', {
          chat_id: this.chatId,
          error: err instanceof Error ? err.message : String(err),
        })
      }).finally(() => {
        this.cleanupInFlight = undefined
      })
    }, delay)
    this.cleanupTimer = timer
    timer.unref?.()
  }

  private async deletePendingMessages(mode: 'cleanup' | 'bump' | 'retry' = 'cleanup'): Promise<boolean> {
    let retryable = false
    for (const id of this.pendingDeletes) {
      try {
        await this.api.deleteMessage(this.chatId, id, PROGRESS_OPTS)
        this.pendingDeletes.delete(id)
      } catch (err) {
        if (isProgressBusyError(err)) {
          retryable = true
          continue
        }
        const failure = classifyEditError(err)
        if (failure.kind === 'message_gone') {
          this.pendingDeletes.delete(id)
          continue
        }
        if (failure.kind === 'flood') {
          this.pauseForFlood(failure.retryAfterSec)
          if (mode === 'retry') return true
          retryable = true
        }
        const dropped = mode === 'bump' && failure.kind !== 'flood'
        if (dropped) this.pendingDeletes.delete(id)
        this.log.warn(dropped
          ? 'tmux mirror delete retry failed, dropping pending message ID'
          : 'tmux mirror delete failed; retained for cleanup', {
          chat_id: this.chatId,
          message_id: id,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
    return retryable
  }

  // Disarm the polling interval. Shared by stop() and the
  // permanent-disable transition (handleSendError / handleEditError
  // setting `disabled=true`). Pre-fix bug #5 (codex status #6): when
  // a permanent error flipped `disabled=true`, the interval kept
  // firing. onPoll() bailed early on the disabled check so no
  // Telegram writes hit the wire, but the timer callback still woke
  // up every `pollIntervalMs` until stop() ran — wasted CPU, wasted
  // GC pressure, and a wall-clock event-loop tick the host could
  // never reclaim. Calling disarmTimer() from the disabled transition
  // closes the leak immediately.
  private disarmTimer(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  onPoll(): Promise<void> {
    return this.runPoll('poll')
  }

  private async runPoll(kind: 'poll' | 'bump' | 'start' | 'cleanup'): Promise<void> {
    if (kind === 'cleanup') {
      if (this.pendingDeletes.size === 0) return
      await this.activePoll?.catch(() => {
        // A failed poll does not prevent cleanup on an explicit start.
      })
      if (this.pendingDeletes.size === 0) return
    }
    if (this.activePoll || this.stopping) return
    this.activePoll = this.poll(kind)
    try {
      await this.activePoll
    } finally {
      this.activePoll = undefined
    }
  }

  private async poll(kind: 'poll' | 'bump' | 'start' | 'cleanup'): Promise<void> {
    if ((kind === 'start' || kind === 'cleanup') && this.pendingDeletes.size > 0) {
      await this.deletePendingMessages()
    }
    if (kind === 'cleanup' || !this.isMirrorAllowed() || !this.enabled || this.disabled) return
    if (this.isPaused()) {
      if (kind === 'bump') this.pendingBump = true
      return
    }
    const replace = kind === 'bump' || (kind === 'poll' && this.pendingBump)
    if (replace && this.pendingDeletes.size > 0) {
      const retryable = await this.deletePendingMessages('bump')
      if (!this.enabled) return
      if (retryable) {
        this.pendingBump = true
        return
      }
    }
    this.lastPollAt = this.now()
    // Socket flag must precede the tmux command word.
    const result = await this.exec([
      ...this.socketFlags,
      'capture-pane',
      '-p',
      '-t',
      this.paneTarget,
      '-S',
      `-${this.lineCount}`,
    ])
    // stop() may have flipped `enabled` while exec was awaiting. If so,
    // bail before producing any side effect (send / edit / state change).
    // Without this, a poll that started moments before stop() would
    // resurrect `messageId` and leave a ghost message in the chat.
    if (!this.enabled) return

    const rendered = this.buildRendered(result)
    // Dedup on the NORMALISED body so counter-only ticks are no-ops.
    const h = hash(normalizeForHash(rendered))
    const rawH = hash(rendered)
    if (!replace && h === this.lastHash) {
      // Identical (normalised) body — skip the Telegram round-trip.
      // Safety net: if only masked counters moved, refresh anyway once
      // forceRefreshMs has passed since the body on screen was shown.
      if (rawH === this.lastRawHash) return
      if (this.forceRefreshMs <= 0) return
      if (this.lastShownAt !== undefined && this.now() - this.lastShownAt < this.forceRefreshMs) {
        return
      }
    }

    const callOpts = this.withLiveProgress ? PROGRESS_HTML_OPTS : HTML_OPTS
    if (this.messageId === undefined || replace) {
      try {
        const sent = await this.api.sendMessage(this.chatId, rendered, callOpts)
        // In legacy mode stop() does not wait for a send in flight.
        // Coexistence records the accepted ID for stop() to clean up.
        if (!this.enabled && !this.withLiveProgress) {
          try {
            await this.api.deleteMessage(this.chatId, sent.message_id)
          } catch {
            /* best effort */
          }
          return
        }
        const previous = this.messageId
        this.messageId = sent.message_id
        if (replace) {
          this.pendingBump = false
          if (kind === 'poll' && this.enabled) this.lastBumpAt = this.now()
        }
        this.lastHash = h
        this.lastRawHash = rawH
        this.lastShownAt = this.now()
        if (previous !== undefined) {
          this.pendingDeletes.add(previous)
          if (this.enabled) await this.deletePendingMessages()
        }
      } catch (err) {
        const busy = isProgressBusyError(err)
        if (!busy) this.handleSendError(err)
        if (replace && this.enabled && (busy || this.isPaused())) this.pendingBump = true
      }
      return
    }

    // Budget gate. lastHash is left stale on purpose: the change is not
    // lost, the first poll after the window opens ships the latest pane.
    const t = this.now()
    if (!this.editBudgetAvailable(t)) return
    this.editTimes.push(t)
    this.lastEditAttemptAt = t
    try {
      await this.api.editMessageText(this.chatId, this.messageId, rendered, callOpts)
      this.lastHash = h
      this.lastRawHash = rawH
      this.lastShownAt = this.now()
    } catch (err) {
      if (!isProgressBusyError(err)) this.handleEditError(err)
    }
  }

  // Classify a Telegram send failure (initial mirror message). On
  // permanent failures (forbidden / parse error) we set `disabled` so
  // the polling loop stops trying. Transient failures fall through to
  // the next poll. message_gone on a send is impossible (no message
  // existed yet); the rare cross-classified case is logged as
  // transient and left for the next poll.
  private handleSendError(err: unknown): void {
    const cls = classifyEditError(err)
    switch (cls.kind) {
      case 'forbidden':
        this.disabled = true
        // FIX-C bug #5 (codex status #6) — disarm the polling timer
        // alongside the disabled flag so the interval doesn't keep
        // firing dead-no-op callbacks until stop() runs.
        this.disarmTimer()
        this.lastError = `forbidden ${cls.code}: ${cls.description}`
        this.log.warn('tmux mirror send forbidden, mirror disabled', {
          chat_id: this.chatId,
          code: cls.code,
        })
        return
      case 'parse':
        // Rendered body has broken HTML — the mirror lives inside a
        // <pre> block so the most common cause is a stray entity in
        // the captured pane. Without parse_mode the <pre> wrapper
        // renders as literal text, which destroys the mirror's value.
        // Disable and surface via lastError so an operator can spot it.
        this.disabled = true
        this.disarmTimer() // FIX-C bug #5 — see forbidden branch above.
        this.lastError = `parse: ${cls.description}`
        this.log.warn('tmux mirror send parse failure, mirror disabled', {
          chat_id: this.chatId,
          description: cls.description,
        })
        return
      case 'flood': {
        // Mirror calls are background: the rate-limited layer does not
        // retry them, so this is the first (or a gate-skipped) 429. Park
        // ALL mirror I/O for the real retry_after.
        const pausedMs = this.pauseForFlood(cls.retryAfterSec)
        this.lastError = `flood 429, paused (retry_after=${cls.retryAfterSec ?? 'n/a'})`
        this.log.warn('tmux mirror send 429, mirror paused', {
          chat_id: this.chatId,
          retry_after_s: cls.retryAfterSec,
          paused_for_ms: pausedMs,
        })
        return
      }
      case 'message_gone':
      case 'transient':
      case 'benign':
        if (cls.kind !== 'benign') this.lastError = cls.description
        this.log.warn('tmux mirror sendMessage failed (ignored)', {
          chat_id: this.chatId,
          kind: cls.kind,
          error: err instanceof Error ? err.message : String(err),
        })
        return
    }
  }

  // Classify a Telegram edit failure. message_gone triggers the
  // existing recreate-next-poll path (drop messageId, hash). Forbidden
  // / parse disable the mirror. Transient / 429 drop and rely on the
  // next poll. Benign ("message is not modified") is a no-op.
  private handleEditError(err: unknown): void {
    const cls = classifyEditError(err)
    switch (cls.kind) {
      case 'benign':
        // Telegram says "message is not modified" — already in sync.
        // Don't touch lastHash; the next poll will hash-dedup if the
        // body still matches.
        return
      case 'message_gone':
        this.messageId = undefined
        this.lastHash = undefined
        this.lastRawHash = undefined
        this.log.info('tmux mirror message gone, will resend next poll', {
          chat_id: this.chatId,
          description: cls.description,
        })
        return
      case 'forbidden':
        this.disabled = true
        // FIX-C bug #5 (codex status #6) — see handleSendError.
        this.disarmTimer()
        this.lastError = `forbidden ${cls.code}: ${cls.description}`
        this.log.warn('tmux mirror edit forbidden, mirror disabled', {
          chat_id: this.chatId,
          code: cls.code,
        })
        return
      case 'parse':
        this.disabled = true
        this.disarmTimer() // FIX-C bug #5 — see handleSendError.
        this.lastError = `parse: ${cls.description}`
        this.log.warn('tmux mirror edit parse failure, mirror disabled', {
          chat_id: this.chatId,
          description: cls.description,
        })
        return
      case 'flood': {
        // See handleSendError — pause for the REAL retry_after, no retry.
        const pausedMs = this.pauseForFlood(cls.retryAfterSec)
        this.lastError = `flood 429, paused (retry_after=${cls.retryAfterSec ?? 'n/a'})`
        this.log.warn('tmux mirror edit 429, mirror paused', {
          chat_id: this.chatId,
          retry_after_s: cls.retryAfterSec,
          paused_for_ms: pausedMs,
        })
        return
      }
      case 'transient':
        this.lastError = cls.description
        this.log.warn('tmux mirror editMessageText failed (ignored)', {
          chat_id: this.chatId,
          description: cls.description,
        })
        return
    }
  }
}
