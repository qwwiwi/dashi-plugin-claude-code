import { describe, expect, test } from 'bun:test'

import {
  capturePane,
  classifyPane,
  controlFired,
  type KeysCaptureExec,
} from '../../src/commands/keys.js'

// ─── Canned pane snapshots (Claude Code TUI v2.1.200 shapes) ─────────────

const IDLE = [
  'assistant said something useful',
  '╭────────────────────────────────╮',
  '│ >                              │',
  '╰────────────────────────────────╯',
  '  ? for shortcuts',
].join('\n')

const BUSY = [
  '● Running a tool…',
  '✳ Working… (esc to interrupt)',
  '╭────────────────────────────────╮',
  '│ >                              │',
  '╰────────────────────────────────╯',
].join('\n')

const DIALOG = [
  '╭─ Bash command ─────────────────╮',
  '│ rm -rf /tmp/x                  │',
  '│                                │',
  '│ Do you want to proceed?        │',
  '│ ❯ 1. Yes                       │',
  '│   2. No                        │',
  '╰────────────────────────────────╯',
].join('\n')

// A dialog that ALSO shows the busy interrupt hint — classifyPane must still
// call it a dialog (dialog is checked before busy).
const DIALOG_WITH_INTERRUPT = [
  '✳ Working… (esc to interrupt)',
  '│ Do you want to proceed?        │',
  '│ ❯ 1. Yes                       │',
].join('\n')

const UNKNOWN = 'openclaw@mac ~ % raw shell prompt, no TUI markers'

// After /clear (v2.1.200): a fresh `❯ /clear` echo, the transcript collapses to
// the welcome banner, and the idle footer returns. NOTE: there is NO
// "Ctrl+Y to paste" line in this build — the clear-success signal is the fresh
// `❯ /clear` echo (+ the transcript collapse), never a paste hint.
const CLEARED = [
  '❯ /clear',
  '✻ Welcome back to Claude Code',
  '╭────────────────────────────────╮',
  '│ >                              │',
  '╰────────────────────────────────╯',
  '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
].join('\n')

// After /compact accepted: echoed command + Compacting banner, composer empty.
const COMPACTING = [
  '❯ /compact',
  'Compacting conversation…',
  '╭────────────────────────────────╮',
  '│ >                              │',
  '╰────────────────────────────────╯',
].join('\n')

// The command was typed but never submitted — it still sits in the composer.
const NOT_SUBMITTED = [
  '╭────────────────────────────────╮',
  '│ > /clear                       │',
  '╰────────────────────────────────╯',
  '  ? for shortcuts',
].join('\n')

// ─── Fakes: no real tmux, scripted capture-pane outputs ───────────────────

// Returns each scripted snapshot in order; once the script is exhausted it
// repeats the last one (so polling loops don't have to be counted exactly).
function scriptedCapture(outputs: string[]): { calls: string[][]; exec: KeysCaptureExec } {
  const calls: string[][] = []
  let i = 0
  const exec: KeysCaptureExec = async (args) => {
    calls.push([...args])
    const out = i < outputs.length ? outputs[i]! : (outputs[outputs.length - 1] ?? '')
    i++
    return { exitCode: 0, stdout: out, stderr: '' }
  }
  return { calls, exec }
}

// ─── classifyPane (pure) ─────────────────────────────────────────────────

