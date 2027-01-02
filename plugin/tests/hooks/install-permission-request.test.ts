// Registration of the PermissionRequest hook (scripts/permission-request-hook.ts)
// by install-hooks.sh / patch-claude-settings.ts.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { spawnSync } from 'child_process'

import { applyPatch } from '../../scripts/patch-claude-settings.js'

const PLUGIN_DIR = join(import.meta.dir, '..', '..')
const INSTALL_SH = join(PLUGIN_DIR, 'scripts', 'install-hooks.sh')
const MARKER = 'dashi-permission-request-hook'

interface Entry {
  marker?: string
  matcher?: string
  hooks?: Array<{ type?: string; command?: string; timeout?: number }>
}
interface Hooks { hooks: Record<string, Entry[] | undefined> }

const base = {
  settingsPath: '/tmp/x',
  chatId: '111222333',
  webhookUrl: 'http://127.0.0.1:8093/hooks/agent',
  helperPath: '/p/scripts/post-hook.ts',
}

describe('applyPatch — PermissionRequest hook', () => {
  test('not registered unless asked for', () => {
    const out = applyPatch({}, base) as Hooks
    expect(out.hooks.PermissionRequest).toBeUndefined()
  })

  test('registers one entry on PermissionRequest only, with a timeout above the wait', () => {
    const out = applyPatch({}, { ...base, permissionRequestHelperPath: '/p/scripts/permission-request-hook.ts' }) as Hooks
    const list = out.hooks.PermissionRequest ?? []
    expect(list).toHaveLength(1)
    const entry = list[0]!
    expect(entry.marker).toBe(MARKER)
    // Every tool: the hook must see whatever dialog Claude Code raises.
    expect(entry.matcher).toBeUndefined()
    const hook = entry.hooks![0]!
    expect(hook.command).toContain("bun '/p/scripts/permission-request-hook.ts'")
    // The bare origin: the hook appends its own route.
    expect(hook.command).toContain("TELEGRAM_WEBHOOK_URL='http://127.0.0.1:8093'")
    expect(hook.command).toContain("PERMISSION_REQUEST_TIMEOUT_MS='300000'")
    // Claude Code must not kill the hook before the hook's own limit (wait + 5 s).
    expect(hook.timeout).toBe(320)
    expect(JSON.stringify(out)).not.toContain('TELEGRAM_WEBHOOK_TOKEN')
    // It is not a PreToolUse gate: nothing that runs without a dialog starts asking.
    expect(out.hooks.PreToolUse).toBeUndefined()
    for (const ev of ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'SessionEnd', 'Stop']) {
      expect((out.hooks[ev] ?? []).some((e) => e.marker === MARKER)).toBe(false)
    }
  })

  test('a custom wait moves both the env value and the timeout', () => {
    const out = applyPatch({}, {
      ...base,
      permissionRequestHelperPath: '/p/permission-request-hook.ts',
      permissionRequestTimeoutMs: 900_000,
    }) as Hooks
    const hook = out.hooks.PermissionRequest![0]!.hooks![0]!
    expect(hook.command).toContain("PERMISSION_REQUEST_TIMEOUT_MS='900000'")
    expect(hook.timeout).toBe(920)
  })

  test('re-run replaces the entry, keeps foreign PermissionRequest hooks', () => {
    const foreign: Entry = { matcher: 'Bash', hooks: [{ type: 'command', command: 'other-tool' }] }
    const first = applyPatch({ hooks: { PermissionRequest: [foreign] } } as never, {
      ...base,
      permissionRequestHelperPath: '/old/permission-request-hook.ts',
    })
    const second = applyPatch(first, { ...base, permissionRequestHelperPath: '/new/permission-request-hook.ts' }) as Hooks
    const list = second.hooks.PermissionRequest ?? []
    expect(list.filter((e) => e.marker === MARKER)).toHaveLength(1)
    expect(JSON.stringify(list)).toContain('/new/permission-request-hook.ts')
    expect(JSON.stringify(list)).not.toContain('/old/')
    expect(list.some((e) => e.hooks?.[0]?.command === 'other-tool')).toBe(true)
  })

  test('a later plain run (update) keeps the registered hook', () => {
    const first = applyPatch({}, { ...base, permissionRequestHelperPath: '/p/permission-request-hook.ts' })
    const second = applyPatch(first, base) as Hooks
    expect((second.hooks.PermissionRequest ?? []).filter((e) => e.marker === MARKER)).toHaveLength(1)
  })

  test('switching off removes only our entry', () => {
    const foreign: Entry = { hooks: [{ type: 'command', command: 'other-tool' }] }
    const first = applyPatch({ hooks: { PermissionRequest: [foreign] } } as never, {
      ...base,
      permissionRequestHelperPath: '/p/permission-request-hook.ts',
    })
    const off = applyPatch(first, { ...base, removePermissionRequest: true }) as Hooks
    expect(off.hooks.PermissionRequest).toEqual([foreign])
    const offEmpty = applyPatch(
      applyPatch({}, { ...base, permissionRequestHelperPath: '/p/permission-request-hook.ts' }),
      { ...base, removePermissionRequest: true },
    ) as Hooks
    expect(offEmpty.hooks.PermissionRequest).toBeUndefined()
  })
})

