// A terminal breaks a long line at the pane edge. A secret inside such a line
// stands on the screen in two or more pieces; none of them may reach the
// screen alert, whole or in part.

import { describe, expect, test } from 'bun:test'

import { detectDialog } from '../../src/dialogs/detector.js'
import { buildScreenAlert, redactScreenText } from '../../src/dialogs/ui.js'
import { screen } from './helpers.js'

// Fabricated values in the shapes the masking knows.
const BOT_TOKEN = '123456789:AAHk3mQ9xZ1vB7nL5cR2tY8uW4pS6dF0gJq'
const API_KEY = 'sk-ant-api03-Qw3rTy7uIo9pAs2dFg4hJk6lZx8cVb1nMq5WeRtYuIoPaSdF'
const LISTED = 'WorkshopRecorder0123456789ABCD'

type Wrap = (text: string, columns: number, opts: { hard: boolean; wordWrap: boolean; trim: boolean }) => string
const wrapAnsi = (Bun as unknown as { wrapAnsi: Wrap }).wrapAnsi

// The permission screen at `columns`, its command replaced by `command`
// wrapped the way a pane of that width shows it: one space of indent on
// every line.
function wrappedScreen(command: string, columns: number, wordWrap = true): string {
  const wrapped = wrapAnsi(command, columns - 1, { hard: true, wordWrap, trim: true })
    .split('\n')
    .map((l) => ` ${l.trimEnd()}`)
    .join('\n')
  return screen('permission')
    .replace(/─{130}/g, '─'.repeat(columns))
    .replace('╌\n touch a.txt\n', `╌\n${wrapped}\n`)
}

function commandWith(secret: string, pad: number): string {
  return `curl -s https://api.example.com/v1/send -d {"chat":1001,"note":"${'d'.repeat(pad)}","key":"${secret}","mode":"plain"}`
}

// No 8 characters in a row of the secret, whatever the line breaks.
function pieceOf(secret: string, shown: string): string | null {
  const flat = shown.replace(/\s+/g, '')
  for (let i = 0; i + 8 <= secret.length; i++) {
    const piece = secret.slice(i, i + 8)
    if (flat.includes(piece)) return piece
  }
  return null
}

describe('screen alert: a secret wrapped by the terminal', () => {
  for (const columns of [80, 130]) {
    for (const [name, secret, listed] of [
      ['a bot token', BOT_TOKEN, []],
      ['an API key', API_KEY, []],
      ['a secret from the configured list', LISTED, [LISTED]],
    ] as const) {
      test(`${name} at ${columns} columns, 120 line lengths`, () => {
        const leaks: string[] = []
        let wrappedCases = 0
        // Both ways a pane breaks a line: at the last blank that fits, and
        // strictly at the edge.
        for (const wordWrap of [true, false]) {
          for (let pad = 0; pad < 120; pad++) {
            const text = wrappedScreen(commandWith(secret, pad), columns, wordWrap)
            if (!text.includes(secret)) wrappedCases++
            const det = detectDialog(text)
            expect(det.kind).toBe('screen')
            if (det.kind !== 'screen') continue
            const alert = buildScreenAlert(det.text, listed)
            const piece = pieceOf(secret, alert.html)
            if (piece !== null) leaks.push(`pad ${pad}: ${piece}`)
            // The question itself stays readable.
            expect(alert.html).toContain('Do you want to proceed?')
          }
        }
        // The sweep really moves the secret across the pane edge.
        expect(wrappedCases).toBeGreaterThan(10)
        expect(leaks).toEqual([])
      })
    }
  }

  test('a secret broken over three lines', () => {
    const long = `${LISTED}${'x9Kq'.repeat(40)}`
    const text = wrappedScreen(commandWith(long, 7), 80)
    const det = detectDialog(text)
    if (det.kind !== 'screen') throw new Error('expected a screen dialog')
    expect(pieceOf(long, buildScreenAlert(det.text, [long]).html)).toBeNull()
  })

  test('the 30-line cut comes after the masking: the tail of a secret cut in two is hidden', () => {
    // The break of the secret falls exactly where the last 30 lines begin.
    const head = [' Bash command', ` curl -d {"key":"${LISTED.slice(0, 14)}`]
    const tail = [` ${LISTED.slice(14)}"}`, ...Array.from({ length: 27 }, (_v, i) => ` line ${i}`), ' Do you want to proceed?', ' ❯ 1. Yes']
    expect(tail).toHaveLength(30)
    const alert = buildScreenAlert([...head, ...tail].join('\n'), [LISTED])
    expect(pieceOf(LISTED, alert.html)).toBeNull()
    expect(alert.html).not.toContain(LISTED.slice(14))
    expect(alert.html).toContain('Do you want to proceed?')
    expect(alert.html).not.toContain('Bash command')
  })

  test('text without a wrapped secret is masked exactly as before', () => {
    const text = screen('permission').replace('╌\n touch a.txt\n', `╌\n curl -H ${LISTED} https://example.com/a\n`)
    const det = detectDialog(text)
    if (det.kind !== 'screen') throw new Error('expected a screen dialog')
    const shown = redactScreenText(det.text, [LISTED])
    expect(shown).toContain('curl -H [REDACTED] https://example.com/a')
    expect(shown).toContain(' ❯ 1. Yes\n   2. No')
  })
})
