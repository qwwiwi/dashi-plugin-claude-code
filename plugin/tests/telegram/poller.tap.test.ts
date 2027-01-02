// The poller with the update tap: a file first, then the offset; the owner first of all.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { BotError, GrammyError, type Bot, type Context } from 'grammy'
import type { Update } from 'grammy/types'

import { getStatePaths, loadConfig, type AppConfig, type StatePaths } from '../../src/config.js'
import { createLogger } from '../../src/log.js'
import { ensureStateDirs, readUpdateOffset } from '../../src/state/store.js'
import { AlbumBuffer } from '../../src/telegram/album-buffer.js'
import { TelegramPoller, acquireTokenLock, tokenLock, type PollerDeps } from '../../src/telegram/poller.js'
import { spawnOldPlugin } from '../helpers/plugin-process.js'
import { richInboundMiddleware } from '../../src/telegram/rich-inbound.js'
import { startUpdateTap, type UpdateTap, type UpdateTapOptions } from '../../src/telegram/update-tap.js'
import { STEPS, diskThat } from '../helpers/tap-disk.js'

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

function configured(more: Record<string, unknown> = {}): AppConfig {
  writeFileSync(join(root, 'config.json'), JSON.stringify(more))
  return loadConfig({ TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_ALLOWED_USER_IDS: String(OWNER), TELEGRAM_STATE_DIR: root })
}
const withTap = (): AppConfig => configured({ update_tap: { dir, max_files: 50 } })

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
  rmSync(root, { recursive: true, force: true })
})

const update = (id: number, chat: Record<string, unknown>, more: object = {}): Update => ({
  update_id: id,
  message: { message_id: id, date: 1, chat, from: { id: OWNER, is_bot: false, first_name: 'D' }, text: `текст${id}`, ...more },
}) as unknown as Update
const inGroup = (id: number, more: object = {}): Update => update(id, { id: -100, type: 'group', title: 'Чат' }, more)
const ofOwner = (id: number, more: object = {}): Update => update(id, { id: OWNER, type: 'private' }, more)

interface Rig {
  poller: TelegramPoller
  handled: number[]
  asked: Array<{ offset?: number; timeout: number; allowed_updates?: readonly string[] }>
}
interface RigOptions {
  config?: AppConfig
  tap?: UpdateTapOptions
  onUpdate?: (u: Update) => Promise<void> | void
  albums?: PollerDeps['albums']
}

async function rig(rounds: Array<Update[] | Error>, options: RigOptions = {}): Promise<Rig> {
  const config = options.config ?? withTap()
  const tap = await startUpdateTap(config, log, options.tap)
  running.push(tap)
  const handled: number[] = []
  const asked: Rig['asked'] = []
  const poller = new TelegramPoller(
    {
      bot: { isInited: () => true, botInfo: { id: config.bot_id, username: 'b' } } as unknown as Bot,
      config, statePaths: paths, log,
      ...(tap !== undefined ? { tap } : {}),
      ...(options.albums !== undefined ? { albums: options.albums } : {}),
      onUpdate: async (u) => {
        handled.push(u.update_id)
        await options.onUpdate?.(u)
      },
    },
    {
      getUpdates: async (params) => {
        asked.push({ ...params })
        const next = rounds.shift()
        if (next === undefined) await Bun.sleep(5)
        if (next instanceof Error) throw next
        return next ?? []
      },
      sleep: async () => { await Bun.sleep(0) },
    },
  )
  return { poller, handled, asked }
}

