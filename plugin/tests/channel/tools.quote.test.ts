// Markdown quotes on every way a reply can leave the process (row 252):
// reply (HTML and rich), the plain-text fallbacks, edit_message, guest answers.

import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import {
  callTool,
  type TelegramApi,
  type ToolDeps,
} from '../../src/channel/tools.js'
import type { AppConfig, StatePaths } from '../../src/config.js'
import { createLogger } from '../../src/log.js'
import { createRichLatch } from '../../src/safety/rich-latch.js'
import { createSafeTelegramApi } from '../../src/safety/safe-telegram-api.js'
import { GuestQueryRegistry } from '../../src/telegram/guest-queries.js'

const CHAT = '164795011'
const EXAMPLE = '> First sentence.\n> *step*\n>\n> Second sentence.'
const EXAMPLE_HTML = '<blockquote>First sentence.\n<i>step</i>\n\nSecond sentence.</blockquote>'

const silentLog = createLogger('test', {
  stream: { write: () => true } as unknown as NodeJS.WritableStream,
})

interface Sent {
  method: string
  text: string
  parse_mode: string | undefined
}

function stubApi(sent: Sent[], failHtml = false): TelegramApi {
  const record = (method: string, text: string, parseMode: string | undefined): void => {
    sent.push({ method, text, parse_mode: parseMode })
    if (failHtml && parseMode === 'HTML') {
      throw new Error("Bad Request: can't parse entities: unsupported start tag")
    }
  }
  return {
    sendMessage: async (_c, text, opts) => {
      record('send', text, opts.parse_mode)
      return { message_id: 1 }
    },
    sendRichMessage: async (_c, markdown) => {
      sent.push({ method: 'rich', text: markdown, parse_mode: undefined })
      return { message_id: 2 }
    },
    editRichMessage: async (_c, _m, markdown) => {
      sent.push({ method: 'editRich', text: markdown, parse_mode: undefined })
      return { ok: true }
    },
    editMessageText: async (_c, _m, text, opts) => record('edit', text, opts.parse_mode),
    answerGuestQuery: async (_q, text, opts) => record('guest', text, opts.parse_mode),
    setMessageReaction: async () => {},
    sendChatAction: async () => {},
    sendDocument: async () => ({ message_id: 3 }),
    sendPhoto: async () => ({ message_id: 4 }),
    downloadFile: async () => ({ path: '/tmp/x' }),
    deleteMessage: async () => {},
    sendWidget: async () => ({ message_id: 0 }),
    editWidgetData: async () => {},
  }
}

function makeConfig(rich: boolean): AppConfig {
  return {
    bot_id: 1,
    dm_only: true,
    allowed_user_ids: [164795011],
    allowed_chat_ids: [164795011],
    multichat: { enabled: false },
    ask_user_question: { enabled: false, timeout_ms: 300_000, max_preview_chars: 1000 },
    guest_mode: { enabled: true },
    richMessages: { enabled: rich, perChatOptOut: [] },
  } as unknown as AppConfig
}

async function call(
  name: 'reply' | 'edit_message',
  args: Record<string, unknown>,
  opts: { failHtml?: boolean; rich?: boolean; guests?: GuestQueryRegistry; api?: TelegramApi } = {},
): Promise<Sent[]> {
  const sent: Sent[] = []
  const root = mkdtempSync(join(tmpdir(), 'dashi-quote-test-'))
  const deps: ToolDeps = {
    config: makeConfig(opts.rich ?? false),
    statePaths: { root, inbox: join(root, 'inbox') } as unknown as StatePaths,
    telegramApi: opts.api ?? stubApi(sent, opts.failHtml),
    log: silentLog,
    statusManager: {
      isActive: () => false,
      complete: async () => {},
    } as unknown as ToolDeps['statusManager'],
    richLatch: createRichLatch(),
    ...(opts.guests !== undefined ? { guestQueries: opts.guests } : {}),
  }
  const res = await callTool({ params: { name, arguments: { chat_id: CHAT, ...args } } }, deps)
  rmSync(root, { recursive: true, force: true })
  expect(res.isError).toBeUndefined()
  return sent
}

