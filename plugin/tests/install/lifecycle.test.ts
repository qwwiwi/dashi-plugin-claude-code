import { afterEach, describe, expect, test } from 'bun:test'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dir, '../../..')
const realBun = process.execPath
const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'channel lifecycle ')); dirs.push(dir)
  const repo = join(dir, 'repo'); mkdirSync(repo)
  for (const name of ['scripts', 'examples', 'plugin/scripts', 'plugin/src', 'skills/doctor-dashi-plugin/scripts']) {
    cpSync(join(root, name), join(repo, name), { recursive: true })
  }
  for (const name of ['install.sh', 'update.sh']) if (existsSync(join(root, name))) cpSync(join(root, name), join(repo, name))
  // The update guard runs the real loadConfig (zod): share the checkout's installed dependencies.
  symlinkSync(join(root, 'plugin/node_modules'), join(repo, 'plugin/node_modules'))
  const bin = join(dir, 'bin'); mkdirSync(bin)
  const log = join(dir, 'calls'); const envlog = join(dir, 'envlog'); const leaklog = join(dir, 'leaklog'); writeFileSync(leaklog, ''); const head = join(dir, 'head'); writeFileSync(head, 'old-commit\n')
  const leakProbe = 'env | grep -vE "^(TEST_SECRET)=" | grep -F -- "${TEST_SECRET:-__no_secret__}" | cut -d= -f1 | sed "s/^/$(basename "$0") leaks /" >> "$TEST_LEAKLOG" || true'
  function command(name: string, body: string) { writeFileSync(join(bin, name), `#!/bin/bash\nset -euo pipefail\n${body}\n`, { mode: 0o755 }) }
  writeFileSync(join(bin, 'dirname'), `#!/bin/bash\n${leakProbe}\nexec /usr/bin/dirname "$@"\n`, { mode: 0o755 })
  command('claude', leakProbe + '\necho "claude token=${TELEGRAM_BOT_TOKEN:+SET}" >> "$TEST_ENVLOG"; echo "2.1.80 (Claude Code)"')
  command('tmux', 'if [[ "${1:-}" == "-V" ]]; then echo "tmux 3.4"; elif [[ "${1:-}" == "display-message" ]]; then echo "${TEST_SESSION:-other}"; fi')
  command('uname', 'echo "${TEST_PLATFORM:-Linux}"')
  command('launchctl', 'echo "launchctl $*" >> "$TEST_LOG"')
  command('bun', `if [[ "\${1:-}" == "--version" ]]; then echo 1.3.14
elif [[ "\${1:-}" == "install" ]]; then ${leakProbe}; echo 'bun install' >> "$TEST_LOG"; echo "bun-install token=\${TELEGRAM_BOT_TOKEN:+SET}" >> "$TEST_ENVLOG"
elif [[ "\${1:-}" == "test" ]]; then echo 'bun test' >> "$TEST_LOG"; { echo 'bun-test begin'; env | grep '^TELEGRAM_' | cut -d= -f1 || true; echo 'bun-test end'; } >> "$TEST_ENVLOG"; exit "\${TEST_FAIL_TESTS:-0}"
elif [[ "\${1:-}" == *doctor.ts ]]; then echo 'doctor summary (stub)'; echo "doctor $*" >> "$TEST_LOG"; exit "\${TEST_DOCTOR_EXIT:-0}"
else exec '${realBun.replace(/'/g, "'\\''")}' "$@"; fi`)
  command('git', `echo "git $*" >> "$TEST_LOG"
case "\${1:-}" in
--version) echo 'git version 2.40.0';;
status) if [[ "\${TEST_DIRTY:-}" == 1 ]]; then echo ' M user-file'; fi;;
rev-parse) cat "$TEST_HEAD";;
pull) echo new-commit > "$TEST_HEAD"; if [[ -n "\${TEST_ON_PULL:-}" ]]; then bash -c "$TEST_ON_PULL"; fi;;
reset) echo old-commit > "$TEST_HEAD";;
esac`)
  const state = join(dir, 'state'); const workspace = join(dir, 'workspace'); mkdirSync(workspace)
  const home = join(dir, 'home'); mkdirSync(home)
  const env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, TEST_LOG: log, TEST_ENVLOG: envlog, TEST_LEAKLOG: leaklog, TEST_SECRET: '123456:private_TEST_secret', TEST_HEAD: head,
    TELEGRAM_BOT_TOKEN: '123456:private_TEST_secret', TELEGRAM_OWNER_ID: '987654321',
    INSTALL_AGENT: 'student', TELEGRAM_STATE_DIR: state }
  function run(script: string, args: string[] = [], overrides: Record<string, string> = {}) {
    const p = Bun.spawnSync(['bash', join(repo, script), ...args], { cwd: repo, env: { ...env, ...overrides }, stdout: 'pipe', stderr: 'pipe' })
    return { code: p.exitCode, out: p.stdout.toString() + p.stderr.toString() }
  }
  const installArgs = ['--non-interactive', '--agent', 'student', '--workspace', workspace, '--state-dir', state]
  return { dir, repo, bin, state, home, log, envlog, leaklog, head, env, run, installArgs }
}
describe('clone lifecycle scripts (no network or real services)', () => {
  test('install rejects missing and malformed owner IDs before writing', () => {
    const f = fixture()
    for (const owner of ['', 'abc', '-123', '0', '1.5', '9007199254740992']) {
      const r = f.run('install.sh', f.installArgs, { TELEGRAM_OWNER_ID: owner })
      expect(r.code).not.toBe(0); expect(r.out).toContain('owner'); expect(existsSync(f.state)).toBe(false)
    }
  })
  test('install never accepts the bot token as an argv value (--bot-token removed)', () => {
    const f = fixture(); const secret = '555555:ARGV_secret_TEST'
    for (const args of [[...f.installArgs, '--bot-token', secret], [...f.installArgs, `--bot-token=${secret}`]]) {
      const r = f.run('install.sh', args, { TELEGRAM_BOT_TOKEN: '' })
      expect(r.code).not.toBe(0); expect(r.out).not.toContain(secret); expect(existsSync(f.state)).toBe(false)
    }
    const help = f.run('install.sh', ['--help'])
    expect(help.code).toBe(0); expect(help.out).not.toContain('--bot-token')
    // The same argv token must not be consumed even when --dry-run would otherwise succeed.
    const dry = f.run('install.sh', [...f.installArgs, '--dry-run', '--bot-token', secret], { TELEGRAM_BOT_TOKEN: '' })
    expect(dry.code).not.toBe(0)
  })
  test('dry run writes nothing, logs every phase and never prints token', () => {
    const f = fixture(); const r = f.run('install.sh', [...f.installArgs, '--dry-run'])
    expect(r.code).toBe(0); expect(existsSync(f.state)).toBe(false)
    for (const phase of ['bun install', 'install-hooks', 'doctor', 'systemctl enable']) expect(r.out).toContain(phase)
    expect(r.out).not.toContain(f.env.TELEGRAM_BOT_TOKEN)
    expect(existsSync(f.log) ? readFileSync(f.log, 'utf8') : '').not.toContain('bun install')
  })
  test('prerequisite version floors and exact missing-tool hint fail without writes', () => {
    const f = fixture()
    writeFileSync(join(f.dir, 'bin/claude'), '#!/bin/bash\necho "2.0.99 (Claude Code)"\n', { mode: 0o755 })
    const old = f.run('install.sh', f.installArgs)
    expect(old.code).not.toBe(0); expect(old.out).toContain('claude update'); expect(existsSync(f.state)).toBe(false)
    writeFileSync(join(f.dir, 'bin/claude'), '#!/bin/bash\necho "2.1.80 (Claude Code)"\n', { mode: 0o755 })
    writeFileSync(join(f.dir, 'bin/bun'), '#!/bin/bash\necho 1.3.8\n', { mode: 0o755 })
    const bun = f.run('install.sh', f.installArgs)
    expect(bun.code).not.toBe(0); expect(bun.out).toContain('bun upgrade'); expect(existsSync(f.state)).toBe(false)
  })
  test('macOS dry-run --start never registers a LaunchAgent', () => {
    const f = fixture(); const r = f.run('install.sh', [...f.installArgs, '--dry-run', '--start'], { TEST_PLATFORM: 'Darwin' })
    expect(r.code).toBe(0); expect(r.out).toContain('launchctl bootstrap'); expect(existsSync(f.state)).toBe(false)
    expect(existsSync(f.log) ? readFileSync(f.log, 'utf8') : '').not.toContain('launchctl')
  })
  test('install rerun preserves config/env, backs up settings/service, hooks stay unique', () => {
    const f = fixture(); const first = f.run('install.sh', f.installArgs); expect(first.code).toBe(0)
    const configPath = join(f.state, 'config.json'); const envPath = join(f.state, 'channel.env')
    const cfg = JSON.parse(readFileSync(configPath, 'utf8')); cfg.custom = 'preserve'; writeFileSync(configPath, JSON.stringify(cfg))
    const originalEnv = readFileSync(envPath, 'utf8'); const second = f.run('install.sh', f.installArgs)
    expect(second.code).toBe(0); expect(second.out).not.toContain(f.env.TELEGRAM_BOT_TOKEN)
    expect(JSON.parse(readFileSync(configPath, 'utf8')).custom).toBe('preserve'); expect(readFileSync(envPath, 'utf8')).toBe(originalEnv)
    const settingsDir = join(f.dir, 'workspace/.claude')
    expect(readdirSync(settingsDir).some(n => n.startsWith('settings.json.bak.'))).toBe(true)
    const settings = JSON.parse(readFileSync(join(settingsDir, 'settings.json'), 'utf8'))
    expect(settings.hooks.Stop.filter((h: {marker:string}) => h.marker === 'dashi-channel-hook')).toHaveLength(1)
    expect(readFileSync(f.log, 'utf8')).not.toContain('launchctl bootstrap')
  })
  test('update dry run has no mutation; dirty checkout is rejected with paths', () => {
    const f = fixture(); expect(f.run('install.sh', f.installArgs).code).toBe(0)
    writeFileSync(f.log, '')
    const dry = f.run('update.sh', ['--dry-run', '--state-dir', f.state]); expect(dry.code).toBe(0)
    expect(dry.out).toContain('git pull --ff-only'); expect(readFileSync(f.log, 'utf8')).not.toContain('git pull')
    const dirty = f.run('update.sh', ['--state-dir', f.state], { TEST_DIRTY: '1' })
    expect(dirty.code).not.toBe(0); expect(dirty.out).toContain('user-file'); expect(readFileSync(f.log, 'utf8')).not.toContain('git pull')
  })
  test('update rejects metadata for a different checkout before pulling', () => {
    const f = fixture(); expect(f.run('install.sh', f.installArgs).code).toBe(0)
    const path = join(f.state, 'install.json')
    const meta = JSON.parse(readFileSync(path, 'utf8')); meta.pluginDir = '/tmp/other-clone/plugin'; writeFileSync(path, JSON.stringify(meta))
    writeFileSync(f.log, '')
    const r = f.run('update.sh', ['--state-dir', f.state])
    expect(r.code).not.toBe(0); expect(readFileSync(f.log, 'utf8')).not.toContain('git pull')
  })
  test('successful update backs up the actual service and runs latest doctor', () => {
    const f = fixture(); expect(f.run('install.sh', f.installArgs).code).toBe(0)
    const r = f.run('update.sh', ['--state-dir', f.state])
    expect(r.code).toBe(0)
    expect(readdirSync(f.state).some(n => n.startsWith('channel-student.service.bak.'))).toBe(true)
    expect(readFileSync(f.log, 'utf8')).toContain('--check-latest')
    expect(readFileSync(f.log, 'utf8')).toContain(`--mcp ${join(f.state, 'channel.mcp.json')}`)
  })
  test('failed plugin tests roll back to recorded commit without restarting', () => {
    const f = fixture(); expect(f.run('install.sh', f.installArgs).code).toBe(0); writeFileSync(f.log, '')
    const r = f.run('update.sh', ['--state-dir', f.state], { TEST_FAIL_TESTS: '1' })
    expect(r.code).not.toBe(0); expect(readFileSync(f.head, 'utf8').trim()).toBe('old-commit')
    const calls = readFileSync(f.log, 'utf8'); expect(calls).toContain('git pull --ff-only'); expect(calls).toContain('git reset --hard old-commit')
    expect(calls).not.toContain('launchctl'); expect(r.out).not.toContain(f.env.TELEGRAM_BOT_TOKEN)
  })
  test('macOS restart guard detects own tmux session, external restart runs', () => {
    const f = fixture(); expect(f.run('install.sh', f.installArgs, { TEST_PLATFORM: 'Darwin' }).code).toBe(0); writeFileSync(f.log, '')
    const own = f.run('update.sh', ['--restart', '--state-dir', f.state], { TEST_PLATFORM: 'Darwin', TMUX: '/tmp/fake,1,0', TEST_SESSION: 'channel-student' })
    expect(own.code).not.toBe(0); expect(own.out).toContain('channel-student'); expect(readFileSync(f.log, 'utf8')).not.toContain('launchctl kickstart')
    const external = f.run('update.sh', ['--restart', '--state-dir', f.state], { TEST_PLATFORM: 'Darwin', TMUX: '' })
    expect(external.code).toBe(0); expect(readFileSync(f.log, 'utf8')).toContain('launchctl kickstart -k'); expect(external.out).toContain('doctor summary')
  })
})

