// Permission-gate Telegram UX — renders the Allow/Deny card for one pending
// confirm and dispatches the warchief's tap back into the relay.
//
// Callback data uses the `pgate:` prefix (NOT `perm:`, which the headless MCP
// permission relay in channel/permissions.ts owns) so the two flows never
// collide in the shared bot.on('callback_query:data') dispatcher.
//
//   pgate:allow:<requestId>
//   pgate:deny:<requestId>
//
// Auth: only an allowed user id (permission_gate.allowed_user_ids, inheriting
// permission_relay) may resolve a request, and only from the chat the card was
// sent to. A tap from anyone else or from another chat is rejected with an
// answerCallbackQuery toast and changes nothing — fail-closed.

import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import type { AppConfig } from '../config.js'
import type { Logger } from '../log.js'
import type { TelegramApi, InlineKeyboardLike } from '../channel/tools.js'
import type { PendingPermissionGate, PermissionGateRelay } from '../channel/permission-gate-relay.js'
import { resolvePermissionGateAllowedUserIds } from '../config.js'
import { isShortId } from '../channel/short-id.js'
import { redactSecrets } from '../safety/redact.js'

const CALLBACK_RE = /^pgate:(allow|deny):([a-km-z]{5})$/

export interface PgateCallbackPayload {
  behavior: 'allow' | 'deny'
  requestId: string
}

export function parsePgateCallback(data: string): PgateCallbackPayload | null {
  const m = CALLBACK_RE.exec(data)
  if (!m) return null
  return { behavior: m[1] as 'allow' | 'deny', requestId: m[2]! }
}

// Structural subset of grammY's callback_query Context the handler needs.
// messageId is the id of the message the tapped keyboard is attached to
// (ctx.callbackQuery.message.message_id) — used to bind a tap to the exact
// pending request so a stale keyboard can't resolve a later, id-reusing one.
// chatId is that message's chat (ctx.callbackQuery.message.chat.id) — the tap
// must come from the chat the card was sent to.
export interface PgateCallbackContext {
  callbackQuery: { data: string; messageId?: number; chatId?: number }
  from: { id: number }
  answerCallbackQuery(arg?: { text?: string }): Promise<void>
}

// What the card needs from a request (pending or already settled).
export type PermissionGateCardSource = Pick<
  PendingPermissionGate,
  'toolName' | 'reason' | 'preview' | 'description' | 'fullText' | 'source'
>

export interface PermissionGateCard {
  // HTML body of the Telegram message.
  html: string
  // The whole redacted command / path.
  fullText: string
  // True when the card shows only the beginning of fullText.
  cut: boolean
}

export interface PermissionGateUi {
  // Send the Allow/Deny card for a freshly-submitted request. Throws when the
  // card (or the file with the full text of a cut command) cannot be delivered.
  sendPrompt(requestId: string): Promise<void>
  // Dispatch a `pgate:*` callback. Returns true if it consumed the event.
  handlePgateCallback(ctx: PgateCallbackContext): Promise<boolean>
  // Strip the keyboard + mark a card as closed (relay timeout, hook gone) so a
  // stale Allow button can't resolve a future request that reuses the id.
  // With `request` the card keeps its content above the note.
  clearKeyboard(chatId: string, messageId: number, note: string, request?: PermissionGateCardSource): Promise<void>
}

export interface PermissionGateUiDeps {
  config: AppConfig
  log: Logger
  telegramApi: TelegramApi
  relay: PermissionGateRelay
}

// How much of the command / path the card itself shows. Anything longer is
// cut in the card and attached in full as a text file: the owner must be able
// to read everything they approve.
const MAX_PREVIEW = 2500
const MAX_DESCRIPTION = 300
const MAX_REASON = 500

const DEFAULT_PERMISSION_REQUEST_REASON =
  'Claude Code сам запросил подтверждение (встроенная проверка безопасности)'

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function buildKeyboard(requestId: string): InlineKeyboardLike {
  return {
    inline_keyboard: [
      [
        { text: '✅ Allow', callback_data: `pgate:allow:${requestId}` },
        { text: '❌ Deny', callback_data: `pgate:deny:${requestId}` },
      ],
    ],
  }
}

// Cut on a code-unit boundary without leaving half of a surrogate pair.
function clip(s: string, max: number): string {
  if (s.length <= max) return s
  let cut = s.slice(0, max)
  const last = cut.charCodeAt(cut.length - 1)
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1)
  return cut
}

