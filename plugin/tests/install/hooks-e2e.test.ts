// The hook commands the installer writes, run by bash exactly as Claude Code
// runs them, against the real receiver started from the generated config.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { getStatePaths, loadConfig } from '../../src/config.js'
import type { ActivityStatusEvent } from '../../src/hooks/claude-events.js'
import { createLogger } from '../../src/log.js'
import { ensureStateDirs } from '../../src/state/store.js'
import { startWebhookServer, type WebhookServerHandle } from '../../src/webhook/server.js'

const repo = resolve(import.meta.dir, '../../..')
const OWNER = '123456'
const silentLog = createLogger('test', { stream: { write: () => true } as unknown as NodeJS.WritableStream })
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('TELEGRAM_') && k !== 'AGENT_ID')) as Record<string, string>

const roots: string[] = []
let handle: WebhookServerHandle | null = null
const before = { token: process.env.TELEGRAM_WEBHOOK_TOKEN, agent: process.env.AGENT_ID }
const restore = (key: string, value: string | undefined): void => { if (value === undefined) delete process.env[key]; else process.env[key] = value }
afterEach(async () => {
  if (handle) await handle.close()
  handle = null
  restore('TELEGRAM_WEBHOOK_TOKEN', before.token); restore('AGENT_ID', before.agent)
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function installed() {
  const root = mkdtempSync(join(tmpdir(), 'hooks e2e ')); roots.push(root)
  const state = join(root, 'state'); const workspace = join(root, 'ws'); const settings = join(workspace, '.claude/settings.json')
  const render = Bun.spawnSync([process.execPath, join(repo, 'scripts/render-install.ts')], { env: { ...cleanEnv,
    INSTALL_AGENT: 'student', INSTALL_WORKSPACE: workspace, INSTALL_STATE_DIR: state, INSTALL_SETTINGS: settings, INSTALL_PLATFORM: 'Linux', INSTALL_REPO: repo,
    INSTALL_HOME: root, INSTALL_CLAUDE: '/usr/local/bin/claude', INSTALL_TMUX: '/usr/bin/tmux', INSTALL_BUN: process.execPath, TELEGRAM_BOT_TOKEN: '123456789:TEST_private_token', TELEGRAM_OWNER_ID: OWNER } })
  expect(render.stderr.toString()).toBe('')
  const envFile = join(state, 'channel.env')
  // What the launcher gives Claude Code, and Claude Code gives the hooks and the plugin.
  const dump = Bun.spawnSync(['bash', '-c', 'set -a; source "$1"; set +a; env -0', 'x', envFile], { env: cleanEnv }).stdout.toString()
  const launcher = Object.fromEntries(dump.split('\0').filter(Boolean).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]))
  const config = loadConfig(launcher)
  const install = Bun.spawnSync(['bash', join(repo, 'plugin/scripts/install-hooks.sh'), '--settings', settings, '--chat-id', OWNER,
    '--webhook-url', `http://127.0.0.1:${config.webhook.port}/hooks/agent`, '--agent-id', 'student'], { env: { ...cleanEnv, HOME: root, TELEGRAM_STATE_DIR: state, DASHI_DISPLAY_DEFAULTS: 'skip' } })
  expect(install.exitCode).toBe(0)
  process.env.TELEGRAM_WEBHOOK_TOKEN = launcher.TELEGRAM_WEBHOOK_TOKEN; process.env.AGENT_ID = launcher.AGENT_ID
  const live: ActivityStatusEvent[] = []; let compacts = 0; const ordinary: string[] = []
  const paths = getStatePaths(config, { TELEGRAM_BOT_TOKEN: launcher.TELEGRAM_BOT_TOKEN!, TELEGRAM_STATE_DIR: state }); ensureStateDirs(paths)
  handle = await startWebhookServer(config, { mcpServer: { notification: async () => {} } as never, config, statePaths: paths, log: silentLog,
    statusManager: { recordActivityByChatId: async (chat: string) => { ordinary.push(chat) } } as never,
    liveHooks: { handleDisplayText: () => {}, handleCompact: () => { compacts += 1 }, handleEvent: (_chat: string, event: ActivityStatusEvent) => { live.push(event) } } })
  if (handle === null) throw new Error('the generated config does not start the receiver')
  const hooks = (JSON.parse(readFileSync(settings, 'utf8')) as { hooks: Record<string, Array<{ marker?: string, hooks: Array<{ command: string }> }>> }).hooks
  // Asynchronous: the receiver lives in this process.
  const fire = async (event: string, marker: string, env: Record<string, string> = launcher, cwd = root) => {
    const command = hooks[event]?.find((e) => e.marker === marker)?.hooks[0]?.command
    if (command === undefined) throw new Error(`no ${marker} hook for ${event}`)
    const payload = { session_id: 's', hook_event_name: event, transcript_path: '/t', cwd: workspace, tool_name: 'Bash', tool_input: { command: 'ls', description: 'List' }, tool_use_id: 'toolu_1', trigger: 'auto', tool_response: {}, prompt: 'hi', source: 'startup' }
    const child = Bun.spawn(['bash', '-c', command], { cwd, env, stdin: new Blob([JSON.stringify(payload)]), stdout: 'pipe', stderr: 'pipe' })
    const err = await new Response(child.stderr).text(); await child.exited
    return err
  }
  return { fire, launcher, settings, state, workspace, hooks, live, ordinary, compacts: () => compacts }
}

