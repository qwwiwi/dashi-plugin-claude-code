// Live message lifecycle (L1): one silent message per turn segment, edited
// in place, folded into one line or deleted when the segment closes.

import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'

import { ChatPolicySchema } from '../../src/chats/policy-loader.js'
import { ProgressReporter } from '../../src/status/progress-reporter.js'
import { LiveProgress } from '../../src/status/live-progress.js'
import { INTERRUPTED_TEXT } from '../../src/status/live-renderer.js'
import {
  FakeApi,
  FakeClock,
  GROUP,
  OWNER,
  REPLY,
  STOP,
  bash,
  flood,
  flushMicrotasks,
  liveConfig,
  makeRig,
  messageGone,
  silentLog,
  toolEnd,
  toolStart,
  type Rig,
} from './helpers/live-rig.js'

// One finished step: PreToolUse then PostToolUse.
async function doneStep(rig: Rig, description: string): Promise<void> {
  const id = `t_${description}_${rig.clock.t}_${Math.random()}`
  rig.live.handleEvent(OWNER, bash(description, id))
  rig.live.handleEvent(OWNER, toolEnd('Bash', id))
  await flushMicrotasks()
}

describe('opening a segment', () => {
  test('the first step after an owner message sends one silent background message', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    rig.live.handleEvent(OWNER, bash('Проверить состояние сервера'))
    await flushMicrotasks()

    expect(rig.api.calls).toHaveLength(1)
    const call = rig.api.calls[0]!
    expect(call.method).toBe('sendMessage')
    expect(call.chatId).toBe(OWNER)
    expect(call.opts).toEqual({
      parse_mode: 'HTML',
      background: true,
      progress: true,
      disable_notification: true,
      skipOutboundStamp: true,
    })
    expect('text' in call ? call.text : '').toBe(
      '<i>▸ Проверить состояние сервера</i>\n\n<i>работаю · 1 шаг · 1 сек</i>',
    )
  })

  test('a turn nobody asked for in the chat (schedule, webhook) sends nothing', async () => {
    const rig = makeRig()
    rig.live.handleEvent(OWNER, bash('Проверить состояние сервера'))
    rig.live.handleEvent(OWNER, STOP)
    await rig.clock.advance(120_000)
    expect(rig.api.calls).toHaveLength(0)
  })

  test('after Stop the next turn needs a new owner message', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    await doneStep(rig, 'Проверить сервер')
    rig.live.handleEvent(OWNER, STOP)
    // The close is paced like an edit: it goes out 6 seconds after the send.
    await rig.clock.advance(6_000)
    const before = rig.api.calls.length
    rig.live.handleEvent(OWNER, bash('Фоновая проверка'))
    await rig.clock.advance(60_000)
    expect(rig.api.calls).toHaveLength(before)
  })

  test('bookkeeping tools are not steps', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    rig.live.handleEvent(OWNER, toolStart('Read', { file_path: '/srv/app/secret.ts' }))
    rig.live.handleEvent(OWNER, toolStart('Grep', { pattern: 'token' }))
    rig.live.handleEvent(OWNER, toolStart('mcp__dashi-channel__react', { emoji: '👍' }))
    await rig.clock.advance(30_000)
    expect(rig.api.calls).toHaveLength(0)
  })
})

