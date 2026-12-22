// Telegram message chunking.
//
// Telegram caps sendMessage at 4096 chars. We chunk at 4000 by default to
// leave headroom for grammY's reply_parameters / parse_mode overhead.
//
// Boundary preference (port of gateway.py:514-562 + pre/code preservation
// improvement requested in PLAN T5):
//   1. Paragraph (\n\n) — split at the last paragraph break that fits
//   2. Line (\n) — split at the last line break that fits
//   3. Hard cut at `max` chars — only when neither boundary exists
//
// Pre/code preservation: if a split lands inside a <pre>…</pre> or
// <code>…</code> block, we close the open tag on the chunk we emit and
// reopen it on the next chunk so each chunk on its own is valid HTML and
// Telegram accepts each with parse_mode=HTML. <blockquote> is balanced the
// same way (keeping `expandable`), so a split quote becomes two whole quotes.
// In a message with a quote the inline tags (b, i, s, u, a …) are balanced
// too: a hard cut inside a long quoted line must not break any part of it.

export const TELEGRAM_MAX_MESSAGE = 4096
const DEFAULT_MAX = 4000

// Tags we treat as "must stay balanced across chunk boundaries". <pre> is
// the common one (code blocks) — <code> is wrapped inside <pre> by our
// markdownToTelegramHtml fenced-block output but might appear alone for
// inline code. We balance both defensively.
type BalancedTag =
  | 'pre' | 'code' | 'blockquote'
  | 'b' | 'i' | 's' | 'u' | 'a' | 'strong' | 'em' | 'del' | 'strike' | 'tg-spoiler'

// Opens and closes of the tags to balance.
const BLOCK_TAGS_RE = /<\s*(\/?)\s*(pre|code)\b[^>]*>/gi
const ALL_TAGS_RE =
  /<\s*(\/?)\s*(pre|code|blockquote|tg-spoiler|strike|strong|del|em|a|b|i|s|u)(?![a-z-])[^>]*>/gi

interface OpenTag {
  tag: BalancedTag
  // What to write when reopening it on the next chunk.
  reopen: string
}

interface OpenTagState {
  // Tags currently open at the cut point. Outermost first, innermost last —
  // we close innermost→outermost and reopen outermost→innermost.
  open: OpenTag[]
}

// Room to keep for the closer of one open tag (`</code>` covers `</pre>`).
const closerReserve = (tag: BalancedTag): number =>
  tag === 'pre' || tag === 'code' ? '</code>'.length : `</${tag}>`.length

function reopenTag(tag: BalancedTag, opener: string): string {
  // A link needs its href again; a quote keeps its collapsible flag.
  if (tag === 'a') return opener
  if (tag === 'blockquote' && /\sexpandable\b/i.test(opener)) return '<blockquote expandable>'
  return `<${tag}>`
}

/**
 * Scan `text` and report which balanced tags are still open at the end of the
 * substring (pre and code; every converter tag when `quoted`). We treat opening tags with optional
 * attributes (e.g. `<code class="language-py">`) as opening — closers are
 * the literal `</pre>` / `</code>`.
 */
function openTagsAt(text: string, quoted: boolean): OpenTagState {
  const stack: OpenTag[] = []
  // Match opens and closes of the balanced tags, in document order.
  const re = new RegExp(quoted ? ALL_TAGS_RE : BLOCK_TAGS_RE)
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    const isClose = m[1] === '/'
    const tag = (m[2] as string).toLowerCase() as BalancedTag
    if (isClose) {
      // Pop the most recent matching open. If none, ignore — input was
      // already malformed and we can't fix it here.
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i]!.tag === tag) {
          stack.splice(i, 1)
          break
        }
      }
    } else {
      stack.push({ tag, reopen: reopenTag(tag, m[0]) })
    }
  }
  return { open: stack }
}

function closingTagsFor(state: OpenTagState): string {
  // Close innermost first.
  return [...state.open].reverse().map(t => `</${t.tag}>`).join('')
}

function openingTagsFor(state: OpenTagState): string {
  // Reopen outermost first. We deliberately use bare opening tags (no
  // class attribute) on subsequent chunks — the "language-…" hint only
  // needs to live on the first chunk for Telegram's syntax styling.
  return state.open.map(t => t.reopen).join('')
}

