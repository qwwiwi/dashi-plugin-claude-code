// Terminal mirror + live progress on by default: what is written, and what is
// never touched. Drives the real CLI against a temp installation.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { fillDisplayDefaults, withWebhookToken } from '../../scripts/display-defaults.js'

const pluginDir = resolve(import.meta.dir, '../..')
const CLI = join(pluginDir, 'scripts/display-defaults.ts')
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

const ON = { tmux_mirror: { enabled: true }, live_progress: { enabled: true, with_mirror: true } }

describe('fillDisplayDefaults (pure)', () => {
  test('absent blocks: mirror, live message, both together', () => {
    const r = fillDisplayDefaults({ custom: 1 })
    expect(r.config).toEqual({ custom: 1, ...ON })
    expect(r.added).toEqual(['tmux_mirror.enabled', 'live_progress.enabled', 'live_progress.with_mirror'])
  })
  test('explicit settings survive, whatever they say', () => {
    const off = { tmux_mirror: { enabled: false }, live_progress: { enabled: false, with_mirror: true } }
    expect(fillDisplayDefaults(off)).toEqual({ config: off, added: [] })
    const onlyMirrorOff = fillDisplayDefaults({ tmux_mirror: { enabled: false } })
    expect(onlyMirrorOff.config).toEqual({ ...ON, tmux_mirror: { enabled: false } })
  })
  test('tuned blocks without the key keep their tuning', () => {
    const r = fillDisplayDefaults({ tmux_mirror: { max_lines: 20 }, live_progress: { fold_min_steps: 5 } })
    expect(r.config).toEqual({ tmux_mirror: { max_lines: 20, enabled: true }, live_progress: { fold_min_steps: 5, enabled: true, with_mirror: true } })
  })
  test('with_mirror: false is a choice of one display: the mirror is not added to it', () => {
    const r = fillDisplayDefaults({ live_progress: { enabled: true, with_mirror: false } })
    expect(r).toEqual({ config: { live_progress: { enabled: true, with_mirror: false } }, added: [] })
  })
  test('a second run adds nothing', () => {
    expect(fillDisplayDefaults(fillDisplayDefaults({}).config).added).toEqual([])
  })
  test('a block that is not an object is left for the runtime to reject', () => {
    expect(fillDisplayDefaults({ tmux_mirror: 'yes' }).config.tmux_mirror).toBe('yes')
  })
})

describe('withWebhookToken (pure)', () => {
  test('adds one random line, only when there is none', () => {
    const text = withWebhookToken('A=1')
    expect(text).toMatch(/^A=1\n[\s\S]*^TELEGRAM_WEBHOOK_TOKEN=[0-9a-f]{64}$/m)
    expect(withWebhookToken(text!)).toBeNull()
    expect(withWebhookToken('')).not.toBe(withWebhookToken(''))
  })
  test('own token, exported or quoted, is kept; a commented or empty one does not count', () => {
    expect(withWebhookToken("export TELEGRAM_WEBHOOK_TOKEN='abc'\n")).toBeNull()
    expect(withWebhookToken('# TELEGRAM_WEBHOOK_TOKEN=abc\n')).not.toBeNull()
    expect(withWebhookToken('TELEGRAM_WEBHOOK_TOKEN=\n')).toMatch(/^TELEGRAM_WEBHOOK_TOKEN=[0-9a-f]{64}$/m)
    expect(withWebhookToken('TELEGRAM_WEBHOOK_TOKEN=\n')!.match(/WEBHOOK_TOKEN=/g)).toHaveLength(1)
  })
})

function installation(config: unknown, envExtra = '') {
  const root = mkdtempSync(join(tmpdir(), 'display defaults ')); roots.push(root)
  const state = join(root, 'state'); const workspace = join(root, 'ws'); mkdirSync(state); mkdirSync(workspace)
  const configPath = join(state, 'config.json'); const envPath = join(state, 'channel.env')
  writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 })
  writeFileSync(envPath, `TELEGRAM_BOT_TOKEN=123:cli_TEST_secret\nTELEGRAM_STATE_DIR='${state}'\nAGENT_ID=student\n${envExtra}`, { mode: 0o600 })
  const settings = join(workspace, '.claude/settings.json')
  writeFileSync(join(state, 'install.json'), JSON.stringify({ agent: 'student', workspace, stateDir: state, settings, session: 'channel-student', envFile: envPath, pluginDir }))
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('TELEGRAM_')))
  const run = (...args: string[]) => {
    const p = Bun.spawnSync([process.execPath, CLI, '--state-dir', state, ...args], { env: { ...env, HOME: root } })
    return { code: p.exitCode, out: p.stdout.toString() + p.stderr.toString() }
  }
  const json = () => JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>
  const backups = () => readdirSync(state).filter((n) => n.startsWith('config.json.bak.'))
  return { root, state, configPath, envPath, settings, run, json, backups }
}
const base = { allowed_user_ids: [42], webhook: { enabled: true, port: 8089 } }

