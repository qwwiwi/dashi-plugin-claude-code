// Issue #195 — `ask_user_question.yield_to_message`: an ordinary message closes
// the open question and still reaches the agent, exactly once.
//
// The relay, the card UI, the inbound handlers, the webhook route and the hook
// script are the real ones; only Telegram and the MCP transport are fakes.

import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { Context } from 'grammy'

import {
  createAskUserQuestionRelay,
  type AskUserQuestionResult,
  type SubmitInput,
} from '../../src/channel/ask-user-question.js'
import { parsePermissionTextReply, type PermissionRelayHooks } from '../../src/channel/permissions.js'
import type { TelegramApi } from '../../src/channel/tools.js'
import { parseKeyTokens, sendKeys, sendNamedKey, type ParsedKeys, type TmuxKeysTarget } from '../../src/commands/keys.js'
import { getStatePaths, loadConfig, type AppConfig } from '../../src/config.js'
import { createLogger } from '../../src/log.js'
import { loadAutonomyState, activeLeases, openQuestions } from '../../src/autonomy/store.js'
import { ensureStateDirs } from '../../src/state/store.js'
import { AlbumBuffer } from '../../src/telegram/album-buffer.js'
import { createAskUserQuestionUi } from '../../src/telegram/ask-user-question.js'
import { createNewqNonceGuard, handleNewqCallback } from '../../src/telegram/newq-confirm-ui.js'
import {
  handleInboundDocument,
  handleInboundPhoto,
  handleInboundSticker,
  handleInboundText,
  handleInboundVoice,
  type AlbumEntry,
  type HandlerDeps,
} from '../../src/telegram/handlers.js'
import { InboundWatcher } from '../../src/telegram/watcher.js'
import { startWebhookServer, type WebhookServerHandle } from '../../src/webhook/server.js'

const OWNER = 164795011
const SECOND = 555000111
const CHAT = String(OWNER)
const BOT_TOKEN = '123456789:AAH-fake_test_token_with_at_least_thirty_chars'
const HOOK_SCRIPT = join(import.meta.dir, '..', '..', 'scripts', 'ask-user-question-hook.ts')

const log = createLogger('test', {
  stream: { write: () => true } as unknown as NodeJS.WritableStream,
})
const tick = (ms = 2): Promise<void> => new Promise((r) => setTimeout(r, ms))

const ONE = [{ question: 'Q1', options: [{ label: 'A' }, { label: 'B' }] }]
const TWO = [...ONE, { question: 'Q2', options: [{ label: 'C' }] }]
const THREE = [
  ...ONE,
  { question: 'Q2', multiSelect: true, options: [{ label: 'C' }, { label: 'D' }] },
  { question: 'Q3', options: [{ label: 'E' }] },
]

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
})

interface Options {
  /** `undefined` leaves the key out of the config. */
  yieldTo?: boolean | undefined
  /** Who may answer; the first one owns the chat of the card. */
  answerers?: number[]
  downloadFile?: () => Promise<{ path: string }>
  /** The card send does not resolve before this does. */
  holdCard?: Promise<void>
  permissionPending?: Set<string>
  gateCardOpen?: boolean
  busy?: boolean
  album?: boolean
}

