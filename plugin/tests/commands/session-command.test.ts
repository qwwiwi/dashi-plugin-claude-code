// `/cc model`, `/cc effort`: the result is read back from the session, «Switch
// model?» is answered once for the owner who named the model, and every other
// window is shown, never answered. A played terminal, no tmux, no real time.

import { describe, expect, test } from 'bun:test'

import { runSessionCommand, sameModel, type SessionCommandResult } from '../../src/commands/session-command.js'
import { parseCcCommand } from '../../src/commands/keys.js'
import { handleOobCommand, parseOobCommand, type OobContext } from '../../src/commands/oob.js'
import { AppConfigSchema } from '../../src/config.js'
import { createDialogWatch, type DialogWatch } from '../../src/dialogs/index.js'
import { handleCcmdCallback } from '../../src/telegram/cc-panel-ui.js'
import { COMPOSER, RULE, dialogBlock, quietLog, screen, switchBlock } from '../dialogs/helpers.js'

const OWNER = 164795011
const CHAT = String(OWNER)
const PICKERS = { watchdog: { enabled: true }, relay: { enabled: true } }

const SAVED = 'and saved as your default for new sessions'
const EFFORT_HIGH = 'Set effort level to high (saved as your default for new sessions): Comprehensive implementation'

/** What the session does when a command is entered: a window, an answer line, or nothing. */
type Reaction = { window: string[] } | { answer: string } | 'silent'

// A played Claude Code: an input box, commands, windows. Enter in a window
// chooses the option under the cursor.
class Terminal {
  above: string[] = ['● earlier work', '']
  window: string[] | null = null
  draft = ''
  keys: string[] = []
  /** Enters that landed in a window, with its first line. */
  answered: string[] = []
  reactions = new Map<string, Reaction>()
  /** What follows the answer to a window. */
  afterWindow: Reaction = 'silent'
  onCapture: () => void = () => {}

  text(): string {
    return this.window !== null
      ? [...this.above, ...this.window].join('\n')
      : [...this.above, '', RULE, `❯\u00a0${this.draft}`, ...COMPOSER.slice(2)].join('\n')
  }

  private react(r: Reaction): void {
    if (r === 'silent') return
    if ('window' in r) this.window = r.window
    else this.above.push(`  ⎿  ${r.answer}`)
  }

  exec = async (args: readonly string[]): Promise<{ exitCode: number; stderr: string }> => {
    const key = args[args.length - 1]!
    this.keys.push(key)
    if (args.includes('-l')) this.draft += key
    else if (key === 'C-u') this.draft = ''
    else if (key === 'Enter' && this.window !== null) {
      this.answered.push(this.window[1]!.trim())
      this.window = null
      this.react(this.afterWindow)
    } else if (key === 'Enter') {
      const command = this.draft
      this.draft = ''
      this.above.push(`❯ ${command}`)
      this.react(this.reactions.get(command) ?? 'silent')
    }
    return { exitCode: 0, stderr: '' }
  }

  captureExec = async (): Promise<{ exitCode: number; stdout: string; stderr: string }> => {
    this.onCapture()
    return { exitCode: 0, stdout: this.text(), stderr: '' }
  }
}

interface Sent {
  text: string
  buttons: string[]
}

function rig(opts: { dialogs?: unknown } = {}) {
  const term = new Terminal()
  const sent: Sent[] = []
  const edits: string[] = []
  const clock = { now: 1_000_000 }
  const target = { paneTarget: '%1' }
  const watch: DialogWatch | undefined = createDialogWatch({
    config: AppConfigSchema.parse({
      bot_id: 1,
      allowed_user_ids: [OWNER],
      ...(opts.dialogs !== undefined ? { dialogs: opts.dialogs } : {}),
    }),
    log: quietLog(),
    telegramApi: {
      sendMessage: async (_chat, text, o) => {
        sent.push({ text, buttons: (o.reply_markup?.inline_keyboard ?? []).flat().map((b) => b.text) })
        return { message_id: sent.length }
      },
      editMessageText: async (_chat, _id, text) => {
        edits.push(text)
      },
    },
    tmuxKeysTarget: target,
    secrets: ['hunter2-very-secret'],
    pendingCards: () => false,
    now: () => clock.now,
    exec: term.exec,
    captureExec: term.captureExec,
  })
  const pane = {
    target,
    secrets: ['hunter2-very-secret'],
    ...(watch !== undefined ? { windows: watch } : {}),
    exec: term.exec,
    captureExec: term.captureExec,
    sleep: async (ms: number): Promise<void> => {
      clock.now += ms
    },
    now: () => clock.now,
  }
  const run = (line: string, chatId = CHAT): Promise<SessionCommandResult> => {
    const cc = parseCcCommand(line)
    if ('error' in cc) throw new Error(cc.error)
    return runSessionCommand(cc, chatId, pane, quietLog())
  }
  return { term, sent, edits, clock, watch, pane, run }
}

