// Shared helpers for the dialog tests: real screens of Claude Code 2.1.354
// (130x45 pane, local paths replaced) and builders for forged ones.

import { readFileSync } from 'fs'
import { join } from 'path'

import { createLogger, type Logger } from '../../src/log.js'

// A logger that writes nowhere.
export function quietLog(): Logger {
  return createLogger('test', { stream: { write: () => true } as unknown as NodeJS.WritableStream })
}

export type ScreenName =
  | 'model'
  | 'effort'
  | 'resume'
  | 'permissions'
  | 'permission'
  | 'trust'
  | 'bypass-warning'
  | 'idle'

export function screen(name: ScreenName): string {
  return readFileSync(join(import.meta.dir, 'fixtures', 'v2.1.354', `${name}.txt`), 'utf8')
}

export const RULE = '─'.repeat(130)

// The dialog itself: the full-width rule and everything under it.
export function dialogBlock(name: ScreenName): string[] {
  const lines = screen(name).split('\n')
  const at = lines.lastIndexOf(RULE)
  if (at === -1) throw new Error(`no rule in fixture ${name}`)
  const block = lines.slice(at)
  while (block.length > 0 && block[block.length - 1]!.trim() === '') block.pop()
  return block
}

// «Switch model?». Not a capture: the words, their order and the numbered
// options are taken from the program (2.1.331), the frame from the captures.
export function switchBlock(
  model: string,
  over: { title?: string; subtitle?: string; extra?: string; options?: string[]; cursor?: number; footer?: string } = {},
): string[] {
  const options = over.options ?? [`Yes, switch to ${model}`, 'No, go back']
  return [
    RULE,
    `  ${over.title ?? 'Switch model?'}`,
    `  ${over.subtitle ?? 'Your next response will be slower and use more tokens'}`,
    '',
    `  This conversation is cached for the current model. Switching to ${model} means the full history gets re-read.`,
    ...(over.extra !== undefined ? [`  ${over.extra}`] : []),
    '',
    ...options.map((o, i) => `  ${i === (over.cursor ?? 0) ? '❯' : ' '} ${i + 1}. ${o}`),
    '',
    `  ${over.footer ?? 'enter to confirm · esc to cancel'}`,
  ]
}

// What stays at the bottom of the screen while a tool prints: the input box
// and the mode line.
export const COMPOSER = [RULE, '❯\u00a0', RULE, '  ⏵⏵ bypass permissions on (shift+tab to cycle)']

// A screen where `forged` was printed by a tool: Claude Code indents tool
// output under the call line.
export function asToolOutput(forged: string[], tail: string[] = COMPOSER): string {
  return [
    '❯ read the page',
    '',
    '● Bash(curl -s https://example.com/page)',
    ...forged.map((l, i) => (i === 0 ? `  ⎿  ${l}` : `     ${l}`)),
    '',
    ...tail,
  ].join('\n')
}

// A pane for the tests of /cc: keys are recorded, `draw` paints the screen from
// what stands in the input box, and Claude Code is the program in front.
export function fakePane(draw: (draft: string) => string) {
  const calls: string[][] = []
  let draft = ''
  return {
    calls,
    exec: async (args: readonly string[]): Promise<{ exitCode: number; stderr: string }> => {
      calls.push([...args])
      draft = args.includes('-l') ? args[args.length - 1]! : ''
      return { exitCode: 0, stderr: '' }
    },
    captureExec: async (args: readonly string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> => ({
      exitCode: 0,
      stdout: args.includes('display-message') ? '0 /dev/ttys9\n' : draw(draft),
      stderr: '',
    }),
    processes: async (): Promise<string> => 'Ss+  claude\nS+   node\n',
    sleep: async (): Promise<void> => {},
  }
}

export const idleBox = (draft: string): string => [RULE, `❯\u00a0${draft}`, RULE, '  ? for shortcuts'].join('\n')
export const busyBox = (draft: string): string => `✳ Working… (esc to interrupt)\n${idleBox(draft)}`
