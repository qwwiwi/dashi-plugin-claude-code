// Contract of version 3: one file per batch, any loss is a new epoch.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { createLogger } from '../../src/log.js'
import { startUpdateTap, type Disk, type UpdateTap, type UpdateTapOptions } from '../../src/telegram/update-tap.js'
import { STEPS, diskThat, type Step } from '../helpers/tap-disk.js'

const OWNER = 164795011
const BOT = 123456789
const NAME = /^([0-9a-f]{16})-(\d+)\.json$/

let root: string
let dir: string
let printed: string
let running: Array<UpdateTap | undefined>

const log = createLogger('test', {
  stream: { write: (text: string) => { printed += text; return true } } as unknown as NodeJS.WritableStream,
})
const lines = (): string[] => printed.split('\n').filter((line) => line !== '')

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'dashi-tap-'))
  dir = join(root, 'updates')
  mkdirSync(dir, { mode: 0o700 })
  printed = ''
  running = []
})
afterEach(() => {
  for (const tap of running) tap?.close()
  rmSync(root, { recursive: true, force: true })
})

async function tryStart(options: UpdateTapOptions = {}, config: Record<string, unknown> = {}): Promise<UpdateTap | undefined> {
  const tap = await startUpdateTap(
    { bot_id: BOT, allowed_user_ids: [OWNER], update_tap: { dir, max_files: 100 }, ...config } as Parameters<typeof startUpdateTap>[0],
    log, options,
  )
  running.push(tap)
  return tap
}
async function start(options: UpdateTapOptions = {}, max_files = 100): Promise<UpdateTap> {
  const tap = await tryStart(options, { update_tap: { dir, max_files } })
  if (tap === undefined) throw new Error(`off: ${printed}`)
  return tap
}
async function round(tap: UpdateTap, ...updates: unknown[]): Promise<void> {
  tap.take(updates)
  await tap.done()
}

interface Batch { v: number; bot: number; epoch: string; n: number; updates: Array<{ update_id: number }> }
/** By epoch, the update numbers of file 0, 1, 2 …; fails at a gap, a draft or a name that does not fit. */
function epochs(): Map<string, number[][]> {
  const found = new Map<string, number[][]>()
  const batches = readdirSync(dir).filter((name) => name !== '.lock').map((name): Batch => {
    const batch = JSON.parse(readFileSync(join(dir, name), 'utf8')) as Batch
    expect(name).toMatch(NAME)
    expect(name).toBe(`${batch.epoch}-${batch.n}.json`)
    expect([batch.v, batch.bot]).toEqual([3, BOT])
    return batch
  })
  for (const batch of batches.sort((a, b) => a.n - b.n)) {
    const files = found.get(batch.epoch) ?? []
    expect(batch.n).toBe(files.length)
    found.set(batch.epoch, [...files, batch.updates.map((u) => u.update_id)])
  }
  return found
}
const inEpochs = (): number[][][] => [...epochs().values()].sort((a, b) => (a.flat()[0] ?? 0) - (b.flat()[0] ?? 0))

const said = (id: number, chat: object, more: object = {}): Record<string, unknown> => ({
  update_id: id,
  message: {
    message_id: id, date: 1, chat, text: 'секрет',
    from: { id: 7, is_bot: false, first_name: 'Имя', username: 'login', language_code: 'ru' }, ...more,
  },
})
const GROUP = { id: -100, type: 'supergroup', title: 'Чат' }
const PRIVATE = { id: 7, type: 'private', first_name: 'Имя' }

