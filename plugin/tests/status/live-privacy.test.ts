// What a step description may show (review 4bfc, B3). A description stays
// only when it is plain Russian prose: anything that looks like a path, a
// command, an address or an id in any alphabet falls back to the fixed label,
// and every text passes the masking of ordinary replies (patterns and the
// exact values of our secrets) before it is rendered.

import { describe, expect, test } from 'bun:test'

import { redactSecrets } from '../../src/safety/redact.js'
import {
  STEP_LABEL_COMMAND,
  STEP_LABEL_HELPER,
  renderFoldedHtml,
  renderFoldedRich,
  renderWorking,
  sentenceFromText,
  stepLabel,
  type LiveSegmentView,
} from '../../src/status/live-renderer.js'
import { OWNER, bash, flushMicrotasks, makeRig } from './helpers/live-rig.js'

const OUR_SECRET = 'Ромашка-на-лугу'
const redact = (text: string): string => redactSecrets(text, [OUR_SECRET])

function label(description: string): string {
  return stepLabel('Bash', { command: 'true', description })
}

describe('a description with something technical falls back to the fixed label', () => {
  test('plain Russian prose stays', () => {
    for (const ok of [
      'Проверить состояние сервера',
      'Подключить бота и включить уведомления',
      'Собрать 3 отчёта за неделю',
      'Обновить Telegram бота',
    ]) {
      expect(label(ok)).toBe(ok)
    }
  })

  test('a file name or an address in Cyrillic', () => {
    for (const bad of [
      'Открыть отчёт.txt',
      'Прочитать пароли.док',
      'Открыть сайт.рф',
      'Написать на почта.рф',
    ]) {
      expect(label(bad)).toBe(STEP_LABEL_COMMAND)
    }
  })

  test('an id: a run of digits, a number sign, letters mixed with digits in any alphabet', () => {
    for (const bad of [
      'Закрыть заказ 4821',
      'Проверить задачу №12',
      'Найти клиента абв123',
      'Открыть договор Д-17',
      'Позвонить на 900',
    ]) {
      expect(label(bad)).toBe(STEP_LABEL_COMMAND)
    }
  })

  test('a command in Latin words', () => {
    for (const bad of ['Запустить git status', 'Выполнить npm run build', 'Сделать docker compose up']) {
      expect(label(bad)).toBe(STEP_LABEL_COMMAND)
    }
  })

  test('a made-up password in Russian prose', () => {
    for (const bad of [
      'Ввести пароль Солнышко2024',
      'Ввести пароль солнышко',
      'Записать токен доступа',
      'Сохранить секретный ключ',
      'Проверить ключ клиента',
    ]) {
      expect(label(bad)).toBe(STEP_LABEL_COMMAND)
    }
  })

  test('the same rules hold for a helper description', () => {
    expect(stepLabel('Agent', { description: 'Разобрать заказ 4821' })).toBe(STEP_LABEL_HELPER)
  })

  test('and for a sentence', () => {
    expect(sentenceFromText('Сейчас открою отчёт.txt и посмотрю.')).toBeUndefined()
    expect(sentenceFromText('Введу пароль Солнышко2024.')).toBeUndefined()
    expect(sentenceFromText('Посмотрю заказ 4821.')).toBeUndefined()
  })
})

describe('the masking of ordinary replies: patterns and the exact values of our secrets', () => {
  test('a description that carries one of our secrets falls back to the fixed label', () => {
    expect(stepLabel('Bash', { description: `Сверить слово ${OUR_SECRET}` }, redact)).toBe(STEP_LABEL_COMMAND)
    // Without the list of our secrets the same text is ordinary prose.
    expect(stepLabel('Bash', { description: 'Сверить слово с образцом' }, redact)).toBe('Сверить слово с образцом')
  })

  test('a sentence that carries one of our secrets is dropped', () => {
    expect(sentenceFromText(`Сверю слово ${OUR_SECRET} с образцом.`, redact)).toBeUndefined()
  })

  test('all three views mask an exact secret value that reached a label', () => {
    const view: LiveSegmentView = {
      startedAtMs: 0,
      earlierSteps: 0,
      items: [
        { kind: 'step', label: `Слово ${OUR_SECRET}`, state: 'done', count: 1, subActions: 0 },
        { kind: 'sentence', text: `Фраза ${OUR_SECRET}` },
      ],
    }
    for (const text of [
      renderWorking(view, 5000, redact),
      renderFoldedRich(view, 5000, redact),
      renderFoldedHtml(view, 5000, redact),
    ]) {
      expect(text).not.toContain(OUR_SECRET)
    }
  })

  test('the live message uses the masking it was given', async () => {
    const rig = makeRig({ redact })
    rig.live.onOwnerMessage(OWNER)
    rig.live.handleEvent(OWNER, bash(`Сверить слово ${OUR_SECRET}`))
    await flushMicrotasks()
    const sent = rig.api.texts().join('\n')
    expect(sent).toContain(STEP_LABEL_COMMAND)
    expect(sent).not.toContain(OUR_SECRET)
  })
})
