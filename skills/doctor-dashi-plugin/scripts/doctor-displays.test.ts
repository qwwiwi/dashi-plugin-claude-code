// Doctor: terminal mirror and live progress, installed state dir, --fix.
import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'

import { applyPatch } from '../../../plugin/scripts/patch-claude-settings.ts'
import { checkDisplays, checkProgressSurfaces, extractChatPolicies, renderReport, worstStatus, type Check, type DisplayInput } from './doctor.ts'

const FIX = "bun '/x/doctor.ts' --state-dir '/s' --fix"
const settings = applyPatch({}, { settingsPath: '/s', chatId: '42', webhookUrl: 'http://127.0.0.1:8089/hooks/agent', helperPath: '/post-hook.ts', liveProgress: true })
const ON = { tmux_mirror: { enabled: true }, live_progress: { enabled: true, with_mirror: true } }
function input(over: Partial<DisplayInput> = {}, config: Record<string, unknown> = {}): DisplayInput {
  const file = { allowed_user_ids: [42], allowed_chat_ids: [42], webhook: { enabled: true, port: 8089 }, ...ON, ...config }
  return { config: file, settings, webhookToken: true, liveKillSwitch: false, liveSwitchedOff: false, policy: null, pane: { state: 'ok', target: 'automatic' }, fixCommand: FIX, ...over }
}
const by = (checks: Check[], id: string) => checks.find((c) => c.id === id)

