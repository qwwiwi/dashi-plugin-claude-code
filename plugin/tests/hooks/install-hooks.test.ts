// Phase 7 / T6 — install-hooks.sh + patch-claude-settings.ts.
// Drives the real shell script against a temp settings.json so the end-to-end
// flow is exercised.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { spawnSync } from 'child_process'

import { applyPatch } from '../../scripts/patch-claude-settings.js'

const PLUGIN_DIR = join(import.meta.dir, '..', '..')
const INSTALL_SH = join(PLUGIN_DIR, 'scripts', 'install-hooks.sh')
const POST_HOOK = join(PLUGIN_DIR, 'scripts', 'post-hook.ts')

let tmp: string
let settings: string

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'dashi-install-hooks-'))
  settings = join(tmp, 'settings.json')
})

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true })
})

function readJson(): Record<string, unknown> {
  return JSON.parse(readFileSync(settings, 'utf8')) as Record<string, unknown>
}

// A state folder of our own: without one the installer reads the config of the
// real agent of this host, and its live message adds feeders.
function hostFreeEnv(): NodeJS.ProcessEnv {
  const { TELEGRAM_CONFIG_FILE: _host, ...env } = process.env
  return { ...env, TELEGRAM_STATE_DIR: join(tmp, 'state') }
}

function runInstall(
  extraArgs: string[] = [],
  extraEnv: Record<string, string> = {},
): { code: number; stderr: string } {
  // The install script invokes `bun` to run patch-claude-settings.ts. In some
  // test runners `~/.bun/bin` is not on PATH, so prepend it explicitly. We
  // also accept BUN_INSTALL_BIN override for CI.
  const bunBin =
    process.env.BUN_INSTALL_BIN ?? join(process.env.HOME ?? '', '.bun', 'bin')
  const pathPrefix = `${bunBin}:${process.env.PATH ?? ''}`
  const r = spawnSync(
    'bash',
    [
      INSTALL_SH,
      '--settings', settings,
      '--chat-id', '164795011',
      '--webhook-url', 'http://127.0.0.1:8089/hooks/agent',
      '--agent-id', 'dashi-channel',
      ...extraArgs,
    ],
    { encoding: 'utf8', env: { ...hostFreeEnv(), PATH: pathPrefix, ...extraEnv } },
  )
  return { code: r.status ?? -1, stderr: r.stderr }
}

describe('install-hooks.sh — fresh settings file', () => {
  test('creates hooks for the narrow feeder set (no `.*` PreToolUse feeder)', () => {
    const r = runInstall()
    expect(r.code).toBe(0)
    const parsed = readJson()
    const flat = JSON.stringify(parsed)
    for (const ev of ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'SessionEnd', 'Stop']) {
      expect(flat).toContain(ev)
    }
    // PreToolUse no longer carries a notification feeder (only the opt-in
    // permission gate would land there — not enabled in this run).
    const hooks = (parsed as { hooks?: Record<string, unknown> }).hooks ?? {}
    expect(hooks.PreToolUse).toBeUndefined()
    expect(flat).toContain(POST_HOOK)
    expect(flat).toContain("TELEGRAM_HOOK_CHAT_ID='164795011'")
    expect(flat).toContain("TELEGRAM_HOOK_AGENT_ID='dashi-channel'")
  })

  test('never writes TELEGRAM_WEBHOOK_TOKEN', () => {
    runInstall()
    const raw = readFileSync(settings, 'utf8')
    expect(raw).not.toContain('TELEGRAM_WEBHOOK_TOKEN')
  })

  test('PostToolUse feeder is scoped to the task tools; other events unmatched', () => {
    runInstall()
    const parsed = readJson() as {
      hooks?: Record<string, Array<{ matcher?: string }>>
    }
    // Narrow matcher — `|`-separated exact tool names keeps the feeder off the
    // hot path (Bash/Read/Edit no longer spawn it).
    expect(parsed.hooks?.PostToolUse?.[0]?.matcher).toBe('TaskCreate|TaskUpdate|TodoWrite')
    // No PreToolUse feeder at all in a gate-less install.
    expect(parsed.hooks?.PreToolUse).toBeUndefined()
    expect(parsed.hooks?.SessionStart?.[0]?.matcher).toBeUndefined()
    expect(parsed.hooks?.SessionEnd?.[0]?.matcher).toBeUndefined()
    expect(parsed.hooks?.Stop?.[0]?.matcher).toBeUndefined()
  })
})

describe('install-hooks.sh — URL validation (L3)', () => {
  function runWithUrl(badUrl: string): { code: number; stderr: string } {
    const bunBin =
      process.env.BUN_INSTALL_BIN ?? join(process.env.HOME ?? '', '.bun', 'bin')
    const pathPrefix = `${bunBin}:${process.env.PATH ?? ''}`
    const r = spawnSync(
      'bash',
      [
        INSTALL_SH,
        '--settings', settings,
        '--chat-id', '164795011',
        '--webhook-url', badUrl,
        '--agent-id', 'dashi-channel',
      ],
      { encoding: 'utf8', env: { ...hostFreeEnv(), PATH: pathPrefix } },
    )
    return { code: r.status ?? -1, stderr: r.stderr }
  }

  test('rejects file:// scheme without writing settings', async () => {
    const r = runWithUrl('file:///etc/passwd')
    expect(r.code).not.toBe(0)
    expect(r.stderr).toContain('http://')
    const { existsSync } = await import('fs')
    expect(existsSync(settings)).toBe(false)
  })

  test('rejects javascript: scheme', () => {
    const r = runWithUrl('javascript:alert(1)')
    expect(r.code).not.toBe(0)
  })

  test('accepts http:// and https:// schemes', () => {
    expect(runWithUrl('http://127.0.0.1:8089/hooks/agent').code).toBe(0)
    // Reset settings between runs (idempotent install is fine, but a fresh
    // file is clearer).
    rmSync(settings, { force: true })
    expect(runWithUrl('https://example.com/hooks/agent').code).toBe(0)
  })
})

