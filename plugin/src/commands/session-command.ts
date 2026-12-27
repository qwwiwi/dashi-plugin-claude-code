// `/cc <command>` and the buttons of the /cc panel: type a Claude Code command
// into the session and tell the owner what came of it.
//
//   1. Keys go out only when Claude Code is the program that reads them, its
//      input box is on the screen and it is free. All of it is read again right
//      before Enter, inside the queue every write to the pane goes through. On
//      any doubt nothing is entered and the answer says so.
//   2. `/model` and `/effort` are followed to their result: the line Claude
//      Code prints under the command is read back from the screen. Without it
//      the answer says that the result is not visible, never that it worked.
//   3. A window is never answered here. It is brought to the owner as option
//      buttons or as its text with the /keys keypad.
//   4. What the screen says goes only to `recipient`; anybody else who may run
//      commands gets a general status.
//
// It takes seconds, so no caller awaits it on the path of incoming updates; one
// deadline covers the whole run, every tmux call included.
//
// Who may run it is checked by the callers (allowed_user_ids, private chat).

import type { InlineKeyboardLike } from '../channel/tools.js'
import { detectDialog, inputBox, type Detection, type MenuDialog } from '../dialogs/detector.js'
import { buildScreenAlert, escapeHtml } from '../dialogs/ui.js'
import type { Logger } from '../log.js'
import { redactSecrets } from '../safety/redact.js'
import {
  capturePane,
  classifyPane,
  defaultKeysExec,
  runOnPaneChain,
  tmuxSocketArgs,
  type KeysCaptureExec,
  type KeysExec,
  type ParsedCc,
  type TmuxKeysTarget,
} from './keys.js'
import { claudeHasPane, type TtyProcesses } from './pane-program.js'

// What the dialog watch (dialogs/index.ts) gives to a command.
export interface SessionWindows {
  showCard(chatId: string, menu: MenuDialog): Promise<boolean>
  noteShown(chatId: string, fingerprint: string): void
  hold<T>(work: () => Promise<T>): Promise<T>
}

