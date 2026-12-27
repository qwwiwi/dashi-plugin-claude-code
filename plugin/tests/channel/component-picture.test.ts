// send_component / update_component as a picture: what goes to Telegram when a
// widget is refused or impossible. The outbound chain is real (reliable ->
// safe -> rate-limited -> raw grammY adapter), the Bot and the browser are fakes.

import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import type { Bot } from 'grammy'

import type { PictureResult } from '../../src/channel/browser-render.js'
import { componentPicture } from '../../src/channel/component-picture.js'
import {
  COMPONENT_NAMES,
  ComponentMessageRegistry,
  WIDGET_REFUSAL_TTL_MS,
  WidgetRefusal,
  type ComponentName,
} from '../../src/channel/components.js'
import { callTool, createTelegramApi, type CallToolRequest, type ToolDeps } from '../../src/channel/tools.js'
import type { AppConfig, StatePaths } from '../../src/config.js'
import { createLogger } from '../../src/log.js'
import { createRateLimitedTelegramApi } from '../../src/safety/rate-limited-telegram-api.js'
import { redactSecrets } from '../../src/safety/redact.js'
import { createReliableTelegramApi } from '../../src/safety/reliable-telegram-api.js'
import { createSafeTelegramApi } from '../../src/safety/safe-telegram-api.js'
import { renderComponent } from '../../vendor/html-components/index.mjs'
import { hostileCases, LONG_CASES } from '../helpers/component-cases.js'

const log = createLogger('test', { stream: { write: () => true } as unknown as NodeJS.WritableStream })

// Synthetic ids on purpose (public repo): never a real chat id.
const OWNER_CHAT = '111111111'
const GROUP_CHAT = '-100222222222'
const REFUSED = "Call to 'sendWidget' failed! (400: Bad Request: INPUT_MEDIA_WIDGET_NOT_ALLOWED)"
const PNG = Buffer.from('a fake png')

function example(name: string): Record<string, unknown> {
  const file = join(import.meta.dir, '../../vendor/html-components/telegram/packs', name, 'example.json')
  return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
}

interface Call {
  method: string
  body: Record<string, unknown>
}

type Failures = Partial<Record<'sendWidget' | 'sendPhoto' | 'editMessageMedia' | 'sendMessage', (body: Record<string, unknown>) => string | undefined>>

// The InputFile of a photo is read while the call runs, as grammY would.
function photoFile(media: unknown): { path: string; bytes: string } {
  const path = String((media as { fileData?: unknown }).fileData)
  return { path, bytes: readFileSync(path, 'utf8') }
}

