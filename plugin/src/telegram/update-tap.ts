// The update tap: what happens in groups and channels, as files for another
// program on this machine. Only one program may ask Telegram for updates of a
// bot, and that is this plugin; the session never sees these messages.
//
// Files in the folder `update_tap.dir` (the reader knows them by these names):
//   <update_id>.json  one update. Of a private chat only who wrote and when,
//                     of a private message of the owner nothing at all.
//   tap.json          who writes here, since when; `version` is the contract.
//   gap.json          how many updates could not be left. Always 256 bytes and
//                     overwritten in place, so it works on a full disk too.
//   gap.seen          written by the reader: the `n` of gap.json it has seen.
//   .<name>           a draft. It counts towards the limits while it is there.
//   owner             there while a private message of the owner waits to be
//                     handed to the session; its time is that of the first one.
//
// Everything here gives way to the owner: no method throws, take() returns at
// once, done() within a limit. What cannot be left becomes a number in gap.json.
// The folder is of one user, whose other programs are trusted: what is odd in it
// is refused, but nobody is kept from exchanging the folder itself during work.

import { constants, type Stats } from 'fs'
import { link, lstat, open, readdir, rename, rm, type FileHandle } from 'fs/promises'
import { isAbsolute, join, resolve } from 'path'
import { z } from 'zod'

import { resolveVerifiedOwnerIds, type AppConfig } from '../config.js'
import type { Logger } from '../log.js'

const VERSION = 2
// No album waits for its next part yet, but the poller waits for the start.
const START_LIMIT_MS = 2_000
// The longest the poller may wait for one batch, gap.json included. Below the
// album timer: a part that waits in Telegram must come before the timer ends.
const BATCH_LIMIT_MS = 1_000
const ALBUM_SHARE = 0.5
// Of that limit, what is kept for the note about files that took too long.
const GAP_SHARE = 0.25
const MAX_FILE_BYTES = 256 * 1024
const MAX_ALL_BYTES = 32 * 1024 * 1024
// Places of their own, beside max_files: who added the bot is not to be missed,
// and is not to take the place of a message either.
const MEMBER_PLACES = 200
const GAP_BYTES = 256
// tap.json and gap.seen are far shorter.
const SMALL_BYTES = 1024
const HEAD_BYTES = 64
const LOG_EVERY_MS = 60_000
const PARALLEL = 8

const TAP = 'tap.json'
const GAP = 'gap.json'
const SEEN = 'gap.seen'
const OWNER = 'owner'
const LEFT = /^\d+\.json$/
const DRAFT = /^\.\d+\.json$/
// How take() begins the text of such an update: the kind of a file that waits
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
const SeenSchema = z.union([z.number().int(), z.object({ n: z.number().int() }).transform((seen) => seen.n)])
const HeaderSchema = z.object({ bot_id: z.unknown() })

type Gap = z.infer<typeof GapSchema>
type Reason = 'limit' | 'size' | 'time' | 'failed'
type Verdict = { kind: 'none' } | { kind: 'owner' } | { kind: 'lost' } | { kind: 'file'; text: string }

interface Item {
  readonly id: number
  readonly member: boolean
  readonly text: string
  readonly bytes: number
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
  limitMs?: number
  startLimitMs?: number
  now?: () => number
  // Test seam: a disk that hangs.
  writeDraft?: (path: string, text: string) => Promise<void>
}

type TapSettings = Pick<AppConfig, 'album' | 'allowed_user_ids' | 'bot_id' | 'owner_chat_ids' | 'update_tap'>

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
    path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600,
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
  const file = await open(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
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
  const tap = new UpdateTap(resolve(dir), max_files, config, log, options)
  const opened = folderProblem(dir)
    .then((found) => found ?? tap.open())
    .catch(() => 'its files cannot be made')
    .then((problem) => ({ problem }))
  const { problem } = (await within(limitMs, opened)) ?? { problem: 'no answer from the disk' }
  if (problem !== undefined) {
    tap.abandon()
    log.warn('update tap is off for this start', { folder: problem })
    return undefined
  }
  await within(limitMs, tap.warmUp())
  return tap
}

export class UpdateTap implements OwnerWaiting {
  private readonly owners: ReadonlySet<number>
  private readonly botId: number
  private readonly limitMs: number
  private readonly now: () => number
  private readonly writeDraft: (path: string, text: string) => Promise<void>
  private readonly startedAt: number

