// The poller with the update tap: a file first, then the offset; the owner first of all.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { Bot } from 'grammy'
import type { Update } from 'grammy/types'

import { getStatePaths, loadConfig, type AppConfig, type StatePaths } from '../../src/config.js'
import { createLogger } from '../../src/log.js'
import { ensureStateDirs, readUpdateOffset } from '../../src/state/store.js'
import { TelegramPoller } from '../../src/telegram/poller.js'
import { AlbumBuffer } from '../../src/telegram/album-buffer.js'
import { startUpdateTap, type UpdateTap, type UpdateTapOptions } from '../../src/telegram/update-tap.js'
import { breakFiles } from '../helpers/file-handle.js'

const TOKEN = '123456789:AAH-fake_test_token_with_at_least_thirty_chars'
const OWNER = 164795011
const TODAY = ['message', 'edited_message', 'channel_post', 'edited_channel_post', 'callback_query', 'guest_message']

let root: string
let dir: string
let paths: StatePaths
let printed: string
let running: Array<UpdateTap | undefined>

const log = createLogger('test', {
  stream: { write: (text: string) => { printed += text; return true } } as unknown as NodeJS.WritableStream,
})

function configured(update_tap?: { dir: string; max_files: number }, more: Record<string, unknown> = {}): AppConfig {
  writeFileSync(join(root, 'config.json'), JSON.stringify(update_tap === undefined ? more : { ...more, update_tap }))
  return loadConfig({ TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_ALLOWED_USER_IDS: String(OWNER), TELEGRAM_STATE_DIR: root })
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'dashi-poller-tap-'))
  dir = join(root, 'updates')
  mkdirSync(dir, { mode: 0o700 })
  printed = ''
  running = []
  paths = getStatePaths(configured(), { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_STATE_DIR: root })
  ensureStateDirs(paths)
})

afterEach(() => {
  for (const tap of running) tap?.close()
  chmodSync(dir, 0o700)
  rmSync(root, { recursive: true, force: true })
})

const update = (id: number, chat: Record<string, unknown>): Update => ({
  update_id: id,
  message: { message_id: id, date: 1, chat, from: { id: OWNER, is_bot: false, first_name: 'D' }, text: `t${id}` },
}) as unknown as Update
const inGroup = (id: number): Update => update(id, { id: -100, type: 'group', title: 'Чат' })
const ofOwner = (id: number): Update => update(id, { id: OWNER, type: 'private', first_name: 'D' })

interface Rig {
  poller: TelegramPoller
  handled: number[]
  asked: Array<{ offset?: number; allowed_updates?: readonly string[] }>
  tap: UpdateTap | undefined
}

async function rig(
  rounds: Update[][], options: { config?: AppConfig; tap?: UpdateTapOptions; onUpdate?: (u: Update) => Promise<void>; albums?: { hold(): () => void } } = {},
): Promise<Rig> {
  const config = options.config ?? configured({ dir, max_files: 10 })
  const tap = await startUpdateTap(config, log, options.tap)
  running.push(tap)
  const handled: number[] = []
  const asked: Rig['asked'] = []
  const poller = new TelegramPoller(
    {
      bot: { isInited: () => true, botInfo: { id: config.bot_id, username: 'b' } } as unknown as Bot,
      config, statePaths: paths, log, ...(tap !== undefined ? { tap } : {}), ...(options.albums !== undefined ? { albums: options.albums } : {}),
      onUpdate: async (u) => {
        handled.push(u.update_id)
        await options.onUpdate?.(u)
      },
    },
    {
      getUpdates: async (params) => {
        asked.push({ ...params })
        const next = rounds.shift()
        if (next === undefined) await new Promise((r) => setTimeout(r, 5))
        return next ?? []
      },
      sleep: async () => { await new Promise((r) => setTimeout(r, 0)) },
    },
  )
  return { poller, handled, asked, tap }
}

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function until(met: () => boolean, rounds = 200): Promise<void> {
  for (let i = 0; i < rounds && !met(); i++) await new Promise((r) => setTimeout(r, 5))
  expect(met()).toBe(true)
}

describe('without update_tap nothing changes', () => {
  test('the same updates are asked for, the same files and no log line', async () => {
    const config = configured()
    expect('update_tap' in config).toBe(false)
    const { poller, handled, asked } = await rig([[inGroup(1), ofOwner(2)]], { config })
    await poller.pollOnce()
    expect(asked[0]?.allowed_updates).toEqual(TODAY)
    expect(handled).toEqual([1, 2])
    expect(readUpdateOffset(paths)).toBe(3)
    expect(readdirSync(dir)).toEqual([])
    expect(printed).toBe('')
  })

  test('the loop asks for the same updates too', async () => {
    const { poller, asked } = await rig([], { config: configured() })
    const run = poller.start()
    await until(() => asked.length > 0)
    await poller.stop()
    await run
    expect(asked[0]?.allowed_updates).toEqual(TODAY)
  })

  test('a folder that is not safe leaves the plugin as without the key', async () => {
    chmodSync(dir, 0o755)
    const { poller, asked, tap } = await rig([[inGroup(1)]])
    expect(tap).toBeUndefined()
    await poller.pollOnce()
    expect(asked[0]?.allowed_updates).toEqual(TODAY)
    expect(readdirSync(dir)).toEqual([])
  })
})

