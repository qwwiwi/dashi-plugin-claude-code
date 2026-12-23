import { describe, expect, test } from 'bun:test'
import * as doctor from './doctor.ts'
import { dirname, join, resolve } from 'path'
import { readFileSync, existsSync, mkdtempSync, writeFileSync, rmSync, mkdirSync, chmodSync, utimesSync } from 'fs'
import { tmpdir } from 'os'
import { spawnSync } from 'child_process'
import { applyPatch } from '../../../plugin/scripts/patch-claude-settings.ts'
import {
  checkMirror,
  resolveDoctorConfig,
  checkAllowlist,
  pluginVersionReport,
  versionCheck,
  checkProgressSurfaces,
  findEnclosingClaudeMd,
  checkFleet,
  envValue,
  hookPortsInSettings,
  parseUnitFile,
  type FleetAgent,
  checkCommsConsistency,
  checkPermissionGate,
  checkSettingsHooks,
  checkVersion,
  checkWorkspacePlacement,
  classifyQueue,
  cmpSemver,
  detectAuthExpired,
  detectCrashLoop,
  detectListening,
  detectOS,
  detectWelcomeHang,
  MIN_BUN,
  MIN_CLAUDE,
  parseEnvList,
  parseSemver,
  redact,
  redactCheck,
  renderReport,
  sameTree,
  worstStatus,
  type Check,
  // 2026-06-09 deep checks (multi-agent / multichat / gate / bind / hygiene)
  selectHookProfile,
  resolveSettingsPath,
  resolveEffectivePluginDir,
  findMatchingRuntime,
  extractEnvAssignment,
  parseListeners,
  checkWebhookBind,
  checkEnvFileMode,
  checkSharedSettingsClean,
  extractConfirmOverrides,
  extractTopLevelScalar,
  checkPermissionPolicy,
  extractChatPolicies,
  checkMultichatMirror,
  checkMultichatDirs,
  checkSpawnChatShell,
  matchAgentForPlugin,
  // 2026-06-10 permission-gate hardening (incident lock + safe liveness probe)
  checkPermissionEndpoint,
} from './doctor.ts'

/** A settings hook entry with a runnable command (what install-hooks writes). */
const hookEntry = (marker: string) => ({ marker, hooks: [{ type: 'command', command: "bun 'scripts/post-hook.ts'" }] })
/** A fileExists stub that reports everything present (gate hardening tests don't probe disk). */
const existsSync0 = (_p: string): boolean => true

describe('detectOS', () => {
  test('maps node platform strings', () => {
    expect(detectOS('linux')).toBe('linux')
    expect(detectOS('darwin')).toBe('macos')
    expect(detectOS('win32')).toBe('other')
  })
})

describe('redact — no secret survives the report', () => {
  test('masks a telegram bot token (bare and in an assignment)', () => {
    expect(redact('saw 8338508613:AAH1234567890abcdefghijklmnopqrstuvw here')).toContain('<bot-token>')
    const assigned = redact('TELEGRAM_BOT_TOKEN=8338508613:AAH1234567890abcdefghijklmnopqrstuvw')
    expect(assigned).not.toContain('AAH1234567890')
  })
  test('masks groq, openai, bearer and ip', () => {
    expect(redact('gsk_abcdefghijklmnopqrstuvwxyz0123')).toContain('<groq-key>')
    expect(redact('sk-proj-abcdefghijklmnopqrst')).toContain('<api-key>')
    expect(redact('Authorization: Bearer abcdef.ghijk-lmnop')).toContain('Bearer <redacted>')
    expect(redact('listening on 100.104.191.127')).toContain('<ip>')
  })
  test('masks Loore keys, bare', () => {
    for (const key of ['loore_live_FAKEfake0000', 'loore_mgmt_FAKEfake0000']) {
      expect(redact(`saw ${key} here`)).toBe('saw <loore-key> here')
    }
  })
  test('masks quoted secret values with spaces/commas/newlines (review P1)', () => {
    expect(redact('PASSWORD="abc def"')).not.toContain('abc def')
    expect(redact('PASSWORD="abc,def"')).not.toContain('abc,def')
    expect(redact('"MY_SECRET":"abc def"')).not.toContain('abc def')
    expect(redact('PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\nMIIabc\n-----END-----"')).not.toContain('MIIabc')
  })
  test('leaves ordinary text untouched', () => {
    expect(redact('the channel is listening')).toBe('the channel is listening')
  })
})

describe('sameTree — path boundary aware', () => {
  test('identical and nested trees match', () => {
    expect(sameTree('/srv/agent/plugin', '/srv/agent/plugin')).toBe(true)
    expect(sameTree('/srv/agent/plugin/sub', '/srv/agent/plugin')).toBe(true)
    expect(sameTree('/srv/agent/plugin/', '/srv/agent/plugin')).toBe(true)
  })
  test('sibling paths do NOT match (review P2)', () => {
    expect(sameTree('/srv/agent/plugin', '/srv/agent/plugin-old')).toBe(false)
  })
})

describe('semver', () => {
  test('parses x.y.z and x.y', () => {
    expect(parseSemver('2.1.161')).toEqual([2, 1, 161])
    expect(parseSemver('bun 1.3.14')).toEqual([1, 3, 14])
    expect(parseSemver('no version here')).toBeNull()
  })
  test('compares', () => {
    expect(cmpSemver([2, 1, 0], [2, 1, 0])).toBe(0)
    expect(cmpSemver([2, 0, 9], [2, 1, 0])).toBeLessThan(0)
    expect(cmpSemver([2, 1, 5], [2, 1, 0])).toBeGreaterThan(0)
  })
  test('checkVersion passes at and above the floor, fails below', () => {
    expect(checkVersion('c', 'claude', '2.1.0', MIN_CLAUDE).status).toBe('pass')
    expect(checkVersion('c', 'claude', '2.5.3', MIN_CLAUDE).status).toBe('pass')
    expect(checkVersion('c', 'claude', '2.0.9', MIN_CLAUDE).status).toBe('fail')
    expect(checkVersion('b', 'bun', '1.3.8', MIN_BUN).status).toBe('fail')
    expect(checkVersion('b', 'bun', '1.3.9', MIN_BUN).status).toBe('pass')
  })
  test('checkVersion fails on unparseable output without leaking it raw', () => {
    const c = checkVersion('c', 'claude', 'command not found: claude', MIN_CLAUDE)
    expect(c.status).toBe('fail')
  })
})

describe('findEnclosingClaudeMd / workspace placement', () => {
  const fs = (present: string[]) => (p: string) => present.includes(p)

  test('finds CLAUDE.md walking up', () => {
    const present = ['/home/u/.claude-lab/a/.claude/CLAUDE.md']
    const found = findEnclosingClaudeMd('/home/u/.claude-lab/a/.claude/dashi-plugin-claude-code/plugin', fs(present))
    expect(found).toBe('/home/u/.claude-lab/a/.claude/CLAUDE.md')
  })
  test('passes when plugin is under .claude with CLAUDE.md', () => {
    const present = ['/home/u/.claude-lab/a/.claude/CLAUDE.md']
    const c = checkWorkspacePlacement('/home/u/.claude-lab/a/.claude/dashi-plugin-claude-code/plugin', fs(present))
    expect(c.status).toBe('pass')
  })
  test('fails when no CLAUDE.md anywhere above (identity drift)', () => {
    const c = checkWorkspacePlacement('/home/u/projects/dashi-plugin-claude-code/plugin', fs([]))
    expect(c.status).toBe('fail')
    expect(c.fix).toContain('identity')
  })
  test('warns when CLAUDE.md exists but plugin is outside .claude', () => {
    const present = ['/home/u/projects/CLAUDE.md']
    const c = checkWorkspacePlacement('/home/u/projects/dashi-plugin-claude-code/plugin', fs(present))
    expect(c.status).toBe('warn')
  })
})

describe('checkSettingsHooks', () => {
  const good = {
    hooks: {
      SessionStart: [hookEntry('dashi-channel-hook')],
      UserPromptSubmit: [hookEntry('dashi-channel-hook'), { ...hookEntry('dashi-channel-reminder-hook'), hooks: [{ command: 'bun channel-reminder.ts' }] }],
      SessionEnd: [hookEntry('dashi-channel-hook')],
      PostToolUse: [{ ...hookEntry('dashi-channel-hook'), matcher: 'TaskCreate|TaskUpdate|TodoWrite' }],
      Stop: [hookEntry('dashi-channel-hook'), hookEntry('dashi-channel-fallback-reply')],
    },
  }

  test('all five events present → pass, fallback present → pass', () => {
    const checks = checkSettingsHooks(good)
    const byId = Object.fromEntries(checks.map((c) => [c.id, c.status]))
    expect(byId['settings-no-token']).toBe('pass')
    for (const ev of ['SessionStart', 'UserPromptSubmit', 'SessionEnd', 'PostToolUse', 'Stop']) {
      expect(byId[`hook-${ev}`]).toBe('pass')
    }
    expect(byId['fallback-reply-hook']).toBe('pass')
  })

  test('missing event → warn for that event only', () => {
    const partial = { hooks: { ...good.hooks, PostToolUse: [] } }
    const post = checkSettingsHooks(partial).find((c) => c.id === 'hook-PostToolUse')
    expect(post?.status).toBe('warn')
  })

  test('marker present but NO command → warn (hook would never fire)', () => {
    const markerOnly = { hooks: { ...good.hooks, Stop: [{ marker: 'dashi-channel-hook' }, hookEntry('dashi-channel-fallback-reply')] } }
    const stop = checkSettingsHooks(markerOnly).find((c) => c.id === 'hook-Stop')
    expect(stop?.status).toBe('warn')
    expect(stop?.detail).toContain('no runnable command')
  })

  test('webhook token in settings → FAIL', () => {
    const leaked = { hooks: good.hooks, env: { TELEGRAM_WEBHOOK_TOKEN: 'secret' } }
    expect(checkSettingsHooks(leaked).find((c) => c.id === 'settings-no-token')?.status).toBe('fail')
  })

  test('secret-shaped value under a DIFFERENT key → FAIL (shape detection)', () => {
    const leaked = { hooks: good.hooks, custom: { MY_API_KEY: 'gsk_abcdefghijklmnopqrstuvwxyz0123' } }
    expect(checkSettingsHooks(leaked).find((c) => c.id === 'settings-no-token')?.status).toBe('fail')
  })

  test('canonical install-hooks command with loopback webhook URL → PASS (no IP false positive)', () => {
    // install-hooks.sh writes exactly this shape into every correct setup;
    // the leak check must not flag the 127.0.0.1 webhook URL as a secret.
    const canonical = {
      hooks: {
        ...good.hooks,
        Stop: [
          {
            marker: 'dashi-channel-hook',
            hooks: [
              {
                type: 'command',
                command:
                  "TELEGRAM_HOOK_CHAT_ID='164795011' TELEGRAM_HOOK_AGENT_ID='arthas' TELEGRAM_WEBHOOK_URL='http://127.0.0.1:8103/hooks/agent' bun '/srv/agent/.claude/jarvis-channel/plugin/scripts/post-hook.ts'",
              },
            ],
          },
          hookEntry('dashi-channel-fallback-reply'),
        ],
      },
    }
    expect(checkSettingsHooks(canonical).find((c) => c.id === 'settings-no-token')?.status).toBe('pass')
  })

  test('bot token in a hook command → still FAIL with strict secret rules', () => {
    const leaked = {
      hooks: {
        ...good.hooks,
        Stop: [
          {
            marker: 'dashi-channel-hook',
            hooks: [
              {
                type: 'command',
                command: "TELEGRAM_BOT_TOKEN='8338508613:AAH1234567890abcdefghijklmnopqrstuvw' bun 'scripts/post-hook.ts'",
              },
            ],
          },
        ],
      },
    }
    expect(checkSettingsHooks(leaked).find((c) => c.id === 'settings-no-token')?.status).toBe('fail')
  })

  test('no fallback hook → warn', () => {
    const noFallback = { hooks: { ...good.hooks, Stop: [hookEntry('dashi-channel-hook')] } }
    expect(checkSettingsHooks(noFallback).find((c) => c.id === 'fallback-reply-hook')?.status).toBe('warn')
  })
})

describe('checkPermissionGate', () => {
  const gateEntry = {
    marker: 'dashi-permission-gate-hook',
    matcher: '.*',
    hooks: [{ type: 'command', command: "CHAT_ID='164795011' TELEGRAM_WEBHOOK_URL='http://127.0.0.1:8093' bun '/p/scripts/permission-gate-hook.ts'" }],
  }

  test('no gate hook → skip (optional feature off)', () => {
    const checks = checkPermissionGate({ hooks: { PreToolUse: [hookEntry('dashi-channel-hook')] } })
    expect(checks).toHaveLength(1)
    expect(checks[0]!.status).toBe('skip')
  })

  test('gate registered + bypassPermissions → pass on both', () => {
    const checks = checkPermissionGate({
      permissions: { defaultMode: 'bypassPermissions' },
      hooks: { PreToolUse: [gateEntry, hookEntry('dashi-channel-hook')] },
    })
    const byId = Object.fromEntries(checks.map((c) => [c.id, c.status]))
    expect(byId['permission-gate']).toBe('pass')
    expect(byId['permission-gate-mode']).toBe('pass')
  })

  test('gate registered but mode not bypassPermissions → warn (native prompts wedge)', () => {
    const checks = checkPermissionGate({ hooks: { PreToolUse: [gateEntry] } })
    expect(checks.find((c) => c.id === 'permission-gate-mode')?.status).toBe('warn')
  })

  test('bearer token in the gate command → FAIL', () => {
    const leaked = {
      hooks: { PreToolUse: [{
        marker: 'dashi-permission-gate-hook',
        matcher: '.*',
        hooks: [{ type: 'command', command: "TELEGRAM_WEBHOOK_TOKEN='abc' bun '/p/scripts/permission-gate-hook.ts'" }],
      }] },
    }
    expect(checkPermissionGate(leaked).find((c) => c.id === 'permission-gate-token')?.status).toBe('fail')
  })

  test('gate marker present but command does not point at the helper → warn', () => {
    const bogus = {
      hooks: { PreToolUse: [{
        marker: 'dashi-permission-gate-hook',
        matcher: '.*',
        hooks: [{ type: 'command', command: "bun '/p/scripts/post-hook.ts'" }],
      }] },
    }
    expect(checkPermissionGate(bogus).find((c) => c.id === 'permission-gate')?.status).toBe('warn')
  })
})

describe('checkCommsConsistency — the latent silent-channel landmine', () => {
  test('enableAllProjectMcpServers=true covers everything', () => {
    const mcp = { mcpServers: { 'dashi-channel': {}, 'dashi-gbrain-swarm': {} } }
    const sl = { enableAllProjectMcpServers: true }
    expect(checkCommsConsistency(mcp, sl).status).toBe('pass')
  })
  test('false + missing server → FAIL (dropped on next restart)', () => {
    const mcp = { mcpServers: { 'dashi-channel': {}, 'dashi-gbrain-swarm': {} } }
    const sl = { enableAllProjectMcpServers: false, enabledMcpjsonServers: ['dashi-gbrain-swarm'] }
    const c = checkCommsConsistency(mcp, sl)
    expect(c.status).toBe('fail')
    expect(c.detail).toContain('dashi-channel')
  })
  test('false + all listed → pass', () => {
    const mcp = { mcpServers: { 'dashi-channel': {} } }
    const sl = { enableAllProjectMcpServers: false, enabledMcpjsonServers: ['dashi-channel'] }
    expect(checkCommsConsistency(mcp, sl).status).toBe('pass')
  })
  test('no servers declared → skip', () => {
    expect(checkCommsConsistency({ mcpServers: {} }, {}).status).toBe('skip')
  })
  test('malformed enabledMcpjsonServers (object, not array) → fail, no crash', () => {
    const mcp = { mcpServers: { 'dashi-channel': {} } }
    const sl = { enableAllProjectMcpServers: false, enabledMcpjsonServers: { 'dashi-channel': true } }
    expect(checkCommsConsistency(mcp, sl).status).toBe('fail')
  })
})

describe('parseEnvList — tolerates real .env noise', () => {
  test('plain CSV', () => {
    expect(parseEnvList('TELEGRAM_ALLOWED_USER_IDS=1,2,3', 'TELEGRAM_ALLOWED_USER_IDS')).toEqual(['1', '2', '3'])
  })
  test('strips inline comment, quotes, and export prefix', () => {
    expect(parseEnvList('TELEGRAM_ALLOWED_USER_IDS=42 # me', 'TELEGRAM_ALLOWED_USER_IDS')).toEqual(['42'])
    expect(parseEnvList('TELEGRAM_ALLOWED_USER_IDS="1,2"', 'TELEGRAM_ALLOWED_USER_IDS')).toEqual(['1', '2'])
    expect(parseEnvList('export TELEGRAM_ALLOWED_USER_IDS=7', 'TELEGRAM_ALLOWED_USER_IDS')).toEqual(['7'])
  })
  test('missing key → null, empty value → []', () => {
    expect(parseEnvList('OTHER=1', 'TELEGRAM_ALLOWED_USER_IDS')).toBeNull()
    expect(parseEnvList('TELEGRAM_ALLOWED_USER_IDS=', 'TELEGRAM_ALLOWED_USER_IDS')).toEqual([])
  })
})

