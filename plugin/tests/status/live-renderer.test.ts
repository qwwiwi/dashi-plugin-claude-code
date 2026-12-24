// Live message renderer (L1): pure functions, no I/O.
//
// Pins the exact texts the owner approved: the working view (a sentence, a
// quote block with a bold count and ticked steps, the current step in
// italics, a small footer) and the folded view (one line that opens on tap).

import { describe, expect, test } from 'bun:test'

import {
  INTERRUPTED_TEXT,
  formatDuration,
  renderFoldedHtml,
  renderFoldedRich,
  renderWorking,
  stepLabel,
  stepsCount,
  type LiveItem,
  type LiveSegmentView,
  parseMcpTool,
} from '../../src/status/live-renderer.js'

const T0 = 1_000_000

function step(label: string, state: 'done' | 'running' = 'done'): LiveItem {
  return { kind: 'step', label, state, count: 1, subActions: 0 }
}

function sentence(text: string): LiveItem {
  return { kind: 'sentence', text }
}

const S1 = 'База у Кирилла обновлена, выкатка встала на правах папки. Открываю службе только проход.'
const S2 = 'Майлстоны завёл. Проверяю, считает ли сводка файлы с Диска.'

const MOCK_VIEW: LiveSegmentView = {
  startedAtMs: T0,
  items: [
    sentence(S1),
    step('Проверить состояние сервера'),
    step('Записать задачу'),
    sentence(S2),
    step('Прочитать порядок подключения бота', 'running'),
  ],
}

describe('counters agree in Russian', () => {
  test('1 шаг, 2 шага, 5 шагов, 21 шаг', () => {
    expect(stepsCount(1)).toBe('1 шаг')
    expect(stepsCount(2)).toBe('2 шага')
    expect(stepsCount(4)).toBe('4 шага')
    expect(stepsCount(5)).toBe('5 шагов')
    expect(stepsCount(11)).toBe('11 шагов')
    expect(stepsCount(12)).toBe('12 шагов')
    expect(stepsCount(14)).toBe('14 шагов')
    expect(stepsCount(21)).toBe('21 шаг')
    expect(stepsCount(22)).toBe('22 шага')
    expect(stepsCount(25)).toBe('25 шагов')
    expect(stepsCount(111)).toBe('111 шагов')
    expect(stepsCount(101)).toBe('101 шаг')
  })

  test('duration: seconds below a minute, then minutes, then hours', () => {
    expect(formatDuration(0)).toBe('1 сек')
    expect(formatDuration(20_000)).toBe('20 сек')
    expect(formatDuration(59_999)).toBe('59 сек')
    expect(formatDuration(60_000)).toBe('1 мин')
    expect(formatDuration(179_000)).toBe('2 мин')
    expect(formatDuration(3_600_000)).toBe('1 ч')
    expect(formatDuration(3_900_000)).toBe('1 ч 5 мин')
  })
})