const envLines = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : '').split('\n').filter(Boolean)
describe('token handling (N3, N8)', () => {
  test('N8: a user-exported bot token never reaches claude or bun install, only the renderer', () => {
    const f = fixture(); const r = f.run('install.sh', f.installArgs)
    expect(r.code).toBe(0)
    const lines = envLines(f.envlog)
    expect(lines).toContain('claude token='); expect(lines).toContain('bun-install token=')
    expect(lines.filter(l => l.includes('token=SET'))).toEqual([])
    // The renderer still received it (via its own call env): it is in the private file.
    expect(readFileSync(join(f.state, 'channel.env'), 'utf8')).toContain(f.env.TELEGRAM_BOT_TOKEN)
  })
  test('N8: the same holds on update (token in the environment is dropped before any tool runs)', () => {
    const f = fixture(); expect(f.run('install.sh', f.installArgs).code).toBe(0); writeFileSync(f.envlog, '')
    expect(f.run('update.sh', ['--state-dir', f.state]).code).toBe(0)
    const lines = envLines(f.envlog)
    expect(lines).toContain('claude token=')
    expect(lines.filter(l => l.includes('token=SET'))).toEqual([])
  })
  test('N3: a rerun with an existing channel.env needs no token', () => {
    const f = fixture(); expect(f.run('install.sh', f.installArgs).code).toBe(0)
    const before = readFileSync(join(f.state, 'channel.env'), 'utf8')
    const r = f.run('install.sh', f.installArgs, { TELEGRAM_BOT_TOKEN: '' })
    expect(r.code).toBe(0); expect(r.out).not.toContain('Bot token required')
    expect(r.out).not.toContain('NOT applied')
    expect(readFileSync(join(f.state, 'channel.env'), 'utf8')).toBe(before)
  })
  test('N3: a token supplied on a rerun is warned about as NOT applied, with the rotation path', () => {
    const f = fixture(); expect(f.run('install.sh', f.installArgs).code).toBe(0)
    const before = readFileSync(join(f.state, 'channel.env'), 'utf8'); const fresh = '777777:FRESH_secret_TEST'
    const r = f.run('install.sh', f.installArgs, { TELEGRAM_BOT_TOKEN: fresh })
    expect(r.code).toBe(0); expect(r.out).toContain('NOT applied'); expect(r.out).toContain(join(f.state, 'channel.env'))
    expect(r.out).not.toContain(fresh); expect(r.out).not.toContain(f.env.TELEGRAM_BOT_TOKEN)
    expect(readFileSync(join(f.state, 'channel.env'), 'utf8')).toBe(before)
  })
  test('N3: a first install still requires a valid token', () => {
    const f = fixture(); const r = f.run('install.sh', f.installArgs, { TELEGRAM_BOT_TOKEN: '' })
    expect(r.code).not.toBe(0); expect(r.out).toContain('Bot token required'); expect(existsSync(f.state)).toBe(false)
  })
})

