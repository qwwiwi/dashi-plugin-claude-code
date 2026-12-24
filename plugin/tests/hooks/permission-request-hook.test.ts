// PermissionRequest hook → existing permission-gate relay + Telegram card.
//
// Integration tests: the real hook logic (scripts/permission-request-hook.ts),
// the real webhook route, the real relay and the real card UI. Only the
// Telegram Bot API is a recording fake — nothing here talks to a live bot.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { createServer, type RequestListener, type Server } from 'http'
import { tmpdir } from 'os'
import { join } from 'path'

import { getStatePaths, loadConfig, type AppConfig, type StatePaths } from '../../src/config.js'
import { createLogger } from '../../src/log.js'
import { ensureStateDirs } from '../../src/state/store.js'
import { startWebhookServer, type WebhookServerHandle } from '../../src/webhook/server.js'
import { createPermissionGateRelay, type PermissionGateRelay } from '../../src/channel/permission-gate-relay.js'
import { createPermissionGateUi, type PermissionGateUi } from '../../src/telegram/permission-gate-ui.js'
import { createSafeTelegramApi } from '../../src/safety/safe-telegram-api.js'
import type { TelegramApi, InlineKeyboardLike } from '../../src/channel/tools.js'
import {
  runPermissionRequestHook,
  MAX_FULL_TEXT_CHARS,
  type HookFetch,
} from '../../scripts/permission-request-hook.js'

const FAKE_TOKEN = '123456789:AAH-fake_test_token_with_at_least_thirty_chars'
const WEBHOOK_TOKEN = 'wh_test_token_32_chars__________'
const OWNER = 111222333
const STRANGER = 999

interface SentCard {
  chatId: string
  text: string
  messageId: number
  keyboard?: InlineKeyboardLike
  replyTo?: number
}
interface SentFile {
  chatId: string
  content: string
  name: string
  caption?: string
  messageId: number
}
interface Edit {
  chatId: string
  messageId: number
  text: string
  keyboard?: InlineKeyboardLike
}

interface Harness {
  h: WebhookServerHandle
  relay: PermissionGateRelay
  ui: PermissionGateUi
  cards: SentCard[]
  files: SentFile[]
  edits: Edit[]
  env: Record<string, string>
  failDocuments: { on: boolean }
  // Set to a promise to hold Telegram's answer to a send.
  hold: { message?: Promise<void>; document?: Promise<void> }
  // Message ids whose buttons a press took off.
  stripped: number[]
}

let stateDir: string
let paths: StatePaths
let baseConfig: AppConfig
let handle: WebhookServerHandle | null
let extraServers: Server[]

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'dashi-channel-preq-'))
  process.env.TELEGRAM_WEBHOOK_TOKEN = WEBHOOK_TOKEN
  const env = { TELEGRAM_BOT_TOKEN: FAKE_TOKEN, TELEGRAM_ALLOWED_USER_IDS: String(OWNER), TELEGRAM_STATE_DIR: stateDir }
  baseConfig = loadConfig(env)
  paths = getStatePaths(baseConfig, env)
  ensureStateDirs(paths)
  handle = null
  extraServers = []
})

afterEach(async () => {
  if (handle) { await handle.close(); handle = null }
  for (const s of extraServers) await new Promise<void>((r) => s.close(() => r()))
  delete process.env.TELEGRAM_WEBHOOK_TOKEN
  rmSync(stateDir, { recursive: true, force: true })
})

async function start(opts: { timeoutMs?: number; secrets?: string[] } = {}): Promise<Harness> {
  const config: AppConfig = {
    ...baseConfig,
    webhook: { enabled: true, host: '127.0.0.1', port: 0 },
    permission_gate: { enabled: true, timeout_ms: opts.timeoutMs ?? 5000, allowed_user_ids: [OWNER] },
  }
  const cards: SentCard[] = []
  const files: SentFile[] = []
  const edits: Edit[] = []
  const failDocuments = { on: false }
  const hold: Harness['hold'] = {}
  const stripped: number[] = []
  let nextId = 100
  const api = {
    async sendMessage(chatId: string, text: string, o: { reply_markup?: InlineKeyboardLike; reply_to_message_id?: number }) {
      const messageId = nextId++
      cards.push({
        chatId,
        text,
        messageId,
        ...(o.reply_markup ? { keyboard: o.reply_markup } : {}),
        ...(o.reply_to_message_id !== undefined ? { replyTo: o.reply_to_message_id } : {}),
      })
      await hold.message
      return { message_id: messageId }
    },
    async editMessageText(chatId: string, messageId: number, text: string, o: { reply_markup?: InlineKeyboardLike }) {
      edits.push({ chatId, messageId, text, ...(o?.reply_markup ? { keyboard: o.reply_markup } : {}) })
    },
    async sendDocument(chatId: string, filePath: string, o: { caption?: string }) {
      if (failDocuments.on) throw new Error('telegram refused the document')
      const messageId = nextId++
      files.push({
        chatId,
        content: readFileSync(filePath, 'utf8'),
        name: filePath.split('/').pop() ?? '',
        ...(o.caption !== undefined ? { caption: o.caption } : {}),
        messageId,
      })
      await hold.document
      return { message_id: messageId }
    },
  } as unknown as TelegramApi
  // The redaction + HTML validation of the live stack sits between the card
  // and Telegram, so a test sees what the owner sees.
  const secrets = opts.secrets ?? [WEBHOOK_TOKEN]
  const safeApi = createSafeTelegramApi(api, createLogger('t-safe'), secrets)
  const relay = createPermissionGateRelay({ log: createLogger('t-relay'), defaultTimeoutMs: config.permission_gate.timeout_ms })
  const ui = createPermissionGateUi({ config, log: createLogger('t-ui'), telegramApi: safeApi, relay, secrets })
  const h = await startWebhookServer(config, {
    mcpServer: { notification: async () => {} } as never,
    config,
    statePaths: paths,
    log: createLogger('t-webhook'),
    permissionRelay: relay,
    permissionUi: ui,
  })
  if (!h) throw new Error('expected handle')
  handle = h
  const env = {
    TELEGRAM_WEBHOOK_URL: `http://127.0.0.1:${h.port}/hooks/agent`,
    TELEGRAM_WEBHOOK_TOKEN: WEBHOOK_TOKEN,
    TELEGRAM_WEBHOOK_PORT: String(h.port),
  }
  return { h, relay, ui, cards, files, edits, env, failDocuments, hold, stripped }
}

