import { describe, expect, test } from 'bun:test'

import { Bot } from 'grammy'

import {
  buildPermissionGateCard,
  createPermissionGateUi,
  parsePgateCallback,
  pgateContextOf,
} from '../../src/telegram/permission-gate-ui.js'
import type { AppConfig } from '../../src/config.js'
import type { PermissionGateRelay, PendingPermissionGate } from '../../src/channel/permission-gate-relay.js'
import type { TelegramApi } from '../../src/channel/tools.js'

const log = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never

// Minimal config — UI only reads permission_gate + permission_relay allowlists.
const config = {
  permission_gate: { enabled: true, timeout_ms: 120_000, allowed_user_ids: [164795011] },
  permission_relay: { enabled: true, allowed_user_ids: [164795011], bash_only_proof: true },
} as unknown as AppConfig

function makeTelegramApi() {
  const sent: { chatId: string; text: string; keyboard?: unknown }[] = []
  const edited: { chatId: string; messageId: number; text: string }[] = []
  const api = {
    async sendMessage(chatId: string, text: string, opts?: { reply_markup?: { inline_keyboard: unknown } }) {
      sent.push({ chatId, text, keyboard: opts?.reply_markup?.inline_keyboard })
      return { message_id: 999 }
    },
    async editMessageText(chatId: string, messageId: number, text: string) {
      edited.push({ chatId, messageId, text })
    },
    async setMessageReaction() {},
    async sendChatAction() {},
  } as unknown as TelegramApi
  return { api, sent, edited }
}

// A controllable fake relay exposing just what the UI calls.
function makeFakeRelay(initial?: Partial<PendingPermissionGate>) {
  let pending: PendingPermissionGate | undefined = initial
    ? ({
        requestId: 'abcde',
        toolUseId: 'tu',
        sessionId: 's',
        toolName: 'Bash',
        preview: 'git push',
        reason: 'risky',
        createdAt: 0,
        expiresAt: 0,
        chatId: '164795011',
        telegramMessageId: undefined,
        _settled: false,
        _aliveUntil: 0,
        _cancelTimer: null,
        _resolve: () => {},
        ...initial,
      } as PendingPermissionGate)
    : undefined
  const answered: { id: string; behavior: string }[] = []
  const relay = {
    submit: () => ({ requestId: undefined, result: Promise.resolve({ status: 'deny' as const }) }),
    answer: (id: string, behavior: 'allow' | 'deny') => {
      answered.push({ id, behavior })
      if (!pending) return 'idempotent' as const
      pending = undefined
      return behavior
    },
    expire: () => {},
    isPending: () => pending !== undefined,
    getPending: () => pending,
    setTelegramMessageId: (_id: string, mid: number) => {
      if (pending) pending.telegramMessageId = mid
    },
    pendingCount: () => (pending ? 1 : 0),
    listPendingIds: () => (pending ? [pending.requestId] : []),
    decisionFor: () => undefined,
  } as unknown as PermissionGateRelay
  return { relay, answered, getPending: () => pending }
}

describe('parsePgateCallback', () => {
  test('parses allow/deny', () => {
    expect(parsePgateCallback('pgate:allow:abcde')).toEqual({ behavior: 'allow', requestId: 'abcde' })
    expect(parsePgateCallback('pgate:deny:abcde')).toEqual({ behavior: 'deny', requestId: 'abcde' })
  })
  test('rejects foreign / malformed data', () => {
    expect(parsePgateCallback('perm:allow:abcde')).toBeNull()
    expect(parsePgateCallback('pgate:maybe:abcde')).toBeNull()
    expect(parsePgateCallback('pgate:allow:TOOLONGID')).toBeNull()
  })
})

