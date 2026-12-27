// Screen detector: reads one capture of the agent's pane and says whether
// Claude Code is waiting on a dialog there.
//
// Three answers:
//   none    the input box is on screen, or nothing looks like a dialog;
//   menu    a dialog from the table below, matched line by line: it may be
//           shown as option buttons;
//   screen  a dialog we do not know: it is shown as text with the /keys
//           keypad and is never turned into options.
//
// Text printed by a tool can look exactly like a dialog, so nothing here
// trusts the text alone:
//   - a dialog replaces the input box. While the box is on screen (the last
//     two full-width rules with the prompt between them) there is no dialog,
//     whatever is printed above;
//   - a dialog is the last block of the screen: everything under the last
//     full-width rule. Tool output is indented by Claude Code and cannot draw
//     a rule from column 0;
//   - a menu must match its table entry whole, every line accounted for;
//   - a menu that grants something (folder trust, bypass mode) is accepted
//     only on a screen that holds nothing else: those dialogs come up before
//     the session starts, when no tool has printed anything yet;
//   - a picker is accepted only right under the echo of its slash command,
//     which Claude Code prints from column 0. So is the question «Switch
//     model?», which `/model <name>` and the model picker lead to.
// The permission prompt is deliberately not in the table: it has its own
// card (PermissionRequest hook); seen only on the screen it stays text.
//
// The table is tied to the screens of Claude Code 2.1.354 (fixtures in
// tests/dialogs/fixtures). A changed layout stops matching and falls back to
// text with the keypad. «Switch model?» has no captured screen: its words and
// their order come from the program itself (2.1.331; the same words are in
// 2.1.346, 2.1.355 and 2.1.358), its frame from the other dialogs.
//
// PURE: no I/O.

import { fingerprintOf } from './fingerprint.js'

export type DialogSignature =
  | 'model-picker'
  | 'model-switch'
  | 'effort-picker'
  | 'resume-picker'
  | 'folder-trust'
  | 'bypass-warning'

export type DialogRisk = 'neutral' | 'grants'

export interface DialogOption {
  /** What the button says. */
  label: string
  /** The option as the screen spells it; part of the fingerprint. */
  raw: string
}

export interface MenuDialog {
  kind: 'menu'
  signature: DialogSignature
  /** One line for the owner: what is being asked. */
  question: string
  /** What the choice is about (the folder to trust). */
  detail?: string
  options: DialogOption[]
  /** Index of the option the cursor is on. */
  cursor: number
  /** Which arrows move the cursor. */
  axis: 'vertical' | 'horizontal'
  risk: DialogRisk
  /** Esc leaves the dialog and changes nothing. */
  escCloses: boolean
  /** The dialog as printed, to be redacted before it leaves the process. */
  text: string
  fingerprint: string
}

export interface ScreenDialog {
  kind: 'screen'
  /** The dialog as printed, to be redacted before it leaves the process. */
  text: string
  fingerprint: string
}

export type Detection = { kind: 'none' } | MenuDialog | ScreenDialog

const RULE_RE = /^─{40,}$/
const PROMPT_RE = /^[❯>]/
// Far more than a pane shows. The alert cuts to its own length after the
// secrets are hidden (ui.ts), so the cut never splits one.
const MAX_SCREEN_LINES = 400
const HINT_LINES = 12
const MAX_OPTIONS = 9

// What a dialog says at its bottom. Matched only under the last rule and only
// when the input box is gone.
const HINTS: readonly RegExp[] = [
  /Do you want to proceed\?/,
  /\besc to (?:cancel|close|exit|go back|dismiss)\b/i,
  /\benter to (?:confirm|save|resume|select|continue|submit)\b/i,
  /❯\s*\d+\.\s/,
]

// The mode line under the input box. A dialog never shows it.
const COMPOSER_FOOTER: readonly string[] = ['shift+tab to cycle', '? for shortcuts']

interface Screen {
  /** Lines above the last rule. */
  above: string[]
  /** Non-blank lines under the last rule, right-trimmed. */
  content: string[]
  /** All lines under the last rule. */
  block: string[]
  /** Width of the last rule; 0 when the screen has none. */
  ruleWidth: number
  composer: boolean
}