describe('install-hooks.sh — idempotency', () => {
  test('second run does not duplicate hook entries', () => {
    runInstall()
    const firstCount = countPluginEntries(readJson())
    runInstall()
    const secondCount = countPluginEntries(readJson())
    expect(secondCount).toBe(firstCount)
  })

  test('preserves unrelated keys', () => {
    writeFileSync(
      settings,
      JSON.stringify({
        otherKey: { keep: 'me' },
        hooks: {
          PreToolUse: [
            { marker: 'someone-else', hooks: [{ type: 'command', command: 'echo unrelated' }] },
          ],
        },
      }),
    )
    runInstall()
    const parsed = readJson() as Record<string, unknown> & {
      hooks?: {
        PreToolUse?: Array<{ marker?: string; hooks?: Array<{ command?: string }> }>
        Stop?: Array<{ marker?: string }>
      }
    }
    expect(parsed.otherKey).toEqual({ keep: 'me' })
    // Other plugin's entry must survive — and since PreToolUse no longer carries
    // our feeder, it survives ALONE on PreToolUse.
    const preToolUse = parsed.hooks?.PreToolUse ?? []
    const others = preToolUse.filter((e) => e.marker === 'someone-else')
    const ours = preToolUse.filter((e) => e.marker === 'dashi-channel-hook')
    expect(others.length).toBe(1)
    expect(ours.length).toBe(0) // narrow set: no PreToolUse feeder
    expect(others[0]!.hooks?.[0]?.command).toBe('echo unrelated')
    // Our feeder still lands on the narrow events (e.g. Stop).
    const stop = parsed.hooks?.Stop ?? []
    expect(stop.some((e) => e.marker === 'dashi-channel-hook')).toBe(true)
  })
})

describe('patchSettingsFile — writeAtomic same-dir staging (regression)', () => {
  test('writes settings.json without leaving *.tmp.* orphans in dir', async () => {
    const { patchSettingsFile } = await import('../../scripts/patch-claude-settings.js')
    const target = join(tmp, 'settings.json')
    patchSettingsFile({
      settingsPath: target,
      chatId: '164795011',
      webhookUrl: 'http://127.0.0.1:8089/hooks/agent',
      helperPath: '/abs/post-hook.ts',
    })
    const entries = readFileSync(target, 'utf8')
    expect(entries).toContain('dashi-channel-hook')
    // No leftover *.tmp.* staging file (would imply rename failed silently
    // or temp lived in a different dir).
    const { readdirSync } = await import('fs')
    const dirEntries = readdirSync(tmp)
    const orphans = dirEntries.filter((n) => n.includes('.tmp.'))
    expect(orphans).toEqual([])
  })

  test('writeAtomic stages tmp file in same dir as target (cross-volume regression)', async () => {
    // Asserts the implementation invariant: even on platforms where the
    // process tmpdir lives on a different fs, the staged tmp file is
    // never created outside the target's parent directory. We can't fake
    // a cross-volume mount in a unit test, so we instead inspect the
    // module source to confirm the staging strategy. The post-fix
    // patcher derives its temp path from `dirname(settingsPath)`.
    const src = readFileSync(
      join(PLUGIN_DIR, 'scripts', 'patch-claude-settings.ts'),
      'utf8',
    )
    expect(src).toContain('dirname(path)')
    expect(src).toContain('${path}.tmp.')
    // And the obsolete tmpdir-based staging must be gone.
    expect(src).not.toContain("mkdtempSync(join(tmpdir()")
    expect(src).not.toContain("mkdtempSync(tmpdir())")
  })
})

describe('default helper path resolution (M5)', () => {
  test('module exports patchSettingsFile importable under Bun (and resolved post-hook.ts exists)', async () => {
    const mod = await import('../../scripts/patch-claude-settings.js')
    expect(typeof mod.patchSettingsFile).toBe('function')
    // The default helper resolution kicks in only when --helper is omitted
    // (CLI path). For the unit test we just verify the sibling
    // post-hook.ts file is present at the path the resolver would land on.
    expect(existsSyncWrapper(POST_HOOK)).toBe(true)
  })
})

function existsSyncWrapper(p: string): boolean {
  try {
    readFileSync(p)
    return true
  } catch {
    return false
  }
}

