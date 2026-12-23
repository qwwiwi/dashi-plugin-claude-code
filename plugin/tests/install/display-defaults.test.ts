// Terminal mirror + live progress on by default: what is written, and what is
// never touched. Drives the real CLI against a temp installation.
import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { Database } from 'bun:sqlite'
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
  test('an explicit mirror next to with_mirror: false is not stopped by a live message nobody asked for', () => {
    const own = { tmux_mirror: { enabled: true }, live_progress: { with_mirror: false } }
    expect(fillDisplayDefaults(own)).toEqual({ config: own, added: [] })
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
  test('filling an empty assignment keeps the export and the comment of the owner', () => {
    expect(withWebhookToken("export TELEGRAM_WEBHOOK_TOKEN=''  # local password\nB=2\n")).toMatch(/^export TELEGRAM_WEBHOOK_TOKEN=[0-9a-f]{64}  # local password\nB=2\n$/)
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
  const start = async (...args: string[]) => {
    const p = Bun.spawn([process.execPath, CLI, '--state-dir', state, ...args], { env: { ...env, HOME: root }, stdout: 'pipe', stderr: 'pipe' })
    const out = await new Response(p.stdout).text() + await new Response(p.stderr).text()
    return { code: await p.exited, out }
  }
  const json = () => JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>
  const backups = () => readdirSync(state).filter((n) => n.startsWith('config.json.bak.'))
  return { root, state, workspace, configPath, envPath, settings, env, run, start, json, backups }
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
  test('several allowed users and no owner_chat_ids: nothing is switched on, the line to add is named', () => {
    // The order of an allowlist does not say whose terminal it is.
    const f = installation({ ...base, allowed_user_ids: [42, 7], allowed_chat_ids: [7, 42] })
    const r = f.run()
    expect(r.code).toBe(0); expect(f.json().tmux_mirror).toBeUndefined(); expect(f.json().live_progress).toBeUndefined()
    expect(r.out).toContain('"owner_chat_ids": [<your Telegram user ID>]'); expect(r.out).toContain(f.configPath)
    const reversed = installation({ ...base, allowed_user_ids: [42, 7], allowed_chat_ids: [42, 7] })
    expect(reversed.run().code).toBe(0); expect(reversed.json().tmux_mirror).toBeUndefined()
  })
  test('an unclear owner gets no password and no hooks, only the line to add', () => {
    for (const ids of [{ allowed_user_ids: [7, 42], allowed_chat_ids: [7, 42] }, { allowed_user_ids: [42], allowed_chat_ids: [7] }]) {
      const f = installation({ ...base, ...ids }); const env = readFileSync(f.envPath, 'utf8'); const r = f.run('--hooks')
      expect(r.code).toBe(0); expect(readFileSync(f.envPath, 'utf8')).toBe(env); expect(existsSync(f.settings)).toBe(false)
      expect(r.out).toContain(f.configPath); expect(r.out).toContain('add ')
    }
  })
  test('an unclear owner: the password and the hooks that were there stay byte for byte', () => {
    const f = installation(base); f.run('--hooks')
    writeFileSync(f.configPath, JSON.stringify({ ...f.json(), allowed_user_ids: [7, 42], allowed_chat_ids: [7, 42] }))
    const before = [f.configPath, f.envPath, f.settings].map((p) => readFileSync(p, 'utf8'))
    expect(f.run('--hooks').code).toBe(0)
    expect([f.configPath, f.envPath, f.settings].map((p) => readFileSync(p, 'utf8'))).toEqual(before)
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
  test('--hooks reports to the owner, not to the first chat of the list', () => {
    const f = installation({ ...base, allowed_chat_ids: [-100500, 42] })
    expect(f.run('--hooks').code).toBe(0)
    expect(readFileSync(f.settings, 'utf8')).toContain("TELEGRAM_HOOK_CHAT_ID='42'")
    expect(readFileSync(f.settings, 'utf8')).not.toContain("TELEGRAM_HOOK_CHAT_ID='-100500'")
  })
  test('--hooks: an unchanged settings file leaves no backup behind', () => {
    const f = installation(base); f.run('--hooks'); const names = () => readdirSync(join(f.workspace, '.claude')).sort()
    const before = names()
    expect(f.run('--hooks').code).toBe(0); expect(names()).toEqual(before)
  })
  test('a failed hook registration is a failed run', () => {
    const f = installation(base); mkdirSync(join(f.workspace, '.claude')); writeFileSync(f.settings, '{ nope')
    expect(f.run('--hooks').code).toBe(1); expect(readFileSync(f.settings, 'utf8')).toBe('{ nope')
  })
})

describe('the password the launcher already gives is never overridden', () => {
  const untouched = (f: ReturnType<typeof installation>): void => {
    const env = readFileSync(f.envPath, 'utf8'); const r = f.run()
    expect(r.code).toBe(0); expect(readFileSync(f.envPath, 'utf8')).toBe(env)
    expect(r.out).not.toContain('own_PASSWORD'); expect(r.out).not.toContain('Created TELEGRAM_WEBHOOK_TOKEN')
  }
  test('from a file channel.env sources', () => {
    const f = installation(base, 'source ./private.env\n'); writeFileSync(join(f.workspace, 'private.env'), 'TELEGRAM_WEBHOOK_TOKEN=own_PASSWORD\n'); untouched(f)
  })
  test('from the .env of the state directory', () => {
    const f = installation(base); writeFileSync(join(f.state, '.env'), 'TELEGRAM_WEBHOOK_TOKEN=own_PASSWORD\n'); untouched(f)
  })
})

describe('private, atomic and serialized writes', () => {
  test('parallel runs create one password and one backup', async () => {
    const f = installation(base)
    const runs = await Promise.all(Array.from({ length: 5 }, () => f.start()))
    expect(runs.map((r) => r.code)).toEqual([0, 0, 0, 0, 0])
    expect(runs.filter((r) => r.out.includes('Created TELEGRAM_WEBHOOK_TOKEN'))).toHaveLength(1)
    expect(readFileSync(f.envPath, 'utf8').match(/^TELEGRAM_WEBHOOK_TOKEN=/gm)).toHaveLength(1)
    expect(f.backups()).toHaveLength(1)
  })
  test('the lock comes before the reading: what another step wrote meanwhile is seen', async () => {
    const f = installation(base); const lock = new Database(join(f.state, '.lifecycle.lock'), { create: true }); lock.exec('BEGIN EXCLUSIVE')
    const waiting = f.start()
    await Bun.sleep(700)
    writeFileSync(f.envPath, `${readFileSync(f.envPath, 'utf8')}TELEGRAM_WEBHOOK_TOKEN=from_the_other_step\n`)
    writeFileSync(f.configPath, JSON.stringify({ ...base, tmux_mirror: { enabled: false } }))
    lock.close()
    expect((await waiting).code).toBe(0)
    expect(readFileSync(f.envPath, 'utf8').match(/^TELEGRAM_WEBHOOK_TOKEN=.*$/gm)).toEqual(['TELEGRAM_WEBHOOK_TOKEN=from_the_other_step'])
    expect(f.json().tmux_mirror).toEqual({ enabled: false })
  })
  test('a file is replaced as a whole: whoever holds the old one still reads all of it', () => {
    const f = installation(base); const before = [f.configPath, f.envPath].map((p) => ({ fd: openSync(p, 'r'), text: readFileSync(p, 'utf8') }))
    expect(f.run().code).toBe(0)
    for (const { fd, text } of before) { expect(readFileSync(fd, 'utf8')).toBe(text); closeSync(fd) }
    expect(readdirSync(f.state).filter((n) => n.includes('.tmp.'))).toEqual([])
  })
  test('what a killed run left half-written is removed under the lock; files of others stay', () => {
    const f = installation(base); const real = join(f.root, 'elsewhere'); mkdirSync(real)
    renameSync(f.configPath, join(real, 'my.json')); symlinkSync(join(real, 'my.json'), f.configPath)
    const stale = [join(f.state, 'channel.env.tmp.99.0a1b2c3d'), join(f.state, 'install.json.tmp.99.0a1b2c3d'), join(f.state, 'channel-student.service.tmp.99.0a1b2c3d'), join(real, 'my.json.tmp.99.0a1b2c3d')]
    // The running plugin and the owner have temporary files of their own.
    const others = [join(f.state, 'update-offset.tmp.99.1766486400000'), join(f.state, 'channel.env.tmp.mine'), join(f.state, 'notes.tmp.99.0a1b2c3d'), join(real, 'other.json.tmp.99.0a1b2c3d')]
    for (const path of [...stale, ...others]) writeFileSync(path, 'TELEGRAM_BOT_TOKEN=x')
    expect(f.run().code).toBe(0)
    expect(stale.filter((p) => existsSync(p))).toEqual([]); expect(others.filter((p) => existsSync(p))).toEqual(others)
  })
  test('a half-written file is not touched while another step holds the lock', async () => {
    const f = installation(base); const lock = new Database(join(f.state, '.lifecycle.lock'), { create: true }); lock.exec('BEGIN EXCLUSIVE')
    const busy = join(f.state, 'channel.env.tmp.99.0a1b2c3d'); writeFileSync(busy, 'x')
    const waiting = f.start(); await Bun.sleep(700)
    expect(existsSync(busy)).toBe(true)
    lock.close(); expect((await waiting).code).toBe(0); expect(existsSync(busy)).toBe(false)
  })
  test('the backup is private even when the config was readable by everyone; its own mode stays', () => {
    const f = installation(base); chmodSync(f.configPath, 0o644); f.run()
    expect(statSync(join(f.state, f.backups()[0]!)).mode & 0o777).toBe(0o600)
    expect(statSync(f.configPath).mode & 0o777).toBe(0o644)
  })
  test('a looser channel.env becomes private when the password goes into it', () => {
    const f = installation(base); chmodSync(f.envPath, 0o644); f.run()
    expect(statSync(f.envPath).mode & 0o777).toBe(0o600)
  })
  test('a symlinked config stays a symlink', () => {
    const f = installation(base); const real = join(f.root, 'real.json'); renameSync(f.configPath, real); symlinkSync(real, f.configPath)
    expect(f.run().code).toBe(0)
    expect(lstatSync(f.configPath).isSymbolicLink()).toBe(true); expect(JSON.parse(readFileSync(real, 'utf8'))).toMatchObject(ON)
  })
})

describe('--undo before going back to an older version', () => {
  test('restores the state from before the switch-on and keeps everything else', () => {
    const f = installation({ ...base, custom: 'keep', tmux_mirror: { max_lines: 20 } }); f.run('--hooks')
    const cfg = f.json(); cfg.later = 'added by the owner'; writeFileSync(f.configPath, JSON.stringify(cfg))
    const r = f.run('--undo')
    expect(r.code).toBe(0)
    expect(f.json()).toEqual({ ...base, custom: 'keep', tmux_mirror: { max_lines: 20 }, later: 'added by the owner' })
    expect(readFileSync(f.settings, 'utf8')).not.toContain('dashi-live-progress-hook')
    expect(readFileSync(f.settings, 'utf8')).toContain('dashi-channel-hook')
    // The next update switches it on again.
    expect(f.run().code).toBe(0); expect(f.json()).toMatchObject(ON)
  })
  test('does not touch what the owner had set, before or after', () => {
    const f = installation({ ...base, tmux_mirror: { enabled: true } }); f.run()
    const cfg = f.json(); cfg.live_progress = { enabled: false, with_mirror: true }; writeFileSync(f.configPath, JSON.stringify(cfg))
    expect(f.run('--undo').code).toBe(0)
    expect(f.json()).toEqual({ ...base, tmux_mirror: { enabled: true }, live_progress: { enabled: false } })
  })
  test('a run that could not clean the hooks can be repeated, and the repeat finishes the job', () => {
    const f = installation({ ...base, custom: 'keep' }); f.run('--hooks')
    const settings = readFileSync(f.settings, 'utf8'); writeFileSync(f.settings, '{ nope')
    expect(f.run('--undo').code).toBe(1); expect(f.json()).toEqual({ ...base, custom: 'keep' })
    const backups = f.backups().length
    writeFileSync(f.settings, settings)
    expect(f.run('--undo').code).toBe(0)
    expect(readFileSync(f.settings, 'utf8')).not.toContain('dashi-live-progress-hook'); expect(f.json()).toEqual({ ...base, custom: 'keep' })
    expect(f.backups()).toHaveLength(backups) // the config was already restored
    expect(f.run('--undo').out).toContain('Nothing to undo')
  })
  test('the owner became unclear since: the hooks keep the chat they had', () => {
    const f = installation(base); f.run('--hooks')
    writeFileSync(f.configPath, JSON.stringify({ ...f.json(), allowed_user_ids: [7, 42], allowed_chat_ids: [7, 42] }))
    expect(f.run('--undo').code).toBe(0)
    const settings = readFileSync(f.settings, 'utf8')
    expect(settings).not.toContain('dashi-live-progress-hook')
    expect(settings).toContain("TELEGRAM_HOOK_CHAT_ID='42'"); expect(settings).not.toContain("TELEGRAM_HOOK_CHAT_ID='7'")
  })
  test('two switch-ons add up; nothing recorded means nothing to undo', () => {
    const f = installation(base); expect(f.run('--undo').code).toBe(0); expect(f.json()).toEqual(base)
    f.run(); const cfg = f.json(); delete cfg.tmux_mirror; writeFileSync(f.configPath, JSON.stringify(cfg)); f.run()
    expect(f.run('--undo').code).toBe(0); expect(f.json()).toEqual(base)
  })
})

describe('install-hooks.sh called by the updater of 1.5.1', () => {
  // The old update.sh stays in memory and calls the new script with these arguments.
  const old = (f: ReturnType<typeof installation>, extra: string[] = [], settings = f.settings) => {
    const p = Bun.spawnSync(['bash', join(pluginDir, 'scripts/install-hooks.sh'), '--settings', settings, '--chat-id', '42', '--webhook-url', 'http://127.0.0.1:8089/hooks/agent', '--agent-id', 'student', ...extra],
      { cwd: f.root, env: { ...f.env, HOME: f.root, TELEGRAM_STATE_DIR: f.state } })
    return { code: p.exitCode, out: p.stdout.toString() + p.stderr.toString() }
  }
  test('switches the displays on, creates the password, registers the step feeders', () => {
    const f = installation(base); const r = old(f)
    expect(r.code).toBe(0); expect(f.json()).toMatchObject(ON)
    expect(readFileSync(f.envPath, 'utf8')).toMatch(/^TELEGRAM_WEBHOOK_TOKEN=\w{64}$/m)
    expect(readFileSync(f.settings, 'utf8')).toContain('dashi-live-progress-hook')
  })
  test('happens once: a later call registers hooks only', () => {
    const f = installation(base); old(f); const cfg = f.json(); delete cfg.tmux_mirror; writeFileSync(f.configPath, JSON.stringify(cfg))
    expect(old(f).code).toBe(0); expect(f.json().tmux_mirror).toBeUndefined()
  })
  test('update.sh --settings with another path than install.json: switched over, hooks in that file', () => {
    const f = installation(base); const other = join(f.root, 'other.json'); const r = old(f, [], other)
    expect(r.code).toBe(0); expect(f.json()).toMatchObject(ON)
    expect(readFileSync(f.envPath, 'utf8')).toMatch(/^TELEGRAM_WEBHOOK_TOKEN=\w{64}$/m)
    expect(readFileSync(other, 'utf8')).toContain('dashi-live-progress-hook'); expect(existsSync(f.settings)).toBe(false)
  })
  test('a relative --settings path means what it meant to the old updater', () => {
    const f = installation(base); const r = old(f, [], 'relative.json')
    expect(r.code).toBe(0); expect(f.json()).toMatchObject(ON)
    expect(readFileSync(join(f.root, 'relative.json'), 'utf8')).toContain('dashi-live-progress-hook')
  })
  test('settings of another agent, or an explicit choice of feeders, never touch the installation', () => {
    const f = installation(base)
    expect(old(f, ['--agent-id', 'somebody'], join(f.root, 'other.json')).code).toBe(0); expect(old(f, ['--no-live-progress']).code).toBe(0)
    expect(f.json()).toEqual(base); expect(existsSync(join(f.root, 'other.json'))).toBe(true)
  })
  test('a failure is the failure of the updater step', () => {
    const f = installation(base); writeFileSync(f.configPath, '{ nope')
    expect(old(f).code).not.toBe(0)
  })
})
