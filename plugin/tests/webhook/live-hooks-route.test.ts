// The two hook events that only the live message consumes: MessageDisplay
// (text the model shows) and PreCompact. They are accepted on /hooks/agent,
// handed to the live message and touch nothing else.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { getStatePaths, loadConfig, type AppConfig, type StatePaths } from '../../src/config.js'
import { createLogger } from '../../src/log.js'
import { ensureStateDirs } from '../../src/state/store.js'
import { startWebhookServer, type WebhookServerHandle } from '../../src/webhook/server.js'

const FAKE_TOKEN = '123456789:AAH-fake_test_token_with_at_least_thirty_chars'
const WEBHOOK_TOKEN = 'wh_test_token_32_chars__________'
const OWNER = 164795011

const silentLog = createLogger('test', {
  stream: { write: () => true } as unknown as NodeJS.WritableStream,
})

interface Seen {
  texts: Array<{ chatId: string; messageId: string; delta: string; subagent?: boolean }>
  compacts: string[]
}

let stateDir: string
let paths: StatePaths
let config: AppConfig
let handle: WebhookServerHandle | null = null
let seen: Seen
let notifications: number

beforeEach(async () => {
  stateDir = mkdtempSync(join(tmpdir(), 'dashi-channel-live-hooks-'))
  const env = {
    TELEGRAM_BOT_TOKEN: FAKE_TOKEN,
    TELEGRAM_ALLOWED_USER_IDS: String(OWNER),
    TELEGRAM_STATE_DIR: stateDir,
  }
  const base = loadConfig(env)
  config = { ...base, webhook: { enabled: true, host: '127.0.0.1', port: 0 } }
  paths = getStatePaths(config, env)
  ensureStateDirs(paths)
  process.env.TELEGRAM_WEBHOOK_TOKEN = WEBHOOK_TOKEN
  seen = { texts: [], compacts: [] }
  notifications = 0
})

afterEach(async () => {
  if (handle) await handle.close()
  handle = null
  delete process.env.TELEGRAM_WEBHOOK_TOKEN
  rmSync(stateDir, { recursive: true, force: true })
})

async function start(withLive = true, failing = false): Promise<WebhookServerHandle> {
  const h = await startWebhookServer(config, {
    mcpServer: {
      notification: async () => {
        notifications += 1
      },
    } as never,
    config,
    statePaths: paths,
    log: silentLog,
    ...(withLive
      ? {
          liveHooks: {
            handleDisplayText: (chatId: string, chunk: { messageId: string; delta: string; subagent?: boolean }) => {
              if (failing) throw new Error('boom')
              seen.texts.push({ chatId, ...chunk })
            },
            handleCompact: (chatId: string) => {
              seen.compacts.push(chatId)
            },
          },
        }
      : {}),
  })
  if (!h) throw new Error('expected handle')
  handle = h
  return h
}

function post(h: WebhookServerHandle, body: Record<string, unknown>, token = WEBHOOK_TOKEN): Promise<Response> {
  return fetch(`http://${h.host}:${h.port}/hooks/agent`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

const COMMON = { chatId: OWNER, session_id: 's1', transcript_path: '/tmp/t.jsonl', cwd: '/tmp' }

function deadLetters(): number {
  return existsSync(paths.deadLetterWebhook) ? readdirSync(paths.deadLetterWebhook).length : 0
}

describe('MessageDisplay on /hooks/agent', () => {
  test('a text chunk reaches the live message and nothing else', async () => {
    const h = await start()
    const resp = await post(h, {
      ...COMMON,
      hook_event_name: 'MessageDisplay',
      message_id: 'msg_1',
      delta: 'Сначала посмотрю, что с сервером.',
    })
    expect(resp.status).toBe(200)
    expect(seen.texts).toEqual([
      { chatId: String(OWNER), messageId: 'msg_1', delta: 'Сначала посмотрю, что с сервером.' },
    ])
    expect(notifications).toBe(0)
    expect(deadLetters()).toBe(0)
  })

  test('a chunk from a helper is marked as such', async () => {
    const h = await start()
    await post(h, { ...COMMON, hook_event_name: 'MessageDisplay', message_id: 'm', delta: 'текст', agent_id: 'a1' })
    expect(seen.texts[0]!.subagent).toBe(true)
  })

  test('a payload without a message id or with another text field is still accepted', async () => {
    const h = await start()
    const resp = await post(h, { ...COMMON, hook_event_name: 'MessageDisplay', text: 'Проверяю сборку.' })
    expect(resp.status).toBe(200)
    expect(seen.texts).toEqual([{ chatId: String(OWNER), messageId: 's1', delta: 'Проверяю сборку.' }])
  })

  test('a payload with no text is accepted and ignored', async () => {
    const h = await start()
    const resp = await post(h, { ...COMMON, hook_event_name: 'MessageDisplay', message_id: 'm' })
    expect(resp.status).toBe(200)
    expect(seen.texts).toHaveLength(0)
    expect(deadLetters()).toBe(0)
  })

  test('the same gates as every hook: token and chat allowlist', async () => {
    const h = await start()
    const body = { ...COMMON, hook_event_name: 'MessageDisplay', message_id: 'm', delta: 'текст' }
    expect((await post(h, body, 'wrong_token')).status).toBe(401)
    expect((await post(h, { ...body, chatId: 999 })).status).toBe(403)
    expect(seen.texts).toHaveLength(0)
  })

  test('without the live message, or when it throws, the hook still gets 200', async () => {
    let h = await start(false)
    const body = { ...COMMON, hook_event_name: 'MessageDisplay', message_id: 'm', delta: 'текст' }
    expect((await post(h, body)).status).toBe(200)
    await h.close()
    h = await start(true, true)
    expect((await post(h, body)).status).toBe(200)
    expect(deadLetters()).toBe(0)
  })
})

describe('PreCompact on /hooks/agent', () => {
  test('compaction reaches the live message', async () => {
    const h = await start()
    const resp = await post(h, { ...COMMON, hook_event_name: 'PreCompact', trigger: 'auto' })
    expect(resp.status).toBe(200)
    expect(seen.compacts).toEqual([String(OWNER)])
    expect(deadLetters()).toBe(0)
  })

  test('compaction inside a helper is ignored', async () => {
    const h = await start()
    await post(h, { ...COMMON, hook_event_name: 'PreCompact', agent_id: 'a1' })
    expect(seen.compacts).toHaveLength(0)
  })
})
