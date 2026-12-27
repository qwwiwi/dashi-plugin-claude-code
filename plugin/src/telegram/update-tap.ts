// The update tap: what happens in groups and channels, as files for another
// program on this machine. Only one program may ask Telegram for updates of a
// bot, and that is this plugin; the session never sees these messages.
//
// Files in the folder `update_tap.dir` (the reader knows them by these names):
//   <update_id>.json  one update. Of a private chat only who wrote and when,
//                     of a private message of the owner nothing at all.
//   tap.json          who writes here, since when; `version` is the contract.
//                     While a loss cannot be written it is away: whoever finds
//                     no tap.json must not trust the folder.
//   tap.alive         its time is the last moment at which this was all true. A
//                     disk that hangs cannot take tap.json away, but it cannot
//                     renew this time either.
//   gap.json          how many updates could not be left. Always 256 bytes and
//                     overwritten in place, so it works on a full disk too.
//   gap.seen          written by the reader: the `n` of gap.json it has seen.
//   owner             there while a private message of the owner waits to be
//                     handed to the session; its time is that of the first one.
// Names with a dot are not for the reader:
//   .<name>           a draft. That of an update counts towards the limits.
//   .gap.json         the same as gap.json with a checksum, written before it: one
//                     of the two is always whole.
//   .tap.off          tap.json while it is away.
//   .lock             locked by the kernel for as long as this process lives.
//
// Everything here gives way to the owner: no method throws, take() returns at
// once, done() within a limit. What cannot be left becomes a number in gap.json.
// The folder is of one user, whose other programs are trusted: what is odd in it
// is refused, but nobody is kept from exchanging the folder itself during work.

import { createHash } from 'crypto'
import { constants, type Stats } from 'fs'
import { link, lstat, open, readdir, rename, rm, writeFile, type FileHandle } from 'fs/promises'
import { isAbsolute, join, resolve } from 'path'
import { setImmediate as nextTurn, setTimeout as pause } from 'timers/promises'
import type { Database } from 'bun:sqlite'
import { z } from 'zod'

import { resolveVerifiedOwnerIds, type AppConfig } from '../config.js'
import type { Logger } from '../log.js'

const VERSION = 2
// No album waits for its next part yet, but the poller waits for the start.
const START_LIMIT_MS = 4_000
// A former process of this bot may take up to 2 s to end.
const LOCK_WAIT_MS = 2_500
const LOCK_RETRY_MS = 50
// The longest the poller may wait for one batch, gap.json included. Albums do
// not count this time, see AlbumBuffer.hold().
const BATCH_LIMIT_MS = 1_000
// Of that limit, what is kept for the note about files that took too long.
const GAP_SHARE = 0.4
// How often tap.alive is renewed, and what has failed is tried again.
const BEAT_MS = 10_000
const MAX_FILE_BYTES = 256 * 1024
const MAX_ALL_BYTES = 32 * 1024 * 1024
// Places of their own, beside max_files: who added the bot is not to be missed,
// and is not to take the place of a message either.
const MEMBER_PLACES = 200
const GAP_BYTES = 256
// tap.json and gap.seen are far shorter.
const SMALL_BYTES = 1024
const MODE = 0o600
const HEAD_BYTES = 64
const LOG_EVERY_MS = 60_000
const PARALLEL = 8