async function until(met: () => boolean, rounds = 400): Promise<void> {
  for (let i = 0; i < rounds && !met(); i++) await Bun.sleep(5)
  expect(met()).toBe(true)
}
/** The update numbers of all files, epoch by epoch; `updates` has the texts. */
function files(): { epochs: number[][]; updates: Update[] } {
  const batches = readdirSync(dir).filter((name) => /^[0-9a-f]+-\d+\.json$/.test(name))
    .map((name) => JSON.parse(readFileSync(join(dir, name), 'utf8')) as { epoch: string; n: number; updates: Update[] })
    .sort((a, b) => a.n - b.n)
  const epochs = Map.groupBy(batches, (batch) => batch.epoch)
  for (const all of epochs.values()) expect(all.map((batch) => batch.n)).toEqual(all.map((_, n) => n))
  return {
    epochs: [...epochs.values()].map((all) => all.flatMap((batch) => batch.updates.map((u) => u.update_id))),
    updates: batches.flatMap((batch) => batch.updates),
  }
}
const deadLetters = (): Array<{ update: unknown; error: string }> => readdirSync(paths.deadLetterUpdates).sort()
  .map((name) => (JSON.parse(readFileSync(join(paths.deadLetterUpdates, name), 'utf8')) as { value: { update: unknown; error: string } }).value)
/** Every file below the state root. */
const everything = (): string[] => readdirSync(root, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile()).map((entry) => entry.name).sort()

const conflict = (): Error => new GrammyError(
  'x', { ok: false, error_code: 409, description: 'Conflict' }, 'getUpdates', {},
)

describe('without update_tap: calls, files and offset of 1.7.2', () => {
  for (const way of ['pollOnce', 'loop'] as const) {
    test(way, async () => {
      const saved: Array<number | undefined> = []
      const bad = { update_id: 'x' } as unknown as Update
      const failing = inGroup(3)
      const { poller, handled, asked } = await rig([[inGroup(1), ofOwner(2), failing, bad]], {
        config: configured(),
        onUpdate: (u) => {
          saved.push(readUpdateOffset(paths))
          if (u.update_id === 3) throw new Error('причина')
        },
      })
      const run = way === 'loop' ? poller.start() : poller.pollOnce()
      await until(() => way === 'pollOnce' || asked.length > 1)
      await poller.stop()
      await run
      const timeout = way === 'loop' ? 25 : 0
      expect(asked[0]).toEqual({ timeout, allowed_updates: TODAY })
      if (way === 'loop') expect(asked[1]).toEqual({ offset: 4, timeout, allowed_updates: TODAY })
      expect(handled).toEqual([1, 2, 3])
      expect(saved).toEqual([undefined, 2, 3]) // after each update, not after the round
      expect(readUpdateOffset(paths)).toBe(4)
      const kept = deadLetters()
      expect(kept.map((one) => one.update)).toEqual([failing, bad])
      expect(kept[0]?.error).toBe('причина')
      expect(kept[1]?.error).toStartWith('invalid update schema: [')
      expect(everything().filter((name) => !name.includes('T'))).toEqual(['config.json', 'update-offset'])
      expect(readdirSync(dir)).toEqual([])
      expect(printed).toContain('"error":"причина"')
      expect(printed).not.toContain('tap')
    })
  }

  test('a mark of handed-over updates that the tap has left is not looked at', async () => {
    writeFileSync(`${paths.updateOffset}.handed`, 'none 9')
    const { poller, handled } = await rig([[ofOwner(1)]], { config: configured() })
    await poller.pollOnce()
    expect(handled).toEqual([1])
  })
})