describe('applyPatch (pure)', () => {
  test('handles missing hooks section', () => {
    const out = applyPatch(
      {},
      {
        settingsPath: '/tmp/x',
        chatId: '1',
        webhookUrl: 'http://x',
        helperPath: '/tmp/post-hook.ts',
      },
    )
    expect((out as Record<string, unknown>).hooks).toBeDefined()
  })

  test('removes markerless legacy entries that point at our post-hook.ts (regression)', () => {
    // settings.json hand-edited: marker stripped but the command still
    // points at our post-hook.ts helper. install must NOT leave both the
    // legacy entry and the new marked one (double-fire).
    const legacyCmd = `TELEGRAM_HOOK_CHAT_ID='1' bun '${POST_HOOK}'`
    const seed: Record<string, unknown> = {
      hooks: {
        PreToolUse: [
          { hooks: [{ type: 'command', command: legacyCmd }] },
        ],
        Stop: [
          { hooks: [{ type: 'command', command: legacyCmd }] },
        ],
      },
    }
    const out = applyPatch(seed, {
      settingsPath: '/tmp/x',
      chatId: '1',
      webhookUrl: 'http://x',
      helperPath: POST_HOOK,
    }) as { hooks: Record<string, Array<{ marker?: string; hooks?: Array<{ command?: string }> }>> }
    // Stop is a feeder event: the legacy entry is replaced by our marked one.
    const stop = out.hooks.Stop ?? []
    expect(stop.length).toBe(1)
    expect(stop[0]!.marker).toBe('dashi-channel-hook')
    expect(stop[0]!.hooks?.[0]?.command).toContain("TELEGRAM_WEBHOOK_URL='http://x'")
    expect(stop.find((e) => e.hooks?.[0]?.command === legacyCmd)).toBeUndefined()
    // PreToolUse is NOT a feeder event: the legacy entry is stripped and, with
    // no gate, nothing replaces it — the key is dropped entirely.
    expect(out.hooks.PreToolUse).toBeUndefined()
  })

  test('replaces previous dashi-channel-hook entry rather than appending', () => {
    let s: Record<string, unknown> = {}
    s = applyPatch(s, {
      settingsPath: '/tmp/x',
      chatId: '1',
      webhookUrl: 'http://old',
      helperPath: '/tmp/post-hook.ts',
    })
    s = applyPatch(s, {
      settingsPath: '/tmp/x',
      chatId: '1',
      webhookUrl: 'http://new',
      helperPath: '/tmp/post-hook.ts',
    })
    const hooks = (s as { hooks?: Record<string, Array<{ marker?: string; hooks?: Array<{ command?: string }> }>> }).hooks
    const stop = hooks?.Stop ?? []
    const ours = stop.filter((e) => e.marker === 'dashi-channel-hook')
    expect(ours.length).toBe(1)
    expect(ours[0]!.hooks?.[0]?.command).toContain('http://new')
    expect(ours[0]!.hooks?.[0]?.command).not.toContain('http://old')
  })

  type GateHooks = { hooks: Record<string, Array<{ marker?: string; matcher?: string; hooks?: Array<{ command?: string; timeout?: number }> }>> }

  test('permission gate: registers a PreToolUse gate entry FIRST, only on PreToolUse', () => {
    const out = applyPatch({}, {
      settingsPath: '/tmp/x',
      chatId: '164795011',
      webhookUrl: 'http://127.0.0.1:8093/hooks/agent',
      helperPath: '/p/scripts/post-hook.ts',
      permissionGateHelperPath: '/p/scripts/permission-gate-hook.ts',
    }) as GateHooks
    const pre = out.hooks.PreToolUse ?? []
    // Gate entry is first (and, in the narrow set, the ONLY PreToolUse entry —
    // the notification feeder no longer lands here).
    expect(pre[0]!.marker).toBe('dashi-permission-gate-hook')
    expect(pre[0]!.hooks?.[0]?.command).toContain('permission-gate-hook.ts')
    // Above the longest wait of the hook (570 s): a killed PreToolUse hook does not block the call.
    expect(pre[0]!.hooks?.[0]?.timeout).toBe(600)
    // Hands the bare origin (no /hooks/agent path) to the gate hook.
    expect(pre[0]!.hooks?.[0]?.command).toContain("TELEGRAM_WEBHOOK_URL='http://127.0.0.1:8093'")
    expect(pre[0]!.hooks?.[0]?.command).not.toContain('/hooks/agent')
    expect(pre.some((e) => e.marker === 'dashi-channel-hook')).toBe(false)
    // No gate entry leaks onto other events.
    for (const ev of ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'SessionEnd', 'Stop']) {
      expect((out.hooks[ev] ?? []).some((e) => e.marker === 'dashi-permission-gate-hook')).toBe(false)
    }
  })

  test('permission gate: never writes the bearer token', () => {
    const out = applyPatch({}, {
      settingsPath: '/tmp/x',
      chatId: '164795011',
      webhookUrl: 'http://127.0.0.1:8093',
      helperPath: '/p/post-hook.ts',
      permissionGateHelperPath: '/p/permission-gate-hook.ts',
      policyPath: '/p/policy.yaml',
    }) as GateHooks
    const cmd = out.hooks.PreToolUse![0]!.hooks![0]!.command!
    expect(cmd).not.toContain('TELEGRAM_WEBHOOK_TOKEN')
    expect(cmd).toContain("TELEGRAM_PERMISSION_POLICY_PATH='/p/policy.yaml'")
  })

  test('permission gate: re-run replaces the gate entry, no duplicates', () => {
    const opts = {
      settingsPath: '/tmp/x',
      chatId: '164795011',
      webhookUrl: 'http://127.0.0.1:8093',
      helperPath: '/p/post-hook.ts',
      permissionGateHelperPath: '/p/permission-gate-hook.ts',
    }
    let s = applyPatch({}, opts) as GateHooks
    s = applyPatch(s, opts) as GateHooks
    const gate = (s.hooks.PreToolUse ?? []).filter((e) => e.marker === 'dashi-permission-gate-hook')
    expect(gate.length).toBe(1)
  })

  test('without permissionGateHelperPath, no gate entry is added (default off)', () => {
    const out = applyPatch({}, {
      settingsPath: '/tmp/x',
      chatId: '1',
      webhookUrl: 'http://x',
      helperPath: '/p/post-hook.ts',
    }) as GateHooks
    expect((out.hooks.PreToolUse ?? []).some((e) => e.marker === 'dashi-permission-gate-hook')).toBe(false)
  })
})

function countPluginEntries(parsed: Record<string, unknown>): number {
  const hooks = parsed.hooks as Record<string, Array<{ marker?: string }>> | undefined
  if (!hooks) return 0
  let total = 0
  for (const arr of Object.values(hooks)) {
    if (!Array.isArray(arr)) continue
    total += arr.filter((e) => e?.marker === 'dashi-channel-hook').length
  }
  return total
}