describe('the owner named the model: «Switch model?» is confirmed once', () => {
  // Without the `dialogs` block: the watchdog is off.
  test('exactly this window for exactly this model gets one Enter and the result is reported', async () => {
    const r = rig()
    r.term.reactions.set('/model sonnet', { window: switchBlock('Sonnet 5.6') })
    r.term.afterWindow = { answer: `Set model to Sonnet 5.6 ${SAVED}` }
    const res = await r.run('model sonnet')
    expect(r.term.answered).toEqual(['Switch model?'])
    expect(r.term.keys).toEqual(['C-u', '/model sonnet', 'Enter', 'Enter'])
    expect(res.html).toContain('Модель: Sonnet 5.6')
    expect(res.keyboard).toBeUndefined()
  })

  test('no window at all: the result alone', async () => {
    const r = rig()
    r.term.reactions.set('/model sonnet', { answer: 'Set model to Sonnet 5.6 for this session only' })
    const res = await r.run('model sonnet')
    expect(res.html).toContain('Модель: Sonnet 5.6')
    expect(res.html).toContain('Только для этой сессии')
    expect(r.term.answered).toEqual([])
  })

  const lookalikes: ReadonlyArray<[string, string[]]> = [
    ['another model', switchBlock('Opus 5.6')],
    ['a longer context', switchBlock('Sonnet 5.6 (1M context)')],
    ['a question of a hook', switchBlock('Sonnet 5.6', { subtitle: 'A PreModelSwitch hook asked you to confirm' })],
    ['a line more', switchBlock('Sonnet 5.6', { extra: 'Usage credits will be charged.' })],
    ['a third option', switchBlock('Sonnet 5.6', { options: ['Yes, switch to Sonnet 5.6', "Yes, and don't ask again", 'No, go back'] })],
    ['two models in one window', switchBlock('Sonnet 5.6', { options: ['Yes, switch to Opus 5.6', 'No, go back'] })],
    ['the cursor on «No»', switchBlock('Sonnet 5.6', { cursor: 1 })],
    ['another title', switchBlock('Sonnet 5.6', { title: 'Change effort level?' })],
    ['a permission prompt', dialogBlock('permission')],
  ]
  for (const [what, window] of lookalikes) {
    test(`a look-alike is shown, not confirmed: ${what}`, async () => {
      const r = rig()
      r.term.reactions.set('/model sonnet', { window })
      const res = await r.run('model sonnet')
      expect(r.term.answered).toEqual([])
      expect(r.term.keys).toEqual(['C-u', '/model sonnet', 'Enter'])
      expect(res.html).toContain('ждёт ответа')
      expect(res.html).not.toContain('Модель:')
      const data = res.keyboard!.inline_keyboard.flat().map((b) => b.callback_data)
      expect(data).toContain('kkey:enter')
    })
  }

  test('a window that changes between the two looks gets no Enter', async () => {
    const r = rig()
    r.term.reactions.set('/model sonnet', { window: switchBlock('Sonnet 5.6') })
    let looks = 0
    r.term.onCapture = () => {
      if (r.term.window !== null && ++looks === 2) r.term.window = dialogBlock('permission')
    }
    await r.run('model sonnet')
    expect(r.term.answered).toEqual([])
  })

  test('the same window a second time is shown, not confirmed again', async () => {
    const r = rig()
    const window = switchBlock('Sonnet 5.6')
    r.term.reactions.set('/model sonnet', { window })
    r.term.afterWindow = { window }
    const res = await r.run('model sonnet')
    expect(r.term.answered).toEqual(['Switch model?'])
    expect(res.html).toContain('ждёт ответа')
  })

  test('/cc effort never confirms it', async () => {
    const r = rig()
    r.term.reactions.set('/effort high', { window: switchBlock('Sonnet 5.6') })
    await r.run('effort high')
    expect(r.term.answered).toEqual([])
  })

  test('which names stand for which model', () => {
    for (const [asked, shown] of [
      ['sonnet', 'Sonnet 5.6'],
      ['Opus', 'Opus 5.6'],
      ['claude-sonnet-5-6', 'Sonnet 5.6'],
      ['claude-opus-5', 'Opus 5'],
      ['claude-haiku-5-5-20260901', 'Haiku 5.5'],
    ] as const) expect([asked, sameModel(asked, shown)]).toEqual([asked, true])
    for (const [asked, shown] of [
      ['sonnet', 'Opus 5.6'],
      ['claude-sonnet-5-5', 'Sonnet 5.6'],
      ['claude-opus-5', 'Opus 5.6'],
      ['default', 'Opus 5.6 (default)'],
      ['opusplan', 'Opus Plan'],
      ['sonnet', 'Sonnet 5.6 (1M context)'],
    ] as const) expect([asked, sameModel(asked, shown)]).toEqual([asked, false])
  })
})