const TAP = 'tap.json'
const TAP_OFF = '.tap.off'
const ALIVE = 'tap.alive'
const LOCK = '.lock'
const GAP = 'gap.json'
const GAP_COPY = '.gap.json'
const SEEN = 'gap.seen'
const OWNER = 'owner'
const NO_GAP: Gap = { n: 0, update_id: 0, member: false }
const LEFT = /^\d+\.json$/
const DRAFT = /^\.\d+\.json$/
// How textOf() begins the text of such an update: the kind of a file that waits
// is known without reading all of it.
const MEMBER_HEAD = /^\{"update_id":\d+,"my_chat_member":/

const KINDS = ['message', 'edited_message', 'channel_post', 'edited_channel_post', 'my_chat_member'] as const
const SHARED: ReadonlySet<string> = new Set(['group', 'supergroup', 'channel'])

const EventSchema = z.object({
  // Direct messages of a channel come as a supergroup with this flag.
  chat: z.object({ id: z.number(), type: z.string(), is_direct_messages: z.boolean().optional() }),
  from: z.object({ id: z.number() }).optional(),
})
// The whole of what may be known about a private chat: zod drops the rest.
// Its type is always `private`, so that the reader needs no second rule.
const PrivateSchema = z.object({
  message_id: z.number().optional(),
  date: z.number(),
  chat: z.object({ id: z.number(), type: z.string().transform(() => 'private' as const) }),
  from: z.object({
    id: z.number(),
    is_bot: z.boolean(),
    first_name: z.string(),
    last_name: z.string().optional(),
    username: z.string().optional(),
  }),
})
const GapSchema = z.object({ n: z.number().int(), update_id: z.number().int(), member: z.boolean() })
const CopySchema = GapSchema.extend({ sum: z.string() })
const SeenSchema = z.union([z.number().int(), z.object({ n: z.number().int() }).transform((seen) => seen.n)])
const HeaderSchema = z.object({ bot_id: z.unknown() })

type Gap = z.infer<typeof GapSchema>
type Reason = 'limit' | 'size' | 'time' | 'failed'
type Verdict = { kind: 'none' } | { kind: 'owner' } | { kind: 'lost' } | { kind: 'file'; make: () => string }

interface Item {
  readonly id: number
  readonly member: boolean
  // Its text is made on the way to the disk, not on the way to the handlers.
  readonly make: () => string
  text: string
  bytes: number
  state: 'pending' | 'left' | 'lost'
}

/** What is in the folder under the name of an update or of its draft. */
interface Held {
  readonly bytes: number
  readonly member: boolean
}

/** From the first message that waits until none does. */
interface Stretch {
  readonly since: number
}

/** Who waits for the session: updates by their number, parts of an album by the symbol they got. */
export interface OwnerWaiting {
  /** Undefined when `from` is not the owner: then nobody waits. */
  ownerWaits(from: number): symbol | undefined
  ownerHanded(key: number | symbol): void
}

export interface UpdateTapOptions {
  /** Whom Telegram has named as the bot of this token. */
  realBotId?: number
  /**
   * A path outside of the folder. The file is there while the last start had the
   * tap off: what came then is missing, and the folder could not be told.
   */
  offNote?: string
  limitMs?: number
  startLimitMs?: number
  lockWaitMs?: number
  beatMs?: number
  now?: () => number
  // Test seam: a disk that hangs.
  writeDraft?: (path: string, text: string) => Promise<void>
}

type TapSettings = Pick<AppConfig, 'allowed_user_ids' | 'bot_id' | 'owner_chat_ids' | 'update_tap'>

function errorCode(err: unknown): string | undefined {
  return err instanceof Error && 'code' in err && typeof err.code === 'string' ? err.code : undefined
}

/** The result of `work`, or undefined when it takes longer than `ms`. */
async function within<T>(ms: number, work: Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<undefined>((done) => {
    timer = setTimeout(() => done(undefined), ms)
  })
  try {
    return await Promise.race([work, late])
  } finally {
    clearTimeout(timer)
  }
}

async function eachOf<T>(all: readonly T[], act: (one: T) => Promise<void>): Promise<void> {
  const rest = all.values()
  const worker = async (): Promise<void> => {
    for (const one of rest) await act(one)
  }
  await Promise.all(Array.from({ length: PARALLEL }, worker))
}

async function writeDurably(path: string, text: string): Promise<void> {
  const file = await open(
    path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, MODE,
  )
  try {
    await file.writeFile(text)
    await file.sync()
  } finally {
    await file.close()
  }
}

/** A file with one name that belongs to us: not a link, not a pipe, not a folder. */
function isOurs(found: Stats): boolean {
  return found.isFile() && found.nlink === 1 && found.uid === process.getuid?.()
}

/** Opens `path` when it is what `fits` asks for. O_NONBLOCK: a pipe must not hold us. */
async function openAs(fits: (found: Stats) => boolean, path: string, flags: number): Promise<FileHandle> {
  const file = await open(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, MODE)
  try {
    if (!fits(await file.stat())) throw new Error('not a file to use')
    return file
  } catch (err) {
    await file.close()
    throw err
  }
}

/** The first `limit` bytes of a file, or undefined when there is none. */
async function readStart(
  path: string, limit: number, fits: (found: Stats) => boolean,
): Promise<string | undefined> {
  let file: FileHandle
  try {
    file = await openAs(fits, path, constants.O_RDONLY)
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return undefined
    throw err
  }
  try {
    const into = Buffer.alloc(limit)
    let length = 0
    while (length < limit) {
      const { bytesRead } = await file.read(into, length, limit - length, length)
      if (bytesRead === 0) break
      length += bytesRead
    }
    return into.toString('utf8', 0, length)
  } finally {
    await file.close()
  }
}

async function isThere(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return false
    throw err
  }
}

