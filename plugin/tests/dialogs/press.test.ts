// A press on a dialog card: applied once, only by the owner, only in the
// private chat, only while the same dialog is still on the screen.

import { describe, expect, test } from 'bun:test'

import { detectDialog, type MenuDialog } from '../../src/dialogs/detector.js'
import { createDialogRelay, type DialogCallbackContext, type DialogRelay } from '../../src/dialogs/relay.js'
import { menuKeyboard } from '../../src/dialogs/ui.js'
import { quietLog, screen } from './helpers.js'

const OWNER = 164795011
const CHAT = String(OWNER)
const MINUTE = 60_000

// The model picker with the cursor on option `cursor` (0-based).
function modelScreen(cursor: number): string {
  let n = -1
  return screen('model').replace(/^ {2}(?:❯| ) (\d\.  )/gm, (_all, rest: string) => {
    n++
    return `  ${n === cursor ? '❯' : ' '} ${rest}`
  })
}

function trustScreen(cursor: number): string {
  return cursor === 0
    ? screen('trust')
    : screen('trust').replace(' ❯ No, exit', '   No, exit').replace('   Yes, I trust', ' ❯ Yes, I trust')
}

interface Sent {
  messageId: number
  text: string
  keyboard: { text: string; callback_data?: string; style?: string }[][]
}

interface Rig {
  relay: DialogRelay
  keys: string[]
  sent: Sent[]
  edits: Sent[]
  toasts: string[]
  // What the pane shows now.
  pane: { text: string }
  // Called for every key: lets a test play the terminal.
  onKey: { fn: (key: string) => void }
  clock: { now: number }
  tap(data: string, over?: Partial<{ from: number; chatId: number; chatType: string; messageId: number }>): Promise<boolean>
  open(text?: string): Promise<{ dialog: MenuDialog; messageId: number; id: string }>
}

function rig(startText: string, who: { allowed?: number[]; chatId?: string } = {}): Rig {
  const keys: string[] = []
  const sent: Sent[] = []
  const edits: Sent[] = []
  const toasts: string[] = []
  const pane = { text: startText }
  const onKey = { fn: (_key: string): void => {} }
  const clock = { now: 1_000_000 }
  let nextId = 500
  const relay = createDialogRelay({
    log: quietLog(),
    telegramApi: {
      sendMessage: async (_chat, text, opts) => {
        const messageId = nextId++
        sent.push({ messageId, text, keyboard: opts.reply_markup?.inline_keyboard ?? [] })
        return { message_id: messageId }
      },
      editMessageText: async (_chat, messageId, text, opts) => {
        edits.push({ messageId, text, keyboard: opts.reply_markup?.inline_keyboard ?? [] })
      },
    },
    allowedUserIds: who.allowed ?? [OWNER],
    chatId: who.chatId ?? CHAT,
    paneId: 'test-pane',
    capture: async () => pane.text,
    onPane: (work) => work(),
    pressKeys: async (tokens) => {
      for (const t of tokens) {
        keys.push(t)
        onKey.fn(t)
      }
      return true
    },
    secrets: [],
    pickerTimeoutMs: 5 * MINUTE,
    now: () => clock.now,
    sleep: async () => {},
  })
  const tap: Rig['tap'] = async (data, over = {}) => {
    const ctx: DialogCallbackContext = {
      callbackQuery: {
        data,
        messageId: over.messageId ?? sent[sent.length - 1]?.messageId ?? 0,
        chatId: over.chatId ?? OWNER,
        chatType: over.chatType ?? 'private',
      },
      from: { id: over.from ?? OWNER },
      answerCallbackQuery: async (arg) => {
        toasts.push(arg?.text ?? '')
      },
    }
    return relay.handleCallback(ctx)
  }
  const open: Rig['open'] = async (text = pane.text) => {
    const dialog = detectDialog(text, 'test-pane')
    if (dialog.kind !== 'menu') throw new Error('fixture is not a menu')
    const messageId = await relay.open(dialog)
    if (messageId === undefined) throw new Error('card was not sent')
    const id = sent[sent.length - 1]!.keyboard[0]![0]!.callback_data!.split(':')[1]!
    return { dialog, messageId, id }
  }
  return { relay, keys, sent, edits, toasts, pane, onKey, clock, tap, open }
}