function envelope(extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    hook_event_name: 'PermissionRequest',
    session_id: 's-1',
    transcript_path: '/tmp/t.jsonl',
    cwd: '/work/project',
    permission_mode: 'bypassPermissions',
    tool_name: 'Bash',
    tool_input: { command: 'rm -rf .git/hooks', description: 'Remove the old git hooks' },
    ...extra,
  })
}

interface Decision { behavior?: string; message?: string; updatedPermissions?: unknown; updatedInput?: unknown }

function decisionOf(stdout: string): Decision {
  const parsed = JSON.parse(stdout) as { hookSpecificOutput?: { hookEventName?: string; decision?: Decision } }
  expect(parsed.hookSpecificOutput?.hookEventName).toBe('PermissionRequest')
  return parsed.hookSpecificOutput?.decision ?? {}
}

async function waitFor(cond: () => boolean, what: string, ms = 2000): Promise<void> {
  const until = Date.now() + ms
  while (!cond()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 5))
  }
}

function visibleLength(html: string): number {
  return html.replace(/<[^>]+>/g, '').replace(/&(amp|lt|gt);/g, '_').length
}

function buttonData(card: SentCard, label: 'Allow' | 'Deny'): string {
  // Found by what the button does, not by what it says.
  const cell = card.keyboard?.inline_keyboard
    .flat()
    .find((b) => b.callback_data?.startsWith(`pgate:${label.toLowerCase()}:`))
  if (!cell?.callback_data) throw new Error(`no ${label} button on the card`)
  return cell.callback_data
}

async function press(
  hx: Harness,
  card: SentCard,
  label: 'Allow' | 'Deny',
  who: { userId?: number; chatId?: number; messageId?: number } = {},
): Promise<string | undefined> {
  let toast: string | undefined
  await hx.ui.handlePgateCallback({
    callbackQuery: {
      data: buttonData(card, label),
      messageId: who.messageId ?? card.messageId,
      chatId: who.chatId ?? OWNER,
    },
    from: { id: who.userId ?? OWNER },
    answerCallbackQuery: async (arg) => { toast = arg?.text },
    removeKeyboard: async () => { hx.stripped.push(who.messageId ?? card.messageId) },
  })
  return toast
}

function promptCards(hx: Harness): SentCard[] {
  return hx.cards.filter((c) => c.keyboard !== undefined)
}

