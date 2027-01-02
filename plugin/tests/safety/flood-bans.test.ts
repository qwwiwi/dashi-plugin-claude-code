// One deadline per chat and method: only ever extended, saved on disk, and
// obeyed by every caller (review 72f8, blocking finding 5).

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { TelegramApi } from '../../src/channel/tools.js'
import type { Logger } from '../../src/log.js'
import { FloodBans } from '../../src/safety/flood-bans.js'
import { createRateLimitedTelegramApi } from '../../src/safety/rate-limited-telegram-api.js'

const log = { debug() {}, info() {}, warn() {}, error() {} } as unknown as Logger
const CHAT = '100'

let root: string
let file: string
let t: number
let calls: string[]
let errors: Array<Error | undefined>
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'bans-'))
  file = join(root, 'flood-bans.json')
  t = 1_000_000
  calls = []
  errors = []
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const now = (): number => t
const e429 = (s: number): Error =>
  Object.assign(new Error('Too Many Requests'), { error_code: 429, parameters: { retry_after: s } })

function boot(botId = '1'): TelegramApi {
  const call = (name: string) => async (chatId: string) => {
    calls.push(`${name}:${chatId}`)
    const err = errors.shift()
    if (err !== undefined) throw err
    return { message_id: calls.length }
  }
  const raw = {
    sendMessage: call('send'), sendPhoto: call('photo'),
    editMessageText: call('edit'), editRichMessage: call('richEdit'),
  } as unknown as TelegramApi
  return createRateLimitedTelegramApi(raw, log, {
    now,
    sleep: async (ms) => { t += ms },
    jitterMaxMs: 0,
    bans: new FloodBans({ file, botId, log, now }),
  })
}
const refused = (leftS: number) => ({ flood_gate: true, parameters: { retry_after: leftS } })

describe('a known ban', () => {
  test('of a status send holds a reply in the same chat, not in another one', async () => {
    const api = boot()
    errors = [e429(600)]
    await expect(api.sendMessage(CHAT, 'status', { background: true })).rejects.toMatchObject({ error_code: 429 })
    await expect(api.sendMessage(CHAT, 'reply', {})).rejects.toMatchObject(refused(600))
    await expect(api.sendPhoto(CHAT, '/x.png', {})).rejects.toMatchObject(refused(600))
    await api.sendMessage('200', 'reply', {})
    expect(calls).toEqual(['send:100', 'send:200'])
  })

  test('of a live-message send holds a reply too', async () => {
    const api = boot()
    errors = [e429(600)]
    await expect(api.sendMessage(CHAT, 'live', { background: true, progress: true })).rejects.toMatchObject({ error_code: 429 })
    await expect(api.sendMessage(CHAT, 'reply', {})).rejects.toMatchObject(refused(600))
    expect(calls).toEqual(['send:100'])
  })

  test('that is short is waited out by a reply, never called into', async () => {
    const api = boot()
    errors = [e429(20)]
    await api.sendMessage(CHAT, 'status', { background: true }).catch(() => {})
    await api.sendMessage(CHAT, 'reply', {})
    expect(t).toBe(1_020_000)
    expect(calls.length).toBe(2)
  })

  test('is not shortened by the answer to a call that was already on its way', async () => {
    const api = boot()
    errors = [e429(6000), e429(61)]
    await Promise.allSettled([api.editMessageText(CHAT, 1, 'a', {}), api.editMessageText(CHAT, 1, 'b', {})])
    t += 62_000
    await expect(api.editMessageText(CHAT, 1, 'c', {})).rejects.toMatchObject(refused(5938))
    expect(calls.length).toBe(2)
  })

  test('on rich edits is kept as well', async () => {
    const api = boot()
    errors = [e429(600)]
    await api.editRichMessage(CHAT, 1, 'a').catch(() => {})
    await expect(api.editRichMessage(CHAT, 1, 'b')).rejects.toMatchObject(refused(600))
    expect(calls.length).toBe(1)
  })

  test('longer than a day is honoured in full', async () => {
    const api = boot()
    errors = [e429(3 * 86_400)]
    await api.sendMessage(CHAT, 'a', {}).catch(() => {})
    t += 2 * 86_400_000
    await expect(api.sendMessage(CHAT, 'b', {})).rejects.toMatchObject(refused(86_400))
  })
})

describe('on disk', () => {
  test('a ban outlives the process, for the same bot only', async () => {
    errors = [e429(6000)]
    await boot().sendMessage(CHAT, 'a', { background: true }).catch(() => {})
    expect(statSync(file).mode & 0o777).toBe(0o600)
    await expect(boot().sendMessage(CHAT, 'b', {})).rejects.toMatchObject(refused(6000))
    await boot('2').sendMessage(CHAT, 'c', {})
    expect(calls.length).toBe(2)
  })

  test('a damaged file costs the known bans, not the start', async () => {
    writeFileSync(file, '{oops')
    await boot().sendMessage(CHAT, 'a', {})
    writeFileSync(file, '[["1:send:100",1000000,1e300]]')
    await boot().sendMessage(CHAT, 'b', {})
    expect(calls.length).toBe(2)
  })

  test('a clock that was ahead when it was saved does not stretch the ban', async () => {
    t += 365 * 86_400_000
    errors = [e429(6000)]
    await boot().sendMessage(CHAT, 'a', {}).catch(() => {})
    t = 1_000_000
    await expect(boot().sendMessage(CHAT, 'b', {})).rejects.toMatchObject(refused(6000))
  })

  test('a ban that could not be saved is obeyed, and saved when the disk works again', async () => {
    mkdirSync(file) // the rename onto it fails
    const api = boot()
    errors = [e429(6000)]
    await api.sendMessage(CHAT, 'a', {}).catch(() => {})
    await expect(api.sendMessage(CHAT, 'b', {})).rejects.toMatchObject(refused(6000))
    rmSync(file, { recursive: true })
    await api.sendMessage(CHAT, 'c', {}).catch(() => {})
    await expect(boot().sendMessage(CHAT, 'd', {})).rejects.toMatchObject(refused(6000))
    expect(calls.length).toBe(1)
    expect(readdirSync(root)).toEqual(['flood-bans.json'])
  })
})
