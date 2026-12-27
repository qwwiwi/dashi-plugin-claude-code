// Live phrase: one line «icon + phrase» in the owner's private chat while an
// answer is prepared. Fake clock, fake Telegram, no network.

import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'

import type { MultichatPolicy } from '../../src/chats/policy-loader.js'
import { phraseStateForTool } from '../../src/status/live-phrase.js'
import { GROUP, OWNER, REPLY, STOP, flood, messageGone, toolEnd, toolStart } from './helpers/live-rig.js'
import { ICONS, makePhraseRig, phraseConfig, prompt, refusal, stop, type PhraseRig } from './helpers/phrase-rig.js'

/** A question arrived and its turn has begun; the line is on screen. */
async function asked(rig: PhraseRig, turn = 'turn-1'): Promise<void> {
  rig.phrase.onQuestion(OWNER)
  rig.phrase.handleEvent(OWNER, prompt(turn))
  await rig.clock.advance(0)
}

describe('states', () => {
  test('the line appears at once with the question, silent and outside the reply queue', async () => {
    const rig = makePhraseRig()
    rig.phrase.onQuestion(OWNER)
    await rig.clock.advance(0)
    expect(rig.api.calls).toHaveLength(1)
    expect(rig.api.calls[0]).toMatchObject({
      method: 'sendMessage',
      chatId: OWNER,
      text: 'Думаю',
      opts: { background: true, progress: true, disable_notification: true, skipOutboundStamp: true },
    })
  })

  const cases: ReadonlyArray<[string, string]> = [
    ['Read', 'Читаю файл'],
    ['Grep', 'Читаю файл'],
    ['Glob', 'Читаю файл'],
    ['WebSearch', 'Ищу в интернете'],
    ['WebFetch', 'Ищу в интернете'],
    ['Edit', 'Работаю с файлом'],
    ['Write', 'Работаю с файлом'],
    ['Bash', 'Выполняю команду'],
    ['mcp__dashi-channel__reply', 'Пишу ответ'],
    ['mcp__dashi-channel__send_component', 'Пишу ответ'],
  ]
  for (const [tool, phrase] of cases) {
    test(`${tool} → «${phrase}», and «Думаю» again when it ends`, async () => {
      const rig = makePhraseRig()
      await asked(rig)
      rig.phrase.handleEvent(OWNER, toolStart(tool, {}, { toolUseId: 'a' }))
      await rig.clock.advance(3000)
      expect(rig.api.visible()).toEqual([phrase])
      rig.phrase.handleEvent(OWNER, toolEnd(tool, 'a'))
      await rig.clock.advance(3000)
      expect(rig.api.visible()).toEqual(['Думаю'])
    })
  }

  test('a tool without a phrase of its own is «Думаю»', () => {
    expect(phraseStateForTool('mcp__crm__find_client')).toBe('thinking')
    expect(phraseStateForTool('Agent')).toBe('thinking')
  })

  test('text shown by the model is «Пишу ответ»', async () => {
    const rig = makePhraseRig()
    await asked(rig)
    rig.phrase.handleDisplayText(OWNER, { turnId: 'turn-1' })
    await rig.clock.advance(3000)
    expect(rig.api.visible()).toEqual(['Пишу ответ'])
  })

  test('nothing of a tool call ever gets into the text', async () => {
    const rig = makePhraseRig()
    await asked(rig)
    const secretive = { file_path: '/srv/private/notes.md', command: 'cat private', url: 'https://private.example', query: 'private' }
    for (const tool of ['Read', 'Bash', 'WebFetch', 'WebSearch', 'Edit', 'mcp__private__tool', 'private-tool']) {
      rig.phrase.handleEvent(OWNER, toolStart(tool, secretive))
      await rig.clock.advance(5000)
    }
    expect(rig.api.texts().join(' ')).not.toContain('private')
  })

  test('phrases come from the config when given', async () => {
    const rig = makePhraseRig({ settings: { states: { thinking: { phrase: 'Соображаю' } } } })
    await asked(rig)
    expect(rig.api.visible()).toEqual(['Соображаю'])
  })

  test('no timer moves the phrase: without events there is one send and nothing else', async () => {
    const rig = makePhraseRig()
    await asked(rig)
    await rig.clock.advance(500_000)
    expect(rig.api.methods()).toEqual(['sendMessage'])
  })

  test('a step of a subagent does not change the phrase', async () => {
    const rig = makePhraseRig()
    await asked(rig)
    rig.phrase.handleEvent(OWNER, toolStart('Bash', {}, { subagent: true }))
    await rig.clock.advance(5000)
    expect(rig.api.methods()).toEqual(['sendMessage'])
  })

  test('of two tools at once the last one is named, then the one still running', async () => {
    const rig = makePhraseRig()
    await asked(rig)
    rig.phrase.handleEvent(OWNER, toolStart('Bash', {}, { toolUseId: 'a' }))
    rig.phrase.handleEvent(OWNER, toolStart('Read', {}, { toolUseId: 'b' }))
    await rig.clock.advance(3000)
    expect(rig.api.visible()).toEqual(['Читаю файл'])
    rig.phrase.handleEvent(OWNER, toolEnd('Read', 'b'))
    await rig.clock.advance(3000)
    expect(rig.api.visible()).toEqual(['Выполняю команду'])
  })

  test('a start that arrives after its own end is ignored (async hooks)', async () => {
    const rig = makePhraseRig()
    await asked(rig)
    rig.phrase.handleEvent(OWNER, toolEnd('Read', 'late'))
    rig.phrase.handleEvent(OWNER, toolStart('Read', {}, { toolUseId: 'late' }))
    await rig.clock.advance(5000)
    expect(rig.api.visible()).toEqual(['Думаю'])
  })
})

