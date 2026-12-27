// MCP tool surface for the Telegram channel.
//
// 11 tools: reply, react, download_attachment, edit_message, status, autonomy,
// send_widget, edit_widget_data, send_component, update_component,
// component_schema.
// `autonomy` (PR-1) is a READ + resolve surface over the durable autonomy
// registry (leases + open questions); it can never GRANT a lease.
//
// All tool args are validated through Zod schemas; we never reach into
// `req.params.arguments` with `as Record<string, unknown>` casts. If a
// schema rejects, we surface the Zod error as a tool error (isError: true)
// rather than throwing through the MCP layer.

import { Buffer } from 'buffer'
import { join } from 'path'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import type { Bot } from 'grammy'
import { InputFile } from 'grammy'
import type { ReactionTypeEmoji } from 'grammy/types'
import { z } from 'zod'

import type { AppConfig, StatePaths } from '../config.js'
import { resolveAskGuardMode, resolveGuestCollapseThreshold } from '../config.js'
import type { Logger } from '../log.js'
import type { MultichatPolicy } from '../chats/policy-loader.js'
import type { StatusManager, StatusState } from '../status/status-manager.js'
import {
  AutonomyArgsSchema,
  DownloadAttachmentArgsSchema,
  EditMessageArgsSchema,
  ComponentSchemaArgsSchema,
  EditWidgetDataArgsSchema,
  ReactArgsSchema,
  ReplyArgsSchema,
  SendComponentArgsSchema,
  SendWidgetArgsSchema,
  StatusArgsSchema,
  UpdateComponentArgsSchema,
  COMPONENT_NAMES,
  type ComponentName,
} from '../schemas.js'
import {
  activeLeases,
  consumeLease,
  loadAutonomyState,
  renderAutonomyStatus,
  resolveQuestion,
  revokeLease,
  updateAutonomyState,
  type UpdateResult,
} from '../autonomy/store.js'
import { analyzeAskDetailed, askGuardAdvisoryHint, askGuardBlockMessage } from '../safety/ask-guard.js'
import { assertAllowedChat } from '../telegram/gate.js'
import type { GuestQueryRegistry } from '../telegram/guest-queries.js'
import {
  isTelegramHtmlParseError,
  isTelegramMarkupError,
  isTelegramTooLongError,
  markdownToTelegramHtml,
} from '../format/html.js'
import {
  boundPlain,
  GUEST_INNER_MAX,
  htmlChunkToPlain,
  htmlToPlainText,
  shouldCollapseGuestAnswer,
  stripBlockquoteTags,
  truncateHtmlBalanced,
  visibleLength,
  wrapGuestBlock,
} from '../format/guest-layout.js'
import { splitMessage, TELEGRAM_MAX_MESSAGE } from '../format/chunk.js'
import { stripQuoteMarkers } from '../format/quote.js'
import { assertSendableFile, isPhotoExtension } from '../security/paths.js'
import {
  buildRichMessagePayload,
  buildRichEditPayload,
  contentFitsRichLimits,
  hardenSoftBreaks,
  needsRichRendering,
  hasDetailsMathCrashShape,
  hasCjkGarbleShape,
} from '../format/rich.js'
import { analyzeFormat, formatHint } from '../format/format-check.js'
import type { RichLatch } from '../safety/rich-latch.js'
import { redactSecrets, urlCarriesSecret } from '../safety/redact.js'
import { checkWidgetChat, checkWidgetPayload, WIDGET_CAPTION_MAX_CHARS } from './widget.js'
import {
  type ComponentMessageRegistry,
  type WidgetRefusal,
  componentFallbackText,
  componentSchema,
  renderComponentWidget,
} from './components.js'
import type { PictureRenderer } from './browser-render.js'
import { componentPicture } from './component-picture.js'
import { classifySendError } from '../safety/reliable-telegram-api.js'
import { WidgetPreSendError } from '../safety/pre-send-error.js'

// ─────────────────────────────────────────────────────────────────────
// MCP request/response types we touch. We narrow rather than import deep
// SDK types because the SDK exports them only as generic Zod-inferred shapes
// and we want minimal coupling.
// ─────────────────────────────────────────────────────────────────────

export interface CallToolRequest {
  params: {
    name: string
    arguments?: unknown
  }
}

export interface ToolDefinition {
  name: string
  description: string
  inputSchema: {
    type: 'object'
    properties: Record<string, unknown>
    required?: string[]
  }
}

export interface ToolContent {
  type: 'text'
  text: string
}

export interface CallToolResult {
  content: ToolContent[]
  isError?: boolean
}

// ─────────────────────────────────────────────────────────────────────
// Telegram API surface that tools consume. Defined as an interface so
// tests can stub without touching network.
// ─────────────────────────────────────────────────────────────────────

// Minimal shape we accept for an inline keyboard. Matches grammY's
// InlineKeyboard but kept structural so tests can stub without grammy.
export interface InlineKeyboardLike {
  // `style` (Bot API 9.4): danger is red, success is green, primary is blue.
  inline_keyboard: { text: string; callback_data?: string; style?: 'danger' | 'success' | 'primary' }[][]
}

// An icon inside a message text. Sent as an entity, not as <tg-emoji> markup:
// the HTML validator of the safe wrapper does not know that tag.
export interface CustomEmojiEntity {
  type: 'custom_emoji'
  offset: number
  length: number
  custom_emoji_id: string
}

// Used by the live phrase only. `entities` goes to the Bot API as is (never
// together with parse_mode). `onDelivered` tells whether the message Telegram
// returned still carries a custom emoji: Telegram may accept the call and drop
// the entity silently.
export interface CustomEmojiOpts {
  entities?: CustomEmojiEntity[]
  onDelivered?: (sent: { customEmoji: boolean }) => void
}

export interface SendMessageOpts extends CustomEmojiOpts {
  reply_to_message_id?: number
  parse_mode?: 'MarkdownV2' | 'HTML'
  reply_markup?: InlineKeyboardLike
  // M4 fix-loop-1 #6: opt OUT of the reliable layer's outbound-activity stamp.
  // Set by INTERNAL status surfaces (context-HUD sends, heartbeat nudges)
  // whose messages must not count as «the owner heard a real report» —
  // otherwise a pin self-heal would silently reset the heartbeat silence
  // window. Consumed and STRIPPED by createReliableTelegramApi; never reaches
  // the wire.
  skipOutboundStamp?: boolean
  // Deliver without a sound (Bot API disable_notification). Used by the live
  // message, which must not ping the owner.
  disable_notification?: boolean
  // Non-essential surface (tmux mirror, status bubble, progress card). While
  // the bot-wide flood gate is closed (an active 429 retry_after) the
  // rate-limited layer skips the call WITHOUT touching the API and throws a
  // locally-built 429; it is also never 429-retried in-process. The raw
  // grammY adapter builds its params explicitly, so this never hits the wire.
  background?: boolean
  // The live message (always together with background). The rate-limited
  // layer keeps such a call OUT of the per-chat foreground queue: it goes out
  // only when no reply waits and the chat has spare budget, takes no token a
  // reply needs, and its own 429 never costs a reply its retries.
  progress?: boolean
  // Exactly one attempt: the reliable layer neither repeats nor dead-letters it.
  once?: boolean
}

export interface EditOpts extends CustomEmojiOpts {
  parse_mode?: 'MarkdownV2' | 'HTML'
  // PRX-1 TASK-2 (2026-05-27): inline keyboard mutation on edit. Needed by
  // the AskUserQuestion relay to re-render the multi-select question card
  // when a toggle button is pressed (text changes — `[ ]` → `[x]` — AND
  // the keyboard itself updates). Optional and additive: existing callers
  // (commands/oob, channel/tools edit_message) pass no reply_markup and
  // Telegram leaves the existing keyboard untouched.
  reply_markup?: InlineKeyboardLike
  // Non-essential edit (mirror / status / progress). See SendMessageOpts.background.
  background?: boolean
  // The live message. See SendMessageOpts.progress.
  progress?: boolean
  // See SendMessageOpts.once.
  once?: boolean
}

// Options for calls made by a non-essential surface (the live message).
// `background` has the meaning of SendMessageOpts.background: skipped while
// the flood gate is closed and never 429-retried in-process.
export interface BackgroundCallOpts {
  background?: boolean
  // The live message. See SendMessageOpts.progress.
  progress?: boolean
  // With `progress`: wait neither for the send budget of the chat nor for the
  // replies in its queue. For a delete, which spends none of the budget: the
  // live phrase goes with the first part of an answer, while the next parts are
  // still on their way.
  ignoreBudget?: boolean
}

export interface SendDocumentOpts {
  reply_to_message_id?: number
  caption?: string
}

export interface EditPhotoOpts {
  caption?: string
}

// Options for the rich-message send. Threading only for M1; M3/M4 extend.
export interface SendRichMessageOpts {
  reply_to_message_id?: number
}

// Result of a rich send. Either Telegram accepted it (we got a message_id)
// or the layered wrapper decided to fall back to the HTML path. `fallback`
// is the signal the reply tool reads to decide whether to also run the HTML
// chunk path — exactly one of the two ships, so a message is never lost or
// duplicated.
export type SendRichMessageResult = { message_id: number } | { fallback: true }

// Result of a rich in-place EDIT. `ok` means the message on screen now shows
// the rich body (including the "not modified" no-op — it already did).
// `fallback` means the caller should retry the edit through the legacy path.
// A TRANSIENT failure is NOT represented here: it throws, because the edit
// may already have landed and a legacy retry would fight it.
export type EditRichMessageResult = { ok: true } | { fallback: true }

// Body of Bot API sendWidget minus chat_id (#151 slice 1: no allow_queries).
// Optional fields are OMITTED when absent, never sent as undefined.
export interface SendWidgetParams {
  html: string
  caption: string
  chat_data?: string
  width?: number
  height?: number
  // Thread the widget under this message (sent as reply_parameters).
  reply_to_message_id?: number
  // Wrapper-only flag (never sent to Telegram): the reliable layer strips it
  // and skips the outbound-activity stamp, so an internal send (the model-free
  // status card) does not count as the model talking to the owner.
  skipOutboundStamp?: boolean
}

export interface DownloadResult {
  path: string
  mime?: string
  size?: number
}

export type ChatAction =
  | 'typing'
  | 'upload_photo'
  | 'record_video'
  | 'upload_video'
  | 'record_voice'
  | 'upload_voice'
  | 'upload_document'
  | 'choose_sticker'
  | 'find_location'
  | 'record_video_note'
  | 'upload_video_note'

// Options for the one-shot guest answer (Guest Mode, Bot API 10.0).
// Exactly one URL button in one row (the only shape the guest path builds).
export interface GuestReplyMarkup {
  inline_keyboard: { text: string; url: string }[][]
}

export interface AnswerGuestQueryOpts {
  parse_mode?: 'MarkdownV2' | 'HTML'
  // One inline URL button (guest_button) as InlineQueryResultArticle.reply_markup.
  reply_markup?: GuestReplyMarkup
  // Guest answers never unfurl link previews in a public foreign chat.
  link_preview_options?: { is_disabled: boolean }
}

