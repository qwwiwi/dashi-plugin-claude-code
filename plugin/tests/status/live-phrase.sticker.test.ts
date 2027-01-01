// The sticker above the live phrase, for a bot that may not send custom emoji.
// Fake clock, fake Telegram, no network.

import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'

import type { Logger } from '../../src/log.js'
import { OWNER, flood, messageGone, toolStart } from './helpers/live-rig.js'
import {
  FILE_ID, ICONS, STICKER, makePhraseRig, phraseConfig, prompt, refusal, stickerBytes, stop, type PhraseRig,
} from './helpers/phrase-rig.js'

const dir = mkdtempSync(join(tmpdir(), 'live-phrase-sticker-'))

function file(name: string, bytes: Buffer | string): string {
  const path = join(dir, name)
  writeFileSync(path, bytes)
  return path
}

const TGS_BYTES = stickerBytes('.tgs')
const TGS = file('character.tgs', TGS_BYTES)
// What the first send of the file carries: the bytes, never the path.
const UPLOAD = { bytes: TGS_BYTES, filename: 'sticker.tgs' }

// A log that keeps its warnings.
function warnings(): { log: Logger; lines: string[] } {
  const lines: string[] = []
  const note = (msg: string, extra?: unknown): void => { lines.push(`${msg} ${JSON.stringify(extra ?? {})}`) }
  return { lines, log: { debug: () => {}, info: () => {}, warn: note, error: note } as unknown as Logger }
}

type Options = NonNullable<Parameters<typeof makePhraseRig>[0]>

function rigWith(sticker: unknown = TGS, overrides: Options = {}): PhraseRig {
  const { settings, ...rest } = overrides
  return makePhraseRig({ ...rest, settings: { states: ICONS, sticker, ...settings } })
}

let turns = 0

// A question arrived and its turn has begun.
async function asked(rig: PhraseRig): Promise<string> {
  const turn = `turn-${++turns}`
  rig.phrase.onQuestion(OWNER, turns)
  rig.phrase.handleEvent(OWNER, prompt(turn))
  await rig.clock.advance(0)
  return turn
}

async function answered(rig: PhraseRig): Promise<void> {
  rig.phrase.answer(OWNER)()
  await rig.clock.advance(0)
}

// The first line has shown that icons are stripped, and is gone.
async function iconsGone(rig: PhraseRig): Promise<void> {
  rig.api.icons = 'stripped'
  await asked(rig)
  await answered(rig)
  rig.api.calls = []
  // Past any gap between two calls of the line.
  await rig.clock.advance(10_000)
}

const stickers = (rig: PhraseRig): Array<Record<string, unknown>> =>
  rig.api.calls.flatMap((c) => (c.method === 'sendSticker' ? [c.sticker] : []))

const onDisk = (rig: PhraseRig): Array<{ message_id: number }> =>
  JSON.parse(readFileSync(rig.stateFile, 'utf8')).messages

