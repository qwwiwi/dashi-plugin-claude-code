// The update tap: what happens in groups and channels, as files for another
// program on this machine. Only one program may ask Telegram for updates of a
// bot, and that is this plugin; the session never sees these messages.
//
// One idea carries it: any loss or doubt ends the epoch, and a new epoch makes
// the reader ask every chat for its consent anew. So nothing is counted,
// repeated or repaired here.
//
//   <epoch>-<n>.json   one batch of getUpdates; n is 1, 2, 3 … without gaps
//   <epoch>-0.json     the epoch has begun; an empty batch
//   .<name>            a draft, not for the reader
//   .lock              locked by the kernel for as long as this process lives
//
// There is only one job on the disk at a time, and a new epoch waits until the
// last one is through. So a file of an old epoch that comes late is still
// earlier than file 0 of the next one, and it cannot replace anything: no name
// is used twice. The folder may be replaced under a running tap; it is looked at
// around every file, and another one is checked and locked like at the start.

import { Database } from 'bun:sqlite'
import { randomBytes } from 'crypto'
import { constants } from 'fs'
import { lstat, open, readdir, rename, rm, type FileHandle } from 'fs/promises'
import { isAbsolute, join, resolve } from 'path'
import { z } from 'zod'

import { resolveVerifiedOwnerIds, type AppConfig } from '../config.js'
import type { Logger } from '../log.js'

const VERSION = 3
const LOCK = '.lock'
// The longest the poller waits for the disk after one batch. Disks that hang
// cost it once: until the late job is through, no other one is begun.
const LIMIT_MS = 1_000
const START_LIMIT_MS = 4_000
// Telegram keeps updates for 24 hours. Who was away for about as long cannot
// know what was dropped.
const AWAY_MS = 23 * 60 * 60 * 1_000

// Drafts of ours, and everything that version 2 has left here.
const OLD =
  /^(\.[0-9a-f]{16}-\d+\.json|\.?\d+\.json|\.?tap\.json|\.?gap\.json|\.tap\.off|tap\.alive|gap\.seen|\.?owner)$/

const KINDS = ['message', 'edited_message', 'channel_post', 'edited_channel_post', 'my_chat_member'] as const
const UpdateSchema = z.object({ update_id: z.number().int() }).passthrough()
const EventSchema = z.object({
  // Direct messages of a channel come as a supergroup with this flag.
  chat: z.object({
    id: z.number(),
    type: z.enum(['private', 'group', 'supergroup', 'channel']),
    is_direct_messages: z.boolean().optional(),
  }),
  // The whole of what may be known about a stranger: zod drops the rest.
  from: z.object({
    id: z.number(),
    first_name: z.string().optional(),
    last_name: z.string().optional(),
    username: z.string().optional(),
  }).optional(),
})

interface Epoch {
  readonly id: string
  /** The number of the next file. */
  n: number
  over: boolean
}

/** What the tap needs of a disk. Tests give one that fails or hangs. */
export interface Disk {
  readdir(dir: string): Promise<string[]>
  open(path: string, flags: number, mode: number): Promise<Pick<FileHandle, 'writeFile' | 'sync' | 'close'>>
  rename(from: string, to: string): Promise<void>
}

export interface UpdateTapOptions {
  disk?: Disk
  limitMs?: number
  now?: () => number
}

type TapConfig = Pick<AppConfig, 'allowed_user_ids' | 'bot_id' | 'owner_chat_ids' | 'update_tap'>

/** A reason that may be logged: fixed words, no path, name or text. */
class Reason extends Error {}

