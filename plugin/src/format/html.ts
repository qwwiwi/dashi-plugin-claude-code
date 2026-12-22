// Telegram HTML formatting utilities.
//
// Ports the BEHAVIOR of gateway.py:261-410 (escape_html / escape_html_attr /
// markdown_to_telegram_html / is_html_parse_error). We do NOT copy source —
// we re-implement to match observed output for the same input.
//
// Telegram's HTML "subset" supports: b, strong, i, em, u, ins, s, strike, del,
// a (with href), code, pre, br, blockquote, tg-spoiler. Anything else gets
// escaped to its &amp;…; form. Inside a <pre>/<code> block, content is
// pre-escaped literal — we MUST NOT recursively format inside those.
//
// "snake_case" italic heuristic: a single `*…*` or `_…_` adjacent to word
// characters should NOT become <i>, otherwise identifiers like `foo_bar_baz`
// or `r * x` get mangled. We use lookbehind/lookahead on word boundaries.

import { REDACTION_MASK_RE } from '../safety/redact.js'
import { splitQuotes } from './quote.js'

// ─────────────────────────────────────────────────────────────────────
// Escaping
// ─────────────────────────────────────────────────────────────────────

/**
 * Escape the four characters Telegram requires fenced when parse_mode=HTML.
 * Order is load-bearing: ampersand first, otherwise we'd double-escape.
 */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/**
 * Like escapeHtml but also escapes single quotes — required when placing
 * user-controlled text inside an HTML attribute value (e.g. <a href="…">).
 */