describe('what is written', () => {
  test('without the key nothing happens', async () => {
    expect(await tryStart({}, { update_tap: undefined })).toBeUndefined()
    expect([readdirSync(dir), printed]).toEqual([[], ''])
  })

  test('file 0 is there when the start is through, each start is an epoch of its own', async () => {
    (await start()).close()
    expect(inEpochs()).toEqual([[[]]])
    await start()
    expect(epochs().size).toBe(2)
    for (const name of readdirSync(dir)) expect(statSync(join(dir, name)).mode & 0o777).toBe(0o600)
    expect(printed).toBe('')
  })

  test('one file per batch with something in it, as Telegram sent it', async () => {
    const tap = await start()
    const batch = [said(1, GROUP), said(2, GROUP, { rich_message: { blocks: [1] } })]
    const sent = structuredClone(batch)
    tap.take(batch)
    Object.assign(batch[1]?.message as object, { text: 'дописано обработчиком', photo: [] }) // as rich-inbound does
    await tap.done()
    await round(tap)
    await round(tap, { update_id: 3, callback_query: { id: 'x' } })
    await round(tap, said(4, GROUP))
    expect(inEpochs()).toEqual([[[], [1, 2], [4]]])
    const [first] = readdirSync(dir).filter((name) => name.endsWith('-1.json'))
    expect((JSON.parse(readFileSync(join(dir, first ?? ''), 'utf8')) as Batch).updates as unknown[]).toEqual(sent)
  })

  const stranger = (id: number): object => ({
    chat: { id, type: 'private' }, from: { id, first_name: 'Имя', username: 'login' },
  })
  test.each<[string, Record<string, unknown>, unknown]>([
    ['an edit in a channel', { update_id: 1, edited_channel_post: { chat: { id: -1, type: 'channel' }, text: 'a' } }, 'whole'],
    ['a group that moves', said(1, GROUP, { migrate_to_chat_id: -2 }), 'whole'],
    ['the owner in a group', said(1, GROUP, { from: { id: OWNER } }), 'whole'],
    ['the bot is added', { update_id: 1, my_chat_member: { chat: GROUP, from: { id: 7 } } }, 'whole'],
    ['the bot is blocked in private', { update_id: 1, my_chat_member: { chat: PRIVATE, from: { id: 7 } } }, undefined],
    ['the owner in private', said(1, { id: OWNER, type: 'private' }, { from: { id: OWNER } }), undefined],
    ['the bot to the owner', said(1, { id: OWNER, type: 'private' }), undefined],
    ['a stranger in private', said(1, PRIVATE, { reply_to_message: { text: 'b' } }), { update_id: 1, message: stranger(7) }],
    ['a stranger to a channel', said(1, { ...GROUP, is_direct_messages: true }), { update_id: 1, message: stranger(7) }],
    ['a guest message', { update_id: 1, guest_message: { chat: GROUP, text: 'c' } }, undefined],
  ])('%s', async (_name, update, expected) => {
    await round(await start(), update)
    const [name] = readdirSync(dir).filter((file) => file.endsWith('-1.json'))
    const written = name === undefined ? [] : (JSON.parse(readFileSync(join(dir, name), 'utf8')) as Batch).updates
    expect(written as unknown[]).toEqual(expected === undefined ? [] : [expected === 'whole' ? update : expected])
    expect(printed).toBe('')
  })
})

