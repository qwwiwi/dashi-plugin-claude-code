import { describe, expect, test } from 'bun:test'

import {
  CC_PANEL_COMMANDS,
  CCMD_PREFIX,
  buildCcKeyboard,
  handleCcmdCallback,
  parseCcmdCallback,
  type CcmdCallbackContext,
  type CcmdCallbackDeps,
} from '../../src/telegram/cc-panel-ui.js'
import type { Logger } from '../../src/log.js'
import { busyBox, fakePane, idleBox } from '../dialogs/helpers.js'

const log = { info() {}, warn() {}, error() {}, debug() {} } as unknown as Logger
const ALLOWED = [164795011]
const PANE = { paneTarget: '%1', socketPath: '/tmp/s' }

function makeCtx(data: string, fromId: number | undefined): {
  ctx: CcmdCallbackContext
  answers: string[]
} {
  const answers: string[] = []
  const ctx: CcmdCallbackContext = {
    callbackQuery: { data },
    from: { id: fromId },
    answerCallbackQuery: async (arg) => {
      answers.push(arg.text)
    },
  }
  return { ctx, answers }
}

function capturingExec(draw = idleBox): { calls: string[][]; deps: CcmdCallbackDeps } {
  const { calls, ...pane } = fakePane(draw)
  return { calls, deps: { allowedUserIds: ALLOWED, tmuxKeysTarget: PANE, log, ...pane } }
}

describe('parseCcmdCallback', () => {
  test('accepts a whitelisted command', () => {
    expect(parseCcmdCallback(`${CCMD_PREFIX}compact`)).toBe('compact')
    expect(parseCcmdCallback(`${CCMD_PREFIX}model`)).toBe('model')
  })

  test('rejects unknown command, wrong prefix, empty, non-string', () => {
    expect(parseCcmdCallback(`${CCMD_PREFIX}rm`)).toBeNull()
    expect(parseCcmdCallback(`${CCMD_PREFIX}compact extra`)).toBeNull()
    expect(parseCcmdCallback('kkey:1')).toBeNull()
    expect(parseCcmdCallback(`${CCMD_PREFIX}`)).toBeNull()
    expect(parseCcmdCallback(`${CCMD_PREFIX}__proto__`)).toBeNull()
    expect(parseCcmdCallback(`${CCMD_PREFIX}constructor`)).toBeNull()
    expect(parseCcmdCallback(`${CCMD_PREFIX}toString`)).toBeNull()
    expect(parseCcmdCallback(`${CCMD_PREFIX}Compact`)).toBeNull()
    expect(parseCcmdCallback(`${CCMD_PREFIX}compact `)).toBeNull()
    // @ts-expect-error runtime guard for non-string
    expect(parseCcmdCallback(undefined)).toBeNull()
  })
})

describe('buildCcKeyboard', () => {
  test('exposes exactly the whitelisted commands as ccmd: callbacks', () => {
    const kb = buildCcKeyboard()
    const datas = kb.inline_keyboard.flat().map((b) => b.callback_data)
    expect(datas.sort()).toEqual(
      CC_PANEL_COMMANDS.map((c) => `${CCMD_PREFIX}${c.name}`).sort(),
    )
  })
})