function rig(opts: { fail?: Failures; picture?: PictureResult | null; secrets?: string[]; now?: () => number } = {}) {
  const calls: Call[] = []
  const drawn: string[] = []
  let nextId = 500
  const run = (method: keyof Failures, body: Record<string, unknown>): { message_id: number } => {
    calls.push({ method, body })
    const error = opts.fail?.[method]?.(body)
    if (error !== undefined) throw new Error(error)
    return { message_id: ++nextId }
  }
  const bot = {
    api: {
      raw: { sendWidget: async (body: Record<string, unknown>) => run('sendWidget', body) },
      sendMessage: async (chat_id: string, text: string, other: object) => run('sendMessage', { chat_id, text, ...other }),
      sendPhoto: async (chat_id: string, media: unknown, other: object) =>
        run('sendPhoto', { chat_id, ...photoFile(media), ...other }),
      editMessageMedia: async (chat_id: string, message_id: number, { media, ...other }: { media: unknown }) =>
        run('editMessageMedia', { chat_id, message_id, ...photoFile(media), ...other }),
      deleteMessage: async (chat_id: string, message_id: number) => {
        calls.push({ method: 'deleteMessage', body: { chat_id, message_id } })
        return true
      },
    },
  } as unknown as Bot
  const secrets = opts.secrets ?? []
  const deps: ToolDeps = {
    config: {
      allowed_user_ids: [Number(OWNER_CHAT)],
      allowed_chat_ids: [Number(OWNER_CHAT), Number(GROUP_CHAT)],
      richMessages: { enabled: false, perChatOptOut: [] },
    } as unknown as AppConfig,
    statePaths: {} as unknown as StatePaths,
    telegramApi: createReliableTelegramApi(
      createSafeTelegramApi(createRateLimitedTelegramApi(createTelegramApi(bot, 'unused-token'), log, { perChatBurstCapacity: 50 }), log, secrets),
      log,
    ),
    log,
    statusManager: {} as unknown as ToolDeps['statusManager'],
    componentMessages: new ComponentMessageRegistry(),
    widgetRefusal: new WidgetRefusal(opts.now),
    redact: text => redactSecrets(text, secrets),
  }
  if (opts.picture !== null) {
    deps.componentPictures = {
      render: async html => {
        drawn.push(html)
        return opts.picture ?? { ok: true, png: PNG }
      },
    }
  }
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await callTool({ params: { name, arguments: args } } as CallToolRequest, deps)
    return { isError: res.isError === true, text: res.content.map(c => c.text).join('\n') }
  }
  const send = (extra: Record<string, unknown> = {}) =>
    call('send_component', { chat_id: OWNER_CHAT, component: 'kpi', data: example('kpi'), ...extra })
  return { calls, drawn, call, send, methods: () => calls.map(c => c.method) }
}

const refuseWidget: Failures = { sendWidget: () => REFUSED }

describe('send_component — a refused widget becomes a picture', () => {
  test('the drawn png goes out with sendPhoto: caption, thread, honest answer, no file left', async () => {
    const r = rig({ fail: refuseWidget })
    const out = await r.send({ caption: 'Итоги недели', reply_to: '42' })
    expect(r.methods()).toEqual(['sendWidget', 'sendPhoto'])
    const photo = r.calls[1]?.body ?? {}
    expect(photo).toMatchObject({ chat_id: OWNER_CHAT, caption: 'Итоги недели', reply_parameters: { message_id: 42 }, bytes: String(PNG) })
    expect(existsSync(String(photo.path))).toBe(false)
    expect(out.isError).toBe(false)
    expect(out.text).toContain('sent as a picture (id: 501)')
    expect(out.text).toContain('do not resend')
    expect(out.text).toContain('Telegram currently refuses widgets')
  })

  test('without a caption the picture has none', async () => {
    const r = rig({ fail: refuseWidget })
    await r.send()
    expect(r.calls[1]?.body).not.toHaveProperty('caption')
  })

  test('a group gets a picture without a widget attempt', async () => {
    const r = rig()
    const out = await r.send({ chat_id: GROUP_CHAT })
    expect(r.methods()).toEqual(['sendPhoto'])
    expect(out.text).toContain('sent as a picture')
  })

  test('a widget Telegram takes stays a widget: nothing is drawn', async () => {
    const r = rig()
    const out = await r.send()
    expect(r.methods()).toEqual(['sendWidget'])
    expect(r.drawn).toHaveLength(0)
    expect(out.text).toContain('sent as a widget')
  })

  test('the refusal is remembered for all chats and components, then ONE widget is tried again', async () => {
    let now = 1_000_000
    const r = rig({ fail: refuseWidget, now: () => now })
    await r.send()
    await r.send({ component: 'faq', data: example('faq') })
    expect(r.methods()).toEqual(['sendWidget', 'sendPhoto', 'sendPhoto'])
    now += WIDGET_REFUSAL_TTL_MS
    await r.send()
    await r.send()
    expect(r.methods().slice(3)).toEqual(['sendWidget', 'sendPhoto', 'sendPhoto'])
  })

  test('another error does not stop later widgets', async () => {
    const r = rig({ fail: { sendWidget: () => 'Bad Request: WIDGET_HTML_INVALID' } })
    await r.send()
    await r.send()
    expect(r.methods()).toEqual(['sendWidget', 'sendPhoto', 'sendWidget', 'sendPhoto'])
  })

  test('a deleted reply target: the picture goes out without threading', async () => {
    const r = rig({
      fail: { ...refuseWidget, sendPhoto: b => (b.reply_parameters !== undefined ? 'Bad Request: message to be replied not found' : undefined) },
    })
    const out = await r.send({ reply_to: '42' })
    expect(r.methods()).toEqual(['sendWidget', 'sendPhoto', 'sendPhoto'])
    expect(out.text).toContain('without threading')
  })
})

