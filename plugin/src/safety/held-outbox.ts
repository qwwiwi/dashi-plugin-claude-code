// Replies that wait for the end of a flood ban (issue #123).
//
// Telegram answers a serious flood with a retry_after of hours. A reply made
// meanwhile used to be tried once and lost: its dead letter keeps a hash, not
// the text. Now a send marked `keepOnFlood` is written here and goes out after
// the ban, in order, also after a restart.
//
//   * One file per message, 0600 in a 0700 folder, never rewritten; the text is
//     masked before it is written. An attachment is copied next to it: the
//     original may be changed or gone when the ban ends.
//   * What changes is in the NAME: `<ms>-<seq>.<n>.json`, where n counts the
//     sends that began and are not proven to have failed. It is raised before
//     the call and lowered after a proven failure. A rename is atomic and needs
//     no space, so there is one record of a message at any moment and a full
//     disk cannot strand it.
//   * n > 0: the message may be on the screen already (the process was killed
//     or the answer to the call was lost). It is sent once more with a mark,
//     because nobody is there any more to decide; n = 2 is given up. A text so
//     long that the mark would exceed Telegram's limit is repeated without it:
//     better whole than cut.
//   * Nothing of a chat is sent before its ban has ended (flood-bans.ts), and a
//     new reply queues behind the ones that wait.
//   * A message goes out only from the bot it was written for and to a chat
//     that the route which accepted it may write to at that moment. Otherwise it
//     stays on disk unsent until a start at which both are true; each process
//     that refuses the chat writes one dead letter about it.
//   * Given up: a dead letter, and the file stays as `.dead` with its text.
//     Whatever cannot be sent is removed after KEEP_UNSENT_MS, at a start and
//     once a day, but never a record that the disk did not let us read.
//   * The queue is limited. When it is full or the disk fails, `hold` returns
//     null and the send fails loudly, as it does without the queue.

import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import { basename, join } from 'node:path'

import { z } from 'zod'

import type { AnswerRoute } from '../channel/tools.js'
import { TELEGRAM_MAX_MESSAGE } from '../format/chunk.js'
import { htmlChunkToPlain } from '../format/guest-layout.js'
import type { Logger } from '../log.js'
import { writeFileAtomic } from '../state/store.js'
import type { FloodBans } from './flood-bans.js'
import { classifySendError, type OutboundErrorClass } from './reliable-telegram-api.js'

const MAX_ITEMS = 500
const MAX_FILE_BYTES = 200 * 1024 * 1024
// Telegram counts whole seconds; do not come a moment too early.
const MARGIN_MS = 1000
// The wait after a network or disk failure.
const RETRY_MS = 30_000
const MAX_SENDS = 2
const DAY_MS = 24 * 60 * 60 * 1000
const KEEP_UNSENT_MS = 30 * DAY_MS
// The longest delay setTimeout takes; a longer one would fire at once.
const MAX_TIMER_MS = 2 ** 31 - 1
const REPEAT_MARK = 'Возможный повтор:\n'
const CAPTION_MAX = 1024

const RecordSchema = z.object({
  version: z.literal(1),
  botId: z.string(),
  kind: z.enum(['message', 'document', 'photo']),
  /** Who accepted it: the gate of this route is asked again before the send. */
  route: z.enum(['reply', 'fallback', 'outbox']),
  chatId: z.string().min(1),
  /** Body of a message, caption of a file. */
  text: z.string(),
  /** Name of the copied attachment inside the folder of this record. */
  fileName: z.string().min(1).refine((n) => basename(n) === n && n !== '..' && n !== '.').optional(),
  parseMode: z.enum(['HTML', 'MarkdownV2']).optional(),
  replyTo: z.number().int().optional(),
  silent: z.boolean().optional(),
})
type HeldRecord = z.infer<typeof RecordSchema>

/** What `hold` takes: a send as its caller made it. */
export type HeldItem = Pick<
  HeldRecord,
  'kind' | 'route' | 'chatId' | 'text' | 'parseMode' | 'replyTo' | 'silent'
> & { filePath?: string }

export interface HeldOutboxOptions {
  dir: string
  log: Logger
  /** Masks secrets in everything that is written to disk. */
  redact: (text: string) => string
  botId: string
  bans: FloodBans
  /** May this route write to the chat now? */
  isAllowed: (chatId: string, route: AnswerRoute) => boolean
  maxItems?: number
  maxFileBytes?: number
  now?: () => number
  setTimer?: (cb: () => void, ms: number) => NodeJS.Timeout
  clearTimer?: (handle: NodeJS.Timeout) => void
}

