// LiveProgress — the live message: one silent Telegram message per turn
// segment that shows short human-readable steps, is edited in place while the
// agent works, and folds into one line (or disappears) when the segment closes.
//
// Segments. A segment opens on the first step after an owner message (or on
// the owner message when it includes the live phrase) and
// closes on a new owner message, an agent reply, or Stop. The next step opens
// a new message below, so the newest is always at the bottom and nothing is
// moved mid-turn. A turn nobody asked for in the chat (schedule, webhook,
// task notification) opens nothing: only an owner message arms the chat.
//
// Turns. Events carry the turn they came from (`turnId`, the hook's
// `prompt_id`). An owner message arms the turn that runs or the next one to
// start; events and a Stop of any other turn change nothing; a tool call is
// counted once however many times its event arrives. Without turn ids (an
// older harness) the chat is armed by the owner message and disarmed by Stop.
//
// Contract with the session:
//   * `handleEvent` / `onOwnerMessage` are synchronous and never throw; all
//     Telegram work runs on a per-chat pump nobody awaits.
//   * Every call is `progress`: it stays out of the foreground queue of the
//     rate-limited layer, which refuses it locally while a reply waits or the
//     chat has no spare budget. A refusal is tried again a little later and
//     is not counted as a call. A 429 pauses the chat for the real
//     retry_after. Deletion of a discarded combined message keeps retrying.
//   * Edits are event-driven (timers can defer them), at least `min_edit_interval_ms`
//     apart, at most `max_edits_per_min` a minute and `max_edits_per_hour` an
//     hour per chat. Folds, deletes and recovery are paced the same way.
//   * Private owner chat only (see `enabledFor`).
//   * A segment keeps its last MAX_ITEMS items and a counter of earlier steps.
//   * A segment with no event for IDLE_CLOSE_MS is closed and folds.
//   * An open message is recorded on disk. The record is dropped only when
//     Telegram confirmed the fold or says the message does not exist; after a
//     plugin restart `recoverOrphans` folds what is left as interrupted.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import type { MultichatPolicy } from '../chats/policy-loader.js'
import { resolveDisplayRecipient, resolveLiveProgressConfig } from '../config.js'
import type { AppConfig, LiveProgressConfig } from '../config.js'
import type { ActivityStatusEvent } from '../hooks/claude-events.js'
import type { Logger } from '../log.js'
import { isFloodGateError, isProgressBusyError } from '../safety/rate-limited-telegram-api.js'
import { redactSecrets } from '../safety/redact.js'
import { escapeHtml } from '../format/html.js'
import { classifyEditError } from '../safety/telegram-edit-classifier.js'
import type { LivePhrase, ProgressSticker } from './live-phrase.js'
import { isForeignLiveReply, isLiveProgressChat } from './live-phrase-chat.js'
import {
  INTERRUPTED_TEXT,
  isHelperTool,
  parseMcpTool,
  renderFoldedHtml,
  renderFoldedRich,
  renderWorking,
  sentenceFromText,
  STEP_LABEL_COMPACT,
  stepLabel,
  viewSteps,
  type LiveItem,
  type LiveSegmentView,
  type Redact,
} from './live-renderer.js'

interface LiveCallOpts {
  background?: boolean
  progress?: boolean
  once?: boolean
  onDelivered?: (sent: { customEmoji: boolean }) => void
}

// The slice of the Telegram API the live message uses. Structurally
// compatible with the production `TelegramApi`.
export interface LiveTelegramApi {
  sendMessage(
    chatId: string,
    text: string,
    opts: LiveCallOpts & {
      parse_mode?: 'HTML' | 'MarkdownV2'
      disable_notification?: boolean
      skipOutboundStamp?: boolean
    },
  ): Promise<{ message_id: number }>
  editMessageText(
    chatId: string,
    messageId: number,
    text: string,
    opts: LiveCallOpts & { parse_mode?: 'HTML' | 'MarkdownV2' },
  ): Promise<void>
  editRichMessage(
    chatId: string,
    messageId: number,
    rawMarkdown: string,
    opts?: LiveCallOpts,
  ): Promise<{ ok: true } | { fallback: true }>
  deleteMessage(chatId: string, messageId: number, opts?: LiveCallOpts): Promise<void>
}

export interface LiveProgressDeps {
  telegramApi: LiveTelegramApi
  config: AppConfig
  log: Logger
  // Loaded multichat policy, or null in single-chat mode.
  policy: MultichatPolicy | null
  // Where open messages and the /live switch are remembered. Absent = nothing
  // is persisted (tests, or a state directory that could not be resolved).
  stateFile?: string
  // The masking of ordinary replies: secret patterns plus the exact values of
  // our own secrets. Default: the patterns only.
  redact?: Redact
  // True for a chat that has the live phrase (status/live-phrase.ts): this
  // surface shows nothing new there. Absent = never.
  muted?: (chatId: string) => boolean
  phrase?: LivePhrase
  now?: () => number
  setTimer?: (cb: () => void, ms: number) => NodeJS.Timeout
  clearTimer?: (handle: NodeJS.Timeout) => void
}

export interface LiveStatus {
  // live_progress.enabled in the config (after the env kill switch).
  configured: boolean
  // The runtime /live switch (on unless the owner sent /live off).
  switchedOn: boolean
  // Both of the above and the chat is the owner's private chat.
  active: boolean
  // live_progress.with_mirror: the terminal mirror is switched separately.
  withMirror: boolean
  // The live phrase is on for this chat and stands instead of the live message.
  replacedByPhrase?: true
  combined?: true
}

// Tools that never become a step: bookkeeping reads and lookups (see also
// `isServiceCall`).
const QUIET_TOOL_NAMES: ReadonlySet<string> = new Set(['Read', 'Grep', 'Glob', 'ToolSearch'])
const QUIET_TOOL_PREFIXES: ReadonlyArray<string> = ['mcp__dashi-gbrain-recall__']
const CHANNEL_TOOL_PREFIX = 'mcp__dashi-channel__'
const REPLY_TOOL = `${CHANNEL_TOOL_PREFIX}reply`
// Channel tools that put a new message into the chat: work after them shows
// up below that message. A combined reply closes at confirmed delivery.
const CHANNEL_TOOLS_THAT_POST: ReadonlySet<string> = new Set([
  REPLY_TOOL,
  `${CHANNEL_TOOL_PREFIX}send_widget`,
  `${CHANNEL_TOOL_PREFIX}send_component`,
])

// Calls between agents that tell the owner nothing: never a step.
function isServiceCall(toolName: string): boolean {
  const mcp = parseMcpTool(toolName)
  if (mcp === undefined) return false
  if (mcp.action === 'owner_replied') return true
  return mcp.server.startsWith('dashi-gbrain') && (mcp.action === 'ack' || mcp.action === 'swarm_ack')
}