describe('update hygiene (N5, U1)', () => {
  test('N5: update backs up only files it can change, never channel.env', () => {
    const f = fixture(); expect(f.run('install.sh', f.installArgs).code).toBe(0)
    expect(f.run('update.sh', ['--state-dir', f.state]).code).toBe(0)
    const names = readdirSync(f.state)
    expect(names.filter(n => n.startsWith('channel.env.bak'))).toEqual([])
    expect(names.some(n => n.startsWith('channel-student.service.bak.'))).toBe(true)
    for (const n of names) if (n.includes('.bak.')) expect(readFileSync(join(f.state, n), 'utf8')).not.toContain(f.env.TELEGRAM_BOT_TOKEN)
  })
  test('N5: any backup of channel.env is created mode 600 even if the source was looser', () => {
    const f = fixture(); const dir = join(f.dir, 'b'); mkdirSync(dir)
    const target = join(dir, 'channel.env'); writeFileSync(target, 'TELEGRAM_BOT_TOKEN=1:x\n', { mode: 0o644 })
    const p = Bun.spawnSync(['bash', '-c', 'source "$1"; backup "$2"', 'x', join(f.repo, 'scripts/lifecycle-common.sh'), target], { stdout: 'pipe', stderr: 'pipe' })
    expect(p.exitCode).toBe(0)
    const backups = readdirSync(dir).filter(n => n.startsWith('channel.env.bak.')); expect(backups).toHaveLength(1)
    expect(statSync(join(dir, backups[0]!)).mode & 0o777).toBe(0o600)
  })
  test('U1: bun test runs with every TELEGRAM_* variable cleared', () => {
    const f = fixture(); expect(f.run('install.sh', f.installArgs).code).toBe(0); writeFileSync(f.envlog, '')
    const r = f.run('update.sh', ['--state-dir', f.state], { TELEGRAM_WEBHOOK_URL: 'https://example.invalid/hook', TELEGRAM_EXTRA_PROBE: '1' })
    expect(r.code).toBe(0)
    const lines = envLines(f.envlog); const begin = lines.indexOf('bun-test begin'); const end = lines.indexOf('bun-test end')
    expect(begin).toBeGreaterThanOrEqual(0); expect(lines.slice(begin + 1, end)).toEqual([])
  })
})