describe('the answer states the result read back from the session', () => {
  test('/cc effort high right after /cc model sonnet', async () => {
    const r = rig()
    r.term.reactions.set('/model sonnet', { window: switchBlock('Sonnet 5.6') })
    r.term.afterWindow = { answer: `Set model to Sonnet 5.6 ${SAVED}` }
    r.term.reactions.set('/effort high', { answer: EFFORT_HIGH })
    // Both sent at once: the second waits for the first.
    const [model, effort] = await Promise.all([r.run('model sonnet'), r.run('effort high')])
    expect(model.html).toContain('Модель: Sonnet 5.6')
    expect(effort.html).toContain('Усилие: high')
    expect(r.term.answered).toEqual(['Switch model?'])
  })

  test('nothing on the screen: sent, the result is not visible, no claim of success', async () => {
    for (const line of ['model sonnet', 'effort high']) {
      const r = rig()
      const res = await r.run(line)
      expect(res.html).toContain('отправлено в сессию')
      expect(res.html).toContain('не видно')
      expect(res.html).not.toContain('Модель:')
      expect(res.html).not.toContain('Усилие:')
    }
  })

  test('the answer to an earlier run of the same command does not count', async () => {
    const r = rig()
    r.term.above.push('❯ /effort high', `  ⎿  ${EFFORT_HIGH}`)
    // The new command never got through: the screen stays as it was.
    r.term.exec = async () => ({ exitCode: 0, stderr: '' })
    r.pane.exec = r.term.exec
    expect((await r.run('effort high')).html).toContain('не видно')
  })

  test('a refusal comes in the words of the session, secrets hidden', async () => {
    const r = rig()
    r.term.reactions.set('/model sonet', { answer: "Model 'sonet' not found hunter2-very-secret" })
    const res = await r.run('model sonet')
    expect(res.html).toContain("Model 'sonet' not found")
    expect(res.html).not.toContain('hunter2')
    expect(res.html).not.toContain('Модель:')
  })

  test('a long answer broken over two lines is read whole', async () => {
    const r = rig()
    r.term.reactions.set('/model sonnet', { answer: 'Set model to Sonnet 5.6 and saved as your\n     default for new sessions' })
    expect((await r.run('model sonnet')).html).toContain('Сохранена и для новых сессий')
  })
})

describe('the session waits on another window', () => {
  test('nothing is typed; plain words and the keypad at once', async () => {
    const r = rig()
    r.term.window = dialogBlock('permissions')
    const res = await r.run('effort high')
    expect(r.term.keys).toEqual([])
    expect(res.status).toBe('blocked')
    expect(res.html).toContain('ждёт ответа в открытом окне')
    expect(res.html).toContain('Add a new rule')
    expect(`${res.html} ${res.toast}`).not.toMatch(/dialog/i)
    expect(res.keyboard!.inline_keyboard.flat().map((b) => b.callback_data)).toContain('kkey:enter')
  })

  test('a known window comes with its own buttons, and only one message has them', async () => {
    const r = rig({ dialogs: PICKERS })
    r.term.above.push('❯ /model')
    r.term.window = switchBlock('Sonnet 5.6')
    const res = await r.run('effort high')
    expect(r.term.keys).toEqual([])
    expect(r.sent.map((m) => m.buttons)).toEqual([['Да, включить Sonnet 5.6', 'Нет, оставить как есть', 'Закрыть без изменений']])
    expect(res.html).toContain('в сообщении выше')
    // The watchdog has nothing to add.
    for (let i = 0; i < 20; i++) {
      await r.watch!.watchdog.tick()
      r.clock.now += 5000
    }
    expect(r.sent).toHaveLength(1)
    // Asked again, the owner gets the buttons at the bottom of the chat.
    await r.run('effort high')
    expect(r.sent).toHaveLength(2)
    expect(r.edits.at(-1)).toContain('в новом сообщении ниже')
  })

  test('the buttons go to the owner chat only: another allowed chat gets the text', async () => {
    const r = rig({ dialogs: PICKERS })
    r.term.above.push('❯ /model')
    r.term.window = switchBlock('Sonnet 5.6')
    const res = await r.run('effort high', '555')
    expect(r.sent).toEqual([])
    expect(res.keyboard).toBeDefined()
  })

  test('the watchdog does not touch the pane while a command drives it', async () => {
    const r = rig({ dialogs: PICKERS })
    r.term.reactions.set('/model sonnet', { window: switchBlock('Sonnet 5.6') })
    r.term.afterWindow = { answer: `Set model to Sonnet 5.6 ${SAVED}` }
    r.pane.sleep = async () => {
      r.clock.now += 5000
      await r.watch!.watchdog.tick()
    }
    await r.run('model sonnet')
    expect(r.sent).toEqual([])
  })
})

