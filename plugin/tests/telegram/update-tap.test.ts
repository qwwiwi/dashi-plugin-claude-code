// The update tap: updates of groups and channels as files for another program.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { execFileSync, spawn } from 'child_process'
import { createHash } from 'crypto'
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  watch,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import type { AppConfig } from '../../src/config.js'
import type { Logger } from '../../src/log.js'
import { startUpdateTap, type UpdateTap, type UpdateTapOptions } from '../../src/telegram/update-tap.js'
import { breakFiles, writeOnly } from '../helpers/file-handle.js'

const OWNER = 164795011
const STRANGER = 700100
const COLLEAGUE = 700200
const GROUP = { id: -1001, type: 'supergroup', title: 'Секретный чат' }

let root: string
let dir: string
let lines: Array<{ msg: string; ctx: Record<string, unknown> | undefined }>
let repair: Array<() => void>
let running: UpdateTap[]

const log: Logger = {
  debug: (msg, ctx) => void lines.push({ msg, ctx }),
  info: (msg, ctx) => void lines.push({ msg, ctx }),
  warn: (msg, ctx) => void lines.push({ msg, ctx }),
  error: (msg, ctx) => void lines.push({ msg, ctx }),
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'dashi-tap-'))
  dir = join(root, 'updates')
  mkdirSync(dir, { mode: 0o700 })
  lines = []
  repair = []
  running = []
})

afterEach(() => {
  for (const back of repair) back()
  stopAll()
  chmodSync(dir, 0o700)
  rmSync(root, { recursive: true, force: true })
})

type Settings = Pick<AppConfig, 'allowed_user_ids' | 'bot_id' | 'owner_chat_ids' | 'update_tap'>

function settings(max_files = 100, at = dir): Settings {
  return { bot_id: 42, allowed_user_ids: [OWNER], update_tap: { dir: at, max_files } }
}

/** The lock of a folder ends with its process; here it is one process for all. */
function stopAll(): void {
  for (const tap of running.splice(0)) tap.close()
}

async function started(max = 100, options: UpdateTapOptions = {}, more: Partial<Settings> = {}): Promise<UpdateTap> {
  stopAll()
  const tap = await startUpdateTap({ ...settings(max), ...more }, log, options)
  if (tap === undefined) throw new Error('the tap did not start')
  running.push(tap)
  return tap
}

function from(id: number): Record<string, unknown> {
  return { id, is_bot: false, first_name: 'Имя', last_name: 'Фамилия', username: 'login', language_code: 'ru' }
}

function group(update_id: number, text = 'слова', kind = 'message'): Record<string, unknown> {
  return { update_id, [kind]: { message_id: update_id, date: 1, chat: GROUP, from: from(STRANGER), text } }
}

function dm(update_id: number, who: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    update_id,
    message: { message_id: 7, date: 5, chat: { id: who, type: 'private', first_name: 'Имя' }, from: from(who), text: 'личное', ...extra },
  }
}

function member(update_id: number, chat: Record<string, unknown> = GROUP, who = OWNER): Record<string, unknown> {
  return {
    update_id,
    my_chat_member: {
      chat, from: from(who), date: 9,
      old_chat_member: { status: 'left' }, new_chat_member: { status: 'member' },
    },
  }
}

async function put(tap: UpdateTap, ...updates: unknown[]): Promise<void> {
  tap.take(updates)
  await tap.done()
}

const left = (): string[] => readdirSync(dir).filter((n) => /^\d+\.json$/.test(n)).sort()
const drafts = (): string[] => readdirSync(dir).filter((n) => /^\.(\d+|tap)\.json$/.test(n))
const read = (name: string): unknown => JSON.parse(readFileSync(join(dir, name), 'utf8'))
const gap = (): unknown => read('gap.json')
const pause = (ms = 30): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function until(met: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !met(); i++) await new Promise((r) => setTimeout(r, 5))
  expect(met()).toBe(true)
}