describe('generated hooks reach the receiver of the generated config', () => {
  test('every step feeder and the ordinary feeder are accepted', async () => {
    const f = await installed()
    for (const event of ['PreToolUse', 'PostToolUse', 'PreCompact']) expect([event, await f.fire(event, 'dashi-live-progress-hook')]).toEqual([event, ''])
    expect(f.live).toHaveLength(2); expect(f.compacts()).toBe(1)
    expect(await f.fire('SessionStart', 'dashi-channel-hook')).toBe('')
  })
  test('a wrong or a missing password is still refused, and so is the hook of another agent', async () => {
    const f = await installed()
    expect(await f.fire('PreToolUse', 'dashi-live-progress-hook', { ...f.launcher, TELEGRAM_WEBHOOK_TOKEN: 'wrong' })).toContain('401')
    const { TELEGRAM_WEBHOOK_TOKEN: _gone, ...without } = f.launcher
    expect(await f.fire('PreToolUse', 'dashi-live-progress-hook', without)).toContain('missing TELEGRAM_WEBHOOK_TOKEN')
    f.hooks.PreToolUse![0]!.hooks[0]!.command = f.hooks.PreToolUse!.find((e) => e.marker === 'dashi-live-progress-hook')!.hooks[0]!.command.replace("TELEGRAM_HOOK_AGENT_ID='student'", "TELEGRAM_HOOK_AGENT_ID='other'")
    f.hooks.PreToolUse![0]!.marker = 'other'
    expect(await f.fire('PreToolUse', 'other')).toContain('404')
    expect(f.live).toEqual([])
  })
  test('the password only in the .env of the state directory: the hooks take it there, like the receiver', async () => {
    const f = await installed()
    const { TELEGRAM_WEBHOOK_TOKEN: password, ...without } = f.launcher
    writeFileSync(join(f.state, '.env'), `TELEGRAM_WEBHOOK_TOKEN=${password}\nTELEGRAM_HOOK_CHAT_ID=666\n`, { mode: 0o600 })
    for (const event of ['PreToolUse', 'PostToolUse', 'PreCompact']) expect([event, await f.fire(event, 'dashi-live-progress-hook', without)]).toEqual([event, ''])
    expect(await f.fire('SessionStart', 'dashi-channel-hook', without)).toBe('')
    expect(f.live).toHaveLength(2)
    expect(readFileSync(f.settings, 'utf8')).not.toContain(password!)
    // The environment wins, as it does for the receiver.
    expect(await f.fire('PreToolUse', 'dashi-live-progress-hook', { ...without, TELEGRAM_WEBHOOK_TOKEN: 'wrong' })).toContain('401')
    // A session without the state directory (a group chat is stripped of it) gets no password.
    const { TELEGRAM_STATE_DIR: _state, ...stripped } = without
    expect(await f.fire('PreToolUse', 'dashi-live-progress-hook', stripped)).toContain('missing TELEGRAM_WEBHOOK_TOKEN')
    // A relative state directory is relative to the launch directory, wherever the session has moved since.
    const nested = join(f.workspace, 'deep'); mkdirSync(nested, { recursive: true })
    expect(await f.fire('PreToolUse', 'dashi-live-progress-hook', { ...without, TELEGRAM_STATE_DIR: '../state', CLAUDE_PROJECT_DIR: f.workspace }, nested)).toBe('')
  })
  test('the other hooks that talk to the plugin find it there too', async () => {
    const f = await installed()
    const { TELEGRAM_WEBHOOK_TOKEN: password, ...without } = f.launcher
    writeFileSync(join(f.state, '.env'), `TELEGRAM_WEBHOOK_TOKEN=${password}\n`, { mode: 0o600 })
    const transcript = join(f.workspace, 't.jsonl'); mkdirSync(f.workspace, { recursive: true })
    writeFileSync(transcript, [{ type: 'user', message: { role: 'user', content: '<channel source="telegram" chat_id="123456" message_id="5" user="u" ts="1">hi</channel>' } }, { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } }].map((l) => JSON.stringify(l)).join('\n') + '\n')
    const payloads: Record<string, object> = {
      'ask-user-question-hook.ts': { hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', tool_use_id: 't1', tool_input: { questions: [{ question: 'Q?', header: 'H', multiSelect: false, options: [{ label: 'a', description: 'a' }, { label: 'b', description: 'b' }] }] } },
      'permission-gate-hook.ts': { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 't2', tool_input: { command: 'git push origin main' } },
      'permission-request-hook.ts': { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'ls' } },
      'read-receipt-hook.ts': { hook_event_name: 'Stop', transcript_path: transcript },
      'fallback-reply-hook.ts': { hook_event_name: 'Stop', transcript_path: transcript },
    }
    const origin = /TELEGRAM_WEBHOOK_URL='(http:\/\/[^/]+)/.exec(readFileSync(f.settings, 'utf8'))![1]!
    for (const [script, payload] of Object.entries(payloads)) {
      const env = { ...without, TELEGRAM_WEBHOOK_URL: origin, CHAT_ID: OWNER, PERMISSION_REQUEST_TIMEOUT_MS: '1000' }
      const child = Bun.spawn([process.execPath, join(repo, 'plugin/scripts', script)], { cwd: f.workspace, env, stdin: new Blob([JSON.stringify({ session_id: 's', cwd: f.workspace, ...payload })]), stdout: 'pipe', stderr: 'pipe' })
      const out = await new Response(child.stdout).text() + await new Response(child.stderr).text(); await child.exited
      expect([script, out.includes('TELEGRAM_WEBHOOK_TOKEN') ? out : '']).toEqual([script, '']); expect(out).not.toContain(password!)
    }
  }, 30_000)
})