describe('with update_tap', () => {
  test('my_chat_member is asked for, and handlers still get every update', async () => {
    const { poller, handled, asked } = await rig([[inGroup(1), ofOwner(2)]])
    await poller.pollOnce()
    expect(asked[0]?.allowed_updates).toEqual([...TODAY, 'my_chat_member'])
    expect(handled).toEqual([1, 2])
    expect(existsSync(join(dir, '1.json'))).toBe(true)
    expect(existsSync(join(dir, '2.json'))).toBe(false)
    expect(readUpdateOffset(paths)).toBe(3)
  })

  for (const way of ['pollOnce', 'loop'] as const) {
    test(`${way}: the owner is not kept waiting, the offset waits for the file`, async () => {
      let write = (): void => {}
      let shown: number | undefined
      const { poller, handled, asked } = await rig([[inGroup(1), ofOwner(2)]], {
        tap: {
          writeDraft: (path, text) => new Promise((resolve) => {
            write = () => { writeFileSync(path, text); resolve() }
          }),
        },
        onUpdate: async (u) => { if (u.update_id === 2) shown = readUpdateOffset(paths) ?? 0 },
      })
      const run = way === 'loop' ? poller.start() : poller.pollOnce()
      await until(() => handled.length === 2)
      await new Promise((r) => setTimeout(r, 30))
      expect(shown).toBe(0)
      expect(readUpdateOffset(paths)).toBeUndefined()
      expect(asked.length).toBe(1) // asking again would confirm the updates to Telegram
      write()
      await until(() => readUpdateOffset(paths) === 3)
      expect(existsSync(join(dir, '1.json'))).toBe(true)
      await poller.stop()
      await run
    })
  }

  test('a disk that hangs costs the owner one limit, not one per message', async () => {
    const rounds = Array.from({ length: 20 }, (_, i) => [inGroup(2 * i + 1), ofOwner(2 * i + 2)])
    const { poller, handled } = await rig(rounds, { tap: { limitMs: 100, writeDraft: () => new Promise(() => {}) } })
    const begun = performance.now()
    const run = poller.start()
    await until(() => handled.length === 40)
    expect(performance.now() - begun).toBeLessThan(700)
    await poller.stop()
    await run
    expect(readUpdateOffset(paths)).toBe(41)
    expect(JSON.parse(readFileSync(join(dir, 'gap.json'), 'utf8'))).toMatchObject({ n: 20, update_id: 39 })
  })

  test.each([2000, 400])('an album whose second part waits in Telegram while the disk hangs stays one (%i ms)', async (flush_ms) => {
    const albums: number[][] = []
    const buffer = new AlbumBuffer<number>({ flushMs: flush_ms })
    const { poller } = await rig([[inGroup(1), ofOwner(2)], [ofOwner(3)]], {
      albums: buffer,
      tap: { writeDraft: () => new Promise(() => {}) },
      onUpdate: async (u) => {
        if (u.update_id > 1) buffer.push('album', u.update_id, (album) => void albums.push(album.messages))
      },
    })
    const back = await breakFiles('write', () => new Promise(() => {})) // gap.json hangs too
    try {
      const run = poller.start()
      await until(() => albums.length > 0, 1000)
      await poller.stop()
      await run
      expect(albums).toEqual([[2, 3]])
    } finally {
      back()
    }
  })

  test('an album stays one however many batches are written between its parts', async () => {
    const albums: number[][] = []
    const buffer = new AlbumBuffer<number>({ flushMs: 200 })
    const { poller } = await rig([[inGroup(1), ofOwner(2)], [inGroup(3)], [inGroup(4)], [ofOwner(5)]], {
      albums: buffer,
      tap: { writeDraft: async (path, text) => { await pause(120); writeFileSync(path, text) } },
      onUpdate: async (u) => {
        if (u.update_id === 2 || u.update_id === 5) buffer.push('album', u.update_id, (album) => void albums.push(album.messages))
      },
    })
    const run = poller.start()
    await until(() => albums.length > 0)
    await poller.stop()
    await run
    expect(albums).toEqual([[2, 5]])
  })

  test('a full batch leaves no mark when the session has everything', async () => {
    const { poller, handled, asked } = await rig([Array.from({ length: 100 }, (_, i) => ofOwner(i + 1))], {
      onUpdate: () => pause(1),
    })
    await poller.pollOnce()
    expect(handled.length).toBe(100)
    expect(asked.length).toBe(1)
    await until(() => !existsSync(join(dir, 'owner')))
  })

  test('a folder that is gone stops nobody', async () => {
    const { poller, handled } = await rig([[inGroup(1), ofOwner(2)], [ofOwner(3)]])
    rmSync(dir, { recursive: true })
    await poller.pollOnce()
    await poller.pollOnce()
    expect(handled).toEqual([1, 2, 3])
    expect(readUpdateOffset(paths)).toBe(4)
    mkdirSync(dir, { mode: 0o700 })
  })

  test('the owner mark stands while the session does not have the message', async () => {
    let hand = (): void => {}
    const { poller } = await rig([[ofOwner(1)]], { onUpdate: () => new Promise((resolve) => { hand = resolve }) })
    const run = poller.pollOnce()
    await until(() => existsSync(join(dir, 'owner')))
    hand()
    await run
    await until(() => !existsSync(join(dir, 'owner')))
  })

  test('a handler that fails ends the waiting too', async () => {
    writeFileSync(join(dir, 'owner'), '')
    const { poller } = await rig([[ofOwner(1)]], { onUpdate: async () => { throw new Error('x') } })
    await poller.pollOnce()
    await until(() => !existsSync(join(dir, 'owner')))
  })
})