describe('checkAllowlist (user AND chat)', () => {
  test('user present → pass', () => {
    const c = checkAllowlist('TELEGRAM_ALLOWED_USER_IDS=164795011,42', '42')
    expect(c.find((x) => x.id === 'allowlist-user')?.status).toBe('pass')
  })
  test('user absent → fail with inline-comment value still parsed', () => {
    const c = checkAllowlist('TELEGRAM_ALLOWED_USER_IDS=164795011 # chief', '42')
    const user = c.find((x) => x.id === 'allowlist-user')
    expect(user?.status).toBe('fail')
    expect(user?.detail).toContain('silently dropped')
  })
  test('empty user allowlist with known user → fail', () => {
    expect(checkAllowlist('TELEGRAM_ALLOWED_USER_IDS=', '42')[0]?.status).toBe('fail')
  })
  test('chat list present and chat id missing → fail', () => {
    const c = checkAllowlist('TELEGRAM_ALLOWED_USER_IDS=42\nTELEGRAM_ALLOWED_CHAT_IDS=-100123', '42', '-100999')
    expect(c.find((x) => x.id === 'allowlist-chat')?.status).toBe('fail')
  })
  test('user-only DM setup still requires chat coverage', () => {
    const c = checkAllowlist('TELEGRAM_ALLOWED_USER_IDS=42', '42')
    expect(c.find((x) => x.id === 'allowlist-chat')?.status).toBe('warn')
  })
})

describe('classifyQueue', () => {
  test('409 → fail with hunt-the-second-consumer guidance', () => {
    const c = classifyQueue({ ok: false, error_code: 409 })
    expect(c.status).toBe('fail')
    expect(c.fix).toContain('second consumer')
  })
  test('ok with no pending → pass', () => {
    expect(classifyQueue({ ok: true, result: [] }).status).toBe('pass')
  })
  test('ok but pending after messaging → warn (poller stuck)', () => {
    expect(classifyQueue({ ok: true, result: [{}, {}] }, true).status).toBe('warn')
  })
})

describe('live-session signal detectors', () => {
  test('welcome hang detected POSITIVELY by prompt text', () => {
    expect(detectWelcomeHang('Do you trust the files in this folder?')).toBe(true)
    expect(detectWelcomeHang('--dangerously-load-development-channels is for local development only')).toBe(true)
  })
  test('busy session with scrolled-out marker is NOT a hang (was the false-positive)', () => {
    const busy = Array.from({ length: 80 }, (_, i) => `turn line ${i}`).join('\n')
    expect(detectWelcomeHang(busy)).toBe(false)
  })
  test('detectListening confirms the live marker', () => {
    expect(detectListening('Listening for channel messages from: server:dashi-channel')).toBe(true)
    expect(detectListening('turn line 5')).toBe(false)
  })
  test('auth expired only on line-anchored login/401', () => {
    expect(detectAuthExpired('Please run /login')).toBe(true)
    expect(detectAuthExpired('API Error: 401')).toBe(true)
    expect(detectAuthExpired('all good')).toBe(false)
  })
  test('auth NOT tripped by login words inside prose (was a false-positive)', () => {
    expect(detectAuthExpired('the docs say: if you see please run /login then reauth')).toBe(false)
  })
  test('crash loop on no-server / auto-restart success', () => {
    expect(detectCrashLoop('no server running on /tmp/tmux-1000/default')).toBe(true)
    expect(detectCrashLoop('activating (auto-restart) (Result: exit-code) status=0/SUCCESS')).toBe(true)
    expect(detectCrashLoop('active (running)')).toBe(false)
  })
})

describe('report aggregation', () => {
  const checks: Check[] = [
    { id: 'a', title: 'A', status: 'pass', detail: 'ok' },
    { id: 'b', title: 'B', status: 'warn', detail: 'meh', fix: 'do x' },
    { id: 'c', title: 'C', status: 'fail', detail: 'token 8338508613:AAH1234567890abcdefghijklmnopqrstuvw', fix: 'redact me' },
  ]
  test('worstStatus picks the most severe', () => {
    expect(worstStatus(checks)).toBe('fail')
    expect(worstStatus([{ id: 'x', title: 'x', status: 'pass', detail: '' }])).toBe('pass')
    expect(worstStatus([])).toBe('skip')
  })
  test('renderReport redacts secrets and counts fails/warns', () => {
    const r = renderReport(checks)
    expect(r).not.toContain('AAH1234567890')
    expect(r).toContain('1 FAIL')
    expect(r).toContain('1 WARN')
  })
  test('redactCheck scrubs detail and fix (the --json output path)', () => {
    const c = redactCheck({ id: 'x', title: 'token 100.104.191.127', status: 'fail', detail: 'leak 8338508613:AAH1234567890abcdefghijklmnopqrstuvw', fix: 'GROQ_API_KEY=gsk_abcdefghijklmnopqrstuvwxyz0123' })
    const json = JSON.stringify(c)
    expect(json).not.toContain('AAH1234567890')
    expect(json).not.toContain('gsk_abcdefghijklmnopqrstuvwxyz0123')
    expect(json).not.toContain('100.104.191.127')
  })
  test('redact masks secret-key assignments regardless of value shape', () => {
    expect(redact('TELEGRAM_WEBHOOK_TOKEN=super-secret-xyz')).not.toContain('super-secret-xyz')
    expect(redact('"MY_SECRET":"whatever-123"')).not.toContain('whatever-123')
  })
})

describe('fleet (multi-agent) checks', () => {
  const agent = (over: Partial<FleetAgent>): FleetAgent => ({
    name: 'a',
    unitPath: '/etc/systemd/system/channel-a.service',
    sockets: ['channel-a'],
    envPath: '/etc/dashi-plugin/a/channel.env',
    envReadable: true,
    port: '8089',
    tokenDigest: 'digest-a',
    stateDir: '/var/lib/dashi-channel/a',
    workspaceRoot: '/srv/agents/a',
    webhookEnabled: true,
    hookPorts: ['8089'],
    settingsPath: '/srv/agents/a/settings.json',
    workingDirectory: '/srv/agents/a/.claude/jc/plugin',
    sessionName: 'channel-a',
    bypassPermissions: false,
    gateEnabled: null,
    gateHookRegistered: false,
    ...over,
  })
  const byId = (checks: Check[]): Record<string, Check> => Object.fromEntries(checks.map((c) => [c.id, c]))

  test('parseUnitFile extracts EnvironmentFile and per-Exec-line sockets', () => {
    const unit = [
      '[Service]',
      'EnvironmentFile=/etc/dashi-plugin/arthas/channel.env',
      "ExecStart=/usr/bin/tmux -L channel-arthas new-session -d -s channel-arthas 'claude ...'",
      'ExecStartPost=/usr/local/bin/confirm.sh',
      'ExecStop=/usr/bin/tmux -L channel-arthas kill-session -t channel-arthas',
    ].join('\n')
    const parsed = parseUnitFile(unit)
    expect(parsed.envPath).toBe('/etc/dashi-plugin/arthas/channel.env')
    expect(parsed.sockets).toEqual(['channel-arthas'])
  })

  test('parseUnitFile: default socket registers as empty string; mixed sockets both appear', () => {
    const unit = [
      'ExecStart=/usr/bin/tmux new-session -d -s channel-thrall claude',
      'ExecStop=/usr/bin/tmux -L other kill-session -t channel-thrall',
    ].join('\n')
    const parsed = parseUnitFile(unit)
    expect(parsed.sockets.sort()).toEqual(['', 'other'])
  })

  test('envValue picks the first assignment and trims', () => {
    expect(envValue('A=1\nTELEGRAM_WEBHOOK_PORT=8103\n', 'TELEGRAM_WEBHOOK_PORT')).toBe('8103')
    expect(envValue('TELEGRAM_WEBHOOK_PORT=\n', 'TELEGRAM_WEBHOOK_PORT')).toBeNull()
  })

  test('hookPortsInSettings finds webhook ports in hook commands', () => {
    const raw = JSON.stringify({ hooks: { Stop: [{ hooks: [{ command: "X bun 'http://127.0.0.1:8103/hooks/agent'".replace('X', "TELEGRAM_WEBHOOK_URL='http://127.0.0.1:8103/hooks/agent'") }] }] } })
    expect(hookPortsInSettings(raw)).toEqual(['8103'])
    expect(hookPortsInSettings(null)).toEqual([])
  })

  test('healthy two-agent fleet passes everything', () => {
    const checks = byId(checkFleet([
      agent({ name: 'thrall', sockets: [''], port: '8093', tokenDigest: 'd1', stateDir: '/s/1', workspaceRoot: '/w/1', hookPorts: ['8093'] }),
      agent({ name: 'arthas', sockets: ['channel-arthas'], port: '8103', tokenDigest: 'd2', stateDir: '/s/2', workspaceRoot: '/w/2', hookPorts: ['8103'] }),
    ], '{"hooks":{}}'))
    expect(checks['fleet-size']?.status).toBe('pass')
    expect(checks['fleet-ports-unique']?.status).toBe('pass')
    expect(checks['fleet-tokens-unique']?.status).toBe('pass')
    // exactly one agent on the default socket = warn (recommendation), not fail
    expect(checks['fleet-sockets']?.status).toBe('warn')
    expect(checks['fleet-shared-settings']?.status).toBe('pass')
    expect(checks['fleet-webhook-enabled']?.status).toBe('pass')
    expect(checks['fleet-hook-ports']?.status).toBe('pass')
  })

  test('duplicate port / token / socket fail with agent names', () => {
    const checks = byId(checkFleet([
      agent({ name: 'a', port: '8089', tokenDigest: 'same', sockets: ['s1'] }),
      agent({ name: 'b', port: '8089', tokenDigest: 'same', sockets: ['s1'], stateDir: '/s/b', workspaceRoot: '/w/b' }),
    ], null))
    expect(checks['fleet-ports-unique']?.status).toBe('fail')
    expect(checks['fleet-ports-unique']?.detail).toContain('a & b')
    expect(checks['fleet-tokens-unique']?.status).toBe('fail')
    expect(checks['fleet-sockets']?.status).toBe('fail')
  })

  test('two agents both on the default socket = fail, not warn', () => {
    const checks = byId(checkFleet([
      agent({ name: 'a', sockets: [''] }),
      agent({ name: 'b', sockets: [''], port: '8090', tokenDigest: 'd2', stateDir: '/s/b', workspaceRoot: '/w/b' }),
    ], null))
    expect(checks['fleet-sockets']?.status).toBe('fail')
  })

  test('inconsistent -L inside one unit = fail', () => {
    const checks = byId(checkFleet([agent({ sockets: ['x', 'y'] })], null))
    expect(checks['fleet-sockets']?.status).toBe('fail')
    expect(checks['fleet-sockets']?.detail).toContain('disagree')
  })

  test('channel hooks in the shared settings = fail', () => {
    const shared = JSON.stringify({ hooks: { Stop: [{ marker: 'dashi-channel-hook', hooks: [{ command: 'bun post-hook.ts' }] }] } })
    const checks = byId(checkFleet([agent({})], shared))
    expect(checks['fleet-shared-settings']?.status).toBe('fail')
  })

  test('webhook disabled or state config missing = warn with reason', () => {
    const checks = byId(checkFleet([
      agent({ name: 'off', webhookEnabled: false }),
      agent({ name: 'missing', webhookEnabled: null, port: '8090', tokenDigest: 'd2', stateDir: '/s/2', workspaceRoot: '/w/2' }),
    ], null))
    expect(checks['fleet-webhook-enabled']?.status).toBe('warn')
    expect(checks['fleet-webhook-enabled']?.detail).toContain('off (enabled=false)')
    expect(checks['fleet-webhook-enabled']?.detail).toContain('missing (state config missing)')
  })

  test('hooks pointing at a foreign port = fail (the last-install-wins disaster)', () => {
    const checks = byId(checkFleet([agent({ name: 'arthas', port: '8103', hookPorts: ['8093'] })], null))
    expect(checks['fleet-hook-ports']?.status).toBe('fail')
    expect(checks['fleet-hook-ports']?.detail).toContain('8093')
  })

  test('unreadable env degrades to warn, not crash', () => {
    const checks = byId(checkFleet([
      agent({}),
      agent({ name: 'locked', envReadable: false, port: null, tokenDigest: null, stateDir: null, workspaceRoot: null, webhookEnabled: null, hookPorts: [], settingsPath: null, sockets: ['s2'] }),
    ], null))
    expect(checks['fleet-env-readable']?.status).toBe('warn')
    expect(checks['fleet-env-readable']?.detail).toContain('locked')
  })

  test('empty fleet fails discovery', () => {
    const checks = byId(checkFleet([], null))
    expect(checks['fleet-size']?.status).toBe('fail')
  })

  test('token digests never expose the token in any rendered output', () => {
    const checks = checkFleet([agent({ tokenDigest: 'a'.repeat(64) })], null)
    const text = renderReport(checks)
    expect(text).not.toContain('a'.repeat(64))
  })
})

describe('fleet discovery filter', () => {
  test('units without tmux Exec lines are not channels', () => {
    const helper = parseUnitFile('ExecStart=/usr/bin/python3 /srv/listener.py\nEnvironmentFile=/etc/x.env')
    expect(helper.sockets).toEqual([])
  })
})

describe('fleet checks — review fixes (Codex HOLD round)', () => {
  const agent = (over: Partial<FleetAgent>): FleetAgent => ({
    name: 'a',
    unitPath: '/etc/systemd/system/channel-a.service',
    sockets: ['channel-a'],
    envPath: '/etc/dashi-plugin/a/channel.env',
    envReadable: true,
    port: '8089',
    tokenDigest: 'digest-a',
    stateDir: '/var/lib/dashi-channel/a',
    workspaceRoot: '/srv/agents/a',
    webhookEnabled: true,
    hookPorts: ['8089'],
    settingsPath: '/srv/agents/a/settings.json',
    workingDirectory: '/srv/agents/a/.claude/jc/plugin',
    sessionName: 'channel-a',
    bypassPermissions: false,
    gateEnabled: null,
    gateHookRegistered: false,
    ...over,
  })
  const byId = (checks: Check[]): Record<string, Check> => Object.fromEntries(checks.map((c) => [c.id, c]))

  test('readable env missing PORT/TOKEN surfaces as warn, not hollow pass', () => {
    const checks = byId(checkFleet([agent({ name: 'bare', port: null, tokenDigest: null })], null))
    expect(checks['fleet-env-keys']?.status).toBe('warn')
    expect(checks['fleet-env-keys']?.detail).toContain('bare')
    expect(checks['fleet-env-keys']?.detail).toContain('TELEGRAM_WEBHOOK_PORT')
  })

  test('foreign port NEXT TO the own port still fails (stale last-install hook)', () => {
    const checks = byId(checkFleet([agent({ name: 'arthas', port: '8103', hookPorts: ['8103', '8093'] })], null))
    expect(checks['fleet-hook-ports']?.status).toBe('fail')
    expect(checks['fleet-hook-ports']?.detail).toContain('8093')
    expect(checks['fleet-hook-ports']?.detail).not.toContain('8103,')
  })

  test('workspace settings not found = warn (unverified), not pass', () => {
    const checks = byId(checkFleet([agent({ settingsPath: null, hookPorts: [] })], null))
    expect(checks['fleet-hook-ports']?.status).toBe('warn')
    expect(checks['fleet-hook-ports']?.detail).toContain('unverified')
  })

  test('hookPortsInSettings catches localhost spellings', () => {
    expect(hookPortsInSettings('x http://localhost:8089/hooks/agent y')).toEqual(['8089'])
    expect(hookPortsInSettings('x http://0.0.0.0:8090/hooks/agent y')).toEqual(['8090'])
    expect(hookPortsInSettings('x http://[::1]:8091/hooks/agent y')).toEqual(['8091'])
  })

  test('-L inside the quoted nested command is NOT a tmux socket', () => {
    const unit = "ExecStart=/usr/bin/tmux new-session -d -s s 'claude -L sneaky --flag'"
    expect(parseUnitFile(unit).sockets).toEqual([''])
  })

  test('-L in tmux argv before the quoted payload IS the socket', () => {
    const unit = "ExecStart=/usr/bin/tmux -L real new-session -d -s s 'claude -L sneaky'"
    expect(parseUnitFile(unit).sockets).toEqual(['real'])
  })
})

