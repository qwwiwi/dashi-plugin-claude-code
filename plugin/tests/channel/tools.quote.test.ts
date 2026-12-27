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

function stubApi(sent: Sent[], failHtml = false, failWith?: string): TelegramApi {
  const record = (method: string, text: string, parseMode: string | undefined): void => {
    sent.push({ method, text, parse_mode: parseMode })
    if (failHtml && parseMode === 'HTML') {
      throw new Error("Bad Request: can't parse entities: unsupported start tag")
    }
    if (failWith !== undefined && parseMode === 'HTML') {
      throw Object.assign(new Error(failWith), { error_code: 400, description: failWith })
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
    editPhoto: async () => {},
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
  opts: {
    failHtml?: boolean
    failWith?: string
    rich?: boolean
    guests?: GuestQueryRegistry
    api?: TelegramApi
    // Wrap the stub in the real safety wrapper, as server.ts does.
    safe?: boolean
    redact?: (text: string) => string
  } = {},
): Promise<Sent[]> {
  const sent: Sent[] = []
  const stub = opts.api ?? stubApi(sent, opts.failHtml, opts.failWith)
  const root = mkdtempSync(join(tmpdir(), 'dashi-quote-test-'))
  const deps: ToolDeps = {
    config: makeConfig(opts.rich ?? false),
    statePaths: { root, inbox: join(root, 'inbox') } as unknown as StatePaths,
    telegramApi: opts.safe === true
      ? createSafeTelegramApi(stub, silentLog, undefined, createRichLatch())
      : stub,
    ...(opts.redact !== undefined ? { redact: opts.redact } : {}),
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

// Review b897 (B1): masking must see the source, not the formatted or cut text.
// All values below are synthetic.
describe('secrets are masked before formatting and splitting (B1)', () => {
  const PATH_QUOTE = '> secrets/sample-note'
  const MARKER = 'SyntheticMarker0123456789abcde'
  const LONG_QUOTE = `> ${'ж'.repeat(3961)}${MARKER}`
  const visible = (sent: Sent[]): string =>
    sent.map(s => s.text.replace(/<[^>]*>/g, '')).join('')

  test('reply: a quoted secret path', async () => {
    const sent = await call('reply', { text: PATH_QUOTE }, { safe: true })
    expect(sent).toEqual([
      { method: 'send', text: '<blockquote>secrets/***</blockquote>', parse_mode: 'HTML' },
    ])
  })

  test('reply: a long token straddling the chunk boundary', async () => {
    const sent = await call('reply', { text: LONG_QUOTE }, { safe: true })
    expect(visible(sent)).not.toContain('Marker01234')
    expect(visible(sent)).toEndWith('Synt***bcde')
  })

  for (const format of ['text', 'markdownv2'] as const) {
    test(`reply format=${format}: a server secret straddling the chunk boundary`, async () => {
      const secret = 'correct horse battery staple'
      const sent = await call(
        'reply',
        { text: `${'ж'.repeat(3990)}${secret}`, format },
        { redact: t => t.replaceAll(secret, '[REDACTED]') },
      )
      expect(sent.map(s => s.text).join('')).toBe(`${'ж'.repeat(3990)}[REDACTED]`)
    })
  }

  test('edit_message: a quoted secret path', async () => {
    const sent = await call('edit_message', { message_id: '42', text: PATH_QUOTE }, { safe: true })
    expect(sent[0]!.text).toBe('<blockquote>secrets/***</blockquote>')
  })

  test('guest answer: a quoted secret path', async () => {
    const sent = await call(
      'reply',
      { text: PATH_QUOTE, guest_query_id: 'g1' },
      { safe: true, guests: oneGuest() },
    )
    expect(sent[0]!.text).toBe('<blockquote>secrets/***</blockquote>')
  })

  test('plain retries of reply, edit and guest carry no secret', async () => {
    const text = '> see secrets/sample-note'
    const runs = [
      await call('reply', { text }, { safe: true, failHtml: true }),
      await call('edit_message', { message_id: '42', text }, { safe: true, failHtml: true }),
      await call('reply', { text, guest_query_id: 'g1' }, { safe: true, failHtml: true, guests: oneGuest() }),
    ]
    for (const sent of runs) expect(sent.at(-1)!.text).toBe('see secrets/***')
  })

  test('automatic rich reply: a quoted secret path', async () => {
    const table = '| a | b |\n|---|---|\n| 1 | 2 |'
    const sent = await call('reply', { text: `${table}\n\n${PATH_QUOTE}` }, { rich: true, safe: true })
    expect(sent).toEqual([
      { method: 'rich', text: `${table}\n\n> secrets/***`, parse_mode: undefined },
    ])
  })

  test('the second masking pass does not eat the closing tag of a quote or bold', async () => {
    const sent = await call(
      'reply',
      { text: '> see secrets/sample-note\nurl <b>https://example.com/?token=abc123</b>' },
      { safe: true },
    )
    expect(sent).toEqual([{
      method: 'send',
      text: '<blockquote>see secrets/***</blockquote>\nurl <b>https://example.com/?token=[REDACTED]</b>',
      parse_mode: 'HTML',
    }])
  })

  test('the masks are not read as markdown', async () => {
    const sent = await call(
      'reply',
      { text: 'host 10.1.2.3, key ghp_' + 'a1B2'.repeat(9) + '(old) and **bold**, secrets/x **too**' },
      { safe: true },
    )
    expect(sent[0]!.text).toBe(
      'host 10.***.***.3, key [REDACTED](old) and <b>bold</b>, secrets/*** <b>too</b>',
    )
  })

  test('a masked markdown link stays a link', async () => {
    const sent = await call('reply', { text: '[doc](https://example.com/?code=abc123) next' }, { safe: true })
    expect(sent[0]!.text).toBe('<a href="https://example.com/?code=[REDACTED]">doc</a> next')
  })
})

// Review b897 (B3): the edit limit is on the visible text.
describe('edit_message — long bodies (B3)', () => {
  const edit = (text: string, opts: Parameters<typeof call>[2] = {}): Promise<Sent[]> =>
    call('edit_message', { message_id: '42', text }, opts)

  test('a quote of 4072 characters is edited, not refused', async () => {
    const sent = await edit(`> ${'ж'.repeat(4072)}`)
    expect(sent).toEqual([
      { method: 'edit', text: `<blockquote>${'ж'.repeat(4072)}</blockquote>`, parse_mode: 'HTML' },
    ])
  })

  test('«message is too long» from Telegram gets a plain retry', async () => {
    const sent = await edit(`> ${'ж'.repeat(4072)}`, { failWith: 'Bad Request: message is too long' })
    expect(sent[1]).toEqual({ method: 'edit', text: 'ж'.repeat(4072), parse_mode: undefined })
  })

  test('the plain retry is bounded to 4096 and cut between characters', async () => {
    // Renders short (the separator row is dropped), but the source is long.
    const source = `| ${'a'.repeat(10)} |\n|${'-'.repeat(5000)}|\n| 1 |\n`
    const sent = await edit(source, { failHtml: true })
    expect(sent[1]!.text).toBe(source.slice(0, 4096))
  })

  test('a body that only masking pushes over the limit goes out plain', async () => {
    const sent = await edit(`${'ж'.repeat(4087)} 1.1.1.1`, { safe: true })
    expect(sent.length).toBe(1)
    expect(sent[0]!.parse_mode).toBeUndefined()
    expect(sent[0]!.text.length).toBe(4096)
  })
})

// Review b897 (N1): private-use characters in the text are text.
describe('guest answers — private-use characters (N1)', () => {
  test('literal U+E001 / U+E002 in inline code do not become quote tags', async () => {
    const sent = await call(
      'reply',
      { text: 'a `\uE001x\uE002` b\n> q', guest_query_id: 'g1' },
      { guests: oneGuest() },
    )
    expect(sent[0]!.text).toBe('a <code>\uE001x\uE002</code> b\n<blockquote>q</blockquote>')
  })
})

function oneGuest(): GuestQueryRegistry {
  const r = new GuestQueryRegistry()
  r.register({ guestQueryId: 'g1', callerUserId: CHAT, callerChatId: CHAT, messageText: 'q' })
  return r
}