describe('edits', () => {
  test('not more often than once in 2 seconds, and the last state wins', async () => {
    const rig = makePhraseRig()
    await asked(rig)
    for (const tool of ['Read', 'Bash', 'WebSearch', 'Edit']) {
      rig.phrase.handleEvent(OWNER, toolStart(tool))
      await rig.clock.advance(100)
    }
    await rig.clock.advance(1599)
    expect(rig.api.methods()).toEqual(['sendMessage'])
    await rig.clock.advance(1)
    expect(rig.api.texts()).toEqual(['Думаю', 'Работаю с файлом'])
  })

  test('the same state twice is one edit', async () => {
    const rig = makePhraseRig()
    await asked(rig)
    for (let i = 0; i < 5; i++) {
      rig.phrase.handleEvent(OWNER, toolStart('Bash'))
      await rig.clock.advance(3000)
    }
    expect(rig.api.texts()).toEqual(['Думаю', 'Выполняю команду'])
  })

  test('an hour of non-stop work stays within about 200 edits', async () => {
    const rig = makePhraseRig()
    await asked(rig)
    for (let i = 0; i < 1800; i++) {
      rig.phrase.handleEvent(OWNER, toolStart(i % 2 === 0 ? 'Bash' : 'Read'))
      await rig.clock.advance(2000)
    }
    const edits = rig.api.methods().filter((m) => m === 'editMessageText').length
    expect(edits).toBeGreaterThan(100)
    expect(edits).toBeLessThan(250)
  })

  test('a 429 pauses for its retry_after', async () => {
    const rig = makePhraseRig()
    await asked(rig)
    rig.api.fail.editMessageText = [flood(20)]
    rig.phrase.handleEvent(OWNER, toolStart('Bash'))
    await rig.clock.advance(2000)
    expect(rig.api.methods()).toEqual(['sendMessage', 'editMessageText'])
    await rig.clock.advance(19_000)
    expect(rig.api.calls).toHaveLength(2)
    await rig.clock.advance(1000)
    expect(rig.api.visible()).toEqual(['Выполняю команду'])
  })

  test('a line the owner deleted is not brought back for this question', async () => {
    const rig = makePhraseRig()
    await asked(rig)
    rig.api.fail.editMessageText = [messageGone()]
    for (const tool of ['Bash', 'Read', 'Bash']) {
      rig.phrase.handleEvent(OWNER, toolStart(tool))
      await rig.clock.advance(5000)
    }
    expect(rig.api.methods()).toEqual(['sendMessage', 'editMessageText'])
    expect(existsSync(rig.stateFile)).toBe(false)
  })

  test('failing edits stop after three, and the line is still deleted at the end', async () => {
    const rig = makePhraseRig()
    await asked(rig)
    const broken = (): Error => refusal(500, 'Internal Server Error')
    rig.api.fail.editMessageText = [broken(), broken(), broken(), broken()]
    rig.phrase.handleEvent(OWNER, toolStart('Bash'))
    await rig.clock.advance(60_000)
    expect(rig.api.methods().filter((m) => m === 'editMessageText')).toHaveLength(3)
    rig.phrase.finish(OWNER, 'reply')
    await rig.clock.advance(0)
    expect(rig.api.visible()).toEqual([])
  })

  test('a send that failed is not repeated: it may have landed', async () => {
    const rig = makePhraseRig()
    rig.api.fail.sendMessage = [refusal(500, 'Internal Server Error')]
    await asked(rig)
    rig.phrase.handleEvent(OWNER, toolStart('Bash'))
    await rig.clock.advance(60_000)
    expect(rig.api.methods()).toEqual(['sendMessage'])
  })
})