describe('private owner chat only', () => {
  const cases: Array<[string, () => Rig, string]> = [
    ['a group chat id', () => makeRig(), GROUP],
    ['a private chat that is not the owner', () => makeRig(), '555000111'],
    ['disabled in config (the default)', () => makeRig({ live: {} }), OWNER],
    [
      'multichat policy without the flag',
      () => makeRig({ policy: { chats: { [OWNER]: { tmux_mirror: true } } } as never }),
      OWNER,
    ],
    ['multichat policy that does not list the chat', () => makeRig({ policy: { chats: {} } as never }), OWNER],
  ]
  for (const [name, build, chatId] of cases) {
    test(`${name}: nothing is sent`, async () => {
      const rig = build()
      expect(rig.live.enabledFor(chatId)).toBe(false)
      rig.live.onOwnerMessage(chatId)
      rig.live.handleEvent(chatId, { ...bash('Проверить сервер'), chatId })
      await rig.clock.advance(60_000)
      expect(rig.api.calls).toHaveLength(0)
    })
  }

  test('multichat policy with live_progress: true enables the owner chat', () => {
    const rig = makeRig({ policy: { chats: { [OWNER]: { live_progress: true } } } as never })
    expect(rig.live.enabledFor(OWNER)).toBe(true)
  })

  test('the policy file accepts the per-chat flag and still rejects a typo', () => {
    const chat = {
      mode: 'private',
      streaming: 'off',
      tmux_mirror: false,
      edit_message_progress: false,
      delivery: 'final_only',
      persona_file: 'p.md',
      handoff_file: 'h.md',
      system_reminder: '',
    }
    expect(ChatPolicySchema.parse({ ...chat, live_progress: true }).live_progress).toBe(true)
    expect(ChatPolicySchema.parse(chat).live_progress).toBeUndefined()
    expect(() => ChatPolicySchema.parse({ ...chat, live_progres: true })).toThrow()
  })

  test('off by default in the config schema', () => {
    const config = liveConfig()
    expect(liveConfig({}).live_progress?.enabled).toBe(false)
    expect(config.live_progress?.enabled).toBe(true)
  })
})