export function escapeHtmlAttr(text: string): string {
  return escapeHtml(text).replace(/'/g, '&#39;')
}

// ─────────────────────────────────────────────────────────────────────
// Parse error fingerprint
// ─────────────────────────────────────────────────────────────────────

// Telegram returns 400 with descriptions like "Bad Request: can't parse
// entities: Unexpected end tag at byte offset 42". We classify these so the
// caller can retry the same chunk in plain text instead of dropping the
// reply entirely. Matches gateway.py:255-258.
const PARSE_ERR_RE =
  /can't parse entities|parse entities|find end of the entity|unsupported start tag|unexpected end tag/i

/**
 * Detect whether a grammY/Telegram error indicates an HTML parse failure
 * that would be fixed by retrying with no parse_mode. Accepts any shape —
 * Error, GrammyError, plain object, response body — and walks the most
 * common locations.
 */
export function isTelegramHtmlParseError(error: unknown): boolean {
  return errorDescriptionMatches(error, PARSE_ERR_RE)
}

/**
 * A parse failure Telegram answered with a 400. Only the code proves that
 * nothing was delivered: the same words in another failure (a 5xx, a network
 * error text) may follow a message that already landed, and sending the text
 * again in another form would then show it twice.
 */
export function isTelegramHtmlParseRefusal(error: unknown): boolean {
  return hasErrorCode(error, 400) && errorDescriptionMatches(error, PARSE_ERR_RE)
}

/**
 * True when Telegram refused the body for its size. A 400 delivers nothing, so
 * the same text may be sent again in another form.
 */
export function isTelegramTooLongError(error: unknown): boolean {
  return hasErrorCode(error, 400) && errorDescriptionMatches(error, /message is too long|MESSAGE_TOO_LONG/i)
}

// Telegram rejections that are about an inline keyboard / button (invalid
// url, bad button type, malformed reply markup). Used by the guest path to
// decide that a retry WITHOUT reply_markup can succeed.
const MARKUP_ERR_RE =
  /BUTTON_\w+|REPLY_MARKUP|reply markup|reply_markup|inline keyboard|wrong http url|url host is empty|unsupported url protocol/i

/**
 * True when `error` is a Telegram 400 (`error_code === 400`, on the error or
 * a nested response/cause) whose description is about reply_markup/buttons.
 * The code is required: a bare message match (network error text, 5xx) must
 * not trigger the one-shot plain retry.
 */
export function isTelegramMarkupError(error: unknown): boolean {
  return hasErrorCode(error, 400) && errorDescriptionMatches(error, MARKUP_ERR_RE)
}

function hasErrorCode(error: unknown, code: number): boolean {
  const visited = new Set<unknown>()
  const visit = (value: unknown, depth: number): boolean => {
    if (value == null || typeof value !== 'object' || depth > 4) return false
    if (visited.has(value)) return false
    visited.add(value)
    const obj = value as Record<string, unknown>
    if (obj.error_code === code) return true
    return [obj.response, obj.error, obj.cause, obj.body, obj.payload].some(v => visit(v, depth + 1))
  }
  return visit(error, 0)
}

function errorDescriptionMatches(error: unknown, re: RegExp): boolean {
  if (error == null) return false

  const candidates: string[] = []
  const visited = new Set<unknown>()

  const visit = (value: unknown, depth: number): void => {
    if (value == null || depth > 4) return
    if (typeof value === 'string') {
      candidates.push(value)
      return
    }
    if (typeof value !== 'object') return
    if (visited.has(value)) return
    visited.add(value)

    const obj = value as Record<string, unknown>
    // Common locations for the Telegram description.
    visit(obj.description, depth + 1)
    visit(obj.message, depth + 1)
    visit(obj.error_message, depth + 1)
    visit(obj.body, depth + 1)
    visit(obj.response, depth + 1)
    visit(obj.payload, depth + 1)
  }

  visit(error, 0)
  return candidates.some(s => re.test(s))
}

// ─────────────────────────────────────────────────────────────────────
// Markdown → Telegram HTML
// ─────────────────────────────────────────────────────────────────────

// Tags that the agent might emit and we should preserve verbatim. Everything
// else gets escaped. Kept in sync with gateway.py:377.
const SAFE_TAGS = [
  'b',
  'strong',
  'i',
  'em',
  'u',
  's',
  'strike',
  'del',
  'code',
  'pre',
  'a',
  'br',
  'blockquote',
  'tg-spoiler',
]

const SAFE_TAG_RE = new RegExp(`</?(?:${SAFE_TAGS.join('|')})(?:\\s[^>]*)?>`, 'gi')

// Sentinel markers. Using a private-use unicode char keeps these out of any
// realistic input text (Telegram clients render U+E000 as undefined).
const SENTINEL = ''
const sentinel = (prefix: string, n: number): string => `${SENTINEL}${prefix}${n}${SENTINEL}`

interface Placeholder {
  key: string
  html: string
}

function stashCodeBlocks(input: string, store: Placeholder[]): string {
  // ```lang\n…``` — non-greedy, dotall via [\s\S].
  const re = /```([a-zA-Z0-9_+\-]*)\n?([\s\S]*?)```/g
  return input.replace(re, (_full, lang: string, body: string) => {
    const trimmed = body.replace(/\n+$/, '')
    const escaped = escapeHtml(trimmed)
    const html = lang
      ? `<pre><code class="language-${escapeHtmlAttr(lang)}">${escaped}</code></pre>`
      : `<pre><code>${escaped}</code></pre>`
    const key = sentinel('CB', store.length)
    store.push({ key, html })
    return key
  })
}

function stashInlineCode(input: string, store: Placeholder[]): string {
  // `…` — single line only.
  const re = /`([^`\n]+?)`/g
  return input.replace(re, (_full, code: string) => {
    const html = `<code>${escapeHtml(code)}</code>`
    const key = sentinel('IC', store.length)
    store.push({ key, html })
    return key
  })
}

// The redactor's masks are text: «***» is not bold, «[REDACTED](x)» is no link.
function stashMasks(input: string, store: Placeholder[]): string {
  return input.replace(REDACTION_MASK_RE, mask => {
    const key = sentinel('MK', store.length)
    store.push({ key, html: mask })
    return key
  })
}

function tableToPre(table: string): string {
  // Split into rows, drop separator rows like |---|---|.
  const lines = table.trim().split('\n').map(l => l.trim()).filter(Boolean)
  const dataLines = lines.filter(l => !/^\|[\s\-:|]+\|$/.test(l))
  if (dataLines.length === 0) return table

  const rows: string[][] = dataLines.map(line =>
    line
      .replace(/^\|/, '')
      .replace(/\|$/, '')
      .split('|')
      .map(c => c.trim()),
  )

  const numCols = rows.reduce((m, r) => Math.max(m, r.length), 0)
  const widths = new Array<number>(numCols).fill(0)
  for (const row of rows) {
    for (let i = 0; i < numCols; i++) {
      const cell = row[i] ?? ''
      if (cell.length > widths[i]!) widths[i] = cell.length
    }
  }

  const out = rows
    .map(row => {
      const parts: string[] = []
      for (let i = 0; i < numCols; i++) {
        const cell = row[i] ?? ''
        parts.push(cell.padEnd(widths[i] ?? 0))
      }
      return parts.join('  ').replace(/\s+$/, '')
    })
    .join('\n')

  return `<pre>${escapeHtml(out)}</pre>`
}

function stashTables(input: string, store: Placeholder[]): string {
  // Recognize contiguous blocks where every line is "| … |". Tolerates an
  // optional separator row.
  const re = /(?:^[ \t]*\|.+\|[ \t]*\n)+(?:^[ \t]*\|[-:\s|]+\|[ \t]*\n)?(?:^[ \t]*\|.+\|[ \t]*\n)*/gm
  return input.replace(re, (full: string) => {
    const html = tableToPre(full)
    if (!html.startsWith('<pre>')) return full
    const key = sentinel('TB', store.length)
    store.push({ key, html })
    return key
  })
}

interface SafeTagToken {
  /** Offset of `<` in the input. */
  start: number
  /** Offset just past `>`. */
  end: number
  /** The full raw tag text, e.g. `</pre>`. */
  raw: string
  /** Lowercased tag name. */
  name: string
  /** True for `</foo>`. */
  closing: boolean
}

function stashSafeTags(input: string, store: Placeholder[], dropQuoteTags: boolean): string {
  // Tokenize safe-tag candidates with positions, then keep only tags that
  // form properly-nested OPEN/CLOSE pairs (void <br> always kept, closing
  // </br> never). Everything else falls through to the escape pass.
  //
  // Why balance-aware: a lone `<pre>` mentioned in prose («два сообщения
  // с <pre>») used to survive verbatim, reach Telegram as an unclosed tag,
  // and trip the pre-send validator's whole-message plain-text downgrade —
  // the warchief saw literal &lt;b&gt; soup instead of formatting
  // (2026-06-05). Escaping the unpaired tag keeps the rest of the message
  // valid HTML so formatting ships.
  const tokens: SafeTagToken[] = []
  for (const m of input.matchAll(SAFE_TAG_RE)) {
    const raw = m[0]
    const name = (/^<\/?\s*([a-zA-Z][a-zA-Z0-9-]*)/.exec(raw)?.[1] ?? '').toLowerCase()
    tokens.push({
      start: m.index,
      end: m.index + raw.length,
      raw,
      name,
      closing: raw.startsWith('</'),
    })
  }

  const keep = new Set<number>()
  const stack: number[] = []
  tokens.forEach((t, idx) => {
    if (t.name === 'br') {
      // Void element: bare/self-closing form is valid on its own; the
      // closing form `</br>` is invalid HTML — leave it for escaping.
      if (!t.closing) keep.add(idx)
      return
    }
    if (!t.closing) {
      stack.push(idx)
      return
    }
    const top = stack[stack.length - 1]
    if (top !== undefined && tokens[top]!.name === t.name) {
      // Properly-nested pair — keep both ends. Strict top-of-stack match
      // guarantees every kept pair contains only kept (balanced) tags, so
      // the preserved subset always passes Telegram's nesting rules.
      stack.pop()
      keep.add(top)
      keep.add(idx)
      return
    }
    // Mismatched closing tag (`</b>` with no open `<b>` on top) — escape.
  })
  // Anything left on the stack is an unclosed opener — not kept.

  if (keep.size === 0) return input

  let out = ''
  let cursor = 0
  tokens.forEach((t, idx) => {
    if (!keep.has(idx)) return
    out += input.slice(cursor, t.start)
    cursor = t.end
    // Inside a markdown quote a second quote would nest; keep its text only.
    if (dropQuoteTags && t.name === 'blockquote') return
    const key = sentinel('TG', store.length)
    store.push({ key, html: t.raw })
    out += key
  })
  out += input.slice(cursor)
  return out
}

function stashMdLinks(input: string, store: Placeholder[]): string {
  // Extract [text](url) BEFORE escaping so the URL doesn't get double-
  // escaped by the global escape pass. gateway.py has a latent bug here
  // (it would emit &amp;amp; in URLs with &); we improve on that.
  const re = /\[([^\]\n]+)\]\(([^)\s]+)\)/g
  return input.replace(re, (_full, label: string, url: string) => {
    // Escape label as HTML body, URL as attribute.
    const html = `<a href="${escapeHtmlAttr(url)}">${escapeHtml(label)}</a>`
    const key = sentinel('LN', store.length)
    store.push({ key, html })
    return key
  })
}

function restoreAll(input: string, stores: Placeholder[][]): string {
  // Restore in reverse order of stashing so nested replacements unwind.
  let out = input
  for (const store of stores) {
    for (const p of store) out = out.split(p.key).join(p.html)
  }
  return out
}

/**
 * Convert a Markdown subset to the HTML subset Telegram accepts.
 *
 * Strategy: extract code/tables/safe-tags into sentinels, escape the rest,
 * apply markdown transforms on the escaped text, then restore sentinels.
 * This guarantees that:
 *   - HTML never appears inside a code block (we stashed code first)
 *   - User-typed `<script>` etc gets escaped; agent-written `<b>…</b>`
 *     survives only as balanced pairs — an unpaired safe tag (a lone
 *     `<pre>` mentioned in prose) is escaped like ordinary text
 *   - snake_case identifiers don't get accidentally italicized
 *   - consecutive «> » lines become ONE <blockquote> (format/quote.ts)
 *
 * `mapPlain` sees the HTML of everything outside the markdown quotes, so a
 * caller can treat the tags the agent wrote apart from the quotes made here.
 */
export function markdownToTelegramHtml(
  text: string,
  mapPlain: (html: string) => string = html => html,
): string {
  if (!text) return text
  return splitQuotes(text)
    .map(s =>
      s.kind === 'quote'
        ? `<blockquote>${renderMarkdown(s.text, true)}</blockquote>`
        : mapPlain(renderMarkdown(s.text, false)),
    )
    .join('')
}

function renderMarkdown(text: string, insideQuote: boolean): string {
  const codeStore: Placeholder[] = []
  const tableStore: Placeholder[] = []
  const inlineStore: Placeholder[] = []
  const maskStore: Placeholder[] = []
  const linkStore: Placeholder[] = []
  const tagStore: Placeholder[] = []

  // 1. Fenced code blocks → <pre><code>…</code></pre> placeholders.
  let work = stashCodeBlocks(text, codeStore)
  // 2. Markdown tables → aligned <pre> placeholders.
  work = stashTables(work, tableStore)
  // 3. Inline code → <code> placeholders.
  work = stashInlineCode(work, inlineStore)
  // Masks before links and emphasis; restored after the links that hold them.
  work = stashMasks(work, maskStore)
  // 4. Markdown links → <a> placeholders BEFORE escaping (avoid double-escape).
  work = stashMdLinks(work, linkStore)
  // 5. Stash agent's safe HTML tags so escaping doesn't mangle them.
  work = stashSafeTags(work, tagStore, insideQuote)

  // 5. Escape remaining raw text.
  work = work
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')

  // 6. Markdown transforms on escaped text.
  //   Headings: # heading → <b>heading</b>
  work = work.replace(/^(#{1,6})\s+(.+)$/gm, (_m, _hashes, content) => `<b>${content}</b>`)
  //   Bold **…**
  work = work.replace(/\*\*([^*\n]+?)\*\*/g, '<b>$1</b>')
  //   Strike ~~…~~
  work = work.replace(/~~([^~\n]+?)~~/g, '<s>$1</s>')
  //   Italic *…* — must NOT touch *foo* if surrounded by word chars
  //   (multiplication, snake-globs, etc).
  work = work.replace(/(^|[^\w*])\*([^*\n]+?)\*(?!\w)/g, '$1<i>$2</i>')
  //   Italic _…_ — require whitespace/punct boundary, never inside identifiers.
  work = work.replace(
    /(^|[\s.,;:!?([])_([^_\n]+?)_(?=$|[\s.,;:!?)\]])/g,
    '$1<i>$2</i>',
  )
  // (links already stashed before escape — nothing to do here)

  // 7. Restore: safe tags → links → inline code → tables → code blocks.
  work = restoreAll(work, [tagStore, linkStore, maskStore, inlineStore, tableStore, codeStore])
  return work
}