describe('start', () => {
  test('without the key there is no tap and no trace', async () => {
    const { update_tap: _, ...plain } = settings()
    expect(await startUpdateTap(plain, log)).toBeUndefined()
    expect(readdirSync(dir)).toEqual([])
    expect(lines).toEqual([])
  })

  test('tap.json and an empty gap.json appear, private and complete', async () => {
    await started(100, { now: () => 1_766_750_000_900 })
    expect(read('tap.json')).toEqual({ version: 2, bot_id: 42, started_at: 1_766_750_000 })
    expect(gap()).toEqual({ n: 0, update_id: 0, member: false })
    expect(statSync(join(dir, 'gap.json')).size).toBe(256)
    expect(readdirSync(dir).sort()).toEqual(['.gap.json', '.lock', 'gap.json', 'tap.alive', 'tap.json'])
    for (const name of readdirSync(dir)) expect(statSync(join(dir, name)).mode & 0o777).toBe(0o600)
  })

  test.each([
    ['missing', () => join(root, 'nowhere')],
    ['a link', () => { symlinkSync(dir, join(root, 'link')); return join(root, 'link') }],
    ['a link with a slash', () => { symlinkSync(dir, join(root, 'link')); return `${join(root, 'link')}/` }],
    ['a file', () => { writeFileSync(join(root, 'file'), '', { mode: 0o700 }); return join(root, 'file') }],
    ['open to others', () => { chmodSync(dir, 0o755); return dir }],
    ['of another user', () => '/'],
    ['relative', () => 'updates'],
    ['empty', () => ''],
  ])('a folder that is %s turns the tap off with one line', async (_name, make) => {
    const at = make()
    expect(await startUpdateTap(settings(100, at), log)).toBeUndefined()
    expect(lines.length).toBe(1)
    expect(JSON.stringify(lines)).not.toContain(root)
    expect(readdirSync(dir)).toEqual([])
  })

  test('a folder of another bot stays as it is, the tap is off with one line', async () => {
    const said = '{"version": 2, "bot_id": 43, "started_at": 1}'
    writeFileSync(join(dir, 'tap.json'), said)
    expect(await startUpdateTap(settings(), log)).toBeUndefined()
    expect(readFileSync(join(dir, 'tap.json'), 'utf8')).toBe(said)
    expect(readdirSync(dir)).toEqual(['tap.json'])
    expect(lines.length).toBe(1)
  })

  test('a new start of the same bot renews tap.json', async () => {
    await started(100, { now: () => 1000_000 })
    await started(100, { now: () => 2000_000 })
    expect(read('tap.json')).toEqual({ version: 2, bot_id: 42, started_at: 2000 })
  })

  test.each([
    ['tap.json cannot be replaced', () => mkdirSync(join(dir, 'tap.json'))],
    ['tap.json is too long to be ours', () => writeFileSync(join(dir, 'tap.json'), '{"bot_id": 43}'.padEnd(5000))],
    ['tap.json is a link', () => { writeFileSync(join(root, 'far'), '{}'); symlinkSync(join(root, 'far'), join(dir, 'tap.json')) }],
    ['gap.json has another name elsewhere', () => { writeFileSync(join(root, 'far'), ''); linkSync(join(root, 'far'), join(dir, 'gap.json')) }],
    ['gap.json is a pipe', () => { execFileSync('mkfifo', [join(dir, 'gap.json')]) }],
    ['the disk is full', async () => {
      repair.push(await breakFiles('sync', async () => { throw new Error('ENOSPC') }))
    }],
  ])('%s: no header, so no tap, with one line', async (_name, make) => {
    await make()
    expect(await startUpdateTap(settings(), log)).toBeUndefined()
    expect(lines.length).toBe(1)
    expect(JSON.stringify(lines)).not.toContain(root)
    expect(left()).toEqual([])
  })

  test('a disk that hangs at the start: the tap is off and publishes no header later', async () => {
    let free = (): void => {}
    const hangs = new Promise<void>((resolve) => { free = resolve })
    repair.push(await breakFiles('sync', async (sync, args) => { await hangs; return sync(...args) }))
    expect(await startUpdateTap(settings(), log, { startLimitMs: 40, limitMs: 40 })).toBeUndefined()
    expect(lines.length).toBe(1)
    free()
    await pause()
    expect(existsSync(join(dir, 'tap.json'))).toBe(false)
  })

  test('what came while the tap was off is an unknown loss for the next start, whatever kept it off', async () => {
    const offNote = join(root, 'update-tap.off')
    await started(100, { offNote })
    stopAll()
    chmodSync(dir, 0o755)
    expect(await startUpdateTap(settings(), log, { offNote })).toBeUndefined()
    chmodSync(dir, 0o700)
    await started(100, { offNote })
    expect(gap()).toEqual({ n: 1, update_id: 0, member: true })
    await started(100, { offNote })
    expect(gap()).toEqual({ n: 1, update_id: 0, member: true })
  })

  test('a header that gets there too late is taken away again', async () => {
    let syncs = 0
    let free = (): void => {}
    const hangs = new Promise<void>((resolve) => { free = resolve })
    // The fourth is that of the folder, after both gap files and the draft.
    repair.push(await breakFiles('sync', async (sync, args) => { if (++syncs >= 4) await hangs; return sync(...args) }))
    expect(await startUpdateTap(settings(), log, { startLimitMs: 60 })).toBeUndefined()
    expect(existsSync(join(dir, 'tap.json'))).toBe(true)
    free()
    await until(() => !existsSync(join(dir, 'tap.json')))
    await started() // the folder is free again
  })

  test('drafts of a crash go away, files that wait stay', async () => {
    writeFileSync(join(dir, '.5.json'), 'half')
    writeFileSync(join(dir, '4.json'), '{"update_id":4}')
    await started()
    expect(drafts()).toEqual([])
    expect(left()).toEqual(['4.json'])
  })
})

