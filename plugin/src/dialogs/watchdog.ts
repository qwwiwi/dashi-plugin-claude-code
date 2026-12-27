// Dialog watchdog: the session must never stand on a screen dialog unnoticed.
//
// Every few seconds it reads the agent's pane (the caller owns the timer and
// the capture) and runs the detector over it.
//
//   A. A dialog is on the screen and no card in Telegram covers it:
//      - a known menu goes out as a card with option buttons (the relay);
//      - anything else, after `afterMs`, goes out ONCE as the redacted text of
//        the screen with the /keys keypad. Nothing is guessed from the text.
//      While a card of the ask hook or of the permission gate is pending the
//      watchdog stays silent: that card is the question.
//   C. The session works but no hook event came since it started working:
//      hooks are probably not registered, so steps and questions would not
//      reach Telegram. One notice.
//
// No series: one message per dialog, a short repeat only when the same dialog
// still blocks the session after 10 minutes and after 1 hour, and hard caps
// on top (a screen that keeps changing must not flood the chat).
//
// The watchdog itself presses nothing. Keys are pressed only by the relay
// (owner's press, fingerprint procedure) and by the owner's /keys keypad.

import { classifyPane } from '../commands/keys.js'
import type { TelegramApi } from '../channel/tools.js'
import type { Logger } from '../log.js'
import { detectDialog, type Detection } from './detector.js'
import type { DialogRelay } from './relay.js'
import { NO_HOOKS_TEXT, buildScreenAlert, reminderText } from './ui.js'

export interface DialogWatchdogDeps {
  log: Logger
  telegramApi: Pick<TelegramApi, 'sendMessage'>
  /** The owner's private chat. */
  chatId: string
  /** Which pane is watched; part of every fingerprint. */
  paneId: string
  /** Visible text of the pane now; '' when it cannot be read. */
  capture(): Promise<string>
  /** Cards with option buttons. Absent: every dialog is text with the keypad. */
  relay?: DialogRelay
  /** True while a command of the owner drives the pane: whatever opens there
   *  meanwhile is that command's to answer or to show. */
  paused?(): boolean
  /** True while a card of the ask hook or of the permission gate waits. */
  pendingCards(): boolean
  secrets: ReadonlyArray<string>
  /** How long a dialog must stay before the text alert. */
  afterMs: number
  /** How long a known menu must stay before its card. */
  menuAfterMs: number
  now?: () => number
}

export interface DialogWatchdog {
  /** One round: capture, detect, tell the owner when it is time. */
  tick(): Promise<void>
  /** A hook event arrived from the session. */
  noteHookEvent(): void
  /** True while a dialog the owner was told about still blocks the session. */
  hasOpenAlert(): boolean
  /** The owner was shown this dialog by a command, not by the watchdog. */
  noteShown(fingerprint: string): void
  /** True while a dialog stands on the screen, told or not. */
  dialogOnScreen(): boolean
}

const MINUTE = 60_000
const REMINDER_1_MS = 10 * MINUTE
const REMINDER_2_MS = 60 * MINUTE
// A dialog missing from the screen for less than this is still the same
// dialog (a capture can land in the middle of a redraw).
const GONE_GRACE_MS = 12_000
// Caps on what the watchdog may send, whatever the screen does.
const TEXT_ALERT_GAP_MS = MINUTE
const RETRY_GAP_MS = MINUTE
const TEXT_ALERTS_PER_HOUR = 6
const CARDS_PER_HOUR = 20
// Trigger C.
const NO_HOOKS_AFTER_MS = 120_000
const NO_HOOKS_GAP_MS = 60 * MINUTE
// A hook event this long before the session was first seen working belongs
// to that work (the capture runs every few seconds, the hook fires at once).
const HOOK_SLACK_MS = 15_000
// An alert counts as open only while the pane is being read: after this long
// without a successful capture nobody knows what is on the screen.
const ALERT_STALE_MS = 3 * MINUTE

interface Track {
  fingerprint: string
  since: number
  alertedAt: number | undefined
  messageId: number | undefined
  reminders: 0 | 1 | 2
  /** After a refused send: no new try before this time. */
  retryAt: number
  /** The owner was already told during this unbroken wait. */
  told: boolean
  /** When the dialog was last missing from the screen, if it is now. */
  goneSince: number | undefined
}

