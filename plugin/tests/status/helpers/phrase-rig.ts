// Rig for the live phrase tests: the virtual clock and the recording API of the
// live message rig, plus what Telegram says about the icon of a sent message.

import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'

import { AppConfigSchema, type AppConfig } from '../../../src/config.js'
import type { ActivityStatusEvent } from '../../../src/hooks/claude-events.js'
import { LivePhrase, type LivePhraseDeps } from '../../../src/status/live-phrase.js'
import { FakeApi, FakeClock, OWNER, silentLog } from './live-rig.js'

export const ICONS = {
  thinking: { custom_emoji_id: '5368324170671202286', fallback: '🤔' },
  reading: { custom_emoji_id: '5368324170671202287' },
  command: { custom_emoji_id: '5368324170671202288' },
}

export function phraseConfig(
  // null = a config without the section.
  phrase: Record<string, unknown> | null = { enabled: true },
  rest: Record<string, unknown> = {},
): AppConfig {
  return AppConfigSchema.parse({
    bot_id: 1,
    allowed_user_ids: [Number(OWNER)],
    allowed_chat_ids: [Number(OWNER)],
    ...rest,
    ...(phrase !== null ? { live_phrase: phrase } : {}),
  })
}

/** How a sticker on screen reads in `visible()`. */
export const STICKER = '<sticker>'
export const FILE_ID = 'uploaded-file-id'

/**
 * The content of a sticker file of this extension, `size` bytes long. A .tgs is
 * stored without compression, so that its size can be chosen.
 */
export function stickerBytes(ext: '.tgs' | '.webp' | '.webm', size = 200): Buffer {
  if (ext === '.tgs') {
    const pack = (pad: number): Buffer => gzipSync(JSON.stringify({ layers: [], pad: 'a'.repeat(pad) }), { level: 0 })
    let pad = size - pack(0).length
    // Above 64 KB of content the stored form takes a few bytes more.
    pad -= pack(pad).length - size
    const bytes = pack(pad)
    if (bytes.length !== size) throw new Error(`a .tgs of ${bytes.length} bytes, not ${size}`)
    return bytes
  }
  const bytes = Buffer.alloc(size)
  if (ext === '.webp') {
    bytes.write('RIFF')
    bytes.writeUInt32LE(size - 8, 4)
    bytes.write('WEBP', 8)
  } else {
    bytes.set([0x1a, 0x45, 0xdf, 0xa3])
  }
  return bytes
}

/** 'premium' keeps the icon, 'stripped' accepts the call and drops it. */
export type IconMode = 'premium' | 'stripped'

export class PhraseApi extends FakeApi {
  icons: IconMode = 'premium'
  sendChatAction?: NonNullable<LivePhraseDeps['telegramApi']['sendChatAction']>
  /** While set, editMessageText waits for it (an edit in flight). */
  editGate: Promise<void> | null = null
  /** While set, deleteMessage waits for it. */
  deleteGate: Promise<void> | null = null
  /** While set, sendSticker waits for it (an upload in flight). */
  stickerGate: Promise<void> | null = null
  /** Absent = Telegram's answer carries no sticker. */
  fileId: string | undefined = FILE_ID
  /** Message ids on screen, with their text, in the order they landed. */
  screen = new Map<number, string>()

  async sendSticker(
    chatId: string,
    sticker: Record<string, unknown>,
    opts: Record<string, unknown>,
  ): Promise<{ message_id: number; file_id?: string }> {
    this.calls.push({ method: 'sendSticker', chatId, sticker, opts, at: this.clock.t })
    if (this.stickerGate !== null) await this.stickerGate
    this.maybeFail('sendSticker')
    const messageId = this.nextId++
    this.screen.set(messageId, STICKER)
    return { message_id: messageId, ...(this.fileId !== undefined ? { file_id: this.fileId } : {}) }
  }

  private report(text: string, opts: Record<string, unknown>): void {
    const onDelivered = opts.onDelivered as ((sent: { customEmoji: boolean }) => void) | undefined
    onDelivered?.({ customEmoji: (opts.entities !== undefined || text.includes('<tg-emoji ')) && this.icons === 'premium' })
  }

  override async sendMessage(chatId: string, text: string, opts: Record<string, unknown>): Promise<{ message_id: number }> {
    const sent = await super.sendMessage(chatId, text, opts)
    this.screen.set(sent.message_id, text)
    this.report(text, opts)
    return sent
  }

  override async editMessageText(chatId: string, messageId: number, text: string, opts: Record<string, unknown>): Promise<void> {
    await super.editMessageText(chatId, messageId, text, opts)
    if (this.editGate !== null) await this.editGate
    if (this.screen.has(messageId)) this.screen.set(messageId, text)
    this.report(text, opts)
  }

  override async editRichMessage(chatId: string, messageId: number, text: string, opts: Record<string, unknown> = {}) {
    const result = await super.editRichMessage(chatId, messageId, text, opts)
    if ('ok' in result && this.screen.has(messageId)) this.screen.set(messageId, text)
    return result
  }

  override async deleteMessage(chatId: string, messageId: number, opts: Record<string, unknown> = {}): Promise<void> {
    await super.deleteMessage(chatId, messageId, opts)
    if (this.deleteGate !== null) await this.deleteGate
    this.screen.delete(messageId)
  }

  visible(): string[] {
    return [...this.screen.values()]
  }
}

export interface PhraseRig {
  clock: FakeClock
  api: PhraseApi
  phrase: LivePhrase
  stateFile: string
}

export function makePhraseRig(
  overrides: Partial<LivePhraseDeps> & { settings?: Record<string, unknown> } = {},
): PhraseRig {
  const { settings, ...deps } = overrides
  const clock = new FakeClock()
  const api = new PhraseApi(clock)
  const stateFile = deps.stateFile ?? join(mkdtempSync(join(tmpdir(), 'live-phrase-')), 'live-phrase.json')
  const phrase = new LivePhrase({
    telegramApi: api,
    config: phraseConfig({ enabled: true, ...settings }),
    log: silentLog,
    policy: null,
    stateFile,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    ...deps,
  })
  return { clock, api, phrase, stateFile }
}

export function refusal(code: number, description: string): Error {
  return Object.assign(new Error(description), { error_code: code, description })
}

export const prompt = (turnId: string): ActivityStatusEvent => ({ kind: 'reasoning', chatId: OWNER, turnId })
export const stop = (turnId: string): ActivityStatusEvent => ({ kind: 'session_stop', chatId: OWNER, turnId })