describe('what is left', () => {
  test.each(['message', 'edited_message', 'channel_post', 'edited_channel_post'])(
    '%s of a chat as Telegram sent it, mode 0600', async (kind) => {
      const tap = await started()
      const update = group(10, 'привет 👋 \ud800', kind)
      await put(tap, update)
      expect(read('10.json')).toEqual(update)
      expect(statSync(join(dir, '10.json')).mode & 0o777).toBe(0o600)
      expect(drafts()).toEqual([])
      expect(gap()).toEqual({ n: 0, update_id: 0, member: false })
    })

  test('my_chat_member of a chat as it is', async () => {
    const tap = await started()
    await put(tap, member(11))
    expect(read('11.json')).toEqual(member(11))
  })

  test('of a private message of a stranger only who and when', async () => {
    const tap = await started()
    await put(tap, dm(12, STRANGER, { photo: [{}], reply_to_message: { text: 'цитата' }, caption: 'подпись' }))
    expect(read('12.json')).toEqual({
      update_id: 12,
      message: {
        message_id: 7, date: 5, chat: { id: STRANGER, type: 'private' },
        from: { id: STRANGER, is_bot: false, first_name: 'Имя', last_name: 'Фамилия', username: 'login' },
      },
    })
  })

  test('my_chat_member of a private chat is not written at all', async () => {
    const tap = await started()
    await put(
      tap,
      member(13, { id: STRANGER, type: 'private', first_name: 'Имя' }, STRANGER),
      member(14, { id: OWNER, type: 'private', first_name: 'Имя' }),
      member(15, { ...GROUP, is_direct_messages: true }, STRANGER),
    )
    expect(left()).toEqual([])
    expect(gap()).toEqual({ n: 0, update_id: 0, member: false })
  })

  test.each(['message', 'edited_message', 'channel_post', 'edited_channel_post'])(
    '%s in the direct messages of a channel is private: only who and when', async (kind) => {
      const tap = await started()
      const chat = { id: -1002, type: 'supergroup', title: 'Канал', is_direct_messages: true }
      const event = { message_id: 7, date: 5, chat, direct_messages_topic: { topic_id: 1 }, text: 'личное', caption: 'личное' }
      await put(tap, { update_id: 12, [kind]: { ...event, from: from(STRANGER) } }, { update_id: 13, [kind]: { ...event, from: from(OWNER) } })
      expect(read('12.json')).toEqual({
        update_id: 12,
        [kind]: {
          message_id: 7, date: 5, chat: { id: -1002, type: 'private' },
          from: { id: STRANGER, is_bot: false, first_name: 'Имя', last_name: 'Фамилия', username: 'login' },
        },
      })
      expect(left()).toEqual(['12.json'])
      expect(existsSync(join(dir, 'owner'))).toBe(false) // the session does not get these
      expect(gap()).toEqual({ n: 0, update_id: 0, member: false })
    })

  test('the owner is whom owner_chat_ids names, another allowed user is not', async () => {
    const boss = 700300
    const tap = await started(100, {}, { allowed_user_ids: [OWNER, COLLEAGUE], owner_chat_ids: [OWNER, boss] })
    await put(tap, dm(1, COLLEAGUE), dm(2, OWNER), dm(3, boss))
    expect(left()).toEqual(['1.json'])
    expect(readFileSync(join(dir, '1.json'), 'utf8')).not.toContain('личное')
    tap.ownerHanded(2)
    tap.ownerHanded(3)
    await pause()
    expect(existsSync(join(dir, 'owner'))).toBe(false) // the colleague is not waited for
  })

  test('several allowed users and no owner_chat_ids: the tap is off with one line, the folder is not to be trusted', async () => {
    await started()
    stopAll()
    const many = { ...settings(), allowed_user_ids: [OWNER, COLLEAGUE] }
    expect(await startUpdateTap(many, log)).toBeUndefined()
    expect(lines.length).toBe(1)
    expect(JSON.stringify(lines)).not.toContain(String(OWNER))
    expect(existsSync(join(dir, 'tap.json'))).toBe(false)
    await started(100, {}, { ...many, owner_chat_ids: [OWNER] })
    expect(gap()).toEqual({ n: 1, update_id: 0, member: true }) // nobody knows what came meanwhile
  })

  test('nothing of the owner in private, and nothing of other kinds', async () => {
    const tap = await started()
    const edited = { update_id: 15, edited_message: dm(15, OWNER).message }
    const byBot = { update_id: 16, message: { message_id: 1, date: 1, chat: { id: OWNER, type: 'private' }, from: { id: 42, is_bot: true, first_name: 'b' } } }
    await put(tap, dm(14, OWNER), edited, byBot, { update_id: 17, callback_query: { id: 'x', from: from(OWNER) } }, { update_id: 18, guest_message: group(18).message })
    expect(left()).toEqual([])
    expect(gap()).toEqual({ n: 0, update_id: 0, member: false })
  })

  test('an update that cannot be understood is a gap, not a file', async () => {
    const tap = await started()
    await put(tap, { update_id: 19, message: { chat: { id: 1, type: 'new-kind' }, text: 'слова' } }, { update_id: 20, message: null })
    expect(left()).toEqual([])
    expect(gap()).toEqual({ n: 2, update_id: 20, member: false })
  })

  test('a repeated update is there already, also after a restart', async () => {
    const tap = await started()
    await put(tap, group(21), dm(22, STRANGER))
    const inode = statSync(join(dir, '21.json')).ino
    await put(tap, group(21), dm(22, STRANGER))
    const again = await started()
    await put(again, group(21), dm(22, STRANGER))
    expect(statSync(join(dir, '21.json')).ino).toBe(inode)
    expect(left()).toEqual(['21.json', '22.json'])
    expect(gap()).toEqual({ n: 0, update_id: 0, member: false })
  })

  test.each([
    ['empty', '', 0o600],
    ['of another text and the same length', JSON.stringify(group(1, 'слива')), 0o600],
    ['of another length', JSON.stringify(group(1, 'другие слова')), 0o600],
    ['open to others', JSON.stringify(group(1)), 0o644],
  ])('a file of that name that is %s is a loss and stays as it is', async (_name, text, mode) => {
    writeFileSync(join(dir, '1.json'), text)
    chmodSync(join(dir, '1.json'), mode)
    const tap = await started()
    await put(tap, group(1), group(2))
    expect(gap()).toEqual({ n: 1, update_id: 1, member: false })
    expect(readFileSync(join(dir, '1.json'), 'utf8')).toBe(text)
    expect(read('2.json')).toEqual(group(2))
  })

  test('what has the name of an update but is no file of ours is a loss and stays as it is', async () => {
    const far = join(root, 'far')
    writeFileSync(far, 'чужое')
    symlinkSync(far, join(dir, '1.json'))
    linkSync(far, join(dir, '2.json'))
    mkdirSync(join(dir, '3.json'))
    const tap = await started()
    await put(tap, group(1), group(2), group(3), group(4))
    expect(gap()).toEqual({ n: 3, update_id: 3, member: false })
    expect(readFileSync(far, 'utf8')).toBe('чужое')
    expect(lstatSync(join(dir, '1.json')).isSymbolicLink()).toBe(true)
    expect(statSync(join(dir, '3.json')).isDirectory()).toBe(true)
    expect(read('4.json')).toEqual(group(4))
    expect(drafts()).toEqual([])
  })

  test('a file that appears during the write is not replaced', async () => {
    const tap = await started(100, {
      writeDraft: async (path, text) => {
        writeFileSync(path, text)
        if (path.endsWith('.1.json')) writeFileSync(join(dir, '1.json'), 'раньше')
        if (path.endsWith('.2.json')) symlinkSync(join(root, 'far'), join(dir, '2.json'))
      },
    })
    await put(tap, group(1), group(2), group(3))
    expect(readFileSync(join(dir, '1.json'), 'utf8')).toBe('раньше')
    expect(lstatSync(join(dir, '2.json')).isSymbolicLink()).toBe(true)
    expect(gap()).toEqual({ n: 2, update_id: 2, member: false })
    expect(statSync(join(dir, '3.json')).nlink).toBe(1)
    expect(drafts()).toEqual([])
  })
})

