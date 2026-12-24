// What silence on a permission card means (permission_gate.on_silence).
//
// Real relay, real card, real webhook route and real hook code; Telegram is a
// fake and the relay runs on a hand-driven clock, so two minutes take no time.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import {
  getStatePaths,
  loadConfig,
  resolveSilenceAllowMs,
  type AppConfig,
  type StatePaths,
} from '../../src/config.js'
import {
  createPermissionGateRelay,
  type PermissionGateRelay,
  type PermissionGateSubmitInput,
} from '../../src/channel/permission-gate-relay.js'
import type { InlineKeyboardLike, TelegramApi } from '../../src/channel/tools.js'
import { createLogger } from '../../src/log.js'
import { ensureStateDirs } from '../../src/state/store.js'
import { createPermissionGateUi, type PermissionGateUi } from '../../src/telegram/permission-gate-ui.js'
import { startWebhookServer, type WebhookServerHandle } from '../../src/webhook/server.js'
import { buildConfirmRequest, mapConfirmResponse } from '../../scripts/permission-gate-hook.js'
import { decisionFromAnswer, runPermissionRequestHook } from '../../scripts/permission-request-hook.js'

const BOT_TOKEN = '123456789:AAH-fake_test_token_with_at_least_thirty_chars'
const WEBHOOK_TOKEN = 'wh_test_token_32_chars__________'
const OWNER = 111222333
const WAIT = 120_000

class Clock {
  t = 1_000_000
  private jobs = new Set<{ at: number; fn: () => void }>()
  now = (): number => this.t
  schedule = (fn: () => void, ms: number): (() => void) => {
    const job = { at: this.t + ms, fn }
    this.jobs.add(job)
    return () => { this.jobs.delete(job) }
  }
  advance(ms: number): void {
    const end = this.t + ms
    for (;;) {
      const next = [...this.jobs].filter((j) => j.at <= end).sort((a, b) => a.at - b.at)[0]
      if (!next) break
      this.jobs.delete(next)
      this.t = next.at
      next.fn()
    }
    this.t = end
  }
}

const log = createLogger('t-silence')

const ASK: PermissionGateSubmitInput = {
  toolUseId: 'tu-1',
  sessionId: 's',
  toolName: 'Bash',
  preview: 'git push',
  reason: '',
  chatId: String(OWNER),
  timeoutMs: WAIT,
  limitMs: WAIT + 30_000,
}

function relayOn(clock: Clock, hears: () => boolean = () => true): PermissionGateRelay {
  return createPermissionGateRelay({
    log,
    now: clock.now,
    schedule: clock.schedule,
    defaultTimeoutMs: WAIT,
    silenceAllow: { afterMs: WAIT, canHear: hears },
  })
}

