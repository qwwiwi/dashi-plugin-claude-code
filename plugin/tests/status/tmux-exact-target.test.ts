// A session name must never reach a sibling whose name merely starts with it.
// Asked of a REAL tmux on a private socket directory: a fake one repeats
// whatever the test author believes about target syntax.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import type { MultichatPolicy } from '../../src/chats/policy-loader.js'
import { TmuxSessionPool } from '../../src/router/tmux-session-pool.js'
import type { TmuxExec } from '../../src/status/pane-capture.js'
import { resolvePaneTarget, verifyPaneTarget } from '../../src/status/pane-target.js'

const TMUX = Bun.which('tmux')
const repo = resolve(import.meta.dir, '../../..')

describe.skipIf(TMUX === null)('a sibling session with a longer name (real tmux)', () => {
  let root = ''
  let env: Record<string, string> = {}
  const saved = { TMUX: process.env.TMUX, TMUX_TMPDIR: process.env.TMUX_TMPDIR }
  const restore = (key: 'TMUX' | 'TMUX_TMPDIR'): void => { const v = saved[key]; if (v === undefined) delete process.env[key]; else process.env[key] = v }
  const run = (cmd: string[]) => {
    const p = Bun.spawnSync(cmd, { env, cwd: root })
    return { code: p.exitCode, out: p.stdout.toString() + p.stderr.toString() }
  }
  const tmux = (...args: string[]) => run([TMUX!, ...args])
  const session = (name: string, ...socket: string[]): void => {
    const r = tmux('-f', '/dev/null', ...socket, 'new-session', '-d', '-s', name, 'echo SIBLING-PRIVATE-TEXT; exec sleep 60')
    if (r.code !== 0) throw new Error(r.out)
  }
  beforeEach(() => {
    root = mkdtempSync('/tmp/tmux-exact-') // short: a socket path has about 100 characters
    const own = Object.entries(process.env).filter(([k]) => !k.startsWith('TMUX') && !k.startsWith('TELEGRAM_'))
    env = { ...Object.fromEntries(own) as Record<string, string>, HOME: root, TMUX_TMPDIR: root }
    // The session pool spawns tmux with the environment of this process.
    delete process.env.TMUX
    process.env.TMUX_TMPDIR = root
  })
  afterEach(() => {
    tmux('kill-server'); tmux('-L', 'sock', 'kill-server')
    restore('TMUX'); restore('TMUX_TMPDIR')
    rmSync(root, { recursive: true, force: true })
  })

  test('the mirror gets no pane from it, and the right pane once the own session is there', async () => {
    const exec: TmuxExec = async (args) => { const p = Bun.spawnSync([TMUX!, ...args], { env }); return { stdout: p.stdout.toString(), stderr: p.stderr.toString(), exitCode: p.exitCode ?? 1 } }
    const target = resolvePaneTarget({ pane_target: '', socket_name: 'sock' }, { AGENT_ID: 'student' })
    session('channel-student2', '-L', 'sock')
    expect(await verifyPaneTarget(target, exec)).toBeUndefined()
    session('channel-student', '-L', 'sock')
    const own = tmux('-L', 'sock', 'list-panes', '-t', '=channel-student:', '-F', '#{pane_id}').out.trim()
    expect((await verifyPaneTarget(target, exec))?.paneTarget).toBe(own)
  })

  test('the pool of chat sessions neither adopts it nor kills it', async () => {
    const pool = new TmuxSessionPool({ stateDir: join(root, 'state'), workspaceDir: root, policy: { chats: {} } as unknown as MultichatPolicy,
      logger: { info: () => {}, warn: () => {}, error: () => {} } })
    session('multichat-123')
    expect(await pool.isAlive('multichat-12')).toBe(false)
    const handles = (pool as unknown as { sessions: Map<string, unknown> }).sessions
    handles.set('12', { chatId: '12', sessionName: 'multichat-12', spawnedAt: 0, lastMessageAt: 0 })
    await pool.kill('12')
    expect(await pool.isAlive('multichat-123')).toBe(true)
    handles.set('123', { chatId: '123', sessionName: 'multichat-123', spawnedAt: 0, lastMessageAt: 0 })
    await pool.kill('123')
    expect(await pool.isAlive('multichat-123')).toBe(false)
  })

  test('confirm-startup-screen.sh does not look into it, and finds the own session by its bare name', () => {
    const classify = (target: string): string => Bun.spawnSync(['bash', join(repo, 'scripts/confirm-startup-screen.sh'), '--classify', target], { env }).stdout.toString().trim()
    session('channel-student2')
    expect(classify('channel-student')).toBe('no-session')
    expect(classify('channel-student2')).not.toBe('no-session')
    expect(classify('channel-student2:0.0')).not.toBe('no-session')
  })

  test('the service wrapper starts, types into and ends its own session only', () => {
    const wrapper = join(root, 'wrapper.sh'); const ws = join(root, 'ws'); mkdirSync(ws)
    writeFileSync(join(root, 'channel.env'), '')
    const values: Record<string, string> = { 'env-file-shell': join(root, 'channel.env'), 'session-shell': 'channel-student', 'tmux-shell': TMUX!, 'workspace-shell': ws, 'claude-command-shell': `touch ${join(root, 'started')}`, 'confirm-script-shell': '/nonexistent' }
    writeFileSync(wrapper, readFileSync(join(repo, 'examples/launchd-wrapper.sh.example'), 'utf8').replace(/<([a-z-]+-shell)>/g, (_m, key: string) => values[key]!))
    session('channel-student2')
    const r = run(['bash', wrapper])
    expect(r.out).not.toContain('already exists'); expect(r.out).toContain('exited unexpectedly')
    expect(run(['ls', root]).out).toContain('started')
    expect(tmux('has-session', '-t', '=channel-student2:').code).toBe(0)
  }, 20_000)

  test('the canary supervisor does not take it for the canary', () => {
    session('orgrimmar-canary-channel')
    const r = run(['python3', join(repo, 'scripts/dashi-channel-supervisor'), 'status', 'canary', '--json'])
    expect(r.out).toContain('"state": "missing"')
  })
})
