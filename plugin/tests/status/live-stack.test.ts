// The live message over the real stack of Telegram wrappers (reliable → safe
// → rate-limited), on one fake clock. Review 4bfc, B1: the progress message
// may be late, thin or missing; a reply is never delayed because of it.

import { describe, expect, test } from 'bun:test'

import type { TelegramApi } from '../../src/channel/tools.js'
import { createRateLimitedTelegramApi } from '../../src/safety/rate-limited-telegram-api.js'
import { createReliableTelegramApi } from '../../src/safety/reliable-telegram-api.js'
import { createSafeTelegramApi } from '../../src/safety/safe-telegram-api.js'
import { LiveProgress } from '../../src/status/live-progress.js'
import { FakeClock, OWNER, bash, liveConfig, silentLog, toolEnd } from './helpers/live-rig.js'

interface Wire {
  method: string
  text: string
  at: number
}

function makeStack(clock: FakeClock): { api: TelegramApi; wire: Wire[] } {
  const wire: Wire[] = []
  const unused = (): never => {
    throw new Error('not used in this test')
  }
  const raw: TelegramApi = {
    async sendMessage(_chat, text) {
      wire.push({ method: 'sendMessage', text, at: clock.t })
      return { message_id: 100 + wire.length }
    },
    async editMessageText(_chat, _id, text) {
      wire.push({ method: 'editMessageText', text, at: clock.t })
    },
    async editRichMessage(_chat, _id, text) {
      wire.push({ method: 'editRichMessage', text, at: clock.t })
      return { ok: true } as const
    },
    async deleteMessage() {
      wire.push({ method: 'deleteMessage', text: '', at: clock.t })
    },
    sendRichMessage: unused,
    sendWidget: unused,
    editWidgetData: unused,
    editPhoto: unused,
    setMessageReaction: unused,
    sendChatAction: unused,
    sendDocument: unused,
    sendPhoto: unused,
    downloadFile: unused,
    answerGuestQuery: unused,
  }
  const sleep = (ms: number): Promise<void> =>
    ms <= 0 ? Promise.resolve() : new Promise<void>((resolve) => clock.setTimer(resolve, ms))
  const limited = createRateLimitedTelegramApi(raw, silentLog, { now: clock.now, sleep, jitterMaxMs: 0 })
  const safe = createSafeTelegramApi(limited, silentLog, [])
  const api = createReliableTelegramApi(safe, silentLog, { now: clock.now, sleep })
  return { api, wire }
}

// The agent works for a while, then answers with a burst of six replies while
// it keeps working. Returns when each reply reached the wire, and the wire.
async function run(liveOn: boolean): Promise<{ replies: number[]; wire: Wire[] }> {
  const clock = new FakeClock()
  const start = clock.t
  const { api, wire } = makeStack(clock)
  const live = new LiveProgress({
    telegramApi: api,
    config: liveConfig({ enabled: liveOn }),
    log: silentLog,
    policy: null,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  })
  let n = 0
  const work = (): void => {
    const id = `toolu_${++n}`
    live.handleEvent(OWNER, bash(n % 2 === 0 ? 'Чётный шаг' : 'Нечётный шаг', id))
    live.handleEvent(OWNER, toolEnd('Bash', id))
  }

  live.onOwnerMessage(OWNER)
  work()
  await clock.advance(8_000)
  work()
  await clock.advance(8_000)
  // The owner writes again: the old message folds and the next step opens a
  // NEW live message (a send, not an edit) right before the replies.
  live.onOwnerMessage(OWNER)
  work()
  await clock.advance(0)

  const sent: Array<Promise<unknown>> = []
  for (let i = 0; i < 6; i++) sent.push(api.sendMessage(OWNER, `reply ${i}`, {}))
  for (let tick = 0; tick < 20; tick++) {
    work()
    await clock.advance(500)
  }
  await Promise.all(sent)
  await clock.advance(30_000)
  return {
    replies: wire.filter((w) => w.text.startsWith('reply')).map((w) => w.at - start),
    wire,
  }
}

describe('the live message over the real wrappers', () => {
  test('a burst of replies reaches Telegram at the same moments with the live message on and off', async () => {
    const off = await run(false)
    const on = await run(true)
    expect(off.replies).toEqual([16_000, 16_000, 16_000, 17_000, 18_000, 19_000])
    expect(on.replies).toEqual(off.replies)
    // The comparison is not empty: with the feature on the message was there.
    expect(off.wire.filter((w) => !w.text.startsWith('reply'))).toEqual([])
    expect(on.wire.some((w) => w.text.includes('работаю'))).toBe(true)
    // The new live message wanted to go out in the second the burst began. It
    // was late instead: sent once the replies were out and the budget was full.
    const start = new FakeClock().t
    expect(
      on.wire.filter((w) => w.method === 'sendMessage' && !w.text.startsWith('reply')).map((w) => w.at - start),
    ).toEqual([0, 22_000])
  })

  test('while replies wait or the chat budget is not full, no live call reaches Telegram; later it catches up', async () => {
    const start = new FakeClock().t
    const { wire } = await run(true)
    const liveCalls = wire.filter((w) => !w.text.startsWith('reply')).map((w) => w.at - start)
    // The burst holds the chat from 16 s to 19 s, and its budget is full again 3 s later.
    expect(liveCalls.filter((at) => at > 16_000 && at < 22_000)).toEqual([])
    expect(liveCalls.some((at) => at >= 22_000)).toBe(true)
  })
})
