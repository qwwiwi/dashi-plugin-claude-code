// What the permission journal keeps of a call that ran without a person's tap.
//
// The line stays in a file, so it is built from what is known to be harmless,
// not by hiding what looks secret: programs and their subcommand words of a
// shell command, the path of a file, the names of the input fields. Values never
// get in. `…` says that something was left out.

import { programSpans } from './program-words.js'

const MAX_SUMMARY = 160

// The words after these programs are subcommands; the number is how many such
// words there are at most. 0: a common program without subcommands.
const SUBCOMMAND_WORDS: ReadonlyMap<string, number> = new Map([
  ...['gh', 'aws', 'gcloud'].map((p) => [p, 2] as const),
  ...(
    'git docker podman docker-compose kubectl helm npm pnpm yarn bun cargo go pip pip3 uv poetry brew apt apt-get dnf ' +
    'systemctl openssl terraform fly flyctl vercel wrangler supabase firebase tmux launchctl'
  ).split(' ').map((p) => [p, 1] as const),
  ...(
    'awk bash cat cd chmod chown cp crontab curl cut date dd df diff du echo env exec export find grep gzip head jq kill ' +
    'less ln ls make mkdir mktemp mv mysql nice node nohup npx perl pgrep pkill printf ps psql pwd python python3 read ' +
    'redis-cli rm rsync scp sed set sh sleep sort source sqlite3 ssh sshpass su sudo tail tar tee test time timeout ' +
    'touch tr tsc uniq unzip wc wget which xargs zip zsh'
  ).split(' ').map((p) => [p, 0] as const),
])
// The second word of these is an argument, not a subcommand.
const ONE_WORD_ONLY: ReadonlySet<string> = new Set(['gh api', 'gh browse', 'gh status'])

// The scanner behind programSpans reports a word too many when unsure, which is
// right for the card and wrong here. So only the first word of the command is
// taken as it is; any later one has to be a program known by name.
function commandSummary(command: string): string {
  const parts: string[] = []
  let leftOut = false
  // The lines of a here-document are data.
  const heredoc = command.indexOf('<<')
  let from = 0
  for (const [i, span] of programSpans(command).entries()) {
    if (heredoc >= 0 && span.start > heredoc) break
    if (span.start < from) continue
    const word = command.slice(span.start, span.end)
    const name = word.slice(word.lastIndexOf('/') + 1)
    const isFirst = i === 0 && !/[(<>&|;\n]/.test(command.slice(0, span.start))
    const words = SUBCOMMAND_WORDS.get(name)
    if (words === undefined && !(isFirst && /^[\w./~+-]+$/.test(word) && /^[A-Za-z][\w.+-]{0,39}$/.test(name))) {
      leftOut = true
      continue
    }
    let shown = name
    from = span.end
    for (let n = words ?? 0; n > 0 && !ONE_WORD_ONLY.has(shown); n--) {
      const next = /^[ \t]+([a-z][a-z-]{0,29})(?![^\s;|&)])/.exec(command.slice(from))
      if (next === null) break
      shown += ` ${next[1]}`
      from += next[0].length
    }
    parts.push(shown)
  }
  if (leftOut || heredoc >= 0) parts.push('…')
  return parts.join('; ')
}

function parseObject(text: string): Record<string, unknown> | null {
  if (!text.startsWith('{')) return null
  try {
    const v: unknown = JSON.parse(text)
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/** `text` is what the hook sent about the call: the readable form or the whole input as JSON. */
export function auditSummary(toolName: string, text: string): string {
  const input = parseObject(text)
  let summary = ''
  if (toolName === 'Bash') {
    summary = commandSummary(typeof input?.command === 'string' ? input.command : text)
  } else if (['Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(toolName)) {
    const path = input === null ? text.split('\n', 1)[0] : (input.file_path ?? input.notebook_path)
    summary = typeof path === 'string' ? path : ''
  } else if (input !== null) {
    const names = Object.keys(input)
    const plain = names.filter((n) => /^[A-Za-z_][\w.-]{0,39}$/.test(n))
    summary = [...plain, ...(plain.length < names.length ? ['…'] : [])].join(', ')
  }
  return Array.from(summary.replace(/\s+/g, ' ').trim()).slice(0, MAX_SUMMARY).join('')
}