async function weigh(path: string): Promise<Held | undefined> {
  try {
    const found = await lstat(path)
    const head = found.isFile() ? await readStart(path, HEAD_BYTES, () => true).catch(() => undefined) : undefined
    return { bytes: found.size, member: head !== undefined && MEMBER_HEAD.test(head) }
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return undefined
    throw err
  }
}

function parsed<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, text: string): T | undefined {
  try {
    return schema.safeParse(JSON.parse(text)).data
  } catch {
    return undefined
  }
}

/** Two losses as one. Writes fail in any order, so the last number is the highest. */
function sum(a: Gap, b: Gap): Gap {
  return { n: a.n + b.n, update_id: Math.max(a.update_id, b.update_id), member: a.member || b.member }
}

/** Tells a whole copy from one that is partly of the write before. */
function sumOf({ n, update_id, member }: Gap): string {
  return createHash('sha256').update(JSON.stringify([n, update_id, member])).digest('hex').slice(0, 16)
}

/** The update as Telegram sent it, its number and kind first: see MEMBER_HEAD. */
function textOf(update: Record<string, unknown>, id: number, kind: string): string {
  return JSON.stringify({ update_id: id, [kind]: update[kind], ...update })
}

/** What is wrong with the folder, or undefined. */
async function folderProblem(dir: string): Promise<string | undefined> {
  if (!isAbsolute(dir)) return 'no absolute path'
  try {
    const found = await lstat(resolve(dir)) // resolve: a slash at the end would follow a link
    if (!found.isDirectory()) return 'not a folder'
    if (found.uid !== process.getuid?.()) return 'of another user'
    if ((found.mode & 0o777) !== 0o700) return 'mode is not 0700'
    return undefined
  } catch {
    return 'not there'
  }
}

/** The tap, or undefined when it is not configured or its folder cannot be used. */
export async function startUpdateTap(
  config: TapSettings, log: Logger, options: UpdateTapOptions = {},
): Promise<UpdateTap | undefined> {
  if (config.update_tap === undefined) return undefined
  const { dir, max_files } = config.update_tap
  const limitMs = options.startLimitMs ?? START_LIMIT_MS
  const until = performance.now() + limitMs
  const tap = new UpdateTap(resolve(dir), max_files, config, log, options)
  const opened = folderProblem(dir)
    .then((found) => found ?? tap.open())
    .catch(() => 'its files cannot be made')
    .then((problem) => ({ problem }))
  const { problem } = (await within(limitMs, opened)) ?? { problem: 'no answer from the disk' }
  if (problem !== undefined) {
    tap.abandon()
    log.warn('update tap is off for this start', { reason: problem })
    if (options.offNote !== undefined) {
      await within(limitMs, writeFile(options.offNote, '', { mode: MODE }).catch(() => undefined))
    }
    return undefined
  }
  await within(Math.max(until - performance.now(), 0), tap.warmUp())
  return tap
}

export class UpdateTap implements OwnerWaiting {
  private readonly owners: ReadonlySet<number>
  private readonly botId: number
  private readonly realBotId: number
  private readonly offNote: string | undefined
  private readonly limitMs: number
  private readonly lockWaitMs: number
  private readonly beatMs: number
  private readonly now: () => number
  private readonly writeDraft: (path: string, text: string) => Promise<void>
  private readonly startedAt: number

  private abandoned = false
  // Must stay referenced: the lock ends when this is collected.
  private lock: Database | undefined
  private timer: ReturnType<typeof setInterval> | undefined
  private beating = false
  // The one job on the disk; it may outlive its limit, `current` does not.
  private working = false
  private current: Promise<void> | undefined
  // What waits in the folder, so that each file is asked for only once.
  private held = new Map<string, Held>()

  // What gap.json says; the file itself may be torn by a write that failed.
  private gap = NO_GAP
  private lost = NO_GAP
  private savingGap: Promise<boolean> | undefined
  // Whether the reader may trust the folder, and whether tap.json says so.
  private vouched = true
  private headerThere = false
  private movingHeader: Promise<void> | undefined

  private readonly waiting = new Set<number | symbol>()
  private stretch: Stretch | undefined
  // The stretch the mark on the disk stands for.
  private marked: Stretch | undefined
  // A mark that a crash has left; undefined: not looked for yet.
  private inherited: boolean | undefined
  private marking = false
  private settled = false