describe('limits', () => {
  test('messages stop at max_files, my_chat_member has 200 more places', async () => {
    const tap = await started(2)
    await put(tap, group(1), group(2), group(3), member(4))
    expect(left()).toEqual(['1.json', '2.json', '4.json'])
    expect(gap()).toEqual({ n: 1, update_id: 3, member: false })
    await put(tap, ...Array.from({ length: 200 }, (_, i) => member(100 + i)))
    expect(left().length).toBe(202)
    expect(gap()).toEqual({ n: 2, update_id: 299, member: true })
  })

  test('it goes on when the reader has made room', async () => {
    const tap = await started(1)
    await put(tap, group(1), group(2))
    rmSync(join(dir, '1.json'))
    await put(tap, group(3))
    expect(left()).toEqual(['3.json'])
  })

  test('one file takes 256 KB at most, all of them 32 MB', async () => {
    const tap = await started(1000)
    const empty = Buffer.byteLength(JSON.stringify(group(1, '')))
    await put(tap, group(1, 'x'.repeat(256 * 1024 - empty)), group(2, 'x'.repeat(256 * 1024 - empty + 1)))
    expect(left()).toEqual(['1.json'])
    for (let i = 0; i < 126; i++) writeFileSync(join(dir, `${1000 + i}.json`), Buffer.alloc(256 * 1024))
    await put(tap, group(3, 'x'.repeat(256 * 1024 - empty)), group(4, ''))
    expect(existsSync(join(dir, '3.json'))).toBe(true)
    expect(existsSync(join(dir, '4.json'))).toBe(false)
    expect(gap()).toEqual({ n: 2, update_id: 4, member: false })
  })
})

describe('separate places', () => {
  test('news about the bot take no place of messages, also after a restart', async () => {
    const tap = await started(2)
    await put(tap, member(1), member(2), member(3))
    await put(tap, group(4))
    const again = await started(2)
    await put(again, group(5), group(6), member(7))
    expect(left()).toEqual(['1.json', '2.json', '3.json', '4.json', '5.json', '7.json'])
    expect(gap()).toEqual({ n: 1, update_id: 6, member: false })
  })

  test('and have 200 places, not those of messages', async () => {
    const tap = await started(100)
    await put(tap, ...Array.from({ length: 201 }, (_, i) => member(1000 + i)), group(5000))
    expect(left().length).toBe(201)
    expect(gap()).toEqual({ n: 1, update_id: 1200, member: true })
  })

  test('a draft that cannot be removed takes a place', async () => {
    const tap = await started(1, {
      // Neither to be published nor to be removed.
      writeDraft: async (path) => { mkdirSync(path); writeFileSync(join(path, 'x'), '') },
    })
    await put(tap, group(1))
    await put(tap, group(2))
    await put(tap, group(3))
    expect(drafts()).toEqual(['.1.json'])
    expect(gap()).toEqual({ n: 3, update_id: 3, member: false })
  })
})