// The pane and what a command needs around it.
export interface SessionPane {
  target: TmuxKeysTarget
  // The one chat that may see the screen (resolveDisplayRecipient). Absent or null: nobody.
  recipient?: string | null
  // Exact values to hide in what is shown of the screen.
  secrets?: ReadonlyArray<string>
  // Absent while the dialog watchdog is off: windows are shown as text.
  windows?: SessionWindows
  // Test seams; the real tmux, `ps` and clock by default.
  exec?: KeysExec
  captureExec?: KeysCaptureExec
  processes?: TtyProcesses
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

// done         followed to its result, or the picker the owner asked for is open;
// sent         entered; this command is not followed;
// waiting      entered, and the session opened a window that waits for an answer;
// unconfirmed  entered, but no result was seen;
// blocked      not entered;
// failed       tmux refused or did not answer in the middle of it.
export type SessionCommandStatus = 'done' | 'sent' | 'waiting' | 'unconfirmed' | 'blocked' | 'failed'

export interface SessionCommandResult {
  status: SessionCommandStatus
  // The answer, HTML. Empty when the card that was sent says it all.
  html: string
  keyboard?: InlineKeyboardLike
  // One plain line for a button's toast.
  toast: string
  // Call once Telegram took the answer: the window in it needs no second message.
  onDelivered?: () => void
}

// One deadline for the whole run, tmux calls and pauses included.
const DEADLINE_MS = 10_000
// While a command is typed the pane's queue waits, /stop with it: a hung tmux
// must not hold it for the whole deadline.
const CALL_MS = 2000
const POLL_MS = 300
// A window that is not ours is shown once it stood still for this many looks.
const STABLE_POLLS = 3
// The terminal needs time to draw what was typed.
const DRAFT_POLLS_MS = [120, 250, 250] as const
// How far above the visible screen the result is looked for.
const HISTORY_LINES = 200

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

// Commands whose result is read back from the screen.
export function isFollowed(name: string): boolean {
  return name === 'model' || name === 'effort'
}

// One command at a time per pane, up to its result: the window or the answer
// one command waits for must not be taken for another's.
const chains = new Map<string, Promise<void>>()

export function runSessionCommand(
  cc: ParsedCc,
  chatId: string,
  pane: SessionPane,
  log: Logger,
): Promise<SessionCommandResult> {
  const key = paneIdOf(pane.target)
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

function paneIdOf(t: TmuxKeysTarget): string {
  return `${t.socketPath ?? ''} ${t.socketName ?? ''} ${t.paneTarget}`
}

// ── Typing ───────────────────────────────────────────────────────────────

type Window = Exclude<Detection, { kind: 'none' }>

// What a look at the pane says about typing into it.
type Look =
  | { kind: 'window'; window: Window }
  | { kind: 'free' | 'busy' | 'unsure'; draft: string }
  | { kind: 'no-box' | 'not-claude' }

type Typed =
  | { ok: true; before: string }
  | { ok: false; look: Look; draftLeft: boolean }
  | { ok: false; error: string }

interface Tools {
  look(): Promise<Look>
  capture(historyLines?: number): Promise<string>
  // Null when the key went out, otherwise what tmux said.
  key(...args: string[]): Promise<string | null>
  sleep(ms: number): Promise<void>
  left(): number
}

function toolsOf(pane: SessionPane): Tools {
  const { target } = pane
  const now = pane.now ?? (() => Date.now())
  const sleep = pane.sleep ?? realSleep
  const exec = pane.exec ?? defaultKeysExec
  const deadline = now() + DEADLINE_MS
  const left = (): number => deadline - now()
  const callMs = (): number => Math.max(1, Math.min(CALL_MS, left()))
  const capture = async (historyLines?: number): Promise<string> =>
    left() <= 0
      ? ''
      : capturePane(target, pane.captureExec, {
          timeoutMs: callMs(),
          ...(historyLines !== undefined ? { historyLines } : {}),
        })
  return {
    left,
    capture,
    sleep: (ms) => sleep(Math.max(0, Math.min(ms, left()))),
    key: async (...args) => {
      if (left() <= 0) return 'терминал не ответил вовремя'
      const res = await exec([...tmuxSocketArgs(target), 'send-keys', '-t', target.paneTarget, ...args], {
        timeoutMs: callMs(),
      })
      return res.exitCode === 0 ? null : res.stderr.slice(0, 200) || `tmux exited ${res.exitCode}`
    },
    look: async () => {
      if (left() <= 0 || !(await claudeHasPane(target, callMs, pane.captureExec, pane.processes))) {
        return { kind: 'not-claude' }
      }
      const text = await capture()
      const open = detectDialog(text, paneIdOf(target))
      if (open.kind !== 'none') return { kind: 'window', window: open }
      const state = classifyPane(text)
      if (state === 'dialog') return { kind: 'window', window: { kind: 'screen', text, fingerprint: '' } }
      const box = inputBox(text)
      if (box === null) return { kind: 'no-box' }
      return {
        kind: state === 'busy' ? 'busy' : state === 'idle' ? 'free' : 'unsure',
        draft: squeeze(box.draft.join('')),
      }
    },
  }
}

// A narrow pane breaks the draft anywhere, so blanks do not count.
function squeeze(s: string): string {
  return s.replace(/[\s\u00a0]+/g, '')
}

// Runs inside the queue of the pane: no other write of the plugin comes between
// the last look and Enter.
async function typeCommand(command: string, t: Tools): Promise<Typed> {
  const start = await t.look()
  if (start.kind !== 'free') return { ok: false, look: start, draftLeft: false }
  const before = await t.capture(HISTORY_LINES)
  if (before === '') return { ok: false, look: { kind: 'no-box' }, draftLeft: false }

  // `command` starts with a slash, so tmux cannot take it for a flag.
  const error = (await t.key('C-u')) ?? (await t.key('-l', command))
  if (error !== null) return { ok: false, error }

  let last: Look = start
  for (const ms of DRAFT_POLLS_MS) {
    await t.sleep(ms)
    last = await t.look()
    // The list of commands under the box may hide the footer: «unsure» is fine
    // here as long as the box holds what was typed.
    if (last.kind !== 'free' && last.kind !== 'unsure') break
    // The first character is the prompt sign.
    if (last.draft.slice(1).startsWith(squeeze(command))) {
      const refused = await t.key('Enter')
      return refused === null ? { ok: true, before } : { ok: false, error: refused }
    }
  }
  // Wiped only while the input box is there: a window or a shell gets no more keys.
  const wiped = 'draft' in last && (await t.key('C-u')) === null
  return { ok: false, look: last, draftLeft: !wiped }
}

// ── The command and its answer ───────────────────────────────────────────

interface Shown {
  html: string
  keyboard?: InlineKeyboardLike
  onDelivered?: () => void
  card: boolean
}

async function run(cc: ParsedCc, chatId: string, pane: SessionPane, log: Logger): Promise<SessionCommandResult> {
  const t = toolsOf(pane)
  const command = cc.rest !== '' ? `/${cc.name} ${cc.rest}` : `/${cc.name}`
  const shown = `<code>${escapeHtml(command)}</code>`
  const mayShow = typeof pane.recipient === 'string' && chatId === pane.recipient

  // The window with its buttons, or as text with the keypad.
  async function show(window: Window): Promise<Shown> {
    if (!mayShow) return { html: 'Само окно показываю только в личном чате владельца.', card: false }
    if (window.kind === 'menu' && (await pane.windows?.showCard(chatId, window)) === true) {
      return { html: 'Кнопки – в сообщении выше.', card: true }
    }
    const { fingerprint } = window
    return {
      ...buildScreenAlert(window.text, pane.secrets ?? []),
      card: false,
      ...(fingerprint !== '' ? { onDelivered: () => pane.windows?.noteShown(chatId, fingerprint) } : {}),
    }
  }
  const withWindow = (status: SessionCommandStatus, toast: string, html: string, w: Shown): SessionCommandResult => ({
    status,
    toast,
    html,
    ...(w.keyboard !== undefined ? { keyboard: w.keyboard } : {}),
    ...(w.onDelivered !== undefined ? { onDelivered: w.onDelivered } : {}),
  })

  const typed = await runOnPaneChain(pane.target, () => typeCommand(command, t))
  if (!typed.ok) {
    if ('error' in typed) {
      return {
        status: 'failed',
        html: `<b>/cc</b> – tmux ошибка: <code>${escapeHtml(typed.error)}</code>\nНе знаю, дошла ли команда ${shown}.`,
        toast: `ошибка: ${typed.error.slice(0, 180)}`,
      }
    }
    const { look } = typed
    log.info('cc: not entered', { name: cc.name, look: look.kind })
    const notReady = '<b>/cc</b> – сессия не готова:'
    const rest = typed.draftLeft ? ' Текст команды мог остаться в терминале.' : ''
    if (look.kind === 'window') {
      const w = await show(look.window)
      return withWindow(
        'blocked',
        'сессия не готова: ждёт ответа в открытом окне',
        `${notReady} она ждёт ответа в открытом окне. ${shown} не отправлено, сначала ответь.${rest}\n\n${w.html}`,
        w,
      )
    }
    const [why, hint] =
      look.kind === 'busy'
        ? ['она работает', 'Повтори, когда закончит, или прерви через /stop.']
        : look.kind === 'not-claude'
          ? ['не вижу, что в терминале сейчас работает Claude Code', 'Проверь терминал сессии.']
          : ['не вижу, свободна ли она', 'Попробуй ещё раз или открой /keys.']
    return {
      status: 'blocked',
      html: `${notReady} ${why}. ${shown} не отправлено.${rest} ${hint}`,
      toast: `сессия не готова: ${why}`,
    }
  }

  const sentLine = `<b>отправлено в сессию:</b> ${shown}`
  if (!isFollowed(cc.name)) return { status: 'sent', html: sentLine, toast: `отправлено: ${command}` }

  let last: Detection = { kind: 'none' }
  let stable = 0
  while (t.left() > 0) {
    await t.sleep(POLL_MS)
    const text = await t.capture()
    if (text === '') continue
    const det = detectDialog(text, paneIdOf(pane.target))
    stable = det.kind !== 'none' && last.kind !== 'none' && det.fingerprint === last.fingerprint ? stable + 1 : 1
    last = det
    if (det.kind === 'none') {
      const answer = readAnswer(await t.capture(HISTORY_LINES), typed.before, command)
      if (answer === null) continue
      return {
        status: 'done',
        html: mayShow
          ? answerHtml(cc.name, answer, pane.secrets ?? [])
          : `${sentLine}\nСессия ответила. Сам ответ показываю только в личном чате владельца.`,
        toast: `сессия ответила: ${command}`,
      }
    }
    if (det.kind === 'menu' && (det.signature === `${cc.name}-picker` || det.signature === 'model-switch')) break
    if (stable >= STABLE_POLLS) break
  }

  if (last.kind !== 'none') {
    const w = await show(last)
    const asked = last.kind === 'menu' && last.signature === `${cc.name}-picker`
    if (!asked) {
      const said = 'Сессия открыла окно и ждёт ответа.'
      return withWindow('waiting', 'сессия открыла окно и ждёт ответа', `${sentLine}\n${said}\n\n${w.html}`, w)
    }
    // The card of the picker the owner asked for needs no words around it.
    return withWindow('done', 'выбор открыт', w.card ? '' : `${sentLine}\nВыбор открыт в сессии.\n\n${w.html}`, w)
  }
  return {
    status: 'unconfirmed',
    html: cc.rest !== ''
      ? `${sentLine}\nРезультата пока не видно: не могу подтвердить, что сработало. Повтори команду или посмотри на экран сессии.`
      : `${sentLine}\nОкна с выбором пока не видно. Попробуй ещё раз или открой /keys.`,
    toast: `отправлено, результата не видно: ${command}`,
  }
}

// ── The result under the command ─────────────────────────────────────────

const isText = (line: string): boolean => line !== ''
const isPrompt = (line: string): boolean => line.startsWith('❯ ')

// The index in `after` where the lines begin that `before` did not have: what
// scrolled out at the top is skipped, the rest of `before` must stand at the top
// of `after`. Null when the two do not fit together by at least `overlap` lines.
function newFrom(
  before: readonly string[],
  after: readonly string[],
  counts: (line: string) => boolean,
  overlap: number,
): number | null {
  const old = before.filter(counts)
  const at = after.flatMap((l, i) => (counts(l) ? [i] : []))
  for (let gone = 0; gone === 0 || old.length - gone >= overlap; gone++) {
    const kept = old.length - gone
    if (kept <= at.length && old.slice(gone).every((l, i) => l === after[at[i]!])) return at[kept] ?? after.length
  }
  return null
}

// What Claude Code printed under `command`, or null while there is nothing. Only
// an echo of the command that came after `before` was captured counts, so the
// answer to an earlier run of the same command never does.
export function readAnswer(text: string, before: string, command: string): string | null {
  const above = (screen: string): string[] | undefined => inputBox(screen)?.above.map((l) => l.replace(/\u00a0/g, ' '))
  const lines = above(text)
  const old = above(before)
  if (lines === undefined || old === undefined) return null
  // A line of the old screen may have been redrawn: then by the prompts alone.
  const from = newFrom(old, lines, isText, 3) ?? newFrom(old, lines, isPrompt, 1)
  const at = lines.lastIndexOf(`❯ ${command}`)
  if (from === null || at < from) return null
  const first = /^\s+⎿\s+(\S.*)$/.exec(lines[at + 1] ?? '')
  if (!first) return null
  const parts = [first[1]!]
  // A long answer goes on in indented lines.
  for (let i = at + 2; i < lines.length && /^\s{3,}\S/.test(lines[i]!); i++) parts.push(lines[i]!.trim())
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
