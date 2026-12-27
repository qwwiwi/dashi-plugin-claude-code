// `/cc model`, `/cc effort`: typed only into a free Claude Code, the result is
// read back from the session, and every window is shown, never answered. A
// played terminal, no tmux, no real time.

import { describe, expect, test } from 'bun:test'

import { boxHolds, closeSessionCommands, runSessionCommand, type SessionCommandResult, type SessionPane } from '../../src/commands/session-command.js'
import { parseCcCommand, sendNamedKey } from '../../src/commands/keys.js'
import { claudeInForeground } from '../../src/commands/pane-program.js'
import { executeOobResult, handleOobCommand, parseOobCommand, type OobContext } from '../../src/commands/oob.js'
import { AppConfigSchema } from '../../src/config.js'
import { createDialogWatch, type DialogWatch } from '../../src/dialogs/index.js'
import { handleCcmdCallback, startCcmdCallback } from '../../src/telegram/cc-panel-ui.js'
import { handleNewqCallback } from '../../src/telegram/newq-confirm-ui.js'
import { RULE, dialogBlock, quietLog, screen, switchBlock } from '../dialogs/helpers.js'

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
  /** Runs before a key takes effect. */
  onKey: (key: string) => void = () => {}
  /** What `ps` says about the terminal, and whether tmux is in copy mode. */
  processes = 'Ss+  claude\nS+   node\n'
  copyMode = false
  /** Rows of the pane; what is above them is history. */
  rows = 1000
  /** A full-screen program leaves nothing in the history of tmux. */
  keepsHistory = true
  rule = RULE

  text(): string {
    return this.window !== null
      ? [...this.above, ...this.window].join('\n')
      : [...this.above, '', this.rule, `❯\u00a0${this.draft}`, this.rule, '  ? for shortcuts'].join('\n')
  }

  exec = async (args: readonly string[]): Promise<{ exitCode: number; stderr: string }> => {
    const key = args[args.length - 1]!
    this.keys.push(key)
    if (args.includes('-l')) this.draft += key
    else if (key === 'C-u') this.draft = ''
    else if (key === 'Enter' && this.window !== null) {
      this.answered.push(this.window[1]!.trim())
      this.window = null
    } else if (key === 'Enter') {
      const command = this.draft
      this.draft = ''
      this.above.push(`❯ ${command}`)
      const r = this.reactions.get(command) ?? 'silent'
      if (r !== 'silent') {
        if ('window' in r) this.window = r.window
        else this.above.push(`  ⎿  ${r.answer}`)
      }
    }
    this.onKey(key)
    return { exitCode: 0, stderr: '' }
  }

  captureExec = async (args: readonly string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> => {
    if (args.includes('display-message')) {
      return { exitCode: 0, stdout: `${this.copyMode ? 1 : 0} /dev/ttys9\n`, stderr: '' }
    }
    const history = args.includes('-S') && this.keepsHistory ? 200 : 0
    return { exitCode: 0, stdout: this.text().split('\n').slice(-(this.rows + history)).join('\n'), stderr: '' }
  }
}

interface Sent {
  text: string
  buttons: string[]
}

let panes = 0