describe('checkDisplays', () => {
  test('a default installation passes every check', () => {
    const checks = checkDisplays(input())
    expect(checks.map((c) => [c.id, c.status])).toEqual([
      ['mirror-terminal', 'pass'], ['mirror-pane', 'pass'],
      ['live-progress', 'pass'], ['live-progress-hooks', 'pass'], ['live-progress-webhook', 'pass'],
    ])
  })
  test('absent keys: one plain sentence and one exact command', () => {
    const cfg = input({}, { tmux_mirror: undefined, live_progress: undefined })
    const checks = checkDisplays(cfg)
    for (const id of ['mirror-terminal', 'live-progress']) {
      expect(by(checks, id)).toMatchObject({ status: 'warn', fix: FIX })
      expect(by(checks, id)!.detail).toContain('not set in config.json')
    }
    expect(by(checks, 'mirror-pane')).toBeUndefined()
  })
  test('an explicit off is information, not a problem', () => {
    const checks = checkDisplays(input({ settings: {} }, { tmux_mirror: { enabled: false }, live_progress: { enabled: false } }))
    expect(checks.map((c) => c.status)).toEqual(['info', 'info'])
    expect(worstStatus([...checks, { id: 'x', title: '', status: 'pass', detail: '' }])).toBe('pass')
    expect(renderReport(checks)).toContain('[INFO]')
    expect(renderReport(checks)).toContain('0 FAIL, 0 WARN')
  })
  test('hooks missing: fail, fixed by one command', () => {
    expect(by(checkDisplays(input({ settings: {} })), 'live-progress-hooks')).toMatchObject({ status: 'fail', fix: FIX })
  })
  test('hooks that report to another chat never reach the message', () => {
    const other = applyPatch({}, { settingsPath: '/s', chatId: '-100', webhookUrl: 'http://127.0.0.1:8089/hooks/agent', helperPath: '/post-hook.ts', liveProgress: true })
    expect(by(checkDisplays(input({ settings: other })), 'live-progress-hooks')).toMatchObject({ status: 'fail', fix: FIX })
  })
  test('hooks that report to another port are named', () => {
    expect(by(checkDisplays(input({}, { webhook: { enabled: true, port: 8090 } })), 'live-progress-hooks')?.status).toBe('fail')
  })
  test('no webhook token, or the webhook off: the events are refused', () => {
    expect(by(checkDisplays(input({ webhookToken: false })), 'live-progress-webhook')).toMatchObject({ status: 'fail', fix: FIX })
    const off = by(checkDisplays(input({}, { webhook: { enabled: false, port: 8089 } })), 'live-progress-webhook')
    expect(off?.status).toBe('fail'); expect(off?.fix).toContain('webhook.enabled')
    expect(by(checkDisplays(input({ webhookToken: null })), 'live-progress-webhook')?.status).toBe('skip')
  })
  test('a pane that does not exist fails; a session not started yet does not', () => {
    const gone = by(checkDisplays(input({ pane: { state: 'missing', target: 'old:0.0' } })), 'mirror-pane')
    expect(gone?.status).toBe('fail'); expect(gone?.detail).toContain('old:0.0'); expect(gone?.fix).toContain('pane_target')
    expect(by(checkDisplays(input({ pane: { state: 'not-started', target: 'automatic' } })), 'mirror-pane')?.status).toBe('info')
    expect(by(checkDisplays(input({ pane: null })), 'mirror-pane')?.status).toBe('skip')
  })
  test('policy.yaml that silently blocks the owner chat is reported per display', () => {
    const chats = extractChatPolicies('chats:\n  "42":\n    mode: private\n    tmux_mirror: true\n    live_progress: false\n')
    const checks = checkDisplays(input({ policy: { path: '/w/policy.yaml', chats } }))
    expect(by(checks, 'mirror-terminal')?.status).toBe('pass')
    expect(by(checks, 'live-progress')).toMatchObject({ status: 'fail', fix: 'set live_progress: true for chat 42 in /w/policy.yaml, then restart the channel' })
    const absent = checkDisplays(input({ policy: { path: '/w/policy.yaml', chats: [] } }))
    expect(by(absent, 'mirror-terminal')?.status).toBe('fail')
    expect(by(checkDisplays(input({ policy: { path: '/w/policy.yaml', chats: null } })), 'mirror-terminal')?.status).toBe('warn')
  })
  test('never a group: a mirror whose first chat is a group fails without with_mirror', () => {
    const cfg = { allowed_chat_ids: [-100500, 42], live_progress: { enabled: false } }
    expect(by(checkDisplays(input({}, cfg)), 'mirror-terminal')?.status).toBe('fail')
    // with_mirror picks the private chat out of the same list.
    expect(by(checkDisplays(input({}, { allowed_chat_ids: [-100500, 42] })), 'mirror-terminal')?.status).toBe('pass')
    expect(by(checkDisplays(input({}, { allowed_chat_ids: [-100500] })), 'mirror-terminal')?.status).toBe('fail')
  })
  test('the displays would go to another allowed person: warned', () => {
    const c = by(checkDisplays(input({}, { allowed_user_ids: [42, 7], allowed_chat_ids: [7, 42] })), 'mirror-terminal')
    expect(c?.status).toBe('warn'); expect(c?.fix).toContain('owner_chat_ids')
  })
  test('live on without with_mirror keeps the mirror stopped', () => {
    expect(by(checkDisplays(input({}, { live_progress: { enabled: true } })), 'mirror-terminal')).toMatchObject({ status: 'warn', fix: FIX })
    expect(by(checkDisplays(input({}, { live_progress: { enabled: true, with_mirror: false } })), 'mirror-terminal')?.status).toBe('info')
  })
  test('switched off by command or by environment is the choice of the owner', () => {
    expect(by(checkDisplays(input({ liveSwitchedOff: true })), 'live-progress')).toMatchObject({ status: 'info' })
    expect(by(checkDisplays(input({ liveKillSwitch: true })), 'live-progress')).toMatchObject({ status: 'info' })
  })
  test('mirror and live message together are the default, not duplicate windows', () => {
    expect(checkProgressSurfaces(input().config).status).toBe('pass')
    expect(checkProgressSurfaces({ ...ON, status: { enabled: true } }).status).toBe('warn')
  })
})

// ── CLI against an installed state dir ──────────────────────────────────────
const pluginDir = resolve(import.meta.dir, '..', '..', '..', 'plugin')
const DOCTOR = join(import.meta.dir, 'doctor.ts')
const roots: string[] = []
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }) })