// Pause applied when a 429 carried no retry_after.
const DEFAULT_FLOOD_PAUSE_MS = 30_000
// A top-level tool that started this long before the next one and never
// reported its end (a failed call has no PostToolUse) is treated as finished.
const STALE_RUNNING_MS = 1500
const MINUTE_MS = 60 * 1000
const HOUR_MS = 60 * MINUTE_MS
const PHRASE_EDIT_GAP_MS = 10_000
const MAX_DISCARD_BACKOFF_MS = MINUTE_MS
// Displayed text kept while it waits for the tool call that proves it was not
// the answer: a bound per message and on the number of messages.
const PENDING_TEXT_MAX_CHARS = 4000
const PENDING_TEXT_MAX_MESSAGES = 4
// Ends of tools whose start has not arrived yet (async feeders can swap them).
const EARLY_ENDS_MAX = 32
// Items a segment keeps one by one; older steps are only counted.
export const MAX_ITEMS = 50
// A segment with no event for this long is closed: its step never reported an
// end (a killed tool, a lost feeder, a turn that never stopped).
export const IDLE_CLOSE_MS = 15 * MINUTE_MS
// An owner message arms the next turn only when that turn starts this soon.
const ARM_PENDING_MS = 15 * MINUTE_MS
// Tool calls and finished turns remembered to recognise repeats and latecomers.
const SEEN_IDS_MAX = 512
const DONE_TURNS_MAX = 16
// Attempts that reached Telegram (or failed on the way) per fold.
const CLOSE_MAX_ATTEMPTS = 2
// Local refusals in a row («a reply waits») before a fold or an edit stops
// trying on its own. Each costs a timer, never an API call.
const BUSY_MAX_TRIES = 30
// Folds given up in this process, kept for one more attempt on the next owner message.
const PARKED_MAX = 5
// The chat is armed without a turn id (a harness that does not send one).
const ANON_TURN = ''

interface StepState {
  kind: 'step'
  label: string
  helper: boolean
  count: number
  subActions: number
  running: Set<string>
  lastStartAtMs: number
}

interface SentenceState {
  kind: 'sentence'
  text: string
}

type ItemState = StepState | SentenceState

interface Segment {
  startedAtMs: number
  closedAtMs?: number
  items: ItemState[]
  // Steps that fell out of `items` (see MAX_ITEMS).
  earlierSteps: number
  messageId?: number
  lastText?: string
  lastTextAtMs?: number
  lastPhraseKey?: string
  dirty: boolean
  phraseDirty?: boolean
  // The message is gone or the chat refuses us: no more calls for it.
  dead: boolean
  // Fold attempts that were not local refusals.
  closeAttempts: number
  /** The rich form of the fold did not work: the next try is the HTML form. */
  foldAsHtml: boolean
  // Local refusals in a row.
  busyTries: number
  sticker?: ProgressSticker
  moveText?: boolean
  discard?: boolean
  discardBackoffMs?: number
}

interface ChatState {
  chatId: string
  // An owner message arrived and no turn has claimed it yet.
  armPending: boolean
  armPendingAtMs: number
  // The turn whose steps are shown: a turn id, ANON_TURN, or null (none).
  armedTurn: string | null
  // The turn that runs now, as far as the events told us.
  turnId: string | null
  turnStartedAtMs: number
  // A tool event of the current turn has arrived (not only its prompt).
  turnSawTool: boolean
  // Turns that stopped or were replaced, oldest first.
  doneTurns: string[]
  seenStarts: Set<string>
  seenEnds: Set<string>
  segment: Segment | null
  closing: Segment[]
  parked: Segment[]
  // Start times of recent Telegram calls (rolling hour), oldest first.
  callTimes: number[]
  pausedUntilMs: number
  pump: Promise<void> | null
  wake: (() => void) | null
  idleTimer: NodeJS.Timeout | null
  // Displayed text by message id, in arrival order, not yet shown anywhere.
  pendingText: Map<string, string>
  earlyEnds: string[]
  recovering: Recovery[]
}

/** One chunk of text the model displayed (the MessageDisplay hook). */
export interface DisplayTextChunk {
  readonly messageId: string
  readonly delta: string
  readonly subagent?: boolean
  readonly turnId?: string
}

interface OpenRecord {
  chat_id: string
  message_id: number
  started_at: number
  delete_on_recovery?: true
}

interface Recovery {
  record: OpenRecord
  floodRetried: boolean
  busyTries: number
  discardBackoffMs?: number
}

interface PersistedState {
  version: 1
  switched_off: boolean
  open: OpenRecord[]
}

