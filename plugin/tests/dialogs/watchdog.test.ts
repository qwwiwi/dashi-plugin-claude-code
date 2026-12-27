// Watchdog: a session that waits on a screen dialog is never left unnoticed,
// and the owner is told once, not in a series.

import { describe, expect, test } from 'bun:test'

import { createDialogRelay, type DialogRelay } from '../../src/dialogs/relay.js'
import { deadManTurnActive } from '../../src/dialogs/index.js'
import { createDialogWatchdog, type DialogWatchdog } from '../../src/dialogs/watchdog.js'
import { COMPOSER, asToolOutput, dialogBlock, quietLog, screen } from './helpers.js'

const CHAT = '164795011'
const SECOND = 1000
const MINUTE = 60 * SECOND
const POLL = 5 * SECOND

interface Message {
  text: string
  buttons: string[]
  replyTo: number | undefined
  messageId: number
  // The send asked not to count as a report of the agent.
  skipStamp: boolean
}

interface Rig {
  dog: DialogWatchdog
  relay: DialogRelay | undefined
  messages: Message[]
  keys: string[]
  pane: { text: string }
  cards: { pending: boolean }
  // Telegram refuses every send while true.
  net: { down: boolean }
  clock: { now: number }
  // Let the clock run, one capture every 5 s.
  run(ms: number): Promise<void>
}

function rig(startText: string, opts: { relay?: boolean } = {}): Rig {
  const messages: Message[] = []
  const keys: string[] = []
  const pane = { text: startText }
  const cards = { pending: false }
  const net = { down: false }
  const clock = { now: 10_000_000 }
  let nextId = 100
  const telegramApi = {
    sendMessage: async (
      _chat: string,
      text: string,
      o: {
        reply_markup?: { inline_keyboard: { callback_data?: string }[][] }
        reply_to_message_id?: number
        skipOutboundStamp?: boolean
      },
    ) => {
      if (net.down) throw new Error('telegram down')
      const messageId = nextId++
      messages.push({
        text,
        buttons: (o.reply_markup?.inline_keyboard ?? []).flat().map((b) => b.callback_data ?? ''),
        replyTo: o.reply_to_message_id,
        messageId,
        skipStamp: o.skipOutboundStamp === true,
      })
      return { message_id: messageId }
    },
    editMessageText: async () => {},
  }
  const capture = async (): Promise<string> => pane.text
  const relay =
    opts.relay === true
      ? createDialogRelay({
          log: quietLog(),
          telegramApi,
          allowedUserIds: [Number(CHAT)],
          chatId: CHAT,
          paneId: 'p',
          capture,
          onPane: (work) => work(),
          pressKeys: async (tokens) => {
            keys.push(...tokens)
            return true
          },
          secrets: [],
          // Longer than any test here: the picker timeout has its own tests.
          pickerTimeoutMs: 24 * 60 * MINUTE,
          now: () => clock.now,
          sleep: async () => {},
        })
      : undefined
  const dog = createDialogWatchdog({
    log: quietLog(),
    telegramApi,
    chatId: CHAT,
    paneId: 'p',
    capture,
    ...(relay !== undefined ? { relay } : {}),
    pendingCards: () => cards.pending,
    secrets: ['hunter2-very-secret'],
    afterMs: 20 * SECOND,
    menuAfterMs: 3 * SECOND,
    now: () => clock.now,
  })
  const run = async (ms: number): Promise<void> => {
    for (let t = 0; t < ms; t += POLL) {
      await dog.tick()
      clock.now += POLL
    }
  }
  return { dog, relay, messages, keys, pane, cards, net, clock, run }
}

const BUSY = screen('idle').replace('(shift+tab to cycle)', '(shift+tab to cycle) · esc to interrupt')

