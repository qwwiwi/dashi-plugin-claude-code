// The update tap: updates of groups and channels as files for another program.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import type { AppConfig } from '../../src/config.js'
import type { Logger } from '../../src/log.js'
import { startUpdateTap, type UpdateTap, type UpdateTapOptions } from '../../src/telegram/update-tap.js'

const OWNER = 164795011
const STRANGER = 700100
const GROUP = { id: -1001, type: 'supergroup', title: 'Секретный чат' }

let root: string
let dir: string
let lines: Array<{ msg: string; ctx: Record<string, unknown> | undefined }>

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
})

afterEach(() => {
  chmodSync(dir, 0o700)
  rmSync(root, { recursive: true, force: true })
})

function settings(max_files = 100, at = dir): Pick<AppConfig, 'allowed_user_ids' | 'bot_id' | 'update_tap'> {
  return { bot_id: 42, allowed_user_ids: [OWNER], update_tap: { dir: at, max_files } }
}

async function started(max = 100, options: UpdateTapOptions = {}): Promise<UpdateTap> {
  const tap = await startUpdateTap(settings(max), log, options)
  if (tap === undefined) throw new Error('the tap did not start')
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
const drafts = (): string[] => readdirSync(dir).filter((n) => n.startsWith('.'))
const read = (name: string): unknown => JSON.parse(readFileSync(join(dir, name), 'utf8'))
const gap = (): unknown => read('gap.json')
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
    for (const name of ['tap.json', 'gap.json']) expect(statSync(join(dir, name)).mode & 0o777).toBe(0o600)
    expect(readdirSync(dir).sort()).toEqual(['gap.json', 'tap.json'])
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

  test('of my_chat_member of a private chat only who and when', async () => {
    const tap = await started()
    await put(tap, member(13, { id: STRANGER, type: 'private', first_name: 'Имя' }, STRANGER))
    expect(read('13.json')).toEqual({
      update_id: 13,
      my_chat_member: {
        date: 9, chat: { id: STRANGER, type: 'private' },
        from: { id: STRANGER, is_bot: false, first_name: 'Имя', last_name: 'Фамилия', username: 'login' },
      },
    })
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

  test('a repeated update never replaces its file', async () => {
    const tap = await started()
    await put(tap, group(21, 'первый'))
    await put(tap, group(21, 'второй'))
    const again = await started()
    await put(again, group(21, 'третий'))
    expect(read('21.json')).toEqual(group(21, 'первый'))
    expect(left()).toEqual(['21.json'])
    expect(gap()).toEqual({ n: 0, update_id: 0, member: false })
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

describe('a slow disk', () => {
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
    tap.roundOver(true)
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

  test('a mark of a crash keeps its time until nothing more can come', async () => {
    writeFileSync(mark(), '')
    utimesSync(mark(), 1000, 1000)
    const tap = await started()
    tap.take([dm(1, OWNER)])
    tap.ownerHanded(1)
    tap.roundOver(false) // a full batch: more messages may wait in Telegram
    await new Promise((r) => setTimeout(r, 20))
    expect(statSync(mark()).mtimeMs).toBe(1_000_000)
    tap.roundOver(true)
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