function rig(opts: { dialogs?: unknown } = {}) {
  const term = new Terminal()
  const sent: Sent[] = []
  const edits: string[] = []
  const clock = { now: 1_000_000 }
  // A pane of its own: a command that hangs in one test must not hold the next.
  const target = { paneTarget: `%${++panes}` }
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
    recipient: CHAT as string | null,
    secrets: ['hunter2-very-secret'],
    ...(watch !== undefined ? { windows: watch } : {}),
    exec: term.exec as NonNullable<SessionPane['exec']>,
    captureExec: term.captureExec as NonNullable<SessionPane['captureExec']>,
    processes: async (): Promise<string> => term.processes,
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

type Rig = ReturnType<typeof rig>

function ctxFor(r: Rig, send: (text: string) => void = () => {}): OobContext {
  return {
    chatId: CHAT,
    senderId: CHAT,
    log: quietLog(),
    tmuxKeys: r.pane,
    telegramApi: {
      sendMessage: async (_chat: string, text: string) => {
        send(text)
        return { message_id: 1 }
      },
    },
  } as unknown as OobContext
}

const keypad = (res: SessionCommandResult): unknown[] => (res.keyboard?.inline_keyboard ?? []).flat().map((b) => b.callback_data)

describe('«Switch model?» is never answered by the plugin', () => {
  // Without the `dialogs` block: the watchdog and the buttons are off.
  test('buttons off: the text of the window with the keypad, one Enter for the command itself', async () => {
    const r = rig()
    r.term.reactions.set('/model sonnet', { window: switchBlock('Sonnet 5.6') })
    const res = await r.run('model sonnet')
    expect(r.term.answered).toEqual([])
    expect(r.term.keys).toEqual(['/model sonnet', 'Enter'])
    expect(res.status).toBe('waiting')
    expect(res.html).toContain('Switch model?')
    expect(keypad(res)).toContain('kkey:enter')
  })

  test('buttons on: a card with the choice', async () => {
    const r = rig({ dialogs: PICKERS })
    r.term.reactions.set('/model sonnet', { window: switchBlock('Sonnet 5.6') })
    const res = await r.run('model sonnet')
    expect(r.term.answered).toEqual([])
    expect(r.sent.map((m) => m.buttons)).toEqual([['Да, включить Sonnet 5.6', 'Нет, оставить как есть', 'Закрыть без изменений']])
    expect(res.status).toBe('waiting')
    expect(res.keyboard).toBeUndefined()
  })

  test('any other window is shown the same way', async () => {
    const r = rig()
    r.term.reactions.set('/model sonnet', { window: dialogBlock('permission') })
    const res = await r.run('model sonnet')
    expect(r.term.answered).toEqual([])
    expect(res.html).toContain('ждёт ответа')
    expect(res.html).not.toContain('Модель:')
  })
})

describe('typed only into a free Claude Code', () => {
  test('Claude Code is gone and left its box and footer above the shell: no key', async () => {
    const r = rig()
    r.term.processes = 'Ss+  -zsh\n'
    const res = await r.run('effort high')
    expect(r.term.keys).toEqual([])
    expect(res.status).toBe('blocked')
    expect(res.html).toContain('не вижу, что в терминале сейчас работает Claude Code')
  })

  test('copy mode of tmux, an unreadable process list, a footer without the box: no key', async () => {
    const copy = rig()
    copy.term.copyMode = true
    const blind = rig()
    blind.term.processes = ''
    const boxless = rig()
    boxless.term.text = () => 'some text\n  ? for shortcuts'
    for (const r of [copy, blind, boxless]) {
      expect((await r.run('effort high')).status).toBe('blocked')
      expect(r.term.keys).toEqual([])
    }
  })

  test('a window opens between the text and Enter: no Enter, the window is shown', async () => {
    const r = rig()
    r.term.onKey = (key) => {
      if (key === '/effort high') r.term.window = dialogBlock('permission')
    }
    const res = await r.run('effort high')
    expect(r.term.keys).toEqual(['/effort high'])
    expect(res.status).toBe('blocked')
    expect(res.html).toContain('ждёт ответа в открытом окне')
  })

  test('Claude Code exits between the text and Enter: no Enter and no other key', async () => {
    const r = rig()
    r.term.onKey = (key) => {
      if (key === '/effort high') r.term.processes = 'Ss+  -zsh\n'
    }
    const res = await r.run('effort high')
    expect(r.term.keys).toEqual(['/effort high'])
    expect(res.html).toContain('мог остаться')
  })

  test('the session starts to work: what was typed is wiped, no Enter', async () => {
    const busy = rig()
    busy.term.onKey = (key) => {
      if (key === '/effort high') busy.term.above.push('✳ Working… (esc to interrupt)')
    }
    expect((await busy.run('effort high')).html).toContain('она работает')
    expect(busy.term.keys).toEqual(['/effort high', 'C-u'])
  })

  // What a person did to the line between the text and Enter.
  for (const [what, line] of [
    ['appended to it', '/effort highest'],
    ['put a word before it', 'words of a person /effort high'],
    ['took a blank out', '/efforthigh'],
    ['wrote something else', 'words of a person'],
  ] as const) {
    test(`a person ${what}: no key at all, the text stays, the answer says so`, async () => {
      const r = rig()
      r.term.onKey = (key) => {
        if (key === '/effort high') r.term.draft = line
      }
      const res = await r.run('effort high')
      expect(r.term.keys).toEqual(['/effort high'])
      expect(r.term.draft).toBe(line)
      expect(res.status).toBe('blocked')
      expect(res.html).toContain('в строке ввода не только эта команда')
    })
  }

  test('a draft that was there before is neither wiped nor sent', async () => {
    const r = rig()
    r.term.draft = 'half a thought '
    const res = await r.run('effort high')
    expect(r.term.keys).toEqual(['/effort high'])
    expect(r.term.draft).toContain('half a thought')
    expect(res.status).toBe('blocked')
  })

  test('the list of suggested commands stands under the box and is no part of the line', async () => {
    const r = rig()
    const text = r.term.text.bind(r.term)
    r.term.text = () =>
      r.term.draft === ''
        ? text()
        : [RULE, `❯\u00a0${r.term.draft}`, RULE, '  /effort        Set the effort', '  /effort-high   A skill'].join('\n')
    await r.run('effort high')
    expect(r.term.keys).toEqual(['/effort high', 'Enter'])
  })

  test('a line broken by a narrow pane is read whole, and only when it is whole', () => {
    expect(boxHolds(['❯\u00a0/model', '  sonnet'], '/model sonnet')).toBe(true)
    expect(boxHolds(['❯ /model son', '  net'], '/model sonnet')).toBe(true)
    expect(boxHolds(['❯ /model', '  sonnets'], '/model sonnet')).toBe(false)
    expect(boxHolds(['❯ /model son net'], '/model sonnet')).toBe(false)
    expect(boxHolds(['❯ /model sonnet', ''], '/model sonnet')).toBe(false)
    expect(boxHolds(['❯'], '/model sonnet')).toBe(false)
  })

  test('a key from elsewhere waits until Enter is in', async () => {
    const r = rig()
    r.term.reactions.set('/effort high', { answer: EFFORT_HIGH })
    let esc: Promise<unknown> | undefined
    r.term.onKey = (key) => {
      if (key === '/effort high') esc = sendNamedKey(r.pane.target, 'Escape', r.term.exec)
    }
    await r.run('effort high')
    await esc
    expect(r.term.keys).toEqual(['/effort high', 'Enter', 'Escape'])
  })

  test('which process lists show Claude Code in front', () => {
    for (const list of ['Ss+  claude', 'S+   bash\nS+   claude', 'R+   /Users/a b/.local/share/claude/versions/2.1.354']) {
      expect([list, claudeInForeground(list)]).toEqual([list, true])
    }
    // Stopped with Ctrl-Z, in the background, only its helpers left, a file of that name.
    for (const list of ['Ss+  -zsh\nT    claude', 'Ss+  zsh\nS    claude', 'S+   node\nS+   bun', 'S+   less claude', '']) {
      expect([list, claudeInForeground(list)]).toEqual([list, false])
    }
  })
})

describe('the wait for the result holds nobody', () => {
  test('/cc and its button give the update back at once; /stop gets through meanwhile', async () => {
    const r = rig()
    let release = (): void => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    // The pauses while typing are shorter; the first pause of the wait hangs.
    r.pane.sleep = async (ms) => {
      if (ms === 300) await gate
    }
    r.term.reactions.set('/effort high', { answer: EFFORT_HIGH })
    const sent: string[] = []
    const ctx = ctxFor(r, (text) => sent.push(text))
    await executeOobResult(await handleOobCommand(parseOobCommand('/cc effort high')!, ctx), ctx, undefined as never)
    const { target, ...seams } = r.pane
    startCcmdCallback(
      { callbackQuery: { data: 'ccmd:model' }, from: { id: OWNER }, chatId: CHAT, answerCallbackQuery: async () => {} },
      { allowedUserIds: [OWNER], tmuxKeysTarget: target, log: quietLog(), ...seams },
    )
    await Bun.sleep(20)
    // The second command waits for the first one's result.
    expect(r.term.keys).toEqual(['/effort high', 'Enter'])
    await sendNamedKey(target, 'Escape', r.term.exec)
    expect(r.term.keys.at(-1)).toBe('Escape')
    expect(sent).toEqual([])
    r.term.reactions.set('/model', { window: dialogBlock('model') })
    release()
    await Bun.sleep(20)
    expect(sent.join()).toContain('Усилие: high')
    expect(r.term.keys).toContain('/model')
  })

  test('a button whose handler throws still gets an answer', async () => {
    const toasts: string[] = []
    startCcmdCallback(
      {
        callbackQuery: { data: 'ccmd:context' },
        from: { id: OWNER },
        answerCallbackQuery: async ({ text }) => {
          toasts.push(text)
        },
      },
      {
        allowedUserIds: [OWNER],
        tmuxKeysTarget: { paneTarget: '%throws' },
        log: quietLog(),
        captureExec: async () => {
          throw new Error('boom')
        },
      },
    )
    await Bun.sleep(5)
    expect(toasts).toEqual(['ошибка'])
  })

  // A hung call lasts as long as it is allowed to.
  const hang = (r: Rig): NonNullable<SessionPane['captureExec']> => async (_args, o) => {
    r.clock.now += o?.timeoutMs ?? 5000
    return { exitCode: 1, stdout: '', stderr: 'timed out' }
  }

  test('tmux stops answering after Enter: one deadline of 10 s for everything', async () => {
    const r = rig()
    const start = r.clock.now
    const hung = hang(r)
    r.pane.captureExec = (args, o) => (r.term.keys.includes('Enter') ? hung(args, o) : r.term.captureExec(args))
    expect((await r.run('effort high')).status).toBe('unconfirmed')
    expect(r.clock.now - start).toBeLessThanOrEqual(10_000)
  })

  test('tmux does not answer at all: given up after one short call, nothing typed', async () => {
    const r = rig()
    const start = r.clock.now
    r.pane.captureExec = hang(r)
    expect((await r.run('effort high')).status).toBe('blocked')
    expect(r.term.keys).toEqual([])
    expect(r.clock.now - start).toBeLessThanOrEqual(2000)
  })
})

describe('the screen is shown only to its recipient', () => {
  test('a window in the way, a window that opens, an answer: others get a general status', async () => {
    const blocked = rig()
    blocked.term.window = dialogBlock('permissions')
    const opened = rig({ dialogs: PICKERS })
    opened.term.reactions.set('/model sonnet', { window: switchBlock('Sonnet 5.6') })
    const answered = rig()
    answered.term.reactions.set('/model sonnet', { answer: 'Model is locked by the policy of Acme' })
    const all = [
      await blocked.run('effort high', '555'),
      await opened.run('model sonnet', '555'),
      await answered.run('model sonnet', '555'),
    ]
    expect(all.map((x) => x.status)).toEqual(['blocked', 'waiting', 'done'])
    for (const res of all) {
      expect(res.html).toContain('только в личном чате владельца')
      expect(res.html).not.toMatch(/Add a new rule|Sonnet 5\.6|Switch model|Acme/)
      expect(res.keyboard).toBeUndefined()
      expect(res.onDelivered).toBeUndefined()
    }
    expect(opened.sent).toEqual([])
  })

  test('no verified owner: nobody sees it', async () => {
    const r = rig()
    r.pane.recipient = null
    r.term.window = dialogBlock('permissions')
    expect((await r.run('effort high')).html).not.toContain('Add a new rule')
  })
})

describe('a window shown as text counts as shown only once Telegram took the message', () => {
  for (const delivered of [true, false]) {
    test(delivered ? 'delivered: the watchdog adds nothing' : 'not delivered: the watchdog sends its usual message', async () => {
      const r = rig({ dialogs: { watchdog: { enabled: true }, relay: { enabled: false } } })
      r.term.window = dialogBlock('permissions')
      const ctx = ctxFor(r, () => {
        if (!delivered) throw new Error('telegram is away')
      })
      await executeOobResult(await handleOobCommand(parseOobCommand('/cc effort high')!, ctx), ctx, undefined as never)
      await Bun.sleep(10)
      for (let i = 0; i < 20; i++) {
        await r.watch!.watchdog.tick()
        r.clock.now += 5000
      }
      expect(r.sent).toHaveLength(delivered ? 0 : 1)
    })
  }
})

describe('the answer states the result read back from the session', () => {
  test('no window: the result alone', async () => {
    const r = rig()
    r.term.reactions.set('/model sonnet', { answer: 'Set model to Sonnet 5.6 for this session only' })
    const res = await r.run('model sonnet')
    expect(res.status).toBe('done')
    expect(res.html).toContain('Модель: Sonnet 5.6')
    expect(res.html).toContain('Только для этой сессии')
  })

  test('two commands at once: the second waits for the first, each has its own result', async () => {
    const r = rig()
    r.term.reactions.set('/model sonnet', { answer: `Set model to Sonnet 5.6 ${SAVED}` })
    r.term.reactions.set('/effort high', { answer: EFFORT_HIGH })
    const [model, effort] = await Promise.all([r.run('model sonnet'), r.run('effort high')])
    expect(model.html).toContain('Модель: Sonnet 5.6')
    expect(effort.html).toContain('Усилие: high')
    expect(r.term.keys).toEqual(['/model sonnet', 'Enter', '/effort high', 'Enter'])
  })

  test('nothing on the screen: a status of its own, no claim of success', async () => {
    for (const line of ['model sonnet', 'effort high']) {
      const res = await rig().run(line)
      expect(res.status).toBe('unconfirmed')
      expect(res.toast).toContain('результата не видно')
      expect(res.html).toContain('отправлено в сессию')
      expect(res.html).toContain('не видно')
      expect(res.html).not.toMatch(/Модель:|Усилие:/)
    }
  })

  test('the answer to an earlier run of the same command does not count', async () => {
    const r = rig()
    r.term.above.push('❯ /effort high', `  ⎿  ${EFFORT_HIGH}`)
    // The new command never got through: the screen stays as it was.
    r.pane.exec = async (args) => (args.at(-1) === 'Enter' ? { exitCode: 0, stderr: '' } : r.term.exec(args))
    expect((await r.run('effort high')).status).toBe('unconfirmed')
  })

  for (const keepsHistory of [true, false]) {
    test(`the new echo pushes the old one off the screen, ${keepsHistory ? 'into' : 'without'} the history of tmux`, async () => {
      const r = rig()
      r.term.above = ['● one', '● two', '❯ /effort high', `  ⎿  ${EFFORT_HIGH}`, '● three', '● four', '● five']
      // Exactly one echo is on the screen before and after.
      r.term.rows = 10
      r.term.keepsHistory = keepsHistory
      r.term.reactions.set('/effort high', { answer: EFFORT_HIGH })
      expect((await r.run('effort high')).html).toContain('Усилие: high')
    })
  }

  test('a line of the old screen was redrawn meanwhile: the result is still found', async () => {
    const r = rig()
    r.term.above.push('❯ hello', '● hi', '✻ Worked for 5s')
    r.term.reactions.set('/effort high', { answer: EFFORT_HIGH })
    r.term.onKey = (key) => {
      if (key === 'Enter') r.term.above = r.term.above.filter((l) => !l.startsWith('✻'))
    }
    expect((await r.run('effort high')).html).toContain('Усилие: high')
  })

  test('a pane narrower than 40 columns', async () => {
    const r = rig()
    r.term.rule = '─'.repeat(34)
    r.term.reactions.set('/effort high', { answer: 'Set effort level to high (this\n     session only)' })
    expect((await r.run('effort high')).html).toContain('Усилие: high')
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
    expect(keypad(res)).toContain('kkey:enter')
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

  test('the watchdog does not touch the pane while a command drives it', async () => {
    const r = rig({ dialogs: PICKERS })
    r.term.reactions.set('/model sonnet', { window: dialogBlock('permission') })
    r.pane.sleep = async () => {
      r.clock.now += 1000
      await r.watch!.watchdog.tick()
    }
    await r.run('model sonnet')
    expect(r.sent).toEqual([])
  })
})

describe('a choice by buttons', () => {
  for (const name of ['model', 'effort'] as const) {
    test(`/cc ${name} without a name: the picker as buttons, no words around it`, async () => {
      const r = rig({ dialogs: PICKERS })
      r.term.reactions.set(`/${name}`, { window: dialogBlock(name) })
      const res = await handleOobCommand(parseOobCommand(`/cc ${name}`)!, ctxFor(r))
      expect(await res.later).toMatchObject({ status: 'done', html: '' })
      expect(r.sent).toHaveLength(1)
      expect(r.sent[0]!.buttons.join(' ')).toContain(name === 'model' ? 'Sonnet 5.6' : 'high')
      expect(r.term.answered).toEqual([])
    })

    test(`the ${name} button of the panel does the same`, async () => {
      const r = rig({ dialogs: PICKERS })
      r.term.reactions.set(`/${name}`, { window: dialogBlock(name) })
      const { toasts, replies } = await tap(r, name, CHAT)
      expect(toasts).toEqual(['открываю выбор'])
      expect(r.sent).toHaveLength(1)
      expect(replies).toEqual([])
    })
  }

  test('without the option buttons the picker comes as text with the keypad', async () => {
    const r = rig()
    r.term.reactions.set('/model', { window: dialogBlock('model') })
    const res = await r.run('model')
    expect(res.html).toContain('Sonnet 5.6')
    expect(res.keyboard).toBeDefined()
  })

  test('the screen is never shown outside the private chat of the person who tapped', async () => {
    const r = rig()
    r.term.window = dialogBlock('permissions')
    const { toasts, replies } = await tap(r, 'model', '-100500')
    expect(replies).toEqual([])
    expect(toasts[0]).toContain('сессия не готова')
  })
})

async function tap(r: Rig, name: string, chatId: string): Promise<{ toasts: string[]; replies: string[] }> {
  const toasts: string[] = []
  const replies: string[] = []
  const { target, ...seams } = r.pane
  await handleCcmdCallback(
    {
      callbackQuery: { data: `ccmd:${name}` },
      from: { id: OWNER },
      chatId,
      answerCallbackQuery: async ({ text }) => {
        toasts.push(text)
      },
    },
    {
      allowedUserIds: [OWNER],
      tmuxKeysTarget: target,
      log: quietLog(),
      ...seams,
      sendReply: async (_chat, html) => {
        replies.push(html)
      },
    },
  )
  return { toasts, replies }
}

test('the fixture of a free session is taken as free', async () => {
  const r = rig()
  r.term.text = () => screen('idle').replace(/^❯[ \u00a0]*$/m, `❯\u00a0${r.term.draft}`)
  await r.run('effort high')
  expect(r.term.keys).toEqual(['/effort high', 'Enter'])
})

describe('/compact and /clear go the way of every other command', () => {
  test('a shell in front of the pane: /cc compact and /compact type nothing', async () => {
    for (const line of ['/cc compact', '/compact']) {
      const r = rig()
      r.term.processes = 'Ss+  -zsh\n'
      const res = await handleOobCommand(parseOobCommand(line)!, ctxFor(r))
      expect(r.term.keys).toEqual([])
      expect((await res.later)?.html).toContain('не вижу, что в терминале сейчас работает Claude Code')
      expect(r.term.keys).toEqual([])
    }
  })

  test('the update is given back while /cc compact still waits for its sign', async () => {
    const r = rig()
    let release = (): void => {}
    const gate = new Promise<void>((resolve) => (release = resolve))
    r.pane.sleep = async (ms) => {
      if (ms === 300 || ms === 400) await gate
      r.clock.now += ms
    }
    // The sign that it ran is not on the screen yet.
    r.term.onKey = (key) => {
      if (key === 'Enter') r.term.above.pop()
    }
    const back = handleOobCommand(parseOobCommand('/cc compact')!, ctxFor(r)).then(() => 'given back')
    expect(await Promise.race([back, Bun.sleep(100).then(() => 'held')])).toBe('given back')
    release()
  })

  test('a busy session is interrupted, then the command runs; the result is read back', async () => {
    const r = rig()
    let interrupted = 0
    const pane = { ...r.pane, target: { ...r.pane.target, onInterrupt: () => interrupted++ } }
    r.term.above.push('✳ Working… (esc to interrupt)')
    r.term.onKey = (key) => {
      if (key === 'Escape') r.term.above.pop()
    }
    const res = await runSessionCommand({ name: 'compact', rest: '' }, CHAT, pane, quietLog())
    expect(r.term.keys).toEqual(['Escape', '/compact', 'Enter'])
    expect(interrupted).toBe(1)
    expect(res).toMatchObject({ status: 'done', toast: 'выполнено: /compact' })
  })

  test('the confirmed /cc clear: the same check of the program, the same queue', async () => {
    const card = async (r: Rig): Promise<string[]> => {
      const edits: string[] = []
      await handleNewqCallback(
        {
          callbackQuery: { data: 'newq:confirm' },
          from: { id: OWNER },
          chatId: CHAT,
          answerCallbackQuery: async () => {},
          editMessageText: async (text) => {
            edits.push(text)
          },
        },
        { allowedUserIds: [OWNER], pane: r.pane, log: quietLog() },
      )
      return edits
    }
    const shell = rig()
    shell.term.processes = 'Ss+  -zsh\n'
    expect((await card(shell)).at(-1)).toContain('не вижу, что в терминале сейчас работает Claude Code')
    expect(shell.term.keys).toEqual([])
    const r = rig()
    r.term.reactions.set('/effort high', { answer: EFFORT_HIGH })
    const [, edits] = await Promise.all([r.run('effort high'), card(r)])
    expect(r.term.keys).toEqual(['/effort high', 'Enter', '/clear', 'Enter'])
    expect(edits.at(-1)).toContain('контекст очищен')
  })
})

describe('commands that wait for their turn', () => {
  // The first command waits for its result until `release`.
  async function queued(...lines: string[]) {
    const r = rig()
    let release = (): void => {}
    const gate = new Promise<void>((resolve) => (release = resolve))
    r.pane.sleep = async (ms) => {
      if (ms === 300) await gate
      r.clock.now += ms
    }
    r.term.reactions.set('/effort high', { answer: EFFORT_HIGH })
    const sent: string[] = []
    const telegram = { away: false }
    const ctx = ctxFor(r, (text) => {
      sent.push(text)
      if (telegram.away) throw new Error('telegram is away')
    })
    const say = async (line: string): Promise<void> =>
      executeOobResult(await handleOobCommand(parseOobCommand(line)!, ctx), ctx, undefined as never)
    for (const line of ['/cc effort high', ...lines]) await say(line)
    await Bun.sleep(20)
    expect(r.term.keys).toEqual(['/effort high', 'Enter'])
    return { r, sent, say, release, telegram }
  }

  test('/stop takes them off; each gets its answer at once, the running one goes on', async () => {
    const { r, sent, say, release } = await queued('/cc context', '/cc compact')
    await say('/stop')
    await Bun.sleep(5)
    for (const name of ['context', 'compact']) {
      expect(sent.filter((t) => t.includes(`/${name}</code> не выполнена: снята командой /stop`))).toHaveLength(1)
    }
    release()
    await Bun.sleep(20)
    expect(r.term.keys).toEqual(['/effort high', 'Enter', 'Escape'])
    expect(sent.join()).toContain('Усилие: high')
    // The queue is not closed: the next command runs.
    await say('/cc cost')
    await Bun.sleep(20)
    expect(r.term.keys.slice(-2)).toEqual(['/cost', 'Enter'])
  })

  test('a button that waits gets its answer as a message too', async () => {
    const { r, say, release } = await queued()
    const tapped = tap(r, 'context', CHAT)
    await say('/stop')
    const { toasts, replies } = await tapped
    expect(toasts[0]).toContain('не выполнена')
    expect(replies).toHaveLength(1)
    release()
  })

  test('the plugin stops: the answer is out before the wait ends, later commands are not run either', async () => {
    const { r, sent, say, release } = await queued('/cc context')
    await closeSessionCommands(r.pane.target, 1000)
    expect(sent).toEqual([expect.stringContaining('/context</code> не выполнена, канал перезапускается')])
    await say('/cc cost')
    await closeSessionCommands(r.pane.target, 1000)
    expect(sent.at(-1)).toContain('/cost</code> не выполнена, канал перезапускается')
    release()
    await Bun.sleep(20)
    expect(r.term.keys).toEqual(['/effort high', 'Enter'])
  })

  test('Telegram does not take the answer: the stop waits no longer than its limit', async () => {
    const { r, telegram, release } = await queued('/cc context')
    telegram.away = true
    const start = performance.now()
    await closeSessionCommands(r.pane.target, 60)
    const took = performance.now() - start
    expect(took).toBeGreaterThanOrEqual(50)
    expect(took).toBeLessThan(1000)
    release()
  })
})