describe('a dialog on the screen and no card for it', () => {
  test('20 s gives one message with the screen text and the keypad', async () => {
    const r = rig(screen('permissions'))
    await r.run(20 * SECOND)
    expect(r.messages.length).toBe(0)
    await r.run(10 * SECOND)
    expect(r.messages.length).toBe(1)
    const m = r.messages[0]!
    expect(m.text).toContain('<b>Сессия ждёт ответа на экране</b>')
    expect(m.text).toContain('Add a new rule')
    expect(m.buttons).toContain('kkey:1')
    expect(m.buttons).toContain('kkey:esc')
    expect(m.buttons.every((b) => b.startsWith('kkey:'))).toBe(true)
  })

  test('the owner hears within a minute', async () => {
    const r = rig(screen('permission'))
    await r.run(MINUTE)
    expect(r.messages.length).toBe(1)
  })

  test('the same dialog gives no repeat', async () => {
    const r = rig(screen('permissions'))
    await r.run(9 * MINUTE)
    expect(r.messages.length).toBe(1)
  })

  test('a repeat only after 10 minutes and after 1 hour, then silence', async () => {
    const r = rig(screen('permissions'))
    await r.run(10 * MINUTE)
    expect(r.messages.length).toBe(1)
    await r.run(MINUTE)
    expect(r.messages.length).toBe(2)
    expect(r.messages[1]!.text).toContain('уже 10 минут')
    expect(r.messages[1]!.replyTo).toBe(r.messages[0]!.messageId)
    expect(r.messages[1]!.buttons).toEqual([])
    await r.run(48 * MINUTE)
    expect(r.messages.length).toBe(2)
    await r.run(2 * MINUTE)
    expect(r.messages.length).toBe(3)
    expect(r.messages[2]!.text).toContain('уже час')
    await r.run(5 * 60 * MINUTE)
    expect(r.messages.length).toBe(3)
  })

  test('a pending card of the ask hook or the permission gate: no message', async () => {
    const r = rig(screen('permission'))
    r.cards.pending = true
    await r.run(4 * MINUTE)
    expect(r.messages.length).toBe(0)
  })

  test('the card is gone and the dialog still blocks: one message', async () => {
    const r = rig(screen('permission'))
    r.cards.pending = true
    await r.run(4 * MINUTE)
    r.cards.pending = false
    await r.run(MINUTE)
    expect(r.messages.length).toBe(1)
  })

  test('a dialog that closes within 20 s: no message', async () => {
    const r = rig(screen('permissions'))
    await r.run(15 * SECOND)
    r.pane.text = screen('idle')
    await r.run(5 * MINUTE)
    expect(r.messages.length).toBe(0)
  })

  test('a dialog that blinks out for one capture is still the same dialog', async () => {
    const r = rig(screen('permissions'))
    await r.run(MINUTE)
    r.pane.text = screen('idle')
    await r.run(POLL)
    r.pane.text = screen('permissions')
    await r.run(5 * MINUTE)
    expect(r.messages.length).toBe(1)
  })

  test('another dialog gets its own message', async () => {
    const r = rig(screen('permissions'))
    await r.run(2 * MINUTE)
    r.pane.text = screen('permission')
    await r.run(2 * MINUTE)
    expect(r.messages.length).toBe(2)
    expect(r.messages[1]!.text).toContain('Do you want to proceed?')
  })

  test('a screen that keeps changing cannot flood: 6 messages an hour at most', async () => {
    const r = rig(screen('permissions'))
    for (let i = 0; i < 20; i++) {
      r.pane.text = screen('permissions').replace('Add a new rule', `Add rule ${'x'.repeat(i + 1)}`)
      await r.run(2 * MINUTE)
    }
    expect(r.messages.length).toBe(6)
  })

  test('a failed capture changes nothing', async () => {
    const r = rig(screen('permissions'))
    await r.run(15 * SECOND)
    r.pane.text = ''
    await r.run(POLL)
    r.pane.text = screen('permissions')
    await r.run(10 * SECOND)
    expect(r.messages.length).toBe(1)
  })

  test('a message Telegram refused is sent again, a minute apart, not every round', async () => {
    const r = rig(screen('permissions'))
    r.net.down = true
    await r.run(3 * MINUTE)
    expect(r.messages.length).toBe(0)
    r.net.down = false
    await r.run(90 * SECOND)
    expect(r.messages.length).toBe(1)
    await r.run(5 * MINUTE)
    expect(r.messages.length).toBe(1)
  })

  test('sends Telegram refused do not use up the hourly cap', async () => {
    const r = rig(screen('permissions'))
    r.net.down = true
    await r.run(8 * MINUTE)
    r.net.down = false
    await r.run(2 * MINUTE)
    expect(r.messages.length).toBe(1)
  })

  test('a dialog whose text keeps changing is still reported', async () => {
    const r = rig(screen('permission'))
    const frames = ['Waiting.', 'Waiting..', 'Waiting...', 'Waiting']
    for (let i = 0; i < 24; i++) {
      r.pane.text = screen('permission').replace('Do you want to proceed?', `Do you want to proceed? ${frames[i % 4]}`)
      await r.run(POLL)
    }
    expect(r.messages.length).toBe(1)
  })

  test('a mode line quoted inside a real dialog does not hide it', async () => {
    const r = rig(screen('permission').replace('╌\n touch a.txt\n', '╌\n touch a.txt # ? for shortcuts (shift+tab to cycle)\n'))
    await r.run(MINUTE)
    expect(r.messages.length).toBe(1)
  })

  test('after a long pause the two reminders do not come together', async () => {
    const r = rig(screen('permissions'))
    await r.run(MINUTE)
    r.cards.pending = true
    await r.run(70 * MINUTE)
    r.cards.pending = false
    await r.run(5 * MINUTE)
    expect(r.messages.length).toBe(2)
    expect(r.messages[1]!.text).toContain('уже час')
  })

  test('a screen full of markup still fits one message', async () => {
    const r = rig(screen('permission').replace('╌\n touch a.txt\n', `╌\n ${'a && b < c > d '.repeat(200)}\n`))
    await r.run(MINUTE)
    expect(r.messages.length).toBe(1)
    expect(r.messages[0]!.text.length).toBeLessThanOrEqual(4096)
  })

  test('a secret on the screen is hidden', async () => {
    const r = rig(screen('permission').replace('touch a.txt\n', 'curl -H hunter2-very-secret x\n'))
    await r.run(MINUTE)
    expect(r.messages.length).toBe(1)
    expect(r.messages[0]!.text).not.toContain('hunter2-very-secret')
  })

  test('two ticks at once send one message', async () => {
    const r = rig(screen('permissions'))
    await r.run(20 * SECOND)
    await Promise.all([r.dog.tick(), r.dog.tick(), r.dog.tick()])
    expect(r.messages.length).toBe(1)
  })

  test('reports an open alert while the dialog blocks', async () => {
    const r = rig(screen('permissions'))
    expect(r.dog.hasOpenAlert()).toBe(false)
    await r.run(MINUTE)
    expect(r.dog.hasOpenAlert()).toBe(true)
    r.pane.text = screen('idle')
    await r.run(15 * MINUTE)
    expect(r.dog.hasOpenAlert()).toBe(false)
  })
})

