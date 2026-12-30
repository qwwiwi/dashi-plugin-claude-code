// Live message renderer: pure functions that turn a turn segment (sentences
// and human-readable steps) into the texts sent to Telegram.
//
// Three views of one segment:
//   * working      HTML, edited in place while the agent works;
//   * folded rich  one closed <details> line that opens on a tap;
//   * folded HTML  fallback when rich messages are unavailable.
//
// Safety contract: nothing from a tool call reaches the text except a Bash /
// Agent `description` that passed `isHumanStep` (Russian, short, no command,
// path, file name, id or address). Everything else maps to a fixed Russian
// label picked by the tool name (for Read, also by the file extension).
// Every string also goes through `redactSecrets` before it is escaped.

import { redactSecrets } from '../safety/redact.js'

export interface LiveSentenceItem {
  readonly kind: 'sentence'
  readonly text: string
}

export interface LiveStepItem {
  readonly kind: 'step'
  readonly label: string
  readonly state: 'running' | 'done'
  // How many consecutive tool calls this line stands for (a repeated label is
  // shown once with the count in brackets).
  readonly count: number
  // Tool calls made by a helper (subagent) under this step.
  readonly subActions: number
}

export type LiveItem = LiveSentenceItem | LiveStepItem

export interface LiveSegmentView {
  readonly startedAtMs: number
  readonly items: ReadonlyArray<LiveItem>
  // Steps older than the ones kept in `items`: counted, not listed.
  readonly earlierSteps?: number
}

export const INTERRUPTED_TEXT = '<i>Ход работы прерван перезапуском</i>'

// Telegram caps a plain message at 4096 characters; leave headroom for the
// HTML validator. A rich message allows 32768 UTF-8 bytes and Cyrillic takes
// two bytes per character.
const HTML_MAX_CHARS = 4000
const RICH_MAX_CHARS = 15000

// ─────────────────────────────────────────────────────────────────────
// Russian counters
// ─────────────────────────────────────────────────────────────────────

export function pluralRu(n: number, one: string, few: string, many: string): string {
  const abs = Math.abs(Math.trunc(n))
  const mod100 = abs % 100
  const mod10 = abs % 10
  if (mod100 >= 11 && mod100 <= 14) return many
  if (mod10 === 1) return one
  if (mod10 >= 2 && mod10 <= 4) return few
  return many
}

export function stepsCount(n: number): string {
  return `${n} ${pluralRu(n, 'шаг', 'шага', 'шагов')}`
}

function actionsCount(n: number): string {
  return `${n} ${pluralRu(n, 'действие', 'действия', 'действий')}`
}

export function formatDuration(ms: number): string {
  const totalSec = Math.max(1, Math.floor(ms / 1000))
  if (totalSec < 60) return `${totalSec} сек`
  const totalMin = Math.floor(totalSec / 60)
  if (totalMin < 60) return `${totalMin} мин`
  const hours = Math.floor(totalMin / 60)
  const minutes = totalMin % 60
  return minutes === 0 ? `${hours} ч` : `${hours} ч ${minutes} мин`
}

export function totalSteps(items: ReadonlyArray<LiveItem>): number {
  let n = 0
  for (const item of items) if (item.kind === 'step') n += item.count
  return n
}

// ─────────────────────────────────────────────────────────────────────
// Step labels
// ─────────────────────────────────────────────────────────────────────

/**
 * The masking applied before anything is rendered. The plugin passes the one
 * it uses for ordinary replies (secret patterns plus the exact values of our
 * own secrets); the default knows the patterns only.
 */
export type Redact = (text: string) => string