// A tag the converter can emit, or an entity, starting at the tested position.
const ATOM_RE =
  /(?:<\/?(?:blockquote|pre|code|tg-spoiler|strike|strong|del|em|br|a|b|i|s|u)(?![a-z-])[^<>]*>|&(?:#\d+|[a-z]+);)/iy

// Move a cut that falls inside a tag or an entity back to where it starts.
function atomStart(text: string, cut: number): number {
  for (const opener of ['<', '&']) {
    const at = text.lastIndexOf(opener, cut - 1)
    if (at <= 0) continue
    ATOM_RE.lastIndex = at
    if (ATOM_RE.test(text) && ATOM_RE.lastIndex > cut) return at
  }
  return cut
}

// A hard cut never falls inside a tag, an entity or a surrogate pair: a lone
// half reaches Telegram as U+FFFD. A limit too small for one whole character
// takes the character.
function safeCut(text: string, cut: number): number {
  const at = atomStart(text, cut)
  if ((text.codePointAt(at - 1) ?? 0) <= 0xffff) return at
  return at > 1 ? at - 1 : at + 1
}

/**
 * Choose the best cut index within [0, max] for `text`. Returns the cut
 * position (exclusive).
 *
 * Strict preference order (PLAN.md T5):
 *   1. last paragraph break (`\n\n`) at any position in [0, max]
 *   2. last line break (`\n`) at any position in [0, max]
 *   3. hard cut at exactly `max`
 *
 * No `minCut` floor: if the only natural boundary sits low (e.g. a 30-char
 * header followed by 4000 chars of single-line body), we still prefer it
 * over a hard cut in the middle of the line. Tiny prefix chunks are an
 * acceptable cost for honouring the documented preference order.
 */
function chooseCut(text: string, max: number): number {
  if (text.length <= max) return text.length

  const slice = text.slice(0, max)
  const lastPara = slice.lastIndexOf('\n\n')
  if (lastPara >= 0) {
    const cut = lastPara + 2 // include the \n\n in the emitted chunk
    // Heading-affinity: never end a chunk on a lone heading line — that
    // orphans the heading at the bottom of one message while its body opens
    // the next. If the chunk we'd emit ends with a `<b>…</b>`-only line,
    // back up to the paragraph boundary BEFORE that heading so the heading
    // travels with its body. Only applied when an earlier boundary exists.
    const backed = avoidOrphanHeading(text, cut)
    return backed ?? cut
  }

  const lastLine = slice.lastIndexOf('\n')
  if (lastLine >= 0) return lastLine + 1

  return safeCut(text, max)
}

// A rendered heading is a whole line that is EXACTLY one bold span —
// markdownToTelegramHtml emits `# heading` and `**bold**` alike as
// `<b>…</b>`. `[^<]+` keeps the match to a single span: a line with several
// bold words («<b>a</b> and <b>b</b>») is prose, not a heading (review fix —
// the previous `[\s\S]*` greedily matched multi-span lines).
const LONE_HEADING_RE = /^<b>[^<]+<\/b>$/

/**
 * If the chunk `text.slice(0, cut)` would end on a lone heading line, return
 * an earlier paragraph-boundary cut (before that heading) so the heading is
 * not orphaned. Returns undefined when the chunk does not end on a heading,
 * when there is no earlier boundary to back up to, or when backing up would
 * emit a WHITESPACE-ONLY chunk (Telegram 400s an empty message and the whole
 * reply would fail — an orphaned heading is the lesser evil).
 */
function avoidOrphanHeading(text: string, cut: number): number | undefined {
  const body = text.slice(0, cut)
  const trimmed = body.replace(/\n+$/, '')
  const lastLineStart = trimmed.lastIndexOf('\n') + 1
  const lastLine = trimmed.slice(lastLineStart).trim()
  if (!LONE_HEADING_RE.test(lastLine)) return undefined

  const prevPara = trimmed.lastIndexOf('\n\n', lastLineStart - 1)
  if (prevPara < 0) return undefined // no earlier boundary — keep original cut
  // Review fix (2026-07-09): text like "\n\n<b>H</b>\n\n…" would back up to a
  // cut whose chunk is only whitespace — never emit that.
  if (body.slice(0, prevPara + 2).trim() === '') return undefined
  return prevPara + 2
}

const EMPTY_PAIR_RE = /<([a-z-]+)(?: [^<>]*)?><\/\1>/g

// Remove empty elements, including the ones that become empty by doing so.
function dropEmptyPairs(html: string): string {
  const out = html.replace(EMPTY_PAIR_RE, '')
  return out === html ? html : dropEmptyPairs(out)
}

/**
 * Split `text` into chunks that each render under Telegram's parse_mode=HTML.
 * Each chunk is <= `max` (default 4000). Leading newlines are trimmed from
 * each chunk after the first.
 *
 * If a balanced tag (<pre>, <code>) is open at a cut point, we close it on
 * the emitted chunk and reopen it on the next. This is a behavior addition
 * over gateway.py — the Python gateway hard-cuts and relies on the
 * parse-error fallback to retry as plain text.
 */
export function splitMessage(text: string, max: number = DEFAULT_MAX): string[] {
  if (max <= 0) throw new Error(`splitMessage: max must be positive, got ${max}`)
  if (text.length === 0) return []
  if (text.length <= max) return [text]

  const chunks: string[] = []
  let remaining = text
  // Tags inherited from the previous chunk that we need to reopen at the
  // start of this chunk.
  let inherited: OpenTagState = { open: [] }

  // Guard against pathological inputs that would otherwise loop forever.
  const hardCap = Math.ceil(text.length / Math.max(1, Math.floor(max / 4))) + 16
  let iterations = 0

  const hasQuote = text.includes('<blockquote')
  // Worst-case closers when both code tags are open at once (M6 hardening).
  const fullSuffixBudget = closerReserve('pre') + closerReserve('code')

  // Join one chunk. Blank lines right inside a split quote are dropped, so
  // neither half starts or ends with an empty quoted line.
  const assemble = (
    inherited: OpenTagState,
    body: string,
  ): { state: OpenTagState; chunk: string } => {
    const state = openTagsAt(openingTagsFor(inherited) + body, hasQuote)
    let inner = body
    if (inherited.open.at(-1)?.tag === 'blockquote') inner = inner.replace(/^\n+/, '')
    if (state.open.at(-1)?.tag === 'blockquote') inner = inner.replace(/\n+$/, '')
    return { state, chunk: openingTagsFor(inherited) + inner + closingTagsFor(state) }
  }

  while (remaining.length > 0) {
    if (iterations++ > hardCap) {
      // Bail out — emit the rest as a single oversized chunk rather than
      // hang. Tests/typecheck should never hit this; it's defense-in-depth.
      chunks.push(openingTagsFor(inherited) + remaining)
      break
    }

    const prefix = openingTagsFor(inherited)
    // Budget for the substring we cut from `remaining`. Prefix tags eat
    // into the budget; we reserve room only for closing-tags we know are
    // open RIGHT NOW (inherited stack). Tags opened inside `body` are
    // handled by the overflow-recovery branch below.
    const suffixReserve = inherited.open.reduce((n, t) => n + closerReserve(t.tag), 0)
    let cut = chooseCut(remaining, Math.max(1, max - prefix.length - suffixReserve))
    let { state: afterState, chunk } = assemble(inherited, remaining.slice(0, cut))

    // Overflow recovery. Triggers when the body itself opens new tags
    // we didn't budget for. Shrink the cut by the overflow PLUS a full
    // worst-case suffix budget (all balanced tags open) so the retry can
    // never overshoot again — this is the M6 hardening: previously we
    // used a hand-tuned `+8` fudge that could in theory be undersized.
    if (hasQuote) {
      // Shrink by exactly the overflow until the closers fit; chooseCut keeps
      // preferring line ends and never stops inside a tag.
      while (chunk.length > max) {
        const next = chooseCut(remaining, Math.max(1, cut - (chunk.length - max)))
        if (next >= cut) break
        cut = next
        ;({ state: afterState, chunk } = assemble(inherited, remaining.slice(0, cut)))
      }
    } else if (chunk.length > max) {
      const overflow = chunk.length - max
      cut = safeCut(remaining, Math.max(1, cut - overflow - fullSuffixBudget))
      ;({ state: afterState, chunk } = assemble(inherited, remaining.slice(0, cut)))
    }
    remaining = remaining.slice(cut)
    inherited = afterState

    // A cut right next to a tag leaves an empty pair behind.
    if (hasQuote) chunk = dropEmptyPairs(chunk)

    // Trim leading newlines on subsequent chunks (gateway.py paragraph split
    // does this implicitly — we do it explicitly). Prefix tags don't start
    // with \n so the regex is safe to run on the full chunk.
    if (chunks.length > 0) {
      chunk = chunk.replace(/^\n+/, '')
    }

    if (chunk.length > 0 && !(hasQuote && chunk.trim() === '')) chunks.push(chunk)
  }

  return chunks
}
