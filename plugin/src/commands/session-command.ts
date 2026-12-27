// `/cc <command>` and the buttons of the /cc panel: type a Claude Code command
// into the session and tell the owner what came of it.
//
//   1. The pane must be free. When the session waits on a window, nothing is
//      typed: the answer says so and brings that window, as option buttons or
//      as its text with the /keys keypad.
//   2. `/model` and `/effort` are followed to their result: the line Claude
//      Code prints under the command is read back from the screen. Without it
//      the answer says that the result is not visible, never that it worked.
//   3. `/model <name>` may open «Switch model?». The owner has already named
//      the model, so exactly this window, opened by exactly this command, for
//      exactly this model, with the cursor on «Yes», gets one Enter, once per
//      command and only after a second look at the screen. Every other window
//      is shown and never answered.
//
// Who may run it is checked by the callers (allowed_user_ids, private chat).

import type { InlineKeyboardLike } from '../channel/tools.js'
import { detectDialog, type Detection, type MenuDialog } from '../dialogs/detector.js'
import { buildScreenAlert, escapeHtml } from '../dialogs/ui.js'
import type { Logger } from '../log.js'
import { redactSecrets } from '../safety/redact.js'
import {
  capturePane,
  classifyPane,
  parseKeyTokens,
  sendKeys,
  sendSlashCommand,
  type KeysCaptureExec,
  type KeysExec,
  type ParsedCc,
  type TmuxKeysTarget,
} from './keys.js'

/** What the dialog watch (dialogs/index.ts) gives to a command. */
export interface SessionWindows {
  showCard(chatId: string, menu: MenuDialog): Promise<boolean>
  noteShown(chatId: string, fingerprint: string): void
  hold<T>(work: () => Promise<T>): Promise<T>
}

