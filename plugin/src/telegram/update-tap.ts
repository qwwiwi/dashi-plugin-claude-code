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
//   owner             there while a private message of the owner waits to be
//                     handed to the session; its time is that of the first one.
//
// Everything here gives way to the owner: no method throws, take() returns at
// once, done() within a limit. What cannot be left becomes a number in gap.json.

import { constants } from 'fs'
import { lstat, open, readdir, rename, rm } from 'fs/promises'
import { isAbsolute, join, resolve } from 'path'
import { z } from 'zod'

import type { AppConfig } from '../config.js'
import type { Logger } from '../log.js'

const VERSION = 2
const WRITE_LIMIT_MS = 2_000
// After a write that took too long: what is left for the note about it.
const GAP_LIMIT_MS = 500
const MAX_FILE_BYTES = 256 * 1024
const MAX_ALL_BYTES = 32 * 1024 * 1024
// Places above max_files: who added the bot matters more than one more message.
const MEMBER_PLACES = 200
const GAP_BYTES = 256
const LOG_EVERY_MS = 60_000
const PARALLEL = 8

const TAP = 'tap.json'
const GAP = 'gap.json'
const SEEN = 'gap.seen'
const OWNER = 'owner'
const LEFT = /^\d+\.json$/
const DRAFT = /^\.(\d+|tap)\.json$/

const KINDS = ['message', 'edited_message', 'channel_post', 'edited_channel_post', 'my_chat_member'] as const
const SHARED: ReadonlySet<string> = new Set(['group', 'supergroup', 'channel'])

const EventSchema = z.object({
  chat: z.object({ id: z.number(), type: z.string() }),
  from: z.object({ id: z.number() }).optional(),
})
// The whole of what may be known about a private chat: zod drops the rest.
const PrivateSchema = z.object({
  message_id: z.number().optional(),
  date: z.number(),
  chat: z.object({ id: z.number(), type: z.literal('private') }),
  from: z.object({
    id: z.number(),
    is_bot: z.boolean(),
    first_name: z.string(),
    last_name: z.string().optional(),
    username: z.string().optional(),
  }),
})
const GapSchema = z.object({ n: z.number().int(), update_id: z.number().int(), member: z.boolean() })
const SeenSchema = z.union([z.number(), z.object({ n: z.number() }).transform((seen) => seen.n)])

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

/** Who waits for the session: updates by number, albums by their key. */
export interface OwnerWaiting {
  ownerWaits(key: number | string): void
  ownerHanded(key: number | string): void
}

export interface UpdateTapOptions {
  limitMs?: number
  now?: () => number
  // Test seam: a disk that hangs.
  writeDraft?: (path: string, text: string) => Promise<void>
}

type TapSettings = Pick<AppConfig, 'allowed_user_ids' | 'bot_id' | 'update_tap'>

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

async function readRegular(path: string): Promise<string | undefined> {
  let file
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return undefined
    throw err
  }
  try {
    return await file.readFile('utf8')
  } finally {
    await file.close()
  }
}