function mk(options: Options = { yieldTo: true }) {
  const root = mkdtempSync(join(tmpdir(), 'dashi-ask-yield-'))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const env = {
    TELEGRAM_BOT_TOKEN: BOT_TOKEN,
    TELEGRAM_ALLOWED_USER_IDS: `${OWNER},${SECOND}`,
    TELEGRAM_STATE_DIR: root,
  }
  const base = loadConfig(env)
  const statePaths = getStatePaths(base, env)
  ensureStateDirs(statePaths)
  const config = {
    ...base,
    status: { ...base.status, enabled: false },
    webhook: { ...base.webhook, enabled: true, host: '127.0.0.1', port: 0 },
    ask_user_question: {
      enabled: true,
      timeout_ms: 60_000,
      max_preview_chars: 1000,
      allowed_user_ids: options.answerers ?? [OWNER],
      ...(options.yieldTo !== undefined ? { yield_to_message: options.yieldTo } : {}),
    },
  } as AppConfig

  let nextId = 1000
  const sent: Array<{ id: number; text: string }> = []
  const edits: Array<{ id: number; text: string; buttons: number }> = []
  const telegramApi = {
    sendMessage: async (_chat: string, text: string) => {
      const message_id = ++nextId
      if (text.includes('Вопрос ')) await options.holdCard
      sent.push({ id: message_id, text })
      return { message_id }
    },
    editMessageText: async (
      _chat: string, id: number, text: string,
      opts: { reply_markup?: { inline_keyboard: unknown[] } },
    ) => {
      edits.push({ id, text, buttons: opts.reply_markup?.inline_keyboard.length ?? 0 })
    },
    deleteMessage: async () => {},
    setMessageReaction: async () => {},
    downloadFile: options.downloadFile ?? (async () => ({ path: '/nonexistent' })),
  } as unknown as TelegramApi

  // Wired exactly as server.ts does.
  const relay = createAskUserQuestionRelay({
    log,
    onSettle: (event) => { void ui.handleSettle(event) },
    onAdvance: () => { ui.releaseStalePrompts() },
  })
  const ui = createAskUserQuestionUi({ config, log, telegramApi, relay, autonomyPaths: { root } })

  const forwarded: string[] = []
  const openAtForward: number[] = []
  const verdicts: string[] = []
  const permissionPending = options.permissionPending ?? new Set<string>()
  const permissionHooks: PermissionRelayHooks = {
    isPending: (id) => permissionPending.has(id),
    consumePending: (id) => {
      permissionPending.delete(id)
      return { toolName: 'Bash', description: 'd', inputPreview: '{}' }
    },
    emitVerdict: async (d) => { verdicts.push(`${d.behavior}:${d.requestId}`) },
  }
  const deps: HandlerDeps = {
    server: {
      notification: async (msg: { params: { content: string } }) => {
        forwarded.push(msg.params.content)
        openAtForward.push(relay.pendingCount())
      },
    } as unknown as HandlerDeps['server'],
    config,
    statePaths,
    telegramApi,
    log,
    bot: { id: 1, username: 'canarybot' },
    botApi: { api: { getFile: async () => { throw new Error('offline') } } } as unknown as HandlerDeps['botApi'],
    botToken: BOT_TOKEN,
    env: { GROQ_API_KEY: 'test-key' },
    permissionHooks,
    permissionCardOpen: () => permissionPending.size > 0 || options.gateCardOpen === true,
    askUserQuestionUi: ui,
    ...(options.busy === true
      ? {
          watcher: new InboundWatcher({
            telegramApi, config, log,
            progressReporter: { isBusy: () => true, getActiveToolName: () => 'AskUserQuestion' },
          }),
        }
      : {}),
    ...(options.album === true ? { albumBuffer: new AlbumBuffer<AlbumEntry>({ flushMs: 30 }) } : {}),
  }

  let toolUse = 0
  const callbackAnswers: Array<string | undefined> = []
  return {
    root, config, statePaths, relay, ui, deps, sent, edits, forwarded, openAtForward, verdicts, callbackAnswers,
    async ask(questions: SubmitInput['questions'] = ONE, chatId = CHAT) {
      const { requestId, result } = relay.submit({
        toolUseId: `toolu_${++toolUse}`, sessionId: 's', chatId, questions, timeoutMs: 60_000,
      })
      const box: { result?: AskUserQuestionResult } = {}
      void result.then((r) => { box.result = r })
      const started = ui.startQuestion(requestId!)
      if (options.holdCard === undefined) await started
      return { id: requestId!, box, result, started }
    },
    async tap(data: string, from = OWNER) {
      await ui.handleAskCallback({
        callbackQuery: { data },
        from: { id: from },
        chatId: CHAT,
        answerCallbackQuery: async (arg) => { callbackAnswers.push(arg?.text) },
      })
    },
  }
}

function ctx(
  payload: Record<string, unknown>,
  who: { from?: number; chat?: number; type?: string } = {},
): Context {
  const from = { id: who.from ?? OWNER, is_bot: false, first_name: 'x' }
  const chat = { id: who.chat ?? who.from ?? OWNER, type: who.type ?? 'private' }
  return { chat, from, message: { message_id: 42, date: 1700000000, chat, from, ...payload } } as unknown as Context
}
const text = (value: string, extra: Record<string, unknown> = {}): Context => ctx({ text: value, ...extra })
const VOICE = { voice: { file_id: 'v', duration: 3, mime_type: 'audio/ogg', file_size: 100 } }
const FORWARD = {
  forward_origin: { type: 'user', date: 1690000000, sender_user: { id: 9, is_bot: false, first_name: 'O' } },
}

