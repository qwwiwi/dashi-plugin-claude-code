// Replies that wait for the end of a flood ban (issue #123).
//
// Telegram answers a serious flood with a retry_after of hours. A reply made
// meanwhile used to be tried once and lost: its dead letter keeps a hash, not
// the text. Now a send marked `keepOnFlood` is written here and goes out after
// the ban, in order, also after a restart.
//
//   * One file per message, `<ms>-<seq>.json`, 0600 in a 0700 folder; the text
//     is masked before it is written. An attachment is copied next to it: the
//     original may be changed or gone when the ban ends.
//   * Nothing of a chat is sent before the retry_after of its last 429 has
//     passed, and a new reply queues behind the ones that wait.
//   * The file is renamed to `.sending` for the time of the call. Found at start
//     (the process was killed), or when the answer to the call was lost, the
//     message may be on the screen already: it is sent once more with a mark,
//     because nobody is there any more to decide.
//   * The queue is limited. When it is full or the disk fails, `hold` returns
//     null and the send fails loudly, as it does without the queue.

import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, join } from 'node:path'

import { z } from 'zod'

import { htmlChunkToPlain } from '../format/guest-layout.js'
import type { Logger } from '../log.js'
import { classifySendError, extractRetryAfterSec } from './reliable-telegram-api.js'

const MAX_ITEMS = 500
const MAX_FILE_BYTES = 200 * 1024 * 1024
// Telegram counts whole seconds; do not come a moment too early.
const MARGIN_MS = 1000
// A 429 without retry_after, and the wait after a network failure.
const DEFAULT_WAIT_S = 30
// Same ceiling as the flood gate of the rate-limited layer.
const MAX_WAIT_S = 24 * 60 * 60
const REPEAT_MARK = 'Возможный повтор:\n'

const RecordSchema = z.object({
  version: z.literal(1),
  kind: z.enum(['message', 'document', 'photo']),
  chatId: z.string().min(1),
  /** Body of a message, caption of a file. */
  text: z.string(),
  /** Name of the copied attachment inside the folder of this record. */
  fileName: z.string().min(1).refine((n) => basename(n) === n && n !== '..' && n !== '.').optional(),
  parseMode: z.enum(['HTML', 'MarkdownV2']).optional(),
  replyTo: z.number().int().optional(),
  silent: z.boolean().optional(),
  notBeforeMs: z.number(),
  /** An earlier attempt may have been delivered. */
  repeat: z.boolean().optional(),
})
type HeldRecord = z.infer<typeof RecordSchema>

/** What `hold` takes: a send as its caller made it. */
export type HeldItem = Pick<
  HeldRecord,
  'kind' | 'chatId' | 'text' | 'parseMode' | 'replyTo' | 'silent'
> & { filePath?: string }

export interface HeldOutboxOptions {
  dir: string
  log: Logger
  /** Masks secrets in everything that is written to disk. */
  redact: (text: string) => string
  maxItems?: number
  maxFileBytes?: number
  now?: () => number
  setTimer?: (cb: () => void, ms: number) => NodeJS.Timeout
  clearTimer?: (handle: NodeJS.Timeout) => void
}

export interface HeldOutboxSender {
  deliver(item: HeldItem): Promise<void>
  /** The message is given up for good. */
  giveUp(item: HeldItem, err: unknown): void
}

interface Entry {
  name: string
  record: HeldRecord
  fileBytes: number
}

interface ChatQueue {
  entries: Entry[]
  notBeforeMs: number
  timer: NodeJS.Timeout | null
  running: boolean
}