describe('send_component — plain text is the last way out', () => {
  test('no picture (no browser, a hang): text, and the answer names the reason', async () => {
    const r = rig({ fail: refuseWidget, picture: { ok: false, reason: 'no Chrome or Chromium on this machine' } })
    const out = await r.send({ caption: 'Итоги недели' })
    expect(r.methods()).toEqual(['sendWidget', 'sendMessage'])
    expect(String(r.calls[1]?.body.text)).toContain('Участников 48')
    expect(out.text).toContain('no Chrome or Chromium on this machine')
    expect(out.text).toContain('plain-text')
    expect(out.text).toContain('do not resend')
    expect(out.text).not.toContain('component_schema')
  })

  test('Telegram does not take the picture: text', async () => {
    const r = rig({ fail: { ...refuseWidget, sendPhoto: () => 'Bad Request: PHOTO_INVALID_DIMENSIONS' } })
    const out = await r.send()
    expect(r.methods()).toEqual(['sendWidget', 'sendPhoto', 'sendMessage'])
    expect(out.text).toContain('did not accept the picture')
  })

  test('a photo that may have arrived gets no text after it', async () => {
    const r = rig({ fail: { ...refuseWidget, sendPhoto: () => 'network timeout' } })
    const out = await r.send()
    expect(r.methods()).toEqual(['sendWidget', 'sendPhoto'])
    expect(out.text).toContain('status unknown')
  })

  test('data that does not match the schema is not drawn; the answer points at component_schema', async () => {
    const r = rig()
    const out = await r.send({ chat_id: GROUP_CHAT, data: { title: 'x' } })
    expect(r.drawn).toHaveLength(0)
    expect(r.methods()).toEqual(['sendMessage'])
    expect(out.text).toContain('component_schema')
  })
})

describe('a picture never carries what redaction would mask', () => {
  const TOKEN = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'

  test('a token in the data: no picture, the text is masked', async () => {
    const r = rig()
    const out = await r.send({ chat_id: GROUP_CHAT, component: 'faq', data: { title: 'FAQ', items: [{ question: 'Ключ?', answer: TOKEN }] } })
    expect(r.drawn).toHaveLength(0)
    expect(r.methods()).toEqual(['sendMessage'])
    expect(JSON.stringify(r.calls)).not.toContain(TOKEN)
    expect(out.text).toContain('looks like a secret')
  })

  test('a configured secret that html escaping would disguise is found too', () => {
    const secret = 'pa&ss"wd'
    const redact = (text: string): string => redactSecrets(text, [secret])
    const out = componentPicture('steps', { title: 'Шаги', steps: [`пароль ${secret}`] }, redact)
    expect(out.ok).toBe(false)
  })

  test('the caption is masked on the way out, on a send and on an edit', async () => {
    const r = rig({ fail: refuseWidget })
    await r.send({ caption: `ключ ${TOKEN}` })
    await r.call('update_component', { chat_id: OWNER_CHAT, message_id: '501', component: 'kpi', data: example('kpi'), caption: `ключ ${TOKEN}` })
    expect(r.methods()).toEqual(['sendWidget', 'sendPhoto', 'editMessageMedia'])
    expect(JSON.stringify(r.calls)).not.toContain(TOKEN)
  })

  test('a chat outside the allowlist: nothing is drawn or sent', async () => {
    const r = rig()
    const out = await r.send({ chat_id: '-100999999999' })
    expect(out.isError).toBe(true)
    expect(r.drawn).toHaveLength(0)
    expect(r.calls).toHaveLength(0)
  })
})

