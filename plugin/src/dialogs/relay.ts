// Dialog relay: the card for one menu on the session's screen and the only
// place where a press on it turns into keys.
//
// A press is applied by this procedure and by nothing else:
//   1. the sender is in allowed_user_ids, the chat is the owner's private chat
//      the card went to, the button belongs to the card that is open now;
//   2. the card is taken (open → applying) before anything is awaited, so a
//      press counts once;
//   3. the screen is captured NOW and its fingerprint must equal the card's:
//      the same dialog, recognised again from scratch by the detector. Any
//      difference ends in «Уже неактуально» and no key, and the owner is
//      shown what stands there now;
//   4. arrows move the cursor to the option. Arrows never confirm anything;
//   5. the screen is captured again: the same dialog with the cursor on that
//      option, or no Enter is sent;
//   6. Enter, once.
// Steps 3-6 run inside the queue every write to the pane goes through: what was
// read stays true while other keys wait.
// Digits are not used: whether a digit alone confirms was never checked.
//
// A dialog that grants something (folder trust, bypass mode) needs a second
// press and is never answered by the relay itself. A picker that nobody
// answered is closed with Esc, which changes nothing, through the same
// fingerprint check.

import { generateShortId } from '../channel/short-id.js'
import type { InlineKeyboardLike, TelegramApi } from '../channel/tools.js'
import type { Logger } from '../log.js'
import { detectDialog, type Detection, type MenuDialog } from './detector.js'
import {
  chosenLine,
  confirmKeyboard,
  confirmLine,
  menuCardHead,
  menuKeyboard,
  parseDlgCallback,
  waitText,
} from './ui.js'

// Structural subset of grammY's callback_query context.
export interface DialogCallbackContext {
  callbackQuery: {
    data: string
    /** Message the pressed keyboard is attached to. */
    messageId?: number | undefined
    /** Chat of that message and its type. */
    chatId?: number | undefined
    chatType?: string | undefined
  }
  from?: { id?: number | undefined }
  answerCallbackQuery(arg?: { text?: string }): Promise<void>
  /** Take the buttons off the pressed message. */
  removeKeyboard?(): Promise<void>
}