// Text reduced to what a reader would compare: no markup, one case, single spaces.
function comparable(text: string): string {
  return text.replace(/[*_#>`]+/g, '').replace(/\s+/g, ' ').trim().toLowerCase()
}

// A shown sentence counts as repeated when every sentence of it is in the reply.
function sentenceRepeated(shown: string, reply: string): boolean {
  const parts = comparable(shown.replace(/…$/, ''))
    .split(/(?<=[.!?])\s+/)
    .filter((part) => part.length > 0)
  return parts.length > 0 && parts.every((part) => reply.includes(part))
}

// Remember `id` in a bounded set; true when it was already there.
function seenBefore(set: Set<string>, id: string): boolean {
  if (set.has(id)) return true
  set.add(id)
  if (set.size > SEEN_IDS_MAX) {
    const oldest = set.values().next()
    if (oldest.done !== true) set.delete(oldest.value)
  }
  return false
}

// 'busy' = refused locally, nothing reached Telegram. 'gone' = Telegram says
// the message does not exist. 'forbidden' = the chat refuses the bot.
type CallOutcome = 'ok' | 'flood' | 'busy' | 'gone' | 'forbidden' | 'failed'

// The destination of the terminal mirror: the verified owner's private chat,
// or '' = nobody. The policy and the /live switch decide whether something is
// shown there; they never move it to another person.
export function selectMirrorChat(config: AppConfig): string {
  return resolveDisplayRecipient(config).chat ?? ''
}

// Boot decision for the terminal mirror next to the live message. The mirror's
// own chat gate (`tmux_mirror` in the policy) applies inside `start()`.
export function startMirrorUnlessLive(
  mirror: { start(): Promise<void> },
  live: LiveProgress,
  chatId: string,
  log: Logger,
): Promise<void> {
  // Without `with_mirror` the two never run together in one chat: with the
  // live message on, the mirror is built (so `/live off` can start it) but
  // stays stopped.
  const status = live.status(chatId)
  if (status.replacedByPhrase === true) {
    log.info('tmux mirror not started: the live phrase is on for this chat', { chat_id: chatId })
    return Promise.resolve()
  }
  if (status.active && !status.withMirror) {
    log.info('tmux mirror not started: the live message is on for this chat', { chat_id: chatId })
    return Promise.resolve()
  }
  return mirror.start()
}

// What the mirror needs to know about the live message next to it.
export function mirrorOptionsForLive(config: AppConfig): { withLiveProgress: boolean } {
  return { withLiveProgress: resolveLiveProgressConfig(config).with_mirror }
}

export class LiveProgress {
  private readonly api: LiveTelegramApi
  private readonly log: Logger
  private readonly policy: MultichatPolicy | null
  private readonly settings: LiveProgressConfig
  /** The one chat the terminal may be shown in; '' = nobody. */
  private readonly recipientChat: string
  private readonly stateFile: string | undefined
  private readonly redact: Redact
  private readonly muted: (chatId: string) => boolean
  private readonly phrase: LivePhrase | undefined
  private readonly now: () => number
  private readonly setTimer: (cb: () => void, ms: number) => NodeJS.Timeout
  private readonly clearTimer: (handle: NodeJS.Timeout) => void
  private readonly chats = new Map<string, ChatState>()
  private switchedOff = false
  private open: OpenRecord[] = []
  // Records left by the previous process, waiting for recoverOrphans.
  private orphans: OpenRecord[] = []

  constructor(deps: LiveProgressDeps) {
    this.api = deps.telegramApi
    this.log = deps.log
    this.policy = deps.policy
    this.settings = resolveLiveProgressConfig(deps.config)
    this.recipientChat = selectMirrorChat(deps.config)
    this.stateFile = deps.stateFile
    this.redact = deps.redact ?? ((text) => redactSecrets(text))
    if (this.settings.enabled && this.eligibleChat(this.recipientChat) && deps.phrase?.usesProgress(this.recipientChat)) {
      this.phrase = deps.phrase
    }
    this.muted = (chatId) => !this.combinedFor(chatId) && deps.muted?.(chatId) === true
    this.now = deps.now ?? (() => Date.now())
    this.setTimer = deps.setTimer ?? ((cb, ms) => setTimeout(cb, ms))
    this.clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h))
    this.loadState()
    this.phrase?.connectProgress({
      changed: () => {
        const chat = this.chats.get(this.recipientChat)
        const segment = chat?.segment
        if (chat === undefined || segment == null) return
        segment.phraseDirty = true
        segment.busyTries = 0
        this.kick(chat)
      },
      closed: () => {
        const chat = this.chats.get(this.recipientChat)
        if (chat !== undefined) this.closeSegment(chat)
      },
      disarm: () => {
        const chat = this.chats.get(this.recipientChat)
        if (chat === undefined) return
        chat.armPending = false
        chat.armedTurn = null
        chat.pendingText.clear()
      },
      visible: () => !this.switchedOff,
    })
  }

  // ───────────────────────────────────────────────────────────────────
  // Gate and switch
  // ───────────────────────────────────────────────────────────────────

  /** True when the live message may be shown in this chat right now. */
  enabledFor(chatId: string): boolean {
    return !this.switchedOff && this.acceptsEvents(chatId)
  }

  /** While hidden, a combined segment keeps taking steps for /live on. */
  private acceptsEvents(chatId: string): boolean {
    if (!this.settings.enabled || this.muted(chatId)) return false
    if (this.switchedOff && !this.combinedFor(chatId)) return false
    return this.eligibleChat(chatId)
  }

  combinedFor(chatId: string): boolean {
    return this.phrase !== undefined && chatId === this.recipientChat
  }

  /** True when the chat is the one that also gets the terminal mirror (and the policy allows it). */
  eligibleChat(chatId: string): boolean {
    return isLiveProgressChat(chatId, this.recipientChat, this.policy)
  }

  status(chatId: string): LiveStatus {
    return {
      configured: this.settings.enabled,
      switchedOn: !this.switchedOff,
      active: this.enabledFor(chatId),
      withMirror: this.settings.with_mirror,
      ...(this.muted(chatId) ? { replacedByPhrase: true } : {}),
      ...(this.combinedFor(chatId) ? { combined: true } : {}),
    }
  }

  /** The runtime /live switch. With a phrase, the hidden turn keeps its steps. */
  setRuntimeEnabled(on: boolean): void {
    try {
      const switchedOff = !on
      const changed = this.switchedOff !== switchedOff
      this.switchedOff = switchedOff
      if (this.phrase !== undefined) {
        if (changed) {
          const chat = this.chats.get(this.recipientChat)
          if (chat !== undefined && chat.segment !== null) {
            if (on) this.markDirty(chat)
            else this.hideSegment(chat, chat.segment)
          }
          this.phrase.refreshProgressTyping()
        }
        this.saveState()
        return
      }
      if (!on) {
        for (const chat of this.chats.values()) {
          chat.armPending = false
          chat.armedTurn = null
          chat.pendingText.clear()
          this.closeSegment(chat)
        }
      }
      this.saveState()
    } catch (err) {
      this.warn('live switch failed (ignored)', err)
    }
  }

  // ───────────────────────────────────────────────────────────────────
  // Inputs
  // ───────────────────────────────────────────────────────────────────

  /** An owner message arrived in the chat: close the segment, arm the next. */
  onOwnerMessage(chatId: string): void {
    try {
      if (!this.acceptsEvents(chatId)) return
      const chat = this.chatState(chatId)
      // Text still waiting belongs to what was said before this message.
      chat.pendingText.clear()
      this.closeSegment(chat)
      chat.armPending = true
      chat.armPendingAtMs = this.now()
      // A turn already runs: the message most likely lands in it, so the rest
      // of that turn is shown. The pending mark stays for the turn after it.
      if (chat.turnId !== null) chat.armedTurn = chat.turnId
      if (this.combinedFor(chatId) && this.phrase?.hasQuestion()) this.openPhraseSegment(chat)
      // Folds given up earlier get one more attempt while the owner is here.
      if (chat.parked.length > 0) {
        for (const segment of chat.parked) {
          segment.closeAttempts = CLOSE_MAX_ATTEMPTS - 1
          segment.busyTries = 0
        }
        chat.closing.push(...chat.parked)
        chat.parked = []
        this.kick(chat)
      }
    } catch (err) {
      this.warn('live owner message failed (ignored)', err, chatId)
    }
  }

  /** A Claude Code hook event for the chat. Never throws, never waits. */
  handleEvent(chatId: string, event: ActivityStatusEvent): void {
    try {
      if (!this.acceptsEvents(chatId)) return
      if (this.combinedFor(chatId) && (event.kind === 'tool_start' || event.kind === 'tool_end')
        && isForeignLiveReply(chatId, event.toolName, event.toolInput)) {
        const chat = this.chats.get(chatId)
        if (chat !== undefined && (event.turnId === undefined || event.turnId === chat.turnId)) {
          chat.pendingText.clear()
        }
        return
      }
      const chat = this.chatState(chatId)
      switch (event.kind) {
        case 'tool_start':
          // A helper may outlive the turn that started it: its events count
          // only inside the turn that runs now and never start a turn.
          if (event.subagent === true && event.turnId !== undefined && event.turnId !== chat.turnId) break
          if (!this.admitTurn(chat, event.turnId)) break
          if (event.turnId !== undefined) chat.turnSawTool = true
          if (seenBefore(chat.seenStarts, event.toolUseId)) break
          this.onToolStart(chat, event, event.subagent === true)
          break
        case 'tool_end':
          if (event.subagent === true) break
          if (!this.admitTurn(chat, event.turnId)) break
          if (event.turnId !== undefined) chat.turnSawTool = true
          if (seenBefore(chat.seenEnds, event.toolUseId)) break
          this.onToolEnd(chat, event.toolUseId)
          break
        case 'session_stop':
          if (event.subagent === true) break
          this.onStop(chat, event.turnId)
          break
        case 'reasoning':
          // A prompt changes nothing on screen, but it tells which turn runs.
          this.admitTurn(chat, event.turnId)
          break
        case 'session_start':
          // A (re)started session changes nothing: segments are driven by
          // owner messages, steps, replies and Stop.
          break
      }
      this.touch(chat)
    } catch (err) {
      this.warn('live event failed (ignored)', err, chatId)
    }
  }

  /**
   * Text the model displayed. It is only remembered here: it becomes a
   * sentence of the live message when a tool call follows it, and is dropped
   * when a reply or the end of the turn shows it was the answer.
   */
  handleDisplayText(chatId: string, chunk: DisplayTextChunk): void {
    try {
      if (chunk.subagent === true) return
      if (!this.acceptsEvents(chatId)) return
      const chat = this.chatState(chatId)
      if (!this.admitTurn(chat, chunk.turnId)) return
      if (!this.isArmed(chat, chunk.turnId)) return
      const known = chat.pendingText.get(chunk.messageId)
      if (known === undefined && chat.pendingText.size >= PENDING_TEXT_MAX_MESSAGES) {
        const oldest = chat.pendingText.keys().next()
        if (oldest.done !== true) chat.pendingText.delete(oldest.value)
      }
      chat.pendingText.set(chunk.messageId, `${known ?? ''}${chunk.delta}`.slice(0, PENDING_TEXT_MAX_CHARS))
      this.touch(chat)
    } catch (err) {
      this.warn('live text failed (ignored)', err, chatId)
    }
  }

  /** The session is compacting its context: one step in plain words. */
  handleCompact(chatId: string, turnId?: string): void {
    try {
      if (!this.acceptsEvents(chatId)) return
      const chat = this.chatState(chatId)
      if (!this.admitTurn(chat, turnId)) return
      if (!this.isArmed(chat, turnId)) return
      this.addStep(chat, STEP_LABEL_COMPACT, false, `compact_${this.now()}`)
      this.touch(chat)
    } catch (err) {
      this.warn('live compact failed (ignored)', err, chatId)
    }
  }

  /**
   * Boot: fold every message the previous process left open, paced like
   * edits. Never throws. A record is dropped only when Telegram confirmed the
   * edit/deletion or says the message does not exist; a 429 gets one more attempt
   * after the pause; anything else leaves the record for the next start.
   * With the feature off nothing is read from Telegram or written to disk.
   */
  async recoverOrphans(): Promise<void> {
    if (!this.settings.enabled) return
    const pending = this.orphans
    this.orphans = []
    if (this.phrase === undefined) {
      await this.recoverNext(pending)
      return
    }
    for (const record of pending) {
      if (!this.eligibleChat(record.chat_id)) {
        this.forgetOpen(record.chat_id, record.message_id)
        continue
      }
      const chat = this.chatState(record.chat_id)
      chat.recovering.push({ record, floodRetried: false, busyTries: 0 })
      this.kick(chat)
    }
  }

  // ───────────────────────────────────────────────────────────────────
  // Turns
  // ───────────────────────────────────────────────────────────────────

  // Follow the turn an event came from. False = the event belongs to a turn
  // that already ended and must change nothing.
  private admitTurn(chat: ChatState, turn: string | undefined): boolean {
    if (turn === undefined || turn === chat.turnId) return true
    if (chat.doneTurns.includes(turn)) return false
    const now = this.now()
    // A turn known only by its prompt, replaced before any tool call: the
    // prompt and the tool events may simply name the same turn differently,
    // so what the owner message armed is not lost.
    const carryArm = chat.turnId !== null && chat.armedTurn === chat.turnId && !chat.turnSawTool
    if (chat.turnId !== null) {
      // The previous turn never reported its Stop (interrupted): it ends here.
      this.markDone(chat, chat.turnId)
      chat.armedTurn = null
      chat.pendingText.clear()
      // The phrase-only segment below a new owner message already belongs to
      // the incoming turn. Keep it when that turn claims the pending message.
      if (!this.keepPendingPhrase(chat)) this.closeSegment(chat)
    }
    chat.turnId = turn
    chat.turnStartedAtMs = now
    chat.turnSawTool = false
    if (carryArm || (chat.armPending && now - chat.armPendingAtMs <= ARM_PENDING_MS)) chat.armedTurn = turn
    chat.armPending = false
    return true
  }

  private markDone(chat: ChatState, turn: string): void {
    chat.doneTurns.push(turn)
    if (chat.doneTurns.length > DONE_TURNS_MAX) chat.doneTurns.shift()
  }

  // True when steps of this event may be shown.
  private isArmed(chat: ChatState, turn: string | undefined): boolean {
    if (turn !== undefined) return chat.armedTurn === turn
    // An event without an id while turn ids are in use: it belongs to the
    // running turn and must not take the mark that waits for the next one.
    if (chat.turnId !== null) return chat.armedTurn !== null
    if (chat.armPending) {
      chat.armPending = false
      // The mark of an owner message lasts as long as it does for a turn
      // with an id: an event that comes later belongs to other work.
      const fresh = this.now() - chat.armPendingAtMs <= ARM_PENDING_MS
      if (fresh && chat.armedTurn === null) chat.armedTurn = ANON_TURN
    }
    return chat.armedTurn !== null
  }

  private onStop(chat: ChatState, turn: string | undefined): void {
    if (turn !== undefined) {
      // A repeated Stop, or the Stop of a turn that is not the current one.
      if (chat.doneTurns.includes(turn)) return
      this.markDone(chat, turn)
      if (chat.turnId !== null && chat.turnId !== turn) return
      // An owner message waits for its own turn when it arrived while this
      // turn ran, or when this turn began before we were watching (its prompt
      // was never seen, e.g. the plugin restarted in the middle of it).
      const waitsForNextTurn =
        chat.armPending && (chat.turnId === null || chat.armPendingAtMs >= chat.turnStartedAtMs)
      chat.armPending = waitsForNextTurn
      if (waitsForNextTurn) chat.armPendingAtMs = this.now()
      chat.turnId = null
    } else {
      // No id: an older harness, or the end of the session. Nothing carries over.
      chat.armPending = false
      if (chat.turnId !== null) {
        this.markDone(chat, chat.turnId)
        chat.turnId = null
      }
    }
    chat.armedTurn = null
    // Text with no tool call after it was the final answer.
    chat.pendingText.clear()
    if (!this.keepPendingPhrase(chat)) this.closeSegment(chat)
    if (this.combinedFor(chat.chatId) && chat.armPending && this.phrase?.hasQuestion() && chat.segment === null) {
      this.openPhraseSegment(chat)
    }
  }

  private keepPendingPhrase(chat: ChatState): boolean {
    return this.combinedFor(chat.chatId) && chat.armPending && this.phrase?.hasQuestion() === true
      && chat.segment !== null && viewSteps(this.view(chat.segment)) === 0
  }

  // ───────────────────────────────────────────────────────────────────
  // Segment model
  // ───────────────────────────────────────────────────────────────────

  private chatState(chatId: string): ChatState {
    let chat = this.chats.get(chatId)
    if (chat === undefined) {
      chat = {
        chatId,
        armPending: false,
        armPendingAtMs: 0,
        armedTurn: null,
        turnId: null,
        turnStartedAtMs: 0,
        turnSawTool: false,
        doneTurns: [],
        seenStarts: new Set(),
        seenEnds: new Set(),
        segment: null,
        closing: [],
        parked: [],
        callTimes: [],
        pausedUntilMs: 0,
        pump: null,
        wake: null,
        idleTimer: null,
        pendingText: new Map(),
        earlyEnds: [],
        recovering: [],
      }
      this.chats.set(chatId, chat)
    }
    return chat
  }

  private onToolStart(
    chat: ChatState,
    event: Extract<ActivityStatusEvent, { kind: 'tool_start' }>,
    subagent: boolean,
  ): void {
    const { toolName, toolInput, toolUseId } = event
    if (isServiceCall(toolName)) return
    if (subagent) {
      // A helper's own tool calls make no lines: they count on its step.
      // Channel tools are not its actions, as they are no steps of ours.
      if (toolName.startsWith(CHANNEL_TOOL_PREFIX)) return
      const helper = this.lastHelperStep(chat.segment)
      if (helper !== undefined) {
        helper.subActions += 1
        this.markDirty(chat)
      }
      return
    }
    if (toolName.startsWith(CHANNEL_TOOL_PREFIX)) {
      if (CHANNEL_TOOLS_THAT_POST.has(toolName)) {
        // Text right before a reply is the reply; a sentence already shown
        // that the reply repeats must not be read twice.
        chat.pendingText.clear()
        this.dropRepeatedSentences(chat.segment, toolInput)
        if (toolName !== REPLY_TOOL || !this.combinedFor(chat.chatId)) this.closeSegment(chat)
      }
      return
    }
    if (QUIET_TOOL_NAMES.has(toolName) || QUIET_TOOL_PREFIXES.some((p) => toolName.startsWith(p))) return
    if (!this.isArmed(chat, event.turnId)) return

    const input = toolInput !== null && typeof toolInput === 'object' ? toolInput : {}
    this.addStep(chat, stepLabel(toolName, input, this.redact), isHelperTool(toolName), toolUseId)
  }

  private addStep(chat: ChatState, label: string, helper: boolean, toolUseId: string): void {
    const now = this.now()
    const segment = chat.segment ?? this.openSegment(chat, now)

    // A tool call follows the waiting text, so it was not the answer.
    for (const raw of chat.pendingText.values()) {
      const text = sentenceFromText(raw, this.redact)
      if (text !== undefined) segment.items.push({ kind: 'sentence', text })
    }
    chat.pendingText.clear()

    // The end of this call may have overtaken its start.
    const early = chat.earlyEnds.indexOf(toolUseId)
    if (early >= 0) chat.earlyEnds.splice(early, 1)
    const running = early >= 0 ? [] : [toolUseId]

    // A tool that never reported its end is finished once the next one starts.
    for (const item of segment.items) {
      if (item.kind !== 'step' || item.helper || item.running.size === 0) continue
      if (now - item.lastStartAtMs >= STALE_RUNNING_MS) item.running.clear()
    }

    const last = segment.items[segment.items.length - 1]
    if (last !== undefined && last.kind === 'step' && last.label === label && !helper && !last.helper) {
      last.count += 1
      for (const id of running) last.running.add(id)
      last.lastStartAtMs = now
    } else {
      segment.items.push({
        kind: 'step',
        label,
        helper,
        count: 1,
        subActions: 0,
        running: new Set(running),
        lastStartAtMs: now,
      })
    }
    // Keep the newest items; an older step is only counted from here on.
    while (segment.items.length > MAX_ITEMS) {
      const dropped = segment.items.shift()
      if (dropped !== undefined && dropped.kind === 'step') segment.earlierSteps += dropped.count
    }
    this.markDirty(chat)
  }

  private onToolEnd(chat: ChatState, toolUseId: string): void {
    for (const item of chat.segment?.items ?? []) {
      if (item.kind === 'step' && item.running.delete(toolUseId)) {
        this.markDirty(chat)
        return
      }
    }
    chat.earlyEnds.push(toolUseId)
    if (chat.earlyEnds.length > EARLY_ENDS_MAX) chat.earlyEnds.shift()
  }

  private dropRepeatedSentences(segment: Segment | null, toolInput: Record<string, unknown>): void {
    if (segment === null) return
    const raw = toolInput !== null && typeof toolInput === 'object' ? toolInput.text : undefined
    if (typeof raw !== 'string' || raw.length === 0) return
    const reply = comparable(raw)
    const kept = segment.items.filter(
      (item) => item.kind !== 'sentence' || !sentenceRepeated(item.text, reply),
    )
    if (kept.length !== segment.items.length) {
      segment.items = kept
    }
  }

  private lastHelperStep(segment: Segment | null): StepState | undefined {
    if (segment === null) return undefined
    for (let i = segment.items.length - 1; i >= 0; i--) {
      const item = segment.items[i]
      if (item !== undefined && item.kind === 'step' && item.helper) return item
    }
    return undefined
  }

  private openSegment(chat: ChatState, now: number): Segment {
    const segment: Segment = {
      startedAtMs: now,
      items: [],
      earlierSteps: 0,
      dirty: false,
      dead: false,
      closeAttempts: 0,
      foldAsHtml: false,
      busyTries: 0,
    }
    chat.segment = segment
    return segment
  }

  private openPhraseSegment(chat: ChatState): void {
    this.openSegment(chat, this.now())
    this.markDirty(chat)
    this.touch(chat)
  }

  private hideSegment(chat: ChatState, segment: Segment): void {
    segment.discard = true
    this.closeSegment(chat)
    const hidden = this.openSegment(chat, segment.startedAtMs)
    hidden.items = segment.items
    hidden.earlierSteps = segment.earlierSteps
    this.touch(chat)
  }

  private closeSegment(chat: ChatState): void {
    const segment = chat.segment
    if (segment === null) return
    chat.segment = null
    this.stopIdleTimer(chat)
    segment.sticker?.close()
    if (this.combinedFor(chat.chatId) && (segment.discard || viewSteps(this.view(segment)) === 0)) {
      segment.discard = true
      if (segment.messageId !== undefined) this.markDiscarded(chat.chatId, segment.messageId)
    }
    segment.closedAtMs = this.now()
    segment.busyTries = 0
    chat.closing.push(segment)
    this.kick(chat)
    // The pump may be sleeping for an edit that no longer matters.
    chat.wake?.()
  }

  private markDirty(chat: ChatState): void {
    if (chat.segment === null) return
    const wakeForStep = chat.segment.phraseDirty && !chat.segment.dirty
    chat.segment.dirty = true
    chat.segment.busyTries = 0
    if (wakeForStep) chat.wake?.()
    this.kick(chat)
  }

  // (Re)start the idle clock of the open segment after an event.
  private touch(chat: ChatState): void {
    this.stopIdleTimer(chat)
    if (chat.segment === null) return
    chat.idleTimer = this.setTimer(() => {
      chat.idleTimer = null
      this.onIdle(chat)
    }, IDLE_CLOSE_MS)
  }

  private stopIdleTimer(chat: ChatState): void {
    if (chat.idleTimer === null) return
    this.clearTimer(chat.idleTimer)
    chat.idleTimer = null
  }

  // Nothing happened for IDLE_CLOSE_MS: the running step will never report
  // its end. Finish it and fold the message.
  private onIdle(chat: ChatState): void {
    try {
      const segment = chat.segment
      if (segment === null) return
      for (const item of segment.items) {
        if (item.kind === 'step') item.running.clear()
      }
      // Without a turn id nothing tells this turn from the next one: disarm.
      if (chat.armedTurn === ANON_TURN) chat.armedTurn = null
      chat.pendingText.clear()
      this.closeSegment(chat)
    } catch (err) {
      this.warn('live idle close failed (ignored)', err, chat.chatId)
    }
  }

  private view(segment: Segment): LiveSegmentView {
    return {
      startedAtMs: segment.startedAtMs,
      earlierSteps: segment.earlierSteps,
      items: segment.items.map((item): LiveItem =>
        item.kind === 'sentence'
          ? { kind: 'sentence', text: item.text }
          : {
              kind: 'step',
              label: item.label,
              state: item.running.size > 0 ? 'running' : 'done',
              count: item.count,
              subActions: item.subActions,
            },
      ),
    }
  }

  // ───────────────────────────────────────────────────────────────────
  // Pump: one Telegram call at a time per chat, closes before edits
  // ───────────────────────────────────────────────────────────────────

  private kick(chat: ChatState): void {
    if (chat.pump !== null) return
    // The phrase and step handlers receive the same hook. Read both updates
    // together, including when a new message can be sent immediately.
    const work = this.combinedFor(chat.chatId)
      ? Promise.resolve().then(() => this.runPump(chat))
      : this.runPump(chat)
    chat.pump = work
      .catch((err: unknown) => this.warn('live pump failed (ignored)', err, chat.chatId))
      .finally(() => {
        chat.pump = null
        if (this.hasWork(chat)) this.kick(chat)
      })
  }

  private hasWork(chat: ChatState): boolean {
    if (chat.closing.length > 0 || chat.recovering.length > 0) return true
    const segment = chat.segment
    return !this.switchedOff && segment !== null && (segment.dirty || segment.phraseDirty === true) && !segment.dead
  }

  private async runPump(chat: ChatState): Promise<void> {
    for (;;) {
      const now = this.now()
      const phrasePause = this.combinedFor(chat.chatId) ? this.phrase?.progressPausedUntil() ?? 0 : 0
      const pauseWait = Math.max(0, chat.pausedUntilMs - now, phrasePause - now)

      const recovery = chat.recovering[0]
      if (recovery !== undefined) {
        const wait = Math.max(pauseWait, this.gapWait(chat, now), this.capWait(chat, now))
        if (wait > 0) {
          await this.sleep(chat, wait)
          continue
        }
        chat.recovering.shift()
        const outcome = await this.recoverRecord(chat, recovery.record)
        if (recovery.record.delete_on_recovery && this.retryDiscard(chat, recovery, outcome)) {
          chat.recovering.unshift(recovery)
        } else if (outcome === 'busy' && recovery.busyTries < BUSY_MAX_TRIES) {
          recovery.busyTries += 1
          chat.recovering.unshift(recovery)
        } else if (outcome === 'flood' && !recovery.floodRetried) {
          recovery.floodRetried = true
          chat.recovering.unshift(recovery)
        }
        continue
      }

      const closing = chat.closing[0]
      if (closing !== undefined) {
        if (closing.messageId === undefined || closing.dead) {
          chat.closing.shift()
          continue
        }
        // A fold or a delete is a call like any edit: same gap, same caps.
        const wait = Math.max(pauseWait, this.gapWait(chat, now), this.capWait(chat, now))
        if (wait > 0) {
          await this.sleep(chat, wait)
          continue
        }
        chat.closing.shift()
        await this.runClose(chat, closing)
        continue
      }

      const segment = chat.segment
      if (this.switchedOff || segment === null || segment.dead || (!segment.dirty && !segment.phraseDirty)) return
      const wait = Math.max(
        pauseWait,
        segment.messageId === undefined ? 0 : this.gapWait(chat, now),
        !segment.dirty && segment.lastTextAtMs !== undefined ? segment.lastTextAtMs + PHRASE_EDIT_GAP_MS - now : 0,
        this.capWait(chat, now),
      )
      if (wait > 0) {
        await this.sleep(chat, wait)
        continue
      }
      await this.runFlush(chat, segment)
    }
  }

  private sleep(chat: ChatState, ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const handle = this.setTimer(() => {
        chat.wake = null
        resolve()
      }, ms)
      chat.wake = (): void => {
        this.clearTimer(handle)
        chat.wake = null
        resolve()
      }
    })
  }

  private gapWait(chat: ChatState, now: number): number {
    const last = chat.callTimes[chat.callTimes.length - 1]
    if (last === undefined) return 0
    return Math.max(0, last + this.settings.min_edit_interval_ms - now)
  }

  // How long until one more call fits both rolling windows.
  private capWait(chat: ChatState, now: number): number {
    chat.callTimes = chat.callTimes.filter((t) => t > now - HOUR_MS)
    const windowWait = (windowMs: number, max: number): number => {
      const inWindow = chat.callTimes.filter((t) => t > now - windowMs)
      if (inWindow.length < max) return 0
      const freesAt = (inWindow[inWindow.length - max] as number) + windowMs
      return Math.max(0, freesAt - now)
    }
    return Math.max(
      windowWait(MINUTE_MS, this.settings.max_edits_per_min),
      windowWait(HOUR_MS, this.settings.max_edits_per_hour),
    )
  }

  // Run one Telegram call and classify the failure. Never throws.
  private async call(chat: ChatState, what: string, op: () => Promise<void>): Promise<CallOutcome> {
    const startedAt = this.now()
    chat.callTimes.push(startedAt)
    // A call refused before it left the process is not a call to Telegram.
    const uncount = (): void => {
      const at = chat.callTimes.lastIndexOf(startedAt)
      if (at >= 0) chat.callTimes.splice(at, 1)
    }
    try {
      await op()
      return 'ok'
    } catch (err) {
      if (isProgressBusyError(err)) {
        uncount()
        const waitMs = Math.max(1000, Math.ceil(err.parameters.retry_after * 1000))
        chat.pausedUntilMs = Math.max(chat.pausedUntilMs, this.now() + waitMs)
        return 'busy'
      }
      if (isFloodGateError(err)) uncount()
      const cls = classifyEditError(err)
      if (cls.kind === 'benign') return 'ok'
      if (cls.kind === 'flood') {
        const pauseMs =
          cls.retryAfterSec !== undefined ? Math.ceil(cls.retryAfterSec * 1000) : DEFAULT_FLOOD_PAUSE_MS
        chat.pausedUntilMs = Math.max(chat.pausedUntilMs, this.now() + pauseMs)
        if (this.combinedFor(chat.chatId)) this.phrase?.pauseProgressUntil(chat.pausedUntilMs)
        this.log.warn('live message paused by a 429', {
          chat_id: chat.chatId,
          call: what,
          pause_ms: pauseMs,
        })
        return 'flood'
      }
      this.warn(`live message ${what} failed (ignored)`, err, chat.chatId)
      if (cls.kind === 'message_gone') return 'gone'
      return cls.kind === 'forbidden' ? 'forbidden' : 'failed'
    }
  }

  private async runFlush(chat: ChatState, segment: Segment): Promise<void> {
    const updateSteps = segment.dirty
    segment.dirty = false
    segment.phraseDirty = false
    const reschedule = (): void => {
      if (updateSteps) segment.dirty = true
      else segment.phraseDirty = true
    }
    const phrase = this.combinedFor(chat.chatId) ? this.phrase : undefined
    if (phrase !== undefined) {
      if (phrase.hasQuestion()) {
        segment.sticker ??= phrase.createProgressSticker(() => {
          if (chat.segment === segment) this.markDirty(chat)
        })
      }
      if (segment.sticker !== undefined && !segment.moveText) {
        segment.moveText = await segment.sticker.sync(segment.messageId)
        if (chat.segment !== segment) return
      }
      if (phrase.progressPausedUntil() > this.now()) {
        reschedule()
        return
      }
      if (segment.moveText && segment.messageId !== undefined) {
        await this.moveBelowSticker(chat, segment, segment.messageId)
        return
      }
    }

    const view = this.view(segment)
    const steps = viewSteps(view)
    const phraseView = phrase?.progressView()
    if (!updateSteps && segment.messageId !== undefined && phraseView?.key === segment.lastPhraseKey) return
    const icon = phraseView?.entities?.[0]
    let phraseHtml = phraseView === undefined ? undefined : escapeHtml(this.redact(phraseView.text))
    if (phraseView !== undefined && icon !== undefined) {
      const emoji = escapeHtml(phraseView.text.slice(0, icon.length))
      const rest = escapeHtml(this.redact(phraseView.text.slice(icon.length)))
      phraseHtml = `<tg-emoji emoji-id="${icon.custom_emoji_id}">${emoji}</tg-emoji>${rest}`
    }
    const text = renderWorking(view, this.now(), this.redact, phraseHtml)
    if (text === segment.lastText) return
    const rememberText = (): void => {
      segment.lastText = text
      if (phraseView !== undefined) {
        segment.lastPhraseKey = phraseView.key
        segment.lastTextAtMs = this.now()
      }
    }
    const disableIcons = (): void => {
      phrase?.progressIconsUnavailable()
      if (chat.segment === segment) this.markDirty(chat)
    }
    const opts = {
      parse_mode: 'HTML' as const,
      background: true,
      progress: true,
      ...(phrase === undefined ? {} : { once: true }),
      ...(icon === undefined ? {} : {
        onDelivered: ({ customEmoji }: { customEmoji: boolean }) => {
          if (!customEmoji) disableIcons()
        },
      }),
    }

    let outcome: CallOutcome
    let iconRejected = false
    const deliver = async (send: () => Promise<void>): Promise<void> => {
      try {
        await send()
      } catch (err) {
        iconRejected = icon !== undefined && (err as { error_code?: unknown } | null)?.error_code === 400
          && !['benign', 'message_gone'].includes(classifyEditError(err).kind)
        throw err
      }
    }
    if (segment.messageId === undefined) {
      outcome = await this.call(chat, 'send', () => deliver(async () => {
        const sent = await this.api.sendMessage(chat.chatId, text, {
          ...opts,
          disable_notification: true,
          skipOutboundStamp: true,
        })
        segment.messageId = sent.message_id
        rememberText()
        this.rememberOpen(chat.chatId, sent.message_id, segment.startedAtMs,
          segment.discard === true || (phrase !== undefined && steps === 0))
      }))
      if (outcome === 'gone' || outcome === 'forbidden') segment.dead = true
      if (phrase !== undefined && outcome === 'failed' && !iconRejected) segment.dead = true
      if (segment.dead || outcome === 'flood') {
        segment.sticker?.close()
        delete segment.sticker
      }
    } else {
      const messageId = segment.messageId
      outcome = await this.call(chat, 'edit', () => deliver(() =>
        this.api.editMessageText(chat.chatId, messageId, text, opts),
      ))
      if (outcome === 'ok') {
        rememberText()
        if (phrase !== undefined && steps > 0 && !segment.discard) this.markDiscarded(chat.chatId, messageId, false)
      }
      if (outcome === 'gone') {
        segment.dead = true
        this.forgetOpen(chat.chatId, messageId)
      }
      // The chat refuses the bot: no more calls for this segment. The message
      // may still exist, so its record stays for a later start.
      if (outcome === 'forbidden') segment.dead = true
      if (segment.dead) segment.sticker?.close()
    }
    if (iconRejected) disableIcons()
    // Refused locally because a reply waits: the same content is tried again
    // after the short pause `call` set, without waiting for a new event.
    if (outcome === 'busy' && chat.segment === segment) {
      segment.busyTries += 1
      if (segment.busyTries <= BUSY_MAX_TRIES) reschedule()
      else if (segment.messageId === undefined) {
        segment.sticker?.close()
        delete segment.sticker
      }
    }
  }

  private async moveBelowSticker(chat: ChatState, segment: Segment, messageId: number): Promise<void> {
    this.markDiscarded(chat.chatId, messageId)
    const outcome = await this.call(chat, 'move', () =>
      this.api.deleteMessage(chat.chatId, messageId, { background: true, progress: true }),
    )
    if (outcome === 'ok') {
      segment.sticker?.settleMove(true)
      this.forgetOpen(chat.chatId, messageId)
      delete segment.messageId
      delete segment.lastText
      delete segment.moveText
      segment.dirty = true
      return
    }
    if (outcome === 'gone') {
      segment.dead = true
      segment.sticker?.close()
      this.forgetOpen(chat.chatId, messageId)
      return
    }
    if (outcome === 'busy' || outcome === 'flood') {
      segment.busyTries += 1
      if (segment.busyTries <= BUSY_MAX_TRIES) {
        segment.dirty = true
        return
      }
    }
    segment.sticker?.settleMove(false)
    delete segment.moveText
    if (!segment.discard) this.markDiscarded(chat.chatId, messageId, viewSteps(this.view(segment)) === 0)
  }

  private async runClose(chat: ChatState, segment: Segment): Promise<void> {
    const messageId = segment.messageId
    if (messageId === undefined) return
    const closedAt = segment.closedAtMs ?? this.now()
    const view = this.view(segment)
    const keep = !segment.discard && (
      viewSteps(view) >= this.settings.fold_min_steps
      || closedAt - segment.startedAtMs >= this.settings.fold_min_sec * 1000
    )

    let outcome: CallOutcome
    if (!keep) {
      outcome = await this.call(chat, 'delete', () =>
        this.api.deleteMessage(chat.chatId, messageId, { background: true, progress: true }),
      )
    } else {
      outcome = 'failed'
      if (!segment.foldAsHtml) {
        let needHtml = false
        outcome = await this.call(chat, 'fold', async () => {
          const res = await this.api.editRichMessage(
            chat.chatId,
            messageId,
            renderFoldedRich(view, closedAt, this.redact),
            { background: true, progress: true },
          )
          if ('fallback' in res) needHtml = true
        })
        // Rich unavailable, or the rich edit failed for a reason other than a
        // 429, a local refusal or a chat that refuses us: the plain HTML form
        // carries the same content.
        if (needHtml || outcome === 'failed') segment.foldAsHtml = true
        if (segment.foldAsHtml) {
          // The HTML form is one more call: it waits for the gap and the caps
          // like every other. The pump comes back to this segment in time.
          const now = this.now()
          const wait = Math.max(chat.pausedUntilMs - now, this.gapWait(chat, now), this.capWait(chat, now))
          if (wait > 0) {
            chat.closing.unshift(segment)
            return
          }
        }
      }
      if (segment.foldAsHtml) {
        outcome = await this.call(chat, 'fold', () =>
          this.api.editMessageText(chat.chatId, messageId, renderFoldedHtml(view, closedAt, this.redact), {
            parse_mode: 'HTML',
            background: true,
            progress: true,
          }),
        )
      }
    }

    // The record goes only when Telegram confirmed the fold or the message
    // does not exist any more.
    if (outcome === 'ok' || outcome === 'gone') {
      this.forgetOpen(chat.chatId, messageId)
      return
    }
    if (segment.discard && this.retryDiscard(chat, segment, outcome)) {
      chat.closing.unshift(segment)
      return
    }
    if (outcome === 'busy') {
      segment.busyTries += 1
      if (segment.busyTries <= BUSY_MAX_TRIES) {
        chat.closing.unshift(segment)
        return
      }
    } else {
      segment.closeAttempts += 1
      if (segment.closeAttempts < CLOSE_MAX_ATTEMPTS) {
        // One more attempt once the pause is over.
        chat.closing.unshift(segment)
        return
      }
    }
    // Given up in this process. The message still says «работаю», so the
    // record stays on disk: the next owner message or the next start folds it.
    chat.parked.push(segment)
    if (chat.parked.length > PARKED_MAX) chat.parked.shift()
  }

  private retryDiscard(
    chat: ChatState,
    cleanup: { discardBackoffMs?: number },
    outcome: CallOutcome,
  ): boolean {
    if (outcome !== 'flood' && outcome !== 'busy') return false
    const backoff = cleanup.discardBackoffMs ?? 1000
    cleanup.discardBackoffMs = Math.min(MAX_DISCARD_BACKOFF_MS, backoff * 2)
    // Keep retry_after when it is longer than the local backoff.
    chat.pausedUntilMs = Math.max(chat.pausedUntilMs, this.now() + backoff)
    return true
  }

  // Recover the records in order, one call at a time, paced like edits. When
  // the next call has to wait, the rest is rescheduled and this returns.
  private async recoverNext(queue: OpenRecord[]): Promise<void> {
    for (;;) {
      const record = queue[0]
      if (record === undefined) return
      if (!this.eligibleChat(record.chat_id)) {
        // Not a chat we may write to any more: nothing can confirm this record.
        queue.shift()
        this.forgetOpen(record.chat_id, record.message_id)
        continue
      }
      const chat = this.chatState(record.chat_id)
      const now = this.now()
      const wait = Math.max(chat.pausedUntilMs - now, this.gapWait(chat, now), this.capWait(chat, now))
      if (wait > 0) {
        this.setTimer(() => {
          void this.recoverNext(queue).catch(() => {})
        }, wait)
        return
      }
      queue.shift()
      await this.recoverOne(chat, record, false, 0)
    }
  }

  private async recoverOne(
    chat: ChatState,
    record: OpenRecord,
    floodRetried: boolean,
    busyTries: number,
  ): Promise<void> {
    const outcome = await this.recoverRecord(chat, record)
    // A local refusal (replies come first) costs nothing and is tried again;
    // a 429 gets one more attempt after the pause.
    const again =
      outcome === 'busy' ? busyTries < BUSY_MAX_TRIES : outcome === 'flood' && !floodRetried
    if (again) {
      const wait = Math.max(0, chat.pausedUntilMs - this.now())
      this.setTimer(() => {
        void this.recoverOne(
          chat,
          record,
          floodRetried || outcome === 'flood',
          outcome === 'busy' ? busyTries + 1 : busyTries,
        ).catch(() => {})
      }, wait)
    }
    // Anything else: the record stays for the next start.
  }

  private async recoverRecord(chat: ChatState, record: OpenRecord): Promise<CallOutcome> {
    const outcome = await this.call(chat, 'recover', () => record.delete_on_recovery === true
      ? this.api.deleteMessage(record.chat_id, record.message_id, { background: true, progress: true })
      : this.api.editMessageText(record.chat_id, record.message_id, INTERRUPTED_TEXT, {
        parse_mode: 'HTML',
        background: true,
        progress: true,
      }),
    )
    if (outcome === 'ok' || outcome === 'gone') this.forgetOpen(record.chat_id, record.message_id)
    return outcome
  }

  // ───────────────────────────────────────────────────────────────────
  // Persistence: open messages and the switch
  // ───────────────────────────────────────────────────────────────────

  private rememberOpen(chatId: string, messageId: number, startedAtMs: number, discard: boolean): void {
    this.open.push({
      chat_id: chatId, message_id: messageId, started_at: startedAtMs,
      ...(discard ? { delete_on_recovery: true } : {}),
    })
    this.saveState()
  }

  private markDiscarded(chatId: string, messageId: number, discard = true): void {
    const record = this.open.find((r) => r.chat_id === chatId && r.message_id === messageId)
    if (record === undefined || (record.delete_on_recovery === true) === discard) return
    if (discard) record.delete_on_recovery = true
    else delete record.delete_on_recovery
    this.saveState()
  }

  private forgetOpen(chatId: string, messageId: number): void {
    const before = this.open.length
    this.open = this.open.filter((r) => !(r.chat_id === chatId && r.message_id === messageId))
    if (this.open.length !== before) this.saveState()
  }

  private loadState(): void {
    if (this.stateFile === undefined) return
    let text: string
    try {
      text = readFileSync(this.stateFile, 'utf8')
    } catch {
      return
    }
    try {
      const parsed: unknown = JSON.parse(text)
      if (typeof parsed !== 'object' || parsed === null) return
      const state = parsed as Partial<PersistedState>
      this.switchedOff = state.switched_off === true
      const open = Array.isArray(state.open) ? state.open : []
      this.open = open.filter(
        (r): r is OpenRecord =>
          typeof r === 'object'
          && r !== null
          && typeof r.chat_id === 'string'
          && Number.isInteger(r.message_id)
          && r.message_id > 0
          && typeof r.started_at === 'number',
      )
      this.orphans = [...this.open]
    } catch (err) {
      this.warn('live state file unreadable (ignored)', err)
    }
  }

  private saveState(): void {
    if (this.stateFile === undefined) return
    try {
      const state: PersistedState = { version: 1, switched_off: this.switchedOff, open: this.open }
      mkdirSync(dirname(this.stateFile), { recursive: true })
      const tmp = `${this.stateFile}.tmp`
      writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 })
      renameSync(tmp, this.stateFile)
    } catch (err) {
      this.warn('live state file write failed (ignored)', err)
    }
  }

  private warn(message: string, err: unknown, chatId?: string): void {
    this.log.warn(message, {
      ...(chatId !== undefined ? { chat_id: chatId } : {}),
      error: err instanceof Error ? err.message : String(err),
    })
  }
}