describe('any loss is a new epoch', () => {
  const FAULTS = STEPS.filter((step) => step !== 'renamed')
  /** A disk with a fault in the file of the second batch, only once. */
  function onceAt(step: Step, act: () => Promise<void>): Disk {
    let left = 1
    let batches = 0
    return diskThat(async (at, name) => {
      if (at === 'readdir') batches++ // file 0, first batch, second batch
      if (at !== step || (at === 'readdir' ? batches !== 3 : !name.endsWith('-2.json')) || left-- <= 0) return
      await act()
    })
  }

  test.each(FAULTS)('%s fails', async (step) => {
    const tap = await start({ disk: onceAt(step, async () => { throw Object.assign(new Error('/secret/path'), { code: 'EIO' }) }) })
    for (let id = 1; id <= 4; id++) await round(tap, said(id, GROUP))
    expect(inEpochs()).toEqual([[[], [1]], [[], [3], [4]]])
    expect(lines().length).toBe(1)
    expect(printed).toContain('a file cannot be written')
    expect(printed).toContain('EIO')
    for (const secret of ['секрет', 'Имя', 'login', 'Чат', '/secret/path', root]) expect(printed).not.toContain(secret)
  })

  test.each([...FAULTS, 'renamed' as const])('%s hangs: the poller waits once, and what comes late is harmless', async (step) => {
    let goOn = (): void => {}
    const tap = await start({ limitMs: 60, disk: onceAt(step, () => new Promise((resolve) => { goOn = resolve })) })
    await round(tap, said(1, GROUP))
    const begun = performance.now()
    await round(tap, said(2, GROUP))
    expect(performance.now() - begun).toBeLessThan(500)
    tap.take([said(3, GROUP)])
    expect(tap.busy).toBe(false) // nobody waits a second time for the same disk
    const seen = readdirSync(dir).flatMap((name) => NAME.exec(name)?.[1] ?? [])
    expect(new Set(seen).size).toBe(1) // and no new epoch may overtake the old file
    goOn()
    await Bun.sleep(30)
    await round(tap, said(4, GROUP))
    const late = step.startsWith('rename') ? [[2]] : [] // the kernel had it already
    expect(inEpochs()).toEqual([[[], [1], ...late], [[], [4]]])
    expect(lines().length).toBe(1)
  })

  test('a rename that comes through late lands in its own epoch, before the next one begins', async () => {
    const order: string[] = []
    let goOn = (): void => {}
    const tap = await start({
      limitMs: 40,
      disk: diskThat(async (step, name) => {
        // The kernel has the rename already: the tap cannot call it back.
        if (step === 'renamed') order.push(name)
        if (step === 'renamed' && name.endsWith('-1.json') && order.length === 2) await new Promise<void>((r) => { goOn = r })
      }),
    })
    await round(tap, said(1, GROUP))
    const before = readdirSync(dir).map((name) => [name, readFileSync(join(dir, name), 'utf8')])
    goOn()
    await Bun.sleep(20)
    await round(tap, said(2, GROUP))
    expect(new Set(order).size).toBe(order.length) // no name is used twice
    expect(order.map((name) => name.split('-')[1])).toEqual(['0.json', '1.json', '0.json', '1.json'])
    for (const [name = '', text] of before) expect(readFileSync(join(dir, name), 'utf8')).toBe(text ?? '')
  })

  test('file 0 that cannot be laid is tried again each round, also an empty one', async () => {
    let broken = true
    const tap = await start({ disk: diskThat((step) => { if (broken && step === 'sync') throw new Error('x') }) })
    await round(tap, said(1, GROUP))
    expect(inEpochs()).toEqual([])
    expect(lines().length).toBe(1)
    broken = false
    await round(tap)
    expect(inEpochs()).toEqual([[[]]])
  })

  test('max_files counts everything that waits, file 0 too, and nothing grows without a reader', async () => {
    const tap = await start({}, 3)
    for (let id = 1; id <= 9; id++) await round(tap, said(id, GROUP))
    expect(inEpochs()).toEqual([[[], [1], [2]]])
    expect(lines().length).toBe(1)
    for (const name of readdirSync(dir)) if (NAME.test(name)) rmSync(join(dir, name))
    await round(tap)
    expect(inEpochs()).toEqual([[[]]])
  })

  test('an update nobody can place, a conflict and a day without Telegram', async () => {
    let now = 1_000_000
    const tap = await start({ now: () => now })
    await round(tap, said(1, GROUP))
    await round(tap, said(2, { id: 5, type: 'something new' }), said(3, GROUP))
    expect(inEpochs()).toEqual([[[], [1]], [[], [3]]])
    tap.end('another program asks for the updates')
    await round(tap, said(4, GROUP))
    now += 22 * 3_600_000
    await round(tap, said(5, GROUP))
    now += 24 * 3_600_000
    await round(tap, said(6, GROUP))
    expect(inEpochs()).toEqual([[[], [1]], [[], [3]], [[], [4], [5]], [[], [6]]])
    expect(lines().length).toBe(3)
  })

  test('a folder that is gone stops nobody', async () => {
    const tap = await start()
    rmSync(dir, { recursive: true })
    await round(tap, said(1, GROUP))
    mkdirSync(dir, { mode: 0o700 })
    await round(tap, said(2, GROUP))
    expect(inEpochs()).toEqual([[[], [2]]])
  })
})

/** Another process that locks the folder as the tap does; the result ends it. */
async function heldByAnother(): Promise<() => Promise<void>> {
  const child = Bun.spawn([process.execPath, '-e', `
    const { Database } = require('bun:sqlite')
    const lock = new Database(${JSON.stringify(join(dir, '.lock'))})
    lock.exec('PRAGMA journal_mode = MEMORY; BEGIN EXCLUSIVE')
    console.log('held')
    setInterval(() => lock, 1000)
  `], { stdout: 'pipe' })
  await child.stdout.getReader().read()
  return async () => {
    child.kill('SIGKILL')
    await child.exited
  }
}
const visible = (): string[] => readdirSync(dir).filter((name) => name !== '.lock')