function splitScreen(text: string): Screen {
  const lines = text.split('\n').map((l) => l.replace(/\s+$/, ''))
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  const rules: number[] = []
  lines.forEach((l, i) => {
    if (RULE_RE.test(l)) rules.push(i)
  })
  const last = rules.length > 0 ? rules[rules.length - 1]! : -1
  let composer = false
  if (rules.length >= 2) {
    const between = lines.slice(rules[rules.length - 2]! + 1, last)
    composer = between.length > 0 && PROMPT_RE.test(between[0]!)
  }
  const block = lines.slice(last + 1)
  return {
    above: last === -1 ? [] : lines.slice(0, last),
    content: block.filter((l) => l.trim() !== ''),
    block,
    ruleWidth: last === -1 ? 0 : lines[last]!.length,
    composer,
  }
}

// The input box of Claude Code: the last two rules drawn from column 0 with the
// prompt under the first one. Null when it is not on the screen. Unlike the
// dialogs it is looked for in a pane of any width.
export function inputBox(text: string): { above: string[]; draft: string[] } | null {
  const lines = text.split('\n').map((l) => l.replace(/\s+$/, ''))
  const rules = lines.flatMap((l, i) => (/^─{10,}$/.test(l) ? [i] : []))
  if (rules.length < 2) return null
  const top = rules[rules.length - 2]!
  const draft = lines.slice(top + 1, rules[rules.length - 1]!)
  return draft.length > 0 && PROMPT_RE.test(draft[0]!) ? { above: lines.slice(0, top), draft } : null
}

// One line; the UI cuts it to the button width after the secrets are hidden.
function clipLabel(s: string): string {
  return s.replace(/\s+/g, ' ').trim()
}

type Draft = Omit<MenuDialog, 'kind' | 'fingerprint' | 'text'>

function lastNonBlank(lines: readonly string[]): string {
  for (let i = lines.length - 1; i >= 0; i--) if (lines[i]!.trim() !== '') return lines[i]!
  return ''
}

function slashEcho(above: readonly string[], name: string): boolean {
  return new RegExp(`^❯[ \\u00a0]/${name}$`).test(lastNonBlank(above))
}

// ── Model picker ────────────────────────────────────────────────────────

const MODEL_FOOTER = '↑/↓ to navigate · s to use this session only · enter to save · esc to cancel'
const MODEL_TAIL: readonly RegExp[] = [
  /^▸\s+More models$/,
  /^\S \S.* effort.* ←\/→ to adjust$/,
  /^Use \/fast to turn on fast mode \([^()]{1,40}\)\.$/,
]

function matchModelPicker(s: Screen): Draft | null {
  const c = s.content
  if (c.length < 5 || !slashEcho(s.above, 'model')) return null
  if (c[0]!.trim() !== 'Select model') return null
  if (c[1]!.trim() !== 'Your pick is the default for new sessions. For other models, use --model.') return null
  const options: DialogOption[] = []
  let cursor = -1
  let i = 2
  for (; i < c.length; i++) {
    const m = /^\s*(❯\s+)?(\d)\.\s{2,}(\S.*)$/.exec(c[i]!)
    if (!m) break
    if (Number(m[2]) !== options.length + 1) return null
    if (m[1] !== undefined) {
      if (cursor !== -1) return null
      cursor = options.length
    }
    const cols = m[3]!.split(/\s{2,}/)
    const current = /\s✔$/.test(cols[0]!)
    const name = cols[0]!.replace(/\s*✔$/, '')
    const about = (cols[1] ?? '').split(' · ')[0]!.trim()
    const isDefault = /^Default\b/.test(name)
    const shown = isDefault ? (about.length > 0 ? `По умолчанию: ${about}` : 'По умолчанию') : name
    options.push({
      label: clipLabel(current ? `${shown} (сейчас)` : shown),
      raw: isDefault ? `${name} ${about}` : name,
    })
  }
  if (options.length < 2 || options.length > MAX_OPTIONS || cursor === -1) return null
  // The optional lines, each at most once and in this order, then the footer.
  let t = 0
  for (; i < c.length - 1; i++) {
    const line = c[i]!.trim()
    while (t < MODEL_TAIL.length && !MODEL_TAIL[t]!.test(line)) t++
    if (t === MODEL_TAIL.length) return null
    t++
  }
  if (i !== c.length - 1 || c[i]!.trim() !== MODEL_FOOTER) return null
  return {
    signature: 'model-picker',
    question: 'Какую модель включить',
    options,
    cursor,
    axis: 'vertical',
    risk: 'neutral',
    escCloses: true,
  }
}

