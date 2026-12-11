import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import {
  callTool,
  listTools,
  type AnswerGuestQueryOpts,
  type CallToolRequest,
  type DownloadResult,
  type EditOpts,
  type SendDocumentOpts,
  type SendMessageOpts,
  type TelegramApi,
  type ToolDeps,
} from '../../src/channel/tools.js'
import type { AppConfig, StatePaths } from '../../src/config.js'
import { createLogger } from '../../src/log.js'
import { createRichLatch } from '../../src/safety/rich-latch.js'

// Silent logger to keep test output clean.
const silentLog = createLogger('test', { stream: { write: () => true } as unknown as NodeJS.WritableStream })

function makeStubApi(overrides: Partial<TelegramApi> = {}): TelegramApi {
  return {
    sendMessage: async (_chatId: string, _text: string, _opts: SendMessageOpts) => ({ message_id: 1 }),
    // Default rich stub reports fallback so legacy reply tests (richMessages
    // disabled in makeConfig) never accidentally exercise the rich path.
    sendRichMessage: async () => ({ fallback: true as const }),
    editRichMessage: async () => ({ fallback: true as const }),
    editMessageText: async (_chatId: string, _messageId: number, _text: string, _opts: EditOpts) => {
      /* noop */
    },
    setMessageReaction: async (_chatId: string, _messageId: number, _emoji: string) => {
      /* noop */
    },
    sendChatAction: async () => {
      /* noop */
    },
    sendDocument: async (_chatId: string, _filePath: string, _opts: SendDocumentOpts) => ({ message_id: 2 }),
    sendPhoto: async (_chatId: string, _filePath: string, _opts: SendDocumentOpts) => ({ message_id: 3 }),
    downloadFile: async (_fileId: string, destDir: string): Promise<DownloadResult> => ({
      path: join(destDir, 'fake.bin'),
      size: 0,
    }),
    deleteMessage: async (_chatId: string, _messageId: number) => {
      /* noop */
    },
    async sendWidget() { return { message_id: 0 } },
    async editWidgetData() {},
    answerGuestQuery: async (_guestQueryId: string, _text: string, _opts: AnswerGuestQueryOpts) => {
      /* noop */
    },
    ...overrides,
  }
}

function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    bot_id: 8507713167,
    dm_only: true,
    allowed_user_ids: [164795011],
    allowed_chat_ids: [164795011],
    status: { enabled: true, interval_ms: 700, ttl_ms: 300_000, delete_on_complete: true, suppress_typing_bubble: false },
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
    progress: {
      enabled: true,
      edit_throttle_ms: 3000,
      recent_buffer: 10,
      session_ttl_ms: 600000,
    },
    task_mirror: {
      enabled: true,
      edit_throttle_ms: 3000,
      session_ttl_ms: 600000,
      collapse_completed_after: 5,
    },
    watcher: {
      enabled: true,
      debounce_ms: 10_000,
      busy_threshold_ms: 30_000,
    },
    tmux_mirror: { enabled: false, pane_target: '', socket_name: '', poll_interval_ms: 5000, line_count: 50, hide_segments: ['boot_banner', 'inbound_warning', 'footer_hints', 'input_box'], mode: 'latest_inbound_only', max_lines: 14, min_edit_interval_ms: 20000, max_edits_per_min: 3 },
    multichat: { enabled: false },
    ask_user_question: { enabled: false, timeout_ms: 300_000, max_preview_chars: 1000 },
    permission_gate: { enabled: false, timeout_ms: 120_000 },
    richMessages: { enabled: false, perChatOptOut: [] },
    ...overrides,
  }
}