  private counts: Record<Reason, number> = { limit: 0, size: 0, time: 0, failed: 0 }
  private loggedAt = Number.NEGATIVE_INFINITY

  /** For startUpdateTap() only: before open() has succeeded nothing may be taken. */
  constructor(
    private readonly dir: string,
    private readonly maxFiles: number,
    config: TapSettings,
    private readonly log: Logger,
    options: UpdateTapOptions,
  ) {
    this.owners = new Set(resolveVerifiedOwnerIds(config))
    this.botId = config.bot_id
    this.realBotId = options.realBotId ?? config.bot_id
    this.offNote = options.offNote
    this.limitMs = options.limitMs ?? BATCH_LIMIT_MS
    this.lockWaitMs = options.lockWaitMs ?? LOCK_WAIT_MS
    this.beatMs = options.beatMs ?? BEAT_MS
    this.now = options.now ?? Date.now
    this.writeDraft = options.writeDraft ?? writeDurably
    this.startedAt = Math.floor(this.now() / 1000)
  }

  // ── The start ─────────────────────────────────────────────────────────

  /**
   * Makes the folder ready. The result says why not. Then the folder is as it
   * was, or without tap.json, and it is free for somebody else.
   */
  async open(): Promise<string | undefined> {
    let problem: string | undefined = 'its files cannot be made'
    try {
      problem = await this.prepare()
    } catch {
      // A link, a folder, a full disk: it is all the same.
    }
    if (problem !== undefined || this.abandoned) {
      this.vouched = false
      await this.syncHeader()
      this.close()
      return problem
    }
    this.timer = setInterval(() => void this.beat(), this.beatMs)
    this.timer.unref()
    return undefined
  }

  /** The disk was too slow: whatever still runs must not publish the header. */
  abandon(): void {
    this.abandoned = true
  }

  /** Frees the folder. What is under way is not waited for. */
  close(): void {
    clearInterval(this.timer)
    this.lock?.close()
    this.lock = undefined
  }

  private async prepare(): Promise<string | undefined> {
    const foreign = 'of another bot'
    if (this.realBotId !== this.botId || (await this.isForeign())) return foreign
    if (!(await this.lockFolder())) return 'in use by another process'
    if (await this.isForeign()) return foreign // it came while we waited for the lock
    const path = join(this.dir, TAP)
    const off = join(this.dir, TAP_OFF)
    // Left by a run that could not write a loss, or by a start that failed
    // halfway; the note is of a start that failed anywhere. Nobody knows what
    // was missed then.
    const wasOff = (await isThere(off)) || (this.offNote !== undefined && (await isThere(this.offNote)))
    // Whatever ends this start halfway leaves no header.
    if (await isThere(path)) await rename(path, off)
    if (this.owners.size === 0) return 'who the owner is cannot be told: owner_chat_ids is missing'
    // Before tap.json: whoever sees the version finds the rest of the contract.
    await this.openGap(wasOff)
    await this.renewAlive()
    const draft = join(this.dir, `.${TAP}`)
    await rm(draft, { force: true })
    await writeDurably(draft, JSON.stringify({ version: VERSION, bot_id: this.botId, started_at: this.startedAt }))
    if (this.abandoned) {
      await rm(draft, { force: true })
      return undefined
    }
    await rename(draft, path)
    this.headerThere = true
    await rm(off, { force: true })
    if (this.offNote !== undefined) await rm(this.offNote, { force: true })
    await this.syncFolder()
    return undefined
  }

  /** Whether the header, there or away, names another bot. Throws at what is no header. */
  private async isForeign(): Promise<boolean> {
    for (const name of [TAP, TAP_OFF]) {
      const text = await readStart(join(this.dir, name), SMALL_BYTES + 1, isOurs)
      if (text === undefined) continue
      if (text.length > SMALL_BYTES) throw new Error('not a header')
      const said = parsed(HeaderSchema, text)
      if (said?.bot_id !== undefined && said.bot_id !== this.botId) return true
    }
    return false
  }

  /**
   * A lock of the kernel, by way of an empty database that nobody writes to: it
   * ends with the process, however that dies, and a number of a process that is
   * used again cannot hold it. SQLite is a part of Bun.
   */
  private async lockFolder(): Promise<boolean> {
    const path = join(this.dir, LOCK)
    if (!(await isThere(path))) await (await openAs(isOurs, path, constants.O_RDONLY | constants.O_CREAT)).close()
    if (!isOurs(await lstat(path))) throw new Error('not a file to use')
    const { Database } = await import('bun:sqlite')
    for (const until = performance.now() + this.lockWaitMs; ;) {
      const lock = new Database(path)
      try {
        lock.exec('PRAGMA journal_mode = MEMORY; BEGIN EXCLUSIVE') // no second file
        this.lock = lock
        return true
      } catch (err) {
        lock.close()
        if (errorCode(err) !== 'SQLITE_BUSY') throw err
      }
      if (this.abandoned || performance.now() >= until) return false
      await pause(LOCK_RETRY_MS)
    }
  }