describe('a choice by buttons', () => {
  const ctxFor = (r: ReturnType<typeof rig>): OobContext =>
    ({ chatId: CHAT, senderId: CHAT, log: quietLog(), tmuxKeys: r.pane } as unknown as OobContext)

  for (const name of ['model', 'effort'] as const) {
    test(`/cc ${name} without a name: the picker as buttons, no words around it`, async () => {
      const r = rig({ dialogs: PICKERS })
      r.term.reactions.set(`/${name}`, { window: dialogBlock(name) })
      const res = await handleOobCommand(parseOobCommand(`/cc ${name}`)!, ctxFor(r))
      expect(res.replyToTelegram).toBeUndefined()
      expect(r.sent).toHaveLength(1)
      expect(r.sent[0]!.buttons.join(' ')).toContain(name === 'model' ? 'Sonnet 5.6' : 'high')
      expect(r.term.answered).toEqual([])
    })

    test(`the ${name} button of the panel does the same`, async () => {
      const r = rig({ dialogs: PICKERS })
      r.term.reactions.set(`/${name}`, { window: dialogBlock(name) })
      const toasts: string[] = []
      const replies: string[] = []
      await handleCcmdCallback(
        {
          callbackQuery: { data: `ccmd:${name}` },
          from: { id: OWNER },
          chatId: CHAT,
          answerCallbackQuery: async ({ text }) => {
            toasts.push(text)
          },
        },
        {
          allowedUserIds: [OWNER],
          tmuxKeysTarget: r.pane.target,
          log: quietLog(),
          exec: r.pane.exec,
          captureExec: r.pane.captureExec,
          sleep: r.pane.sleep,
          windows: r.watch!,
          sendReply: async (_chat, html) => {
            replies.push(html)
          },
        },
      )
      expect(toasts).toEqual(['открываю выбор'])
      expect(r.sent).toHaveLength(1)
      expect(replies).toEqual([])
    })
  }

  test('without the option buttons the picker comes as text with the keypad', async () => {
    const r = rig()
    r.term.reactions.set('/model', { window: dialogBlock('model') })
    const res = await handleOobCommand(parseOobCommand('/cc model')!, ctxFor(r))
    expect(res.replyToTelegram!.text).toContain('Sonnet 5.6')
    expect(res.replyToTelegram!.inlineKeyboard).toBeDefined()
  })

  test('the screen is never shown outside the private chat of the person who tapped', async () => {
    const r = rig()
    r.term.window = dialogBlock('permissions')
    const replies: string[] = []
    const toasts: string[] = []
    await handleCcmdCallback(
      {
        callbackQuery: { data: 'ccmd:model' },
        from: { id: OWNER },
        chatId: '-100500',
        answerCallbackQuery: async ({ text }) => {
          toasts.push(text)
        },
      },
      {
        allowedUserIds: [OWNER],
        tmuxKeysTarget: r.pane.target,
        log: quietLog(),
        exec: r.pane.exec,
        captureExec: r.pane.captureExec,
        sleep: r.pane.sleep,
        sendReply: async (_chat, html) => {
          replies.push(html)
        },
      },
    )
    expect(replies).toEqual([])
    expect(toasts[0]).toContain('сессия не готова')
  })
})

test('the fixture of a free session is taken as free', async () => {
  const r = rig()
  r.pane.captureExec = async () => ({ exitCode: 0, stdout: screen('idle'), stderr: '' })
  expect((await r.run('effort high')).status).toBe('done')
})
