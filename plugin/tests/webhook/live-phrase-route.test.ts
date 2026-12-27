// Live phrase over the real hook route: what Claude Code posts moves the line,
// the fallback answer and the Stop hook remove it, and no hook waits for it.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { getStatePaths, loadConfig, type AppConfig, type StatePaths } from '../../src/config.js'
import { ensureStateDirs } from '../../src/state/store.js'
import { startWebhookServer, type WebhookDeps, type WebhookServerHandle } from '../../src/webhook/server.js'
import { OWNER, silentLog } from '../status/helpers/live-rig.js'
import { makePhraseRig, type PhraseRig } from '../status/helpers/phrase-rig.js'

const WEBHOOK_TOKEN = 'wh_test_token_32_chars__________'

let stateDir: string
let paths: StatePaths
let config: AppConfig
let rig: PhraseRig
let handle: WebhookServerHandle | null = null

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'live-phrase-route-'))
  const env = {
    TELEGRAM_BOT_TOKEN: '123456789:AAH-fake_test_token_with_at_least_thirty_chars',
    TELEGRAM_ALLOWED_USER_IDS: OWNER,
    TELEGRAM_STATE_DIR: stateDir,
  }
  config = { ...loadConfig(env), webhook: { enabled: true, host: '127.0.0.1', port: 0 } }
  paths = getStatePaths(config, env)
  ensureStateDirs(paths)
  process.env.TELEGRAM_WEBHOOK_TOKEN = WEBHOOK_TOKEN
  rig = makePhraseRig()
})

afterEach(async () => {
  if (handle) await handle.close()
  handle = null
  delete process.env.TELEGRAM_WEBHOOK_TOKEN
  rmSync(stateDir, { recursive: true, force: true })
})

async function start(extra: Partial<WebhookDeps> = {}): Promise<void> {
  handle = await startWebhookServer(config, {
    mcpServer: { notification: async () => {} } as never,
    config,
    statePaths: paths,
    log: silentLog,
    livePhrase: rig.phrase,
    ...extra,
  })
  rig.phrase.onQuestion(OWNER)
  await rig.clock.advance(3000)
}

async function post(path: string, body: Record<string, unknown>): Promise<unknown> {
  const h = handle!
  const resp = await fetch(`http://${h.host}:${h.port}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${WEBHOOK_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  expect(resp.status).toBe(200)
  await rig.clock.advance(3000)
  return resp.json()
}

const hook = (event: string, extra: Record<string, unknown> = {}): Promise<unknown> =>
  post('/hooks/agent', {
    chatId: Number(OWNER),
    session_id: 's1',
    transcript_path: '/tmp/t.jsonl',
    cwd: '/tmp',
    prompt_id: 'turn-1',
    hook_event_name: event,
    ...extra,
  })

const READ = { tool_name: 'Read', tool_use_id: 'toolu_1', tool_input: { file_path: '/srv/private.md' }, hook_source: 'live' }

describe('the live phrase on the hook route', () => {
  test('a step of the feeder moves the line, its end and shown text do too, Stop removes it', async () => {
    await start()
    await hook('UserPromptSubmit', { prompt: 'вопрос' })
    expect(rig.api.visible()).toEqual(['Думаю'])
    await hook('PreToolUse', READ)
    expect(rig.api.visible()).toEqual(['Читаю файл'])
    await hook('PostToolUse', { ...READ, tool_response: 'x' })
    expect(rig.api.visible()).toEqual(['Думаю'])
    await hook('MessageDisplay', { message_id: 'm1', delta: 'Сейчас отвечу', hook_source: 'live' })
    expect(rig.api.visible()).toEqual(['Пишу ответ'])
    await hook('Stop', { stop_hook_active: false })
    expect(rig.api.visible()).toEqual([])
  })

  test('a fallback answer that was sent removes the line', async () => {
    await start({ sendMessage: async () => {} })
    expect(await post('/hooks/fallback-reply', { chat_id: OWNER, text: 'Готово.' })).toEqual({ status: 'sent' })
    expect(rig.api.visible()).toEqual([])
  })

  test('a fallback answer that failed does not', async () => {
    await start({ sendMessage: async () => { throw new Error('Internal Server Error') } })
    expect(await post('/hooks/fallback-reply', { chat_id: OWNER, text: 'Готово.' })).toEqual({ status: 'send_failed' })
    expect(rig.api.visible()).toEqual(['Думаю'])
  })

  test('a hook is answered while Telegram hangs on the line', async () => {
    await start()
    rig.api.editGate = new Promise<void>(() => {})
    await hook('PreToolUse', READ)
    await hook('Stop', { stop_hook_active: false })
    expect(rig.api.methods()).toEqual(['sendMessage', 'editMessageText'])
  })
})
