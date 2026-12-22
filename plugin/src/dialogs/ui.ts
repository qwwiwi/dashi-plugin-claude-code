// What the owner sees for a dialog on the session's screen. Rendering only:
// no state, no sends.
//
//   menu card    «Сессия ждёт выбора», one line with the question, one button
//                per option, the last red button closes without a change;
//   screen alert an unknown dialog as redacted text with the /keys keypad.
//
// Callback data: dlg:<card id>:<action>
//   o<N>  option N was pressed
//   c<N>  the second press for a dialog that grants something
//   b     back from that second step
//   x     close without a change (Esc)

import type { InlineKeyboardLike } from '../channel/tools.js'
import { redactSecrets } from '../safety/redact.js'
import { buildKeysKeyboard } from '../telegram/keys-panel-ui.js'
import type { DialogSignature, MenuDialog } from './detector.js'

export const DLG_PREFIX = 'dlg:'

const CALLBACK_RE = /^dlg:([a-km-z]{5}):(?:([oc])(\d)|([bx]))$/

export type DialogAction =
  | { type: 'option'; index: number }
  | { type: 'confirm'; index: number }
  | { type: 'back' }
  | { type: 'close' }

export interface DlgCallbackPayload {
  id: string
  action: DialogAction
}

export function parseDlgCallback(data: string): DlgCallbackPayload | null {
  const m = CALLBACK_RE.exec(data)
  if (!m) return null
  const id = m[1]!
  if (m[2] === 'o') return { id, action: { type: 'option', index: Number(m[3]) } }
  if (m[2] === 'c') return { id, action: { type: 'confirm', index: Number(m[3]) } }
  return { id, action: m[4] === 'b' ? { type: 'back' } : { type: 'close' } }
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function plural(n: number, forms: readonly [string, string, string]): string {
  const d = n % 10
  const h = n % 100
  if (d === 1 && h !== 11) return forms[0]
  if (d >= 2 && d <= 4 && (h < 12 || h > 14)) return forms[1]
  return forms[2]
}

// «5 минут», «2 минуты», «1 минуту», «45 секунд»: how long we wait.
export function waitText(ms: number): string {
  if (ms < 60_000) {
    const s = Math.max(1, Math.round(ms / 1000))
    return `${s} ${plural(s, ['секунду', 'секунды', 'секунд'])}`
  }
  const m = Math.round(ms / 60_000)
  return `${m} ${plural(m, ['минуту', 'минуты', 'минут'])}`
}

// What a choice in a dialog that grants something leads to.
const CONSEQUENCE: Partial<Record<DialogSignature, string>> = {
  'folder-trust': 'Файлы в ней смогут запускать код без вопроса.',
  'bypass-warning': 'В этом режиме команды выполняются без вопроса.',
}

// Added under «Выбрано»: Enter in these pickers also saves the choice.
const SAVED_NOTE: Partial<Record<DialogSignature, string>> = {
  'model-picker': 'Она же сохранена для новых сессий.',
  'effort-picker': 'Он же сохранён для новых сессий.',
}

export interface MenuCardOpts {
  secrets: ReadonlyArray<string>
  /** How long a picker waits before it is closed. */
  pickerTimeoutMs: number
}

// The lines above the buttons. User text never touches a closing tag: the
// redaction on the wire takes a secret path up to the next blank.
export function menuCardHead(dialog: MenuDialog, opts: MenuCardOpts): string {
  const lines = [`<b>Сессия ждёт выбора</b>`, escapeHtml(dialog.question)]
  if (dialog.detail !== undefined) {
    lines.push(`<code>${escapeHtml(redactSecrets(dialog.detail, opts.secrets))} </code>`)
  }
  const consequence = CONSEQUENCE[dialog.signature]
  if (consequence !== undefined) lines.push(consequence)
  if (dialog.risk === 'grants') {
    // Known only from the screen and it grants something: say where it came
    // from and that nothing presses it but the owner.
    lines.push(`<i>Источник: экран сессии. Сам ничего не нажму.</i>`)
  } else if (dialog.escCloses) {
    lines.push(`<i>Без ответа ${waitText(opts.pickerTimeoutMs)} закрою, ничего не меняя.</i>`)
  }
  return lines.join('\n')
}

const MAX_LABEL = 60

// Secrets are hidden first, the cut comes after: a cut secret no longer
// looks like one.
export function optionLabel(dialog: MenuDialog, index: number, secrets: ReadonlyArray<string>): string {
  const label = redactSecrets(dialog.options[index]?.label ?? '', secrets)
  return label.length > MAX_LABEL ? `${label.slice(0, MAX_LABEL - 1)}…` : label
}

export function menuKeyboard(dialog: MenuDialog, id: string, secrets: ReadonlyArray<string>): InlineKeyboardLike {
  const rows: InlineKeyboardLike['inline_keyboard'] = dialog.options.map((_o, i) => [
    { text: optionLabel(dialog, i, secrets), callback_data: `${DLG_PREFIX}${id}:o${i}` },
  ])
  if (dialog.escCloses) {
    rows.push([{ text: 'Закрыть без изменений', callback_data: `${DLG_PREFIX}${id}:x`, style: 'danger' }])
  }
  return { inline_keyboard: rows }
}

export function confirmKeyboard(id: string, index: number): InlineKeyboardLike {
  return {
    inline_keyboard: [
      [
        { text: 'Да, выбрать', callback_data: `${DLG_PREFIX}${id}:c${index}` },
        { text: 'Назад', callback_data: `${DLG_PREFIX}${id}:b` },
      ],
    ],
  }
}

export function confirmLine(dialog: MenuDialog, index: number, secrets: ReadonlyArray<string>): string {
  return `Точно выбрать «${escapeHtml(optionLabel(dialog, index, secrets))}»?`
}

export function chosenLine(dialog: MenuDialog, index: number, secrets: ReadonlyArray<string>): string {
  const note = SAVED_NOTE[dialog.signature]
  const line = `<b>Выбрано: ${escapeHtml(optionLabel(dialog, index, secrets))}</b>`
  return note !== undefined ? `${line}\n${note}` : line
}

const MAX_SCREEN_CHARS = 1800
// The escaped text must leave room for the other lines of one message (4096).
const MAX_SCREEN_HTML = 3600

export interface ScreenAlert {
  html: string
  keyboard: InlineKeyboardLike
}

// An unknown dialog: its text as the screen shows it, secrets hidden, and the
// keypad that presses keys in the session. Nothing is guessed from the text.
export function buildScreenAlert(text: string, secrets: ReadonlyArray<string>): ScreenAlert {
  let shown = redactSecrets(text, secrets)
  if (shown.length > MAX_SCREEN_CHARS) shown = `…\n${shown.slice(shown.length - MAX_SCREEN_CHARS)}`
  while (escapeHtml(shown).length > MAX_SCREEN_HTML) shown = `…\n${shown.slice(Math.ceil(shown.length / 4))}`
  return {
    html: [
      `<b>Сессия ждёт ответа на экране</b>`,
      `Кнопками этот вопрос не пришёл. Вот что на экране:`,
      `<pre>${escapeHtml(shown)}\n</pre>`,
      `Клавиши ниже нажимают прямо в сессии.`,
    ].join('\n'),
    keyboard: buildKeysKeyboard(),
  }
}

// The two repeats for a dialog that still blocks the session.
export function reminderText(stage: 1 | 2): string {
  return stage === 1
    ? 'Сессия всё ещё ждёт ответа на экране: уже 10 минут.'
    : 'Сессия всё ещё ждёт ответа на экране: уже час.'
}

export const NO_HOOKS_TEXT =
  '<b>Сессия работает, а события от неё не приходят</b>\n' +
  'Уже 2 минуты ни одного. Похоже, хуки не подключены: шаги и вопросы могут не дойти в Telegram.'