describe('a message closes the open question and goes to the agent once', () => {
  test('text', async () => {
    const h = mk()
    const q = await h.ask()
    await handleInboundText(text('Хэй'), h.deps)
    expect((await q.result).status).toBe('answered_by_message')
    expect(h.forwarded).toHaveLength(1)
    expect(h.forwarded[0]).toContain('Хэй')
    expect(h.openAtForward).toEqual([0])
    await tick()
    expect(h.edits).toHaveLength(1)
    expect(h.edits[0]).toMatchObject({ id: h.sent[0]!.id, buttons: 0 })
    expect(h.edits[0]!.text).toContain('Q1')
    expect(h.edits[0]!.text).toContain('Ответили сообщением')
  })

  test('voice: the question closes before the transcription is finished', async () => {
    let release = (): void => {}
    const held = new Promise<void>((r) => { release = r })
    const h = mk({ yieldTo: true, downloadFile: async () => { await held; throw new Error('gone') } })
    const q = await h.ask()
    const handling = handleInboundVoice(ctx(VOICE), h.deps)
    await tick()
    expect(q.box.result?.status).toBe('answered_by_message')
    expect(h.forwarded).toEqual([])
    release()
    await handling
    expect(h.forwarded).toHaveLength(1)
    expect(h.forwarded[0]).toContain('<media kind="voice"')
  })

  const kinds: Array<[string, (c: Context, d: HandlerDeps) => Promise<void>, Record<string, unknown>]> = [
    ['photo', handleInboundPhoto, { photo: [{ file_id: 'p', file_unique_id: 'u', width: 1, height: 1 }] }],
    ['document', handleInboundDocument, { document: { file_id: 'd', file_name: 'a.txt' } }],
    ['sticker', handleInboundSticker, { sticker: { file_id: 's', emoji: '👍' } }],
    ['forwarded text', handleInboundText, { text: 'чужое', ...FORWARD }],
    ['unknown slash command', handleInboundText, { text: '/deploy now' }],
  ]
  for (const [name, handler, payload] of kinds) {
    test(name, async () => {
      const h = mk()
      const q = await h.ask()
      await handler(ctx(payload), h.deps)
      expect((await q.result).status).toBe('answered_by_message')
      expect(h.forwarded).toHaveLength(1)
    })
  }

  test('album: closes at its first part, comes as one message', async () => {
    const h = mk({ yieldTo: true, album: true })
    const q = await h.ask()
    const part = (id: number): Context =>
      ctx({ message_id: id, media_group_id: 'g', document: { file_id: `d${id}`, file_name: 'a.txt' } })
    await handleInboundDocument(part(50), h.deps)
    expect(q.box.result?.status).toBe('answered_by_message')
    expect(h.forwarded).toEqual([])
    await handleInboundDocument(part(51), h.deps)
    await tick(80)
    expect(h.forwarded).toHaveLength(1)
  })

  for (const openAtFirst of [true, false]) {
    test(`album: a later part leaves a question opened after the first part (one open before: ${openAtFirst})`, async () => {
      const h = mk({ yieldTo: true, album: true })
      const photo = (id: number, group: string): Context => ctx({
        message_id: id, media_group_id: group,
        photo: [{ file_id: `p${id}`, file_unique_id: `u${id}`, width: 1, height: 1 }],
      })
      const before = openAtFirst ? await h.ask() : undefined
      await handleInboundPhoto(photo(50, 'g1'), h.deps)
      if (before) expect(before.box.result?.status).toBe('answered_by_message')
      const next = await h.ask()
      await handleInboundPhoto(photo(51, 'g1'), h.deps)
      await handleInboundDocument(
        ctx({ message_id: 52, media_group_id: 'g1', document: { file_id: 'd', file_name: 'a.txt' } }), h.deps,
      )
      expect(h.relay.isPending(next.id)).toBe(true)
      // Another album is another message.
      await handleInboundPhoto(photo(53, 'g2'), h.deps)
      expect((await next.result).status).toBe('answered_by_message')
      await tick(80)
      expect(h.forwarded).toHaveLength(2)
    })
  }

  test('every open question of the chat closes', async () => {
    const h = mk()
    const a = await h.ask()
    const b = await h.ask()
    await handleInboundText(text('оба'), h.deps)
    expect((await a.result).status).toBe('answered_by_message')
    expect((await b.result).status).toBe('answered_by_message')
    expect(h.forwarded).toHaveLength(1)
  })

  test('a set of questions: what was already chosen comes with the outcome', async () => {
    const h = mk()
    const q = await h.ask(THREE)
    await h.tap(`ask:choose:${q.id}:0:1`)
    await h.tap(`ask:toggle:${q.id}:1:0`)
    await handleInboundText(text('дальше словами'), h.deps)
    expect((await q.result).partial).toEqual({
      answers: { Q1: 'B' },
      unconfirmed: { question: 'Q2', selected: ['C'] },
    })
    expect(h.forwarded).toHaveLength(1)
  })

  test('no «Агент занят» for the message that freed the agent', async () => {
    const h = mk({ yieldTo: true, busy: true })
    await h.ask()
    await handleInboundText(text('Хэй'), h.deps)
    await tick()
    expect(h.sent).toHaveLength(1)
    // Nothing is open now: the auto-reply works as before.
    await handleInboundText(text('ещё'), h.deps)
    await tick()
    expect(h.sent).toHaveLength(2)
  })

  test('a card that was still being sent does not stay alive', async () => {
    let release = (): void => {}
    const h = mk({ yieldTo: true, holdCard: new Promise<void>((r) => { release = r }) })
    const q = await h.ask()
    await handleInboundText(text('Хэй'), h.deps)
    expect((await q.result).status).toBe('answered_by_message')
    release()
    await q.started
    expect(h.edits.at(-1)).toMatchObject({ id: h.sent[0]!.id, buttons: 0 })
    expect(h.edits.at(-1)!.text).toContain('Ответили сообщением')
  })

  test('grants no lease and registers no open question', async () => {
    const h = mk()
    const q = await h.ask([
      { question: '[LEASE: scope="выкатить" ttl=4h] Можно?', options: [{ label: 'Да' }, { label: 'Нет' }] },
    ])
    await handleInboundText(text('Да'), h.deps)
    expect((await q.result).status).toBe('answered_by_message')
    await tick(20)
    const state = loadAutonomyState({ root: h.root }, CHAT)
    expect(activeLeases(state, Date.now())).toEqual([])
    expect(openQuestions(state)).toEqual([])
  })
})