describe('working view (mock A, owner-approved look)', () => {
  test('byte for byte', () => {
    const text = renderWorking(MOCK_VIEW, T0 + 125_000)
    expect(text).toBe(
      [
        S1,
        '<blockquote expandable><b>2 шага</b>',
        '✓ Проверить состояние сервера',
        '✓ Записать задачу</blockquote>',
        S2,
        '<i>▸ Прочитать порядок подключения бота</i>',
        '',
        '<i>работаю · 3 шага · 2 мин</i>',
      ].join('\n'),
    )
  })

  test('steps only: one running step', () => {
    const view: LiveSegmentView = { startedAtMs: T0, items: [step('Проверяю сервер', 'running')] }
    expect(renderWorking(view, T0 + 4_000)).toBe(
      '<i>▸ Проверяю сервер</i>\n\n<i>работаю · 1 шаг · 4 сек</i>',
    )
  })

  test('all steps finished: quote block and footer, no current line', () => {
    const view: LiveSegmentView = {
      startedAtMs: T0,
      items: [step('Проверяю сервер'), step('Правлю файл')],
    }
    expect(renderWorking(view, T0 + 61_000)).toBe(
      '<blockquote expandable><b>2 шага</b>\n✓ Проверяю сервер\n✓ Правлю файл</blockquote>\n\n<i>работаю · 2 шага · 1 мин</i>',
    )
  })

  test('a repeated step is one line with a multiplier and counts every call', () => {
    const view: LiveSegmentView = {
      startedAtMs: T0,
      items: [{ kind: 'step', label: 'Правлю файл', state: 'done', count: 3, subActions: 0 }, step('Проверяю сервер', 'running')],
    }
    expect(renderWorking(view, T0 + 10_000)).toBe(
      '<blockquote expandable><b>3 шага</b>\n✓ Правлю файл (3)</blockquote>\n<i>▸ Проверяю сервер</i>\n\n<i>работаю · 4 шага · 10 сек</i>',
    )
  })

  test('a helper step shows how many actions the helper made', () => {
    const view: LiveSegmentView = {
      startedAtMs: T0,
      items: [{ kind: 'step', label: 'Поручаю помощнику', state: 'running', count: 1, subActions: 12 }],
    }
    expect(renderWorking(view, T0 + 10_000)).toContain(
      '<i>▸ Поручаю помощнику · помощник: 12 действий</i>',
    )
  })

  test('html in a label is escaped and a secret is redacted', () => {
    const view: LiveSegmentView = {
      startedAtMs: T0,
      items: [
        sentence('Смотрю <b>ключ</b> sk-proj-abcdefghijklmnopqrstuvwxyz012345'),
        step('Сравниваю a < b & c', 'running'),
      ],
    }
    const text = renderWorking(view, T0 + 1_000)
    expect(text).toContain('Смотрю &lt;b&gt;ключ&lt;/b&gt;')
    expect(text).not.toContain('sk-proj-abcdefghijklmnopqrstuvwxyz012345')
    expect(text).toContain('<i>▸ Сравниваю a &lt; b &amp; c</i>')
  })

  test('a very long turn stays under the Telegram message limit', () => {
    const items: LiveItem[] = []
    for (let i = 0; i < 200; i++) items.push(step(`Проверяю состояние очередного сервера номер ${i}`))
    const text = renderWorking({ startedAtMs: T0, items }, T0 + 600_000)
    expect(text.length).toBeLessThanOrEqual(4000)
    expect(text).toContain('работаю · 200 шагов · 10 мин')
    // The newest steps survive, the oldest are summarised.
    expect(text).toContain('номер 199')
    expect(text).not.toContain('номер 0\n')
    expect(text).toContain('раньше')
  })
})

describe('folded view (mock C)', () => {
  test('rich: one closed details line with the count and the time', () => {
    const md = renderFoldedRich(MOCK_VIEW, T0 + 185_000)
    expect(md).toBe(
      [
        '<details><summary>Ход работы: 3 шага, 3 мин</summary>',
        '',
        S1,
        '',
        '- Проверить состояние сервера',
        '- Записать задачу',
        '',
        S2,
        '',
        '- Прочитать порядок подключения бота',
        '',
        '</details>',
      ].join('\n'),
    )
  })

  test('html fallback: bold header and one expandable quote', () => {
    const html = renderFoldedHtml(MOCK_VIEW, T0 + 185_000)
    expect(html).toBe(
      [
        '<b>Ход работы: 3 шага, 3 мин</b>',
        `<blockquote expandable>${S1}`,
        '✓ Проверить состояние сервера',
        '✓ Записать задачу',
        S2,
        '✓ Прочитать порядок подключения бота</blockquote>',
      ].join('\n'),
    )
  })

  test('rich: markdown and html control characters in a text are neutralised', () => {
    const view: LiveSegmentView = {
      startedAtMs: T0,
      items: [sentence('Сравнил *две* версии_файла и <script>'), step('Шаг [один]')],
    }
    const md = renderFoldedRich(view, T0 + 60_000)
    expect(md).toContain('Сравнил \\*две\\* версии\\_файла и &lt;script&gt;')
    expect(md).toContain('- Шаг \\[один\\]')
  })

  test('the restart notice is a fixed text', () => {
    expect(INTERRUPTED_TEXT).toBe('<i>Ход работы прерван перезапуском</i>')
  })
})