function codeOf(err: unknown): string | undefined {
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

/** A folder that was checked, and its lock. */
interface Held {
  readonly lock: Database
  /** Which folder and which lock file: another one at the same path is not ours. */
  readonly id: string
}

async function folderId(dir: string): Promise<string> {
  const folder = await lstat(dir).catch(() => undefined)
  if (!folder?.isDirectory()) throw new Reason('not a folder')
  if (folder.uid !== process.getuid?.() || (folder.mode & 0o777) !== 0o700) throw new Reason('not ours alone: mode 0700 is needed')
  return `${folder.dev}:${folder.ino}`
}

async function isHeld(dir: string, held: Held): Promise<boolean> {
  try {
    const folder = await folderId(dir)
    const lock = await lstat(join(dir, LOCK))
    return held.id === `${folder} ${lock.dev}:${lock.ino}`
  } catch {
    return false
  }
}

/**
 * Checks the folder, locks it and clears it of old files. The lock is one of
 * the kernel, by way of an empty database that nobody writes to: it ends with
 * the process, however that dies.
 */
async function prepare(dir: string): Promise<Held> {
  if (!isAbsolute(dir)) throw new Reason('no absolute path')
  const folder = await folderId(resolve(dir)) // resolve: a slash at the end would follow a link
  const path = join(dir, LOCK)
  const file = await open(path, constants.O_RDONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
  const found = await file.stat().finally(() => file.close())
  if (!found.isFile() || found.uid !== process.getuid?.()) throw new Reason('its lock is not a file of ours')
  const lock = new Database(path)
  try {
    lock.exec('PRAGMA journal_mode = MEMORY; BEGIN EXCLUSIVE') // no second file
  } catch (err) {
    lock.close()
    throw codeOf(err) === 'SQLITE_BUSY' ? new Reason('in use by another process') : err
  }
  const held = { lock, id: `${folder} ${found.dev}:${found.ino}` }
  if (!(await isHeld(resolve(dir), held))) {
    lock.close()
    throw new Reason('replaced')
  }
  // A file that stays is of no known form to the reader, which is a doubt too.
  const old = (await readdir(dir)).filter((name) => OLD.test(name))
  await Promise.all(old.map((name) => rm(join(dir, name), { force: true }).catch(() => undefined)))
  return held
}

/** The tap, or undefined when it is not configured or its folder cannot be used. */
export async function startUpdateTap(
  config: TapConfig, log: Logger, options: UpdateTapOptions = {},
): Promise<UpdateTap | undefined> {
  if (config.update_tap === undefined) return undefined
  const off = (reason: string): undefined => {
    log.warn('update tap is off for this start', { reason })
    return undefined
  }
  const { dir, max_files } = config.update_tap
  const owners = new Set(resolveVerifiedOwnerIds(config))
  if (owners.size === 0) return off('who the owner is cannot be told: owner_chat_ids is missing')
  const ready = prepare(dir).catch((err: unknown) => (err instanceof Reason ? err.message : 'its files cannot be made'))
  const held = await within(START_LIMIT_MS, ready)
  if (held === undefined) void ready.then((late) => typeof late !== 'string' && late.lock.close())
  if (held === undefined || typeof held === 'string') return off(held ?? 'no answer from the disk')
  const tap = new UpdateTap(resolve(dir), max_files, config.bot_id, owners, held, log, options)
  tap.take([]) // file 0, before anything is confirmed to Telegram
  await tap.done()
  return tap
}

/** Everything here gives way to the owner: nothing throws, and done() has a limit. */
export class UpdateTap {
  private readonly disk: Disk
  private readonly limitMs: number
  private readonly now: () => number
  private epoch: Epoch | undefined
  /** The job on the disk; it may outlive its limit, `waiting` does not. */
  private job: Promise<void> | undefined
  private waiting: Promise<void> | undefined
  private lastRound: number
  private closed = false
  /** What was logged since the last batch that went well: said only once. */
  private said: string | undefined

  constructor(
    private readonly dir: string,
    private readonly maxFiles: number,
    private readonly bot: number,
    private readonly owners: ReadonlySet<number>,
    // Must stay referenced: the lock ends when this is collected.
    private held: Held | undefined,
    private readonly log: Logger,
    options: UpdateTapOptions,
  ) {
    this.disk = options.disk ?? { readdir: (path) => readdir(path), open, rename }
    this.limitMs = options.limitMs ?? LIMIT_MS
    this.now = options.now ?? Date.now
    this.lastRound = this.now()
  }

  /** While true, the updates given to take() may not be confirmed to Telegram. */
  get busy(): boolean {
    return this.waiting !== undefined
  }

  /** Resolves when the last batch is on the disk or its epoch has ended. */
  async done(): Promise<void> {
    await this.waiting
  }

  /**
   * One round of getUpdates, an empty one too. The texts are made here, before a
   * handler can change an update; the disk works on its own.
   */
  take(updates: readonly unknown[]): void {
    const now = this.now()
    if (Math.abs(now - this.lastRound) > AWAY_MS) this.end('away for too long')
    this.lastRound = now
    const texts: string[] = []
    for (const update of updates) {
      try {
        const text = this.textOf(update)
        if (text !== undefined) texts.push(text)
      } catch {
        this.end('an update that cannot be read') // no guess about whose it is
      }
    }
    if (this.epoch !== undefined && texts.length === 0) return
    if (this.job !== undefined) return this.end('no answer from the disk')
    const epoch = (this.epoch ??= { id: randomBytes(8).toString('hex'), n: 0, over: false })
    const job = this.write(epoch, texts).catch((err: unknown) => {
      this.end(err instanceof Reason ? err.message : 'a file cannot be written', codeOf(err), epoch)
    })
    this.job = job.then(() => { this.job = undefined })
    this.waiting = within(this.limitMs, job.then(() => true)).then((inTime) => {
      if (inTime !== true) this.end('no answer from the disk', undefined, epoch)
      this.waiting = undefined
    })
  }

  /** Something was or may have been lost. The next round begins a new epoch. */
  end(reason: string, code?: string, epoch: Epoch | undefined = this.epoch): void {
    if (epoch?.over !== true && this.said !== reason) {
      this.said = reason
      this.log.warn('update tap: updates may be missing, a new epoch follows', { reason, ...(code !== undefined ? { code } : {}) })
    }
    if (epoch !== undefined) epoch.over = true
    if (this.epoch === epoch) this.epoch = undefined
  }

  /** Frees the folder; a process that ends does the same. */
  close(): void {
    if (this.epoch !== undefined) this.epoch.over = true
    this.closed = true
    this.held?.lock.close()
    this.held = undefined
  }

  /** What the reader gets of an update; undefined when it is not for the reader. */
  private textOf(raw: unknown): string | undefined {
    const update = UpdateSchema.parse(raw)
    const kind = KINDS.find((name) => update[name] !== undefined)
    if (kind === undefined) return undefined
    const { chat, from } = EventSchema.parse(update[kind])
    if (chat.type !== 'private' && chat.is_direct_messages !== true) return JSON.stringify(raw)
    if (kind === 'my_chat_member' || this.owners.has(chat.id)) return undefined
    if (from === undefined) throw new Error('nobody wrote it')
    if (this.owners.has(from.id)) return undefined
    return JSON.stringify({ update_id: update.update_id, [kind]: { chat: { id: from.id, type: 'private' }, from } })
  }

  private async write(epoch: Epoch, texts: readonly string[]): Promise<void> {
    if (epoch.n === 0) {
      if (!(await this.holds())) await this.holdAnew()
      await this.put(epoch, [])
    }
    if (texts.length > 0) await this.put(epoch, texts)
    this.said = undefined
  }

  private async holds(): Promise<boolean> {
    return this.held !== undefined && (await isHeld(this.dir, this.held))
  }

  /** The folder is another one than before: all that the start does to one. */
  private async holdAnew(): Promise<void> {
    this.held?.lock.close()
    this.held = undefined
    const held = await prepare(this.dir)
    if (this.closed) held.lock.close()
    else this.held = held
  }

  private async put(epoch: Epoch, texts: readonly string[]): Promise<void> {
    if (!(await this.holds())) throw new Reason('its folder was replaced')
    // Drafts count too: what cannot be removed takes a place.
    const there = (await this.disk.readdir(this.dir)).filter((name) => name.endsWith('.json'))
    if (there.length >= this.maxFiles) throw new Reason('max_files')
    const name = `${epoch.id}-${epoch.n}.json`
    const draft = join(this.dir, `.${name}`)
    try {
      const file = await this.disk.open(
        draft, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600,
      )
      try {
        const head = JSON.stringify({ v: VERSION, bot: this.bot, epoch: epoch.id, n: epoch.n })
        await file.writeFile(`${head.slice(0, -1)},"updates":[${texts.join(',')}]}`)
        await file.sync()
      } finally {
        await file.close()
      }
      if (!(await this.holds())) throw new Reason('its folder was replaced')
      if (epoch.over) throw new Reason('too late')
      await this.disk.rename(draft, join(this.dir, name))
      epoch.n++
    } catch (err) {
      await rm(draft, { force: true }).catch(() => undefined)
      throw err
    }
  }
}