  /** Looks at what waits in the folder already, before a batch has to. */
  async warmUp(): Promise<void> {
    this.working = true
    try {
      await this.look()
    } catch {
      // The first batch looks again.
    } finally {
      this.working = false
    }
  }

  // ── What the poller and the handlers call ─────────────────────────────

  /** While true, the offset may not pass the updates given to take(). */
  get busy(): boolean {
    return this.current !== undefined
  }

  /** Resolves when the last take() is on the disk or counted as lost. Never rejects. */
  async done(): Promise<void> {
    await this.current
  }

  /**
   * Begins to leave a batch. Here it is only seen whose an update is: their text
   * is made later, one at a time, so handlers must not change them.
   */
  take(updates: readonly unknown[]): void {
    const items: Item[] = []
    for (const update of updates) {
      const id = z.object({ update_id: z.number().int() }).safeParse(update).data?.update_id
      if (id === undefined) continue // the poller puts it aside, it has no name here
      const member = (update as Record<string, unknown>).my_chat_member !== undefined
      let verdict: Verdict = { kind: 'lost' }
      try {
        verdict = this.judge(update as Record<string, unknown>, id)
      } catch {
        // Whatever is odd about it, it must not stop the poller.
      }
      if (verdict.kind === 'owner') this.wait(id)
      if (verdict.kind === 'lost') this.lose(id, member, 'failed')
      if (verdict.kind === 'file') {
        items.push({ id, member, make: verdict.make, text: '', bytes: 0, state: 'pending' })
      }
    }
    void this.syncOwner()
    if (items.length > 0 || this.lost.n > 0) this.begin(items)
    this.report()
  }

  ownerWaits(from: number): symbol | undefined {
    if (!this.owners.has(from)) return undefined
    const key = Symbol('waits')
    this.wait(key)
    return key
  }

  ownerHanded(key: number | symbol): void {
    if (this.waiting.delete(key)) void this.syncOwner()
  }

  /**
   * A whole round of updates is handled. The message that a mark of a crash
   * stood for was in it: Telegram sends again from the saved offset, and the
   * batch of the crash was no longer than this one. So that mark is old now.
   */
  roundOver(): void {
    if (this.settled) return
    this.settled = true
    void this.syncOwner()
  }

  private wait(key: number | symbol): void {
    if (this.waiting.size === 0) this.stretch = { since: this.now() }
    this.waiting.add(key)
    void this.syncOwner()
  }

  // ── What becomes of an update ─────────────────────────────────────────

  private judge(update: Record<string, unknown>, id: number): Verdict {
    const kind = KINDS.find((name) => update[name] !== undefined)
    if (kind === undefined) return { kind: 'none' }
    const event = EventSchema.safeParse(update[kind]).data
    if (event === undefined) return { kind: 'lost' } // no guess about whose it is
    const direct = event.chat.is_direct_messages === true
    if (!direct && SHARED.has(event.chat.type)) return { kind: 'file', make: () => textOf(update, id, kind) }
    if (!direct && event.chat.type !== 'private') return { kind: 'lost' }
    if (kind === 'my_chat_member') return { kind: 'none' }
    if (event.from !== undefined && this.owners.has(event.from.id)) {
      // Nobody waits for an answer to an edit or in the messages of a channel.
      return { kind: kind === 'message' && !direct ? 'owner' : 'none' }
    }
    if (this.owners.has(event.chat.id)) return { kind: 'none' }
    const known = PrivateSchema.safeParse(update[kind]).data
    if (known === undefined) return { kind: 'lost' }
    return { kind: 'file', make: () => JSON.stringify({ update_id: id, [kind]: known }) }
  }

  private lose(id: number, member: boolean, reason: Reason): void {
    this.lost = sum(this.lost, { n: 1, update_id: id, member })
    this.counts[reason]++
  }

  private loseItem(item: Item, reason: Reason): void {
    if (item.state !== 'pending') return
    item.state = 'lost'
    this.lose(item.id, item.member, reason)
  }

  // ── The job on the disk ───────────────────────────────────────────────

