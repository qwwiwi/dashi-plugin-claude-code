// /cc panel — one-tap inline-button keypad for running the MOST COMMON
// Claude Code slash commands (/compact, /clear, /model, …) in the agent's
// tmux pane from Telegram. It is the graphical front-end to the SAME
// passthrough `/cc <command>` performs: a tap types `/<name>` into the pane
// and submits with Enter (via runSessionCommand, which C-u clears the input
// line first so a leftover draft can't corrupt the command).
//
// Callback data uses the `ccmd:` prefix so it never collides with the other
// inline flows sharing bot.on('callback_query:data'):
//   * `kkey:*`  — /keys keystroke keypad (telegram/keys-panel-ui.ts)
//   * `pgate:*` — permission-gate Allow/Deny
//   * `ask:*`   — AskUserQuestion
//   * `perm:*`  — headless MCP permission relay
//
//   ccmd:<name>   where <name> is ONE entry of the CLOSED command whitelist
//                 below (argless, popular Claude Code commands only).
//
// Security: a tap is honoured ONLY for a user id in the same allow-list that
// guards the sibling `/cc` OOB command (config.allowed_user_ids). Anyone else
// gets an answerCallbackQuery toast and NOTHING is typed. The command set is a
// FROZEN whitelist — there is no way to type arbitrary text into the pane, so
// a pane that dropped to a shell can't be driven to run a shell command.

import {
  sendControlCommand,
  type ControlCommandOpts,
  type KeysCaptureExec,
  type KeysExec,
  type TmuxKeysTarget,
} from '../commands/keys.js'
import { isFollowed, runSessionCommand, type SessionPane, type SessionWindows } from '../commands/session-command.js'
import type { ControlFailureReason } from './control-result.js'
import { buildNewConfirmCard } from './newq-confirm-ui.js'
import type { InlineKeyboardLike } from '../channel/tools.js'
import type { Logger } from '../log.js'

// The callback prefix. Distinct from kkey:/pgate:/ask:/perm: by construction.
export const CCMD_PREFIX = 'ccmd:'

// `compact` needs to interrupt a busy pane first, so it is routed through the
// state-aware `sendControlCommand` (probe → interrupt-if-busy → send → confirm)
// — but it is non-destructive, so it stays one-tap. `clear` is DESTRUCTIVE
// (wipes the context) so FIX-7 routes it through the SAME /new confirm card as
// /new and hud:new — never a one-tap clear from the panel. Every other panel
// command goes through `runSessionCommand`, the same way as a typed `/cc`: only
// into a free pane (`model` and `effort` open a picker, the rest is read-only).
const RELIABLE_CCMD: ReadonlySet<string> = new Set(['compact'])

// Closed, frozen whitelist of the popular Claude Code slash commands the panel
// exposes. name = the command typed (no leading slash, no args); label = the
// button text; desc = one-line explanation rendered in the header. Argless on
// purpose: a tap is a fixed command, not a macro. `model` and `effort` open
// Claude Code's own pickers, which come to the chat as option buttons (or as
// text with the /keys keypad). Object.freeze (deep) so the set can't be widened at runtime.
export interface CcCommandSpec {
  readonly name: string
  readonly label: string
  readonly desc: string
}
export const CC_PANEL_COMMANDS: readonly CcCommandSpec[] = Object.freeze([
  Object.freeze({ name: 'compact', label: '🗜 compact', desc: 'сжать контекст (освободить место)' }),
  Object.freeze({ name: 'context', label: '📊 context', desc: 'показать расход контекста' }),
  Object.freeze({ name: 'cost', label: '💰 cost', desc: 'стоимость токенов сессии' }),
  Object.freeze({ name: 'status', label: 'ℹ️ status', desc: 'статус Claude Code' }),
  Object.freeze({ name: 'model', label: '🧠 model', desc: 'выбрать модель кнопками' }),
  Object.freeze({ name: 'effort', label: '🎚 effort', desc: 'выбрать кнопками, насколько глубоко думать' }),
  Object.freeze({ name: 'resume', label: '⏯ resume', desc: 'список/возобновить сессии' }),
  Object.freeze({ name: 'export', label: '📤 export', desc: 'экспорт диалога' }),
  Object.freeze({ name: 'clear', label: '🧹 clear', desc: 'очистить диалог — НОВЫЙ контекст (необратимо)' }),
] as const)

// Membership lookup built from the frozen specs — single source of truth.
const ALLOWED_CCMD: ReadonlySet<string> = new Set<string>(
  CC_PANEL_COMMANDS.map((c) => c.name),
)