describe('what does not close a question', () => {
  test('a person who may not answer, though the agent hears them', async () => {
    const h = mk()
    const q = await h.ask()
    await handleInboundText(ctx({ text: 'я' }, { from: SECOND }), h.deps)
    expect(h.relay.isPending(q.id)).toBe(true)
    expect(h.forwarded).toHaveLength(1)
    // The same person in the chat of the question.
    expect(h.ui.closeByMessage({ chatId: CHAT, fromUserId: SECOND })).toBe(false)
    expect(h.relay.isPending(q.id)).toBe(true)
  })

  test('an answerer in another chat', async () => {
    const h = mk({ yieldTo: true, answerers: [OWNER, SECOND] })
    const q = await h.ask()
    await handleInboundText(ctx({ text: 'я' }, { from: SECOND }), h.deps)
    expect(h.relay.isPending(q.id)).toBe(true)
    expect(h.forwarded).toHaveLength(1)
  })

  test('a message the plugin does not forward (group without a policy)', async () => {
    const h = mk()
    const q = await h.ask(ONE, '-100')
    await handleInboundText(ctx({ text: 'я' }, { chat: -100, type: 'supergroup' }), h.deps)
    expect(h.relay.isPending(q.id)).toBe(true)
    expect(h.forwarded).toEqual([])
  })

  test('a bot command that leaves the turn alone', async () => {
    const h = mk()
    const q = await h.ask()
    for (const cmd of ['/status', '/help', '/new', '/compact']) await handleInboundText(text(cmd), h.deps)
    expect(h.relay.isPending(q.id)).toBe(true)
    expect(h.forwarded).toEqual([])
  })

  test('/stop: the card is withdrawn, the command works as before', async () => {
    const h = mk()
    const q = await h.ask()
    await handleInboundText(text('/stop'), h.deps)
    expect((await q.result).status).toBe('cancelled')
    expect(h.forwarded).toEqual(['/stop'])
    await tick()
    expect(h.edits.at(-1)).toMatchObject({ buttons: 0 })
    expect(h.edits.at(-1)!.text).toContain('Вопрос снят')
  })
})