describe('relay: silence', () => {
  test('allow: a delivered card and the full time from the delivery → silence_allow, not a second earlier', async () => {
    const clock = new Clock()
    const r = relayOn(clock)
    const { requestId, result } = r.submit(ASK)
    clock.advance(10_000)
    r.setTelegramMessageId(requestId!, 7)
    clock.advance(WAIT - 1)
    expect(r.isPending(requestId!)).toBe(true)
    clock.advance(1)
    expect((await result).status).toBe('silence_allow')
  })

  test('no setting → silence stays a timeout', async () => {
    const clock = new Clock()
    const r = createPermissionGateRelay({ log, now: clock.now, schedule: clock.schedule, defaultTimeoutMs: WAIT })
    const { requestId, result } = r.submit(ASK)
    r.setTelegramMessageId(requestId!, 7)
    clock.advance(WAIT)
    expect((await result).status).toBe('timeout')
  })

  test('not delivered, or delivered without a real message id → timeout', async () => {
    for (const id of [undefined, 0, -1, Number.NaN]) {
      const clock = new Clock()
      const r = relayOn(clock)
      const { requestId, result } = r.submit(ASK)
      if (id !== undefined) r.setTelegramMessageId(requestId!, id)
      clock.advance(WAIT * 3)
      expect((await result).status).toBe('timeout')
    }
  })

  test('the time comes from the owner setting: a shorter wait asked by the caller does not shorten the silence', async () => {
    const clock = new Clock()
    const r = relayOn(clock)
    const { requestId, result } = r.submit({ ...ASK, timeoutMs: 1 })
    r.setTelegramMessageId(requestId!, 7)
    clock.advance(WAIT - 1)
    expect(r.isPending(requestId!)).toBe(true)
    clock.advance(1)
    expect((await result).status).toBe('silence_allow')
  })

  test('a caller that will not live long enough, says nothing about it, or has no id → timeout', async () => {
    const { limitMs: _unused, ...unlimited } = ASK
    for (const input of [{ ...ASK, limitMs: WAIT }, unlimited, { ...ASK, toolUseId: '' }]) {
      const clock = new Clock()
      const r = relayOn(clock)
      const { requestId, result } = r.submit(input)
      expect(r.getPending(requestId!)?.silenceAllowMs).toBeUndefined()
      r.setTelegramMessageId(requestId!, 7)
      clock.advance(WAIT)
      expect((await result).status).toBe('timeout')
    }
  })

  test('delivered too late for the full time to fit → timeout', async () => {
    const clock = new Clock()
    const r = relayOn(clock)
    const { requestId, result } = r.submit(ASK)
    clock.advance(40_000)
    r.setTelegramMessageId(requestId!, 7)
    expect(r.getPending(requestId!)?.silenceAllowMs).toBeUndefined()
    clock.advance(WAIT)
    expect((await result).status).toBe('timeout')
  })

  test('the channel cannot hear the owner when the time is over → timeout', async () => {
    for (const hears of [() => false, () => { throw new Error('x') }]) {
      const clock = new Clock()
      const r = relayOn(clock, hears)
      const { requestId, result } = r.submit(ASK)
      r.setTelegramMessageId(requestId!, 7)
      clock.advance(WAIT)
      expect((await result).status).toBe('timeout')
    }
  })

  test('an AskUserQuestion call is never answered by silence', async () => {
    const clock = new Clock()
    const r = relayOn(clock)
    const { requestId, result } = r.submit({ ...ASK, toolName: 'AskUserQuestion' })
    r.setTelegramMessageId(requestId!, 7)
    clock.advance(WAIT * 2)
    expect((await result).status).toBe('timeout')
  })

  test('Deny one millisecond before the time wins; the timer then does nothing', async () => {
    const clock = new Clock()
    const r = relayOn(clock)
    const { requestId, result } = r.submit(ASK)
    r.setTelegramMessageId(requestId!, 7)
    clock.advance(WAIT - 1)
    expect(r.answer(requestId!, 'deny')).toBe('deny')
    clock.advance(WAIT)
    expect((await result).status).toBe('deny')
    expect(r.decisionFor(String(OWNER), 7)).toBe('deny')
  })

  test('the other way round: the timer first, then Deny changes nothing', async () => {
    const clock = new Clock()
    const r = relayOn(clock)
    const { requestId, result } = r.submit(ASK)
    r.setTelegramMessageId(requestId!, 7)
    clock.advance(WAIT)
    expect(r.answer(requestId!, 'deny')).toBe('idempotent')
    expect((await result).status).toBe('silence_allow')
    expect(r.decisionFor(String(OWNER), 7)).toBe('silence_allow')
  })

  test('cancelled and expired requests never turn into an allow', async () => {
    const clock = new Clock()
    const r = relayOn(clock)
    const a = r.submit(ASK)
    const b = r.submit({ ...ASK, toolUseId: 'tu-2' })
    r.setTelegramMessageId(a.requestId!, 7)
    r.setTelegramMessageId(b.requestId!, 8)
    r.cancel('tu-1')
    r.expire(b.requestId!)
    clock.advance(WAIT * 2)
    expect((await a.result).status).toBe('cancelled')
    expect((await b.result).status).toBe('deny')
  })

  test('two at once: a Deny on one does not touch the silence of the other', async () => {
    const clock = new Clock()
    const r = relayOn(clock)
    const a = r.submit(ASK)
    const b = r.submit({ ...ASK, toolUseId: 'tu-2' })
    r.setTelegramMessageId(a.requestId!, 7)
    clock.advance(5_000)
    r.setTelegramMessageId(b.requestId!, 8)
    r.answer(a.requestId!, 'deny')
    clock.advance(WAIT - 1)
    expect(r.isPending(b.requestId!)).toBe(true)
    clock.advance(1)
    expect((await a.result).status).toBe('deny')
    expect((await b.result).status).toBe('silence_allow')
  })
})