describe('closing a segment', () => {
  test('a reply closes the segment: three steps fold into one line, the next step opens a new message below', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    await doneStep(rig, 'Проверить состояние сервера')
    await rig.clock.advance(7_000)
    await doneStep(rig, 'Записать задачу')
    await rig.clock.advance(7_000)
    await doneStep(rig, 'Прочитать порядок подключения бота')
    await rig.clock.advance(170_000)
    rig.live.handleEvent(OWNER, REPLY())
    await flushMicrotasks()

    const last = rig.api.calls[rig.api.calls.length - 1]!
    expect(last.method).toBe('editRichMessage')
    expect(last).toMatchObject({ chatId: OWNER, messageId: 100, opts: { background: true } })
    expect('text' in last ? last.text : '').toBe(
      [
        '<details><summary>Ход работы: 3 шага, 3 мин</summary>',
        '',
        '- Проверить состояние сервера',
        '- Записать задачу',
        '- Прочитать порядок подключения бота',
        '',
        '</details>',
      ].join('\n'),
    )

    // Work after the reply: a new message, never an edit of the folded one.
    rig.live.handleEvent(OWNER, bash('Проверить ещё раз'))
    await flushMicrotasks()
    const next = rig.api.calls[rig.api.calls.length - 1]!
    expect(next.method).toBe('sendMessage')
    await rig.clock.advance(10_000)
    rig.live.handleEvent(OWNER, bash('И ещё раз'))
    await rig.clock.advance(10_000)
    const edit = rig.api.calls[rig.api.calls.length - 1]!
    expect(edit).toMatchObject({ method: 'editMessageText', messageId: 101 })
  })

  test('when rich messages are unavailable the fold falls back to the HTML form', async () => {
    const rig = makeRig()
    rig.api.richFallback = true
    rig.live.onOwnerMessage(OWNER)
    await doneStep(rig, 'Первый шаг')
    await doneStep(rig, 'Второй шаг')
    await doneStep(rig, 'Третий шаг')
    await rig.clock.advance(61_000)
    rig.live.handleEvent(OWNER, STOP)
    await flushMicrotasks()
    // The HTML form is a call of its own and keeps the gap after the rich try.
    expect(rig.api.calls[rig.api.calls.length - 1]!.method).toBe('editRichMessage')
    await rig.clock.advance(6_000)

    const last = rig.api.calls[rig.api.calls.length - 1]!
    expect(last.method).toBe('editMessageText')
    expect(last.opts).toEqual({ parse_mode: 'HTML', background: true, progress: true })
    expect('text' in last ? last.text : '').toBe(
      '<b>Ход работы: 3 шага, 1 мин</b>\n<blockquote expandable>✓ Первый шаг\n✓ Второй шаг\n✓ Третий шаг</blockquote>',
    )
  })

  test('a short turn (fewer than three steps, under half a minute) leaves no trace', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    await doneStep(rig, 'Проверить сервер')
    await rig.clock.advance(5_000)
    rig.live.handleEvent(OWNER, STOP)
    // Paced like an edit: 6 seconds after the send.
    await rig.clock.advance(1_000)

    expect(rig.api.methods()).toEqual(['sendMessage', 'deleteMessage'])
    expect(rig.api.calls[1]).toMatchObject({ messageId: 100, opts: { background: true } })
  })

  test('one long step (half a minute or more) folds', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    await doneStep(rig, 'Проверить сервер')
    await rig.clock.advance(31_000)
    rig.live.handleEvent(OWNER, STOP)
    await flushMicrotasks()
    const last = rig.api.calls[rig.api.calls.length - 1]!
    expect(last.method).toBe('editRichMessage')
    expect('text' in last ? last.text : '').toContain('<summary>Ход работы: 1 шаг, 31 сек</summary>')
  })

  test('two owner messages in one turn: the second closes the segment and work continues in a new message', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    await doneStep(rig, 'Первый шаг')
    await doneStep(rig, 'Второй шаг')
    await doneStep(rig, 'Третий шаг')
    await rig.clock.advance(20_000)

    rig.live.onOwnerMessage(OWNER)
    await flushMicrotasks()
    const fold = rig.api.calls[rig.api.calls.length - 1]!
    expect(fold).toMatchObject({ method: 'editRichMessage', messageId: 100 })

    rig.live.handleEvent(OWNER, bash('Четвёртый шаг'))
    await flushMicrotasks()
    const opened = rig.api.calls[rig.api.calls.length - 1]!
    expect(opened.method).toBe('sendMessage')
    expect('text' in opened ? opened.text : '').toBe(
      '<i>▸ Четвёртый шаг</i>\n\n<i>работаю · 1 шаг · 1 сек</i>',
    )
    // The folded message is never touched again.
    await rig.clock.advance(60_000)
    rig.live.handleEvent(OWNER, STOP)
    await flushMicrotasks()
    const touched = rig.api.calls.filter((c) => 'messageId' in c && c.messageId === 100)
    expect(touched.filter((c) => c.method !== 'editMessageText')).toHaveLength(1)
    expect(rig.api.calls[rig.api.calls.length - 1]).toMatchObject({ messageId: 101 })
  })

  test('a segment that was never sent closes without any call', async () => {
    const rig = makeRig()
    rig.api.fail.sendMessage = [new Error('network down')]
    rig.live.onOwnerMessage(OWNER)
    rig.live.handleEvent(OWNER, bash('Проверить сервер'))
    await flushMicrotasks()
    rig.live.handleEvent(OWNER, STOP)
    await rig.clock.advance(60_000)
    expect(rig.api.methods()).toEqual(['sendMessage'])
  })
})