describe('applyPatch (pure) — channel reminder', () => {
  test('registers the reminder hook on UserPromptSubmit only when reminderHelperPath set', () => {
    const out = applyPatch({}, {
      settingsPath: '/tmp/x',
      chatId: '164795011',
      webhookUrl: 'http://127.0.0.1:8093/hooks/agent',
      helperPath: '/p/scripts/post-hook.ts',
      reminderHelperPath: '/p/scripts/channel-reminder.ts',
    }) as { hooks: Record<string, Array<{ marker?: string; hooks?: Array<{ command?: string }> }>> }
    const ups = out.hooks.UserPromptSubmit ?? []
    const reminder = ups.find((e) => e.marker === 'dashi-channel-reminder-hook')
    expect(reminder).toBeDefined()
    expect(reminder!.hooks?.[0]?.command).toContain('channel-reminder.ts')
    expect(reminder!.hooks?.[0]?.command).toContain("CHAT_ID='164795011'")
    // Reminder must NOT appear on other events.
    for (const ev of ['SessionStart', 'PreToolUse', 'PostToolUse', 'Stop']) {
      expect((out.hooks[ev] ?? []).find((e) => e.marker === 'dashi-channel-reminder-hook')).toBeUndefined()
    }
  })

  test('absent reminderHelperPath → no reminder entry (back-compat)', () => {
    const out = applyPatch({}, {
      settingsPath: '/tmp/x',
      chatId: '1',
      webhookUrl: 'http://x',
      helperPath: '/p/post-hook.ts',
    }) as { hooks: Record<string, Array<{ marker?: string }>> }
    expect((out.hooks.UserPromptSubmit ?? []).find((e) => e.marker === 'dashi-channel-reminder-hook')).toBeUndefined()
  })

  test('bakes the resolved state root into the reminder command (fix-loop #5)', () => {
    const out = applyPatch({}, {
      settingsPath: '/tmp/x',
      chatId: '164795011',
      webhookUrl: 'http://127.0.0.1:8093/hooks/agent',
      helperPath: '/p/scripts/post-hook.ts',
      reminderHelperPath: '/p/scripts/channel-reminder.ts',
      reminderStateDir: '/home/u/.claude/channels/dashi-telegram-canary',
    }) as { hooks: Record<string, Array<{ marker?: string; hooks?: Array<{ command?: string }> }>> }
    const reminder = (out.hooks.UserPromptSubmit ?? []).find((e) => e.marker === 'dashi-channel-reminder-hook')
    const cmd = reminder!.hooks?.[0]?.command ?? ''
    // Inline env assignment survives env -i multichat spawns and default
    // installs where TELEGRAM_STATE_DIR is never exported.
    expect(cmd).toContain("TELEGRAM_STATE_DIR='/home/u/.claude/channels/dashi-telegram-canary'")
    // CHAT_ID stays first; the command still points at the helper.
    expect(cmd.indexOf('CHAT_ID=')).toBeLessThan(cmd.indexOf('TELEGRAM_STATE_DIR='))
    expect(cmd).toContain('channel-reminder.ts')
  })

  test('absent reminderStateDir → command has no TELEGRAM_STATE_DIR (back-compat)', () => {
    const out = applyPatch({}, {
      settingsPath: '/tmp/x',
      chatId: '1',
      webhookUrl: 'http://x',
      helperPath: '/p/post-hook.ts',
      reminderHelperPath: '/p/channel-reminder.ts',
    }) as { hooks: Record<string, Array<{ marker?: string; hooks?: Array<{ command?: string }> }>> }
    const reminder = (out.hooks.UserPromptSubmit ?? []).find((e) => e.marker === 'dashi-channel-reminder-hook')
    expect(reminder!.hooks?.[0]?.command).not.toContain('TELEGRAM_STATE_DIR=')
  })

  test('re-run replaces the reminder entry rather than duplicating', () => {
    const opts = {
      settingsPath: '/tmp/x', chatId: '1', webhookUrl: 'http://x',
      helperPath: '/p/post-hook.ts', reminderHelperPath: '/p/channel-reminder.ts',
    }
    let s: Record<string, unknown> = applyPatch({}, opts)
    s = applyPatch(s, opts)
    const ups = (s as { hooks: Record<string, Array<{ marker?: string }>> }).hooks.UserPromptSubmit ?? []
    expect(ups.filter((e) => e.marker === 'dashi-channel-reminder-hook').length).toBe(1)
  })
})

// ─────────────────────────────────────────────────────────────────────
// Review fix-loop 2026-07-09 SHOULD — wide-feeder narrowing detection
// ─────────────────────────────────────────────────────────────────────

describe('hasWideDashiFeeder', () => {
  test('detects an old wide install: dashi feeder on PreToolUse', async () => {
    const { hasWideDashiFeeder } = await import('../../scripts/patch-claude-settings.js')
    expect(
      hasWideDashiFeeder({
        hooks: {
          PreToolUse: [
            { marker: 'dashi-channel-hook', matcher: '.*', hooks: [{ type: 'command', command: 'bun post-hook.ts' }] },
          ],
        },
      }),
    ).toBe(true)
  })

  test('detects an unscoped PostToolUse feeder (marked or legacy markerless)', async () => {
    const { hasWideDashiFeeder } = await import('../../scripts/patch-claude-settings.js')
    expect(
      hasWideDashiFeeder({
        hooks: {
          PostToolUse: [
            { marker: 'dashi-channel-hook', matcher: '.*', hooks: [{ type: 'command', command: 'x' }] },
          ],
        },
      }),
    ).toBe(true)
    expect(
      hasWideDashiFeeder({
        hooks: {
          PostToolUse: [
            // legacy markerless entry pointing at our helper, no matcher
            { hooks: [{ type: 'command', command: `bun '${POST_HOOK}'` }] },
          ],
        },
      }),
    ).toBe(true)
  })

  test('a NARROW install (scoped PostToolUse, no PreToolUse feeder) is not flagged', async () => {
    const { hasWideDashiFeeder } = await import('../../scripts/patch-claude-settings.js')
    expect(
      hasWideDashiFeeder({
        hooks: {
          PostToolUse: [
            {
              marker: 'dashi-channel-hook',
              matcher: 'TaskCreate|TaskUpdate|TodoWrite',
              hooks: [{ type: 'command', command: 'x' }],
            },
          ],
          PreToolUse: [
            // the permission gate is NOT a feeder
            { marker: 'dashi-permission-gate-hook', matcher: '.*', hooks: [{ type: 'command', command: 'gate' }] },
          ],
        },
      }),
    ).toBe(false)
  })

  test('unrelated third-party hooks are not flagged', async () => {
    const { hasWideDashiFeeder } = await import('../../scripts/patch-claude-settings.js')
    expect(
      hasWideDashiFeeder({
        hooks: {
          PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: 'some-other-tool' }] }],
        },
      }),
    ).toBe(false)
  })
})

// ─────────────────────────────────────────────────────────────────────
// Live message feeders: the step stream (PreToolUse / PostToolUse / PreCompact)
// is opt-in, scoped to the tools that make a step and never blocks a tool call.
// ─────────────────────────────────────────────────────────────────────

const LIVE_MARKER = 'dashi-live-progress-hook'
const BASE_OPTS = {
  settingsPath: '/tmp/x',
  chatId: '1',
  webhookUrl: 'http://x',
  helperPath: '/tmp/post-hook.ts',
}

interface PatchedEntry {
  marker?: string
  matcher?: string
  hooks: Array<{ type: string; command: string; async?: boolean }>
}
type PatchedHooks = Record<string, PatchedEntry[] | undefined>

