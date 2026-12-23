// Who may receive the terminal mirror and the live steps: one rule for the
// runtime, the installer, the updater and the doctor.
import { describe, expect, test } from 'bun:test'

import { AppConfigSchema, resolveDisplayRecipient, type AppConfig } from '../../src/config.js'
import type { MultichatPolicy } from '../../src/chats/policy-loader.js'
import { LiveProgress, selectMirrorChat } from '../../src/status/live-progress.js'
import type { TelegramApi } from '../../src/channel/tools.js'
import { bash, flushMicrotasks, makeRig, silentLog } from './helpers/live-rig.js'

const make = (ids: Partial<AppConfig>, live: Record<string, unknown> = { enabled: true, with_mirror: true }): AppConfig =>
  AppConfigSchema.parse({ bot_id: 1, allowed_user_ids: [42], allowed_chat_ids: [42], live_progress: live, ...ids })
const liveFor = (config: AppConfig, policy: MultichatPolicy | null = null): LiveProgress =>
  new LiveProgress({ telegramApi: {} as TelegramApi, config, log: silentLog, policy })

describe('resolveDisplayRecipient', () => {
  test('one allowed user is the owner', () => {
    expect(resolveDisplayRecipient(make({}))).toEqual({ chat: '42' })
    expect(resolveDisplayRecipient(make({ allowed_chat_ids: [-100, 42] }))).toEqual({ chat: '42' })
  })
  test('several allowed users without owner_chat_ids: nobody, whatever the order', () => {
    expect(resolveDisplayRecipient(make({ allowed_user_ids: [42, 7], allowed_chat_ids: [42, 7] }))).toEqual({ chat: null, reason: 'ambiguous-owner' })
    expect(resolveDisplayRecipient(make({ allowed_user_ids: [7, 42], allowed_chat_ids: [7, 42], owner_chat_ids: [] }))).toEqual({ chat: null, reason: 'ambiguous-owner' })
  })
  test('the same user listed twice is still one user', () => {
    expect(resolveDisplayRecipient(make({ allowed_user_ids: [42, 42] }))).toEqual({ chat: '42' })
  })
  test('owner_chat_ids decides, not the order of the allowlists', () => {
    expect(resolveDisplayRecipient(make({ allowed_user_ids: [7, 42], allowed_chat_ids: [7, 42], owner_chat_ids: [42] }))).toEqual({ chat: '42' })
    expect(resolveDisplayRecipient(make({ allowed_user_ids: [7, 42], allowed_chat_ids: [7, 42], owner_chat_ids: [42, 7] }))).toEqual({ chat: '42' })
  })
  test('the owner has no allowed private chat: nobody', () => {
    expect(resolveDisplayRecipient(make({ allowed_chat_ids: [7], owner_chat_ids: [42] }))).toEqual({ chat: null, reason: 'owner-chat-not-allowed' })
    expect(resolveDisplayRecipient(make({ allowed_chat_ids: [-100500] }))).toEqual({ chat: null, reason: 'owner-chat-not-allowed' })
  })
})

describe('the runtime sends the terminal to the verified owner or to nobody', () => {
  test('the owner chat left the allowlist: no fallback to another private chat', () => {
    expect(selectMirrorChat(make({ allowed_chat_ids: [7], owner_chat_ids: [42] }))).toBe('')
  })
  test('without with_mirror the first chat of the list is not enough either', () => {
    expect(selectMirrorChat(make({ allowed_user_ids: [42, 7], allowed_chat_ids: [-100500, 7, 42], owner_chat_ids: [42] }, { enabled: false }))).toBe('42')
    expect(selectMirrorChat(make({ allowed_chat_ids: [-100500] }, { enabled: false }))).toBe('')
  })
  test('several allowed users, no owner named: no mirror and no live steps for anyone', () => {
    const config = make({ allowed_user_ids: [7, 42], allowed_chat_ids: [7, 42] })
    expect(selectMirrorChat(config)).toBe('')
    expect([liveFor(config).eligibleChat('7'), liveFor(config).eligibleChat('42')]).toEqual([false, false])
  })
  test('several named owners: only the one the terminal goes to gets the live steps', () => {
    const live = liveFor(make({ allowed_user_ids: [42, 7], allowed_chat_ids: [42, 7], owner_chat_ids: [42, 7] }))
    expect([live.eligibleChat('42'), live.eligibleChat('7')]).toEqual([true, false])
  })
  test('a revoked owner chat gets nothing, neither new steps nor the end of an old message', async () => {
    const owners = { allowed_user_ids: [42, 7], owner_chat_ids: [42, 7] }
    const before = makeRig({ config: make({ ...owners, allowed_chat_ids: [42, 7] }) })
    before.live.onOwnerMessage('42'); before.live.handleEvent('42', bash('Первый шаг')); await flushMicrotasks()
    expect(before.api.calls.map((c) => c.chatId)).toEqual(['42'])
    // Restarted after 42 was removed from allowed_chat_ids: 7 is the recipient now.
    const after = makeRig({ stateFile: before.stateFile, config: make({ ...owners, allowed_chat_ids: [7] }) })
    await after.live.recoverOrphans()
    after.live.onOwnerMessage('42'); after.live.handleEvent('42', bash('Второй шаг')); await flushMicrotasks()
    expect(after.api.calls).toEqual([])
    after.live.onOwnerMessage('7'); after.live.handleEvent('7', bash('Третий шаг')); await flushMicrotasks()
    expect(after.api.calls.map((c) => c.chatId)).toEqual(['7'])
  })
  test('a policy that blocks the steps for the owner does not redirect the terminal', () => {
    const config = make({ allowed_user_ids: [7, 42], allowed_chat_ids: [7, 42], owner_chat_ids: [42, 7] })
    const policy = { chats: { 7: { tmux_mirror: true, live_progress: true }, 42: { tmux_mirror: true } } } as unknown as MultichatPolicy
    expect(liveFor(config, policy).eligibleChat('42')).toBe(false)
    expect(selectMirrorChat(config)).toBe('42')
  })
})
