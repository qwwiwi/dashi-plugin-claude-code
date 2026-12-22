// The «Другое» force_reply prompt must not outlive its question (row 252):
// the client keeps the reply panel above the input field until the prompt
// message is deleted.

import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import {
  createAskUserQuestionRelay,
  type SubmitInput,
} from '../../src/channel/ask-user-question.js'
import type { TelegramApi } from '../../src/channel/tools.js'
import type { AppConfig } from '../../src/config.js'
import type { Logger } from '../../src/log.js'
import { createAskUserQuestionUi } from '../../src/telegram/ask-user-question.js'

const CHAT = '164795011'
const OWNER = 164795011

const tick = (ms = 2): Promise<void> => new Promise(r => setTimeout(r, ms))

interface Harness {
  ui: ReturnType<typeof createAskUserQuestionUi>
  relay: ReturnType<typeof createAskUserQuestionRelay>
  deleted: number[]
  warnings: string[]
  prompts: () => number[]
  ask: (questions?: SubmitInput['questions'], timeoutMs?: number) => Promise<string>
  tapOther: (requestId: string, questionIndex?: number) => Promise<void>
  tap: (data: string) => Promise<void>
  reply: (promptId: number, text?: string) => Promise<boolean>
}

interface HarnessOptions {
  deleteMessage?: (messageId: number) => Promise<void>
  // Runs while the «Другое» prompt is being sent.
  duringPromptSend?: () => void
  // The «Другое» prompt send does not resolve before this does.
  holdPromptSend?: Promise<void>
  // State root for the on-disk record of open prompts.
  root?: string
  now?: () => number
}

function mk(options: HarnessOptions = {}): Harness {
  const deleted: number[] = []
  const warnings: string[] = []
  const promptIds: number[] = []
  let nextId = 1000
  let toolUse = 0
  const log: Logger = {
    debug: () => {},
    info: () => {},
    warn: msg => warnings.push(msg),
    error: () => {},
  }
  const api = {
    sendMessage: async (_chatId: string, text: string) => {
      const message_id = ++nextId
      if (text.includes('Введи ответ текстом')) {
        promptIds.push(message_id)
        options.duringPromptSend?.()
        await options.holdPromptSend
      }
      return { message_id }
    },
    editMessageText: async () => {},
    deleteMessage: async (_chatId: string, messageId: number) => {
      deleted.push(messageId)
      await options.deleteMessage?.(messageId)
    },
  } as unknown as TelegramApi
  const config = {
    allowed_user_ids: [OWNER],
    permission_relay: { enabled: true, allowed_user_ids: [OWNER] },
    ask_user_question: { enabled: true, timeout_ms: 300_000, max_preview_chars: 1000 },
  } as unknown as AppConfig
  // Wired exactly as server.ts does.
  const relay = createAskUserQuestionRelay({
    log,
    onSettle: event => { void ui.handleSettle(event) },
    onAdvance: () => { ui.releaseStalePrompts() },
  })
  const ui = createAskUserQuestionUi({
    config,
    log,
    telegramApi: api,
    relay,
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.root !== undefined ? { promptStatePaths: { root: options.root } } : {}),
  })
  const tap = async (data: string): Promise<void> => {
    await ui.handleAskCallback({
      callbackQuery: { data },
      from: { id: OWNER },
      chatId: CHAT,
      answerCallbackQuery: async () => {},
    })
  }
  return {
    ui,
    relay,
    deleted,
    warnings,
    prompts: () => promptIds,
    ask: async (questions = [{ question: 'Q1', options: [{ label: 'A' }] }], timeoutMs) => {
      const { requestId } = relay.submit({
        toolUseId: `toolu_${++toolUse}`,
        sessionId: 's',
        chatId: CHAT,
        questions,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      })
      await ui.startQuestion(requestId!)
      return requestId!
    },
    tapOther: (requestId, questionIndex = 0) => tap(`ask:other:${requestId}:${questionIndex}`),
    tap,
    reply: (promptId, text = 'my answer') =>
      ui.tryHandleOtherText({ chatId: CHAT, fromUserId: OWNER, text, replyToMessageId: promptId }),
  }
}

const TWO = [
  { question: 'Q1', options: [{ label: 'A' }] },
  { question: 'Q2', options: [{ label: 'B' }] },
]
const MULTI = [{ question: 'Q', multiSelect: true, options: [{ label: 'A' }, { label: 'B' }] }]