describe('the setting', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'dashi-silence-cfg-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  function load(gate: Record<string, unknown> | undefined, env: Record<string, string> = {}): AppConfig {
    writeFileSync(join(dir, 'config.json'), JSON.stringify(gate === undefined ? {} : { permission_gate: gate }))
    return loadConfig({
      TELEGRAM_BOT_TOKEN: BOT_TOKEN,
      TELEGRAM_ALLOWED_USER_IDS: String(OWNER),
      TELEGRAM_STATE_DIR: dir,
      ...env,
    })
  }

  test('allow is allow, after 120 s by default or after the configured time', () => {
    expect(resolveSilenceAllowMs(load({ enabled: true, on_silence: 'allow' }))).toBe(120_000)
    expect(resolveSilenceAllowMs(load({ enabled: true, on_silence: 'allow', timeout_ms: 300_000 }))).toBe(300_000)
  })

  test('missing, deny or garbage → deny, and the plugin still starts', () => {
    expect(resolveSilenceAllowMs(load(undefined))).toBeUndefined()
    for (const v of [undefined, 'deny', 'Allow', 'allow ', 'yes', true, 1, null, ['allow'], { allow: true }]) {
      expect(resolveSilenceAllowMs(load({ enabled: true, on_silence: v }))).toBeUndefined()
    }
  })

  test('a time that looks like a slip (120 meant as seconds, or more than an hour) → deny', () => {
    for (const timeout_ms of [1, 120, 9_999, 3_600_001, 3_000_000_000]) {
      expect(resolveSilenceAllowMs(load({ enabled: true, on_silence: 'allow', timeout_ms }))).toBeUndefined()
    }
  })

  test('no environment variable switches it on', () => {
    const c = load({ enabled: true }, {
      TELEGRAM_PERMISSION_GATE_ON_SILENCE: 'allow',
      PERMISSION_GATE_ON_SILENCE: 'allow',
      ON_SILENCE: 'allow',
    })
    expect(resolveSilenceAllowMs(c)).toBeUndefined()
  })
})

interface Card { text: string; messageId: number; keyboard?: InlineKeyboardLike }