export interface TelegramApi {
  sendMessage(chatId: string, text: string, opts: SendMessageOpts): Promise<{ message_id: number }>
  // Telegram Bot API 10.1 Rich Messages: ship RAW markdown that Telegram
  // renders server-side (tables/math/headings/task-lists/<details>/footnotes,
  // up to 32768 bytes). The result is either a message_id (sent) or
  // { fallback: true } (caller must use the HTML path instead). Implemented
  // via grammY's raw escape hatch; redaction runs in the safe wrapper BEFORE
  // the raw send — never call this from outside the layered chain.
  sendRichMessage(
    chatId: string,
    rawMarkdown: string,
    opts: SendRichMessageOpts,
  ): Promise<SendRichMessageResult>
  // Bot API 10.1 rich EDIT: re-render a message already on screen as rich,
  // in place. Same body as sendRichMessage plus message_id; no topic routing
  // (Telegram rejects a rich edit that carries it). Redaction runs in the
  // safe wrapper BEFORE the raw call, exactly like the send path.
  editRichMessage(
    chatId: string,
    messageId: number,
    rawMarkdown: string,
    opts?: BackgroundCallOpts,
  ): Promise<EditRichMessageResult>
  editMessageText(chatId: string, messageId: number, text: string, opts: EditOpts): Promise<void>
  // Bot API sendWidget (2026-11-09): an HTML widget with state (chat_data).
  // Reached through grammY's raw escape hatch — grammY 1.44.0 has no typed
  // method. Validation (sizes, NUL, private chat) happens in the tool BEFORE
  // this call; redaction runs in the safe wrapper.
  sendWidget(chatId: string, params: SendWidgetParams): Promise<{ message_id: number }>
  // Bot API editMessageWidgetData: change the state (chat_data) of a widget
  // already sent. The widget code itself never changes after sending.
  editWidgetData(chatId: string, messageId: number, chatData: string): Promise<void>
  setMessageReaction(chatId: string, messageId: number, emoji: string): Promise<void>
  sendChatAction(chatId: string, action: ChatAction): Promise<void>
  sendDocument(chatId: string, filePath: string, opts: SendDocumentOpts): Promise<{ message_id: number }>
  sendPhoto(chatId: string, filePath: string, opts: SendDocumentOpts): Promise<{ message_id: number }>
  // Bot API editMessageMedia: put another picture (and caption; none removes
  // the old one) into a photo message already sent.
  editPhoto(chatId: string, messageId: number, filePath: string, opts: EditPhotoOpts): Promise<void>
  downloadFile(fileId: string, destDir: string): Promise<DownloadResult>
  deleteMessage(chatId: string, messageId: number, opts?: BackgroundCallOpts): Promise<void>
  // Guest Mode: answer a guest @-mention exactly once. Telegram's contract
  // takes an InlineQueryResult; we constrain the surface to a text article
  // — the only shape the reply tool emits — so stubs stay trivial.
  answerGuestQuery(guestQueryId: string, text: string, opts: AnswerGuestQueryOpts): Promise<void>
}

// grammY ^1.21.0 has no typed `sendRichMessage` on its RawApi (the method is
// newer than the bundled types). We reach it through the raw escape hatch
// `bot.api.raw`, narrowed to a typed function rather than `any`: the body is
// the RichMessageBody buildRichMessagePayload produces, and the response is
// the small shape we read message_id from (defensively — Telegram nests it
// under `result`, grammY usually unwraps to the top level).
interface RawSendRichResponse {
  message_id?: number
  result?: { message_id?: number }
}
type RawSendRichMessageFn = (
  body: Record<string, unknown>,
) => Promise<RawSendRichResponse>

// Raw Bot API call for methods newer than grammY's bundled types
// (sendWidget, editMessageWidgetData). `bot.api.raw` is a Proxy that forwards
// any method name to the server, so an unknown method surfaces the server's
// own error; the guard below only covers a raw object that lacks the member.
type RawBotMethod = (body: Record<string, unknown>) => Promise<unknown>

function rawBotMethod(bot: Bot, method: string): RawBotMethod {
  const rawApi = bot.api.raw as unknown as Record<string, unknown>
  const fn = rawApi[method]
  if (typeof fn !== 'function') {
    throw new Error(`Bot API method ${method} is not available in this bot library build`)
  }
  return fn as RawBotMethod
}

function hasCustomEmoji(message: unknown): boolean {
  if (typeof message !== 'object' || message === null) return false
  const entities = (message as { entities?: unknown }).entities
  return Array.isArray(entities)
    && entities.some((e: unknown) => (e as { type?: unknown } | null)?.type === 'custom_emoji')
}

