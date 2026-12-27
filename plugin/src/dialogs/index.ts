// Dialogs on the session's screen: the one place that puts the detector, the
// relay and the watchdog together and ties them to the real pane.
//
// Off unless `dialogs.watchdog.enabled`; needs a pane to read and an owner
// who may press. The pane is read with the same capture the control commands
// use (commands/keys.ts), keys are pressed through the same whitelist.

import { resolveDialogsConfig, resolveOwnerChatIds, type AppConfig } from '../config.js'
import {
  capturePane,
  parseKeyTokens,
  runOnPaneChain,
  sendKeysInner,
  type KeysCaptureExec,
  type KeysExec,
  type TmuxKeysTarget,
} from '../commands/keys.js'
import type { TelegramApi } from '../channel/tools.js'
import type { Logger } from '../log.js'
import type { Detection, MenuDialog } from './detector.js'
import { createDialogRelay, type DialogCallbackContext, type DialogRelay } from './relay.js'
import { buildScreenAlert } from './ui.js'
import { createDialogWatchdog, type DialogWatchdog } from './watchdog.js'

export { DLG_PREFIX } from './ui.js'
export type { DialogCallbackContext } from './relay.js'

export interface DialogWatchDeps {
  config: AppConfig
  log: Logger
  telegramApi: Pick<TelegramApi, 'sendMessage' | 'editMessageText'>
  /** The agent's pane; absent when it cannot be resolved. */
  tmuxKeysTarget?: TmuxKeysTarget
  /** Exact values to hide, the same list the safe Telegram wrapper has. */
  secrets: ReadonlyArray<string>
  /** True while a card of the ask hook or of the permission gate waits. */
  pendingCards(): boolean
  /** Test seams; the real tmux and the real clock by default. */
  exec?: KeysExec
  captureExec?: KeysCaptureExec
  now?: () => number
}

export interface DialogWatch {
  /** The owner's private chat the messages go to. */
  chatId: string
  watchdog: DialogWatchdog
  /** Present when option buttons are on. */
  relay: DialogRelay | undefined
  /** Press whitelisted keys in the pane. False when any of them is refused. */
  pressKeys(tokens: readonly string[]): Promise<boolean>
  /** Send the buttons for a menu to this chat now. False when it cannot get them. */
  showCard(chatId: string, menu: MenuDialog): Promise<boolean>
  /** A command showed this dialog in the owner's chat as text: no second message about it. */
  noteShown(chatId: string, fingerprint: string): void
  /** The watchdog stays out while `work` drives the pane. */
  hold<T>(work: () => Promise<T>): Promise<T>
  /** The session stands on a dialog, or its card is open. */
  waitsForPerson(): boolean
  /** Start the capture loop. */
  start(): void
  stop(): void
}

