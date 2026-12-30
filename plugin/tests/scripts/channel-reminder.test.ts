import { describe, expect, test } from 'bun:test'

import { rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  EMBEDDED_TOV_REMINDER,
  composeReminder,
  liveStepsReminder,
  reminderForChat,
  renderContext,
  tovReminder,
} from '../../scripts/channel-reminder.js'

describe('reminderForChat', () => {
  test('positive (DM) chat id → strict reply-tool reminder', () => {
    const r = reminderForChat('164795011')
    expect(r).toContain('mcp__dashi-channel__reply')
    expect(r).toContain('MUST')
  })

  test('negative (group) chat id → outbox-aware reminder, no forced reply', () => {
    const r = reminderForChat('-1003784643974')
    expect(r).toContain('public/multichat')
    expect(r).toContain('outbox')
    // Must NOT order a manual reply call in groups (the outbox delivers).
    expect(r).not.toContain('MUST go through')
  })

  test('absent chat id → generic DM-safe reminder', () => {
    const r = reminderForChat(undefined)
    expect(r).toContain('Telegram')
    expect(r).toContain('reply tool')
  })

  test('blank/whitespace chat id → generic', () => {
    expect(reminderForChat('   ')).toBe(reminderForChat(undefined))
  })
})

describe('renderContext', () => {
  test('emits the exact UserPromptSubmit additionalContext envelope', () => {
    const out = JSON.parse(renderContext('hello'))
    expect(out).toEqual({
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        additionalContext: 'hello',
      },
    })
  })

  test('is single-line JSON (safe as sole stdout)', () => {
    expect(renderContext(reminderForChat('164795011')).includes('\n')).toBe(false)
  })
})

// Integration: run the hook as a real process and assert the executable
// contract (Codex/Fable review): exit 0, stdout = valid envelope only,
// stderr empty, private stdin never echoed, CHAT_ID never leaked.
import { spawnSync } from 'child_process'
import { join } from 'path'

const HOOK = join(import.meta.dir, '..', '..', 'scripts', 'channel-reminder.ts')

function runHook(chatId: string | undefined, stdin: string) {
  const env = { ...process.env }
  if (chatId === undefined) delete env.CHAT_ID
  else env.CHAT_ID = chatId
  return spawnSync('bun', [HOOK], { input: stdin, encoding: 'utf8', env })
}

describe('channel-reminder.ts — process contract', () => {
  test('DM: exit 0, stdout is the envelope only, stderr empty, no stdin/CHAT_ID leak', () => {
    const secret = 'PRIVATE-PROMPT-BODY-do-not-echo'
    const r = runHook('164795011', secret)
    expect(r.status).toBe(0)
    expect(r.stderr).toBe('')
    const parsed = JSON.parse(r.stdout)
    expect(parsed.hookSpecificOutput.hookEventName).toBe('UserPromptSubmit')
    expect(parsed.hookSpecificOutput.additionalContext).toContain('mcp__dashi-channel__reply')
    expect(r.stdout).not.toContain(secret)
    expect(r.stdout).not.toContain('164795011')
  })

  test('group CHAT_ID → outbox-aware envelope, exit 0', () => {
    const r = runHook('-1003784643974', 'hi')
    expect(r.status).toBe(0)
    const parsed = JSON.parse(r.stdout)
    expect(parsed.hookSpecificOutput.additionalContext).toContain('outbox')
  })

  test('absent CHAT_ID → exit 0, generic envelope', () => {
    const r = runHook(undefined, 'hi')
    expect(r.status).toBe(0)
    expect(JSON.parse(r.stdout).hookSpecificOutput.additionalContext).toContain('Telegram')
  })
})