describe('when there is a sticker', () => {
  test('no setting: the calls are exactly those without this feature', async () => {
    const rig = makePhraseRig({ settings: { states: ICONS } })
    await iconsGone(rig)
    await asked(rig)
    await answered(rig)
    expect(rig.api.methods()).toEqual(['sendMessage', 'deleteMessage'])
  })

  test('Premium keeps the icon: no sticker, on the first line or later', async () => {
    const rig = rigWith()
    for (let i = 0; i < 2; i++) {
      await asked(rig)
      await answered(rig)
      await rig.clock.advance(10_000)
    }
    expect(stickers(rig)).toEqual([])
  })

  test('stripped: the first line stays without it, the next one has the sticker above the phrase', async () => {
    const rig = rigWith()
    rig.api.icons = 'stripped'
    await asked(rig)
    expect(rig.api.visible()).toEqual(['Думаю'])
    expect(stickers(rig)).toEqual([])
    await answered(rig)

    await rig.clock.advance(10_000)
    rig.api.calls = []
    await asked(rig)
    expect(rig.api.methods()).toEqual(['sendSticker', 'sendMessage'])
    expect(rig.api.calls[0]).toMatchObject({
      chatId: OWNER,
      sticker: UPLOAD,
      opts: { disable_notification: true, background: true, progress: true },
    })
    expect(rig.api.visible()).toEqual([STICKER, 'Думаю'])
    expect(onDisk(rig)).toHaveLength(2)
  })

  test('refused on the first send: the phrase follows with the sticker above it', async () => {
    const rig = rigWith()
    rig.api.fail.sendMessage = [refusal(400, 'Bad Request: DOCUMENT_INVALID')]
    await asked(rig)
    expect(rig.api.methods()).toEqual(['sendMessage', 'sendSticker', 'sendMessage'])
    expect(rig.api.visible()).toEqual([STICKER, 'Думаю'])
  })

  test('one sticker for the whole line: a change of state edits the phrase only', async () => {
    const rig = rigWith()
    await iconsGone(rig)
    await asked(rig)
    rig.phrase.handleEvent(OWNER, toolStart('Bash'))
    await rig.clock.advance(5000)
    expect(rig.api.methods()).toEqual(['sendSticker', 'sendMessage', 'editMessageText'])
    expect(rig.api.visible()).toEqual([STICKER, 'Выполняю команду'])
  })

  test('the file is uploaded once, later lines send the file_id', async () => {
    const rig = rigWith()
    await iconsGone(rig)
    for (let i = 0; i < 3; i++) {
      await asked(rig)
      await answered(rig)
      await rig.clock.advance(10_000)
    }
    expect(stickers(rig)).toEqual([UPLOAD, { fileId: FILE_ID }, { fileId: FILE_ID }])
  })

  test('only the private chat of the owner', async () => {
    const rig = rigWith()
    await iconsGone(rig)
    rig.phrase.onQuestion('999', 1)
    await rig.clock.advance(5000)
    expect(rig.api.calls).toEqual([])
  })
})

describe('removal', () => {
  const endings: ReadonlyArray<[string, (rig: PhraseRig, turn: string) => unknown]> = [
    ['an answer', (rig) => rig.phrase.answer(OWNER)()],
    ['/stop', (rig) => rig.phrase.finish(OWNER, 'stop')],
    ['an error', (rig) => rig.phrase.finish(OWNER, 'error')],
    ['the end of the turn', (rig, turn) => rig.phrase.handleEvent(OWNER, stop(turn))],
    ['a lost question', (rig) => rig.phrase.onQuestionLost(OWNER, [turns])],
    ['the TTL', (rig) => rig.clock.advance(600_000)],
    ['shutdown', (rig) => rig.phrase.stop()],
  ]
  for (const [name, end] of endings) {
    test(`${name} removes both messages and leaves no record and no timer`, async () => {
      const rig = rigWith()
      await iconsGone(rig)
      const turn = await asked(rig)
      expect(rig.api.visible()).toEqual([STICKER, 'Думаю'])
      await end(rig, turn)
      await rig.clock.advance(0)
      expect(rig.api.visible()).toEqual([])
      expect(existsSync(rig.stateFile)).toBe(false)
      expect(rig.clock.pendingTimers()).toBe(0)
    })
  }

  test('it lands after the line was closed: deleted at once, and no phrase is sent', async () => {
    const rig = rigWith()
    await iconsGone(rig)
    let land = (): void => {}
    rig.api.stickerGate = new Promise<void>((resolve) => { land = resolve })
    await asked(rig)
    await answered(rig)
    land()
    await rig.clock.advance(10_000)
    expect(rig.api.methods()).toEqual(['sendSticker', 'deleteMessage'])
    expect(rig.api.visible()).toEqual([])
    expect(existsSync(rig.stateFile)).toBe(false)
    expect(rig.clock.pendingTimers()).toBe(0)
  })

  test('it lands after the line was closed and a new one opened: the old sticker goes', async () => {
    const rig = rigWith()
    await iconsGone(rig)
    let land = (): void => {}
    rig.api.stickerGate = new Promise<void>((resolve) => { land = resolve })
    await asked(rig)
    await answered(rig)
    await asked(rig)
    expect(rig.api.visible()).toEqual(['Думаю'])
    land()
    await rig.clock.advance(10_000)
    expect(rig.api.visible()).toEqual(['Думаю'])
    // The upload was in flight, so no second one was started.
    expect(stickers(rig)).toHaveLength(1)
  })

  test('after a restart the next process deletes both, also with the feature off', async () => {
    const before = rigWith()
    await iconsGone(before)
    await asked(before)
    const ids = onDisk(before).map((r) => r.message_id)
    expect(ids).toHaveLength(2)

    const after = makePhraseRig({ stateFile: before.stateFile, config: phraseConfig(null) })
    after.phrase.recover(1)
    await after.clock.advance(1000)
    expect(after.api.calls.map((c) => (c.method === 'deleteMessage' ? c.messageId : c.method))).toEqual(ids)
    expect(existsSync(before.stateFile)).toBe(false)
  })
})

