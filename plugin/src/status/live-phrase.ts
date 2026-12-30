// LivePhrase — one short line «icon + phrase» in the owner's private chat
// while an answer is prepared. It appears right after the question, follows
// the real step and is deleted when the answer goes out.
//
// Hooks and show_topic select the phrase. The text comes from the built-in
// states or configuration, so tool arguments never get into it.
//
// One owner for the life of a line: the list `open` of questions that have no
// answer yet. The line is on screen exactly while the list is not empty, and
// only a question can add to it. Everything else takes questions off, and
// always names which ones:
//   * a prompt takes every waiting question for its turn, and the turn before
//     it is over with whatever it left;
//   * an answer takes off the questions that were open when it was STARTED
//     (`answer()`), at its first confirmed delivery. A question that came later
//     keeps the line, and so does a repeat of an answer delivered before;
//   * the end of a turn takes off the questions of that turn, also when the
//     prompt hook of the turn never came: its first other hook then names it;
//   * a question that did not reach the agent takes off itself;
//   * /stop, /compact and `ttl_ms` without an event take off all of them.
// So work after the answer and a turn nobody asked for show nothing, and an
// event of a finished turn is ignored.
//
// A bot that may not send custom emoji can show a sticker instead (`sticker`,
// off by default): once the icons are off, a new line sends it first and the
// phrase under it. Topics may replace both messages once they have held long
// enough. A sticker goes when its phrase is gone or fails to send. The
// phrase waits `STICKER_WAIT_MS` for it at most. It is extra weight, so a line
// opens without it when another one had it within the gap between two calls, or
// the budget of the chat is taken. Each file is checked once and disabled
// independently on failure, see sticker-file.ts.
//
// «печатает…» under the bot's name (`typing`, on by default) has a longer life
// than the line: from the accepted message to the end of the turn that took it.
// An answer sent in the middle of a turn pauses it until the next tool call, so
// it does not come back after the final answer. It is quiet while the session
// waits for the person, and ends after `ttl_ms` without an event.
//
// The end of the session ends everything, also a question whose turn has not
// started. A late hook of a session that ended or was replaced means nothing.
//
// Telegram side
//   * Every public method is synchronous and never throws. Each line has its
//     own loop, one call at a time; whether the line is still wanted is checked
//     right before every call, and the wrappers below do not repeat a call
//     (`once`), so nothing can show the line after the answer.
//   * Deletes do not wait for the loop. A known message id (the sticker's too)
//     is deleted with growing pauses until Telegram confirms it or says there
//     is no message. The ids are on disk until then, with the bot they belong
//     to.
//   * One edit per `min_edit_interval_ms`, the last state wins, and the gap
//     grows with the edits of the last hour. A 429 pauses for its retry_after.
//   * All calls are `progress`: they never enter the queue of the replies.
//   * Limit: when the answer to the first send is lost there is no id, and a
//     bot cannot list its messages. Such a line is logged, not deleted.

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { z } from 'zod'

import type { CustomEmojiEntity, TelegramApi } from '../channel/tools.js'
import type { MultichatPolicy } from '../chats/policy-loader.js'
import type { AppConfig, LivePhraseConfig, LivePhraseTopic } from '../config.js'
import type { ActivityStatusEvent, ToolStartEvent } from '../hooks/claude-events.js'
import type { Logger } from '../log.js'
import { isFloodGateError, isProgressBusyError } from '../safety/rate-limited-telegram-api.js'
import { classifySendError } from '../safety/reliable-telegram-api.js'
import { classifyEditError } from '../safety/telegram-edit-classifier.js'
import { isForeignLiveReply, livePhraseChat } from './live-phrase-chat.js'
import { matchPhraseTopic } from './phrase-topics.js'
import { readStickerFile, type StickerFile } from './sticker-file.js'
import { TYPING_INTERVAL_MS, TypingLoop } from './typing-loop.js'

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

const HOUR_MS = 60 * 60 * 1000
// Every this many edits within an hour add one more `min_edit_interval_ms` to
// the gap: quick at first, about 200 edits in an hour of non-stop work.
const EDITS_PER_GAP_STEP = 15
// The original feeders have no failure hook. In that mode a tool that started
// this long before the next one and never reported its end is treated as finished.
const STALE_RUNNING_MS = 1500
const STALE_TOPIC_TOOL_MS = 10 * 60 * 1000
const EDIT_RETRY_MS = 5000
const MAX_LINE_FAILURES = 3
// Pauses between the tries of a delete: 2 s, 4 s, 8 s … 10 min.
const DELETE_RETRY_MS = 2000
const MAX_DELETE_PAUSE_MS = 10 * 60 * 1000
const DEFAULT_FLOOD_PAUSE_MS = 30_000
const REMEMBERED_IDS = 256
const STOP_DEADLINE_MS = 1500
// The longest the phrase waits for its sticker.
const STICKER_WAIT_MS = 3000
const MAX_TOPIC_CHANGES = 12

export type LivePhraseApi = Pick<TelegramApi, 'sendMessage' | 'editMessageText' | 'deleteMessage'>
  & Partial<Pick<TelegramApi, 'sendChatAction' | 'sendSticker'>>

export interface LivePhraseDeps {
  telegramApi: LivePhraseApi
  config: AppConfig
  log: Logger
  // Loaded multichat policy, or null in single-chat mode.
  policy: MultichatPolicy | null
  // Where the ids of messages on screen are kept. Absent = not persisted.
  stateFile?: string
  // Does this process still hold the bot? Whoever does not may not write the
  // state file: the next process writes it by now. Absent = always.
  holdsBot?: () => boolean
  // True while the session waits for the person (a question, a window on the
  // screen): no «печатает…» then.
  waitsForPerson?: () => boolean
  now?: () => number
  setTimer?: (cb: () => void, ms: number) => NodeJS.Timeout
  clearTimer?: (handle: NodeJS.Timeout) => void
}

interface Turn {
  /** `prompt_id` of the hooks; an older harness sends none. */
  id: string | undefined
}

