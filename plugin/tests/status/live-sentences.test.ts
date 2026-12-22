// Live message sentences (L2): text the model shows between tool calls
// becomes a sentence of the live message only once a tool call follows it.
// Text that turned out to be the reply or the final answer is never repeated.

import { describe, expect, test } from 'bun:test'

import { sentenceFromText } from '../../src/status/live-renderer.js'
import {
  OWNER,
  STOP,
  bash,
  flushMicrotasks,
  makeRig,
  toolEnd,
  toolStart,
  type Rig,
} from './helpers/live-rig.js'

function say(rig: Rig, text: string, extra: { messageId?: string; subagent?: boolean } = {}): void {
  rig.live.handleDisplayText(OWNER, {
    messageId: extra.messageId ?? 'msg_1',
    delta: text,
    ...(extra.subagent === true ? { subagent: true } : {}),
  })
}

function reply(text: string) {
  return toolStart('mcp__dashi-channel__reply', { chat_id: OWNER, text })
}

function lastText(rig: Rig): string {
  const call = rig.api.calls[rig.api.calls.length - 1]!
  return 'text' in call ? call.text : ''
}

async function threeSteps(rig: Rig): Promise<void> {
  for (const d of ['Проверить состояние сервера', 'Собрать проект', 'Запустить проверки']) {
    const id = `t_${d}`
    rig.live.handleEvent(OWNER, bash(d, id))
    rig.live.handleEvent(OWNER, toolEnd('Bash', id))
    await rig.clock.advance(7_000)
  }
}

describe('the commit rule', () => {
  test('text followed by a tool call is shown above that step', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    say(rig, 'Сначала посмотрю, что с сервером.')
    rig.live.handleEvent(OWNER, bash('Проверить состояние сервера'))
    await flushMicrotasks()

    expect(rig.api.calls).toHaveLength(1)
    expect(lastText(rig)).toBe(
      'Сначала посмотрю, что с сервером.\n<i>▸ Проверить состояние сервера</i>\n\n<i>работаю · 1 шаг · 1 сек</i>',
    )
  })

  test('text arriving in pieces is one sentence', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    say(rig, 'Сначала посмотрю, ')
    say(rig, 'что с сервером.')
    rig.live.handleEvent(OWNER, bash('Проверить состояние сервера'))
    await flushMicrotasks()
    expect(lastText(rig)).toContain('Сначала посмотрю, что с сервером.\n')
  })

  test('text alone sends nothing: it may still turn out to be the answer', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    say(rig, 'Сначала посмотрю, что с сервером.')
    await rig.clock.advance(60_000)
    expect(rig.api.calls).toHaveLength(0)
  })

  test('text followed by Stop is the final answer and is dropped, also for the next turn', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    await threeSteps(rig)
    say(rig, 'Всё готово, сервер в порядке.', { messageId: 'msg_final' })
    rig.live.handleEvent(OWNER, STOP)
    await flushMicrotasks()
    expect(lastText(rig)).not.toContain('Всё готово')

    rig.live.onOwnerMessage(OWNER)
    rig.live.handleEvent(OWNER, bash('Проверить ещё раз'))
    await flushMicrotasks()
    expect(lastText(rig)).not.toContain('Всё готово')
  })

  test('text followed by a reply is dropped', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    await threeSteps(rig)
    say(rig, 'Сейчас отвечу владельцу.', { messageId: 'msg_2' })
    rig.live.handleEvent(OWNER, reply('Сервер в порядке.'))
    await rig.clock.advance(6_000)
    expect(lastText(rig)).toContain('Ход работы: 3 шага')
    expect(lastText(rig)).not.toContain('Сейчас отвечу')

    // …and it does not come back in the segment after the reply.
    rig.live.handleEvent(OWNER, bash('Проверить ещё раз'))
    await flushMicrotasks()
    expect(lastText(rig)).not.toContain('Сейчас отвечу')
  })

  test('a shown sentence that the reply repeats is removed from the folded message', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    say(rig, 'Сервер работает, осталось проверить диск.')
    await threeSteps(rig)
    expect(rig.api.texts().some((t) => t.includes('Сервер работает'))).toBe(true)

    rig.live.handleEvent(OWNER, reply('Сервер  работает, осталось проверить диск. Диск тоже в порядке.'))
    await rig.clock.advance(6_000)
    expect(lastText(rig)).toContain('Ход работы: 3 шага')
    expect(lastText(rig)).not.toContain('Сервер работает')
  })

  test('a sentence the reply does not repeat stays in the folded message', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    say(rig, 'Сначала посмотрю, что с сервером.')
    await threeSteps(rig)
    rig.live.handleEvent(OWNER, reply('Готово.'))
    await rig.clock.advance(6_000)
    expect(lastText(rig)).toBe(
      [
        '<details><summary>Ход работы: 3 шага, 21 сек</summary>',
        '',
        'Сначала посмотрю, что с сервером.',
        '',
        '- Проверить состояние сервера',
        '- Собрать проект',
        '- Запустить проверки',
        '',
        '</details>',
      ].join('\n'),
    )
  })

  test('text of a helper (subagent) is ignored', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    say(rig, 'Я помощник и читаю файлы.', { subagent: true })
    rig.live.handleEvent(OWNER, bash('Проверить состояние сервера'))
    await flushMicrotasks()
    expect(lastText(rig)).not.toContain('помощник и читаю')
  })

  test('a lookup between the text and the step does not lose the sentence', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    say(rig, 'Сначала посмотрю, что с сервером.')
    rig.live.handleEvent(OWNER, toolStart('Read', { file_path: '/etc/hosts' }))
    rig.live.handleEvent(OWNER, bash('Проверить состояние сервера'))
    await flushMicrotasks()
    expect(lastText(rig)).toContain('Сначала посмотрю, что с сервером.')
  })

  test('a turn nobody asked for in the chat shows no sentences either', async () => {
    const rig = makeRig()
    say(rig, 'Сначала посмотрю, что с сервером.')
    rig.live.handleEvent(OWNER, bash('Проверить состояние сервера'))
    await flushMicrotasks()
    expect(rig.api.calls).toHaveLength(0)
  })

  test('a new owner message drops text that was waiting', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    say(rig, 'Сначала посмотрю, что с сервером.')
    rig.live.onOwnerMessage(OWNER)
    rig.live.handleEvent(OWNER, bash('Проверить состояние сервера'))
    await flushMicrotasks()
    expect(lastText(rig)).not.toContain('Сначала посмотрю')
  })

  test('with the live message off, text is ignored and nothing breaks', async () => {
    const rig = makeRig({ live: { enabled: false } })
    say(rig, 'Сначала посмотрю, что с сервером.')
    rig.live.handleCompact(OWNER)
    await flushMicrotasks()
    expect(rig.api.calls).toHaveLength(0)
  })
})