export function createDialogWatchdog(deps: DialogWatchdogDeps): DialogWatchdog {
  const { log, telegramApi, relay } = deps
  const now = deps.now ?? (() => Date.now())

  let track: Track | undefined
  let running = false
  const textAlertTimes: number[] = []
  const cardTimes: number[] = []

  let busySince: number | undefined
  let busyReported = false
  // Time of that work spent standing on a dialog: not busy time. `dialogSince`
  // is set while one is open. Events are still compared with `busySince`.
  let dialogMs = 0
  let dialogSince: number | undefined
  let lastHookAt: number | undefined
  let lastNoHooksAt: number | undefined
  // When the pane was last read successfully.
  let lastCaptureAt: number | undefined

  function underCap(times: number[], perHour: number, minGapMs: number, t: number): boolean {
    while (times.length > 0 && t - times[0]! >= 60 * MINUTE) times.shift()
    if (times.length >= perHour) return false
    const last = times[times.length - 1]
    return last === undefined || t - last >= minGapMs
  }

  async function send(
    html: string,
    extra: { keyboard?: ReturnType<typeof buildScreenAlert>['keyboard']; replyTo?: number } = {},
  ): Promise<number | undefined> {
    try {
      const sent = await telegramApi.sendMessage(deps.chatId, html, {
        parse_mode: 'HTML',
        // A notice of the plugin, not a report of the agent: it must not
        // reset the silence the heartbeat measures.
        skipOutboundStamp: true,
        ...(extra.keyboard !== undefined ? { reply_markup: extra.keyboard } : {}),
        ...(extra.replyTo !== undefined ? { reply_to_message_id: extra.replyTo } : {}),
      })
      return sent.message_id
    } catch (err) {
      log.warn('dialog watchdog: send failed', { error: err instanceof Error ? err.message : String(err) })
      return undefined
    }
  }

  async function onDialog(det: Exclude<Detection, { kind: 'none' }>, t: number): Promise<void> {
    if (track === undefined || track.fingerprint !== det.fingerprint) {
      // A dialog whose text changes from round to round (a spinner, a counter)
      // is still one wait: the clock keeps running until the owner is told.
      // Once told, a changed screen must stay for the full time to be a new
      // dialog, so a spinner cannot earn a second message.
      const unbroken = track !== undefined && track.goneSince === undefined
      const told = unbroken && track !== undefined && (track.told || track.alertedAt !== undefined)
      track = {
        fingerprint: det.fingerprint,
        since: unbroken && !told && track !== undefined ? track.since : t,
        told,
        retryAt: 0,
        alertedAt: undefined,
        messageId: undefined,
        reminders: 0,
        goneSince: undefined,
      }
    }
    const tr = track
    tr.goneSince = undefined
    // The question already has its card: the ask hook's or the gate's.
    if (deps.pendingCards()) return

    // The card was closed (a press met an unreadable or changed screen) but
    // its menu is still what blocks the session: send a fresh one.
    if (
      det.kind === 'menu' &&
      relay !== undefined &&
      tr.alertedAt !== undefined &&
      relay.openFingerprint() !== det.fingerprint &&
      t - tr.alertedAt >= RETRY_GAP_MS
    ) {
      tr.alertedAt = undefined
      tr.reminders = 0
    }

    if (tr.alertedAt === undefined) {
      if (t < tr.retryAt) return
      const waited = t - tr.since
      if (det.kind === 'menu' && relay !== undefined) {
        if (waited < deps.menuAfterMs || !underCap(cardTimes, CARDS_PER_HOUR, 0, t)) return
        // Marked before the send: a slow send must not let the next round in.
        tr.alertedAt = t
        cardTimes.push(t)
        tr.messageId = await relay.open(det)
        if (tr.messageId === undefined) {
          // Not delivered: it does not count against the cap.
          tr.alertedAt = undefined
          tr.retryAt = t + RETRY_GAP_MS
          cardTimes.pop()
        }
        return
      }
      if (waited < deps.afterMs || !underCap(textAlertTimes, TEXT_ALERTS_PER_HOUR, TEXT_ALERT_GAP_MS, t)) return
      tr.alertedAt = t
      textAlertTimes.push(t)
      // A known menu with the buttons switched off is shown as it is printed.
      const alert = buildScreenAlert(det.text, deps.secrets)
      tr.messageId = await send(alert.html, { keyboard: alert.keyboard })
      if (tr.messageId === undefined) {
        // Not delivered: the owner still knows nothing, and the try does
        // not count against the cap.
        tr.alertedAt = undefined
        tr.retryAt = t + RETRY_GAP_MS
        textAlertTimes.pop()
        return
      }
      log.info('dialog watchdog: screen alert sent', { kind: det.kind })
      return
    }

    const blocked = t - tr.alertedAt
    // After a long pause (a pending card, a sleeping host) only the later
    // reminder goes out, never both in a row.
    const due: 0 | 1 | 2 =
      tr.reminders < 2 && blocked >= REMINDER_2_MS ? 2 : tr.reminders === 0 && blocked >= REMINDER_1_MS ? 1 : 0
    if (due === 0) return
    tr.reminders = due
    await send(reminderText(due), tr.messageId !== undefined ? { replyTo: tr.messageId } : {})
  }

  function onNoDialog(t: number): void {
    if (track === undefined) return
    track.goneSince ??= t
    if (t - track.goneSince >= GONE_GRACE_MS) track = undefined
  }

  async function watchHooks(text: string, dialog: boolean, t: number): Promise<void> {
    // A dialog inside a turn (a permission prompt, answered) is not the end
    // of the work: the count and the events seen so far stay, and the clock
    // stands while it is open.
    if (dialog) {
      dialogSince ??= t
      return
    }
    if (dialogSince !== undefined) {
      if (busySince !== undefined) dialogMs += t - dialogSince
      dialogSince = undefined
    }
    if (classifyPane(text) !== 'busy') {
      busySince = undefined
      busyReported = false
      dialogMs = 0
      return
    }
    busySince ??= t
    const busyMs = t - busySince - dialogMs
    if (busyReported || busyMs < NO_HOOKS_AFTER_MS) return
    if (lastHookAt !== undefined && lastHookAt >= busySince - HOOK_SLACK_MS) return
    busyReported = true
    if (lastNoHooksAt !== undefined && t - lastNoHooksAt < NO_HOOKS_GAP_MS) return
    lastNoHooksAt = t
    await send(NO_HOOKS_TEXT)
    log.warn('dialog watchdog: session busy with no hook events', { busy_ms: busyMs })
  }

  async function tick(): Promise<void> {
    if (running || deps.paused?.() === true) return
    running = true
    try {
      const text = await deps.capture()
      if (deps.paused?.() === true) return
      // An unreadable pane says nothing either way.
      if (text === '') return
      const t = now()
      lastCaptureAt = t
      const det = detectDialog(text, deps.paneId)
      if (det.kind === 'none') {
        onNoDialog(t)
        // The card is closed only when the dialog is really gone.
        if (track === undefined) await relay?.sync(det)
      } else {
        await relay?.sync(det)
        await onDialog(det, t)
      }
      await watchHooks(text, det.kind !== 'none', t)
    } catch (err) {
      log.warn('dialog watchdog: round failed', { error: err instanceof Error ? err.message : String(err) })
    } finally {
      running = false
    }
  }

  return {
    tick,
    noteHookEvent: () => {
      lastHookAt = now()
    },
    noteShown: (fingerprint) => {
      const t = now()
      lastCaptureAt = t
      track = {
        fingerprint,
        since: t,
        alertedAt: t,
        messageId: undefined,
        reminders: 0,
        retryAt: 0,
        told: true,
        goneSince: undefined,
      }
    },
    dialogOnScreen: () =>
      track !== undefined &&
      track.goneSince === undefined &&
      lastCaptureAt !== undefined &&
      now() - lastCaptureAt < ALERT_STALE_MS,
    hasOpenAlert: () =>
      track !== undefined &&
      track.alertedAt !== undefined &&
      lastCaptureAt !== undefined &&
      now() - lastCaptureAt < ALERT_STALE_MS,
  }
}
