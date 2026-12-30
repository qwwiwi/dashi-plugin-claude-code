import { describe, expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { applyPatch } from '../../scripts/patch-claude-settings.js'

import type { ActivityStatusEvent } from '../../src/hooks/claude-events.js'
import { validateTelegramHtml } from '../../src/safety/html-validator.js'
import { LivePhrase } from '../../src/status/live-phrase.js'
import { LiveProgress } from '../../src/status/live-progress.js'
import { bash, FakeClock, flood, GROUP, OWNER, silentLog, toolEnd, toolStart } from './helpers/live-rig.js'
import { ICONS, PhraseApi, phraseConfig, prompt, stickerBytes, stop, STICKER } from './helpers/phrase-rig.js'

const states = { ...ICONS, searching: { custom_emoji_id: '12345' } }

function setup(options: {
  api?: PhraseApi
  clock?: FakeClock
  dir?: string
  phrase?: Record<string, unknown>
  progress?: Record<string, unknown>
  waitsForPerson?: () => boolean
  sendChatAction?: NonNullable<PhraseApi['sendChatAction']>
} = {}) {
  const clock = options.clock ?? new FakeClock()
  const api = options.api ?? new PhraseApi(clock)
  if (options.sendChatAction !== undefined) api.sendChatAction = options.sendChatAction
  const config = phraseConfig({ enabled: true, with_steps: true, typing: false, states, ...options.phrase }, {
    live_progress: { enabled: true, ...options.progress },
  })
  const deps = {
    telegramApi: api, config, log: silentLog, policy: null,
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
  }
  const phrase = new LivePhrase({
    ...deps,
    ...(options.dir === undefined ? {} : { stateFile: join(options.dir, 'phrase.json') }),
    ...(options.waitsForPerson === undefined ? {} : { waitsForPerson: options.waitsForPerson }),
  })
  const live = new LiveProgress({
    ...deps, phrase, muted: (chatId: string) => phrase.owns(chatId),
    ...(options.dir === undefined ? {} : { stateFile: join(options.dir, 'progress.json') }),
  })
  return {
    api, clock, phrase, live, config,
    ask(chatId = OWNER, messageId = 1) {
      phrase.onQuestion(chatId, messageId)
      live.onOwnerMessage(chatId)
    },
    event(event: ActivityStatusEvent, chatId = OWNER) {
      phrase.handleEvent(chatId, event)
      live.handleEvent(chatId, event)
    },
  }
}

describe('live phrase with steps', () => {
  test('one message goes from phrase through steps to the folded summary', async () => {
    const rig = setup()
    expect(rig.config.live_phrase?.with_steps).toBe(true)
    rig.ask()
    rig.event(prompt('turn'))
    await rig.clock.advance(0)
    expect(rig.api.visible().map(stripMarkup)).toEqual(['🤔 Думаю'])

    rig.event({ ...bash('Проверить настройки', 'first'), turnId: 'turn' })
    await rig.clock.advance(6000)
    expect(rig.api.visible().map(stripMarkup)).toEqual([
      '▸ Проверить настройки\n\n💻 Выполняю команду · 1 шаг · 6 сек',
    ])
    const working = rig.api.texts().at(-1) ?? ''
    expect(working).toContain(`<tg-emoji emoji-id="${states.command.custom_emoji_id}">💻</tg-emoji>`)
    expect(validateTelegramHtml(working, true)).toEqual({ text: working, downgraded: false })
    expect(validateTelegramHtml(working).downgraded).toBe(true)
    await rig.clock.advance(54_000)
    rig.event({ ...bash('Проверить выдачу', 'second'), turnId: 'turn' })
    rig.event({ ...toolEnd('Bash', 'second'), turnId: 'turn' })
    await rig.clock.advance(60_000)
    rig.event({ ...toolStart('WebSearch', {}, { toolUseId: 'third' }), turnId: 'turn' })
    await rig.clock.advance(0)
    expect(rig.api.visible().map(stripMarkup)).toEqual([
      '2 шага\n✓ Проверить настройки\n✓ Проверить выдачу\n▸ Ищу в интернете\n\n🔎 Ищу в интернете · 3 шага · 2 мин',
    ])
    await rig.clock.advance(60_000)
    rig.event(stop('turn'))
    await rig.clock.advance(0)
    expect(rig.api.texts().at(-1)).toContain('<summary>Ход работы: 3 шага, 3 мин</summary>')
    expect(rig.api.methods().filter((method) => method === 'sendMessage')).toHaveLength(1)
  })

  test('the opt-in requires both switches and defaults to phrase precedence', async () => {
    const defaultConfig = phraseConfig({ enabled: true }, { live_progress: { enabled: true } })
    expect(defaultConfig.live_phrase?.with_steps).toBe(false)
    for (const rig of [
      setup({ phrase: { with_steps: false } }),
      setup({ progress: { enabled: false } }),
    ]) {
      expect(rig.live.status(OWNER)).toMatchObject({ active: false, replacedByPhrase: true })
      rig.ask()
      rig.event(prompt('turn'))
      rig.event({ ...bash('Проверить настройки', 'step'), turnId: 'turn' })
      await rig.clock.advance(6000)
      expect(rig.api.visible()).toEqual(['💻 Выполняю команду'])
    }
  })

  test('a short turn leaves no trace and a later turn opens a new message', async () => {
    const rig = setup()
    rig.ask()
    rig.event(prompt('first'))
    await rig.clock.advance(0)
    rig.event({ ...bash('Проверить настройки', 'step'), turnId: 'first' })
    rig.event(stop('first'))
    await rig.clock.advance(6000)
    expect(rig.api.visible()).toEqual([])
    rig.event(prompt('unasked'))
    rig.event({ ...bash('Проверить выдачу', 'unasked-step'), turnId: 'unasked' })
    await rig.clock.advance(6000)
    expect(rig.api.methods()).toEqual(['sendMessage', 'deleteMessage'])
    rig.ask(OWNER, 2)
    rig.event(prompt('second'))
    await rig.clock.advance(0)
    expect(rig.api.visible().map(stripMarkup)).toEqual(['🤔 Думаю'])
  })

  test('a new owner message closes the old segment and survives its late Stop', async () => {
    const rig = setup()
    rig.ask()
    rig.event(prompt('first'))
    await rig.clock.advance(0)
    rig.event({ ...bash('Проверить настройки', 'first-step'), turnId: 'first' })
    await rig.clock.advance(0)
    rig.ask(OWNER, 2)
    await rig.clock.advance(6000)
    rig.event(stop('first'))
    rig.event(prompt('second'))
    rig.event({ ...bash('Проверить выдачу', 'second-step'), turnId: 'second' })
    await rig.clock.advance(6000)
    expect(rig.api.visible().map(stripMarkup)).toEqual([
      expect.stringContaining('Проверить выдачу'),
    ])
    expect(rig.api.visible().join('')).not.toContain('Проверить настройки')
    expect(rig.api.methods().filter((method) => method === 'sendMessage')).toHaveLength(2)
  })

  test('phrase and step events share the progress cap and retry-after', async () => {
    const rig = setup({ progress: { max_edits_per_min: 2 } })
    rig.ask()
    rig.event(prompt('turn'))
    await rig.clock.advance(0)
    rig.api.fail.editMessageText = [flood(90)]
    rig.event({ ...bash('Проверить настройки', 'first'), turnId: 'turn' })
    await rig.clock.advance(6000)
    rig.event({ ...toolStart('WebSearch', {}, { toolUseId: 'second' }), turnId: 'turn' })
    await rig.clock.advance(89_999)
    expect(rig.api.methods()).toEqual(['sendMessage', 'editMessageText'])
    await rig.clock.advance(1)
    expect(rig.api.methods()).toEqual(['sendMessage', 'editMessageText', 'editMessageText'])
    expect(rig.api.texts().at(-1)).toContain('Ищу в интернете · 2 шага')
    rig.event({ ...toolStart('Read', {}, { toolUseId: 'read' }), turnId: 'turn' })
    await rig.clock.advance(9999)
    expect(rig.api.methods()).toHaveLength(3)
    await rig.clock.advance(1)
    expect(rig.api.methods()).toHaveLength(4)
    expect(rig.api.texts().at(-1)).toContain('Читаю файл · 2 шага')
  })

  test('quiet tools coalesce their phrase changes until ten seconds after the last edit', async () => {
    const rig = setup()
    rig.ask()
    rig.event(prompt('turn'))
    await rig.clock.advance(0)
    rig.event({ ...bash('Проверить настройки', 'step'), turnId: 'turn' })
    await rig.clock.advance(6000)
    expect(rig.api.methods()).toEqual(['sendMessage', 'editMessageText'])
    rig.event({ ...toolStart('Read', {}, { toolUseId: 'read' }), turnId: 'turn' })
    await rig.clock.advance(6000)
    expect(rig.api.methods()).toHaveLength(2)
    rig.event({ ...toolStart('ToolSearch', {}, { toolUseId: 'lookup' }), turnId: 'turn' })
    await rig.clock.advance(2000)
    expect(rig.api.methods()).toHaveLength(2)
    rig.event({ ...toolStart('Read', {}, { toolUseId: 'later-read' }), turnId: 'turn' })
    await rig.clock.advance(1999)
    expect(rig.api.methods()).toHaveLength(2)
    await rig.clock.advance(1)
    expect(rig.api.methods()).toHaveLength(3)
    expect(rig.api.texts().at(-1)).toContain('Читаю файл · 1 шаг')
    await rig.clock.advance(10_000)
    expect(rig.api.methods()).toHaveLength(3)
    rig.event({ ...toolStart('ToolSearch', {}, { toolUseId: 'later-lookup' }), turnId: 'turn' })
    await rig.clock.advance(0)
    expect(rig.api.methods()).toHaveLength(4)
    expect(rig.api.texts().at(-1)).toContain('Думаю · 1 шаг')
  })

  test('the next step update carries a pending phrase before the ten-second wait', async () => {
    const rig = setup()
    rig.ask()
    rig.event(prompt('turn'))
    await rig.clock.advance(0)
    rig.event({ ...bash('Проверить настройки', 'step'), turnId: 'turn' })
    await rig.clock.advance(6000)
    rig.event({ ...toolStart('Read', {}, { toolUseId: 'read' }), turnId: 'turn' })
    await rig.clock.advance(6000)
    expect(rig.api.methods()).toHaveLength(2)
    rig.event({ ...toolEnd('Bash', 'step'), turnId: 'turn' })
    await rig.clock.advance(0)
    expect(rig.api.methods()).toHaveLength(3)
    expect(rig.api.texts().at(-1)).toContain('Читаю файл · 1 шаг')
    await rig.clock.advance(4000)
    expect(rig.api.methods()).toHaveLength(3)
  })

  test('phrase-only changes consume the same rolling-minute budget', async () => {
    const rig = setup({ progress: { max_edits_per_min: 2 } })
    rig.ask()
    rig.event(prompt('turn'))
    await rig.clock.advance(0)
    rig.event({ ...bash('Проверить настройки', 'first'), turnId: 'turn' })
    await rig.clock.advance(6000)
    rig.event({ ...toolStart('Read', {}, { toolUseId: 'lookup' }), turnId: 'turn' })
    await rig.clock.advance(53_999)
    expect(rig.api.methods()).toEqual(['sendMessage', 'editMessageText'])
    await rig.clock.advance(1)
    expect(rig.api.methods()).toEqual(['sendMessage', 'editMessageText', 'editMessageText'])
    expect(rig.api.texts().at(-1)).toContain('Читаю файл · 1 шаг')
  })

  test('off hides the segment and on restores the same turn with its steps', async () => {
    const rig = setup()
    rig.ask()
    rig.event(prompt('turn'))
    await rig.clock.advance(0)
    rig.event({ ...bash('Проверить настройки', 'first'), turnId: 'turn' })
    rig.live.setRuntimeEnabled(false)
    await rig.clock.advance(6000)
    expect(rig.api.visible()).toEqual([])
    const before = rig.api.calls.length
    rig.event({ ...bash('Проверить выдачу', 'second'), turnId: 'turn' })
    await rig.clock.advance(6000)
    expect(rig.api.calls).toHaveLength(before)
    rig.live.setRuntimeEnabled(true)
    await rig.clock.advance(0)
    expect(rig.api.visible().map(stripMarkup)).toEqual([expect.stringContaining('2 шага')])
  })

  test('off retries deletion after consecutive Telegram flood limits without another event', async () => {
    const rig = setup()
    rig.ask()
    rig.event(prompt('turn'))
    await rig.clock.advance(0)
    rig.api.fail.deleteMessage = [flood(15), flood(20)]
    rig.live.setRuntimeEnabled(false)
    await rig.clock.advance(6000)
    expect(rig.api.methods()).toEqual(['sendMessage', 'deleteMessage'])
    await rig.clock.advance(14_999)
    expect(rig.api.methods()).toHaveLength(2)
    await rig.clock.advance(1)
    expect(rig.api.methods()).toHaveLength(3)
    await rig.clock.advance(19_999)
    expect(rig.api.methods()).toHaveLength(3)
    expect(rig.api.visible().map(stripMarkup)).toEqual(['🤔 Думаю'])
    await rig.clock.advance(1)
    expect(rig.api.methods()).toEqual(['sendMessage', 'deleteMessage', 'deleteMessage', 'deleteMessage'])
    expect(rig.api.visible()).toEqual([])
  })

  for (const boundary of ['delivery', 'Stop'] as const) {
    test(`an owner reply keeps the text and sticker until ${boundary}`, async () => {
      const dir = mkdtempSync(join(tmpdir(), 'phrase-with-steps-reply-'))
      const sticker = join(dir, 'default.tgs')
      writeFileSync(sticker, stickerBytes('.tgs'))
      const rig = setup({ phrase: { sticker } })
      rig.phrase.progressIconsUnavailable()
      rig.ask()
      rig.event(prompt('turn'))
      rig.event({ ...bash('Проверить настройки', 'step'), turnId: 'turn' })
      await rig.clock.advance(0)
      const display = rig.api.visible()
      expect(display).toEqual([STICKER, expect.stringContaining('1 шаг')])

      rig.event({
        ...toolStart('mcp__dashi-channel__reply', { chat_id: OWNER, text: 'Готово' }, { toolUseId: 'reply' }),
        turnId: 'turn',
      })
      const delivered = rig.phrase.answer(OWNER)
      await rig.clock.advance(6000)
      expect(rig.api.visible()).toEqual(display)
      if (boundary === 'delivery') delivered()
      else rig.event(stop('turn'))
      await rig.clock.advance(6000)
      expect(rig.api.visible()).toEqual([])
    })
  }

  test('guest answers, group messages and a prompt nobody sent leave the owner display alone', async () => {
    const rig = setup()
    rig.event(prompt('unasked'))
    rig.event({ ...bash('Проверить настройки', 'unasked-step'), turnId: 'unasked' })
    rig.ask(GROUP)
    rig.event(prompt('group'), GROUP)
    rig.event({ ...bash('Проверить настройки', 'group-step'), turnId: 'group' }, GROUP)
    await rig.clock.advance(6000)
    expect(rig.api.calls).toHaveLength(0)
    rig.ask()
    rig.event(prompt('owner'))
    await rig.clock.advance(0)
    rig.phrase.answer(GROUP)()
    rig.phrase.answer('702')()
    rig.event({ ...bash('Проверить настройки', 'owner-step'), turnId: 'owner' })
    await rig.clock.advance(6000)
    expect(rig.api.visible().map(stripMarkup)).toEqual([expect.stringContaining('1 шаг')])
    expect(rig.api.calls.every((call) => call.chatId === OWNER)).toBe(true)
  })

  test('a guest reply hook carrying the owner chat id keeps the owner segment open', async () => {
    const rig = setup()
    rig.ask()
    rig.event(prompt('owner'))
    rig.event({ ...bash('Проверить настройки', 'owner-step'), turnId: 'owner' })
    await rig.clock.advance(0)
    const display = rig.api.visible()
    rig.event({
      ...toolStart('mcp__dashi-channel__reply', { chat_id: GROUP, guest_query_id: 'guest' }, { toolUseId: 'guest-answer' }),
      turnId: 'owner',
    })
    await rig.clock.advance(6000)
    expect(rig.api.visible()).toEqual(display)
    expect(rig.api.methods()).toEqual(['sendMessage'])
  })

  test('a guest reply discards pending guest text before the next owner step', async () => {
    const rig = setup()
    rig.ask()
    rig.event(prompt('turn'))
    rig.live.handleDisplayText(OWNER, {
      messageId: 'guest-text', delta: 'Это сообщение для гостя.', turnId: 'turn',
    })
    const reply = toolStart('mcp__dashi-channel__reply', {
      chat_id: GROUP, guest_query_id: 'guest',
    }, { toolUseId: 'guest-answer' })
    rig.event({ ...reply, turnId: 'turn' })
    rig.event({ ...reply, kind: 'tool_end', turnId: 'turn' })
    rig.live.handleDisplayText(OWNER, {
      messageId: 'owner-text', delta: 'Это сообщение для владельца.', turnId: 'turn',
    })
    rig.event({ ...bash('Проверить настройки', 'step'), turnId: 'turn' })
    await rig.clock.advance(6000)
    expect(rig.api.visible().join('')).toContain('Это сообщение для владельца.')
    expect(rig.api.visible().join('')).not.toContain('Это сообщение для гостя.')
  })

  test('permission and question waits pause typing and retain the same text message', async () => {
    let waiting = true
    let typing = 0
    const rig = setup({
      phrase: { typing: true },
      waitsForPerson: () => waiting,
      sendChatAction: async () => { typing += 1 },
    })
    rig.ask()
    rig.event(prompt('turn'))
    rig.event({ ...bash('Проверить настройки', 'permission'), turnId: 'turn' })
    await rig.clock.advance(6000)
    expect(typing).toBe(0)
    expect(rig.api.visible().map(stripMarkup)).toEqual([expect.stringContaining('1 шаг')])
    waiting = false
    rig.event({ ...toolEnd('Bash', 'permission'), turnId: 'turn' })
    await rig.clock.advance(6000)
    expect(typing).toBeGreaterThan(0)
    waiting = true
    const before = typing
    rig.event({ ...toolStart('AskUserQuestion', {}, { toolUseId: 'question' }), turnId: 'turn' })
    await rig.clock.advance(6000)
    expect(typing).toBe(before)
    expect(rig.api.visible()).toHaveLength(1)
    expect(rig.api.methods().filter((method) => method === 'sendMessage')).toHaveLength(1)
  })

  test('sticker topic changes keep one text below the sticker and both journals recover', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'phrase-with-steps-'))
    const defaultSticker = join(dir, 'default.tgs')
    const topicSticker = join(dir, 'search.tgs')
    writeFileSync(defaultSticker, stickerBytes('.tgs', 200))
    writeFileSync(topicSticker, stickerBytes('.tgs', 250))
    const phrase = {
      sticker: defaultSticker, topic_hold_ms: 0, topic_min_gap_ms: 0,
      topics: [{ name: 'search', phrase: 'Ищу материалы', tools: ['WebSearch'], sticker: topicSticker }],
    }
    const rig = setup({ dir, phrase })
    rig.api.icons = 'stripped'
    rig.ask()
    rig.event(prompt('first'))
    await rig.clock.advance(0)
    rig.event(stop('first'))
    await rig.clock.advance(12_000)
    rig.ask(OWNER, 2)
    rig.event(prompt('second'))
    await rig.clock.advance(0)
    expect(rig.api.visible().map(stripMarkup)).toEqual([STICKER, 'Думаю'])
    rig.event({ ...toolStart('WebSearch', {}, { toolUseId: 'search' }), turnId: 'second' })
    await rig.clock.advance(20_000)
    expect(rig.api.visible().map(stripMarkup)).toEqual([
      STICKER, expect.stringContaining('Ищу материалы · 1 шаг'),
    ])
    rig.live.setRuntimeEnabled(false)
    await rig.clock.advance(6000)
    expect(rig.api.visible()).toEqual([])
    rig.live.setRuntimeEnabled(true)
    await rig.clock.advance(60_000)
    expect(rig.api.visible().map(stripMarkup)).toEqual([
      STICKER, expect.stringContaining('Ищу материалы · 1 шаг'),
    ])
    const restarted = setup({ dir, phrase, api: rig.api, clock: rig.clock })
    restarted.phrase.recover(1)
    await restarted.live.recoverOrphans()
    await rig.clock.advance(6000)
    expect(rig.api.visible()).toEqual(['<i>Ход работы прерван перезапуском</i>'])
  })

  test('recovery deletes a phrase-only message before sending the new turn', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'phrase-with-steps-recovery-'))
    const rig = setup({ dir })
    rig.ask()
    rig.event(prompt('old'))
    await rig.clock.advance(0)
    const restarted = setup({ dir, api: rig.api, clock: rig.clock })
    restarted.phrase.recover(1)
    await restarted.live.recoverOrphans()
    restarted.ask(OWNER, 2)
    restarted.event(prompt('new'))
    await rig.clock.advance(0)
    expect(rig.api.methods()).toEqual(['sendMessage', 'deleteMessage', 'sendMessage'])
    expect(rig.api.visible().map(stripMarkup)).toEqual(['🤔 Думаю'])
  })

  test('the installer combines the step, phrase and optional hook matchers once', () => {
    const opts = {
      settingsPath: 'settings.json', helperPath: './hook.ts', chatId: OWNER, webhookUrl: 'http://localhost:1234',
      liveProgress: true, livePhrase: true, livePhraseTopics: true, liveSentences: true,
    }
    const patched = applyPatch({}, opts)
    expect(applyPatch(patched, opts)).toEqual(patched)
    const liveHooks = (event: keyof NonNullable<typeof patched.hooks>) =>
      patched.hooks?.[event]?.filter((hook) => hook.marker === 'dashi-live-progress-hook') ?? []
    for (const event of ['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PreCompact', 'MessageDisplay'] as const) {
      expect(liveHooks(event)).toHaveLength(1)
    }
    const matcher = new RegExp(liveHooks('PreToolUse')[0]?.matcher ?? '^$')
    for (const tool of ['Bash', 'Agent', 'Read', 'Grep', 'Glob']) expect(matcher.test(tool)).toBe(true)
  })
})

function stripMarkup(text: string): string {
  return text === STICKER ? text : text.replace(/<[^>]+>/g, '')
}