describe('tovReminder', () => {
  test('default (no env) returns the docs/TOV-reminder.md baseline', () => {
    const r = tovReminder({})
    expect(r).toBeDefined()
    expect(r).toContain('по-русски')
    expect(r).toContain('**Заголовок**')
    // Default path reads the committed file, which mirrors the embedded const.
    expect(r).toBe(EMBEDDED_TOV_REMINDER)
  })

  test('TOV_REMINDER_ENABLED=off disables the block', () => {
    expect(tovReminder({ TOV_REMINDER_ENABLED: 'off' })).toBeUndefined()
    expect(tovReminder({ TOV_REMINDER_ENABLED: '0' })).toBeUndefined()
    expect(tovReminder({ TOV_REMINDER_ENABLED: 'false' })).toBeUndefined()
  })

  test('unreadable TOV_REMINDER_PATH falls back to the embedded baseline', () => {
    const r = tovReminder({ TOV_REMINDER_PATH: '/no/such/file/xyz.md' })
    expect(r).toBe(EMBEDDED_TOV_REMINDER)
  })

  // Review fix (2026-07-09): TOV_REMINDER_PATH is confined to plugin docs/ —
  // a path outside (e.g. a .env) must NEVER be injected into model context.
  test('TOV_REMINDER_PATH outside plugin docs/ is rejected → embedded baseline', () => {
    // A real, readable file that is NOT under docs/ — must not leak.
    const r = tovReminder({ TOV_REMINDER_PATH: '/etc/hostname' })
    expect(r).toBe(EMBEDDED_TOV_REMINDER)
  })

  test('a docs/ file over the size cap falls back to the embedded baseline', () => {
    // docs/TOV.md is inside docs/ but has 12+ content lines (> 8-line cap) —
    // proves the cap fires even for an in-tree file.
    const here = dirname(fileURLToPath(import.meta.url))
    const tovFull = resolve(here, '..', '..', 'docs', 'TOV.md')
    const r = tovReminder({ TOV_REMINDER_PATH: tovFull })
    expect(r).toBe(EMBEDDED_TOV_REMINDER)
  })

  test('a distinct in-docs override file is used as-is', () => {
    const docs = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'docs')
    const p = join(docs, 'TOV-reminder.tmp-test.md')
    writeFileSync(p, 'Короткий override.\nВторая строка.')
    try {
      expect(tovReminder({ TOV_REMINDER_PATH: p })).toBe('Короткий override.\nВторая строка.')
    } finally {
      rmSync(p, { force: true })
    }
  })

  test('a symlink inside docs/ escaping the directory is rejected', () => {
    const docs = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'docs')
    const link = join(docs, 'TOV-escape.tmp-test.md')
    try {
      symlinkSync('/etc/hostname', link)
    } catch {
      return // environment forbids symlinks — nothing to verify here
    }
    try {
      expect(tovReminder({ TOV_REMINDER_PATH: link })).toBe(EMBEDDED_TOV_REMINDER)
    } finally {
      rmSync(link, { force: true })
    }
  })

  test('embedded baseline is a real 5-line block with no emoji', () => {
    expect(EMBEDDED_TOV_REMINDER.split('\n').length).toBe(5)
    // No emoji (basic surrogate-pair check).
    expect(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(EMBEDDED_TOV_REMINDER)).toBe(false)
  })
})

describe('composeReminder', () => {
  test('DM: channel discipline first, then TOV block', async () => {
    const r = await composeReminder({ CHAT_ID: '164795011' })
    expect(r).toContain('mcp__dashi-channel__reply')
    expect(r).toContain('по-русски')
    // Channel reminder precedes the TOV block.
    expect(r.indexOf('mcp__dashi-channel__reply')).toBeLessThan(r.indexOf('по-русски'))
  })

  test('TOV disabled → only the channel reminder', async () => {
    const r = await composeReminder({ CHAT_ID: '164795011', TOV_REMINDER_ENABLED: 'no' })
    expect(r).toBe(reminderForChat('164795011'))
  })

  test('added TOV context stays within ~10 lines', async () => {
    const r = await composeReminder({ CHAT_ID: '164795011' })
    const channelLines = reminderForChat('164795011').split('\n').length
    const added = r.split('\n').length - channelLines
    expect(added).toBeLessThanOrEqual(10)
  })
})

// ─────────────────────────────────────────────────────────────────────
// Autonomy block injection (PR-1). The reminder appends a per-turn block
// listing active mandates + open owner questions, read from the durable
// registry. Fail-open: any error → no block, never gate the turn.
// ─────────────────────────────────────────────────────────────────────

import { mkdtempSync, readdirSync, rmSync as rmSyncNode, writeFileSync as writeFileSyncNode } from 'node:fs'
import { tmpdir } from 'node:os'
import { join as joinNode } from 'node:path'

import { autonomyReminder } from '../../scripts/channel-reminder.js'
import {
  addLease,
  emptyAutonomyState,
  saveAutonomyState,
} from '../../src/autonomy/store.js'