export class HeldOutbox {
  private readonly o: Required<HeldOutboxOptions>
  private readonly chats = new Map<string, ChatQueue>()
  private readonly inFlight = new Set<Promise<void>>()
  private sender: HeldOutboxSender | null = null
  private stopped = false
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
    this.load()
    for (const chatId of this.chats.keys()) this.arm(chatId)
  }

  /** No more sends; resolves when the one in flight is settled. */
  async stop(): Promise<void> {
    this.stopped = true
    for (const q of this.chats.values()) {
      if (q.timer !== null) this.o.clearTimer(q.timer)
      q.timer = null
    }
    await Promise.allSettled(this.inFlight)
  }

  /** A kept message is on its way right now. */
  get sending(): boolean {
    return this.inFlight.size > 0
  }

  has(chatId: string): boolean {
    return this.chats.has(chatId)
  }

  /**
   * Keep a message. `retryAfterS` comes from its own 429; absent when it only
   * queues behind others. Returns the seconds until the queue of the chat may
   * move, or null when the message could not be kept.
   */
  hold(item: HeldItem, retryAfterS?: number): number | null {
    const { now, log } = this.o
    const queue = this.chats.get(item.chatId)
    const until = retryAfterS !== undefined ? now() + waitMs(retryAfterS) : now()
    const notBeforeMs = Math.max(queue?.notBeforeMs ?? 0, until)
    this.lastMs = Math.max(this.lastMs, now())
    const name = `${String(this.lastMs).padStart(15, '0')}-${String(this.seq++).padStart(6, '0')}`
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
        mkdirSync(this.path(name), { mode: 0o700 })
        copyFileSync(filePath, join(this.path(name), fileName))
        chmodSync(join(this.path(name), fileName), 0o600)
      }
      const record: HeldRecord = {
        ...rest,
        version: 1,
        text: this.o.redact(item.text),
        notBeforeMs,
        ...(fileName !== undefined ? { fileName } : {}),
      }
      this.write(name, record)
      this.add({ name, record, fileBytes })
    } catch (err) {
      this.remove(name)
      log.warn('held outbox: message not kept', { chat_id: item.chatId, error: errorText(err) })
      return null
    }
    const waitS = Math.max(1, Math.ceil((notBeforeMs - now()) / 1000))
    log.info('held outbox: message kept until the flood ban ends', {
      chat_id: item.chatId,
      waiting: this.chats.get(item.chatId)?.entries.length,
      wait_s: waitS,
    })
    this.arm(item.chatId)
    return waitS
  }

  private path(name: string, ext = ''): string {
    return join(this.o.dir, name + ext)
  }

  private write(name: string, record: HeldRecord): void {
    const tmp = this.path(name, '.tmp')
    writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 })
    renameSync(tmp, this.path(name, '.json'))
  }

  private add(entry: Entry): void {
    const { chatId, notBeforeMs } = entry.record
    const queue = this.chats.get(chatId) ?? { entries: [], notBeforeMs: 0, timer: null, running: false }
    queue.entries.push(entry)
    queue.notBeforeMs = Math.max(queue.notBeforeMs, notBeforeMs)
    this.chats.set(chatId, queue)
  }

  private load(): void {
    let names: string[]
    try {
      names = readdirSync(this.o.dir).sort()
    } catch {
      return // no folder yet: nothing was ever kept
    }
    for (const file of names) {
      const m = /^((\d+)-\d+)\.(json|sending)$/.exec(file)
      if (m === null) continue
      const name = m[1] as string
      try {
        const record = RecordSchema.parse(JSON.parse(readFileSync(join(this.o.dir, file), 'utf8')))
        const fileBytes =
          record.fileName !== undefined ? statSync(join(this.path(name), record.fileName)).size : 0
        // A clock that was wrong must not hold the queue longer than a ban can last.
        record.notBeforeMs = Math.min(record.notBeforeMs, this.o.now() + waitMs(MAX_WAIT_S))
        if (m[3] === 'sending') {
          record.repeat = true
          this.write(name, record)
          rmSync(join(this.o.dir, file), { force: true })
        }
        this.lastMs = Math.max(this.lastMs, Number(m[2]) + 1)
        this.add({ name, record, fileBytes })
      } catch (err) {
        this.o.log.warn('held outbox: unreadable record set aside', { file, error: errorText(err) })
        try {
          renameSync(join(this.o.dir, file), this.path(name, '.broken'))
        } catch {
          // it stays where it is and is reported again at the next start
        }
      }
    }
  }

  private arm(chatId: string): void {
    const queue = this.chats.get(chatId)
    if (queue === undefined || queue.running || this.stopped || this.sender === null) return
    const sender = this.sender
    if (queue.timer !== null) this.o.clearTimer(queue.timer)
    queue.timer = this.o.setTimer(() => {
      queue.timer = null
      const run = this.drain(chatId, queue, sender).catch((err: unknown) => {
        this.o.log.error('held outbox: drain failed', { chat_id: chatId, error: errorText(err) })
      })
      this.inFlight.add(run)
      void run.then(() => this.inFlight.delete(run))
    }, Math.max(0, queue.notBeforeMs - this.o.now()))
  }

  private async drain(chatId: string, queue: ChatQueue, sender: HeldOutboxSender): Promise<void> {
    queue.running = true
    try {
      while (!this.stopped && queue.notBeforeMs <= this.o.now()) {
        const entry = queue.entries[0]
        if (entry === undefined) break
        await this.attempt(queue, entry, sender)
      }
    } catch (err) {
      // The disk failed under us. The message stays in the queue; do not spin.
      queue.notBeforeMs = this.o.now() + waitMs(DEFAULT_WAIT_S)
      throw err
    } finally {
      queue.running = false
      if (queue.entries.length === 0) this.chats.delete(chatId)
      else this.arm(chatId)
    }
  }

  private async attempt(queue: ChatQueue, entry: Entry, sender: HeldOutboxSender): Promise<void> {
    const { record, name } = entry
    const item: HeldItem = {
      kind: record.kind,
      chatId: record.chatId,
      text: (record.repeat === true ? REPEAT_MARK : '') + record.text,
      parseMode: record.parseMode,
      replyTo: record.replyTo,
      silent: record.silent,
      ...(record.fileName !== undefined ? { filePath: join(this.path(name), record.fileName) } : {}),
    }
    renameSync(this.path(name, '.json'), this.path(name, '.sending'))
    try {
      await sender.deliver(item)
    } catch (err) {
      const cls = classifySendError(err, MAX_WAIT_S * 1000)
      const dressed = record.parseMode !== undefined || record.replyTo !== undefined
      if (cls.kind === 'permanent' && dressed) {
        // Nothing was delivered. Broken markup or a deleted original: the text
        // still counts, so once more without either.
        if (record.parseMode === 'HTML') record.text = htmlChunkToPlain(record.text)
        delete record.parseMode
        delete record.replyTo
      } else if (cls.kind === 'permanent' || (cls.kind === 'ambiguous' && record.repeat === true)) {
        sender.giveUp(item, err)
        this.drop(queue, entry)
        return
      } else {
        if (cls.kind === 'ambiguous') record.repeat = true
        const waitS = cls.kind === 'rate_limited' ? extractRetryAfterSec(err) : undefined
        queue.notBeforeMs = this.o.now() + waitMs(waitS ?? DEFAULT_WAIT_S)
        record.notBeforeMs = queue.notBeforeMs
        this.o.log.warn('held outbox: waiting again', {
          chat_id: record.chatId,
          waiting: queue.entries.length,
          error_class: cls.kind,
          wait_s: Math.ceil((queue.notBeforeMs - this.o.now()) / 1000),
        })
      }
      this.write(name, record)
      rmSync(this.path(name, '.sending'), { force: true })
      return
    }
    this.drop(queue, entry)
  }

  // Out of the queue first: whatever the disk says, it is not sent again by
  // this process.
  private drop(queue: ChatQueue, entry: Entry): void {
    queue.entries = queue.entries.filter((e) => e !== entry)
    this.remove(entry.name)
  }

  private remove(name: string): void {
    for (const ext of ['.tmp', '.json', '.sending', '']) {
      rmSync(this.path(name, ext), { recursive: true, force: true })
    }
  }
}

function waitMs(seconds: number): number {
  return Math.ceil(Math.min(MAX_WAIT_S, Math.max(1, seconds))) * 1000 + MARGIN_MS
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