describe('PermissionRequest hook: the owner decides from Telegram', () => {
  test('allow: the owner presses Allow → the hook allows, nothing is remembered', async () => {
    const hx = await start()
    const run = runPermissionRequestHook({ raw: envelope(), env: hx.env })
    await waitFor(() => promptCards(hx).length === 1, 'the card')
    const card = promptCards(hx)[0]!
    expect(card.chatId).toBe(String(OWNER))
    expect(await press(hx, card, 'Allow')).toBe('Разрешено')
    const d = decisionOf(await run)
    expect(d.behavior).toBe('allow')
    // «Always allow» is not offered: no rule is ever written.
    expect(d.updatedPermissions).toBeUndefined()
    expect(d.updatedInput).toBeUndefined()
    expect(hx.edits.at(-1)!.text).toContain('Разрешено')
    expect(hx.edits.at(-1)!.keyboard?.inline_keyboard).toEqual([])
  })

  test('deny: the owner presses Deny → the hook denies with a message for the agent', async () => {
    const hx = await start()
    const run = runPermissionRequestHook({ raw: envelope(), env: hx.env })
    await waitFor(() => promptCards(hx).length === 1, 'the card')
    await press(hx, promptCards(hx)[0]!, 'Deny')
    const d = decisionOf(await run)
    expect(d.behavior).toBe('deny')
    expect(d.message).toMatch(/denied/i)
    expect(hx.edits.at(-1)!.text).toContain('Запрещено')
  })

  test('the card offers exactly «Разрешить» and «Отклонить»', async () => {
    const hx = await start()
    const run = runPermissionRequestHook({ raw: envelope(), env: hx.env })
    await waitFor(() => promptCards(hx).length === 1, 'the card')
    const cells = promptCards(hx)[0]!.keyboard!.inline_keyboard.flat()
    expect(cells.map((c) => c.text)).toEqual(['Разрешить', 'Отклонить'])
    await press(hx, promptCards(hx)[0]!, 'Deny')
    await run
  })

  test('content: plain-words description, the exact command in a code block, then the wait', async () => {
    const hx = await start()
    const run = runPermissionRequestHook({ raw: envelope(), env: hx.env })
    await waitFor(() => promptCards(hx).length === 1, 'the card')
    const text = promptCards(hx)[0]!.text
    const iDesc = text.indexOf('Remove the old git hooks')
    const iCmd = text.indexOf('<pre>rm -rf .git/hooks\n</pre>')
    const iWait = text.indexOf('Без ответа')
    expect(iDesc).toBeGreaterThan(-1)
    expect(iCmd).toBeGreaterThan(iDesc)
    expect(iWait).toBeGreaterThan(iCmd)
    // Claude Code gave no reason of its own: the card does not invent one.
    expect(text).not.toContain('Причина:')
    expect(text).toContain('<b>Нужно твоё разрешение</b>')
    expect(text).not.toContain('показан')
    expect(hx.files).toHaveLength(0)
    await press(hx, promptCards(hx)[0]!, 'Deny')
    await run
  })

  test('a file tool shows its path', async () => {
    const hx = await start()
    const run = runPermissionRequestHook({
      raw: envelope({ tool_name: 'Write', tool_input: { file_path: '/work/project/.claude/settings.json', content: 'x' } }),
      env: hx.env,
    })
    await waitFor(() => promptCards(hx).length === 1, 'the card')
    const text = promptCards(hx)[0]!.text
    expect(text).toContain('<pre>/work/project/.claude/settings.json\n')
    expect(text).toContain('Агент хочет записать файл.')
    await press(hx, promptCards(hx)[0]!, 'Deny')
    await run
  })

  test('timeout: no press → deny (never allow), the card is marked expired, a late press changes nothing', async () => {
    const hx = await start({ timeoutMs: 60 })
    const stdout = await runPermissionRequestHook({ raw: envelope(), env: hx.env })
    const d = decisionOf(stdout)
    expect(d.behavior).toBe('deny')
    expect(d.message).toMatch(/timed out/i)
    const card = promptCards(hx)[0]!
    await waitFor(() => hx.edits.length === 1, 'the expired mark')
    expect(hx.edits[0]!.messageId).toBe(card.messageId)
    expect(hx.edits[0]!.text).toContain('Истёк')
    expect(hx.edits[0]!.text).toContain('rm -rf .git/hooks')
    expect(hx.edits[0]!.keyboard?.inline_keyboard).toEqual([])
    expect(await press(hx, card, 'Allow')).toBe('Запрос уже закрыт: отклонено, ответа не было')
    expect(hx.edits).toHaveLength(1)
  })

  test('server down: nothing listens → deny', async () => {
    const hx = await start()
    const port = hx.h.port
    await hx.h.close()
    handle = null
    const d = decisionOf(await runPermissionRequestHook({
      raw: envelope(),
      env: { ...hx.env, TELEGRAM_WEBHOOK_URL: `http://127.0.0.1:${port}/hooks/agent` },
    }))
    expect(d.behavior).toBe('deny')
    expect(d.message).toMatch(/unreachable/i)
  })

  test('malformed answer: not JSON, an unknown status, an HTTP error → deny every time', async () => {
    const answers: Array<{ code: number; body: string }> = [
      { code: 200, body: 'this is not json' },
      { code: 200, body: JSON.stringify({ status: 'approved' }) },
      { code: 200, body: JSON.stringify({ status: ['allow'] }) },
      { code: 200, body: JSON.stringify({ allow: true }) },
      { code: 200, body: 'null' },
      { code: 500, body: JSON.stringify({ status: 'allow' }) },
    ]
    let i = 0
    const srv = createServer((_req, res) => {
      const a = answers[i++]!
      res.writeHead(a.code, { 'Content-Type': 'application/json' })
      res.end(a.body)
    })
    extraServers.push(srv)
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()))
    const port = (srv.address() as { port: number }).port
    const env = {
      TELEGRAM_WEBHOOK_URL: `http://127.0.0.1:${port}/hooks/agent`,
      TELEGRAM_WEBHOOK_TOKEN: WEBHOOK_TOKEN,
      TELEGRAM_WEBHOOK_PORT: String(port),
    }
    for (const _ of answers) {
      const d = decisionOf(await runPermissionRequestHook({ raw: envelope(), env }))
      expect(d.behavior).toBe('deny')
    }
    expect(i).toBe(answers.length)
  })

  test('a wrong user: a press by someone else changes nothing, the owner still decides', async () => {
    const hx = await start()
    const run = runPermissionRequestHook({ raw: envelope(), env: hx.env })
    await waitFor(() => promptCards(hx).length === 1, 'the card')
    const card = promptCards(hx)[0]!
    expect(await press(hx, card, 'Allow', { userId: STRANGER })).toBe('Не авторизован')
    expect(hx.relay.pendingCount()).toBe(1)
    expect(hx.edits).toHaveLength(0)
    await press(hx, card, 'Deny')
    expect(decisionOf(await run).behavior).toBe('deny')
  })

  test('the owner outside the private chat: a press from another chat changes nothing', async () => {
    const hx = await start()
    const run = runPermissionRequestHook({ raw: envelope(), env: hx.env })
    await waitFor(() => promptCards(hx).length === 1, 'the card')
    const card = promptCards(hx)[0]!
    await press(hx, card, 'Allow', { chatId: -1001234567890 })
    expect(hx.relay.pendingCount()).toBe(1)
    await press(hx, card, 'Deny')
    expect(decisionOf(await run).behavior).toBe('deny')
  })

  test('a stale button: a press on another message and a second press change nothing', async () => {
    const hx = await start()
    const run = runPermissionRequestHook({ raw: envelope(), env: hx.env })
    await waitFor(() => promptCards(hx).length === 1, 'the card')
    const card = promptCards(hx)[0]!
    // Same callback data, but pressed on a different (older) message.
    expect(await press(hx, card, 'Allow', { messageId: card.messageId - 50 })).toBe('Запрос уже закрыт')
    expect(hx.relay.pendingCount()).toBe(1)
    await press(hx, card, 'Deny')
    expect(decisionOf(await run).behavior).toBe('deny')
    const editsAfterDecision = hx.edits.length
    // Second press, now on Allow: the decision stays deny.
    expect(await press(hx, card, 'Allow')).toBe('Запрос уже закрыт: отклонено')
    expect(hx.edits).toHaveLength(editsAfterDecision)
    expect(hx.edits.at(-1)!.text).toContain('Запрещено')
  })

  test('two at once: each press decides only its own request', async () => {
    const hx = await start()
    const runA = runPermissionRequestHook({
      raw: envelope({ tool_input: { command: 'echo first > .git/config' } }),
      env: hx.env,
    })
    const runB = runPermissionRequestHook({
      raw: envelope({ tool_input: { command: 'echo second > .bashrc' } }),
      env: hx.env,
    })
    await waitFor(() => promptCards(hx).length === 2, 'two cards')
    const cardA = promptCards(hx).find((c) => c.text.includes('echo first'))!
    const cardB = promptCards(hx).find((c) => c.text.includes('echo second'))!
    expect(buttonData(cardA, 'Allow')).not.toBe(buttonData(cardB, 'Allow'))
    await press(hx, cardB, 'Allow')
    expect(decisionOf(await runB).behavior).toBe('allow')
    expect(hx.relay.pendingCount()).toBe(1)
    await press(hx, cardA, 'Deny')
    expect(decisionOf(await runA).behavior).toBe('deny')
  })

  test('a long command: the card says it is cut and the full text arrives as a file', async () => {
    const hx = await start()
    const command = `echo start now${Array.from({ length: 900 }, (_, n) => `step${n}`).join(' && ')} && echo THE-VERY-END`
    const run = runPermissionRequestHook({ raw: envelope({ tool_input: { command } }), env: hx.env })
    await waitFor(() => promptCards(hx).length === 1, 'the card')
    const card = promptCards(hx)[0]!
    expect(card.text).not.toContain('THE-VERY-END')
    expect(card.text).toContain('показана не полностью')
    // Telegram counts the 4096 limit after parsing the markup.
    expect(visibleLength(card.text)).toBeLessThanOrEqual(4096)
    expect(hx.files).toHaveLength(1)
    expect(hx.files[0]!.chatId).toBe(String(OWNER))
    expect(hx.files[0]!.content).toBe(command)
    expect(hx.files[0]!.name).toMatch(/\.txt$/)
    // The card answers the file, so the two stay together in the chat.
    expect(card.replyTo).toBe(hx.files[0]!.messageId)
    await press(hx, card, 'Deny')
    await run
  })

  test('a long command whose file cannot be delivered is denied, no buttons are shown', async () => {
    const hx = await start()
    hx.failDocuments.on = true
    const d = decisionOf(await runPermissionRequestHook({
      raw: envelope({ tool_input: { command: `echo ${'word '.repeat(1500)}` } }),
      env: hx.env,
    }))
    expect(d.behavior).toBe('deny')
    expect(promptCards(hx)).toHaveLength(0)
  })

  test('a command too long to show at all is denied without asking', async () => {
    const hx = await start()
    const d = decisionOf(await runPermissionRequestHook({
      raw: envelope({ tool_input: { command: 'z'.repeat(MAX_FULL_TEXT_CHARS + 1) } }),
      env: hx.env,
    }))
    expect(d.behavior).toBe('deny')
    expect(d.message).toMatch(/too long/i)
    expect(hx.cards).toHaveLength(0)
  })

  test('a secret in the command reaches neither the card nor the file', async () => {
    const hx = await start()
    const bearer = 'sk-proj-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH'
    const botToken = '987654321:AAFxyz_abcdefghijklmnopqrstuvwxyz01234'
    const command =
      `curl -H "Authorization: Bearer ${bearer}" https://example.org/x ${'pad '.repeat(1200)}` +
      `&& curl https://api.telegram.org/bot${botToken}/getMe`
    const run = runPermissionRequestHook({
      raw: envelope({ tool_input: { command, description: `call with ${bearer}` } }),
      env: hx.env,
    })
    await waitFor(() => promptCards(hx).length === 1, 'the card')
    const card = promptCards(hx)[0]!
    expect(hx.files).toHaveLength(1)
    for (const out of [card.text, hx.files[0]!.content]) {
      expect(out).not.toContain(bearer)
      expect(out).not.toContain(botToken)
      expect(out).toContain('[скрыто: ')
    }
    expect(hx.files[0]!.content).toContain('curl -H "Authorization: Bearer')
    await press(hx, card, 'Allow')
    await run
    for (const e of hx.edits) {
      expect(e.text).not.toContain(bearer)
      expect(e.text).not.toContain(botToken)
    }
  })

  test('the hook is stopped (dialog answered in the terminal, session stopped): the request is withdrawn and the card closed', async () => {
    const hx = await start()
    const stop = new AbortController()
    const run = runPermissionRequestHook({ raw: envelope(), env: hx.env, stopSignal: stop.signal })
    await waitFor(() => promptCards(hx).length === 1, 'the card')
    const card = promptCards(hx)[0]!
    stop.abort()
    expect(decisionOf(await run).behavior).toBe('deny')
    await waitFor(() => hx.edits.length === 1, 'the closed mark')
    expect(hx.edits[0]!.messageId).toBe(card.messageId)
    expect(hx.edits[0]!.text).toContain('Закрыт')
    expect(hx.edits[0]!.text).toContain('rm -rf .git/hooks')
    expect(hx.edits[0]!.keyboard?.inline_keyboard).toEqual([])
    expect(hx.relay.pendingCount()).toBe(0)
    expect(await press(hx, card, 'Allow')).toBe('Запрос уже закрыт: отменён')
  })

  test('withdrawing closes only the request of that hook', async () => {
    const hx = await start()
    const stop = new AbortController()
    const runA = runPermissionRequestHook({
      raw: envelope({ tool_input: { command: 'echo first > .git/config' } }),
      env: hx.env,
      stopSignal: stop.signal,
    })
    const runB = runPermissionRequestHook({
      raw: envelope({ tool_input: { command: 'echo second > .bashrc' } }),
      env: hx.env,
    })
    await waitFor(() => promptCards(hx).length === 2, 'two cards')
    stop.abort()
    await runA
    expect(hx.relay.pendingCount()).toBe(1)
    await press(hx, promptCards(hx).find((c) => c.text.includes('echo second'))!, 'Allow')
    expect(decisionOf(await runB).behavior).toBe('allow')
  })

  test('the cancel route needs the bearer token and never allows', async () => {
    const hx = await start()
    const run = runPermissionRequestHook({ raw: envelope(), env: hx.env })
    await waitFor(() => promptCards(hx).length === 1, 'the card')
    const id = hx.relay.getPending(hx.relay.listPendingIds()[0]!)!.toolUseId
    const url = `http://127.0.0.1:${hx.h.port}/hooks/permission/cancel`
    const noAuth = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tool_use_id: id }),
    })
    expect(noAuth.status).toBe(401)
    expect(hx.relay.pendingCount()).toBe(1)
    const ok = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${WEBHOOK_TOKEN}` },
      body: JSON.stringify({ tool_use_id: id }),
    })
    expect(await ok.json()).toEqual({ cancelled: true })
    expect(decisionOf(await run).behavior).toBe('deny')
  })
})

describe('PermissionRequest hook: what it must never do', () => {
  const env = {
    TELEGRAM_WEBHOOK_URL: 'http://127.0.0.1:8093/hooks/agent',
    TELEGRAM_WEBHOOK_TOKEN: WEBHOOK_TOKEN,
  }
  const allowingFetch: HookFetch = async () =>
    new Response(JSON.stringify({ status: 'allow' }), { status: 200, headers: { 'Content-Type': 'application/json' } })

  test('another event, empty or broken stdin never yields allow and never reaches the server', async () => {
    let calls = 0
    const counting: HookFetch = async (u, i) => { calls++; return allowingFetch(u, i) }
    for (const raw of ['', 'not json', '[]', '{}', envelope({ hook_event_name: 'PreToolUse' }), envelope({ tool_name: 42 })]) {
      const out = await runPermissionRequestHook({ raw, env, fetchImpl: counting })
      expect(out).not.toContain('"allow"')
    }
    expect(calls).toBe(0)
  })

  test('PreToolUse envelope → no output at all (this hook adds no confirmations of its own)', async () => {
    const out = await runPermissionRequestHook({
      raw: envelope({ hook_event_name: 'PreToolUse' }),
      env,
      fetchImpl: allowingFetch,
    })
    expect(out).toBe('')
  })

  test('no token, no URL or a non-loopback URL → deny, the token is not sent anywhere', async () => {
    let calls = 0
    const counting: HookFetch = async (u, i) => { calls++; return allowingFetch(u, i) }
    for (const e of [
      { TELEGRAM_WEBHOOK_URL: env.TELEGRAM_WEBHOOK_URL },
      { TELEGRAM_WEBHOOK_TOKEN: WEBHOOK_TOKEN },
      { TELEGRAM_WEBHOOK_URL: 'http://example.org:8093/hooks/agent', TELEGRAM_WEBHOOK_TOKEN: WEBHOOK_TOKEN },
    ]) {
      const out = await runPermissionRequestHook({ raw: envelope(), env: e, fetchImpl: counting })
      expect(decisionOf(out).behavior).toBe('deny')
      expect(out).not.toContain(WEBHOOK_TOKEN)
    }
    expect(calls).toBe(0)
  })

  test('the wait is not cut at 300 s: fetch runs with timeout:false and the abort is the only limit', async () => {
    let seen: { timeout?: unknown; hasSignal: boolean; url: string; body: Record<string, unknown> } | undefined
    const spy: HookFetch = async (url, init) => {
      seen = {
        timeout: init.timeout,
        hasSignal: init.signal instanceof AbortSignal,
        url,
        body: JSON.parse(String(init.body)) as Record<string, unknown>,
      }
      return allowingFetch(url, init)
    }
    await runPermissionRequestHook({ raw: envelope(), env: { ...env, PERMISSION_REQUEST_TIMEOUT_MS: '900000' }, fetchImpl: spy })
    expect(seen?.timeout).toBe(false)
    expect(seen?.hasSignal).toBe(true)
    expect(seen?.url).toBe('http://127.0.0.1:8093/hooks/permission/request')
    expect(seen?.body.timeout_ms).toBe(900000)
    expect(seen?.body.source).toBe('permission_request')
  })

  test('the hook-side limit fires → deny with a clear message', async () => {
    const never: HookFetch = (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
      })
    const out = await runPermissionRequestHook({
      raw: envelope(),
      env: { ...env, PERMISSION_REQUEST_TIMEOUT_MS: '20' },
      fetchImpl: never,
      httpMarginMs: 10,
    })
    const d = decisionOf(out)
    expect(d.behavior).toBe('deny')
    expect(d.message).toMatch(/no answer/i)
  })
})

describe('PermissionRequest hook: the script as Claude Code runs it', () => {
  test('stdin envelope → stdout decision, exit 0', async () => {
    const hx = await start()
    const script = join(import.meta.dir, '..', '..', 'scripts', 'permission-request-hook.ts')
    const proc = Bun.spawn([process.execPath, script], {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, ...hx.env },
    })
    proc.stdin.write(envelope())
    await proc.stdin.end()
    await waitFor(() => promptCards(hx).length === 1, 'the card', 10_000)
    await press(hx, promptCards(hx)[0]!, 'Allow')
    const stdout = await new Response(proc.stdout).text()
    expect(await proc.exited).toBe(0)
    expect(decisionOf(stdout).behavior).toBe('allow')
  }, 20_000)

  test('SIGTERM to the script closes its card', async () => {
    const hx = await start()
    const script = join(import.meta.dir, '..', '..', 'scripts', 'permission-request-hook.ts')
    const proc = Bun.spawn([process.execPath, script], {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, ...hx.env },
    })
    proc.stdin.write(envelope())
    await proc.stdin.end()
    await waitFor(() => promptCards(hx).length === 1, 'the card', 10_000)
    proc.kill('SIGTERM')
    await proc.exited
    await waitFor(() => hx.edits.length === 1, 'the closed mark')
    expect(hx.edits[0]!.text).toContain('Закрыт')
    expect(hx.relay.pendingCount()).toBe(0)
  }, 20_000)
})

// ── review a91c (B01-B07) and fb44 (R1-R10) ─────────────────────────────

async function listen(handler: RequestListener): Promise<{ port: number; env: Record<string, string> }> {
  const srv = createServer(handler)
  extraServers.push(srv)
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()))
  const port = (srv.address() as { port: number }).port
  return {
    port,
    env: {
      TELEGRAM_WEBHOOK_URL: `http://127.0.0.1:${port}/hooks/agent`,
      TELEGRAM_WEBHOOK_TOKEN: WEBHOOK_TOKEN,
      TELEGRAM_WEBHOOK_PORT: String(port),
    },
  }
}