  private begin(items: readonly Item[]): void {
    // If the last job hangs, a second one would hang too.
    const job = this.working ? this.giveUp(items, this.limitMs) : this.limited(items)
    const current = job.then(() => {
      if (this.current === current) this.current = undefined
      this.report()
    })
    this.current = current
  }

  private async limited(items: readonly Item[]): Promise<void> {
    this.working = true
    const work = this.work(items).finally(() => {
      this.working = false
    })
    if (await within(this.limitMs * (1 - GAP_SHARE), work.then(() => true))) return
    await this.giveUp(items, this.limitMs * GAP_SHARE)
  }

  /**
   * Before the poller goes on, the loss is in gap.json, also when an earlier
   * write of it still runs. After half of the time tap.json is taken away
   * beside that. After all of it only tap.alive is left to grow old.
   */
  private async giveUp(items: readonly Item[], ms: number): Promise<void> {
    for (const item of items) this.loseItem(item, 'time')
    const saved = this.saveGap()
    if ((await within(ms / 2, saved)) !== undefined) return
    if (this.unsaved) this.vouched = false
    await within(ms / 2, Promise.all([saved, this.syncHeader()]))
  }

  private async work(items: readonly Item[]): Promise<void> {
    try {
      if (items.length > 0) await this.leave(items)
    } catch {
      // Told apart by their state below.
    }
    for (const item of items) this.loseItem(item, 'failed')
    await this.saveGap()
  }

  private async leave(items: readonly Item[]): Promise<void> {
    await this.look()
    const there: Item[] = []
    const absent: Item[] = []
    for (const item of items) {
      await nextTurn() // the handlers of private messages come first
      if (item.state !== 'pending') continue
      item.text = item.make()
      item.bytes = Buffer.byteLength(item.text)
      const name = `${item.id}.json`
      const found = this.held.has(name) ? await this.standing(item) : 'gone'
      if (found === 'same') there.push(item)
      if (found === 'other') this.loseItem(item, 'failed')
      if (found === 'gone') {
        this.held.delete(name)
        absent.push(item)
      }
    }
    // Drafts count too, and places of the two kinds are not exchanged.
    const places = { messages: this.maxFiles, members: MEMBER_PLACES }
    let room = MAX_ALL_BYTES
    const occupy = ({ member, bytes }: Held): void => {
      places[member ? 'members' : 'messages']--
      room -= bytes
    }
    for (const one of this.held.values()) occupy(one)
    const fresh: Item[] = []
    for (const item of absent) {
      if (item.bytes > MAX_FILE_BYTES) {
        this.loseItem(item, 'size')
      } else if (places[item.member ? 'members' : 'messages'] <= 0 || item.bytes > room) {
        this.loseItem(item, 'limit')
      } else {
        fresh.push(item)
        occupy(item)
      }
    }
    await eachOf(fresh, async (item) => {
      try {
        if (item.state === 'pending') await this.writeDraft(this.draftOf(item), item.text)
      } catch {
        this.loseItem(item, 'failed')
      }
    })
    // In their order: the reader takes what it finds and must not meet a hole.
    for (const item of fresh) {
      try {
        if (item.state === 'pending') {
          await this.publish(item)
          there.push(item)
        }
      } catch {
        this.loseItem(item, 'failed')
      }
      if (item.state === 'lost') await rm(this.draftOf(item), { force: true }).catch(() => undefined)
    }
    if (there.length === 0) return
    await this.syncFolder()
    for (const item of there) if (item.state === 'pending') item.state = 'left'
  }

  /** Gives the draft its name, never in place of a file that has it already. */
  private async publish(item: Item): Promise<void> {
    const name = `${item.id}.json`
    for (let tries = 1; ; tries++) {
      try {
        await link(this.draftOf(item), join(this.dir, name))
        break
      } catch (err) {
        const found = errorCode(err) === 'EEXIST' ? await this.standing(item) : 'other'
        if (found === 'same') break
        if (found === 'other' || tries === 3) throw err
      }
    }
    await rm(this.draftOf(item))
    this.held.set(name, { bytes: item.bytes, member: item.member }) // not its text
  }

  /**
   * What has the name of this update. Only the very bytes we would write, in a
   * file as we make it, stand for it: Telegram sends an update again as it was.
   */
  private async standing(item: Item): Promise<'same' | 'other' | 'gone'> {
    const fits = (found: Stats): boolean =>
      isOurs(found) && (found.mode & 0o777) === MODE && found.size === item.bytes
    try {
      const text = await readStart(join(this.dir, `${item.id}.json`), item.bytes, fits)
      if (text === undefined) return 'gone' // the reader has just taken it
      return text === item.text ? 'same' : 'other'
    } catch {
      return 'other'
    }
  }