describe('flood rules', () => {
  test('20 events in 10 seconds give one send and at most 2 edits', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    for (let i = 0; i < 20; i++) {
      rig.live.handleEvent(OWNER, toolStart('Edit', { file_path: `/srv/f${i}.ts` }))
      await rig.clock.advance(500)
    }
    expect(rig.api.methods().filter((m) => m === 'sendMessage')).toHaveLength(1)
    expect(rig.api.methods().filter((m) => m === 'editMessageText').length).toBeLessThanOrEqual(2)
    // The trailing edit carries the freshest state.
    await rig.clock.advance(6_000)
    const last = rig.api.calls[rig.api.calls.length - 1]!
    expect('text' in last ? last.text : '').toContain('работаю · 20 шагов')
  })

  test('edits are at least 6 seconds apart', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    for (let i = 0; i < 40; i++) {
      rig.live.handleEvent(OWNER, bash(`Шаг ${i}`))
      await rig.clock.advance(1_000)
    }
    const at = rig.api.calls.map((c) => c.at)
    for (let i = 1; i < at.length; i++) expect(at[i]! - at[i - 1]!).toBeGreaterThanOrEqual(6_000)
  })

  test('never more than 6 calls in any rolling minute', async () => {
    const rig = makeRig({ live: { enabled: true, min_edit_interval_ms: 1000 } })
    rig.live.onOwnerMessage(OWNER)
    for (let i = 0; i < 300; i++) {
      rig.live.handleEvent(OWNER, bash(`Шаг ${i}`))
      await rig.clock.advance(1_000)
    }
    const at = rig.api.calls.map((c) => c.at)
    expect(at.length).toBeGreaterThan(6)
    for (let i = 0; i < at.length; i++) {
      const inWindow = at.filter((t) => t >= at[i]! && t < at[i]! + 60_000).length
      expect(inWindow).toBeLessThanOrEqual(6)
    }
  })

  test('nothing is sent on a timer: no content change means no edit', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    rig.live.handleEvent(OWNER, bash('Долгая проверка'))
    await rig.clock.advance(600_000)
    expect(rig.api.methods()).toEqual(['sendMessage'])
  })

  test('a 429 pauses the live message for retry_after and the failed call is not retried', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    rig.live.handleEvent(OWNER, bash('Первый шаг'))
    await rig.clock.advance(7_000)
    rig.api.fail.editMessageText = [flood(120)]
    rig.live.handleEvent(OWNER, bash('Второй шаг'))
    await flushMicrotasks()
    expect(rig.api.methods()).toEqual(['sendMessage', 'editMessageText'])

    // During the pause: no retry on a timer and no call for new events.
    await rig.clock.advance(60_000)
    rig.live.handleEvent(OWNER, bash('Третий шаг'))
    await rig.clock.advance(59_000)
    expect(rig.api.methods()).toEqual(['sendMessage', 'editMessageText'])

    // After the pause the newest state goes out once.
    await rig.clock.advance(2_000)
    expect(rig.api.methods()).toEqual(['sendMessage', 'editMessageText', 'editMessageText'])
    const last = rig.api.calls[2]!
    expect('text' in last ? last.text : '').toContain('работаю · 3 шага')
  })

  test('a 429 with no later event: the failed edit is not repeated', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    rig.live.handleEvent(OWNER, bash('Первый шаг'))
    await rig.clock.advance(7_000)
    rig.api.fail.editMessageText = [flood(30)]
    rig.live.handleEvent(OWNER, bash('Второй шаг'))
    await rig.clock.advance(600_000)
    expect(rig.api.methods()).toEqual(['sendMessage', 'editMessageText'])
  })

  test('a 429 on the first send: no retry, the next event sends after the pause', async () => {
    const rig = makeRig()
    rig.api.fail.sendMessage = [flood(30)]
    rig.live.onOwnerMessage(OWNER)
    rig.live.handleEvent(OWNER, bash('Первый шаг'))
    await rig.clock.advance(29_000)
    expect(rig.api.methods()).toEqual(['sendMessage'])
    rig.live.handleEvent(OWNER, bash('Второй шаг'))
    await rig.clock.advance(2_000)
    expect(rig.api.methods()).toEqual(['sendMessage', 'sendMessage'])
  })

  test('a segment that closes during a 429 pause is folded once, after the pause', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    await doneStep(rig, 'Первый шаг')
    await doneStep(rig, 'Второй шаг')
    await doneStep(rig, 'Третий шаг')
    await rig.clock.advance(13_000)
    rig.api.fail.editMessageText = [flood(60)]
    await doneStep(rig, 'Четвёртый шаг')
    const before = rig.api.calls.length
    expect(rig.api.methods()).toEqual(['sendMessage', 'editMessageText', 'editMessageText'])

    rig.live.handleEvent(OWNER, STOP)
    await rig.clock.advance(59_000)
    expect(rig.api.calls).toHaveLength(before)

    await rig.clock.advance(2_000)
    expect(rig.api.calls).toHaveLength(before + 1)
    expect(rig.api.calls[before]).toMatchObject({ method: 'editRichMessage', messageId: 100 })
    await rig.clock.advance(600_000)
    expect(rig.api.calls).toHaveLength(before + 1)
  })

  test('a 429 on the fold itself: one more attempt after the pause, then it gives up', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    await doneStep(rig, 'Первый шаг')
    await doneStep(rig, 'Второй шаг')
    await doneStep(rig, 'Третий шаг')
    await rig.clock.advance(7_000)
    rig.api.fail.editRichMessage = [flood(10), flood(10)]
    rig.live.handleEvent(OWNER, STOP)
    // The fold is paced like an edit: 6 seconds after the last one.
    await rig.clock.advance(6_000)
    const afterFirst = rig.api.calls.length
    expect(rig.api.calls[afterFirst - 1]!.method).toBe('editRichMessage')
    await rig.clock.advance(11_000)
    expect(rig.api.calls).toHaveLength(afterFirst + 1)
    await rig.clock.advance(600_000)
    expect(rig.api.calls).toHaveLength(afterFirst + 1)
  })
})