/** A message of the owner that has no answer yet. */
interface Question {
  messageId: number | undefined
  /** The turn that took it; null while it waits. */
  turn: Turn | null
  /** A prompt hook said so. Otherwise it is a guess, and the next prompt takes it. */
  taken: boolean
}

/**
 * «печатает…»: `on` while the agent works; `answered` after an answer in the
 * middle of a turn (the next tool call resumes it); `quiet` after a long silence
 * or a restart of the session (any event of the turn resumes it).
 */
type TypingState = 'off' | 'on' | 'answered' | 'quiet'

interface StickerAsset {
  file: StickerFile
  fileId?: string
  uploading: boolean
  failed: boolean
}

interface Pair {
  messageId?: number
  sticker?: { id: number; asset: StickerAsset }
}

interface TopicChoice {
  topic: LivePhraseTopic | undefined
  since: number
}

interface Replacement extends Pair {
  choice: TopicChoice
  questionRevision: number
}

interface Line extends Pair {
  choice: TopicChoice
  replacement?: Replacement
  /** Deletes from a previous replacement are still in flight. */
  retiring: boolean
  skippedChoice?: TopicChoice
  /** This line has had its one try at a sticker. */
  stickerTried: boolean
  /** Key of the content on screen (see View). */
  shown?: string
  shownWithIcon: boolean
  /** No more sends or edits for this line; a message on screen is still deleted. */
  dead: boolean
  failures: number
  notBeforeMs: number
  /** Its loop is running; `wake` ends the pause the loop is in. */
  looping: boolean
  wake: (() => void) | null
}

interface View {
  key: string
  text: string
  entities?: CustomEmojiEntity[]
}

export interface ProgressSticker {
  sync(messageId: number | undefined): Promise<boolean>
  settleMove(moved: boolean): void
  close(): void
}

const RecordSchema = z.object({
  bot_id: z.number().int().positive(),
  chat_id: z.string().regex(/^[1-9]\d*$/),
  message_id: z.number().int().positive(),
})
/** A message on screen: which bot sent it, where, and its id. */
type ScreenRecord = z.infer<typeof RecordSchema>

export class LivePhrase {
  private readonly api: LivePhraseApi
  private readonly log: Logger
  private readonly settings: LivePhraseConfig | undefined
  /** The one chat that may show the line; '' = nobody. */
  private readonly chatId: string
  private readonly stateFile: string | undefined
  private readonly holdsBot: () => boolean
  private readonly now: () => number
  private readonly setTimer: (cb: () => void, ms: number) => NodeJS.Timeout
  private readonly clearTimer: (handle: NodeJS.Timeout) => void
  private readonly botId: number

  // Questions and turns.
  private open: Question[] = []
  private turn: Turn | null = null
  private lastTurn: Turn | null = null
  private readonly doneTurns = new Set<string>()
  // The session the hooks spoke of last; `over` after its SessionEnd.
  private session: { id: string; over: boolean } | null = null

  // The step: running tools in start order, and what is true between them.
  private running = new Map<string, { state: PhraseState; topic: LivePhraseTopic | undefined; atMs: number }>()
  private between: PhraseState = 'thinking'
  private betweenTopic: LivePhraseTopic | undefined
  private manualTopic: LivePhraseTopic | undefined
  private questionRevision = 0
  private topicChanges = 0
  private lastTopicChangeMs = Number.NEGATIVE_INFINITY
  private readonly endedTools = new Set<string>()

  // Telegram side.
  private line: Line | null = null
  private ttlTimer: NodeJS.Timeout | null = null
  private readonly typing: TypingLoop | null
  private typingState: TypingState = 'off'
  private stopped = false
  private iconsOff = false
  private readonly stickers = new Map<string, StickerAsset | undefined>()
  private stickerTriedAtMs = Number.NEGATIVE_INFINITY
  private lineCalls: number[] = []
  private pausedUntilMs = 0
  private readonly tasks = new Set<Promise<void>>()
  private progress?: { changed(): void; closed(): void; disarm(): void; visible(): boolean }
  private progressChoice: TopicChoice = { topic: undefined, since: 0 }