// Parse a `ccmd:<name>` callback_data string. Returns the validated command
// name (one entry of the frozen whitelist) or null for anything else — a
// non-ccmd prefix, an empty name, or a name outside the whitelist. Null
// callers answer the callback with a toast and type NOTHING (fail-closed).
export function parseCcmdCallback(data: string): string | null {
  if (typeof data !== 'string') return null
  if (!data.startsWith(CCMD_PREFIX)) return null
  const name = data.slice(CCMD_PREFIX.length)
  if (name.length === 0) return null
  if (!ALLOWED_CCMD.has(name)) return null
  return name
}

// Build the keypad: two commands per row, in the CC_PANEL_COMMANDS order.
export function buildCcKeyboard(): InlineKeyboardLike {
  const rows: Array<Array<{ text: string; callback_data: string }>> = []
  for (let i = 0; i < CC_PANEL_COMMANDS.length; i += 2) {
    const row = CC_PANEL_COMMANDS.slice(i, i + 2).map((c) => ({
      text: c.label,
      callback_data: `${CCMD_PREFIX}${c.name}`,
    }))
    rows.push(row)
  }
  return { inline_keyboard: rows }
}

// Header text rendered above the keypad. HTML parse mode. Lists each command
// with its explanation so the owner knows what every button does.
export const CC_PANEL_HEADER =
  '<b>Команды Claude Code</b> — тап = выполнить в моей сессии.\n'
  + CC_PANEL_COMMANDS.map((c) => `<code>/${c.name}</code> — ${c.desc}`).join('\n')

// ─────────────────────────────────────────────────────────────────────
// Callback handler — mirrors handleKkeyCallback. Security model: fail-closed
// auth FIRST → parse name → pane check → run. A reject at ANY step toasts and
// types NOTHING. Auth precedes parsing so a non-allowed caller can never learn
// which commands are valid.
// ─────────────────────────────────────────────────────────────────────

export interface CcmdCallbackContext {
  callbackQuery: { data: string }
  from?: { id?: number | undefined }
  // The chat the tap came from — where the /new confirm card is posted for the
  // destructive `clear` button (FIX-7). Optional for source-compat with older
  // test stubs.
  chatId?: string
  answerCallbackQuery(arg: { text: string }): Promise<void>
}

export interface CcmdCallbackDeps {
  allowedUserIds: readonly number[]
  tmuxKeysTarget?: TmuxKeysTarget
  log: Logger
  exec?: KeysExec
  // Capture-pane exec + sleep — used only by the reliable path (compact).
  // Injected for tests; default to the real tmux exec / real timer.
  captureExec?: KeysCaptureExec
  sleep?: (ms: number) => Promise<void>
  // FIX-7: post the /new confirm card (buildNewConfirmCard) as a FRESH message
  // for the destructive `clear` button. Wired in server.ts to the safe-wrapped
  // api. When absent, `clear` refuses (fail-closed — never a one-tap clear).
  sendConfirmCard?: (chatId: string, text: string, keyboard: InlineKeyboardLike) => Promise<void>
  // An answer longer than a toast: the picker, the window the session waits on,
  // the result. Goes only to the private chat of the person who tapped.
  sendReply?: (chatId: string, html: string, keyboard?: InlineKeyboardLike) => Promise<void>
  // What session-command.ts needs besides the pane (see SessionPane).
  recipient?: string | null
  processes?: SessionPane['processes']
  now?: SessionPane['now']
  secrets?: ReadonlyArray<string>
  windows?: SessionWindows
}

// A control command that did not run, in words a person reads.
const CONTROL_FAILURE: Readonly<Record<ControlFailureReason, string>> = {
  busy: 'агент занят, прервать не удалось',
  dialog: 'сессия ждёт ответа в открытом окне, ответь через /keys',
  unknown: 'не вижу, свободна ли сессия',
  'not-submitted': 'команда не отправилась',
  tmux: 'терминал не ответил',
}

// The entry for the update handler: a command takes seconds, and the next update
// (/stop, a button) must not wait for it.
export function startCcmdCallback(ctx: CcmdCallbackContext, deps: CcmdCallbackDeps): void {
  void handleCcmdCallback(ctx, deps).catch(async (err: unknown) => {
    deps.log.error('ccmd callback_query handler threw', { error: err instanceof Error ? err.message : String(err) })
    // The button must not hang when the handler threw before it could answer.
    await ctx.answerCallbackQuery({ text: 'ошибка' }).catch((ackErr: unknown) => {
      deps.log.warn('ccmd error-ack answerCallbackQuery failed', {
        error: ackErr instanceof Error ? ackErr.message : String(ackErr),
      })
    })
  })
}