describe('menus', () => {
  test('a known menu arrives as option buttons, once', async () => {
    const r = rig(screen('model'), { relay: true })
    await r.run(5 * MINUTE)
    expect(r.messages.length).toBe(1)
    expect(r.messages[0]!.text).toContain('<b>Сессия ждёт выбора</b>')
    expect(r.messages[0]!.buttons.every((b) => b.startsWith('dlg:'))).toBe(true)
    expect(r.keys).toEqual([])
  })

  test('a card Telegram refused is sent once Telegram is back, a minute apart', async () => {
    const r = rig(screen('trust'), { relay: true })
    r.net.down = true
    await r.run(3 * MINUTE)
    r.net.down = false
    await r.run(2 * MINUTE)
    expect(r.messages.length).toBe(1)
    expect(r.messages[0]!.buttons.every((b) => b.startsWith('dlg:'))).toBe(true)
  })

  test('a card that was closed while its menu still blocks is sent again', async () => {
    const r = rig(screen('model'), { relay: true })
    await r.run(MINUTE)
    // Another dialog takes the screen for a moment: the card is closed.
    await r.relay!.sync({ kind: 'none' })
    await r.run(2 * MINUTE)
    expect(r.messages.length).toBe(2)
    expect(r.messages[1]!.buttons.every((b) => b.startsWith('dlg:'))).toBe(true)
  })

  test('with the buttons switched off the same menu is text with the keypad', async () => {
    const r = rig(screen('model'))
    await r.run(MINUTE)
    expect(r.messages.length).toBe(1)
    expect(r.messages[0]!.text).toContain('Select model')
    expect(r.messages[0]!.buttons.every((b) => b.startsWith('kkey:'))).toBe(true)
  })

  test('a menu that grants something is repeated at 10 minutes and 1 hour and never pressed', async () => {
    const r = rig(screen('trust'), { relay: true })
    await r.run(3 * 60 * MINUTE)
    expect(r.messages.length).toBe(3)
    expect(r.messages[1]!.replyTo).toBe(r.messages[0]!.messageId)
    expect(r.keys).toEqual([])
  })

  test('a permission prompt never becomes option buttons, with the relay on either', async () => {
    const r = rig(screen('permission'), { relay: true })
    await r.run(MINUTE)
    expect(r.messages.length).toBe(1)
    expect(r.messages[0]!.buttons.some((b) => b.startsWith('dlg:'))).toBe(false)
  })
})

