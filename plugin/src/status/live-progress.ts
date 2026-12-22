// LiveProgress — the live message: one silent Telegram message per turn
// segment that shows short human-readable steps, is edited in place while the
// agent works, and folds into one line (or disappears) when the segment closes.
//
// Segments. A segment opens on the first step after an owner message and
// closes on a new owner message, an agent reply, or Stop. The next step opens
// a new message below, so the newest is always at the bottom and nothing is
// moved mid-turn. A turn nobody asked for in the chat (schedule, webhook,
// task notification) opens nothing: only an owner message arms the chat.
//
// Contract with the session:
//   * `handleEvent` / `onOwnerMessage` are synchronous and never throw; all
//     Telegram work runs on a per-chat pump nobody awaits.
//   * Every call is `background`: skipped while the bot-wide flood gate is
//     closed and never retried in-process. A 429 pauses the chat for the real
//     retry_after; the failed call is not repeated.
//   * Edits are event-driven (no timer edits), at least `min_edit_interval_ms`
//     apart, at most `max_edits_per_min` a minute and `max_edits_per_hour` an
//     hour per chat.
//   * Private owner chat only (see `enabledFor`).
//   * An open message is recorded on disk; after a plugin restart
//     `recoverOrphans` folds it as interrupted, so none stays «работаю».

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import { shouldLiveProgressForChat } from '../chats/policy-loader.js'
import type { MultichatPolicy } from '../chats/policy-loader.js'
import { resolveLiveProgressConfig, resolveOwnerChatIds } from '../config.js'
import type { AppConfig, LiveProgressConfig } from '../config.js'
import type { ActivityStatusEvent } from '../hooks/claude-events.js'
import type { Logger } from '../log.js'
import { classifyEditError } from '../safety/telegram-edit-classifier.js'
import {
  INTERRUPTED_TEXT,
  isHelperTool,
  renderFoldedHtml,
  renderFoldedRich,
  renderWorking,
  sentenceFromText,
  STEP_LABEL_COMPACT,
  stepLabel,
  totalSteps,
  type LiveItem,
} from './live-renderer.js'

// The slice of the Telegram API the live message uses. Structurally
// compatible with the production `TelegramApi`.
export interface LiveTelegramApi {
  sendMessage(
    chatId: string,
    text: string,
    opts: {
      parse_mode?: 'HTML' | 'MarkdownV2'
      background?: boolean
      disable_notification?: boolean
      skipOutboundStamp?: boolean
    },
  ): Promise<{ message_id: number }>
  editMessageText(
    chatId: string,
    messageId: number,
    text: string,
    opts: { parse_mode?: 'HTML' | 'MarkdownV2'; background?: boolean },
  ): Promise<void>
  editRichMessage(
    chatId: string,
    messageId: number,
    rawMarkdown: string,
    opts?: { background?: boolean },
  ): Promise<{ ok: true } | { fallback: true }>
  deleteMessage(chatId: string, messageId: number, opts?: { background?: boolean }): Promise<void>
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
}

// Tools that never become a step: bookkeeping reads and lookups.
const QUIET_TOOL_NAMES: ReadonlySet<string> = new Set(['Read', 'Grep', 'Glob', 'ToolSearch'])
const QUIET_TOOL_PREFIXES: ReadonlyArray<string> = ['mcp__dashi-gbrain-recall__']
const CHANNEL_TOOL_PREFIX = 'mcp__dashi-channel__'
// Channel tools that put a new message into the chat: they close the segment,
// so work after them shows up below that message.
const CHANNEL_TOOLS_THAT_POST: ReadonlySet<string> = new Set([
  `${CHANNEL_TOOL_PREFIX}reply`,
  `${CHANNEL_TOOL_PREFIX}send_widget`,
  `${CHANNEL_TOOL_PREFIX}send_component`,
])

const PRIVATE_CHAT_ID_RE = /^[1-9]\d*$/
// Pause applied when a 429 carried no retry_after.
const DEFAULT_FLOOD_PAUSE_MS = 30_000
// A top-level tool that started this long before the next one and never
// reported its end (a failed call has no PostToolUse) is treated as finished.
const STALE_RUNNING_MS = 1500
const HOUR_MS = 60 * 60 * 1000
// Displayed text kept while it waits for the tool call that proves it was not
// the answer: a bound per message and on the number of messages.
const PENDING_TEXT_MAX_CHARS = 4000
const PENDING_TEXT_MAX_MESSAGES = 4
// Ends of tools whose start has not arrived yet (async feeders can swap them).
const EARLY_ENDS_MAX = 32
const MINUTE_MS = 60 * 1000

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
  messageId?: number
  lastText?: string
  dirty: boolean
  // The message is gone or the chat refuses us: no more calls for it.
  dead: boolean
  // A close that hit a 429 is attempted once more after the pause.
  closeRetried: boolean
}