describe('the gap', () => {
  test('works in place when no new file can be made', async () => {
    const tap = await started()
    const inode = statSync(join(dir, 'gap.json')).ino
    chmodSync(dir, 0o500)
    await put(tap, group(1), member(2), group(3))
    expect(gap()).toEqual({ n: 3, update_id: 3, member: true })
    expect(statSync(join(dir, 'gap.json')).ino).toBe(inode)
    expect(statSync(join(dir, 'gap.json')).size).toBe(256)
  })

  test('member stays until gap.seen holds the same n, also over a restart', async () => {
    const tap = await started()
    chmodSync(dir, 0o500)
    await put(tap, member(1))
    chmodSync(dir, 0o700)
    writeFileSync(join(dir, 'gap.seen'), '0')
    const again = await started()
    chmodSync(dir, 0o500)
    await put(again, group(2))
    expect(gap()).toEqual({ n: 2, update_id: 2, member: true })
    chmodSync(dir, 0o700)
    writeFileSync(join(dir, 'gap.seen'), '2\n')
    chmodSync(dir, 0o500)
    await put(again, group(3))
    expect(gap()).toEqual({ n: 3, update_id: 3, member: false })
  })

  test('gap.seen may be an object too', async () => {
    const tap = await started()
    chmodSync(dir, 0o500)
    await put(tap, member(1))
    chmodSync(dir, 0o700)
    writeFileSync(join(dir, 'gap.seen'), '{"n": 1}')
    chmodSync(dir, 0o500)
    await put(tap, group(2))
    expect(gap()).toEqual({ n: 2, update_id: 2, member: false })
  })

  test('a loss that cannot be written is kept and written with the next update', async () => {
    const tap = await started()
    rmSync(join(dir, 'gap.json'))
    mkdirSync(join(dir, 'gap.json'))
    chmodSync(dir, 0o500)
    await put(tap, member(1), group(2))
    chmodSync(dir, 0o700)
    rmSync(join(dir, 'gap.json'), { recursive: true })
    await put(tap, dm(3, OWNER))
    expect(gap()).toEqual({ n: 2, update_id: 2, member: true })
  })

  test('a missing gap.json never repeats a number the reader has seen', async () => {
    writeFileSync(join(dir, 'gap.seen'), '7')
    await started()
    expect(gap()).toEqual({ n: 7, update_id: 0, member: false })
  })

  test('a broken gap.json counts as a loss that nobody knows', async () => {
    writeFileSync(join(dir, 'gap.seen'), '7')
    writeFileSync(join(dir, 'gap.json'), '{"n": 9')
    await started()
    expect(gap()).toEqual({ n: 8, update_id: 0, member: true })
    expect(statSync(join(dir, 'gap.json')).size).toBe(256)
  })
})

describe('the gap on a disk that fails', () => {
  const tooBig = (id: number): Record<string, unknown> => group(id, 'x'.repeat(300 * 1024))

  test('short writes are finished', async () => {
    const tap = await started()
    repair.push(await breakFiles('write', (write, args) => writeOnly(5, write, args)))
    await put(tap, tooBig(1))
    expect(gap()).toEqual({ n: 1, update_id: 1, member: false })
    expect(statSync(join(dir, 'gap.json')).size).toBe(256)
  })

  test('a write of nothing is a failure: the loss is kept', async () => {
    const tap = await started()
    const back = await breakFiles('write', async () => ({ bytesWritten: 0 }))
    repair.push(back)
    await put(tap, tooBig(1))
    back()
    await put(tap)
    expect(gap()).toEqual({ n: 1, update_id: 1, member: false })
  })

  test('a write that breaks in the middle counts nothing twice', async () => {
    const tap = await started()
    await put(tap, tooBig(1))
    const back = await breakFiles('write', async (write, args) => { await writeOnly(8, write, args); throw new Error('EIO') })
    repair.push(back)
    await put(tap, tooBig(2))
    back()
    await put(tap)
    expect(gap()).toEqual({ n: 2, update_id: 2, member: false })
  })

  test('a loss during the write does not disappear and does not become one about the bot', async () => {
    const tap = await started(100, { limitMs: 40 })
    let free = (): void => {}
    const hangs = new Promise<void>((resolve) => { free = resolve })
    repair.push(await breakFiles('write', async (write, args) => { await hangs; return write(...args) }))
    await put(tap, { update_id: 1, my_chat_member: null })
    await put(tap, tooBig(2))
    writeFileSync(join(dir, 'gap.seen'), '1') // the reader has the first one
    free()
    await until(() => (gap() as { n: number }).n === 2)
    expect(gap()).toEqual({ n: 2, update_id: 2, member: false })
  })

  test('gap.json with a second name is refused, the loss is kept', async () => {
    const tap = await started()
    const before = readFileSync(join(dir, 'gap.json'), 'utf8')
    linkSync(join(dir, 'gap.json'), join(root, 'second'))
    await put(tap, tooBig(1))
    expect(readFileSync(join(root, 'second'), 'utf8')).toBe(before)
    rmSync(join(root, 'second'))
    await put(tap)
    expect(gap()).toEqual({ n: 1, update_id: 1, member: false })
  })

  test.each([
    ['a pipe', (at: string) => void execFileSync('mkfifo', [at])],
    ['a link', (at: string) => { writeFileSync(join(root, 'far'), '1'); symlinkSync(join(root, 'far'), at) }],
    ['a folder', (at: string) => mkdirSync(at)],
    ['too long', (at: string) => writeFileSync(at, `1${' '.repeat(1024 * 1024)}`)],
  ])('gap.seen that is %s is no answer and stops nothing', async (_name, make) => {
    const tap = await started()
    await put(tap, { update_id: 1, my_chat_member: null })
    make(join(dir, 'gap.seen'))
    await put(tap, tooBig(2))
    expect(gap()).toEqual({ n: 2, update_id: 2, member: true })
  })

  test('a gap.json that has grown is made anew', async () => {
    writeFileSync(join(dir, 'gap.json'), '{"n": 3, "update_id": 1, "member": false}'.padEnd(1024 * 1024))
    await started()
    expect(gap()).toEqual({ n: 1, update_id: 0, member: true })
    expect(statSync(join(dir, 'gap.json')).size).toBe(256)
  })
})