// A picker that behaves: arrows move the cursor, Enter and Esc close it.
function playModelPicker(r: Rig, start: number): void {
  let cursor = start
  r.onKey.fn = (key) => {
    if (key === 'up') cursor = Math.max(0, cursor - 1)
    if (key === 'down') cursor = Math.min(4, cursor + 1)
    r.pane.text = key === 'enter' || key === 'esc' ? screen('idle') : modelScreen(cursor)
  }
}

describe('the card', () => {
  test('model picker: the approved look', async () => {
    const r = rig(screen('model'))
    const { id } = await r.open()
    expect(r.sent[0]!.text).toBe(
      '<b>Сессия ждёт выбора</b>\nКакую модель включить\n<i>Без ответа 5 минут закрою, ничего не меняя.</i>',
    )
    expect(r.sent[0]!.keyboard).toEqual([
      [{ text: 'По умолчанию: Opus 5.6', callback_data: `dlg:${id}:o0` }],
      [{ text: 'Opus 5.6', callback_data: `dlg:${id}:o1` }],
      [{ text: 'Fable 5.2', callback_data: `dlg:${id}:o2` }],
      [{ text: 'Sonnet 5.6', callback_data: `dlg:${id}:o3` }],
      [{ text: 'Haiku 5.5 (сейчас)', callback_data: `dlg:${id}:o4` }],
      [{ text: 'Закрыть без изменений', callback_data: `dlg:${id}:x`, style: 'danger' }],
    ])
  })

  test('folder trust: names the folder and the source, offers no closing and no timeout', async () => {
    const r = rig(screen('trust'))
    const { id } = await r.open()
    const text = r.sent[0]!.text
    expect(text).toContain('<b>Сессия ждёт выбора</b>\nДоверять ли этой папке')
    expect(text).toContain('<code>/home/user/project </code>')
    expect(text).toContain('Источник: экран сессии')
    expect(text).not.toContain('закрою')
    expect(r.sent[0]!.keyboard).toEqual([
      [{ text: 'Нет, выйти', callback_data: `dlg:${id}:o0` }],
      [{ text: 'Да, доверяю этой папке', callback_data: `dlg:${id}:o1` }],
    ])
  })

  test('one card per dialog: opening the same dialog again sends nothing', async () => {
    const r = rig(screen('model'))
    await r.open()
    const dialog = detectDialog(screen('model'), 'test-pane') as MenuDialog
    await r.relay.open(dialog)
    expect(r.sent.length).toBe(1)
  })

  test('a long option name is redacted before it is cut', async () => {
    const secret = 'wh-9f3c1a7e-55b2-4d0e-8a61-c0ffee123456'
    const text = screen('resume').replace('Touch a.txt file', `deploy notes, the webhook secret for prod is ${secret}`)
    const dialog = detectDialog(text, 'test-pane') as MenuDialog
    const kb = menuKeyboard(dialog, 'abcde', [secret])
    expect(JSON.stringify(kb)).not.toContain('wh-9f3c')
    expect(kb.inline_keyboard[0]![0]!.text.length).toBeLessThanOrEqual(60)
  })

  test('a secret in an option name is hidden', async () => {
    const leaked = screen('resume').replace('Touch a.txt file', 'Use sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA now')
    const r = rig(leaked)
    await r.open()
    expect(JSON.stringify(r.sent[0])).not.toContain('sk-ant-api03-AAAAAAAAAAAAAAAAAAAA')
  })
})

