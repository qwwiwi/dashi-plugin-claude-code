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
  rig.phrase.onQuestion(OWNER, 1)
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

  test('the first part went out and the next one failed: the line goes', async () => {
    let calls = 0
    await start({ sendMessage: async () => { if (++calls > 1) throw new Error('Internal Server Error') } })
    // Markup makes the rendered text longer than one message.
    const text = Array.from({ length: 300 }, (_, i) => `**${i}** <&> слово`).join('\n\n').slice(0, 4096)
    expect(await post('/hooks/fallback-reply', { chat_id: OWNER, text })).toEqual({ status: 'send_failed' })
    expect(calls).toBeGreaterThan(1)
    expect(rig.api.visible()).toEqual([])
  })

  test('a repeat answered from memory leaves the line of the next question', async () => {
    await start({ sendMessage: async () => {} })
    const body = { chat_id: OWNER, text: 'Готово.', turn: `u-${stateDir}` }
    expect(await post('/hooks/fallback-reply', body)).toEqual({ status: 'sent' })
    expect(rig.api.visible()).toEqual([])
    rig.phrase.onQuestion(OWNER, 2)
    expect(await post('/hooks/fallback-reply', body)).toEqual({ status: 'sent' })
    expect(rig.api.visible()).toEqual(['Думаю'])
  })

  test('an odd turn id does not cost the owner the answer', async () => {
    await start({ sendMessage: async () => {} })
    for (const prompt_id of ['', 'x'.repeat(300), 7]) {
      expect(await post('/hooks/fallback-reply', { chat_id: OWNER, text: `Готово ${prompt_id}`, prompt_id })).toEqual({ status: 'sent' })
    }
  })

  test('a fallback answer that lands late leaves the line of a question that came meanwhile', async () => {
    let land = (): void => {}
    const gate = new Promise<void>((resolve) => { land = resolve })
    let asked = false
    await start({
      sendMessage: async () => {
        rig.phrase.onQuestion(OWNER, 2)
        asked = true
        await gate
      },
    })
    await hook('UserPromptSubmit', { prompt: 'вопрос' })
    const sent = post('/hooks/fallback-reply', { chat_id: OWNER, text: 'Готово.', prompt_id: 'turn-1' })
    while (!asked) await new Promise((resolve) => setTimeout(resolve, 1))
    await hook('Stop', { stop_hook_active: false })
    land()
    expect(await sent).toEqual({ status: 'sent' })
    expect(rig.api.visible()).toEqual(['Думаю'])
  })

  test('a lookup comes with a name and ids only, and still moves the line', async () => {
    const seen: string[] = []
    await start({
      onHookEvent: (chatId) => { seen.push(chatId) },
      liveHooks: {
        handleDisplayText: () => {},
        handleCompact: () => {},
        handleEvent: (_chat, event) => { seen.push(event.kind) },
      },
    })
    const send = (event: string, extra: Record<string, unknown> = {}): Promise<unknown> => post('/hooks/agent', {
      chatId: OWNER, hook_source: 'live', hook_event_name: event, session_id: 's1', prompt_id: 'turn-1',
      tool_name: 'Read', tool_use_id: 'toolu_1', ...extra,
    })
    expect(await send('PreToolUse')).toEqual({ status: 'accepted' })
    expect(rig.api.visible()).toEqual(['Читаю файл'])
    await send('PostToolUse')
    expect(rig.api.visible()).toEqual(['Думаю'])
    // A helper's lookup is not the agent's step.
    await send('PreToolUse', { agent_id: 'a1', tool_use_id: 'toolu_2' })
    expect(rig.api.visible()).toEqual(['Думаю'])
    expect(seen).toEqual([OWNER, 'tool_start', OWNER, 'tool_end', OWNER, 'tool_start'])
  })

  test('/compact, however it was started, removes the line; an automatic one keeps it', async () => {
    await start()
    await hook('PreCompact', { trigger: 'auto', hook_source: 'live' })
    expect(rig.api.visible()).toEqual(['Думаю'])
    await hook('PreCompact', { trigger: 'manual', hook_source: 'live' })
    expect(rig.api.visible()).toEqual([])
  })

  test('the fallback of the turn before leaves the line of a waiting question', async () => {
    await start({ sendMessage: async () => {} })
    await hook('UserPromptSubmit', { prompt: 'вопрос' })
    rig.phrase.onQuestion(OWNER, 2)
    await hook('Stop', { stop_hook_active: false })
    expect(await post('/hooks/fallback-reply', { chat_id: OWNER, text: 'Готово.', prompt_id: 'turn-1' })).toEqual({ status: 'sent' })
    expect(rig.api.visible()).toEqual(['Думаю'])
    await hook('UserPromptSubmit', { prompt: 'второй', prompt_id: 'turn-2' })
    expect(rig.api.visible()).toEqual(['Думаю'])
  })

  test('/compact names its turn: a late one leaves the line of the next question', async () => {
    await start()
    await hook('UserPromptSubmit', { prompt: 'вопрос' })
    await hook('Stop', { stop_hook_active: false })
    rig.phrase.onQuestion(OWNER, 2)
    await hook('PreCompact', { trigger: 'manual', hook_source: 'live' })
    expect(rig.api.visible()).toEqual(['Думаю'])
    await hook('PreCompact', { trigger: 'manual', hook_source: 'live', prompt_id: 'turn-2' })
    expect(rig.api.visible()).toEqual([])
  })

  test('a hook is answered while Telegram hangs on the line', async () => {
    await start()
    rig.api.editGate = new Promise<void>(() => {})
    await hook('PreToolUse', READ)
    expect(rig.api.methods()).toEqual(['sendMessage', 'editMessageText'])
  })
})