describe('what the message may contain', () => {
  test('an unknown tool and a technical Bash description never leak a command, a path or an id', async () => {
    const rig = makeRig({ live: { enabled: true, min_edit_interval_ms: 0, max_edits_per_min: 1000, max_edits_per_hour: 100000 } })
    rig.live.onOwnerMessage(OWNER)
    const events = [
      toolStart('mcp__some-server__do_thing', { id: 'abc-123456', path: '/srv/private/data.db' }),
      toolStart('Bash', { command: 'cat /home/user/.ssh/id_rsa', description: 'Read the private key file' }),
      toolStart('Bash', { command: 'ls /srv/app', description: 'Смотрю /srv/app/config.ts' }),
      toolStart('Bash', { command: 'curl https://internal.example.com/x?token=abcdef0123456789abcdef0123456789' }),
      toolStart('Edit', { file_path: '/srv/app/payments.ts', old_string: 'a', new_string: 'b' }),
      toolStart('Agent', { description: 'Audit job 261221-230021', prompt: 'look into /etc/passwd' }),
      toolStart('WebFetch', { url: 'https://internal.example.com/page' }),
    ]
    for (const event of events) {
      rig.live.handleEvent(OWNER, event)
      await rig.clock.advance(1_000)
    }
    rig.live.handleEvent(OWNER, STOP)
    await rig.clock.advance(1_000)

    const all = rig.api.texts().join('\n')
    for (const leak of [
      '/srv', '/home', '/etc', 'id_rsa', 'config.ts', 'payments.ts', 'data.db', 'abc-123456',
      '261221', 'internal.example.com', 'token=', 'curl', 'cat ', 'Read the private', 'Audit',
      'do_thing', 'mcp__', 'Bash', 'Edit', 'WebFetch',
    ]) {
      expect(all).not.toContain(leak)
    }
    expect(all).toContain('Выполняю действие')
    expect(all).toContain('Выполняю команду')
    expect(all).toContain('Правлю файл')
    expect(all).toContain('Поручаю помощнику')
    expect(all).toContain('Читаю страницу')
  })

  test('the same fixed label in a row is one line with a multiplier', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    for (let i = 0; i < 3; i++) {
      const id = `e${i}`
      rig.live.handleEvent(OWNER, toolStart('Edit', { file_path: `/srv/f${i}.ts` }, { toolUseId: id }))
      rig.live.handleEvent(OWNER, toolEnd('Edit', id))
    }
    await rig.clock.advance(7_000)
    const last = rig.api.calls[rig.api.calls.length - 1]!
    expect('text' in last ? last.text : '').toBe(
      '<blockquote expandable><b>3 шага</b>\n✓ Правлю файл (3)</blockquote>\n\n<i>работаю · 3 шага · 6 сек</i>',
    )
  })

  test('helper (subagent) tool calls make no lines, they count on the helper step', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    rig.live.handleEvent(OWNER, toolStart('Agent', { description: 'Сверить цены', prompt: 'p' }, { toolUseId: 'a1' }))
    for (let i = 0; i < 12; i++) {
      rig.live.handleEvent(OWNER, toolStart('Bash', { command: 'x', description: `Шаг помощника ${i}` }, { subagent: true }))
    }
    await rig.clock.advance(7_000)
    const last = rig.api.calls[rig.api.calls.length - 1]!
    expect('text' in last ? last.text : '').toBe(
      '<i>▸ Сверить цены · помощник: 12 действий</i>\n\n<i>работаю · 1 шаг · 6 сек</i>',
    )
    // A Stop that belongs to the helper does not close the owner's segment.
    rig.live.handleEvent(OWNER, { kind: 'session_stop', chatId: OWNER, subagent: true })
    await flushMicrotasks()
    expect(rig.api.methods()).not.toContain('deleteMessage')
  })
})