describe('update_component on a picture', () => {
  const update = (r: ReturnType<typeof rig>, extra: Record<string, unknown> = {}) =>
    r.call('update_component', { chat_id: GROUP_CHAT, message_id: '501', component: 'kpi', data: example('kpi'), ...extra })

  test('replaces it in the same message, and can do so again', async () => {
    const r = rig()
    await r.send({ chat_id: GROUP_CHAT })
    const out = await update(r, { caption: 'Новые данные' })
    await update(r)
    expect(r.methods()).toEqual(['sendPhoto', 'editMessageMedia', 'editMessageMedia'])
    expect(r.calls[1]?.body).toMatchObject({ chat_id: GROUP_CHAT, message_id: 501, type: 'photo', caption: 'Новые данные', bytes: String(PNG) })
    expect(r.calls[2]?.body).not.toHaveProperty('caption')
    expect(out.text).toContain('id: 501')
  })

  test('the same picture again is not an error', async () => {
    const r = rig({ fail: { editMessageMedia: () => 'Bad Request: message is not modified' } })
    await r.send({ chat_id: GROUP_CHAT })
    expect((await update(r)).text).toContain('replaced')
    expect(r.methods()).toEqual(['sendPhoto', 'editMessageMedia'])
  })

  test('the message is gone: a new picture is sent and its id given', async () => {
    const r = rig({ fail: { editMessageMedia: () => 'Bad Request: message to edit not found' } })
    await r.send({ chat_id: GROUP_CHAT })
    const out = await update(r)
    expect(r.methods()).toEqual(['sendPhoto', 'editMessageMedia', 'sendPhoto', 'deleteMessage'])
    expect(out.text).toContain('id: 502')
  })
})

describe('componentPicture — the document', () => {
  const same = (text: string): string => text
  const main = (html: string | undefined): string | undefined => /<main.*<\/main>/s.exec(html ?? '')?.[0]

  // Pins our composition to the vendored one: a refresh that changes the frame
  // of a component fails here instead of drifting silently.
  test.each([...COMPONENT_NAMES])('%s: the markup and the stylesheet are those of the widget', name => {
    const widget = renderComponent(name, example(name)).html
    const out = componentPicture(name, example(name), text => redactSecrets(text))
    if (!out.ok) throw new Error(out.reason)
    expect(main(out.html)).toBe(main(widget) as string)
    expect(out.html).toContain(/<style>.*?<\/style>/s.exec(widget ?? '')?.[0] as string)
    expect(out.html).toContain("default-src 'none'")
  })

  test('data the widget cuts to a preview is complete in a picture', () => {
    const long = LONG_CASES.find(c => c.name === 'steps')
    const steps = long?.data.steps as string[]
    expect(renderComponent('steps', long?.data).html).toContain('class="compact"')
    const out = componentPicture('steps', long?.data ?? {}, same)
    if (!out.ok) throw new Error(out.reason)
    for (const step of steps) expect(out.html).toContain(step)
  })

  test('hostile data stays text', () => {
    for (const { name, data } of hostileCases('127.0.0.1:1')) {
      const out = componentPicture(name as ComponentName, data, same)
      if (!out.ok) throw new Error(out.reason)
      const clean = componentPicture(name as ComponentName, example(name), same)
      const tags = (html: string, tag: string): number => html.split(`<${tag}`).length
      for (const tag of ['script', 'img', 'svg', 'style']) {
        expect(tags(out.html, tag)).toBe(tags(clean.ok ? clean.html : '', tag))
      }
    }
  })
})