describe('what a sentence may contain', () => {
  test('a plain sentence passes as it is', () => {
    expect(sentenceFromText('Сначала посмотрю, что с сервером.')).toBe('Сначала посмотрю, что с сервером.')
  })

  test('only the first two sentences are kept', () => {
    expect(sentenceFromText('Первое дело. Второе дело! Третье дело. Четвёртое.')).toBe('Первое дело. Второе дело!')
  })

  test('a long text is cut to 220 characters on a word boundary', () => {
    const long = `${'очень длинное рассуждение '.repeat(20)}конец.`
    const out = sentenceFromText(long)!
    expect(out.length).toBeLessThanOrEqual(220)
    expect(out.endsWith('…')).toBe(true)
    expect(out).not.toContain('  ')
  })

  test('code blocks, inline code, links and markdown marks are stripped', () => {
    expect(sentenceFromText('**Проверяю** сборку.\n```bash\nrm -rf /tmp/x\n```\nПотом запущу проверки.')).toBe(
      'Проверяю сборку. Потом запущу проверки.',
    )
    expect(sentenceFromText('Открою `config.ts` и поправлю порог.')).toBe('Открою и поправлю порог.')
    expect(sentenceFromText('Читаю порядок на https://example.com/docs/a?b=1 и продолжаю.')).toBe(
      'Читаю порядок на и продолжаю.',
    )
  })

  test('a sentence that still carries a path, a file name, an id, an address or a command is dropped whole', () => {
    expect(sentenceFromText('Смотрю файл /home/user/app/config.json на сервере.')).toBeUndefined()
    expect(sentenceFromText('Правлю server.ts под новый порог.')).toBeUndefined()
    expect(sentenceFromText('Сообщение 1234567 уже удалено.')).toBeUndefined()
    expect(sentenceFromText('Сервер 10.0.0.12 отвечает.')).toBeUndefined()
    expect(sentenceFromText('Запускаю git status --short для проверки.')).toBeUndefined()
    expect(sentenceFromText('Коммит a1b2c3d4 уже в ветке.')).toBeUndefined()
  })

  test('the clean sentence survives next to a technical one', () => {
    expect(sentenceFromText('Сначала проверю сборку. Потом поправлю server.ts под порог.')).toBe(
      'Сначала проверю сборку.',
    )
  })

  test('text without Russian words, an empty text and a secret give nothing', () => {
    expect(sentenceFromText('Let me check the server first.')).toBeUndefined()
    expect(sentenceFromText('   ')).toBeUndefined()
    expect(sentenceFromText('```\nls\n```')).toBeUndefined()
    // Built at run time so the file itself carries nothing secret-shaped.
    const fakeKey = ['ghp', 'A1b2'.repeat(9)].join('_')
    expect(sentenceFromText(`Ключ ${fakeKey} лежит тут.`)).toBeUndefined()
  })
})

describe('context compaction and late events', () => {
  test('compaction is a step in plain words', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    rig.live.handleEvent(OWNER, bash('Проверить состояние сервера', 't1'))
    rig.live.handleEvent(OWNER, toolEnd('Bash', 't1'))
    await flushMicrotasks()
    await rig.clock.advance(7_000)
    rig.live.handleCompact(OWNER)
    await rig.clock.advance(7_000)
    expect(lastText(rig)).toContain('<i>▸ Сжимаю контекст</i>')
    expect(lastText(rig)).toContain('2 шага')
  })

  test('compaction in a turn nobody asked for sends nothing', async () => {
    const rig = makeRig()
    rig.live.handleCompact(OWNER)
    await flushMicrotasks()
    expect(rig.api.calls).toHaveLength(0)
  })

  test('the end of a tool that arrives before its start still finishes the step', async () => {
    const rig = makeRig()
    rig.live.onOwnerMessage(OWNER)
    rig.live.handleEvent(OWNER, bash('Проверить состояние сервера', 't1'))
    await flushMicrotasks()
    // Async feeders: PostToolUse of a fast tool overtakes its PreToolUse.
    rig.live.handleEvent(OWNER, toolEnd('Bash', 't2'))
    rig.live.handleEvent(OWNER, bash('Собрать проект', 't2'))
    rig.live.handleEvent(OWNER, toolEnd('Bash', 't1'))
    await rig.clock.advance(7_000)
    expect(lastText(rig)).toContain('✓ Проверить состояние сервера\n✓ Собрать проект')
    expect(lastText(rig)).not.toContain('▸')
  })
})