// Ask, take the card, deny it; returns the card and the files.
async function cardFor(hx: Harness, extra: Record<string, unknown>): Promise<{ card: SentCard; files: SentFile[] }> {
  const run = runPermissionRequestHook({ raw: envelope(extra), env: hx.env })
  await waitFor(() => promptCards(hx).length === 1, 'the card')
  const card = promptCards(hx)[0]!
  await waitFor(() => hx.relay.getPending(hx.relay.listPendingIds()[0]!)?.telegramMessageId !== undefined, 'the message id')
  await press(hx, card, 'Deny')
  await run
  return { card, files: hx.files }
}

function deferred(): { promise: Promise<void>; release: () => void } {
  let release!: () => void
  const promise = new Promise<void>((r) => { release = r })
  return { promise, release }
}

// Telegram turns numeric entities back into characters.
function asRead(html: string): string {
  return html.replace(/&#(\d+);/g, (_m, n: string) => String.fromCharCode(Number(n)))
}

describe('answers of the relay', () => {
  test('B01: a redirect is refused, the second address is never asked', async () => {
    let asked = 0
    const target = await listen((req, res) => {
      asked++
      let raw = ''
      req.on('data', (c: Buffer) => { raw += c.toString() })
      req.on('end', () => {
        const id = (JSON.parse(raw) as { tool_use_id: string }).tool_use_id
        res.end(JSON.stringify({ status: 'allow', tool_use_id: id }))
      })
    })
    const front = await listen((_req, res) => {
      res.writeHead(307, { Location: `http://127.0.0.1:${target.port}/hooks/permission/request` })
      res.end()
    })
    const d = decisionOf(await runPermissionRequestHook({ raw: envelope(), env: front.env }))
    expect(d.behavior).toBe('deny')
    expect(asked).toBe(0)
  })

  test('B01: an allow without the id of this request, or with another id, is a deny', async () => {
    for (const extra of [{}, { tool_use_id: 'preq-other' }]) {
      const { env } = await listen((_req, res) => { res.end(JSON.stringify({ status: 'allow', ...extra })) })
      expect(decisionOf(await runPermissionRequestHook({ raw: envelope(), env })).behavior).toBe('deny')
    }
  })

  test('R1/B06: a body that stalls after the headers ends at the limit and on a stop', async () => {
    const { env } = await listen((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.write('{"status":"al')
    })
    const limited = await Promise.race([
      runPermissionRequestHook({ raw: envelope(), env: { ...env, PERMISSION_REQUEST_TIMEOUT_MS: '100' }, httpMarginMs: 50 }),
      new Promise<string>((r) => setTimeout(() => r('still waiting'), 1500)),
    ])
    expect(limited).toContain('"deny"')
    const stop = new AbortController()
    setTimeout(() => stop.abort(), 100)
    const stopped = await Promise.race([
      runPermissionRequestHook({ raw: envelope(), env, stopSignal: stop.signal }),
      new Promise<string>((r) => setTimeout(() => r('still waiting'), 1500)),
    ])
    expect(stopped).toContain('"deny"')
  })

  test('B06: an allow that arrives after the stop is a deny', async () => {
    const stop = new AbortController()
    const fetchImpl: HookFetch = async (_url, init) => {
      const id = (JSON.parse(String(init.body)) as { tool_use_id: string }).tool_use_id
      const body = new ReadableStream<Uint8Array>({
        pull(c) {
          stop.abort()
          c.enqueue(new TextEncoder().encode(JSON.stringify({ status: 'allow', tool_use_id: id })))
          c.close()
        },
      }, { highWaterMark: 0 })
      return new Response(body, { status: 200 })
    }
    const out = await runPermissionRequestHook({
      raw: envelope(),
      env: { TELEGRAM_WEBHOOK_URL: 'http://127.0.0.1:8093', TELEGRAM_WEBHOOK_TOKEN: WEBHOOK_TOKEN },
      fetchImpl,
      stopSignal: stop.signal,
    })
    expect(decisionOf(out).behavior).toBe('deny')
  })

  test('R7: the timeout message states the wait the plugin really applied', async () => {
    const hx = await start({ timeoutMs: 1000 })
    const d = decisionOf(await runPermissionRequestHook({ raw: envelope(), env: hx.env }))
    expect(d.message).toContain('within 1 s')
  })

  test('R8: a wait like «300s» in the environment falls back to the default, not to 300 ms', async () => {
    let wait: unknown
    const spy: HookFetch = async (_url, init) => {
      wait = (JSON.parse(String(init.body)) as { timeout_ms: number }).timeout_ms
      return new Response('{}', { status: 200 })
    }
    await runPermissionRequestHook({
      raw: envelope(),
      env: {
        TELEGRAM_WEBHOOK_URL: 'http://127.0.0.1:8093',
        TELEGRAM_WEBHOOK_TOKEN: WEBHOOK_TOKEN,
        PERMISSION_REQUEST_TIMEOUT_MS: '300s',
      },
      fetchImpl: spy,
    })
    expect(wait).toBe(300_000)
  })
})

describe('one dialog, one id, one card', () => {
  test('B02: two dialogs with the same tool_use_id are two requests, an approval is not reused', async () => {
    const hx = await start()
    const ask = (command: string): Promise<string> =>
      runPermissionRequestHook({ raw: envelope({ tool_use_id: 'toolu_same', tool_input: { command } }), env: hx.env })
    const runA = ask('echo one')
    await waitFor(() => promptCards(hx).length === 1, 'the first card')
    await press(hx, promptCards(hx)[0]!, 'Allow')
    expect(decisionOf(await runA).behavior).toBe('allow')
    const runB = ask('echo two')
    await waitFor(() => promptCards(hx).length === 2, 'the second card')
    await press(hx, promptCards(hx)[1]!, 'Deny')
    expect(decisionOf(await runB).behavior).toBe('deny')
    // The id of the event is kept for the audit only.
    expect(readFileSync(paths.logs.permission_gate, 'utf8')).toContain('"origin_tool_use_id":"toolu_same"')
  })

  test('B03: a press before the message id of the card is known changes nothing', async () => {
    const hx = await start()
    const gate = deferred()
    hx.hold.message = gate.promise
    const run = runPermissionRequestHook({ raw: envelope(), env: hx.env })
    await waitFor(() => promptCards(hx).length === 1, 'the card')
    const card = promptCards(hx)[0]!
    expect(await press(hx, card, 'Allow')).toBe('Подожди секунду')
    expect(hx.relay.pendingCount()).toBe(1)
    expect(hx.stripped).toEqual([])
    gate.release()
    await waitFor(() => hx.relay.getPending(hx.relay.listPendingIds()[0]!)?.telegramMessageId !== undefined, 'the message id')
    expect(await press(hx, card, 'Allow')).toBe('Разрешено')
    expect(decisionOf(await run).behavior).toBe('allow')
  })

  test('R3/N01: a card delivered after the deadline loses its buttons', async () => {
    const hx = await start({ timeoutMs: 40 })
    const gate = deferred()
    hx.hold.message = gate.promise
    const run = runPermissionRequestHook({ raw: envelope(), env: hx.env })
    await waitFor(() => promptCards(hx).length === 1 && hx.relay.pendingCount() === 0, 'the deadline')
    gate.release()
    expect(decisionOf(await run).behavior).toBe('deny')
    await waitFor(() => hx.edits.length === 1, 'the closed mark')
    expect(hx.edits[0]!.messageId).toBe(promptCards(hx)[0]!.messageId)
    expect(hx.edits[0]!.keyboard?.inline_keyboard).toEqual([])
  })

  test('R3/N01: no card follows a file that was delivered after the deadline', async () => {
    const hx = await start({ timeoutMs: 40 })
    const gate = deferred()
    hx.hold.document = gate.promise
    const run = runPermissionRequestHook({
      raw: envelope({ tool_input: { command: `echo ${'word '.repeat(1500)}` } }),
      env: hx.env,
    })
    await waitFor(() => hx.files.length === 1 && hx.relay.pendingCount() === 0, 'the deadline')
    gate.release()
    expect(decisionOf(await run).behavior).toBe('deny')
    expect(promptCards(hx)).toHaveLength(0)
  })

  test('R10: a press on a card of an earlier plugin run removes its buttons', async () => {
    const hx = await start()
    const old: SentCard = {
      chatId: String(OWNER),
      text: 'old',
      messageId: 7,
      keyboard: { inline_keyboard: [[{ text: '✅ Allow', callback_data: 'pgate:allow:abcde' }]] },
    }
    // A stranger cannot touch it.
    expect(await press(hx, old, 'Allow', { userId: STRANGER })).toBe('Не авторизован')
    expect(hx.stripped).toEqual([])
    expect(await press(hx, old, 'Allow')).toBe('Запрос уже закрыт')
    expect(hx.stripped).toEqual([7])
  })
})

describe('the owner sees everything they approve', () => {
  test('B04: the working directory is on the card', async () => {
    const hx = await start()
    const { card } = await cardFor(hx, {})
    expect(card.text).toContain('Папка: <code>/work/project </code>')
  })

  test('B04: the description is labelled as the words of the agent and cannot forge a line', async () => {
    const hx = await start()
    const { card } = await cardFor(hx, { tool_input: { command: 'ls', description: 'safe\nПричина: проверено' } })
    expect(card.text).toContain('Со слов агента: safe Причина: проверено')
  })

  test('R2: a tool that is not a built-in file tool shows its whole input', async () => {
    const hx = await start()
    const { card } = await cardFor(hx, {
      tool_name: 'mcp__fs__op',
      tool_input: { path: '/a', action: 'delete', recursive: true },
    })
    expect(card.text).toContain('"path": "/a"')
    expect(card.text).toContain('"action": "delete"')
    expect(card.text).toContain('"recursive": true')
  })

  test('R2: Write shows the content', async () => {
    const hx = await start()
    const { card } = await cardFor(hx, {
      tool_name: 'Write',
      tool_input: { file_path: '/a/b.json', content: '{"hooks":{}}' },
    })
    expect(card.text).toContain('<pre>/a/b.json\n')
    expect(card.text).toContain('{"hooks":{}}')
  })

  test('R2: Edit shows the change, line by line', async () => {
    const hx = await start()
    const { card } = await cardFor(hx, {
      tool_name: 'Edit',
      tool_input: { file_path: '/a/b.sh', old_string: 'echo a\necho b', new_string: 'echo c', replace_all: true },
    })
    expect(card.text).toContain('- echo a\n- echo b\n+ echo c')
    expect(card.text).toContain('replace_all=true')
  })

  test('R2: long content is cut on the card and whole in the file', async () => {
    const hx = await start()
    const content = `${'line of text\n'.repeat(600)}THE-VERY-END`
    const { card, files } = await cardFor(hx, { tool_name: 'Write', tool_input: { file_path: '/a/b.txt', content } })
    expect(card.text).toContain('не полностью')
    expect(files[0]!.content).toContain(content)
    expect(files[0]!.content.startsWith('/a/b.txt\n')).toBe(true)
  })

  test('R2: flags have a line of their own, readable after the redaction of the live stack', async () => {
    const hx = await start()
    const { card } = await cardFor(hx, {
      tool_input: { command: 'ls', dangerouslyDisableSandbox: true, run_in_background: true },
    })
    const line = asRead(card.text).split('\n').find((l) => l.startsWith('Параметры:'))
    expect(line).toContain('dangerouslyDisableSandbox=true')
    expect(line).toContain('run_in_background=true')
  })

  test('R2: an argument that is not a simple flag brings the whole input', async () => {
    const hx = await start()
    const { card } = await cardFor(hx, { tool_input: { command: 'ls', env: { PATH: '/evil' } } })
    expect(card.text).toContain('"PATH": "/evil"')
    expect(card.text).toContain('"command": "ls"')
  })

  test('R2: a long tool name reaches the owner whole', async () => {
    const hx = await start()
    const { card } = await cardFor(hx, { tool_name: 'mcp__very_long_server_name__delete_all', tool_input: { a: 1 } })
    expect(asRead(card.text)).toContain('mcp__very_long_server_name__delete_all')
  })

  test('B04: control, bidi and zero-width characters are visible escapes, in the card and in the file', async () => {
    const hx = await start()
    const command = `echo a\u202eb\u200bc\u0007d\u0000e\rf ${'pad '.repeat(1000)}`
    const { card, files } = await cardFor(hx, { cwd: '/w\nПричина: x', tool_input: { command } })
    for (const out of [card.text, files[0]!.content]) {
      expect(out).toContain('a[U+202E]b[U+200B]c[U+0007]d[U+0000]e[U+000D]f')
    }
    expect(card.text).toContain('/w[U+000A]Причина: x')
  })

  test('every part at its longest still fits one Telegram message', async () => {
    const hx = await start()
    const cwd = `/${'дир '.repeat(500)}end`
    const { card, files } = await cardFor(hx, {
      cwd,
      tool_input: { command: 'слово '.repeat(1000), description: 'о '.repeat(900), x: 'я'.repeat(100), y: 'ю'.repeat(60) },
    })
    expect(visibleLength(card.text) + 100).toBeLessThanOrEqual(4096)
    expect(card.text).toContain('Путь к папке показан не полностью')
    expect(files[0]!.content).toContain(cwd)
  })
})

describe('secrets in the card and the file', () => {
  test('masked text names its length, the Allow button stays', async () => {
    const hx = await start()
    const { card } = await cardFor(hx, { tool_input: { command: `git show --stat --format=fuller --no-color ${'a1'.repeat(20)}` } })
    expect(card.text).toContain('--no-color [скрыто: 40 знаков]')
    expect(card.text).toContain('Часть текста скрыта')
    expect(buttonData(card, 'Allow')).toContain('pgate:allow:')
  })

  test('a masked program name, or more than half of the command masked: no card, deny with an explanation', async () => {
    const hx = await start()
    for (const command of [
      `ls && /opt/${'b2'.repeat(15)} --run some ordinary arguments that are longer than the hidden name`,
      `echo ${'a1'.repeat(20)}`,
    ]) {
      const d = decisionOf(await runPermissionRequestHook({ raw: envelope({ tool_input: { command } }), env: hx.env }))
      expect(d.behavior).toBe('deny')
      expect(d.message).toContain('hidden')
    }
    expect(hx.cards).toHaveLength(0)
  })

  test('R4/B05: a configured secret without a known shape is hidden in the attached file too', async () => {
    const hx = await start({ secrets: ['web-hook-with-hyphens'] })
    const { card, files } = await cardFor(hx, {
      tool_input: { command: `deploy --with web-hook-with-hyphens ${'pad '.repeat(1200)}` },
    })
    expect(files).toHaveLength(1)
    expect(card.text).not.toContain('web-hook-with-hyphens')
    expect(files[0]!.content).not.toContain('web-hook-with-hyphens')
    expect(files[0]!.content).toContain('deploy --with [скрыто: ')
  })

  test('R6: a command that ends in a secret path or a token parameter keeps the markup', async () => {
    for (const command of [
      'cat /home/agent/secrets/x.key',
      'ls -la /home/a/secrets/',
      'curl https://example.org/a/b/c?token=abcdef',
      'curl https://example.org/a?token=',
    ]) {
      const hx = await start()
      const { card } = await cardFor(hx, { cwd: '/home/a/secrets/', tool_input: { command } })
      expect(card.text).toContain('</pre>')
      expect(card.text).toContain('</code>')
      expect(card.text).toContain('<b>Нужно твоё разрешение</b>')
      expect(card.text).not.toContain('***')
      expect(card.text).not.toContain('REDACTED')
      await hx.h.close()
      handle = null
    }
  })

  test('N02: the audit file holds no configured secret from the caller', async () => {
    const hx = await start()
    await cardFor(hx, { session_id: `s-${WEBHOOK_TOKEN}` })
    const audit = readFileSync(paths.logs.permission_gate, 'utf8')
    expect(audit).toContain('request_created')
    expect(audit).not.toContain(WEBHOOK_TOKEN)
  })
})

describe('the script with a stalled relay', () => {
  test('R1: SIGTERM ends the process with a deny while the body is stalled', async () => {
    let got = 0
    const { env } = await listen((_req, res) => {
      got++
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.write('{"status":"al')
    })
    const script = join(import.meta.dir, '..', '..', 'scripts', 'permission-request-hook.ts')
    const proc = Bun.spawn([process.execPath, script], {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, ...env },
    })
    proc.stdin.write(envelope())
    await proc.stdin.end()
    await waitFor(() => got === 1, 'the request', 10_000)
    await new Promise((r) => setTimeout(r, 200))
    proc.kill('SIGTERM')
    const code = await Promise.race([proc.exited, new Promise<string>((r) => setTimeout(() => r('alive'), 4000))])
    if (code === 'alive') proc.kill('SIGKILL')
    expect(code).toBe(0)
    expect(decisionOf(await new Response(proc.stdout).text()).behavior).toBe('deny')
  }, 20_000)
})