describe('step label: a human step, never a command or a path', () => {
  test('a Russian Bash description is used as is', () => {
    expect(stepLabel('Bash', { command: 'systemctl status app', description: 'Проверить состояние сервера' }))
      .toBe('Проверить состояние сервера')
  })

  test('an English Bash description falls back to the fixed label', () => {
    expect(stepLabel('Bash', { command: 'npm test', description: 'Run test suite' })).toBe('Выполняю команду')
  })

  test('a description with a path falls back to the fixed label', () => {
    expect(stepLabel('Bash', { command: 'ls', description: 'Смотрю /home/user/project' })).toBe('Выполняю команду')
    expect(stepLabel('Bash', { command: 'ls', description: 'Смотрю C:\\Users\\me' })).toBe('Выполняю команду')
  })

  test('a description with a file name, id, address, handle or code falls back', () => {
    const bad = [
      'Правлю server.ts под новые правила',
      'Проверяю задачу 261221-230021',
      'Смотрю заказ 4815162342',
      'Захожу на 89.110.79.121',
      'Читаю example.com про лимиты',
      'Пишу для @someone',
      'Ставлю FOO=1 и запускаю',
      'Запускаю `тесты`',
      'Считаю $HOME',
      'Сверяю abcdefghijklmnopqrstuvwxyz0123 ключ',
      'Смотрю коммит 721786af5c',
    ]
    for (const description of bad) {
      expect(stepLabel('Bash', { command: 'x', description })).toBe('Выполняю команду')
    }
  })

  test('a description longer than 80 characters or with a line break falls back', () => {
    expect(stepLabel('Bash', { command: 'x', description: 'Проверяю '.repeat(12) })).toBe('Выполняю команду')
    expect(stepLabel('Bash', { command: 'x', description: 'Проверяю\nсервер' })).toBe('Выполняю команду')
  })

  test('no description: the command itself is never used', () => {
    expect(stepLabel('Bash', { command: 'cat /etc/passwd' })).toBe('Выполняю команду')
  })

  test('fixed labels per tool', () => {
    expect(stepLabel('Edit', { file_path: '/srv/app/config.ts' })).toBe('Правлю файл')
    expect(stepLabel('Write', { file_path: '/srv/app/config.ts' })).toBe('Правлю файл')
    expect(stepLabel('NotebookEdit', {})).toBe('Правлю файл')
    expect(stepLabel('WebFetch', { url: 'https://example.com/a' })).toBe('Читаю страницу')
    expect(stepLabel('WebSearch', { query: 'лимиты' })).toBe('Ищу в интернете')
    expect(stepLabel('TaskCreate', { subject: 'x' })).toBe('Записать задачу')
    expect(stepLabel('TaskUpdate', { taskId: '3' })).toBe('Обновляю задачу')
    expect(stepLabel('TodoWrite', { todos: [] })).toBe('Обновляю план')
    expect(stepLabel('mcp__dashi-gbrain__memory_write', { text: 'x' })).toBe('Записываю в память')
    expect(stepLabel('Skill', { skill: 'x' })).toBe('Открываю инструкцию')
  })

  test('a helper: the Russian description or the fixed label', () => {
    expect(stepLabel('Agent', { description: 'Сверить цены', prompt: 'p' })).toBe('Сверить цены')
    expect(stepLabel('Agent', { description: 'Check prices', prompt: 'p' })).toBe('Поручаю помощнику')
    expect(stepLabel('Task', { description: 'Check prices', prompt: 'p' })).toBe('Поручаю помощнику')
  })

  test('an unknown tool gets the generic label, never its name or input', () => {
    expect(stepLabel('mcp__some-server__do_thing', { id: 'abc-123', path: '/x' })).toBe('Выполняю действие')
    expect(stepLabel('BrandNewTool', { description: 'Проверяю сервер' })).toBe('Выполняю действие')
  })
})