describe('/stop and the questions it may withdraw', () => {
  const paneOf = (h: ReturnType<typeof mk>, exitCode: number): HandlerDeps => ({
    ...h.deps,
    tmuxKeys: {
      target: { paneTarget: '%test', onInterrupt: () => h.ui.cancelOpenQuestions('interrupted') },
      exec: async () => ({ exitCode, stderr: exitCode === 0 ? '' : 'no pane' }),
    } as NonNullable<HandlerDeps['tmuxKeys']>,
  })

  test('without a pane: only those of its own chat', async () => {
    const h = mk()
    const own = await h.ask()
    const other = await h.ask(ONE, String(SECOND))
    await handleInboundText(text('/stop'), h.deps)
    expect((await own.result).status).toBe('cancelled')
    expect(h.relay.isPending(other.id)).toBe(true)
  })

  test('the Escape did not reach the pane: the question stays open', async () => {
    const h = mk()
    const q = await h.ask()
    await handleInboundText(text('/stop'), paneOf(h, 1))
    expect(h.sent.at(-1)!.text).toContain('tmux ошибка')
    expect(h.relay.isPending(q.id)).toBe(true)
  })

  test('the Escape reached the pane: the questions of its session are over', async () => {
    const h = mk()
    const q = await h.ask()
    await handleInboundText(text('/stop'), paneOf(h, 0))
    expect((await q.result).status).toBe('cancelled')
  })
})

describe('a confirmed /new', () => {
  // The session was idle, so no Escape was sent.
  const confirm = (h: ReturnType<typeof mk>, ok: boolean): Promise<boolean> => handleNewqCallback(
    {
      callbackQuery: { data: `newq:confirm:${Date.now()}:x` },
      from: { id: OWNER },
      chatId: CHAT,
      answerCallbackQuery: async () => {},
      editMessageText: async () => {},
    },
    {
      allowedUserIds: [OWNER],
      pane: { target: { paneTarget: '%test' } },
      log,
      runCommand: async () => ({ status: ok ? 'done' : 'blocked', html: 'x', toast: '' }),
      nonceGuard: createNewqNonceGuard(),
      // As server.ts wires it.
      onCleared: (chatId) => h.ui.cancelOpenQuestions('/new', chatId),
    },
  )

  test('that cleared the session withdraws the questions of its chat', async () => {
    const h = mk()
    const own = await h.ask()
    const other = await h.ask(ONE, String(SECOND))
    await confirm(h, true)
    await tick()
    expect(own.box.result?.status).toBe('cancelled')
    expect(h.relay.isPending(other.id)).toBe(true)
  })

  test('that did not clear it leaves them open', async () => {
    const h = mk()
    const q = await h.ask()
    await confirm(h, false)
    expect(h.relay.isPending(q.id)).toBe(true)
  })

  test('server.ts wires it', () => {
    const source = readFileSync(join(import.meta.dir, '../../src/server.ts'), 'utf8')
    expect(source).toMatch(/onCleared: \(?chatId\)? => askUserQuestionUi\.cancelOpenQuestions\('\/new', chatId\)/)
  })
})

