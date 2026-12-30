// Shared rig for the live message tests: a virtual clock with timers, a
// recording Telegram API and event builders. No network, no real timers.

import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { AppConfigSchema, type AppConfig } from '../../../src/config.js'
import type { ActivityStatusEvent, ToolEndEvent, ToolStartEvent } from '../../../src/hooks/claude-events.js'
import { createLogger } from '../../../src/log.js'
import { LiveProgress, type LiveProgressDeps } from '../../../src/status/live-progress.js'

export const OWNER = '701'
export const GROUP = '-1001234567890'

export const silentLog = createLogger('test', {
  stream: { write: () => true } as unknown as NodeJS.WritableStream,
})

interface FakeTimer {
  id: number
  at: number
  cb: () => void
}

export class FakeClock {
  t = 1_700_000_000_000
  private timers: FakeTimer[] = []
  private seq = 0

  now = (): number => this.t

  setTimer = (cb: () => void, ms: number): NodeJS.Timeout => {
    const timer: FakeTimer = { id: ++this.seq, at: this.t + Math.max(0, ms), cb }
    this.timers.push(timer)
    return timer as unknown as NodeJS.Timeout
  }

  clearTimer = (handle: NodeJS.Timeout): void => {
    const id = (handle as unknown as FakeTimer).id
    this.timers = this.timers.filter((x) => x.id !== id)
  }

  pendingTimers(): number {
    return this.timers.length
  }

  // Move time forward, firing every timer that comes due, in order, and
  // letting promise chains settle after each one.
  async advance(ms: number): Promise<void> {
    const target = this.t + ms
    // Let work started before the call settle at the current time first.
    await flushMicrotasks()
    for (;;) {
      const due = this.timers.filter((x) => x.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0]
      if (due === undefined) break
      this.timers = this.timers.filter((x) => x.id !== due.id)
      this.t = Math.max(this.t, due.at)
      due.cb()
      await flushMicrotasks()
    }
    this.t = target
    await flushMicrotasks()
  }
}

export async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 50; i++) await Promise.resolve()
}

export type FakeCall =
  | { method: 'sendMessage'; chatId: string; text: string; opts: Record<string, unknown>; at: number }
  | { method: 'editMessageText'; chatId: string; messageId: number; text: string; opts: Record<string, unknown>; at: number }
  | { method: 'editRichMessage'; chatId: string; messageId: number; text: string; opts: Record<string, unknown>; at: number }
  | { method: 'deleteMessage'; chatId: string; messageId: number; opts: Record<string, unknown>; at: number }
  | { method: 'sendSticker'; chatId: string; sticker: Record<string, unknown>; opts: Record<string, unknown>; at: number }

export function flood(retryAfter: number): Error {
  const err = new Error('Too Many Requests: retry after ' + retryAfter) as Error & {
    error_code: number
    parameters: { retry_after: number }
  }
  err.error_code = 429
  err.parameters = { retry_after: retryAfter }
  return err
}

export function messageGone(): Error {
  const err = new Error('Bad Request: message to edit not found') as Error & {
    error_code: number
    description: string
  }
  err.error_code = 400
  err.description = 'Bad Request: message to edit not found'
  return err
}

export class FakeApi {
  calls: FakeCall[] = []
  nextId = 100
  // One-shot failures, consumed by the next call of that method.
  fail: Partial<Record<FakeCall['method'], Error[]>> = {}
  richFallback = false
  // When set, sendMessage waits for this promise (a slow Telegram).
  sendGate: Promise<void> | null = null

  constructor(protected readonly clock: FakeClock) {}

  protected maybeFail(method: FakeCall['method']): void {
    const queue = this.fail[method]
    const err = queue?.shift()
    if (err !== undefined) throw err
  }

  async sendMessage(chatId: string, text: string, opts: Record<string, unknown>): Promise<{ message_id: number }> {
    this.calls.push({ method: 'sendMessage', chatId, text, opts, at: this.clock.t })
    if (this.sendGate !== null) await this.sendGate
    this.maybeFail('sendMessage')
    return { message_id: this.nextId++ }
  }

  async editMessageText(chatId: string, messageId: number, text: string, opts: Record<string, unknown>): Promise<void> {
    this.calls.push({ method: 'editMessageText', chatId, messageId, text, opts, at: this.clock.t })
    this.maybeFail('editMessageText')
  }

  async editRichMessage(
    chatId: string,
    messageId: number,
    text: string,
    opts: Record<string, unknown> = {},
  ): Promise<{ ok: true } | { fallback: true }> {
    this.calls.push({ method: 'editRichMessage', chatId, messageId, text, opts, at: this.clock.t })
    this.maybeFail('editRichMessage')
    return this.richFallback ? { fallback: true } : { ok: true }
  }

  async deleteMessage(chatId: string, messageId: number, opts: Record<string, unknown> = {}): Promise<void> {
    this.calls.push({ method: 'deleteMessage', chatId, messageId, opts, at: this.clock.t })
    this.maybeFail('deleteMessage')
  }

  methods(): string[] {
    return this.calls.map((c) => c.method)
  }

  texts(): string[] {
    return this.calls.map((c) => ('text' in c ? c.text : ''))
  }
}

export function liveConfig(live: Record<string, unknown> = { enabled: true }): AppConfig {
  return AppConfigSchema.parse({ bot_id: 1, allowed_user_ids: [Number(OWNER)], allowed_chat_ids: [Number(OWNER)], live_progress: live })
}

export interface Rig {
  clock: FakeClock
  api: FakeApi
  live: LiveProgress
  stateFile: string
}

export function makeRig(overrides: Partial<LiveProgressDeps> & { live?: Record<string, unknown> } = {}): Rig {
  const clock = new FakeClock()
  const api = new FakeApi(clock)
  const stateFile = overrides.stateFile ?? join(mkdtempSync(join(tmpdir(), 'live-progress-')), 'live-progress.json')
  const { live: liveOverride, ...deps } = overrides
  const live = new LiveProgress({
    telegramApi: api,
    config: liveConfig(liveOverride ?? { enabled: true }),
    log: silentLog,
    policy: null,
    stateFile,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    ...deps,
  })
  return { clock, api, live, stateFile }
}

let toolSeq = 0

export function toolStart(
  toolName: string,
  toolInput: Record<string, unknown> = {},
  extra: { toolUseId?: string; subagent?: boolean } = {},
): ToolStartEvent {
  return {
    kind: 'tool_start',
    toolName,
    toolInput,
    toolUseId: extra.toolUseId ?? `toolu_${++toolSeq}`,
    chatId: OWNER,
    ...(extra.subagent === true ? { subagent: true } : {}),
  }
}

export function toolEnd(toolName: string, toolUseId: string, extra: { subagent?: boolean } = {}): ToolEndEvent {
  return {
    kind: 'tool_end',
    toolName,
    toolInput: {},
    toolUseId,
    chatId: OWNER,
    ...(extra.subagent === true ? { subagent: true } : {}),
  }
}

export function bash(description: string, toolUseId?: string): ToolStartEvent {
  return toolStart('Bash', { command: 'true', description }, toolUseId !== undefined ? { toolUseId } : {})
}

export const STOP: ActivityStatusEvent = { kind: 'session_stop', chatId: OWNER }
export const REPLY = (): ActivityStatusEvent =>
  toolStart('mcp__dashi-channel__reply', { chat_id: OWNER, text: 'Готово.' })