describe('permission-gate UI', () => {
  test('sendPrompt sends an HTML card with the keyboard and stashes the message id', async () => {
    const { api, sent } = makeTelegramApi()
    const { relay, getPending } = makeFakeRelay({})
    const ui = createPermissionGateUi({ config, log, telegramApi: api, relay, secrets: [] })
    await ui.sendPrompt('abcde')
    expect(sent).toHaveLength(1)
    expect(sent[0]!.text).toContain('Агент хочет выполнить команду.')
    expect(sent[0]!.text).toContain('<pre>git push\n</pre>')
    expect(sent[0]!.text).toContain('Причина: risky')
    expect(getPending()?.telegramMessageId).toBe(999)
  })

  test('sendPrompt is a no-op when a keyboard was already sent (replay)', async () => {
    const { api, sent } = makeTelegramApi()
    const { relay } = makeFakeRelay({ telegramMessageId: 5 })
    const ui = createPermissionGateUi({ config, log, telegramApi: api, relay, secrets: [] })
    await ui.sendPrompt('abcde')
    expect(sent).toHaveLength(0)
  })

  test('authorized allow tap resolves the relay and edits the card', async () => {
    const { api, edited } = makeTelegramApi()
    const { relay, answered } = makeFakeRelay({ telegramMessageId: 5 })
    const ui = createPermissionGateUi({ config, log, telegramApi: api, relay, secrets: [] })
    let toast: string | undefined
    const handled = await ui.handlePgateCallback({
      callbackQuery: { data: 'pgate:allow:abcde', messageId: 5, chatId: 164795011 },
      from: { id: 164795011 },
      answerCallbackQuery: async (arg) => { toast = arg?.text },
    })
    expect(handled).toBe(true)
    expect(answered).toEqual([{ id: 'abcde', behavior: 'allow' }])
    expect(edited[0]!.text).toContain('Разрешено')
    expect(toast).toBe('Разрешено')
  })

  test('tap from a stale keyboard (message-id mismatch) does NOT resolve the relay', async () => {
    const { api } = makeTelegramApi()
    const { relay, answered } = makeFakeRelay({ telegramMessageId: 5 })
    const ui = createPermissionGateUi({ config, log, telegramApi: api, relay, secrets: [] })
    let toast: string | undefined
    await ui.handlePgateCallback({
      callbackQuery: { data: 'pgate:allow:abcde', messageId: 999, chatId: 164795011 }, // != 5
      from: { id: 164795011 },
      answerCallbackQuery: async (arg) => { toast = arg?.text },
    })
    expect(answered).toHaveLength(0)
    expect(toast).toBe('Запрос уже закрыт')
  })

  test('tap with the matching message-id resolves normally', async () => {
    const { api } = makeTelegramApi()
    const { relay, answered } = makeFakeRelay({ telegramMessageId: 5 })
    const ui = createPermissionGateUi({ config, log, telegramApi: api, relay, secrets: [] })
    await ui.handlePgateCallback({
      callbackQuery: { data: 'pgate:allow:abcde', messageId: 5, chatId: 164795011 },
      from: { id: 164795011 },
      answerCallbackQuery: async () => {},
    })
    expect(answered).toEqual([{ id: 'abcde', behavior: 'allow' }])
  })

  test('unauthorized tap is rejected and does NOT resolve the relay', async () => {
    const { api } = makeTelegramApi()
    const { relay, answered } = makeFakeRelay({ telegramMessageId: 5 })
    const ui = createPermissionGateUi({ config, log, telegramApi: api, relay, secrets: [] })
    let toast: string | undefined
    await ui.handlePgateCallback({
      callbackQuery: { data: 'pgate:allow:abcde', messageId: 5, chatId: 164795011 },
      from: { id: 999 },
      answerCallbackQuery: async (arg) => { toast = arg?.text },
    })
    expect(answered).toHaveLength(0)
    expect(toast).toBe('Не авторизован')
  })

  test('tap with NO message-id is rejected when the request has a keyboard (required, not fallthrough)', async () => {
    const { api } = makeTelegramApi()
    const { relay, answered } = makeFakeRelay({ telegramMessageId: 5 })
    const ui = createPermissionGateUi({ config, log, telegramApi: api, relay, secrets: [] })
    await ui.handlePgateCallback({
      callbackQuery: { data: 'pgate:allow:abcde', chatId: 164795011 }, // no messageId
      from: { id: 164795011 },
      answerCallbackQuery: async () => {},
    })
    expect(answered).toHaveLength(0)
  })

  test('foreign callback data is not consumed', async () => {
    const { api } = makeTelegramApi()
    const { relay } = makeFakeRelay({})
    const ui = createPermissionGateUi({ config, log, telegramApi: api, relay, secrets: [] })
    const handled = await ui.handlePgateCallback({
      callbackQuery: { data: 'ask:choose:abcde:0:1' },
      from: { id: 164795011 },
      answerCallbackQuery: async () => {},
    })
    expect(handled).toBe(false)
  })

  // R9: a real grammY update through the adapter server.ts uses.
  test('the adapter passes chat id, message id and user of a real update; a dead card loses its buttons', async () => {
    const calls: { method: string; payload: Record<string, unknown> }[] = []
    const bot = new Bot('123456789:fake', {
      botInfo: { id: 1, is_bot: true, first_name: 'b', username: 'b_bot' } as never,
    })
    bot.api.config.use(async (_prev, method, payload) => {
      calls.push({ method, payload: payload as Record<string, unknown> })
      return { ok: true, result: true } as never
    })
    const { api } = makeTelegramApi()
    const { relay, answered } = makeFakeRelay({ telegramMessageId: 5 })
    const ui = createPermissionGateUi({ config, log, telegramApi: api, relay, secrets: [] })
    bot.on('callback_query:data', async (ctx) => { await ui.handlePgateCallback(pgateContextOf(ctx)) })
    const update = (chatId: number): never => ({
      update_id: 1,
      callback_query: {
        id: 'q',
        from: { id: 164795011, is_bot: false, first_name: 'o' },
        chat_instance: 'c',
        data: 'pgate:allow:abcde',
        message: { message_id: 5, date: 1, chat: { id: chatId, type: 'private', first_name: 'o' }, text: 't' },
      },
    }) as never
    await bot.handleUpdate(update(-100))
    expect(answered).toHaveLength(0)
    await bot.handleUpdate(update(164795011))
    expect(answered).toEqual([{ id: 'abcde', behavior: 'allow' }])
    // The request is gone now: the next press takes the buttons off.
    await bot.handleUpdate(update(164795011))
    const strip = calls.filter((c) => c.method === 'editMessageReplyMarkup')
    expect(strip).toHaveLength(1)
    expect(strip[0]!.payload).toMatchObject({ chat_id: 164795011, message_id: 5 })
  })
})