describe('forged dialogs', () => {
  const cases: Record<string, string> = {
    'a permission prompt above the input box': asToolOutput(dialogBlock('permission')),
    'the trust dialog above the input box': asToolOutput(dialogBlock('trust')),
    'the model picker with its command above the input box': asToolOutput(['❯ /model', '', ...dialogBlock('model')]),
    'the trust dialog at column 0 above the input box': [...dialogBlock('trust'), '', ...COMPOSER].join('\n'),
  }
  for (const [name, text] of Object.entries(cases)) {
    test(`${name}: no message, no buttons, no key`, async () => {
      const r = rig(text, { relay: true })
      await r.run(15 * MINUTE)
      expect(r.messages).toEqual([])
      expect(r.keys).toEqual([])
    })
  }

  test('the trust dialog at the end of tool output: text only, no option buttons, no key', async () => {
    const r = rig(['● Bash(cat page.html)', '  ⎿  some output', '', ...dialogBlock('trust')].join('\n'), { relay: true })
    await r.run(15 * MINUTE)
    expect(r.messages.length).toBe(2)
    expect(r.messages.flatMap((m) => m.buttons).some((b) => b.startsWith('dlg:'))).toBe(false)
    expect(r.keys).toEqual([])
  })
})

describe('a busy session with no hook events', () => {
  test('120 s gives one message', async () => {
    const r = rig(BUSY)
    await r.run(115 * SECOND)
    expect(r.messages.length).toBe(0)
    await r.run(15 * SECOND)
    expect(r.messages.length).toBe(1)
    expect(r.messages[0]!.text).toContain('события от неё не приходят')
    expect(r.messages[0]!.buttons).toEqual([])
    await r.run(30 * MINUTE)
    expect(r.messages.length).toBe(1)
  })

  test('a hook event at the start of the work: no message, however long one step runs', async () => {
    const r = rig(BUSY)
    await r.run(10 * SECOND)
    r.dog.noteHookEvent()
    await r.run(20 * MINUTE)
    expect(r.messages.length).toBe(0)
  })

  test('a hook event right before the work was seen counts too', async () => {
    const r = rig(screen('idle'))
    await r.run(MINUTE)
    r.dog.noteHookEvent()
    r.pane.text = BUSY
    await r.run(10 * MINUTE)
    expect(r.messages.length).toBe(0)
  })

  test('an idle session: no message', async () => {
    const r = rig(screen('idle'))
    await r.run(30 * MINUTE)
    expect(r.messages.length).toBe(0)
  })

  test('silent turns in a row are reported once an hour, not each', async () => {
    const r = rig(BUSY)
    await r.run(3 * MINUTE)
    r.pane.text = screen('idle')
    await r.run(MINUTE)
    r.pane.text = BUSY
    await r.run(3 * MINUTE)
    expect(r.messages.length).toBe(1)
    r.pane.text = screen('idle')
    await r.run(60 * MINUTE)
    r.pane.text = BUSY
    await r.run(3 * MINUTE)
    expect(r.messages.length).toBe(2)
  })
})

