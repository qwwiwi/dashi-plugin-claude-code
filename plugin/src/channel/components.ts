// Html components for replies: the vendored html-components Telegram packs
// (plugin/vendor/html-components, pinned commit in its VENDOR.md) rendered
// into widget html, plus a plain-text rendering of the same data for when
// neither a widget nor a picture (component-picture.ts) can be shown. No network at runtime: everything is read from the
// vendored copy.

import { readFileSync } from 'fs'

import { renderComponent, templates, validate } from '../../vendor/html-components/index.mjs'
import { TELEGRAM_MAX_MESSAGE } from '../format/chunk.js'
import { redactSecrets } from '../safety/redact.js'
import { COMPONENT_NAMES, type ComponentName } from '../schemas.js'

export { COMPONENT_NAMES, type ComponentName }

export type ComponentRender =
  | { ok: true; html: string; caption: string }
  // badData: the data itself is at fault, no other form could draw it either.
  | { ok: false; reason: string; badData: boolean }

const ERROR_HINTS: Record<string, string> = {
  UNKNOWN_PACK: 'no such component',
  INVALID_DATA: 'data does not match the component schema',
  CHAT_DATA_LIMIT: 'data is over 1024 bytes as chat_data',
  HTML_LIMIT: 'too much data for one widget (32 KiB raw / 3900 bytes zlib)',
}

// Renders one component into widget html + its generated caption. Never
// throws: a renderer exception becomes a RENDER_ERROR reason.
export function renderComponentWidget(name: ComponentName, data: unknown): ComponentRender {
  try {
    const out = renderComponent(name, data)
    if (out.error !== undefined) {
      const code = out.error.code
      return { ok: false, reason: `${code}: ${ERROR_HINTS[code] ?? 'render refused'}`, badData: code !== 'HTML_LIMIT' }
    }
    return { ok: true, html: out.html, caption: out.caption }
  } catch (err) {
    return { ok: false, reason: `RENDER_ERROR: ${err instanceof Error ? err.message : String(err)}`, badData: true }
  }
}

// Schema and example of one pack, straight from the vendored files.
export function componentSchema(name: ComponentName): { component: ComponentName; schema: unknown; example: unknown } {
  const dir = new URL(`../../vendor/html-components/telegram/packs/${name}/`, import.meta.url)
  const read = (file: string): unknown => JSON.parse(readFileSync(new URL(file, dir), 'utf8')) as unknown
  return { component: name, schema: read('schema.json'), example: read('example.json') }
}

// Since 2026-11-13 Telegram refuses widgets from ordinary bots, in private
// chats too (tdlib/telegram-bot-api issue 947, no date of return). The refusal
// is about the bot, not the chat or the data, so one answer holds for all of
// them for a while; then ONE widget is tried again. In memory only.
export const WIDGET_REFUSAL_TTL_MS = 6 * 60 * 60_000
const WIDGET_REFUSED = 'Telegram currently refuses widgets from this bot'

export class WidgetRefusal {
  private until = 0

  constructor(private readonly now: () => number = Date.now) {}

  // The reason not to try a widget now; undefined = try it.
  active(): string | undefined {
    return this.now() < this.until ? WIDGET_REFUSED : undefined
  }

  // Remembers the error if it is that refusal, and gives its reason.
  note(err: unknown): string | undefined {
    const message = err instanceof Error ? err.message : String(err)
    if (!message.includes('INPUT_MEDIA_WIDGET_NOT_ALLOWED')) return undefined
    this.until = this.now() + WIDGET_REFUSAL_TTL_MS
    return WIDGET_REFUSED
  }
}

// Per-chat ids of the messages send_component / update_component sent, with
// the form each has. update_component replaces or deletes only a message on
// this record, so it can never touch an arbitrary message of an allowed chat.
// In memory only: the record lives for the process lifetime, so after a
// restart an older component cannot be updated (the agent sends a new one).
// Capped per chat; the oldest ids drop out first.
export const COMPONENT_IDS_PER_CHAT = 200

export type ComponentShownAs = 'widget' | 'picture' | 'text'

export class ComponentMessageRegistry {
  private readonly byChat = new Map<string, Map<number, ComponentShownAs>>()

  record(chatId: string, messageId: number, shownAs: ComponentShownAs): void {
    let ids = this.byChat.get(chatId)
    if (ids === undefined) {
      ids = new Map<number, ComponentShownAs>()
      this.byChat.set(chatId, ids)
    }
    ids.delete(messageId)
    ids.set(messageId, shownAs)
    while (ids.size > COMPONENT_IDS_PER_CHAT) {
      const oldest = ids.keys().next().value
      if (oldest === undefined) break
      ids.delete(oldest)
    }
  }

  // undefined: not a component of this chat.
  shownAs(chatId: string, messageId: number): ComponentShownAs | undefined {
    return this.byChat.get(chatId)?.get(messageId)
  }

  forget(chatId: string, messageId: number): void {
    this.byChat.get(chatId)?.delete(messageId)
  }
}

function isPrimitive(value: unknown): value is string | number | boolean {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
}

// Shape-agnostic text for data the pack caption cannot handle (it failed
// validation): primitives of one object share a line, nested values follow
// on their own lines. Depth-capped so a hostile structure cannot recurse far.
function flatten(value: unknown, depth: number): string[] {
  if (depth > 6 || value === null || value === undefined) return []
  if (isPrimitive(value)) return [String(value)]
  if (Array.isArray(value)) {
    if (value.every(isPrimitive)) return value.length > 0 ? [value.map(String).join(' · ')] : []
    return value.flatMap(item => flatten(item, depth + 1))
  }
  if (typeof value === 'object') {
    const entries = Object.values(value as Record<string, unknown>)
    const head = entries.filter(isPrimitive).map(String).join(' ')
    const rest = entries.filter(v => !isPrimitive(v)).flatMap(v => flatten(v, depth + 1))
    return head.length > 0 ? [head, ...rest] : rest
  }
  return []
}

function capToOneMessage(text: string): string {
  if (text.length <= TELEGRAM_MAX_MESSAGE) return text
  return text.slice(0, TELEGRAM_MAX_MESSAGE - 1).replace(/[\uD800-\uDBFF]$/, '') + '…'
}

// Short readable plain text of the data, for a reply without a widget.
// Valid data uses the pack's own caption builder (the same text old clients
// see under the widget); anything else falls back to a generic flattening.
// Always non-empty and within one Telegram message.
//
// `redact` (default: the built-in secret patterns; the server passes the
// configured extra secrets too) runs on the FULL text before the cap: a cut
// made first could split a secret so its visible prefix no longer matches any
// redaction rule downstream.
export function componentFallbackText(
  name: string,
  data: unknown,
  header?: string,
  redact: (text: string) => string = text => redactSecrets(text),
): string {
  const record = typeof data === 'object' && data !== null && !Array.isArray(data) ? (data as Record<string, unknown>) : {}
  const title = typeof record.title === 'string' ? record.title : undefined
  let body: string | undefined
  const template = templates[name]
  if (template !== undefined && validate(name, data)) {
    try {
      body = template.caption(data)
    } catch {
      body = undefined
    }
  }
  if (body === undefined) {
    const { title: _omit, ...rest } = record
    body = flatten(Array.isArray(data) || isPrimitive(data) ? data : rest, 0).join('\n')
  }
  const parts = [header, title, body].filter((p): p is string => p !== undefined && p.trim().length > 0)
  const text = parts.join('\n')
  return capToOneMessage(redact(text.length > 0 ? text : `(${name}: no data)`))
}