describe('failures never reach the session', () => {
  test('handleEvent returns at once even when Telegram never answers', async () => {
    const rig = makeRig()
    rig.api.sendGate = new Promise<void>(() => {})
    rig.live.onOwnerMessage(OWNER)
    const reporter = new ProgressReporter({
      telegramApi: rig.api as never,
      config: liveConfig(),
      log: silentLog,
      live: rig.live,
    })
    const settled = await Promise.race([
      reporter.recordEvent(OWNER, bash('Первый шаг')).then(() => 'returned'),
      new Promise<string>((resolve) => setTimeout(() => resolve('hung'), 200)),
    ])
    expect(settled).toBe('returned')
    // Closing while the send is still in flight does not wait either.
    const closed = await Promise.race([
      reporter.recordEvent(OWNER, STOP).then(() => 'returned'),
      new Promise<string>((resolve) => setTimeout(() => resolve('hung'), 200)),
    ])
    expect(closed).toBe('returned')
  })

  test('a Telegram error is swallowed and the next event tries again', async () => {
    const rig = makeRig()
    rig.api.fail.sendMessage = [new Error('ECONNRESET')]
    rig.live.onOwnerMessage(OWNER)
    expect(() => rig.live.handleEvent(OWNER, bash('Первый шаг'))).not.toThrow()
    await flushMicrotasks()
    rig.live.handleEvent(OWNER, bash('Второй шаг'))
    await rig.clock.advance(7_000)
    expect(rig.api.methods()).toEqual(['sendMessage', 'sendMessage'])
  })

  test('a renderer or event failure is swallowed', () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    const broken = { kind: 'tool_start', toolName: 'Bash', toolInput: null, toolUseId: 'x', chatId: OWNER }
    expect(() => rig.live.handleEvent(OWNER, broken as never)).not.toThrow()
  })

  test('the owner deleted the message: no more edits and no resend for this segment', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    rig.live.handleEvent(OWNER, bash('Первый шаг'))
    await rig.clock.advance(7_000)
    rig.api.fail.editMessageText = [messageGone()]
    rig.live.handleEvent(OWNER, bash('Второй шаг'))
    await rig.clock.advance(7_000)
    rig.live.handleEvent(OWNER, bash('Третий шаг'))
    await rig.clock.advance(60_000)
    rig.live.handleEvent(OWNER, STOP)
    await rig.clock.advance(60_000)
    expect(rig.api.methods()).toEqual(['sendMessage', 'editMessageText'])
  })

  test('with the live message on, the classic progress card is not drawn for that chat', async () => {
    const rig = makeRig()
    const classic = new FakeApi(new FakeClock())
    const config = liveConfig()
    config.progress.enabled = true
    const reporter = new ProgressReporter({
      telegramApi: classic as never,
      config,
      log: silentLog,
      live: rig.live,
    })
    rig.live.onOwnerMessage(OWNER)
    await reporter.recordEvent(OWNER, bash('Первый шаг'))
    await flushMicrotasks()
    expect(classic.calls).toHaveLength(0)
    expect(rig.api.methods()).toEqual(['sendMessage'])
    // A chat without the live message keeps the classic card.
    await reporter.recordEvent(GROUP, { ...bash('Первый шаг'), chatId: GROUP })
    await flushMicrotasks()
    expect(classic.methods()).toEqual(['sendMessage'])
  })
})