describe('checkProgressSurfaces — exactly one activity surface', () => {
  test('two hook-driven reporters enabled together is a warn', () => {
    const c = checkProgressSurfaces({ status: { enabled: true }, progress: { enabled: true } })
    expect(c.status).toBe('warn')
    expect(c.detail).toContain('status')
    expect(c.detail).toContain('progress')
  })
  test('reporter enabled next to the tmux mirror is a warn', () => {
    const c = checkProgressSurfaces({ progress: { enabled: true }, tmux_mirror: { enabled: true } })
    expect(c.status).toBe('warn')
  })
  test('tmux mirror alone passes', () => {
    const c = checkProgressSurfaces({ tmux_mirror: { enabled: true, pane_target: 'channel-x:0.0' } })
    expect(c.status).toBe('pass')
  })
  test('empty config passes (defaults are all-off since 2026-06-09)', () => {
    const c = checkProgressSurfaces({})
    expect(c.status).toBe('pass')
  })
  test('unreadable config is a warn, not a crash', () => {
    const c = checkProgressSurfaces('not an object')
    expect(c.status).toBe('warn')
  })
})

describe('findEnclosingClaudeMd — relative plugin dir', () => {
  test('relative path is resolved against cwd before walking up', () => {
    const cwd = process.cwd()
    const found = new Set([join(dirname(dirname(cwd)), 'CLAUDE.md')])
    const fe = (p: string) => found.has(p)
    // grandparent of cwd holds CLAUDE.md: cwd/plugin -> cwd -> parent -> grandparent
    expect(findEnclosingClaudeMd('plugin', fe)).not.toBeNull()
  })
})

// ---------------------------------------------------------------------------
// 2026-06-09 deep checks — multi-agent, hook profiles, gate, bind, multichat
// ---------------------------------------------------------------------------

describe('selectHookProfile', () => {
  test('status or progress reporter enabled → hook-feeders', () => {
    expect(selectHookProfile({ status: { enabled: true } })).toBe('hook-feeders')
    expect(selectHookProfile({ progress: { enabled: true }, tmux_mirror: { enabled: true } })).toBe('hook-feeders')
  })
  test('mirror only → mirror', () => {
    expect(selectHookProfile({ tmux_mirror: { enabled: true } })).toBe('mirror')
  })
  test('config present, nothing enabled → none', () => {
    expect(selectHookProfile({})).toBe('none')
  })
  test('missing config → unknown (conservative)', () => {
    expect(selectHookProfile(null)).toBe('unknown')
    expect(selectHookProfile('garbage')).toBe('unknown')
  })
})

describe('checkSettingsHooks — profile aware', () => {
  const stopOnly = {
    hooks: { Stop: [hookEntry('dashi-channel-hook')] },
  }
  test('mirror profile: Stop-only settings still warn about missing lifecycle/task hooks', () => {
    const checks = checkSettingsHooks(stopOnly, 'mirror')
    const feederWarns = checks.filter((c) => c.id.startsWith('hook-') && c.status === 'warn' && c.id !== 'hook-Stop')
    expect(feederWarns).toHaveLength(4)
    expect(checks.find((c) => c.id === 'hook-SessionEnd')?.status).toBe('warn')
    expect(checks.find((c) => c.id === 'hook-Stop')?.status).toBe('pass')
  })
  test('mirror profile: missing Stop hook still warns', () => {
    const checks = checkSettingsHooks({ hooks: {} }, 'mirror')
    expect(checks.find((c) => c.id === 'hook-Stop')?.status).toBe('warn')
  })
  test('hook-feeders profile keeps demanding all five events', () => {
    const checks = checkSettingsHooks(stopOnly, 'hook-feeders')
    const warns = checks.filter((c) => c.status === 'warn' && /^hook-/.test(c.id))
    expect(warns.length).toBeGreaterThanOrEqual(4) // 4 missing feeder events
  })
  test('unknown profile behaves conservatively (like hook-feeders) and hints at --env', () => {
    const checks = checkSettingsHooks(stopOnly, 'unknown')
    const warn = checks.find((c) => c.id === 'hook-SessionStart')
    expect(warn?.status).toBe('warn')
    expect(warn?.detail).toContain('profile unknown')
  })
  test('default profile is unknown (backward compatible)', () => {
    const checks = checkSettingsHooks(stopOnly)
    expect(checks.some((c) => c.id === 'hook-SessionStart')).toBe(true)
  })
})

describe('resolveSettingsPath — session cwd layout first', () => {
  test('prefers <plugin-dir>/.claude/settings.json when present', () => {
    const r = resolveSettingsPath('/srv/agent/.claude/jc/plugin', '/home/u/.claude/settings.json', (p) => p === '/srv/agent/.claude/jc/plugin/.claude/settings.json')
    expect(r.source).toBe('plugin-dir')
    expect(r.path).toBe('/srv/agent/.claude/jc/plugin/.claude/settings.json')
  })
  test('falls back to the user-level file', () => {
    const r = resolveSettingsPath('/srv/agent/plugin', '/home/u/.claude/settings.json', () => false)
    expect(r.source).toBe('home')
    expect(r.path).toBe('/home/u/.claude/settings.json')
  })
})

describe('findMatchingRuntime — fleet host, match by CWD not by first PID', () => {
  test('first candidate foreign, second matches → pass with others counted', () => {
    const r = findMatchingRuntime(
      [
        { pid: '100', cwd: '/srv/arthas/.claude/jc/plugin' },
        { pid: '200', cwd: '/srv/thrall/.claude/jc/plugin' },
      ],
      '/srv/thrall/.claude/jc/plugin',
    )
    expect(r.match?.pid).toBe('200')
    expect(r.others).toBe(1)
  })
  test('no candidate matches → null match', () => {
    const r = findMatchingRuntime([{ pid: '100', cwd: '/srv/other/plugin' }], '/srv/thrall/plugin')
    expect(r.match).toBeNull()
    expect(r.others).toBe(1)
  })
  test('empty cwd (unreadable /proc) never matches', () => {
    const r = findMatchingRuntime([{ pid: '100', cwd: '' }], '/srv/thrall/plugin')
    expect(r.match).toBeNull()
  })
})

describe('extractEnvAssignment', () => {
  test('single-quoted, double-quoted and bare values', () => {
    expect(extractEnvAssignment("FOO='/a b/c.yaml' bun x.ts", 'FOO')).toBe('/a b/c.yaml')
    expect(extractEnvAssignment('FOO="/a/c.yaml" bun x.ts', 'FOO')).toBe('/a/c.yaml')
    expect(extractEnvAssignment('FOO=/a/c.yaml bun x.ts', 'FOO')).toBe('/a/c.yaml')
  })
  test('missing key → null', () => {
    expect(extractEnvAssignment('BAR=1 bun x.ts', 'FOO')).toBeNull()
  })
})

describe('checkPermissionGate — ask relay, policy path, unit bypass', () => {
  const gateCmd = "TELEGRAM_PERMISSION_POLICY_PATH='/ws/chats/permission-policy.yaml' bun '/p/scripts/permission-gate-hook.ts'"
  const gate = { marker: 'dashi-permission-gate-hook', hooks: [{ type: 'command', command: gateCmd }] }
  const ask = { marker: 'dashi-ask-user-question-hook', hooks: [{ type: 'command', command: "bun '/p/scripts/ask-user-question-hook.ts'" }] }
  test('gate + ask + existing policy + unit bypass → all pass', () => {
    const checks = checkPermissionGate({ hooks: { PreToolUse: [gate, ask] } }, (p) => p === '/ws/chats/permission-policy.yaml', true)
    expect(checks.find((c) => c.id === 'permission-gate')?.status).toBe('pass')
    expect(checks.find((c) => c.id === 'permission-gate-ask-hook')?.status).toBe('pass')
    expect(checks.find((c) => c.id === 'gate-policy-path')?.status).toBe('pass')
    expect(checks.find((c) => c.id === 'permission-gate-mode')?.status).toBe('pass')
  })
  test('gate without the ask relay → warn (question wedges the session)', () => {
    const checks = checkPermissionGate({ hooks: { PreToolUse: [gate] } }, () => true, true)
    expect(checks.find((c) => c.id === 'permission-gate-ask-hook')?.status).toBe('warn')
  })
  test('policy path missing on disk → warn (fallback policy in force)', () => {
    const checks = checkPermissionGate({ hooks: { PreToolUse: [gate, ask] } }, () => false, true)
    expect(checks.find((c) => c.id === 'gate-policy-path')?.status).toBe('warn')
  })
  test('mode unset and no unit knowledge → warn stays (old behavior)', () => {
    const checks = checkPermissionGate({ hooks: { PreToolUse: [gate, ask] } }, () => true, null)
    expect(checks.find((c) => c.id === 'permission-gate-mode')?.status).toBe('warn')
  })
})

describe('parseListeners / checkWebhookBind — loopback or nothing', () => {
  const ss = [
    'State  Recv-Q Send-Q Local Address:Port Peer Address:Port',
    'LISTEN 0      512        127.0.0.1:8093      0.0.0.0:*',
    'LISTEN 0      2048         0.0.0.0:8091      0.0.0.0:*',
    'LISTEN 0      512            [::1]:8103         [::]:*',
    'LISTEN 0      128                *:9000            *:*',
  ].join('\n')
  test('parses IPv4, bracketed IPv6 and wildcard listeners', () => {
    const l = parseListeners(ss)
    expect(l).toContainEqual({ addr: '127.0.0.1', port: '8093' })
    expect(l).toContainEqual({ addr: '0.0.0.0', port: '8091' })
    expect(l).toContainEqual({ addr: '[::1]', port: '8103' })
    expect(l).toContainEqual({ addr: '*', port: '9000' })
  })
  test('loopback bind passes', () => {
    expect(checkWebhookBind('8093', parseListeners(ss)).status).toBe('pass')
  })
  test('0.0.0.0 bind FAILS (network-reachable hook surface)', () => {
    const c = checkWebhookBind('8091', parseListeners(ss))
    expect(c.status).toBe('fail')
    expect(c.detail).toContain('0.0.0.0')
  })
  test('IPv6 loopback passes, wildcard fails', () => {
    expect(checkWebhookBind('8103', parseListeners(ss)).status).toBe('pass')
    expect(checkWebhookBind('9000', parseListeners(ss)).status).toBe('fail')
  })
  test('port not listening → warn; unknown port → skip; no probe → skip', () => {
    expect(checkWebhookBind('1234', parseListeners(ss)).status).toBe('warn')
    expect(checkWebhookBind(null, parseListeners(ss)).status).toBe('skip')
    expect(checkWebhookBind('8093', null).status).toBe('skip')
  })
})

describe('checkEnvFileMode — the token file must be private', () => {
  test('600 passes, 640 warns, 644 fails, unreadable skips', () => {
    expect(checkEnvFileMode(0o100600, '/e').status).toBe('pass')
    expect(checkEnvFileMode(0o100640, '/e').status).toBe('warn')
    expect(checkEnvFileMode(0o100644, '/e').status).toBe('fail')
    expect(checkEnvFileMode(null, '/e').status).toBe('skip')
  })
})

describe('checkSharedSettingsClean — invariant a outside --fleet', () => {
  test('channel markers in the user-level file → FAIL', () => {
    const c = checkSharedSettingsClean('{"hooks":{"Stop":[{"marker":"dashi-channel-hook"}]}}', false)
    expect(c.status).toBe('fail')
  })
  test('clean user-level file → pass; missing file → pass', () => {
    expect(checkSharedSettingsClean('{"theme":"dark"}', false).status).toBe('pass')
    expect(checkSharedSettingsClean(null, false).status).toBe('pass')
  })
  test('user-level file IS the inspected file → skip (legacy layout)', () => {
    expect(checkSharedSettingsClean('{"hooks":{"Stop":[{"marker":"dashi-channel-hook"}]}}', true).status).toBe('skip')
  })
})

describe('permission policy lint', () => {
  test('block-form confirm_overrides extracted', () => {
    const y = ['version: 1', 'confirm_overrides:', '  builtin_rules:', '    - "git push"', '    - sudo ', 'scopes: {}'].join('\n')
    expect(extractConfirmOverrides(y)).toEqual({ rules: ['git push', 'sudo'], opaque: false })
  })
  test('inline-form confirm_overrides extracted', () => {
    const y = 'confirm_overrides:\n  builtin_rules: ["git push", "rm -rf "]\n'
    expect(extractConfirmOverrides(y)).toEqual({ rules: ['git push', 'rm -rf '], opaque: false })
  })
  test('list items at the SAME indent as builtin_rules are read (review H1)', () => {
    const y = 'confirm_overrides:\n  builtin_rules:\n  - "sudo "\n'
    expect(extractConfirmOverrides(y).rules).toEqual(['sudo '])
  })
  test('trailing comment after an item does not corrupt the value (review H2)', () => {
    const y = 'confirm_overrides:\n  builtin_rules:\n    - "sudo " # owner-approved?\n    - git push # narrow\n'
    expect(extractConfirmOverrides(y).rules).toEqual(['sudo ', 'git push'])
  })
  test('inline list with a trailing comment still parses (review M1)', () => {
    const y = 'confirm_overrides:\n  builtin_rules: ["sudo "] # note\n'
    expect(extractConfirmOverrides(y).rules).toEqual(['sudo '])
  })
  test('flow-form confirm_overrides is OPAQUE → lint warns instead of passing (review M1)', () => {
    const y = 'confirm_overrides: { builtin_rules: ["sudo "] }\n'
    expect(extractConfirmOverrides(y).opaque).toBe(true)
    const c = checkPermissionPolicy(y, '/p').find((x) => x.id === 'permission-policy-risky-override')
    expect(c?.status).toBe('warn')
  })
  test('lifting sudo / rm -rf → WARN (ultra-autonomy, deliberate); lifting only git push → pass', () => {
    // 2026-06-10: warchief ultra-autonomy order downgraded this from FAIL to
    // WARN — sudo/rm-rf are overridable BUILTIN_CONFIRM rules (not hard-deny),
    // so lifting them is an eyes-open owner choice, still surfaced as a WARN.
    const bad = 'confirm_overrides:\n  builtin_rules:\n    - "sudo "\n'
    const badCheck = checkPermissionPolicy(bad, '/p').find((c) => c.id === 'permission-policy-risky-override')
    expect(badCheck?.status).toBe('warn')
    expect(badCheck?.detail).toContain('sudo ')
    const ok = 'confirm_overrides:\n  builtin_rules:\n    - "git push"\n'
    expect(checkPermissionPolicy(ok, '/p').find((c) => c.id === 'permission-policy-risky-override')?.status).toBe('pass')
  })
  test('lifting pipe-interpreter / git-exec-surface → WARN (opt-in detectors, owner decision 2026-10-17)', () => {
    for (const name of ['pipe-interpreter', 'git-exec-surface']) {
      const y = `confirm_overrides:\n  builtin_rules:\n    - "${name}"\n`
      const c = checkPermissionPolicy(y, '/p').find((x) => x.id === 'permission-policy-risky-override')
      expect(c?.status).toBe('warn')
      expect(c?.detail).toContain(name)
      expect(c?.detail).toContain('ALLOWLISTED SIMPLE commands only')
      expect(c?.detail).toContain('force push')
    }
    // Lifting only sudo does not print the detector note.
    const s = checkPermissionPolicy('confirm_overrides:\n  builtin_rules:\n    - "sudo "\n', '/p').find((x) => x.id === 'permission-policy-risky-override')
    expect(s?.detail).not.toContain('ALLOWLISTED SIMPLE commands only')
  })
  test('default_tier allow → warn; confirm → pass; unset → pass', () => {
    expect(checkPermissionPolicy('default_tier: allow\n', '/p').find((c) => c.id === 'permission-policy-default-tier')?.status).toBe('warn')
    expect(checkPermissionPolicy('default_tier: confirm\n', '/p').find((c) => c.id === 'permission-policy-default-tier')?.status).toBe('pass')
    expect(checkPermissionPolicy('version: 1\n', '/p').find((c) => c.id === 'permission-policy-default-tier')?.status).toBe('pass')
  })
  test('empty policy file → warn; unreadable → skip', () => {
    expect(checkPermissionPolicy('  \n', '/p')[0]?.status).toBe('warn')
    expect(checkPermissionPolicy(null, '/p')[0]?.status).toBe('skip')
  })
  test('extractTopLevelScalar ignores indented and commented keys', () => {
    expect(extractTopLevelScalar('  default_tier: allow\n', 'default_tier')).toBeNull()
    expect(extractTopLevelScalar('default_tier: confirm # note\n', 'default_tier')).toBe('confirm')
  })
})