  private draftOf(item: Item): string {
    return join(this.dir, `.${item.id}.json`)
  }

  /** Brings `held` up to date: the reader deletes what it has taken. */
  private async look(): Promise<void> {
    const held = new Map<string, Held>()
    const names = (await readdir(this.dir)).filter((name) => LEFT.test(name) || DRAFT.test(name))
    await eachOf(names, async (name) => {
      const path = join(this.dir, name)
      let known = this.held.get(name)
      if (DRAFT.test(name)) {
        // Nobody writes now, so it is left over. Where it cannot go, it counts.
        if (await rm(path, { force: true }).then(() => true, () => false)) return
        known = undefined
      }
      const found = known ?? (await weigh(path))
      if (found !== undefined) held.set(name, found)
    })
    this.held = held
  }

  private async syncFolder(): Promise<void> {
    const folder = await open(this.dir, constants.O_RDONLY)
    try {
      await folder.sync()
    } finally {
      await folder.close()
    }
  }

  // ── gap.json ──────────────────────────────────────────────────────────

  /** What a former run has left there, made whole if it is missing or broken. */
  private async openGap(lostSome: boolean): Promise<void> {
    const copied = await this.readGap(GAP_COPY, CopySchema)
    const copy = typeof copied !== 'string' && copied.sum !== sumOf(copied) ? 'broken' : copied
    const main = await this.readGap(GAP, GapSchema)
    // The copy is written first. If it is broken, a write was cut before gap.json
    // had it, so there was a loss of which nothing is known. If it is whole, it
    // has all of it; a gap.json that says more is believed as well.
    const unknown = lostSome || copy === 'broken' || (copy === 'missing' && main === 'broken')
    const [last, other] = [copy, main]
      .flatMap((one) => (typeof one === 'string' ? [] : [one]))
      .sort((a, b) => b.n - a.n)
    // Not from 0: the reader must not take a new loss for one it has seen.
    const { n, update_id } = last ?? { n: (await this.readSeen()) ?? 0, update_id: 0 }
    const member = unknown || last?.member === true || other?.member === true
    const next: Gap = { n: unknown ? n + 1 : n, update_id, member }
    await this.writeGap(next)
    this.gap = next
  }

  private async readGap<T>(
    name: string, schema: z.ZodType<T, z.ZodTypeDef, unknown>,
  ): Promise<T | 'missing' | 'broken'> {
    const text = await readStart(join(this.dir, name), GAP_BYTES + 1, isOurs)
    if (text === undefined) return 'missing'
    return (Buffer.byteLength(text) === GAP_BYTES ? parsed(schema, text) : undefined) ?? 'broken'
  }

  /** A loss that is not in gap.json yet. */
  private get unsaved(): boolean {
    return this.lost.n > 0 || this.savingGap !== undefined
  }

  /** One at a time. A failure keeps the loss in memory for the next update. */
  private saveGap(): Promise<boolean> {
    if (this.savingGap === undefined && this.lost.n === 0) return Promise.resolve(true)
    this.savingGap ??= this.saveAllLost()
    return this.savingGap
  }

  private async saveAllLost(): Promise<boolean> {
    let saved = false
    try {
      while (this.lost.n > 0) await this.saveLost() // more may be lost meanwhile
      saved = true
    } catch {
      this.counts.failed++
    }
    this.savingGap = undefined
    this.vouched = saved
    await this.syncHeader()
    return saved
  }

  private async saveLost(): Promise<void> {
    // What is lost from here on is of the next write.
    const taken = this.lost
    this.lost = NO_GAP
    try {
      const { n, member } = this.gap
      const next: Gap = {
        n: n + taken.n,
        update_id: taken.update_id,
        member: taken.member || (member && n !== (await this.readSeen())),
      }
      await this.writeGap(next)
      this.gap = next
    } catch (err) {
      this.lost = sum(taken, this.lost)
      throw err
    }
  }

  /** The answer of the reader; what is no short regular file is none. */
  private async readSeen(): Promise<number | undefined> {
    try {
      const text = await readStart(join(this.dir, SEEN), SMALL_BYTES + 1, (found) => found.isFile())
      return text === undefined || text.length > SMALL_BYTES ? undefined : parsed(SeenSchema, text)
    } catch {
      return undefined
    }
  }