describe('with update_tap', () => {
  test('my_chat_member is asked for, handlers get every update, the reader what is not private', async () => {
    const { poller, handled, asked } = await rig([[inGroup(1), ofOwner(2)]])
    await poller.pollOnce()
    expect(asked[0]?.allowed_updates).toEqual([...TODAY, 'my_chat_member'])
    expect(handled).toEqual([1, 2])
    expect(files().epochs).toEqual([[1]])
    expect(readUpdateOffset(paths)).toBe(3)
  })

  test('a folder that cannot be used leaves the plugin as without the key', async () => {
    const { poller, asked } = await rig([[inGroup(1)]], { config: configured({ update_tap: { dir: join(root, 'none'), max_files: 5 } }) })
    await poller.pollOnce()
    expect(asked[0]?.allowed_updates).toEqual(TODAY)
    expect(readUpdateOffset(paths)).toBe(2)
  })

  test('what a handler adds to a rich message is not in the file', async () => {
    const rich = (): Update => {
      const one = inGroup(1, { rich_message: { blocks: [{ type: 'paragraph', text: 'слово' }] } })
      delete (one.message as { text?: string }).text
      return one
    }
    const given = rich()
    const { poller } = await rig([[given]], {
      onUpdate: (u) => richInboundMiddleware()({ update: u }, async () => {}),
    })
    await poller.pollOnce()
    expect(given.message?.text).toBe('слово')
    expect(files().updates).toEqual([rich()])
  })

  for (const way of ['pollOnce', 'loop'] as const) {
    test(`${way}: the owner is not kept waiting, the offset waits for the file`, async () => {
      let write = (): void => {}
      const { poller, handled, asked } = await rig([[inGroup(1), ofOwner(2)]], {
        tap: {
          disk: diskThat((step, name) => step === 'sync' && name.endsWith('-1.json')
            ? new Promise<void>((resolve) => { write = resolve }) : undefined),
        },
      })
      const run = way === 'loop' ? poller.start() : poller.pollOnce()
      await until(() => handled.length === 2)
      await Bun.sleep(30)
      expect(readUpdateOffset(paths)).toBeUndefined()
      expect(asked.length).toBe(1) // asking again would confirm the updates to Telegram
      write()
      await until(() => readUpdateOffset(paths) === 3)
      expect(files().epochs).toEqual([[1]])
      await poller.stop()
      await run
    })
  }

  test('a disk that hangs costs the owner one limit, not one per message', async () => {
    const rounds = Array.from({ length: 20 }, (_, i) => [inGroup(2 * i + 1), ofOwner(2 * i + 2)])
    const { poller, handled } = await rig(rounds, {
      tap: { limitMs: 100, disk: diskThat((step) => step === 'sync' ? new Promise(() => {}) : undefined) },
    })
    const begun = performance.now()
    const run = poller.start()
    await until(() => handled.length === 40)
    expect(performance.now() - begun).toBeLessThan(700)
    await poller.stop()
    await run
    expect(readUpdateOffset(paths)).toBe(41)
    expect(files().epochs).toEqual([])
  })

  test('a conflict ends the epoch: another program may have taken updates', async () => {
    const { poller, handled } = await rig([[inGroup(1)], conflict(), conflict(), [inGroup(2)]])
    const run = poller.start()
    await until(() => handled.length === 2 && readUpdateOffset(paths) === 3)
    await poller.stop()
    await run
    expect(files().epochs.sort()).toEqual([[1], [2]])
    expect(printed.split('another program asks').length).toBe(2)
  })

  test('stop() does not sit out the long poll', async () => {
    const config = withTap()
    const tap = await startUpdateTap(config, log)
    running.push(tap)
    let asked = false
    const poller = new TelegramPoller({
      bot: { isInited: () => true, botInfo: { id: config.bot_id } } as unknown as Bot,
      config, statePaths: paths, log, onUpdate: async () => {}, ...(tap !== undefined ? { tap } : {}),
    }, {
      getUpdates: (_params, signal) => new Promise((_, reject) => {
        asked = true
        signal?.addEventListener('abort', () => reject(new Error('aborted')))
      }),
    })
    const run = poller.start()
    await until(() => asked)
    await poller.stop()
    await run
  })
})