describe('reply — quotes', () => {
  test('default format sends one blockquote', async () => {
    const sent = await call('reply', { text: EXAMPLE })
    expect(sent).toEqual([{ method: 'send', text: EXAMPLE_HTML, parse_mode: 'HTML' }])
  })

  test('plain-text retry shows neither «>» markers nor tags, and keeps link urls', async () => {
    const text = `${EXAMPLE}\n> see [docs](https://example.com/?a=1&b=2) & 2 > 1`
    const sent = await call('reply', { text }, { failHtml: true })
    expect(sent.length).toBe(2)
    expect(sent[1]).toEqual({
      method: 'send',
      text: 'First sentence.\nstep\n\nSecond sentence.\nsee docs (https://example.com/?a=1&b=2) & 2 > 1',
      parse_mode: undefined,
    })
  })

  test('rich path keeps the quote lines apart', async () => {
    const table = '| a | b |\n|---|---|\n| 1 | 2 |'
    const sent = await call('reply', { text: `${table}\n\n> one\n> two\nafter` }, { rich: true })
    expect(sent).toEqual([
      { method: 'rich', text: `${table}\n\n> one\\\n> two\n\nafter`, parse_mode: undefined },
    ])
  })

  test('an unsafe link downgrade does not add blockquote tag soup', async () => {
    const sent: Sent[] = []
    const safe = createSafeTelegramApi(stubApi(sent), silentLog)
    await call('reply', { text: '> read [notes](./notes.md)' }, { api: safe })
    expect(sent.length).toBe(1)
    expect(sent[0]!.parse_mode).toBeUndefined()
    expect(sent[0]!.text).not.toContain('blockquote')
  })
})

describe('edit_message — quotes', () => {
  test('renders one blockquote', async () => {
    const sent = await call('edit_message', { message_id: '42', text: EXAMPLE })
    expect(sent).toEqual([{ method: 'edit', text: EXAMPLE_HTML, parse_mode: 'HTML' }])
  })

  test('plain-text retry drops the «>» markers', async () => {
    const sent = await call(
      'edit_message',
      { message_id: '42', text: `${EXAMPLE}\n\`\`\`\n> kept\n\`\`\`` },
      { failHtml: true },
    )
    expect(sent[1]).toEqual({
      method: 'edit',
      text: 'First sentence.\n*step*\n\nSecond sentence.\n```\n> kept\n```',
      parse_mode: undefined,
    })
  })
})

describe('guest answers — quotes', () => {
  function registry(): GuestQueryRegistry {
    const r = new GuestQueryRegistry()
    r.register({ guestQueryId: 'g1', callerUserId: CHAT, callerChatId: CHAT, messageText: 'q' })
    return r
  }
  const guest = (text: string, failHtml = false): Promise<Sent[]> =>
    call('reply', { text, guest_query_id: 'g1' }, { guests: registry(), failHtml })

  test('a short answer keeps its markdown quote', async () => {
    const sent = await guest(EXAMPLE)
    expect(sent[0]!.text).toBe(EXAMPLE_HTML)
  })

  test('model-written blockquote tags are still stripped from a short answer', async () => {
    const sent = await guest('<blockquote expandable>hi</blockquote>\n> quoted')
    expect(sent[0]!.text).toBe('hi\n<blockquote>quoted</blockquote>')
  })

  test('a long answer is ONE expandable quote with no quote nested inside', async () => {
    const sent = await guest(`${'intro '.repeat(100)}\n> quoted`)
    const text = sent[0]!.text
    expect(text.startsWith('<blockquote expandable>')).toBe(true)
    expect(text.split('<blockquote').length - 1).toBe(1)
    expect(text).toContain('quoted')
    expect(text).not.toContain('&gt;')
  })

  test('plain-text retry drops the «>» markers', async () => {
    const sent = await guest(EXAMPLE, true)
    expect(sent[1]!.text).toBe('First sentence.\n*step*\n\nSecond sentence.')
    expect(sent[1]!.parse_mode).toBeUndefined()
  })
})
