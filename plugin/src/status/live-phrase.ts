// LivePhrase — one short line «icon + phrase» in the owner's private chat
// while an answer is prepared. It appears right after the question, follows
// the real step and is deleted when the answer goes out.
//
// What may change it: hook events only. A timer never moves the phrase; timers
// exist for the gap between edits and for the TTL. The phrase is one of six
// fixed texts, so no argument, path, command or address can get into it.
//
// Life of a line
//   * An owner question opens it. A second question while a line is on screen
//     keeps the same line. A turn nobody asked for in the chat opens nothing.
//   * It ends with the first answer of any kind (reply, widget, component,
//     fallback text), the end of the turn, /stop, a failed delivery of the
//     question, or `ttl_ms` without an event. It does not come back in the same
//     turn: work after the answer is not shown.
//   * A question that arrived while another one was being answered waits for
//     the turn of its own: that turn's prompt opens the line again.
//
// Contract with the session
//   * Every public method is synchronous and never throws. Telegram work runs
//     on one pump nobody awaits, one call at a time: a finished line whose send
//     is still in flight is deleted as soon as its id is known.
//   * All calls are `progress`: they never enter the queue of the replies.
//   * One edit per `min_edit_interval_ms`, the last state wins, and the gap
//     grows with the edits of the last hour. A 429 pauses for its retry_after.
//   * Ids of messages on screen are kept on disk until Telegram confirms the
//     delete, so a line left by a dead process is removed at the next start.

import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import type { CustomEmojiEntity, TelegramApi } from '../channel/tools.js'
import { shouldStreamForChat, type MultichatPolicy } from '../chats/policy-loader.js'
import { resolveDisplayRecipient, type AppConfig, type LivePhraseConfig } from '../config.js'
import type { ActivityStatusEvent } from '../hooks/claude-events.js'
import type { Logger } from '../log.js'
import { isFloodGateError, isProgressBusyError } from '../safety/rate-limited-telegram-api.js'
import { classifyEditError } from '../safety/telegram-edit-classifier.js'

export type PhraseState = keyof LivePhraseConfig['states']

const DEFAULTS: Readonly<Record<PhraseState, { phrase: string; fallback: string }>> = {
  thinking: { phrase: 'Думаю', fallback: '🤔' },
  reading: { phrase: 'Читаю файл', fallback: '📖' },
  searching: { phrase: 'Ищу в интернете', fallback: '🔎' },
  editing: { phrase: 'Работаю с файлом', fallback: '📝' },
  command: { phrase: 'Выполняю команду', fallback: '💻' },
  writing: { phrase: 'Пишу ответ', fallback: '✍' },
}

const STATE_BY_TOOL: ReadonlyMap<string, PhraseState> = new Map<string, PhraseState>([
  ['Read', 'reading'],
  ['Grep', 'reading'],
  ['Glob', 'reading'],
  ['WebSearch', 'searching'],
  ['WebFetch', 'searching'],
  ['Edit', 'editing'],
  ['MultiEdit', 'editing'],
  ['Write', 'editing'],
  ['NotebookEdit', 'editing'],
  ['Bash', 'command'],
  ['mcp__dashi-channel__reply', 'writing'],
  ['mcp__dashi-channel__send_widget', 'writing'],
  ['mcp__dashi-channel__send_component', 'writing'],
  ['mcp__dashi-channel__update_component', 'writing'],
])

/** The phrase for a tool call. A tool without a phrase of its own is «thinking». */
export function phraseStateForTool(toolName: string): PhraseState {
  return STATE_BY_TOOL.get(toolName) ?? 'thinking'
}