export interface DialogRelayDeps {
  log: Logger
  telegramApi: Pick<TelegramApi, 'sendMessage' | 'editMessageText'>
  /** Who may press: the allowlist of the session-driving commands. */
  allowedUserIds: readonly number[]
  /** The owner's private chat; cards go only there. */
  chatId: string
  /** Which pane is watched; part of every fingerprint. */
  paneId: string
  /** Visible text of the pane now; '' when it cannot be read. */
  capture(): Promise<string>
  /** Run `work` in the queue of the pane; no other key goes out meanwhile. */
  onPane<T>(work: () => Promise<T>): Promise<T>
  /** Press whitelisted keys (tokens of commands/keys.ts); only inside `onPane`. */
  pressKeys(tokens: readonly string[]): Promise<boolean>
  /** Show the owner the dialog that stands where the pressed one was. */
  showNow?(detection: Exclude<Detection, { kind: 'none' }>): Promise<void>
  secrets: ReadonlyArray<string>
  pickerTimeoutMs: number
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

export interface DialogRelay {
  /** Send the card for a menu; one card per dialog. Returns its message id.
   *  `again`: the owner has just met the dialog, so a card far up in the chat
   *  is replaced by a fresh one. */
  open(dialog: MenuDialog, opts?: { again?: boolean }): Promise<number | undefined>
  /** Tell the relay what the screen shows now: closes a card whose dialog is
   *  gone and a picker nobody answered. */
  sync(detection: Detection): Promise<void>
  /** Dispatch a `dlg:` callback. True when it was ours. */
  handleCallback(ctx: DialogCallbackContext): Promise<boolean>
  /** Fingerprint of the dialog whose card is open. */
  openFingerprint(): string | undefined
}

type CardState = 'open' | 'applying' | 'closed'

interface Card {
  id: string
  dialog: MenuDialog
  state: CardState
  messageId: number | undefined
  openedAt: number
  /** Option waiting for the second press (dialogs that grant something). */
  confirm: number | undefined
}

// Time the terminal gets to redraw after the arrows.
const SETTLE_MS = 500
const STALE = 'Уже неактуально'
const UNAUTHORIZED = 'Не авторизован'
const NOT_PRESSED = 'Не получилось нажать, попробуй ещё раз'
const UNREADABLE = 'Не получилось прочитать экран, попробуй ещё раз'
// One sendKeys call takes at most this many keys (commands/keys.ts).
const KEYS_PER_CALL = 5

export function createDialogRelay(deps: DialogRelayDeps): DialogRelay {
  const { log, telegramApi, secrets } = deps
  const now = deps.now ?? (() => Date.now())
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const cardOpts = { secrets, pickerTimeoutMs: deps.pickerTimeoutMs }

  let card: Card | undefined

  async function edit(
    c: Card,
    tail: string | null,
    keyboard: InlineKeyboardLike = { inline_keyboard: [] },
  ): Promise<void> {
    if (c.messageId === undefined) return
    const head = menuCardHead(c.dialog, cardOpts)
    await telegramApi
      .editMessageText(deps.chatId, c.messageId, tail === null ? head : `${head}\n\n${tail}`, {
        parse_mode: 'HTML',
        reply_markup: keyboard,
      })
      .catch((err: unknown) => {
        log.warn('dialog card edit failed', { error: err instanceof Error ? err.message : String(err) })
      })
  }

  async function close(c: Card, note: string): Promise<void> {
    c.state = 'closed'
    if (card === c) card = undefined
    await edit(c, note)
  }

  async function open(dialog: MenuDialog, opts: { again?: boolean } = {}): Promise<number | undefined> {
    if (card !== undefined && card.state !== 'closed') {
      const same = card.dialog.fingerprint === dialog.fingerprint
      // A press that is being applied is never cut short.
      if (same && (opts.again !== true || card.state !== 'open')) return card.messageId
      await close(card, same ? '<b>Кнопки – в новом сообщении ниже</b>' : `<b>${STALE}</b>`)
    }
    const c: Card = {
      id: generateShortId(),
      dialog,
      state: 'open',
      messageId: undefined,
      openedAt: now(),
      confirm: undefined,
    }
    card = c
    try {
      const sent = await telegramApi.sendMessage(deps.chatId, menuCardHead(dialog, cardOpts), {
        parse_mode: 'HTML',
        // A card of the plugin, not a report of the agent.
        skipOutboundStamp: true,
        reply_markup: menuKeyboard(dialog, c.id, secrets),
      })
      c.messageId = sent.message_id
    } catch (err) {
      log.warn('dialog card send failed', { error: err instanceof Error ? err.message : String(err) })
      if (card === c) card = undefined
      return undefined
    }
    if (c.state === 'closed') {
      // The dialog went away while the card was on its way.
      await edit(c, `<b>${STALE}</b>`)
    }
    log.info('dialog card sent', { signature: dialog.signature, risk: dialog.risk, card_id: c.id })
    return c.messageId
  }

  // `target` is an option index or 'esc'. Returns the text for the callback
  // toast and, when another screen stands there, what it is.
  async function apply(
    c: Card,
    target: number | 'esc',
    closedNote = '<b>Закрыто без изменений</b>',
  ): Promise<{ said: string; found?: Detection }> {
    // Telegram is called only after the queue of the pane is free again.
    const done = await deps.onPane(() => drive(c, target))
    if ('retry' in done) {
      c.state = 'open'
      return { said: done.retry }
    }
    if ('found' in done) {
      await close(c, `<b>${STALE}</b>`)
      return { said: STALE, found: done.found }
    }
    await close(c, target === 'esc' ? closedNote : chosenLine(c.dialog, target, secrets))
    return { said: target === 'esc' ? 'Закрыто' : 'Выбрано' }
  }

  // Steps 3-6 of the procedure.
  async function drive(
    c: Card,
    target: number | 'esc',
  ): Promise<{ applied: true } | { retry: string } | { found: Detection }> {
    const first = await deps.capture()
    // The pane could not be read: that says nothing about the dialog.
    if (first === '') return { retry: UNREADABLE }
    const before = detectDialog(first, deps.paneId)
    if (before.kind !== 'menu' || before.fingerprint !== c.dialog.fingerprint) return { found: before }
    if (target === 'esc') return (await deps.pressKeys(['esc'])) ? { applied: true } : { retry: NOT_PRESSED }

    const steps = target - before.cursor
    if (steps !== 0) {
      const key = c.dialog.axis === 'vertical' ? (steps > 0 ? 'down' : 'up') : steps > 0 ? 'right' : 'left'
      const moves: string[] = Array.from({ length: Math.abs(steps) }, () => key)
      for (let i = 0; i < moves.length; i += KEYS_PER_CALL) {
        if (!(await deps.pressKeys(moves.slice(i, i + KEYS_PER_CALL)))) return { retry: NOT_PRESSED }
      }
      await sleep(SETTLE_MS)
      const second = await deps.capture()
      if (second === '') return { retry: UNREADABLE }
      const after = detectDialog(second, deps.paneId)
      if (after.kind !== 'menu' || after.fingerprint !== c.dialog.fingerprint) return { found: after }
      if (after.cursor !== target) {
        // The cursor is somewhere else. Nothing is confirmed; the next press
        // starts from where the cursor really is.
        log.warn('dialog cursor did not land on the option', { card_id: c.id, want: target, got: after.cursor })
        return { retry: 'Не получилось выбрать, попробуй ещё раз' }
      }
    }
    if (!(await deps.pressKeys(['enter']))) return { retry: NOT_PRESSED }
    log.info('dialog option applied', { card_id: c.id, signature: c.dialog.signature, option: target })
    return { applied: true }
  }

  // Apply a press and answer it; what stands there instead comes to the chat.
  async function press(c: Card, target: number | 'esc', toast: (text: string) => Promise<void>): Promise<void> {
    c.state = 'applying'
    const { said, found } = await apply(c, target)
    // Nothing was chosen and the card is open again: back to the options.
    // (apply changes the state; the compiler still sees 'applying' here)
    if ((c.state as CardState) === 'open' && c.dialog.risk === 'grants') {
      await edit(c, null, menuKeyboard(c.dialog, c.id, secrets))
    }
    await toast(said)
    if (found !== undefined && found.kind !== 'none') {
      // Not awaited: a slow send must not hold back the next message, /stop first of all.
      void deps.showNow?.(found).catch(err =>
        log.warn('dialog card after a stale press failed', { error: err instanceof Error ? err.message : String(err) }))
    }
  }

  async function handleCallback(ctx: DialogCallbackContext): Promise<boolean> {
    const parsed = parseDlgCallback(ctx.callbackQuery.data)
    if (!parsed) return false
    const toast = (text: string): Promise<void> => ctx.answerCallbackQuery({ text }).catch(() => {})

    // Who and where, before anything about the card is told.
    const fromId = ctx.from?.id
    const chatId = ctx.callbackQuery.chatId
    if (
      typeof fromId !== 'number' ||
      !deps.allowedUserIds.includes(fromId) ||
      ctx.callbackQuery.chatType !== 'private' ||
      chatId !== fromId ||
      String(chatId) !== deps.chatId
    ) {
      log.warn('dialog card: press refused', { user_id: fromId, chat_id: chatId })
      await toast(UNAUTHORIZED)
      return true
    }

    const c = card
    if (c === undefined || c.id !== parsed.id || c.state === 'closed') {
      await toast(STALE)
      await ctx.removeKeyboard?.().catch(() => {})
      return true
    }
    if (c.messageId === undefined) {
      await toast('Подожди секунду')
      return true
    }
    if (ctx.callbackQuery.messageId !== c.messageId) {
      await toast(STALE)
      await ctx.removeKeyboard?.().catch(() => {})
      return true
    }
    if (c.state !== 'open') {
      // Another press is being applied right now.
      await toast(STALE)
      return true
    }

    const { action } = parsed
    const grants = c.dialog.risk === 'grants'
    const validIndex = (i: number): boolean => i >= 0 && i < c.dialog.options.length

    if (action.type === 'back') {
      c.confirm = undefined
      await edit(c, null, menuKeyboard(c.dialog, c.id, secrets))
      await toast('Ничего не выбрано')
      return true
    }
    if (action.type === 'close') {
      if (!c.dialog.escCloses) {
        await toast(STALE)
        return true
      }
      await press(c, 'esc', toast)
      return true
    }
    if (!validIndex(action.index)) {
      await toast(STALE)
      return true
    }
    if (action.type === 'option' && grants) {
      // First press of two: no key yet.
      c.confirm = action.index
      await edit(c, confirmLine(c.dialog, action.index, secrets), confirmKeyboard(c.id, action.index))
      await toast('Подтверди выбор')
      return true
    }
    if (action.type === 'confirm' && (!grants || c.confirm !== action.index)) {
      await toast(STALE)
      return true
    }
    c.confirm = undefined
    await press(c, action.index, toast)
    return true
  }

  async function sync(detection: Detection): Promise<void> {
    const c = card
    if (c === undefined || c.state !== 'open') return
    if (detection.kind !== 'menu' || detection.fingerprint !== c.dialog.fingerprint) {
      await close(c, `<b>${STALE}</b>: на экране этого вопроса больше нет`)
      return
    }
    // Only a picker, where Esc changes nothing. Trust, permissions and
    // spending are never answered from here.
    if (c.dialog.risk !== 'neutral' || !c.dialog.escCloses) return
    if (now() - c.openedAt < deps.pickerTimeoutMs) return
    c.state = 'applying'
    await apply(c, 'esc', `<b>Закрыто без изменений: ответа не было ${waitText(deps.pickerTimeoutMs)}</b>`)
  }

  return {
    open,
    sync,
    handleCallback,
    openFingerprint: () => (card !== undefined && card.state !== 'closed' ? card.dialog.fingerprint : undefined),
  }
}