function parsed<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, text: string): T | undefined {
  try {
    return schema.safeParse(JSON.parse(text)).data
  } catch {
    return undefined
  }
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

/** The tap, or undefined when it is not configured or its folder is not safe. */
export async function startUpdateTap(
  config: TapSettings, log: Logger, options: UpdateTapOptions = {},
): Promise<UpdateTap | undefined> {
  if (config.update_tap === undefined) return undefined
  const { dir, max_files } = config.update_tap
  const limitMs = options.limitMs ?? WRITE_LIMIT_MS
  const problem = await within(limitMs, folderProblem(dir).then((found) => ({ found })))
  if (problem === undefined || problem.found !== undefined) {
    log.warn('update tap is off for this start', { folder: problem?.found ?? 'no answer from the disk' })
    return undefined
  }
  const tap = new UpdateTap(resolve(dir), max_files, config, log, options)
  tap.take([])
  await tap.done()
  return tap
}

export class UpdateTap implements OwnerWaiting {
  private readonly owners: ReadonlySet<number>
  private readonly botId: number
  private readonly limitMs: number
  private readonly now: () => number
  private readonly writeDraft: (path: string, text: string) => Promise<void>
  private readonly startedAt: number

  private prepared = false
  // The one job on the disk; it may outlive its limit, `current` does not.
  private working = false
  private current: Promise<void> | undefined
  // Sizes of files that wait, so that each is asked for only once.
  private sizes = new Map<string, number>()

  private readonly lost = { n: 0, update_id: 0, member: false }
  private savingGap: Promise<boolean> | undefined

  private readonly waiting = new Set<number | string>()
  private waitingSince = 0
  private marked: boolean | undefined
  private marking = false
  private settled = false

  private counts: Record<Reason, number> = { limit: 0, size: 0, time: 0, failed: 0 }
  private loggedAt = Number.NEGATIVE_INFINITY

  constructor(
    private readonly dir: string,
    private readonly maxFiles: number,
    config: TapSettings,
    private readonly log: Logger,
    options: UpdateTapOptions,
  ) {
    this.owners = new Set(config.allowed_user_ids)
    this.botId = config.bot_id
    this.limitMs = options.limitMs ?? WRITE_LIMIT_MS
    this.now = options.now ?? Date.now
    this.writeDraft = options.writeDraft ?? writeDurably
    this.startedAt = Math.floor(this.now() / 1000)
  }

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
      if (verdict.kind === 'owner') this.ownerWaits(id)
      if (verdict.kind === 'lost') this.lose(id, member, 'failed')
      if (verdict.kind === 'file') {
        items.push({ id, member, text: verdict.text, bytes: Buffer.byteLength(verdict.text), state: 'pending' })
      }
    }
    void this.syncOwner()
    if (items.length > 0 || this.lost.n > 0 || !this.prepared) this.begin(items)
    this.report()
  }

  ownerWaits(key: number | string): void {
    if (this.waiting.size === 0) this.waitingSince = this.now()
    this.waiting.add(key)
    void this.syncOwner()
  }

  ownerHanded(key: number | string): void {
    if (this.waiting.delete(key)) void this.syncOwner()
  }

  /**
   * A round of updates is handled. `complete`: Telegram had no more of them.
   * Only then a mark that a crash has left is known to be old.
   */
  roundOver(complete: boolean): void {
    if (!complete || this.settled) return
    this.settled = true
    void this.syncOwner()
  }

  // ── What becomes of an update ─────────────────────────────────────────

  private judge(update: Record<string, unknown>, id: number): Verdict {
    const kind = KINDS.find((name) => update[name] !== undefined)
    if (kind === undefined) return { kind: 'none' }
    const event = EventSchema.safeParse(update[kind]).data
    if (event === undefined) return { kind: 'lost' } // no guess about whose it is
    if (SHARED.has(event.chat.type)) return { kind: 'file', text: JSON.stringify(update) }
    if (event.chat.type !== 'private') return { kind: 'lost' }
    if (kind !== 'my_chat_member') {
      // Handlers take no edited messages: nobody waits for an answer to them.
      if (event.from !== undefined && this.owners.has(event.from.id)) {
        return { kind: kind === 'message' ? 'owner' : 'none' }
      }
      if (this.owners.has(event.chat.id)) return { kind: 'none' }
    }
    const known = PrivateSchema.safeParse(update[kind]).data
    if (known === undefined) return { kind: 'lost' }
    return { kind: 'file', text: JSON.stringify({ update_id: id, [kind]: known }) }
  }

  private lose(id: number, member: boolean, reason: Reason): void {
    this.lost.n++
    this.lost.update_id = Math.max(this.lost.update_id, id) // writes fail in any order
    this.lost.member ||= member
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
      job = within(GAP_LIMIT_MS, this.saveGap())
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
    if (await within(this.limitMs, work.then(() => true))) return
    for (const item of items) this.loseItem(item, 'time')
    await within(GAP_LIMIT_MS, this.saveGap())
  }

  private async work(items: readonly Item[]): Promise<void> {
    try {
      if (!this.prepared) await this.prepare()
    } catch {
      this.counts.failed++ // the next update tries again
    }
    try {
      if (items.length > 0) await this.leave(items)
    } catch {
      // Told apart by their state below.
    }
    for (const item of items) this.loseItem(item, 'failed')
    if (this.lost.n > 0) await this.saveGap()
  }

  private async prepare(): Promise<void> {
    for (const name of await readdir(this.dir)) {
      if (DRAFT.test(name)) await rm(join(this.dir, name), { force: true })
    }
    // Before tap.json: whoever sees the version finds the rest of the contract.
    if (!(await this.saveGap())) throw new Error('no gap.json')
    const draft = join(this.dir, `.${TAP}`)
    const said = { version: VERSION, bot_id: this.botId, started_at: this.startedAt }
    await writeDurably(draft, JSON.stringify(said))
    await rename(draft, join(this.dir, TAP))
    await this.syncFolder()
    this.prepared = true
  }

  private async leave(items: readonly Item[]): Promise<void> {
    await this.look()
    let files = this.sizes.size
    let bytes = 0
    for (const size of this.sizes.values()) bytes += size
    const there: Item[] = []
    const fresh: Item[] = []
    for (const item of items) {
      if (this.sizes.has(`${item.id}.json`)) {
        there.push(item)
      } else if (item.bytes > MAX_FILE_BYTES) {
        this.loseItem(item, 'size')
      } else if (files >= this.maxFiles + (item.member ? MEMBER_PLACES : 0) || bytes + item.bytes > MAX_ALL_BYTES) {
        this.loseItem(item, 'limit')
      } else {
        fresh.push(item)
        files++
        bytes += item.bytes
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
          await rename(this.draftOf(item), join(this.dir, `${item.id}.json`))
          this.sizes.set(`${item.id}.json`, item.bytes)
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

  private draftOf(item: Item): string {
    return join(this.dir, `.${item.id}.json`)
  }

  /** Brings `sizes` up to date: the reader deletes what it has taken. */
  private async look(): Promise<void> {
    const sizes = new Map<string, number>()
    const names = (await readdir(this.dir)).filter((name) => LEFT.test(name))
    await eachOf(names, async (name) => {
      const known = this.sizes.get(name)
      try {
        sizes.set(name, known ?? (await lstat(join(this.dir, name))).size)
      } catch (err) {
        if (errorCode(err) !== 'ENOENT') throw err
      }
    })
    this.sizes = sizes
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

  /** One at a time. A failure keeps the loss in memory for the next update. */
  private saveGap(): Promise<boolean> {
    this.savingGap ??= this.writeGap()
      .then(
        () => true,
        () => {
          this.counts.failed++
          return false
        },
      )
      .finally(() => {
        this.savingGap = undefined
      })
    return this.savingGap
  }

  private async writeGap(): Promise<void> {
    do await this.writeGapOnce()
    while (this.lost.n > 0) // more may have been lost meanwhile
  }

  private async writeGapOnce(): Promise<void> {
    const path = join(this.dir, GAP)
    const text = await readRegular(path)
    const seenText = await readRegular(join(this.dir, SEEN))
    const seen = seenText === undefined ? undefined : parsed(SeenSchema, seenText)
    let before: Gap | undefined
    if (text === undefined) {
      // Not from 0: the reader must not take a new loss for one it has seen.
      before = { n: seen ?? 0, update_id: 0, member: false }
    } else {
      before = Buffer.byteLength(text) === GAP_BYTES ? parsed(GapSchema, text) : undefined
      if (before !== undefined && this.lost.n === 0) return
      // Broken: what it said is itself a loss, and may have been about a member.
      before ??= { n: (seen ?? 0) + 1, update_id: 0, member: true }
    }
    const { n, update_id, member } = this.lost
    const next: Gap = {
      n: before.n + n,
      update_id: n > 0 ? update_id : before.update_id,
      member: member || (before.member && before.n !== seen),
    }
    const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o600)
    try {
      await file.write(JSON.stringify(next).padEnd(GAP_BYTES), 0)
      await file.truncate(GAP_BYTES)
      await file.sync()
    } finally {
      await file.close()
    }
    this.lost.n -= n
    if (this.lost.n > 0) return
    this.lost.update_id = 0
    this.lost.member = false
  }

  // ── The mark `owner` ──────────────────────────────────────────────────

  private async syncOwner(): Promise<void> {
    if (this.marking) return
    this.marking = true
    const path = join(this.dir, OWNER)
    try {
      this.marked ??= await lstat(path).then(() => true, () => false)
      for (;;) {
        const wanted = this.waiting.size > 0
        if (wanted === this.marked || (!wanted && !this.settled)) break
        if (wanted) await this.makeMark(path, new Date(this.waitingSince))
        else await rm(path, { force: true })
        this.marked = wanted
      }
    } catch {
      this.counts.failed++ // the next update tries again
    } finally {
      this.marking = false
    }
  }

  private async makeMark(path: string, since: Date): Promise<void> {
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