// Non-breaking space as the thousands separator, as numbers are written in Russian.
function formatCount(n: number): string {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, '\u00a0')
}

function toolPhrase(toolName: string): string {
  switch (toolName) {
    case 'Bash':
      return 'Выполнить команду'
    case 'Write':
      return 'Записать файл'
    case 'Edit':
    case 'MultiEdit':
      return 'Изменить файл'
    case 'NotebookEdit':
      return 'Изменить ноутбук'
    case 'Read':
      return 'Прочитать файл'
    default:
      return 'Вызвать инструмент'
  }
}

// Build the card: what the agent wants in plain words, the exact command or
// path in a code block, then the reason. Everything is redacted HERE, before
// it reaches any send call: the attached file does not go through the text
// redaction of the safe Telegram wrapper.
export function buildPermissionGateCard(req: PermissionGateCardSource): PermissionGateCard {
  const rawFull = req.fullText ?? req.preview
  const fullText = redactSecrets(rawFull)
  const shown = clip(fullText, MAX_PREVIEW)
  const cut = shown.length < fullText.length
  const description = clip(redactSecrets((req.description ?? '').trim()), MAX_DESCRIPTION)
  const reasonRaw = req.reason.trim().length > 0
    ? req.reason.trim()
    : req.source === 'permission_request'
      ? DEFAULT_PERMISSION_REQUEST_REASON
      : ''
  const reason = clip(redactSecrets(reasonRaw), MAX_REASON)

  const lines = [
    `🔐 <b>Запрос подтверждения</b>`,
    ``,
    escapeHtml(description.length > 0 ? description : toolPhrase(req.toolName)),
    ``,
    `Инструмент: <code>${escapeHtml(req.toolName)}</code>`,
  ]
  if (shown.length > 0) {
    lines.push(`<pre>${escapeHtml(shown)}</pre>`)
  }
  if (cut) {
    const what = req.toolName === 'Bash' ? 'Команда показана' : 'Текст показан'
    lines.push(
      `<i>${what} не полностью: первые ${formatCount(shown.length)} из ${formatCount(fullText.length)} символов. ` +
        `Полный текст – в файле выше.</i>`,
    )
  }
  // redactSecrets also strips NUL bytes; that alone is not a hidden secret.
  if (fullText !== rawFull.replace(/\u0000/g, '')) {
    lines.push(`<i>Часть текста скрыта: она похожа на секрет.</i>`)
  }
  if (reason.length > 0) {
    lines.push(`Причина: ${escapeHtml(reason)}`)
  }
  return { html: lines.join('\n'), fullText, cut }
}