// Thin wrapper around grammY bot.api. Keeps the rest of the system free of
// grammy-specific quirks (reply_parameters vs reply_to_message_id, etc).
export function createTelegramApi(bot: Bot, token: string): TelegramApi {
  return {
    async sendMessage(chatId, text, opts) {
      const other: Record<string, unknown> = {}
      if (opts.reply_to_message_id !== undefined) {
        other.reply_parameters = { message_id: opts.reply_to_message_id }
      }
      if (opts.parse_mode !== undefined) {
        other.parse_mode = opts.parse_mode
      }
      if (opts.reply_markup !== undefined) {
        other.reply_markup = opts.reply_markup
      }
      if (opts.disable_notification === true) {
        other.disable_notification = true
      }
      if (opts.entities !== undefined) other.entities = opts.entities
      const sent = await bot.api.sendMessage(chatId, text, other)
      opts.onDelivered?.({ customEmoji: hasCustomEmoji(sent) })
      return { message_id: sent.message_id }
    },
    async sendRichMessage(chatId, rawMarkdown, opts) {
      // Build the raw-api body (chat_id + markdown + reply_parameters) and
      // dispatch through grammY's untyped raw escape hatch. The safe wrapper
      // already redacted `rawMarkdown`; this layer only transports it.
      const body = buildRichMessagePayload(rawMarkdown, {
        chat_id: chatId,
        ...(opts.reply_to_message_id !== undefined
          ? { reply_to_message_id: opts.reply_to_message_id }
          : {}),
      })
      // `bot.api.raw` is typed to known methods only; cast through unknown to
      // a typed function for the (still-untyped-in-grammY) sendRichMessage.
      const rawApi = bot.api.raw as unknown as Record<string, unknown>
      const sendRich = rawApi.sendRichMessage as RawSendRichMessageFn
      const res = await sendRich(body as unknown as Record<string, unknown>)
      // Parse message_id defensively: top-level (grammY-unwrapped) first,
      // then nested under `result` (raw Bot API envelope).
      const messageId = res.message_id ?? res.result?.message_id
      if (typeof messageId !== 'number') {
        throw new Error('sendRichMessage returned no message_id')
      }
      return { message_id: messageId }
    },
    async editRichMessage(chatId, messageId, rawMarkdown) {
      // Same raw escape hatch as sendRichMessage: grammY has no typed
      // editMessageText.rich_message. The safe wrapper already redacted the
      // markdown; this layer only transports it.
      const body = buildRichEditPayload(rawMarkdown, {
        chat_id: chatId,
        message_id: messageId,
      })
      const rawApi = bot.api.raw as unknown as Record<string, unknown>
      const editRich = rawApi.editMessageText as unknown as (
        b: Record<string, unknown>,
      ) => Promise<unknown>
      await editRich(body as unknown as Record<string, unknown>)
      // Telegram answers with the edited Message (or `true` for some shapes).
      // We deliberately do NOT parse it: a post-edit parse quirk must not be
      // mistaken for a failed edit and trigger a duplicate legacy edit.
      return { ok: true }
    },
    async editMessageText(chatId, messageId, text, opts) {
      const other: Record<string, unknown> = {}
      if (opts.parse_mode !== undefined) other.parse_mode = opts.parse_mode
      if (opts.reply_markup !== undefined) other.reply_markup = opts.reply_markup
      if (opts.entities !== undefined) other.entities = opts.entities
      const edited = await bot.api.editMessageText(chatId, messageId, text, other)
      opts.onDelivered?.({ customEmoji: hasCustomEmoji(edited) })
    },
    async sendWidget(chatId, params) {
      // Last layer before HTTP: re-check every size rule on the payload that
      // actually goes out (anything upstream may have transformed it).
      const tooBig = checkWidgetPayload(params)
      if (tooBig !== undefined) throw new WidgetPreSendError(tooBig)
      const body: Record<string, unknown> = { chat_id: chatId, html: params.html, caption: params.caption }
      if (params.chat_data !== undefined) body.chat_data = params.chat_data
      if (params.width !== undefined) body.width = params.width
      if (params.height !== undefined) body.height = params.height
      if (params.reply_to_message_id !== undefined) {
        body.reply_parameters = { message_id: params.reply_to_message_id }
      }
      const res = (await rawBotMethod(bot, 'sendWidget')(body)) as RawSendRichResponse
      // Same defensive parse as sendRichMessage: grammY-unwrapped first, then
      // the raw envelope.
      const messageId = res?.message_id ?? res?.result?.message_id
      if (typeof messageId !== 'number') {
        throw new Error('sendWidget returned no message_id')
      }
      return { message_id: messageId }
    },
    async editWidgetData(chatId, messageId, chatData) {
      const tooBig = checkWidgetPayload({ chat_data: chatData })
      if (tooBig !== undefined) throw new Error(tooBig)
      // Result (the edited Message or true) is deliberately not parsed.
      await rawBotMethod(bot, 'editMessageWidgetData')({
        chat_id: chatId,
        message_id: messageId,
        chat_data: chatData,
      })
    },
    async setMessageReaction(chatId, messageId, emoji) {
      await bot.api.setMessageReaction(chatId, messageId, [
        { type: 'emoji', emoji: emoji as ReactionTypeEmoji['emoji'] },
      ])
    },
    async sendChatAction(chatId, action) {
      await bot.api.sendChatAction(chatId, action)
    },
    async sendDocument(chatId, filePath, opts) {
      const other: Record<string, unknown> = {}
      if (opts.reply_to_message_id !== undefined) {
        other.reply_parameters = { message_id: opts.reply_to_message_id }
      }
      if (opts.caption !== undefined) other.caption = opts.caption
      const sent = await bot.api.sendDocument(chatId, new InputFile(filePath), other)
      return { message_id: sent.message_id }
    },
    async sendPhoto(chatId, filePath, opts) {
      const other: Record<string, unknown> = {}
      if (opts.reply_to_message_id !== undefined) {
        other.reply_parameters = { message_id: opts.reply_to_message_id }
      }
      if (opts.caption !== undefined) other.caption = opts.caption
      const sent = await bot.api.sendPhoto(chatId, new InputFile(filePath), other)
      return { message_id: sent.message_id }
    },
    async editPhoto(chatId, messageId, filePath, opts) {
      const caption = opts.caption !== undefined ? { caption: opts.caption } : {}
      await bot.api.editMessageMedia(chatId, messageId, { type: 'photo', media: new InputFile(filePath), ...caption })
    },
    async deleteMessage(chatId, messageId) {
      await bot.api.deleteMessage(chatId, messageId)
    },
    async downloadFile(fileId, destDir) {
      const file = await bot.api.getFile(fileId)
      if (!file.file_path) throw new Error('Telegram returned no file_path — file may have expired')
      const url = `https://api.telegram.org/file/bot${token}/${file.file_path}`
      const res = await fetch(url)
      if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`)
      const buf = Buffer.from(await res.arrayBuffer())
      const rawExt = file.file_path.includes('.') ? file.file_path.split('.').pop() ?? 'bin' : 'bin'
      const ext = rawExt.replace(/[^a-zA-Z0-9]/g, '') || 'bin'
      const uniqueId = (file.file_unique_id ?? '').replace(/[^a-zA-Z0-9_-]/g, '') || 'dl'
      const path = join(destDir, `${Date.now()}-${uniqueId}.${ext}`)
      mkdirSync(destDir, { recursive: true })
      writeFileSync(path, buf)
      return { path, size: buf.length }
    },
    async answerGuestQuery(guestQueryId, text, opts) {
      // answerGuestQuery takes an InlineQueryResult; a text answer is an
      // article with InputTextMessageContent. `id` is scoped to the query
      // (one result per answer), so a constant is fine.
      await bot.api.answerGuestQuery(guestQueryId, {
        type: 'article',
        id: 'answer',
        title: 'Ответ',
        input_message_content: {
          message_text: text,
          ...(opts.parse_mode !== undefined ? { parse_mode: opts.parse_mode } : {}),
          ...(opts.link_preview_options !== undefined
            ? { link_preview_options: opts.link_preview_options }
            : {}),
        },
        ...(opts.reply_markup !== undefined
          ? { reply_markup: opts.reply_markup }
          : {}),
      })
    },
  }
}

// ─────────────────────────────────────────────────────────────────────
// Tool definitions. Order is stable — Claude Code surfaces tools in
// listing order, and tests pin the order to catch accidental swaps.
// ─────────────────────────────────────────────────────────────────────

const COMPONENT_NAMES_FOR_SCHEMA: readonly ComponentName[] = COMPONENT_NAMES

const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: 'reply',
    description:
      'Reply on Telegram. Pass chat_id from the inbound message. Optionally pass reply_to (message_id) for threading, and files (absolute paths) to attach images or documents. GUEST MODE: when the inbound <channel> meta carries guest_query_id (guest="1"), pass that guest_query_id here too — the answer is delivered into the foreign chat via answerGuestQuery. Guest answers are ONE-SHOT (exactly one reply, no attachments, no reply_to, single message ≤4096 chars — be concise). Long guest answers are collapsed automatically into one expandable quote (do not add blockquote tags yourself); optionally pass guest_button {text, url} for one https URL button under the answer.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: { type: 'string' },
        text: { type: 'string' },
        guest_query_id: {
          type: 'string',
          description:
            'Guest Mode only: the guest_query_id from the inbound <channel> meta. When set, the reply goes through answerGuestQuery (one-shot) instead of sendMessage.',
        },
        guest_button: {
          type: 'object',
          description:
            'Guest Mode only, optional: ONE inline URL button under the answer. url must be https:// (https://t.me/... allowed); text 1-40 chars. Omit for no button. Invalid values fail the call before the one-shot query is spent.',
          properties: {
            text: { type: 'string', minLength: 1, maxLength: 40 },
            url: { type: 'string', pattern: '^https://' },
          },
          required: ['text', 'url'],
          additionalProperties: false,
        },
        reply_to: {
          type: 'string',
          description: 'Message ID to thread under. Use message_id from the inbound <channel> block.',
        },
        files: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Absolute file paths to attach. Images send as photos (inline preview); other types as documents. Max 50MB each.',
        },
        format: {
          type: 'string',
          enum: ['text', 'markdownv2', 'html', 'rich'],
          default: 'html',
          description:
            "Rendering mode. Default: 'html' — markdown (**bold**, *italic*, `code`, ```fenced```, [text](url), tables, # headings) is auto-converted to Telegram's HTML subset and auto-chunked at 4000 chars. Plain `<`, `>`, `&` in regular text are safe — they get auto-escaped before sending. On parse error the chunk re-sends as plain text so the reply still ships. Use 'text' only to bypass markdown conversion entirely (e.g. sending pre-built Telegram entity strings verbatim). 'markdownv2' passes raw — caller escapes per Telegram rules. 'rich' is never required: DM replies auto-upgrade to Telegram's native markdown rendering when available; the explicit value just forces the same gate.",
        },
      },
      required: ['chat_id', 'text'],
    },
  },
  {
    name: 'react',
    description:
      'Add an emoji reaction to a Telegram message. Telegram only accepts a fixed whitelist (👍 👎 ❤ 🔥 👀 🎉 etc) — non-whitelisted emoji will be rejected.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: { type: 'string' },
        message_id: { type: 'string' },
        emoji: { type: 'string' },
      },
      required: ['chat_id', 'message_id', 'emoji'],
    },
  },
  {
    name: 'download_attachment',
    description:
      'Download a file attachment from a Telegram message to the local inbox. Use when a <media> tag shows a file_id but no local_path. Pass chat_id from the SAME inbound <channel> block so the tool can verify the file came from an allowlisted chat. Returns the local file path ready to Read. Telegram caps bot downloads at 20MB. GUEST MODE: when the inbound <channel> meta carries guest_query_id (guest="1"), pass that guest_query_id too — it authorizes fetching a file_id from the foreign chat the bot was @-mentioned in (that chat is not on the allowlist). You may call this several times for one guest turn; it does not consume the one-shot reply.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: { type: 'string', description: 'The chat_id from inbound meta' },
        file_id: { type: 'string', description: 'The file_id from a <media> descriptor or inbound meta' },
        guest_query_id: {
          type: 'string',
          description:
            'Guest Mode only: the guest_query_id from the inbound <channel> meta. When set, authorization is the guest-query registry instead of the chat allowlist.',
        },
      },
      required: ['chat_id', 'file_id'],
    },
  },
  {
    name: 'edit_message',
    description:
      "Edit a message the bot previously sent. Useful for interim progress updates. Renders text exactly like reply (same format values and default). Edits don't trigger push notifications — send a new reply when a long task completes so the user's device pings.",
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: { type: 'string' },
        message_id: { type: 'string' },
        text: { type: 'string' },
        format: {
          type: 'string',
          enum: ['text', 'markdownv2', 'html', 'rich'],
          default: 'html',
          description:
            "Rendering mode, same as reply. Default: 'html' — markdown (**bold**, `code`, ```fenced```, lists, [text](url)) is converted to Telegram's HTML subset, so an edited status looks exactly like the reply that sent it. An edit is ONE message: a body that renders past 4096 chars is refused with a tool error (no chunking). On parse error the edit retries once as plain text. 'text' bypasses conversion. 'markdownv2' passes raw — caller escapes per Telegram rules. 'rich' just forces the same rich-edit gate as 'html'.",
        },
      },
      required: ['chat_id', 'message_id', 'text'],
    },
  },
  {
    name: 'status',
    description:
      'Update or cancel the transient status line for an in-flight reply. Pass chat_id from the inbound <channel> meta. state controls the label: typing→"Печатает...", thinking→"Думает...", tool→"🔧 <tool_name>", stopped/error→short reason. Call this when you switch from thinking to running a tool, or when work is interrupted. The status message auto-deletes when the final reply ships.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: { type: 'string' },
        state: {
          type: 'string',
          enum: ['typing', 'thinking', 'tool', 'stopped', 'error'],
        },
        tool_name: {
          type: 'string',
          description: 'Required when state="tool". Renders as 🔧 <tool_name>.',
        },
        reason: {
          type: 'string',
          description: 'Optional short context for stopped/error states.',
        },
      },
      required: ['chat_id', 'state'],
    },
  },
  {
    name: 'autonomy',
    description:
      'Inspect and resolve the durable autonomy registry for a chat — the owner-granted mandates (leases) that survive context compaction, plus open questions to the owner. Pass chat_id from the inbound <channel> meta. action="status" returns active leases (id, scope, time left) and open questions (id, summary, age, default action, sticky flag). action="consume" marks a lease consumed (pass lease_id). action="revoke" withdraws a lease\'s authority (pass lease_id, optional reason) — self-revoke only shrinks authority. action="resolve_question" sets a question answered/bypassed (pass question_id and resolution). This tool CANNOT grant a lease — grants come from the owner via the authenticated button flow.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: { type: 'string' },
        action: {
          type: 'string',
          enum: ['status', 'consume', 'revoke', 'resolve_question'],
        },
        lease_id: {
          type: 'string',
          description: 'Required when action="consume" or action="revoke". The lease id (e.g. L-20260710-a1b2c3d4).',
        },
        reason: {
          type: 'string',
          description: 'Optional short reason for action="revoke" (stored as revokeReason).',
        },
        question_id: {
          type: 'string',
          description: 'Required when action="resolve_question". The question id (e.g. Q-20260710-a1b2).',
        },
        resolution: {
          type: 'string',
          enum: ['answered', 'bypassed'],
          description: 'Required when action="resolve_question". How the question was resolved.',
        },
      },
      required: ['chat_id', 'action'],
    },
  },
  {
    name: 'send_widget',
    description:
      "Send an interactive HTML widget (Bot API sendWidget) to a PRIVATE chat with the bot; returns the sent message id. The widget code is fixed at send time — afterwards only its state (chat_data) changes, via edit_widget_data. Limits (checked before sending): html ≤ 32768 bytes UTF-8 AND ≤ 4096 bytes after zlib level 9, no NUL character; chat_data ≤ 1024 bytes UTF-8. Inside the widget read the state from TelegramWidget.chatData and re-render on the chatDataChanged event. caption is REQUIRED (≤ 1024 characters): clients without widget support show it instead of the widget. Production Telegram supports widgets only in a private chat with the bot, so group chat ids (negative) are refused. Since 2026-11-13 Telegram refuses widgets from ordinary bots (INPUT_MEDIA_WIDGET_NOT_ALLOWED): to show data use send_component, which falls back to a picture. Taps/queries are NOT enabled: the widget cannot send anything back to the bot. A ready dark status card lives in templates/status.html of the plugin.",
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: { type: 'string', description: 'Private chat id (positive), from the inbound <channel> meta' },
        html: { type: 'string', description: 'Widget document. ≤ 32768 bytes UTF-8 and ≤ 4096 bytes after zlib level 9; no NUL.' },
        caption: { type: 'string', description: 'Required fallback text for clients without widget support. At most 1024 characters.' },
        chat_data: { type: 'string', description: 'Initial widget state, a string (usually compact JSON), ≤ 1024 bytes UTF-8.' },
        width: { type: 'integer', description: 'Optional widget width, positive integer.' },
        height: { type: 'integer', description: 'Optional widget height, positive integer.' },
      },
      required: ['chat_id', 'html', 'caption'],
    },
  },
  {
    name: 'edit_widget_data',
    description:
      'Change the state (chat_data) of a widget already sent with send_widget (Bot API editMessageWidgetData). The widget code never changes. chat_data ≤ 1024 bytes UTF-8 (replaces the previous state; an empty string removes it); the widget re-renders on its chatDataChanged event. Private chats only. Edits do not push-notify.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: { type: 'string' },
        message_id: { type: 'string', description: 'Message id returned by send_widget.' },
        chat_data: { type: 'string', description: 'New widget state, ≤ 1024 bytes UTF-8. An empty string REMOVES the value (TelegramWidget.chatData becomes null).' },
      },
      required: ['chat_id', 'message_id', 'chat_data'],
    },
  },
  {
    name: 'send_component',
    description:
      'Show data as a ready-made visual component instead of a wall of text: a widget where Telegram allows one, otherwise the same component as a picture (groups included). Pick by what the data is:\n' +
      '- kpi: 1-4 key numbers (totals, counts)\n' +
      '- bars: a few values to compare as percentages\n' +
      '- donut: parts of a whole (shares, structure)\n' +
      '- bars3d: values per category, more visual than bars\n' +
      '- progress: one percentage (course, task, budget)\n' +
      '- line-area: a trend over time\n' +
      '- steps: a short ordered list of actions\n' +
      '- flowchart: a process with decisions and branches\n' +
      '- architecture: a system: parts grouped in layers and their links\n' +
      '- network3d: who/what is connected to whom (a graph)\n' +
      '- timeline-roadmap: a plan with dates and done/now/next\n' +
      '- compare: a table comparing options by the same columns\n' +
      '- radar: options scored on several criteria (percent)\n' +
      '- pros-cons: pros and cons of one option\n' +
      '- faq: questions and answers\n' +
      '- status: a work status card (stages with percent, jobs)\n' +
      'Call component_schema({component}) for the exact data fields and an example before the first use. ' +
      'At most one component per reply. Pass caption: 1-2 lines that say what it shows; under a picture that text is what notifies the owner. ' +
      'The result says what was shown: widget, picture or, as the last way out, plain text. The owner has the data in every case, do not resend it. ' +
      'Only after "sent as a widget" also send those 1-2 lines with reply. ' +
      'If the result says the delivery status is unknown, it may already be on screen: do not resend it blindly.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: { type: 'string', description: 'Chat id from the inbound <channel> meta, private or group.' },
        component: { type: 'string', enum: [...COMPONENT_NAMES_FOR_SCHEMA] },
        data: { type: 'object', description: 'Component data, a JSON object matching component_schema({component}).' },
        caption: { type: 'string', description: '1-2 lines on what it shows (≤ 1024 characters): stands under the picture; for a widget, the text old clients see. Without it a picture has no caption.' },
        reply_to: { type: 'string', description: 'Optional message id to thread under.' },
      },
      required: ['chat_id', 'component', 'data'],
    },
  },
  {
    name: 'update_component',
    description:
      'Show new data for a component sent earlier with send_component. A picture is replaced in the same message (the id stays). A widget or a plain-text version cannot change, so a NEW message is sent and the old one deleted; the result gives the id to use next. Only a message id returned by send_component / update_component while the channel has been running is accepted (the record is in memory; after a restart send a new component). If the new data can only be shown as plain text, the old message is kept.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: { type: 'string' },
        message_id: { type: 'string', description: 'Message id of the component to replace (from send_component / update_component).' },
        component: { type: 'string', enum: [...COMPONENT_NAMES_FOR_SCHEMA] },
        data: { type: 'object', description: 'New component data, see component_schema({component}).' },
        caption: { type: 'string', description: 'New text under the picture (≤ 1024 characters). Without it the old caption is removed: it described the old data.' },
      },
      required: ['chat_id', 'message_id', 'component', 'data'],
    },
  },
  {
    name: 'component_schema',
    description:
      'Return the JSON schema of the data and a working example for one component of send_component. Read-only, sends nothing.',
    inputSchema: {
      type: 'object',
      properties: {
        component: { type: 'string', enum: [...COMPONENT_NAMES_FOR_SCHEMA] },
      },
      required: ['component'],
    },
  },
]

export function listTools(): ToolDefinition[] {
  // Return a shallow copy so callers cannot mutate our canonical list.
  return TOOL_DEFINITIONS.map(t => ({ ...t }))
}

// ─────────────────────────────────────────────────────────────────────
// Tool dispatch
// ─────────────────────────────────────────────────────────────────────

export interface ToolDeps {
  config: AppConfig
  statePaths: StatePaths
  telegramApi: TelegramApi
  log: Logger
  statusManager: StatusManager
  // Live phrase: `answer` is asked at the start of a tool that answers, its
  // result is called at the first confirmed delivery (later calls do nothing).
  // Synchronous, never throws, never waits for Telegram. Absent = not wired.
  livePhrase?: { answer(chatId: string): () => void; finish(chatId: string, reason: string): void }
  // H4 fix (2026-05-23): when multichat is enabled, the policy is the
  // authoritative outbound allowlist. Omitted in legacy DM-only mode.
  policy?: MultichatPolicy
  // Guest Mode (2026-07-04): pending one-shot guest queries. Authorization
  // for a guest reply is registry membership — only allowlisted callers'
  // queries are ever registered (handleGuestMessage gates first), so the
  // chat allowlist is deliberately NOT consulted on this path.
  guestQueries?: GuestQueryRegistry
  // M1 rich messages (2026-06-14): session-scoped capability latch shared
  // with the safe-telegram-api wrapper. The reply handler reads
  // `sendDisabled` to skip rich attempts cheaply once a capability error has
  // latched it off. Optional so existing test fixtures that omit it keep the
  // legacy HTML-only behaviour (rich is then never attempted).
  richLatch?: RichLatch
  // Ids of the messages send_component / update_component sent, per chat.
  // update_component replaces (deletes) only a message on this record; with
  // no registry every update is refused. In memory, process lifetime only.
  componentMessages?: ComponentMessageRegistry
  // Draws a component when a widget cannot be shown. Absent = plain text.
  componentPictures?: PictureRenderer
  // Remembers that Telegram refuses widgets from this bot.
  widgetRefusal?: WidgetRefusal
  // Configured redaction (built-in patterns + the server's extra secrets).
  // Text the tools build and then cut to a size limit is redacted with it
  // BEFORE the cut. Default: the built-in patterns only.
  redact?: (text: string) => string
}

// DM detection: a Telegram DM chat.id equals the user's id and is positive.
// Groups/supergroups/channels are negative. M1 ships rich messages to DMs
// only (groups are M4). Non-numeric / NaN ids fail closed (not a DM).
export function isDmChat(chatId: string): boolean {
  const n = Number(chatId)
  return Number.isFinite(n) && n > 0
}

function toolError(name: string, message: string): CallToolResult {
  return {
    content: [{ type: 'text', text: `${name} failed: ${message}` }],
    isError: true,
  }
}

// ─── Components (send_component / update_component) ──────────────────

interface ComponentDelivery {
  chatId: string
  component: ComponentName
  data: Record<string, unknown>
  caption?: string
  replyTo?: number
}

// `reason` (picture, text): why the better form was not shown. `badData`: the
// data itself is at fault, so another call with corrected fields makes sense.
type ComponentDeliveryResult =
  | { kind: 'widget'; messageId: number }
  | { kind: 'picture'; messageId: number; reason: string; unthreaded: boolean }
  | { kind: 'text'; messageId: number; reason: string; unthreaded: boolean; badData: boolean }
  | { kind: 'unknown'; reason: string }
  | { kind: 'failed'; reason: string }

function errorText(err: unknown): string {
  return redactSecrets(err instanceof Error ? err.message : String(err))
}

// The failure may have happened AFTER Telegram took the request (timeout,
// reset, 5xx): the message may be on screen. Same classifier the reliable
// layer uses to refuse retrying non-idempotent sends. A local pre-send refusal
// is never ambiguous.
function isAmbiguousDelivery(err: unknown): boolean {
  if (err instanceof WidgetPreSendError) return false
  return classifySendError(err, 0).kind === 'ambiguous'
}

// Telegram explicitly refused the request because the message to thread
// under does not exist (deleted, or a stale id): nothing was delivered.
function isMissingReplyTarget(err: unknown): boolean {
  if (classifySendError(err, 0).kind !== 'permanent') return false
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase()
  return msg.includes('message to be replied not found') || msg.includes('replied message not found')
}

// A drawn component lives in a private temp folder only while `use` runs. The
// path is ours, never an argument of a tool call, so this opens no way to send
// some other file.
async function withPictureFile<T>(png: Buffer, use: (path: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'dashi-component-'))
  try {
    const path = join(dir, 'component.png')
    writeFileSync(path, png, { mode: 0o600 })
    return await use(path)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

type DrawnComponent = { ok: true; png: Buffer } | { ok: false; reason: string; badData: boolean }

async function drawComponent(deps: ToolDeps, component: ComponentName, data: Record<string, unknown>): Promise<DrawnComponent> {
  if (deps.componentPictures === undefined) return { ok: false, reason: 'pictures are not available', badData: false }
  const document = componentPicture(component, data, deps.redact ?? (text => redactSecrets(text)))
  if (!document.ok) return document
  const drawn = await deps.componentPictures.render(document.html)
  return drawn.ok ? drawn : { ...drawn, badData: false }
}

// Shows the component in the best form that works: widget, picture, plain text.
//
// - Widget: private chats only, ONE attempt, like send_widget. While Telegram
//   refuses widgets from this bot (WidgetRefusal) it is not even tried.
// - Picture: the same component drawn by a local browser, sent with sendPhoto.
// - Text: the same data as plain text, so the owner never gets nothing. Only
//   when that fails too is the result 'failed'.
//
// An AMBIGUOUS failure (the message may be on screen) stops the chain at any
// step: the result is 'unknown', because the next form could double-post. A
// stale reply target confirmed by Telegram only drops the threading.
async function deliverComponent(deps: ToolDeps, d: ComponentDelivery): Promise<ComponentDeliveryResult> {
  const { telegramApi: api, widgetRefusal } = deps
  const redact = deps.redact ?? ((text: string): string => redactSecrets(text))
  let replyTo = d.replyTo
  let unthreaded = false
  const threaded = async (send: (opts: { reply_to_message_id?: number }) => Promise<{ message_id: number }>): Promise<number> => {
    try {
      return (await send(replyTo !== undefined ? { reply_to_message_id: replyTo } : {})).message_id
    } catch (err) {
      if (replyTo === undefined || !isMissingReplyTarget(err)) throw err
      replyTo = undefined
      unthreaded = true
      return (await send({})).message_id
    }
  }

  let badData = false
  let reason = checkWidgetChat(d.chatId) !== undefined ? 'Telegram shows widgets only in a private chat' : widgetRefusal?.active()
  if (reason === undefined) {
    const rendered = renderComponentWidget(d.component, d.data)
    if (!rendered.ok) {
      reason = rendered.reason
      badData = rendered.badData
    } else {
      const caption =
        d.caption ??
        (rendered.caption.length > 0
          ? rendered.caption
          : componentFallbackText(d.component, d.data, undefined, redact).slice(0, WIDGET_CAPTION_MAX_CHARS))
      const params: SendWidgetParams = { html: rendered.html, caption }
      if (replyTo !== undefined) params.reply_to_message_id = replyTo
      reason = checkWidgetPayload(params)
      if (reason === undefined) {
        try {
          const sent = await api.sendWidget(d.chatId, params)
          return { kind: 'widget', messageId: sent.message_id }
        } catch (err) {
          if (isAmbiguousDelivery(err)) {
            return { kind: 'unknown', reason: `the widget send failed after it may have reached Telegram (${errorText(err)})` }
          }
          if (replyTo !== undefined && isMissingReplyTarget(err)) {
            replyTo = undefined
            unthreaded = true
          }
          reason = widgetRefusal?.note(err) ?? `Telegram did not accept the widget: ${errorText(err)}`
        }
      }
    }
  }

  if (!badData) {
    const drawn = await drawComponent(deps, d.component, d.data)
    if (drawn.ok) {
      try {
        const messageId = await withPictureFile(drawn.png, path =>
          threaded(opts => api.sendPhoto(d.chatId, path, d.caption !== undefined ? { ...opts, caption: d.caption } : opts)),
        )
        return { kind: 'picture', messageId, reason, unthreaded }
      } catch (err) {
        if (isAmbiguousDelivery(err)) {
          return { kind: 'unknown', reason: `the picture failed after it may have reached Telegram (${errorText(err)})` }
        }
        reason = `${reason}; Telegram did not accept the picture: ${errorText(err)}`
      }
    } else {
      badData = drawn.badData
      reason = `${reason}; no picture: ${drawn.reason}`
    }
  }

  const text = componentFallbackText(d.component, d.data, d.caption, redact)
  try {
    const messageId = await threaded(opts => api.sendMessage(d.chatId, text, opts))
    return { kind: 'text', messageId, reason, unthreaded, badData }
  } catch (err) {
    if (isAmbiguousDelivery(err)) {
      return {
        kind: 'unknown',
        reason: `widget not shown (${reason}); the plain-text version failed after it may have reached Telegram (${errorText(err)})`,
      }
    }
    return {
      kind: 'failed',
      reason: `widget not shown (${reason}) and the plain-text version failed too (${errorText(err)}) — nothing reached the chat`,
    }
  }
}

// Puts the new data into a picture already in the chat. 'not_replaced': the
// message still shows the old one, a new message is needed.
async function replacePicture(
  deps: ToolDeps,
  d: ComponentDelivery,
  messageId: number,
): Promise<{ kind: 'replaced' } | { kind: 'not_replaced' } | { kind: 'unknown'; reason: string }> {
  const drawn = await drawComponent(deps, d.component, d.data)
  if (!drawn.ok) return { kind: 'not_replaced' }
  try {
    await withPictureFile(drawn.png, path =>
      deps.telegramApi.editPhoto(d.chatId, messageId, path, d.caption !== undefined ? { caption: d.caption } : {}),
    )
    return { kind: 'replaced' }
  } catch (err) {
    return isAmbiguousDelivery(err) ? { kind: 'unknown', reason: errorText(err) } : { kind: 'not_replaced' }
  }
}

const UNTHREADED_NOTE = ' It was sent without threading: the reply_to message was not found.'

function shownResult(
  component: ComponentName,
  out: Extract<ComponentDeliveryResult, { kind: 'widget' | 'picture' | 'text' }>,
): string {
  if (out.kind === 'widget') return `component ${component} sent as a widget (id: ${out.messageId}).`
  const thread = out.unthreaded ? UNTHREADED_NOTE : ''
  if (out.kind === 'picture') {
    return (
      `component ${component} sent as a picture (id: ${out.messageId}), not as a widget: ${out.reason}. ` +
      `The owner sees all of the data, do not resend it.${thread}`
    )
  }
  const hint = out.badData ? ` To have it drawn next time check the fields with component_schema({component: "${component}"}).` : ''
  return (
    `component ${component}: neither a widget nor a picture was shown (${out.reason}). ` +
    `A plain-text version of the data was sent instead (id: ${out.messageId}) — the owner has it, do not resend.${thread}${hint}`
  )
}

function unknownDeliveryResult(component: ComponentName, reason: string): string {
  return (
    `component ${component}: delivery status unknown — ${reason}. Nothing else was sent, to avoid a duplicate. ` +
    `It may already be on screen: do not resend blindly.`
  )
}

function zodErrorMessage(err: z.ZodError): string {
  return err.errors.map(e => `${e.path.join('.') || '<root>'}: ${e.message}`).join('; ')
}

export async function callTool(req: CallToolRequest, deps: ToolDeps): Promise<CallToolResult> {
  const { telegramApi, log, config, statePaths, statusManager } = deps
  const redact = deps.redact ?? ((text: string): string => redactSecrets(text))
  const name = req.params.name
  const rawArgs: unknown = req.params.arguments ?? {}

  try {
    switch (name) {
      case 'reply': {
        const parsed = ReplyArgsSchema.safeParse(rawArgs)
        if (!parsed.success) return toolError(name, zodErrorMessage(parsed.error))
        const args = parsed.data
        if (args.guest_button !== undefined && args.guest_query_id === undefined) {
          return toolError(name, 'guest_button is only valid together with guest_query_id (Guest Mode replies)')
        }
        // Secrets are masked in the whole source, before any formatting or
        // splitting can move or cut them. Everything sent below comes from
        // `text`; the safe wrapper masks once more right before the send.
        const text = redact(args.text)

        // Guest Mode path (2026-07-04). Authorization = registry membership
        // (only allowlisted callers' queries get registered), NOT the chat
        // allowlist — the originating chat is one the bot is not a member
        // of, so assertAllowedChat would always (correctly) refuse it.
        if (args.guest_query_id !== undefined) {
          if (deps.guestQueries === undefined) {
            return toolError(name, 'guest replies unavailable — guest_mode is not enabled in config')
          }
          if ((args.files ?? []).length > 0) {
            return toolError(name, 'guest replies cannot carry attachments — answerGuestQuery is text-only')
          }
          if (args.reply_to !== undefined) {
            return toolError(name, 'guest replies do not support reply_to — the answer always lands in-place')
          }

          // Render BEFORE claiming (Fable #4): a renderer throw after
          // claim() would strand the one-shot entry inflight until TTL.
          // Hard-cap at ONE Telegram message: there is no second
          // answerGuestQuery, so chunking cannot apply — ship chunk[0] and
          // flag the truncation in the tool result so the agent knows.
          // 'rich' degrades to the HTML rendering here: answerGuestQuery has
          // no rich_message payload, and raw markdown in a public foreign
          // chat reads worse than our rendered HTML subset.
          const guestFormat = args.format === 'rich' ? 'html' : args.format
          // Model-written blockquote tags are stripped BEFORE the long/short
          // decision (short answers too): Telegram forbids nesting, an
          // attribute-carrying quote can downgrade the whole answer, and
          // the layout is ours to choose. Escaped `&lt;blockquote&gt;`
          // is text and stays.
          // Quotes made from markdown «> » lines are ours, not the model's: the
          // tags are stripped only from what lies outside them. A collapsed
          // answer drops them too (no quote inside the expandable one).
          const body =
            guestFormat === 'html' ? markdownToTelegramHtml(text, stripBlockquoteTags) : text
          // Layout (#861): a long HTML answer becomes ONE collapsed
          // expandable quote. The cut happens on the INNER text with a
          // budget that leaves room for the wrapper, then
          // truncateHtmlBalanced closes whatever the cut left open. The
          // safe wrapper re-enforces the cap on the FINAL payload (after
          // redaction), so this is the first of two bounds, not the only one.
          const collapse =
            guestFormat === 'html' &&
            shouldCollapseGuestAnswer(body, resolveGuestCollapseThreshold(config))
          const innerMax = collapse ? GUEST_INNER_MAX : TELEGRAM_MAX_MESSAGE
          const chunks = splitMessage(
            collapse ? stripBlockquoteTags(body).trim() : body,
            collapse ? GUEST_INNER_MAX : undefined,
          )
          const rawFirst = chunks[0]
          const first =
            rawFirst === undefined
              ? undefined
              : guestFormat === 'html'
                ? truncateHtmlBalanced(rawFirst, innerMax)
                : rawFirst
          if (first === undefined || first.trim() === '') {
            return toolError(name, 'guest reply rendered to an empty message — nothing to send')
          }
          const single = collapse ? wrapGuestBlock(first) : first
          const truncated = chunks.length > 1
          // Plain-text fallback body: the PRE-render text (Fable #3) — a
          // parse failure means our markup was bad, and raw <b> tag soup in
          // a public foreign chat reads worse than unrendered markdown.
          // Tags the model wrote are stripped (and entities decoded) so the
          // fallback shows neither visible tags nor literal &lt;…&gt;.
          const unquoted = guestFormat === 'text' ? text : stripQuoteMarkers(text)
          const plainSource = guestFormat === 'html' ? htmlToPlainText(unquoted) : unquoted
          const plainBody = boundPlain(
            plainSource.trim() === '' ? htmlToPlainText(single) : plainSource,
            TELEGRAM_MAX_MESSAGE,
          )
          // Guest answers never unfurl link previews in a public chat. The
          // optional button was already validated by the schema (before the
          // claim); without guest_button no reply_markup is sent.
          const noPreview = { link_preview_options: { is_disabled: true } } as const
          const guestOpts: AnswerGuestQueryOpts = {
            ...(guestFormat === 'html'
              ? { parse_mode: 'HTML' as const }
              : guestFormat === 'markdownv2'
                ? { parse_mode: 'MarkdownV2' as const }
                : {}),
            ...noPreview,
            ...(args.guest_button !== undefined
              ? {
                  reply_markup: {
                    inline_keyboard: [[{ text: args.guest_button.text, url: args.guest_button.url }]],
                  },
                }
              : {}),
          }

          // A button URL carrying a secret (raw or percent-encoded, e.g.
          // `?%74oken=…`) is refused BEFORE the claim; the safe wrapper
          // additionally drops it for secrets only it knows about.
          if (args.guest_button !== undefined && urlCarriesSecret(args.guest_button.url)) {
            return toolError(name, 'guest_button url looks like it carries a secret — remove the credential from the url')
          }

          const claim = deps.guestQueries.claim(args.guest_query_id)
          if (claim.kind !== 'ok') {
            return toolError(
              name,
              `guest query ${claim.kind} — guest answers are one-shot and expire after 15 minutes`,
            )
          }
          // Cheap LLM-mixup guard (Fable #5): with two pending guest
          // queries in different foreign chats, a swapped (chat_id,
          // guest_query_id) pair would deliver chat A's answer into chat B
          // — both public. The registry knows the true origin; refuse loud.
          if (
            claim.entry.callerChatId !== undefined &&
            claim.entry.callerChatId !== args.chat_id
          ) {
            deps.guestQueries.release(args.guest_query_id)
            return toolError(
              name,
              `guest query ${args.guest_query_id} originated in chat ${claim.entry.callerChatId}, not ${args.chat_id} — pass the chat_id from the SAME inbound <channel> meta`,
            )
          }

          try {
            await telegramApi.answerGuestQuery(args.guest_query_id, single, guestOpts)
          } catch (err) {
            // Entity-parse failures are format-agnostic (Fable #2):
            // Telegram raises the same «can't parse entities» family for
            // HTML and MarkdownV2 bodies — and a chunked MarkdownV2 body
            // can be INVALID by construction (splitMessage balances only
            // HTML tags), so without this retry a long markdownv2 guest
            // reply would burn the query's TTL on identical failures.
            // A failed call does not consume the query on Telegram's side.
            // The same single retry also covers a 400 about the button
            // markup: it drops reply_markup AND the wrapper (plain body), so
            // the one-shot query is never burned by our own layout choices.
            const parseFailed =
              guestOpts.parse_mode !== undefined && isTelegramHtmlParseError(err)
            const markupFailed =
              guestOpts.reply_markup !== undefined && isTelegramMarkupError(err)
            if (parseFailed || markupFailed) {
              log.warn('guest answer rejected, retrying as plain text without markup', {
                format: args.format,
                reason: markupFailed ? 'reply_markup' : 'entities',
                error: err instanceof Error ? err.message : String(err),
              })
              try {
                await telegramApi.answerGuestQuery(args.guest_query_id, plainBody, noPreview)
              } catch (err2) {
                deps.guestQueries.release(args.guest_query_id)
                return toolError(name, err2 instanceof Error ? err2.message : String(err2))
              }
            } else {
              deps.guestQueries.release(args.guest_query_id)
              return toolError(name, err instanceof Error ? err.message : String(err))
            }
          }

          // Send succeeded — freeze the entry as answered so a repeat
          // reply reads 'consumed' and cap-eviction may reclaim the slot.
          deps.guestQueries.confirm(args.guest_query_id)

          return {
            content: [{
              type: 'text',
              text: truncated
                ? 'guest answer sent (TRUNCATED to one message — guest replies are one-shot; keep them short)'
                : 'guest answer sent',
            }],
          }
        }

        try {
          assertAllowedChat(args.chat_id, config, deps.policy)
        } catch (err) {
          return toolError(name, err instanceof Error ? err.message : String(err))
        }

        // ── Ask-guard (autonomy M3) ──────────────────────────────────────
        // Enforces owner-granted autonomy mandates on the OWNER-egress
        // `reply`-tool path. When an ACTIVE lease exists for this chat AND the
        // outgoing body is a self-gating permission-ask («жду го / дай добро»),
        // intercept:
        //   * block mode  → refuse the send (isError, nothing shipped). NO
        //                   resend-valve — an identical re-send is analyzed
        //                   the same way and blocked again (analyzeAsk is
        //                   pure/stateless).
        //   * advisory    → the reply still ships; a hint is appended to the
        //                   tool result (computed here, attached near the
        //                   result below) nudging act-with-veto.
        // SCOPE (fix-loop #9 — honest coverage): this guards ONLY the `reply`
        // tool. The guest path returns above; `edit_message` is UNGUARDED BY
        // DESIGN (interim progress edits are not owner-egress go-questions); the
        // AskUserQuestion relay is a different tool (the legitimate escape). The
        // DM Stop-hook fallback route (POST /hooks/fallback-reply) runs the SAME
        // analyzeAsk guard so a turn's final text cannot bypass this via the
        // fallback. Fail-open on ANY error — a guard fault must never gate a
        // real reply.
        let askGuardHint = ''
        try {
          const askGuardMode = resolveAskGuardMode(config, log)
          if (askGuardMode !== 'off') {
            const autonomyState = loadAutonomyState(statePaths, args.chat_id, log)
            const leases = activeLeases(autonomyState, Date.now())
            if (leases.length > 0) {
              const analysis = analyzeAskDetailed(args.text, { hasActiveLease: true })
              // fix-loop #2: a hard-gate marker that survives ONLY inside a
              // fenced/quoted zone still exempts (fail-safe) but is a distinct
              // audit class for calibration week.
              if (analysis.exemptReason === 'hard_gate_protected_only') {
                log.info('ask_guard exempt — hard-gate marker only in a protected zone', {
                  code: 'hard_gate_protected_only',
                  chat_id: args.chat_id,
                  lease_id: leases[0]!.id,
                })
              }
              const finding = analysis.findings[0]
              if (finding !== undefined) {
                const lease = leases[0]! // soonest-expiry first
                if (askGuardMode === 'block') {
                  log.info('ask_guard blocked a self-gating permission-ask (mandate active)', {
                    code: 'ask_guard_block',
                    chat_id: args.chat_id,
                    lease_id: lease.id,
                    pattern: finding.code,
                  })
                  // fix-loop #3: list ALL active lease scopes so the model can
                  // self-check its intended action; never claim authorization.
                  const scopes = leases.map((l) => l.scope)
                  return {
                    content: [{ type: 'text', text: askGuardBlockMessage(lease.id, scopes) }],
                    isError: true,
                  }
                }
                // advisory — message still ships; attach the hint below.
                log.info('ask_guard advisory on a self-gating permission-ask (mandate active)', {
                  code: 'ask_guard_advisory',
                  chat_id: args.chat_id,
                  lease_id: lease.id,
                  pattern: finding.code,
                })
                askGuardHint = askGuardAdvisoryHint(lease.id)
              }
            }
          }
        } catch (err) {
          // Fail-open: a guard fault must never block a real reply. fix-loop #5
          // (Codex MED-5): the log call itself is wrapped so a THROWING logger
          // can never abort delivery from the catch path.
          try {
            log.warn('ask_guard evaluation failed — failing open (reply sent unguarded)', {
              code: 'ask_guard_error',
              chat_id: args.chat_id,
              error: err instanceof Error ? err.message : String(err),
            })
          } catch {
            /* a logger fault must not gate a real reply */
          }
        }

        const files = args.files ?? []

        // Resolve every attachment through the workspace gate up front, so a
        // file rejection never leaves a half-sent reply (text already shipped,
        // attachment then refused). Canonical paths come back from the gate
        // and we use those for sendDocument/sendPhoto below.
        const canonicalFiles: string[] = []
        for (const f of files) {
          try {
            canonicalFiles.push(assertSendableFile({ filePath: f, config }))
          } catch (err) {
            return toolError(name, err instanceof Error ? err.message : String(err))
          }
        }

        const replyToId = args.reply_to !== undefined ? Number(args.reply_to) : undefined

        const answered = deps.livePhrase?.answer(args.chat_id)
        const sentIds: number[] = []
        const noteSent = (messageId: number): void => {
          sentIds.push(messageId)
          answered?.()
        }

        // ── M1 Rich Messages (Bot API 10.1) ─────────────────────────────
        // Attempt a single RAW-markdown rich send when ALL conditions hold.
        // On success we push the id and SKIP the HTML/text+chunk path. On a
        // transparent `{ fallback: true }` we fall through to the existing
        // HTML path UNCHANGED — exactly one path ships, so the reply is
        // never lost or duplicated. A `transient` error re-throws from the
        // safe wrapper (caught by the outer try) so we never silently
        // swallow then resend.
        const richLatch = deps.richLatch
        // Preserve single newlines: Telegram's rich (raw-markdown) renderer
        // uses CommonMark, where a lone `\n` is a soft break that collapses
        // to a space and merges list-like prose lines into one wall of
        // text. hardenSoftBreaks() promotes those to CommonMark hard breaks
        // BEFORE the body reaches the safe wrapper's redactor — normalize
        // → redact → send. It touches only plain-prose boundaries; fenced
        // code, inline code, tables and paragraph breaks pass through.
        //
        // Computed BEFORE the eligibility gate: hardening adds bytes (a `\`
        // per hardened break), so the size limit must be measured on the
        // body we actually send, not on the pre-hardened text (review fix —
        // a 32756-byte input hardened past the 32768 cap and burned a doomed
        // API call before the transparent fallback).
        const richBody = hardenSoftBreaks(text)
        // Selective delivery (owner directive 2026-08-29, ported 1:1 from
        // Hermes v0.20.6): rich is NOT a default mode — it auto-enables only
        // when the body carries a construct HTML degrades (table, task list,
        // <details>, block math). Ordinary prose keeps the HTML path so font
        // weight/spacing stay consistent and the text stays easy to copy.
        // `format: 'rich'` is NOT an override. The tool schema already says
        // the explicit value "just forces the same gate", and upstream Hermes
        // requires _needs_rich_rendering() unconditionally — an escape hatch
        // that ships prose through rich would reintroduce exactly the copy /
        // font-weight problem this change removes. (Codex review finding.)
        const contentWantsRich = needsRichRendering(richBody)
        // Client-damage shields: both send the body the legacy way rather
        // than dropping it. details+math crashes Telegram Desktop 6.9.1;
        // CJK renders with overlapping glyph artifacts on Mac/Desktop.
        const clientSafeForRich =
          !hasDetailsMathCrashShape(richBody) && !hasCjkGarbleShape(richBody)
        const richEligible =
          config.richMessages.enabled &&
          args.format !== 'text' &&
          args.format !== 'markdownv2' &&
          contentWantsRich &&
          clientSafeForRich &&
          richLatch !== undefined &&
          !richLatch.sendDisabled &&
          !config.richMessages.perChatOptOut.includes(args.chat_id) &&
          files.length === 0 &&
          contentFitsRichLimits(richBody) &&
          isDmChat(args.chat_id)

        let richSent = false
        if (richEligible) {
          const richOpts: SendRichMessageOpts = {}
          if (replyToId !== undefined) richOpts.reply_to_message_id = replyToId
          const res = await telegramApi.sendRichMessage(args.chat_id, richBody, richOpts)
          if ('message_id' in res) {
            noteSent(res.message_id)
            richSent = true
          }
          // else res.fallback === true → fall through to the HTML path below.
        }

        if (richSent) {
          // Rich shipped the whole body — nothing else to send for text.
          // (Attachments are impossible here: richEligible required
          // files.length === 0.)
        } else if (args.format === 'html' || args.format === 'rich') {
          // HTML path (also the fallback for 'rich'): when rich was skipped
          // (disabled / non-DM / oversize / opted-out / has files) or fell
          // back transparently, render markdown → validated Telegram HTML.
          // Convert markdown → Telegram HTML, then chunk at 4000 chars so we
          // never exceed Telegram's 4096 sendMessage cap. reply_to applies
          // only to the first chunk so a long answer doesn't quote-spam the
          // user's original message N times.
          const rendered = markdownToTelegramHtml(text)
          const chunks = splitMessage(rendered)
          for (let i = 0; i < chunks.length; i++) {
            const chunkOpts: SendMessageOpts = { parse_mode: 'HTML' }
            if (i === 0 && replyToId !== undefined) chunkOpts.reply_to_message_id = replyToId
            const chunk = chunks[i] as string
            try {
              const out = await telegramApi.sendMessage(args.chat_id, chunk, chunkOpts)
              noteSent(out.message_id)
            } catch (err) {
              if (isTelegramHtmlParseError(err)) {
                // Telegram rejected our HTML. Retry the SAME chunk as plain
                // text so the user still sees the answer body — better a
                // missing <b> than a missing reply. Mirror gateway.py:500-510.
                log.warn('telegram HTML parse failed, retrying as plain text', {
                  chunk_index: i,
                  error: err instanceof Error ? err.message : String(err),
                })
                const plainOpts: SendMessageOpts = {}
                if (i === 0 && replyToId !== undefined) plainOpts.reply_to_message_id = replyToId
                // A quote cannot exist without markup: send its text, not tags.
                const plain = chunk.includes('<blockquote') ? htmlChunkToPlain(chunk) : chunk
                const out = await telegramApi.sendMessage(args.chat_id, plain, plainOpts)
                noteSent(out.message_id)
              } else {
                throw err
              }
            }
          }
        } else {
          // text / markdownv2 — also chunk at 4000 chars so a 9000-char reply
          // does not trip Telegram's 4096 sendMessage cap. reply_to threads
          // only the first chunk so a long answer doesn't quote-spam.
          // chunk.ts' tag-balancing is HTML-specific; for text/markdownv2 we
          // still rely on the same paragraph/line/hard-cut preference order
          // (the tag-balance path is a no-op when no <pre>/<code> tags).
          const chunks = splitMessage(text)
          for (let i = 0; i < chunks.length; i++) {
            const chunkOpts: SendMessageOpts = {}
            if (i === 0 && replyToId !== undefined) chunkOpts.reply_to_message_id = replyToId
            if (args.format === 'markdownv2') chunkOpts.parse_mode = 'MarkdownV2'
            const chunk = chunks[i] as string
            const sent = await telegramApi.sendMessage(args.chat_id, chunk, chunkOpts)
            noteSent(sent.message_id)
          }
        }

        // Attachments. We send the canonical (realpath-resolved) path so a
        // symlink or relative path inside the workspace becomes the absolute
        // file ultimately handed to grammY's InputFile.
        for (const canonical of canonicalFiles) {
          const opts: SendDocumentOpts = {}
          if (args.reply_to !== undefined) opts.reply_to_message_id = Number(args.reply_to)
          const out = isPhotoExtension(canonical)
            ? await telegramApi.sendPhoto(args.chat_id, canonical, opts)
            : await telegramApi.sendDocument(args.chat_id, canonical, opts)
          noteSent(out.message_id)
        }

        // Real answer shipped — clear the transient status. complete() is
        // idempotent (no-op when no status is active), so this is safe even
        // when the agent never opened a status.
        try {
          await statusManager.complete(args.chat_id)
        } catch (err) {
          log.warn('status complete after reply failed (ignored)', {
            chat_id: args.chat_id,
            error: err instanceof Error ? err.message : String(err),
          })
        }

        const result =
          sentIds.length === 1
            ? `sent (id: ${sentIds[0]})`
            : `sent ${sentIds.length} parts (ids: ${sentIds.join(', ')})`

        // Observe-only TOV/format check (2026-07-09): compute cheap rule-code
        // metrics on the OUTGOING body and surface them back to the agent as a
        // hint. NEVER blocking, NEVER rewriting prose, and NEVER logging the
        // message text — only rule codes + counts. The one deterministic
        // rewrite (soft-break hardening) already happened above on the rich
        // path; this is purely advisory feedback so the model self-corrects.
        //
        // Guarded (review fix): the message already SHIPPED — a checker throw
        // here would surface as a tool error and could push the agent into a
        // duplicate resend. Any failure degrades to "no findings".
        let hint = ''
        try {
          const formatFindings = analyzeFormat(args.text)
          if (formatFindings.length > 0) {
            log.info('reply format check', {
              chat_id: args.chat_id,
              codes: formatFindings.map((f) => `${f.code}=${f.count}`).join(','),
            })
          }
          hint = formatHint(formatFindings)
        } catch (err) {
          log.debug('reply format check failed (ignored)', {
            error: err instanceof Error ? err.message : String(err),
          })
        }
        // Assemble the tool result: base «sent …» line, plus the ask-guard
        // advisory hint (M3) when a mandate is active and the body self-gated,
        // plus the observe-only format hint. Each is optional and independent.
        const resultParts = [result]
        if (askGuardHint) resultParts.push(askGuardHint)
        if (hint) resultParts.push(hint)
        const resultText = resultParts.join('\n')
        return { content: [{ type: 'text', text: resultText }] }
      }

      case 'react': {
        const parsed = ReactArgsSchema.safeParse(rawArgs)
        if (!parsed.success) return toolError(name, zodErrorMessage(parsed.error))
        const args = parsed.data
        try {
          assertAllowedChat(args.chat_id, config, deps.policy)
        } catch (err) {
          return toolError(name, err instanceof Error ? err.message : String(err))
        }
        await telegramApi.setMessageReaction(args.chat_id, Number(args.message_id), args.emoji)
        return { content: [{ type: 'text', text: 'reacted' }] }
      }

      case 'download_attachment': {
        const parsed = DownloadAttachmentArgsSchema.safeParse(rawArgs)
        if (!parsed.success) return toolError(name, zodErrorMessage(parsed.error))
        const args = parsed.data
        if (args.guest_query_id !== undefined) {
          // Guest Mode path. Authorization = registry membership, NOT the chat
          // allowlist — the foreign chat is one the bot is not a member of, so
          // assertAllowedChat would always (correctly) refuse it. Same pattern
          // as the reply tool's guest branch. hasActiveEntry is non-consuming
          // (a guest turn may fetch several attachments before its one reply)
          // and folds in the swapped-pair guard: a live entry whose origin
          // chat differs from args.chat_id fails the check.
          if (deps.guestQueries === undefined) {
            return toolError(name, 'guest downloads unavailable — guest_mode is not enabled in config')
          }
          if (!deps.guestQueries.hasActiveEntry(args.guest_query_id, args.chat_id)) {
            return toolError(
              name,
              `guest query ${args.guest_query_id} is not an active guest query for chat ${args.chat_id} — pass the guest_query_id and chat_id from the SAME inbound <channel> meta (guest queries expire after 15 minutes)`,
            )
          }
        } else {
          try {
            assertAllowedChat(args.chat_id, config, deps.policy)
          } catch (err) {
            return toolError(name, err instanceof Error ? err.message : String(err))
          }
        }
        const out = await telegramApi.downloadFile(args.file_id, statePaths.inbox)
        return { content: [{ type: 'text', text: out.path }] }
      }

      case 'edit_message': {
        const parsed = EditMessageArgsSchema.safeParse(rawArgs)
        if (!parsed.success) return toolError(name, zodErrorMessage(parsed.error))
        const args = parsed.data
        try {
          assertAllowedChat(args.chat_id, config, deps.policy)
        } catch (err) {
          return toolError(name, err instanceof Error ? err.message : String(err))
        }
        const messageId = Number(args.message_id)
        // The Stop hook takes a delivered edit for the answer of the turn
        // (REPLY_TOOL_NAMES in scripts/fallback-reply-hook.ts); so does this.
        const answered = deps.livePhrase?.answer(args.chat_id)
        // Wave 2: re-render the message richly IN PLACE when its new body
        // carries a construct the legacy edit degrades. Same gate as the
        // reply path — content decides, shields veto — so a progress card
        // that grew a table stops collapsing into bullet lists on every
        // update. `hardenSoftBreaks` runs first for the same CommonMark
        // reason as the send path, and the size gate measures what we send.
        const text = redact(args.text)
        const editRichBody = hardenSoftBreaks(text)
        const editRichEligible =
          config.richMessages.enabled &&
          args.format !== 'text' &&
          args.format !== 'markdownv2' &&
          needsRichRendering(editRichBody) &&
          !hasDetailsMathCrashShape(editRichBody) &&
          !hasCjkGarbleShape(editRichBody) &&
          deps.richLatch !== undefined &&
          !deps.richLatch.sendDisabled &&
          !config.richMessages.perChatOptOut.includes(args.chat_id) &&
          contentFitsRichLimits(editRichBody) &&
          isDmChat(args.chat_id)

        if (editRichEligible) {
          // A transient failure THROWS out of the safe wrapper on purpose:
          // the edit may already have landed, so retrying through the legacy
          // path could fight a successful edit. The outer try turns it into
          // a tool error. Only an explicit { fallback: true } falls through.
          const res = await telegramApi.editRichMessage(args.chat_id, messageId, editRichBody)
          if ('ok' in res) {
            answered?.()
            return { content: [{ type: 'text', text: `edited (id: ${args.message_id})` }] }
          }
        }

        // Legacy path — renders exactly like reply (#149): 'html' / 'rich'
        // convert markdown → Telegram HTML, 'text' / 'markdownv2' ship raw.
        // An edit is ONE message, so there is no chunking. Telegram's cap is on
        // the visible text, not the markup; a source past it is refused loudly
        // instead of truncated.
        const renderHtml = args.format === 'html' || args.format === 'rich'
        const editBody = renderHtml ? markdownToTelegramHtml(text) : text
        const visible = renderHtml ? visibleLength(editBody) : editBody.length
        const tooLong = visible > TELEGRAM_MAX_MESSAGE
        if (tooLong && args.text.length > TELEGRAM_MAX_MESSAGE) {
          return toolError(
            name,
            `edited text renders to ${visible} chars, over Telegram's ${TELEGRAM_MAX_MESSAGE}-char limit for one message — shorten it or send the rest with reply`,
          )
        }
        // The plain form of the same update: the PRE-render text, like the guest
        // path (raw <b> tag soup reads worse than unrendered markdown), bounded
        // to one message.
        const unquoted = stripQuoteMarkers(text)
        const plainBody = boundPlain(unquoted, TELEGRAM_MAX_MESSAGE)
        let sentPlain = tooLong
        const opts: EditOpts = {}
        if (renderHtml) opts.parse_mode = 'HTML'
        else if (args.format === 'markdownv2') opts.parse_mode = 'MarkdownV2'
        if (tooLong) {
          // The source fitted and only rendering or masking outgrew the cap.
          await telegramApi.editMessageText(args.chat_id, messageId, plainBody, {})
        } else {
          try {
            await telegramApi.editMessageText(args.chat_id, messageId, editBody, opts)
          } catch (err) {
            if (!renderHtml || !(isTelegramHtmlParseError(err) || isTelegramTooLongError(err))) throw err
            // Telegram rejected our HTML — retry once as plain text so the
            // update still lands.
            log.warn('telegram rejected the edit, retrying as plain text', {
              error: err instanceof Error ? err.message : String(err),
            })
            await telegramApi.editMessageText(args.chat_id, messageId, plainBody, {})
            sentPlain = true
          }
        }
        answered?.()
        const cut = sentPlain && plainBody.length < unquoted.length
        const note = cut ? `, as plain text cut to ${TELEGRAM_MAX_MESSAGE} chars` : ''
        return { content: [{ type: 'text', text: `edited (id: ${args.message_id}${note})` }] }
      }

      case 'status': {
        const parsed = StatusArgsSchema.safeParse(rawArgs)
        if (!parsed.success) return toolError(name, zodErrorMessage(parsed.error))
        const args = parsed.data
        try {
          assertAllowedChat(args.chat_id, config, deps.policy)
        } catch (err) {
          return toolError(name, err instanceof Error ? err.message : String(err))
        }
        // No active status → silently no-op. The agent may try to set a
        // status before /start has fired (e.g. webhook-driven flow) — we
        // don't want to error out the tool call. Same logic as gateway.py
        // which just no-ops when status_msg_id is None.
        if (args.state === 'stopped' || args.state === 'error') deps.livePhrase?.finish(args.chat_id, args.state)
        const active = statusManager.isActive(args.chat_id)
        if (!active) {
          return { content: [{ type: 'text', text: 'status no-op (no active session)' }] }
        }

        // stopped/error → cancel (edits to terminal label, stops timers).
        if (args.state === 'stopped' || args.state === 'error') {
          const reason = args.reason ?? args.state
          await statusManager.cancel(args.chat_id, reason)
          return { content: [{ type: 'text', text: 'status canceled' }] }
        }

        // tool requires tool_name — surface a clear Zod-style error rather
        // than silently rendering an empty 🔧 tag.
        if (args.state === 'tool' && (args.tool_name === undefined || args.tool_name.length === 0)) {
          return toolError(name, 'state="tool" requires tool_name')
        }

        // Build a fresh handle synthetically — update() validates message_id
        // against the live entry, so we have to read it back from the
        // manager. We expose this by re-invoking start without an active
        // session if the agent passes typing/thinking and there is none.
        // Since we checked isActive above, the entry exists; reach into the
        // manager via a thin helper. Cleaner: add a public update-by-chat
        // method. We do that here:
        const state: StatusState =
          args.state === 'tool'
            ? { kind: 'tool', toolName: args.tool_name! }
            : args.state === 'typing'
              ? { kind: 'typing' }
              : { kind: 'thinking' }
        await statusManager.updateByChatId(args.chat_id, state)
        return { content: [{ type: 'text', text: 'status updated' }] }
      }

      case 'autonomy': {
        const parsed = AutonomyArgsSchema.safeParse(rawArgs)
        if (!parsed.success) return toolError(name, zodErrorMessage(parsed.error))
        const args = parsed.data
        try {
          assertAllowedChat(args.chat_id, config, deps.policy)
        } catch (err) {
          return toolError(name, err instanceof Error ? err.message : String(err))
        }

        const now = Date.now()

        if (args.action === 'status') {
          // Read-only — no serialization needed.
          const state = loadAutonomyState(statePaths, args.chat_id, log)
          return { content: [{ type: 'text', text: renderAutonomyStatus(state, now) }] }
        }

        // Honest refusal when a FRESH writer lock is held by another process
        // (fix-loop-2 #2) — shared by all three mutating actions.
        const writerConflict = (): CallToolResult =>
          toolError(
            name,
            'autonomy registry is write-locked by another live writer process — mutation refused (writer_conflict), retry later',
          )

        // A file from a NEWER schema (version > 1) is read-only — refuse the
        // mutation rather than downgrade + clobber it (PR-1 leftover 4b).
        const versionUnsupported = (): CallToolResult =>
          toolError(
            name,
            'autonomy registry was written by a newer plugin version — it is read-only, mutation refused (version_unsupported); upgrade the plugin',
          )

        if (args.action === 'consume') {
          // lease_id presence is enforced by the schema's superRefine. The
          // mutation routes through updateAutonomyState — the serialized
          // read-modify-write — so two concurrent consumes can never both
          // succeed (fix-loop #1).
          const leaseId = args.lease_id as string
          const upd = await updateAutonomyState(
            statePaths,
            args.chat_id,
            (state) => {
              const r = consumeLease(state, leaseId, now)
              return { state: r.state, result: r.outcome }
            },
            log,
            now,
          )
          if (upd.kind === 'writer_conflict') return writerConflict()
          if (upd.kind === 'version_unsupported') return versionUnsupported()
          switch (upd.result) {
            case 'not_found':
              return toolError(name, `lease not found: ${leaseId}`)
            case 'already_consumed':
              return toolError(name, `lease already consumed: ${leaseId}`)
            case 'revoked':
              // Terminal revoked state (fix-loop-2 #4): withdrawn authority
              // can never be consumed.
              return toolError(name, `lease revoked: ${leaseId} — the mandate's authority was withdrawn, it cannot be consumed`)
            case 'expired':
              // Honest refusal (fix-loop #8): the mandate's window has
              // passed — do not report success on a dead mandate.
              return toolError(name, `lease expired: ${leaseId} — the mandate window has passed, it cannot be consumed`)
            case 'ok':
              return { content: [{ type: 'text', text: `lease consumed: ${leaseId}` }] }
          }
        }

        if (args.action === 'revoke') {
          // Self-revoke (fix-loop-2 #4): the agent may WITHDRAW its own
          // authority (revokedBy='agent') — shrinking is safe; granting is not.
          const leaseId = args.lease_id as string
          const upd = await updateAutonomyState(
            statePaths,
            args.chat_id,
            (state) => {
              const r = revokeLease(state, leaseId, now, 'agent', args.reason)
              return { state: r.state, result: r.outcome }
            },
            log,
            now,
          )
          if (upd.kind === 'writer_conflict') return writerConflict()
          if (upd.kind === 'version_unsupported') return versionUnsupported()
          switch (upd.result) {
            case 'not_found':
              return toolError(name, `lease not found: ${leaseId}`)
            case 'already_consumed':
              return toolError(name, `lease already consumed: ${leaseId} — a used mandate cannot be revoked`)
            case 'already_revoked':
              return toolError(name, `lease already revoked: ${leaseId}`)
            case 'expired':
              return toolError(name, `lease expired: ${leaseId} — an expired mandate has no authority left, nothing to revoke`)
            case 'ok':
              return { content: [{ type: 'text', text: `lease revoked: ${leaseId}` }] }
          }
        }

        // action === 'resolve_question' (question_id + resolution enforced by schema).
        const questionId = args.question_id as string
        const resolution = args.resolution as 'answered' | 'bypassed'
        const upd: UpdateResult<ReturnType<typeof resolveQuestion>['outcome']> = await updateAutonomyState(
          statePaths,
          args.chat_id,
          (state) => {
            const r = resolveQuestion(state, questionId, resolution, now)
            return { state: r.state, result: r.outcome }
          },
          log,
          now,
        )
        if (upd.kind === 'writer_conflict') return writerConflict()
        if (upd.kind === 'version_unsupported') return versionUnsupported()
        switch (upd.result) {
          case 'not_found':
            return toolError(name, `question not found: ${questionId}`)
          case 'sticky_forbidden':
            // Store-enforced invariant (fix-loop #2): security questions can
            // never be bypassed — only an owner answer resolves them.
            return toolError(name, `question ${questionId} is sticky (security) — bypass is forbidden, it requires the owner's answer`)
          case 'already_resolved':
            return toolError(name, `question already resolved: ${questionId}`)
          case 'ok':
            return { content: [{ type: 'text', text: `question ${questionId} resolved: ${resolution}` }] }
        }
      }

      case 'send_widget': {
        const parsed = SendWidgetArgsSchema.safeParse(rawArgs)
        if (!parsed.success) return toolError(name, zodErrorMessage(parsed.error))
        const args = parsed.data
        try {
          assertAllowedChat(args.chat_id, config, deps.policy)
        } catch (err) {
          return toolError(name, err instanceof Error ? err.message : String(err))
        }
        const refusal = checkWidgetChat(args.chat_id) ?? checkWidgetPayload(args)
        if (refusal !== undefined) return toolError(name, refusal)

        const params: SendWidgetParams = { html: args.html, caption: args.caption }
        if (args.chat_data !== undefined) params.chat_data = args.chat_data
        if (args.width !== undefined) params.width = args.width
        if (args.height !== undefined) params.height = args.height
        // ONE attempt. A Bot API error (unknown method, bad widget, ...) goes
        // back to the agent as-is minus secrets; the agent decides what next.
        const answered = deps.livePhrase?.answer(args.chat_id)
        try {
          const sent = await telegramApi.sendWidget(args.chat_id, params)
          answered?.()
          return { content: [{ type: 'text', text: `widget sent (id: ${sent.message_id})` }] }
        } catch (err) {
          return toolError(name, redactSecrets(err instanceof Error ? err.message : String(err)))
        }
      }

      case 'edit_widget_data': {
        const parsed = EditWidgetDataArgsSchema.safeParse(rawArgs)
        if (!parsed.success) return toolError(name, zodErrorMessage(parsed.error))
        const args = parsed.data
        try {
          assertAllowedChat(args.chat_id, config, deps.policy)
        } catch (err) {
          return toolError(name, err instanceof Error ? err.message : String(err))
        }
        const refusal = checkWidgetChat(args.chat_id) ?? checkWidgetPayload({ chat_data: args.chat_data })
        if (refusal !== undefined) return toolError(name, refusal)
        try {
          await telegramApi.editWidgetData(args.chat_id, Number(args.message_id), args.chat_data)
          return { content: [{ type: 'text', text: `widget data updated (id: ${args.message_id})` }] }
        } catch (err) {
          return toolError(name, redactSecrets(err instanceof Error ? err.message : String(err)))
        }
      }

      case 'send_component': {
        const parsed = SendComponentArgsSchema.safeParse(rawArgs)
        if (!parsed.success) return toolError(name, zodErrorMessage(parsed.error))
        const args = parsed.data
        try {
          assertAllowedChat(args.chat_id, config, deps.policy)
        } catch (err) {
          return toolError(name, err instanceof Error ? err.message : String(err))
        }
        const delivery: ComponentDelivery = { chatId: args.chat_id, component: args.component, data: args.data }
        if (args.caption !== undefined) delivery.caption = args.caption
        if (args.reply_to !== undefined) delivery.replyTo = Number(args.reply_to)
        const answered = deps.livePhrase?.answer(args.chat_id)
        const out = await deliverComponent(deps, delivery)
        switch (out.kind) {
          case 'widget':
          case 'picture':
          case 'text':
            answered?.()
            deps.componentMessages?.record(args.chat_id, out.messageId, out.kind)
            return { content: [{ type: 'text', text: shownResult(args.component, out) }] }
          case 'unknown':
            return { content: [{ type: 'text', text: unknownDeliveryResult(args.component, out.reason) }] }
          case 'failed':
            return toolError(name, out.reason)
        }
      }

      case 'update_component': {
        const parsed = UpdateComponentArgsSchema.safeParse(rawArgs)
        if (!parsed.success) return toolError(name, zodErrorMessage(parsed.error))
        const args = parsed.data
        try {
          assertAllowedChat(args.chat_id, config, deps.policy)
        } catch (err) {
          return toolError(name, err instanceof Error ? err.message : String(err))
        }
        const oldId = Number(args.message_id)
        // Only a message this process sent as a component may be replaced
        // (and so deleted); anything else is refused before any send.
        const shownAs = deps.componentMessages?.shownAs(args.chat_id, oldId)
        if (shownAs === undefined) {
          return toolError(
            name,
            `message ${args.message_id} is not a component sent with send_component / update_component in chat ${args.chat_id} ` +
              `(the record lives only while the channel runs) — nothing was sent or deleted; send a new component with send_component instead`,
          )
        }
        const delivery: ComponentDelivery = { chatId: args.chat_id, component: args.component, data: args.data }
        if (args.caption !== undefined) delivery.caption = args.caption
        const answered = deps.livePhrase?.answer(args.chat_id)
        // A picture is replaced in place; where that is refused, a new message
        // follows, as for a widget (its code cannot change after sending).
        if (shownAs === 'picture') {
          const edit = await replacePicture(deps, delivery, oldId)
          if (edit.kind === 'replaced') {
            answered?.()
            return {
              content: [
                {
                  type: 'text',
                  text: `component ${args.component} updated: the picture was replaced in the same message (id: ${oldId}), nothing to resend`,
                },
              ],
            }
          }
          if (edit.kind === 'unknown') {
            return {
              content: [
                {
                  type: 'text',
                  text:
                    `component ${args.component}: it is unknown whether the picture ${oldId} already shows the new data (${edit.reason}). ` +
                    `Calling update_component again with the same id is safe: it edits that one message.`,
                },
              ],
            }
          }
        }
        const out = await deliverComponent(deps, delivery)
        switch (out.kind) {
          case 'widget':
          case 'picture': {
            answered?.()
            deps.componentMessages?.record(args.chat_id, out.messageId, out.kind)
            const sent = `updated with a new message: ${shownResult(args.component, out)}`
            try {
              await telegramApi.deleteMessage(args.chat_id, oldId)
              deps.componentMessages?.forget(args.chat_id, oldId)
              return { content: [{ type: 'text', text: `${sent} Old message ${args.message_id} deleted.` }] }
            } catch (err) {
              return {
                content: [
                  {
                    type: 'text',
                    text: `${sent} Old message ${args.message_id}: deletion unconfirmed (${errorText(err)}) — use the new id ${out.messageId} from now on.`,
                  },
                ],
              }
            }
          }
          case 'text':
            answered?.()
            deps.componentMessages?.record(args.chat_id, out.messageId, 'text')
            return {
              content: [
                {
                  type: 'text',
                  text: `${shownResult(args.component, out)} The old message ${args.message_id} was kept and still shows the previous data.`,
                },
              ],
            }
          case 'unknown':
            return {
              content: [
                {
                  type: 'text',
                  text: `${unknownDeliveryResult(args.component, out.reason)} The old message ${args.message_id} was kept (not deleted).`,
                },
              ],
            }
          case 'failed':
            return toolError(name, `${out.reason}; the old message ${args.message_id} was kept`)
        }
      }

      case 'component_schema': {
        const parsed = ComponentSchemaArgsSchema.safeParse(rawArgs)
        if (!parsed.success) return toolError(name, zodErrorMessage(parsed.error))
        return { content: [{ type: 'text', text: JSON.stringify(componentSchema(parsed.data.component)) }] }
      }

      default:
        return {
          content: [{ type: 'text', text: `unknown tool: ${name}` }],
          isError: true,
        }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    log.error('tool call failed', { tool: name, error: msg })
    return toolError(name, msg)
  }
}