describe('icon', () => {
  test('a state with an id carries the icon as an entity, a state without one is the phrase alone', async () => {
    const rig = makePhraseRig({ settings: { states: ICONS } })
    await asked(rig)
    expect(rig.api.calls[0]).toMatchObject({
      text: '🤔 Думаю',
      opts: { entities: [{ type: 'custom_emoji', offset: 0, length: 2, custom_emoji_id: ICONS.thinking.custom_emoji_id }] },
    })
    expect(rig.api.calls[0]!.opts.parse_mode).toBeUndefined()
    rig.phrase.handleEvent(OWNER, toolStart('Read'))
    await rig.clock.advance(3000)
    expect(rig.api.calls[1]).toMatchObject({ text: '📖 Читаю файл', opts: { entities: [{ custom_emoji_id: ICONS.reading.custom_emoji_id }] } })
    rig.phrase.handleEvent(OWNER, toolStart('WebSearch'))
    await rig.clock.advance(3000)
    expect(rig.api.visible()).toEqual(['Ищу в интернете'])
    expect(rig.api.calls[2]!.opts.entities).toBeUndefined()
  })

  test('refused by Telegram: the phrase goes at once without it, and no icon is tried again', async () => {
    const rig = makePhraseRig({ settings: { states: ICONS } })
    rig.api.fail.sendMessage = [refusal(400, 'Bad Request: DOCUMENT_INVALID')]
    await asked(rig)
    expect(rig.api.texts()).toEqual(['🤔 Думаю', 'Думаю'])
    rig.phrase.handleEvent(OWNER, toolStart('Bash'))
    await rig.clock.advance(3000)
    rig.phrase.finish(OWNER, 'reply')
    await asked(rig, 'turn-2')
    expect(rig.api.calls.slice(1).every((c) => c.opts.entities === undefined)).toBe(true)
    expect(rig.api.visible()).toEqual(['Думаю'])
  })

  test('refused on an edit: the phrase follows without it', async () => {
    const rig = makePhraseRig({ settings: { states: ICONS } })
    await asked(rig)
    rig.api.fail.editMessageText = [refusal(400, 'Bad Request: DOCUMENT_INVALID')]
    rig.phrase.handleEvent(OWNER, toolStart('Bash'))
    await rig.clock.advance(5000)
    expect(rig.api.visible()).toEqual(['Выполняю команду'])
  })

  test('accepted but stripped: the ordinary emoji is taken out at once and never sent again', async () => {
    const rig = makePhraseRig({ settings: { states: ICONS } })
    rig.api.icons = 'stripped'
    await asked(rig)
    expect(rig.api.texts()).toEqual(['🤔 Думаю', 'Думаю'])
    rig.phrase.handleEvent(OWNER, toolStart('Bash'))
    await rig.clock.advance(5000)
    expect(rig.api.visible()).toEqual(['Выполняю команду'])
  })
})