describe('a private message is handed over once', () => {
  test.each(STEPS)('the process is killed at «%s» after it was handed over', async (step) => {
    withTap()
    const batch = [inGroup(1), ofOwner(2), inGroup(3)]
    const child = Bun.spawn(
      [process.execPath, join(import.meta.dir, '../helpers/tap-child.ts'), root, JSON.stringify(batch), step],
      { stderr: 'pipe', env: { HOME: process.env.HOME, PATH: process.env.PATH, TMPDIR: process.env.TMPDIR } },
    )
    await child.exited
    expect(child.signalCode).toBe('SIGKILL')
    expect(readFileSync(join(root, 'handed.log'), 'utf8')).toBe('1\n2\n3\n')
    expect(readUpdateOffset(paths)).toBeUndefined()
    const before = files().epochs
    expect(before).toEqual([step === 'renamed' ? [1, 3] : []])

    const { poller, handled } = await rig([batch, [ofOwner(4)]])
    await poller.pollOnce()
    expect(handled).toEqual([3]) // only the one that was not through
    await poller.pollOnce()
    expect(handled).toEqual([3, 4])
    expect(readUpdateOffset(paths)).toBe(5)
    expect(files().epochs.map(String).sort()).toEqual([...before, [1, 3]].map(String).sort()) // an epoch of its own, whole
    expect(readdirSync(dir).filter((name) => name.startsWith('.'))).toEqual(['.lock'])
  })

  test('the mark is only for the offset it was made at', async () => {
    writeFileSync(paths.updateOffset, '5')
    writeFileSync(`${paths.updateOffset}.handed`, '4 9')
    const { poller, handled } = await rig([[ofOwner(6)]])
    await poller.pollOnce()
    expect(handled).toEqual([6])
  })

  test('numbers that Telegram begins anew are not taken for old ones', async () => {
    writeFileSync(paths.updateOffset, '5')
    writeFileSync(`${paths.updateOffset}.handed`, '5 9')
    const { poller, handled } = await rig([[ofOwner(8), ofOwner(9)], [ofOwner(3)]])
    await poller.pollOnce()
    await poller.pollOnce()
    expect(handled).toEqual([9, 3])
    expect(readUpdateOffset(paths)).toBe(4)
  })

  test('a number below the offset is a new one, whatever the mark says', async () => {
    writeFileSync(paths.updateOffset, '5')
    writeFileSync(`${paths.updateOffset}.handed`, '5 9')
    const { poller, handled } = await rig([[ofOwner(3), ofOwner(4), ofOwner(5), ofOwner(8), ofOwner(9)]])
    await poller.pollOnce()
    expect(handled).toEqual([3, 4, 9])
  })

  test('a mark that cannot be written stops nobody', async () => {
    mkdirSync(`${paths.updateOffset}.handed`)
    writeFileSync(join(`${paths.updateOffset}.handed`, 'x'), '')
    const config = withTap()
    expect(() => new TelegramPoller({
      bot: {} as Bot, config, statePaths: paths, log, onUpdate: async () => {},
    })).not.toThrow()
    const { poller, handled } = await rig([[ofOwner(1), inGroup(2), ofOwner(3)]])
    await poller.pollOnce()
    expect(handled).toEqual([1, 2, 3])
    expect(readUpdateOffset(paths)).toBe(4)
  })

  test('the lock of the process: the next one waits for it', async () => {
    const other = spawnOldPlugin(paths.root)
    try {
      writeFileSync(paths.pid, String(other.pid))
      const begun = performance.now()
      expect(await acquireTokenLock(paths, 0)).toBe(false)
      expect(performance.now() - begun).toBeLessThan(40)
      const waiting = acquireTokenLock(paths, 5_000)
      await Bun.sleep(80)
      expect(readFileSync(paths.pid, 'utf8')).toBe(String(other.pid))
      rmSync(paths.pid)
      expect(await waiting).toBe(true)
      expect(readFileSync(paths.pid, 'utf8')).toBe(String(process.pid))
    } finally {
      other.kill()
      tokenLock.release(paths)
    }
  })
})

describe('an album does not split because the poller waits', () => {
  test.each([
    ['a disk that hangs', 600, [[inGroup(1), ofOwner(2)], [ofOwner(3)]], () => new Promise<void>(() => {})],
    ['a slow disk, batch after batch', 200, [[inGroup(1), ofOwner(2)], [inGroup(4)], [inGroup(5)], [inGroup(6)], [ofOwner(3)]], () => Bun.sleep(120)],
  ])('%s', async (_name, flushMs, rounds, wait) => {
    const albums: number[][] = []
    const buffer = new AlbumBuffer<number>({ flushMs })
    const { poller } = await rig(rounds, {
      albums: buffer,
      tap: { limitMs: 1_000, disk: diskThat((step, name) => step === 'sync' && !name.endsWith('-0.json') ? wait() : undefined) },
      onUpdate: (u) => {
        if (u.update_id === 2 || u.update_id === 3) buffer.push('album', u.update_id, (album) => void albums.push(album.messages))
      },
    })
    const run = poller.start()
    await until(() => albums.length > 0, 1_000)
    await poller.stop()
    await run
    expect(albums).toEqual([[2, 3]])
  })
})

