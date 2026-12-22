// Where the program names stand in a shell command.
//
// Used by the permission card: when the name of a program is hidden as a
// secret, the owner cannot tell what would run, so nothing is offered for
// approval. This is a small scanner, not a shell parser: it follows quotes,
// comments, `$( )`, backticks and the separators ; & | newline. When unsure it
// reports a word too many, which can only lead to a refusal.

export interface Span {
  readonly start: number
  readonly end: number
}

// Words in front of a command that are not the command itself.
const PREFIX_WORDS = new Set([
  'sudo', 'env', 'exec', 'nohup', 'command', 'time', 'if', 'then', 'elif', 'else', 'while', 'until', 'do', '!', '{',
])
const ASSIGNMENT_RE = /^[A-Za-z_]\w*\+?=/

interface Frame {
  // Closing character of this level: `)` or a backtick; '' at the top.
  readonly close: string
  inQuotes: boolean
  wordStart: number
  expectProgram: boolean
  afterPrefix: boolean
}

function frame(close: string): Frame {
  return { close, inQuotes: false, wordStart: -1, expectProgram: true, afterPrefix: false }
}

export function programSpans(command: string): Span[] {
  const spans: Span[] = []
  const stack: Frame[] = []
  let cur = frame('')

  const endWord = (end: number): void => {
    const start = cur.wordStart
    cur.wordStart = -1
    if (start < 0 || !cur.expectProgram) return
    const word = command.slice(start, end)
    if (ASSIGNMENT_RE.test(word)) return
    if (PREFIX_WORDS.has(word)) {
      cur.afterPrefix = true
      return
    }
    if (cur.afterPrefix && word.startsWith('-')) return
    spans.push({ start, end })
    cur.expectProgram = false
  }
  const startWord = (i: number): void => {
    if (cur.wordStart < 0) cur.wordStart = i
  }
  const open = (close: string): void => {
    stack.push(cur)
    cur = frame(close)
  }
  const close = (i: number): void => {
    endWord(i)
    cur = stack.pop() ?? frame('')
  }

  for (let i = 0; i < command.length; i++) {
    const c = command[i]!
    if (c === '\\') {
      // A backslash before a newline only joins the lines.
      if (command[i + 1] !== '\n') startWord(i)
      i++
    } else if (c === '`') {
      if (cur.close === '`' && !cur.inQuotes) {
        close(i)
      } else {
        startWord(i)
        open('`')
      }
    } else if (c === '$' && command[i + 1] === '(') {
      startWord(i)
      i++
      open(')')
    } else if (cur.inQuotes) {
      if (c === '"') cur.inQuotes = false
    } else if (c === '"') {
      startWord(i)
      cur.inQuotes = true
    } else if (c === "'") {
      startWord(i)
      const end = command.indexOf("'", i + 1)
      i = end < 0 ? command.length : end
    } else if (c === ' ' || c === '\t' || c === '<' || c === '>') {
      endWord(i)
    } else if (c === ';' || c === '&' || c === '|' || c === '\n') {
      endWord(i)
      cur.expectProgram = true
      cur.afterPrefix = false
    } else if (c === '#' && cur.wordStart < 0) {
      const end = command.indexOf('\n', i)
      i = end < 0 ? command.length : end - 1
    } else if (c === '(') {
      endWord(i)
      open(')')
    } else if (c === ')') {
      if (cur.close === ')') {
        close(i)
      } else {
        endWord(i)
        cur.expectProgram = true
      }
    } else {
      startWord(i)
    }
  }
  endWord(command.length)
  while (stack.length > 0) {
    cur = stack.pop()!
    endWord(command.length)
  }
  return spans
}