  /** One after the other, so that a write that is cut leaves one of them whole. */
  private async writeGap(gap: Gap): Promise<void> {
    await this.overwrite(join(this.dir, GAP_COPY), { ...gap, sum: sumOf(gap) })
    await this.overwrite(join(this.dir, GAP), gap)
  }

  private async overwrite(path: string, said: object): Promise<void> {
    const bytes = Buffer.from(JSON.stringify(said).padEnd(GAP_BYTES))
    const file = await openAs(isOurs, path, constants.O_WRONLY | constants.O_CREAT)
    try {
      for (let done = 0; done < bytes.length;) {
        const { bytesWritten } = await file.write(bytes, done, bytes.length - done, done)
        if (bytesWritten <= 0) throw new Error('nothing was written')
        done += bytesWritten
      }
      await file.truncate(bytes.length)
      await file.sync()
    } finally {
      await file.close()
    }
  }

  // ── Whether the folder may be trusted ─────────────────────────────────

  /** Takes tap.json away or puts it back, whichever `vouched` asks for. Never rejects. */
  private syncHeader(): Promise<void> {
    if (this.movingHeader === undefined && this.headerThere === this.vouched) return Promise.resolve()
    this.movingHeader ??= this.moveHeader()
    return this.movingHeader
  }

  private async moveHeader(): Promise<void> {
    const path = join(this.dir, TAP)
    const off = join(this.dir, TAP_OFF)
    try {
      while (this.headerThere !== this.vouched) {
        const back = this.vouched
        await (back ? rename(off, path) : rename(path, off))
        this.headerThere = back
        await this.syncFolder()
      }
    } catch {
      this.counts.failed++ // the next beat tries again
    } finally {
      this.movingHeader = undefined
    }
  }

  /** Also when no update comes: tries again what has failed, and renews tap.alive. */
  private async beat(): Promise<void> {
    if (this.beating) return // the last one hangs, so tap.alive grows old
    this.beating = true
    try {
      await this.saveGap()
      await this.syncHeader()
      await this.syncOwner()
      if (this.headerThere && this.vouched && !this.unsaved) await this.renewAlive()
    } catch {
      this.counts.failed++
    } finally {
      this.beating = false
    }
    this.report()
  }

  private async renewAlive(): Promise<void> {
    const file = await openAs(isOurs, join(this.dir, ALIVE), constants.O_WRONLY | constants.O_CREAT)
    try {
      const at = new Date(this.now())
      await file.utimes(at, at)
    } finally {
      await file.close()
    }
  }

  // ── The mark `owner` ──────────────────────────────────────────────────

  /**
   * The only place that makes or removes the mark, one step after the other. A
   * stretch that is over before its mark is ready gets none.
   */
  private async syncOwner(): Promise<void> {
    if (this.marking) return
    this.marking = true
    const path = join(this.dir, OWNER)
    const draft = join(this.dir, `.${OWNER}`)
    try {
      this.inherited ??= await isThere(path)
      for (;;) {
        const { marked, stretch } = this
        const waits = this.waiting.size > 0
        if (this.inherited) {
          if (!this.settled) break
          // Whoever waits now takes it over, with the time it has.
          this.inherited = false
          this.marked = waits && stretch !== undefined ? stretch : { since: 0 }
        } else if (marked !== undefined && (!waits || marked !== stretch)) {
          await rm(path, { force: true })
          this.marked = undefined
        } else if (marked === undefined && waits && stretch !== undefined) {
          await this.draftMark(draft, new Date(stretch.since))
          if (this.waiting.size > 0 && this.stretch === stretch) {
            await rename(draft, path)
            this.marked = stretch
          } else {
            await rm(draft, { force: true }) // the session has it all by now
          }
        } else {
          break
        }
      }
    } catch {
      this.counts.failed++ // the next update or beat tries again
    } finally {
      this.marking = false
    }
  }

  private async draftMark(path: string, since: Date): Promise<void> {
    await rm(path, { force: true }) // of an attempt that failed halfway
    const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW
    const file = await open(path, flags, MODE)
    try {
      await file.utimes(since, since)
    } finally {
      await file.close()
    }
  }

  // ── The log ───────────────────────────────────────────────────────────

  private report(): void {
    const { counts } = this
    if (Object.values(counts).every((n) => n === 0) || this.now() - this.loggedAt < LOG_EVERY_MS) return
    this.log.warn('update tap: not everything could be left', { ...counts })
    this.counts = { limit: 0, size: 0, time: 0, failed: 0 }
    this.loggedAt = this.now()
  }
}