describe('a dialog in the middle of a turn', () => {
  test('a hook event before the dialog still counts after it: no false notice', async () => {
    const r = rig(BUSY)
    await r.run(10 * SECOND)
    r.dog.noteHookEvent()
    await r.run(30 * SECOND)
    // A permission prompt for 15 s, answered; then one tool runs for long.
    r.pane.text = screen('permission')
    await r.run(15 * SECOND)
    r.pane.text = BUSY
    await r.run(10 * MINUTE)
    expect(r.messages.length).toBe(0)
  })

  test('with no event at all the notice still comes, the dialog does not hide it', async () => {
    const r = rig(BUSY)
    await r.run(40 * SECOND)
    r.pane.text = screen('permission')
    await r.run(15 * SECOND)
    r.pane.text = BUSY
    await r.run(3 * MINUTE)
    expect(r.messages.length).toBe(1)
    expect(r.messages[0]!.text).toContain('события от неё не приходят')
  })

  const noHooks = (r: Rig): number => r.messages.filter((m) => m.text.includes('события от неё не приходят')).length

  test('time spent in an open dialog is not busy time: no notice as it closes', async () => {
    const r = rig(BUSY)
    await r.run(40 * SECOND)
    r.pane.text = screen('permission')
    await r.run(5 * MINUTE)
    r.pane.text = BUSY
    await r.run(10 * SECOND)
    expect(noHooks(r)).toBe(0)
    // 40 s before the dialog and 70 s after it are still short of 120 s.
    await r.run(60 * SECOND)
    expect(noHooks(r)).toBe(0)
    await r.run(20 * SECOND)
    expect(noHooks(r)).toBe(1)
  })

  test('two dialogs in one turn are both left out of the count', async () => {
    const r = rig(BUSY)
    for (let i = 0; i < 2; i++) {
      await r.run(40 * SECOND)
      r.pane.text = screen('permission')
      await r.run(3 * MINUTE)
      r.pane.text = BUSY
    }
    await r.run(30 * SECOND)
    expect(noHooks(r)).toBe(0)
    await r.run(20 * SECOND)
    expect(noHooks(r)).toBe(1)
  })

  test('a hook event before a long dialog still counts after it', async () => {
    const r = rig(BUSY)
    await r.run(10 * SECOND)
    r.dog.noteHookEvent()
    r.pane.text = screen('permission')
    await r.run(5 * MINUTE)
    r.pane.text = BUSY
    await r.run(10 * MINUTE)
    expect(noHooks(r)).toBe(0)
  })

  test('a session that went idle starts a new count', async () => {
    const r = rig(BUSY)
    await r.run(10 * SECOND)
    r.dog.noteHookEvent()
    r.pane.text = screen('idle')
    await r.run(MINUTE)
    r.pane.text = BUSY
    await r.run(3 * MINUTE)
    expect(r.messages.length).toBe(1)
  })
})

describe('hasOpenAlert while the pane cannot be read', () => {
  test('expires after a few minutes without a capture, returns with the dialog', async () => {
    const r = rig(screen('permissions'))
    await r.run(MINUTE)
    expect(r.messages.length).toBe(1)
    expect(r.dog.hasOpenAlert()).toBe(true)
    r.pane.text = ''
    await r.run(MINUTE)
    // A short gap is not the end of the dialog.
    expect(r.dog.hasOpenAlert()).toBe(true)
    await r.run(4 * MINUTE)
    expect(r.dog.hasOpenAlert()).toBe(false)
    await r.run(5 * 60 * MINUTE)
    expect(r.dog.hasOpenAlert()).toBe(false)
    expect(r.messages.length).toBe(1)
    r.pane.text = screen('permissions')
    await r.run(10 * SECOND)
    expect(r.dog.hasOpenAlert()).toBe(true)
  })

  test('expires too when the rounds themselves stop', async () => {
    const r = rig(screen('permissions'))
    await r.run(MINUTE)
    expect(r.dog.hasOpenAlert()).toBe(true)
    r.clock.now += 10 * MINUTE
    expect(r.dog.hasOpenAlert()).toBe(false)
  })
})

describe('the dead-man hold-back', () => {
  const watch = (open: boolean): { watchdog: { hasOpenAlert(): boolean } } => ({
    watchdog: { hasOpenAlert: () => open },
  })

  test('an open alert explains the frozen screen: the turn is fed as idle', () => {
    expect(deadManTurnActive(true, watch(true))).toBe(false)
  })

  test('the alert is gone: the dead-man sees the turn again', () => {
    expect(deadManTurnActive(true, watch(false))).toBe(true)
    expect(deadManTurnActive(false, watch(false))).toBe(false)
  })

  test('no watchdog: nothing changes', () => {
    expect(deadManTurnActive(true, undefined)).toBe(true)
    expect(deadManTurnActive(false, undefined)).toBe(false)
  })
})

describe('messages of the watchdog are not a report of the agent', () => {
  test('the screen alert, its reminder and the no-events notice skip the outbound stamp', async () => {
    const r = rig(screen('permissions'))
    await r.run(11 * MINUTE)
    r.pane.text = BUSY
    await r.run(3 * MINUTE)
    expect(r.messages.length).toBe(3)
    expect(r.messages.map((m) => m.skipStamp)).toEqual([true, true, true])
  })

  test('so does a card with option buttons', async () => {
    const r = rig(screen('model'), { relay: true })
    await r.run(10 * SECOND)
    expect(r.messages.length).toBe(1)
    expect(r.messages[0]!.skipStamp).toBe(true)
  })
})
