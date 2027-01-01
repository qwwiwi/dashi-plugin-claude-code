// The live phrase in its surroundings: over the real chain of Telegram
// wrappers, and next to the other progress surfaces.

import { describe, expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { InputFile, type Bot } from 'grammy'

import { createTelegramApi, type TelegramApi } from '../../src/channel/tools.js'
import type { AppConfig } from '../../src/config.js'
import type { ActivityStatusEvent, TaskMirrorEvent } from '../../src/hooks/claude-events.js'
import { createRateLimitedTelegramApi } from '../../src/safety/rate-limited-telegram-api.js'
import { createReliableTelegramApi } from '../../src/safety/reliable-telegram-api.js'
import { createSafeTelegramApi } from '../../src/safety/safe-telegram-api.js'
import { LivePhrase } from '../../src/status/live-phrase.js'
import { LiveProgress, startMirrorUnlessLive } from '../../src/status/live-progress.js'
import { ProgressReporter } from '../../src/status/progress-reporter.js'
import { StatusManager } from '../../src/status/status-manager.js'
import { TaskMirror } from '../../src/status/task-mirror.js'
import { FakeClock, OWNER, bash, silentLog, toolEnd, toolStart } from './helpers/live-rig.js'
import { ICONS, phraseConfig, prompt, refusal, stickerBytes, stop } from './helpers/phrase-rig.js'

interface Wire {
  method: string
  text: string
  at: number
  other: Record<string, unknown>
}

// A fake grammY bot at the very bottom; everything above it is the real code.
class FakeBot {
  wire: Wire[] = []
  premium = true
  fail: Error[] = []
  /** A text whose send never comes back. */
  hang = ''
  private nextId = 100
  /** What sendSticker was given: an upload or a file_id. */
  stickers: unknown[] = []

  constructor(private readonly clock: FakeClock) {}

  private record(method: string, text: string, other: Record<string, unknown> = {}): void {
    this.wire.push({ method, text, other, at: this.clock.t })
    const err = this.fail.shift()
    if (err !== undefined) throw err
  }

  private message(text: string, other: Record<string, unknown>): Record<string, unknown> {
    return { message_id: this.nextId++, text, ...(this.premium && other.entities !== undefined ? { entities: other.entities } : {}) }
  }

  readonly bot = {
    api: {
      sendMessage: async (_chat: string, text: string, other: Record<string, unknown>) => {
        this.record('sendMessage', text, other)
        if (text === this.hang) await new Promise(() => {})
        return this.message(text, other)
      },
      sendSticker: async (_chat: string, sticker: unknown, other: Record<string, unknown>) => {
        this.stickers.push(sticker)
        this.record('sendSticker', '', other)
        return { message_id: this.nextId++, sticker: { file_id: 'from-telegram' } }
      },
      editMessageText: async (_chat: string, _id: number, text: string, other: Record<string, unknown>) => {
        this.record('editMessageText', text, other)
        return this.message(text, other)
      },
      deleteMessage: async () => {
        this.record('deleteMessage', '')
        return true
      },
    },
  } as unknown as Bot

  stack(): TelegramApi {
    const clock = this.clock
    const sleep = (ms: number): Promise<void> =>
      ms <= 0 ? Promise.resolve() : new Promise<void>((resolve) => clock.setTimer(resolve, ms))
    const limited = createRateLimitedTelegramApi(createTelegramApi(this.bot, 'unused'), silentLog, { now: clock.now, sleep, jitterMaxMs: 0 })
    return createReliableTelegramApi(createSafeTelegramApi(limited, silentLog, []), silentLog, { now: clock.now, sleep })
  }
}

function timing(clock: FakeClock): { now: () => number; setTimer: FakeClock['setTimer']; clearTimer: FakeClock['clearTimer'] } {
  return { now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer }
}

function makePhrase(clock: FakeClock, api: TelegramApi, config: AppConfig): LivePhrase {
  return new LivePhrase({ telegramApi: api, config, log: silentLog, policy: null, ...timing(clock) })
}

describe('over the real wrappers', () => {
  test('the icon reaches the Bot API as an entity, and a kept one stays', async () => {
    const clock = new FakeClock()
    const fake = new FakeBot(clock)
    const phrase = makePhrase(clock, fake.stack(), phraseConfig({ enabled: true, states: ICONS }))
    phrase.onQuestion(OWNER)
    await clock.advance(5000)
    expect(fake.wire).toHaveLength(1)
    expect(fake.wire[0]).toMatchObject({
      method: 'sendMessage',
      text: '🤔 Думаю',
      other: {
        disable_notification: true,
        entities: [{ type: 'custom_emoji', offset: 0, length: 2, custom_emoji_id: ICONS.thinking.custom_emoji_id }],
      },
    })
    expect(fake.wire[0]!.other.parse_mode).toBeUndefined()
  })

  test('an icon Telegram drops from the returned message is noticed, the text is corrected', async () => {
    const clock = new FakeClock()
    const fake = new FakeBot(clock)
    fake.premium = false
    const phrase = makePhrase(clock, fake.stack(), phraseConfig({ enabled: true, states: ICONS }))
    phrase.onQuestion(OWNER)
    await clock.advance(5000)
    expect(fake.wire.map((w) => w.text)).toEqual(['🤔 Думаю', 'Думаю'])
    expect(fake.wire[1]!.other.entities).toBeUndefined()
  })

  test('a refused icon neither delays nor loses an answer sent at the same moment', async () => {
    const clock = new FakeClock()
    const fake = new FakeBot(clock)
    const api = fake.stack()
    fake.fail = [refusal(400, 'Bad Request: DOCUMENT_INVALID')]
    const phrase = makePhrase(clock, api, phraseConfig({ enabled: true, states: ICONS }))
    const start = clock.t
    phrase.onQuestion(OWNER)
    const answer = api.sendMessage(OWNER, 'answer', {})
    phrase.answer(OWNER)()
    await clock.advance(10_000)
    await answer
    expect(fake.wire.filter((w) => w.text === 'answer').map((w) => w.at - start)).toEqual([0])
  })

  // The reply takes the budget of the chat; the delete right after it must not
  // wait until that budget is full again.
  test('the line goes in the same moment as a long answer, and the answer has the same timing as without it', async () => {
    const run = async (enabled: boolean): Promise<Wire[]> => {
      const clock = new FakeClock()
      const start = clock.t
      const fake = new FakeBot(clock)
      const api = fake.stack()
      const phrase = makePhrase(clock, api, phraseConfig({ enabled }))
      phrase.onQuestion(OWNER)
      phrase.handleEvent(OWNER, prompt('turn-1'))
      for (let i = 0; i < 10; i++) {
        phrase.handleEvent(OWNER, toolStart(i % 2 === 0 ? 'Bash' : 'Read'))
        await clock.advance(2000)
      }
      const parts = Array.from({ length: 6 }, (_, i) => api.sendMessage(OWNER, `answer ${i}`, {}))
      void Promise.all(parts).then(() => phrase.answer(OWNER)())
      await clock.advance(30_000)
      return fake.wire.map((w) => ({ ...w, at: w.at - start }))
    }
    const off = await run(false)
    const on = await run(true)
    const answers = (wire: Wire[]): number[] => wire.filter((w) => w.text.startsWith('answer')).map((w) => w.at)
    expect(answers(off)).toHaveLength(6)
    expect(answers(on)).toEqual(answers(off))
    const removed = on.at(-1)!
    expect(removed.method).toBe('deleteMessage')
    expect(removed.at).toBe(answers(on).at(-1)!)
  })
})

describe('the sticker over the real wrappers', () => {
  const sticker = join(mkdtempSync(join(tmpdir(), 'live-phrase-stack-')), 'character.tgs')
  const content = stickerBytes('.tgs')
  writeFileSync(sticker, content)
  const config = phraseConfig({ enabled: true, states: ICONS, sticker })

  test('uploaded as a file, silent, then sent by the file_id Telegram gave', async () => {
    const clock = new FakeClock()
    const fake = new FakeBot(clock)
    fake.premium = false
    const phrase = makePhrase(clock, fake.stack(), config)
    for (let i = 0; i < 3; i++) {
      phrase.onQuestion(OWNER)
      await clock.advance(10_000)
      phrase.answer(OWNER)()
      await clock.advance(10_000)
    }
    expect(fake.stickers).toHaveLength(2)
    expect(fake.stickers[0]).toBeInstanceOf(InputFile)
    const upload = fake.stickers[0] as InputFile
    expect(upload.filename).toBe('sticker.tgs')
    expect((await upload.toRaw()) as Uint8Array).toEqual(content)
    expect(fake.stickers[1]).toBe('from-telegram')
    expect(fake.wire.find((w) => w.method === 'sendSticker')?.other).toEqual({ disable_notification: true })
    expect(fake.wire.slice(-4).map((w) => w.method)).toEqual(['sendSticker', 'sendMessage', 'deleteMessage', 'deleteMessage'])
  })

  // Shows that icons are stripped, and leaves the chat quiet.
  async function stripped(clock: FakeClock, fake: FakeBot, phrase: LivePhrase): Promise<void> {
    fake.premium = false
    phrase.onQuestion(OWNER)
    await clock.advance(10_000)
    phrase.answer(OWNER)()
    await clock.advance(10_000)
    fake.wire = []
  }

  test('ten questions in one instant: one sticker, and a reply at that instant goes at once', async () => {
    const clock = new FakeClock()
    const fake = new FakeBot(clock)
    const api = fake.stack()
    const phrase = makePhrase(clock, api, config)
    await stripped(clock, fake, phrase)
    const start = clock.t
    for (let i = 0; i < 10; i++) {
      phrase.onQuestion(OWNER)
      await clock.advance(0)
      phrase.answer(OWNER)()
      await clock.advance(0)
    }
    const reply = api.sendMessage(OWNER, 'answer', {})
    await clock.advance(0)
    await reply
    expect(fake.stickers).toHaveLength(1)
    expect(fake.wire.filter((w) => w.text === 'Думаю')).toHaveLength(10)
    expect(fake.wire.at(-1)).toMatchObject({ text: 'answer', at: start })
  })

  test('a reply on its way: the line opens without a sticker, and gets none later', async () => {
    const clock = new FakeClock()
    const fake = new FakeBot(clock)
    const api = fake.stack()
    const phrase = makePhrase(clock, api, config)
    await stripped(clock, fake, phrase)
    const reply = api.sendMessage(OWNER, 'earlier answer', {})
    phrase.onQuestion(OWNER)
    await reply
    await clock.advance(30_000)
    expect(fake.stickers).toHaveLength(0)
    expect(fake.wire.map((w) => w.text)).toEqual(['earlier answer', 'Думаю'])
  })

  test('its 429 closes the send gate for the line and does not delay a reply', async () => {
    const clock = new FakeClock()
    const fake = new FakeBot(clock)
    fake.premium = false
    const api = fake.stack()
    const phrase = makePhrase(clock, api, config)
    phrase.onQuestion(OWNER)
    await clock.advance(10_000)
    phrase.answer(OWNER)()
    await clock.advance(10_000)
    fake.wire = []
    fake.fail = [Object.assign(refusal(429, 'Too Many Requests'), { parameters: { retry_after: 20 } })]
    const start = clock.t
    phrase.onQuestion(OWNER)
    await clock.advance(100)
    const reply = api.sendMessage(OWNER, 'answer', {})
    await clock.advance(100)
    await reply
    expect(fake.wire.map((w) => [w.method + w.text, w.at - start])).toEqual([['sendSticker', 0], ['sendMessageanswer', 100]])
    await clock.advance(19_800)
    expect(fake.wire.at(-1)).toMatchObject({ method: 'sendMessage', text: 'Думаю' })
    expect(fake.wire.at(-1)!.at - start).toBe(20_000)
  })
})

describe('nothing under the line repeats its calls', () => {
  const offline = (): Error => Object.assign(new Error('connect'), { code: 'ECONNREFUSED' })

  test('the first send never left, the answer came: no send after it', async () => {
    const clock = new FakeClock()
    const fake = new FakeBot(clock)
    fake.fail = [offline()]
    const phrase = makePhrase(clock, fake.stack(), phraseConfig())
    phrase.onQuestion(OWNER)
    await clock.advance(100)
    phrase.answer(OWNER)()
    await clock.advance(60_000)
    expect(fake.wire.map((w) => w.method)).toEqual(['sendMessage'])
  })

  test('an edit that failed is not repeated after the line has gone', async () => {
    const clock = new FakeClock()
    const fake = new FakeBot(clock)
    const phrase = makePhrase(clock, fake.stack(), phraseConfig())
    phrase.onQuestion(OWNER)
    await clock.advance(2000)
    fake.fail = [refusal(502, 'Bad Gateway')]
    phrase.handleEvent(OWNER, toolStart('Bash'))
    await clock.advance(100)
    phrase.answer(OWNER)()
    await clock.advance(60_000)
    expect(fake.wire.map((w) => w.method)).toEqual(['sendMessage', 'editMessageText', 'deleteMessage'])
  })
})

test('the line goes with the first part of an answer while the second one hangs', async () => {
  const clock = new FakeClock()
  const fake = new FakeBot(clock)
  const api = fake.stack()
  fake.hang = 'part 2'
  const phrase = makePhrase(clock, api, phraseConfig())
  phrase.onQuestion(OWNER)
  await clock.advance(5000)
  const answered = phrase.answer(OWNER)
  await api.sendMessage(OWNER, 'part 1', {})
  void api.sendMessage(OWNER, 'part 2', {})
  answered()
  await clock.advance(0)
  expect(fake.wire.slice(0, 3).map((w) => w.method + w.text)).toEqual(['sendMessageДумаю', 'sendMessagepart 1', 'deleteMessage'])
})

// ───── the other surfaces ─────

const TODO: TaskMirrorEvent = {
  kind: 'todo_write',
  sessionId: 's1',
  todos: [{ content: 'Собрать отчёт', status: 'in_progress', activeForm: 'Собираю отчёт' }],
} as unknown as TaskMirrorEvent

const RECONCILED = [{ content: 'Проверить отчёт', status: 'pending', activeForm: 'Проверяю отчёт' }] as const

// Every progress surface switched on, wired as in server.ts, and one turn of
// work. `phrase` = the live_phrase section; `wired` = false leaves the live
// phrase out altogether (the plugin as it was before).
async function turn(phrase: Record<string, unknown> | null, wired = true, live = true): Promise<string[]> {
  const clock = new FakeClock()
  const fake = new FakeBot(clock)
  const api = fake.stack()
  const config = phraseConfig(phrase, {
    status: { enabled: true },
    progress: { enabled: true },
    task_mirror: { enabled: true },
    ...(live ? { live_progress: { enabled: true, with_mirror: true } } : {}),
  })
  const common = { telegramApi: api, config, log: silentLog, ...timing(clock) }
  const line = wired ? makePhrase(clock, api, config) : undefined
  const muted = line !== undefined ? { muted: (chatId: string): boolean => line.owns(chatId) } : {}
  const status = new StatusManager({ telegramApi: api, config, log: silentLog, policy: null, ...muted })
  const liveMessage = new LiveProgress({ ...common, policy: null, ...muted })
  const progress = new ProgressReporter({ ...common, ...muted, live: liveMessage })
  const tasks = new TaskMirror({ ...common, ...muted, stateDir: mkdtempSync(join(tmpdir(), 'live-phrase-tasks-')) })
  const event = async (e: ActivityStatusEvent): Promise<void> => {
    line?.handleEvent(OWNER, e)
    // As on the hook route: the live message has step feeders of its own.
    if (live && (e.kind === 'tool_start' || e.kind === 'tool_end')) {
      liveMessage.handleEvent(OWNER, e)
    } else {
      await status.recordActivityByChatId(OWNER, e)
      await progress.recordEvent(OWNER, e)
    }
    await clock.advance(7000)
  }
  line?.onQuestion(OWNER)
  liveMessage.onOwnerMessage(OWNER)
  await status.start(OWNER, undefined)
  await event(prompt('turn-1'))
  await event(bash('Собрать отчёт', 'a'))
  await tasks.recordEvent(OWNER, TODO)
  await clock.advance(7000)
  await tasks.applyReconciledView(OWNER, { sessionId: 's1', todos: RECONCILED, freshness: { kind: 'fresh', reconciledAgeMs: 0 } })
  await clock.advance(7000)
  await event(toolEnd('Bash', 'a'))
  line?.answer(OWNER)()
  await event(stop('turn-1'))
  await clock.advance(30_000)
  await status.cancel(OWNER, 'end of the test')
  return fake.wire.map((w) => `${w.method} ${w.text}`)
}

describe('next to the other progress surfaces', () => {
  for (const live of [true, false]) {
    test(`off by default: exactly the calls of a plugin without it (live_progress ${live ? 'on' : 'off'})`, async () => {
      const before = await turn(null, false, live)
      expect(before.length).toBeGreaterThan(3)
      expect(await turn(null, true, live)).toEqual(before)
      expect(await turn({ enabled: false }, true, live)).toEqual(before)
    })

    test(`on: the phrase is the only message about the work (live_progress ${live ? 'on' : 'off'})`, async () => {
      expect(await turn({ enabled: true }, true, live)).toEqual([
        'sendMessage Думаю',
        'editMessageText Выполняю команду',
        'editMessageText Думаю',
        'deleteMessage ',
      ])
    })
  }

  test('on: the terminal mirror is not started at boot, off: it is', async () => {
    for (const [on, starts] of [[true, 0], [false, 1]] as const) {
      const config = phraseConfig({ enabled: true }, { live_progress: { enabled: true, with_mirror: true } })
      const clock = new FakeClock()
      const live = new LiveProgress({
        telegramApi: new FakeBot(clock).stack(), config, log: silentLog, policy: null, muted: () => on, ...timing(clock),
      })
      let started = 0
      await startMirrorUnlessLive({ start: async () => { started++ } }, live, OWNER, silentLog)
      expect(started).toBe(starts)
    }
  })
})