describe('endings', () => {
  const endings: ReadonlyArray<[string, (rig: PhraseRig) => void]> = [
    ['an answer', (rig) => rig.phrase.finish(OWNER, 'reply')],
    ['the end of the turn without an answer', (rig) => rig.phrase.handleEvent(OWNER, stop('turn-1'))],
    ['a Stop hook that names no turn, or the end of the session', (rig) => rig.phrase.handleEvent(OWNER, STOP)],
    ['a question that did not reach the agent', (rig) => rig.phrase.onQuestionLost(OWNER)],
  ]
  for (const [name, end] of endings) {
    test(`${name} removes the line and leaves no record and no timer`, async () => {
      const rig = makePhraseRig()
      await asked(rig)
      end(rig)
      await rig.clock.advance(0)
      expect(rig.api.visible()).toEqual([])
      expect(rig.api.methods()).toEqual(['sendMessage', 'deleteMessage'])
      expect(existsSync(rig.stateFile)).toBe(false)
      expect(rig.clock.pendingTimers()).toBe(0)
    })
  }

  test('the TTL counts from the last event and removes the line', async () => {
    const rig = makePhraseRig({ settings: { ttl_ms: 60_000 } })
    await asked(rig)
    await rig.clock.advance(59_000)
    rig.phrase.handleEvent(OWNER, toolStart('Bash', {}, { subagent: true }))
    await rig.clock.advance(59_000)
    expect(rig.api.visible()).toEqual(['Думаю'])
    await rig.clock.advance(1000)
    expect(rig.api.visible()).toEqual([])
  })

  test('the answer goes out while an edit is in flight: the line does not come back', async () => {
    const rig = makePhraseRig()
    await asked(rig)
    let land = (): void => {}
    rig.api.editGate = new Promise<void>((resolve) => { land = resolve })
    rig.phrase.handleEvent(OWNER, toolStart('Bash'))
    await rig.clock.advance(2000)
    expect(rig.api.methods()).toEqual(['sendMessage', 'editMessageText'])
    rig.phrase.finish(OWNER, 'reply')
    rig.phrase.handleEvent(OWNER, toolStart('Read'))
    await rig.clock.advance(1000)
    land()
    await rig.clock.advance(30_000)
    expect(rig.api.methods()).toEqual(['sendMessage', 'editMessageText', 'deleteMessage'])
    expect(rig.api.visible()).toEqual([])
  })

  test('the answer goes out while the line itself is being sent: it is deleted as soon as it lands', async () => {
    const rig = makePhraseRig()
    let land = (): void => {}
    rig.api.sendGate = new Promise<void>((resolve) => { land = resolve })
    await asked(rig)
    rig.phrase.finish(OWNER, 'reply')
    land()
    await rig.clock.advance(0)
    expect(rig.api.methods()).toEqual(['sendMessage', 'deleteMessage'])
    expect(rig.api.visible()).toEqual([])
    expect(existsSync(rig.stateFile)).toBe(false)
  })

  test('work after the answer does not bring the line back in the same turn', async () => {
    const rig = makePhraseRig()
    await asked(rig)
    rig.phrase.handleEvent(OWNER, REPLY())
    rig.phrase.finish(OWNER, 'reply')
    rig.phrase.handleEvent(OWNER, toolStart('Bash'))
    await rig.clock.advance(10_000)
    expect(rig.api.visible()).toEqual([])
  })

  test('late events of a finished turn open nothing', async () => {
    const rig = makePhraseRig()
    await asked(rig)
    rig.phrase.handleEvent(OWNER, stop('turn-1'))
    rig.phrase.onQuestion(OWNER)
    rig.phrase.handleEvent(OWNER, { ...toolStart('Bash'), turnId: 'turn-1' } as ReturnType<typeof toolStart>)
    await rig.clock.advance(5000)
    expect(rig.api.visible()).toEqual(['Думаю'])
  })

  test('a delete that fails is repeated, a 429 waits its retry_after', async () => {
    const rig = makePhraseRig()
    await asked(rig)
    rig.api.fail.deleteMessage = [refusal(500, 'Internal Server Error'), flood(7)]
    rig.phrase.finish(OWNER, 'reply')
    await rig.clock.advance(8999)
    expect(rig.api.visible()).toEqual(['Думаю'])
    await rig.clock.advance(1)
    expect(rig.api.visible()).toEqual([])
  })

  test('a delete given up for now is tried again with the next question', async () => {
    const rig = makePhraseRig()
    await asked(rig)
    rig.api.fail.deleteMessage = Array.from({ length: 5 }, () => refusal(500, 'Internal Server Error'))
    rig.phrase.finish(OWNER, 'reply')
    await rig.clock.advance(120_000)
    expect(rig.api.visible()).toEqual(['Думаю'])
    await asked(rig, 'turn-2')
    expect(rig.api.visible()).toHaveLength(1)
    expect(JSON.parse(readFileSync(rig.stateFile, 'utf8')).messages).toEqual([{ chat_id: OWNER, message_id: 101 }])
  })
})

describe('two questions', () => {
  test('quick ones share one line, and one answer leaves nothing on screen', async () => {
    const rig = makePhraseRig()
    rig.phrase.onQuestion(OWNER)
    rig.phrase.onQuestion(OWNER)
    await rig.clock.advance(0)
    expect(rig.api.methods()).toEqual(['sendMessage'])
    rig.phrase.finish(OWNER, 'reply')
    await rig.clock.advance(5000)
    expect(rig.api.visible()).toEqual([])
  })

  test('a question that waited gets its line when its own turn begins, once', async () => {
    const rig = makePhraseRig()
    await asked(rig)
    rig.phrase.onQuestion(OWNER)
    rig.phrase.finish(OWNER, 'reply')
    rig.phrase.handleEvent(OWNER, stop('turn-1'))
    await rig.clock.advance(100)
    expect(rig.api.visible()).toEqual([])
    rig.phrase.handleEvent(OWNER, prompt('turn-2'))
    await rig.clock.advance(100)
    expect(rig.api.visible()).toEqual(['Думаю'])
    rig.phrase.finish(OWNER, 'reply')
    rig.phrase.handleEvent(OWNER, stop('turn-2'))
    // A turn nobody asked for in the chat (a scheduled job) shows nothing.
    rig.phrase.handleEvent(OWNER, prompt('turn-3'))
    rig.phrase.handleEvent(OWNER, toolStart('Bash'))
    await rig.clock.advance(5000)
    expect(rig.api.visible()).toEqual([])
  })

  test('the items of one album are one question', async () => {
    const rig = makePhraseRig()
    for (let i = 0; i < 3; i++) rig.phrase.onQuestion(OWNER, 'album-1')
    rig.phrase.handleEvent(OWNER, prompt('turn-1'))
    rig.phrase.finish(OWNER, 'reply')
    rig.phrase.handleEvent(OWNER, stop('turn-1'))
    rig.phrase.handleEvent(OWNER, prompt('turn-2'))
    await rig.clock.advance(1000)
    expect(rig.api.visible()).toEqual([])
  })
})

