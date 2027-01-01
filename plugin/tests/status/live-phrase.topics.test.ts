import { describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { OWNER, flood, toolEnd, toolStart } from './helpers/live-rig.js'
import { FILE_ID, ICONS, STICKER, makePhraseRig, phraseConfig, prompt, refusal, stickerBytes, stop, type PhraseRig } from './helpers/phrase-rig.js'

const dir = mkdtempSync(join(tmpdir(), 'phrase-topics-'))
const base = join(dir, 'base.tgs')
const search = join(dir, 'search.webp')
const build = join(dir, 'build.webm')
writeFileSync(base, stickerBytes('.tgs'))
writeFileSync(search, stickerBytes('.webp'))
writeFileSync(build, stickerBytes('.webm'))

const topics = [
  { name: 'search', phrase: 'Searching', sticker: search, tools: ['Web*'], fallback: '🔎', icon: ICONS.reading.custom_emoji_id },
  { name: 'build', phrase: 'Building', sticker: build, commands: ['make'] },
  { name: 'sheets', phrase: 'Reading a sheet', files: ['.xlsx'] },
  { name: 'mail', phrase: 'Working on mail', tools: ['*__mail'] },
]

function rigWith(settings: Record<string, unknown> = {}): PhraseRig {
  return makePhraseRig({ settings: { states: ICONS, sticker: base, topics, ...settings } })
}

async function start(rig = rigWith()): Promise<PhraseRig> {
  rig.api.icons = 'stripped'
  rig.phrase.onQuestion(OWNER, 1)
  await rig.clock.advance(0)
  rig.phrase.answer(OWNER)()
  await rig.clock.advance(10_000)
  rig.phrase.onQuestion(OWNER, 2)
  rig.phrase.handleEvent(OWNER, prompt('turn'))
  await rig.clock.advance(0)
  expect(rig.api.visible()).toEqual([STICKER, 'Думаю'])
  rig.api.calls = []
  return rig
}

function searchTool(rig: PhraseRig): void {
  rig.phrase.handleEvent(OWNER, toolStart('WebSearch'))
}

function buildTool(rig: PhraseRig): void {
  rig.phrase.handleEvent(OWNER, toolStart('Bash', { command: 'cd "work area" && MODE=fast sudo -n -- make all' }))
}

const stickerCalls = (rig: PhraseRig) => rig.api.calls.filter((c) => c.method === 'sendSticker')
const ids = (rig: PhraseRig): number[] =>
  JSON.parse(readFileSync(rig.stateFile, 'utf8')).messages.map((r: { message_id: number }) => r.message_id)

function gate(): { pending: Promise<void>; release: () => void } {
  let release = (): void => {}
  const pending = new Promise<void>((resolve) => { release = resolve })
  return { pending, release }
}

describe('live phrase topics', () => {
  test('drops invalid and duplicate entries and limits the ordered list to 32', () => {
    const config = phraseConfig({ topics: [
      { name: 'first', phrase: 'First' }, { name: 'invalid', phrase: 'Two\nlines' },
      { name: 'first', phrase: 'Duplicate' }, { name: 'bad-glob', phrase: 'Invalid', tools: ['a*b'] },
      ...Array.from({ length: 32 }, (_, i) => ({ name: `topic-${i}`, phrase: 'Valid' })),
    ] })
    const names = config.live_phrase?.topics.map((topic) => topic.name)
    expect(names).toHaveLength(29)
    expect(names?.slice(0, 3)).toEqual(['first', 'topic-0', 'topic-1'])
    expect(names?.at(-1)).toBe('topic-27')
  })

  test('a manual topic survives unmatched tools and ends on a different match or a new turn', async () => {
    const rig = await start()
    expect(rig.phrase.showTopic(OWNER, 'unknown')).toEqual(['search', 'build', 'sheets', 'mail'])
    rig.phrase.showTopic(OWNER, 'mail')
    rig.phrase.handleEvent(OWNER, toolStart('Write'))
    await rig.clock.advance(5000)
    expect(rig.api.visible().at(-1)).toBe('Working on mail')
    searchTool(rig)
    await rig.clock.advance(5000)
    expect(rig.api.visible().at(-1)).toBe('Searching')
    rig.phrase.showTopic(OWNER, 'mail')
    rig.phrase.handleEvent(OWNER, stop('turn'))
    await rig.clock.advance(10_000)
    rig.phrase.onQuestion(OWNER, 3)
    rig.phrase.handleEvent(OWNER, prompt('next'))
    await rig.clock.advance(0)
    expect(rig.api.visible().at(-1)).toBe('Думаю')
  })

  test('an idle manual selection does not reach the next question before its prompt', async () => {
    const rig = await start()
    rig.phrase.handleEvent(OWNER, stop('turn'))
    await rig.clock.advance(10_000)
    rig.api.calls = []

    rig.phrase.showTopic(OWNER, 'search')
    rig.phrase.onQuestion(OWNER, 3)
    await rig.clock.advance(0)
    expect(rig.api.visible()).toEqual([STICKER, 'Думаю'])
    expect(stickerCalls(rig).map((call) => call.sticker)).toEqual([{ fileId: FILE_ID }])
  })

  test('an answered turn cannot select a topic for a waiting question', async () => {
    const rig = await start()
    rig.phrase.showTopic(OWNER, 'search')
    await rig.clock.advance(2500)
    rig.phrase.answer(OWNER)()
    await rig.clock.advance(10_000)

    rig.phrase.onQuestion(OWNER, 3)
    await rig.clock.advance(0)
    expect(rig.api.visible()).toEqual([STICKER, 'Думаю'])
    rig.phrase.showTopic(OWNER, 'search')
    await rig.clock.advance(10_000)
    expect(rig.api.visible()).toEqual([STICKER, 'Думаю'])
  })

  test('delivery clears the manual topic when only a waiting question remains', async () => {
    const rig = await start()
    rig.phrase.showTopic(OWNER, 'search')
    await rig.clock.advance(2500)
    expect(rig.api.visible()).toEqual([STICKER, 'Searching'])

    const delivered = rig.phrase.answer(OWNER)
    rig.phrase.onQuestion(OWNER, 3)
    delivered()
    await rig.clock.advance(10_000)
    expect(rig.api.visible()).toEqual([STICKER, 'Думаю'])
  })

  test('sends the new sticker and silent phrase before deleting the old pair', async () => {
    const rig = await start()
    const old = ids(rig)
    searchTool(rig)
    await rig.clock.advance(2500)
    const replacement = rig.api.calls.slice(rig.api.methods().indexOf('sendSticker'))
    expect(replacement.map((c) => c.method)).toEqual(['sendSticker', 'sendMessage', 'deleteMessage', 'deleteMessage'])
    expect(replacement[1]).toMatchObject({ text: 'Searching', opts: { disable_notification: true } })
    expect(replacement.slice(2)).toEqual(expect.arrayContaining(old.map((messageId) => expect.objectContaining({ messageId }))))
    expect(rig.api.visible()).toEqual([STICKER, 'Searching'])
  })

  test('holds each candidate for 2500 ms and discards a brief task', async () => {
    const rig = await start()
    searchTool(rig)
    await rig.clock.advance(2499)
    expect(stickerCalls(rig)).toHaveLength(0)
    buildTool(rig)
    const started = rig.clock.t
    await rig.clock.advance(2499)
    expect(stickerCalls(rig)).toHaveLength(0)
    await rig.clock.advance(1)
    expect(stickerCalls(rig).map((c) => [c.at, c.sticker.filename])).toEqual([[started + 2500, 'sticker.webm']])
  })

  test('edits text while the next sticker waits for the 8000 ms gap', async () => {
    const rig = await start()
    searchTool(rig)
    await rig.clock.advance(2500)
    const first = rig.clock.t
    buildTool(rig)
    await rig.clock.advance(7999)
    expect(rig.api.visible()).toEqual([STICKER, 'Building'])
    expect(stickerCalls(rig)).toHaveLength(1)
    await rig.clock.advance(1)
    expect(stickerCalls(rig).map((c) => c.at)).toEqual([first, first + 8000])
  })

  test('a late upload wakes the same line after switching away and back to the topic', async () => {
    const rig = rigWith()
    rig.api.icons = 'stripped'
    rig.phrase.onQuestion(OWNER)
    rig.phrase.handleEvent(OWNER, prompt('turn'))
    await rig.clock.advance(0)
    expect(rig.api.visible()).toEqual(['Думаю'])
    const upload = gate()
    rig.api.stickerGate = upload.pending
    rig.phrase.showTopic(OWNER, 'search')
    await rig.clock.advance(2500)
    expect(stickerCalls(rig)).toHaveLength(1)

    rig.phrase.showTopic(OWNER, 'build')
    await rig.clock.advance(1000)
    rig.phrase.showTopic(OWNER, 'search')
    await rig.clock.advance(3000)
    expect(rig.api.visible()).toEqual(['Searching'])

    const overdueId = rig.api.nextId
    rig.api.stickerGate = null
    upload.release()
    await rig.clock.advance(15_000)
    expect(rig.api.screen.has(overdueId)).toBe(false)
    expect(stickerCalls(rig).map((call) => call.sticker.filename ?? call.sticker.fileId)).toEqual([
      'sticker.webp', FILE_ID,
    ])
    expect(rig.api.visible()).toEqual([STICKER, 'Searching'])
  })

  test('caps a turn at twelve replacements and resumes on the next turn', async () => {
    const rig = await start()
    for (let i = 0; i < 13; i++) {
      if (i % 2 === 0) searchTool(rig)
      else buildTool(rig)
      await rig.clock.advance(10_000)
    }
    expect(stickerCalls(rig)).toHaveLength(12)
    expect(rig.api.visible()).toEqual([STICKER, 'Searching'])
    rig.phrase.handleEvent(OWNER, stop('turn'))
    await rig.clock.advance(10_000)
    rig.phrase.onQuestion(OWNER, 3)
    rig.phrase.handleEvent(OWNER, prompt('next'))
    await rig.clock.advance(0)
    rig.api.calls = []
    searchTool(rig)
    await rig.clock.advance(10_000)
    expect(stickerCalls(rig)).toHaveLength(1)
  })

  test('recovers all four known ids if the process stops before either old delete completes', async () => {
    const rig = await start()
    const deletes = gate()
    rig.api.deleteGate = deletes.pending
    searchTool(rig)
    await rig.clock.advance(2500)
    const all = [...rig.api.screen.keys()]
    expect(all).toHaveLength(4)
    expect(ids(rig)).toEqual(all)
    const restarted = makePhraseRig({ stateFile: rig.stateFile, config: phraseConfig(null) })
    restarted.phrase.recover(1)
    await restarted.clock.advance(0)
    expect(restarted.api.calls.map((c) => c.method === 'deleteMessage' && c.messageId)).toEqual(all)
    expect(existsSync(rig.stateFile)).toBe(false)
    deletes.release()
    await rig.clock.advance(0)
  })

  test('429 on the new sticker keeps the old pair and retries after the pause', async () => {
    const rig = await start()
    const old = ids(rig)
    rig.api.fail.sendSticker = [flood(20)]
    searchTool(rig)
    await rig.clock.advance(2500 + 19_999)
    expect(stickerCalls(rig)).toHaveLength(1)
    expect([...rig.api.screen.keys()]).toEqual(old)
    await rig.clock.advance(1)
    expect(stickerCalls(rig)).toHaveLength(2)
    expect(rig.api.visible()).toEqual([STICKER, 'Searching'])
  })

  test('a delivered final answer deletes the line before a pending replacement phrase returns', async () => {
    const rig = await start()
    const sending = gate()
    rig.api.sendGate = sending.pending
    searchTool(rig)
    await rig.clock.advance(2500)
    expect(rig.api.methods().at(-1)).toBe('sendMessage')
    expect(ids(rig)).toHaveLength(3)
    rig.phrase.answer(OWNER)()
    await rig.clock.advance(0)
    expect(rig.api.visible()).toEqual([])
    sending.release()
    await rig.clock.advance(0)
    expect(rig.api.visible()).toEqual([])
    expect(existsSync(rig.stateFile)).toBe(false)
  })

  test('a broken topic file leaves other files usable and reuses their individual file ids', async () => {
    const rig = await start(rigWith({ topics: [{ ...topics[0], sticker: join(dir, 'missing.tgs') }, ...topics.slice(1)] }))
    searchTool(rig)
    await rig.clock.advance(10_000)
    expect(stickerCalls(rig)).toHaveLength(0)
    expect(rig.api.visible().at(-1)).toBe('Searching')
    rig.api.fileId = 'build-file-id'
    buildTool(rig)
    await rig.clock.advance(10_000)
    searchTool(rig)
    await rig.clock.advance(10_000)
    expect(stickerCalls(rig).at(-1)?.sticker).toEqual({ fileId: FILE_ID })
    buildTool(rig)
    await rig.clock.advance(10_000)
    expect(stickerCalls(rig).at(-1)?.sticker).toEqual({ fileId: 'build-file-id' })
    expect(rig.api.visible()).toEqual([STICKER, 'Building'])
  })

  test('an upload refused by Telegram disables just that file for the rest of the process', async () => {
    const rig = await start()
    rig.api.fail.sendSticker = [refusal(400, 'Bad Request: wrong file type')]
    searchTool(rig)
    await rig.clock.advance(10_000)
    expect(stickerCalls(rig)).toHaveLength(1)
    expect(rig.api.visible()).toEqual([STICKER, 'Searching'])
    buildTool(rig)
    await rig.clock.advance(10_000)
    searchTool(rig)
    await rig.clock.advance(10_000)
    expect(stickerCalls(rig).map((call) => call.sticker.filename ?? call.sticker.fileId)).toEqual([
      'sticker.webp', 'sticker.webm', FILE_ID,
    ])
    expect(rig.api.visible()).toEqual([STICKER, 'Searching'])
  })

  test('a question arriving during replacement keeps its line after delivery of the earlier answer', async () => {
    const rig = await start()
    const sending = gate()
    rig.api.stickerGate = sending.pending
    searchTool(rig)
    await rig.clock.advance(2500)
    expect(stickerCalls(rig)).toHaveLength(1)
    const delivered = rig.phrase.answer(OWNER)
    const inbound = rig.api.nextId++
    rig.api.screen.set(inbound, 'New question')
    rig.phrase.onQuestion(OWNER, inbound)
    delivered()
    sending.release()
    await rig.clock.advance(0)
    expect(rig.api.visible()).toEqual(['New question', STICKER, 'Searching'])
    rig.phrase.answer(OWNER)()
    await rig.clock.advance(0)
    expect(rig.api.visible()).toEqual(['New question'])
  })

  test('a question arriving during the replacement phrase send waits for the split pair to be removed', async () => {
    const rig = await start()
    const sending = gate()
    rig.api.sendGate = sending.pending
    searchTool(rig)
    await rig.clock.advance(2500)
    expect(rig.api.methods().at(-1)).toBe('sendMessage')
    const inbound = rig.api.nextId++
    rig.api.screen.set(inbound, 'New question')
    rig.phrase.onQuestion(OWNER, inbound)
    const deleting = gate()
    rig.api.deleteGate = deleting.pending
    sending.release()
    await rig.clock.advance(0)
    expect(stickerCalls(rig)).toHaveLength(1)
    expect(ids(rig)).toHaveLength(4)
    deleting.release()
    await rig.clock.advance(0)
    expect(stickerCalls(rig)).toHaveLength(2)
    expect(rig.api.visible()).toEqual(['New question', STICKER, 'Searching'])
  })

  test('Premium edits the text and custom emoji without replacing the line', async () => {
    const rig = rigWith()
    rig.phrase.onQuestion(OWNER)
    await rig.clock.advance(0)
    searchTool(rig)
    await rig.clock.advance(10_000)
    expect(rig.api.methods()).toEqual(['sendMessage', 'editMessageText'])
    expect(rig.api.calls[1]).toMatchObject({
      text: '🔎 Searching',
      opts: { entities: [{ custom_emoji_id: ICONS.reading.custom_emoji_id, length: 2 }] },
    })
  })

  test('uses the first matching rule, then the newest running tool and last topic between tools', async () => {
    const rig = await start(rigWith({ topics: [...topics, { name: 'late', phrase: 'Late', tools: ['Read'] }] }))
    rig.phrase.handleEvent(OWNER, toolStart('Read', { file_path: 'TABLE.XLSX' }, { toolUseId: 'read' }))
    await rig.clock.advance(2000)
    rig.phrase.handleEvent(OWNER, toolStart('mcp__suite__mail', {}, { toolUseId: 'mail' }))
    await rig.clock.advance(2000)
    expect(rig.api.visible().at(-1)).toBe('Working on mail')
    rig.phrase.handleEvent(OWNER, toolEnd('mcp__suite__mail', 'mail'))
    await rig.clock.advance(2000)
    expect(rig.api.visible().at(-1)).toBe('Reading a sheet')
    rig.phrase.handleEvent(OWNER, toolEnd('Read', 'read'))
    await rig.clock.advance(2000)
    expect(rig.api.visible().at(-1)).toBe('Reading a sheet')
    rig.phrase.handleEvent(OWNER, toolStart('Write'))
    await rig.clock.advance(2000)
    expect(rig.api.visible().at(-1)).toBe('Работаю с файлом')
  })

  test('keeps a long running topic until a newer tool finishes, then retires the old topic', async () => {
    const rig = await start(rigWith({ ttl_ms: 20 * 60_000 }))
    const abandoned = toolStart('WebSearch', {}, { toolUseId: 'old' })
    rig.phrase.handleEvent(OWNER, abandoned)
    await rig.clock.advance(10 * 60_000 + 1)
    rig.phrase.handleDisplayText(OWNER, { turnId: 'turn' })
    await rig.clock.advance(2000)
    expect(rig.api.visible().at(-1)).toBe('Searching')

    rig.phrase.handleEvent(OWNER, toolStart('Bash', { command: 'make' }, { toolUseId: 'new' }))
    await rig.clock.advance(10_000)
    rig.phrase.handleEvent(OWNER, toolEnd('Bash', 'new'))
    await rig.clock.advance(10_000)
    expect(rig.api.visible().at(-1)).toBe('Building')

    rig.phrase.handleEvent(OWNER, abandoned)
    await rig.clock.advance(10_000)
    expect(rig.api.visible().at(-1)).toBe('Building')
  })
})