describe('update refuses when the owner ID is not explicit (#167)', () => {
  function withoutOwner() {
    const f = fixture(); expect(f.run('install.sh', f.installArgs).code).toBe(0)
    const configPath = join(f.state, 'config.json'); const envPath = join(f.state, 'channel.env')
    const cfg = JSON.parse(readFileSync(configPath, 'utf8')); delete cfg.allowed_user_ids; writeFileSync(configPath, JSON.stringify(cfg))
    writeFileSync(envPath, readFileSync(envPath, 'utf8').split('\n').filter(l => !l.startsWith('TELEGRAM_ALLOWED_USER_IDS=')).join('\n'))
    writeFileSync(f.log, '')
    return { ...f, configPath, envPath }
  }
  test('missing owner: refused before pull/tests/hooks/restart, exact fix named, nothing written', () => {
    const f = withoutOwner(); const config = readFileSync(f.configPath, 'utf8'); const env = readFileSync(f.envPath, 'utf8')
    const before = readdirSync(f.state).filter(n => n.includes('.bak.')).sort()
    const r = f.run('update.sh', ['--restart', '--state-dir', f.state], { TMUX: '' })
    expect(r.code).not.toBe(0)
    expect(r.out).toContain('Обновление остановлено'); expect(r.out).toContain('Update refused')
    expect(r.out).toContain('"allowed_user_ids": [<your Telegram user ID>]'); expect(r.out).toContain(f.configPath)
    expect(r.out).toContain('TELEGRAM_ALLOWED_USER_IDS'); expect(r.out).toContain(f.envPath)
    const calls = readFileSync(f.log, 'utf8')
    for (const step of ['git pull', 'bun install', 'bun test', 'doctor', 'systemctl', 'launchctl']) expect(calls).not.toContain(step)
    expect(readFileSync(f.configPath, 'utf8')).toBe(config); expect(readFileSync(f.envPath, 'utf8')).toBe(env)
    expect(readdirSync(f.state).filter(n => n.includes('.bak.')).sort()).toEqual(before)
    expect(r.out).not.toContain(f.env.TELEGRAM_BOT_TOKEN)
  })
  test('dry run reports the same refusal', () => {
    const f = withoutOwner(); const r = f.run('update.sh', ['--dry-run', '--state-dir', f.state])
    expect(r.code).not.toBe(0); expect(r.out).toContain('Update refused'); expect(r.out).toContain(f.configPath)
  })
  test('an empty TELEGRAM_ALLOWED_USER_IDS overrides the config owner and is refused too', () => {
    const f = fixture(); expect(f.run('install.sh', f.installArgs).code).toBe(0); writeFileSync(f.log, '')
    const envPath = join(f.state, 'channel.env')
    writeFileSync(envPath, readFileSync(envPath, 'utf8').replace(/^TELEGRAM_ALLOWED_USER_IDS=.*$/m, 'TELEGRAM_ALLOWED_USER_IDS='))
    const r = f.run('update.sh', ['--state-dir', f.state])
    expect(r.code).not.toBe(0); expect(r.out).toContain('Update refused'); expect(readFileSync(f.log, 'utf8')).not.toContain('git pull')
  })
  test('owner in config.json only: update proceeds', () => {
    const f = withoutOwner()
    const cfg = JSON.parse(readFileSync(f.configPath, 'utf8')); cfg.allowed_user_ids = [987654321]; writeFileSync(f.configPath, JSON.stringify(cfg))
    const r = f.run('update.sh', ['--state-dir', f.state])
    expect(r.code).toBe(0); expect(r.out).not.toContain('Update refused'); expect(readFileSync(f.log, 'utf8')).toContain('git pull --ff-only')
  })
})