export interface HeldOutboxSender {
  deliver(item: HeldItem): Promise<void>
  /** Not delivered, and not tried again by this process: a dead letter. */
  giveUp(item: HeldItem, err: unknown, errorClass: OutboundErrorClass): void
}

interface Entry {
  id: string
  /** Its file right now. */
  file: string
  /** Sends that may have been delivered. */
  sends: number
  record: HeldRecord
  fileBytes: number
}

interface ChatQueue {
  entries: Entry[]
  /** A pause after a failure that is no ban. */
  pausedUntil: number
  timer: NodeJS.Timeout | null
  running: boolean
}

export class HeldOutbox {
  private readonly o: Required<HeldOutboxOptions>
  private readonly chats = new Map<string, ChatQueue>()
  private readonly inFlight = new Set<Promise<void>>()
  private sender: HeldOutboxSender | null = null
  private stopped = false
  private sweepTimer: NodeJS.Timeout | null = null
  private seq = 0
  private lastMs = 0

  constructor(opts: HeldOutboxOptions) {
    this.o = {
      maxItems: MAX_ITEMS,
      maxFileBytes: MAX_FILE_BYTES,
      now: () => Date.now(),
      setTimer: (cb, ms) => setTimeout(cb, ms),
      clearTimer: (h) => clearTimeout(h),
      ...opts,
    }
  }

  /** Read what an earlier process left and begin to send. */
  start(sender: HeldOutboxSender): void {
    this.sender = sender
    this.scan(true)
    for (const chatId of this.chats.keys()) this.arm(chatId)
    this.armSweep()
  }

  private armSweep(): void {
    this.sweepTimer = this.o.setTimer(() => {
      this.scan(false)
      this.armSweep()
    }, DAY_MS)
    // Not a reason to keep the process alive.
    this.sweepTimer.unref?.()
  }

  /** No more sends; resolves when the one in flight is settled. */
  async stop(): Promise<void> {
    this.stopped = true
    if (this.sweepTimer !== null) this.o.clearTimer(this.sweepTimer)
    this.sweepTimer = null
    for (const q of this.chats.values()) {
      if (q.timer !== null) this.o.clearTimer(q.timer)
      q.timer = null
    }
    await Promise.allSettled(this.inFlight)
  }

  has(chatId: string): boolean {
    return this.chats.has(chatId)
  }

  /**
   * Keep a message. Returns the seconds until the queue of the chat may move,
   * or null when the message could not be kept.
   */
  hold(item: HeldItem): number | null {
    const { now, log } = this.o
    this.lastMs = Math.max(this.lastMs, now())
    const id = `${String(this.lastMs).padStart(15, '0')}-${String(this.seq++).padStart(6, '0')}`
    const file = `${id}.0.json`
    try {
      const all = [...this.chats.values()].flatMap((q) => q.entries)
      if (all.length >= this.o.maxItems) throw new Error('the queue is full')
      mkdirSync(this.o.dir, { recursive: true, mode: 0o700 })
      const { filePath, ...rest } = item
      let fileBytes = 0
      let fileName: string | undefined
      if (filePath !== undefined) {
        fileBytes = statSync(filePath).size
        if (all.reduce((sum, e) => sum + e.fileBytes, fileBytes) > this.o.maxFileBytes) {
          throw new Error('no room for the attachment')
        }
        fileName = basename(filePath)
        mkdirSync(this.path(id), { mode: 0o700 })
        copyFileSync(filePath, join(this.path(id), fileName))
        chmodSync(join(this.path(id), fileName), 0o600)
      }
      const record: HeldRecord = {
        ...rest,
        version: 1,
        botId: this.o.botId,
        text: this.o.redact(item.text),
        ...(fileName !== undefined ? { fileName } : {}),
      }
      writeFileAtomic(this.path(file), JSON.stringify(record), this.path(`${id}.tmp`))
      this.add({ id, file, sends: 0, record, fileBytes })
    } catch (err) {
      this.remove(id, file)
      log.warn('held outbox: message not kept', { chat_id: item.chatId, error: errorText(err) })
      return null
    }
    const queue = this.chats.get(item.chatId) as ChatQueue
    const waitS = Math.max(1, Math.ceil((this.dueAt(item.chatId, queue) - now()) / 1000))
    log.info('held outbox: message kept until the flood ban ends', {
      chat_id: item.chatId,
      waiting: queue.entries.length,
      wait_s: waitS,
    })
    this.arm(item.chatId)
    return waitS
  }