function patchedHooks(out: unknown): PatchedHooks {
  return (out as { hooks: PatchedHooks }).hooks
}

describe('applyPatch (pure) — live message feeders', () => {
  test('default: no step feeder on PreToolUse, no PreCompact, no MessageDisplay', () => {
    const hooks = patchedHooks(applyPatch({}, BASE_OPTS))
    expect(hooks.PreToolUse).toBeUndefined()
    expect(hooks.PreCompact).toBeUndefined()
    expect(hooks.MessageDisplay).toBeUndefined()
    expect(hooks.PostToolUse).toHaveLength(1)
  })

  test('liveProgress: scoped async step feeders on PreToolUse and PostToolUse, plus PreCompact', () => {
    const hooks = patchedHooks(applyPatch({}, { ...BASE_OPTS, liveProgress: true }))
    const pre = hooks.PreToolUse!
    expect(pre).toHaveLength(1)
    expect(pre[0]!.marker).toBe(LIVE_MARKER)
    expect(pre[0]!.hooks[0]!.async).toBe(true)
    expect(pre[0]!.hooks[0]!.command).toContain('/tmp/post-hook.ts')
    const matcher = pre[0]!.matcher!
    // Tools that make a step, and the channel tools that close a segment.
    for (const tool of ['Bash', 'Edit', 'Write', 'WebFetch', 'Agent', 'TaskCreate', 'mcp__.*']) {
      expect(matcher.split('|')).toContain(tool)
    }
    // Reads and lookups never spawn the feeder.
    for (const tool of ['Read', 'Grep', 'Glob', 'ToolSearch', '.*']) {
      expect(matcher.split('|')).not.toContain(tool)
    }

    // PostToolUse: the task feeder stays as it was; the live feeder covers the
    // rest, so no tool fires two feeders.
    const post = hooks.PostToolUse!
    expect(post).toHaveLength(2)
    expect(post[0]!.matcher).toBe('TaskCreate|TaskUpdate|TodoWrite')
    expect(post[0]!.hooks[0]!.async).toBeUndefined()
    expect(post[1]!.marker).toBe(LIVE_MARKER)
    expect(post[1]!.hooks[0]!.async).toBe(true)
    for (const tool of ['TaskCreate', 'TaskUpdate', 'TodoWrite']) {
      expect(post[1]!.matcher!.split('|')).not.toContain(tool)
    }
    expect(post[1]!.matcher!.split('|')).toContain('Bash')

    expect(hooks.PreCompact).toHaveLength(1)
    expect(hooks.PreCompact![0]!.marker).toBe(LIVE_MARKER)
    expect(hooks.PreCompact![0]!.hooks[0]!.async).toBe(true)
    expect(hooks.MessageDisplay).toBeUndefined()
    expect(JSON.stringify(hooks)).not.toContain('TELEGRAM_WEBHOOK_TOKEN')
  })

  test('liveSentences adds the MessageDisplay feeder, and only with the flag', () => {
    const hooks = patchedHooks(applyPatch({}, { ...BASE_OPTS, liveProgress: true, liveSentences: true }))
    expect(hooks.MessageDisplay).toHaveLength(1)
    expect(hooks.MessageDisplay![0]!.marker).toBe(LIVE_MARKER)
    expect(hooks.MessageDisplay![0]!.hooks[0]!.async).toBe(true)
  })

  test('the permission gate stays first on PreToolUse', () => {
    const hooks = patchedHooks(
      applyPatch({}, { ...BASE_OPTS, liveProgress: true, permissionGateHelperPath: '/tmp/gate.ts' }),
    )
    expect(hooks.PreToolUse!.map((e) => e.marker)).toEqual(['dashi-permission-gate-hook', LIVE_MARKER])
  })

  test('a re-run replaces the live feeders; a run without the flag removes them', () => {
    const opts = { ...BASE_OPTS, liveProgress: true, liveSentences: true }
    const once = applyPatch({}, opts)
    const twice = applyPatch(once, opts)
    expect(twice).toEqual(once)
    const off = patchedHooks(applyPatch(twice, BASE_OPTS))
    expect(off.PreToolUse).toBeUndefined()
    expect(off.PreCompact).toBeUndefined()
    expect(off.MessageDisplay).toBeUndefined()
    expect(off.PostToolUse).toHaveLength(1)
  })

  test('unrelated hooks on the live events survive', () => {
    const foreign = { matcher: 'Bash', hooks: [{ type: 'command' as const, command: 'other-tool' }] }
    const hooks = patchedHooks(
      applyPatch({ hooks: { PreToolUse: [foreign], PreCompact: [foreign] } }, { ...BASE_OPTS, liveProgress: true }),
    )
    expect(hooks.PreToolUse![0]).toEqual(foreign)
    expect(hooks.PreCompact![0]).toEqual(foreign)
  })

  test('a live step feeder is not reported as an old wide install', async () => {
    const { hasWideDashiFeeder } = await import('../../scripts/patch-claude-settings.js')
    expect(hasWideDashiFeeder(applyPatch({}, { ...BASE_OPTS, liveProgress: true }))).toBe(false)
  })
})