describe('autonomyReminder (registry injection)', () => {
  test('no state dir → undefined (block omitted)', async () => {
    expect(await autonomyReminder({ CHAT_ID: '164795011' })).toBeUndefined()
  })

  test('no chat id → undefined', async () => {
    const dir = mkdtempSync(joinNode(tmpdir(), 'reminder-autonomy-'))
    expect(await autonomyReminder({ TELEGRAM_STATE_DIR: dir })).toBeUndefined()
    rmSyncNode(dir, { recursive: true, force: true })
  })

  test('empty registry → undefined', async () => {
    const dir = mkdtempSync(joinNode(tmpdir(), 'reminder-autonomy-'))
    saveAutonomyState({ root: dir }, '164795011', emptyAutonomyState())
    expect(await autonomyReminder({ CHAT_ID: '164795011', TELEGRAM_STATE_DIR: dir })).toBeUndefined()
    rmSyncNode(dir, { recursive: true, force: true })
  })

  test('active mandate → block with Act-with-veto guidance', async () => {
    const dir = mkdtempSync(joinNode(tmpdir(), 'reminder-autonomy-'))
    const state = addLease(
      emptyAutonomyState(),
      { id: 'L-1', scope: 'ship the wave', expiresAtMs: Date.now() + 3 * 3_600_000, source: 'ask_card' },
      Date.now(),
    ).state
    saveAutonomyState({ root: dir }, '164795011', state)
    const block = (await autonomyReminder({ CHAT_ID: '164795011', TELEGRAM_STATE_DIR: dir })) as string
    expect(block).toContain('Активный мандат L-1')
    expect(block).toContain('Act-with-veto')
    rmSyncNode(dir, { recursive: true, force: true })
  })

  test('MULTICHAT_STATE_DIR is honored as a last-resort fallback root', async () => {
    const dir = mkdtempSync(joinNode(tmpdir(), 'reminder-autonomy-'))
    const state = addLease(
      emptyAutonomyState(),
      { id: 'L-mc', scope: 's', expiresAtMs: Date.now() + 3_600_000, source: 'manual' },
      Date.now(),
    ).state
    saveAutonomyState({ root: dir }, '-100999', state)
    const block = (await autonomyReminder({ CHAT_ID: '-100999', MULTICHAT_STATE_DIR: dir })) as string
    expect(block).toContain('L-mc')
    rmSyncNode(dir, { recursive: true, force: true })
  })

  test('corrupt registry file → fail-open (undefined, no throw)', async () => {
    const dir = mkdtempSync(joinNode(tmpdir(), 'reminder-autonomy-'))
    writeFileSyncNode(joinNode(dir, 'autonomy-164795011.json'), '{broken', 'utf8')
    expect(await autonomyReminder({ CHAT_ID: '164795011', TELEGRAM_STATE_DIR: dir })).toBeUndefined()
    rmSyncNode(dir, { recursive: true, force: true })
  })

  test('live message on in the config → one line asking for Russian step descriptions', async () => {
    const dir = mkdtempSync(joinNode(tmpdir(), 'reminder-live-'))
    writeFileSyncNode(joinNode(dir, 'config.json'), JSON.stringify({ live_progress: { enabled: true } }), 'utf8')
    const env = { CHAT_ID: '164795011', TELEGRAM_STATE_DIR: dir, TOV_REMINDER_ENABLED: 'no' }
    const line = await liveStepsReminder(env)
    expect(line).toContain('description')
    expect(line).toContain('«Проверить состояние сервера»')
    expect(line!.split('\n')).toHaveLength(1)
    expect(await composeReminder(env)).toBe(`${reminderForChat('164795011')}\n\n${line}`)

    // Switched off at runtime by /live off: the line goes away.
    writeFileSyncNode(joinNode(dir, 'live-progress.json'), JSON.stringify({ switched_off: true }), 'utf8')
    expect(await liveStepsReminder(env)).toBeUndefined()
    rmSyncNode(dir, { recursive: true, force: true })
  })

  // The live phrase stands instead of the live message: nobody sees the steps.
  describe('next to the live phrase', () => {
    const OWNER = 701
    const on = {
      live_progress: { enabled: true },
      live_phrase: { enabled: true },
      allowed_user_ids: [OWNER],
      allowed_chat_ids: [OWNER],
    }
    async function lineWith(
      config: Record<string, unknown>,
      opts: { file?: string; dotenv?: string; policy?: string } = {},
    ): Promise<string | undefined> {
      const dir = mkdtempSync(joinNode(tmpdir(), 'reminder-phrase-'))
      const file = joinNode(dir, opts.file ?? 'config.json')
      writeFileSyncNode(file, JSON.stringify(config), 'utf8')
      if (opts.dotenv !== undefined) writeFileSyncNode(joinNode(dir, '.env'), opts.dotenv, 'utf8')
      if (opts.policy !== undefined) writeFileSyncNode(joinNode(dir, 'policy.yaml'), opts.policy, 'utf8')
      try {
        return await liveStepsReminder({
          CHAT_ID: String(OWNER),
          TELEGRAM_STATE_DIR: dir,
          CLAUDE_PROJECT_DIR: dir,
          CLAUDE_WORKSPACE_DIR: dir,
          ...(opts.file !== undefined ? { TELEGRAM_CONFIG_FILE: file } : {}),
        })
      } finally {
        rmSyncNode(dir, { recursive: true, force: true })
      }
    }

    test('the combined display asks for short Bash and Agent descriptions', async () => {
      const line = await lineWith({ ...on, live_phrase: { enabled: true, with_steps: true } })
      expect(line).toContain('Bash and Agent')
      expect(line).toContain('`description` in Russian')
    })

    test('the combined reminder requires a verified and allowed recipient', async () => {
      const config = { ...on, live_phrase: { enabled: true, with_steps: true } }
      expect(await lineWith({ ...config, allowed_user_ids: [OWNER, 702], allowed_chat_ids: [OWNER, 702] }))
        .toBeUndefined()
      expect(await lineWith({ ...config, owner_chat_ids: [702], allowed_chat_ids: [OWNER, 702] }))
        .toBeUndefined()
      expect(await lineWith({ ...config, allowed_chat_ids: [702] })).toBeUndefined()
    })

    test('the combined reminder requires the recipient policy to allow live steps', async () => {
      const config = {
        ...on,
        live_phrase: { enabled: true, with_steps: true },
        multichat: { enabled: true, policy_path: 'policy.yaml' },
      }
      const policy = (liveProgress: boolean, streaming: string): string => JSON.stringify({
        version: 1,
        allowlist: { chats: [String(OWNER)], users: [String(OWNER)] },
        mention_allowlist: [],
        chats: {
          [OWNER]: {
            mode: 'private', streaming, live_progress: liveProgress, tmux_mirror: false,
            edit_message_progress: false, delivery: 'final_only',
            persona_file: 'p.md', handoff_file: 'h.md', system_reminder: '',
          },
        },
      })
      expect(await lineWith(config, { policy: policy(false, 'off') })).toBeUndefined()
      expect(await lineWith(config, { policy: policy(false, 'progress') })).toBeUndefined()
      expect(await lineWith(config, { policy: policy(true, 'progress') })).toContain('description')
    })

    test('the chat has the phrase → no line about the steps', async () => {
      expect(await lineWith(on)).toBeUndefined()
    })

    test('the config file the plugin was told to read counts', async () => {
      expect(await lineWith(on, { file: 'other.json' })).toBeUndefined()
    })

    test('a config file named only in the .env of the plugin counts, for both switches', async () => {
      const dir = mkdtempSync(joinNode(tmpdir(), 'reminder-dotenv-'))
      const env = { CHAT_ID: String(OWNER), TELEGRAM_STATE_DIR: dir, CLAUDE_PROJECT_DIR: dir, CLAUDE_WORKSPACE_DIR: dir }
      const named = (config: unknown): void => writeFileSyncNode(joinNode(dir, 'other.json'), JSON.stringify(config), 'utf8')
      try {
        writeFileSyncNode(joinNode(dir, '.env'), 'TELEGRAM_CONFIG_FILE=other.json\n', 'utf8')
        named({ ...on, live_phrase: { enabled: false } })
        expect(await liveStepsReminder(env)).toContain('description')
        writeFileSyncNode(joinNode(dir, 'config.json'), JSON.stringify({ ...on, live_phrase: { enabled: false } }), 'utf8')
        named(on)
        expect(await liveStepsReminder(env)).toBeUndefined()
      } finally {
        rmSyncNode(dir, { recursive: true, force: true })
      }
    })

    test('the owner named in the .env of the plugin counts', async () => {
      const { allowed_user_ids: _u, allowed_chat_ids: _c, ...rest } = on
      expect(await lineWith(rest, { dotenv: `TELEGRAM_ALLOWED_USER_IDS=${OWNER}\n` })).toBeUndefined()
    })

    test('switched on, but not for this chat → the steps are visible, the line stays', async () => {
      // Two people and no named owner: the plugin gives the phrase to nobody.
      expect(await lineWith({ ...on, allowed_user_ids: [OWNER, 702], allowed_chat_ids: [OWNER, 702] })).toContain('description')
      // The phrase belongs to another chat.
      expect(await lineWith({ ...on, allowed_user_ids: [702, OWNER], owner_chat_ids: [702], allowed_chat_ids: [OWNER, 702] }))
        .toContain('description')
    })

    test('a chat policy with streaming off gives the chat no phrase', async () => {
      // JSON is YAML too.
      const policy = (streaming: string): string => JSON.stringify({
        version: 1,
        allowlist: { chats: [String(OWNER)], users: [String(OWNER)] },
        mention_allowlist: [],
        chats: {
          [OWNER]: {
            mode: 'private', streaming, tmux_mirror: false, edit_message_progress: false, delivery: 'final_only',
            persona_file: 'p.md', handoff_file: 'h.md', system_reminder: '',
          },
        },
      })
      const multichat = { ...on, multichat: { enabled: true, policy_path: 'policy.yaml' } }
      expect(await lineWith(multichat, { policy: policy('off') })).toContain('description')
      expect(await lineWith(multichat, { policy: policy('progress') })).toBeUndefined()
    })
  })

  test('live message off, a group chat, no state dir or a broken config → no line, no throw', async () => {
    const dir = mkdtempSync(joinNode(tmpdir(), 'reminder-live-'))
    expect(await liveStepsReminder({ CHAT_ID: '164795011', TELEGRAM_STATE_DIR: dir })).toBeUndefined()
    writeFileSyncNode(joinNode(dir, 'config.json'), JSON.stringify({ live_progress: { enabled: false } }), 'utf8')
    expect(await liveStepsReminder({ CHAT_ID: '164795011', TELEGRAM_STATE_DIR: dir })).toBeUndefined()
    writeFileSyncNode(joinNode(dir, 'config.json'), JSON.stringify({ live_progress: { enabled: true } }), 'utf8')
    expect(await liveStepsReminder({ CHAT_ID: '-100123', TELEGRAM_STATE_DIR: dir })).toBeUndefined()
    expect(await liveStepsReminder({ CHAT_ID: '164795011' })).toBeUndefined()
    expect(await liveStepsReminder({ CHAT_ID: '164795011', TELEGRAM_STATE_DIR: dir, TELEGRAM_LIVE_PROGRESS: '0' })).toBeUndefined()
    writeFileSyncNode(joinNode(dir, 'config.json'), '{broken', 'utf8')
    expect(await liveStepsReminder({ CHAT_ID: '164795011', TELEGRAM_STATE_DIR: dir })).toBeUndefined()
    rmSyncNode(dir, { recursive: true, force: true })
  })

  test('reading a corrupt registry for the prompt leaves the state dir untouched', async () => {
    const dir = mkdtempSync(joinNode(tmpdir(), 'reminder-autonomy-'))
    writeFileSyncNode(joinNode(dir, 'autonomy-164795011.json'), '{broken', 'utf8')
    for (let i = 0; i < 3; i++) {
      writeFileSyncNode(joinNode(dir, `autonomy-164795011.json.corrupt-0000000000000${i}`), 'old', 'utf8')
    }
    const before = readdirSync(dir).sort()
    await autonomyReminder({ CHAT_ID: '164795011', TELEGRAM_STATE_DIR: dir })
    expect(readdirSync(dir).sort()).toEqual(before)
    rmSyncNode(dir, { recursive: true, force: true })
  })

  test('composeReminder places the autonomy block between channel and TOV', async () => {
    const dir = mkdtempSync(joinNode(tmpdir(), 'reminder-autonomy-'))
    const state = addLease(
      emptyAutonomyState(),
      { id: 'L-z', scope: 's', expiresAtMs: Date.now() + 3_600_000, source: 'manual' },
      Date.now(),
    ).state
    saveAutonomyState({ root: dir }, '164795011', state)
    const r = await composeReminder({ CHAT_ID: '164795011', TELEGRAM_STATE_DIR: dir })
    const iChannel = r.indexOf('mcp__dashi-channel__reply')
    const iAutonomy = r.indexOf('Активный мандат L-z')
    const iTov = r.indexOf('по-русски')
    expect(iChannel).toBeLessThan(iAutonomy)
    expect(iAutonomy).toBeLessThan(iTov)
    rmSyncNode(dir, { recursive: true, force: true })
  })
})