const PRIVATE_CHAT_ID_RE = /^[1-9]\d*$/
const HOUR_MS = 60 * 60 * 1000
// Every this many edits within an hour add one more `min_edit_interval_ms` to
// the gap: quick at first, about 200 edits in an hour of non-stop work.
const EDITS_PER_GAP_STEP = 15
// A question waits this long for the prompt of its own turn.
const QUESTION_FRESH_MS = 15 * 60 * 1000
// A tool that started this long before the next one and never reported its end
// (a failed call has no PostToolUse) is treated as finished.
const STALE_RUNNING_MS = 1500
const EDIT_RETRY_MS = 5000
const MAX_EDIT_FAILURES = 3
const DELETE_RETRY_MS = 2000
const MAX_DELETE_TRIES = 5
const DEFAULT_FLOOD_PAUSE_MS = 30_000
const REMEMBERED_IDS = 256
const STOP_DEADLINE_MS = 1500

export type LivePhraseApi = Pick<TelegramApi, 'sendMessage' | 'editMessageText' | 'deleteMessage'>

export interface LivePhraseDeps {
  telegramApi: LivePhraseApi
  config: AppConfig
  log: Logger
  // Loaded multichat policy, or null in single-chat mode.
  policy: MultichatPolicy | null
  // Where the ids of messages on screen are kept. Absent = not persisted.
  stateFile?: string
  now?: () => number
  setTimer?: (cb: () => void, ms: number) => NodeJS.Timeout
  clearTimer?: (handle: NodeJS.Timeout) => void
}

interface Line {
  messageId?: number
  /** Key of the content on screen (see View). */
  shown?: string
  shownWithIcon: boolean
  /** No more sends or edits for this line; a message on screen is still deleted. */
  dead: boolean
  editFailures: number
  notBeforeMs: number
}

interface View {
  key: string
  text: string
  entities?: CustomEmojiEntity[]
}

interface Leftover {
  chatId: string
  messageId: number
  tries: number
}

type CallFailure = 'paused' | 'unchanged' | 'gone' | 'forbidden' | 'refused' | 'failed'

export class LivePhrase {
  private readonly api: LivePhraseApi
  private readonly log: Logger
  private readonly settings: LivePhraseConfig | undefined
  /** The one chat that may show the line; '' = nobody. */
  private readonly chatId: string
  private readonly stateFile: string | undefined
  private readonly now: () => number
  private readonly setTimer: (cb: () => void, ms: number) => NodeJS.Timeout
  private readonly clearTimer: (handle: NodeJS.Timeout) => void

  private line: Line | null = null
  private ttlTimer: NodeJS.Timeout | null = null
  private stopped = false

  // The step: running tools in start order, and what is true between them.
  private running = new Map<string, { state: PhraseState; atMs: number }>()
  private between: PhraseState = 'thinking'
  private readonly endedTools = new Set<string>()

  // Turns and the questions that wait for one.
  private questions = 0
  private questionAtMs = 0
  private lastAlbum: string | undefined
  private turnRunning = false
  private turnId: string | undefined
  private promptId: string | undefined
  private readonly doneTurns = new Set<string>()

  // Telegram side.
  private iconsOff = false
  private lineCalls: number[] = []
  private pausedUntilMs = 0
  private leftovers: Leftover[] = []
  /** Deletes given up in this process; tried again on the next question. */
  private parked: Leftover[] = []
  private onDisk: Array<{ chat_id: string; message_id: number }> = []
  private pump: Promise<void> | null = null
  private wake: (() => void) | null = null

