// How the dialog watch is switched on and what it may do to the pane.

import { describe, expect, test } from 'bun:test'

import { AppConfigSchema, resolveDialogsConfig, type AppConfig } from '../../src/config.js'
import { createDialogWatch, dlgContextOf } from '../../src/dialogs/index.js'
import { quietLog, screen } from './helpers.js'

const OWNER = 164795011

function config(dialogs?: unknown, over: Record<string, unknown> = {}): AppConfig {
  return AppConfigSchema.parse({
    bot_id: 1,
    allowed_user_ids: [OWNER],
    ...(dialogs !== undefined ? { dialogs } : {}),
    ...over,
  })
}

interface Sent {
  chatId: string
  text: string
}

function build(cfg: AppConfig, opts: { pane?: boolean; captureText?: string } = {}) {
  const tmux: string[][] = []
  const sent: Sent[] = []
  const clock = { now: 5_000_000 }
  const watch = createDialogWatch({
    config: cfg,
    log: quietLog(),
    telegramApi: {
      sendMessage: async (chatId, text) => {
        sent.push({ chatId, text })
        return { message_id: 1 }
      },
      editMessageText: async () => {},
    },
    ...(opts.pane === false ? {} : { tmuxKeysTarget: { paneTarget: 'agent:0.0', socketName: 'sock' } }),
    secrets: [],
    pendingCards: () => false,
    now: () => clock.now,
    exec: async (args) => {
      tmux.push([...args])
      return { exitCode: 0, stderr: '' }
    },
    captureExec: async (args) => {
      tmux.push([...args])
      return { exitCode: 0, stdout: opts.captureText ?? screen('idle'), stderr: '' }
    },
  })
  return { watch, tmux, sent, clock }
}

describe('configuration', () => {
  test('everything is off by default', () => {
    const d = resolveDialogsConfig(config())
    expect(d).toEqual({
      watchdogEnabled: false,
      relayEnabled: false,
      afterMs: 20_000,
      pollMs: 5_000,
      menuAfterMs: 3_000,
      pickerTimeoutMs: 300_000,
    })
    expect(build(config()).watch).toBeUndefined()
  })

  test('the buttons need the watchdog: alone they stay off', () => {
    const d = resolveDialogsConfig(config({ relay: { enabled: true } }))
    expect(d.relayEnabled).toBe(false)
    expect(build(config({ relay: { enabled: true } })).watch).toBeUndefined()
  })

  test('a capture rhythm that cannot keep «within a minute» is refused', () => {
    expect(() => config({ watchdog: { enabled: true, poll_ms: 60_000 } })).toThrow()
    expect(() => config({ watchdog: { enabled: true, after_ms: 120_000 } })).toThrow()
  })

  test('no pane or no owner chat: off', () => {
    const on = { watchdog: { enabled: true }, relay: { enabled: true } }
    expect(build(config(on), { pane: false }).watch).toBeUndefined()
    // The owner chat must also be a user who may press.
    expect(build(config(on, { owner_chat_ids: [555], allowed_user_ids: [OWNER] })).watch).toBeUndefined()
  })
})

describe('the pane', () => {
  const on = config({ watchdog: { enabled: true }, relay: { enabled: true } })

  test('a round reads the visible screen of the configured pane', async () => {
    const { watch, tmux } = build(on)
    await watch!.watchdog.tick()
    expect(tmux).toEqual([['-L', 'sock', 'capture-pane', '-p', '-t', 'agent:0.0']])
  })

  test('messages go to the owner private chat only', async () => {
    const { watch, sent, clock } = build(on, { captureText: screen('trust') })
    for (let i = 0; i < 3; i++) {
      await watch!.watchdog.tick()
      clock.now += 5_000
    }
    expect(sent.length).toBe(1)
    expect(sent[0]!.chatId).toBe(String(OWNER))
    expect(sent[0]!.text).toContain('Сессия ждёт выбора')
  })

  test('only whitelisted keys reach the pane', async () => {
    const { watch, tmux } = build(on)
    expect(await watch!.pressKeys(['up', 'enter'])).toBe(true)
    expect(tmux).toEqual([
      ['-L', 'sock', 'send-keys', '-t', 'agent:0.0', 'Up'],
      ['-L', 'sock', 'send-keys', '-t', 'agent:0.0', 'Enter'],
    ])
    tmux.length = 0
    expect(await watch!.pressKeys(['rm -rf /'])).toBe(false)
    expect(await watch!.pressKeys(['up', 'C-c'])).toBe(false)
    expect(await watch!.pressKeys([])).toBe(false)
    expect(tmux).toEqual([])
  })
})

test('the grammY context gives the message, its chat and the chat type', () => {
  const ctx = dlgContextOf({
    callbackQuery: { data: 'dlg:abcde:o1', message: { message_id: 7, chat: { id: OWNER, type: 'private' } } },
    from: { id: OWNER },
    answerCallbackQuery: async () => true,
    editMessageReplyMarkup: async () => true,
  })
  expect(ctx.callbackQuery).toEqual({ data: 'dlg:abcde:o1', messageId: 7, chatId: OWNER, chatType: 'private' })
  expect(ctx.from).toEqual({ id: OWNER })
  const bare = dlgContextOf({
    callbackQuery: { data: 'dlg:abcde:o1' },
    answerCallbackQuery: async () => true,
    editMessageReplyMarkup: async () => true,
  })
  expect(bare.callbackQuery).toEqual({ data: 'dlg:abcde:o1' })
  expect(bare.from).toEqual({ id: undefined })
})