describe('classifyPane', () => {
  test('idle / busy / dialog / unknown are labelled correctly', () => {
    expect(classifyPane(IDLE)).toBe('idle')
    expect(classifyPane(BUSY)).toBe('busy')
    expect(classifyPane(DIALOG)).toBe('dialog')
    expect(classifyPane(UNKNOWN)).toBe('unknown')
  })

  test('dialog wins over busy when both hints are present', () => {
    expect(classifyPane(DIALOG_WITH_INTERRUPT)).toBe('dialog')
  })

  test('idle needs a composer hint AND no interrupt hint', () => {
    expect(classifyPane('? for shortcuts')).toBe('idle')
    expect(classifyPane('shift+tab to cycle')).toBe('idle')
    // interrupt hint present ⇒ never idle
    expect(classifyPane('? for shortcuts\n✳ Working… (esc to interrupt)')).toBe('busy')
  })

  test('empty capture (failed capture-pane) → unknown, never idle', () => {
    expect(classifyPane('')).toBe('unknown')
  })

  // v2.1.201 (regression 2026-07-06): the busy footer dropped "esc to interrupt"
  // in favour of a spinner line "✢ … (Nm Ns · ↓ Nk tokens)". Without matching it
  // a busy pane classified as 'unknown' and the compact button refused.
  test('v2.1.201 spinner (no "esc to interrupt") is still busy', () => {
    expect(classifyPane('✢ Триггерю… (6m 7s · ↓ 14.5k tokens)')).toBe('busy')
    expect(classifyPane('✶ Working… (12s · ↓ 800 tokens)')).toBe('busy')
    expect(classifyPane('· Cogitating… (1m 3s · ↑ 2.1k tokens)')).toBe('busy')
    // the spinner tail must NOT make a plain idle/bypass footer read as busy
    expect(classifyPane('⏵⏵ bypass permissions on (shift+tab to cycle)')).toBe('idle')
  })

  // Multi-agent composer (newest Claude Code build): the idle footer dropped
  // both "shift+tab to cycle" and "? for shortcuts" in favour of a composer
  // affordance line ending in "… · ← for agents · ↓ to manage". Without matching
  // its stable tail markers the idle pane classified as 'unknown' and the compact
  // button refused ("не удалось определить состояние сессии").
  test('multi-agent composer footer (no shift+tab / ? for shortcuts) is idle', () => {
    expect(
      classifyPane('⏵⏵ bypass permissions on · 2 shells · ← for agents · ↓ to manage'),
    ).toBe('idle')
    // the bare structural tail (both affordances + glyphs, in order) also matches
    expect(classifyPane('← for agents · ↓ to manage')).toBe('idle')
  })

  // Codex fix-loop (2026-07-14): the tail is matched STRUCTURALLY (one regex over
  // both ordered affordances + their glyphs) rather than by loose `for agents` /
  // `to manage` substrings. Generic bottom-chrome text that merely CONTAINS those
  // words — help/error/partial-render — must NOT read as idle, or the reliable
  // compact path would blind-Enter a non-idle pane. These two cases returned
  // 'idle' against the pre-fix-loop loose-substring HEAD (a proven regression);
  // they must now be 'unknown'.
  test('generic "for agents" / "to manage" text without the structural tail is not idle', () => {
    expect(classifyPane('Use /agents for agents to collaborate')).toBe('unknown')
    expect(classifyPane('Press ↓ to manage settings')).toBe('unknown')
  })

  test('multi-agent footer WITH interrupt hint stays busy (busy wins)', () => {
    expect(
      classifyPane(
        '⏵⏵ bypass permissions on · 2 shells · esc to interrupt · ← for agents · ↓ to manage',
      ),
    ).toBe('busy')
  })

  // Fable fix-loop 2 (2026-07-14, live-proven BLOCK): the multi-agent build
  // renders the IDENTICAL idle footer tail `← for agents · ↓ to manage` (NO
  // `esc to interrupt`) while the MAIN turn is still running but BLOCKED waiting
  // on a background subagent. The busy spinner-token regex misses because the
  // agent-list line `· ↓ 134.0k tokens` has no closing `)`, and the structural
  // footer tail matches → this pane classified as IDLE, so compact would
  // blind-send `/compact` + Enter into a running turn (a frequent state — bg
  // subagents run constantly). The transient `Waiting for N background agent(s)
  // to finish` line only appears while the main turn is actively blocked and
  // disappears when the turn ends → the correct busy discriminator. This canned
  // snapshot reproduces the exact bottom chrome from a real captured pane in
  // that state (scratchpad/live-capture.txt) faithfully, same glyphs.
  const BACKGROUND_WAIT = [
    '✻ Waiting for 1 background agent to finish',
    '',
    '──────────────────────────────────────────────────────────────────────',
    '❯ Делегируй рестарт после мержа',
    '──────────────────────────────────────────────────────────────────────',
    '  ⏵⏵ bypass permissions on · 2 shells · ← for agents · ↓ to manage',
    '',
    '  ● main',
    '  ◯ general-purpose  Fable review classifyPane fix                                        4m 48s · ↓ 134.0k tokens',
  ].join('\n')

  test('background-wait pane (main turn blocked on a subagent) is busy, not idle', () => {
    // RED against HEAD 83af4bf: no `esc to interrupt`, the token line has no
    // closing `)` so the spinner regex misses, and the footer tail matches → the
    // pre-fix classifyPane returned 'idle'. The `Waiting for N background
    // agent(s) to finish` busy marker (checked before idle) now makes it busy.
    expect(classifyPane(BACKGROUND_WAIT)).toBe('busy')
    // plural form of the wait line also reads busy
    expect(classifyPane('✻ Waiting for 3 background agents to finish')).toBe('busy')
  })

  // The OPPOSITE state must stay idle: once the main turn ends the wait line is
  // gone, but the `◯ <agent> … Nk tokens` list line PERSISTS while a background
  // agent keeps running and the composer is genuinely idle. This is the exact
  // idle case this PR fixes — the token-list line (no closing `)`) must NOT
  // false-busy it, which is why we did NOT relax the spinner regex to a
  // paren-less form.
  test('genuinely-idle composer with a background agent still running is idle', () => {
    const idleWithBgAgent = [
      '  ⏵⏵ bypass permissions on · 2 shells · ← for agents · ↓ to manage',
      '',
      '  ● main',
      '  ◯ general-purpose  some task label                                                     4m 48s · ↓ 134.0k tokens',
    ].join('\n')
    expect(classifyPane(idleWithBgAgent)).toBe('idle')
  })

  // Codex fix-loop 2 (2026-07-14): the structural footer regex uses
  // horizontal-whitespace-only separators (`[^\S\n]+`, not `\s+`), so the tail
  // cannot be ASSEMBLED across two adjacent chrome lines. Here the two
  // affordances render on SEPARATE lines INSIDE the bottom-12 window with NO
  // real single-line idle composer footer. This is a meaningful negative: the
  // pre-fix `\s+` regex spanned the newline between `·` and `↓` and falsely read
  // this as idle (the reason the guard exists); the `[^\S\n]+` regex must NOT
  // match across the line break → unknown (refuse, never blind-Enter).
  test('footer tail split across two adjacent chrome lines is not idle (unknown)', () => {
    const split = [
      'assistant said something useful',
      '  ← for agents ·',
      '  ↓ to manage',
    ].join('\n')
    expect(classifyPane(split)).toBe('unknown')
  })

  // FIX-5 (Fable M3): markers are anchored to the BOTTOM UI chrome, so the
  // agent's own transcript quoting "Do you want to proceed?" / "esc to
  // interrupt" (this very plugin discusses these strings) far above the
  // composer is NOT misread as live pane state.
  test('transcript far above that QUOTES chrome text is not misread', () => {
    const geom = [
      'The plugin discusses: Do you want to proceed?',
      'and also the string: esc to interrupt — quoted here',
      'filler line 3',
      'filler line 4',
      'filler line 5',
      'filler line 6',
      'filler line 7',
      'filler line 8',
      'filler line 9',
      'filler line 10',
      'filler line 11',
      'filler line 12',
      '╭────────────────────────────────╮',
      '│ >                              │',
      '╰────────────────────────────────╯',
      '  ? for shortcuts',
    ].join('\n')
    // Bottom chrome is a clean idle composer → idle, NOT dialog/busy.
    expect(classifyPane(geom)).toBe('idle')
  })
})

