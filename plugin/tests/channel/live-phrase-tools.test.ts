// The live phrase is removed by every tool that delivers an answer, and only
// after Telegram took it.

import { describe, expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ComponentMessageRegistry } from '../../src/channel/components.js'
import { callTool, type TelegramApi, type ToolDeps } from '../../src/channel/tools.js'
import type { StatePaths } from '../../src/config.js'
import { OWNER, silentLog } from '../status/helpers/live-rig.js'
import { phraseConfig } from '../status/helpers/phrase-rig.js'

// What happened, in order: Telegram calls and the end of the line.
function setup(broken = false): { deps: ToolDeps; log: string[]; file: string } {
  const log: string[] = []
  const call = (name: string) => async (): Promise<{ message_id: number }> => {
    log.push(name)
    if (broken) throw new Error('Internal Server Error')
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
      sendChatAction: async () => {},
    } as unknown as TelegramApi,
    log: silentLog,
    statusManager: { complete: async () => {}, isActive: () => false } as unknown as ToolDeps['statusManager'],
    livePhrase: { finish: (chatId: string) => { log.push(`line gone ${chatId}`) } },
  } as ToolDeps
  return { deps, log, file }
}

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
      expect(log.length).toBeGreaterThan(1)
      expect(log.at(-1)).toBe(`line gone ${OWNER}`)
      expect(log.filter((l) => l.startsWith('line gone'))).toHaveLength(1)
    })
  }

  test('an answer that failed leaves the line: the agent is still at it', async () => {
    const { deps, log } = setup(true)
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