describe('multichat lint', () => {
  const policy = [
    'version: 1',
    'allowlist:',
    '  chats:',
    '    - "164795011"',
    'chats:',
    '  "164795011":',
    '    mode: private',
    '    tmux_mirror: true',
    '  "-1003784643974":',
    '    mode: public',
    '    tmux_mirror: false',
  ].join('\n')
  test('extractChatPolicies reads mode and tmux_mirror per chat', () => {
    const p = extractChatPolicies(policy)
    expect(p).toHaveLength(2)
    expect(p[0]).toEqual({ id: '164795011', mode: 'private', tmuxMirror: true })
    expect(p[1]).toEqual({ id: '-1003784643974', mode: 'public', tmuxMirror: false })
  })
  test('DM mirror + public no-mirror → pass', () => {
    expect(checkMultichatMirror(extractChatPolicies(policy)).status).toBe('pass')
  })
  test('public chat with tmux_mirror=true → FAIL (kitchen leaks into a group)', () => {
    const bad = policy.replace('    mode: public\n    tmux_mirror: false', '    mode: public\n    tmux_mirror: true')
    const c = checkMultichatMirror(extractChatPolicies(bad))
    expect(c.status).toBe('fail')
    expect(c.detail).toContain('-1003784643974')
  })
  test('chat dir without a policy entry → warn', () => {
    const c = checkMultichatDirs(['164795011'], ['164795011', '-2000'])
    expect(c.status).toBe('warn')
    expect(c.detail).toContain('-2000')
  })
  test('all dirs covered → pass', () => {
    expect(checkMultichatDirs(['164795011', '-2000'], ['164795011']).status).toBe('pass')
  })
  test('spawn-chat-shell: TMUX_PANE forwarded → pass, absent → FAIL, missing file → skip', () => {
    expect(checkSpawnChatShell('env -i TMUX_PANE="${TMUX_PANE:-}" bash').status).toBe('pass')
    expect(checkSpawnChatShell('env -i bash').status).toBe('fail')
    expect(checkSpawnChatShell(null).status).toBe('skip')
  })
})

describe('parseUnitFile — autodetect fields', () => {
  const unit = [
    '[Service]',
    'EnvironmentFile=/srv/thrall/private/channel.env',
    'WorkingDirectory=/srv/thrall/.claude/jc/plugin',
    `ExecStart=/usr/bin/tmux -L channel-thrall new-session -d -s channel-thrall 'claude --model fable --permission-mode bypassPermissions server:dashi-channel'`,
    `ExecStop=/usr/bin/tmux -L channel-thrall kill-session -t channel-thrall`,
  ].join('\n')
  test('reads WorkingDirectory, session name and bypassPermissions', () => {
    const p = parseUnitFile(unit)
    expect(p.workingDirectory).toBe('/srv/thrall/.claude/jc/plugin')
    expect(p.sessionName).toBe('channel-thrall')
    expect(p.bypassPermissions).toBe(true)
    expect(p.sockets).toEqual(['channel-thrall'])
  })
  test('no bypass flag → false; no -s → null session', () => {
    const p = parseUnitFile("ExecStart=/usr/bin/tmux new-session -d 'claude server:x'")
    expect(p.bypassPermissions).toBe(false)
    expect(p.sessionName).toBeNull()
  })
  test('session name is read from tmux argv, not from the quoted payload', () => {
    const p = parseUnitFile(`ExecStart=/usr/bin/tmux new-session -d -s real 'claude -s fake server:x'`)
    expect(p.sessionName).toBe('real')
  })
})

describe('matchAgentForPlugin', () => {
  const agent = (name: string, wd: string | null, ws: string | null): FleetAgent => ({
    name,
    unitPath: `/etc/systemd/system/channel-${name}.service`,
    sockets: [`channel-${name}`],
    envPath: null,
    envReadable: false,
    port: null,
    tokenDigest: null,
    stateDir: null,
    workspaceRoot: ws,
    webhookEnabled: null,
    hookPorts: [],
    settingsPath: null,
    workingDirectory: wd,
    sessionName: `channel-${name}`,
    bypassPermissions: false,
    gateEnabled: null,
    gateHookRegistered: false,
  })
  test('matches by WorkingDirectory first', () => {
    const a = matchAgentForPlugin([agent('arthas', '/srv/a/plugin', null), agent('thrall', '/srv/t/plugin', null)], '/srv/t/plugin')
    expect(a?.name).toBe('thrall')
  })
  test('falls back to workspace root containment', () => {
    const a = matchAgentForPlugin([agent('thrall', null, '/srv/t/.claude')], '/srv/t/.claude/jc/plugin')
    expect(a?.name).toBe('thrall')
  })
  test('no match → null (no cross-agent false positive)', () => {
    expect(matchAgentForPlugin([agent('arthas', '/srv/a/plugin', '/srv/a/.claude')], '/srv/t/plugin')).toBeNull()
  })
})

describe('resolveEffectivePluginDir — autodetect adopts the unit WorkingDirectory (2026-06-10 self-FP)', () => {
  // Running doctor from the repo root (cwd != the plugin/ the session runs in)
  // resolved settings to user-level and false-FAILed the gate. When autodetect
  // matched a unit whose WorkingDirectory is the real plugin checkout, trust it.
  const hasDotClaude = (p: string) => p === join('/srv/t/jc/plugin', '.claude')
  test('non-explicit + unit WorkingDirectory with .claude/ → adopt the unit dir', () => {
    expect(resolveEffectivePluginDir('/srv/t/jc', false, '/srv/t/jc/plugin', hasDotClaude)).toBe('/srv/t/jc/plugin')
  })
  test('explicit --plugin-dir is never overridden', () => {
    expect(resolveEffectivePluginDir('/srv/t/jc', true, '/srv/t/jc/plugin', hasDotClaude)).toBe('/srv/t/jc')
  })
  test('unit dir without a .claude/ is not adopted (not a real checkout)', () => {
    expect(resolveEffectivePluginDir('/srv/t/jc', false, '/srv/t/other', hasDotClaude)).toBe('/srv/t/jc')
  })
  test('no unit WorkingDirectory → keep the cwd plugin dir', () => {
    expect(resolveEffectivePluginDir('/srv/t/jc', false, null, hasDotClaude)).toBe('/srv/t/jc')
  })
})

// ---------------------------------------------------------------------------
// Review-round fixes (Codex + Fable double review, 2026-06-09)
// ---------------------------------------------------------------------------

describe('review fixes — bind, env mode, mirror, stop hook, envValue, redact', () => {
  test('[::ffff:127.0.0.1] v4-mapped loopback PASSES webhook-bind (review M4)', () => {
    expect(checkWebhookBind('8093', [{ addr: '[::ffff:127.0.0.1]', port: '8093' }]).status).toBe('pass')
  })
  test('env mode: other-write/other-exec FAIL, group-write FAIL (Codex High)', () => {
    expect(checkEnvFileMode(0o100602, '/e').status).toBe('fail') // other-write
    expect(checkEnvFileMode(0o100601, '/e').status).toBe('fail') // other-exec
    expect(checkEnvFileMode(0o100620, '/e').status).toBe('fail') // group-write
    expect(checkEnvFileMode(0o100640, '/e').status).toBe('warn') // group-read only
    expect(checkEnvFileMode(0o100600, '/e').status).toBe('pass')
  })
  test('group chat (negative id) with mirror and NO explicit private mode → FAIL (Codex M)', () => {
    expect(checkMultichatMirror([{ id: '-100123', mode: null, tmuxMirror: true }]).status).toBe('fail')
    expect(checkMultichatMirror([{ id: '-100123', mode: 'privte', tmuxMirror: true }]).status).toBe('fail') // typo ≠ private
    expect(checkMultichatMirror([{ id: '164795011', mode: null, tmuxMirror: true }]).status).toBe('pass') // positive id = DM
  })
  test('mirror profile: fallback-only Stop does NOT satisfy the primary Stop hook (Codex M)', () => {
    const fallbackOnly = { hooks: { Stop: [hookEntry('dashi-channel-fallback-reply')] } }
    const c = checkSettingsHooks(fallbackOnly, 'mirror').find((x) => x.id === 'hook-Stop')
    expect(c?.status).toBe('warn')
    expect(c?.detail).toContain('fallback')
  })
  test('envValue strips quotes, export and trailing comments (review M3)', () => {
    expect(envValue('TELEGRAM_WEBHOOK_PORT="8093"', 'TELEGRAM_WEBHOOK_PORT')).toBe('8093')
    expect(envValue("export TELEGRAM_STATE_DIR='/srv/state' # note", 'TELEGRAM_STATE_DIR')).toBe('/srv/state')
  })
  test('redact keeps 0.0.0.0 and 127.0.0.1 visible (interface literals, review L3)', () => {
    expect(redact('port 8091 bound to 0.0.0.0')).toContain('0.0.0.0')
    expect(redact('bound to 127.0.0.1')).toContain('127.0.0.1')
    expect(redact('server at 100.104.191.127')).toContain('<ip>')
  })
  test('shared-settings markers: generic post-hook.ts alone no longer FAILS (review L2)', () => {
    expect(checkSharedSettingsClean('{"hooks":{"Stop":[{"command":"bun my-post-hook.ts"}]}}', false).status).toBe('pass')
    expect(checkSharedSettingsClean('{"hooks":{"Stop":[{"marker":"dashi-channel-fallback-reply"}]}}', false).status).toBe('fail')
  })
  test('spawn-chat-shell: TMUX_PANE only in a comment does NOT pass (Codex M)', () => {
    expect(checkSpawnChatShell('# we forward TMUX_PANE here\nenv -i bash').status).toBe('fail')
    expect(checkSpawnChatShell('env -i TMUX_PANE="${TMUX_PANE:-}" bash').status).toBe('pass')
  })
})