// ── «Switch model?» ─────────────────────────────────────────────────────

const SWITCH_CACHED =
  /^Your next response will be slower and use more tokens This conversation is cached for the current model\. Switching to (\S.{0,60}) means the full history gets re-read\.$/
// The other subtitle: the window was raised by somebody's hook, and what
// follows are the hook's own words. They are shown, never interpreted.
const SWITCH_HOOK = /^A PreModelSwitch hook asked you to confirm\b[.:]?\s*(.*)$/
const SWITCH_FOOTER = 'enter to confirm · esc to cancel'
const MAX_HOOK_WORDS = 600

// A narrow pane breaks any line of this window, so each part is joined first.
function matchModelSwitch(s: Screen): Draft | null {
  const c = s.content.map((l) => l.trim())
  if (c.length < 5 || !/^❯[ \u00a0]\/model(?:[ \u00a0]+\S.*)?$/.test(lastNonBlank(s.above))) return null
  if (c[0] !== 'Switch model?' || c[c.length - 1]!.toLowerCase() !== SWITCH_FOOTER) return null
  const rows = c.slice(1, -1)
  const first = rows.findIndex((l) => /^(?:❯\s+)?1\.\s/.test(l))
  if (first < 1) return null

  const found: string[] = []
  let cursor = -1
  for (const row of rows.slice(first)) {
    const m = /^(❯\s+)?(\d)\.\s+(\S.*)$/.exec(row)
    if (!m) {
      // The rest of an option that did not fit in one line.
      if (row.startsWith('❯')) return null
      found[found.length - 1] += ` ${row}`
      continue
    }
    if (Number(m[2]) !== found.length + 1) return null
    if (m[1] !== undefined) {
      if (cursor !== -1) return null
      cursor = found.length
    }
    found.push(m[3]!)
  }
  const [yes, no] = found
  const model = /^Yes, switch to (\S.{0,60})$/.exec(yes ?? '')?.[1]
  if (found.length !== 2 || yes === undefined || model === undefined || no !== 'No, go back' || cursor === -1) return null

  const words = rows.slice(0, first).join(' ')
  const cached = SWITCH_CACHED.exec(words)
  const hook = SWITCH_HOOK.exec(words)
  if (cached ? cached[1] !== model : hook === null) return null
  const said = hook?.[1] ?? ''
  if (said.length > MAX_HOOK_WORDS) return null
  return {
    signature: 'model-switch',
    question: cached
      ? `Сменить модель на ${model}? Весь разговор прочитается заново: следующий ответ будет медленнее и потратит больше токенов.`
      : `Сменить модель на ${model}? Подтвердить просит хук PreModelSwitch.`,
    ...(said !== '' ? { detail: said } : {}),
    options: [
      { label: `Да, включить ${model}`, raw: yes },
      { label: 'Нет, оставить как есть', raw: no },
    ],
    cursor,
    axis: 'vertical',
    risk: 'neutral',
    escCloses: true,
  }
}

// ── Effort picker ───────────────────────────────────────────────────────

const EFFORT_FOOTER = '←/→ to adjust · s to use this session only · enter to save · esc to cancel'
const EFFORT_WORD = '(?:low|medium|high|xhigh|max)'

