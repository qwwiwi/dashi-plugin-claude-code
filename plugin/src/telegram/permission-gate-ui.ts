// Permission-gate Telegram UX — renders the Allow/Deny card for one pending
// confirm and dispatches the owner's tap back into the relay.
//
// The look (approved by the owner): bold «Нужно твоё разрешение», one plain
// sentence of what will happen, the exact command in a code block, how long
// we wait, and one row of two buttons, «Разрешить» (green) and «Отклонить»
// (red). The lines a decision rests on (folder, arguments, what is hidden or
// cut, the agent's own words, the reason) stay between the sentence and the
// wait line.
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
import type { PendingPermissionGate, PermissionGateRelay, PermissionGateStatus } from '../channel/permission-gate-relay.js'
import { resolvePermissionGateAllowedUserIds, resolveSilenceAllowMs } from '../config.js'
import { isShortId } from '../channel/short-id.js'
import { programSpans } from '../safety/program-words.js'
import { auditSummary } from '../safety/audit-summary.js'
import { maskSecrets, redactSecrets, type MaskedText } from '../safety/redact.js'
import { classifyEditError } from '../safety/telegram-edit-classifier.js'
import { waitText } from '../dialogs/ui.js'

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
  // Take the buttons off the pressed message, its text stays.
  removeKeyboard?(): Promise<void>
}

// What the card needs from a request (pending or already settled).
export type PermissionGateCardSource = Pick<
  PendingPermissionGate,
  'toolName' | 'reason' | 'preview' | 'description' | 'fullText' | 'source' | 'cwd' | 'flags' | 'silenceAllowMs'
>

export interface PermissionGateCard {
  // HTML body of the Telegram message.
  html: string
  // The whole redacted text for the attached file.
  fullText: string
  // True when the card shows only a part of fullText.
  cut: boolean
  // True when too much is hidden to judge the call: nothing may be offered
  // for approval.
  unreviewable: boolean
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
  // Exact values to hide, the same list the safe Telegram wrapper has.
  secrets: ReadonlyArray<string>
  /** Test seam for the pause before a closing edit is repeated. */
  pause?: (ms: number) => Promise<void>
}

// Between two attempts to say how a card ended, unless Telegram names a longer one.
const CLOSE_RETRY_PAUSE_MS = 5_000
const MAX_TIMER_MS = 2 ** 31 - 1

function pauseFor(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, Math.min(ms, MAX_TIMER_MS)).unref()
  })
}

// How much of the command / path the card itself shows. Anything longer is
// cut in the card and attached in full as a text file: the owner must be able
// to read everything they approve.
const MAX_PREVIEW = 2500
const MAX_DESCRIPTION = 300
const MAX_REASON = 500
const MAX_CWD = 200
// One Telegram message holds 4096 characters after the markup is parsed.
const MAX_CARD = 4096
// Room for the notes under the command and the closing line of a decided card.
const NOTES_RESERVE = 450

const UNREVIEWABLE_REASON =
  'the program name or more than half of the call looks like a secret and is hidden, so the owner cannot review it. ' +
  'Keep the secret out of the call (read it from a file or an environment variable) and ask again'

const TITLE = `<b>Нужно твоё разрешение</b>`

// waitText rounds to whole minutes; before an automatic permission the owner is
// told the exact time.
function exactWait(ms: number): string {
  const s = Math.floor(ms / 1000)
  if (s < 60 || s % 60 === 0) return waitText(s * 1000)
  return `${waitText(Math.floor(s / 60) * 60_000)} ${waitText((s % 60) * 1000)}`
}

/** Closing note of a card that nobody answered and the owner's setting allowed. */
export function silenceAllowedNote(waitMs: number): string {
  return `Разрешено автоматически: ответа не было ${exactWait(waitMs)}`
}

// What became of a card, for a press that comes after the decision.
const DECISION_TOAST: Partial<Record<PermissionGateStatus, string>> = {
  allow: 'разрешено',
  silence_allow: 'разрешено автоматически, ответа не было',
  deny: 'отклонено',
  timeout: 'отклонено, ответа не было',
  cancelled: 'отменён',
}