describe('update guard asks the runtime loadConfig under the launcher env (#167 fix)', () => {
  function installed() {
    const f = fixture(); expect(f.run('install.sh', f.installArgs).code).toBe(0); writeFileSync(f.log, '')
    const configPath = join(f.state, 'config.json'); const envPath = join(f.state, 'channel.env'); const workspace = join(f.dir, 'workspace')
    const withoutEnvOwner = () => readFileSync(envPath, 'utf8').split('\n').filter(l => !l.startsWith('TELEGRAM_ALLOWED_USER_IDS=')).join('\n')
    const config = (patch: (cfg: Record<string, unknown>) => void) => { const cfg = JSON.parse(readFileSync(configPath, 'utf8')); patch(cfg); writeFileSync(configPath, JSON.stringify(cfg)) }
    return { ...f, configPath, envPath, workspace, withoutEnvOwner, config }
  }
  const refusedBeforePull = (f: ReturnType<typeof installed>, r: { code: number | null, out: string }) => {
    expect(r.code).not.toBe(0); expect(r.out).toContain('Update refused')
    expect(readFileSync(f.log, 'utf8')).not.toContain('git pull')
    expect(r.out).not.toContain(f.env.TELEGRAM_BOT_TOKEN)
  }
  test('bash unset after an owner assignment in channel.env is honoured (config {}): refused', () => {
    const f = installed(); writeFileSync(f.configPath, '{}')
    writeFileSync(f.envPath, f.withoutEnvOwner() + '\nTELEGRAM_ALLOWED_USER_IDS=42\nunset TELEGRAM_ALLOWED_USER_IDS\n')
    refusedBeforePull(f, f.run('update.sh', ['--state-dir', f.state]))
  })
  test('relative TELEGRAM_STATE_DIR resolves from the launch workspace: an empty owner override there is refused', () => {
    const f = installed(); f.config(cfg => { cfg.allowed_user_ids = [42] })
    writeFileSync(f.envPath, f.withoutEnvOwner().replace(/^TELEGRAM_STATE_DIR=.*$/m, 'TELEGRAM_STATE_DIR=state'))
    mkdirSync(join(f.workspace, 'state')); writeFileSync(join(f.workspace, 'state/.env'), 'TELEGRAM_ALLOWED_USER_IDS=\n')
    refusedBeforePull(f, f.run('update.sh', ['--state-dir', f.state]))
  })
  test('owner only in the absolute state dir .env: guard and lifecycle context both accept, update proceeds', () => {
    const f = installed(); f.config(cfg => { delete cfg.allowed_user_ids })
    writeFileSync(f.envPath, f.withoutEnvOwner()); writeFileSync(join(f.state, '.env'), 'TELEGRAM_ALLOWED_USER_IDS=987654321\n')
    const r = f.run('update.sh', ['--state-dir', f.state])
    expect(r.out).not.toContain('Update refused'); expect(r.code).toBe(0)
    expect(readFileSync(f.log, 'utf8')).toContain('git pull --ff-only')
    expect(readFileSync(f.log, 'utf8')).toContain('--user 987654321')
  })
  test('a config path that is a directory is refused as unreadable, not treated as absent', () => {
    const f = installed(); rmSync(f.configPath); mkdirSync(f.configPath)
    const r = f.run('update.sh', ['--state-dir', f.state])
    refusedBeforePull(f, r); expect(r.out).toContain(f.configPath)
  })
  test('the new code is probed after pull and bun install: a refusal there rolls back before tests and restart', () => {
    const f = installed()
    const config = join(f.repo, 'plugin/src/config.ts')
    const breakOwner = `perl -0pi -e 's/if \\(merged\\.allowed_user_ids === undefined \\|\\|/if (true ||/' ${JSON.stringify(config)}`
    const r = f.run('update.sh', ['--restart', '--state-dir', f.state], { TEST_ON_PULL: breakOwner, TMUX: '' })
    expect(r.code).not.toBe(0); expect(r.out).toContain('Update refused')
    const calls = readFileSync(f.log, 'utf8')
    expect(calls).toContain('git pull --ff-only'); expect(calls).toContain('bun install'); expect(calls).toContain('git reset --hard old-commit')
    for (const step of ['bun test', 'doctor', 'systemctl', 'launchctl']) expect(calls).not.toContain(step)
    expect(r.out).not.toContain(f.env.TELEGRAM_BOT_TOKEN)
  })
})