describe('install-hooks.sh — live message flags', () => {
  test('--live-progress registers the step feeders; --live-sentences adds MessageDisplay', () => {
    expect(runInstall(['--live-progress']).code).toBe(0)
    let hooks = patchedHooks(readJson())
    expect(hooks.PreToolUse![0]!.marker).toBe(LIVE_MARKER)
    expect(hooks.MessageDisplay).toBeUndefined()

    expect(runInstall(['--live-progress', '--live-sentences']).code).toBe(0)
    hooks = patchedHooks(readJson())
    expect(hooks.MessageDisplay![0]!.marker).toBe(LIVE_MARKER)
  })

  test('live_phrase.enabled in the plugin config registers the step feeders with the lookups on top', () => {
    const stateDir = join(tmp, 'state')
    mkdirSync(stateDir)
    const install = (config: unknown): ReturnType<typeof patchedHooks> => {
      writeFileSync(join(stateDir, 'config.json'), JSON.stringify(config))
      expect(runInstall([], { TELEGRAM_STATE_DIR: stateDir }).code).toBe(0)
      return patchedHooks(readJson())
    }
    const live = install({ live_progress: { enabled: true } })
    expect(live.PreToolUse![0]!.matcher).not.toContain('Read')

    const both = install({ live_progress: { enabled: true }, live_phrase: { enabled: true } })
    expect(both.PreToolUse).toHaveLength(1)
    expect(both.PreToolUse![0]!.matcher).toBe(`Read|Grep|Glob|${live.PreToolUse![0]!.matcher}`)
    expect(both.PreToolUse![0]!.hooks[0]!.async).toBe(true)

    const phrase = install({ live_phrase: { enabled: true } })
    expect(phrase.PreToolUse).toEqual(both.PreToolUse!)
    expect(phrase.PostToolUse!.map((e) => e.matcher)).toEqual(both.PostToolUse!.map((e) => e.matcher))
    expect(phrase.PreCompact!.map((e) => [e.marker, e.hooks[0]!.async])).toEqual([[LIVE_MARKER, true]])
    expect(phrase.MessageDisplay).toBeUndefined()

    const off = install({ live_phrase: { enabled: false } })
    expect([off.PreToolUse, off.PreCompact]).toEqual([undefined, undefined])
  })

  test('a config file named only in the .env of the plugin is the one that counts', () => {
    const stateDir = join(tmp, 'state')
    mkdirSync(stateDir)
    const file = join(tmp, 'other.json')
    writeFileSync(join(stateDir, '.env'), `TELEGRAM_CONFIG_FILE=${file}\n`)
    writeFileSync(join(stateDir, 'config.json'), JSON.stringify({ live_progress: { enabled: true } }))
    writeFileSync(file, JSON.stringify({ live_phrase: { enabled: true } }))
    expect(runInstall([], { TELEGRAM_STATE_DIR: stateDir }).code).toBe(0)
    const hooks = patchedHooks(readJson())
    expect(hooks.PreToolUse![0]!.matcher).toStartWith('Read|Grep|Glob|')
    expect(hooks.PreCompact).toHaveLength(1)

    writeFileSync(file, '{}')
    expect(runInstall([], { TELEGRAM_STATE_DIR: stateDir }).code).toBe(0)
    expect(patchedHooks(readJson()).PreToolUse).toBeUndefined()
  })

  test('topics subscribe to all starts and failures without duplicating task completions', () => {
    const stateDir = join(tmp, 'state')
    mkdirSync(stateDir)
    writeFileSync(join(stateDir, 'config.json'), JSON.stringify({ live_phrase: { enabled: true, topics: [
      { name: 'data', phrase: 'Working on data', tools: ['Custom.Tool*', '*Output', 'Task*'] },
    ] } }))
    expect(runInstall([], { TELEGRAM_STATE_DIR: stateDir }).code).toBe(0)
    const hooks = patchedHooks(readJson())
    const pre = new RegExp(hooks.PreToolUse?.[0]?.matcher ?? '(?!)')
    const post = new RegExp(hooks.PostToolUse?.[1]?.matcher ?? '(?!)')
    const failure = new RegExp(hooks.PostToolUseFailure?.[0]?.matcher ?? '(?!)')
    for (const matcher of [pre, post, failure]) {
      expect(matcher.test('Custom.ToolStart')).toBe(true)
      expect(matcher.test('TaskOutput')).toBe(true)
      expect(matcher.test('UnconfiguredTool')).toBe(true)
    }
    expect(pre.test('TaskCreate')).toBe(true)
    expect(post.test('TaskCreate')).toBe(false)
    expect(failure.test('TaskCreate')).toBe(true)
  })

  test('the reminder is told the config file of the plugin, and only with the live phrase on', () => {
    const stateDir = join(tmp, 'state')
    mkdirSync(stateDir)
    const file = join(tmp, "it's config.json")
    const commands = (config: unknown): string => {
      writeFileSync(file, JSON.stringify(config))
      expect(runInstall([], { TELEGRAM_STATE_DIR: stateDir, TELEGRAM_CONFIG_FILE: file }).code).toBe(0)
      return patchedHooks(readJson()).UserPromptSubmit!.flatMap((e) => e.hooks.map((h) => h.command)).join('\n')
    }
    expect(commands({ live_phrase: { enabled: true } })).toContain(`TELEGRAM_CONFIG_FILE='${file.replace("'", "'\\''")}'`)
    expect(commands({})).not.toContain('TELEGRAM_CONFIG_FILE')
  })

  test('without a flag the plugin config decides: live_progress.enabled keeps the step feeders', () => {
    const stateDir = join(tmp, 'state')
    mkdirSync(stateDir)
    writeFileSync(join(stateDir, 'config.json'), JSON.stringify({ live_progress: { enabled: true } }))
    expect(runInstall([], { TELEGRAM_STATE_DIR: stateDir }).code).toBe(0)
    expect(patchedHooks(readJson()).PreToolUse![0]!.marker).toBe(LIVE_MARKER)

    // --no-live-progress wins over the config.
    expect(runInstall(['--no-live-progress'], { TELEGRAM_STATE_DIR: stateDir }).code).toBe(0)
    expect(patchedHooks(readJson()).PreToolUse).toBeUndefined()

    writeFileSync(join(stateDir, 'config.json'), JSON.stringify({ live_progress: { enabled: false } }))
    expect(runInstall([], { TELEGRAM_STATE_DIR: stateDir }).code).toBe(0)
    expect(patchedHooks(readJson()).PreToolUse).toBeUndefined()
  })
})

// ─────────────────────────────────────────────────────────────────────
// Review 4bfc. B5: on the two events the live message added, the installer
// touches only entries that carry its own marker. N3: a re-run keeps an
// explicit opt-in to sentences. B4: a live feeder marks its payloads.
// ─────────────────────────────────────────────────────────────────────