// How long the card waits and what happens then, as the last line of an open card.
function waitLine(req: Pick<PendingPermissionGate, 'createdAt' | 'expiresAt' | 'silenceAllowMs'>): string {
  if (req.silenceAllowMs !== undefined) {
    return `Не ответишь за ${exactWait(req.silenceAllowMs)} – разрешу сам.`
  }
  return `Без ответа ${waitText(Math.max(1000, req.expiresAt - req.createdAt))} – не выполняю.`
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function buildKeyboard(requestId: string): InlineKeyboardLike {
  return {
    inline_keyboard: [
      [
        { text: 'Разрешить', callback_data: `pgate:allow:${requestId}`, style: 'success' },
        { text: 'Отклонить', callback_data: `pgate:deny:${requestId}`, style: 'danger' },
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

// What will happen, in plain words. Null for a tool with no phrase of its
// own: the card then names the tool.
function toolPhrase(toolName: string): string | null {
  switch (toolName) {
    case 'Bash':
      return 'выполнить команду'
    case 'Write':
      return 'записать файл'
    case 'Edit':
    case 'MultiEdit':
      return 'изменить файл'
    case 'NotebookEdit':
      return 'изменить ноутбук'
    case 'Read':
      return 'прочитать файл'
    default:
      return null
  }
}

// Characters a reader cannot see or that reorder the text around them: control,
// format (bidi, zero-width), line/paragraph separators, other invisible ones,
// lone surrogates. Newline and tab stay as they are in a multi-line text.
const INVISIBLE_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Default_Ignorable_Code_Point}]/gu

function showInvisible(s: string, multiline = false): string {
  return s.replace(INVISIBLE_RE, (ch) =>
    multiline && (ch === '\n' || ch === '\t')
      ? ch
      : `[U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}]`,
  )
}

// A tool or argument name. The redaction on the wire masks any run of 24+
// letters, digits and underscores, which would garble names such as
// dangerouslyDisableSandbox; one character written as an entity breaks the run
// and reads the same in Telegram.
function identifierHtml(name: string, secrets: ReadonlyArray<string>): string {
  const safe = showInvisible(maskSecrets(name.replace(/\u0000/g, ''), secrets, { identifier: true }).text)
  return escapeHtml(safe).replace(
    /[A-Za-z0-9_]{20}(?=[A-Za-z0-9_])/g,
    (run) => `${run.slice(0, 19)}&#${run.charCodeAt(19)};`,
  )
}

// True when so much is hidden that nobody can judge the call: the name of a
// program, or more than half of the text.
function hidesTooMuch(toolName: string, text: string, hidden: MaskedText['hidden']): boolean {
  const total = hidden.reduce((n, h) => n + h.end - h.start, 0)
  if (total * 2 > text.trim().length) return true
  return (
    toolName === 'Bash' &&
    hidden.length > 0 &&
    programSpans(text).some((p) => hidden.some((h) => h.start < p.end && p.start < h.end))
  )
}

// Build the card: what the agent says it wants, the tool, where it runs, the
// exact command or arguments in a code block, then the reason. Everything is
// redacted HERE, before it reaches any send call, with the same configured
// secrets the safe Telegram wrapper uses: the attached file does not go
// through the text redaction of that wrapper.
//
// User text never touches a closing tag (a newline or a space sits between):
// the redaction on the wire takes a secret path up to the next blank and would
// swallow the tag.
export function buildPermissionGateCard(
  req: PermissionGateCardSource,
  secrets: ReadonlyArray<string>,
): PermissionGateCard {
  let hidden = false
  const mask = (raw: string): MaskedText => {
    const m = maskSecrets(raw, secrets)
    if (m.hidden.length > 0) hidden = true
    return m
  }
  // NUL is spelled out first: maskSecrets uses it for its own marks.
  const raw = (req.fullText ?? req.preview).replace(/\u0000/g, '[U+0000]')
  const maskedText = mask(raw)
  const text = showInvisible(maskedText.text, true)
  const cwd = showInvisible(mask((req.cwd ?? '').replace(/\u0000/g, '[U+0000]')).text)
  const cwdShown = clip(cwd, MAX_CWD)
  const cwdCut = cwdShown.length < cwd.length
  const flags = (req.flags ?? []).map(
    (f) => `${identifierHtml(f.name, secrets)}=${escapeHtml(showInvisible(mask(f.value.replace(/\u0000/g, '[U+0000]')).text))}`,
  )

  const oneLine = (s: string, max: number): string => {
    const line = showInvisible(maskSecrets(s.replace(/\u0000/g, '').trim().replace(/\s+/g, ' '), secrets).text)
    return line.length > max ? `${clip(line, max - 1)}…` : line
  }
  const description = oneLine(req.description ?? '', MAX_DESCRIPTION)
  const reason = oneLine(req.reason, MAX_REASON)

  const phrase = toolPhrase(req.toolName)
  const lines = [
    TITLE,
    phrase !== null
      ? `Агент хочет ${phrase}.`
      : `Агент хочет вызвать инструмент <code>${identifierHtml(req.toolName, secrets)}</code>.`,
  ]
  if (description.length > 0) lines.push(`Со слов агента: ${escapeHtml(description)}`)
  if (cwdShown.length > 0) lines.push(`Папка: <code>${escapeHtml(cwdShown)} </code>`)
  if (flags.length > 0) lines.push(`Параметры: <code>${flags.join(', ')} </code>`)

  // The other lines first, the command gets what is left of one message.
  const others = lines.join('\n').replace(/<[^>]+>/g, '').replace(/&[^;\s]+;/g, '_').length + reason.length
  const shown = clip(text, Math.min(MAX_PREVIEW, MAX_CARD - NOTES_RESERVE - others))
  const textCut = shown.length < text.length
  if (shown.length > 0) {
    lines.push(`<pre>${escapeHtml(shown)}\n</pre>`)
  }
  if (textCut) {
    const what = req.toolName === 'Bash' ? 'Команда показана' : 'Текст показан'
    lines.push(
      `<i>${what} не полностью: первые ${formatCount(shown.length)} из ${formatCount(text.length)} символов. ` +
        `Полный текст – в файле выше.</i>`,
    )
  }
  if (cwdCut) lines.push(`<i>Путь к папке показан не полностью, целиком – в файле выше.</i>`)
  if (hidden) {
    lines.push(`<i>Часть текста скрыта: она похожа на секрет.</i>`)
  }
  if (reason.length > 0) {
    lines.push(`Причина: ${escapeHtml(reason)}`)
  }
  return {
    html: lines.join('\n'),
    fullText: cwdCut ? `Папка: ${cwd}\n\n${text}` : text,
    cut: textCut || cwdCut,
    unreviewable: hidesTooMuch(req.toolName, raw, maskedText.hidden),
  }
}

// grammY's callback context as the handler needs it. Kept next to the handler,
// apart from server.ts, so a test can feed it a real update.
export function pgateContextOf(ctx: {
  callbackQuery: {
    data: string
    message?: { message_id: number; chat: { id: number } } | undefined
  }
  from: { id: number }
  answerCallbackQuery(arg?: { text?: string }): Promise<unknown>
  editMessageReplyMarkup(): Promise<unknown>
}): PgateCallbackContext {
  const message = ctx.callbackQuery.message
  return {
    callbackQuery: {
      data: ctx.callbackQuery.data,
      ...(message !== undefined ? { messageId: message.message_id, chatId: message.chat.id } : {}),
    },
    from: { id: ctx.from.id },
    answerCallbackQuery: async (arg) => { await ctx.answerCallbackQuery(arg) },
    removeKeyboard: async () => { await ctx.editMessageReplyMarkup() },
  }
}

export function createPermissionGateUi(deps: PermissionGateUiDeps): PermissionGateUi {
  const { config, log, telegramApi, relay, secrets } = deps
  const pause = deps.pause ?? pauseFor
  const silenceMayAllow = resolveSilenceAllowMs(config) !== undefined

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
    const card = buildPermissionGateCard(req, secrets)
    if (card.unreviewable) {
      log.info('permission_gate call hides too much to be reviewed, denied', { request_id: requestId })
      relay.expire(requestId, UNREVIEWABLE_REASON)
      return
    }
    // A cut command goes out in full as a file FIRST. If the file cannot be
    // delivered this throws before any button exists and the route denies:
    // nobody is asked to approve what they cannot read.
    let fileMessageId: number | undefined
    if (card.cut) {
      fileMessageId = await sendFullText(req.chatId, requestId, card.fullText)
      // Expired or withdrawn while the file was on its way: nothing to ask.
      if (!relay.isPending(requestId)) return
    }
    const promisedSilence = req.silenceAllowMs !== undefined
    const sent = await telegramApi.sendMessage(req.chatId, `${card.html}\n${waitLine(req)}`, {
      parse_mode: 'HTML',
      reply_markup: buildKeyboard(requestId),
      ...(fileMessageId !== undefined ? { reply_to_message_id: fileMessageId } : {}),
    })
    if (!relay.isPending(requestId)) {
      // Closed while the card was on its way. The route saw no message id, so
      // the buttons are taken off here.
      await clearKeyboard(req.chatId, sent.message_id, 'Закрыт: запрос закрылся раньше, чем пришло это сообщение', req)
      return
    }
    relay.setTelegramMessageId(requestId, sent.message_id)
    if (promisedSilence && req.silenceAllowMs === undefined) {
      // Delivered too late for the full time: silence will refuse after all, so
      // the card must not promise the opposite. Not awaited: a slow edit must not
      // hold back the answer to a press.
      void telegramApi
        .editMessageText(req.chatId, sent.message_id, `${card.html}\n${waitLine(req)}`, {
          parse_mode: 'HTML',
          reply_markup: buildKeyboard(requestId),
        })
        .catch((err) => {
          log.warn('permission_gate wait line correction failed', {
            request_id: requestId,
            error: err instanceof Error ? err.message : String(err),
          })
        })
    }
  }

  // The pressed card belongs to no open request (decided, expired, or sent by an
  // earlier run of the plugin): say so and take its buttons off. Where silence
  // may allow, «closed» alone does not tell whether the action ran, so the popup
  // says what was decided, when this run knows it.
  async function rejectClosed(ctx: PgateCallbackContext): Promise<void> {
    const { chatId, messageId } = ctx.callbackQuery
    const decided = silenceMayAllow && chatId !== undefined && messageId !== undefined
      ? relay.decisionFor(String(chatId), messageId)
      : undefined
    const how = decided !== undefined ? DECISION_TOAST[decided] : undefined
    await ctx
      .answerCallbackQuery({ text: how !== undefined ? `Запрос уже закрыт: ${how}` : 'Запрос уже закрыт' })
      .catch(() => {})
    await ctx.removeKeyboard?.().catch((err: unknown) => {
      log.debug('permission_gate could not take the buttons off a closed card', {
        error: err instanceof Error ? err.message : String(err),
      })
    })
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

    // The card is on its way but its message id is not known yet: the press
    // cannot be bound to it, so it decides nothing. A refusal does count when
    // silence would allow: the owner has answered and may not press again.
    if (pendingBefore && pendingBefore.telegramMessageId === undefined) {
      if (parsed.behavior === 'deny' && pendingBefore.silenceAllowMs !== undefined) {
        relay.answer(parsed.requestId, 'deny')
        await ctx.answerCallbackQuery({ text: 'Запрещено' }).catch(() => {})
        return true
      }
      await ctx.answerCallbackQuery({ text: 'Подожди секунду' }).catch(() => {})
      return true
    }

    // Message-id binding (Codex high + round-2): a tap MUST carry the message
    // id of the card. A 5-char short id can
    // be reused after its 60s tombstone expires; a stale Allow button left on
    // an old card must not resolve a later id-reusing request. We REQUIRE the
    // id (Telegram always sends message.message_id on inline-keyboard taps) —
    // a tap with a missing or mismatched id is rejected, never falls through.
    if (pendingBefore && ctx.callbackQuery.messageId !== pendingBefore.telegramMessageId) {
      log.warn('permission_gate tap message-id mismatch/absent (stale keyboard)', { request_id: parsed.requestId })
      await rejectClosed(ctx)
      return true
    }

    const status = relay.answer(parsed.requestId, parsed.behavior)

    if (status === 'idempotent') {
      await rejectClosed(ctx)
      return true
    }

    // Edit the card to reflect the decision and strip the keyboard so the
    // buttons can't be tapped again.
    if (pendingBefore?.chatId && pendingBefore.telegramMessageId !== undefined) {
      const verdict = parsed.behavior === 'allow' ? '✅ Разрешено' : '❌ Запрещено'
      const body = `${buildPermissionGateCard(pendingBefore, secrets).html}\n\n<b>${verdict}</b>`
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
    const head = request !== undefined ? buildPermissionGateCard(request, secrets).html : TITLE
    // Returns the error of a failed edit, undefined when the card says it.
    const edit = async (): Promise<unknown> => {
      try {
        await telegramApi.editMessageText(chatId, messageId, `${head}\n\n<b>${escapeHtml(note)}</b>`, {
          parse_mode: 'HTML',
          reply_markup: { inline_keyboard: [] },
        })
        return undefined
      } catch (err) {
        log.warn('permission_gate clearKeyboard failed', { error: err instanceof Error ? err.message : String(err) })
        // «not modified»: an earlier attempt arrived, only its answer was lost.
        return classifyEditError(err).kind === 'benign' ? undefined : (err ?? new Error('unknown'))
      }
    }
    const pauseAfter = (err: unknown): Promise<void> => {
      const c = classifyEditError(err)
      return pause(Math.max(CLOSE_RETRY_PAUSE_MS, c.kind === 'flood' ? ((c.retryAfterSec ?? 0) + 1) * 1000 : 0))
    }
    const first = await edit()
    // A card that promised a permission must not stay without its verdict: one
    // more attempt, then a message of its own. Any other card promised a refusal.
    if (first === undefined || request?.silenceAllowMs === undefined) return
    await pauseAfter(first)
    const second = await edit()
    if (second === undefined) return
    await pauseAfter(second)
    const what = auditSummary(request.toolName, request.fullText ?? request.preview)
    const text = `Запрос разрешения (${request.toolName}${what.length > 0 ? `: ${what}` : ''}). ${note}`
    await telegramApi.sendMessage(chatId, redactSecrets(text, secrets), {}).catch((err) => {
      log.warn('permission_gate verdict not delivered', {
        message_id: messageId,
        error: err instanceof Error ? err.message : String(err),
      })
    })
  }

  return { sendPrompt, handlePgateCallback, clearKeyboard }
}
