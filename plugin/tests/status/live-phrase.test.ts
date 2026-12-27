// Live phrase: one line «icon + phrase» in the owner's private chat while an
// answer is prepared. Fake clock, fake Telegram, no network.

import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'

import type { Logger } from '../../src/log.js'
import type { MultichatPolicy } from '../../src/chats/policy-loader.js'
import { phraseStateForTool } from '../../src/status/live-phrase.js'
import { GROUP, OWNER, REPLY, STOP, flood, messageGone, toolEnd, toolStart } from './helpers/live-rig.js'
import { ICONS, makePhraseRig, phraseConfig, prompt, refusal, stop, type PhraseRig } from './helpers/phrase-rig.js'

/** A question arrived and its turn has begun; the line is on screen. */
async function asked(rig: PhraseRig, turn = 'turn-1', messageId = 1): Promise<void> {
  rig.phrase.onQuestion(OWNER, messageId)
  rig.phrase.handleEvent(OWNER, prompt(turn))
  await rig.clock.advance(0)
}

/** An answer to everything asked so far went out. */
function answered(rig: PhraseRig): void {
  rig.phrase.answer(OWNER)()
}

const step = (tool: string, turnId: string): ReturnType<typeof toolStart> =>
  ({ ...toolStart(tool), turnId }) as ReturnType<typeof toolStart>

const serverError = (): Error => refusal(500, 'Internal Server Error')

const onDisk = (rig: PhraseRig): unknown => JSON.parse(readFileSync(rig.stateFile, 'utf8')).messages

/** A log that keeps its warnings. */
function warnings(): { log: Logger; lines: string[] } {
  const lines: string[] = []
  const note = (msg: string, extra?: unknown): void => { lines.push(`${msg} ${JSON.stringify(extra ?? {})}`) }
  return { lines, log: { debug: () => {}, info: () => {}, warn: note, error: note } as unknown as Logger }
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
    answered(rig)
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
    answered(rig)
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
    ['an answer', answered],
    ['/stop', (rig) => rig.phrase.finish(OWNER, 'stop')],
    ['the end of the turn without an answer', (rig) => rig.phrase.handleEvent(OWNER, stop('turn-1'))],
    ['a Stop hook that names no turn, or the end of the session', (rig) => rig.phrase.handleEvent(OWNER, STOP)],
    ['a question that did not reach the agent', (rig) => rig.phrase.onQuestionLost(OWNER, [1])],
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
    answered(rig)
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
    answered(rig)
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
    answered(rig)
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
    answered(rig)
    await rig.clock.advance(8999)
    expect(rig.api.visible()).toEqual(['Думаю'])
    await rig.clock.advance(1)
    expect(rig.api.visible()).toEqual([])
  })

  test('a known message is deleted with growing pauses until Telegram confirms it', async () => {
    const rig = makePhraseRig()
    await asked(rig)
    rig.api.fail.deleteMessage = Array.from({ length: 12 }, serverError)
    answered(rig)
    await rig.clock.advance(0)
    const start = rig.clock.t
    await rig.clock.advance(3 * 60 * 60 * 1000)
    expect(rig.api.visible()).toEqual([])
    expect(existsSync(rig.stateFile)).toBe(false)
    const at = rig.api.calls.filter((c) => c.method === 'deleteMessage').map((c) => (c.at - start) / 1000)
    expect(at).toEqual([0, 2, 6, 14, 30, 62, 126, 254, 510, 1022, 1622, 2222, 2822])
    expect(rig.clock.pendingTimers()).toBe(0)
  })

  test('the owner deleted the line first: Telegram says so, and nothing is tried again or logged', async () => {
    const { log, lines } = warnings()
    const rig = makePhraseRig({ log })
    await asked(rig)
    rig.api.fail.deleteMessage = [refusal(400, 'Bad Request: message to delete not found')]
    answered(rig)
    await rig.clock.advance(60_000)
    expect(rig.api.methods()).toEqual(['sendMessage', 'deleteMessage'])
    expect(existsSync(rig.stateFile)).toBe(false)
    expect(lines).toEqual([])
  })

  test('noticed on an edit: the end of the line logs no file error and no path', async () => {
    const { log, lines } = warnings()
    const rig = makePhraseRig({ log })
    await asked(rig)
    rig.api.fail.editMessageText = [messageGone()]
    rig.phrase.handleEvent(OWNER, toolStart('Bash'))
    await rig.clock.advance(3000)
    rig.api.fail.deleteMessage = [refusal(400, 'Bad Request: message to delete not found')]
    answered(rig)
    await rig.clock.advance(1000)
    expect(lines.join()).not.toContain('state file')
    expect(lines.join()).not.toContain(rig.stateFile)
  })

  test('older than Telegram lets a bot delete: given up, with one line in the log', async () => {
    const { log, lines } = warnings()
    const rig = makePhraseRig({ log })
    await asked(rig)
    rig.api.fail.deleteMessage = [refusal(400, "Bad Request: message can't be deleted")]
    answered(rig)
    await rig.clock.advance(3_600_000)
    expect(rig.api.methods()).toEqual(['sendMessage', 'deleteMessage'])
    expect(lines).toHaveLength(1)
  })

  test('a hanging edit does not hold back the delete', async () => {
    const rig = makePhraseRig()
    await asked(rig)
    rig.api.editGate = new Promise<void>(() => {})
    rig.phrase.handleEvent(OWNER, toolStart('Bash'))
    await rig.clock.advance(2000)
    answered(rig)
    await rig.clock.advance(0)
    expect(rig.api.visible()).toEqual([])
    await asked(rig, 'turn-2', 2)
    expect(rig.api.visible()).toEqual(['Думаю'])
  })
})