describe('a sticker that fails', () => {
  test('the upload is refused: the phrase goes at once, and no sticker until the next start', async () => {
    const { log, lines } = warnings()
    const rig = rigWith(TGS, { log })
    await iconsGone(rig)
    rig.api.fail.sendSticker = [refusal(400, 'Bad Request: wrong file type')]
    const start = rig.clock.t
    await asked(rig)
    expect(rig.api.visible()).toEqual(['Думаю'])
    expect(rig.api.calls.at(-1)!.at).toBe(start)
    await answered(rig)
    await rig.clock.advance(10_000)
    await asked(rig)
    expect(stickers(rig)).toHaveLength(1)
    expect(rig.api.visible()).toEqual(['Думаю'])
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('sticker')
    expect(lines[0]).toContain('wrong file type')
    expect(lines[0]).not.toContain(dir)
  })

  test('a network failure is logged without the path and is not repeated', async () => {
    const { log, lines } = warnings()
    const rig = rigWith(TGS, { log })
    await iconsGone(rig)
    rig.api.fail.sendSticker = [Object.assign(new Error(`read ${TGS}`), { code: 'ECONNRESET' })]
    await asked(rig)
    await rig.clock.advance(60_000)
    expect(stickers(rig)).toHaveLength(1)
    expect(rig.api.visible()).toEqual(['Думаю'])
    expect(lines.join()).toContain('ECONNRESET')
    expect(lines.join()).not.toContain(dir)
  })

  test('a send that hangs holds the phrase for 3 seconds at most, and is removed if it lands later', async () => {
    const rig = rigWith()
    await iconsGone(rig)
    let land = (): void => {}
    rig.api.stickerGate = new Promise<void>((resolve) => { land = resolve })
    await asked(rig)
    await rig.clock.advance(2999)
    expect(rig.api.visible()).toEqual([])
    await rig.clock.advance(1)
    expect(rig.api.visible()).toEqual(['Думаю'])
    land() // it would now stand under the phrase
    await rig.clock.advance(0)
    expect(rig.api.visible()).toEqual(['Думаю'])
    expect(rig.api.methods()).toEqual(['sendSticker', 'sendMessage', 'deleteMessage'])
  })

  test('an answer without a sticker in it: the message is removed, no sticker until the next start', async () => {
    const rig = rigWith()
    await iconsGone(rig)
    rig.api.fileId = undefined
    await asked(rig)
    expect(rig.api.visible()).toEqual(['Думаю'])
    await answered(rig)
    await rig.clock.advance(10_000)
    await asked(rig)
    expect(stickers(rig)).toHaveLength(1)
  })

  test('429: nothing for retry_after, then the phrase; the next line tries the sticker again', async () => {
    const rig = rigWith()
    await iconsGone(rig)
    rig.api.fail.sendSticker = [flood(20)]
    await asked(rig)
    await rig.clock.advance(19_999)
    expect(rig.api.methods()).toEqual(['sendSticker'])
    await rig.clock.advance(1)
    expect(rig.api.methods()).toEqual(['sendSticker', 'sendMessage'])
    expect(rig.api.visible()).toEqual(['Думаю'])
    await answered(rig)
    await rig.clock.advance(10_000)
    await asked(rig)
    expect(rig.api.visible()).toEqual([STICKER, 'Думаю'])
  })

  for (const [name, mark] of [['a reply is on its way', 'progress_busy'], ['the flood gate is closed', 'flood_gate']] as const) {
    test(`refused locally because ${name}: this line opens without it, the next one has it`, async () => {
      const rig = rigWith()
      await iconsGone(rig)
      rig.api.fail.sendSticker = [Object.assign(flood(1), { [mark]: true })]
      await asked(rig)
      await rig.clock.advance(5000)
      expect(stickers(rig)).toHaveLength(1)
      expect(rig.api.visible()).toEqual(['Думаю'])
      await answered(rig)
      await rig.clock.advance(10_000)
      await asked(rig)
      expect(rig.api.visible()).toEqual([STICKER, 'Думаю'])
    })
  }
})