function matchEffortPicker(s: Screen): Draft | null {
  const c = s.content
  if ((c.length !== 5 && c.length !== 6) || !slashEcho(s.above, 'effort')) return null
  if (c[0]!.trim() !== 'Effort') return null
  if (!/^Faster\s+Smarter$/.test(c[1]!.trim())) return null
  // The slider, then a toggle of its own («Ultracode  off», switched by Tab).
  const slider = /^(\s+)(─*)▲─*(?:\s{2,}\S.{0,40})?$/.exec(c[2]!)
  if (!slider || !/─{4}/.test(c[2]!)) return null
  if (!new RegExp(`^\\s+${EFFORT_WORD}(?:\\s+${EFFORT_WORD})+(?:\\s+tab to toggle)?$`).test(c[3]!)) return null
  if (c.length === 6 && !/^[A-Za-z][A-Za-z ,.'()-]{0,80}$/.test(c[4]!.trim())) return null
  if (c[c.length - 1]!.trim() !== EFFORT_FOOTER) return null

  const marker = slider[1]!.length + slider[2]!.length
  const options: DialogOption[] = []
  let cursor = -1
  const seen = new Set<string>()
  for (const m of c[3]!.matchAll(new RegExp(`\\b${EFFORT_WORD}\\b`, 'g'))) {
    const word = m[0]
    if (seen.has(word)) return null
    seen.add(word)
    const here = marker >= m.index && marker < m.index + word.length
    if (here) cursor = options.length
    options.push({ label: here ? `${word} (сейчас)` : word, raw: word })
  }
  if (options.length < 2 || cursor === -1) return null
  return {
    signature: 'effort-picker',
    question: 'Насколько глубоко думать над задачами',
    options,
    cursor,
    axis: 'horizontal',
    risk: 'neutral',
    escCloses: true,
  }
}

// ── Resume picker ───────────────────────────────────────────────────────

const RESUME_FOOTER =
  'space to preview · enter to resume · ctrl+a to show all projects · ctrl+b to only show current branch · ' +
  'ctrl+r to rename · ctrl+e to archive · esc to close'
// «22 minutes ago · main · 330.3KB»
const RESUME_META_RE = /^\s+\S.* · .*\d\s?(?:B|KB|MB|GB)$/

function matchResumePicker(s: Screen): Draft | null {
  const c = s.content
  if (c.length < 5 || !slashEcho(s.above, 'resume')) return null
  if (c[0]!.trim() !== 'Resume session') return null
  // An empty search field: with a query typed the list is somebody's search.
  if (c[1]!.trim() !== '⌕ type to search') return null
  let i = 2
  // One group line (the project) may stand before the list.
  if (i + 1 < c.length && !RESUME_META_RE.test(c[i + 1]!)) i++
  const options: DialogOption[] = []
  const metas: string[][] = []
  let cursor = -1
  while (i + 1 < c.length && RESUME_META_RE.test(c[i + 1]!)) {
    const m = /^\s{2}(❯ | {2})(\S.*)$/.exec(c[i]!)
    if (!m) return null
    if (m[1] === '❯ ') {
      if (cursor !== -1) return null
      cursor = options.length
    }
    options.push({ label: clipLabel(m[2]!), raw: m[2]! })
    metas.push(c[i + 1]!.trim().split(' · '))
    i += 2
  }
  // The fingerprint takes the second line too, or two conversations with one
  // title could swap places unnoticed. The age is left out (it ticks), and so
  // is the size (it grows while that conversation runs) unless title and
  // branch together still name two rows.
  const keys = options.map((o, k) => `${o.raw}\n${metas[k]!.slice(1, -1).join(' · ')}`)
  for (let k = 0; k < options.length; k++) {
    const twin = keys.indexOf(keys[k]!) !== k || keys.lastIndexOf(keys[k]!) !== k
    options[k]!.raw = twin ? `${keys[k]}\n${metas[k]![metas[k]!.length - 1]}` : keys[k]!
  }
  if (options.length < 1 || options.length > MAX_OPTIONS || cursor === -1) return null
  const footer = c.slice(i).map((l) => l.trim()).join(' ')
  if (footer !== RESUME_FOOTER) return null
  return {
    signature: 'resume-picker',
    question: 'Какой разговор продолжить',
    options,
    cursor,
    axis: 'vertical',
    risk: 'neutral',
    escCloses: true,
  }
}

// ── Folder trust and the bypass warning ─────────────────────────────────

const CONFIRM_FOOTER = 'enter to confirm · esc to cancel'

// Two fixed options, exactly one under the cursor.
function twoOptions(
  lines: readonly string[],
  first: { screen: string; label: string },
  second: { screen: string; label: string },
): { options: DialogOption[]; cursor: number } | null {
  if (lines.length !== 2) return null
  const parse = (line: string, want: string): boolean | null => {
    const m = /^\s*(❯ )?(\S.*)$/.exec(line)
    if (!m || m[2] !== want) return null
    return m[1] !== undefined
  }
  const a = parse(lines[0]!, first.screen)
  const b = parse(lines[1]!, second.screen)
  if (a === null || b === null || a === b) return null
  return {
    options: [
      { label: first.label, raw: first.screen },
      { label: second.label, raw: second.screen },
    ],
    cursor: a ? 0 : 1,
  }
}

function nothingAbove(s: Screen): boolean {
  return s.above.every((l) => l.trim() === '')
}

function matchFolderTrust(s: Screen): Draft | null {
  const c = s.content.map((l) => l.trim())
  if (c.length < 6 || !nothingAbove(s)) return null
  if (c[0] !== 'Trust this folder?') return null
  if (c[c.length - 1] !== CONFIRM_FOOTER) return null
  const note = c.length - 4
  if (c[note] !== 'Files here can run code without asking. Learn more') return null
  // A long path wraps over several lines.
  const folder = c.slice(1, note).join('')
  if (!/^[/~]/.test(folder) || folder.length > 400) return null
  const opts = twoOptions(
    s.content.slice(-3, -1),
    { screen: 'No, exit', label: 'Нет, выйти' },
    { screen: 'Yes, I trust this folder', label: 'Да, доверяю этой папке' },
  )
  if (!opts) return null
  return {
    signature: 'folder-trust',
    question: 'Доверять ли этой папке',
    detail: folder,
    ...opts,
    axis: 'vertical',
    risk: 'grants',
    escCloses: false,
  }
}

const BYPASS_TITLE = 'WARNING: Claude Code running in Bypass Permissions mode'
const BYPASS_PROSE =
  'In Bypass Permissions mode, Claude Code will not ask for your approval before running potentially dangerous commands. ' +
  'This mode should only be used in a sandboxed container/VM that has restricted internet access and can easily be restored if damaged. ' +
  'By proceeding, you accept all responsibility for actions taken while running in Bypass Permissions mode. ' +
  'https://code.claude.com/docs/en/security'

function matchBypassWarning(s: Screen): Draft | null {
  const c = s.content.map((l) => l.trim())
  if (c.length < 5 || !nothingAbove(s)) return null
  if (c[0] !== BYPASS_TITLE) return null
  if (c[c.length - 1] !== CONFIRM_FOOTER) return null
  if (c.slice(1, -3).join(' ') !== BYPASS_PROSE) return null
  const opts = twoOptions(
    s.content.slice(-3, -1),
    { screen: 'No, exit', label: 'Нет, выйти' },
    { screen: 'Yes, I accept', label: 'Да, принимаю' },
  )
  if (!opts) return null
  return {
    signature: 'bypass-warning',
    question: 'Включить ли режим без подтверждений',
    ...opts,
    axis: 'vertical',
    risk: 'grants',
    escCloses: false,
  }
}

// The versioned table. Order does not matter: the titles differ.
const SIGNATURES: ReadonlyArray<(s: Screen) => Draft | null> = [
  matchModelPicker,
  matchModelSwitch,
  matchEffortPicker,
  matchResumePicker,
  matchFolderTrust,
  matchBypassWarning,
]

/**
 * Classify one capture of the pane.
 *
 * @param paneText Visible text of the pane, without colour codes.
 * @param paneId   Which pane it is; part of every fingerprint.
 */
export function detectDialog(paneText: string, paneId = ''): Detection {
  const s = splitScreen(paneText)
  if (s.composer || s.content.length === 0) return { kind: 'none' }
  // Only the very last line: the same words quoted inside a dialog (in a
  // command it asks about) must not hide the dialog.
  const lastLine = s.content[s.content.length - 1]!
  if (COMPOSER_FOOTER.some((f) => lastLine.includes(f))) return { kind: 'none' }
  const bottom = s.content.slice(-HINT_LINES).join('\n')
  // A menu stands under a rule drawn across the whole pane: no line of it is
  // wider than the rule.
  const framed = s.ruleWidth > 0 && s.content.every((l) => l.length <= s.ruleWidth)

  const text = s.block.slice(-MAX_SCREEN_LINES).join('\n').replace(/^\n+/, '')
  for (const match of framed ? SIGNATURES : []) {
    const draft = match(s)
    if (draft) {
      return {
        kind: 'menu',
        ...draft,
        text,
        fingerprint: fingerprintOf([
          paneId,
          draft.signature,
          draft.detail ?? '',
          ...draft.options.map((o) => o.raw),
        ]),
      }
    }
  }

  if (!HINTS.some((h) => h.test(bottom))) return { kind: 'none' }
  // Cursor and counters are left out, so a blinking screen stays one dialog.
  const normalised = s.content.map((l) => l.replace(/❯/g, ' ').replace(/\d+/g, '#').replace(/\s+/g, ' ').trim())
  return {
    kind: 'screen',
    text,
    fingerprint: fingerprintOf([paneId, 'screen', ...normalised]),
  }
}