describe('the first send', () => {
  test('its answer got lost: no second line, and one warning that names the chat', async () => {
    const { log, lines } = warnings()
    const rig = makePhraseRig({ log })
    rig.api.fail.sendMessage = [Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })]
    await asked(rig)
    rig.phrase.handleEvent(OWNER, toolStart('Bash'))
    await rig.clock.advance(60_000)
    answered(rig)
    await rig.clock.advance(60_000)
    expect(rig.api.methods()).toEqual(['sendMessage'])
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('did not confirm the line')
    expect(lines[0]).toContain(`"chat_id":"${OWNER}"`)
  })

  const offline = (): Error => Object.assign(new Error('connect'), { code: 'ECONNREFUSED' })

  test('it never left: made again while the line is wanted', async () => {
    const rig = makePhraseRig()
    rig.api.fail.sendMessage = [offline()]
    await asked(rig)
    await rig.clock.advance(5000)
    expect(rig.api.visible()).toEqual(['Думаю'])
  })

  test('it never left and the answer came meanwhile: not made again', async () => {
    const rig = makePhraseRig()
    rig.api.fail.sendMessage = [offline()]
    await asked(rig)
    answered(rig)
    await rig.clock.advance(60_000)
    expect(rig.api.methods()).toEqual(['sendMessage'])
  })
})

