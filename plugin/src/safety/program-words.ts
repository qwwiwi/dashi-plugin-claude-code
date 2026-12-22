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

// Shell words in front of a command that run nothing themselves. After one of
// them the next word that is not an option is the program.
const KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!', '{'])
// Programs that run the next one. They are program words themselves (a hidden
// `nohup` or `nice` hides what runs), and the next one is a program too.
const PREFIX_PROGRAMS = new Set(['nohup', 'command', 'time'])
// Wrappers whose options take values (`sudo -u user prog`, `exec -a name
// prog`, `nice -n 10 prog`): which word is the program cannot be told without
// knowing every option, so every word up to the separator counts as one.
const WRAPPER_WORDS = new Set([
  'sudo', 'doas', 'env', 'exec', 'nice', 'ionice', 'xargs', 'timeout', 'stdbuf', 'setsid', 'chrt', 'taskset',
])
const ASSIGNMENT_RE = /^[A-Za-z_]\w*\+?=/

interface Frame {
  // Closing character of this level: `)` or a backtick; '' at the top.
  readonly close: string
  inQuotes: boolean
  wordStart: number
  expectProgram: boolean
  afterPrefix: boolean
  // Inside the arguments of a wrapper: every word is a program candidate.
  wrapper: boolean
  // The next word is a redirect target or a function name, not a program.
  skipNext: boolean
  // Opened by a bare `(`: a subshell or the `()` of a function definition.
  readonly group: boolean
}

function frame(close: string, group = false): Frame {
  return {
    close,
    inQuotes: false,
    wordStart: -1,
    expectProgram: true,
    afterPrefix: false,
    wrapper: false,
    skipNext: false,
    group,
  }
}

export function programSpans(command: string): Span[] {
  const spans: Span[] = []
  const stack: Frame[] = []
  let cur = frame('')

  const endWord = (end: number): void => {
    const start = cur.wordStart
    cur.wordStart = -1
    if (start < 0) return
    if (cur.skipNext) {
      cur.skipNext = false
      return
    }
    if (!cur.expectProgram) return
    const word = command.slice(start, end)
    if (ASSIGNMENT_RE.test(word)) return
    if (WRAPPER_WORDS.has(word) || PREFIX_PROGRAMS.has(word)) {
      spans.push({ start, end })
      cur.afterPrefix = true
      if (WRAPPER_WORDS.has(word)) cur.wrapper = true
      return
    }
    if (KEYWORDS.has(word)) {
      cur.afterPrefix = true
      return
    }
    if (word === 'function') {
      cur.skipNext = true
      return
    }
    if (cur.afterPrefix && word.startsWith('-')) return
    spans.push({ start, end })
    if (!cur.wrapper) cur.expectProgram = false
  }
  const nextCommand = (): void => {
    cur.expectProgram = true
    cur.afterPrefix = false
    cur.wrapper = false
    cur.skipNext = false
  }
  const startWord = (i: number): void => {
    if (cur.wordStart < 0) cur.wordStart = i
  }
  const open = (close: string, group = false): void => {
    stack.push(cur)
    cur = frame(close, group)
  }
  const close = (i: number): void => {
    const group = cur.group
    endWord(i)
    cur = stack.pop() ?? frame('')
    // After `f()` comes the body of the function, after `( … )` nothing that
    // is an argument: a word that follows starts a command.
    if (group) nextCommand()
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
    } else if (c === ' ' || c === '\t') {
      endWord(i)
    } else if (c === '<' || c === '>') {
      // `2>`: the digits are a descriptor, not a word.
      if (cur.wordStart >= 0 && /^\d+$/.test(command.slice(cur.wordStart, i))) cur.wordStart = -1
      else endWord(i)
      // A redirect before the program: its target is a file, the program
      // is still to come.
      if (cur.expectProgram) cur.skipNext = true
    } else if (c === ';' || c === '&' || c === '|' || c === '\n') {
      endWord(i)
      nextCommand()
    } else if (c === '#' && cur.wordStart < 0) {
      const end = command.indexOf('\n', i)
      i = end < 0 ? command.length : end - 1
    } else if (c === '(') {
      endWord(i)
      open(')', true)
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