describe('applyPatch — the two hooks do not touch each other (B07, R5)', () => {
  const GATE = 'dashi-permission-gate-hook'
  const pr = { ...base, permissionRequestHelperPath: '/p/permission-request-hook.ts' }
  const gate = { ...base, permissionGateHelperPath: '/p/permission-gate-hook.ts', policyPath: '/p/policy.yaml' }
  // Where the installer of this plugin finds its own hook.
  const ownRequestHook = join(PLUGIN_DIR, 'scripts', 'permission-request-hook.ts')

  test('B07: enabling, re-running and removing PermissionRequest keep the PreToolUse gate as it is', () => {
    let s = applyPatch({}, gate) as Hooks
    const entry = s.hooks.PreToolUse
    expect(entry?.[0]?.marker).toBe(GATE)
    for (const opts of [pr, pr, base, { ...base, removePermissionRequest: true }]) {
      s = applyPatch(s as never, opts) as Hooks
      expect(s.hooks.PreToolUse).toEqual(entry)
    }
  })

  test('B07: enabling and re-running the gate keep PermissionRequest as it is', () => {
    const start = applyPatch({}, pr) as Hooks
    const s = applyPatch(applyPatch(start as never, gate), gate) as Hooks
    expect(s.hooks.PermissionRequest).toEqual(start.hooks.PermissionRequest)
    expect(s.hooks.PreToolUse).toHaveLength(1)
  })

  test('R5: our entries are recognised without the marker', () => {
    const own = { ...base, permissionRequestHelperPath: ownRequestHook }
    const both = applyPatch(applyPatch({}, gate), own) as Hooks
    const bare = JSON.parse(JSON.stringify(both, (k, v: unknown) => (k === 'marker' ? undefined : v))) as Hooks
    const again = applyPatch(applyPatch(bare as never, gate), own) as Hooks
    expect(again.hooks.PermissionRequest).toHaveLength(1)
    expect(again.hooks.PreToolUse).toHaveLength(1)
    const off = applyPatch(bare as never, { ...base, removePermissionRequest: true }) as Hooks
    expect(off.hooks.PermissionRequest).toBeUndefined()
  })

  test('R5: a foreign command next to ours in one unmarked entry survives', () => {
    const mixed: Entry = {
      hooks: [
        { type: 'command', command: 'other-tool' },
        { type: 'command', command: `bun '${ownRequestHook}'` },
      ],
    }
    const similar: Entry = { hooks: [{ type: 'command', command: 'bun /x/my-permission-request-hook.ts' }] }
    const off = applyPatch(
      { hooks: { PermissionRequest: [mixed, similar] } } as never,
      { ...base, removePermissionRequest: true },
    ) as Hooks
    expect(off.hooks.PermissionRequest).toEqual([{ hooks: [{ type: 'command', command: 'other-tool' }] }, similar])
  })
})

describe('install-hooks.sh --permission-request', () => {
  let tmp: string
  let settings: string

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'dashi-install-preq-'))
    settings = join(tmp, 'settings.json')
  })
  afterEach(() => rmSync(tmp, { recursive: true, force: true }))

  function run(extra: string[]): number {
    const bunBin = process.env.BUN_INSTALL_BIN ?? join(process.env.HOME ?? '', '.bun', 'bin')
    // A state folder of our own: without one the installer reads the config of
    // the real agent of this host, and its live message adds feeders.
    const { TELEGRAM_CONFIG_FILE: _host, ...env } = process.env
    const r = spawnSync(
      'bash',
      [INSTALL_SH, '--settings', settings, '--chat-id', '111222333', '--webhook-url', 'http://127.0.0.1:8093/hooks/agent', ...extra],
      { encoding: 'utf8', env: { ...env, TELEGRAM_STATE_DIR: join(tmp, 'state'), PATH: `${bunBin}:${process.env.PATH ?? ''}` } },
    )
    return r.status ?? -1
  }
  function read(): Hooks {
    return JSON.parse(readFileSync(settings, 'utf8')) as Hooks
  }

  test('registers, survives a plain re-run, and --no-permission-request removes it', () => {
    expect(run(['--permission-request'])).toBe(0)
    const entry = read().hooks.PermissionRequest?.[0]
    expect(entry?.marker).toBe(MARKER)
    expect(entry?.hooks?.[0]?.command).toContain(join(PLUGIN_DIR, 'scripts', 'permission-request-hook.ts'))
    expect(readFileSync(settings, 'utf8')).not.toContain('TELEGRAM_WEBHOOK_TOKEN')
    expect(read().hooks.PreToolUse).toBeUndefined()

    expect(run([])).toBe(0)
    expect(read().hooks.PermissionRequest?.[0]?.marker).toBe(MARKER)

    expect(run(['--no-permission-request'])).toBe(0)
    expect(read().hooks.PermissionRequest).toBeUndefined()
  })

  test('R8: a wait that is not plain digits, or the flag without --permission-request, is refused', () => {
    for (const bad of ['300s', '0', '-5', '1e3', '', '99999999999999']) {
      expect(run(['--permission-request', '--permission-request-timeout-ms', bad])).not.toBe(0)
    }
    expect(run(['--permission-request-timeout-ms', '300000'])).not.toBe(0)
    expect(run(['--no-permission-request', '--permission-request-timeout-ms', '300000'])).not.toBe(0)
    expect(existsSync(settings)).toBe(false)
    expect(run(['--permission-request', '--permission-request-timeout-ms', '60000'])).toBe(0)
    expect(read().hooks.PermissionRequest?.[0]?.hooks?.[0]?.command).toContain("PERMISSION_REQUEST_TIMEOUT_MS='60000'")
  })

  test('a missing helper is refused', () => {
    expect(run(['--permission-request-helper', join(tmp, 'nope.ts')])).not.toBe(0)
  })
})