describe('handleCcmdCallback', () => {
  test('unauthorized user id: toast, NO command typed', async () => {
    const { calls, deps } = capturingExec()
    const { ctx, answers } = makeCtx(`${CCMD_PREFIX}compact`, 999)
    await handleCcmdCallback(ctx, deps)
    expect(calls.length).toBe(0)
    expect(answers[0]).toContain('не авторизовано')
  })

  test('missing id is unauthorized (fail-closed)', async () => {
    const { calls, deps } = capturingExec()
    const { ctx, answers } = makeCtx(`${CCMD_PREFIX}compact`, undefined)
    await handleCcmdCallback(ctx, deps)
    expect(calls.length).toBe(0)
    expect(answers[0]).toContain('не авторизовано')
  })

  test('authorized + valid command types /<name> into pane', async () => {
    // Use a non-control command (`context`): typed by session-command.ts.
    // (compact/clear have their own state-aware routing, covered separately.)
    const { calls, deps } = capturingExec()
    const { ctx, answers } = makeCtx(`${CCMD_PREFIX}context`, ALLOWED[0]!)
    await handleCcmdCallback(ctx, deps)
    expect(calls.map((c) => c[c.length - 1])).toEqual(['C-u', '/context', 'Enter'])
    // Entered, but nobody looked at what came of it.
    expect(answers[0]).toBe('отправлено: /context')
  })

  test('authorized + unknown command: toast, NO command typed', async () => {
    const { calls, deps } = capturingExec()
    const { ctx, answers } = makeCtx(`${CCMD_PREFIX}reboot`, ALLOWED[0]!)
    await handleCcmdCallback(ctx, deps)
    expect(calls.length).toBe(0)
    expect(answers[0]).toContain('неизвестная команда')
  })

  test('no pane resolvable: toast, NO command typed', async () => {
    const calls: string[][] = []
    const deps: CcmdCallbackDeps = {
      allowedUserIds: ALLOWED,
      log,
      exec: async (args) => {
        calls.push([...args])
        return { exitCode: 0, stderr: '' }
      },
    }
    const { ctx, answers } = makeCtx(`${CCMD_PREFIX}compact`, ALLOWED[0]!)
    await handleCcmdCallback(ctx, deps)
    expect(calls.length).toBe(0)
    expect(answers[0]).toContain('pane недоступен')
  })
})

// ─────────────────────────────────────────────────────────────────────
// Control-command routing (task 6): `clear` and `compact` go through the
// state-aware sendControlCommand (probe → interrupt → confirm), while every
// other panel command goes through runSessionCommand. We prove the split by
// scripting capture-pane snapshots for the control path and asserting the
// send-keys / capture-pane calls.
// ─────────────────────────────────────────────────────────────────────

const IDLE = [
  '╭────────────────────────────────╮',
  '│ >                              │',
  '╰────────────────────────────────╯',
  '  ? for shortcuts',
].join('\n')

const COMPACTING = [
  '❯ /compact',
  'Compacting conversation…',
  '╭────────────────────────────────╮',
  '│ >                              │',
  '╰────────────────────────────────╯',
].join('\n')

const BUSY = [
  '✳ Working… (esc to interrupt)',
  '╭────────────────────────────────╮',
  '│ >                              │',
  '╰────────────────────────────────╯',
].join('\n')

// Idle pane with a typed '/cmd' draft — the pre-Enter TOCTOU snapshot (FIX-3).
function typed(cmd: string): string {
  return [
    '╭────────────────────────────────╮',
    `│ > /${cmd}                        │`,
    '╰────────────────────────────────╯',
    '  ? for shortcuts',
  ].join('\n')
}

const noSleep = async (_ms: number): Promise<void> => {}

// Builds deps whose capture-pane fake replays the scripted panes and whose
// send-keys fake records every call. sleep is a no-op so confirm polls are instant.
function controlDeps(panes: string[]): {
  sends: string[][]
  captures: string[][]
  deps: CcmdCallbackDeps
} {
  const sends: string[][] = []
  const captures: string[][] = []
  let i = 0
  const deps: CcmdCallbackDeps = {
    allowedUserIds: ALLOWED,
    tmuxKeysTarget: PANE,
    log,
    exec: async (args) => {
      sends.push([...args])
      return { exitCode: 0, stderr: '' }
    },
    captureExec: async (args) => {
      captures.push([...args])
      const out = i < panes.length ? panes[i]! : (panes[panes.length - 1] ?? '')
      i++
      return { exitCode: 0, stdout: out, stderr: '' }
    },
    sleep: noSleep,
  }
  return { sends, captures, deps }
}