/** The pane and what a command needs around it. */
export interface SessionPane {
  target: TmuxKeysTarget
  /** Exact values to hide in what is shown of the screen. */
  secrets?: ReadonlyArray<string>
  /** Absent while the dialog watchdog is off: windows are shown as text. */
  windows?: SessionWindows
  /** Test seams; the real tmux and the real clock by default. */
  exec?: KeysExec
  captureExec?: KeysCaptureExec
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

export interface SessionCommandResult {
  /** `done`: typed (and, for /model and /effort, followed). `blocked`: nothing was typed. */
  status: 'done' | 'blocked' | 'failed'
  /** The answer, HTML. Empty when the card that was sent says it all. */
  html: string
  keyboard?: InlineKeyboardLike
  /** One plain line for a button's toast. */
  toast: string
}

const POLL_MS = 300
const MAX_POLLS = 25
/** The owner's word for a model covers a window that opens within this time. */
const CONFIRM_WITHIN_MS = 10_000
/** A window that is not ours is shown once it stood still for this many looks. */
const STABLE_POLLS = 3

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** Commands whose result is read back from the screen. */
export function isFollowed(name: string): boolean {
  return name === 'model' || name === 'effort'
}

// One command at a time per pane: the free pane one command saw must not be
// the window another one has just opened.
const chains = new Map<string, Promise<void>>()

export function runSessionCommand(
  cc: ParsedCc,
  chatId: string,
  pane: SessionPane,
  log: Logger,
): Promise<SessionCommandResult> {
  const t = pane.target
  const key = `${t.socketPath ?? ''} ${t.socketName ?? ''} ${t.paneTarget}`
  const work = (): Promise<SessionCommandResult> => run(cc, chatId, pane, log)
  const result = (chains.get(key) ?? Promise.resolve()).then(() =>
    pane.windows !== undefined ? pane.windows.hold(work) : work(),
  )
  const tail = result.then(
    () => undefined,
    () => undefined,
  )
  chains.set(key, tail)
  void tail.then(() => {
    if (chains.get(key) === tail) chains.delete(key)
  })
  return result
}

async function run(cc: ParsedCc, chatId: string, pane: SessionPane, log: Logger): Promise<SessionCommandResult> {
  const { target } = pane
  const sleep = pane.sleep ?? realSleep
  const now = pane.now ?? (() => Date.now())
  const paneId = `${target.socketPath ?? ''} ${target.socketName ?? ''} ${target.paneTarget}`
  const capture = (): Promise<string> => capturePane(target, pane.captureExec)
  const command = cc.rest !== '' ? `/${cc.name} ${cc.rest}` : `/${cc.name}`
  const shown = `<code>${escapeHtml(command)}</code>`

  // The window with its buttons, or as text with the keypad.
  async function show(det: Exclude<Detection, { kind: 'none' }>): Promise<{ html: string; keyboard?: InlineKeyboardLike; card: boolean }> {
    if (det.kind === 'menu' && (await pane.windows?.showCard(chatId, det)) === true) {
      return { html: 'Кнопки – в сообщении выше.', card: true }
    }
    const alert = buildScreenAlert(det.text, pane.secrets ?? [])
    if (det.fingerprint !== '') pane.windows?.noteShown(chatId, det.fingerprint)
    return { ...alert, card: false }
  }

  const before = await capture()
  const open = detectDialog(before, paneId)
  const state = classifyPane(before)
  if (open.kind !== 'none' || state !== 'idle') {
    const notReady = '<b>/cc</b> – сессия не готова:'
    if (open.kind !== 'none' || state === 'dialog') {
      const window = await show(open.kind !== 'none' ? open : { kind: 'screen', text: before, fingerprint: '' })
      return {
        status: 'blocked',
        html: `${notReady} она ждёт ответа в открытом окне. ${shown} не отправлено, сначала ответь.\n\n${window.html}`,
        ...(window.keyboard !== undefined ? { keyboard: window.keyboard } : {}),
        toast: 'сессия не готова: ждёт ответа в открытом окне',
      }
    }
    return state === 'busy'
      ? {
          status: 'blocked',
          html: `${notReady} она работает. ${shown} не отправлено. Повтори, когда закончит, или прерви через /stop.`,
          toast: 'сессия не готова: она работает',
        }
      : {
          status: 'blocked',
          html: `${notReady} не вижу, свободна ли она. ${shown} не отправлено. Попробуй ещё раз или открой /keys.`,
          toast: 'сессия не готова: не вижу, свободна ли она',
        }
  }

  const sentAt = now()
  const sent = await sendSlashCommand(target, cc, pane.exec)
  if (!sent.ok) {
    return {
      status: 'failed',
      html: `<b>/cc</b> – tmux ошибка: <code>${escapeHtml(sent.error)}</code>`,
      toast: `ошибка: ${sent.error.slice(0, 180)}`,
    }
  }
  const sentLine = `<b>отправлено в сессию:</b> ${shown}`
  const toast = `выполнено: ${command}`
  if (!isFollowed(cc.name)) return { status: 'done', html: sentLine, toast }

  let confirmed: string | undefined
  let last: Detection = { kind: 'none' }
  let stable = 0
  for (let poll = 0; poll < MAX_POLLS; poll++) {
    await sleep(POLL_MS)
    const text = await capture()
    if (text === '') continue
    const det = detectDialog(text, paneId)
    stable = det.kind !== 'none' && last.kind !== 'none' && det.fingerprint === last.fingerprint ? stable + 1 : 1
    last = det
    if (det.kind === 'none') {
      const answer = readAnswer(text, before, command)
      if (answer !== null) return { status: 'done', html: answerHtml(cc.name, answer, pane.secrets ?? []), toast }
      continue
    }
    // Answered already: the screen has not caught up yet.
    if (det.fingerprint === confirmed) continue
    if (confirmed === undefined && isOwnSwitch(det, cc) && now() - sentAt <= CONFIRM_WITHIN_MS) {
      const again = detectDialog(await capture(), paneId)
      if (again.kind !== 'menu' || again.fingerprint !== det.fingerprint || !isOwnSwitch(again, cc)) continue
      confirmed = det.fingerprint
      const enter = parseKeyTokens('enter')
      const pressed = 'error' in enter ? { ok: false } : await sendKeys(target, enter, pane.exec)
      log.info('model switch confirmed for the owner', { asked: cc.rest, ok: pressed.ok })
      continue
    }
    if (det.kind === 'menu' && det.signature === `${cc.name}-picker`) break
    if (stable >= STABLE_POLLS) break
  }

  if (last.kind !== 'none') {
    const window = await show(last)
    const asked = last.kind === 'menu' && last.signature === `${cc.name}-picker`
    // The card of the picker the owner asked for needs no words around it.
    const html = asked && window.card
      ? ''
      : `${sentLine}\n${asked ? 'Выбор открыт в сессии.' : 'Сессия открыла окно и ждёт ответа.'}\n\n${window.html}`
    return { status: 'done', html, ...(window.keyboard !== undefined ? { keyboard: window.keyboard } : {}), toast }
  }
  return {
    status: 'done',
    html: cc.rest !== ''
      ? `${sentLine}\nРезультата пока не видно: не могу подтвердить, что сработало. Повтори команду или посмотри на экран сессии.`
      : `${sentLine}\nОкна с выбором пока не видно. Попробуй ещё раз или открой /keys.`,
    toast,
  }
}

// ── «Switch model?»: is it the window the owner has already answered ─────

const ASKED_MODEL_RE = /^(?:claude-)?(sonnet|opus|haiku|fable)(?:-(\d{1,2})(?:[-.](\d{1,2}))?)?(?:-\d{8})?$/
const SHOWN_MODEL_RE = /^(sonnet|opus|haiku|fable)(?: (\d{1,2})(?:\.(\d{1,2}))?)?$/

/**
 * Does the name on the screen («Sonnet 5.6») stand for what the owner typed
 * («sonnet», «claude-sonnet-5-6»)? Whatever is not certain is «no»: another
 * version, a longer context («(1M context)»), a name we do not know.
 */
export function sameModel(asked: string, shown: string): boolean {
  const a = ASKED_MODEL_RE.exec(asked.trim().toLowerCase())
  const s = SHOWN_MODEL_RE.exec(shown.trim().toLowerCase())
  if (!a || !s || a[1] !== s[1]) return false
  return a[2] === undefined || (a[2] === s[2] && a[3] === s[3])
}

function isOwnSwitch(det: MenuDialog | Exclude<Detection, { kind: 'none' }>, cc: ParsedCc): boolean {
  return (
    det.kind === 'menu' &&
    det.modelSwitch !== undefined &&
    cc.name === 'model' &&
    cc.rest !== '' &&
    det.modelSwitch.asked === cc.rest &&
    // «Yes» is the first option; a cursor elsewhere was moved by a person.
    det.cursor === 0 &&
    sameModel(cc.rest, det.modelSwitch.model)
  )
}

// ── The result under the command ─────────────────────────────────────────

const RULE_RE = /^─{40,}$/
const PROMPT_LINE_RE = /^❯[ \u00a0]/

// The conversation above the input box; null when the box is not on screen.
function transcript(text: string): string[] | null {
  const lines = text.split('\n').map((l) => l.replace(/\s+$/, ''))
  const rules = lines.flatMap((l, i) => (RULE_RE.test(l) ? [i] : []))
  return rules.length < 2 ? null : lines.slice(0, rules[rules.length - 2])
}

interface Echo {
  /** How often the command stands on the screen, and where it stood last. */
  count: number
  at: number
  /** No other prompt came after it. */
  latest: boolean
}

function findEcho(lines: readonly string[], command: string): Echo {
  const prompts = lines.flatMap((l, i) => (PROMPT_LINE_RE.test(l) ? [i] : []))
  const own = prompts.filter((i) => lines[i]!.replace(/\u00a0/g, ' ') === `❯ ${command}`)
  const at = own[own.length - 1] ?? -1
  return { count: own.length, at, latest: at !== -1 && at === prompts[prompts.length - 1] }
}

/**
 * What Claude Code printed under `command`, or null while there is nothing. An
 * answer to an earlier run of the same command does not count: the command must
 * stand on the screen once more than before, or be the latest one only now.
 */
export function readAnswer(text: string, before: string, command: string): string | null {
  const lines = transcript(text)
  if (lines === null) return null
  const echo = findEcho(lines, command)
  if (echo.at === -1) return null
  const old = findEcho(transcript(before) ?? [], command)
  if (echo.count <= old.count && (old.latest || !echo.latest)) return null
  const first = /^\s+⎿\s+(\S.*)$/.exec(lines[echo.at + 1] ?? '')
  if (!first) return null
  const parts = [first[1]!]
  // A long answer goes on in indented lines.
  for (let i = echo.at + 2; i < lines.length && /^\s{3,}\S/.test(lines[i]!); i++) parts.push(lines[i]!.trim())
  return parts.join(' ')
}

const MAX_ANSWER_CHARS = 400

function answerHtml(name: string, answer: string, secrets: ReadonlyArray<string>): string {
  const safe = (s: string): string => escapeHtml(redactSecrets(s, secrets))
  if (name === 'model') {
    const set = /^Set model to (.{1,80}?) (and saved as your default for new sessions|for this session only)/.exec(answer)
    if (set) {
      const note = set[2]!.startsWith('and saved') ? 'Сохранена и для новых сессий.' : 'Только для этой сессии.'
      return `<b>Модель: ${safe(set[1]!)}</b>\n${note}`
    }
    const kept = /^Kept model as (.{1,80})$/.exec(answer)
    if (kept) return `<b>Модель не изменилась: ${safe(kept[1]!)}</b>`
  }
  if (name === 'effort') {
    const set = /^Set effort level to ([a-z]+)( \(saved as your default for new sessions\)| \(this session only\))?/.exec(answer)
    if (set) {
      const note = set[2] === undefined ? '' : set[2].includes('saved') ? '\nСохранено и для новых сессий.' : '\nТолько для этой сессии.'
      return `<b>Усилие: ${safe(set[1]!)}</b>${note}`
    }
  }
  // Anything else (an unknown name, a limit, a setting that wins) in the
  // session's own words.
  const said = redactSecrets(answer, secrets)
  const cut = said.length > MAX_ANSWER_CHARS ? `${said.slice(0, MAX_ANSWER_CHARS - 1)}…` : said
  return `<b>Сессия ответила:</b>\n<code>${escapeHtml(cut)}</code>`
}