describe('applyPatch — permission hooks and live feeders together', () => {
  const gate = '/p/scripts/permission-gate-hook.ts'
  const preq = '/p/scripts/permission-request-hook.ts'
  const foreign = (command: string): Entry => ({ hooks: [{ type: 'command', command }] })

  test('a re-run keeps both permission entries, the live feeders, the sentence opt-in and foreign hooks', () => {
    const first = applyPatch(
      {
        hooks: {
          PreToolUse: [foreign('/opt/other/pre.sh')],
          PermissionRequest: [foreign('/opt/other/ask.sh')],
          MessageDisplay: [foreign('/opt/other/post-hook.ts')],
        },
      } as never,
      { ...base, permissionGateHelperPath: gate, permissionRequestHelperPath: preq, liveProgress: true, liveSentences: true },
    ) as Hooks
    // The update path: no permission flag, the live message on through the config.
    const second = applyPatch(first as never, { ...base, liveProgress: true }) as Hooks
    expect(second).toEqual(first)
    const third = applyPatch(second as never, { ...base, liveProgress: true }) as Hooks
    expect(third).toEqual(first)

    const pre = second.hooks.PreToolUse ?? []
    expect(pre[0]!.marker).toBe('dashi-permission-gate-hook')
    expect(pre.filter((e) => e.marker === 'dashi-permission-gate-hook')).toHaveLength(1)
    expect(pre.filter((e) => e.marker === 'dashi-live-progress-hook')).toHaveLength(1)
    expect(pre.some((e) => e.hooks?.[0]?.command === '/opt/other/pre.sh')).toBe(true)
    const ask = second.hooks.PermissionRequest ?? []
    expect(ask.filter((e) => e.marker === MARKER)).toHaveLength(1)
    expect(ask.some((e) => e.hooks?.[0]?.command === '/opt/other/ask.sh')).toBe(true)
    const shown = second.hooks.MessageDisplay ?? []
    expect(shown.filter((e) => e.marker === 'dashi-live-progress-hook')).toHaveLength(1)
    expect(shown.some((e) => e.hooks?.[0]?.command === '/opt/other/post-hook.ts')).toBe(true)
  })

  test('switching the live message off leaves both permission entries as they are', () => {
    const first = applyPatch({}, {
      ...base, permissionGateHelperPath: gate, permissionRequestHelperPath: preq, liveProgress: true,
    }) as Hooks
    const off = applyPatch(first as never, base) as Hooks
    expect(off.hooks.PermissionRequest).toEqual(first.hooks.PermissionRequest)
    expect(off.hooks.PreToolUse).toEqual((first.hooks.PreToolUse ?? []).filter((e) => e.marker !== 'dashi-live-progress-hook'))
    expect(JSON.stringify(off)).not.toContain('dashi-live-progress-hook')
  })

  test('re-registering a permission hook keeps the live feeders', () => {
    const first = applyPatch({}, { ...base, liveProgress: true, liveSentences: true }) as Hooks
    const next = applyPatch(first as never, {
      ...base, liveProgress: true, permissionGateHelperPath: gate, permissionRequestHelperPath: preq,
    }) as Hooks
    expect(next.hooks.MessageDisplay).toEqual(first.hooks.MessageDisplay)
    expect(next.hooks.PreCompact).toEqual(first.hooks.PreCompact)
    expect(next.hooks.PreToolUse![0]!.marker).toBe('dashi-permission-gate-hook')
    expect(next.hooks.PreToolUse!.filter((e) => e.marker === 'dashi-live-progress-hook')).toHaveLength(1)
  })
})