describe('step label: every step says what happens', () => {
  const label = (name: string, input: Record<string, unknown> = {}): string => stepLabel(name, input)

  test('reading and searching tools have their own labels', () => {
    expect(label('Read', { file_path: '/srv/app/config.ts' })).toBe('Читаю файл')
    expect(label('Read', {})).toBe('Читаю файл')
    expect(label('Read', { file_path: 42 })).toBe('Читаю файл')
    for (const file of ['/tmp/a.png', '/tmp/b.JPG', '/tmp/c.jpeg', '/tmp/d.webp', '/tmp/e.gif', '/tmp/f.heic']) {
      expect(label('Read', { file_path: file })).toBe('Смотрю снимок')
    }
    expect(label('Read', { file_path: '/tmp/png/notes.md' })).toBe('Читаю файл')
    expect(label('Grep', { pattern: 'x' })).toBe('Ищу в файлах')
    expect(label('Glob', { pattern: '**/*' })).toBe('Ищу в файлах')
    expect(label('ToolSearch', { query: 'x' })).toBe('Подключаю инструменты')
  })

  const known: Array<[string, string]> = [
    ['mcp__agent-jobs__job_start', 'Запускаю джобу'],
    ['mcp__agent-jobs__job_result', 'Читаю отчёт джобы'],
    ['mcp__agent-jobs__job_list', 'Смотрю, как идут джобы'],
    ['mcp__agent-jobs__job_status', 'Смотрю, как идут джобы'],
    ['mcp__agent-jobs__job_stop', 'Ставлю джобу на паузу'],
    ['mcp__agent-jobs__job_resume', 'Продолжаю джобу'],
    ['mcp__agent-jobs__job_outcome', 'Отмечаю итог джобы'],
    ['mcp__agent-jobs__job_outcome_set', 'Отмечаю итог джобы'],
    ['mcp__agent-jobs__milestone_add', 'Обновляю план работ'],
    ['mcp__agent-jobs__memory_search', 'Ищу в памяти'],
    ['mcp__agent-jobs__memory_write', 'Записываю в память'],
    ['mcp__agent-jobs__notify_owner', 'Отправляю сообщение'],
    ['mcp__agent-jobs__check_mark', 'Отмечаю проверку'],
    ['mcp__dashi-gbrain-recall__recall', 'Ищу в памяти'],
    ['mcp__dashi-gbrain-swarm__notify', 'Пишу другому агенту'],
    ['mcp__dashi-gbrain-swarm__ack', 'Отмечаю письмо агента прочитанным'],
    ['mcp__dashi-gbrain-swarm__list_my_pending', 'Смотрю данные'],
    ['mcp__dashi-gbrain-tasks__task_done', 'Обновляю задачи'],
    ['mcp__dashi-gbrain-tasks__task_list', 'Смотрю задачи'],
    ['mcp__dashi-gbrain-memory__memory_write', 'Записываю в память'],
    ['mcp__dashi-gbrain-memory__memory_search', 'Ищу в памяти'],
    ['mcp__dashi-gbrain__swarm_notify', 'Пишу другому агенту'],
    ['mcp__dashi-gbrain__task_create', 'Обновляю задачи'],
    ['mcp__dashi-gbrain__recall', 'Ищу в памяти'],
    ['mcp__aos-crm__get_contact', 'Смотрю карточку в CRM'],
    ['mcp__aos-crm__update_contact', 'Обновляю CRM'],
    ['mcp__aos-crm__do_thing', 'Работаю с CRM'],
    ['mcp__loore__web_read', 'Собираю данные через Loore'],
    ['mcp__loore__transcribe', 'Работаю с Loore'],
    ['mcp__claude-artifacts__list_artifacts', 'Смотрю артефакты'],
    ['mcp__claude-artifacts__update_artifact', 'Обновляю артефакты'],
    ['mcp__claude-artifacts__publish', 'Работаю с артефактами'],
    ['mcp__mobile__mobile_take_screenshot', 'Смотрю снимок'],
    ['mcp__mobile__mobile_click_on_screen', 'Работаю с телефоном'],
    ['mcp__plugin_context7_context7__query-docs', 'Читаю документацию'],
    ['mcp__some-docs__fetch', 'Читаю документацию'],
  ]
  test('tools of known MCP servers', () => {
    for (const [name, expected] of known) expect([name, label(name)]).toEqual([name, expected])
  })

  const byVerb: Array<[string, string]> = [
    ['get_item', 'Смотрю данные'],
    ['list_items', 'Смотрю данные'],
    ['read-page', 'Смотрю данные'],
    ['searchItems', 'Смотрю данные'],
    ['create_item', 'Создаю'],
    ['add_item', 'Создаю'],
    ['item_start', 'Создаю'],
    ['set_value', 'Обновляю'],
    ['item_update', 'Обновляю'],
    ['edit_item', 'Обновляю'],
    ['delete_all', 'Удаляю'],
    ['removeItem', 'Удаляю'],
    ['send_mail', 'Отправляю сообщение'],
    ['get_send_status', 'Смотрю данные'],
    ['notify', 'Отправляю сообщение'],
    ['widget_target', 'Выполняю действие'],
    ['', 'Выполняю действие'],
  ]
  test('an unknown server is labelled by the verb of the action', () => {
    for (const [action, expected] of byVerb) {
      expect([action, label(`mcp__very_long_server_name__${action}`)]).toEqual([action, expected])
    }
  })

  test('an unknown action of a known server falls back to the verb too', () => {
    expect(label('mcp__agent-jobs__get_something')).toBe('Смотрю данные')
    expect(label('mcp__agent-jobs__frobnicate')).toBe('Выполняю действие')
  })

  test('names that match object internals stay generic strings', () => {
    for (const name of ['constructor', 'toString', '__proto__', 'mcp__constructor__constructor', 'mcp__x', 'mcp__']) {
      expect(label(name)).toBe('Выполняю действие')
    }
  })

  test('the arguments, the server and the action never reach a label', () => {
    const input = { file_path: '/srv/private/key.pem', query: 'token=abc', url: 'https://internal.example.com' }
    for (const [name] of known) {
      const text = label(name, input)
      expect(text).not.toContain('mcp__')
      expect(text).not.toContain('example')
      expect(text).not.toContain('private')
    }
  })
})