interface ChatState {
  chatId: string
  // An owner message arrived and the turn it started has not stopped yet.
  armed: boolean
  segment: Segment | null
  closing: Segment[]
  // Start times of recent Telegram calls (rolling hour), oldest first.
  callTimes: number[]
  pausedUntilMs: number
  pump: Promise<void> | null
  wake: (() => void) | null
  // Displayed text by message id, in arrival order, not yet shown anywhere.
  pendingText: Map<string, string>
  earlyEnds: string[]
}

/** One chunk of text the model displayed (the MessageDisplay hook). */
export interface DisplayTextChunk {
  readonly messageId: string
  readonly delta: string
  readonly subagent?: boolean
}

interface OpenRecord {
  chat_id: string
  message_id: number
  started_at: number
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

type CallOutcome = 'ok' | 'flood' | 'gone' | 'failed'

export class LiveProgress {
  private readonly api: LiveTelegramApi
  private readonly log: Logger
  private readonly policy: MultichatPolicy | null
  private readonly settings: LiveProgressConfig
  private readonly ownerChatIds: ReadonlySet<string>
  private readonly stateFile: string | undefined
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
    this.ownerChatIds = new Set(resolveOwnerChatIds(deps.config).map((id) => String(id)))
    this.stateFile = deps.stateFile
    this.now = deps.now ?? (() => Date.now())
    this.setTimer = deps.setTimer ?? ((cb, ms) => setTimeout(cb, ms))
    this.clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h))
    this.loadState()
  }

  // ───────────────────────────────────────────────────────────────────
  // Gate and switch
  // ───────────────────────────────────────────────────────────────────

  /** True when the live message may be shown in this chat right now. */
  enabledFor(chatId: string): boolean {
    if (!this.settings.enabled || this.switchedOff) return false
    return this.eligibleChat(chatId)
  }

  /** True when the chat is the owner's private chat (and the policy allows it). */
  eligibleChat(chatId: string): boolean {
    if (!PRIVATE_CHAT_ID_RE.test(chatId)) return false
    if (!this.ownerChatIds.has(chatId)) return false
    return shouldLiveProgressForChat(this.policy, chatId)
  }

  status(chatId: string): LiveStatus {
    return {
      configured: this.settings.enabled,
      switchedOn: !this.switchedOff,
      active: this.enabledFor(chatId),
    }
  }

  /** The runtime /live switch. Off closes every open segment at once. */
  setRuntimeEnabled(on: boolean): void {
    try {
      if (!on) {
        for (const chat of this.chats.values()) {
          chat.armed = false
          chat.pendingText.clear()
          this.closeSegment(chat)
        }
      }
      this.switchedOff = !on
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
      if (!this.enabledFor(chatId)) return
      const chat = this.chatState(chatId)
      // Text still waiting belongs to what was said before this message.
      chat.pendingText.clear()
      this.closeSegment(chat)
      chat.armed = true
    } catch (err) {
      this.warn('live owner message failed (ignored)', err, chatId)
    }
  }

  /** A Claude Code hook event for the chat. Never throws, never waits. */
  handleEvent(chatId: string, event: ActivityStatusEvent): void {
    try {
      if (!this.enabledFor(chatId)) return
      const chat = this.chatState(chatId)
      switch (event.kind) {
        case 'tool_start':
          this.onToolStart(chat, event.toolName, event.toolInput, event.toolUseId, event.subagent === true)
          break
        case 'tool_end':
          if (event.subagent !== true) this.onToolEnd(chat, event.toolUseId)
          break
        case 'session_stop':
          if (event.subagent === true) break
          chat.armed = false
          // Text with no tool call after it was the final answer.
          chat.pendingText.clear()
          this.closeSegment(chat)
          break
        case 'reasoning':
        case 'session_start':
          // A prompt or a (re)started session changes nothing on screen:
          // segments are driven by owner messages, steps, replies and Stop.
          break
      }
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
      if (!this.enabledFor(chatId)) return
      const chat = this.chatState(chatId)
      if (!chat.armed) return
      const known = chat.pendingText.get(chunk.messageId)
      if (known === undefined && chat.pendingText.size >= PENDING_TEXT_MAX_MESSAGES) {
        const oldest = chat.pendingText.keys().next()
        if (oldest.done !== true) chat.pendingText.delete(oldest.value)
      }
      chat.pendingText.set(chunk.messageId, `${known ?? ''}${chunk.delta}`.slice(0, PENDING_TEXT_MAX_CHARS))
    } catch (err) {
      this.warn('live text failed (ignored)', err, chatId)
    }
  }

  /** The session is compacting its context: one step in plain words. */
  handleCompact(chatId: string): void {
    try {
      if (!this.enabledFor(chatId)) return
      const chat = this.chatState(chatId)
      if (!chat.armed) return
      this.addStep(chat, STEP_LABEL_COMPACT, false, `compact_${this.now()}`)
    } catch (err) {
      this.warn('live compact failed (ignored)', err, chatId)
    }
  }

  /**
   * Boot: fold every message the previous process left open. Never throws.
   * A 429 keeps the record and one more attempt is made after the pause.
   */
  async recoverOrphans(): Promise<void> {
    const pending = this.orphans
    this.orphans = []
    for (const record of pending) {
      await this.recoverOne(record, false)
    }
  }

  // ───────────────────────────────────────────────────────────────────
  // Segment model
  // ───────────────────────────────────────────────────────────────────

  private chatState(chatId: string): ChatState {
    let chat = this.chats.get(chatId)
    if (chat === undefined) {
      chat = {
        chatId,
        armed: false,
        segment: null,
        closing: [],
        callTimes: [],
        pausedUntilMs: 0,
        pump: null,
        wake: null,
        pendingText: new Map(),
        earlyEnds: [],
      }
      this.chats.set(chatId, chat)
    }
    return chat
  }

  private onToolStart(
    chat: ChatState,
    toolName: string,
    toolInput: Record<string, unknown>,
    toolUseId: string,
    subagent: boolean,
  ): void {
    if (subagent) {
      // A helper's own tool calls make no lines: they count on its step.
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
        this.closeSegment(chat)
      }
      return
    }
    if (QUIET_TOOL_NAMES.has(toolName) || QUIET_TOOL_PREFIXES.some((p) => toolName.startsWith(p))) return
    if (!chat.armed) return

    const input = toolInput !== null && typeof toolInput === 'object' ? toolInput : {}
    this.addStep(chat, stepLabel(toolName, input), isHelperTool(toolName), toolUseId)
  }

  private addStep(chat: ChatState, label: string, helper: boolean, toolUseId: string): void {
    const now = this.now()
    const segment = chat.segment ?? this.openSegment(chat, now)

    // A tool call follows the waiting text, so it was not the answer.
    for (const raw of chat.pendingText.values()) {
      const text = sentenceFromText(raw)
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
      segment.dirty = true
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
      dirty: false,
      dead: false,
      closeRetried: false,
    }
    chat.segment = segment
    return segment
  }

  private closeSegment(chat: ChatState): void {
    const segment = chat.segment
    if (segment === null) return
    chat.segment = null
    segment.closedAtMs = this.now()
    chat.closing.push(segment)
    this.kick(chat)
    // The pump may be sleeping for an edit that no longer matters.
    chat.wake?.()
  }

  private markDirty(chat: ChatState): void {
    if (chat.segment === null) return
    chat.segment.dirty = true
    this.kick(chat)
  }

  private view(segment: Segment): { startedAtMs: number; items: LiveItem[] } {
    return {
      startedAtMs: segment.startedAtMs,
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
    chat.pump = this.runPump(chat)
      .catch((err: unknown) => this.warn('live pump failed (ignored)', err, chat.chatId))
      .finally(() => {
        chat.pump = null
        if (this.hasWork(chat)) this.kick(chat)
      })
  }

  private hasWork(chat: ChatState): boolean {
    if (chat.closing.length > 0) return true
    const segment = chat.segment
    return segment !== null && segment.dirty && !segment.dead
  }

  private async runPump(chat: ChatState): Promise<void> {
    for (;;) {
      const now = this.now()
      const pauseWait = Math.max(0, chat.pausedUntilMs - now)

      const closing = chat.closing[0]
      if (closing !== undefined) {
        if (closing.messageId === undefined || closing.dead) {
          chat.closing.shift()
          continue
        }
        if (pauseWait > 0) {
          await this.sleep(chat, pauseWait)
          continue
        }
        chat.closing.shift()
        await this.runClose(chat, closing)
        continue
      }

      const segment = chat.segment
      if (segment === null || !segment.dirty || segment.dead) return
      const wait = Math.max(
        pauseWait,
        segment.messageId === undefined ? 0 : this.gapWait(chat, now),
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
    chat.callTimes.push(this.now())
    try {
      await op()
      return 'ok'
    } catch (err) {
      const cls = classifyEditError(err)
      if (cls.kind === 'benign') return 'ok'
      if (cls.kind === 'flood') {
        const pauseMs =
          cls.retryAfterSec !== undefined ? Math.ceil(cls.retryAfterSec * 1000) : DEFAULT_FLOOD_PAUSE_MS
        chat.pausedUntilMs = Math.max(chat.pausedUntilMs, this.now() + pauseMs)
        this.log.warn('live message paused by a 429 (no retry)', {
          chat_id: chat.chatId,
          call: what,
          pause_ms: pauseMs,
        })
        return 'flood'
      }
      this.warn(`live message ${what} failed (ignored)`, err, chat.chatId)
      return cls.kind === 'message_gone' || cls.kind === 'forbidden' ? 'gone' : 'failed'
    }
  }

  private async runFlush(chat: ChatState, segment: Segment): Promise<void> {
    segment.dirty = false
    const text = renderWorking(this.view(segment), this.now())
    if (text === segment.lastText) return

    if (segment.messageId === undefined) {
      const outcome = await this.call(chat, 'send', async () => {
        const sent = await this.api.sendMessage(chat.chatId, text, {
          parse_mode: 'HTML',
          background: true,
          disable_notification: true,
          skipOutboundStamp: true,
        })
        segment.messageId = sent.message_id
        segment.lastText = text
        this.rememberOpen(chat.chatId, sent.message_id, segment.startedAtMs)
      })
      if (outcome === 'gone') segment.dead = true
      return
    }

    const messageId = segment.messageId
    const outcome = await this.call(chat, 'edit', async () => {
      await this.api.editMessageText(chat.chatId, messageId, text, { parse_mode: 'HTML', background: true })
      segment.lastText = text
    })
    if (outcome === 'gone') {
      segment.dead = true
      this.forgetOpen(chat.chatId, messageId)
    }
  }

  private async runClose(chat: ChatState, segment: Segment): Promise<void> {
    const messageId = segment.messageId
    if (messageId === undefined) return
    const closedAt = segment.closedAtMs ?? this.now()
    const view = this.view(segment)
    const steps = totalSteps(view.items)
    const keep =
      steps >= this.settings.fold_min_steps
      || closedAt - segment.startedAtMs >= this.settings.fold_min_sec * 1000

    let outcome: CallOutcome
    if (!keep) {
      outcome = await this.call(chat, 'delete', () =>
        this.api.deleteMessage(chat.chatId, messageId, { background: true }),
      )
    } else {
      let needHtml = false
      outcome = await this.call(chat, 'fold', async () => {
        const res = await this.api.editRichMessage(
          chat.chatId,
          messageId,
          renderFoldedRich(view, closedAt),
          { background: true },
        )
        if ('fallback' in res) needHtml = true
      })
      // Rich unavailable, or the rich edit failed for a reason other than a
      // 429: the plain HTML form carries the same content.
      if (needHtml || outcome === 'failed') {
        outcome = await this.call(chat, 'fold', () =>
          this.api.editMessageText(chat.chatId, messageId, renderFoldedHtml(view, closedAt), {
            parse_mode: 'HTML',
            background: true,
          }),
        )
      }
    }

    if (outcome === 'flood' && !segment.closeRetried) {
      // One more attempt once the pause is over; the record stays on disk so
      // a restart in between still folds the message.
      segment.closeRetried = true
      chat.closing.unshift(segment)
      return
    }
    this.forgetOpen(chat.chatId, messageId)
  }

  private async recoverOne(record: OpenRecord, retried: boolean): Promise<void> {
    if (!this.eligibleChat(record.chat_id)) {
      this.forgetOpen(record.chat_id, record.message_id)
      return
    }
    const chat = this.chatState(record.chat_id)
    const outcome = await this.call(chat, 'recover', () =>
      this.api.editMessageText(record.chat_id, record.message_id, INTERRUPTED_TEXT, {
        parse_mode: 'HTML',
        background: true,
      }),
    )
    if (outcome === 'flood' && !retried) {
      const wait = Math.max(0, chat.pausedUntilMs - this.now())
      this.setTimer(() => {
        void this.recoverOne(record, true).catch(() => {})
      }, wait)
      return
    }
    this.forgetOpen(record.chat_id, record.message_id)
  }

  // ───────────────────────────────────────────────────────────────────
  // Persistence: open messages and the switch
  // ───────────────────────────────────────────────────────────────────

  private rememberOpen(chatId: string, messageId: number, startedAtMs: number): void {
    this.open.push({ chat_id: chatId, message_id: messageId, started_at: startedAtMs })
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