export function createPermissionGateUi(deps: PermissionGateUiDeps): PermissionGateUi {
  const { config, log, telegramApi, relay } = deps

  // Ship the whole redacted text as a .txt document; returns its message id.
  async function sendFullText(chatId: string, requestId: string, fullText: string): Promise<number> {
    const dir = mkdtempSync(join(tmpdir(), 'dashi-pgate-'))
    try {
      const file = join(dir, `command-${requestId}.txt`)
      writeFileSync(file, fullText, { mode: 0o600 })
      const sent = await telegramApi.sendDocument(chatId, file, {
        caption: 'Полный текст к запросу подтверждения ниже',
      })
      return sent.message_id
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  async function sendPrompt(requestId: string): Promise<void> {
    const req = relay.getPending(requestId)
    if (!req) {
      log.debug('permission_gate sendPrompt: no pending request', { request_id: requestId })
      return
    }
    if (!req.chatId) {
      log.warn('permission_gate sendPrompt: missing chatId', { request_id: requestId })
      return
    }
    // Idempotency: if a keyboard was already sent (hook-wrapper replay routed a
    // second submit to the same live request) don't send a duplicate card.
    if (req.telegramMessageId !== undefined) {
      log.debug('permission_gate sendPrompt: keyboard already sent', { request_id: requestId })
      return
    }
    // The card is redacted in buildPermissionGateCard; the safe-telegram-api
    // wrapper around telegramApi redacts the message text once more on the wire.
    const card = buildPermissionGateCard(req)
    // A cut command goes out in full as a file FIRST. If the file cannot be
    // delivered this throws before any button exists and the route denies:
    // nobody is asked to approve what they cannot read.
    let fileMessageId: number | undefined
    if (card.cut) {
      fileMessageId = await sendFullText(req.chatId, requestId, card.fullText)
    }
    const sent = await telegramApi.sendMessage(req.chatId, card.html, {
      parse_mode: 'HTML',
      reply_markup: buildKeyboard(requestId),
      ...(fileMessageId !== undefined ? { reply_to_message_id: fileMessageId } : {}),
    })
    relay.setTelegramMessageId(requestId, sent.message_id)
  }

  async function handlePgateCallback(ctx: PgateCallbackContext): Promise<boolean> {
    const parsed = parsePgateCallback(ctx.callbackQuery.data)
    if (!parsed) return false
    if (!isShortId(parsed.requestId)) {
      await ctx.answerCallbackQuery().catch(() => {})
      return true
    }

    // Authorize the tapper.
    const allowed = resolvePermissionGateAllowedUserIds(config)
    if (!allowed.includes(ctx.from.id)) {
      log.warn('permission_gate unauthorized tap', { request_id: parsed.requestId, user_id: ctx.from.id })
      await ctx.answerCallbackQuery({ text: 'Не авторизован' }).catch(() => {})
      return true
    }

    const pendingBefore = relay.getPending(parsed.requestId)

    // Chat binding: the card goes to the owner's private chat only, so a press
    // must come from that same chat. A press whose chat is unknown or
    // different is rejected, never falls through.
    if (pendingBefore && String(ctx.callbackQuery.chatId) !== pendingBefore.chatId) {
      log.warn('permission_gate tap from another chat', { request_id: parsed.requestId, user_id: ctx.from.id })
      await ctx.answerCallbackQuery({ text: 'Не авторизован' }).catch(() => {})
      return true
    }

    // Message-id binding (Codex high + round-2): once a request has a keyboard
    // message id, a tap MUST carry the SAME message id. A 5-char short id can
    // be reused after its 60s tombstone expires; a stale Allow button left on
    // an old card must not resolve a later id-reusing request. We REQUIRE the
    // id (Telegram always sends message.message_id on inline-keyboard taps) —
    // a tap with a missing or mismatched id is rejected, never falls through.
    if (pendingBefore && pendingBefore.telegramMessageId !== undefined) {
      if (ctx.callbackQuery.messageId !== pendingBefore.telegramMessageId) {
        log.warn('permission_gate tap message-id mismatch/absent (stale keyboard)', { request_id: parsed.requestId })
        await ctx.answerCallbackQuery({ text: 'Запрос уже закрыт' }).catch(() => {})
        return true
      }
    }

    const status = relay.answer(parsed.requestId, parsed.behavior)

    if (status === 'idempotent') {
      await ctx.answerCallbackQuery({ text: 'Запрос уже закрыт' }).catch(() => {})
      return true
    }

    // Edit the card to reflect the decision and strip the keyboard so the
    // buttons can't be tapped again.
    if (pendingBefore?.chatId && pendingBefore.telegramMessageId !== undefined) {
      const verdict = parsed.behavior === 'allow' ? '✅ Разрешено' : '❌ Запрещено'
      const body = `${buildPermissionGateCard(pendingBefore).html}\n\n<b>${verdict}</b>`
      await telegramApi
        .editMessageText(pendingBefore.chatId, pendingBefore.telegramMessageId, body, {
          parse_mode: 'HTML',
          reply_markup: { inline_keyboard: [] },
        })
        .catch((err) => {
          log.warn('permission_gate edit after decision failed', {
            request_id: parsed.requestId,
            error: err instanceof Error ? err.message : String(err),
          })
        })
    }

    await ctx.answerCallbackQuery({ text: parsed.behavior === 'allow' ? 'Разрешено' : 'Запрещено' }).catch(() => {})
    log.info('permission_gate resolved by tap', { request_id: parsed.requestId, behavior: parsed.behavior, user_id: ctx.from.id })
    return true
  }

  async function clearKeyboard(
    chatId: string,
    messageId: number,
    note: string,
    request?: PermissionGateCardSource,
  ): Promise<void> {
    // With the request at hand the card keeps its content, so the owner can
    // still see WHAT expired or was closed.
    const head = request !== undefined ? buildPermissionGateCard(request).html : `🔐 <b>Запрос подтверждения</b>`
    await telegramApi
      .editMessageText(chatId, messageId, `${head}\n\n<b>${escapeHtml(note)}</b>`, {
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: [] },
      })
      .catch((err) => {
        log.warn('permission_gate clearKeyboard failed', { error: err instanceof Error ? err.message : String(err) })
      })
  }

  return { sendPrompt, handlePgateCallback, clearKeyboard }
}
