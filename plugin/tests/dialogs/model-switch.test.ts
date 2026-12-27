// «Switch model?» as a menu: recognised whole, only as the last block of the
// screen and only under `/model`; a press goes through the relay's procedure.

import { describe, expect, test } from 'bun:test'

import { detectDialog, type MenuDialog } from '../../src/dialogs/detector.js'
import { createDialogRelay } from '../../src/dialogs/relay.js'
import { menuCardHead } from '../../src/dialogs/ui.js'
import { asToolOutput, quietLog, switchBlock } from './helpers.js'

const OWNER = 164795011
const on = (block: string[], echo = '❯ /model sonnet'): string => ['● earlier work', '', echo, ...block].join('\n')

// The program breaks a long line between words and keeps its indent.
function wrap(block: string[], width: number): string[] {
  return block.flatMap((line) => {
    if (/^─+$/.test(line)) return ['─'.repeat(width)]
    const indent = /^ */.exec(line)![0]
    const out: string[] = []
    let row = ''
    for (const word of line.trim().split(' ')) {
      if (row !== '' && indent.length + row.length + 1 + word.length > width) {
        out.push(indent + row)
        row = word
      } else row = row === '' ? word : `${row} ${word}`
    }
    return [...out, indent + row]
  })
}

function hookBlock(words: string): string[] {
  const block = switchBlock('Opus 5.6', { subtitle: 'A PreModelSwitch hook asked you to confirm' })
  return block.map((l) => (l.includes('cached') ? `  ${words}` : l))
}

function menu(text: string): MenuDialog {
  const det = detectDialog(text, 'p')
  if (det.kind !== 'menu') throw new Error(`not a menu: ${det.kind}`)
  return det
}

describe('detector', () => {
  test('its own two options, the cursor, the model and the command above it', () => {
    const m = menu(on(switchBlock('Sonnet 5.6')))
    expect(m.signature).toBe('model-switch')
    expect(m.options.map((o) => o.label)).toEqual(['Да, включить Sonnet 5.6', 'Нет, оставить как есть'])
    expect(m.cursor).toBe(0)
    expect(m.escCloses).toBe(true)
  })

  test('after the picker, and with the older footer', () => {
    expect(menu(on(switchBlock('Sonnet 5.6'), '❯\u00a0/model')).signature).toBe('model-switch')
    expect(menu(on(switchBlock('Sonnet 5.6', { footer: 'Enter to confirm · Esc to cancel' }))).signature).toBe('model-switch')
  })

  test('a pane of 48 columns breaks the subtitle, the sentence and a long option', () => {
    const m = menu(on(wrap(switchBlock('Sonnet 5.6 (1M context, preview)'), 48)))
    expect(m.options.map((o) => o.label)).toEqual(['Да, включить Sonnet 5.6 (1M context, preview)', 'Нет, оставить как есть'])
    expect(m.fingerprint).toBe(menu(on(wrap(switchBlock('Sonnet 5.6 (1M context, preview)'), 130))).fingerprint)
  })

  test('raised by a PreModelSwitch hook: the same buttons, the words of the hook as they are', () => {
    const block = hookBlock('Opus costs more this week.')
    for (const b of [block, wrap(block, 48)]) {
      const m = menu(on(b))
      expect(m.question).toContain('хук PreModelSwitch')
      expect(m.detail).toBe('Opus costs more this week.')
      expect(m.escCloses).toBe(true)
      expect(menuCardHead(m, { secrets: [], pickerTimeoutMs: 300_000 })).toContain('Opus costs more this week.')
    }
    expect(menu(on(block)).fingerprint).not.toBe(menu(on(hookBlock('Another reason.'))).fingerprint)
  })

  test('another model is another dialog', () => {
    expect(menu(on(switchBlock('Sonnet 5.6'))).fingerprint).not.toBe(menu(on(switchBlock('Opus 5.6'))).fingerprint)
  })

  test('printed by a tool it is no dialog', () => {
    expect(detectDialog(asToolOutput(['❯ /model sonnet', ...switchBlock('Sonnet 5.6')])).kind).toBe('none')
  })

  test('without the input box a printed copy is still not a menu', () => {
    // Tool output is indented, so its rule and its echo do not start at column 0.
    expect(detectDialog(asToolOutput(['❯ /model sonnet', ...switchBlock('Sonnet 5.6')], [])).kind).not.toBe('menu')
  })

  test('whatever differs from the table is text, not buttons', () => {
    for (const text of [
      on(switchBlock('Sonnet 5.6'), '❯ switch the model'),
      on(switchBlock('Sonnet 5.6', { extra: 'One line more.' })),
      on(switchBlock('Sonnet 5.6', { subtitle: 'Somebody asked you to confirm' })),
      on(switchBlock('Sonnet 5.6', { options: ['Yes, switch to Sonnet 5.6', 'No, go back', 'Always'] })),
      on(switchBlock('Sonnet 5.6', { options: ['Yes, switch to Opus 5.6', 'No, go back'] })),
      on(switchBlock('Sonnet 5.6', { options: ['No, go back', 'Yes, switch to Sonnet 5.6'] })),
    ]) expect(detectDialog(text).kind).toBe('screen')
  })
})

test('a press on «Нет» moves the cursor, looks again and confirms once', async () => {
  let text = on(switchBlock('Sonnet 5.6'))
  const keys: string[] = []
  let data: string[] = []
  const relay = createDialogRelay({
    log: quietLog(),
    telegramApi: {
      sendMessage: async (_c, _t, o) => {
        data = (o.reply_markup?.inline_keyboard ?? []).flat().map((b) => b.callback_data ?? '')
        return { message_id: 7 }
      },
      editMessageText: async () => {},
    },
    allowedUserIds: [OWNER],
    chatId: String(OWNER),
    paneId: 'p',
    capture: async () => text,
    onPane: (work) => work(),
    pressKeys: async (tokens) => {
      keys.push(...tokens)
      if (tokens[0] === 'down') text = on(switchBlock('Sonnet 5.6', { cursor: 1 }))
      return true
    },
    secrets: [],
    pickerTimeoutMs: 300_000,
    sleep: async () => {},
  })
  await relay.open(menu(text))
  await relay.handleCallback({
    callbackQuery: { data: data[1]!, messageId: 7, chatId: OWNER, chatType: 'private' },
    from: { id: OWNER },
    answerCallbackQuery: async () => {},
  })
  expect(keys).toEqual(['down', 'enter'])
})