describe('card, route and hook together', () => {
  let dir: string
  let paths: StatePaths
  let baseConfig: AppConfig
  let handle: WebhookServerHandle | null

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dashi-silence-'))
    process.env.TELEGRAM_WEBHOOK_TOKEN = WEBHOOK_TOKEN
    const env = { TELEGRAM_BOT_TOKEN: BOT_TOKEN, TELEGRAM_ALLOWED_USER_IDS: String(OWNER), TELEGRAM_STATE_DIR: dir }
    baseConfig = loadConfig(env)
    paths = getStatePaths(baseConfig, env)
    ensureStateDirs(paths)
    handle = null
  })
  afterEach(async () => {
    if (handle) await handle.close()
    delete process.env.TELEGRAM_WEBHOOK_TOKEN
    rmSync(dir, { recursive: true, force: true })
  })

  async function start(onSilence: 'allow' | 'deny' | undefined) {
    const clock = new Clock()
    const config: AppConfig = {
      ...baseConfig,
      webhook: { enabled: true, host: '127.0.0.1', port: 0 },
      permission_gate: {
        enabled: true,
        timeout_ms: WAIT,
        allowed_user_ids: [OWNER],
        ...(onSilence !== undefined ? { on_silence: onSilence } : {}),
      },
    }
    const cards: Card[] = []
    const edits: { messageId: number; text: string; keyboard?: InlineKeyboardLike }[] = []
    const tg: { fail: boolean; hold?: Promise<void> } = { fail: false }
    let nextId = 100
    const api = {
      async sendMessage(_chat: string, text: string, o: { reply_markup?: InlineKeyboardLike }) {
        if (tg.fail) throw new Error('telegram is down')
        const messageId = nextId++
        cards.push({ text, messageId, ...(o.reply_markup ? { keyboard: o.reply_markup } : {}) })
        await tg.hold
        return { message_id: messageId }
      },
      async editMessageText(_chat: string, messageId: number, text: string, o: { reply_markup?: InlineKeyboardLike }) {
        edits.push({ messageId, text, ...(o.reply_markup ? { keyboard: o.reply_markup } : {}) })
      },
    } as unknown as TelegramApi
    const afterMs = resolveSilenceAllowMs(config)
    const relay = createPermissionGateRelay({
      log,
      now: clock.now,
      schedule: clock.schedule,
      defaultTimeoutMs: WAIT,
      ...(afterMs !== undefined ? { silenceAllow: { afterMs, canHear: () => true } } : {}),
    })
    const ui = createPermissionGateUi({ config, log, telegramApi: api, relay, secrets: [WEBHOOK_TOKEN] })
    const h = await startWebhookServer(config, {
      mcpServer: { notification: async () => {} } as never,
      config,
      statePaths: paths,
      log,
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
    return { clock, relay, ui, cards, edits, env, tg }
  }

  const envelope = (command = 'git push', extra: Record<string, unknown> = {}): string =>
    JSON.stringify({
      hook_event_name: 'PermissionRequest',
      session_id: 's-1',
      tool_name: 'Bash',
      tool_input: { command },
      ...extra,
    })

  async function until(cond: () => boolean, what: string): Promise<void> {
    const end = Date.now() + 2000
    while (!cond()) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
      await new Promise((r) => setTimeout(r, 2))
    }
  }
  const delivered = (relay: PermissionGateRelay, n: number) => (): boolean =>
    relay.listPendingIds().filter((id) => relay.getPending(id)?.telegramMessageId !== undefined).length === n

  function behavior(stdout: string): string {
    return (JSON.parse(stdout) as { hookSpecificOutput: { decision: { behavior: string } } })
      .hookSpecificOutput.decision.behavior
  }

  async function press(ui: PermissionGateUi, card: Card, what: 'allow' | 'deny'): Promise<string | undefined> {
    const data = card.keyboard!.inline_keyboard.flat().find((b) => b.callback_data?.startsWith(`pgate:${what}:`))!
    let toast: string | undefined
    await ui.handlePgateCallback({
      callbackQuery: { data: data.callback_data!, messageId: card.messageId, chatId: OWNER },
      from: { id: OWNER },
      answerCallbackQuery: async (a) => { toast = a?.text },
    })
    return toast
  }

  const journal = (): Record<string, unknown>[] =>
    readFileSync(paths.logs.permission_gate, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>)

  test('allow: the card warns, two minutes later the hook allows, the card and the journal say so', async () => {
    const hx = await start('allow')
    const run = runPermissionRequestHook({ raw: envelope(`git push\n  # token ${WEBHOOK_TOKEN} ${'long '.repeat(100)}`), env: hx.env })
    await until(delivered(hx.relay, 1), 'the card')
    expect(hx.cards[0]!.text.split('\n').at(-1)).toBe('Не ответишь за 2 минуты – разрешу сам.')
    hx.clock.advance(WAIT)
    expect(behavior(await run)).toBe('allow')
    await until(() => hx.edits.length === 1, 'the closing edit')
    expect(hx.edits[0]!.text).toContain('Разрешено автоматически: ответа не было 2 минуты')
    expect(hx.edits[0]!.text).toContain('git push')
    expect(hx.edits[0]!.keyboard?.inline_keyboard).toEqual([])

    const lines = journal().filter((l) => l.status === 'silence_allow')
    expect(lines).toHaveLength(1)
    expect(lines[0]!.request_id).toMatch(/^[a-z]{5}$/)
    expect(lines[0]!.tool_name).toBe('Bash')
    expect(String(lines[0]!.summary)).toStartWith('git push # token ')
    expect(String(lines[0]!.summary).length).toBeLessThanOrEqual(200)
    expect(Date.parse(String(lines[0]!.ts))).not.toBeNaN()
    expect(readFileSync(paths.logs.permission_gate, 'utf8')).not.toContain(WEBHOOK_TOKEN)

    // A late press: what was decided, and nothing changes.
    expect(await press(hx.ui, hx.cards[0]!, 'deny')).toBe('Запрос уже закрыт: разрешено автоматически, ответа не было')
    expect(hx.edits).toHaveLength(1)
  })

  test('the journal names the file of a Write, not its content', async () => {
    const hx = await start('allow')
    const run = runPermissionRequestHook({
      raw: envelope('', { tool_name: 'Write', tool_input: { file_path: '/work/a.txt', content: 'private words' } }),
      env: hx.env,
    })
    await until(delivered(hx.relay, 1), 'the card')
    hx.clock.advance(WAIT)
    expect(behavior(await run)).toBe('allow')
    expect(journal().find((l) => l.status === 'silence_allow')!.summary).toBe('/work/a.txt')
  })

  test('the journal hides values that are secret by name, not only by shape', async () => {
    const hx = await start('allow')
    const word = 'hunter2x'
    const calls: Record<string, unknown>[] = [
      { tool_input: { command: `mysql --password=${word}` } },
      { tool_input: { command: `mysql -p${word} db` } },
      { tool_input: { command: `tool --api-key ${word}` } },
      { tool_input: { command: `X_TOKEN='${word} two' run` } },
      { tool_input: { command: `curl -u bob:${word} http://x.test` } },
      { tool_input: { command: `git clone https://bob:${word}@x.test/r` } },
      { tool_input: { command: `curl -H "Authorization: Basic ${word}" http://x.test` } },
      { tool_name: 'mcp__crm__login', tool_input: { login: 'bob', password: word } },
    ]
    for (const [i, extra] of calls.entries()) {
      const run = runPermissionRequestHook({ raw: envelope('', extra), env: hx.env })
      await until(() => hx.cards.length === i + 1 && delivered(hx.relay, 1)(), `card ${i}`)
      hx.clock.advance(WAIT)
      expect(behavior(await run)).toBe('allow')
    }
    const lines = journal().filter((l) => l.status === 'silence_allow')
    expect(lines).toHaveLength(calls.length)
    expect(JSON.stringify(lines)).not.toContain(word)
    expect(lines[0]!.summary).toBe('mysql --password=***')
    expect(lines[5]!.summary).toBe('git clone https://***@x.test/r')
  })

  test('deny or no setting: the refusal line, then a refusal', async () => {
    for (const setting of ['deny', undefined] as const) {
      const hx = await start(setting)
      const run = runPermissionRequestHook({ raw: envelope(), env: hx.env })
      await until(delivered(hx.relay, 1), 'the card')
      expect(hx.cards[0]!.text.split('\n').at(-1)).toBe('Без ответа 2 минуты – не выполняю.')
      hx.clock.advance(WAIT)
      expect(behavior(await run)).toBe('deny')
      expect(await press(hx.ui, hx.cards[0]!, 'allow')).toBe('Запрос уже закрыт: отклонено, ответа не было')
      expect(journal().some((l) => l.status === 'silence_allow')).toBe(false)
      await handle!.close()
      handle = null
    }
  })

  test('Telegram refuses the card → deny at once, no silence', async () => {
    const hx = await start('allow')
    hx.tg.fail = true
    expect(behavior(await runPermissionRequestHook({ raw: envelope(), env: hx.env }))).toBe('deny')
    expect(hx.relay.pendingCount()).toBe(0)
  })

  test('the plugin restarts while the card waits → deny, and the next run does not know the request', async () => {
    const hx = await start('allow')
    const run = runPermissionRequestHook({
      raw: envelope(),
      env: hx.env,
      // The connection of a plugin process that died.
      fetchImpl: async (url, init) => {
        void fetch(url, init as RequestInit).catch(() => {})
        await until(delivered(hx.relay, 1), 'the card')
        throw new Error('socket closed')
      },
    })
    expect(behavior(await run)).toBe('deny')
    const next = await start('allow')
    next.clock.advance(WAIT * 2)
    expect(await press(next.ui, hx.cards[0]!, 'allow')).toBe('Запрос уже закрыт')
    hx.relay.cancel(hx.relay.getPending(hx.relay.listPendingIds()[0]!)!.toolUseId)
  })

  test('Deny pressed before the message id is known counts as an answer', async () => {
    const hx = await start('allow')
    let release!: () => void
    hx.tg.hold = new Promise((r) => { release = r })
    const run = runPermissionRequestHook({ raw: envelope(), env: hx.env })
    await until(() => hx.cards.length === 1, 'the card')
    expect(await press(hx.ui, hx.cards[0]!, 'allow')).toBe('Подожди секунду')
    expect(await press(hx.ui, hx.cards[0]!, 'deny')).toBe('Запрещено')
    release()
    expect(behavior(await run)).toBe('deny')
  })

  test('delivered too late: the card is corrected to the refusal line and stays pressable', async () => {
    const hx = await start('allow')
    let release!: () => void
    hx.tg.hold = new Promise((r) => { release = r })
    const run = runPermissionRequestHook({ raw: envelope(), env: { ...hx.env, PERMISSION_REQUEST_TIMEOUT_MS: String(WAIT) } })
    await until(() => hx.cards.length === 1, 'the card')
    hx.clock.advance(60_000)
    release()
    await until(() => hx.edits.length === 1, 'the correction')
    expect(hx.edits[0]!.text).not.toContain('разрешу сам')
    expect(hx.edits[0]!.text).toContain('не выполняю')
    expect(hx.edits[0]!.keyboard?.inline_keyboard.flat()).toHaveLength(2)
    hx.clock.advance(WAIT)
    expect(behavior(await run)).toBe('deny')
  })

  test('the same request posted twice: one card, one journal line, the same decision', async () => {
    const hx = await start('allow')
    const post = async (): Promise<string> => {
      const r = await fetch(hx.env.TELEGRAM_WEBHOOK_URL.replace('/hooks/agent', '/hooks/permission/request'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${WEBHOOK_TOKEN}` },
        body: JSON.stringify({ tool_use_id: 'tu-9', tool_name: 'Bash', preview: 'git push', timeout_ms: WAIT, limit_ms: WAIT + 30_000 }),
      })
      return ((await r.json()) as { status: string }).status
    }
    let release!: () => void
    hx.tg.hold = new Promise((r) => { release = r })
    const both = [post(), post()]
    await until(() => hx.cards.length > 0, 'the card')
    await new Promise((r) => setTimeout(r, 30))
    release()
    await until(delivered(hx.relay, 1), 'the message id')
    hx.clock.advance(WAIT)
    expect(await Promise.all(both)).toEqual(['silence_allow', 'silence_allow'])
    expect(hx.cards).toHaveLength(1)
    expect(journal().filter((l) => l.status === 'silence_allow')).toHaveLength(1)
  })

  test('the gate script itself: a confirmed call goes through on silence, a hard deny never gets a card', async () => {
    const hx = await start('allow')
    const policy = join(dir, 'policy.yaml')
    writeFileSync(policy, 'default_tier: confirm\n')
    const gate = async (command: string): Promise<string> => {
      const proc = Bun.spawn(['bun', join(import.meta.dir, '../../scripts/permission-gate-hook.ts')], {
        stdin: new TextEncoder().encode(JSON.stringify({
          hook_event_name: 'PreToolUse', session_id: 's', tool_use_id: `tu-${command.length}`, tool_name: 'Bash', tool_input: { command },
        })),
        stdout: 'pipe',
        stderr: 'pipe',
        env: { PATH: process.env.PATH ?? '', HOME: dir, TELEGRAM_PERMISSION_POLICY_PATH: policy, ...hx.env },
      })
      const out = await new Response(proc.stdout).text()
      return (JSON.parse(out) as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput.permissionDecision
    }
    const run = gate('./deploy.sh')
    await until(delivered(hx.relay, 1), 'the card')
    hx.clock.advance(WAIT)
    expect(await run).toBe('allow')
    expect(await gate('rm -rf /')).toBe('deny')
    expect(hx.cards).toHaveLength(1)
  })

  test('two dialogs at once: one denied by a press, the other allowed by silence', async () => {
    const hx = await start('allow')
    const a = runPermissionRequestHook({ raw: envelope('echo one'), env: hx.env })
    await until(delivered(hx.relay, 1), 'the first card')
    const b = runPermissionRequestHook({ raw: envelope('echo two'), env: hx.env })
    await until(delivered(hx.relay, 2), 'the second card')
    await press(hx.ui, hx.cards[0]!, 'deny')
    hx.clock.advance(WAIT)
    expect(behavior(await a)).toBe('deny')
    expect(behavior(await b)).toBe('allow')
  })
})

describe('wiring of the running plugin', () => {
  test('server.ts takes the setting from the config and trusts silence only while the poller is listening', async () => {
    const src = await Bun.file(join(import.meta.dir, '..', '..', 'src', 'server.ts')).text()
    expect(src).toMatch(/const silenceAllowMs = resolveSilenceAllowMs\(config\)/)
    expect(src).toMatch(/silenceAllow: \{ afterMs: silenceAllowMs, canHear: \(\) => poller\?\.isListening\(\) \?\? false \}/)
  })
})

describe('hooks: only the explicit status allows', () => {
  test('silence_allow allows; a timeout, a look-alike or a broken answer does not', () => {
    expect(mapConfirmResponse({ status: 'silence_allow' })).toEqual({ kind: 'allow' })
    expect(decisionFromAnswer({ status: 'silence_allow' }, WAIT)).toContain('"behavior":"allow"')
    for (const status of ['timeout', 'silence', 'SILENCE_ALLOW', 'allow_on_silence', '', null, undefined, true, ['silence_allow']]) {
      expect(mapConfirmResponse({ status }).kind).toBe('deny')
      expect(decisionFromAnswer({ status }, WAIT)).toContain('"behavior":"deny"')
    }
  })

  const env = { TELEGRAM_WEBHOOK_URL: 'http://127.0.0.1:8093', TELEGRAM_WEBHOOK_TOKEN: 'x' }
  const ask = { sessionId: 's', toolUseId: 't', toolName: 'Bash', preview: 'p', reason: 'r' }

  test('the gate hook outlives the card: its limit covers the wait plus the delivery, and it says so', () => {
    const r = buildConfirmRequest({ ...ask, env })
    if (!('url' in r)) throw new Error('expected a request')
    expect(r.httpTimeoutMs).toBeGreaterThanOrEqual(WAIT + 30_000)
    expect(JSON.parse(r.body)).toMatchObject({ timeout_ms: WAIT, limit_ms: r.httpTimeoutMs })
  })

  test('the gate hook ends before Claude Code stops it, whatever wait the environment asks for', () => {
    const r = buildConfirmRequest({ ...ask, env: { ...env, PERMISSION_CONFIRM_TIMEOUT_MS: '86400000' } })
    if (!('url' in r)) throw new Error('expected a request')
    expect(r.httpTimeoutMs).toBeLessThan(600_000)
  })

  test('the PermissionRequest hook tells its own limit', async () => {
    let body: Record<string, unknown> = {}
    await runPermissionRequestHook({
      raw: JSON.stringify({ hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'ls' } }),
      env,
      fetchImpl: async (_url, init) => {
        body = JSON.parse(String(init.body)) as Record<string, unknown>
        return new Response('{}')
      },
    })
    expect(body).toMatchObject({ timeout_ms: 300_000, limit_ms: 305_000 })
  })
})