describe('step label: a deletion, a send or a payment never reads as reading', () => {
  const check = (cases: ReadonlyArray<[string, string]>): void => {
    for (const [name, expected] of cases) expect([name, stepLabel(name, {})]).toEqual([name, expected])
  }

  test('loore: only a lookup is «collecting data»', () => {
    check([
      ['mcp__loore__delete_project', 'Работаю с Loore'],
      ['mcp__loore__send_message', 'Работаю с Loore'],
      ['mcp__loore__create_payment', 'Работаю с Loore'],
    ])
  })

  test('a documentation server: only a lookup is «reading documentation»', () => {
    check([
      ['mcp__google-docs__delete_document', 'Удаляю'],
      ['mcp__google_docs__send_document', 'Отправляю сообщение'],
      ['mcp__google-docs__resolve_comment', 'Выполняю действие'],
      ['mcp__google-docs__query_and_delete', 'Удаляю'],
      ['mcp__plugin_context7_context7__resolve-library-id', 'Читаю документацию'],
      ['mcp__some-docs__query', 'Читаю документацию'],
    ])
  })

  test('a noun such as «list» or «search» does not turn a change into a lookup', () => {
    check([
      ['mcp__x__mailing_list_send', 'Отправляю сообщение'],
      ['mcp__x__contact_list_delete', 'Удаляю'],
      ['mcp__x__get_or_create_contact', 'Создаю'],
      ['mcp__x__read_and_delete', 'Удаляю'],
      // Either a removal or a list of removals: say neither.
      ['mcp__x__list_remove', 'Выполняю действие'],
      ['mcp__x__search_index_remove', 'Выполняю действие'],
    ])
  })

  test('verbs without a label of their own stay neutral', () => {
    for (const verb of ['issue', 'publish', 'pay', 'cancel', 'trash', 'clear', 'revoke', 'topup']) {
      check([
        [`mcp__x__item_list_${verb}`, 'Выполняю действие'],
        [`mcp__loore__item_search_${verb}`, 'Работаю с Loore'],
      ])
    }
  })

  test('CRM and artifacts name a deletion and a send', () => {
    check([
      ['mcp__aos-crm__delete_person', 'Удаляю'],
      ['mcp__aos-crm__send_message', 'Отправляю сообщение'],
      ['mcp__claude-artifacts__remove_artifact', 'Удаляю'],
    ])
  })

  test('mobile: deleting or sending a screenshot is not looking at it', () => {
    check([
      ['mcp__mobile__delete_screenshot', 'Работаю с телефоном'],
      ['mcp__mobile__send_screenshot', 'Работаю с телефоном'],
    ])
  })

  test('agent-jobs lists are lookups, not updates', () => {
    check([
      ['mcp__agent-jobs__milestone_list', 'Смотрю план работ'],
      ['mcp__agent-jobs__job_outcome_list', 'Смотрю итоги джоб'],
    ])
  })

  test('gbrain: a removal is neither a search nor a write to memory', () => {
    check([
      ['mcp__dashi-gbrain__recall_delete', 'Удаляю'],
      ['mcp__dashi-gbrain-memory__memory_clear', 'Выполняю действие'],
    ])
  })

  test('real tool names', () => {
    check([
      ['mcp__loore__feedback_send', 'Работаю с Loore'],
      ['mcp__loore__start_balance_topup', 'Работаю с Loore'],
      ['mcp__loore__tracking_remove', 'Работаю с Loore'],
      ['mcp__loore__ig_search', 'Собираю данные через Loore'],
      ['mcp__loore__web_read', 'Собираю данные через Loore'],
      ['mcp__aos-crm__issue_payment_link', 'Работаю с CRM'],
      ['mcp__aos-crm__reserve_contact', 'Работаю с CRM'],
      ['mcp__aos-crm__get_person', 'Смотрю карточку в CRM'],
      ['mcp__aos-crm__list_persons', 'Смотрю карточку в CRM'],
      ['mcp__claude-artifacts__delete_artifact', 'Удаляю'],
      ['mcp__claude-artifacts__publish_files', 'Работаю с артефактами'],
      ['mcp__claude-artifacts__list_artifacts', 'Смотрю артефакты'],
      ['mcp__agent-jobs__trash_move', 'Выполняю действие'],
      ['mcp__agent-jobs__schedule_remove', 'Удаляю'],
      ['mcp__agent-jobs__job_cancel', 'Выполняю действие'],
      ['mcp__agent-jobs__milestone_list', 'Смотрю план работ'],
    ])
  })
})

describe('MCP tool name parsing', () => {
  // Without the dot-all flag a trailing line break makes the match fail only
  // after every «__» was retried: quadratic on a long name.
  test('a line break in the name does not make the match backtrack', () => {
    expect(parseMcpTool('mcp__server__act\n')).toEqual({ server: 'server', action: 'act\n' })
  })
})