describe('the phrase does not come, or is gone: the sticker does not stay alone', () => {
  const failures: ReadonlyArray<[string, () => Error]> = [
    ['the answer to the send is lost', () => Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })],
    ['Telegram refuses the send', () => refusal(403, 'Forbidden: bot was blocked by the user')],
    ['the send never left', () => Object.assign(new Error('connect'), { code: 'ECONNREFUSED' })],
  ]
  for (const [name, failure] of failures) {
    test(`${name}: the sticker is deleted at once, and once`, async () => {
      const rig = rigWith()
      await iconsGone(rig)
      rig.api.fail.sendMessage = [failure()]
      await asked(rig)
      expect(rig.api.methods()).toEqual(['sendSticker', 'sendMessage', 'deleteMessage'])
      expect(rig.api.visible()).toEqual([])
      expect(existsSync(rig.stateFile)).toBe(false)
      await rig.clock.advance(120_000)
      await answered(rig)
      expect(rig.api.visible()).toEqual([])
      expect(rig.api.methods().filter((m) => m === 'deleteMessage').length).toBe(rig.api.methods().filter((m) => m === 'sendMessage').length)
      expect(stickers(rig)).toHaveLength(1)
    })
  }

  test('the owner deleted the phrase: the edit finds it gone, the sticker goes at once', async () => {
    const rig = rigWith()
    await iconsGone(rig)
    await asked(rig)
    rig.api.screen.delete([...rig.api.screen.keys()].at(-1)!)
    rig.api.fail.editMessageText = [messageGone()]
    rig.phrase.handleEvent(OWNER, toolStart('Bash'))
    await rig.clock.advance(5000)
    expect(rig.api.methods()).toEqual(['sendSticker', 'sendMessage', 'editMessageText', 'deleteMessage'])
    expect(rig.api.visible()).toEqual([])
    expect(existsSync(rig.stateFile)).toBe(false)
  })

  test('an edit that only failed leaves both on screen', async () => {
    const rig = rigWith()
    await iconsGone(rig)
    await asked(rig)
    rig.api.fail.editMessageText = [refusal(502, 'Bad Gateway')]
    rig.phrase.handleEvent(OWNER, toolStart('Bash'))
    await rig.clock.advance(60_000)
    expect(rig.api.visible()).toEqual([STICKER, 'Выполняю команду'])
  })

  test('429 to the phrase only postpones it: it arrives under the sticker', async () => {
    const rig = rigWith()
    await iconsGone(rig)
    rig.api.fail.sendMessage = [flood(20)]
    await asked(rig)
    expect(rig.api.visible()).toEqual([STICKER])
    await rig.clock.advance(20_000)
    expect(rig.api.visible()).toEqual([STICKER, 'Думаю'])
  })
})

describe('many questions at once', () => {
  test('ten lines in one instant send one sticker; a later one has it again', async () => {
    const rig = rigWith()
    await iconsGone(rig)
    for (let i = 0; i < 10; i++) {
      await asked(rig)
      await answered(rig)
    }
    expect(stickers(rig)).toHaveLength(1)
    expect(rig.api.methods().filter((m) => m === 'sendMessage')).toHaveLength(10)
    await rig.clock.advance(1999)
    await asked(rig)
    expect(rig.api.visible()).toEqual(['Думаю'])
    await answered(rig)
    await rig.clock.advance(1)
    await asked(rig)
    expect(rig.api.visible()).toEqual([STICKER, 'Думаю'])
  })
})