function makeStatePaths(): StatePaths {
  const root = mkdtempSync(join(tmpdir(), 'dashi-channel-tools-test-'))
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

// Inert StatusManager stub for tests that don't exercise status flow.
function makeStubStatusManager(): ToolDeps['statusManager'] {
  return {
    isActive: () => false,
    activeChatIds: () => [],
    start: async () => ({ chatId: '0', messageId: 0, startedAt: 0 }),
    update: async () => {},
    updateByChatId: async () => {},
    complete: async () => {},
    cancel: async () => {},
  } as unknown as ToolDeps['statusManager']
}

function makeDeps(overrides: Partial<ToolDeps> = {}): ToolDeps {
  return {
    config: makeConfig(),
    statePaths: makeStatePaths(),
    telegramApi: makeStubApi(),
    log: silentLog,
    statusManager: makeStubStatusManager(),
    ...overrides,
  }
}

function callReq(name: string, args: Record<string, unknown>): CallToolRequest {
  return { params: { name, arguments: args } }
}

describe('listTools', () => {
  test('returns 11 tools with stable order: reply, react, download_attachment, edit_message, status, autonomy, send_widget, edit_widget_data, send_component, update_component, component_schema', () => {
    const tools = listTools()
    expect(tools.map(t => t.name)).toEqual([
      'reply',
      'react',
      'download_attachment',
      'edit_message',
      'status',
      'autonomy',
      'send_widget',
      'edit_widget_data',
      'send_component',
      'update_component',
      'component_schema',
    ])
  })

  test('autonomy tool input schema requires chat_id and action', () => {
    const autonomy = listTools().find(t => t.name === 'autonomy')
    expect(autonomy?.inputSchema.required).toEqual(['chat_id', 'action'])
  })

  test('reply tool input schema requires chat_id and text', () => {
    const reply = listTools().find(t => t.name === 'reply')
    expect(reply?.inputSchema.required).toEqual(['chat_id', 'text'])
  })
})

describe('callTool', () => {
  test('status tool no-ops cleanly when no active session (returns no-op content)', async () => {
    const deps = makeDeps()
    const result = await callTool(
      callReq('status', { chat_id: '164795011', state: 'thinking' }),
      deps,
    )
    expect(result.isError).toBeUndefined()
    expect(result.content[0]?.text).toContain('no-op')
    rmSync(deps.statePaths.root, { recursive: true, force: true })
  })

  test('status tool rejects missing state via zod', async () => {
    const deps = makeDeps()
    const result = await callTool(callReq('status', { chat_id: '164795011' }), deps)
    expect(result.isError).toBe(true)
    expect(result.content[0]?.text).toContain('state')
    rmSync(deps.statePaths.root, { recursive: true, force: true })
  })

  test('status tool with state=tool requires tool_name', async () => {
    let active = true
    const stubMgr = {
      isActive: () => active,
      activeChatIds: () => ['164795011'],
      start: async () => ({ chatId: '164795011', messageId: 1, startedAt: 0 }),
      update: async () => {},
      updateByChatId: async () => {},
      complete: async () => { active = false },
      cancel: async () => { active = false },
    } as unknown as ToolDeps['statusManager']
    const deps = makeDeps({ statusManager: stubMgr })
    const result = await callTool(
      callReq('status', { chat_id: '164795011', state: 'tool' }),
      deps,
    )
    expect(result.isError).toBe(true)
    expect(result.content[0]?.text).toContain('tool_name')
    rmSync(deps.statePaths.root, { recursive: true, force: true })
  })

  test('status tool routes stopped to manager.cancel', async () => {
    const calls: string[] = []
    const stubMgr = {
      isActive: () => true,
      activeChatIds: () => ['164795011'],
      start: async () => ({ chatId: '164795011', messageId: 1, startedAt: 0 }),
      update: async () => { calls.push('update') },
      updateByChatId: async () => { calls.push('updateByChatId') },
      complete: async () => { calls.push('complete') },
      cancel: async (_id: string, reason: string) => { calls.push(`cancel:${reason}`) },
    } as unknown as ToolDeps['statusManager']
    const deps = makeDeps({ statusManager: stubMgr })
    const result = await callTool(
      callReq('status', { chat_id: '164795011', state: 'stopped', reason: 'oops' }),
      deps,
    )
    expect(result.isError).toBeUndefined()
    expect(calls).toContain('cancel:oops')
    rmSync(deps.statePaths.root, { recursive: true, force: true })
  })

  test('unknown tool name returns isError content', async () => {
    const deps = makeDeps()
    const result = await callTool(callReq('does_not_exist', {}), deps)
    expect(result.isError).toBe(true)
    expect(result.content[0]?.text).toContain('unknown tool')
    rmSync(deps.statePaths.root, { recursive: true, force: true })
  })

  test('reply with files when workspace_root absent rejects with clear tool error', async () => {
    const deps = makeDeps()
    expect(deps.config.workspace_root).toBeUndefined()
    const result = await callTool(
      callReq('reply', {
        chat_id: '164795011',
        text: 'hi',
        files: ['/tmp/anything.png'],
      }),
      deps,
    )
    expect(result.isError).toBe(true)
    expect(result.content[0]?.text).toContain('TELEGRAM_WORKSPACE_ROOT')
    rmSync(deps.statePaths.root, { recursive: true, force: true })
  })

  test('reply without files succeeds via stub api', async () => {
    let captured: { chatId: string; text: string } | null = null
    const api = makeStubApi({
      sendMessage: async (chatId, text) => {
        captured = { chatId, text }
        return { message_id: 99 }
      },
    })
    const deps = makeDeps({ telegramApi: api })
    const result = await callTool(callReq('reply', { chat_id: '164795011', text: 'hello' }), deps)
    expect(result.isError).toBeUndefined()
    expect(captured).not.toBeNull()
    expect(captured!.chatId).toBe('164795011')
    expect(captured!.text).toBe('hello')
    expect(result.content[0]?.text).toContain('sent')
    expect(result.content[0]?.text).toContain('99')
    rmSync(deps.statePaths.root, { recursive: true, force: true })
  })

  test('reply rejects missing required chat_id via zod', async () => {
    const deps = makeDeps()
    const result = await callTool(callReq('reply', { text: 'hi' }), deps)
    expect(result.isError).toBe(true)
    rmSync(deps.statePaths.root, { recursive: true, force: true })
  })

  test('reply with format=html converts markdown and sends with parse_mode=HTML', async () => {
    const captured: Array<{ text: string; opts: SendMessageOpts }> = []
    const api = makeStubApi({
      sendMessage: async (_chatId, text, opts) => {
        captured.push({ text, opts })
        return { message_id: 100 + captured.length }
      },
    })
    const deps = makeDeps({ telegramApi: api })
    const result = await callTool(
      callReq('reply', {
        chat_id: '164795011',
        text: 'Hello **bold** world',
        format: 'html',
      }),
      deps,
    )
    expect(result.isError).toBeUndefined()
    expect(captured.length).toBe(1)
    expect(captured[0]!.opts.parse_mode).toBe('HTML')
    expect(captured[0]!.text).toContain('<b>bold</b>')
    rmSync(deps.statePaths.root, { recursive: true, force: true })
  })

  test('reply tool applies reply_to only to first chunk', async () => {
    // Force chunking by sending text longer than 4000.
    const captured: Array<{ opts: SendMessageOpts }> = []
    const api = makeStubApi({
      sendMessage: async (_chatId, _text, opts) => {
        captured.push({ opts })
        return { message_id: 200 + captured.length }
      },
    })
    const deps = makeDeps({ telegramApi: api })
    // Build a body well past 4000 chars with paragraph breaks for clean cuts.
    const para = 'x'.repeat(1500)
    const body = [para, para, para, para].join('\n\n')
    const result = await callTool(
      callReq('reply', {
        chat_id: '164795011',
        text: body,
        reply_to: '55',
        format: 'html',
      }),
      deps,
    )
    expect(result.isError).toBeUndefined()
    expect(captured.length).toBeGreaterThanOrEqual(2)
    // First chunk threads under message 55
    expect(captured[0]!.opts.reply_to_message_id).toBe(55)
    expect(captured[0]!.opts.parse_mode).toBe('HTML')
    // Subsequent chunks do NOT include reply_to_message_id
    for (let i = 1; i < captured.length; i++) {
      expect(captured[i]!.opts.reply_to_message_id).toBeUndefined()
      expect(captured[i]!.opts.parse_mode).toBe('HTML')
    }
    rmSync(deps.statePaths.root, { recursive: true, force: true })
  })

  test('reply falls back to plain text on Telegram HTML parse error', async () => {
    const captured: Array<{ text: string; opts: SendMessageOpts }> = []
    let firstCall = true
    const api = makeStubApi({
      sendMessage: async (_chatId, text, opts) => {
        captured.push({ text, opts })
        if (firstCall) {
          firstCall = false
          // Simulate Telegram's parse-entities error.
          const err: Error & { description?: string } = new Error(
            "Bad Request: can't parse entities: unexpected end tag",
          )
          err.description = "can't parse entities: bad"
          throw err
        }
        return { message_id: 777 }
      },
    })
    const deps = makeDeps({ telegramApi: api })
    const result = await callTool(
      callReq('reply', {
        chat_id: '164795011',
        text: 'oops **bad** html',
        format: 'html',
      }),
      deps,
    )
    expect(result.isError).toBeUndefined()
    // Two sendMessage calls: one with HTML parse_mode (failed), one without (succeeded).
    expect(captured.length).toBe(2)
    expect(captured[0]!.opts.parse_mode).toBe('HTML')
    expect(captured[1]!.opts.parse_mode).toBeUndefined()
    // Both calls send the same chunk body — no content loss.
    expect(captured[1]!.text).toBe(captured[0]!.text)
    rmSync(deps.statePaths.root, { recursive: true, force: true })
  })

  test('reply format=html accepts new enum value', async () => {
    // Schema regression: 'html' must be a legal format value.
    const deps = makeDeps()
    const result = await callTool(
      callReq('reply', { chat_id: '164795011', text: 'hi', format: 'html' }),
      deps,
    )
    expect(result.isError).toBeUndefined()
    rmSync(deps.statePaths.root, { recursive: true, force: true })
  })

  test('reply format=rich accepts new enum value (falls back to HTML when richMessages disabled)', async () => {
    // Schema regression: 'rich' must be a legal format value (M1). With the
    // default makeConfig (richMessages.enabled=false) no rich send is
    // attempted — the body renders via the validated HTML path, parse_mode=HTML.
    const captured: Array<{ text: string; opts: SendMessageOpts }> = []
    const api = makeStubApi({
      sendMessage: async (_chatId, text, opts) => {
        captured.push({ text, opts })
        return { message_id: 700 + captured.length }
      },
    })
    const deps = makeDeps({ telegramApi: api })
    const result = await callTool(
      callReq('reply', { chat_id: '164795011', text: '# Title', format: 'rich' }),
      deps,
    )
    expect(result.isError).toBeUndefined()
    expect(captured).toHaveLength(1)
    expect(captured[0]?.opts.parse_mode).toBe('HTML')
    rmSync(deps.statePaths.root, { recursive: true, force: true })
  })

  test('reply without explicit format defaults to html (markdown auto-converts)', async () => {
    // Regression: when the caller omits `format`, the schema defaults to
    // 'html'. The body should be markdown-converted and sent with
    // parse_mode='HTML'. Before this change, the default was 'text' and
    // markdown leaked through to the user as literal `**bold**`.
    const captured: Array<{ text: string; opts: SendMessageOpts }> = []
    const api = makeStubApi({
      sendMessage: async (_chatId, text, opts) => {
        captured.push({ text, opts })
        return { message_id: 600 + captured.length }
      },
    })
    const deps = makeDeps({ telegramApi: api })
    const result = await callTool(
      callReq('reply', { chat_id: '164795011', text: 'Hello **bold** world' }),
      deps,
    )
    expect(result.isError).toBeUndefined()
    expect(captured.length).toBe(1)
    expect(captured[0]!.opts.parse_mode).toBe('HTML')
    expect(captured[0]!.text).toContain('<b>bold</b>')
    rmSync(deps.statePaths.root, { recursive: true, force: true })
  })

  test('reply default html auto-escapes raw &, <, > in plain text', async () => {
    // Regression: with default='html', callers who send literal &/</> in
    // ordinary text (URLs with query strings, code snippets in plain prose)
    // must not break Telegram's HTML parser. markdownToTelegramHtml escapes
    // them on the way out (& → &amp;, < → &lt;, > → &gt;) so the message
    // remains valid HTML and ships with parse_mode='HTML'.
    const captured: Array<{ text: string; opts: SendMessageOpts }> = []
    const api = makeStubApi({
      sendMessage: async (_chatId, text, opts) => {
        captured.push({ text, opts })
        return { message_id: 700 + captured.length }
      },
    })
    const deps = makeDeps({ telegramApi: api })
    const result = await callTool(
      callReq('reply', { chat_id: '164795011', text: 'curl https://x.com?a=1&b=2 < y > z' }),
      deps,
    )
    expect(result.isError).toBeUndefined()
    expect(captured.length).toBe(1)
    expect(captured[0]!.opts.parse_mode).toBe('HTML')
    expect(captured[0]!.text).toContain('a=1&amp;b=2')
    expect(captured[0]!.text).toContain('&lt; y &gt; z')
    // No raw ampersand survives outside an entity.
    expect(captured[0]!.text).not.toMatch(/&(?!amp;|lt;|gt;|quot;|#)/)
    rmSync(deps.statePaths.root, { recursive: true, force: true })
  })

  // Fix 5 — long replies must chunk under all formats (not only html).
  test('reply text format chunks long messages under 4096 cap', async () => {
    const captured: Array<{ text: string; opts: SendMessageOpts }> = []
    const api = makeStubApi({
      sendMessage: async (_chatId, text, opts) => {
        captured.push({ text, opts })
        return { message_id: 800 + captured.length }
      },
    })
    const deps = makeDeps({ telegramApi: api })
    // 9000 chars of text with paragraph breaks → expect ≥3 chunks.
    const para = 'y'.repeat(2900)
    const body = [para, para, para].join('\n\n')
    const result = await callTool(
      callReq('reply', { chat_id: '164795011', text: body, format: 'text' }),
      deps,
    )
    expect(result.isError).toBeUndefined()
    expect(captured.length).toBeGreaterThanOrEqual(3)
    // Each chunk ≤4000 chars (the default splitMessage budget).
    for (const c of captured) {
      expect(c.text.length).toBeLessThanOrEqual(4000)
      // text format must NOT have a parse_mode applied.
      expect(c.opts.parse_mode).toBeUndefined()
    }
    rmSync(deps.statePaths.root, { recursive: true, force: true })
  })

  test('reply markdownv2 format chunks long messages with parse_mode on every chunk', async () => {
    const captured: Array<{ text: string; opts: SendMessageOpts }> = []
    const api = makeStubApi({
      sendMessage: async (_chatId, text, opts) => {
        captured.push({ text, opts })
        return { message_id: 900 + captured.length }
      },
    })
    const deps = makeDeps({ telegramApi: api })
    const para = 'z'.repeat(2900)
    const body = [para, para, para].join('\n\n')
    const result = await callTool(
      callReq('reply', { chat_id: '164795011', text: body, format: 'markdownv2' }),
      deps,
    )
    expect(result.isError).toBeUndefined()
    expect(captured.length).toBeGreaterThanOrEqual(3)
    for (const c of captured) {
      expect(c.text.length).toBeLessThanOrEqual(4000)
      expect(c.opts.parse_mode).toBe('MarkdownV2')
    }
    rmSync(deps.statePaths.root, { recursive: true, force: true })
  })

  // Fix 7 — download_attachment now requires chat_id and gates the chat.
  test('download_attachment rejects when chat_id missing (zod)', async () => {
    const deps = makeDeps()
    const result = await callTool(
      callReq('download_attachment', { file_id: 'abc' }),
      deps,
    )
    expect(result.isError).toBe(true)
    expect(result.content[0]?.text).toContain('chat_id')
    rmSync(deps.statePaths.root, { recursive: true, force: true })
  })

  test('download_attachment rejects when chat_id not allowlisted', async () => {
    const deps = makeDeps()
    const result = await callTool(
      callReq('download_attachment', { chat_id: '99999', file_id: 'abc' }),
      deps,
    )
    expect(result.isError).toBe(true)
    expect(result.content[0]?.text).toContain('not allowlisted')
    rmSync(deps.statePaths.root, { recursive: true, force: true })
  })

  test('download_attachment with allowlisted chat_id calls downloadFile', async () => {
    let captured: { fileId: string; destDir: string } | null = null
    const api = makeStubApi({
      downloadFile: async (fileId, destDir) => {
        captured = { fileId, destDir }
        return { path: join(destDir, 'fake.bin'), size: 0 }
      },
    })
    const deps = makeDeps({ telegramApi: api })
    const result = await callTool(
      callReq('download_attachment', { chat_id: '164795011', file_id: 'AgAD...' }),
      deps,
    )
    expect(result.isError).toBeUndefined()
    expect(captured).not.toBeNull()
    expect(captured!.fileId).toBe('AgAD...')
    rmSync(deps.statePaths.root, { recursive: true, force: true })
  })
})

// ─────────────────────────────────────────────────────────────────────
// autonomy tool (PR-1). READ + resolve over the durable registry; it can
// NEVER grant a lease (granting arrives in PR-2 via the button relay).
// ─────────────────────────────────────────────────────────────────────

import {
  addLease,
  addQuestion,
  emptyAutonomyState,
  loadAutonomyState,
  saveAutonomyState,
} from '../../src/autonomy/store.js'

const OWNER_CHAT = '164795011'
const HOUR = 3_600_000

describe('autonomy tool', () => {
  test('status on empty registry → "nothing active" text', async () => {
    const deps = makeDeps()
    const res = await callTool(callReq('autonomy', { chat_id: OWNER_CHAT, action: 'status' }), deps)
    expect(res.isError).toBeUndefined()
    expect(res.content[0]?.text).toContain('Активных мандатов нет')
    rmSync(deps.statePaths.root, { recursive: true, force: true })
  })

  test('status reflects a lease seeded through the store API', async () => {
    const deps = makeDeps()
    const seeded = addLease(
      emptyAutonomyState(),
      { id: 'L-seed', scope: 'ship the wave', expiresAtMs: Date.now() + 4 * HOUR, source: 'ask_card' },
      Date.now(),
    ).state
    saveAutonomyState(deps.statePaths, OWNER_CHAT, seeded)
    const res = await callTool(callReq('autonomy', { chat_id: OWNER_CHAT, action: 'status' }), deps)
    expect(res.content[0]?.text).toContain('L-seed')
    expect(res.content[0]?.text).toContain('ship the wave')
    rmSync(deps.statePaths.root, { recursive: true, force: true })
  })

  test('consume marks the lease consumed on disk', async () => {
    const deps = makeDeps()
    const seeded = addLease(
      emptyAutonomyState(),
      { id: 'L-c', scope: 's', expiresAtMs: Date.now() + HOUR, source: 'manual' },
      Date.now(),
    ).state
    saveAutonomyState(deps.statePaths, OWNER_CHAT, seeded)

    const res = await callTool(callReq('autonomy', { chat_id: OWNER_CHAT, action: 'consume', lease_id: 'L-c' }), deps)
    expect(res.isError).toBeUndefined()
    expect(res.content[0]?.text).toContain('lease consumed: L-c')

    const after = loadAutonomyState(deps.statePaths, OWNER_CHAT)
    expect(after.leases[0]?.consumedAtMs).toBeGreaterThan(0)
    rmSync(deps.statePaths.root, { recursive: true, force: true })
  })

  test('consume unknown lease → error', async () => {
    const deps = makeDeps()
    const res = await callTool(callReq('autonomy', { chat_id: OWNER_CHAT, action: 'consume', lease_id: 'L-nope' }), deps)
    expect(res.isError).toBe(true)
    expect(res.content[0]?.text).toContain('lease not found')
    rmSync(deps.statePaths.root, { recursive: true, force: true })
  })

  test('consume already-consumed lease → error', async () => {
    const deps = makeDeps()
    saveAutonomyState(
      deps.statePaths,
      OWNER_CHAT,
      addLease(emptyAutonomyState(), { id: 'L-c', scope: 's', expiresAtMs: Date.now() + HOUR, source: 'manual' }, Date.now()).state,
    )
    await callTool(callReq('autonomy', { chat_id: OWNER_CHAT, action: 'consume', lease_id: 'L-c' }), deps)
    const res = await callTool(callReq('autonomy', { chat_id: OWNER_CHAT, action: 'consume', lease_id: 'L-c' }), deps)
    expect(res.isError).toBe(true)
    expect(res.content[0]?.text).toContain('already consumed')
    rmSync(deps.statePaths.root, { recursive: true, force: true })
  })

  test('consume without lease_id → schema error', async () => {
    const deps = makeDeps()
    const res = await callTool(callReq('autonomy', { chat_id: OWNER_CHAT, action: 'consume' }), deps)
    expect(res.isError).toBe(true)
    expect(res.content[0]?.text).toContain('lease_id')
    rmSync(deps.statePaths.root, { recursive: true, force: true })
  })

  test('resolve_question sets status on disk', async () => {
    const deps = makeDeps()
    saveAutonomyState(
      deps.statePaths,
      OWNER_CHAT,
      addQuestion(emptyAutonomyState(), { id: 'Q-1', summary: 'deploy?', askedAtMs: Date.now() }, Date.now()).state,
    )
    const res = await callTool(
      callReq('autonomy', { chat_id: OWNER_CHAT, action: 'resolve_question', question_id: 'Q-1', resolution: 'answered' }),
      deps,
    )
    expect(res.isError).toBeUndefined()
    expect(res.content[0]?.text).toContain('Q-1 resolved: answered')
    expect(loadAutonomyState(deps.statePaths, OWNER_CHAT).questions[0]?.status).toBe('answered')
    rmSync(deps.statePaths.root, { recursive: true, force: true })
  })

  test('resolve_question unknown id → error', async () => {
    const deps = makeDeps()
    const res = await callTool(
      callReq('autonomy', { chat_id: OWNER_CHAT, action: 'resolve_question', question_id: 'Q-x', resolution: 'answered' }),
      deps,
    )
    expect(res.isError).toBe(true)
    expect(res.content[0]?.text).toContain('question not found')
    rmSync(deps.statePaths.root, { recursive: true, force: true })
  })

  test('resolve_question missing question_id/resolution → schema error', async () => {
    const deps = makeDeps()
    const res = await callTool(callReq('autonomy', { chat_id: OWNER_CHAT, action: 'resolve_question' }), deps)
    expect(res.isError).toBe(true)
    rmSync(deps.statePaths.root, { recursive: true, force: true })
  })

  test('CANNOT grant: there is no grant action (enum rejects it)', async () => {
    const deps = makeDeps()
    const res = await callTool(callReq('autonomy', { chat_id: OWNER_CHAT, action: 'grant', scope: 'x' }), deps)
    expect(res.isError).toBe(true)
    // No file is created / no lease appears.
    expect(loadAutonomyState(deps.statePaths, OWNER_CHAT).leases).toEqual([])
    rmSync(deps.statePaths.root, { recursive: true, force: true })
  })

  test('rejects a non-allowlisted chat', async () => {
    const deps = makeDeps()
    const res = await callTool(callReq('autonomy', { chat_id: '999999', action: 'status' }), deps)
    expect(res.isError).toBe(true)
    rmSync(deps.statePaths.root, { recursive: true, force: true })
  })
})

// Fix-loop 2026-07-10: serialization, expired honesty, sticky/final invariants.
describe('autonomy tool — fix-loop invariants', () => {
  test('two PARALLEL consume calls → exactly one ok, one already_consumed', async () => {
    const deps = makeDeps()
    saveAutonomyState(
      deps.statePaths,
      OWNER_CHAT,
      addLease(emptyAutonomyState(), { id: 'L-par', scope: 's', expiresAtMs: Date.now() + HOUR, source: 'manual' }, Date.now()).state,
    )
    const call = () =>
      callTool(callReq('autonomy', { chat_id: OWNER_CHAT, action: 'consume', lease_id: 'L-par' }), deps)
    const [a, b] = await Promise.all([call(), call()])
    const oks = [a, b].filter((r) => r.isError === undefined)
    const errs = [a, b].filter((r) => r.isError === true)
    expect(oks.length).toBe(1)
    expect(errs.length).toBe(1)
    expect(errs[0]?.content[0]?.text).toContain('already consumed')
    // Disk agrees: consumed exactly once.
    const final = loadAutonomyState(deps.statePaths, OWNER_CHAT)
    expect(final.leases.filter((l) => l.consumedAtMs != null).length).toBe(1)
    rmSync(deps.statePaths.root, { recursive: true, force: true })
  })

  test('consume of an EXPIRED lease → honest error, not success', async () => {
    const deps = makeDeps()
    saveAutonomyState(
      deps.statePaths,
      OWNER_CHAT,
      addLease(emptyAutonomyState(), { id: 'L-exp', scope: 's', expiresAtMs: Date.now() - 1, source: 'manual' }, Date.now() - HOUR).state,
    )
    const res = await callTool(callReq('autonomy', { chat_id: OWNER_CHAT, action: 'consume', lease_id: 'L-exp' }), deps)
    expect(res.isError).toBe(true)
    expect(res.content[0]?.text).toContain('lease expired')
    // Not marked consumed on disk.
    expect(loadAutonomyState(deps.statePaths, OWNER_CHAT).leases[0]?.consumedAtMs).toBe(null)
    rmSync(deps.statePaths.root, { recursive: true, force: true })
  })

  test('bypassing a STICKY question → refused with sticky error', async () => {
    const deps = makeDeps()
    saveAutonomyState(
      deps.statePaths,
      OWNER_CHAT,
      addQuestion(emptyAutonomyState(), { id: 'Q-st', summary: 'wipe db?', askedAtMs: Date.now(), sticky: true }, Date.now()).state,
    )
    const res = await callTool(
      callReq('autonomy', { chat_id: OWNER_CHAT, action: 'resolve_question', question_id: 'Q-st', resolution: 'bypassed' }),
      deps,
    )
    expect(res.isError).toBe(true)
    expect(res.content[0]?.text).toContain('sticky')
    expect(loadAutonomyState(deps.statePaths, OWNER_CHAT).questions[0]?.status).toBe('open')
    rmSync(deps.statePaths.root, { recursive: true, force: true })
  })

  test('re-resolving an already-resolved question → error', async () => {
    const deps = makeDeps()
    saveAutonomyState(
      deps.statePaths,
      OWNER_CHAT,
      addQuestion(emptyAutonomyState(), { id: 'Q-f', summary: 's', askedAtMs: Date.now() }, Date.now()).state,
    )
    const first = await callTool(
      callReq('autonomy', { chat_id: OWNER_CHAT, action: 'resolve_question', question_id: 'Q-f', resolution: 'answered' }),
      deps,
    )
    expect(first.isError).toBeUndefined()
    const second = await callTool(
      callReq('autonomy', { chat_id: OWNER_CHAT, action: 'resolve_question', question_id: 'Q-f', resolution: 'bypassed' }),
      deps,
    )
    expect(second.isError).toBe(true)
    expect(second.content[0]?.text).toContain('already resolved')
    expect(loadAutonomyState(deps.statePaths, OWNER_CHAT).questions[0]?.status).toBe('answered')
    rmSync(deps.statePaths.root, { recursive: true, force: true })
  })
})

// Fix-loop-2 (Sol): revoke action, revoked-consume, writer_conflict surface.
import { revokeLease, WRITER_LOCK_FILENAME } from '../../src/autonomy/store.js'
import { writeFileSync as wfsTools } from 'node:fs'

describe('autonomy tool — fix-loop-2', () => {
  test('revoke: withdraws an active lease (revokedBy=agent, reason stored)', async () => {
    const deps = makeDeps()
    saveAutonomyState(
      deps.statePaths,
      OWNER_CHAT,
      addLease(emptyAutonomyState(), { id: 'L-rv', scope: 's', expiresAtMs: Date.now() + HOUR, source: 'manual' }, Date.now()).state,
    )
    const res = await callTool(
      callReq('autonomy', { chat_id: OWNER_CHAT, action: 'revoke', lease_id: 'L-rv', reason: 'scope drift' }),
      deps,
    )
    expect(res.isError).toBeUndefined()
    expect(res.content[0]?.text).toContain('lease revoked: L-rv')
    const lease = loadAutonomyState(deps.statePaths, OWNER_CHAT).leases[0]
    expect(lease?.revokedBy).toBe('agent')
    expect(lease?.revokeReason).toBe('scope drift')
    rmSync(deps.statePaths.root, { recursive: true, force: true })
  })

  test('revoke without lease_id → schema error', async () => {
    const deps = makeDeps()
    const res = await callTool(callReq('autonomy', { chat_id: OWNER_CHAT, action: 'revoke' }), deps)
    expect(res.isError).toBe(true)
    expect(res.content[0]?.text).toContain('lease_id')
    rmSync(deps.statePaths.root, { recursive: true, force: true })
  })

  test('consume of a revoked lease → honest "revoked" error', async () => {
    const deps = makeDeps()
    const seeded = addLease(emptyAutonomyState(), { id: 'L-rv2', scope: 's', expiresAtMs: Date.now() + HOUR, source: 'manual' }, Date.now()).state
    saveAutonomyState(deps.statePaths, OWNER_CHAT, revokeLease(seeded, 'L-rv2', Date.now(), 'owner').state)
    const res = await callTool(callReq('autonomy', { chat_id: OWNER_CHAT, action: 'consume', lease_id: 'L-rv2' }), deps)
    expect(res.isError).toBe(true)
    expect(res.content[0]?.text).toContain('lease revoked')
    rmSync(deps.statePaths.root, { recursive: true, force: true })
  })

  test('revoke of an already-revoked lease → error; of a consumed lease → error', async () => {
    const deps = makeDeps()
    const base = addLease(emptyAutonomyState(), { id: 'L-a', scope: 's', expiresAtMs: Date.now() + HOUR, source: 'manual' }, Date.now()).state
    saveAutonomyState(deps.statePaths, OWNER_CHAT, revokeLease(base, 'L-a', Date.now(), 'owner').state)
    const again = await callTool(callReq('autonomy', { chat_id: OWNER_CHAT, action: 'revoke', lease_id: 'L-a' }), deps)
    expect(again.isError).toBe(true)
    expect(again.content[0]?.text).toContain('already revoked')
    rmSync(deps.statePaths.root, { recursive: true, force: true })
  })

  test('fresh foreign writer lock → mutation refused with writer_conflict text', async () => {
    const deps = makeDeps()
    saveAutonomyState(
      deps.statePaths,
      OWNER_CHAT,
      addLease(emptyAutonomyState(), { id: 'L-wl', scope: 's', expiresAtMs: Date.now() + HOUR, source: 'manual' }, Date.now()).state,
    )
    wfsTools(
      join(deps.statePaths.root, WRITER_LOCK_FILENAME),
      JSON.stringify({ writerId: 'feedfacedeadbeef', pid: 99999, refreshedAtMs: Date.now() }),
      'utf8',
    )
    const res = await callTool(callReq('autonomy', { chat_id: OWNER_CHAT, action: 'consume', lease_id: 'L-wl' }), deps)
    expect(res.isError).toBe(true)
    expect(res.content[0]?.text).toContain('writer_conflict')
    // The lease is untouched — and status (read-only) still works.
    const status = await callTool(callReq('autonomy', { chat_id: OWNER_CHAT, action: 'status' }), deps)
    expect(status.isError).toBeUndefined()
    expect(status.content[0]?.text).toContain('L-wl')
    rmSync(deps.statePaths.root, { recursive: true, force: true })
  })
})

// Issue #149: edit_message must render a body exactly as reply does, so a
// status edited in place never shows bare ``` / ** to the owner.
describe('edit_message renders like reply (#149)', () => {
  const CHAT = '164795011'
  const STATUS_MD = [
    '**Статус**',
    '',
    '- шаг 1 готов',
    '- шаг 2 в работе',
    '',
    '```',
    'bun test',
    '```',
  ].join('\n')

  interface Captured {
    text: string
    parse_mode: string | undefined
  }

  function capturingDeps(): { deps: ToolDeps; sent: Captured[]; edited: Captured[] } {
    const sent: Captured[] = []
    const edited: Captured[] = []
    const deps = makeDeps({
      telegramApi: makeStubApi({
        sendMessage: async (_chatId: string, text: string, opts: SendMessageOpts) => {
          sent.push({ text, parse_mode: opts.parse_mode })
          return { message_id: 1 }
        },
        editMessageText: async (_chatId: string, _messageId: number, text: string, opts: EditOpts) => {
          edited.push({ text, parse_mode: opts.parse_mode })
        },
      }),
    })
    return { deps, sent, edited }
  }

  async function replyThenEdit(args: Record<string, unknown>): Promise<{ sent: Captured[]; edited: Captured[] }> {
    const { deps, sent, edited } = capturingDeps()
    const r = await callTool(callReq('reply', { chat_id: CHAT, ...args }), deps)
    const e = await callTool(callReq('edit_message', { chat_id: CHAT, message_id: '42', ...args }), deps)
    rmSync(deps.statePaths.root, { recursive: true, force: true })
    expect(r.isError).toBeUndefined()
    expect(e.isError).toBeUndefined()
    return { sent, edited }
  }

  test('markdown status (code block + bold + list) edits with the same text and parse_mode as reply', async () => {
    const { sent, edited } = await replyThenEdit({ text: STATUS_MD })
    expect(sent.length).toBe(1)
    expect(edited.length).toBe(1)
    expect(edited[0]).toEqual(sent[0]!)
    expect(edited[0]!.parse_mode).toBe('HTML')
    expect(edited[0]!.text).not.toContain('```')
    expect(edited[0]!.text).not.toContain('**')
    expect(edited[0]!.text).toContain('<b>Статус</b>')
    expect(edited[0]!.text).toContain('<pre>')
  })

  test('plain text without markdown passes through unchanged, same as reply', async () => {
    const { sent, edited } = await replyThenEdit({ text: 'просто текст без разметки' })
    expect(edited[0]).toEqual(sent[0]!)
    expect(edited[0]!.text).toBe('просто текст без разметки')
  })

  test("format 'text' sends the body verbatim with no parse_mode, same as reply", async () => {
    const { sent, edited } = await replyThenEdit({ text: STATUS_MD, format: 'text' })
    expect(edited[0]).toEqual(sent[0]!)
    expect(edited[0]).toEqual({ text: STATUS_MD, parse_mode: undefined })
  })

  test("format 'markdownv2' still passes through raw with parse_mode MarkdownV2", async () => {
    const body = '*bold* \\- item'
    const { sent, edited } = await replyThenEdit({ text: body, format: 'markdownv2' })
    expect(edited[0]).toEqual(sent[0]!)
    expect(edited[0]).toEqual({ text: body, parse_mode: 'MarkdownV2' })
  })

  test("format 'html' and 'rich' are accepted and render like reply", async () => {
    for (const format of ['html', 'rich']) {
      const { sent, edited } = await replyThenEdit({ text: STATUS_MD, format })
      expect(edited[0]).toEqual(sent[0]!)
      expect(edited[0]!.parse_mode).toBe('HTML')
    }
  })

  test('rendered HTML longer than one Telegram message is a tool error, nothing is edited', async () => {
    const { deps, edited } = capturingDeps()
    const res = await callTool(
      callReq('edit_message', { chat_id: CHAT, message_id: '42', text: '**' + 'a'.repeat(4200) + '**' }),
      deps,
    )
    rmSync(deps.statePaths.root, { recursive: true, force: true })
    expect(res.isError).toBe(true)
    expect(res.content[0]?.text).toContain('4096')
    expect(edited.length).toBe(0)
  })

  test('Telegram HTML parse failure retries the edit once as plain text', async () => {
    const edited: Captured[] = []
    const deps = makeDeps({
      telegramApi: makeStubApi({
        editMessageText: async (_chatId: string, _messageId: number, text: string, opts: EditOpts) => {
          edited.push({ text, parse_mode: opts.parse_mode })
          if (opts.parse_mode === 'HTML') {
            throw new Error("Bad Request: can't parse entities: Unsupported start tag")
          }
        },
      }),
    })
    const res = await callTool(callReq('edit_message', { chat_id: CHAT, message_id: '42', text: STATUS_MD }), deps)
    rmSync(deps.statePaths.root, { recursive: true, force: true })
    expect(res.isError).toBeUndefined()
    expect(edited.length).toBe(2)
    expect(edited[1]).toEqual({ text: STATUS_MD, parse_mode: undefined })
  })

  test('edit_message inputSchema format matches reply (enum + default)', () => {
    const tools = listTools()
    const fmt = (n: string): unknown =>
      (tools.find((t) => t.name === n)?.inputSchema as { properties: Record<string, unknown> }).properties.format
    const replyFmt = fmt('reply') as { enum: string[]; default: string }
    const editFmt = fmt('edit_message') as { enum: string[]; default: string }
    expect(editFmt.enum).toEqual(replyFmt.enum)
    expect(editFmt.default).toBe(replyFmt.default)
  })
})

// Codex review of #149: the rich-edit gate and the retry ladder need direct
// coverage, not only the happy legacy path above.
describe('edit_message rich gate and retry (#149 review)', () => {
  const CHAT = '164795011'
  // A markdown table is the canonical rich-eligible construct.
  const TABLE_MD = ['| шаг | статус |', '| --- | --- |', '| 1 | готов |', '| 2 | в работе |'].join('\n')

  interface EditCall {
    text: string
    parse_mode: string | undefined
  }

  function richDeps(): { deps: ToolDeps; richEdits: string[]; legacyEdits: EditCall[] } {
    const richEdits: string[] = []
    const legacyEdits: EditCall[] = []
    const deps = makeDeps({
      config: makeConfig({ richMessages: { enabled: true, perChatOptOut: [] } }),
      richLatch: createRichLatch(),
      telegramApi: makeStubApi({
        editRichMessage: async (_chatId: string, _messageId: number, rawMarkdown: string) => {
          richEdits.push(rawMarkdown)
          return { ok: true as const }
        },
        editMessageText: async (_chatId: string, _messageId: number, text: string, opts: EditOpts) => {
          legacyEdits.push({ text, parse_mode: opts.parse_mode })
        },
      }),
    })
    return { deps, richEdits, legacyEdits }
  }

  for (const format of [undefined, 'html', 'rich'] as const) {
    test(`rich-eligible table with richMessages on goes through editRichMessage (format ${format ?? 'default'})`, async () => {
      const { deps, richEdits, legacyEdits } = richDeps()
      const args: Record<string, unknown> = { chat_id: CHAT, message_id: '42', text: TABLE_MD }
      if (format !== undefined) args.format = format
      const res = await callTool(callReq('edit_message', args), deps)
      rmSync(deps.statePaths.root, { recursive: true, force: true })
      expect(res.isError).toBeUndefined()
      expect(res.content[0]?.text).toBe('edited (id: 42)')
      expect(richEdits.length).toBe(1)
      expect(richEdits[0]).toContain('| --- | --- |')
      expect(legacyEdits.length).toBe(0)
    })
  }

  test("format 'text' bypasses the rich gate and edits the table verbatim with no parse_mode", async () => {
    const { deps, richEdits, legacyEdits } = richDeps()
    const res = await callTool(
      callReq('edit_message', { chat_id: CHAT, message_id: '42', text: TABLE_MD, format: 'text' }),
      deps,
    )
    rmSync(deps.statePaths.root, { recursive: true, force: true })
    expect(res.isError).toBeUndefined()
    expect(richEdits.length).toBe(0)
    expect(legacyEdits).toEqual([{ text: TABLE_MD, parse_mode: undefined }])
  })

  test("format 'markdownv2' bypasses the rich gate and edits raw with parse_mode MarkdownV2", async () => {
    const { deps, richEdits, legacyEdits } = richDeps()
    const res = await callTool(
      callReq('edit_message', { chat_id: CHAT, message_id: '42', text: TABLE_MD, format: 'markdownv2' }),
      deps,
    )
    rmSync(deps.statePaths.root, { recursive: true, force: true })
    expect(res.isError).toBeUndefined()
    expect(richEdits.length).toBe(0)
    expect(legacyEdits).toEqual([{ text: TABLE_MD, parse_mode: 'MarkdownV2' }])
  })

  function failingEditDeps(fail: (opts: EditOpts) => Error | undefined): { deps: ToolDeps; attempts: EditCall[] } {
    const attempts: EditCall[] = []
    const deps = makeDeps({
      telegramApi: makeStubApi({
        editMessageText: async (_chatId: string, _messageId: number, text: string, opts: EditOpts) => {
          attempts.push({ text, parse_mode: opts.parse_mode })
          const err = fail(opts)
          if (err) throw err
        },
      }),
    })
    return { deps, attempts }
  }

  test('a non-parse Telegram error makes exactly one attempt and returns a tool error', async () => {
    const { deps, attempts } = failingEditDeps(() => new Error('Bad Request: message to edit not found'))
    const res = await callTool(callReq('edit_message', { chat_id: CHAT, message_id: '42', text: '**готово**' }), deps)
    rmSync(deps.statePaths.root, { recursive: true, force: true })
    expect(res.isError).toBe(true)
    expect(res.content[0]?.text).toContain('message to edit not found')
    expect(attempts.length).toBe(1)
    expect(attempts[0]!.parse_mode).toBe('HTML')
  })

  test('a parse error whose plain-text fallback also fails stops after two attempts with a tool error', async () => {
    const { deps, attempts } = failingEditDeps((opts) =>
      opts.parse_mode === 'HTML'
        ? new Error("Bad Request: can't parse entities: Unsupported start tag")
        : new Error('Bad Request: message is too long'),
    )
    const res = await callTool(callReq('edit_message', { chat_id: CHAT, message_id: '42', text: '**готово**' }), deps)
    rmSync(deps.statePaths.root, { recursive: true, force: true })
    expect(res.isError).toBe(true)
    expect(res.content[0]?.text).toContain('message is too long')
    expect(attempts.length).toBe(2)
    expect(attempts[0]!.parse_mode).toBe('HTML')
    expect(attempts[1]).toEqual({ text: '**готово**', parse_mode: undefined })
  })
})

describe('reply as_caption', () => {
  interface FileCall { method: 'photo' | 'document'; path: string; opts: SendDocumentOpts }
  function makeCaptionHarness(fileNames: string[]): {
    deps: ToolDeps
    paths: string[]
    messages: Array<{ text: string; opts: SendMessageOpts }>
    files: FileCall[]
    cleanup: () => void
  } {
    const workspace = mkdtempSync(join(tmpdir(), 'dashi-caption-ws-'))
    const paths = fileNames.map((n) => {
      const p = join(workspace, n)
      writeFileSync(p, 'x')
      return p
    })
    const messages: Array<{ text: string; opts: SendMessageOpts }> = []
    const files: FileCall[] = []
    const api = makeStubApi({
      sendMessage: async (_c, text, opts) => { messages.push({ text, opts }); return { message_id: 10 } },
      sendPhoto: async (_c, path, opts) => { files.push({ method: 'photo', path, opts }); return { message_id: 20 } },
      sendDocument: async (_c, path, opts) => { files.push({ method: 'document', path, opts }); return { message_id: 30 } },
    })
    const deps = makeDeps({ telegramApi: api, config: makeConfig({ workspace_root: workspace }) })
    return {
      deps,
      paths,
      messages,
      files,
      cleanup: () => {
        rmSync(workspace, { recursive: true, force: true })
        rmSync(deps.statePaths.root, { recursive: true, force: true })
      },
    }
  }

  test('one photo + short text → ONE sendPhoto with HTML caption and reply_to, no sendMessage', async () => {
    const h = makeCaptionHarness(['post.png'])
    const result = await callTool(
      callReq('reply', { chat_id: '164795011', text: '**Hello** post', files: h.paths, as_caption: true, reply_to: '55' }),
      h.deps,
    )
    expect(result.isError).toBeUndefined()
    expect(h.messages).toHaveLength(0)
    expect(h.files).toHaveLength(1)
    expect(h.files[0]!.method).toBe('photo')
    expect(h.files[0]!.opts).toEqual({ reply_to_message_id: 55, caption: '<b>Hello</b> post', parse_mode: 'HTML' })
    expect(result.content[0]?.text).toBe('sent (id: 20)')
    h.cleanup()
  })

  test('document + format=text → caption verbatim, no parse_mode', async () => {
    const h = makeCaptionHarness(['report.pdf'])
    await callTool(
      callReq('reply', { chat_id: '164795011', text: '**raw**', files: h.paths, as_caption: true, format: 'text' }),
      h.deps,
    )
    expect(h.messages).toHaveLength(0)
    expect(h.files[0]!.method).toBe('document')
    expect(h.files[0]!.opts).toEqual({ caption: '**raw**' })
    h.cleanup()
  })

  test('format=markdownv2 → caption raw with parse_mode MarkdownV2', async () => {
    const h = makeCaptionHarness(['post.jpg'])
    await callTool(
      callReq('reply', { chat_id: '164795011', text: '*bold*', files: h.paths, as_caption: true, format: 'markdownv2' }),
      h.deps,
    )
    expect(h.messages).toHaveLength(0)
    expect(h.files[0]!.opts).toEqual({ caption: '*bold*', parse_mode: 'MarkdownV2' })
    h.cleanup()
  })

  test('limit counts visible text: 1024 visible chars with markup still rides as caption', async () => {
    const h = makeCaptionHarness(['post.png'])
    const text = '**' + 'a'.repeat(1020) + '** <>'
    await callTool(callReq('reply', { chat_id: '164795011', text, files: h.paths, as_caption: true }), h.deps)
    expect(h.messages).toHaveLength(0)
    expect(h.files[0]!.opts.caption).toBe('<b>' + 'a'.repeat(1020) + '</b> &lt;&gt;')
    h.cleanup()
  })

  test('caption over 1024 → fallback to separate text + file, note in result', async () => {
    const h = makeCaptionHarness(['post.png'])
    const result = await callTool(
      callReq('reply', { chat_id: '164795011', text: 'a'.repeat(1025), files: h.paths, as_caption: true }),
      h.deps,
    )
    expect(result.isError).toBeUndefined()
    expect(h.messages).toHaveLength(1)
    expect(h.files).toHaveLength(1)
    expect(h.files[0]!.opts.caption).toBeUndefined()
    expect(result.content[0]?.text).toContain('as_caption ignored: caption over 1024')
    h.cleanup()
  })

  test('two files → fallback to separate text + files, note in result', async () => {
    const h = makeCaptionHarness(['a.png', 'b.png'])
    const result = await callTool(
      callReq('reply', { chat_id: '164795011', text: 'post', files: h.paths, as_caption: true }),
      h.deps,
    )
    expect(h.messages).toHaveLength(1)
    expect(h.files).toHaveLength(2)
    expect(h.files.every((f) => f.opts.caption === undefined)).toBe(true)
    expect(result.content[0]?.text).toContain('as_caption ignored: needs exactly 1 file, got 2')
    h.cleanup()
  })

  test('zero files → plain text reply, note in result', async () => {
    const h = makeCaptionHarness([])
    const result = await callTool(
      callReq('reply', { chat_id: '164795011', text: 'post', as_caption: true }),
      h.deps,
    )
    expect(h.messages).toHaveLength(1)
    expect(h.files).toHaveLength(0)
    expect(result.content[0]?.text).toContain('as_caption ignored: needs exactly 1 file, got 0')
    h.cleanup()
  })

  test('default (as_caption absent) is unchanged: text message + bare file, no note', async () => {
    const h = makeCaptionHarness(['post.png'])
    const result = await callTool(
      callReq('reply', { chat_id: '164795011', text: 'post', files: h.paths }),
      h.deps,
    )
    expect(h.messages).toHaveLength(1)
    expect(h.files).toHaveLength(1)
    expect(h.files[0]!.opts).toEqual({})
    expect(result.content[0]?.text).toBe('sent 2 parts (ids: 10, 20)')
    h.cleanup()
  })

  test('HTML caption parse error → one retry as plain visible-text caption', async () => {
    const h = makeCaptionHarness(['post.png'])
    const attempts: SendDocumentOpts[] = []
    h.deps.telegramApi.sendPhoto = async (_c, _p, opts) => {
      attempts.push(opts)
      if (attempts.length === 1) throw new Error("Bad Request: can't parse entities: Unsupported start tag")
      return { message_id: 21 }
    }
    const result = await callTool(
      callReq('reply', { chat_id: '164795011', text: '**Hi** & bye', files: h.paths, as_caption: true, reply_to: '7' }),
      h.deps,
    )
    expect(result.isError).toBeUndefined()
    expect(attempts).toHaveLength(2)
    expect(attempts[0]!.parse_mode).toBe('HTML')
    expect(attempts[1]).toEqual({ reply_to_message_id: 7, caption: 'Hi & bye' })
    expect(h.messages).toHaveLength(0)
    expect(result.content[0]?.text).toBe('sent (id: 21)')
    h.cleanup()
  })
})