/** Build the dialog watch, or nothing when it is off or cannot work. */
export function createDialogWatch(deps: DialogWatchDeps): DialogWatch | undefined {
  const { config, log } = deps
  const cfg = resolveDialogsConfig(config)
  if (!cfg.watchdogEnabled) return undefined
  const found = deps.tmuxKeysTarget
  if (found === undefined) {
    log.warn('dialogs: on in the config, but no tmux pane to read; staying off')
    return undefined
  }
  const target: TmuxKeysTarget = found
  // The private chat of an owner who may press: in a private chat the chat id
  // is the user id.
  const owner = resolveOwnerChatIds(config).find(
    (id) => Number.isInteger(id) && id > 0 && config.allowed_user_ids.includes(id),
  )
  if (owner === undefined) {
    log.warn('dialogs: on in the config, but no owner chat among allowed_user_ids; staying off')
    return undefined
  }
  const chatId = String(owner)
  const paneId = `${target.socketPath ?? ''} ${target.socketName ?? ''} ${target.paneTarget}`

  const capture = (): Promise<string> => capturePane(target, deps.captureExec)

  const onPane = <T>(work: () => Promise<T>): Promise<T> => runOnPaneChain(target, work)

  // Only inside `onPane`.
  async function pressHere(tokens: readonly string[]): Promise<boolean> {
    // The whole list is checked before the first key goes out.
    const parsed = parseKeyTokens(tokens.join(' '))
    if ('error' in parsed || parsed.steps.length !== tokens.length) {
      log.warn('dialogs: key refused', { reason: 'error' in parsed ? parsed.error : 'token count' })
      return false
    }
    const sent = await sendKeysInner(target, parsed, deps.exec)
    if (!sent.ok) log.warn('dialogs: key press failed', { error: sent.error })
    return sent.ok
  }

  const relay = cfg.relayEnabled
    ? createDialogRelay({
        log,
        telegramApi: deps.telegramApi,
        allowedUserIds: config.allowed_user_ids,
        chatId,
        paneId,
        capture,
        onPane,
        pressKeys: pressHere,
        showNow,
        secrets: deps.secrets,
        pickerTimeoutMs: cfg.pickerTimeoutMs,
        ...(deps.now !== undefined ? { now: deps.now } : {}),
      })
    : undefined

  async function showCard(menu: MenuDialog): Promise<boolean> {
    if (relay === undefined || (await relay.open(menu, { again: true })) === undefined) return false
    watchdog.noteShown(menu.fingerprint)
    return true
  }

  // A press met another dialog than its own.
  async function showNow(found: Exclude<Detection, { kind: 'none' }>): Promise<void> {
    if (found.kind === 'menu') {
      await showCard(found)
      return
    }
    const alert = buildScreenAlert(found.text, deps.secrets)
    try {
      await deps.telegramApi.sendMessage(chatId, alert.html, {
        parse_mode: 'HTML',
        skipOutboundStamp: true,
        reply_markup: alert.keyboard,
      })
      watchdog.noteShown(found.fingerprint)
    } catch (err) {
      // The watchdog tells about it in its own time.
      log.warn('dialogs: window not shown', { error: err instanceof Error ? err.message : String(err) })
    }
  }

  let held = 0
  const watchdog = createDialogWatchdog({
    log,
    telegramApi: deps.telegramApi,
    chatId,
    paneId,
    capture,
    ...(relay !== undefined ? { relay } : {}),
    pendingCards: deps.pendingCards,
    paused: () => held > 0,
    secrets: deps.secrets,
    afterMs: cfg.afterMs,
    menuAfterMs: cfg.menuAfterMs,
    ...(deps.now !== undefined ? { now: deps.now } : {}),
  })

  let timer: ReturnType<typeof setInterval> | undefined
  return {
    chatId,
    watchdog,
    relay,
    pressKeys: (tokens) => onPane(() => pressHere(tokens)),
    // The relay answers to the owner's private chat only.
    showCard: async (toChat, menu) => toChat === chatId && (await showCard(menu)),
    noteShown: (toChat, fingerprint) => {
      if (toChat === chatId) watchdog.noteShown(fingerprint)
    },
    hold: async (work) => {
      held += 1
      try {
        return await work()
      } finally {
        held -= 1
      }
    },
    waitsForPerson: () => relay?.openFingerprint() !== undefined || watchdog.dialogOnScreen(),
    start: () => {
      if (timer !== undefined) return
      timer = setInterval(() => void watchdog.tick(), cfg.pollMs)
      // The loop must not keep the process alive on shutdown.
      ;(timer as unknown as { unref?: () => void }).unref?.()
      log.info('dialogs: watching the pane', {
        pane: target.paneTarget,
        poll_ms: cfg.pollMs,
        after_ms: cfg.afterMs,
        buttons: relay !== undefined,
      })
    },
    stop: () => {
      if (timer !== undefined) clearInterval(timer)
      timer = undefined
    },
  }
}

// grammY's callback context as the relay needs it. Kept apart from server.ts
// so a test can feed it an update.
export function dlgContextOf(ctx: {
  callbackQuery: {
    data: string
    message?: { message_id: number; chat: { id: number; type: string } } | undefined
  }
  from?: { id: number } | undefined
  answerCallbackQuery(arg?: { text?: string }): Promise<unknown>
  editMessageReplyMarkup(): Promise<unknown>
}): DialogCallbackContext {
  const message = ctx.callbackQuery.message
  return {
    callbackQuery: {
      data: ctx.callbackQuery.data,
      ...(message !== undefined
        ? { messageId: message.message_id, chatId: message.chat.id, chatType: message.chat.type }
        : {}),
    },
    from: { id: ctx.from?.id },
    answerCallbackQuery: async (arg) => {
      await ctx.answerCallbackQuery(arg)
    },
    removeKeyboard: async () => {
      await ctx.editMessageReplyMarkup()
    },
  }
}

// What the dead-man is told about the turn. While the watchdog has an open
// alert the owner already knows why the screen stands still, so the pane is
// fed as idle and «сессия молчит» does not come on top of the alert.
export function deadManTurnActive(
  turnActive: boolean,
  watch: { watchdog: Pick<DialogWatchdog, 'hasOpenAlert'> } | undefined,
): boolean {
  return turnActive && watch?.watchdog.hasOpenAlert() !== true
}