// The look the owner approved: a bold title, one plain sentence, the exact
// command in a code block, how long we wait, two buttons in one row.
describe('the approved look of the permission card', () => {
  test('a Bash call: title, sentence, command, the wait, green and red buttons', async () => {
    const { api, sent } = makeTelegramApi()
    const { relay } = makeFakeRelay({ preview: 'touch a.txt', reason: '', createdAt: 1000, expiresAt: 301_000 })
    const ui = createPermissionGateUi({ config, log, telegramApi: api, relay, secrets: [] })
    await ui.sendPrompt('abcde')
    expect(sent[0]!.text).toBe(
      [
        '<b>Нужно твоё разрешение</b>',
        'Агент хочет выполнить команду.',
        '<pre>touch a.txt\n</pre>',
        'Без ответа 5 минут – не выполняю.',
      ].join('\n'),
    )
    expect(sent[0]!.keyboard).toEqual([
      [
        { text: 'Разрешить', callback_data: 'pgate:allow:abcde', style: 'success' },
        { text: 'Отклонить', callback_data: 'pgate:deny:abcde', style: 'danger' },
      ],
    ])
  })

  test('the wait line tells the real timeout', async () => {
    const { api, sent } = makeTelegramApi()
    const { relay } = makeFakeRelay({ createdAt: 0, expiresAt: 120_000 })
    const ui = createPermissionGateUi({ config, log, telegramApi: api, relay, secrets: [] })
    await ui.sendPrompt('abcde')
    expect(sent[0]!.text).toContain('Без ответа 2 минуты – не выполняю.')
  })

  test('everything the owner decides on stays on the card: folder, arguments, the agent words, the reason', () => {
    const card = buildPermissionGateCard(
      {
        toolName: 'Bash',
        preview: 'rm -rf build',
        reason: 'Rule Bash(rm *) says to ask.',
        description: 'Clean the build',
        cwd: '/work/project',
        flags: [{ name: 'run_in_background', value: 'true' }],
      },
      [],
    )
    const lines = card.html.split('\n')
    expect(lines[0]).toBe('<b>Нужно твоё разрешение</b>')
    expect(lines[1]).toBe('Агент хочет выполнить команду.')
    expect(card.html).toContain('Со слов агента: Clean the build')
    expect(card.html).toContain('Папка: <code>/work/project </code>')
    expect(card.html).toContain('Параметры: <code>run_in_background=true </code>')
    expect(card.html).toContain('<pre>rm -rf build\n</pre>')
    expect(card.html).toContain('Причина: Rule Bash(rm *) says to ask.')
  })

  test('a tool without a sentence of its own is named', () => {
    const card = buildPermissionGateCard({ toolName: 'mcp__files__delete', preview: '{"path":"/x"}', reason: '' }, [])
    expect(card.html.split('\n')[1]).toBe('Агент хочет вызвать инструмент <code>mcp__files__delete</code>.')
    const write = buildPermissionGateCard({ toolName: 'Write', preview: '/x/y', reason: '' }, [])
    expect(write.html.split('\n')[1]).toBe('Агент хочет записать файл.')
  })

  test('a decided card no longer says it waits', async () => {
    const { api, edited } = makeTelegramApi()
    const { relay } = makeFakeRelay({ telegramMessageId: 999, createdAt: 0, expiresAt: 300_000 })
    const ui = createPermissionGateUi({ config, log, telegramApi: api, relay, secrets: [] })
    await ui.handlePgateCallback({
      callbackQuery: { data: 'pgate:deny:abcde', messageId: 999, chatId: 164795011 },
      from: { id: 164795011 },
      answerCallbackQuery: async () => {},
    })
    expect(edited[0]!.text).toContain('<b>Нужно твоё разрешение</b>')
    expect(edited[0]!.text).not.toContain('Без ответа')
  })
})