// Dispatch a `ccmd:*` callback. Always answers the callback query and returns
// true when it consumed the event. NEVER types a command for a non-allowed
// user id. Does NOT mutate the keyboard message (the owner taps it
// repeatedly).
export async function handleCcmdCallback(
  ctx: CcmdCallbackContext,
  deps: CcmdCallbackDeps,
): Promise<boolean> {
  // AUTH FIRST — before parsing the name or touching the pane. A non-allowed
  // (or missing/non-number id) caller gets ONLY «не авторизовано» and learns
  // nothing about command validity or pane state.
  const fromId = ctx.from?.id
  if (typeof fromId !== 'number' || !deps.allowedUserIds.includes(fromId)) {
    deps.log.warn('ccmd unauthorized tap', {
      user_id: fromId,
      data: ctx.callbackQuery.data,
    })
    await ctx.answerCallbackQuery({ text: 'не авторизовано' })
    return true
  }
  const name = parseCcmdCallback(ctx.callbackQuery.data)
  if (name === null) {
    await ctx.answerCallbackQuery({ text: 'неизвестная команда' })
    return true
  }
  // FIX-7: `clear` is destructive → route through the SAME /new confirm card as
  // /new and hud:new. Never a one-tap clear from the panel. Handled BEFORE the
  // pane check because posting a card needs no pane.
  if (name === 'clear') {
    if (deps.sendConfirmCard === undefined || ctx.chatId === undefined || ctx.chatId.length === 0) {
      // Fail-closed: without a way to post the confirm card we refuse rather
      // than fall back to a one-tap destructive clear.
      await ctx.answerCallbackQuery({ text: 'недоступно' })
      return true
    }
    const card = buildNewConfirmCard()
    try {
      await deps.sendConfirmCard(ctx.chatId, card.text, card.inlineKeyboard)
    } catch (err) {
      deps.log.warn('ccmd clear confirm-card send failed', {
        chat_id: ctx.chatId,
        error: err instanceof Error ? err.message : String(err),
      })
      // L12: the card never posted → do NOT claim «подтвердите очистку» (that
      // would tell the owner to look for a card that isn't there). Report the
      // failure instead.
      await ctx.answerCallbackQuery({ text: 'не удалось показать подтверждение' })
      return true
    }
    await ctx.answerCallbackQuery({ text: 'подтвердите очистку' })
    return true
  }
  if (deps.tmuxKeysTarget === undefined) {
    await ctx.answerCallbackQuery({ text: 'pane недоступен' })
    return true
  }
  // compact → reliable state-aware injection (probe, interrupt-if-busy,
  // confirm-fire) so a busy pane or an open dialog can never eat the command.
  if (RELIABLE_CCMD.has(name)) {
    const opts: ControlCommandOpts = { interruptIfBusy: true }
    if (deps.exec) opts.exec = deps.exec
    if (deps.captureExec) opts.captureExec = deps.captureExec
    if (deps.sleep) opts.sleep = deps.sleep
    const res = await sendControlCommand(deps.tmuxKeysTarget, name, opts)
    if (res.ok) {
      await ctx.answerCallbackQuery({ text: `выполнено: /${name}` })
    } else {
      await ctx.answerCallbackQuery({ text: `не выполнено: ${CONTROL_FAILURE[res.reason]}` })
    }
    return true
  }
  // IT2-1: a trailing Enter into an OPEN dialog approves it, and into a BUSY
  // pane the command is queued: runSessionCommand types only into a free pane.
  // The answer goes only to the private chat of the person who tapped, and the
  // screen in it only to `recipient`.
  const chatId = ctx.chatId === String(fromId) ? ctx.chatId : undefined
  const reply = chatId !== undefined ? deps.sendReply : undefined
  const followed = reply !== undefined && isFollowed(name)
  // It takes seconds: the button must not hang meanwhile.
  if (followed) await ctx.answerCallbackQuery({ text: 'открываю выбор' })
  const res = await runSessionCommand(
    { name, rest: '' },
    chatId ?? '',
    {
      target: deps.tmuxKeysTarget,
      ...(deps.exec !== undefined ? { exec: deps.exec } : {}),
      ...(deps.captureExec !== undefined ? { captureExec: deps.captureExec } : {}),
      ...(deps.sleep !== undefined ? { sleep: deps.sleep } : {}),
      ...(deps.secrets !== undefined ? { secrets: deps.secrets } : {}),
      ...(deps.windows !== undefined ? { windows: deps.windows } : {}),
      ...(deps.recipient !== undefined ? { recipient: deps.recipient } : {}),
      ...(deps.processes !== undefined ? { processes: deps.processes } : {}),
      ...(deps.now !== undefined ? { now: deps.now } : {}),
    },
    deps.log,
  )
  if (!followed) await ctx.answerCallbackQuery({ text: res.toast })
  // Of the other commands only the window in the way is worth a message.
  if (reply !== undefined && chatId !== undefined && res.html !== '' && (followed || res.keyboard !== undefined)) {
    await reply(chatId, res.html, res.keyboard)
    res.onDelivered?.()
  }
  return true
}