describe('with the key, dead-letter and log know no texts of others', () => {
  const SECRETS = ['текст', 'Чат', 'Имя']
  const broken = { update_id: 'Имя', message: { chat: { id: -100, title: 'Чат' }, text: 'текст' } } as unknown as Update
  const press = {
    update_id: 3, callback_query: { id: 'q', from: { id: 7, first_name: 'Имя' }, data: 'd', message: { chat: { id: -100, title: 'Чат' }, text: 'текст' } },
  } as unknown as Update

  test.each(['pollOnce', 'loop'] as const)('%s', async (way) => {
    const { poller, handled } = await rig([[inGroup(1), press, broken, inGroup(4)]], {
      onUpdate: (u) => {
        if (u.update_id === 4) return
        throw new BotError(new TypeError('не подошло: текст'), { update: u } as unknown as Context)
      },
    })
    const run = way === 'loop' ? poller.start() : poller.pollOnce()
    await until(() => handled.length === 3)
    await poller.stop()
    await run
    expect(deadLetters()).toEqual([
      { update: { update_id: 1, kind: 'message', chat_id: -100 }, error: 'TypeError' },
      { update: { update_id: 3, kind: 'callback_query', chat_id: -100 }, error: 'TypeError' },
      { update: { update_id: null, kind: 'message', chat_id: -100 }, error: 'invalid update schema: not readable' },
    ])
    for (const secret of SECRETS) expect(printed).not.toContain(secret)
  })

  test('a private message of the owner is kept whole, one of a stranger is not', async () => {
    const stranger = update(2, { id: 7, type: 'private' }, { from: { id: 7, first_name: 'Имя' } })
    const { poller } = await rig([[ofOwner(1), stranger]], { onUpdate: () => { throw new Error('причина') } })
    await poller.pollOnce()
    expect(deadLetters()).toEqual([
      { update: ofOwner(1), error: 'причина' },
      { update: { update_id: 2, kind: 'message', chat_id: 7 }, error: 'Error' },
    ])
    expect(existsSync(paths.updateOffset)).toBe(true)
    expect(printed).toContain('"error":"Error"')
    expect(printed).not.toContain('причина') // the log has codes only, of the owner too
  })

  test('allowed is not enough: only the owner is kept whole, and nobody when the owner cannot be told', async () => {
    const ally = update(2, { id: 7, type: 'private' }, { from: { id: 7, first_name: 'Имя' } })
    const tap = { update_tap: { dir, max_files: 50 }, allowed_user_ids: [OWNER, 7] }
    const env = { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_STATE_DIR: root }
    const kept = { update: { update_id: 2, kind: 'message', chat_id: 7 }, error: 'Error' }
    for (const [owner, expected] of [
      [{ owner_chat_ids: [OWNER] }, [{ update: ofOwner(1), error: 'причина' }, kept]],
      [{}, [{ update: { update_id: 1, kind: 'message', chat_id: OWNER }, error: 'Error' }, kept]],
    ] as const) {
      writeFileSync(join(root, 'config.json'), JSON.stringify({ ...tap, ...owner }))
      const { poller } = await rig([[ofOwner(1), ally]], {
        config: loadConfig(env), onUpdate: () => { throw new Error('причина') },
      })
      await poller.pollOnce()
      expect(deadLetters()).toEqual([...expected])
      for (const tapped of running.splice(0)) tapped?.close()
      for (const name of readdirSync(paths.deadLetterUpdates)) rmSync(join(paths.deadLetterUpdates, name))
      for (const mark of ['', '.handed']) rmSync(`${paths.updateOffset}${mark}`, { force: true })
    }
    expect(printed).not.toContain('Имя')
  })
})
