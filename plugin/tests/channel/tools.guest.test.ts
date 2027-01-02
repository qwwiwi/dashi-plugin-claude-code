// Guest Mode reply-path tests (src/channel/tools.ts `reply` with
// guest_query_id).
//
// Contract under test:
//   - guest replies bypass assertAllowedChat (foreign chat is by definition
//     not allowlisted) — authorization is registry claim()
//   - unknown / consumed / expired claims → tool error, no API call
//   - attachments / reply_to → tool error, claim NOT spent
//   - happy path: answerGuestQuery called once with HTML parse_mode,
//     sendMessage never called
//   - >4000-char bodies ship as ONE truncated message (flagged in result)
//   - HTML parse error → plain-text retry on the same query
//   - hard send failure → release() re-arms the claim
//   - guest_query_id without a wired registry → tool error

import { describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import {
  callTool,
  type AnswerGuestQueryOpts,
  type CallToolRequest,
  type TelegramApi,
  type ToolDeps,
} from '../../src/channel/tools.js'
import { GuestQueryRegistry } from '../../src/telegram/guest-queries.js'
import type { AppConfig, StatePaths } from '../../src/config.js'
import { createLogger } from '../../src/log.js'
import { createSafeTelegramApi } from '../../src/safety/safe-telegram-api.js'
import { validateTelegramHtml } from '../../src/safety/html-validator.js'

const silentLog = createLogger('test', {
  stream: { write: () => true } as unknown as NodeJS.WritableStream,
})

function makeConfig(): AppConfig {
  return {
    bot_id: 8507713167,
    dm_only: true,
    allowed_user_ids: [164795011],
    allowed_chat_ids: [164795011],
    status: { enabled: false, interval_ms: 700, ttl_ms: 300_000, delete_on_complete: true, suppress_typing_bubble: false },
    album: { flush_ms: 2000 },
    voice: { provider: 'groq', language: 'ru', model: 'whisper-large-v3-turbo' },
    webhook: { enabled: false, host: '127.0.0.1', port: 0 },
    permission_relay: { enabled: true, allowed_user_ids: [164795011], bash_only_proof: true },
    commands: { help: true, status: true, stop: true, reset: true, new: true },
    memory: {
      enabled: false,
      source_tag: 'tg',
      max_hot_bytes: 20480,
      trim_keep_lines: 600,
      buffer_ttl_ms: 5 * 60 * 1000,
      buffer_max_entries: 100,
    },
    progress: { enabled: false, edit_throttle_ms: 3000, recent_buffer: 10, session_ttl_ms: 600000 },
    task_mirror: { enabled: false, edit_throttle_ms: 3000, session_ttl_ms: 600000, collapse_completed_after: 5 },
    watcher: { enabled: false, debounce_ms: 10_000, busy_threshold_ms: 30_000 },
    tmux_mirror: { enabled: false, pane_target: '', socket_name: '', poll_interval_ms: 5000, line_count: 50, hide_segments: ['boot_banner', 'inbound_warning', 'footer_hints', 'input_box'], mode: 'latest_inbound_only', max_lines: 14, min_edit_interval_ms: 20000, max_edits_per_min: 3 },
    multichat: { enabled: false },
    ask_user_question: { enabled: false, timeout_ms: 300_000, max_preview_chars: 1000, yield_to_message: false },
    permission_gate: { enabled: false, timeout_ms: 120_000 },
    guest_mode: { enabled: true },
    // Rich disabled: guest replies must exercise answerGuestQuery only.
    richMessages: { enabled: false, perChatOptOut: [] },
  }
}

function makeStatePaths(): StatePaths {
  const root = mkdtempSync(join(tmpdir(), 'dashi-tools-guest-test-'))
  return {
    root,
    env: join(root, '.env'),
    config: join(root, 'config.json'),
    allowlist: join(root, 'allowlist.json'),
    pid: join(root, 'bot.pid'),
    lock: join(root, 'bot.lock'),
    updateOffset: join(root, 'update-offset'),
    inbox: join(root, 'inbox'),
    sessionIds: join(root, 'session-ids'),
    deadLetterUpdates: join(root, 'dead-letter', 'updates'),
    deadLetterWebhook: join(root, 'dead-letter', 'webhook'),
    deadLetterOutbound: join(root, 'dead-letter', 'outbound'),
    logs: {
      server: join(root, 'logs', 'server.log'),
      telegram: join(root, 'logs', 'telegram.log'),
      permissions: join(root, 'logs', 'permissions.jsonl'),
      webhook: join(root, 'logs', 'webhook.log'),
      ask_user_question: join(root, 'logs', 'ask-user-question.jsonl'),
      permission_gate: join(root, 'logs', 'permission-gate.jsonl'),
    },
  }
}

interface GuestCall {
  guestQueryId: string
  text: string
  opts: AnswerGuestQueryOpts
}

function makeStubApi(opts: { failures?: Error[] } = {}): {
  api: TelegramApi
  guestCalls: GuestCall[]
  sendMessageCalls: number
} {
  const guestCalls: GuestCall[] = []
  const failures = [...(opts.failures ?? [])]
  const counters = { sendMessage: 0 }
  const noop = async (): Promise<never> => {
    throw new Error('unexpected api call in guest tools test')
  }
  const api: TelegramApi = {
    sendMessage: async () => {
      counters.sendMessage += 1
      return { message_id: 1 }
    },
    // Guest replies must never take the rich path — throw loudly if they do.
    sendRichMessage: noop as unknown as TelegramApi['sendRichMessage'],
    editRichMessage: async () => ({ fallback: true }) as const,
    editMessageText: noop as unknown as TelegramApi['editMessageText'],
    setMessageReaction: noop as unknown as TelegramApi['setMessageReaction'],
    sendChatAction: async () => {},
    sendDocument: noop as unknown as TelegramApi['sendDocument'],
    sendPhoto: noop as unknown as TelegramApi['sendPhoto'],
    downloadFile: noop as unknown as TelegramApi['downloadFile'],
    deleteMessage: noop as unknown as TelegramApi['deleteMessage'],
    async sendWidget() { return { message_id: 0 } },
    async editWidgetData() {},
    answerGuestQuery: async (guestQueryId, text, guestOpts) => {
      const failure = failures.shift()
      if (failure) throw failure
      guestCalls.push({ guestQueryId, text, opts: guestOpts })
    },
  }
  return {
    api,
    guestCalls,
    get sendMessageCalls() {
      return counters.sendMessage
    },
  }
}

function makeStubStatusManager(): ToolDeps['statusManager'] {
  return {
    isActive: () => false,
    activeChatIds: () => [],
    start: async () => ({ chatId: '0', messageId: 0, startedAt: 0 }),
    update: async () => {},
    updateByChatId: async () => {},
    complete: async () => {},
    cancel: async () => {},
    noteHookActivity: () => {},
    noteToolActivity: () => {},
  } as unknown as ToolDeps['statusManager']
}

function makeDeps(opts: {
  api: TelegramApi
  registry?: GuestQueryRegistry
}): ToolDeps {
  return {
    config: makeConfig(),
    statePaths: makeStatePaths(),
    telegramApi: opts.api,
    log: silentLog,
    statusManager: makeStubStatusManager(),
    ...(opts.registry !== undefined ? { guestQueries: opts.registry } : {}),
  }
}

function replyReq(args: Record<string, unknown>): CallToolRequest {
  return { params: { name: 'reply', arguments: args } }
}

function registered(registry: GuestQueryRegistry, id: string): void {
  registry.register({
    guestQueryId: id,
    callerUserId: '164795011',
    callerChatId: '-100987',
    messageText: 'q',
  })
}

// Telegram HTML parse errors are matched by message shape — mirror the
// format grammY surfaces (see isTelegramHtmlParseError).
function htmlParseError(): Error {
  return new Error("Bad Request: can't parse entities: unclosed tag at byte offset 5")
}

function downloadReq(args: Record<string, unknown>): CallToolRequest {
  return { params: { name: 'download_attachment', arguments: args } }
}

// A download stub that records calls and returns a canned inbox path.
function makeDownloadApi(): { api: TelegramApi; downloadCalls: string[] } {
  const downloadCalls: string[] = []
  const noop = async (): Promise<never> => {
    throw new Error('unexpected api call in download test')
  }
  const api: TelegramApi = {
    sendMessage: noop as unknown as TelegramApi['sendMessage'],
    sendRichMessage: noop as unknown as TelegramApi['sendRichMessage'],
    editRichMessage: async () => ({ fallback: true }) as const,
    editMessageText: noop as unknown as TelegramApi['editMessageText'],
    setMessageReaction: noop as unknown as TelegramApi['setMessageReaction'],
    sendChatAction: async () => {},
    sendDocument: noop as unknown as TelegramApi['sendDocument'],
    sendPhoto: noop as unknown as TelegramApi['sendPhoto'],
    downloadFile: async (fileId: string) => {
      downloadCalls.push(fileId)
      return { path: `/inbox/${fileId}.bin`, size: 10 }
    },
    deleteMessage: noop as unknown as TelegramApi['deleteMessage'],
    async sendWidget() { return { message_id: 0 } },
    async editWidgetData() {},
    answerGuestQuery: noop as unknown as TelegramApi['answerGuestQuery'],
  }
  return { api, downloadCalls }
}

describe('download_attachment tool — guest path', () => {
  test('valid guest_query_id + foreign chat → succeeds, does NOT consume (reply still works)', async () => {
    const { api, downloadCalls } = makeDownloadApi()
    const registry = new GuestQueryRegistry()
    registered(registry, 'gq-dl') // callerChatId: -100987
    const deps = makeDeps({ api, registry })

    const result = await callTool(
      downloadReq({ chat_id: '-100987', file_id: 'FILE1', guest_query_id: 'gq-dl' }),
      deps,
    )
    expect(result.isError).toBeUndefined()
    expect(result.content[0]!.text).toBe('/inbox/FILE1.bin')
    expect(downloadCalls).toEqual(['FILE1'])

    // A SECOND download for the same guest turn still works (non-consuming).
    const second = await callTool(
      downloadReq({ chat_id: '-100987', file_id: 'FILE2', guest_query_id: 'gq-dl' }),
      deps,
    )
    expect(second.isError).toBeUndefined()
    expect(downloadCalls).toEqual(['FILE1', 'FILE2'])

    // And the one-shot REPLY is still claimable afterwards — download never
    // spent the query.
    expect(registry.claim('gq-dl').kind).toBe('ok')
  })

  test('chat mismatch with the query origin → error, no download', async () => {
    const { api, downloadCalls } = makeDownloadApi()
    const registry = new GuestQueryRegistry()
    registered(registry, 'gq-mismatch') // origin -100987
    const deps = makeDeps({ api, registry })

    const result = await callTool(
      downloadReq({ chat_id: '-100555', file_id: 'FILE1', guest_query_id: 'gq-mismatch' }),
      deps,
    )
    expect(result.isError).toBe(true)
    expect(downloadCalls.length).toBe(0)
  })

  test('unknown guest_query_id → error, no download', async () => {
    const { api, downloadCalls } = makeDownloadApi()
    const deps = makeDeps({ api, registry: new GuestQueryRegistry() })
    const result = await callTool(
      downloadReq({ chat_id: '-100987', file_id: 'FILE1', guest_query_id: 'ghost' }),
      deps,
    )
    expect(result.isError).toBe(true)
    expect(downloadCalls.length).toBe(0)
  })

  test('expired guest_query_id → error, no download', async () => {
    const { api, downloadCalls } = makeDownloadApi()
    // TTL 1ms registry so the entry is stale immediately.
    const registry = new GuestQueryRegistry(1, () => Date.now())
    registry.register({
      guestQueryId: 'gq-exp',
      callerUserId: '164795011',
      callerChatId: '-100987',
      messageText: 'q',
    })
    await new Promise((r) => setTimeout(r, 5))
    const deps = makeDeps({ api, registry })
    const result = await callTool(
      downloadReq({ chat_id: '-100987', file_id: 'FILE1', guest_query_id: 'gq-exp' }),
      deps,
    )
    expect(result.isError).toBe(true)
    expect(downloadCalls.length).toBe(0)
  })

  test('guest_query_id set but registry not wired → error', async () => {
    const { api, downloadCalls } = makeDownloadApi()
    const deps = makeDeps({ api }) // no registry
    const result = await callTool(
      downloadReq({ chat_id: '-100987', file_id: 'FILE1', guest_query_id: 'gq-x' }),
      deps,
    )
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toContain('guest_mode is not enabled')
    expect(downloadCalls.length).toBe(0)
  })

  test('regression: no guest_query_id + non-allowlisted chat still throws (allowlist path intact)', async () => {
    const { api, downloadCalls } = makeDownloadApi()
    const deps = makeDeps({ api, registry: new GuestQueryRegistry() })
    // -100987 is NOT in allowed_chat_ids ([164795011]) → assertAllowedChat refuses.
    const result = await callTool(
      downloadReq({ chat_id: '-100987', file_id: 'FILE1' }),
      deps,
    )
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toContain('not allowlisted')
    expect(downloadCalls.length).toBe(0)
  })

  test('no guest_query_id + allowlisted chat → normal download', async () => {
    const { api, downloadCalls } = makeDownloadApi()
    const deps = makeDeps({ api, registry: new GuestQueryRegistry() })
    // 164795011 IS in allowed_chat_ids.
    const result = await callTool(
      downloadReq({ chat_id: '164795011', file_id: 'FILE1' }),
      deps,
    )
    expect(result.isError).toBeUndefined()
    expect(downloadCalls).toEqual(['FILE1'])
  })
})

describe('reply tool — guest path', () => {
  test('happy path: answerGuestQuery once, HTML parse_mode, no sendMessage, no chat-allowlist check', async () => {
    const stub = makeStubApi()
    const registry = new GuestQueryRegistry()
    registered(registry, 'gq-1')
    const deps = makeDeps({ api: stub.api, registry })

    // chat_id is the FOREIGN chat — deliberately not in allowed_chat_ids.
    const result = await callTool(
      replyReq({ chat_id: '-100987', guest_query_id: 'gq-1', text: '**жирный** ответ' }),
      deps,
    )

    expect(result.isError).toBeUndefined()
    expect(result.content[0]!.text).toBe('guest answer sent')
    expect(stub.guestCalls.length).toBe(1)
    expect(stub.guestCalls[0]!.guestQueryId).toBe('gq-1')
    expect(stub.guestCalls[0]!.text).toContain('<b>жирный</b>')
    expect(stub.guestCalls[0]!.opts.parse_mode).toBe('HTML')
    expect(stub.sendMessageCalls).toBe(0)
    // One-shot: the claim is spent.
    expect(registry.claim('gq-1').kind).toBe('consumed')
  })

  test("format 'rich' degrades to HTML rendering — answerGuestQuery gets rendered body, never sendRichMessage", async () => {
    const stub = makeStubApi()
    const registry = new GuestQueryRegistry()
    registered(registry, 'gq-rich')
    const deps = makeDeps({ api: stub.api, registry })

    // answerGuestQuery has no rich_message payload: 'rich' must render the
    // same HTML subset as the default path (sendRichMessage stub throws, so
    // any rich attempt fails this test loudly).
    const result = await callTool(
      replyReq({
        chat_id: '-100987',
        guest_query_id: 'gq-rich',
        text: '**жирный** ответ',
        format: 'rich',
      }),
      deps,
    )

    expect(result.isError).toBeUndefined()
    expect(stub.guestCalls.length).toBe(1)
    expect(stub.guestCalls[0]!.text).toContain('<b>жирный</b>')
    expect(stub.guestCalls[0]!.opts.parse_mode).toBe('HTML')
    expect(stub.sendMessageCalls).toBe(0)
  })

  test('unknown guest query → tool error, no API call', async () => {
    const stub = makeStubApi()
    const deps = makeDeps({ api: stub.api, registry: new GuestQueryRegistry() })
    const result = await callTool(
      replyReq({ chat_id: '-100987', guest_query_id: 'ghost', text: 'x' }),
      deps,
    )
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toContain('unknown')
    expect(stub.guestCalls.length).toBe(0)
  })

  test('second reply to the same query → consumed error', async () => {
    const stub = makeStubApi()
    const registry = new GuestQueryRegistry()
    registered(registry, 'gq-2')
    const deps = makeDeps({ api: stub.api, registry })

    await callTool(replyReq({ chat_id: '-100987', guest_query_id: 'gq-2', text: 'a' }), deps)
    const second = await callTool(
      replyReq({ chat_id: '-100987', guest_query_id: 'gq-2', text: 'b' }),
      deps,
    )
    expect(second.isError).toBe(true)
    expect(second.content[0]!.text).toContain('consumed')
    expect(stub.guestCalls.length).toBe(1)
  })

  test('attachments are rejected before the claim is spent', async () => {
    const stub = makeStubApi()
    const registry = new GuestQueryRegistry()
    registered(registry, 'gq-3')
    const deps = makeDeps({ api: stub.api, registry })

    const result = await callTool(
      replyReq({
        chat_id: '-100987',
        guest_query_id: 'gq-3',
        text: 'x',
        files: ['/tmp/pic.png'],
      }),
      deps,
    )
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toContain('text-only')
    // Claim untouched — a follow-up text-only reply still works.
    expect(registry.claim('gq-3').kind).toBe('ok')
  })

  test('reply_to is rejected before the claim is spent', async () => {
    const stub = makeStubApi()
    const registry = new GuestQueryRegistry()
    registered(registry, 'gq-4')
    const deps = makeDeps({ api: stub.api, registry })

    const result = await callTool(
      replyReq({ chat_id: '-100987', guest_query_id: 'gq-4', text: 'x', reply_to: '5' }),
      deps,
    )
    expect(result.isError).toBe(true)
    expect(registry.claim('gq-4').kind).toBe('ok')
  })

  test('long body ships as ONE truncated message and flags it', async () => {
    const stub = makeStubApi()
    const registry = new GuestQueryRegistry()
    registered(registry, 'gq-5')
    const deps = makeDeps({ api: stub.api, registry })

    const long = 'а'.repeat(9000)
    const result = await callTool(
      replyReq({ chat_id: '-100987', guest_query_id: 'gq-5', text: long }),
      deps,
    )
    expect(result.isError).toBeUndefined()
    expect(result.content[0]!.text).toContain('TRUNCATED')
    expect(stub.guestCalls.length).toBe(1)
    expect(stub.guestCalls[0]!.text.length).toBeLessThanOrEqual(4096)
  })

  test('HTML parse error retries the same query as plain text', async () => {
    const stub = makeStubApi({ failures: [htmlParseError()] })
    const registry = new GuestQueryRegistry()
    registered(registry, 'gq-6')
    const deps = makeDeps({ api: stub.api, registry })

    const result = await callTool(
      replyReq({ chat_id: '-100987', guest_query_id: 'gq-6', text: 'ответ' }),
      deps,
    )
    expect(result.isError).toBeUndefined()
    expect(stub.guestCalls.length).toBe(1)
    expect(stub.guestCalls[0]!.opts.parse_mode).toBeUndefined()
  })

  test('hard send failure releases the claim for retry', async () => {
    const stub = makeStubApi({ failures: [new Error('network down')] })
    const registry = new GuestQueryRegistry()
    registered(registry, 'gq-7')
    const deps = makeDeps({ api: stub.api, registry })

    const result = await callTool(
      replyReq({ chat_id: '-100987', guest_query_id: 'gq-7', text: 'x' }),
      deps,
    )
    expect(result.isError).toBe(true)
    // release() re-armed the claim — a retry succeeds.
    const retry = await callTool(
      replyReq({ chat_id: '-100987', guest_query_id: 'gq-7', text: 'x' }),
      deps,
    )
    expect(retry.isError).toBeUndefined()
    expect(stub.guestCalls.length).toBe(1)
  })

  test('guest_query_id without a wired registry → clear tool error', async () => {
    const stub = makeStubApi()
    const deps = makeDeps({ api: stub.api })
    const result = await callTool(
      replyReq({ chat_id: '-100987', guest_query_id: 'gq-8', text: 'x' }),
      deps,
    )
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toContain('guest_mode is not enabled')
  })

  test('markdownv2 entity-parse error also retries as plain text (Fable #2)', async () => {
    const stub = makeStubApi({ failures: [htmlParseError()] })
    const registry = new GuestQueryRegistry()
    registered(registry, 'gq-9')
    const deps = makeDeps({ api: stub.api, registry })

    const result = await callTool(
      replyReq({
        chat_id: '-100987',
        guest_query_id: 'gq-9',
        text: '*broken _markdown',
        format: 'markdownv2',
      }),
      deps,
    )
    expect(result.isError).toBeUndefined()
    expect(stub.guestCalls.length).toBe(1)
    expect(stub.guestCalls[0]!.opts.parse_mode).toBeUndefined()
  })

  test('plain-text fallback ships the PRE-render body, not HTML tag soup (Fable #3)', async () => {
    const stub = makeStubApi({ failures: [htmlParseError()] })
    const registry = new GuestQueryRegistry()
    registered(registry, 'gq-10')
    const deps = makeDeps({ api: stub.api, registry })

    await callTool(
      replyReq({ chat_id: '-100987', guest_query_id: 'gq-10', text: '**жирный** текст' }),
      deps,
    )
    expect(stub.guestCalls.length).toBe(1)
    expect(stub.guestCalls[0]!.text).toBe('**жирный** текст')
    expect(stub.guestCalls[0]!.text).not.toContain('<b>')
  })

  test('double failure (parse error, then hard error) releases the claim', async () => {
    const stub = makeStubApi({ failures: [htmlParseError(), new Error('network down')] })
    const registry = new GuestQueryRegistry()
    registered(registry, 'gq-11')
    const deps = makeDeps({ api: stub.api, registry })

    const result = await callTool(
      replyReq({ chat_id: '-100987', guest_query_id: 'gq-11', text: 'x' }),
      deps,
    )
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toContain('network down')
    // Claim re-armed — a retry succeeds.
    const retry = await callTool(
      replyReq({ chat_id: '-100987', guest_query_id: 'gq-11', text: 'x' }),
      deps,
    )
    expect(retry.isError).toBeUndefined()
  })

  test('chat_id mismatch with the query origin refuses and re-arms (Fable #5)', async () => {
    const stub = makeStubApi()
    const registry = new GuestQueryRegistry()
    registered(registry, 'gq-12') // callerChatId: -100987
    const deps = makeDeps({ api: stub.api, registry })

    const result = await callTool(
      replyReq({ chat_id: '-100555', guest_query_id: 'gq-12', text: 'x' }),
      deps,
    )
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toContain('-100987')
    expect(stub.guestCalls.length).toBe(0)
    // Claim was released — the correct pair still works.
    const correct = await callTool(
      replyReq({ chat_id: '-100987', guest_query_id: 'gq-12', text: 'x' }),
      deps,
    )
    expect(correct.isError).toBeUndefined()
  })

  test('successful answer is frozen — release cannot re-open it (confirm path)', async () => {
    const stub = makeStubApi()
    const registry = new GuestQueryRegistry()
    registered(registry, 'gq-13')
    const deps = makeDeps({ api: stub.api, registry })

    await callTool(replyReq({ chat_id: '-100987', guest_query_id: 'gq-13', text: 'a' }), deps)
    registry.release('gq-13') // hostile/buggy release after success
    const again = await callTool(
      replyReq({ chat_id: '-100987', guest_query_id: 'gq-13', text: 'b' }),
      deps,
    )
    expect(again.isError).toBe(true)
    expect(again.content[0]!.text).toContain('consumed')
    expect(stub.guestCalls.length).toBe(1)
  })
})

// ── Guest layout: one collapsed block + optional URL button (#861) ──────
const OPEN = '<blockquote expandable>'
const CLOSE = '</blockquote>'
const LONG_LINE = 'Длинная строка ответа про агентов и их настройку. '

function longMarkdown(): string {
  return `**Суть:** ${LONG_LINE.repeat(8)}\n\n**Подраздел**\n- пункт ${LONG_LINE}\n- пункт ${LONG_LINE}`
}

async function sendGuest(
  stub: ReturnType<typeof makeStubApi>,
  id: string,
  args: Record<string, unknown>,
): Promise<Awaited<ReturnType<typeof callTool>>> {
  const registry = new GuestQueryRegistry()
  registered(registry, id)
  const deps = makeDeps({ api: stub.api, registry })
  return callTool(replyReq({ chat_id: '-100987', guest_query_id: id, ...args }), deps)
}

describe('reply tool — guest layout (collapsed block, button)', () => {
  test('long answer is wrapped in ONE expandable blockquote, previews disabled', async () => {
    const stub = makeStubApi()
    const result = await sendGuest(stub, 'gl-1', { text: longMarkdown() })
    expect(result.isError).toBeUndefined()
    const call = stub.guestCalls[0]!
    expect(call.text.startsWith(OPEN)).toBe(true)
    expect(call.text.endsWith(CLOSE)).toBe(true)
    expect(call.text.split('<blockquote').length - 1).toBe(1)
    expect(call.text).toContain('<b>Подраздел</b>')
    expect(call.opts.parse_mode).toBe('HTML')
    expect(call.opts.link_preview_options).toEqual({ is_disabled: true })
    // A flood ban met here must not hold the guest answers of other chats.
    expect(call.opts.chat_id).toBe('-100987')
    expect(call.opts.reply_markup).toBeUndefined()
  })

  test('short answer (≤ threshold visible chars) is sent unwrapped', async () => {
    const stub = makeStubApi()
    await sendGuest(stub, 'gl-2', { text: '**жирный** ответ' })
    expect(stub.guestCalls[0]!.text).toBe('<b>жирный</b> ответ')
  })

  test('already exactly one expandable blockquote is not double-wrapped', async () => {
    const stub = makeStubApi()
    const inner = LONG_LINE.repeat(8)
    await sendGuest(stub, 'gl-3', { text: `${OPEN}${inner}${CLOSE}` })
    const text = stub.guestCalls[0]!.text
    expect(text.split('<blockquote').length - 1).toBe(1)
    expect(text.split('</blockquote>').length - 1).toBe(1)
    expect(text.startsWith(OPEN)).toBe(true)
  })

  test('inner blockquote tags are stripped (text kept) before wrapping', async () => {
    const stub = makeStubApi()
    const body = `Вступление. ${LONG_LINE.repeat(5)}\n\n<blockquote>цитата внутри</blockquote>\n\n${LONG_LINE.repeat(4)}`
    await sendGuest(stub, 'gl-4', { text: body })
    const text = stub.guestCalls[0]!.text
    expect(text.split('<blockquote').length - 1).toBe(1)
    expect(text.split('</blockquote>').length - 1).toBe(1)
    expect(text).toContain('цитата внутри')
    expect(text.startsWith(OPEN)).toBe(true)
  })

  test('4096 cap holds after wrapping (truncated long answer)', async () => {
    const stub = makeStubApi()
    const result = await sendGuest(stub, 'gl-5', { text: 'а'.repeat(9000) })
    expect(result.content[0]!.text).toContain('TRUNCATED')
    const text = stub.guestCalls[0]!.text
    expect(text.length).toBeLessThanOrEqual(4096)
    expect(text.startsWith(OPEN)).toBe(true)
    expect(text.endsWith(CLOSE)).toBe(true)
  })

  test('markdownv2 / text answers are not wrapped', async () => {
    const stub = makeStubApi()
    await sendGuest(stub, 'gl-6', { text: LONG_LINE.repeat(10), format: 'text' })
    expect(stub.guestCalls[0]!.text).not.toContain('<blockquote')
  })

  test('guest_button is passed as one URL button in one row', async () => {
    const stub = makeStubApi()
    const result = await sendGuest(stub, 'gl-7', {
      text: longMarkdown(),
      guest_button: { text: 'Спросить ещё ↗', url: 'https://t.me/somebot?start=ask' },
    })
    expect(result.isError).toBeUndefined()
    expect(stub.guestCalls[0]!.opts.reply_markup).toEqual({
      inline_keyboard: [[{ text: 'Спросить ещё ↗', url: 'https://t.me/somebot?start=ask' }]],
    })
  })

  test.each([
    ['http url', { text: 'x', url: 'http://example.com' }],
    ['javascript url', { text: 'x', url: 'javascript:alert(1)' }],
    ['tg:// url', { text: 'x', url: 'tg://resolve?domain=a' }],
    ['empty text', { text: '', url: 'https://example.com' }],
    ['text > 40', { text: 'я'.repeat(41), url: 'https://example.com' }],
    ['extra callback_data', { text: 'x', url: 'https://example.com', callback_data: 'a' }],
  ])('invalid guest_button (%s) is rejected BEFORE the claim is spent', async (_n, button) => {
    const stub = makeStubApi()
    const registry = new GuestQueryRegistry()
    registered(registry, 'gl-8')
    const deps = makeDeps({ api: stub.api, registry })
    const result = await callTool(
      replyReq({ chat_id: '-100987', guest_query_id: 'gl-8', text: longMarkdown(), guest_button: button }),
      deps,
    )
    expect(result.isError).toBe(true)
    expect(stub.guestCalls.length).toBe(0)
    expect(registry.claim('gl-8').kind).toBe('ok')
  })

  test('guest_button without guest_query_id is rejected', async () => {
    const stub = makeStubApi()
    const deps = makeDeps({ api: stub.api })
    const result = await callTool(
      replyReq({
        chat_id: '164795011',
        text: 'x',
        guest_button: { text: 'x', url: 'https://example.com' },
      }),
      deps,
    )
    expect(result.isError).toBe(true)
  })

  test('markup rejection by Telegram → one retry as plain text WITHOUT reply_markup', async () => {
    const stub = makeStubApi({ failures: [markupError400()] })
    const result = await sendGuest(stub, 'gl-9', {
      text: longMarkdown(),
      guest_button: { text: 'Открыть', url: 'https://example.com/x' },
    })
    expect(result.isError).toBeUndefined()
    expect(stub.guestCalls.length).toBe(1)
    const call = stub.guestCalls[0]!
    expect(call.opts.reply_markup).toBeUndefined()
    expect(call.opts.parse_mode).toBeUndefined()
    expect(call.text).not.toContain('<blockquote')
    expect(call.opts.link_preview_options).toEqual({ is_disabled: true })
    // A flood ban met here must not hold the guest answers of other chats.
    expect(call.opts.chat_id).toBe('-100987')
  })

  test('parse error on wrapped body → plain fallback drops markup too', async () => {
    const stub = makeStubApi({ failures: [htmlParseError()] })
    await sendGuest(stub, 'gl-10', {
      text: longMarkdown(),
      guest_button: { text: 'Открыть', url: 'https://example.com/x' },
    })
    expect(stub.guestCalls[0]!.opts.reply_markup).toBeUndefined()
    expect(stub.guestCalls[0]!.opts.parse_mode).toBeUndefined()
  })

  test('unrelated hard error with a button still releases the claim (no retry)', async () => {
    const stub = makeStubApi({ failures: [new Error('network down')] })
    const registry = new GuestQueryRegistry()
    registered(registry, 'gl-11')
    const deps = makeDeps({ api: stub.api, registry })
    const result = await callTool(
      replyReq({
        chat_id: '-100987',
        guest_query_id: 'gl-11',
        text: longMarkdown(),
        guest_button: { text: 'Открыть', url: 'https://example.com/x' },
      }),
      deps,
    )
    expect(result.isError).toBe(true)
    expect(registry.claim('gl-11').kind).toBe('ok')
  })
})


// ── #861 review fixes: final-payload cap, blockquote strip, button, fallback ──

function markupError400(): Error {
  return Object.assign(new Error('Bad Request: BUTTON_URL_INVALID'), { error_code: 400 })
}

// Same stub, but every guest call goes through the REAL safe wrapper — the
// last layer that redacts and validates (the stub alone misses both).
function makeSafeStub(extraSecrets: string[] = [], failures: Error[] = []): {
  stub: ReturnType<typeof makeStubApi>
  api: TelegramApi
} {
  const stub = makeStubApi({ failures })
  return { stub, api: createSafeTelegramApi(stub.api, silentLog, extraSecrets) }
}

async function sendViaSafe(
  api: TelegramApi,
  id: string,
  args: Record<string, unknown>,
): Promise<{ result: Awaited<ReturnType<typeof callTool>>; registry: GuestQueryRegistry }> {
  const registry = new GuestQueryRegistry()
  registered(registry, id)
  const deps = makeDeps({ api, registry })
  const result = await callTool(replyReq({ chat_id: '-100987', guest_query_id: id, ...args }), deps)
  return { result, registry }
}

function expectSendable(call: GuestCall): void {
  expect(call.text.length).toBeLessThanOrEqual(4096)
  if (call.opts.parse_mode === 'HTML') {
    expect(validateTelegramHtml(call.text).downgraded).toBe(false)
  } else {
    // plain body: no tags, no escaped entities shown to the reader
    expect(call.text).not.toContain('&lt;')
    expect(call.text).not.toMatch(/<\/?[a-z]/i)
  }
}

describe('reply tool — guest final-payload cap through the safe wrapper (B1)', () => {
  test('cut inside <b> (4094-char input) ships ≤ 4096 and is valid', async () => {
    const { stub, api } = makeSafeStub()
    const { result } = await sendViaSafe(api, 'f-1', { text: '**' + 'я'.repeat(4090) + '**' })
    expect(result.isError).toBeUndefined()
    expect(stub.guestCalls.length).toBe(1)
    expectSendable(stub.guestCalls[0]!)
  })

  test('redaction growth (4060-char input) ships ≤ 4096 and is valid', async () => {
    const { stub, api } = makeSafeStub()
    const { result } = await sendViaSafe(api, 'f-2', { text: '?key=x '.repeat(5) + 'я'.repeat(4025) })
    expect(result.isError).toBeUndefined()
    expect(stub.guestCalls.length).toBe(1)
    expectSendable(stub.guestCalls[0]!)
    expect(stub.guestCalls[0]!.text).toContain('[REDACTED]')
  })

  test('links + redaction + long tail still ships ≤ 4096 and valid', async () => {
    const { stub, api } = makeSafeStub()
    const text = '[x](https://example.com/?key=x) '.repeat(150) + 'я'.repeat(3000)
    const { result } = await sendViaSafe(api, 'f-3', { text })
    expect(result.isError).toBeUndefined()
    expectSendable(stub.guestCalls[0]!)
  })

  test('short (non-collapsed) overflow after redaction is also bounded', async () => {
    const { stub, api } = makeSafeStub()
    const { result } = await sendViaSafe(api, 'f-4', { text: '?key=x '.repeat(600), format: 'text' })
    expect(result.isError).toBeUndefined()
    expect(stub.guestCalls[0]!.text.length).toBeLessThanOrEqual(4096)
  })
})

describe('reply tool — guest blockquote strip before the branch (N1)', () => {
  test.each([
    ['plain expandable', '<blockquote expandable>короткий</blockquote>'],
    ['uppercase', '<BLOCKQUOTE>короткий</BLOCKQUOTE>'],
    ['attributes', '<blockquote data-x="a" expandable>короткий</blockquote>'],
  ])('short answer: model-written blockquote (%s) is stripped, text kept', async (_n, text) => {
    const stub = makeStubApi()
    await sendGuest(stub, 'n1-a', { text })
    const sent = stub.guestCalls[0]!.text
    expect(sent.toLowerCase()).not.toContain('<blockquote')
    expect(sent).toBe('короткий')
  })

  test('long answer: uppercase and attribute-carrying blockquote tags are stripped', async () => {
    const stub = makeStubApi()
    await sendGuest(stub, 'n1-b', {
      text: `${LONG_LINE.repeat(4)}\n\n<BLOCKQUOTE data-x="a">цитата</BLOCKQUOTE>\n\n${LONG_LINE.repeat(4)}`,
    })
    const sent = stub.guestCalls[0]!.text
    expect(sent.toLowerCase().split('<blockquote').length - 1).toBe(1)
    expect(sent).toContain('цитата')
  })

  test('escaped &lt;blockquote&gt; stays visible text', async () => {
    const stub = makeStubApi()
    await sendGuest(stub, 'n1-c', { text: '&lt;blockquote&gt;текст&lt;/blockquote&gt;' })
    expect(stub.guestCalls[0]!.text).toContain('&amp;lt;blockquote&amp;gt;')
  })
})

describe('reply tool — guest_button URL and text validation (N2, N3)', () => {
  test.each([
    ['no slashes', 'https:example.com'],
    ['newline inside', 'https://exa\nmple.com'],
    ['surrounding spaces', ' https://example.com '],
    ['tab', 'https://example.com/a\tb'],
    ['uppercase scheme', 'HTTPS://example.com'],
  ])('url (%s) is rejected before the claim', async (_n, url) => {
    const stub = makeStubApi()
    const registry = new GuestQueryRegistry()
    registered(registry, 'n2-a')
    const deps = makeDeps({ api: stub.api, registry })
    const result = await callTool(
      replyReq({ chat_id: '-100987', guest_query_id: 'n2-a', text: 'x', guest_button: { text: 'ok', url } }),
      deps,
    )
    expect(result.isError).toBe(true)
    expect(stub.guestCalls.length).toBe(0)
    expect(registry.claim('n2-a').kind).toBe('ok')
  })

  test('whitespace-only button text is rejected', async () => {
    const stub = makeStubApi()
    const result = await sendGuest(stub, 'n2-b', {
      text: 'x',
      guest_button: { text: '   ', url: 'https://example.com' },
    })
    expect(result.isError).toBe(true)
    expect(stub.guestCalls.length).toBe(0)
  })

  test('the validated canonical URL is what gets sent', async () => {
    const stub = makeStubApi()
    await sendGuest(stub, 'n2-c', {
      text: 'x',
      guest_button: { text: 'ok', url: 'https://Example.com' },
    })
    expect(stub.guestCalls[0]!.opts.reply_markup).toEqual({
      inline_keyboard: [[{ text: 'ok', url: 'https://example.com/' }]],
    })
  })

  test('percent-encoded secret key in the URL is rejected before the claim', async () => {
    const stub = makeStubApi()
    const registry = new GuestQueryRegistry()
    registered(registry, 'n3-a')
    const deps = makeDeps({ api: stub.api, registry })
    const result = await callTool(
      replyReq({
        chat_id: '-100987',
        guest_query_id: 'n3-a',
        text: 'x',
        guest_button: { text: 'ok', url: 'https://example.com/?%74oken=fake-short-secret' },
      }),
      deps,
    )
    expect(result.isError).toBe(true)
    expect(stub.guestCalls.length).toBe(0)
    expect(registry.claim('n3-a').kind).toBe('ok')
  })

  test('wrapper drops a button whose URL carries a percent-encoded known secret', async () => {
    const secret = 'Zq9/known+extra=secret'
    const { stub, api } = makeSafeStub([secret])
    const { result } = await sendViaSafe(api, 'n3-b', {
      text: 'x',
      guest_button: { text: 'ok', url: `https://example.com/p?v=${encodeURIComponent(secret)}` },
    })
    expect(result.isError).toBeUndefined()
    expect(stub.guestCalls.length).toBe(1)
    expect(stub.guestCalls[0]!.opts.reply_markup).toBeUndefined()
    expect(JSON.stringify(stub.guestCalls[0])).not.toContain(encodeURIComponent(secret))
  })
})

describe('reply tool — guest retry narrowing and plain fallback', () => {
  test('markup-looking error WITHOUT error_code 400 is not retried', async () => {
    const stub = makeStubApi({ failures: [new Error('BUTTON_URL_INVALID')] })
    const registry = new GuestQueryRegistry()
    registered(registry, 'r-1')
    const deps = makeDeps({ api: stub.api, registry })
    const result = await callTool(
      replyReq({
        chat_id: '-100987',
        guest_query_id: 'r-1',
        text: 'x',
        guest_button: { text: 'ok', url: 'https://example.com/x' },
      }),
      deps,
    )
    expect(result.isError).toBe(true)
    expect(stub.guestCalls.length).toBe(0)
    expect(registry.claim('r-1').kind).toBe('ok')
  })

  test('plain fallback strips HTML tags from the model text', async () => {
    const stub = makeStubApi({ failures: [htmlParseError()] })
    await sendGuest(stub, 'r-2', { text: '<b>жирный</b> текст <a href="https://example.com">ссылка</a>' })
    const call = stub.guestCalls[0]!
    expect(call.text).toBe('жирный текст ссылка')
    expect(call.opts.parse_mode).toBeUndefined()
  })

  test('plain fallback via the safe wrapper is bounded and has no tags or literal entities', async () => {
    const { stub, api } = makeSafeStub([], [htmlParseError()])
    await sendViaSafe(api, 'r-3', { text: '<b>' + 'я'.repeat(5000) + '</b>' })
    expectSendable(stub.guestCalls[0]!)
  })
})