describe('a press', () => {
  test('moves the cursor, checks it, then confirms once', async () => {
    const r = rig(modelScreen(4))
    playModelPicker(r, 4)
    const { id, messageId } = await r.open()
    await r.tap(`dlg:${id}:o1`)
    expect(r.keys).toEqual(['up', 'up', 'up', 'enter'])
    const last = r.edits[r.edits.length - 1]!
    expect(last.messageId).toBe(messageId)
    expect(last.text).toContain('<b>Выбрано: Opus 5.6</b>')
    expect(last.keyboard).toEqual([])
  })

  test('on the option under the cursor needs only Enter', async () => {
    const r = rig(modelScreen(4))
    playModelPicker(r, 4)
    const { id } = await r.open()
    await r.tap(`dlg:${id}:o4`)
    expect(r.keys).toEqual(['enter'])
  })

  test('another dialog on the screen: «Уже неактуально», no key', async () => {
    const r = rig(screen('model'))
    const { id } = await r.open()
    r.pane.text = screen('model').replace('Sonnet 5.6             Most', 'Sonnet 5.7             Most')
    await r.tap(`dlg:${id}:o1`)
    expect(r.keys).toEqual([])
    expect(r.toasts).toEqual(['Уже неактуально'])
    expect(r.edits[r.edits.length - 1]!.keyboard).toEqual([])
    expect(r.edits[r.edits.length - 1]!.text).toContain('Уже неактуально')
  })

  test('the dialog is gone: «Уже неактуально», no key', async () => {
    const r = rig(screen('model'))
    const { id } = await r.open()
    r.pane.text = screen('idle')
    await r.tap(`dlg:${id}:o1`)
    expect(r.keys).toEqual([])
    expect(r.toasts).toEqual(['Уже неактуально'])
  })

  test('the same text printed by a tool above the input box: no key', async () => {
    const r = rig(screen('model'))
    const { id } = await r.open()
    r.pane.text = `${screen('model')}\n${'─'.repeat(130)}\n❯\u00a0\n${'─'.repeat(130)}\n  ⏵⏵ bypass permissions on (shift+tab to cycle)`
    await r.tap(`dlg:${id}:o1`)
    expect(r.keys).toEqual([])
    expect(r.toasts).toEqual(['Уже неактуально'])
  })

  test('the capture fails: no key, and the card stays for the next try', async () => {
    const r = rig(modelScreen(4))
    playModelPicker(r, 4)
    const { id } = await r.open()
    r.pane.text = ''
    await r.tap(`dlg:${id}:o4`)
    expect(r.keys).toEqual([])
    expect(r.toasts[0]).toContain('Не получилось')
    r.pane.text = modelScreen(4)
    await r.tap(`dlg:${id}:o4`)
    expect(r.keys).toEqual(['enter'])
  })

  test('the cursor did not land on the option: no Enter, the card stays open', async () => {
    const r = rig(modelScreen(4))
    // Arrows do nothing in this terminal.
    const { id } = await r.open()
    await r.tap(`dlg:${id}:o1`)
    expect(r.keys).toEqual(['up', 'up', 'up'])
    expect(r.toasts[0]).toContain('Не получилось')
    // The owner tries again once the terminal obeys.
    playModelPicker(r, 4)
    await r.tap(`dlg:${id}:o3`)
    expect(r.keys.slice(3)).toEqual(['up', 'enter'])
  })

  test('the dialog changed while the cursor moved: no Enter', async () => {
    const r = rig(modelScreen(4))
    r.onKey.fn = () => {
      r.pane.text = screen('permission')
    }
    const { id } = await r.open()
    await r.tap(`dlg:${id}:o3`)
    expect(r.keys).toEqual(['up'])
    expect(r.toasts).toEqual(['Уже неактуально'])
  })

  test('another picker with the cursor on the same row took the screen: no Enter', async () => {
    const r = rig(modelScreen(4))
    r.onKey.fn = () => {
      r.pane.text = modelScreen(3).replace('Sonnet 5.6             Most', 'Sonnet 5.7             Most')
    }
    const { id } = await r.open()
    await r.tap(`dlg:${id}:o3`)
    expect(r.keys).toEqual(['up'])
    expect(r.toasts).toEqual(['Уже неактуально'])
  })

  test('a double tap counts once', async () => {
    const r = rig(modelScreen(4))
    playModelPicker(r, 4)
    const { id } = await r.open()
    await Promise.all([r.tap(`dlg:${id}:o3`), r.tap(`dlg:${id}:o3`), r.tap(`dlg:${id}:o0`)])
    expect(r.keys).toEqual(['up', 'enter'])
    expect(r.toasts.filter((t) => t === 'Уже неактуально').length).toBe(2)
  })

  test('a tap after the choice is made: no key', async () => {
    const r = rig(modelScreen(4))
    playModelPicker(r, 4)
    const { id } = await r.open()
    await r.tap(`dlg:${id}:o4`)
    await r.tap(`dlg:${id}:o1`)
    expect(r.keys).toEqual(['enter'])
    expect(r.toasts[1]).toBe('Уже неактуально')
  })

  test('not the owner: no key', async () => {
    const r = rig(modelScreen(4))
    playModelPicker(r, 4)
    const { id } = await r.open()
    await r.tap(`dlg:${id}:o4`, { from: 999, chatId: 999 })
    expect(r.keys).toEqual([])
    expect(r.toasts).toEqual(['Не авторизован'])
  })

  // The three checks of «who and where» overlap in a normal setup; each must
  // hold on its own.
  test('a user outside the allow-list, even in the chat the card went to: no key', async () => {
    const r = rig(modelScreen(4), { allowed: [OWNER], chatId: '999' })
    playModelPicker(r, 4)
    const { id } = await r.open()
    await r.tap(`dlg:${id}:o4`, { from: 999, chatId: 999 })
    expect(r.keys).toEqual([])
    expect(r.toasts).toEqual(['Не авторизован'])
  })

  test('another allowed user in their own private chat: no key', async () => {
    const r = rig(modelScreen(4), { allowed: [OWNER, 222] })
    playModelPicker(r, 4)
    const { id } = await r.open()
    await r.tap(`dlg:${id}:o4`, { from: 222, chatId: 222 })
    expect(r.keys).toEqual([])
    expect(r.toasts).toEqual(['Не авторизован'])
  })

  test('an allowed user pressing in a chat that is not their own: no key', async () => {
    const r = rig(modelScreen(4), { allowed: [OWNER, 222], chatId: '222' })
    playModelPicker(r, 4)
    const { id } = await r.open()
    await r.tap(`dlg:${id}:o4`, { from: OWNER, chatId: 222 })
    expect(r.keys).toEqual([])
    expect(r.toasts).toEqual(['Не авторизован'])
  })

  test('no sender id: no key', async () => {
    const r = rig(modelScreen(4))
    const { id, messageId } = await r.open()
    const handled = await r.relay.handleCallback({
      callbackQuery: { data: `dlg:${id}:o4`, messageId, chatId: OWNER, chatType: 'private' },
      answerCallbackQuery: async () => {},
    })
    expect(handled).toBe(true)
    expect(r.keys).toEqual([])
  })

  test('the owner in a group chat: no key', async () => {
    const r = rig(modelScreen(4))
    playModelPicker(r, 4)
    const { id } = await r.open()
    await r.tap(`dlg:${id}:o4`, { chatId: -1001234567890, chatType: 'supergroup' })
    await r.tap(`dlg:${id}:o4`, { chatId: OWNER, chatType: 'group' })
    await r.tap(`dlg:${id}:o4`, { chatId: 777, chatType: 'private' })
    expect(r.keys).toEqual([])
    expect(r.toasts).toEqual(['Не авторизован', 'Не авторизован', 'Не авторизован'])
  })

  test('a button of an older card: no key', async () => {
    const r = rig(modelScreen(4))
    playModelPicker(r, 4)
    const { id, messageId } = await r.open()
    await r.tap(`dlg:${id}:o4`, { messageId: messageId - 1 })
    expect(r.keys).toEqual([])
    expect(r.toasts).toEqual(['Уже неактуально'])
  })

  test('an unknown card id or an option that is not there: no key', async () => {
    const r = rig(modelScreen(4))
    playModelPicker(r, 4)
    const { id } = await r.open()
    await r.tap('dlg:zzzzz:o1')
    await r.tap(`dlg:${id}:o7`)
    expect(r.keys).toEqual([])
  })

  test('data that is not ours is not consumed', async () => {
    const r = rig(modelScreen(4))
    expect(await r.tap('kkey:1')).toBe(false)
    expect(await r.tap('dlg:abcde:rm')).toBe(false)
  })

  test('«Закрыть без изменений» sends Esc once', async () => {
    const r = rig(modelScreen(4))
    playModelPicker(r, 4)
    const { id } = await r.open()
    await r.tap(`dlg:${id}:x`)
    expect(r.keys).toEqual(['esc'])
    expect(r.edits[r.edits.length - 1]!.text).toContain('<b>Закрыто без изменений</b>')
  })
})