  constructor(deps: LivePhraseDeps) {
    this.api = deps.telegramApi
    this.log = deps.log
    this.settings = deps.config.live_phrase
    this.stateFile = deps.stateFile
    this.now = deps.now ?? (() => Date.now())
    this.setTimer = deps.setTimer ?? ((cb, ms) => setTimeout(cb, ms))
    this.clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h))
    const chat = resolveDisplayRecipient(deps.config).chat ?? ''
    const allowed = PRIVATE_CHAT_ID_RE.test(chat) && shouldStreamForChat(deps.policy, chat)
    this.chatId = this.settings?.enabled === true && allowed ? chat : ''
  }

  /** True when this chat has the live phrase; other progress surfaces then stay silent there. */
  owns(chatId: string): boolean {
    return this.chatId !== '' && chatId === this.chatId
  }

  // ───── inputs ─────

  /** An owner message for the agent arrived. Items of one album are one question. */
  onQuestion(chatId: string, album?: string): void {
    this.guard('question', () => {
      if (!this.owns(chatId) || this.stopped) return
      if (album !== undefined && album === this.lastAlbum) return
      this.lastAlbum = album
      this.questions += 1
      this.questionAtMs = this.now()
      this.leftovers.push(...this.parked.splice(0).map((l) => ({ ...l, tries: 0 })))
      if (this.line?.dead === true) this.closeLine()
      this.openLine()
    })
  }

  /** The question did not reach the agent: nobody will answer it. */
  onQuestionLost(chatId: string): void {
    this.guard('lost question', () => {
      if (!this.owns(chatId)) return
      this.questions = Math.max(0, this.questions - 1)
      this.closeLine()
    })
  }

  /** A Claude Code hook event of the chat. */
  handleEvent(chatId: string, event: ActivityStatusEvent): void {
    this.guard('event', () => {
      if (!this.owns(chatId) || this.stopped) return
      const subagent = 'subagent' in event && event.subagent === true
      if (subagent) {
        // A helper's step is not the agent's step, but it proves the work goes on.
        this.touch()
        return
      }
      switch (event.kind) {
        case 'reasoning':
          if (!this.admit(event.turnId, true)) return
          this.running.clear()
          this.between = 'thinking'
          break
        case 'tool_start':
          if (!this.admit(event.turnId, false) || this.endedTools.has(event.toolUseId)) return
          this.startTool(event.toolUseId, phraseStateForTool(event.toolName))
          break
        case 'tool_end':
          if (!this.admit(event.turnId, false)) return
          this.running.delete(event.toolUseId)
          remember(this.endedTools, event.toolUseId)
          this.between = 'thinking'
          break
        case 'session_stop':
          this.endTurn(event.turnId)
          return
        case 'session_start':
          return
      }
      this.touch()
      this.kick()
    })
  }

  /** Text the model shows (the MessageDisplay hook): it is writing. The text itself is not read. */
  handleDisplayText(chatId: string, chunk: { subagent?: boolean; turnId?: string }): void {
    this.guard('text', () => {
      if (!this.owns(chatId) || this.stopped || chunk.subagent === true) return
      if (!this.admit(chunk.turnId, false)) return
      this.between = 'writing'
      this.touch()
      this.kick()
    })
  }

  /** An answer went out, or the work was stopped: the line goes. */
  finish(chatId: string, reason: string): void {
    this.guard(`finish (${reason})`, () => {
      if (this.owns(chatId)) this.closeLine()
    })
  }

  /** Boot: delete what an earlier process left on screen, also when the feature is off now. */
  recover(): void {
    this.guard('recover', () => {
      this.loadState()
      if (this.leftovers.length > 0) this.kick()
    })
  }

  /** Shutdown: remove the line. Resolves when it is gone, or after a short deadline. */
  async stop(): Promise<void> {
    this.stopped = true
    this.guard('stop', () => this.closeLine())
    const pump = this.pump
    if (pump === null) return
    let timer: NodeJS.Timeout | undefined
    const deadline = new Promise<void>((resolve) => {
      timer = this.setTimer(resolve, STOP_DEADLINE_MS)
    })
    await Promise.race([pump, deadline])
    if (timer !== undefined) this.clearTimer(timer)
  }

  // ───── turns and steps ─────

  // Follow the turn an event came from. False = that turn has already ended.
  private admit(turn: string | undefined, prompt: boolean): boolean {
    if (turn !== undefined && this.doneTurns.has(turn)) return false
    const starts = prompt ? turn === undefined || turn !== this.promptId : !this.turnRunning
    this.turnRunning = true
    if (turn !== undefined) {
      this.turnId = turn
      if (prompt) this.promptId = turn
    }
    if (starts && this.questions > 0) {
      this.questions -= 1
      if (this.now() - this.questionAtMs <= QUESTION_FRESH_MS) this.openLine()
      else this.questions = 0
    }
    return true
  }

  private endTurn(turn: string | undefined): void {
    if (turn !== undefined) {
      remember(this.doneTurns, turn)
      // The late Stop of an earlier turn says nothing about the running one.
      const known = this.promptId !== undefined || this.turnId !== undefined
      if (known && turn !== this.promptId && turn !== this.turnId) return
    }
    this.turnRunning = false
    this.turnId = undefined
    this.promptId = undefined
    this.closeLine()
  }

  private startTool(id: string, state: PhraseState): void {
    const now = this.now()
    for (const [other, tool] of this.running) {
      if (now - tool.atMs >= STALE_RUNNING_MS) this.running.delete(other)
    }
    this.between = 'thinking'
    this.running.set(id, { state, atMs: now })
  }

  private currentState(): PhraseState {
    return [...this.running.values()].at(-1)?.state ?? this.between
  }

  // ───── the line ─────

  private openLine(): void {
    if (this.line === null) {
      this.running.clear()
      this.between = 'thinking'
      this.line = { shownWithIcon: false, dead: false, editFailures: 0, notBeforeMs: 0 }
    }
    this.touch()
    this.kick()
  }

  private closeLine(): void {
    const line = this.line
    if (line === null) return
    this.line = null
    this.stopTtl()
    // A send still in flight has no id yet: `show` hands it over when it lands.
    if (line.messageId !== undefined) this.discard(line.messageId)
    this.kick()
  }

  private discard(messageId: number): void {
    this.leftovers.push({ chatId: this.chatId, messageId, tries: 0 })
  }

  private touch(): void {
    this.stopTtl()
    const settings = this.settings
    if (this.line === null || settings === undefined) return
    this.ttlTimer = this.setTimer(() => {
      this.ttlTimer = null
      this.guard('ttl', () => this.closeLine())
    }, settings.ttl_ms)
  }

  private stopTtl(): void {
    if (this.ttlTimer === null) return
    this.clearTimer(this.ttlTimer)
    this.ttlTimer = null
  }

  private view(): View {
    const state = this.currentState()
    const custom = this.settings?.states[state]
    const phrase = custom?.phrase ?? DEFAULTS[state].phrase
    const emojiId = custom?.custom_emoji_id
    if (emojiId === undefined || this.iconsOff) return { key: phrase, text: phrase }
    const icon = custom?.fallback ?? DEFAULTS[state].fallback
    return {
      key: `${emojiId} ${icon} ${phrase}`,
      text: `${icon} ${phrase}`,
      entities: [{ type: 'custom_emoji', offset: 0, length: icon.length, custom_emoji_id: emojiId }],
    }
  }

  // ───── pump: one Telegram call at a time, deletes first ─────

  private kick(): void {
    if (this.pump !== null) {
      this.wake?.()
      return
    }
    const run = this.runPump()
      .catch((err: unknown) => this.warn('live phrase pump failed (ignored)', err))
      .finally(() => {
        this.pump = null
        if (this.nextStep() !== null) this.kick()
      })
    this.pump = run
  }

  private async runPump(): Promise<void> {
    for (;;) {
      const step = this.nextStep()
      if (step === null) return
      if (step.waitMs > 0) await this.sleep(step.waitMs)
      else await step.run()
    }
  }

  private nextStep(): { waitMs: number; run: () => Promise<void> } | null {
    const now = this.now()
    const pause = this.pausedUntilMs - now
    const leftover = this.leftovers[0]
    if (leftover !== undefined) return { waitMs: pause, run: () => this.remove(leftover) }

    const line = this.line
    if (line === null || line.dead) return null
    const view = this.view()
    if (line.shown === view.key) return null
    // An ordinary emoji left where Telegram dropped the icon goes at once.
    const atOnce = line.messageId === undefined || (line.shownWithIcon && this.iconsOff)
    const gap = atOnce ? 0 : this.gapWait(now)
    return { waitMs: Math.max(pause, gap, line.notBeforeMs - now), run: () => this.show(line, view) }
  }

  private gapWait(now: number): number {
    this.lineCalls = this.lineCalls.filter((t) => t > now - HOUR_MS)
    const last = this.lineCalls.at(-1)
    if (last === undefined) return 0
    const steps = 1 + Math.floor(this.lineCalls.length / EDITS_PER_GAP_STEP)
    return last + steps * (this.settings?.min_edit_interval_ms ?? 0) - now
  }

  private sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const done = (): void => {
        this.clearTimer(timer)
        this.wake = null
        resolve()
      }
      const timer = this.setTimer(done, ms)
      this.wake = done
    })
  }

  private async show(line: Line, view: View): Promise<void> {
    let iconKept: boolean | undefined
    const opts = {
      background: true,
      progress: true,
      ...(view.entities !== undefined
        ? {
            entities: view.entities,
            onDelivered: (sent: { customEmoji: boolean }): void => {
              iconKept = sent.customEmoji
            },
          }
        : {}),
    }
    const messageId = line.messageId
    const startedAt = this.now()
    this.lineCalls.push(startedAt)
    try {
      if (messageId === undefined) {
        const sent = await this.api.sendMessage(this.chatId, view.text, {
          ...opts,
          disable_notification: true,
          skipOutboundStamp: true,
        })
        line.messageId = sent.message_id
        this.onDisk.push({ chat_id: this.chatId, message_id: sent.message_id })
        this.saveState()
        // Finished while the send was in flight.
        if (this.line !== line) this.discard(sent.message_id)
      } else {
        await this.api.editMessageText(this.chatId, messageId, view.text, opts)
      }
    } catch (err) {
      this.onShowFailed(line, view, startedAt, err)
      return
    }
    this.markShown(line, view)
    if (iconKept === false) this.dropIcons('Telegram accepted the message without the icon')
  }

  private onShowFailed(line: Line, view: View, startedAt: number, err: unknown): void {
    const failure = this.classify(err)
    switch (failure) {
      case 'paused':
        // A local refusal never reached Telegram and is not counted.
        if (isProgressBusyError(err) || isFloodGateError(err)) {
          const at = this.lineCalls.lastIndexOf(startedAt)
          if (at >= 0) this.lineCalls.splice(at, 1)
        }
        return
      case 'unchanged':
        this.markShown(line, view)
        return
      case 'refused':
        if (view.entities !== undefined) {
          this.dropIcons('Telegram refused the icon')
          return
        }
        break
      case 'gone':
        // The owner deleted the line: it is not brought back for this question.
        if (line.messageId !== undefined) this.forget(line.messageId)
        break
      case 'forbidden':
      case 'failed':
        break
    }
    this.warn('live phrase call failed (ignored)', err)
    // A send that failed may still have landed; a second one could leave two lines.
    line.editFailures += 1
    line.notBeforeMs = this.now() + EDIT_RETRY_MS
    line.dead = failure === 'gone' || failure === 'forbidden'
      || line.messageId === undefined || line.editFailures >= MAX_EDIT_FAILURES
  }

  private markShown(line: Line, view: View): void {
    line.shown = view.key
    line.shownWithIcon = view.entities !== undefined
    line.editFailures = 0
  }

  private dropIcons(why: string): void {
    if (this.iconsOff) return
    this.iconsOff = true
    this.log.info('live phrase goes on without icons until the next start', { reason: why })
  }

  private async remove(item: Leftover): Promise<void> {
    let failure: CallFailure | undefined
    try {
      await this.api.deleteMessage(item.chatId, item.messageId, {
        background: true,
        progress: true,
        ignoreBudget: true,
      })
    } catch (err) {
      failure = this.classify(err)
      if (failure === 'paused') return
      if (failure !== 'gone') this.warn('live phrase delete failed (ignored)', err)
    }
    if (failure === 'failed' && item.tries + 1 < MAX_DELETE_TRIES) {
      item.tries += 1
      this.pausedUntilMs = Math.max(this.pausedUntilMs, this.now() + DELETE_RETRY_MS * item.tries)
      return
    }
    this.leftovers = this.leftovers.filter((l) => l !== item)
    // Without a clear answer the record stays: the next question or start tries again.
    if (failure === 'failed' || failure === 'forbidden') this.parked.push(item)
    else this.forget(item.messageId)
  }

  private classify(err: unknown): CallFailure {
    if (isProgressBusyError(err)) {
      this.pauseFor(err.parameters.retry_after * 1000)
      return 'paused'
    }
    const cls = classifyEditError(err)
    switch (cls.kind) {
      case 'flood':
        this.pauseFor(cls.retryAfterSec !== undefined ? cls.retryAfterSec * 1000 : DEFAULT_FLOOD_PAUSE_MS)
        return 'paused'
      case 'benign':
        return 'unchanged'
      case 'message_gone':
        return 'gone'
      case 'forbidden':
        return 'forbidden'
      case 'parse':
        return 'refused'
      case 'transient':
        return (err as { error_code?: unknown } | null)?.error_code === 400 ? 'refused' : 'failed'
    }
  }

  private pauseFor(ms: number): void {
    this.pausedUntilMs = Math.max(this.pausedUntilMs, this.now() + Math.max(1000, Math.ceil(ms)))
  }

  // ───── ids of messages on screen ─────

  private forget(messageId: number): void {
    this.onDisk = this.onDisk.filter((r) => r.message_id !== messageId)
    this.saveState()
  }

  private loadState(): void {
    if (this.stateFile === undefined) return
    let text: string
    try {
      text = readFileSync(this.stateFile, 'utf8')
    } catch {
      return // no file: nothing was left behind
    }
    const parsed: unknown = JSON.parse(text)
    const messages = (parsed as { messages?: unknown } | null)?.messages
    for (const m of Array.isArray(messages) ? (messages as unknown[]) : []) {
      const { chat_id: chatId, message_id: messageId } = (m ?? {}) as { chat_id?: unknown; message_id?: unknown }
      if (typeof chatId !== 'string' || !PRIVATE_CHAT_ID_RE.test(chatId)) continue
      if (typeof messageId !== 'number' || !Number.isInteger(messageId) || messageId <= 0) continue
      this.onDisk.push({ chat_id: chatId, message_id: messageId })
      this.leftovers.push({ chatId, messageId, tries: 0 })
    }
  }

  private saveState(): void {
    if (this.stateFile === undefined) return
    try {
      if (this.onDisk.length === 0) {
        unlinkSync(this.stateFile)
        return
      }
      mkdirSync(dirname(this.stateFile), { recursive: true, mode: 0o700 })
      const tmp = `${this.stateFile}.tmp`
      writeFileSync(tmp, JSON.stringify({ version: 1, messages: this.onDisk }), { mode: 0o600 })
      renameSync(tmp, this.stateFile)
    } catch (err) {
      this.warn('live phrase state file write failed (ignored)', err)
    }
  }

  private guard(what: string, work: () => void): void {
    try {
      work()
    } catch (err) {
      this.warn(`live phrase ${what} failed (ignored)`, err)
    }
  }

  private warn(message: string, err: unknown): void {
    this.log.warn(message, { error: err instanceof Error ? err.message : String(err) })
  }
}

// Add to a bounded set, dropping the oldest entry.
function remember(set: Set<string>, id: string): void {
  set.add(id)
  if (set.size <= REMEMBERED_IDS) return
  const oldest = set.values().next()
  if (oldest.done !== true) set.delete(oldest.value)
}