  private abandoned = false
  // The one job on the disk; it may outlive its limit, `current` does not.
  private working = false
  private current: Promise<void> | undefined
  // What waits in the folder, so that each file is asked for only once.
  private held = new Map<string, Held>()

  // What gap.json says; the file itself may be torn by a write that failed.
  private gap: Gap = { n: 0, update_id: 0, member: false }
  private lost: Gap = { n: 0, update_id: 0, member: false }
  private savingGap: Promise<boolean> | undefined

  private readonly waiting = new Set<number | symbol>()
  private stretch: Stretch | undefined
  // The stretch the mark on the disk stands for, and the last one that had a mark.
  private marked: Stretch | undefined
  private made: Stretch | undefined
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
    this.limitMs = options.limitMs ?? Math.min(BATCH_LIMIT_MS, config.album.flush_ms * ALBUM_SHARE)
    this.now = options.now ?? Date.now
    this.writeDraft = options.writeDraft ?? writeDurably
    this.startedAt = Math.floor(this.now() / 1000)
  }

  // ── The start ─────────────────────────────────────────────────────────

  /** Makes gap.json and tap.json. The result says why not; it may throw too. */
  async open(): Promise<string | undefined> {
    const path = join(this.dir, TAP)
    const text = await readStart(path, SMALL_BYTES + 1, isOurs)
    if (text !== undefined && text.length > SMALL_BYTES) return 'its tap.json is not ours'
    const said = text === undefined ? undefined : parsed(HeaderSchema, text)
    if (said?.bot_id !== undefined && said.bot_id !== this.botId) return 'of another bot'
    // Before tap.json: whoever sees the version finds the rest of the contract.
    await this.openGap()
    const draft = join(this.dir, `.${TAP}`)
    await rm(draft, { force: true })
    await writeDurably(draft, JSON.stringify({ version: VERSION, bot_id: this.botId, started_at: this.startedAt }))
    if (this.abandoned) {
      await rm(draft, { force: true })
      return undefined
    }
    if (text === undefined) {
      await link(draft, path) // another bot may have come first
      await rm(draft)
    } else {
      await rename(draft, path)
    }
    await this.syncFolder()
    return undefined
  }

  /** The disk was too slow: whatever still runs must not publish the header. */
  abandon(): void {
    this.abandoned = true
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

  /** Begins to leave a batch. Reads the updates at once, so handlers may change them later. */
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
        items.push({ id, member, text: verdict.text, bytes: Buffer.byteLength(verdict.text), state: 'pending' })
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
    if (!direct && SHARED.has(event.chat.type)) return { kind: 'file', text: textOf(update, id, kind) }
    if (!direct && event.chat.type !== 'private') return { kind: 'lost' }
    if (kind === 'my_chat_member') return { kind: 'none' }
    if (event.from !== undefined && this.owners.has(event.from.id)) {
      // Nobody waits for an answer to an edit or in the messages of a channel.
      return { kind: kind === 'message' && !direct ? 'owner' : 'none' }
    }
    if (this.owners.has(event.chat.id)) return { kind: 'none' }
    const known = PrivateSchema.safeParse(update[kind]).data
    if (known === undefined) return { kind: 'lost' }
    return { kind: 'file', text: JSON.stringify({ update_id: id, [kind]: known }) }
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
    let job: Promise<unknown>
    if (this.working) {
      // The last job hangs. A second one would hang too.
      for (const item of items) this.loseItem(item, 'time')
      if (this.savingGap !== undefined) return
      job = within(this.limitMs * GAP_SHARE, this.saveGap())
    } else {
      job = this.limited(items)
    }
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
    for (const item of items) this.loseItem(item, 'time')
    await within(this.limitMs * GAP_SHARE, this.saveGap())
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
    // Drafts count too, and places of the two kinds are not exchanged.
    const places = { messages: this.maxFiles, members: MEMBER_PLACES }
    let room = MAX_ALL_BYTES
    const occupy = ({ member, bytes }: Held): void => {
      places[member ? 'members' : 'messages']--
      room -= bytes
    }
    for (const one of this.held.values()) occupy(one)
    const there: Item[] = []
    const fresh: Item[] = []
    for (const item of items) {
      const name = `${item.id}.json`
      if (this.held.has(name) && (await this.isLeft(name))) {
        there.push(item)
      } else if (this.held.has(name)) {
        this.loseItem(item, 'failed')
      } else if (item.bytes > MAX_FILE_BYTES) {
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
    try {
      await link(this.draftOf(item), join(this.dir, name))
    } catch (err) {
      if (errorCode(err) !== 'EEXIST' || !(await this.isLeft(name))) throw err
    }
    await rm(this.draftOf(item))
    this.held.set(name, { bytes: item.bytes, member: item.member }) // not its text
  }

  /** Whether the file of that name may stand for its update. */
  private async isLeft(name: string): Promise<boolean> {
    try {
      return isOurs(await lstat(join(this.dir, name)))
    } catch (err) {
      return errorCode(err) === 'ENOENT' // it was there: the reader has just taken it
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
  private async openGap(): Promise<void> {
    const text = await readStart(join(this.dir, GAP), GAP_BYTES + 1, isOurs)
    const said = text !== undefined && Buffer.byteLength(text) === GAP_BYTES ? parsed(GapSchema, text) : undefined
    if (said !== undefined) {
      this.gap = said
      return
    }
    // Not from 0: the reader must not take a new loss for one it has seen. If it
    // is broken, what it said is itself a loss, and may have been about the bot.
    const seen = (await this.readSeen()) ?? 0
    const broken = text !== undefined
    const next: Gap = { n: broken ? seen + 1 : seen, update_id: 0, member: broken }
    await this.writeGap(next)
    this.gap = next
  }

  /** One at a time. A failure keeps the loss in memory for the next update. */
  private saveGap(): Promise<boolean> {
    if (this.savingGap === undefined && this.lost.n === 0) return Promise.resolve(true)
    this.savingGap ??= this.saveAllLost()
    return this.savingGap
  }

  private async saveAllLost(): Promise<boolean> {
    try {
      while (this.lost.n > 0) await this.saveLost() // more may be lost meanwhile
      return true
    } catch {
      this.counts.failed++
      return false
    } finally {
      this.savingGap = undefined
    }
  }

  private async saveLost(): Promise<void> {
    // What is lost from here on is of the next write.
    const taken = this.lost
    this.lost = { n: 0, update_id: 0, member: false }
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

  private async writeGap(gap: Gap): Promise<void> {
    const bytes = Buffer.from(JSON.stringify(gap).padEnd(GAP_BYTES))
    const file = await openAs(isOurs, join(this.dir, GAP), constants.O_WRONLY | constants.O_CREAT)
    try {
      for (let done = 0; done < bytes.length;) {
        const { bytesWritten } = await file.write(bytes, done, bytes.length - done, done)
        if (bytesWritten <= 0) throw new Error('nothing was written')
        done += bytesWritten
      }
      await file.truncate(GAP_BYTES)
      await file.sync()
    } finally {
      await file.close()
    }
  }

  // ── The mark `owner` ──────────────────────────────────────────────────

  /**
   * The only place that makes or removes the mark, one step after the other.
   * Every stretch of waiting gets its mark first and loses it then, also when
   * the handler was faster than the disk.
   */
  private async syncOwner(): Promise<void> {
    if (this.marking) return
    this.marking = true
    const path = join(this.dir, OWNER)
    try {
      this.inherited ??= await isThere(path)
      for (;;) {
        const { marked, stretch } = this
        if (this.inherited) {
          if (!this.settled) break
          // Whoever waits now takes it over, with the time it has.
          this.inherited = false
          this.marked = stretch ?? { since: 0 }
          this.made = stretch
        } else if (marked !== undefined && (this.waiting.size === 0 || marked !== stretch)) {
          await rm(path, { force: true })
          this.marked = undefined
        } else if (marked === undefined && stretch !== undefined && stretch !== this.made) {
          await this.makeMark(path, new Date(stretch.since))
          this.marked = stretch
          this.made = stretch
        } else {
          break
        }
      }
    } catch {
      this.counts.failed++ // the next update tries again
    } finally {
      this.marking = false
    }
  }

  private async makeMark(path: string, since: Date): Promise<void> {
    await rm(path, { force: true }) // of an attempt that failed halfway
    const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW
    const file = await open(path, flags, 0o600)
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