  private path(name: string): string {
    return join(this.o.dir, name)
  }

  private add(entry: Entry): void {
    const { chatId } = entry.record
    const queue = this.chats.get(chatId) ?? { entries: [], pausedUntil: 0, timer: null, running: false }
    queue.entries.push(entry)
    this.chats.set(chatId, queue)
  }

  /**
   * At a start: queue what an earlier process left. Then, as once a day, remove
   * what is too old and cannot be sent.
   */
  private scan(atStart: boolean): void {
    const { dir, log, now } = this.o
    let names: string[]
    try {
      names = readdirSync(dir).sort()
    } catch (err) {
      // No folder yet: nothing was ever kept.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        log.error('held outbox: the folder cannot be read, kept messages wait for the next start', { error: errorText(err) })
      }
      return
    }
    // Not to be removed: queued, still sendable, or nobody knows what it holds.
    const kept = new Set([...this.chats.values()].flatMap((q) => q.entries.map((e) => e.id)))
    const old: Array<[id: string, file: string]> = []
    for (const file of names) {
      const m = /^((\d+)-\d+)(?:\.(\d)\.json)?/.exec(file)
      if (m === null) continue
      const id = m[1] as string
      const writtenAt = Number(m[2])
      // A new message sorts after every old one.
      this.lastMs = Math.max(this.lastMs, writtenAt + 1)
      const tooOld = now() - writtenAt > KEEP_UNSENT_MS
      if (kept.has(id) || (!atStart && !tooOld)) continue
      const entry = m[3] !== undefined ? this.read(id, file, Number(m[3]), atStart) : null
      if (entry !== null) {
        if (atStart && entry !== 'unreadable') this.add(entry)
        kept.add(id)
      } else if (tooOld) old.push([id, file])
    }
    for (const [id, file] of old) if (!kept.has(id)) this.remove(id, file)
  }

  /** A record that can be sent, or null. */
  private read(id: string, file: string, sends: number, report: boolean): Entry | 'unreadable' | null {
    const { log } = this.o
    let text: string
    try {
      text = readFileSync(this.path(file), 'utf8')
    } catch (err) {
      // The disk, not the record: the next start tries again.
      log.error('held outbox: a kept message cannot be read, it stays on disk', { file, error: errorText(err) })
      return 'unreadable'
    }
    let record: HeldRecord
    try {
      record = RecordSchema.parse(JSON.parse(text))
    } catch (err) {
      log.error('held outbox: damaged record set aside', { file, error: errorText(err) })
      this.rename(file, `${id}.broken`)
      return null
    }
    if (record.botId !== this.o.botId) {
      log.warn('held outbox: kept message belongs to another bot, it stays on disk', { chat_id: record.chatId })
      return null
    }
    if (!this.o.isAllowed(record.chatId, record.route)) {
      if (report) this.refuse(this.item(id, record))
      return null
    }
    let fileBytes = 0
    try {
      if (record.fileName !== undefined) fileBytes = statSync(join(this.path(id), record.fileName)).size
    } catch {
      // The send itself will find out and report it.
    }
    return { id, file, sends, record, fileBytes }
  }

  /** The chat is closed to the route of this message. Its file stays. */
  private refuse(item: HeldItem): void {
    const reason = `chat ${item.chatId} is not allowed for the route '${item.route}', the message stays on disk`
    this.o.log.warn('held outbox: kept message not sent', { chat_id: item.chatId, reason })
    this.sender?.giveUp(item, new Error(reason), 'refused')
  }

  private item(id: string, record: HeldRecord): HeldItem {
    return {
      kind: record.kind,
      route: record.route,
      chatId: record.chatId,
      text: record.text,
      parseMode: record.parseMode,
      replyTo: record.replyTo,
      silent: record.silent,
      ...(record.fileName !== undefined ? { filePath: join(this.path(id), record.fileName) } : {}),
    }
  }

  // Everything new in a chat counts as `send` for Telegram's limits.
  private dueAt(chatId: string, queue: ChatQueue): number {
    return Math.max(queue.pausedUntil, this.o.bans.untilMs('send', chatId) + MARGIN_MS)
  }

  private arm(chatId: string): void {
    const queue = this.chats.get(chatId)
    if (queue === undefined || queue.running || this.stopped || this.sender === null) return
    const sender = this.sender
    if (queue.timer !== null) this.o.clearTimer(queue.timer)
    const delay = Math.min(MAX_TIMER_MS, Math.max(0, this.dueAt(chatId, queue) - this.o.now()))
    queue.timer = this.o.setTimer(() => {
      queue.timer = null
      const run = this.drain(chatId, queue, sender).catch((err: unknown) => {
        this.o.log.error('held outbox: drain failed', { chat_id: chatId, error: errorText(err) })
      })
      this.inFlight.add(run)
      void run.then(() => this.inFlight.delete(run))
    }, delay)
  }

  private async drain(chatId: string, queue: ChatQueue, sender: HeldOutboxSender): Promise<void> {
    queue.running = true
    try {
      while (!this.stopped && this.dueAt(chatId, queue) <= this.o.now()) {
        const entry = queue.entries[0]
        if (entry === undefined) break
        if (await this.attempt(queue, entry, sender)) queue.entries.shift()
      }
    } catch (err) {
      queue.pausedUntil = this.o.now() + RETRY_MS
      throw err
    } finally {
      queue.running = false
      if (queue.entries.length === 0) this.chats.delete(chatId)
      else this.arm(chatId)
    }
  }

  /** One send. True when the message leaves the queue. */
  private async attempt(queue: ChatQueue, entry: Entry, sender: HeldOutboxSender): Promise<boolean> {
    const { record, id } = entry
    const item = this.item(id, record)
    if (!this.o.isAllowed(record.chatId, record.route)) {
      this.refuse(item)
      return true
    }
    const limit = record.kind === 'message' ? TELEGRAM_MAX_MESSAGE : CAPTION_MAX
    if (entry.sends > 0 && REPEAT_MARK.length + item.text.length <= limit) item.text = REPEAT_MARK + item.text
    const giveUp = (err: unknown, errorClass: OutboundErrorClass): true => {
      sender.giveUp(item, err, errorClass)
      this.rename(entry.file, `${id}.dead`)
      return true
    }
    if (entry.sends >= MAX_SENDS) {
      return giveUp(new Error('sent twice, the outcome of both is unknown'), 'ambiguous')
    }
    // Before the call: after a crash the next process must know that it began.
    if (!this.mark(entry, entry.sends + 1)) {
      // Somebody removed the file: that is a decision, and no reason to wait.
      if (!existsSync(this.path(entry.file))) return giveUp(new Error('its file is gone'), 'refused')
      queue.pausedUntil = this.o.now() + RETRY_MS
      return false
    }
    try {
      await sender.deliver(item)
    } catch (err) {
      const cls = classifySendError(err, 0).kind
      // The other classes prove that nothing was delivered.
      if (cls !== 'ambiguous') this.mark(entry, entry.sends - 1)
      if (cls === 'permanent') {
        if (record.parseMode === undefined && record.replyTo === undefined) return giveUp(err, 'refused')
        // Broken markup or a deleted original: the text still counts, so once
        // more without either.
        if (record.parseMode === 'HTML') record.text = htmlChunkToPlain(record.text)
        delete record.parseMode
        delete record.replyTo
        return false
      }
      // `bans` knows the end of a ban; a 429 without one must not spin.
      queue.pausedUntil = this.o.now() + (cls === 'rate_limited' ? MARGIN_MS : RETRY_MS)
      this.o.log.warn('held outbox: waiting again', {
        chat_id: record.chatId,
        waiting: queue.entries.length,
        error_class: cls,
        wait_s: Math.ceil((this.dueAt(record.chatId, queue) - this.o.now()) / 1000),
      })
      return false
    }
    this.remove(id, entry.file)
    return true
  }

  /** Put the count into the name. Memory keeps a lowered count even if the disk does not. */
  private mark(entry: Entry, sends: number): boolean {
    const file = `${entry.id}.${sends}.json`
    const ok = file === entry.file || this.rename(entry.file, file)
    if (ok) entry.file = file
    if (ok || sends < entry.sends) entry.sends = sends
    return ok
  }

  private rename(from: string, to: string): boolean {
    try {
      renameSync(this.path(from), this.path(to))
      return true
    } catch (err) {
      this.o.log.error('held outbox: rename failed', { file: from, to, error: errorText(err) })
      return false
    }
  }

  private remove(id: string, file: string): void {
    for (const name of [file, `${id}.tmp`, id]) {
      try {
        rmSync(this.path(name), { recursive: true, force: true })
      } catch (err) {
        this.o.log.error('held outbox: not removed', { file: name, error: errorText(err) })
      }
    }
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