describe('plugin restart in the middle of a turn', () => {
  test('the open message is remembered on disk and folded as interrupted at the next start', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    rig.live.handleEvent(OWNER, bash('Первый шаг'))
    await flushMicrotasks()
    const saved = JSON.parse(readFileSync(rig.stateFile, 'utf8')) as { open: unknown[] }
    expect(saved.open).toEqual([{ chat_id: OWNER, message_id: 100, started_at: rig.clock.t }])

    // The process dies here. A new one starts with the same state file.
    const next = makeRig({ stateFile: rig.stateFile })
    await next.live.recoverOrphans()
    expect(next.api.calls).toHaveLength(1)
    expect(next.api.calls[0]).toMatchObject({
      method: 'editMessageText',
      chatId: OWNER,
      messageId: 100,
      text: INTERRUPTED_TEXT,
      opts: { parse_mode: 'HTML', background: true },
    })
    expect((JSON.parse(readFileSync(rig.stateFile, 'utf8')) as { open: unknown[] }).open).toEqual([])

    // A second start finds nothing to do.
    const third = makeRig({ stateFile: rig.stateFile })
    await third.live.recoverOrphans()
    expect(third.api.calls).toHaveLength(0)
  })

  test('a cleanly closed segment leaves nothing to recover', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    await doneStep(rig, 'Первый шаг')
    rig.live.handleEvent(OWNER, STOP)
    await rig.clock.advance(6_000)
    expect((JSON.parse(readFileSync(rig.stateFile, 'utf8')) as { open: unknown[] }).open).toEqual([])
  })

  test('recovery under a 429 keeps the record and tries once more after the pause', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    rig.live.handleEvent(OWNER, bash('Первый шаг'))
    await flushMicrotasks()

    const next = makeRig({ stateFile: rig.stateFile })
    next.api.fail.editMessageText = [flood(20)]
    await next.live.recoverOrphans()
    expect(next.api.calls).toHaveLength(1)
    expect((JSON.parse(readFileSync(rig.stateFile, 'utf8')) as { open: unknown[] }).open).toHaveLength(1)
    await next.clock.advance(21_000)
    expect(next.api.calls).toHaveLength(2)
    expect((JSON.parse(readFileSync(rig.stateFile, 'utf8')) as { open: unknown[] }).open).toEqual([])
  })

  test('a damaged state file is ignored', async () => {
    const rig = makeRig()
    writeFileSync(rig.stateFile, '{not json')
    const next = makeRig({ stateFile: rig.stateFile })
    await next.live.recoverOrphans()
    expect(next.api.calls).toHaveLength(0)
    expect(next.live.enabledFor(OWNER)).toBe(true)
  })
})

describe('the /live switch', () => {
  test('off closes the open segment, stops new ones and survives a restart; on brings it back', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    await doneStep(rig, 'Первый шаг')
    rig.live.setRuntimeEnabled(false)
    await rig.clock.advance(6_000)
    expect(rig.api.methods()).toEqual(['sendMessage', 'deleteMessage'])
    expect(rig.live.enabledFor(OWNER)).toBe(false)

    rig.live.onOwnerMessage(OWNER)
    rig.live.handleEvent(OWNER, bash('Второй шаг'))
    await rig.clock.advance(60_000)
    expect(rig.api.calls).toHaveLength(2)

    const next = makeRig({ stateFile: rig.stateFile })
    expect(next.live.enabledFor(OWNER)).toBe(false)
    next.live.setRuntimeEnabled(true)
    expect(next.live.enabledFor(OWNER)).toBe(true)
    expect(existsSync(rig.stateFile)).toBe(true)
  })

  test('on cannot override a config that has the feature off', () => {
    const rig = makeRig({ live: { enabled: false } })
    rig.live.setRuntimeEnabled(true)
    expect(rig.live.enabledFor(OWNER)).toBe(false)
    expect(rig.live.status(OWNER)).toEqual({ configured: false, switchedOn: true, active: false, withMirror: false })
  })
})