describe('extractChatPolicies — bleed hardening (review M2)', () => {
  test('block scalar content cannot rewrite the chat policy', () => {
    const y = [
      'chats:',
      '  "-100200":',
      '    mode: public',
      '    tmux_mirror: false',
      '    system_reminder: |',
      '      mode: private',
      '      tmux_mirror: true',
    ].join('\n')
    expect(extractChatPolicies(y)).toEqual([{ id: '-100200', mode: 'public', tmuxMirror: false }])
  })
  test('non-numeric sibling key (default template) closes the chat — no attribution bleed', () => {
    const y = [
      'chats:',
      '  "-100200":',
      '    mode: public',
      '    tmux_mirror: false',
      '  default:',
      '    mode: private',
      '    tmux_mirror: true',
    ].join('\n')
    expect(extractChatPolicies(y)).toEqual([{ id: '-100200', mode: 'public', tmuxMirror: false }])
  })
  test('deeper-nested mode under a sub-map is ignored (exact property indent only)', () => {
    const y = ['chats:', '  "-100200":', '    delivery: final_only', '    sub:', '      mode: private', '    tmux_mirror: false'].join('\n')
    const p = extractChatPolicies(y)
    expect(p[0]?.mode).toBeNull()
    expect(p[0]?.tmuxMirror).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Autonomous profile: confirmations are deliberately off; an explicitly
// configured gate must still match its hook registration.
// ---------------------------------------------------------------------------

describe('checkPermissionGate — autonomous profile and opt-in gate', () => {
  const settingsNoGate = { hooks: { PreToolUse: [hookEntry('dashi-channel-hook')] } }

  test('bypass launch without a gate is supported and OK', () => {
    const checks = checkPermissionGate(settingsNoGate, existsSync0, /*unitBypass*/ true)
    const gate = checks.find((c) => c.id === 'permission-gate')
    expect(gate?.status).toBe('pass')
    expect(gate?.detail).toBe('autonomous profile: confirmations off by design')
  })

  test('no gate hook BUT permission_gate.enabled=true in state config → FAIL', () => {
    const checks = checkPermissionGate(settingsNoGate, existsSync0, /*unitBypass*/ null, /*gateEnabled*/ true)
    expect(checks.find((c) => c.id === 'permission-gate')?.status).toBe('fail')
  })

  test('no gate hook, no bypass, gate disabled → skip (negative control, feature genuinely off)', () => {
    const checks = checkPermissionGate(settingsNoGate, existsSync0, /*unitBypass*/ false, /*gateEnabled*/ false)
    expect(checks).toHaveLength(1)
    expect(checks[0]!.status).toBe('skip')
  })

  test('no gate hook, host unknown (unitBypass=null, gateEnabled=null) → skip (do not over-fail)', () => {
    const checks = checkPermissionGate(settingsNoGate, existsSync0, /*unitBypass*/ null, /*gateEnabled*/ null)
    expect(checks.find((c) => c.id === 'permission-gate')?.status).toBe('skip')
  })
})

describe('checkPermissionGate — config↔hook mismatch (fails closed to DENY)', () => {
  const gate = { marker: 'dashi-permission-gate-hook', hooks: [{ type: 'command', command: "bun '/p/scripts/permission-gate-hook.ts'" }] }
  const ask = { marker: 'dashi-ask-user-question-hook', hooks: [{ type: 'command', command: "bun '/p/scripts/ask-user-question-hook.ts'" }] }

  test('gate hook present but permission_gate.enabled=false → config-match FAIL (503 = DENY)', () => {
    const checks = checkPermissionGate({ hooks: { PreToolUse: [gate, ask] } }, existsSync0, true, /*gateEnabled*/ false)
    const m = checks.find((c) => c.id === 'permission-gate-config-match')
    expect(m?.status).toBe('fail')
    expect(m?.detail).toContain('503')
  })

  test('gate hook present and permission_gate.enabled=true → config-match pass', () => {
    const checks = checkPermissionGate({ hooks: { PreToolUse: [gate, ask] } }, existsSync0, true, /*gateEnabled*/ true)
    expect(checks.find((c) => c.id === 'permission-gate-config-match')?.status).toBe('pass')
  })

  test('gate hook present, gateEnabled unknown (null) → config-match warn', () => {
    const checks = checkPermissionGate({ hooks: { PreToolUse: [gate, ask] } }, existsSync0, true, /*gateEnabled*/ null)
    expect(checks.find((c) => c.id === 'permission-gate-config-match')?.status).toBe('warn')
  })

  test('ask hook present but ask_user_question.enabled=false → ask-config-match FAIL', () => {
    const checks = checkPermissionGate({ hooks: { PreToolUse: [gate, ask] } }, existsSync0, true, true, /*askEnabled*/ false)
    expect(checks.find((c) => c.id === 'permission-gate-ask-config-match')?.status).toBe('fail')
  })

  test('ask enabled + bypass but NO ask hook → ask-config-match FAIL (question wedges the pane)', () => {
    const checks = checkPermissionGate({ hooks: { PreToolUse: [gate] } }, existsSync0, true, true, /*askEnabled*/ true)
    expect(checks.find((c) => c.id === 'permission-gate-ask-config-match')?.status).toBe('fail')
  })

  test('ask enabled + ask hook present → ask-config-match pass', () => {
    const checks = checkPermissionGate({ hooks: { PreToolUse: [gate, ask] } }, existsSync0, true, true, /*askEnabled*/ true)
    expect(checks.find((c) => c.id === 'permission-gate-ask-config-match')?.status).toBe('pass')
  })
})

describe('checkPermissionEndpoint — SAFE liveness probe (never POSTs the real route)', () => {
  const listening = [{ addr: '127.0.0.1', port: '8093' }]
  const ok = (_url: string) => ({ code: 200 })
  const refused = (_url: string) => null
  const unhealthy = (_url: string) => ({ code: 503 })

  test('gate not required → skip', () => {
    const c = checkPermissionEndpoint(false, '8093', listening, ok)
    expect(c.status).toBe('skip')
  })

  test('gate required + nothing listening on the port → FAIL', () => {
    const c = checkPermissionEndpoint(true, '8093', [], ok)
    expect(c.status).toBe('fail')
  })

  test('gate required + listener up + /health 200 → pass', () => {
    const c = checkPermissionEndpoint(true, '8093', listening, ok)
    expect(c.status).toBe('pass')
  })

  test('gate required + listener up + /health 503 → warn (up but unhealthy)', () => {
    const c = checkPermissionEndpoint(true, '8093', listening, unhealthy)
    expect(c.status).toBe('warn')
  })

  test('gate required + listener up + probe refused/error → warn', () => {
    const c = checkPermissionEndpoint(true, '8093', listening, refused)
    expect(c.status).toBe('warn')
  })

  test('gate required + socket up but no probe function → warn', () => {
    const c = checkPermissionEndpoint(true, '8093', listening, null)
    expect(c.status).toBe('warn')
  })

  test('gate required but listeners unknown (null) → skip (no probe available)', () => {
    const c = checkPermissionEndpoint(true, '8093', null, ok)
    expect(c.status).toBe('skip')
  })

  test('gate required but port unknown → skip', () => {
    const c = checkPermissionEndpoint(true, null, listening, ok)
    expect(c.status).toBe('skip')
  })
})

describe('fleet — Arthas-style bypass unit is detected as bypassPermissions:true', () => {
  for (const flag of ['--dangerously-skip-permissions', '--permission-mode=bypassPermissions', '--permission-mode bypassPermissions']) {
    test(`autonomous profile passes for launch flag ${flag}`, () => {
      const unit = parseUnitFile(`ExecStart=/usr/bin/tmux new-session -d 'claude ${flag}'`)
      const checks = checkPermissionGate({}, existsSync0, unit.bypassPermissions, false)
      expect(checks.find((c) => c.id === 'permission-gate')?.status).toBe('pass')
    })
  }

  test('an Arthas-style ExecStart yields bypassPermissions:true', () => {
    const unit = [
      '[Service]',
      'EnvironmentFile=/srv/arthas/private/channel.env',
      'WorkingDirectory=/srv/arthas/.claude/jc/plugin',
      `ExecStart=/usr/bin/tmux -L channel-arthas new-session -d -s channel-arthas 'claude --model sonnet --permission-mode bypassPermissions server:dashi-channel'`,
    ].join('\n')
    expect(parseUnitFile(unit).bypassPermissions).toBe(true)
  })
})

describe('checkFleet — autonomous and opt-in gate profiles', () => {
  const base = (name: string): FleetAgent => ({
    name,
    unitPath: `/etc/systemd/system/channel-${name}.service`,
    sockets: [`channel-${name}`],
    envPath: `/srv/${name}/channel.env`,
    envReadable: true,
    port: name === 'thrall' ? '8093' : '8103',
    tokenDigest: `digest-${name}`,
    stateDir: `/srv/${name}/state`,
    workspaceRoot: `/srv/${name}/ws`,
    webhookEnabled: true,
    hookPorts: [],
    settingsPath: `/srv/${name}/ws/.claude/settings.json`,
    workingDirectory: `/srv/${name}/.claude/jc/plugin`,
    sessionName: `channel-${name}`,
    bypassPermissions: true,
    gateEnabled: true,
    gateHookRegistered: true,
  })

  test('all bypass agents gate-enabled + hook-registered → fleet-gate pass', () => {
    const checks = checkFleet([base('thrall'), base('arthas')], null)
    expect(checks.find((c) => c.id === 'fleet-gate')?.status).toBe('pass')
  })

  test('configured gate without hook remains a fleet mismatch', () => {
    const bad = { ...base('silvana'), gateHookRegistered: false }
    const checks = checkFleet([base('thrall'), bad], null)
    const fg = checks.find((c) => c.id === 'fleet-gate')
    expect(fg?.status).toBe('fail')
    expect(fg?.detail).toContain('silvana')
  })

  test('a bypass agent with gate hook but permission_gate.enabled=false → fleet-gate FAIL', () => {
    const bad = { ...base('silvana'), gateEnabled: false }
    const checks = checkFleet([base('thrall'), bad], null)
    expect(checks.find((c) => c.id === 'fleet-gate')?.status).toBe('fail')
  })

  test('autonomous bypass agents without gate pass fleet checks', () => {
    const autonomous = { ...base('silvana'), gateEnabled: false, gateHookRegistered: false }
    const result = checkFleet([autonomous], null).find((c) => c.id === 'fleet-gate')
    expect(result?.status).toBe('pass')
    expect(result?.detail).toContain('autonomous profile: confirmations off by design')
  })

  test('configured gate without hook fails even without bypass', () => {
    const mismatch = { ...base('silvana'), bypassPermissions: false, gateHookRegistered: false }
    expect(checkFleet([mismatch], null).find((c) => c.id === 'fleet-gate')?.status).toBe('fail')
  })

  test('non-bypass agents are exempt from the gate requirement', () => {
    const nonBypass = { ...base('garrosh'), bypassPermissions: false, gateEnabled: false, gateHookRegistered: false }
    const checks = checkFleet([base('thrall'), nonBypass], null)
    expect(checks.find((c) => c.id === 'fleet-gate')?.status).toBe('pass')
  })

  test('a bypass agent with gate hook but UNREADABLE config (gateEnabled=null) → fleet-gate WARN, not PASS (Codex review 2026-06-10)', () => {
    // Emitting PASS here would claim "enabled=true" for an agent whose config
    // we never read — against the incident-lock goal.
    const unknown = { ...base('silvana'), gateEnabled: null }
    const checks = checkFleet([base('thrall'), unknown], null)
    const fg = checks.find((c) => c.id === 'fleet-gate')
    expect(fg?.status).toBe('warn')
    expect(fg?.detail).toContain('silvana')
    expect(fg?.detail).toContain('unverified')
  })

  test('a known FAIL outranks an unverified config (fail beats warn)', () => {
    const unknown = { ...base('silvana'), gateEnabled: null }
    const missing = { ...base('kaelthas'), gateHookRegistered: false }
    const checks = checkFleet([base('thrall'), unknown, missing], null)
    expect(checks.find((c) => c.id === 'fleet-gate')?.status).toBe('fail')
  })
})


describe('plugin version provenance', () => {
  const files = (manifest: string | null = '1.4.2', pkg: string | null = manifest) =>
    (p: string): string | null => {
      const v = p === '/installed/.claude-plugin/plugin.json' ? manifest : p === '/installed/plugin/package.json' ? pkg : null
      return v === null ? null : JSON.stringify({ version: v })
    }
  test('uses the selected installed root, and never contacts upstream without opt-in', async () => {
    const r = await pluginVersionReport('/installed/plugin', false, files(), async () => { throw new Error('must not fetch') })
    expect(r.installed).toBe('1.4.2')
    expect(r.latest).toBe('UNKNOWN')
    expect(r.verdict).toBe('unknown')
    expect(versionCheck(r).detail).toContain('INSTALLED: 1.4.2')
    expect(versionCheck(r).fix).toContain('github.com/qwwiwi')
  })
  test('semantic comparison reports outdated and up to date with source and time', async () => {
    const r = await pluginVersionReport('/installed/plugin', true, files('1.9.0'), async () => ({ version: '1.10.0' }))
    expect(r.verdict).toBe('outdated')
    expect(r.source).toContain('raw.githubusercontent.com')
    expect(r.checkedAt).toMatch(/^\d{4}-/)
    expect((await pluginVersionReport('/installed/plugin', true, files(), async () => ({ version: '1.4.2' }))).verdict).toBe('up to date')
  })
  test('mismatch, missing manifest, malformed latest, failure and newer local version never claim current', async () => {
    const mismatch = await pluginVersionReport('/installed/plugin', true, files('1.4.2', '1.4.1'), async () => ({ version: '1.4.2' }))
    expect(versionCheck(mismatch).status).toBe('warn')
    expect(mismatch.verdict).toBe('unknown')
    expect((await pluginVersionReport(null, true, files(), async () => ({ version: '1.4.2' }))).installed).toBe('UNKNOWN')
    expect((await pluginVersionReport('/installed/plugin', true, files(null), async () => ({ version: '1.4.2' }))).verdict).toBe('unknown')
    for (const fetcher of [async () => ({ version: 'not a version' }), async () => { throw new Error('network unavailable') }]) {
      const r = await pluginVersionReport('/installed/plugin', true, files(), fetcher)
      expect(r.latest).toBe('UNKNOWN')
      expect(r.verdict).toBe('unknown')
    }
    expect((await pluginVersionReport('/installed/plugin', true, files('2.0.0'), async () => ({ version: '1.4.2' }))).verdict).toBe('unknown')
  })
})

// Settings-only bypass supports the same autonomous profile as launch flags.
describe('checkPermissionGate — settings bypass regression', () => {
  test('autonomous profile passes when bypass is declared only in settings', () => {
    const checks = checkPermissionGate({ permissions: { defaultMode: 'bypassPermissions' } }, existsSync0, null, false)
    expect(checks.find((c) => c.id === 'permission-gate')?.status).toBe('pass')
  })
  test('launch bypass remains effective with another settings default', () => {
    const settings = { permissions: { defaultMode: 'default' }, hooks: { PreToolUse: [
      { marker: 'dashi-permission-gate-hook', hooks: [{ command: 'bun permission-gate-hook.ts' }] },
    ] } }
    expect(checkPermissionGate(settings, existsSync0, true, true).find((c) => c.id === 'permission-gate-mode')?.status).toBe('pass')
  })
})

describe('resolveDoctorConfig — runtime precedence', () => {
  const home = '/home/student'
  const missing = () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }) }
  for (const env of [
    'TELEGRAM_ASK_USER_QUESTION_ENABLED="on"',
    "TELEGRAM_ASK_USER_QUESTION_ENABLED='on'",
    'TELEGRAM_ALLOWED_CHAT_IDS=42 # private',
    'export TELEGRAM_ALLOWED_USER_IDS=42',
    ' TELEGRAM_ALLOWED_USER_IDS=42',
    'TELEGRAM_ALLOWED_USER_IDS=42 ',
    'TELEGRAM_CONFIG_FILE="/custom.json"',
    'TELEGRAM_STATE_DIR="/state"',
  ]) {
    test(`env loader syntax difference has incomplete coverage: ${env}`, () => {
      const result = resolveDoctorConfig(env, home, () => '{}')
      expect(result.check.status).toBe('warn')
      expect(result.config).toBeNull()
      expect(result.check.detail).toContain('incomplete coverage')
      expect(result.check.detail).toContain('env syntax')
    })
  }
  test('ordinary env assignments and standalone comments retain coverage', () => {
    const result = resolveDoctorConfig('# comment\n\nTELEGRAM_ALLOWED_USER_IDS=42\nTELEGRAM_ALLOWED_CHAT_IDS=42\n', home, missing)
    expect(result.check.status).toBe('pass')
    expect(result.config?.allowed_chat_ids).toEqual([42])
  })
  test('explicit config wins over state-dir and env overrides file', () => {
    const result = resolveDoctorConfig('TELEGRAM_CONFIG_FILE=/custom.json\nTELEGRAM_STATE_DIR=/state\nTELEGRAM_ALLOWED_USER_IDS=42\nTELEGRAM_WEBHOOK_PORT=9999\nTELEGRAM_ASK_USER_QUESTION_ENABLED=on', home,
      (path) => path === '/custom.json' ? JSON.stringify({ allowed_user_ids: [7], webhook: { enabled: true, port: 88 } }) : missing())
    expect(result.configPath).toBe('/custom.json')
    expect(result.config?.allowed_user_ids).toEqual([42])
    expect(result.config?.webhook).toMatchObject({ enabled: true, host: '127.0.0.1', port: 9999 })
    expect(result.config?.ask_user_question).toMatchObject({ enabled: true })
    expect(result.check.detail).toContain('TELEGRAM_CONFIG_FILE')
    expect(result.check.detail).toContain('TELEGRAM_WEBHOOK_PORT')
  })
  test('default state root and absent file apply runtime defaults', () => {
    const result = resolveDoctorConfig('', home, missing)
    expect(result.configPath).toBe('/home/student/.claude/channels/dashi-telegram-canary/config.json')
    expect(result.config?.allowed_user_ids).toEqual([])
    expect(result.config?.task_mirror).toMatchObject({ enabled: true })
    expect(result.config?.tmux_mirror).toMatchObject({ enabled: false })
    expect(result.check.detail).toContain('defaults')
  })
  test('state-dir config is used when explicit config is absent', () => {
    const result = resolveDoctorConfig('TELEGRAM_STATE_DIR=/state', home, (path) => {
      expect(path).toBe('/state/config.json')
      return '{"permission_gate":{"enabled":true}}'
    })
    expect(result.config?.permission_gate).toMatchObject({ enabled: true })
  })
  for (const raw of ['[]', 'null', '{', '{"permission_gate":{"enabled":"false"}}']) {
    test(`invalid config has incomplete coverage: ${raw}`, () => {
      const result = resolveDoctorConfig('', home, () => raw)
      expect(result.config).toBeNull()
      expect(result.check.status).toBe('warn')
      expect(result.check.detail).toContain('incomplete coverage')
    })
  }
  test('unreadable file must not pass or reveal exception text', () => {
    const result = resolveDoctorConfig('', home, () => { throw new Error('private content') })
    expect(result.config).toBeNull()
    expect(result.check.status).toBe('warn')
    expect(result.check.detail).not.toContain('private content')
  })
  test('unknown env source does not claim defaults are effective', () => {
    expect(resolveDoctorConfig(null, home, missing).check.status).toBe('warn')
    expect(resolveDoctorConfig(null, home, missing).config).toBeNull()
  })
  test('empty env allowlist overrides file rather than falling back', () => {
    const result = resolveDoctorConfig('TELEGRAM_ALLOWED_CHAT_IDS=', home, () => '{"allowed_chat_ids":[42]}')
    expect(result.config?.allowed_chat_ids).toEqual([])
  })
  test('invalid env port or user list cannot give effective config PASS', () => {
    for (const env of ['TELEGRAM_WEBHOOK_PORT=bad', 'TELEGRAM_ALLOWED_USER_IDS=-42']) {
      expect(resolveDoctorConfig(env, home, missing).check.status).toBe('warn')
    }
  })
})

describe('current installer hook contract', () => {
  const installed = applyPatch({ hooks: { Stop: [{ marker: 'dashi-channel-fallback-reply', hooks: [{ type: 'command', command: 'bun fallback-reply.ts' }] }] } }, { settingsPath: '/settings.json', chatId: '42', webhookUrl: 'http://127.0.0.1:8089/hooks/agent', helperPath: '/post-hook.ts', reminderHelperPath: '/channel-reminder.ts' })
  test('canonical current install passes without removed PreToolUse feeder', () => {
    const checks = checkSettingsHooks(installed, 'mirror')
    expect(checks.filter((c) => c.status === 'warn' || c.status === 'fail')).toEqual([])
    expect(checks.some((c) => c.id === 'hook-PreToolUse')).toBe(false)
  })
  test('missing SessionEnd is detected even in mirror profile', () => {
    expect(checkSettingsHooks({ ...installed, hooks: { ...installed.hooks, SessionEnd: [] } }, 'mirror').find((c) => c.id === 'hook-SessionEnd')?.status).toBe('warn')
  })
  test('unscoped task feeder warns', () => {
    const broad = { hooks: { ...installed.hooks, PostToolUse: [{ ...hookEntry('dashi-channel-hook'), matcher: '.*' }] } }
    expect(checkSettingsHooks(broad).find((c) => c.id === 'hook-PostToolUse')?.status).toBe('warn')
  })
  test('reminder needs its own marker and helper command', () => {
    for (const entry of [hookEntry('dashi-channel-hook'), hookEntry('dashi-channel-reminder-hook')]) {
      const broken = { hooks: { ...installed.hooks, UserPromptSubmit: [entry] } }
      expect(checkSettingsHooks(broken).find((c) => c.id === 'channel-reminder-hook')?.status).toBe('warn')
    }
  })
})

describe('Mirror diagnostics', () => {
  const installed = applyPatch({}, { settingsPath: '/s', chatId: '42', webhookUrl: 'http://127.0.0.1:8089/hooks/agent', helperPath: '/post-hook.ts', reminderHelperPath: '/channel-reminder.ts' })
  const config = { allowed_chat_ids: [42], tmux_mirror: { enabled: true }, task_mirror: { enabled: true }, hud: { enabled: true }, multichat: { enabled: false } }
  test('configured target DM and complete hooks describe expected Telegram view', () => {
    const checks = checkMirror(config, installed, '42')
    expect(checks.find((c) => c.id === 'mirror-hooks')?.detail).toContain('yes')
    const terminal = checks.find((c) => c.id === 'mirror-terminal')
    expect(terminal?.status).toBe('pass')
    expect(terminal?.detail).toContain('tmux_mirror.enabled=true')
    expect(terminal?.detail).toContain('/mirror on')
    const text = renderReport(checks)
    expect(text).toContain('Mirror')
    expect(text).toContain('pinned')
    expect(text).toContain('delivery unverified')
  })
  test('mirror off gives config prerequisite, not just on command', () => {
    const check = checkMirror({ ...config, tmux_mirror: { enabled: false } }, installed, '42').find((c) => c.id === 'mirror-terminal')
    expect(check?.status).toBe('warn')
    expect(check?.fix).toContain('tmux_mirror.enabled=true')
    expect(check?.fix).toContain('external operator')
  })
  test('another allowed DM is not the runtime mirror target', () => {
    const check = checkMirror({ ...config, allowed_chat_ids: [7, 42] }, installed, '42').find((c) => c.id === 'mirror-terminal')
    expect(check?.status).toBe('warn')
    expect(check?.detail).toContain('allowed_chat_ids[0]')
  })
  test('group mirror is not reported enabled for a private chat', () => {
    expect(checkMirror({ ...config, allowed_chat_ids: [-100] }, installed, '-100').find((c) => c.id === 'mirror-terminal')?.status).toBe('warn')
  })
  test('multichat policy unverified must not claim enabled for DM', () => {
    expect(checkMirror({ ...config, multichat: { enabled: true } }, installed, '42').find((c) => c.id === 'mirror-terminal')?.status).toBe('warn')
  })
  test('missing config and hooks are visibly incomplete', () => {
    const checks = checkMirror(null, null, '42')
    expect(checks.find((c) => c.id === 'mirror-hooks')?.status).toBe('warn')
    expect(checks.find((c) => c.id === 'mirror-terminal')?.status).toBe('warn')
  })
})

describe('DM allowlist inference', () => {
  test('user without --chat must be in chat allowlist too', () => {
    const checks = checkAllowlist('TELEGRAM_ALLOWED_USER_IDS=42\nTELEGRAM_ALLOWED_CHAT_IDS=7', '42')
    expect(checks.find((c) => c.id === 'allowlist-chat')?.status).toBe('fail')
  })
  test('matching DM passes', () => {
    expect(checkAllowlist('TELEGRAM_ALLOWED_USER_IDS=42\nTELEGRAM_ALLOWED_CHAT_IDS=42', '42').every((c) => c.status === 'pass')).toBe(true)
  })
  test('explicit group chat overrides inferred DM id', () => {
    expect(checkAllowlist('TELEGRAM_ALLOWED_USER_IDS=42\nTELEGRAM_ALLOWED_CHAT_IDS=-100', '42', '-100').every((c) => c.status === 'pass')).toBe(true)
  })
})

describe('documented diagnostic invocation', () => {
  const skillDir = resolve(import.meta.dir, '..')
  const repoDir = resolve(skillDir, '../..')
  test('skill resolves doctor from its own absolute directory and works outside checkout', () => {
    const skill = readFileSync(join(skillDir, 'SKILL.md'), 'utf8')
    expect(skill).toContain('doctor_skill_dir="/absolute/path/to/skills/doctor-dashi-plugin"')
    const command = skill.match(/bun "\$doctor_skill_dir\/scripts\/doctor.ts"/)
    expect(command).not.toBeNull()
    const result = spawnSync(process.execPath, [join(skillDir, 'scripts/doctor.ts'), '--help'], { cwd: '/tmp', encoding: 'utf8' })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('--check-latest')
  })
  test('guide doctor command resolves after cd plugin', () => {
    const guide = readFileSync(join(repoDir, 'docs/GUIDE.ru.md'), 'utf8')
    const script = guide.match(/bun ([^\s]+doctor\.ts) --plugin-dir "\$PWD"/)?.[1]
    expect(script).toBeDefined()
    expect(existsSync(resolve(repoDir, 'plugin', script ?? 'missing'))).toBe(true)
  })
})

describe('config paths belong to runtime CWD', () => {
  test('relative explicit file resolves from plugin runtime, not diagnostic CWD', () => {
    const result = resolveDoctorConfig('TELEGRAM_CONFIG_FILE=state/custom.json', '/home/student', (path) => {
      expect(path).toBe('/runtime/plugin/state/custom.json')
      return '{}'
    }, '/runtime/plugin')
    expect(result.configPath).toBe('/runtime/plugin/state/custom.json')
    expect(result.check.status).toBe('pass')
  })
  test('relative state root resolves from plugin runtime', () => {
    const result = resolveDoctorConfig('TELEGRAM_STATE_DIR=../state', '/home/student', (path) => {
      expect(path).toBe('/runtime/state/config.json')
      return '{}'
    }, '/runtime/plugin')
    expect(result.stateDir).toBe('/runtime/state')
    expect(result.check.status).toBe('pass')
  })
  test('valid env flag overrides invalid file flag before validation, like runtime', () => {
    const result = resolveDoctorConfig('TELEGRAM_ASK_USER_QUESTION_ENABLED=off', '/home/student', () => '{"ask_user_question":{"enabled":"wrong"}}')
    expect(result.config?.ask_user_question).toMatchObject({ enabled: false })
    expect(result.check.status).toBe('pass')
  })
})

describe('effective config access edge cases', () => {
  for (const { chats, status } of [
    { chats: ['42,43'], status: 'fail' },
    { chats: [' 42 '], status: 'fail' },
    { chats: [42], status: 'pass' },
    { chats: ['42'], status: 'pass' },
    { chats: [], status: 'fail' },
  ]) {
    test(`CLI compares original chat elements for DM: ${JSON.stringify(chats)}`, () => {
      const fixture = mkdtempSync(join(tmpdir(), 'doctor-allowlist-'))
      try {
        writeFileSync(join(fixture, 'config.json'), JSON.stringify({ allowed_user_ids: [42], allowed_chat_ids: chats }))
        writeFileSync(join(fixture, 'channel.env'), 'TELEGRAM_CONFIG_FILE=config.json')
        writeFileSync(join(fixture, 'settings.json'), '{}')
        const result = spawnSync(process.execPath, [join(import.meta.dir, 'doctor.ts'),
          '--json', '--no-autodetect', '--plugin-dir', fixture,
          '--env', join(fixture, 'channel.env'), '--settings', join(fixture, 'settings.json'), '--user', '42',
        ], { encoding: 'utf8', env: { ...process.env, HOME: fixture, PATH: fixture } })
        const report = JSON.parse(result.stdout) as { checks: Check[] }
        expect(report.checks.find((c) => c.id === 'config-source')?.status).toBe('pass')
        expect(report.checks.find((c) => c.id === 'allowlist-user')?.status).toBe('pass')
        expect(report.checks.find((c) => c.id === 'allowlist-chat')?.status).toBe(status)
      } finally {
        rmSync(fixture, { recursive: true, force: true })
      }
    })
  }

  test('explicit empty chat allowlist blocks known DM rather than using defaults', () => {
    const check = checkAllowlist('TELEGRAM_ALLOWED_USER_IDS=42\nTELEGRAM_ALLOWED_CHAT_IDS=', '42').find((c) => c.id === 'allowlist-chat')
    expect(check?.status).toBe('fail')
    expect(check?.detail).not.toContain('default applies')
  })
  test('duplicate assignments are ambiguous without knowing the env loader', () => {
    const result = resolveDoctorConfig('TELEGRAM_ALLOWED_USER_IDS=42\nTELEGRAM_ALLOWED_CHAT_IDS=42\nTELEGRAM_ALLOWED_CHAT_IDS=7', '/home/student', () => '{}')
    expect(result.check.status).toBe('warn')
    expect(result.config).toBeNull()
    expect(result.check.detail).toContain('duplicate env assignments')
  })
  test('duplicate explicit config paths cannot silently select the wrong security config', () => {
    const result = resolveDoctorConfig('TELEGRAM_CONFIG_FILE=/a\nTELEGRAM_CONFIG_FILE=/b', '/home/student', () => '{}')
    expect(result.config).toBeNull()
    expect(result.check.detail).toContain('duplicate env assignments')
  })
})


describe('autonomous profile CLI coverage', () => {
  for (const readable of [true, false]) {
    test(`bypass alone never requires the permission endpoint; settings readable=${readable}`, () => {
      const fixture = mkdtempSync(join(tmpdir(), 'doctor-autonomous-'))
      try {
        writeFileSync(join(fixture, 'config.json'), JSON.stringify({ webhook: { enabled: true, port: 65534 } }))
        writeFileSync(join(fixture, 'channel.env'), 'TELEGRAM_CONFIG_FILE=config.json')
        if (readable) writeFileSync(join(fixture, 'settings.json'), JSON.stringify({ permissions: { defaultMode: 'bypassPermissions' } }))
        const units = join(fixture, 'units')
        // A bypass launch also covers unreadable settings: missing evidence is a warning.
        mkdirSync(units)
        writeFileSync(join(units, 'channel-test.service'), `[Service]\nWorkingDirectory=${fixture}\nEnvironmentFile=${fixture}/channel.env\nExecStart=/usr/bin/tmux new-session -s test 'claude --permission-mode bypassPermissions'`)
        const result = spawnSync(process.execPath, [join(import.meta.dir, 'doctor.ts'), '--json', '--plugin-dir', fixture,
          '--fleet-dir', units, '--env', join(fixture, 'channel.env'), '--settings', join(fixture, 'settings.json')],
          { encoding: 'utf8', env: { ...process.env, HOME: fixture, PATH: fixture } })
        const report = JSON.parse(result.stdout) as { checks: Check[] }
        expect(report.checks.some((c) => c.id === 'permission-endpoint')).toBe(false)
        expect(report.checks.some((c) => c.id === 'permission-gate' && c.status === 'fail')).toBe(false)
        if (readable) expect(report.checks.find((c) => c.id === 'permission-gate')?.status).toBe('pass')
        else expect(report.checks.find((c) => c.id === 'settings-readable')?.status).toBe('warn')
      } finally { rmSync(fixture, { recursive: true, force: true }) }
    })
  }
})

describe('macOS read-only launch discovery', () => {
  const wrapper = [
    '#!/bin/sh',
    'ENV_FILE="/private/agent/channel.env"',
    'TMUX_SESSION="channel-agent"',
    'TMUX_BIN="/opt/homebrew/bin/tmux"',
    'CLAUDE_CMD="claude --permission-mode bypassPermissions server:dashi-channel"',
    '. "${ENV_FILE}"',
    '"${TMUX_BIN}" -L channel-socket new-session -d -s "${TMUX_SESSION}" "${CLAUDE_CMD}"',
  ].join('\n')

  test('literal wrapper infers env, actual session, socket and launch mode without executing shell', () => {
    const parsed = doctor.parseLaunchWrapper(wrapper)
    expect(parsed.envPath).toBe('/private/agent/channel.env')
    expect(parsed.sessionName).toBe('channel-agent')
    expect(parsed.sockets).toEqual(['channel-socket'])
    expect(parsed.bypassPermissions).toBe(true)
  })

  for (const value of ['"$HOME/channel.env"', '"$(touch /tmp/never-run-doctor)"', '"${ENV_FILE:-/fallback.env}"', '`pwd`', '"/one.env"\nENV_FILE="/two.env"', '"/one.env"\nif true; then ENV_FILE="/two.env"; fi']) {
    test(`dynamic or ambiguous ENV_FILE is not inferred: ${value}`, () => {
      expect(doctor.parseLaunchWrapper(wrapper.replace('"/private/agent/channel.env"', value)).envPath).toBeNull()
    })
  }
  test('dynamic session and unused assignment are not guessed', () => {
    expect(doctor.parseLaunchWrapper(wrapper.replace('"channel-agent"', '"channel-${AGENT}"')).sessionName).toBeNull()
    expect(doctor.parseLaunchWrapper('TMUX_SESSION="unused"\nENV_FILE="/unused.env"').sessionName).toBeNull()
    expect(doctor.parseLaunchWrapper('TMUX_SESSION="unused"\nENV_FILE="/unused.env"').envPath).toBeNull()
  })
  test('literal direct tmux session supported; multiple new-session commands are ambiguous', () => {
    expect(doctor.parseLaunchWrapper('tmux new-session -s "literal-session" "claude"').sessionName).toBe('literal-session')
    expect(doctor.parseLaunchWrapper(wrapper + '\ntmux new-session -s second claude').sessionName).toBeNull()
  })
  test('assignments inside conditional or function bodies are unknown even without indentation', () => {
    for (const prefix of ['if false; then', 'configure() {', 'for item in one; do']) {
      const parsed = doctor.parseLaunchWrapper(prefix + '\n' + wrapper + '\nfi')
      expect(parsed.envPath).toBeNull()
      expect(parsed.sessionName).toBeNull()
      expect(parsed.bypassPermissions).toBeNull()
    }
  })
  test('dynamic or unbound TMUX_BIN cannot identify an actual tmux launch', () => {
    for (const source of [wrapper.replace('TMUX_BIN="/opt/homebrew/bin/tmux"', ''), wrapper.replace('TMUX_BIN="/opt/homebrew/bin/tmux"', 'TMUX_BIN="$(choose-command)"')]) {
      expect(doctor.parseLaunchWrapper(source).sessionName).toBeNull()
      expect(doctor.parseLaunchWrapper(source).bypassPermissions).toBeNull()
    }
  })
  test('flags inside Claude argument text or after -- never establish bypass mode', () => {
    for (const command of [
      `CLAUDE_CMD='claude --append-system-prompt " --permission-mode bypassPermissions "'`,
      `CLAUDE_CMD='claude -- --permission-mode bypassPermissions'`,
      `CLAUDE_CMD='claude --append-system-prompt --permission-mode bypassPermissions'`,
    ]) {
      const source = wrapper.replace('CLAUDE_CMD="claude --permission-mode bypassPermissions server:dashi-channel"', command)
      expect(doctor.parseLaunchWrapper(source).bypassPermissions).toBeNull()
    }
  })
  test('repeated tmux sessions, dynamic sockets and conflicting modes are incomplete', () => {
    expect(doctor.parseLaunchWrapper(wrapper.replace('-s "${TMUX_SESSION}"', '-s first -s second')).sessionName).toBeNull()
    expect(doctor.parseLaunchWrapper(wrapper.replace('-L channel-socket', '-L "$(socket)"')).socketKnown).toBe(false)
    expect(doctor.parseLaunchWrapper(wrapper.replace('claude --permission-mode bypassPermissions', 'claude --permission-mode bypassPermissions --permission-mode default')).bypassPermissions).toBeNull()
  })
  test('commented gate flags never establish bypass mode', () => {
    expect(doctor.parseLaunchWrapper(wrapper.replace('claude --permission-mode bypassPermissions server:dashi-channel', 'claude server:dashi-channel') + '\n# --permission-mode bypassPermissions').bypassPermissions).toBe(false)
  })

  function withLaunchDir(run: (dir: string, readPlist: (p: string) => unknown) => void) {
    const dir = mkdtempSync(join(tmpdir(), 'doctor-launchd-'))
    try { run(dir, (p) => JSON.parse(readFileSync(p, 'utf8'))) }
    finally { rmSync(dir, { recursive: true, force: true }) }
  }
  test('only the exact WorkingDirectory matches; wrapper/env values never reach diagnostic detail', () => {
    withLaunchDir((dir, readPlist) => {
      const script = join(dir, 'wrapper.sh')
      writeFileSync(script, wrapper + '\nTELEGRAM_BOT_TOKEN="sentinel-private-value"')
      writeFileSync(join(dir, 'unrelated.plist'), JSON.stringify({ WorkingDirectory: '/installed/plugin-old', ProgramArguments: [script] }))
      writeFileSync(join(dir, 'agent.plist'), JSON.stringify({ WorkingDirectory: '/installed/plugin', ProgramArguments: ['/bin/sh', script] }))
      const result = doctor.discoverLaunchd('/installed/plugin', dir, readPlist)
      expect(result.envPath).toBe('/private/agent/channel.env')
      expect(result.sessionName).toBe('channel-agent')
      expect(result.wrapperPath).toBe(script)
      expect(result.check.status).toBe('pass')
      expect(JSON.stringify(result.check)).not.toContain('sentinel-private-value')
      expect(JSON.stringify(result.check)).not.toContain('channel-agent')
      expect(JSON.stringify(result.check)).not.toContain('/private/agent/channel.env')
    })
  })
  test('multiple matching plists are incomplete, never first-match wins', () => {
    withLaunchDir((dir, readPlist) => {
      for (const name of ['a.plist', 'b.plist']) writeFileSync(join(dir, name), JSON.stringify({ WorkingDirectory: '/installed/plugin', ProgramArguments: ['/wrapper.sh'] }))
      const result = doctor.discoverLaunchd('/installed/plugin', dir, readPlist)
      expect(result.envPath).toBeNull()
      expect(result.sessionName).toBeNull()
      expect(result.check.status).toBe('warn')
      expect(result.check.detail).toContain('incomplete coverage')
    })
  })
  test('unreadable wrapper or shell -c launch is incomplete', () => {
    withLaunchDir((dir, readPlist) => {
      for (const args of [['/missing-wrapper.sh'], ['/bin/sh', '-c', 'exec /wrapper.sh']]) {
        writeFileSync(join(dir, 'agent.plist'), JSON.stringify({ WorkingDirectory: '/installed/plugin', ProgramArguments: args }))
        const result = doctor.discoverLaunchd('/installed/plugin', dir, readPlist)
        expect(result.envPath).toBeNull()
        expect(result.sessionName).toBeNull()
        expect(result.check.status).toBe('warn')
        expect(result.check.detail).toContain('incomplete coverage')
      }
    })
  })
  test('dynamic wrapper fields have incomplete coverage without leaking expressions', () => {
    withLaunchDir((dir, readPlist) => {
      const script = join(dir, 'wrapper.sh')
      writeFileSync(script, wrapper.replace('"/private/agent/channel.env"', '"$(echo sentinel-secret)"'))
      writeFileSync(join(dir, 'agent.plist'), JSON.stringify({ WorkingDirectory: '/installed/plugin', ProgramArguments: [script] }))
      const result = doctor.discoverLaunchd('/installed/plugin', dir, readPlist)
      expect(result.envPath).toBeNull()
      expect(result.sessionName).toBe('channel-agent')
      expect(result.check.status).toBe('warn')
      expect(result.check.detail).toContain('incomplete coverage')
      expect(JSON.stringify(result.check)).not.toContain('sentinel-secret')
    })
  })
  test('unreadable plists/directory and absent match explicitly report incomplete coverage', () => {
    withLaunchDir((dir, readPlist) => {
      writeFileSync(join(dir, 'broken.plist'), 'not-a-plist')
      for (const path of [dir, join(dir, 'absent')]) {
        const result = doctor.discoverLaunchd('/installed/plugin', path, readPlist)
        expect(result.check.status).toBe('warn')
        expect(result.check.detail).toContain('incomplete coverage')
      }
    })
  })
  test('missing PATH lsof on macOS retries /usr/sbin/lsof', () => {
    const commands: string[] = []
    const result = doctor.probeLsof('macos', ['-a', '-p', '123', '-d', 'cwd', '-Fn'], (cmd, args) => {
      commands.push(cmd)
      expect(args).toEqual(['-a', '-p', '123', '-d', 'cwd', '-Fn'])
      return cmd === '/usr/sbin/lsof' ? { code: 0, stdout: 'n/installed/plugin\n', stderr: '' } : { code: -1, stdout: '', stderr: '' }
    })
    expect(commands).toEqual(['lsof', '/usr/sbin/lsof'])
    expect(result.stdout).toBe('n/installed/plugin\n')
  })
  test('working PATH lsof is used directly; Linux never probes macOS path', () => {
    for (const os of ['macos', 'linux'] as const) {
      const commands: string[] = []
      doctor.probeLsof(os, [], (cmd) => { commands.push(cmd); return { code: os === 'linux' ? -1 : 0, stdout: '', stderr: '' } })
      expect(commands).toEqual(['lsof'])
    }
  })
})


describe('macOS discovery CLI integration', () => {
  for (const mode of ['inferred', 'explicit', 'disabled', 'dynamic']) {
    test.skipIf(process.platform !== 'darwin')(`launchd discovery ${mode}`, () => {
      const fixture = mkdtempSync(join(tmpdir(), 'doctor-mac-cli-'))
      try {
        const launchDir = join(fixture, 'Library', 'LaunchAgents')
        mkdirSync(launchDir, { recursive: true })
        const pluginDir = join(fixture, 'plugin')
        mkdirSync(pluginDir)
        const envFile = join(fixture, 'inferred.env')
        const explicitEnv = join(fixture, 'explicit.env')
        writeFileSync(envFile, 'TELEGRAM_ALLOWED_USER_IDS=42\nTELEGRAM_ALLOWED_CHAT_IDS=42')
        writeFileSync(explicitEnv, 'TELEGRAM_ALLOWED_USER_IDS=43\nTELEGRAM_ALLOWED_CHAT_IDS=43')
        writeFileSync(join(pluginDir, 'settings.json'), '{}')
        const wrapperPath = join(fixture, 'wrapper.sh')
        writeFileSync(wrapperPath, [
          `ENV_FILE="${mode === 'dynamic' ? '${HOME}/sentinel.env' : envFile}"`,
          'TMUX_SESSION="inferred-session"',
          'TMUX_BIN="/opt/homebrew/bin/tmux"',
          'CLAUDE_CMD="claude --permission-mode bypassPermissions server:dashi-channel"',
          '. "${ENV_FILE}"',
          '"${TMUX_BIN}" new-session -d -s "${TMUX_SESSION}" "${CLAUDE_CMD}"',
        ].join('\n'))
        const xmlEscape = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;')
        writeFileSync(join(launchDir, 'test.plist'), `<?xml version="1.0"?><plist version="1.0"><dict><key>WorkingDirectory</key><string>${xmlEscape(pluginDir)}</string><key>ProgramArguments</key><array><string>${xmlEscape(wrapperPath)}</string></array></dict></plist>`)
        writeFileSync(join(fixture, 'tmux'), '#!/bin/sh\nif [ "$1" = "-V" ]; then echo tmux; else echo "Listening for channel messages from: server:dashi-channel"; fi\n')
        chmodSync(join(fixture, 'tmux'), 0o700)
        const args = [join(import.meta.dir, 'doctor.ts'), '--json', '--plugin-dir', pluginDir, '--settings', join(pluginDir, 'settings.json'), '--user', mode === 'explicit' ? '43' : '42']
        if (mode === 'explicit') args.push('--env', explicitEnv, '--session', 'explicit-session')
        if (mode === 'disabled') args.push('--no-autodetect')
        const result = spawnSync(process.execPath, args, { encoding: 'utf8', env: { ...process.env, HOME: fixture, PATH: fixture } })
        const report = JSON.parse(result.stdout) as { checks: Check[] }
        const check = (id: string) => report.checks.find((c) => c.id === id)
        if (mode === 'disabled') {
          expect(check('autodetect')).toBeUndefined()
          expect(check('env-unknown')).toBeDefined()
          expect(check('live-session')).toBeUndefined()
        } else {
          expect(check('autodetect')?.status).toBe(mode === 'dynamic' ? 'warn' : 'pass')
          expect(check('live-session')?.title).toContain(mode === 'explicit' ? 'explicit-session' : 'inferred-session')
          expect(check('permission-gate')?.status).toBe('pass')
          if (mode === 'dynamic') {
            expect(check('env-unknown')).toBeDefined()
            expect(result.stdout).not.toContain('sentinel.env')
          } else {
            expect(check('env-unknown')).toBeUndefined()
            expect(check('allowlist-user')?.status).toBe('pass')
          }
        }
        expect(report.checks.some((c) => c.id === 'permission-endpoint')).toBe(false)
      } finally { rmSync(fixture, { recursive: true, force: true }) }
    })
  }
})


describe('owner ID configured CLI check', () => {
  for (const { config, env, status } of [
    { config: {}, env: '', status: 'fail' },
    { config: { allowed_user_ids: [] }, env: '', status: 'fail' },
    { config: { allowed_user_ids: [42] }, env: '', status: 'pass' },
    { config: { allowed_user_ids: [7] }, env: 'TELEGRAM_ALLOWED_USER_IDS=42', status: 'pass' },
    { config: { allowed_user_ids: [42] }, env: 'TELEGRAM_ALLOWED_USER_IDS=', status: 'fail' },
  ]) {
    test(`effective owner check ${JSON.stringify(config)} ${env} => ${status}`, () => {
      const fixture = mkdtempSync(join(tmpdir(), 'doctor-owner-'))
      try {
        writeFileSync(join(fixture, 'config.json'), JSON.stringify(config))
        writeFileSync(join(fixture, 'channel.env'), `TELEGRAM_CONFIG_FILE=config.json\n${env}`)
        writeFileSync(join(fixture, 'settings.json'), '{}')
        const result = spawnSync(process.execPath, [join(import.meta.dir, 'doctor.ts'),
          '--json', '--no-autodetect', '--plugin-dir', fixture,
          '--env', join(fixture, 'channel.env'), '--settings', join(fixture, 'settings.json'),
        ], { encoding: 'utf8', env: { ...process.env, HOME: fixture, PATH: fixture } })
        const report = JSON.parse(result.stdout) as { checks: Check[] }
        expect(report.checks.find((c) => c.id === 'owner-id-configured')?.status).toBe(status)
      } finally { rmSync(fixture, { recursive: true, force: true }) }
    })
  }
})

describe('installed channel: owner check runs the runtime config probe under the launcher env (#167 fix)', () => {
  const pluginDir = resolve(import.meta.dir, '..', '..', '..', 'plugin')
  for (const { name, stateDotEnv, alt, status } of [
    { name: 'empty owner override in the absolute state .env', stateDotEnv: 'TELEGRAM_ALLOWED_USER_IDS=\n', alt: { allowed_user_ids: [42] }, status: 'fail' },
    { name: 'wrapper pins <state>/config.json over an alternate TELEGRAM_CONFIG_FILE', stateDotEnv: null, alt: {}, status: 'pass' },
  ]) {
    test(`${name} => ${status}`, () => {
      const fixture = mkdtempSync(join(tmpdir(), 'doctor-owner-probe-'))
      try {
        const state = join(fixture, 'state'); const workspace = join(fixture, 'ws'); mkdirSync(state); mkdirSync(workspace)
        const configPath = join(state, 'config.json'); const envPath = join(state, 'channel.env')
        writeFileSync(configPath, JSON.stringify({ allowed_user_ids: [42] }))
        writeFileSync(join(state, 'alt.json'), JSON.stringify(alt))
        if (stateDotEnv !== null) writeFileSync(join(state, '.env'), stateDotEnv)
        writeFileSync(envPath, `TELEGRAM_BOT_TOKEN=123:probe_TEST_secret\nTELEGRAM_STATE_DIR='${state}'\nTELEGRAM_CONFIG_FILE='${join(state, 'alt.json')}'\n`)
        writeFileSync(join(state, 'install.json'), JSON.stringify({ agent: 'student', workspace, stateDir: state, settings: join(fixture, 'settings.json'), platform: 'Linux', service: 'channel-student.service', serviceFile: join(state, 'channel-student.service'), session: 'channel-student', envFile: envPath, pluginDir }))
        writeFileSync(join(fixture, 'settings.json'), '{}')
        const result = spawnSync(process.execPath, [join(import.meta.dir, 'doctor.ts'),
          '--json', '--no-autodetect', '--plugin-dir', pluginDir, '--env-loader', 'shell',
          '--env', envPath, '--settings', join(fixture, 'settings.json'),
        ], { encoding: 'utf8', env: { ...process.env, HOME: fixture, PATH: fixture } })
        expect(result.stdout).not.toContain('probe_TEST_secret')
        const report = JSON.parse(result.stdout) as { checks: Check[] }
        const check = report.checks.find((c) => c.id === 'owner-id-configured')
        expect(check?.status).toBe(status)
        if (status === 'fail') expect(check?.fix).toBe(doctor.ownerFixHint(configPath, envPath))
      } finally { rmSync(fixture, { recursive: true, force: true }) }
    })
  }
})

describe('installed channel: a runtime probe that cannot run is "unverified", never a static PASS (#167)', () => {
  const pluginDir = resolve(import.meta.dir, '..', '..', '..', 'plugin')
  test('recorded workspace removed => owner-id-configured warn (unverified), as update.sh refuses', () => {
    const fixture = mkdtempSync(join(tmpdir(), 'doctor-owner-unverified-'))
    try {
      const state = join(fixture, 'state'); const workspace = join(fixture, 'ws-removed'); mkdirSync(state)
      const envPath = join(state, 'channel.env')
      writeFileSync(join(state, 'config.json'), JSON.stringify({ allowed_user_ids: [42] }))
      writeFileSync(envPath, `TELEGRAM_BOT_TOKEN=123:probe_TEST_secret\nTELEGRAM_STATE_DIR='${state}'\n`)
      writeFileSync(join(state, 'install.json'), JSON.stringify({ agent: 'student', workspace, stateDir: state, settings: join(fixture, 'settings.json'), platform: 'Linux', service: 'channel-student.service', serviceFile: join(state, 'channel-student.service'), session: 'channel-student', envFile: envPath, pluginDir }))
      writeFileSync(join(fixture, 'settings.json'), '{}')
      const result = spawnSync(process.execPath, [join(import.meta.dir, 'doctor.ts'),
        '--json', '--no-autodetect', '--plugin-dir', pluginDir, '--env-loader', 'shell',
        '--env', envPath, '--settings', join(fixture, 'settings.json'),
      ], { encoding: 'utf8', env: { ...process.env, HOME: fixture, PATH: fixture } })
      expect(result.stdout).not.toContain('probe_TEST_secret')
      const report = JSON.parse(result.stdout) as { checks: Check[] }
      const check = report.checks.find((c) => c.id === 'owner-id-configured')
      expect(check?.status).toBe('warn')
      expect(check?.detail).toContain('unverified')
    } finally { rmSync(fixture, { recursive: true, force: true }) }
  })
})

describe('owner ID FAIL carries the same fix hint as update.sh (#167)', () => {
  const repoRoot = resolve(import.meta.dir, '..', '..', '..')
  for (const { config, status } of [
    { config: {}, status: 'fail' },
    { config: { allowed_user_ids: [42] }, status: 'pass' },
  ]) {
    test(`owner ${JSON.stringify(config)} => ${status}`, async () => {
      const { ownerFixHint } = await import(join(repoRoot, 'plugin', 'scripts', 'config-probe.ts'))
      const fixture = mkdtempSync(join(tmpdir(), 'doctor-owner-hint-'))
      try {
        const configPath = join(fixture, 'config.json'); const envPath = join(fixture, 'channel.env')
        writeFileSync(configPath, JSON.stringify(config))
        writeFileSync(envPath, `TELEGRAM_CONFIG_FILE=${configPath}\n`)
        writeFileSync(join(fixture, 'settings.json'), '{}')
        const result = spawnSync(process.execPath, [join(import.meta.dir, 'doctor.ts'),
          '--json', '--no-autodetect', '--plugin-dir', fixture,
          '--env', envPath, '--settings', join(fixture, 'settings.json'),
        ], { encoding: 'utf8', env: { ...process.env, HOME: fixture, PATH: fixture } })
        const report = JSON.parse(result.stdout) as { checks: Check[] }
        const check = report.checks.find((c) => c.id === 'owner-id-configured')
        expect(check?.status).toBe(status)
        if (status === 'fail') expect(check?.fix).toBe(ownerFixHint(configPath, envPath))
      } finally { rmSync(fixture, { recursive: true, force: true }) }
    })
  }
})

describe('explicit shell env-loader provenance', () => {
  for (const { loader, extra, expected } of [
    { loader: true, extra: '', expected: 'pass' },
    { loader: false, extra: '', expected: 'warn' },
    { loader: true, extra: '\nTELEGRAM_WORKSPACE_ROOT=$HOME/workspace', expected: 'warn' },
    { loader: true, extra: '\nTELEGRAM_WORKSPACE_ROOT="$(touch sentinel)"', expected: 'warn' },
    { loader: true, extra: '\nTELEGRAM_ALLOWED_USER_IDS=42\nTELEGRAM_ALLOWED_USER_IDS=7', expected: 'warn' },
  ]) {
    test(`quoted renderer paths, shell=${loader}, extra=${extra} => ${expected}`, () => {
      const fixture = mkdtempSync(join(tmpdir(), 'doctor-shell-env-'))
      try {
        const state = join(fixture, 'state $literal `literal` # literal')
        mkdirSync(state)
        const config = join(state, 'config.json')
        writeFileSync(config, JSON.stringify({ allowed_user_ids: [42] }))
        writeFileSync(join(fixture, 'channel.env'), [
          `TELEGRAM_STATE_DIR='${state}'`, `TELEGRAM_CONFIG_FILE='${config}'`,
          `TELEGRAM_WORKSPACE_ROOT='${fixture}'`,
        ].join('\n') + extra)
        writeFileSync(join(fixture, 'settings.json'), '{}')
        const args = [join(import.meta.dir, 'doctor.ts'), '--json', '--no-autodetect',
          '--plugin-dir', fixture, '--env', join(fixture, 'channel.env'), '--settings', join(fixture, 'settings.json')]
        if (loader) args.push('--env-loader', 'shell')
        const result = spawnSync(process.execPath, args, { cwd: fixture, encoding: 'utf8', env: { ...process.env, HOME: fixture, PATH: fixture } })
        expect(result.status).not.toBe(2)
        const report = JSON.parse(result.stdout) as { checks: Check[] }
        expect(report.checks.find(c => c.id === 'owner-id-configured')?.status).toBe(expected)
        expect(report.checks.find(c => c.id === 'config-source')?.status).toBe(expected)
        expect(existsSync(join(fixture, 'sentinel'))).toBe(false)
      } finally { rmSync(fixture, { recursive: true, force: true }) }
    })
  }
})

// ---------------------------------------------------------------------------
// Channel process checks: duplicate claude, dead plugin, session relaunched
// without the dev-channels flag, bun missing from PATH. Process/tmux/lsof
// inspection is injected, so every case below runs on fixtures.
// ---------------------------------------------------------------------------
describe('channel process inspection (fixtures)', () => {
  const FLAG = '--dangerously-load-development-channels server:dashi-channel'
  const proc = (pid: number, ppid: number, args: string, started = 'Tue Dec  9 10:00:01 2026'): doctor.ProcInfo => ({ pid, ppid, started, args })
  const healthy = (): doctor.ProcInfo[] => [
    proc(100, 1, 'tmux: server'),
    proc(101, 100, '-bash'),
    proc(102, 101, `claude --permission-mode bypassPermissions ${FLAG}`),
    proc(103, 102, 'bun ./src/server.ts'),
  ]
  const run = (procs: doctor.ProcInfo[] | null, over: Partial<{ panePids: number[] | null; serverName: string | null; serverScript: string | null; webhookPort: string | null; listenerPids: number[] | null }> = {}): doctor.Check[] =>
    doctor.checkChannelProcesses({ panePids: [101], procs, serverName: 'dashi-channel', webhookPort: '8788', listenerPids: [103], ...over })
  const byId = (checks: doctor.Check[], id: string): doctor.Check => {
    const c = checks.find((x) => x.id === id)
    if (!c) throw new Error(`no check ${id}`)
    return c
  }

  test('parsePsOutput reads pid, ppid, start time and args (procps and macOS layouts)', () => {
    const text = [
      '  102   101 Tue Dec  9 10:00:01 2026 claude --permission-mode bypassPermissions',
      '    7     1 Thu Dec 11 17:35:13 2026 bun ./src/server.ts',
      'garbage line',
    ].join('\n')
    expect(doctor.parsePsOutput(text)).toEqual([
      { pid: 102, ppid: 101, started: 'Tue Dec  9 10:00:01 2026', args: 'claude --permission-mode bypassPermissions' },
      { pid: 7, ppid: 1, started: 'Thu Dec 11 17:35:13 2026', args: 'bun ./src/server.ts' },
    ])
  })

  test('parseLsofPids reads the -Fp field lines', () => {
    expect(doctor.parseLsofPids('p103\nf12\nn127.0.0.1:8788\np104\n')).toEqual([103, 104])
    expect(doctor.parseLsofPids('')).toEqual([])
  })

  test('channelServerName finds the .mcp.json server that runs server.ts', () => {
    const mcp = { mcpServers: { other: { command: 'node', args: ['x.js'] }, 'dashi-channel': { command: 'bun', args: ['./src/server.ts'] } } }
    expect(doctor.channelServerName(mcp)).toBe('dashi-channel')
    expect(doctor.channelServerName({ mcpServers: {} })).toBeNull()
    expect(doctor.channelServerName(null)).toBeNull()
  })

  test('healthy session: one claude, flag, bun child, port owned by it', () => {
    const checks = run(healthy())
    expect(checks.map((c) => c.status)).toEqual(['pass', 'pass', 'pass', 'pass'])
  })

  test('duplicate claude on one socket FAILs and lists pids with start times', () => {
    const procs = [...healthy(), proc(201, 101, `claude ${FLAG}`, 'Mon Dec  7 08:00:00 2026')]
    const c = byId(run(procs), 'channel-single-claude')
    expect(c.status).toBe('fail')
    expect(c.detail).toContain('102')
    expect(c.detail).toContain('201')
    expect(c.detail).toContain('Mon Dec  7 08:00:00 2026')
  })

  test('a claude -p child of the session is not a duplicate', () => {
    const procs = [...healthy(), proc(300, 102, 'claude -p summarise')]
    expect(byId(run(procs), 'channel-single-claude').status).toBe('pass')
  })

  test('a claude outside the channel socket panes is not counted', () => {
    const procs = [...healthy(), proc(400, 1, 'claude --model x')]
    expect(byId(run(procs), 'channel-single-claude').status).toBe('pass')
  })

  test('no claude process under the socket FAILs', () => {
    const c = byId(run([proc(101, 100, '-bash')]), 'channel-single-claude')
    expect(c.status).toBe('fail')
  })

  test('claude relaunched without the dev-channels flag FAILs: inbound disabled', () => {
    const procs = healthy().map((p) => (p.pid === 102 ? { ...p, args: 'claude --permission-mode bypassPermissions' } : p))
    const checks = run(procs)
    const c = byId(checks, 'channel-dev-channels')
    expect(c.status).toBe('fail')
    expect(c.detail).toContain('inbound disabled')
    expect(c.fix).toContain('never /restart')
    // outbound still works: the bun child and the port are fine
    expect(byId(checks, 'channel-plugin-process').status).toBe('pass')
    expect(byId(checks, 'channel-webhook-owner').status).toBe('pass')
  })

  test('--channels naming the server is accepted; a flag naming another server is not', () => {
    const named = healthy().map((p) => (p.pid === 102 ? { ...p, args: 'claude --channels server:dashi-channel' } : p))
    expect(byId(run(named), 'channel-dev-channels').status).toBe('pass')
    const other = healthy().map((p) => (p.pid === 102 ? { ...p, args: 'claude --dangerously-load-development-channels server:something-else' } : p))
    expect(byId(run(other), 'channel-dev-channels').status).toBe('fail')
    const equalsForm = healthy().map((p) => (p.pid === 102 ? { ...p, args: 'claude --dangerously-load-development-channels=server:dashi-channel --x' } : p))
    expect(byId(run(equalsForm), 'channel-dev-channels').status).toBe('pass')
  })

  test('without a known server name any server: channel satisfies the flag check', () => {
    const procs = healthy().map((p) => (p.pid === 102 ? { ...p, args: 'claude --channels server:whatever' } : p))
    expect(byId(run(procs, { serverName: null }), 'channel-dev-channels').status).toBe('pass')
  })

  test('claude without a bun server.ts child FAILs: plugin dead', () => {
    const procs = healthy().filter((p) => p.pid !== 103)
    const checks = run(procs, { listenerPids: [] })
    const c = byId(checks, 'channel-plugin-process')
    expect(c.status).toBe('fail')
    expect(c.detail).toContain('102')
    expect(byId(checks, 'channel-webhook-owner').status).toBe('skip')
  })

  test('a bun child behind a shell wrapper still counts', () => {
    const procs = [...healthy().filter((p) => p.pid !== 103), proc(110, 102, 'sh -c bun ./src/server.ts'), proc(111, 110, 'bun ./src/server.ts')]
    expect(byId(run(procs, { listenerPids: [111] }), 'channel-plugin-process').status).toBe('pass')
  })

  test('duplicate where the survivor has no bun child: both problems reported', () => {
    const procs = [proc(101, 100, '-bash'), proc(102, 101, `claude ${FLAG}`, 'Mon Dec  7 08:00:00 2026'), proc(202, 101, `claude ${FLAG}`)]
    const checks = run(procs, { listenerPids: [] })
    expect(byId(checks, 'channel-single-claude').status).toBe('fail')
    const plugin = byId(checks, 'channel-plugin-process')
    expect(plugin.status).toBe('fail')
    expect(plugin.detail).toContain('102')
    expect(plugin.detail).toContain('202')
  })

  test('webhook port held by another process FAILs; nobody listening FAILs; no probe is SKIP', () => {
    expect(byId(run(healthy(), { listenerPids: [999] }), 'channel-webhook-owner').status).toBe('fail')
    expect(byId(run(healthy(), { listenerPids: [] }), 'channel-webhook-owner').status).toBe('fail')
    expect(byId(run(healthy(), { listenerPids: null }), 'channel-webhook-owner').status).toBe('skip')
    expect(byId(run(healthy(), { webhookPort: null }), 'channel-webhook-owner').status).toBe('skip')
  })

  test('--channels with an attached value: a later -p prompt token is not a channel value', () => {
    expect(doctor.hasDevChannelsFlag('claude --channels=server:other -p server:dashi-channel', 'dashi-channel')).toBe(false)
    // a positional prompt after the attached value is not a value either
    const procs = healthy().map((p) => (p.pid === 102 ? { ...p, args: 'claude --channels=server:other server:dashi-channel' } : p))
    expect(byId(run(procs), 'channel-dev-channels').status).toBe('fail')
  })

  test('the flag after `--` is a prompt, not an option', () => {
    const procs = healthy().map((p) => (p.pid === 102 ? { ...p, args: 'claude -- --channels=server:dashi-channel' } : p))
    expect(byId(run(procs), 'channel-dev-channels').status).toBe('fail')
    const spaced = healthy().map((p) => (p.pid === 102 ? { ...p, args: 'claude -- --channels server:dashi-channel' } : p))
    expect(byId(run(spaced), 'channel-dev-channels').status).toBe('fail')
  })

  test('space form stops at the next option, even a short one', () => {
    expect(doctor.hasDevChannelsFlag('claude --channels server:other -p server:dashi-channel', 'dashi-channel')).toBe(false)
    expect(doctor.hasDevChannelsFlag('claude --channels server:other --model x server:dashi-channel', 'dashi-channel')).toBe(false)
    expect(doctor.hasDevChannelsFlag('claude --channels server:other server:dashi-channel', 'dashi-channel')).toBe(true)
  })

  test('nested interactive claude holding the only bun child: outer session has a dead plugin and the pair is a duplicate', () => {
    const procs = [
      proc(100, 1, 'tmux: server'),
      proc(101, 100, '-bash'),
      proc(102, 101, `claude ${FLAG}`),
      proc(150, 102, `claude ${FLAG}`),
      proc(151, 150, 'bun ./src/server.ts'),
    ]
    const checks = run(procs, { listenerPids: [151] })
    expect(byId(checks, 'channel-single-claude').status).toBe('fail')
    const plugin = byId(checks, 'channel-plugin-process')
    expect(plugin.status).toBe('fail')
    expect(plugin.detail).toContain('102')
  })

  test('a headless claude (-p / --print) is excluded, and its bun child never counts for the session', () => {
    for (const headless of ['claude -p summarise', 'claude --print summarise', 'claude --model x --print']) {
      const procs = [
        ...healthy().filter((p) => p.pid !== 103),
        proc(300, 102, headless),
        proc(301, 300, 'bun ./src/server.ts'),
      ]
      const checks = run(procs, { listenerPids: [301] })
      expect(byId(checks, 'channel-single-claude').status).toBe('pass')
      expect(byId(checks, 'channel-plugin-process').status).toBe('fail')
    }
  })

  test('a headless claude directly under a pane is not a session either', () => {
    const procs = [...healthy(), proc(310, 101, 'claude -p hello')]
    expect(byId(run(procs), 'channel-single-claude').status).toBe('pass')
  })

  test('bun with the plugin script as a later argument is not the plugin', () => {
    const procs = healthy().map((p) => (p.pid === 103 ? { ...p, args: 'bun ./unrelated.ts ./src/server.ts' } : p))
    const checks = run(procs, { serverScript: './src/server.ts' })
    expect(byId(checks, 'channel-plugin-process').status).toBe('fail')
    expect(byId(checks, 'channel-webhook-owner').status).toBe('skip')
  })

  test('bun entry point is matched against the configured script (run subcommand, options, absolute path)', () => {
    for (const args of ['bun run ./src/server.ts', 'bun --cwd /srv/p ./src/server.ts', 'bun --silent /srv/p/src/server.ts', 'bun src/server.ts']) {
      const procs = healthy().map((p) => (p.pid === 103 ? { ...p, args } : p))
      expect(byId(run(procs, { serverScript: '${CLAUDE_PLUGIN_ROOT}/src/server.ts' }), 'channel-plugin-process').status).toBe('pass')
    }
    const other = healthy().map((p) => (p.pid === 103 ? { ...p, args: 'bun ./other/server.ts' } : p))
    expect(byId(run(other, { serverScript: './src/server.ts' }), 'channel-plugin-process').status).toBe('fail')
  })

  test('channelServerScript returns the configured server.ts argument', () => {
    const mcp = { mcpServers: { 'dashi-channel': { command: 'bun', args: ['./src/server.ts'] } } }
    expect(doctor.channelServerScript(mcp)).toBe('./src/server.ts')
    expect(doctor.channelServerScript(null)).toBeNull()
  })

  test('unavailable tmux or ps inspection is SKIP, never a false PASS', () => {
    expect(run(healthy(), { panePids: null }).every((c) => c.status === 'skip')).toBe(true)
    expect(run(null).every((c) => c.status === 'skip')).toBe(true)
  })
})

describe('channel MCP log check', () => {
  test('ENOENT "Executable not found in $PATH" FAILs with a PATH hint', () => {
    const log = '{"debug":"Connection failed: spawn bun ENOENT … Executable not found in $PATH: \\"bun\\""}\n'
    const c = doctor.checkMcpLog(log, 'dashi-channel')
    expect(c.status).toBe('fail')
    expect(c.detail).toContain('Executable not found')
    expect(c.fix).toContain('.bun/bin')
  })

  test('a clean log passes; no log is SKIP', () => {
    expect(doctor.checkMcpLog('{"debug":"Connection established"}\n', 'dashi-channel').status).toBe('pass')
    expect(doctor.checkMcpLog(null, 'dashi-channel').status).toBe('skip')
  })

  test('cache roots differ per OS', () => {
    expect(doctor.mcpLogRoots('linux', '/h')).toEqual(['/h/.cache/claude-cli-nodejs'])
    expect(doctor.mcpLogRoots('macos', '/h')).toEqual(['/h/Library/Caches/claude-cli-nodejs'])
  })

  describe('findLatestMcpLog', () => {
    const withRoot = (fn: (root: string, mk: (project: string, file: string, mtimeSec: number) => string) => void): void => {
      const root = mkdtempSync(join(tmpdir(), 'mcplog-'))
      try {
        fn(root, (project, file, mtime) => {
          const dir = join(root, project, 'mcp-logs-dashi-channel')
          mkdirSync(dir, { recursive: true })
          const p = join(dir, file)
          writeFileSync(p, file)
          utimesSync(p, mtime, mtime)
          return p
        })
      } finally { rmSync(root, { recursive: true, force: true }) }
    }

    test('picks the newest file of the session cwd project dir that is newer than the claude start', () => {
      withRoot((root, mk) => {
        mk('-other-project', 'new.jsonl', 3000)
        mk('-work-space', 'old.jsonl', 1000)
        const mineNewer = mk('-work-space', 'mid.jsonl', 2000)
        expect(doctor.findLatestMcpLog([root], 'dashi-channel', '/work/space', 1500 * 1000)).toBe(mineNewer)
        expect(doctor.findLatestMcpLog([root], 'no-such-server', '/work/space', 0)).toBeNull()
      })
    })

    test('a log of another project is never used, even when it is newer', () => {
      withRoot((root, mk) => {
        mk('-other-project', 'new.jsonl', 3000)
        expect(doctor.findLatestMcpLog([root], 'dashi-channel', '/work/space', 0)).toBeNull()
        expect(doctor.findLatestMcpLog([root], 'dashi-channel', null, 0)).toBeNull()
      })
    })

    test('a log older than the claude process start is stale evidence of a previous session', () => {
      withRoot((root, mk) => {
        mk('-work-space', 'old.jsonl', 1000)
        expect(doctor.findLatestMcpLog([root], 'dashi-channel', '/work/space', 2000 * 1000)).toBeNull()
        expect(doctor.findLatestMcpLog([root], 'dashi-channel', '/work/space', null)).toBeNull()
      })
    })
  })

  test('checkMcpLog SKIP names why there is no log', () => {
    expect(doctor.checkMcpLog(null, 'dashi-channel').detail).toContain('project')
  })
})

// ---------------------------------------------------------------------------
// CLI paths with fake tools on PATH: an unavailable probe tool is SKIP, never FAIL.
// ---------------------------------------------------------------------------
describe('channel process checks via CLI with missing tools', () => {
  const PS = [
    '  100     1 Tue Dec  9 10:00:00 2026 tmux: server',
    '  101   100 Tue Dec  9 10:00:00 2026 -bash',
    `  102   101 Tue Dec  9 10:00:01 2026 claude --dangerously-load-development-channels server:dashi-channel`,
    '  103   102 Tue Dec  9 10:00:02 2026 bun ./src/server.ts',
  ].join('\\n')

  const runCli = (withTools: string[]): doctor.Check[] => {
    const fixture = mkdtempSync(join(tmpdir(), 'doctor-chan-cli-'))
    try {
      const bin = join(fixture, 'bin')
      mkdirSync(bin)
      const tool = (name: string, body: string): void => {
        writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`)
        chmodSync(join(bin, name), 0o755)
      }
      if (withTools.includes('tmux')) tool('tmux', `case "$*" in *capture-pane*) echo '${doctor.LIVE_MARKER}'; exit 0;; *list-panes*) echo 101; exit 0;; esac\nexit 1`)
      if (withTools.includes('ps')) tool('ps', `printf '${PS}\\n'`)
      // Header only: ss works and lists no listener at all.
      if (withTools.includes('ss')) tool('ss', `echo 'State Recv-Q Send-Q Local Address:Port Peer Address:Port'`)
      if (withTools.includes('lsof')) tool('lsof', 'exit 1')
      writeFileSync(join(fixture, 'config.json'), JSON.stringify({ webhook: { enabled: true, port: 8788 } }))
      writeFileSync(join(fixture, 'channel.env'), 'TELEGRAM_CONFIG_FILE=config.json')
      writeFileSync(join(fixture, 'settings.json'), '{}')
      writeFileSync(join(fixture, '.mcp.json'), JSON.stringify({ mcpServers: { 'dashi-channel': { command: 'bun', args: ['./src/server.ts'] } } }))
      const result = spawnSync(process.execPath, [join(import.meta.dir, 'doctor.ts'), '--json', '--no-autodetect', '--plugin-dir', fixture,
        '--env', join(fixture, 'channel.env'), '--settings', join(fixture, 'settings.json'), '--session', 'chan'],
        { encoding: 'utf8', env: { ...process.env, HOME: fixture, PATH: bin } })
      return (JSON.parse(result.stdout) as { checks: doctor.Check[] }).checks
    } finally { rmSync(fixture, { recursive: true, force: true }) }
  }
  const status = (checks: doctor.Check[], id: string): string | undefined => checks.find((c) => c.id === id)?.status

  test('missing tmux: live-session and all four process checks are SKIP', () => {
    const checks = runCli(['ps', 'ss', 'lsof'])
    expect(status(checks, 'live-session')).toBe('skip')
    for (const id of ['channel-single-claude', 'channel-dev-channels', 'channel-plugin-process', 'channel-webhook-owner', 'channel-mcp-log']) {
      expect(status(checks, id)).toBe('skip')
    }
  })

  test('missing lsof with an empty ss listener list: webhook owner is SKIP, the other process checks still run', () => {
    const checks = runCli(['tmux', 'ps', 'ss'])
    expect(status(checks, 'channel-webhook-owner')).toBe('skip')
    expect(status(checks, 'channel-single-claude')).toBe('pass')
    expect(status(checks, 'channel-dev-channels')).toBe('pass')
    expect(status(checks, 'channel-plugin-process')).toBe('pass')
  })

  test('lsof present, ss empty: nobody listening on the port is still a FAIL', () => {
    const checks = runCli(['tmux', 'ps', 'ss', 'lsof'])
    expect(status(checks, 'channel-webhook-owner')).toBe('fail')
  })
})