describe('a dialog that grants something', () => {
  test('asks once more before any key', async () => {
    const r = rig(trustScreen(0))
    r.onKey.fn = (key) => {
      r.pane.text = key === 'down' ? trustScreen(1) : key === 'enter' ? screen('idle') : r.pane.text
    }
    const { id } = await r.open()
    await r.tap(`dlg:${id}:o1`)
    expect(r.keys).toEqual([])
    const ask = r.edits[r.edits.length - 1]!
    expect(ask.text).toContain('Точно выбрать «Да, доверяю этой папке»?')
    expect(ask.keyboard).toEqual([
      [
        { text: 'Да, выбрать', callback_data: `dlg:${id}:c1` },
        { text: 'Назад', callback_data: `dlg:${id}:b` },
      ],
    ])
    await r.tap(`dlg:${id}:c1`)
    expect(r.keys).toEqual(['down', 'enter'])
    expect(r.edits[r.edits.length - 1]!.text).toContain('<b>Выбрано: Да, доверяю этой папке</b>')
  })

  test('a failed try gives the options back, not a dead confirmation', async () => {
    const r = rig(trustScreen(0))
    // Arrows do nothing in this terminal.
    const { id } = await r.open()
    await r.tap(`dlg:${id}:o1`)
    await r.tap(`dlg:${id}:c1`)
    expect(r.keys).toEqual(['down'])
    expect(r.edits[r.edits.length - 1]!.keyboard.length).toBe(2)
  })

  test('a confirmation that was not asked for: no key', async () => {
    const r = rig(trustScreen(0))
    const { id } = await r.open()
    await r.tap(`dlg:${id}:c1`)
    await r.tap(`dlg:${id}:o0`)
    await r.tap(`dlg:${id}:c1`)
    expect(r.keys).toEqual([])
  })

  test('«Назад» returns the options', async () => {
    const r = rig(trustScreen(0))
    const { id } = await r.open()
    await r.tap(`dlg:${id}:o1`)
    await r.tap(`dlg:${id}:b`)
    expect(r.edits[r.edits.length - 1]!.keyboard.length).toBe(2)
    await r.tap(`dlg:${id}:c1`)
    expect(r.keys).toEqual([])
  })

  test('has no Esc button: a forged one sends no key', async () => {
    const r = rig(trustScreen(0))
    const { id } = await r.open()
    await r.tap(`dlg:${id}:x`)
    expect(r.keys).toEqual([])
  })

  test('is never answered on a timeout', async () => {
    const r = rig(trustScreen(0))
    await r.open()
    r.clock.now += 3 * 60 * MINUTE
    await r.relay.sync(detectDialog(r.pane.text, 'test-pane'))
    expect(r.keys).toEqual([])
    expect(r.edits).toEqual([])
  })
})