describe('the file', () => {
  const folder = join(dir, 'folder.tgs')
  mkdirSync(folder, { recursive: true })
  const link = (name: string, to: string): string => {
    symlinkSync(to, join(dir, name))
    return join(dir, name)
  }
  const pipe = (name: string): string => {
    Bun.spawnSync(['mkfifo', join(dir, name)])
    return join(dir, name)
  }

  const unusable: ReadonlyArray<[string, unknown]> = [
    ['a relative path', 'character.tgs'],
    ['a missing file', join(dir, 'missing.tgs')],
    ['a folder', folder],
    ['a named pipe', pipe('pipe.tgs')],
    ['another type', file('character.png', TGS_BYTES)],
    ['a symbolic link', link('linked.tgs', TGS)],
    ['a .tgs over 64 KB', file('big.tgs', stickerBytes('.tgs', 64 * 1024 + 1))],
    ['a .webp over 512 KB', file('big.webp', stickerBytes('.webp', 512 * 1024 + 1))],
    ['a .webm over 256 KB', file('big.webm', stickerBytes('.webm', 256 * 1024 + 1))],
    ['a .tgs that is not gzip', file('plain.tgs', '{"layers":[],"marker":"SECRET"}')],
    ['a .tgs with no JSON inside', file('text.tgs', gzipSync('SECRET=1'))],
    ['a .tgs with a JSON array inside', file('array.tgs', gzipSync('[{"layers":[]}]'))],
    ['a .tgs without layers', file('other.tgs', gzipSync('{"marker":"SECRET"}'))],
    ['a .tgs whose layers are not an array', file('layers.tgs', gzipSync('{"layers":"SECRET"}'))],
    ['a .tgs that unpacks to 10 MB', file('bomb.tgs', gzipSync(JSON.stringify({ layers: [], pad: 'a'.repeat(10 * 1024 * 1024) })))],
    ['a .webp that is not RIFF/WEBP', file('fake.webp', 'RIFF0000WAVE SECRET')],
    ['a .webm without the EBML header', file('fake.webm', 'SECRET SECRET SECRET')],
    ['an empty file', file('empty.webp', '')],
    ['not a string', 5],
  ]
  for (const [name, path] of unusable) {
    test(`${name}: one warning without the path, the phrase works without a sticker`, async () => {
      const { log, lines } = warnings()
      const rig = rigWith(path, { log })
      expect(lines).toHaveLength(1)
      expect(lines[0]).toContain('sticker')
      expect(lines[0]).not.toContain(dir)
      expect(lines[0]).not.toContain('SECRET')
      await iconsGone(rig)
      await asked(rig)
      expect(rig.api.methods()).toEqual(['sendMessage'])
      expect(rig.api.visible()).toEqual(['Думаю'])
    })
  }

  for (const [ext, size] of [['.tgs', 64 * 1024], ['.webp', 512 * 1024], ['.webm', 256 * 1024]] as const) {
    test(`a ${ext} of ${size} bytes is used`, async () => {
      const bytes = stickerBytes(ext, size)
      const rig = rigWith(file(`exact${ext}`, bytes))
      await iconsGone(rig)
      await asked(rig)
      expect(stickers(rig)).toEqual([{ bytes, filename: `sticker${ext}` }])
    })
  }

  test('read once at start: a file replaced by a link afterwards is not opened again', async () => {
    const path = file('swapped.tgs', TGS_BYTES)
    const rig = rigWith(path)
    rmSync(path)
    symlinkSync(file('private.txt', 'SECRET'), path)
    await iconsGone(rig)
    await asked(rig)
    expect(stickers(rig)).toEqual([UPLOAD])
  })

  test('live phrase off: the file is not looked at', () => {
    const { log, lines } = warnings()
    makePhraseRig({ log, config: phraseConfig({ enabled: false, sticker: 'nowhere' }) })
    expect(lines).toEqual([])
  })
})