describe('one of the two gap files is always whole', () => {
  const tooBig = (id: number): Record<string, unknown> => group(id, 'x'.repeat(300 * 1024))
  const some = { n: 30, update_id: 9, member: false }
  const lay = (name: string, text: string): void => writeFileSync(join(dir, name), text, { mode: 0o600 })
  const whole = (one: object): string => JSON.stringify(one).padEnd(256)
  const copied = (one: typeof some, sum = createHash('sha256').update(JSON.stringify(Object.values(one))).digest('hex').slice(0, 16)): string =>
    whole({ ...one, sum })

  test.each([1, 2])('a crash in write %i of a loss forgets nothing of what was counted', async (nth) => {
    lay('gap.json', whole(some))
    lay('gap.seen', '6')
    const tap = await started(100, { limitMs: 100 })
    let writes = 0
    const back = await breakFiles('write', (write, args) => {
      if (++writes < nth) return write(...args)
      return writes === nth ? writeOnly(9, write, args).then(() => new Promise(() => {})) : new Promise(() => {})
    })
    repair.push(back)
    await put(tap, tooBig(10))
    back()
    await started()
    // One more than in the copy: tap.json was away, so something may be missing.
    expect(gap()).toMatchObject({ n: nth === 1 ? 31 : 32, member: true })
    expect(read('.gap.json')).toMatchObject(gap() as object)
  })

  test.each([
    ['gap.json is broken, the copy has it all', '{"n": 3', copied({ ...some, n: 31 }), { ...some, n: 31 }],
    ['a write was cut before gap.json had it', whole(some), '{"n": 3', { ...some, n: 31, member: true }],
    ['a copy partly of the write before is no copy', whole(some), copied({ ...some, n: 39 }, 'x'), { ...some, n: 31, member: true }],
    ['the copy is newer', whole(some), copied({ ...some, n: 31 }), { ...some, n: 31 }],
    ['gap.json says more', whole(some), copied({ ...some, n: 5 }), some],
    ['both are broken', '{', '{', { n: 7, update_id: 0, member: true }],
  ])('%s', async (_name, main, copy, wanted) => {
    lay('gap.json', main)
    lay('.gap.json', copy)
    lay('gap.seen', '6')
    await started()
    expect(gap()).toEqual(wanted)
  })
})

describe('a loss that cannot be written', () => {
  const tooBig = (id: number): Record<string, unknown> => group(id, 'x'.repeat(300 * 1024))
  const header = (): boolean => existsSync(join(dir, 'tap.json'))
  const age = (): number => Date.now() - statSync(join(dir, 'tap.alive')).mtimeMs

  test('takes tap.json away at once; it comes back without any update when the loss is written', async () => {
    const tap = await started(100, { beatMs: 30 })
    const before = read('tap.json')
    const back = await breakFiles('write', async () => { throw new Error('EIO') })
    repair.push(back)
    await put(tap, tooBig(1))
    expect(header()).toBe(false)
    await pause(100)
    expect(header()).toBe(false)
    back()
    await until(header)
    expect(gap()).toEqual({ n: 1, update_id: 1, member: false })
    expect(read('tap.json')).toEqual(before)
  })

  test('a write that hangs takes it away too, within the limit of the batch', async () => {
    const tap = await started(100, { limitMs: 100 })
    repair.push(await breakFiles('write', () => new Promise(() => {})))
    await put(tap, tooBig(1))
    expect(header()).toBe(false)
  })

  test('is not forgotten by a restart', async () => {
    const tap = await started()
    const back = await breakFiles('write', async () => { throw new Error('EIO') })
    repair.push(back)
    await put(tap, tooBig(1))
    back()
    await started()
    expect(header()).toBe(true)
    expect(gap()).toEqual({ n: 1, update_id: 0, member: true })
    await started()
    expect(gap()).toEqual({ n: 1, update_id: 0, member: true })
  })

  test('where tap.json cannot be taken away either, tap.alive grows old; it is renewed again afterwards', async () => {
    const tap = await started(100, { beatMs: 20 })
    utimesSync(join(dir, 'tap.alive'), 1000, 1000)
    await until(() => age() < 1000)
    linkSync(join(dir, 'gap.json'), join(root, 'second')) // refused as gap.json
    chmodSync(dir, 0o500)
    await put(tap, tooBig(1))
    await pause()
    utimesSync(join(dir, 'tap.alive'), 1000, 1000)
    await pause(100)
    expect(header()).toBe(true)
    expect(age()).toBeGreaterThan(1000_000)
    chmodSync(dir, 0o700)
    await until(() => !header())
    rmSync(join(root, 'second'))
    await until(() => header() && age() < 1000)
    expect(gap()).toEqual({ n: 1, update_id: 1, member: false })
  })
})

