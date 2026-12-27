// A press on a card waits for the queue of the pane like every other key: what
// was read before the wait says nothing about the screen after it.

import { describe, expect, test } from 'bun:test'

import { runOnPaneChain } from '../../src/commands/keys.js'
import { AppConfigSchema } from '../../src/config.js'
import { createDialogWatch } from '../../src/dialogs/index.js'
import { dialogBlock, quietLog, screen, switchBlock } from './helpers.js'

const OWNER = 164795011
let panes = 0

async function pressedWhileQueued(before: string, option: number, after: string, slowSend = false) {
  const target = { paneTarget: `%queue${++panes}` }
  const keys: string[] = []
  const sent: { text: string; data: string[] }[] = []
  const toasts: string[] = []
  let text = before
  const watch = createDialogWatch({
    config: AppConfigSchema.parse({
      bot_id: 1,
      allowed_user_ids: [OWNER],
      dialogs: { watchdog: { enabled: true }, relay: { enabled: true } },
    }),
    log: quietLog(),
    telegramApi: {
      sendMessage: async (_chat, html, o) => {
        sent.push({ text: html, data: (o.reply_markup?.inline_keyboard ?? []).flat().map((b) => b.callback_data ?? '') })
        // The card of the new window never gets its answer from Telegram.
        if (slowSend && sent.length > 1) await new Promise(() => {})
        return { message_id: sent.length }
      },
      editMessageText: async () => {},
    },
    tmuxKeysTarget: target,
    secrets: [],
    pendingCards: () => false,
    exec: async (args) => {
      keys.push(args[args.length - 1]!)
      return { exitCode: 0, stderr: '' }
    },
    captureExec: async () => ({ exitCode: 0, stdout: text, stderr: '' }),
  })!
  const { detectDialog } = await import('../../src/dialogs/detector.js')
  const menu = detectDialog(before, `  ${target.paneTarget}`)
  if (menu.kind !== 'menu') throw new Error('not a menu')
  await watch.showCard(String(OWNER), menu)

  let free = (): void => {}
  const busy = runOnPaneChain(target, () => new Promise<void>((resolve) => (free = resolve)))
  const pressed = watch.relay!.handleCallback({
    callbackQuery: { data: sent[0]!.data[option]!, messageId: 1, chatId: OWNER, chatType: 'private' },
    from: { id: OWNER },
    answerCallbackQuery: async (arg) => {
      toasts.push(arg?.text ?? '')
    },
  })
  await Bun.sleep(10)
  text = after
  free()
  await Promise.all([busy, pressed])
  return { keys, sent, toasts }
}

const model = (cursor: number): string => {
  let n = -1
  return screen('model').replace(/^ {2}(?:❯| ) (\d\. {2})/gm, (_all, rest: string) => `  ${++n === cursor ? '❯' : ' '} ${rest}`)
}
const question = ['● earlier work', '', '❯ /model sonnet', ...switchBlock('Sonnet 5.6')].join('\n')

describe('the window changes while a press waits for the queue', () => {
  test('an unknown window: no key, and the owner is shown it', async () => {
    const r = await pressedWhileQueued(model(0), 0, ['● work', ...dialogBlock('permission')].join('\n'))
    expect(r.keys).toEqual([])
    expect(r.toasts).toEqual(['Уже неактуально'])
    expect(r.sent).toHaveLength(2)
    expect(r.sent[1]!.text).toContain('Do you want to proceed?')
    expect(r.sent[1]!.data).toContain('kkey:enter')
  })

  test('a send that hangs does not hold the press, and with it the next message', async () => {
    const r = await pressedWhileQueued(model(0), 0, ['● work', ...dialogBlock('permission')].join('\n'), true)
    expect(r.keys).toEqual([])
    expect(r.toasts).toEqual(['Уже неактуально'])
    expect(r.sent).toHaveLength(2)
  }, 2000)

  test('another known window: no key, and it comes with its own buttons', async () => {
    const r = await pressedWhileQueued(model(0), 0, question)
    expect(r.keys).toEqual([])
    expect(r.sent[1]!.text).toContain('Сменить модель на Sonnet 5.6?')
  })

  test('no window any more: no key', async () => {
    const r = await pressedWhileQueued(model(0), 0, screen('idle'))
    expect(r.keys).toEqual([])
    expect(r.sent).toHaveLength(1)
  })

  test('the cursor was moved: Enter is not pressed on another option', async () => {
    const r = await pressedWhileQueued(model(0), 0, model(2))
    // The played screen stands still, so the cursor never lands.
    expect(r.keys).toEqual(['Up', 'Up'])
    expect(r.toasts).toEqual(['Не получилось выбрать, попробуй ещё раз'])
  })
})