// Review b102 (N1, N3) on the card itself.
describe('permission card: the last review notes', () => {
  test('N1: a configured secret inside a Zoom join link is hidden on the card and in the file', () => {
    const secret = 'wh_test_token_32_chars__________'
    const card = buildPermissionGateCard(
      { toolName: 'Bash', preview: `curl "https://us02web.zoom.us/j/1234567890?pwd=${secret}"`, reason: '' },
      [secret],
    )
    expect(card.html).not.toContain(secret)
    expect(card.fullText).not.toContain(secret)
    expect(card.html).toContain('Часть текста скрыта')
  })

  test('a hidden wrapper name gets no card either', () => {
    for (const wrapper of ['nice', 'sudo', 'xargs', 'nohup']) {
      const card = buildPermissionGateCard(
        { toolName: 'Bash', preview: `${wrapper} ./run.sh --all --target staging`, reason: '' },
        [wrapper],
      )
      expect(card.unreviewable).toBe(true)
    }
  })

  test('N3: a hidden program name after `sudo -u user` gets no card', () => {
    const command = 'sudo -u deploy ./run_integration_tests_nightly_build.sh --all'
    expect(buildPermissionGateCard({ toolName: 'Bash', preview: command, reason: '' }, []).unreviewable).toBe(true)
    const plain = './run_integration_tests_nightly_build.sh --all'
    expect(buildPermissionGateCard({ toolName: 'Bash', preview: plain, reason: '' }, []).unreviewable).toBe(true)
    // A visible program with a visible wrapper is still offered.
    expect(buildPermissionGateCard({ toolName: 'Bash', preview: 'sudo -u deploy ./run.sh --all', reason: '' }, []).unreviewable).toBe(false)
  })
})