describe('one owner for a line', () => {
  test('the answer came before the hooks of its turn: they open nothing', async () => {
    const rig = makePhraseRig()
    rig.phrase.onQuestion(OWNER, 1)
    await rig.clock.advance(0)
    answered(rig)
    rig.phrase.handleEvent(OWNER, prompt('turn-1'))
    rig.phrase.handleEvent(OWNER, step('Bash', 'turn-1'))
    await rig.clock.advance(5000)
    expect(rig.api.visible()).toEqual([])
    expect(rig.api.methods()).toEqual(['sendMessage', 'deleteMessage'])
  })

  test('the end of a turn leaves the line of a question that came after its answer', async () => {
    const rig = makePhraseRig()
    await asked(rig)
    answered(rig)
    rig.phrase.onQuestion(OWNER, 2)
    await rig.clock.advance(0)
    rig.phrase.handleEvent(OWNER, stop('turn-1'))
    await rig.clock.advance(1000)
    expect(rig.api.visible()).toEqual(['Думаю'])
    rig.phrase.handleEvent(OWNER, prompt('turn-2'))
    await rig.clock.advance(1000)
    // The same message all the time: two sends, one delete.
    expect(rig.api.methods()).toEqual(['sendMessage', 'deleteMessage', 'sendMessage'])
    rig.phrase.handleEvent(OWNER, stop('turn-2'))
    await rig.clock.advance(0)
    expect(rig.api.visible()).toEqual([])
  })

  test('an answer that was already on its way leaves the line of a later question', async () => {
    const rig = makePhraseRig()
    await asked(rig)
    const delivered = rig.phrase.answer(OWNER)
    rig.phrase.onQuestion(OWNER, 2)
    delivered()
    await rig.clock.advance(1000)
    expect(rig.api.visible()).toEqual(['Думаю'])
    // Its next parts say nothing new.
    delivered()
    await rig.clock.advance(1000)
    expect(rig.api.visible()).toEqual(['Думаю'])
    answered(rig)
    await rig.clock.advance(0)
    expect(rig.api.visible()).toEqual([])
  })

  test('the late error of an older album leaves the line of a new question', async () => {
    const rig = makePhraseRig()
    rig.phrase.onQuestion(OWNER, 1)
    rig.phrase.onQuestion(OWNER, 2)
    rig.phrase.onQuestion(OWNER, 3)
    rig.phrase.onQuestionLost(OWNER, [1, 2])
    await rig.clock.advance(0)
    expect(rig.api.visible()).toEqual(['Думаю'])
    rig.phrase.onQuestionLost(OWNER, [3])
    await rig.clock.advance(0)
    expect(rig.api.visible()).toEqual([])
  })

  test('one prompt takes all waiting questions: a scheduled turn after it shows no line', async () => {
    const rig = makePhraseRig()
    rig.phrase.onQuestion(OWNER, 1)
    rig.phrase.onQuestion(OWNER, 2)
    rig.phrase.handleEvent(OWNER, prompt('turn-1'))
    await rig.clock.advance(0)
    expect(rig.api.methods()).toEqual(['sendMessage'])
    rig.phrase.handleEvent(OWNER, stop('turn-1'))
    rig.phrase.handleEvent(OWNER, prompt('scheduled'))
    rig.phrase.handleEvent(OWNER, step('Bash', 'scheduled'))
    await rig.clock.advance(5000)
    expect(rig.api.visible()).toEqual([])
  })

  test('a question taken inside the running turn ends with the answer of that turn', async () => {
    const rig = makePhraseRig()
    await asked(rig)
    rig.phrase.onQuestion(OWNER, 2)
    answered(rig)
    rig.phrase.handleEvent(OWNER, stop('turn-1'))
    rig.phrase.handleEvent(OWNER, prompt('scheduled'))
    await rig.clock.advance(5000)
    expect(rig.api.visible()).toEqual([])
  })

  test('a question that waited out a turn without an answer keeps its line into its own turn', async () => {
    const rig = makePhraseRig()
    rig.phrase.handleEvent(OWNER, prompt('scheduled'))
    rig.phrase.onQuestion(OWNER, 1)
    rig.phrase.handleEvent(OWNER, stop('scheduled'))
    await rig.clock.advance(1000)
    expect(rig.api.visible()).toEqual(['Думаю'])
    rig.phrase.handleEvent(OWNER, prompt('turn-1'))
    rig.phrase.handleEvent(OWNER, stop('turn-1'))
    await rig.clock.advance(1000)
    expect(rig.api.methods()).toEqual(['sendMessage', 'deleteMessage'])
  })

  test('a turn interrupted in the terminal sends no Stop: the next turn removes its line', async () => {
    const rig = makePhraseRig()
    await asked(rig)
    rig.phrase.handleEvent(OWNER, prompt('scheduled'))
    await rig.clock.advance(1000)
    expect(rig.api.visible()).toEqual([])
  })

  test('hooks of a finished turn neither move nor close the line of the next question', async () => {
    const rig = makePhraseRig()
    await asked(rig)
    rig.phrase.handleEvent(OWNER, stop('turn-1'))
    await asked(rig, 'turn-2', 2)
    for (const late of [step('Bash', 'turn-1'), prompt('turn-1'), stop('turn-1')]) rig.phrase.handleEvent(OWNER, late)
    await rig.clock.advance(5000)
    expect(rig.api.visible()).toEqual(['Думаю'])
  })

  test('hooks of an unknown turn do not either while another one runs', async () => {
    const rig = makePhraseRig()
    await asked(rig)
    for (const other of [step('Bash', 'other'), stop('other')]) rig.phrase.handleEvent(OWNER, other)
    await rig.clock.advance(5000)
    expect(rig.api.visible()).toEqual(['Думаю'])
  })

  test('the text of a Stop hook answers its own turn and nothing that came after it', async () => {
    const rig = makePhraseRig()
    await asked(rig)
    rig.phrase.onQuestion(OWNER, 2)
    rig.phrase.handleEvent(OWNER, stop('turn-1'))
    await rig.clock.advance(0)
    // Question 2 came while turn-1 ran and is still open.
    expect(rig.api.visible()).toEqual(['Думаю'])
    rig.phrase.answer(OWNER, { turnId: 'turn-1' })()
    await rig.clock.advance(0)
    expect(rig.api.visible()).toEqual(['Думаю'])
    rig.phrase.handleEvent(OWNER, prompt('turn-2'))
    await rig.clock.advance(5000)
    expect(rig.api.methods()).toEqual(['sendMessage']) // the same line all along
    rig.phrase.answer(OWNER, { turnId: 'turn-2' })()
    await rig.clock.advance(0)
    expect(rig.api.visible()).toEqual([])

    rig.phrase.onQuestion(OWNER, 3)
    for (const turnId of ['turn-1', 'never-seen', undefined]) rig.phrase.answer(OWNER, { turnId })()
    rig.phrase.handleEvent(OWNER, prompt('turn-3'))
    rig.phrase.answer(OWNER, { turnId: 'turn-1' })()
    await rig.clock.advance(0)
    expect(rig.api.visible()).toEqual(['Думаю'])
  })

  test('a turn whose prompt hook never came: its Stop removes the line', async () => {
    const withSteps = makePhraseRig()
    withSteps.phrase.onQuestion(OWNER, 1)
    withSteps.phrase.handleEvent(OWNER, step('Bash', 'turn-1'))
    await withSteps.clock.advance(3000)
    expect(withSteps.api.visible()).toEqual(['Выполняю команду'])
    withSteps.phrase.handleEvent(OWNER, stop('turn-1'))
    await withSteps.clock.advance(0)
    expect(withSteps.api.visible()).toEqual([])

    const silent = makePhraseRig()
    silent.phrase.onQuestion(OWNER, 1)
    await silent.clock.advance(0)
    silent.phrase.handleEvent(OWNER, stop('turn-1'))
    await silent.clock.advance(0)
    expect(silent.api.visible()).toEqual([])
  })

  test('a question that came during a turn without its prompt hook keeps the line', async () => {
    const rig = makePhraseRig()
    rig.phrase.onQuestion(OWNER, 1)
    rig.phrase.handleEvent(OWNER, step('Bash', 'turn-1'))
    rig.phrase.onQuestion(OWNER, 2)
    rig.phrase.handleEvent(OWNER, stop('turn-1'))
    await rig.clock.advance(5000)
    expect(rig.api.visible()).toHaveLength(1)
    rig.phrase.handleEvent(OWNER, prompt('turn-2'))
    rig.phrase.handleEvent(OWNER, stop('turn-2'))
    await rig.clock.advance(0)
    expect(rig.api.visible()).toEqual([])
  })

  test('late steps after /stop do not cost the next question its line', async () => {
    const rig = makePhraseRig()
    rig.phrase.onQuestion(OWNER, 1)
    rig.phrase.finish(OWNER, 'stop') // no hook of its turn has been seen
    rig.phrase.onQuestion(OWNER, 2)
    rig.phrase.handleEvent(OWNER, step('Bash', 'turn-1'))
    rig.phrase.handleEvent(OWNER, prompt('turn-2'))
    await rig.clock.advance(5000)
    expect(rig.api.visible()).toEqual(['Думаю'])
  })

  test('a late compaction of an earlier turn leaves the line of a newer question', async () => {
    const rig = makePhraseRig()
    await asked(rig)
    rig.phrase.handleEvent(OWNER, stop('turn-1'))
    rig.phrase.onQuestion(OWNER, 2)
    rig.phrase.finish(OWNER, 'compact', 'turn-1')
    await rig.clock.advance(0)
    expect(rig.api.visible()).toEqual(['Думаю'])
    rig.phrase.handleEvent(OWNER, prompt('turn-2'))
    rig.phrase.finish(OWNER, 'compact', 'turn-1')
    await rig.clock.advance(5000)
    expect(rig.api.visible()).toEqual(['Думаю'])
    rig.phrase.finish(OWNER, 'compact', 'turn-2')
    await rig.clock.advance(0)
    expect(rig.api.visible()).toEqual([])
  })

  test('/stop: late steps of the interrupted turn do not name the work of the next question', async () => {
    const rig = makePhraseRig()
    await asked(rig)
    rig.phrase.finish(OWNER, 'stop')
    rig.phrase.onQuestion(OWNER, 2)
    rig.phrase.handleEvent(OWNER, step('Bash', 'turn-1'))
    await rig.clock.advance(5000)
    expect(rig.api.visible()).toEqual(['Думаю'])
  })
})