describe('applyPatch (pure) — only our own entries on the live-only events (B5)', () => {
  // Somebody else's hook whose helper happens to be called post-hook.ts too.
  const foreignSameName = {
    hooks: [{ type: 'command' as const, command: 'bun /opt/other-product/post-hook.ts' }],
  }

  test('a default install keeps an unrelated MessageDisplay / PreCompact hook with the same helper name', () => {
    const hooks = patchedHooks(
      applyPatch({ hooks: { MessageDisplay: [foreignSameName], PreCompact: [foreignSameName] } }, BASE_OPTS),
    )
    expect(hooks.MessageDisplay).toEqual([foreignSameName])
    expect(hooks.PreCompact).toEqual([foreignSameName])
  })

  test('with the live message on it stays next to our feeder, and removal takes only ours', () => {
    const on = applyPatch(
      { hooks: { MessageDisplay: [foreignSameName], PreCompact: [foreignSameName] } },
      { ...BASE_OPTS, liveProgress: true, liveSentences: true },
    )
    expect(patchedHooks(on).MessageDisplay!.map((e) => e.marker)).toEqual([undefined, LIVE_MARKER])
    expect(patchedHooks(on).PreCompact!.map((e) => e.marker)).toEqual([undefined, LIVE_MARKER])
    const off = patchedHooks(applyPatch(on, BASE_OPTS))
    expect(off.MessageDisplay).toEqual([foreignSameName])
    expect(off.PreCompact).toEqual([foreignSameName])
  })

  test('with the feature off the two events are not touched at all', () => {
    const before = {
      hooks: {
        MessageDisplay: [foreignSameName, { marker: 'someone-else', hooks: [] }],
        PreCompact: [foreignSameName],
      },
    }
    const after = patchedHooks(applyPatch(before, BASE_OPTS))
    expect(after.MessageDisplay).toEqual(before.hooks.MessageDisplay)
    expect(after.PreCompact).toEqual(before.hooks.PreCompact)
  })
})

describe('applyPatch (pure) — the sentence opt-in on a re-run (N3)', () => {
  test('a re-run without the sentence flag keeps an earlier explicit opt-in', () => {
    const once = applyPatch({}, { ...BASE_OPTS, liveProgress: true, liveSentences: true })
    const again = patchedHooks(applyPatch(once, { ...BASE_OPTS, liveProgress: true }))
    expect(again.MessageDisplay).toHaveLength(1)
    expect(again.MessageDisplay![0]!.marker).toBe(LIVE_MARKER)
  })

  test('without an earlier opt-in a re-run installs no MessageDisplay hook', () => {
    const once = applyPatch({}, { ...BASE_OPTS, liveProgress: true })
    expect(patchedHooks(applyPatch(once, { ...BASE_OPTS, liveProgress: true })).MessageDisplay).toBeUndefined()
  })

  test('an explicit no removes it; so does switching the live message off', () => {
    const once = applyPatch({}, { ...BASE_OPTS, liveProgress: true, liveSentences: true })
    expect(
      patchedHooks(applyPatch(once, { ...BASE_OPTS, liveProgress: true, liveSentences: false })).MessageDisplay,
    ).toBeUndefined()
    expect(patchedHooks(applyPatch(once, BASE_OPTS)).MessageDisplay).toBeUndefined()
  })
})

describe('applyPatch (pure) — a live feeder marks its payloads (B4)', () => {
  test('every live entry sets the source, the ordinary feeders do not', () => {
    const hooks = patchedHooks(applyPatch({}, { ...BASE_OPTS, liveProgress: true, liveSentences: true }))
    for (const event of ['PreToolUse', 'PostToolUse', 'PreCompact', 'MessageDisplay']) {
      for (const entry of hooks[event] ?? []) {
        const command = entry.hooks[0]!.command
        expect(command.includes("TELEGRAM_HOOK_SOURCE='live'")).toBe(entry.marker === LIVE_MARKER)
      }
    }
    expect(hooks.Stop![0]!.hooks[0]!.command).not.toContain('TELEGRAM_HOOK_SOURCE')
  })
})

describe('install-hooks.sh — the sentence flag is experimental and survives a re-run (N3)', () => {
  test('a config-driven re-run keeps the MessageDisplay hook; --no-live-sentences removes it', () => {
    const stateDir = join(tmp, 'state')
    mkdirSync(stateDir)
    writeFileSync(join(stateDir, 'config.json'), JSON.stringify({ live_progress: { enabled: true } }))
    const env = { TELEGRAM_STATE_DIR: stateDir }

    // Without the flag: no MessageDisplay hook.
    expect(runInstall([], env).code).toBe(0)
    expect(patchedHooks(readJson()).MessageDisplay).toBeUndefined()

    expect(runInstall(['--live-sentences'], env).code).toBe(0)
    expect(patchedHooks(readJson()).MessageDisplay![0]!.marker).toBe(LIVE_MARKER)
    // The re-run the installer docs describe: same arguments, no live flags.
    expect(runInstall([], env).code).toBe(0)
    expect(patchedHooks(readJson()).MessageDisplay![0]!.marker).toBe(LIVE_MARKER)

    expect(runInstall(['--no-live-sentences'], env).code).toBe(0)
    expect(patchedHooks(readJson()).MessageDisplay).toBeUndefined()
    expect(patchedHooks(readJson()).PreToolUse![0]!.marker).toBe(LIVE_MARKER)
  })

  test('the help marks --live-sentences as experimental', () => {
    const help = spawnSync('bash', [INSTALL_SH, '--help'], { encoding: 'utf8' })
    expect(help.status).toBe(0)
    expect(help.stdout).toMatch(/--live-sentences.*experimental/i)
  })
})