describe('restart', () => {
  test('ids on screen are kept in a private file, and the next process deletes them', async () => {
    const before = makePhraseRig()
    await asked(before)
    expect(statSync(before.stateFile).mode & 0o777).toBe(0o600)

    const after = makePhraseRig({ stateFile: before.stateFile })
    after.phrase.recover()
    await after.clock.advance(0)
    expect(after.api.calls).toMatchObject([{ method: 'deleteMessage', chatId: OWNER, messageId: 100 }])
    expect(existsSync(before.stateFile)).toBe(false)
  })

  test('the leftover goes also when the feature has been switched off', async () => {
    const before = makePhraseRig()
    await asked(before)
    const after = makePhraseRig({ stateFile: before.stateFile, config: phraseConfig(null) })
    after.phrase.recover()
    await after.clock.advance(0)
    expect(after.api.methods()).toEqual(['deleteMessage'])
  })

  test('a broken state file is ignored', async () => {
    const rig = makePhraseRig()
    for (const text of ['{', '[]', '{"messages":[{"chat_id":"-100","message_id":1},{"chat_id":"701","message_id":"x"},null]}']) {
      writeFileSync(rig.stateFile, text)
      rig.phrase.recover()
    }
    await rig.clock.advance(0)
    expect(rig.api.calls).toEqual([])
  })

  test('shutdown removes the line and waits for it, but not for long', async () => {
    const rig = makePhraseRig()
    await asked(rig)
    await rig.phrase.stop()
    expect(rig.api.visible()).toEqual([])
    rig.phrase.onQuestion(OWNER)
    await rig.clock.advance(5000)
    expect(rig.api.methods()).toEqual(['sendMessage', 'deleteMessage'])

    const slow = makePhraseRig()
    await asked(slow)
    slow.api.fail.deleteMessage = [flood(60)]
    let stopped = false
    void slow.phrase.stop().then(() => { stopped = true })
    await slow.clock.advance(1500)
    expect(stopped).toBe(true)
  })
})

describe('where it works', () => {
  test('off by default: no call, no file, no other surface silenced', async () => {
    for (const settings of [null, {}, { enabled: false }]) {
      const rig = makePhraseRig({ config: phraseConfig(settings) })
      rig.phrase.recover()
      await asked(rig)
      rig.phrase.handleEvent(OWNER, toolStart('Bash'))
      rig.phrase.finish(OWNER, 'reply')
      await rig.clock.advance(60_000)
      expect(rig.api.calls).toEqual([])
      expect(existsSync(rig.stateFile)).toBe(false)
      expect(rig.phrase.owns(OWNER)).toBe(false)
    }
  })

  test('only the private chat of the verified owner', async () => {
    const rig = makePhraseRig()
    for (const chat of [GROUP, '999', '']) {
      rig.phrase.onQuestion(chat)
      rig.phrase.handleEvent(chat, toolStart('Bash'))
      expect(rig.phrase.owns(chat)).toBe(false)
    }
    await rig.clock.advance(5000)
    expect(rig.api.calls).toEqual([])
  })

  test('two allowed people and no named owner: nobody gets a line', () => {
    const config = phraseConfig({ enabled: true }, { allowed_user_ids: [701, 702], allowed_chat_ids: [701, 702] })
    expect(makePhraseRig({ config }).phrase.owns(OWNER)).toBe(false)
  })

  test('a chat policy with streaming off wins', () => {
    const policy = { chats: { [OWNER]: { streaming: 'off' } } } as unknown as MultichatPolicy
    expect(makePhraseRig({ policy }).phrase.owns(OWNER)).toBe(false)
  })
})