const LABEL_MAX_CHARS = 80
const CYRILLIC_RE = /[А-Яа-яЁё]/
// Characters that only a command, a path, an assignment or markup needs.
const FORBIDDEN_CHARS_RE = /[\n\r\t/\\`=$@~|;&{}[\]<>*#^№]/
// A run that long is a token, a hash or an identifier, never a word.
const LONG_RUN_RE = /[\p{L}\p{N}_]{24,}/u
// Three digits in a row: an id, a phone, a port, a date stamp. A small count
// («3 отчёта», «12 писем») stays.
const DIGIT_RUN_RE = /\d{3,}/
// Letters and digits in one token, in any alphabet (a commit hash, a job id,
// «абв123», «Д-17»).
const MIXED_TOKEN_RE = /(?=[\p{L}\p{N}_-]*\p{N})(?=[\p{L}\p{N}_-]*\p{L})[\p{L}\p{N}_-]{2,}/u
// name.ext / host.tld in any alphabet: a file name or an address.
const DOTTED_NAME_RE = /[\p{L}\p{N}_-]+\.[\p{L}\p{N}]{1,10}/u
// Dotted numbers: an IP address or a version.
const DOTTED_NUMBER_RE = /\d+\.\d+/
// A command-line flag.
const FLAG_RE = /(^|\s)--?[A-Za-z]/
// Two Latin words in a row read as a command («git status», «npm run build»);
// one Latin word is a product name.
const LATIN_PHRASE_RE = /[A-Za-z]{2,}[\s-]+[A-Za-z]{2,}/
// Words that announce a credential: what follows them is not for the screen.
const CREDENTIAL_WORD_RE =
  /(?<!\p{L})(парол|токен|секрет|ключ(?!\p{L}{3})|password|passwd|token|secret|credential)/iu

/** True when `text` reads as a human step in Russian and carries nothing technical. */
export function isHumanStep(text: string, redact: Redact = redactSecrets): boolean {
  return isHumanText(text, LABEL_MAX_CHARS, redact)
}

function isHumanText(text: string, maxChars: number, redact: Redact): boolean {
  if (text.length === 0 || text.length > maxChars) return false
  if (!CYRILLIC_RE.test(text)) return false
  if (FORBIDDEN_CHARS_RE.test(text)) return false
  if (LONG_RUN_RE.test(text)) return false
  if (DIGIT_RUN_RE.test(text)) return false
  if (MIXED_TOKEN_RE.test(text)) return false
  if (DOTTED_NAME_RE.test(text)) return false
  if (DOTTED_NUMBER_RE.test(text)) return false
  if (FLAG_RE.test(text)) return false
  if (LATIN_PHRASE_RE.test(text)) return false
  if (CREDENTIAL_WORD_RE.test(text)) return false
  // A masking hit means the text carried a secret-shaped string or the exact
  // value of one of our secrets.
  if (redact(text) !== text) return false
  return true
}

// ─────────────────────────────────────────────────────────────────────
// Sentences (text the model shows between tool calls)
// ─────────────────────────────────────────────────────────────────────

const SENTENCE_MAX_CHARS = 220
const SENTENCE_MAX_COUNT = 2
const FENCED_CODE_RE = /```[\s\S]*?(```|$)/g
const INLINE_CODE_RE = /`[^`\n]*`/g
const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/\S+/gi
// Markdown marks that carry no meaning in a one-line sentence.
const MARKDOWN_MARKS_RE = /[*_#>]+/g
const SENTENCE_SPLIT_RE = /(?<=[.!?…])\s+/

/**
 * Turn displayed model text into at most two short human sentences, or
 * `undefined` when nothing safe is left. Code, links and markup are stripped
 * first; a sentence that still carries anything technical (a path, a file
 * name, an id, an address, a flag, a secret) is dropped whole, never patched.
 */
export function sentenceFromText(raw: string, redact: Redact = redactSecrets): string | undefined {
  const plain = raw
    .replace(FENCED_CODE_RE, ' ')
    .replace(INLINE_CODE_RE, ' ')
    .replace(URL_RE, ' ')
    .replace(MARKDOWN_MARKS_RE, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (plain.length === 0) return undefined
  const kept: string[] = []
  for (const part of plain.split(SENTENCE_SPLIT_RE).slice(0, SENTENCE_MAX_COUNT)) {
    const sentence = part.trim()
    if (isHumanText(sentence, Number.MAX_SAFE_INTEGER, redact)) kept.push(sentence)
  }
  if (kept.length === 0) return undefined
  let text = kept.join(' ')
  if (text.length > SENTENCE_MAX_CHARS && kept.length > 1) text = kept[0] ?? text
  if (text.length > SENTENCE_MAX_CHARS) {
    const cut = text.slice(0, SENTENCE_MAX_CHARS - 1)
    const space = cut.lastIndexOf(' ')
    text = `${(space > 0 ? cut.slice(0, space) : cut).replace(/[\s,;:—–-]+$/, '')}…`
  }
  return text
}

function humanDescription(toolInput: Record<string, unknown>, redact: Redact): string | undefined {
  const raw = toolInput.description
  if (typeof raw !== 'string') return undefined
  const text = raw.trim()
  return isHumanStep(text, redact) ? text : undefined
}

const FIXED_LABELS: Readonly<Record<string, string>> = {
  Edit: 'Правлю файл',
  Write: 'Правлю файл',
  MultiEdit: 'Правлю файл',
  NotebookEdit: 'Правлю файл',
  WebFetch: 'Читаю страницу',
  WebSearch: 'Ищу в интернете',
  TaskCreate: 'Записать задачу',
  TaskUpdate: 'Обновляю задачу',
  TodoWrite: 'Обновляю план',
  Skill: 'Открываю инструкцию',
  Grep: 'Ищу в файлах',
  Glob: 'Ищу в файлах',
  ToolSearch: 'Подключаю инструменты',
}

export const STEP_LABEL_COMMAND = 'Выполняю команду'
export const STEP_LABEL_HELPER = 'Поручаю помощнику'
export const STEP_LABEL_UNKNOWN = 'Выполняю действие'
export const STEP_LABEL_COMPACT = 'Сжимаю контекст'

export function isHelperTool(toolName: string): boolean {
  return toolName === 'Agent' || toolName === 'Task'
}

const IMAGE_FILE_RE = /\.(png|jpe?g|gif|webp|heic|bmp)$/i

// Only the extension picks the label; the path itself is never shown.
function readLabel(toolInput: Record<string, unknown>): string {
  const file = toolInput.file_path
  return typeof file === 'string' && IMAGE_FILE_RE.test(file) ? 'Смотрю снимок' : 'Читаю файл'
}

// ─────────────────────────────────────────────────────────────────────
// MCP tools: mcp__<server>__<action>
// ─────────────────────────────────────────────────────────────────────

export interface McpToolName {
  readonly server: string
  readonly action: string
}

export function parseMcpTool(toolName: string): McpToolName | undefined {
  // Dot-all: a line break in the name must not send the match back over every «__».
  const match = /^mcp__(.+?)__(.+)$/s.exec(toolName)
  const server = match?.[1]
  const action = match?.[2]
  return server !== undefined && action !== undefined ? { server, action } : undefined
}

// `other` changes something but has no label of its own: it stays neutral.
type Verb = 'read' | 'create' | 'update' | 'delete' | 'send' | 'other'

const VERBS: ReadonlyMap<string, Verb> = new Map<string, Verb>([
  ['get', 'read'],
  ['list', 'read'],
  ['read', 'read'],
  ['search', 'read'],
  ['create', 'create'],
  ['add', 'create'],
  ['start', 'create'],
  ['set', 'update'],
  ['update', 'update'],
  ['edit', 'update'],
  ['delete', 'delete'],
  ['remove', 'delete'],
  ['send', 'send'],
  ['notify', 'send'],
  ['issue', 'other'],
  ['publish', 'other'],
  ['pay', 'other'],
  ['cancel', 'other'],
  ['trash', 'other'],
  ['clear', 'other'],
  ['revoke', 'other'],
  ['topup', 'other'],
])

const VERB_LABELS: Readonly<Record<Verb, string>> = {
  read: 'Смотрю данные',
  create: 'Создаю',
  update: 'Обновляю',
  delete: 'Удаляю',
  send: 'Отправляю сообщение',
  other: STEP_LABEL_UNKNOWN,
}

// `take_screenshot`, `query-docs`, `createRecord` → lower-case words.
function actionWords(action: string): string[] {
  return action
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 0)
}

// A change must never pass for a lookup, so a changing verb beats a reading
// word that may be a noun (`mailing_list_send`). The first changing verb wins.
function actionVerb(words: ReadonlyArray<string>): Verb | undefined {
  const verbs = words.map((word) => VERBS.get(word)).filter((verb): verb is Verb => verb !== undefined)
  const change = verbs.find((verb) => verb !== 'read')
  if (change === undefined) return verbs[0]
  const first = words[0] ?? ''
  if (VERBS.get(first) !== 'read') return change
  // `get_or_create` does both.
  if (words.includes('or') || words.includes('and')) return change
  // `get_send_status` reads, it sends nothing.
  if (first === 'get' || first === 'read') return 'read'
  // `list_remove` is a removal or a list of removals: claim neither.
  return 'other'
}

const AGENT_JOBS_LABELS: ReadonlyMap<string, string> = new Map([
  ['job_start', 'Запускаю джобу'],
  ['job_result', 'Читаю отчёт джобы'],
  ['job_list', 'Смотрю, как идут джобы'],
  ['job_status', 'Смотрю, как идут джобы'],
  ['job_stop', 'Ставлю джобу на паузу'],
  ['job_resume', 'Продолжаю джобу'],
  ['memory_search', 'Ищу в памяти'],
  ['memory_write', 'Записываю в память'],
  ['check_mark', 'Отмечаю проверку'],
])

function agentJobsLabel(action: string, verb: Verb | undefined): string | undefined {
  if (action.startsWith('job_outcome')) return verb === 'read' ? 'Смотрю итоги джоб' : 'Отмечаю итог джобы'
  if (action.startsWith('milestone_')) return verb === 'read' ? 'Смотрю план работ' : 'Обновляю план работ'
  return AGENT_JOBS_LABELS.get(action)
}

// One server for everything (`dashi-gbrain`) or one per area
// (`dashi-gbrain-tasks`, `-swarm`, …).
function gbrainLabel(server: string, words: ReadonlyArray<string>): string | undefined {
  const verb = actionVerb(words)
  if (words.includes('ack')) return 'Отмечаю письмо агента прочитанным'
  if (words.includes('notify')) return 'Пишу другому агенту'
  const lookup = verb === undefined || verb === 'read'
  if (lookup && (server.endsWith('-recall') || words.includes('recall'))) return 'Ищу в памяти'
  if (server.endsWith('-tasks') || words.includes('task') || words.includes('tasks')) {
    return verb === 'read' ? 'Смотрю задачи' : 'Обновляю задачи'
  }
  if (server.endsWith('-swarm') || words.includes('swarm')) {
    return verb === 'send' ? 'Пишу другому агенту' : undefined
  }
  // A removal or a verb without a label: left to the generic verb labels.
  if (verb === 'delete' || verb === 'other') return undefined
  return verb === 'read' ? 'Ищу в памяти' : 'Записываю в память'
}

// A server with a reading label, a writing label and one for anything else.
function readWriteLabel(verb: Verb | undefined, read: string, write: string, other: string): string {
  if (verb === undefined || verb === 'other') return other
  if (verb === 'delete' || verb === 'send') return VERB_LABELS[verb]
  return verb === 'read' ? read : write
}

const DOCS_SERVER_RE = /(^|[-_])(docs|documentation|context7)($|[-_])/

// A documentation server also edits documents: only a lookup is «reading».
function isDocsLookup(action: string, words: ReadonlyArray<string>): boolean {
  const verb = actionVerb(words)
  if (verb !== undefined) return verb === 'read'
  return words[0] === 'query' || words[0] === 'fetch' || action === 'resolve-library-id'
}

// Labels for the servers we know. General words only: the plugin is public.
function knownServerLabel({ server, action }: McpToolName, words: ReadonlyArray<string>): string | undefined {
  if (server === 'agent-jobs') return agentJobsLabel(action, actionVerb(words))
  if (server === 'dashi-gbrain' || server.startsWith('dashi-gbrain-')) return gbrainLabel(server, words)
  if (server === 'aos-crm') {
    return readWriteLabel(actionVerb(words), 'Смотрю карточку в CRM', 'Обновляю CRM', 'Работаю с CRM')
  }
  if (server === 'claude-artifacts') {
    return readWriteLabel(actionVerb(words), 'Смотрю артефакты', 'Обновляю артефакты', 'Работаю с артефактами')
  }
  if (server === 'loore') return actionVerb(words) === 'read' ? 'Собираю данные через Loore' : 'Работаю с Loore'
  if (server === 'mobile') {
    const verb = actionVerb(words)
    const looks = words.includes('screenshot') && (verb === undefined || verb === 'read')
    return looks ? 'Смотрю снимок' : 'Работаю с телефоном'
  }
  if (DOCS_SERVER_RE.test(server) && isDocsLookup(action, words)) return 'Читаю документацию'
  return undefined
}

// Never the server or action name (the product name «Loore» aside): a known
// server, else the verb, else generic.
function mcpLabel(tool: McpToolName): string {
  const words = actionWords(tool.action)
  const known = knownServerLabel(tool, words)
  if (known !== undefined) return known
  const verb = actionVerb(words)
  return verb !== undefined ? VERB_LABELS[verb] : STEP_LABEL_UNKNOWN
}

/**
 * The line shown for one tool call. Reads `description` of Bash / Agent only
 * and only when it passes `isHumanStep`, and the extension of a Read path;
 * never shows the command, a file name, an id or the tool output.
 */
export function stepLabel(
  toolName: string,
  toolInput: Record<string, unknown>,
  redact: Redact = redactSecrets,
): string {
  if (toolName === 'Bash') return humanDescription(toolInput, redact) ?? STEP_LABEL_COMMAND
  if (isHelperTool(toolName)) return humanDescription(toolInput, redact) ?? STEP_LABEL_HELPER
  if (toolName === 'Read') return readLabel(toolInput)
  // Own keys only: a tool named `constructor` must not pick up the prototype.
  const fixed = Object.hasOwn(FIXED_LABELS, toolName) ? FIXED_LABELS[toolName] : undefined
  if (fixed !== undefined) return fixed
  const mcp = parseMcpTool(toolName)
  return mcp !== undefined ? mcpLabel(mcp) : STEP_LABEL_UNKNOWN
}

// ─────────────────────────────────────────────────────────────────────
// Escaping
// ─────────────────────────────────────────────────────────────────────

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function safeHtmlWith(text: string, redact: Redact): string {
  return escapeHtml(redact(oneLine(text)))
}

// Rich messages are parsed as markdown with inline HTML: neutralise both.
function safeMarkdownWith(text: string, redact: Redact): string {
  const escaped = escapeHtml(redact(oneLine(text))).replace(/([\\*_[\]`~|])/g, '\\$1')
  // A paragraph must not start a markdown block (heading, quote, list).
  return escaped.replace(/^(#|\+|-|\d+[.)])/, '\\$1')
}

function stepText(item: LiveStepItem): string {
  let text = item.label
  if (item.count > 1) text += ` (${item.count})`
  if (item.subActions > 0) text += ` · помощник: ${actionsCount(item.subActions)}`
  return text
}

// ─────────────────────────────────────────────────────────────────────
// Views
// ─────────────────────────────────────────────────────────────────────

// Render with the oldest `dropped` items summarised, growing `dropped` until
// the text fits. The newest part of a long turn is what the owner wants.
function fitToLimit(
  view: LiveSegmentView,
  limit: number,
  render: (shown: ReadonlyArray<LiveItem>, droppedSteps: number, anyDropped: boolean) => string,
): string {
  const items = view.items
  // Steps the segment no longer keeps one by one count as dropped from the start.
  const earlier = view.earlierSteps ?? 0
  let dropped = 0
  for (;;) {
    const hidden = items.slice(0, dropped)
    const text = render(items.slice(dropped), earlier + totalSteps(hidden), earlier > 0 || dropped > 0)
    if (text.length <= limit || dropped >= items.length) return text.slice(0, limit)
    dropped += Math.max(1, Math.ceil((items.length - dropped) / 8))
  }
}

function earlierLine(droppedSteps: number): string {
  return droppedSteps > 0 ? `… раньше: ${stepsCount(droppedSteps)}` : '…'
}

/** Every step of the segment: the ones shown and the ones only counted. */
export function viewSteps(view: LiveSegmentView): number {
  return (view.earlierSteps ?? 0) + totalSteps(view.items)
}

/** The message while the agent works (HTML parse mode). */
export function renderWorking(
  view: LiveSegmentView,
  nowMs: number,
  redact: Redact = redactSecrets,
  phraseHtml?: string,
): string {
  const safeHtml = (text: string): string => safeHtmlWith(text, redact)
  const steps = viewSteps(view)
  if (steps === 0 && phraseHtml !== undefined) return phraseHtml
  const elapsed = formatDuration(nowMs - view.startedAtMs)
  const phrase = phraseHtml ?? 'работаю'
  const footer = steps > 0
    ? `<i>${phrase} · ${stepsCount(steps)} · ${elapsed}</i>`
    : `<i>${phrase} · ${elapsed}</i>`

  return fitToLimit(view, HTML_MAX_CHARS, (shown, droppedSteps, anyDropped) => {
    const lines: string[] = []
    if (anyDropped) lines.push(`<i>${earlierLine(droppedSteps)}</i>`)
    let doneRun: LiveStepItem[] = []
    const flushDone = (): void => {
      if (doneRun.length === 0) return
      const count = doneRun.reduce((sum, s) => sum + s.count, 0)
      const body = doneRun.map((s) => `✓ ${safeHtml(stepText(s))}`).join('\n')
      lines.push(`<blockquote expandable><b>${stepsCount(count)}</b>\n${body}</blockquote>`)
      doneRun = []
    }
    for (const item of shown) {
      if (item.kind === 'step' && item.state === 'done') {
        doneRun.push(item)
        continue
      }
      flushDone()
      if (item.kind === 'sentence') lines.push(safeHtml(item.text))
      else lines.push(`<i>▸ ${safeHtml(stepText(item))}</i>`)
    }
    flushDone()
    lines.push('', footer)
    return lines.join('\n')
  })
}

function foldedTitle(view: LiveSegmentView, nowMs: number): string {
  const steps = viewSteps(view)
  const elapsed = formatDuration(nowMs - view.startedAtMs)
  return steps > 0 ? `Ход работы: ${stepsCount(steps)}, ${elapsed}` : `Ход работы: ${elapsed}`
}

/** The folded message as a rich (markdown) body: one closed details line. */
export function renderFoldedRich(view: LiveSegmentView, nowMs: number, redact: Redact = redactSecrets): string {
  const safeHtml = (text: string): string => safeHtmlWith(text, redact)
  const safeMarkdown = (text: string): string => safeMarkdownWith(text, redact)
  const title = foldedTitle(view, nowMs)
  return fitToLimit(view, RICH_MAX_CHARS, (shown, droppedSteps, anyDropped) => {
    const blocks: string[] = []
    if (anyDropped) blocks.push(earlierLine(droppedSteps))
    let list: string[] = []
    const flushList = (): void => {
      if (list.length === 0) return
      blocks.push(list.join('\n'))
      list = []
    }
    for (const item of shown) {
      if (item.kind === 'step') {
        list.push(`- ${safeMarkdown(stepText(item))}`)
        continue
      }
      flushList()
      blocks.push(safeMarkdown(item.text))
    }
    flushList()
    return [`<details><summary>${safeHtml(title)}</summary>`, ...blocks, '</details>'].join('\n\n')
  })
}

/** The folded message as plain HTML: a bold header and one expandable quote. */
export function renderFoldedHtml(view: LiveSegmentView, nowMs: number, redact: Redact = redactSecrets): string {
  const safeHtml = (text: string): string => safeHtmlWith(text, redact)
  const title = foldedTitle(view, nowMs)
  return fitToLimit(view, HTML_MAX_CHARS, (shown, droppedSteps, anyDropped) => {
    const lines: string[] = []
    if (anyDropped) lines.push(earlierLine(droppedSteps))
    for (const item of shown) {
      lines.push(item.kind === 'step' ? `✓ ${safeHtml(stepText(item))}` : safeHtml(item.text))
    }
    const header = `<b>${safeHtml(title)}</b>`
    if (lines.length === 0) return header
    return `${header}\n<blockquote expandable>${lines.join('\n')}</blockquote>`
  })
}