describe('update refuses a dirty checkout and rollback never touches user files (U2, real git)', () => {
  const identity = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' }
  function gitIn(cwd: string, ...args: string[]): string {
    const p = Bun.spawnSync(['git', ...args], { cwd, env: { ...process.env, ...identity }, stdout: 'pipe', stderr: 'pipe' })
    if (p.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${p.stderr.toString()}`)
    return p.stdout.toString().trim()
  }
  function realGit() {
    const f = fixture(); rmSync(join(f.bin, 'git'))
    writeFileSync(join(f.repo, '.gitignore'), 'plugin/node_modules\nlocal-ignored.txt\n')
    gitIn(f.repo, 'init', '-q', '-b', 'main'); gitIn(f.repo, 'add', '-A'); gitIn(f.repo, 'commit', '-q', '-m', 'base')
    const origin = join(f.dir, 'origin.git'); gitIn(f.dir, 'init', '-q', '--bare', '-b', 'main', origin)
    gitIn(f.repo, 'remote', 'add', 'origin', origin); gitIn(f.repo, 'push', '-q', '-u', 'origin', 'main')
    const base = gitIn(f.repo, 'rev-parse', 'HEAD')
    const run = (script: string, args: string[], over: Record<string, string> = {}) => f.run(script, args, { ...identity, ...over })
    expect(run('install.sh', f.installArgs).code).toBe(0)
    return { ...f, run, base, origin }
  }
  function publishUpstream(f: ReturnType<typeof realGit>): string {
    const other = join(f.dir, 'other'); gitIn(f.dir, 'clone', '-q', f.origin, other)
    writeFileSync(join(other, 'upstream.txt'), 'new\n'); gitIn(other, 'add', '-A'); gitIn(other, 'commit', '-q', '-m', 'upstream'); gitIn(other, 'push', '-q', 'origin', 'main')
    return gitIn(other, 'rev-parse', 'HEAD')
  }
  test('tracked edits and untracked files both stop the update before any pull; nothing is touched', () => {
    const f = realGit(); publishUpstream(f)
    const tracked = join(f.repo, 'examples/config.example.json'); const edited = readFileSync(tracked, 'utf8') + '\n'
    writeFileSync(tracked, edited)
    const a = f.run('update.sh', ['--state-dir', f.state])
    expect(a.code).not.toBe(0); expect(a.out).toContain('examples/config.example.json')
    expect(readFileSync(tracked, 'utf8')).toBe(edited); expect(gitIn(f.repo, 'rev-parse', 'HEAD')).toBe(f.base)
    gitIn(f.repo, 'checkout', '-q', '--', 'examples/config.example.json')
    const mine = join(f.repo, 'my-notes.txt'); writeFileSync(mine, 'keep me\n')
    const b = f.run('update.sh', ['--state-dir', f.state])
    expect(b.code).not.toBe(0); expect(b.out).toContain('my-notes.txt')
    expect(readFileSync(mine, 'utf8')).toBe('keep me\n'); expect(gitIn(f.repo, 'rev-parse', 'HEAD')).toBe(f.base)
  })
  test('failed validation resets tracked files to the recorded commit and leaves ignored user files alone', () => {
    const f = realGit(); const upstream = publishUpstream(f)
    const ignored = join(f.repo, 'local-ignored.txt'); writeFileSync(ignored, 'private\n')
    const r = f.run('update.sh', ['--state-dir', f.state], { TEST_FAIL_TESTS: '1' })
    expect(r.code).not.toBe(0); expect(r.out).toContain('Restoring recorded commit')
    expect(gitIn(f.repo, 'rev-parse', 'HEAD')).toBe(f.base); expect(gitIn(f.repo, 'rev-parse', 'HEAD')).not.toBe(upstream)
    expect(existsSync(join(f.repo, 'upstream.txt'))).toBe(false)
    expect(readFileSync(ignored, 'utf8')).toBe('private\n')
  })
  test('help documents the clean-tree guard and what rollback touches', () => {
    const f = fixture(); const r = f.run('update.sh', ['--help'])
    expect(r.code).toBe(0); expect(r.out).toContain('untracked'); expect(r.out).toContain('git reset --hard')
  })
})

describe('N8: the bot token never reaches a child process under any variable name', () => {
  const leaks = (f: ReturnType<typeof fixture>) => readFileSync(f.leaklog, 'utf8').split('\n').filter(Boolean)
  test('N8: an inherited exported TOKEN does not carry the bot token into claude or bun install', () => {
    const f = fixture(); const r = f.run('install.sh', f.installArgs, { TOKEN: 'caller-exported-placeholder' })
    expect(r.code).toBe(0); expect(leaks(f)).toEqual([])
  })
  test('N8: install runs no external command (dirname) with the token in its environment', () => {
    const f = fixture(); expect(f.run('install.sh', ['--help']).code).toBe(0)
    expect(leaks(f)).toEqual([])
  })
  test('N8: update runs no external command (dirname, claude, bun) with the token in its environment', () => {
    const f = fixture(); expect(f.run('install.sh', f.installArgs).code).toBe(0); writeFileSync(f.leaklog, '')
    expect(f.run('update.sh', ['--state-dir', f.state], { TOKEN: 'caller-exported-placeholder' }).code).toBe(0)
    expect(leaks(f)).toEqual([])
  })
})

describe('mirror and live progress work without extra steps (1.6.0)', () => {
  const read = (f: ReturnType<typeof fixture>) => JSON.parse(readFileSync(join(f.state, 'config.json'), 'utf8'))
  const events = (f: ReturnType<typeof fixture>) => {
    const hooks = JSON.parse(readFileSync(join(f.dir, 'workspace/.claude/settings.json'), 'utf8')).hooks as Record<string, Array<{ marker?: string }>>
    return Object.keys(hooks).filter((e) => hooks[e]!.some((h) => h.marker === 'dashi-live-progress-hook')).sort()
  }
  test('one unattended install: config, hooks and token are all in place', () => {
    const f = fixture(); const r = f.run('install.sh', f.installArgs)
    expect(r.code).toBe(0)
    expect(read(f)).toMatchObject({ tmux_mirror: { enabled: true }, live_progress: { enabled: true, with_mirror: true } })
    expect(events(f)).toEqual(['PostToolUse', 'PreCompact', 'PreToolUse'])
    expect(readFileSync(join(f.state, 'channel.env'), 'utf8')).toMatch(/^TELEGRAM_WEBHOOK_TOKEN=[0-9a-f]{64}$/m)
  })
  test('the doctor runs by itself, knows nothing was started yet, and its verdict is the exit code', () => {
    const f = fixture(); const ok = f.run('install.sh', f.installArgs)
    expect(readFileSync(f.log, 'utf8')).toContain('--not-started')
    expect(ok.out).toContain('RESULT: installed; doctor: no FAIL')
    const bad = f.run('install.sh', f.installArgs, { TEST_DOCTOR_EXIT: '1' })
    expect(bad.code).toBe(3); expect(bad.out).toContain('RESULT: installed; doctor: FAIL')
    // The remaining steps are still printed.
    expect(bad.out).toContain('systemctl enable')
  })
  test('update: absent keys are switched on with a backup, the token appears, the doctor verdict is the exit code', () => {
    const f = fixture(); f.run('install.sh', f.installArgs)
    const cfg = read(f); delete cfg.tmux_mirror; delete cfg.live_progress; writeFileSync(join(f.state, 'config.json'), JSON.stringify(cfg))
    const envPath = join(f.state, 'channel.env')
    writeFileSync(envPath, readFileSync(envPath, 'utf8').split('\n').filter((l) => !l.startsWith('TELEGRAM_WEBHOOK_TOKEN=')).join('\n'))
    const r = f.run('update.sh', ['--state-dir', f.state], { TEST_DOCTOR_EXIT: '1' })
    expect(r.code).toBe(3); expect(r.out).toContain('RESULT: updated; doctor: FAIL')
    expect(r.out).not.toContain('Update validated')
    expect(read(f)).toMatchObject({ tmux_mirror: { enabled: true }, live_progress: { enabled: true, with_mirror: true } })
    expect(events(f)).toHaveLength(3)
    expect(readdirSync(f.state).filter((n) => n.startsWith('config.json.bak.'))).toHaveLength(1)
    const token = /^TELEGRAM_WEBHOOK_TOKEN=(\w{64})$/m.exec(readFileSync(envPath, 'utf8'))?.[1]
    expect(token).toBeDefined(); expect(r.out).not.toContain(token!)
  })
  test('a failed switch-on is never reported as success, and nothing is restarted', () => {
    const f = fixture(); f.run('install.sh', f.installArgs, { TEST_PLATFORM: 'Darwin' })
    // Unreadable settings: the hooks cannot be registered.
    writeFileSync(join(f.dir, 'workspace/.claude/settings.json'), '{ nope'); writeFileSync(f.log, '')
    const r = f.run('update.sh', ['--restart', '--state-dir', f.state], { TEST_PLATFORM: 'Darwin', TMUX: '' })
    expect(r.code).toBe(3); expect(r.out).toContain('RESULT: updated, but'); expect(r.out).not.toContain('no FAIL'); expect(r.out).not.toContain('Update validated')
    const calls = readFileSync(f.log, 'utf8')
    expect(calls).toContain('doctor '); expect(calls).not.toContain('launchctl kickstart')
  })
  test('the switch-on step fails and the doctor finds nothing: still not a success', () => {
    const f = fixture(); f.run('install.sh', f.installArgs)
    const r = f.run('update.sh', ['--state-dir', f.state], { TEST_ON_PULL: `echo 'process.exit(1)' > '${join(f.repo, 'plugin/scripts/display-defaults.ts')}'` })
    expect(r.code).toBe(3); expect(r.out).toContain('RESULT: updated, but'); expect(r.out).not.toContain('no FAIL'); expect(r.out).not.toContain('Update validated')
  })
  test('install.sh for another owner than the config names switches nothing on, in no step', () => {
    const f = fixture(); f.run('install.sh', f.installArgs)
    const cfg = read(f); delete cfg.tmux_mirror; delete cfg.live_progress; cfg.owner_chat_ids = [7]; cfg.allowed_user_ids = [7, 987654321]; cfg.allowed_chat_ids = [7, 987654321]
    writeFileSync(join(f.state, 'config.json'), JSON.stringify(cfg)); rmSync(join(f.state, 'display-defaults.json'), { force: true })
    const envPath = join(f.state, 'channel.env')
    writeFileSync(envPath, readFileSync(envPath, 'utf8').split('\n').filter((l) => !l.startsWith('TELEGRAM_ALLOWED_')).join('\n'))
    expect(f.run('install.sh', f.installArgs).code).toBe(0)
    expect(read(f).tmux_mirror).toBeUndefined(); expect(read(f).live_progress).toBeUndefined()
  })
  test('an unclear owner: install.sh and update.sh create no password and register no hooks, and name the line', () => {
    const f = fixture(); f.run('install.sh', f.installArgs)
    const cfg = read(f); delete cfg.tmux_mirror; delete cfg.live_progress; delete cfg.owner_chat_ids; cfg.allowed_user_ids = [7, 987654321]; cfg.allowed_chat_ids = [7, 987654321]
    writeFileSync(join(f.state, 'config.json'), JSON.stringify(cfg)); rmSync(join(f.state, 'display-defaults.json'), { force: true })
    const envPath = join(f.state, 'channel.env'); const settings = join(f.dir, 'workspace/.claude/settings.json'); rmSync(settings)
    const bare = readFileSync(envPath, 'utf8').split('\n').filter((l) => !/^TELEGRAM_(ALLOWED_|WEBHOOK_TOKEN)/.test(l)).join('\n'); writeFileSync(envPath, bare)
    for (const args of [['install.sh', ...f.installArgs], ['update.sh', '--state-dir', f.state]]) {
      const r = f.run(args[0]!, args.slice(1))
      expect([args[0], r.code]).toEqual([args[0], 0]); expect(r.out).toContain('"owner_chat_ids": [')
      expect(readFileSync(envPath, 'utf8')).toBe(bare); expect(existsSync(settings)).toBe(false)
    }
  })
  test('an unclear owner: install.sh leaves the hooks that were there alone', () => {
    const f = fixture(); f.run('install.sh', f.installArgs)
    const cfg = read(f); delete cfg.owner_chat_ids; cfg.allowed_user_ids = [7, 987654321]; cfg.allowed_chat_ids = [7, 987654321]
    writeFileSync(join(f.state, 'config.json'), JSON.stringify(cfg))
    const envPath = join(f.state, 'channel.env'); writeFileSync(envPath, readFileSync(envPath, 'utf8').split('\n').filter((l) => !l.startsWith('TELEGRAM_ALLOWED_')).join('\n'))
    const files = [envPath, join(f.dir, 'workspace/.claude/settings.json')]; const before = files.map((p) => readFileSync(p, 'utf8'))
    const r = f.run('install.sh', f.installArgs)
    expect(r.code).toBe(0); expect(files.map((p) => readFileSync(p, 'utf8'))).toEqual(before); expect(r.out).toContain('"owner_chat_ids": [')
  })
  test('update never turns on what the owner turned off', () => {
    const f = fixture(); f.run('install.sh', f.installArgs)
    const cfg = read(f); cfg.tmux_mirror = { enabled: false }; cfg.live_progress = { enabled: false, with_mirror: false }
    const text = JSON.stringify(cfg); writeFileSync(join(f.state, 'config.json'), text)
    const r = f.run('update.sh', ['--state-dir', f.state])
    expect(r.code).toBe(0); expect(r.out).toContain('Update validated')
    expect(readFileSync(join(f.state, 'config.json'), 'utf8')).toBe(text)
    expect(events(f)).toEqual([])
  })
  test('a failed update leaves config and env alone', () => {
    const f = fixture(); f.run('install.sh', f.installArgs)
    const cfg = read(f); delete cfg.live_progress; const text = JSON.stringify(cfg); writeFileSync(join(f.state, 'config.json'), text)
    expect(f.run('update.sh', ['--state-dir', f.state], { TEST_FAIL_TESTS: '1' }).code).toBe(1)
    expect(readFileSync(join(f.state, 'config.json'), 'utf8')).toBe(text)
  })
  test('macOS --start waits for the session before the doctor, and the wait is bounded', () => {
    const f = fixture()
    const r = f.run('install.sh', [...f.installArgs, '--start'], { TEST_PLATFORM: 'Darwin', INSTALL_START_WAIT_SEC: '1', TMUX: '' })
    expect(r.code).toBe(0); expect(readFileSync(f.log, 'utf8')).toContain('launchctl')
    const doctor = readFileSync(f.log, 'utf8').split('\n').find((l) => l.startsWith('doctor '))!
    expect(doctor).not.toContain('--not-started')
  })
})