describe('«Другое» prompt is deleted when its question ends', () => {
  test('answered by a text reply', async () => {
    const h = mk()
    const id = await h.ask()
    await h.tapOther(id)
    const prompt = h.prompts()[0]!
    expect(await h.reply(prompt)).toBe(true)
    await tick()
    expect(h.deleted).toEqual([prompt])
  })

  test('answered by tapping an option instead; a later reply to the prompt is ordinary', async () => {
    const h = mk()
    const id = await h.ask()
    await h.tapOther(id)
    const prompt = h.prompts()[0]!
    await h.tap(`ask:choose:${id}:0:0`)
    await tick()
    expect(h.deleted).toEqual([prompt])
    expect(await h.reply(prompt)).toBe(false)
  })

  test('multiSelect: a toggle keeps the prompt, «Готово» deletes it', async () => {
    const h = mk()
    const id = await h.ask(MULTI)
    await h.tapOther(id)
    await h.tap(`ask:toggle:${id}:0:0`)
    await tick()
    expect(h.deleted).toEqual([])
    await h.tap(`ask:done:${id}:0`)
    await tick()
    expect(h.deleted).toEqual(h.prompts())
  })

  test('next question of the same request: the old prompt never answers it', async () => {
    const h = mk()
    const id = await h.ask(TWO)
    await h.tapOther(id)
    const prompt = h.prompts()[0]!
    await h.tap(`ask:choose:${id}:0:0`)
    await tick()
    expect(h.deleted).toEqual([prompt])
    expect(await h.reply(prompt)).toBe(false)
    expect(h.relay.getPending(id)?.answers).toEqual({ Q1: 'A' })
  })

  test('advanced through the HTTP answer route (relay only, not the last question)', async () => {
    const h = mk()
    const id = await h.ask(TWO)
    await h.tapOther(id)
    h.relay.answerChoice(id, 0, 0)
    await tick()
    expect(h.deleted).toEqual(h.prompts())
    expect(await h.reply(h.prompts()[0]!)).toBe(false)
  })

  test('timed out', async () => {
    const h = mk()
    const id = await h.ask(undefined, 20)
    await h.tapOther(id)
    await tick(40)
    expect(h.deleted).toEqual(h.prompts())
    expect(await h.reply(h.prompts()[0]!)).toBe(false)
  })

  test('cancelled (expired by the caller)', async () => {
    const h = mk()
    const id = await h.ask()
    await h.tapOther(id)
    h.relay.expire(id, 'cancel')
    await tick()
    expect(h.deleted).toEqual(h.prompts())
    expect(h.ui.awaitingOtherCount()).toBe(0)
  })

  test('replaced by a second «Другое» tap', async () => {
    const h = mk()
    const id = await h.ask()
    await h.tapOther(id)
    await h.tapOther(id)
    await tick()
    const [first, second] = h.prompts()
    expect(h.deleted).toEqual([first!])
    expect(await h.reply(first!)).toBe(false)
    expect(await h.reply(second!)).toBe(true)
  })

  test('replaced by the prompt of another question in the same chat', async () => {
    const h = mk()
    const a = await h.ask()
    const b = await h.ask()
    await h.tapOther(a)
    await h.tapOther(b)
    await tick()
    const first = h.prompts()[0]!
    expect(h.deleted).toEqual([first])
    expect(await h.reply(first)).toBe(false)
    expect(h.relay.getPending(b)?.answers).toEqual({})
  })

  test('closed while the prompt was still being sent', async () => {
    let requestId = ''
    const h = mk({ duringPromptSend: () => h.relay.expire(requestId, 'cancel') })
    requestId = await h.ask()
    await h.tapOther(requestId)
    await tick()
    expect(h.deleted).toEqual(h.prompts())
    expect(h.ui.awaitingOtherCount()).toBe(0)
  })

  test('forgotten past its TTL', async () => {
    let now = 0
    const h = mk({ now: () => now })
    await h.tapOther(await h.ask())
    now = 300_001
    expect(h.ui.awaitingOtherCount()).toBe(0)
    await tick()
    expect(h.deleted).toEqual(h.prompts())
  })

  test('shutdown releases every open prompt and waits for the deletions', async () => {
    let finished = false
    const h = mk({ deleteMessage: async () => { await tick(5); finished = true } })
    await h.tapOther(await h.ask())
    await h.ui.releaseAllPrompts()
    expect(h.deleted).toEqual(h.prompts())
    expect(finished).toBe(true)
  })

  test('a deletion that never returns does not hold up the answer', async () => {
    const h = mk({ deleteMessage: () => new Promise<void>(() => {}) })
    const id = await h.ask()
    await h.tapOther(id)
    expect(await h.reply(h.prompts()[0]!)).toBe(true)
    expect(h.relay.isPending(id)).toBe(false)
  })

  test('a failed deletion is logged and harmless', async () => {
    const h = mk({ deleteMessage: async () => { throw new Error('message to delete not found') } })
    const id = await h.ask()
    await h.tapOther(id)
    expect(await h.reply(h.prompts()[0]!)).toBe(true)
    await tick()
    expect(h.relay.isPending(id)).toBe(false)
    expect(h.warnings).toContain('ask_user_question other prompt delete failed')
  })
})