function installed(config: Record<string, unknown>, tmux = 'exit 1') {
  const root = mkdtempSync(join(tmpdir(), 'doctor displays ')); roots.push(root)
  const state = join(root, '.claude/channels/student'); const workspace = join(root, 'ws'); const bin = join(root, 'bin')
  for (const d of [state, workspace, bin]) mkdirSync(d, { recursive: true })
  const command = (name: string, body: string) => { writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`); chmodSync(join(bin, name), 0o755) }
  command('claude', 'echo "2.1.323 (Claude Code)"')
  command('tmux', `if [[ "$1" == -V ]]; then echo "tmux 3.4"; exit 0; fi\n${tmux}`)
  command('ss', 'echo State Recv-Q Send-Q Local Address:Port'); command('pgrep', 'exit 1'); command('ps', 'exit 0')
  command('bun', `exec '${process.execPath}' "$@"`)
  const configPath = join(state, 'config.json'); const envPath = join(state, 'channel.env'); const settingsPath = join(workspace, '.claude/settings.json')
  writeFileSync(configPath, JSON.stringify({ allowed_user_ids: [42], webhook: { enabled: true, port: 8089 }, ...config }))
  writeFileSync(envPath, `TELEGRAM_BOT_TOKEN=123:probe_TEST_secret\nTELEGRAM_STATE_DIR='${state}'\nAGENT_ID=student\n`, { mode: 0o600 })
  writeFileSync(join(state, 'channel.mcp.json'), JSON.stringify({ mcpServers: { 'dashi-channel': { command: 'bun', args: [join(pluginDir, 'src/server.ts')] } } }))
  writeFileSync(join(state, 'channel-wrapper.sh'), `exec claude --mcp-config ${join(state, 'channel.mcp.json')}\n`)
  writeFileSync(join(state, 'install.json'), JSON.stringify({ agent: 'student', workspace, stateDir: state, settings: settingsPath, platform: 'Linux', service: 'channel-student.service', serviceFile: join(state, 'channel-student.service'), session: 'channel-student', envFile: envPath, pluginDir }))
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('TELEGRAM_') && !k.startsWith('TMUX')))
  const run = (args: string[], cwd = root) => {
    const r = spawnSync(process.execPath, [DOCTOR, ...args], { cwd, encoding: 'utf8', env: { ...env, HOME: root, PATH: `${bin}:/usr/bin:/bin` }, input: '' })
    expect(r.stdout + r.stderr).not.toContain('probe_TEST_secret')
    return { code: r.status, out: r.stdout, err: r.stderr }
  }
  const report = (args: string[]) => (JSON.parse(run([...args, '--json']).out) as { checks: Check[] }).checks
  return { root, state, configPath, envPath, settingsPath, run, report }
}

describe('doctor --state-dir / --not-started / --fix', () => {
  test('--state-dir alone finds env, settings, session and config of the installation', () => {
    const f = installed(ON)
    const checks = f.report(['--state-dir', f.state])
    expect(by(checks, 'config-source')?.detail).toContain(f.configPath)
    expect(by(checks, 'owner-id-configured')?.status).toBe('pass')
    expect(by(checks, 'env-unknown')).toBeUndefined()
  })
  test('without options the only installation of this checkout is found', () => {
    const f = installed(ON)
    expect(by(f.report(['--plugin-dir', pluginDir]), 'installation')).toMatchObject({ status: 'pass' })
  })
  test('a directory without install.json is a usage error', () => {
    const f = installed(ON); const r = f.run(['--state-dir', f.root])
    expect(r.code).toBe(2); expect(r.err).toContain('install.json')
  })
  test('right after the installation a session that is not running is expected', () => {
    const f = installed(ON)
    expect(by(f.report(['--state-dir', f.state]), 'live-session')?.status).toBe('fail')
    const checks = f.report(['--state-dir', f.state, '--not-started'])
    expect(by(checks, 'live-session')?.status).toBe('info')
    expect(by(checks, 'mirror-pane')?.status).toBe('info')
  })
  test('--fix switches on what is absent, registers the hooks, creates the token; then no FAIL is left', () => {
    const f = installed({})
    const before = f.report(['--state-dir', f.state, '--not-started'])
    expect(by(before, 'mirror-terminal')?.status).toBe('warn')
    expect(by(before, 'mirror-terminal')?.fix).toContain(`--state-dir '${f.state}' --fix`)
    const r = f.run(['--state-dir', f.state, '--not-started', '--fix'])
    expect(r.out).toContain('restart'); expect(r.code).toBe(0)
    expect(JSON.parse(readFileSync(f.configPath, 'utf8'))).toMatchObject(ON)
    const after = f.report(['--state-dir', f.state, '--not-started'])
    for (const id of ['mirror-terminal', 'live-progress', 'live-progress-hooks', 'live-progress-webhook', 'mirror-hooks']) expect([id, by(after, id)?.status]).toEqual([id, 'pass'])
    // Nothing left to do: no new files on a second run.
    const files = readdirSync(f.state).length + readdirSync(join(f.root, 'ws/.claude')).length
    f.run(['--state-dir', f.state, '--not-started', '--fix'])
    expect(readdirSync(f.state).length + readdirSync(join(f.root, 'ws/.claude')).length).toBe(files)
  })
  test('a fresh installation is not blamed for the layout install.sh itself creates', () => {
    const f = installed(ON)
    const checks = f.report(['--state-dir', f.state, '--not-started'])
    // The launcher passes the server with --mcp-config: no project allowlist is involved.
    expect(by(checks, 'comms-consistency')?.status).toBe('pass')
    expect(by(checks, 'workspace-placement')).toMatchObject({ status: 'pass', detail: expect.stringContaining(join(f.root, 'ws')) })
    expect(by(checks, 'webhook-bind')?.status).toBe('info')
    expect(by(f.report(['--state-dir', f.state]), 'webhook-bind')?.status).toBe('warn')
    // Without the flag in the launcher the allowlist rule still holds.
    writeFileSync(join(f.state, 'channel-wrapper.sh'), 'exec claude\n')
    expect(by(f.report(['--state-dir', f.state, '--not-started']), 'comms-consistency')?.status).toBe('fail')
  })
  test('a version that nobody asked to compare is information', () => {
    const f = installed(ON)
    expect(by(f.report(['--state-dir', f.state]), 'plugin-version')?.status).toBe('info')
  })
  test('--fix respects an explicit off', () => {
    const off = { tmux_mirror: { enabled: false }, live_progress: { enabled: false } }
    const f = installed(off)
    f.run(['--state-dir', f.state, '--fix'])
    expect(JSON.parse(readFileSync(f.configPath, 'utf8'))).toMatchObject(off)
  })
  test('without --fix nothing is written', () => {
    const f = installed({}); const config = readFileSync(f.configPath, 'utf8'); const env = readFileSync(f.envPath, 'utf8')
    f.run(['--state-dir', f.state])
    expect(readFileSync(f.configPath, 'utf8')).toBe(config); expect(readFileSync(f.envPath, 'utf8')).toBe(env); expect(existsSync(f.settingsPath)).toBe(false)
  })
  test('--fix without an installation says so', () => {
    const f = installed(ON); const r = f.run(['--no-autodetect', '--fix'])
    expect(r.code).toBe(2); expect(r.err).toContain('--state-dir')
  })
  test('an explicit pane that tmux does not know is a FAIL while the session runs', () => {
    const f = installed({ ...ON, tmux_mirror: { enabled: true, pane_target: 'old:0.0' } },
      'if [[ "$*" == *old:0.0* ]]; then echo "can\'t find session: old" >&2; exit 1; fi\nif [[ "$*" == *capture-pane* ]]; then echo "Listening for channel messages from: server:dashi-channel"; fi\nexit 0')
    expect(by(f.report(['--state-dir', f.state]), 'mirror-pane')?.status).toBe('fail')
  })
  test('with the automatic pane a running session is enough', () => {
    const f = installed(ON, 'if [[ "$*" == *capture-pane* ]]; then echo "Listening for channel messages from: server:dashi-channel"; fi\nexit 0')
    expect(by(f.report(['--state-dir', f.state]), 'mirror-pane')?.status).toBe('pass')
  })
})