// An entry is ours by our marker or by the exact path of our helper script,
// never by the file name: other people's hooks may well be called the same.
describe('applyPatch — only our own hooks are removed', () => {
  const ours = (name: string): string => join(PLUGIN_DIR, 'scripts', name)
  const opts = {
    settingsPath: '/tmp/x',
    chatId: '1',
    webhookUrl: 'http://127.0.0.1:8089/hooks/agent',
    helperPath: POST_HOOK,
  }
  const gate = { ...opts, permissionGateHelperPath: ours('permission-gate-hook.ts') }
  const ask = { ...opts, permissionRequestHelperPath: ours('permission-request-hook.ts') }

  interface Group {
    marker?: string
    matcher?: string
    description?: string
    hooks: Array<{ type: 'command'; command: string; timeout?: number }>
  }
  type Out = { hooks: Record<string, Group[] | undefined> }
  const patch = (s: unknown, o: Parameters<typeof applyPatch>[1]): Out => applyPatch(s as never, o) as Out
  const run = (command: string): { type: 'command'; command: string } => ({ type: 'command', command })
  const commands = (groups: Group[] | undefined): string[] =>
    (groups ?? []).flatMap((g) => g.hooks.map((h) => h.command))

  test('an unmarked vendor script with the name of ours survives every run', () => {
    const vendor = (name: string): Group => ({ hooks: [run(`bun /opt/vendor/${name}`)] })
    const seed = {
      hooks: {
        Stop: [vendor('post-hook.ts')],
        PreToolUse: [vendor('post-hook.ts'), vendor('permission-gate-hook.ts')],
        PermissionRequest: [vendor('permission-request-hook.ts')],
      },
    }
    let s = patch(seed, { ...gate, permissionRequestHelperPath: ask.permissionRequestHelperPath })
    for (const o of [opts, gate, ask, { ...opts, removePermissionRequest: true }]) s = patch(s, o)
    expect(commands(s.hooks.Stop)).toContain('bun /opt/vendor/post-hook.ts')
    expect(commands(s.hooks.PreToolUse)).toContain('bun /opt/vendor/post-hook.ts')
    expect(commands(s.hooks.PreToolUse)).toContain('bun /opt/vendor/permission-gate-hook.ts')
    expect(commands(s.hooks.PermissionRequest)).toEqual(['bun /opt/vendor/permission-request-hook.ts'])
  })

  test('a command next to ours keeps its matcher and fields; a rerun changes nothing', () => {
    const mixed: Group = {
      matcher: 'Bash',
      description: 'mine',
      hooks: [run('audit.sh'), run(`bun '${POST_HOOK}'`)],
    }
    const first = patch({ hooks: { PreToolUse: [mixed], Stop: [mixed] } }, opts)
    const kept = { matcher: 'Bash', description: 'mine', hooks: [run('audit.sh')] }
    expect(first.hooks.PreToolUse).toEqual([kept])
    expect(first.hooks.Stop).toHaveLength(2)
    expect(first.hooks.Stop![0]).toEqual(kept)
    expect(patch(first, opts)).toEqual(first)
  })

  test('a command added into our marked group survives, and the group is no longer taken for ours', () => {
    const first = patch({}, { ...gate, permissionRequestHelperPath: ask.permissionRequestHelperPath })
    for (const event of ['PreToolUse', 'Stop', 'PermissionRequest']) {
      first.hooks[event]![0]!.hooks.push(run('audit.sh'))
    }
    const all = { ...gate, permissionRequestHelperPath: ask.permissionRequestHelperPath }
    const second = patch(first, all)
    for (const event of ['PreToolUse', 'Stop', 'PermissionRequest']) {
      const groups = second.hooks[event]!
      expect(groups).toHaveLength(2)
      expect(commands(groups).filter((c) => c === 'audit.sh')).toHaveLength(1)
      expect(groups.filter((g) => g.marker !== undefined)).toHaveLength(1)
    }
    expect(second.hooks.PreToolUse!.find((g) => g.marker === undefined)!.matcher).toBe('.*')
    expect(patch(second, all)).toEqual(second)
  })

  test('a marked entry from an old plugin directory is replaced, its neighbour stays', () => {
    const old: Group = {
      marker: 'dashi-channel-hook',
      hooks: [run("bun '/old/place/post-hook.ts'"), run('audit.sh')],
    }
    const out = patch({ hooks: { Stop: [old] } }, opts)
    expect(commands(out.hooks.Stop)).toEqual(['audit.sh', expect.stringContaining(POST_HOOK)])
  })

  test('an unmarked entry of an earlier version at the same path is replaced, not duplicated', () => {
    for (const command of [
      `TELEGRAM_HOOK_CHAT_ID='1' bun '${POST_HOOK}'`,
      `bun "${POST_HOOK}"`,
      `bun ${POST_HOOK}`,
    ]) {
      const out = patch({ hooks: { Stop: [{ hooks: [run(command)] }] } }, opts)
      expect(out.hooks.Stop).toHaveLength(1)
      expect(out.hooks.Stop![0]!.marker).toBe('dashi-channel-hook')
    }
    // A directory with a space and a quote in its name, as the installer writes it.
    const odd = { ...opts, helperPath: "/srv/it's here/post-hook.ts" }
    const bare = patch({}, odd)
    for (const groups of Object.values(bare.hooks)) for (const g of groups ?? []) delete g.marker
    expect(patch(bare, odd).hooks.Stop).toHaveLength(1)
  })

  test('install-hooks.sh, twice over a settings file with foreign hooks', () => {
    writeFileSync(
      settings,
      JSON.stringify({
        hooks: {
          PermissionRequest: [{ hooks: [run('bun /opt/vendor/permission-request-hook.ts')] }],
          Stop: [{ hooks: [run(`bun ${POST_HOOK}`), run('audit.sh')] }],
        },
      }),
    )
    expect(runInstall(['--permission-request']).code).toBe(0)
    const first = readJson() as unknown as Out
    expect(runInstall(['--permission-request']).code).toBe(0)
    expect(readJson()).toEqual(first as unknown as Record<string, unknown>)
    expect(commands(first.hooks.PermissionRequest)[0]).toBe('bun /opt/vendor/permission-request-hook.ts')
    expect(commands(first.hooks.PermissionRequest)).toHaveLength(2)
    expect(commands(first.hooks.Stop)).toContain('audit.sh')
    expect(commands(first.hooks.Stop).filter((c) => c.includes('post-hook.ts'))).toHaveLength(1)
  })

  test('a vendor feeder with the name of ours is not reported as our wide install', async () => {
    const { hasWideDashiFeeder } = await import('../../scripts/patch-claude-settings.js')
    expect(
      hasWideDashiFeeder({ hooks: { PreToolUse: [{ hooks: [run('bun /opt/vendor/post-hook.ts')] }] } }),
    ).toBe(false)
    expect(hasWideDashiFeeder({ hooks: { PreToolUse: [{ hooks: [run(`bun ${POST_HOOK}`)] }] } })).toBe(true)
  })
})