// ─── capturePane ─────────────────────────────────────────────────────────

describe('capturePane', () => {
  test('returns stdout and issues the right capture-pane args', async () => {
    const cap = scriptedCapture([IDLE])
    const out = await capturePane({ paneTarget: '%7', socketPath: '/tmp/s' }, cap.exec)
    expect(out).toBe(IDLE)
    expect(cap.calls).toEqual([['-S', '/tmp/s', 'capture-pane', '-p', '-t', '%7']])
  })

  test('returns empty string on tmux failure', async () => {
    const exec: KeysCaptureExec = async () => ({ exitCode: 1, stdout: '', stderr: 'no pane' })
    const out = await capturePane({ paneTarget: '%9' }, exec)
    expect(out).toBe('')
  })
})

// ─── controlFired (pure) ─────────────────────────────────────────────────

describe('controlFired', () => {
  const twice = COMPACTING.replace('╭', '❯ /compact\nCompacting conversation…\n╭')

  test('a new sign counts, also right after an earlier run', () => {
    expect(controlFired('compact', COMPACTING, IDLE)).toBe(true)
    expect(controlFired('compact', twice, COMPACTING)).toBe(true)
    expect(controlFired('clear', CLEARED, IDLE)).toBe(true)
  })

  test('an old sign, a command still in the box or queued does not', () => {
    expect(controlFired('compact', COMPACTING, COMPACTING)).toBe(false)
    expect(controlFired('clear', NOT_SUBMITTED, IDLE)).toBe(false)
    expect(controlFired('compact', `${COMPACTING}\n  Press up to edit queued messages`, IDLE)).toBe(false)
  })

  // Neither the count of echoes nor the length of the screen can grow here.
  test('/clear on a session that was already clear', () => {
    expect(controlFired('clear', CLEARED, CLEARED)).toBe(true)
  })
})