describe('an interrupt sent into the pane', () => {
  const okExec = async (): Promise<{ exitCode: number; stderr: string }> => ({ exitCode: 0, stderr: '' })
  const badExec = async (): Promise<{ exitCode: number; stderr: string }> => ({ exitCode: 1, stderr: 'no pane' })
  // As server.ts wires the shared target.
  const targetOf = (h: ReturnType<typeof mk>): TmuxKeysTarget => ({
    paneTarget: '%test', onInterrupt: () => h.ui.cancelOpenQuestions('interrupted'),
  })
  const parsed = (keys: string): ParsedKeys => {
    const p = parseKeyTokens(keys)
    if ('error' in p) throw new Error(p.error)
    return p
  }

  test('withdraws the card (/stop, /compact, /new, the keypad share it)', async () => {
    const h = mk()
    const a = await h.ask()
    await sendNamedKey(targetOf(h), 'Escape', okExec)
    expect((await a.result).status).toBe('cancelled')
    const b = await h.ask()
    await sendKeys(targetOf(h), parsed('esc'), okExec)
    expect((await b.result).status).toBe('cancelled')
  })

  test('another key, or an Escape that did not arrive, does not', async () => {
    const h = mk()
    const q = await h.ask()
    await sendNamedKey(targetOf(h), 'Enter', okExec)
    await sendKeys(targetOf(h), parsed('1 enter'), okExec)
    await sendNamedKey(targetOf(h), 'Escape', badExec)
    await sendKeys(targetOf(h), parsed('esc'), badExec)
    expect(h.relay.isPending(q.id)).toBe(true)
  })

  test('the key is off: the card stays as before', async () => {
    const h = mk({ yieldTo: false })
    const q = await h.ask()
    await sendNamedKey(targetOf(h), 'Escape', okExec)
    expect(h.relay.isPending(q.id)).toBe(true)
  })

  test('server.ts puts it on the target every command uses', () => {
    const source = readFileSync(join(import.meta.dir, '../../src/server.ts'), 'utf8')
    expect(source).toMatch(/onInterrupt: \(\) => askUserQuestionUi\.cancelOpenQuestions\(/)
    expect(source).toMatch(/permissionCardOpen: \(\) => pendingPermissions\.size > 0/)
  })
})

describe('a permission card open at the same time', () => {
  test('its verdict leaves the question open and is not forwarded', async () => {
    const h = mk({ yieldTo: true, permissionPending: new Set(['abcde']) })
    const q = await h.ask()
    await handleInboundText(text('yes abcde'), h.deps)
    expect(h.verdicts).toEqual(['allow:abcde'])
    expect(h.relay.isPending(q.id)).toBe(true)
    expect(h.forwarded).toEqual([])
  })

  test('a verdict with a mistyped id is still no answer, but is forwarded as before', async () => {
    const h = mk({ yieldTo: true, gateCardOpen: true })
    expect(parsePermissionTextReply('yes abcdf')).not.toBeNull()
    const q = await h.ask()
    await h.tap(`ask:other:${q.id}:0`)
    await handleInboundText(text('yes abcdf'), h.deps)
    expect(h.relay.isPending(q.id)).toBe(true)
    expect(h.forwarded).toHaveLength(1)
  })

  test('an ordinary message closes the question and not the permission card', async () => {
    const pending = new Set(['abcde'])
    const h = mk({ yieldTo: true, permissionPending: pending })
    const q = await h.ask()
    await handleInboundText(text('да, давай'), h.deps)
    expect((await q.result).status).toBe('answered_by_message')
    expect([...pending]).toEqual(['abcde'])
    expect(h.verdicts).toEqual([])
    expect(h.forwarded).toHaveLength(1)
  })
})

describe('a tap and a message race', () => {
  test('the tap is first: its answer stands, the message is forwarded', async () => {
    const h = mk()
    const q = await h.ask()
    await Promise.all([h.tap(`ask:choose:${q.id}:0:0`), handleInboundText(text('Хэй'), h.deps)])
    const r = await q.result
    expect(r.status).toBe('answered')
    expect(r.updatedInput?.answers).toEqual({ Q1: 'A' })
    expect(h.forwarded).toHaveLength(1)
    await tick()
    expect(h.edits.some((e) => e.text.includes('Ответили сообщением'))).toBe(false)
  })

  test('the message is first: a late tap says «уже закрыт» and changes nothing', async () => {
    const h = mk()
    const q = await h.ask()
    await Promise.all([handleInboundVoice(ctx(VOICE), h.deps), h.tap(`ask:choose:${q.id}:0:0`)])
    expect((await q.result).status).toBe('answered_by_message')
    expect(h.callbackAnswers).toEqual(['Запрос уже закрыт'])
    expect(h.forwarded).toHaveLength(1)
    await tick()
    expect(h.edits).toHaveLength(1)
  })

  test('a tap on the first of two questions, then the message', async () => {
    const h = mk()
    const q = await h.ask(TWO)
    await Promise.all([h.tap(`ask:choose:${q.id}:0:0`), handleInboundText(text('Хэй'), h.deps)])
    expect((await q.result).partial).toEqual({ answers: { Q1: 'A' } })
    // Whether or not the second card was on its way, no card keeps its buttons.
    await tick()
    for (const card of h.sent.filter((m) => m.text.includes('Вопрос '))) {
      expect(h.edits.findLast((e) => e.id === card.id)?.buttons).toBe(0)
    }
    expect(h.forwarded).toHaveLength(1)
  })
})

describe('«Другое»', () => {
  const promptOf = (h: ReturnType<typeof mk>): number =>
    h.sent.find((m) => m.text.includes('Введи ответ текстом'))!.id
  const replyTo = (id: number): Record<string, unknown> => ({
    reply_to_message: { message_id: id, date: 1, from: { id: 1, is_bot: true } },
  })

  for (const yieldTo of [true, false]) {
    test(`a reply to the prompt is the answer and is not forwarded (key ${yieldTo})`, async () => {
      const h = mk({ yieldTo })
      const q = await h.ask()
      await h.tap(`ask:other:${q.id}:0`)
      await handleInboundText(text('своё', replyTo(promptOf(h))), h.deps)
      expect((await q.result).updatedInput?.answers).toEqual({ Q1: 'своё' })
      expect(h.forwarded).toEqual([])
    })
  }

  test('/stop in the reply field stops and is not the answer', async () => {
    const h = mk()
    const q = await h.ask()
    await h.tap(`ask:other:${q.id}:0`)
    await handleInboundText(text('/stop', replyTo(promptOf(h))), h.deps)
    expect((await q.result).status).toBe('cancelled')
    expect(h.forwarded).toEqual(['/stop'])
  })

  test('/new in the reply field shows its card; the prompt still takes an answer', async () => {
    const h = mk()
    const q = await h.ask()
    await h.tap(`ask:other:${q.id}:0`)
    const prompt = promptOf(h)
    await handleInboundText(text('/new', replyTo(prompt)), h.deps)
    expect(h.sent.at(-1)!.text).toContain('Новый диалог')
    expect(h.relay.isPending(q.id)).toBe(true)
    // A path is no command.
    await handleInboundText(text('/var/www', replyTo(prompt)), h.deps)
    expect((await q.result).updatedInput?.answers).toEqual({ Q1: '/var/www' })
  })

  test('`yes <id>` in the reply field is not the answer while a permission card is open', async () => {
    const h = mk({ yieldTo: true, gateCardOpen: true })
    const q = await h.ask()
    await h.tap(`ask:other:${q.id}:0`)
    await handleInboundText(text('yes abcdf', replyTo(promptOf(h))), h.deps)
    expect(h.relay.isPending(q.id)).toBe(true)
    expect(h.forwarded).toHaveLength(1)
  })

  for (const value of ['/stop', 'yes abcdf']) {
    test(`the key is off: «${value}» in the reply field is the answer, as before`, async () => {
      const h = mk({ yieldTo: false, gateCardOpen: true })
      const q = await h.ask()
      await h.tap(`ask:other:${q.id}:0`)
      await handleInboundText(text(value, replyTo(promptOf(h))), h.deps)
      expect((await q.result).updatedInput?.answers).toEqual({ Q1: value })
      expect(h.forwarded).toEqual([])
    })
  }

  test('a text without a reply is the answer too, once', async () => {
    const h = mk()
    const q = await h.ask()
    await h.tap(`ask:other:${q.id}:0`)
    await handleInboundText(text('своё'), h.deps)
    expect((await q.result).updatedInput?.answers).toEqual({ Q1: 'своё' })
    expect(h.forwarded).toEqual([])
    await handleInboundText(text('следующее'), h.deps)
    expect(h.forwarded).toHaveLength(1)
  })

  test('a command is not the answer', async () => {
    const h = mk()
    const q = await h.ask()
    await h.tap(`ask:other:${q.id}:0`)
    await handleInboundText(text('/status'), h.deps)
    expect(h.relay.isPending(q.id)).toBe(true)
  })

  const messages: Array<[string, (c: Context, d: HandlerDeps) => Promise<void>, Record<string, unknown>]> = [
    ['a voice note', handleInboundVoice, VOICE],
    ['a reply to another message', handleInboundText, { text: 'про это', ...replyTo(7) }],
    ['a forward', handleInboundText, { text: 'чужое', ...FORWARD }],
  ]
  for (const [name, handler, payload] of messages) {
    test(`${name} closes the question and is forwarded`, async () => {
      const h = mk()
      const q = await h.ask()
      await h.tap(`ask:other:${q.id}:0`)
      await handler(ctx(payload), h.deps)
      expect((await q.result).status).toBe('answered_by_message')
      expect(h.forwarded).toHaveLength(1)
      expect(h.ui.awaitingOtherCount()).toBe(0)
    })
  }
})

describe('the key is off or absent: as before', () => {
  for (const yieldTo of [false, undefined]) {
    test(`key ${yieldTo}: messages leave the question open`, async () => {
      const h = mk({ yieldTo, busy: true })
      const q = await h.ask()
      await h.tap(`ask:other:${q.id}:0`)
      await handleInboundText(text('Хэй'), h.deps)
      await handleInboundVoice(ctx(VOICE), h.deps)
      await handleInboundText(text('/stop'), h.deps)
      await tick()
      expect(h.relay.isPending(q.id)).toBe(true)
      expect(h.forwarded).toHaveLength(3)
      expect(h.edits).toEqual([])
      expect(h.sent.some((m) => m.text.includes('занят'))).toBe(true)
    })
  }
})

test('restart with an open card: the message is ordinary, the old button says «уже закрыт»', async () => {
  const before = mk()
  const q = await before.ask()
  const after = mk()
  await handleInboundText(text('Хэй'), after.deps)
  expect(after.forwarded).toHaveLength(1)
  await after.tap(`ask:choose:${q.id}:0:0`)
  expect(after.callbackAnswers).toEqual(['Запрос уже закрыт'])
  expect(after.edits).toEqual([])
})

describe('through the webhook and the real hook script', () => {
  const WEBHOOK_TOKEN = 'wh_test_token_32_chars__________'

  async function start(h: ReturnType<typeof mk>): Promise<{ run: () => Bun.Subprocess<'pipe', 'pipe', 'pipe'> }> {
    const had = process.env.TELEGRAM_WEBHOOK_TOKEN
    process.env.TELEGRAM_WEBHOOK_TOKEN = WEBHOOK_TOKEN
    const handle: WebhookServerHandle | null = await startWebhookServer(h.config, {
      mcpServer: h.deps.server, config: h.config, statePaths: h.statePaths, log,
      askRelay: h.relay, askUi: h.ui,
    } as unknown as Parameters<typeof startWebhookServer>[1])
    if (handle === null) throw new Error('webhook did not start')
    cleanups.push(async () => {
      if (had === undefined) delete process.env.TELEGRAM_WEBHOOK_TOKEN
      else process.env.TELEGRAM_WEBHOOK_TOKEN = had
      await handle.close()
    })
    const run = (): Bun.Subprocess<'pipe', 'pipe', 'pipe'> => {
      const proc = Bun.spawn([process.execPath, HOOK_SCRIPT], {
        stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
        env: {
          PATH: process.env.PATH ?? '',
          HOME: h.root,
          TELEGRAM_WEBHOOK_URL: `http://127.0.0.1:${handle.port}/hooks/ask-user-question/request`,
          TELEGRAM_WEBHOOK_PORT: String(handle.port),
          TELEGRAM_WEBHOOK_TOKEN: WEBHOOK_TOKEN,
        },
      })
      proc.stdin.write(JSON.stringify({
        hook_event_name: 'PreToolUse', session_id: 's', tool_name: 'AskUserQuestion', tool_use_id: 'toolu_e2e',
        tool_input: {
          questions: ['Q1', 'Q2'].map((question) => ({
            question, header: 'H', multiSelect: false,
            options: [{ label: 'A', description: 'a' }, { label: 'B', description: 'b' }],
          })),
        },
      }))
      void proc.stdin.end()
      return proc
    }
    return { run }
  }

  async function until(cond: () => boolean): Promise<void> {
    for (let i = 0; i < 400 && !cond(); i++) await tick(10)
    expect(cond()).toBe(true)
  }

  test('the hook denies with a reason that names the message and what was chosen', async () => {
    const h = mk()
    const { run } = await start(h)
    const proc = run()
    await until(() => h.sent.length === 1)
    await h.tap(`ask:choose:${h.relay.listPendingIds()[0]!}:0:0`)
    await handleInboundText(text('дальше словами'), h.deps)
    expect(await proc.exited).toBe(0)
    const out = JSON.parse(await new Response(proc.stdout).text()) as {
      hookSpecificOutput: Record<string, string>
    }
    expect(Object.keys(out)).toEqual(['hookSpecificOutput'])
    expect(out.hookSpecificOutput.hookEventName).toBe('PreToolUse')
    expect(out.hookSpecificOutput.permissionDecision).toBe('deny')
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain('answered with a message')
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain('{"Q1":"A"}')
    expect(h.forwarded).toHaveLength(1)
  }, 15_000)

  test('/stop: the hook denies and says the question was withdrawn', async () => {
    const h = mk()
    const { run } = await start(h)
    const proc = run()
    await until(() => h.sent.length === 1)
    await handleInboundText(text('/stop'), h.deps)
    expect(await proc.exited).toBe(0)
    const out = JSON.parse(await new Response(proc.stdout).text()) as {
      hookSpecificOutput: Record<string, string>
    }
    expect(out.hookSpecificOutput.permissionDecision).toBe('deny')
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain('withdrawn')
  }, 15_000)
})
