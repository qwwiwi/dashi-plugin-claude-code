// Markdown «> » quotes: the one definition of a quote line, shared by the HTML
// converter, the rich (raw markdown) path and the plain-text fallbacks.
// Telegram forbids nested quotes, so «>>» is flattened into one level.

// Up to 3 leading spaces, one or more «>», then a space or the end of line.
// The space is required so that «>5 min» or «>=» at a line start survive.
const QUOTE_PREFIX_RE = /^ {0,3}>(?:[ \t]*>)*(?=[ \t]|$)[ \t]?/
const ONE_MARKER_RE = /^[ \t]{0,3}>[ \t]?/
const FENCE_RE = /^\s*(`{3,}|~{3,})(.*)$/

// Where a «>» must be left alone: fenced code, inline code and the agent's own
// pre/code tags. A blockquote tag region is already a quote.
// A tag stays on one line: a stray «<pre» must not run on to a quote's «>».
const PROTECTED_RE = /```|`[^`\n]+`|<(pre|code|blockquote)\b[^>\n]*>/gi

export function isQuoteLine(line: string): boolean {
  return QUOTE_PREFIX_RE.test(line)
}

export interface UnquotedLine {
  text: string
  /** The line is a fence delimiter or code inside a fence that was quoted. */
  code: boolean
}

/**
 * Strip the markers off one run of quote lines. Inside a quoted code fence only
 * the fence's own depth is removed, so «>» belonging to the code survives.
 */
export function unquoteLines(lines: ReadonlyArray<string>): UnquotedLine[] {
  let fence: { run: string; depth: number } | undefined
  return lines.map(line => {
    const prefix = QUOTE_PREFIX_RE.exec(line)?.[0] ?? ''
    if (fence === undefined) {
      const text = line.slice(prefix.length)
      const run = FENCE_RE.exec(text)?.[1]
      // «```x```» on one line opens nothing.
      if (run === undefined || text.indexOf(run, text.indexOf(run) + run.length) >= 0) {
        return { text, code: false }
      }
      fence = { run, depth: prefix.split('>').length - 1 }
      return { text, code: true }
    }
    let text = line
    for (let i = 0; i < fence.depth; i++) text = text.replace(ONE_MARKER_RE, '')
    const m = FENCE_RE.exec(text)
    if (m !== null && m[1]!.startsWith(fence.run) && m[2]!.trim() === '') fence = undefined
    return { text, code: true }
  })
}

export interface QuoteSegment {
  kind: 'text' | 'quote'
  text: string
}

function lineEnd(src: string, from: number): number {
  const i = src.indexOf('\n', from)
  return i < 0 ? src.length : i
}

/**
 * Cut markdown into plain parts and quotes. A quote segment carries its content
 * without markers; the newline after it opens the next text segment.
 */
export function splitQuotes(input: string): QuoteSegment[] {
  if (!input.includes('>')) return [{ kind: 'text', text: input }]
  const src = input.replace(/\r\n/g, '\n')
  const segments: QuoteSegment[] = []
  let plain = ''
  let plainStart = 0
  let changed = false
  let pos = 0

  while (pos < src.length) {
    let end = lineEnd(src, pos)
    const line = src.slice(pos, end)

    if (isQuoteLine(line)) {
      const start = pos
      const run = [line]
      while (end < src.length) {
        const next = src.slice(end + 1, lineEnd(src, end + 1))
        if (!isQuoteLine(next)) break
        run.push(next)
        end += 1 + next.length
      }
      const content = unquoteLines(run)
        .map(l => l.text)
        .join('\n')
        .replace(/^(?:[ \t]*\n)+/, '')
        .replace(/(?:\n[ \t]*)+$/, '')
      // A run of bare markers has nothing to quote — leave it as written.
      if (content.trim() !== '') {
        plain += src.slice(plainStart, start)
        if (plain !== '') segments.push({ kind: 'text', text: plain })
        segments.push({ kind: 'quote', text: content })
        plain = ''
        plainStart = end
        changed = true
      }
      pos = end + 1
      continue
    }

    // Skip protected regions that start on this line; they may span many.
    const tilde = /^\s*(~{3,})/.exec(line)?.[1]
    if (tilde !== undefined) {
      const closer = new RegExp(`\\n[ \\t]*${tilde}~*[ \\t]*(?=\\n|$)`, 'g')
      closer.lastIndex = end
      if (closer.exec(src) !== null) end = closer.lastIndex
    }
    let scan = pos
    for (;;) {
      PROTECTED_RE.lastIndex = scan
      const m = PROTECTED_RE.exec(src)
      if (m === null || m.index >= end) break
      const tag = m[1]?.toLowerCase()
      const after = m.index + m[0].length
      scan = after
      if (m[0] === '```') {
        const close = src.indexOf('```', after)
        if (close >= 0) scan = close + 3
      } else if (tag !== undefined) {
        const closeRe = new RegExp(`</${tag}>`, 'gi')
        closeRe.lastIndex = after
        const close = closeRe.exec(src)
        if (close !== null) {
          scan = closeRe.lastIndex
          if (tag === 'blockquote') {
            // Markers inside an explicit quote would nest — drop them.
            plain += src.slice(plainStart, after) + stripQuoteMarkers(src.slice(after, close.index))
            plainStart = close.index
            changed = true
          }
        }
      }
      if (scan > end) end = lineEnd(src, scan)
    }
    pos = end + 1
  }

  // Nothing quoted: hand back the input untouched (CRLF included).
  if (!changed) return [{ kind: 'text', text: input }]
  plain += src.slice(plainStart)
  if (plain !== '') segments.push({ kind: 'text', text: plain })
  return segments
}

/** Markdown with the quote markers removed — for sends without formatting. */
export function stripQuoteMarkers(text: string): string {
  return splitQuotes(text)
    .map(s => s.text)
    .join('')
}