describe('display-defaults CLI on an existing installation', () => {
  test('fills the keys, backs up the config, creates the token privately, prints no secret', () => {
    const f = installation({ ...base, custom: 'keep' })
    const before = readFileSync(f.configPath, 'utf8')
    const r = f.run()
    expect(r.code).toBe(0)
    expect(f.json()).toEqual({ ...base, custom: 'keep', ...ON })
    expect(f.backups()).toHaveLength(1)
    expect(readFileSync(join(f.state, f.backups()[0]!), 'utf8')).toBe(before)
    expect(statSync(f.configPath).mode & 0o777).toBe(0o600)
    const token = /^TELEGRAM_WEBHOOK_TOKEN=(\w{64})$/m.exec(readFileSync(f.envPath, 'utf8'))?.[1]
    expect(token).toBeDefined()
    expect(statSync(f.envPath).mode & 0o777).toBe(0o600)
    expect(r.out).not.toContain(token!); expect(r.out).not.toContain('cli_TEST_secret')
    expect(r.out).toContain('tmux_mirror.enabled')
    // The bot token must not get another copy on disk.
    expect(readdirSync(f.state).filter((n) => n.startsWith('channel.env.'))).toEqual([])
  })
  test('second run: byte-identical files, no new backup', () => {
    const f = installation(base); f.run()
    const config = readFileSync(f.configPath, 'utf8'); const env = readFileSync(f.envPath, 'utf8')
    expect(f.run().code).toBe(0)
    expect(readFileSync(f.configPath, 'utf8')).toBe(config); expect(readFileSync(f.envPath, 'utf8')).toBe(env)
    expect(f.backups()).toHaveLength(1)
  })
  test('explicit false stays false and the file is not rewritten', () => {
    const cfg = { ...base, tmux_mirror: { enabled: false }, live_progress: { enabled: false } }
    const f = installation({ ...cfg, live_progress: { enabled: false, with_mirror: false } })
    const before = readFileSync(f.configPath, 'utf8')
    expect(f.run().code).toBe(0)
    expect(readFileSync(f.configPath, 'utf8')).toBe(before); expect(f.backups()).toEqual([])
  })
  test('the chat the displays would go to is not the first owner: nothing is switched on', () => {
    // 7 is a second allowed person; the runtime would pick that private chat.
    const f = installation({ ...base, allowed_user_ids: [42, 7], allowed_chat_ids: [7, 42] })
    const r = f.run()
    expect(r.code).toBe(0); expect(f.json().tmux_mirror).toBeUndefined(); expect(f.json().live_progress).toBeUndefined()
    expect(r.out).toContain('owner_chat_ids')
  })
  test('owner_chat_ids settles it', () => {
    const f = installation({ ...base, allowed_user_ids: [42, 7], allowed_chat_ids: [7, 42], owner_chat_ids: [42] })
    expect(f.run().code).toBe(0); expect(f.json()).toMatchObject(ON)
  })
  test('only a group in the chat list: nothing is switched on', () => {
    const f = installation({ ...base, allowed_chat_ids: [-100500] })
    expect(f.run().code).toBe(0); expect(f.json().tmux_mirror).toBeUndefined()
  })
  test('broken config: refused, nothing written', () => {
    const f = installation(base); writeFileSync(f.configPath, '{ nope')
    const env = readFileSync(f.envPath, 'utf8')
    expect(f.run().code).not.toBe(0)
    expect(readFileSync(f.configPath, 'utf8')).toBe('{ nope'); expect(readFileSync(f.envPath, 'utf8')).toBe(env)
  })
  test('--hooks registers the step feeders for the private chat with the configured port', () => {
    const f = installation({ ...base, webhook: { enabled: true, port: 8123 } })
    expect(f.run('--hooks').code).toBe(0)
    const hooks = JSON.parse(readFileSync(f.settings, 'utf8')).hooks as Record<string, Array<{ marker?: string, hooks: Array<{ command: string }> }>>
    for (const event of ['PreToolUse', 'PostToolUse', 'PreCompact']) {
      const live = hooks[event]!.find((e) => e.marker === 'dashi-live-progress-hook')
      expect(live?.hooks[0]!.command).toContain("TELEGRAM_HOOK_CHAT_ID='42'")
      expect(live?.hooks[0]!.command).toContain('http://127.0.0.1:8123/hooks/agent')
    }
  })
})
