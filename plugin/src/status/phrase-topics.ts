import { extname } from 'node:path'

import type { LivePhraseTopic } from '../config.js'
import type { ToolStartEvent } from '../hooks/claude-events.js'

const FILE_TOOLS = new Set(['Read', 'Edit', 'Write', 'NotebookEdit'])

export function phraseFileExtension(path: unknown): string | undefined {
  if (typeof path !== 'string') return undefined
  const extension = extname(path).slice(1).toLowerCase()
  return /^[\p{L}\p{N}_+-]{1,32}$/u.test(extension) ? extension : undefined
}

function toolMatches(pattern: string, name: string): boolean {
  if (pattern.startsWith('*')) return name.endsWith(pattern.slice(1))
  if (pattern.endsWith('*')) return name.startsWith(pattern.slice(0, -1))
  return pattern === name
}

// Scan literal shell words and the separators needed for a leading cd. The
// match is a display hint. The command is never expanded or run here.
const SHELL_WORD = /[ \t]*(?:(?<and>&&)|(?<word>(?:\\[^\n]|'[^']*'|"(?:\\.|[^"\\])*"|[^\s;&|<>()'"\\])+))/y
const ASSIGNMENT = /^[A-Za-z_]\w*\+?=/
const SUDO_WITH_VALUE = /^(?:-[ugphCDrtRT]|--(?:user|group|prompt|host|close-from|chdir|role|type|chroot|command-timeout))$/

function firstCommand(command: string): string | undefined {
  const token = new RegExp(SHELL_WORD)
  function next(): RegExpExecArray | null {
    return token.exec(command)
  }
  function nextProgram(): string | undefined {
    let word = next()?.groups?.word
    while (word !== undefined && ASSIGNMENT.test(word)) word = next()?.groups?.word
    return word
  }

  let word = nextProgram()
  while (word === 'cd') {
    // A standalone cd is itself the first command.
    let afterCd = next()
    while (afterCd?.groups?.word !== undefined) afterCd = next()
    if (afterCd?.groups?.and === undefined) return 'cd'
    word = nextProgram()
  }
  if (word === 'sudo') {
    word = nextProgram()
    while (word?.startsWith('-')) {
      if (word === '--') {
        word = nextProgram()
        break
      }
      if (SUDO_WITH_VALUE.test(word) && next()?.groups?.word === undefined) return undefined
      word = nextProgram()
    }
  }
  return word?.replace(/^(['"])(.*)\1$/, '$2')
}

export function matchPhraseTopic(topics: readonly LivePhraseTopic[], event: ToolStartEvent): LivePhraseTopic | undefined {
  const { toolName, toolInput } = event
  const extension = FILE_TOOLS.has(toolName)
    ? event.fileExtension ?? phraseFileExtension(toolName === 'NotebookEdit' ? toolInput.notebook_path : toolInput.file_path)
    : undefined
  const command = toolName === 'Bash' && typeof toolInput.command === 'string' ? firstCommand(toolInput.command) : undefined
  return topics.find((topic) =>
    topic.tools?.some((pattern) => toolMatches(pattern, toolName))
    || (extension !== undefined && topic.files?.includes(extension))
    || (command !== undefined && topic.commands?.includes(command)))
}
