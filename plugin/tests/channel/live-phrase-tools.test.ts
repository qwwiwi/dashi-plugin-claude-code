// The live phrase is removed by every tool that delivers an answer, as soon as
// Telegram took the first part of it.

import { describe, expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ComponentMessageRegistry } from '../../src/channel/components.js'
import { callTool, listTools, type TelegramApi, type ToolDeps } from '../../src/channel/tools.js'
import type { StatePaths } from '../../src/config.js'
import { OWNER, silentLog } from '../status/helpers/live-rig.js'
import { makePhraseRig, phraseConfig, prompt } from '../status/helpers/phrase-rig.js'

type Fate = 'ok' | 'fails' | 'hangs'

// What happened, in order: Telegram calls and the end of the line. `fates` are
// the outcomes of the calls one after another; the last one stays.
function setup(...fates: Fate[]): { deps: ToolDeps; log: string[]; file: string } {
  const log: string[] = []
  const call = (name: string) => async (): Promise<{ message_id: number }> => {
    log.push(name)
    const fate = (fates.length > 1 ? fates.shift() : fates[0]) ?? 'ok'
    if (fate === 'fails') throw new Error('Internal Server Error')
    if (fate === 'hangs') await new Promise(() => {})
    return { message_id: 5 }
  }
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'live-phrase-tools-')))
  const file = join(root, 'report.txt')
  writeFileSync(file, 'report')
  const deps = {
    componentMessages: new ComponentMessageRegistry(),
    config: phraseConfig({ enabled: true }, { workspace_root: root }),
    statePaths: { root } as unknown as StatePaths,
    telegramApi: {
      sendMessage: call('send'),
      sendDocument: call('document'),
      sendPhoto: call('photo'),
      sendWidget: call('widget'),
      editWidgetData: call('edit widget'),
      editMessageText: call('edit'),
      sendChatAction: async () => {},
    } as unknown as TelegramApi,
    log: silentLog,
    statusManager: { complete: async () => {}, isActive: () => false } as unknown as ToolDeps['statusManager'],
    livePhrase: {
      answer: (chatId: string) => {
        let told = false
        return () => {
          if (!told) log.push(`line gone ${chatId}`)
          told = true
        }
      },
      finish: (chatId: string) => { log.push(`line gone ${chatId}`) },
    },
  } as ToolDeps
  return { deps, log, file }
}

const GONE = `line gone ${OWNER}`
const LONG = Array.from({ length: 3 }, (_, i) => `${i} ${'слово '.repeat(600)}`).join('\n\n')

describe('the first confirmed part removes the line', () => {
  const run = async (fates: Fate[], args: (file: string) => Record<string, unknown>): Promise<string[]> => {
    const { deps, log, file } = setup(...fates)
    void callTool({ params: { name: 'reply', arguments: { chat_id: OWNER, ...args(file) } } }, deps)
    await new Promise((resolve) => setTimeout(resolve, 5))
    return log
  }

  for (const second of ['hangs', 'fails'] as const) {
    test(`the second part of a long text ${second}`, async () => {
      expect(await run(['ok', second], () => ({ text: LONG }))).toEqual(['send', GONE, 'send'])
      expect(await run(['ok', second], () => ({ text: LONG, format: 'text' }))).toEqual(['send', GONE, 'send'])
    })

    test(`the attachment ${second}`, async () => {
      expect(await run(['ok', second], (file) => ({ text: 'Отчёт', files: [file] }))).toEqual(['send', GONE, 'document'])
    })
  }
})

describe('edit_message is an answer, as for the Stop hook', () => {
  const edit = { name: 'edit_message', arguments: { chat_id: OWNER, message_id: '7', text: 'Готово.' } }

  test('delivered: the line goes', async () => {
    const { deps, log } = setup()
    expect((await callTool({ params: edit }, deps)).isError).not.toBe(true)
    expect(log).toEqual(['edit', GONE])
  })

  test('failed: it stays', async () => {
    const { deps, log } = setup('fails')
    expect((await callTool({ params: edit }, deps)).isError).toBe(true)
    expect(log).toEqual(['edit'])
  })
})

describe('an answer removes the line after it was delivered', () => {
  const answers: ReadonlyArray<[string, string, (file: string) => Record<string, unknown>]> = [
    ['reply', 'text', () => ({ text: 'Готово.' })],
    ['reply', 'files', (file) => ({ text: 'Отчёт', files: [file] })],
    ['send_widget', 'a widget', () => ({ html: '<p>ok</p>', caption: 'Отчёт' })],
    ['send_component', 'a component', () => ({ component: 'faq', data: { title: 'Вопросы', items: [{ q: 'Когда?', a: 'Завтра' }] } })],
  ]
  for (const [tool, what, args] of answers) {
    test(`${tool}: ${what}`, async () => {
      const { deps, log, file } = setup()
      const res = await callTool({ params: { name: tool, arguments: { chat_id: OWNER, ...args(file) } } }, deps)
      expect({ error: res.isError ?? false, text: res.isError === true ? res.content : '' }).toEqual({ error: false, text: '' })
      expect(log.indexOf(GONE)).toBe(1)
      expect(log.filter((l) => l.startsWith('line gone'))).toHaveLength(1)
    })
  }

  test('an answer that failed leaves the line: the agent is still at it', async () => {
    const { deps, log } = setup('fails')
    const res = await callTool({ params: { name: 'reply', arguments: { chat_id: OWNER, text: 'Готово.' } } }, deps)
    expect(res.isError).toBe(true)
    expect(log.some((l) => l.startsWith('line gone'))).toBe(false)
  })

  for (const [state, gone] of [['error', true], ['stopped', true], ['thinking', false]] as const) {
    test(`status «${state}» ${gone ? 'removes' : 'keeps'} the line`, async () => {
      const { deps, log } = setup()
      await callTool({ params: { name: 'status', arguments: { chat_id: OWNER, state } } }, deps)
      expect(log).toEqual(gone ? [`line gone ${OWNER}`] : [])
    })
  }
})

test('show_topic is listed for configured topics, shows a known topic, lists names on a miss, and is inert when off', async () => {
  const { deps } = setup()
  const topics = [{ name: 'review', phrase: 'Reviewing' }]
  const rig = makePhraseRig({ settings: { topics } })
  expect(listTools(deps.config).some((t) => t.name === 'show_topic')).toBe(false)
  deps.config = phraseConfig({ enabled: true, topics })
  deps.livePhrase = rig.phrase
  expect(listTools(deps.config).some((t) => t.name === 'show_topic')).toBe(true)
  rig.phrase.onQuestion(OWNER)
  rig.phrase.handleEvent(OWNER, prompt('turn'))
  const run = (name: string) => callTool({ params: { name: 'show_topic', arguments: { chat_id: OWNER, name } } }, deps)
  expect((await run('unknown')).content[0]).toMatchObject({ text: expect.stringContaining('review') })
  expect((await run('review')).isError).not.toBe(true)
  await rig.clock.advance(2000)
  expect(rig.api.visible()).toEqual(['Reviewing'])
  const off = makePhraseRig({ config: phraseConfig({ enabled: false, topics }) })
  deps.livePhrase = off.phrase
  expect((await run('unknown')).isError).not.toBe(true)
  expect(off.api.calls).toEqual([])
})