describe('two bots on one folder', () => {
  test('of two that start at the same time one gets it, and the header is of the one that writes', async () => {
    for (let round = 0; round < 10; round++) {
      const taps = await Promise.all([101, 202].map((bot_id) =>
        startUpdateTap({ ...settings(), bot_id }, log, { lockWaitMs: 0 })))
      const winner = taps[0] !== undefined ? 101 : 202
      expect(taps.filter((tap) => tap !== undefined).length).toBe(1)
      expect(read('tap.json')).toMatchObject({ bot_id: winner })
      for (const tap of taps) tap?.close()
      for (const name of readdirSync(dir)) rmSync(join(dir, name))
    }
  })

  test('the folder is taken while another process has it, and free when that is killed', async () => {
    const program = `
      import { startUpdateTap } from ${JSON.stringify(join(import.meta.dir, '../../src/telegram/update-tap.ts'))}
      const quiet = () => {}
      const tap = await startUpdateTap(${JSON.stringify(settings())}, { debug: quiet, info: quiet, warn: quiet, error: quiet })
      console.log(tap === undefined ? 'off' : 'on')
      setInterval(() => tap, 1000)`
    const other = spawn(process.execPath, ['-e', program], { stdio: ['ignore', 'pipe', 'inherit'] })
    repair.push(() => void other.kill('SIGKILL'))
    expect(String(await new Promise((said) => { other.stdout.once('data', said) })).trim()).toBe('on')
    const before = readFileSync(join(dir, 'tap.json'), 'utf8')
    expect(await startUpdateTap(settings(), log, { lockWaitMs: 100 })).toBeUndefined()
    expect(readFileSync(join(dir, 'tap.json'), 'utf8')).toBe(before)
    expect(lines.length).toBe(1)
    setTimeout(() => other.kill('SIGKILL'), 100)
    await started() // waits for a process that is about to end
  })

  test('a number that is not that of the token writes no header', async () => {
    expect(await startUpdateTap(settings(), log, { realBotId: 43 })).toBeUndefined()
    expect(readdirSync(dir)).toEqual([])
    expect(lines.length).toBe(1)
  })
})

describe('a slow disk', () => {
  test('the poller waits a second at most, gap.json included', async () => {
    const tap = await started(100, { writeDraft: () => new Promise(() => {}) })
    repair.push(await breakFiles('write', () => new Promise(() => {})))
    for (const id of [1, 2, 3]) {
      const begun = performance.now()
      await put(tap, group(id))
      expect(performance.now() - begun).toBeLessThan(1050)
    }
  })

  test('a loss is not confirmed while gap.json of the batch before is still on its way', async () => {
    const tap = await started(100, { limitMs: 400 })
    let free = (): void => {}
    const hangs = new Promise<void>((resolve) => { free = resolve })
    repair.push(await breakFiles('write', async (write, args) => { await hangs; return write(...args) }))
    await put(tap, group(1, 'x'.repeat(300 * 1024))) // its loss does not get to the disk in time
    setTimeout(free, 150)
    await put(tap, group(2))
    expect(gap()).toMatchObject({ n: 2, update_id: 2 })
    expect(existsSync(join(dir, 'tap.json'))).toBe(true)
  })

  test('no text is made before the handlers of the batch have had their turn', async () => {
    const tap = await started()
    const said: string[] = []
    const slow = group(1)
    const message = slow.message as Record<string, unknown>
    slow.message = { ...message, toJSON: () => { said.push('text'); return message } }
    tap.take([slow, dm(2, OWNER)])
    said.push('handled')
    tap.ownerHanded(2)
    await tap.done()
    expect(said[0]).toBe('handled')
    expect(read('1.json')).toEqual(group(1))
  })

  test('a write has its limit, then it is a gap; what hangs is not waited for again', async () => {
    let free = (): void => {}
    const tap = await started(100, {
      limitMs: 40,
      writeDraft: () => new Promise((resolve) => { free = () => resolve() }),
    })
    const begun = performance.now()
    await put(tap, group(1))
    expect(performance.now() - begun).toBeLessThan(1000)
    expect(gap()).toEqual({ n: 1, update_id: 1, member: false })
    tap.take([member(2)])
    await tap.done()
    expect(gap()).toEqual({ n: 2, update_id: 2, member: true })
    free()
    await new Promise((r) => setTimeout(r, 30))
    // It came too late: nobody may find a file that was reported as lost.
    expect(left()).toEqual([])
    expect(tap.busy).toBe(false)
  })
})