describe('handleCcmdCallback control routing', () => {
  test('compact → reliable path: probes pane (capture-pane) then confirms fire', async () => {
    // probe → pre-Enter re-check (FIX-3) → confirm.
    const { sends, captures, deps } = controlDeps([IDLE, typed('compact'), COMPACTING])
    const { ctx, answers } = makeCtx(`${CCMD_PREFIX}compact`, ALLOWED[0]!)
    await handleCcmdCallback(ctx, deps)
    // capture-pane was used (state-aware), and /compact typed + Enter submitted.
    expect(captures.some((c) => c.includes('capture-pane'))).toBe(true)
    expect(sends.some((c) => c.includes('/compact'))).toBe(true)
    expect(sends.some((c) => c.includes('Enter'))).toBe(true)
    expect(answers[0]).toContain('выполнено: /compact')
  })

  // FIX-7: the destructive `clear` button posts the /new confirm card — it is
  // NEVER a one-tap clear. Nothing is typed into the pane at tap time.
  test('clear → posts the /new confirm card, types NOTHING into the pane', async () => {
    const cards: { chatId: string; text: string; keyboard: unknown }[] = []
    const sends: string[][] = []
    const deps: CcmdCallbackDeps = {
      allowedUserIds: ALLOWED,
      tmuxKeysTarget: PANE,
      log,
      exec: async (args) => {
        sends.push([...args])
        return { exitCode: 0, stderr: '' }
      },
      sendConfirmCard: async (chatId, text, keyboard) => {
        cards.push({ chatId, text, keyboard })
      },
    }
    const ctx: CcmdCallbackContext = {
      callbackQuery: { data: `${CCMD_PREFIX}clear` },
      from: { id: ALLOWED[0]! },
      chatId: '164795011',
      answerCallbackQuery: async () => {},
    }
    await handleCcmdCallback(ctx, deps)
    expect(cards.length).toBe(1)
    expect(cards[0]!.chatId).toBe('164795011')
    expect(cards[0]!.text).toContain('Новый диалог')
    // Not a single keystroke typed into the pane.
    expect(sends.length).toBe(0)
  })

  // FIX-7 fail-closed: without a way to post the card, `clear` refuses rather
  // than fall back to a one-tap destructive clear.
  test('clear without sendConfirmCard → refuses, types NOTHING', async () => {
    const sends: string[][] = []
    const deps: CcmdCallbackDeps = {
      allowedUserIds: ALLOWED,
      tmuxKeysTarget: PANE,
      log,
      exec: async (args) => {
        sends.push([...args])
        return { exitCode: 0, stderr: '' }
      },
    }
    const { ctx, answers } = makeCtx(`${CCMD_PREFIX}clear`, ALLOWED[0]!)
    await handleCcmdCallback(ctx, deps)
    expect(sends.length).toBe(0)
    expect(answers[0]).toContain('недоступно')
  })

  test('compact busy → reports «не выполнено: агент занят» (state-aware refusal)', async () => {
    // busy then still busy after Escape → busy verdict.
    const { deps } = controlDeps([BUSY, BUSY])
    const { ctx, answers } = makeCtx(`${CCMD_PREFIX}compact`, ALLOWED[0]!)
    await handleCcmdCallback(ctx, deps)
    expect(answers[0]).toContain('не выполнено: агент занят')
  })

  // IT2-1: a non-control button tapped while a permission dialog is OPEN must NOT
  // blind-fire — the trailing Enter would approve the dialog. Refuse, send nothing.
  test('non-control command (status) on a DIALOG pane refuses, types NOTHING', async () => {
    const dialog = [
      '│ Do you want to proceed?        │',
      '│ ❯ 1. Yes                       │',
      '│   2. No                        │',
    ].join('\n')
    const { calls: sends, deps } = capturingExec(() => dialog)
    const { ctx, answers } = makeCtx(`${CCMD_PREFIX}status`, ALLOWED[0]!)
    await handleCcmdCallback(ctx, deps)
    expect(sends.length).toBe(0) // never typed into an open dialog
    expect(answers[0]).toContain('сессия не готова')
    expect(answers[0]).toContain('ждёт ответа')
    expect(answers[0]).not.toContain('dialog')
  })

  // IT2-1: likewise a BUSY pane refuses (the command would be queued behind a
  // running tool), rather than blind-firing.
  test('non-control command (context) on a BUSY pane refuses, types NOTHING', async () => {
    const { calls: sends, deps } = capturingExec(busyBox)
    const { ctx, answers } = makeCtx(`${CCMD_PREFIX}context`, ALLOWED[0]!)
    await handleCcmdCallback(ctx, deps)
    expect(sends.length).toBe(0)
    expect(answers[0]).toContain('сессия не готова')
    expect(answers[0]).toContain('работает')
  })
})