describe('a folder that is replaced while the tap runs', () => {
  const anew = {
    'deleted and made anew': () => rmSync(dir, { recursive: true }),
    'moved away': () => renameSync(dir, join(root, 'old')),
  }
  test.each(Object.entries(anew))('%s: the epoch ends, the new one is locked before a file is in it', async (_name, take) => {
    const tap = await start()
    await round(tap, said(1, GROUP))
    take()
    mkdirSync(dir, { mode: 0o700 })
    await round(tap, said(2, GROUP))
    expect(visible()).toEqual([])
    await round(tap, said(3, GROUP))
    expect(inEpochs()).toEqual([[[], [3]]])
    await round(tap, said(4, GROUP))
    expect(inEpochs()).toEqual([[[], [3], [4]]])
    expect(lines().length).toBe(1)
    // Ours alone: a second tap is refused.
    expect(await tryStart()).toBeUndefined()
    expect(printed).toContain('in use by another process')
  })

  test('nothing is written into one that another process holds', async () => {
    const tap = await start()
    rmSync(dir, { recursive: true })
    mkdirSync(dir, { mode: 0o700 })
    const release = await heldByAnother()
    try {
      for (const id of [1, 2, 3]) await round(tap, said(id, GROUP))
      expect(visible()).toEqual([])
      expect(printed).toContain('in use by another process')
    } finally {
      await release()
    }
    await round(tap, said(4, GROUP))
    expect(inEpochs()).toEqual([[[], [4]]])
  })

  test('nor into one that is not ours alone, or behind a link', async () => {
    const tap = await start()
    chmodSync(dir, 0o755)
    for (const id of [1, 2]) await round(tap, said(id, GROUP))
    expect(inEpochs()).toEqual([[[]]])
    renameSync(dir, join(root, 'elsewhere'))
    chmodSync(join(root, 'elsewhere'), 0o700)
    symlinkSync(join(root, 'elsewhere'), dir)
    for (const id of [3, 4]) await round(tap, said(id, GROUP))
    expect(inEpochs()).toEqual([[[]]])
  })

  test('its lock alone was replaced: the same', async () => {
    const tap = await start()
    rmSync(join(dir, '.lock'))
    await round(tap, said(1, GROUP))
    expect(inEpochs()).toEqual([[[]]])
    await round(tap, said(2, GROUP))
    expect(inEpochs()).toEqual([[[]], [[], [2]]])
    expect(await tryStart()).toBeUndefined()
  })

  test('also in the middle of a file', async () => {
    let replace = false
    const tap = await start({ disk: diskThat((step) => {
      if (!replace || step !== 'close') return
      replace = false
      const draft = readdirSync(dir).find((name) => name.endsWith('-1.json'))!
      renameSync(dir, join(root, 'old'))
      mkdirSync(dir, { mode: 0o700 })
      renameSync(join(root, 'old', draft), join(dir, draft))
    }) })
    replace = true
    await round(tap, said(1, GROUP))
    expect(visible()).toEqual([])
    await round(tap, said(2, GROUP))
    expect(inEpochs()).toEqual([[[], [2]]])
  })
})

describe('the start', () => {
  const off = async (reason: string, config: Record<string, unknown> = {}): Promise<void> => {
    expect(await tryStart({}, config)).toBeUndefined()
    expect(lines().length).toBe(1)
    expect(printed).toContain(reason)
    expect(printed).not.toContain(root)
  }

  test('several people and no owner named: off', async () => {
    await off('owner_chat_ids is missing', { allowed_user_ids: [OWNER, 8] })
    expect(readdirSync(dir)).toEqual([])
    await start({}, 100)
  })

  test('a folder that is not ours alone: off', async () => {
    await off('no absolute path', { update_tap: { dir: '', max_files: 1 } })
    printed = ''
    symlinkSync(dir, join(root, 'link'))
    await off('not a folder', { update_tap: { dir: `${join(root, 'link')}/`, max_files: 9 } })
    printed = ''
    chmodSync(dir, 0o755)
    await off('mode 0700')
    printed = ''
    chmodSync(dir, 0o700)
    symlinkSync(join(root, 'elsewhere'), join(dir, '.lock'))
    await off('cannot be made')
    expect(existsSync(join(root, 'elsewhere'))).toBe(false)
  })

  test('a folder that another process holds: off, and free when that one dies', async () => {
    const release = await heldByAnother()
    try {
      chmodSync(join(dir, '.lock'), 0o600)
      await off('in use by another process')
    } finally {
      await release()
    }
    await start()
  })

  test('files of version 2 and drafts go; files of an old epoch and foreign ones are left to the reader', async () => {
    const epoch = '0123456789abcdef'
    const old = ['1.json', '.2.json', 'tap.json', '.tap.off', '.tap.json', 'tap.alive', 'gap.json', '.gap.json', 'gap.seen', 'owner', '.owner', `.${epoch}-4.json`]
    const kept = [`${epoch}-3.json`, 'notes.txt', '.other']
    for (const name of [...old, ...kept]) writeFileSync(join(dir, name), '{}')
    await start()
    const left = readdirSync(dir).filter((name) => name !== '.lock' && !name.endsWith('-0.json'))
    expect(left.sort()).toEqual(kept.sort())
  })
})