describe('the owner waits', () => {
  const mark = (): string => join(dir, 'owner')

  test('the mark has the time of the first message and goes with the last', async () => {
    let clock = 1_766_750_000_000
    const tap = await started(100, { now: () => clock })
    tap.roundOver()
    tap.take([dm(1, OWNER)])
    await until(() => existsSync(mark()))
    clock += 60_000
    tap.take([dm(2, OWNER)])
    tap.ownerHanded(1)
    await new Promise((r) => setTimeout(r, 20))
    expect(statSync(mark()).mtimeMs).toBe(1_766_750_000_000)
    expect(statSync(mark()).size).toBe(0)
    expect(statSync(mark()).mode & 0o777).toBe(0o600)
    tap.ownerHanded(2)
    await until(() => !existsSync(mark()))
    expect(left()).toEqual([])
  })

  test('chats, strangers, edits and the pins of the bot make no mark', async () => {
    const tap = await started()
    const pin = { update_id: 4, message: { message_id: 1, date: 1, chat: { id: OWNER, type: 'private' }, from: { id: 42, is_bot: true, first_name: 'b' } } }
    await put(tap, group(1), dm(2, STRANGER), member(3), pin, { update_id: 5, edited_message: dm(5, OWNER).message })
    await new Promise((r) => setTimeout(r, 20))
    expect(existsSync(mark())).toBe(false)
    expect(existsSync(join(dir, 'other'))).toBe(false)
  })

  test('the mark of this run goes when all is handed over, however full the batch was', async () => {
    const tap = await started()
    tap.take([dm(1, OWNER)])
    await until(() => existsSync(mark()))
    tap.ownerHanded(1)
    await until(() => !existsSync(mark()))
  })

  test('a mark of a crash keeps its time until the first round is handled', async () => {
    writeFileSync(mark(), '')
    utimesSync(mark(), 1000, 1000)
    const tap = await started()
    tap.take([dm(1, OWNER), dm(2, OWNER)])
    tap.ownerHanded(1)
    await pause()
    expect(statSync(mark()).mtimeMs).toBe(1_000_000)
    tap.ownerHanded(2)
    await pause()
    expect(statSync(mark()).mtimeMs).toBe(1_000_000)
    tap.roundOver()
    await until(() => !existsSync(mark()))
  })

  test('a handler that is faster than the disk leaves no mark, and the next wait has its own time', async () => {
    let clock = 1_766_750_000_000
    const tap = await started(100, { now: () => clock })
    tap.roundOver()
    let free = (): void => {}
    const hangs = new Promise<void>((resolve) => { free = resolve })
    repair.push(await breakFiles('utimes', async (utimes, args) => { await hangs; return utimes(...args) }))
    tap.take([dm(1, OWNER)])
    tap.ownerHanded(1)
    clock += 60_000
    tap.take([dm(2, OWNER)])
    await pause()
    free()
    await until(() => existsSync(mark()) && statSync(mark()).mtimeMs === clock)
    tap.ownerHanded(2)
    await until(() => !existsSync(mark()))
    await pause()
    expect(existsSync(mark())).toBe(false)
  })

  test('no mark appears once the session has the message, however slow the disk is', async () => {
    const tap = await started()
    tap.roundOver()
    let free = (): void => {}
    const hangs = new Promise<void>((resolve) => { free = resolve })
    repair.push(await breakFiles('utimes', async (utimes, args) => { await hangs; return utimes(...args) }))
    const seen: string[] = []
    const watcher = watch(dir, (_event, name) => { if (name === 'owner') seen.push(name) })
    repair.push(() => watcher.close())
    tap.take([dm(1, OWNER)])
    await pause()
    expect(existsSync(mark())).toBe(false) // not before it has its time
    tap.ownerHanded(1)
    free()
    await pause(100)
    expect(seen).toEqual([])
    expect(readdirSync(dir)).not.toContain('.owner')
  })

  test('a mark that was made only in part does not stay', async () => {
    const tap = await started()
    tap.roundOver()
    const back = await breakFiles('utimes', async () => { throw new Error('EIO') })
    repair.push(back)
    tap.take([dm(1, OWNER)])
    await pause()
    tap.ownerHanded(1)
    await pause()
    back()
    await put(tap)
    await until(() => !existsSync(mark()))
  })

  test('every part that waits has its own number, and only the owner gets one', async () => {
    const tap = await started()
    tap.roundOver()
    const first = tap.ownerWaits(OWNER)
    const second = tap.ownerWaits(OWNER)
    expect(tap.ownerWaits(STRANGER)).toBeUndefined()
    if (first === undefined || second === undefined) throw new Error('the owner is not known')
    tap.ownerHanded(first)
    await pause()
    expect(existsSync(mark())).toBe(true)
    tap.ownerHanded(second)
    await until(() => !existsSync(mark()))
  })
})

test('the log has counts only, and one line a minute', async () => {
  let clock = 1_766_750_000_000
  const tap = await started(1, { now: () => clock })
  await put(tap, group(1), group(2, 'тайна'), group(3))
  await put(tap, group(4))
  expect(lines.length).toBe(1)
  clock += 61_000
  await put(tap)
  expect(lines.map((l) => l.ctx)).toEqual([{ limit: 2, size: 0, time: 0, failed: 0 }, { limit: 1, size: 0, time: 0, failed: 0 }])
  const all = JSON.stringify(lines)
  for (const word of ['тайна', 'Секретный', 'login', String(STRANGER), root]) expect(all).not.toContain(word)
})

test('no link of the folder is followed', async () => {
  const tap = await started()
  const target = join(root, 'target')
  writeFileSync(target, 'чужое')
  rmSync(join(dir, 'gap.json'))
  symlinkSync(target, join(dir, 'gap.json'))
  symlinkSync(target, join(dir, '1.json'))
  await put(tap, group(1), group(2, 'x'.repeat(300 * 1024)))
  expect(readFileSync(target, 'utf8')).toBe('чужое')
  expect(lstatSync(join(dir, '1.json')).isSymbolicLink()).toBe(true)
})