describe('restart', () => {
  // The bot of phraseConfig.
  const BOT = 1

  test('ids on screen are kept in a private file, and the next process deletes them', async () => {
    const before = makePhraseRig()
    await asked(before)
    expect(statSync(before.stateFile).mode & 0o777).toBe(0o600)

    const after = makePhraseRig({ stateFile: before.stateFile })
    after.phrase.recover(BOT)
    await after.clock.advance(0)
    expect(after.api.calls).toMatchObject([{ method: 'deleteMessage', chatId: OWNER, messageId: 100 }])
    expect(existsSync(before.stateFile)).toBe(false)
  })

  test('the leftover goes also when the feature has been switched off, and only once', async () => {
    const before = makePhraseRig()
    await asked(before)
    const off = { stateFile: before.stateFile, config: phraseConfig(null) }
    const after = makePhraseRig(off)
    after.phrase.recover(BOT)
    await after.clock.advance(0)
    expect(after.api.methods()).toEqual(['deleteMessage'])
    const later = makePhraseRig(off)
    later.phrase.recover(BOT)
    await later.clock.advance(60_000)
    expect(later.api.calls).toEqual([])
  })

  test('a delete that kept failing goes on in the next process, for as long as it takes', async () => {
    const before = makePhraseRig()
    await asked(before)
    before.api.fail.deleteMessage = Array.from({ length: 50 }, serverError)
    answered(before)
    await before.clock.advance(600_000)
    expect(onDisk(before)).toEqual([{ bot_id: BOT, chat_id: OWNER, message_id: 100 }])

    const after = makePhraseRig({ stateFile: before.stateFile })
    after.api.fail.deleteMessage = Array.from({ length: 8 }, serverError)
    after.phrase.recover(BOT)
    await after.clock.advance(3_600_000)
    expect(after.api.calls).toHaveLength(9)
    expect(existsSync(before.stateFile)).toBe(false)
  })

  test('a line of another bot in the same folder is not touched and not forgotten', async () => {
    const before = makePhraseRig()
    await asked(before)
    const other = makePhraseRig({ stateFile: before.stateFile, config: { ...phraseConfig(), bot_id: 2 } })
    other.api.nextId = 500
    other.phrase.recover(2)
    await asked(other)
    answered(other)
    await other.clock.advance(1000)
    expect(other.api.calls.filter((c) => c.method === 'deleteMessage')).toMatchObject([{ messageId: 500 }])
    expect(onDisk(before)).toEqual([{ bot_id: BOT, chat_id: OWNER, message_id: 100 }])
  })

  test('the bot Telegram named counts, not the configured one', async () => {
    const before = makePhraseRig()
    await asked(before)
    const after = makePhraseRig({ stateFile: before.stateFile })
    after.phrase.recover(2)
    await after.clock.advance(1000)
    expect(after.api.calls).toEqual([])
  })

  test('a token of another bot than the configured one deletes nothing, not even its own lines', async () => {
    const other = makePhraseRig({ config: { ...phraseConfig(), bot_id: 2 } })
    await asked(other)
    const after = makePhraseRig({ stateFile: other.stateFile }) // configured for BOT
    after.phrase.recover(2)
    await after.clock.advance(60_000)
    expect(after.api.calls).toEqual([])
    expect(onDisk(other)).toEqual([{ bot_id: 2, chat_id: OWNER, message_id: 100 }])
  })

  test('a process that no longer holds the bot leaves the journal to the next one', async () => {
    let holds = true
    const before = makePhraseRig({ holdsBot: () => holds })
    await asked(before)
    let letGo = (): void => {}
    before.api.deleteGate = new Promise<void>((resolve) => { letGo = resolve })
    void before.phrase.stop()
    holds = false
    const next = makePhraseRig({ stateFile: before.stateFile })
    next.api.nextId = 200
    await asked(next)
    const both = [100, 200].map((message_id) => ({ bot_id: BOT, chat_id: OWNER, message_id }))
    expect(onDisk(next)).toEqual(both)
    letGo() // the old process ends its delete only now
    await before.clock.advance(0)
    expect(before.api.visible()).toEqual([])
    expect(onDisk(next)).toEqual(both)
  })

  test('a broken state file is ignored', async () => {
    const rig = makePhraseRig()
    for (const text of ['{', '[]', '{"messages":[{"chat_id":"-100","message_id":1},{"chat_id":"701","message_id":"x"},null,{"chat_id":"701","message_id":7}]}']) {
      writeFileSync(rig.stateFile, text)
      rig.phrase.recover(BOT)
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
      rig.phrase.recover(1)
      await asked(rig)
      rig.phrase.handleEvent(OWNER, toolStart('Bash'))
      answered(rig)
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
