// Markdown «> » quotes: the one definition of a quote line, shared by the HTML
// converter, the rich (raw markdown) path and the plain-text fallbacks.
// Telegram forbids nested quotes, so «>>» is flattened into one level.

// Up to 3 leading spaces, one or more «>», then a space or the end of line.
// The space is required so that «>5 min» or «>=» at a line start survive.
const QUOTE_PREFIX_RE = /^ {0,3}>(?:[ \t]*>)*(?=[ \t]|$)[ \t]?/
const ONE_MARKER_RE = /^[ \t]{0,3}>[ \t]?/
const FENCE_RE = /^\s*(`{3,}|~{3,})(.*)$/

// Code fences on their own lines. The info string of a backtick fence cannot
// hold a backtick, so «```x```» opens nothing.
const FENCE_OPEN_RE = /^\s*(`{3,}(?=[^`]*$)|~{3,})/
// A closer stands at most 3 spaces in: indented further it is a line of the code.
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})\s*$/

// What can protect a «>» from inside a line: a «```» pair (the converter pairs
// them anywhere), inline code and the agent's own pre/code/blockquote tags.
// A tag stays on one line: a stray «<pre» must not run on to a quote's «>».
const TOKEN_RE = /```|`[^`\n]+`|<(pre|code|blockquote)\b[^<>\n]*>/gi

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
    if (FENCE_CLOSE_RE.exec(text)?.[1]?.startsWith(fence.run)) fence = undefined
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

// End of the line that closes the fence `run`, opened on the line ending at
// `from` — or the end of the text: an unclosed fence is code all the way down.
function fenceEnd(src: string, from: number, run: string): number {
  let end = from
  while (end < src.length) {
    const start = end + 1
    end = lineEnd(src, start)
    if (FENCE_CLOSE_RE.exec(src.slice(start, end))?.[1]?.startsWith(run)) break
  }
  return end
}

// Drop the blank lines around a quote's content (by line: a regex anchored at
// the end of the text backtracks quadratically over a run of blank lines).
function trimBlankLines(lines: ReadonlyArray<string>): string {
  const filled = (line: string): boolean => !/^[ \t]*$/.test(line)
  const first = lines.findIndex(filled)
  return first < 0 ? '' : lines.slice(first, lines.findLastIndex(filled) + 1).join('\n')
}

/**
 * Cut markdown into plain parts and quotes. A quote segment carries its content
 * without markers; the newline after it opens the next text segment.
 *
 * One forward pass: a fence or a tag region is jumped over once, and a closer
 * is searched for only when the text is known to hold one further on.
 */
export function splitQuotes(input: string): QuoteSegment[] {
  if (!input.includes('>')) return [{ kind: 'text', text: input }]
  const src = input.replace(/\r\n/g, '\n')

  // Where the last closer of each kind starts.
  const lastCloser: Record<string, number> = { '```': src.lastIndexOf('```') }
  for (const m of src.matchAll(/<\/(pre|code|blockquote)>/gi)) lastCloser[m[1]!.toLowerCase()] = m.index
  const nothingClosesAfter = Math.max(...Object.values(lastCloser))

  const segments: QuoteSegment[] = []
  let plain = ''
  let plainStart = 0
  let changed = false
  let pos = 0

  while (pos < src.length) {
    let end = lineEnd(src, pos)
    let line = src.slice(pos, end)

    if (isQuoteLine(line)) {
      const start = pos
      const run = [line]
      while (end < src.length) {
        const next = src.slice(end + 1, lineEnd(src, end + 1))
        if (!isQuoteLine(next)) break
        run.push(next)
        end += 1 + next.length
      }
      const content = trimBlankLines(unquoteLines(run).map(l => l.text))
      // A run of bare markers has nothing to quote — leave it as written.
      if (content !== '') {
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

    const fence = FENCE_OPEN_RE.exec(line)?.[1]
    if (fence !== undefined) {
      pos = fenceEnd(src, end, fence) + 1
      continue
    }

    // Regions that start on this line; they may end many lines further on.
    let base = pos
    let from = 0
    while (base <= nothingClosesAfter) {
      TOKEN_RE.lastIndex = from
      const m = TOKEN_RE.exec(line)
      if (m === null) break
      from = TOKEN_RE.lastIndex
      const tag = m[1]?.toLowerCase()
      const kind = tag ?? (m[0] === '```' ? '```' : undefined)
      const after = base + from
      // Inline code, or an opener nothing ever closes.
      if (kind === undefined || (lastCloser[kind] ?? -1) < after) continue
      const closeRe = new RegExp(tag === undefined ? '```' : `</${tag}>`, 'gi')
      closeRe.lastIndex = after
      const close = closeRe.exec(src)!
      if (tag === 'blockquote') {
        // Markers inside an explicit quote would nest — drop them.
        plain += src.slice(plainStart, after) + stripQuoteMarkers(src.slice(after, close.index))
        plainStart = close.index
        changed = true
      }
      const resume = close.index + close[0].length
      if (resume <= end) {
        from = resume - base
      } else {
        end = lineEnd(src, resume)
        line = src.slice(resume, end)
        base = resume
        from = 0
      }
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