// Review b897 (B6): shutdown and restart must not leave a prompt behind.
describe('«Другое» prompt across shutdown and restart', () => {
  const roots: string[] = []
  const mkRoot = (): string => {
    const root = mkdtempSync(join(tmpdir(), 'dashi-prompts-'))
    roots.push(root)
    return root
  }
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  })

  test('shutdown waits for a prompt that is still being sent, and deletes it', async () => {
    let release = (): void => {}
    const h = mk({ holdPromptSend: new Promise<void>(r => { release = r }) })
    const id = await h.ask()
    const tapping = h.tapOther(id)
    await tick()
    let done = false
    const closing = h.ui.releaseAllPrompts().then(() => { done = true })
    await tick()
    expect(done).toBe(false)
    release()
    await closing
    await tapping
    expect(h.prompts().length).toBe(1)
    expect(h.deleted).toEqual(h.prompts())
    expect(h.ui.awaitingOtherCount()).toBe(0)
  })

  test('shutdown waits for a deletion already under way', async () => {
    let release = (): void => {}
    const held = new Promise<void>(r => { release = r })
    const h = mk({ deleteMessage: () => held })
    const id = await h.ask()
    await h.tapOther(id)
    await h.reply(h.prompts()[0]!)
    let done = false
    const closing = h.ui.releaseAllPrompts().then(() => { done = true })
    await tick()
    expect(done).toBe(false)
    release()
    await closing
  })

  test('no new prompt is sent once shutdown has begun', async () => {
    const h = mk()
    const id = await h.ask()
    await h.ui.releaseAllPrompts()
    await h.tapOther(id)
    expect(h.prompts()).toEqual([])
  })

  test('a prompt open at a crash is deleted at the next start; a reply to it is ordinary', async () => {
    const root = mkRoot()
    const first = mk({ root })
    await first.tapOther(await first.ask())
    const prompt = first.prompts()[0]!

    const second = mk({ root })
    await second.ui.releaseEarlierPrompts()
    expect(second.deleted).toEqual([prompt])
    expect(await second.reply(prompt)).toBe(false)

    const third = mk({ root })
    await third.ui.releaseEarlierPrompts()
    expect(third.deleted).toEqual([])
  })

  test('a deleted prompt leaves the record', async () => {
    const root = mkRoot()
    const first = mk({ root })
    await first.tapOther(await first.ask())
    await first.reply(first.prompts()[0]!)
    await tick()
    const second = mk({ root })
    await second.ui.releaseEarlierPrompts()
    expect(second.deleted).toEqual([])
  })

  test('a prompt whose deletion failed is retried at the next start', async () => {
    const root = mkRoot()
    const first = mk({ root, deleteMessage: async () => { throw new Error('network') } })
    await first.tapOther(await first.ask())
    await first.ui.releaseAllPrompts()
    const second = mk({ root })
    await second.ui.releaseEarlierPrompts()
    expect(second.deleted).toEqual(first.prompts())
  })

  test('the start cleanup leaves prompts of this run alone', async () => {
    const root = mkRoot()
    const h = mk({ root })
    await h.tapOther(await h.ask())
    await h.ui.releaseEarlierPrompts()
    expect(h.deleted).toEqual([])
    expect(h.ui.awaitingOtherCount()).toBe(1)
  })

  test('a corrupt record is logged and ignored', async () => {
    const root = mkRoot()
    writeFileSync(join(root, 'ask-other-prompts.json'), '{not json')
    const h = mk({ root })
    await h.ui.releaseEarlierPrompts()
    expect(h.deleted).toEqual([])
    expect(h.warnings).toContain('ask_user_question prompt record unreadable')
  })
})