test('LiveProgress works without a state file (nothing persisted, nothing thrown)', async () => {
  const clock = new FakeClock()
  const api = new FakeApi(clock)
  const live = new LiveProgress({
    telegramApi: api,
    config: liveConfig(),
    log: silentLog,
    policy: null,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  })
  live.onOwnerMessage(OWNER)
  live.handleEvent(OWNER, bash('Первый шаг'))
  await flushMicrotasks()
  await live.recoverOrphans()
  expect(api.methods()).toEqual(['sendMessage'])
})

describe('service calls are not steps', () => {
  const SERVICE_CALLS = [
    'ToolSearch',
    'mcp__agent-jobs__owner_replied',
    'mcp__dashi-gbrain-swarm__ack',
    'mcp__dashi-gbrain__swarm_ack',
    'mcp__dashi-channel__reply',
  ]

  // A started and finished call.
  function run(rig: Rig, name: string, id: string): void {
    rig.live.handleEvent(OWNER, toolStart(name, {}, { toolUseId: id }))
    rig.live.handleEvent(OWNER, toolEnd(name, id))
  }

  test('a helper\'s service calls are not counted on its step', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    rig.live.handleEvent(OWNER, toolStart('Agent', { description: 'Сверить цены', prompt: 'p' }, { toolUseId: 'a1' }))
    // Every name but ToolSearch: a helper's lookups count as its actions.
    SERVICE_CALLS.slice(1).forEach((name, i) => {
      rig.live.handleEvent(OWNER, toolStart(name, {}, { toolUseId: `h${i}`, subagent: true }))
    })
    rig.live.handleEvent(OWNER, toolStart('Bash', { command: 'x' }, { toolUseId: 'h-bash', subagent: true }))
    await rig.clock.advance(7_000)
    expect(rig.api.texts()[rig.api.calls.length - 1]).toBe(
      '<i>▸ Сверить цены · помощник: 1 действие</i>\n\n<i>работаю · 1 шаг · 6 сек</i>',
    )
  })

  test('a turn of service calls only opens no card', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    SERVICE_CALLS.forEach((name, i) => run(rig, name, `s${i}`))
    await rig.clock.advance(60_000)
    rig.live.handleEvent(OWNER, STOP)
    await rig.clock.advance(60_000)
    expect(rig.api.calls).toHaveLength(0)
  })

  test('they are neither counted nor listed, and equal steps around them stay one line', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    run(rig, 'mcp__agent-jobs__job_list', 'a1')
    // Every service call but the reply, which closes the segment.
    SERVICE_CALLS.slice(0, -1).forEach((name, i) => run(rig, name, `s${i}`))
    run(rig, 'mcp__agent-jobs__job_status', 'a2')
    run(rig, 'mcp__agent-jobs__job_list', 'a3')
    await rig.clock.advance(7_000)
    const working = rig.api.texts()[rig.api.calls.length - 1]!
    expect(working).toBe(
      '<blockquote expandable><b>3 шага</b>\n✓ Смотрю, как идут джобы (3)</blockquote>\n\n<i>работаю · 3 шага · 6 сек</i>',
    )

    rig.live.handleEvent(OWNER, STOP)
    await rig.clock.advance(7_000)
    const folded = rig.api.calls[rig.api.calls.length - 1]!
    expect(folded.method).toBe('editRichMessage')
    expect('text' in folded ? folded.text : '').toContain(
      '<summary>Ход работы: 3 шага, 7 сек</summary>\n\n- Смотрю, как идут джобы (3)',
    )
  })

  test('a card already on screen survives service calls that follow', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    run(rig, 'mcp__agent-jobs__job_start', 'a1')
    await rig.clock.advance(7_000)
    const before = rig.api.calls.length
    run(rig, 'mcp__agent-jobs__owner_replied', 's1')
    await rig.clock.advance(60_000)
    expect(rig.api.calls).toHaveLength(before)
    expect(rig.api.methods()).not.toContain('deleteMessage')
  })
})