  constructor(deps: LivePhraseDeps) {
    this.api = deps.telegramApi
    this.log = deps.log
    this.settings = deps.config.live_phrase
    this.botId = deps.config.bot_id
    this.stateFile = deps.stateFile
    this.holdsBot = deps.holdsBot ?? (() => true)
    this.now = deps.now ?? (() => Date.now())
    this.setTimer = deps.setTimer ?? ((cb, ms) => setTimeout(cb, ms))
    this.clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h))
    this.chatId = livePhraseChat(deps.config, deps.policy)
    if (this.chatId !== '') {
      this.loadSticker(this.settings?.sticker)
      for (const topic of this.settings?.topics ?? []) this.loadSticker(topic.sticker)
    }
    this.typing = this.settings?.typing === true && this.api.sendChatAction !== undefined
      ? new TypingLoop({
          send: async (chatId) => this.api.sendChatAction?.(chatId, 'typing'),
          maxTicks: Math.ceil(this.settings.ttl_ms / TYPING_INTERVAL_MS),
          quiet: () => deps.waitsForPerson?.() === true,
          onCapped: () => {
            this.typingState = 'quiet'
          },
          onError: (_chatId, err) => {
            this.log.debug('typing action failed (ignored)', { error: err instanceof Error ? err.message : String(err) })
          },
          now: this.now,
          setTimer: this.setTimer,
          clearTimer: this.clearTimer,
        })
      : null
  }

  /** True when this chat has the live phrase; other progress surfaces then stay silent there. */
  owns(chatId: string): boolean {
    return this.chatId !== '' && chatId === this.chatId
  }

  usesProgress(chatId: string): boolean {
    return this.owns(chatId) && this.settings?.with_steps === true
  }

  connectProgress(progress: NonNullable<LivePhrase['progress']>): void {
    this.progress = progress
  }

  hasQuestion(): boolean {
    return this.open.length > 0
  }

  refreshProgressTyping(): void {
    if (this.progress?.visible() === false) this.typing?.stop(this.chatId)
    else if (this.hasQuestion()) this.typingOn()
  }

  progressView(): View {
    return this.view(this.currentTopic())
  }

  progressIconsUnavailable(): void {
    this.dropIcons('Telegram did not deliver the custom icon')
  }

  progressPausedUntil(): number {
    return this.pausedUntilMs
  }

  pauseProgressUntil(until: number): void {
    this.pausedUntilMs = Math.max(this.pausedUntilMs, until)
  }

  /**
   * The progress pump calls this before its text flush. A new sticker sent
   * after the text requires moving the text below it. The caller owns the
   * text id and still has the same segment, steps and edit budget.
   */
  createProgressSticker(changed: () => void): ProgressSticker {
    const line = this.newLine()
    let closed = false
    let due: NodeJS.Timeout | undefined
    let moving: Pair | undefined
    const clearDue = (): void => {
      if (due !== undefined) this.clearTimer(due)
      due = undefined
    }
    const retire = (stickerId: number | undefined): void => {
      const choice = line.choice
      this.retirePair(line, undefined, stickerId, () => {
        if (!closed && this.progressChoice !== choice) changed()
      })
    }
    return {
      sync: async (messageId) => {
        clearDue()
        if (closed) return false
        line.choice = this.progressChoice
        const asset = this.stickerFor(line.choice.topic)
        if (messageId === undefined) {
          if (asset !== undefined && this.initialStickerDue(line, asset)) {
            line.stickerTried = true
            await this.showSticker(line, asset, () => !closed, line)
          }
          return false
        }
        line.messageId = messageId
        const wait = this.replacementWait(line, asset, this.now())
        if (!Number.isFinite(wait)) return false
        if (wait > 0) {
          due = this.setTimer(changed, wait)
          return false
        }
        const choice = line.choice
        const next: Pair = {}
        if (asset !== undefined) {
          const current = (): boolean => !closed && this.progressChoice === choice
          const retry = await this.showSticker(line, asset, current, next)
          if (!current()) {
            this.dropSticker(next)
            return false
          }
          if (next.sticker === undefined) {
            if (retry) {
              due = this.setTimer(changed, Math.max(line.notBeforeMs, this.pausedUntilMs) - this.now())
            } else line.skippedChoice = choice
            return false
          }
        }
        if (next.sticker !== undefined) {
          moving = next
          return true
        }
        const old = line.sticker?.id
        delete line.sticker
        retire(old)
        this.noteTopicChange()
        return false
      },
      settleMove: (moved) => {
        const next = moving?.sticker
        moving = undefined
        if (next === undefined) return
        if (moved) {
          const old = line.sticker?.id
          line.sticker = next
          retire(old)
          this.noteTopicChange()
        } else {
          line.skippedChoice = line.choice
          retire(next.id)
        }
      },
      close: () => {
        closed = true
        clearDue()
        if (moving !== undefined) this.dropSticker(moving)
        moving = undefined
        this.dropSticker(line)
      },
    }
  }

  // ───── inputs ─────

  /** An owner message for the agent arrived. Every item of an album is one. */
  onQuestion(chatId: string, messageId?: number): void {
    this.guard('question', () => {
      if (!this.owns(chatId) || this.stopped) return
      this.open.push({ messageId, turn: null, taken: false })
      this.questionRevision += 1
      // A line that gave up (deleted by the owner, a lost send) was for the
      // questions before this one.
      if (this.line?.dead === true) this.closeLine()
      if (this.line === null) this.openLine()
      else if (this.line.replacement !== undefined) this.kick()
      this.touch()
      this.typingOn()
    })
  }

  /** Select a configured topic, or return the valid names on a miss. */
  showTopic(chatId: string, name: string): readonly string[] | undefined {
    let names: readonly string[] | undefined
    this.guard('show topic', () => {
      if (!this.owns(chatId) || this.stopped) return
      const topics = this.settings?.topics ?? []
      const topic = topics.find((entry) => entry.name === name)
      if (topic === undefined) names = topics.map((entry) => entry.name)
      else if (this.turn !== null && this.open.some((q) => q.turn === this.turn)) {
        this.manualTopic = topic
        this.touch()
        this.kick()
      }
    })
    return names
  }

  /** These messages did not reach the agent: nobody will answer them. */
  onQuestionLost(chatId: string, messageIds: ReadonlyArray<number>): void {
    this.guard('lost question', () => {
      if (!this.owns(chatId)) return
      const hadQuestions = this.hasQuestion()
      this.takeOff((q) => q.messageId !== undefined && messageIds.includes(q.messageId))
      if (hadQuestions && !this.hasQuestion()) this.progress?.disarm()
      this.typingAnswered()
    })
  }

  /**
   * An answer is about to be sent: it answers what is open now and nothing that
   * comes later. Call the result when Telegram confirmed the first part of it.
   * A Stop hook answers for the turn that has just ended, so it passes
   * `ended`, with the id of that turn when the hook knows it.
   */
  answer(chatId: string, ended?: { turnId?: string | undefined }): () => void {
    let covered = new Set<Question>()
    this.guard('answer', () => {
      if (this.owns(chatId)) covered = new Set(ended === undefined ? this.open : this.questionsOf(ended.turnId))
    })
    return () => this.guard('delivery', () => {
      this.takeOff((q) => covered.has(q))
      if (this.owns(chatId)) this.typingAnswered()
    })
  }

  /**
   * The work was stopped or the context is being compacted: nothing is awaited
   * any more. A hook names its turn; when that is not the current one the hook
   * is late and says nothing about the line.
   */
  finish(chatId: string, reason: string, turnId?: string): void {
    this.guard(`finish (${reason})`, () => {
      if (!this.owns(chatId) || !this.isCurrent(turnId)) return
      // An interrupted turn sends no Stop hook; its late events mean nothing.
      this.endTurn()
      this.takeOff(() => true)
      this.typingPause('off')
    })
  }

  /** A Claude Code hook event of the chat. */
  handleEvent(chatId: string, event: ActivityStatusEvent): void {
    this.guard('event', () => {
      if (!this.owns(chatId) || this.stopped) return
      if (this.progress !== undefined && (event.kind === 'tool_start' || event.kind === 'tool_end')
        && isForeignLiveReply(chatId, event.toolName, event.toolInput)) return
      // Only a start and a prompt may bring in another session.
      const opens = event.kind === 'session_start' || event.kind === 'reasoning'
      if (!this.inSession(event.sessionId, opens)) return
      const turnId = 'turnId' in event ? event.turnId : undefined
      if ('subagent' in event && event.subagent === true) {
        // A helper's step is not the agent's step, but it proves the work goes on.
        if (this.isCurrent(turnId)) {
          this.touch()
          this.typingWork(false)
        }
        return
      }
      switch (event.kind) {
        case 'reasoning':
          this.startTurn(turnId)
          return
        case 'session_stop':
          if (event.sessionEnd === true) this.endSession()
          else this.stopTurn(turnId)
          return
        case 'session_start':
          // The session was started again, or compacted in the middle of a turn.
          if (this.typingState === 'on') this.typingPause('quiet')
          return
        case 'tool_start':
          if (!this.isCurrent(turnId) || this.endedTools.has(event.toolUseId)) return
          this.adoptTurn(turnId)
          this.startTool(event)
          break
        case 'tool_end':
          if (!this.isCurrent(turnId)) return
          this.adoptTurn(turnId)
          const ended = this.running.get(event.toolUseId)
          if (ended !== undefined && this.settings?.topics.length) {
            const now = this.now()
            // Start order separates tools even when their timestamps are equal.
            for (const [id, tool] of this.running) {
              if (tool === ended) break
              if (now - tool.atMs <= STALE_TOPIC_TOOL_MS) continue
              this.running.delete(id)
              remember(this.endedTools, id)
            }
          }
          this.running.delete(event.toolUseId)
          if (ended !== undefined && this.running.size === 0) this.betweenTopic = ended.topic
          remember(this.endedTools, event.toolUseId)
          this.between = 'thinking'
          break
      }
      this.touch()
      this.typingWork(event.kind === 'tool_start')
      this.kick()
    })
  }

  /** Text the model shows (the MessageDisplay hook): it is writing. The text itself is not read. */
  handleDisplayText(chatId: string, chunk: { subagent?: boolean; turnId?: string; sessionId?: string }): void {
    this.guard('text', () => {
      if (!this.owns(chatId) || this.stopped || chunk.subagent === true) return
      if (!this.inSession(chunk.sessionId, false) || !this.isCurrent(chunk.turnId)) return
      this.adoptTurn(chunk.turnId)
      this.between = 'writing'
      this.touch()
      this.typingWork(false)
      this.kick()
    })
  }

  /**
   * Boot, once Telegram said which bot this is: delete what an earlier process
   * of the same bot left on screen, also when the feature is off now. A token of
   * another bot than the configured one sends nothing: the start fails on it.
   */
  recover(botId: number): void {
    this.guard('recover', () => {
      if (botId !== this.botId) return
      for (const r of this.readRecords()) {
        if (r.bot_id === botId) this.track(this.remove(r))
      }
    })
  }

  /** Shutdown: remove the line. Resolves when it is gone, or after a short deadline. */
  async stop(): Promise<void> {
    this.stopped = true
    this.guard('stop', () => {
      this.typingPause('off')
      this.takeOff(() => true)
    })
    if (this.tasks.size === 0) return
    let timer: NodeJS.Timeout | undefined
    const deadline = new Promise<void>((resolve) => {
      timer = this.setTimer(resolve, STOP_DEADLINE_MS)
    })
    await Promise.race([this.settled(), deadline])
    if (timer !== undefined) this.clearTimer(timer)
  }

  // ───── the session ─────

  // May an event of this session be heard? One that opens a session (`opens`)
  // makes it the current one; any other is heard only from the current one.
  private inSession(id: string | undefined, opens: boolean): boolean {
    if (id === undefined) return true
    if (this.session?.id === id) {
      if (opens) this.session.over = false
      return !this.session.over
    }
    if (this.session !== null && !opens) return false
    // Replaced without a SessionEnd: its turn is over. A question no turn took
    // yet may still reach the new session.
    if (this.session !== null && !this.session.over) {
      this.endTurn()
      this.takeOff((q) => q.turn !== null)
      this.typingPause(this.open.length > 0 ? 'quiet' : 'off')
    }
    this.session = { id, over: false }
    return true
  }

  private endSession(): void {
    if (this.session !== null) this.session.over = true
    this.endTurn()
    this.takeOff(() => true)
    this.typingPause('off')
  }

  // ───── questions and turns ─────

  private takeOff(gone: (q: Question) => boolean): void {
    this.open = this.open.filter((q) => !gone(q))
    const lostManualTopic = this.manualTopic !== undefined && !this.open.some((q) => q.turn === this.turn)
    if (lostManualTopic) this.manualTopic = undefined
    if (this.open.length === 0) this.closeLine()
    else if (lostManualTopic) this.kick()
  }

  private startTurn(id: string | undefined): void {
    if (id !== undefined && this.doneTurns.has(id)) return
    const before = this.turn
    if (before === null || id === undefined || before.id !== id) {
      this.endTurn()
      this.turn = { id }
    }
    for (const q of this.open) {
      if (q.taken) continue
      q.turn = this.turn
      q.taken = true
    }
    // What the turn before took and never answered.
    this.takeOff((q) => q.turn !== this.turn)
    if (this.open.length > 0) this.typingOn()
    else this.typingPause('off')
    this.running.clear()
    this.between = 'thinking'
    this.betweenTopic = undefined
    this.touch()
    this.kick()
  }

  // A hook of a turn whose prompt hook did not come (yet): the turn runs, and it
  // most likely took what waited.
  private adoptTurn(id: string | undefined): void {
    if (id === undefined || this.turn !== null || this.doneTurns.has(id)) return
    this.turn = { id }
    for (const q of this.open) {
      if (!q.taken) q.turn = this.turn
    }
  }

  private stopTurn(id: string | undefined): void {
    this.adoptTurn(id)
    if (id !== undefined) remember(this.doneTurns, id)
    const turn = this.turn
    // The late Stop of an earlier turn says nothing about the running one.
    if (turn === null) {
      this.endTurn()
      this.kick()
      return
    }
    if (id !== undefined && turn.id !== undefined && turn.id !== id) return
    this.endTurn()
    // A question that came during the turn and got no answer waits for its own.
    this.takeOff((q) => q.turn === turn)
    if (this.open.length === 0) this.typingPause('off')
    else this.kick()
  }

  private endTurn(): void {
    this.manualTopic = undefined
    this.betweenTopic = undefined
    this.running.clear()
    this.topicChanges = 0
    this.between = 'thinking'
    if (this.line !== null) this.line.choice = { topic: undefined, since: this.now() }
    if (this.turn === null) return
    if (this.turn.id !== undefined) remember(this.doneTurns, this.turn.id)
    this.lastTurn = this.turn
    this.turn = null
  }

  // Does an event speak about the work the line stands for? An id we have not
  // seen while another turn runs is a stranger's: it neither moves nor ends it.
  private isCurrent(id: string | undefined): boolean {
    if (id === undefined) return true
    if (this.doneTurns.has(id)) return false
    return this.turn === null || this.turn.id === undefined || this.turn.id === id
  }

  // The questions a Stop hook of this turn may answer: those the turn took. One
  // that came while it ran waits for a turn of its own.
  private questionsOf(id: string | undefined): Question[] {
    const known = [this.turn, this.lastTurn].filter((t): t is Turn => t !== null)
    if (id === undefined && known.length === 0) return this.open
    const turn = id === undefined ? known[0] : known.find((t) => t.id === id)
    return turn === undefined ? [] : this.open.filter((q) => q.turn === turn)
  }

  private startTool(event: ToolStartEvent): void {
    if (this.running.has(event.toolUseId)) return
    const now = this.now()
    const topics = this.settings?.topics ?? []
    if (topics.length === 0) {
      for (const [other, tool] of this.running) {
        if (now - tool.atMs >= STALE_RUNNING_MS) this.running.delete(other)
      }
    }
    this.between = 'thinking'
    const topic = matchPhraseTopic(topics, event)
    if (topic !== undefined && this.manualTopic !== topic) this.manualTopic = undefined
    this.running.set(event.toolUseId, { state: phraseStateForTool(event.toolName), topic, atMs: now })
  }

  // ───── «печатает…» ─────

  private typingOn(): void {
    if (this.typing === null || this.stopped || this.progress?.visible() === false) return
    this.typingState = 'on'
    this.typing.start(this.chatId)
    this.typing.renew(this.chatId)
  }

  private typingPause(state: Exclude<TypingState, 'on'>): void {
    this.typingState = state
    this.typing?.stop(this.chatId)
  }

  // A sign of life of the running turn. After an answer only a new tool call
  // proves that the work goes on: the answer's own events come after it.
  private typingWork(toolStart: boolean): void {
    if (this.typingState === 'off' || (this.typingState === 'answered' && !toolStart)) return
    this.typingOn()
  }

  // Nothing is asked any more; the turn itself may still be running.
  private typingAnswered(): void {
    if (this.typingState === 'off' || this.open.length > 0) return
    this.typingPause(this.turn !== null ? 'answered' : 'off')
  }

  // ───── the line ─────

  private openLine(): void {
    this.running.clear()
    this.between = 'thinking'
    this.betweenTopic = undefined
    this.line = this.newLine()
    this.kick()
  }

  private newLine(): Line {
    return {
      choice: { topic: undefined, since: this.now() }, stickerTried: false, retiring: false,
      shownWithIcon: false, dead: false, failures: 0, notBeforeMs: 0, looping: false, wake: null,
    }
  }

  private closeLine(): void {
    const line = this.line
    if (line === null) return
    this.line = null
    this.stopTtl()
    if (this.progress !== undefined) {
      this.progress.closed()
      return
    }
    line.wake?.()
    // A send still in flight has no id yet: whoever sends removes it when it lands.
    if (line.messageId !== undefined) this.track(this.remove(this.recordOf(line.messageId)))
    this.dropSticker(line)
    this.discardReplacement(line)
  }

  private dropSticker(pair: Pair): void {
    if (pair.sticker === undefined) return
    this.track(this.remove(this.recordOf(pair.sticker.id)))
    delete pair.sticker
  }

  private touch(): void {
    this.stopTtl()
    const settings = this.settings
    if (this.line === null || settings === undefined) return
    this.ttlTimer = this.setTimer(() => {
      this.ttlTimer = null
      this.guard('ttl', () => this.takeOff(() => true))
    }, settings.ttl_ms)
  }

  private stopTtl(): void {
    if (this.ttlTimer === null) return
    this.clearTimer(this.ttlTimer)
    this.ttlTimer = null
  }

  private view(topic: LivePhraseTopic | undefined): View {
    const state = [...this.running.values()].at(-1)?.state ?? this.between
    const custom = this.settings?.states[state]
    const phrase = topic?.phrase ?? custom?.phrase ?? DEFAULTS[state].phrase
    const emojiId = topic === undefined ? custom?.custom_emoji_id : topic.icon
    if (emojiId === undefined || this.iconsOff) return { key: phrase, text: phrase }
    const icon = topic === undefined
      ? custom?.fallback ?? DEFAULTS[state].fallback
      : topic.fallback ?? DEFAULTS.thinking.fallback
    return {
      key: `${emojiId} ${icon} ${phrase}`,
      text: `${icon} ${phrase}`,
      entities: [{ type: 'custom_emoji', offset: 0, length: icon.length, custom_emoji_id: emojiId }],
    }
  }

  // ───── the loop of a line: one send or edit at a time ─────

  private currentTopic(): LivePhraseTopic | undefined {
    const running = [...this.running.values()].at(-1)
    return this.manualTopic ?? (running === undefined ? this.betweenTopic : running.topic)
  }

  private kick(): void {
    const topic = this.currentTopic()
    if (this.progress !== undefined) {
      if (topic !== this.progressChoice.topic) this.progressChoice = { topic, since: this.now() }
      this.progress.changed()
      return
    }
    const line = this.line
    if (line === null) return
    if (topic !== line.choice.topic) line.choice = { topic, since: this.now() }
    if (line.looping) line.wake?.()
    else this.track(this.loop(line))
  }

  private async loop(line: Line): Promise<void> {
    line.looping = true
    try {
      // The check, and the call right after it, run in one go: nothing can
      // close the line in between.
      while (this.line === line && !line.dead) {
        const view = this.view(line.choice.topic)
        const asset = this.stickerFor(line.choice.topic)
        const now = this.now()
        const paused = Math.max(0, this.pausedUntilMs - now, line.notBeforeMs - now)
        const replacement = line.replacement
        if (replacement !== undefined) {
          if (!this.replacementCurrent(line, replacement)) this.discardReplacement(line)
          else if (paused > 0) await this.pause(paused, line)
          else await this.sendReplacement(line, replacement, view)
          continue
        }
        const changeWait = Math.max(paused, this.replacementWait(line, asset, now))
        // An ordinary emoji left where Telegram dropped the icon goes at once.
        const atOnce = line.messageId === undefined || (line.shownWithIcon && this.iconsOff)
        const textWait = line.shown === view.key
          ? Number.POSITIVE_INFINITY
          : Math.max(paused, atOnce ? 0 : this.gapWait(now))
        const waitMs = Math.min(changeWait, textWait)
        if (!Number.isFinite(waitMs)) return
        if (waitMs > 0) await this.pause(waitMs, line)
        else if (changeWait === 0) await this.beginReplacement(line, asset)
        else if (asset !== undefined && this.initialStickerDue(line, asset)) {
          line.stickerTried = true
          await this.showSticker(line, asset, () => this.line === line, line)
        } else await this.show(line, view)
      }
    } finally {
      line.looping = false
    }
  }

  private gapWait(now: number): number {
    const gap = this.gapMs(now)
    const last = this.lineCalls.at(-1)
    return last === undefined ? 0 : last + gap - now
  }

  // The gap between two calls, by the calls of the last hour.
  private gapMs(now: number): number {
    this.lineCalls = this.lineCalls.filter((t) => t > now - HOUR_MS)
    const steps = 1 + Math.floor(this.lineCalls.length / EDITS_PER_GAP_STEP)
    return steps * (this.settings?.min_edit_interval_ms ?? 0)
  }

  private pause(ms: number, line?: Line): Promise<void> {
    return new Promise<void>((resolve) => {
      const done = (): void => {
        this.clearTimer(timer)
        if (line !== undefined) line.wake = null
        resolve()
      }
      const timer = this.setTimer(done, ms)
      if (line !== undefined) line.wake = done
    })
  }

  // ───── the sticker of a line ─────

  private loadSticker(path: string | undefined): void {
    if (path === undefined || this.stickers.has(path)) return
    const file = readStickerFile(path)
    if ('problem' in file) {
      this.stickers.set(path, undefined)
      this.log.warn('live phrase sticker is not used', { reason: file.problem })
    } else {
      this.stickers.set(path, { file, failed: false, uploading: false })
    }
  }

  private stickerFor(topic: LivePhraseTopic | undefined): StickerAsset | undefined {
    if (!this.iconsOff || this.api.sendSticker === undefined) return undefined
    const custom = this.stickers.get(topic?.sticker ?? '')
    if (custom !== undefined && !custom.failed) return custom
    const standard = this.stickers.get(this.settings?.sticker ?? '')
    return standard?.failed === false ? standard : undefined
  }

  private initialStickerDue(line: Line, asset: StickerAsset): boolean {
    // First sends skip the edit gap, their stickers do not.
    return line.messageId === undefined && !line.stickerTried && !asset.uploading
      && this.now() - this.stickerTriedAtMs >= this.gapMs(this.now())
  }

  private replacementWait(line: Line, asset: StickerAsset | undefined, now: number): number {
    if (line.messageId === undefined || asset === line.sticker?.asset || asset?.uploading === true
      || line.retiring || line.skippedChoice === line.choice || this.topicChanges >= MAX_TOPIC_CHANGES
      // An icon stripped from the first line still leaves that line text-only
      // until an actual topic requests a sticker.
      || (line.choice.topic === undefined && line.sticker === undefined)) return Number.POSITIVE_INFINITY
    return Math.max(
      line.choice.since + (this.settings?.topic_hold_ms ?? 0) - now,
      this.lastTopicChangeMs + (this.settings?.topic_min_gap_ms ?? 0) - now,
    )
  }

  private replacementCurrent(line: Line, replacement: Replacement): boolean {
    return this.line === line && line.choice === replacement.choice
      && replacement.questionRevision === this.questionRevision
  }

  private async beginReplacement(line: Line, asset: StickerAsset | undefined): Promise<void> {
    const replacement: Replacement = { choice: line.choice, questionRevision: this.questionRevision }
    line.replacement = replacement
    if (asset === undefined) return
    const retry = await this.showSticker(line, asset, () => this.replacementCurrent(line, replacement), replacement)
    if (replacement.sticker !== undefined) return
    delete line.replacement
    if (!retry && !asset.failed && this.replacementCurrent(line, replacement)) line.skippedChoice = replacement.choice
  }

  private discardReplacement(line: Line, messageId?: number): void {
    const replacement = line.replacement
    delete line.replacement
    this.retirePair(line, messageId, replacement?.sticker?.id)
  }

  private retirePair(
    line: Line,
    messageId?: number,
    stickerId?: number,
    onRetired = (): void => { if (this.line === line) this.kick() },
  ): void {
    const deletes = [messageId, stickerId].flatMap((id) =>
      id === undefined ? [] : [this.remove(this.recordOf(id))],
    )
    if (deletes.length === 0) return
    line.retiring = true
    this.track(Promise.all(deletes).then(() => {
      line.retiring = false
      onRetired()
    }))
  }

  private async sendReplacement(line: Line, replacement: Replacement, view: View): Promise<void> {
    const startedAt = this.now()
    this.lineCalls.push(startedAt)
    let id: number
    try {
      id = await this.sendPhrase(view, { background: true, progress: true, once: true })
    } catch (err) {
      if (this.callPostponed(line, startedAt, err)) return
      line.skippedChoice = replacement.choice
      this.discardReplacement(line)
      this.warn('live phrase replacement send failed; the previous phrase stays', err)
      return
    }

    if (!this.replacementCurrent(line, replacement)) {
      this.discardReplacement(line, id)
      return
    }

    const oldMessageId = line.messageId
    const oldStickerId = line.sticker?.id
    delete line.replacement
    line.messageId = id
    if (replacement.sticker !== undefined) line.sticker = replacement.sticker
    else delete line.sticker
    this.markShown(line, view)
    this.noteTopicChange()
    this.retirePair(line, oldMessageId, oldStickerId)
  }

  private noteTopicChange(): void {
    this.topicChanges += 1
    this.lastTopicChangeMs = this.now()
  }

  // A slow sticker may arrive after its deadline. Record it before removing
  // it so a restart can still finish the cleanup.
  private async showSticker(
    line: Line, asset: StickerAsset, current: () => boolean, target: Pair,
  ): Promise<boolean> {
    let overdue = false
    const send = this.sendSticker(line, asset, () => !overdue && current(), target)
    this.track(send.then(() => {}))
    let timer: NodeJS.Timeout | undefined
    const deadline = new Promise<false>((resolve) => {
      timer = this.setTimer(() => {
        overdue = true
        resolve(false)
      }, STICKER_WAIT_MS)
    })
    try {
      return await Promise.race([send, deadline])
    } finally {
      if (timer !== undefined) this.clearTimer(timer)
    }
  }

  private async sendSticker(
    line: Line, asset: StickerAsset, current: () => boolean, target: Pair,
  ): Promise<boolean> {
    if (this.api.sendSticker === undefined) return false
    const fileId = asset.fileId
    const startedAt = this.now()
    this.stickerTriedAtMs = startedAt
    this.lineCalls.push(startedAt)
    if (fileId === undefined) asset.uploading = true
    try {
      const sent = await this.api.sendSticker(this.chatId, fileId !== undefined ? { fileId } : asset.file, {
        background: true,
        progress: true,
        disable_notification: true,
      })
      const record = this.recordOf(sent.message_id)
      this.updateRecords((all) => [...all, record])
      if (sent.file_id === undefined) {
        this.stickerFailed(asset, 'Telegram did not take the file as a sticker')
        this.track(this.remove(record))
      } else {
        asset.fileId = sent.file_id
        if (current()) target.sticker = { id: sent.message_id, asset }
        else this.track(this.remove(record))
      }
    } catch (err) {
      // An initial sticker may yield to a reply and let the phrase make its
      // own attempt. A replacement keeps the old pair and retries later.
      if (isProgressBusyError(err) && target === line) {
        this.uncountCall(startedAt)
        return false
      }
      if (this.callPostponed(line, startedAt, err)) return true
      // Network exception text can carry a path or address.
      const e = err as { description?: unknown; code?: unknown; error?: { code?: unknown }; name?: unknown } | null
      this.stickerFailed(asset, String(e?.description ?? e?.error?.code ?? e?.code ?? e?.name ?? 'unknown error'))
    } finally {
      if (fileId === undefined) {
        asset.uploading = false
        // The current choice may have been waiting for this upload to finish.
        if (!current()) this.kick()
      }
    }
    return false
  }

  private stickerFailed(asset: StickerAsset, reason: string): void {
    asset.failed = true
    this.log.warn('live phrase sticker failed, not used until the next start', { reason })
  }

  private uncountCall(startedAt: number): void {
    const at = this.lineCalls.lastIndexOf(startedAt)
    if (at >= 0) this.lineCalls.splice(at, 1)
  }

  private callPostponed(line: Line, startedAt: number, err: unknown): boolean {
    if (isProgressBusyError(err) || isFloodGateError(err)) this.uncountCall(startedAt)
    if (isProgressBusyError(err)) {
      line.notBeforeMs = this.now() + pauseMs(err.parameters.retry_after)
      return true
    }
    const cls = classifyEditError(err)
    if (cls.kind !== 'flood') return false
    this.noteFlood(cls.retryAfterSec)
    return true
  }

  private async sendPhrase(view: View, opts: Parameters<LivePhraseApi['sendMessage']>[2]): Promise<number> {
    const sent = await this.api.sendMessage(this.chatId, view.text, {
      ...opts,
      disable_notification: true,
      skipOutboundStamp: true,
    })
    this.updateRecords((all) => [...all, this.recordOf(sent.message_id)])
    return sent.message_id
  }

  private async show(line: Line, view: View): Promise<void> {
    let iconKept: boolean | undefined
    const opts = {
      background: true,
      progress: true,
      once: true,
      ...(view.entities !== undefined
        ? {
            entities: view.entities,
            onDelivered: (sent: { customEmoji: boolean }): void => {
              iconKept = sent.customEmoji
            },
          }
        : {}),
    }
    const startedAt = this.now()
    this.lineCalls.push(startedAt)
    try {
      if (line.messageId === undefined) {
        line.messageId = await this.sendPhrase(view, opts)
        // Closed while the send was in flight.
        if (this.line !== line) this.track(this.remove(this.recordOf(line.messageId)))
      } else {
        await this.api.editMessageText(this.chatId, line.messageId, view.text, opts)
      }
    } catch (err) {
      this.onShowFailed(line, view, startedAt, err)
      return
    }
    this.markShown(line, view)
    if (iconKept === false) this.dropIcons('Telegram accepted the message without the icon')
  }

  private onShowFailed(line: Line, view: View, startedAt: number, err: unknown): void {
    if (this.callPostponed(line, startedAt, err)) return
    const cls = classifyEditError(err)
    if (cls.kind === 'benign') {
      this.markShown(line, view)
      return
    }
    // An edit that lost the race with the delete of its line.
    if (this.line !== line && line.messageId !== undefined) return
    const code = (err as { error_code?: unknown } | null)?.error_code
    if (view.entities !== undefined && code === 400 && cls.kind !== 'message_gone') {
      this.dropIcons('Telegram refused the icon')
      return
    }
    line.failures += 1
    line.notBeforeMs = this.now() + EDIT_RETRY_MS
    if (line.messageId === undefined) {
      // No phrase under it now, so no sticker either, also if the send is retried.
      this.dropSticker(line)
      // Only a send that provably never left may be made again: any other one
      // may stand in the chat, and a second would leave two lines.
      const refused = typeof code === 'number' && code >= 400 && code < 500
      const lost = !refused
      const neverLeft = lost && classifySendError(err, 0).kind === 'pre_send'
      line.dead = !neverLeft || line.failures >= MAX_LINE_FAILURES
      if (lost && !neverLeft) {
        this.warn('live phrase: Telegram did not confirm the line; if it is in the chat, only a person can delete it', err)
        return
      }
    } else {
      // The owner deleted the line: it is not brought back for this question.
      line.dead = cls.kind === 'message_gone' || cls.kind === 'forbidden' || line.failures >= MAX_LINE_FAILURES
      if (cls.kind === 'message_gone') {
        this.forget(this.recordOf(line.messageId))
        this.dropSticker(line)
      }
    }
    this.warn('live phrase call failed (ignored)', err)
  }

  private markShown(line: Line, view: View): void {
    line.shown = view.key
    line.shownWithIcon = view.entities !== undefined
    line.failures = 0
  }

  private dropIcons(why: string): void {
    if (this.iconsOff) return
    this.iconsOff = true
    this.log.info('live phrase goes on without icons until the next start', { reason: why })
  }

  private noteFlood(retryAfterSec: number | undefined): void {
    const ms = retryAfterSec !== undefined ? pauseMs(retryAfterSec) : DEFAULT_FLOOD_PAUSE_MS
    this.pausedUntilMs = Math.max(this.pausedUntilMs, this.now() + ms)
  }

  // ───── deletes ─────

  // Ends only when the message is certainly not there any more, or can never
  // be deleted (Telegram refuses after 48 hours).
  private async remove(record: ScreenRecord): Promise<void> {
    let failures = 0
    for (;;) {
      const waitMs = this.pausedUntilMs - this.now()
      if (waitMs > 0) {
        await this.pause(waitMs)
        continue
      }
      try {
        await this.api.deleteMessage(record.chat_id, record.message_id, {
          background: true,
          progress: true,
          ignoreBudget: true,
        })
        break
      } catch (err) {
        const cls = classifyEditError(err)
        if (cls.kind === 'message_gone') break
        if (cls.kind === 'flood') {
          this.noteFlood(cls.retryAfterSec)
          continue
        }
        if (failures === 0) this.warn('live phrase delete failed, trying on', err)
        if (/message can(?:'|’|no)t be deleted/i.test(err instanceof Error ? err.message : '')) break
        await this.pause(Math.min(MAX_DELETE_PAUSE_MS, DELETE_RETRY_MS * 2 ** failures))
        failures += 1
      }
    }
    this.forget(record)
  }

  // ───── background work ─────

  private track(work: Promise<void>): void {
    const task = work
      .catch((err: unknown) => this.warn('live phrase work failed (ignored)', err))
      .finally(() => this.tasks.delete(task))
    this.tasks.add(task)
  }

  private async settled(): Promise<void> {
    while (this.tasks.size > 0) await Promise.all([...this.tasks])
  }

  // ───── ids of messages on screen ─────

  private recordOf(messageId: number): ScreenRecord {
    return { bot_id: this.botId, chat_id: this.chatId, message_id: messageId }
  }

  private forget(record: ScreenRecord): void {
    this.updateRecords((all) =>
      all.filter((r) => r.bot_id !== record.bot_id || r.chat_id !== record.chat_id || r.message_id !== record.message_id))
  }

  private readRecords(): ScreenRecord[] {
    if (this.stateFile === undefined) return []
    let text: string
    try {
      text = readFileSync(this.stateFile, 'utf8')
    } catch {
      return [] // no file: nothing was left behind
    }
    try {
      const { messages } = z.object({ messages: z.array(z.unknown()) }).parse(JSON.parse(text))
      return messages.flatMap((m) => {
        const record = RecordSchema.safeParse(m)
        return record.success ? [record.data] : []
      })
    } catch {
      this.log.warn('live phrase state file is broken and is not used')
      return []
    }
  }

  // Read, change, write in one go: the file may hold lines of another bot. What
  // is left unsaid here costs the next process one more delete.
  private updateRecords(change: (all: ScreenRecord[]) => ScreenRecord[]): void {
    if (this.stateFile === undefined) return
    try {
      if (!this.holdsBot()) return
      const messages = change(this.readRecords())
      if (messages.length === 0) {
        rmSync(this.stateFile, { force: true })
        return
      }
      mkdirSync(dirname(this.stateFile), { recursive: true, mode: 0o700 })
      const tmp = `${this.stateFile}.${process.pid}.tmp`
      writeFileSync(tmp, JSON.stringify({ version: 2, messages }), { mode: 0o600 })
      renameSync(tmp, this.stateFile)
    } catch (err) {
      // The code only: the message of a file error carries the path.
      this.log.warn('live phrase state file write failed (ignored)', {
        code: (err as NodeJS.ErrnoException | null)?.code ?? 'unknown',
      })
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
    this.log.warn(message, { chat_id: this.chatId, error: err instanceof Error ? err.message : String(err) })
  }
}

function pauseMs(seconds: number): number {
  return Math.max(1000, Math.ceil(seconds * 1000))
}

// Add to a bounded set, dropping the oldest entry.
function remember(set: Set<string>, id: string): void {
  set.add(id)
  if (set.size <= REMEMBERED_IDS) return
  const oldest = set.values().next()
  if (oldest.done !== true) set.delete(oldest.value)
}