describe('no answer', () => {
  test('a picker is closed with Esc after 5 minutes, not earlier', async () => {
    const r = rig(modelScreen(4))
    playModelPicker(r, 4)
    await r.open()
    r.clock.now += 5 * MINUTE - 1
    await r.relay.sync(detectDialog(r.pane.text, 'test-pane'))
    expect(r.keys).toEqual([])
    r.clock.now += 1
    await r.relay.sync(detectDialog(r.pane.text, 'test-pane'))
    expect(r.keys).toEqual(['esc'])
    expect(r.edits[r.edits.length - 1]!.text).toContain('Закрыто без изменений: ответа не было 5 минут')
  })

  test('the timeout sends nothing when another dialog took the screen', async () => {
    const r = rig(modelScreen(4))
    await r.open()
    r.clock.now += 6 * MINUTE
    const stale = detectDialog(r.pane.text, 'test-pane')
    r.pane.text = screen('permission')
    await r.relay.sync(stale)
    expect(r.keys).toEqual([])
  })

  test('the dialog left the screen: the card loses its buttons, no key', async () => {
    const r = rig(modelScreen(4))
    const { messageId } = await r.open()
    await r.relay.sync(detectDialog(screen('idle'), 'test-pane'))
    expect(r.keys).toEqual([])
    const last = r.edits[r.edits.length - 1]!
    expect(last.messageId).toBe(messageId)
    expect(last.keyboard).toEqual([])
    expect(last.text).toContain('Уже неактуально')
    expect(r.relay.openFingerprint()).toBeUndefined()
  })
})

test('callback data fits the Telegram limit', async () => {
  const r = rig(screen('model'))
  await r.open()
  for (const row of r.sent[0]!.keyboard) {
    for (const b of row) expect(Buffer.byteLength(b.callback_data ?? '')).toBeLessThanOrEqual(64)
  }
})
