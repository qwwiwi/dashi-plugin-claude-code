#!/usr/bin/env bun
/**
 * doctor-dashi-plugin — migration & health diagnostic.
 *
 * Helps an agent move from the legacy telegram-gateway (per-message `claude -p`
 * spawn) to the dashi-plugin-claude-code channel (one live session) without
 * repeating the mistakes we already paid for.
 *
 * Standalone by design: it imports nothing from the plugin's `src/` so it keeps
 * working even when the plugin checkout is broken — diagnosing a broken checkout
 * is one of its jobs. Without --fix everything is read-only. --fix hands over to
 * the plugin's own scripts/display-defaults.ts, which adds only absent keys, the
 * hooks and the local webhook token. The doctor never restarts a service and
 * never touches the bot token. Output is redacted.
 *
 * Run:  bun skills/doctor-dashi-plugin/scripts/doctor.ts [--json] [options]
 * Exit: 0 = no FAIL, 1 = at least one FAIL, 2 = usage error.
 */
import { spawnSync } from 'child_process'
import { createHash } from 'crypto'
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'fs'
import { dirname, isAbsolute, join, resolve } from 'path'
import { homedir, platform } from 'os'

/** `info` = a deliberate choice or an expected state: shown, never a problem. */
export type Status = 'pass' | 'warn' | 'fail' | 'skip' | 'info'

export interface Check {
  id: string
  title: string
  status: Status
  detail: string
  /** One-line remediation pointer shown when status is warn/fail. */
  fix?: string
}

export type OS = 'linux' | 'macos' | 'other'

/** Required floors. Below these, migration is unsupported. */
export const MIN_CLAUDE = [2, 1, 0] as const
// 1.3.9 is the lowest Bun verified in production (our VPS fleet: live
// channel + 1266 plugin tests green). The previous 1.3.14 floor was the
// authoring machine's version, not a real requirement, and failed working
// hosts for no reason.
export const MIN_BUN = [1, 3, 9] as const

/** The five hook events install-hooks.sh must register. */
export const REQUIRED_HOOK_EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'SessionEnd',
  'PostToolUse',
  'Stop',
] as const

export const HOOK_MARKER = 'dashi-channel-hook'
export const FALLBACK_MARKER = 'dashi-channel-fallback-reply'
// Permission-gate PreToolUse hook marker (2026-06-09). Written by
// patch-claude-settings.ts when --permission-gate-helper is given.
export const GATE_MARKER = 'dashi-permission-gate-hook'
// AskUserQuestion relay hook — pairs with the gate so questions reach Telegram.
export const ASK_MARKER = 'dashi-ask-user-question-hook'
export const LIVE_MARKER = 'Listening for channel messages from: server:dashi-channel'

/** Surface label only: lifecycle/task hooks remain required for HUD and task mirror. */
export type HookProfile = 'hook-feeders' | 'mirror' | 'none' | 'unknown'
export const FEEDER_HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'SessionEnd', 'PostToolUse'] as const
export const REMINDER_MARKER = 'dashi-channel-reminder-hook'
export const TASK_MATCHER = 'TaskCreate|TaskUpdate|TodoWrite'

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested)
// ---------------------------------------------------------------------------

export function detectOS(p: string = platform()): OS {
  if (p === 'linux') return 'linux'
  if (p === 'darwin') return 'macos'
  return 'other'
}

/**
 * Mask anything that looks like a secret. We are often run in a public group
 * where the transcript is shown to students, so leaking a token is a real
 * incident, not a cosmetic one.
 */
/** Env/JSON keys whose value must never reach the output, whatever its shape. */
const SECRET_WORDS = 'TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY|BEARER'
// Quoted value (handles spaces, commas, escapes, JSON `"KEY":"v"`): mask to the
// closing quote. Bare value: mask to the next whitespace/comma/quote/brace.
const SECRET_QUOTED = new RegExp(`("?[A-Za-z0-9_]*(?:${SECRET_WORDS})[A-Za-z0-9_]*"?\\s*[=:]\\s*)(["'])[\\s\\S]*?\\2`, 'gi')
const SECRET_BARE = new RegExp(`([A-Za-z0-9_]*(?:${SECRET_WORDS})[A-Za-z0-9_]*\\s*[=:]\\s*)([^\\s"',}]+)`, 'gi')

/**
 * Secret-class masking only — the rules that detect ACTUAL credentials.
 * Used both by `redact` (display) and by the settings leak CHECK, which
 * must not fire on privacy-only maskings like IP addresses: install-hooks
 * legitimately writes `http://127.0.0.1:<port>/hooks/agent` into every
 * hook command, and flagging that as a leak failed every correct setup.
 */
export function redactSecretsStrict(input: string): string {
  return input
    // Known secret assignments — mask the value regardless of its shape, so an
    // unusual or quoted token still does not leak. Quoted form first.
    .replace(SECRET_QUOTED, '$1$2<redacted>$2')
    .replace(SECRET_BARE, '$1<redacted>')
    .replace(/\b\d{8,12}:[A-Za-z0-9_-]{30,}\b/g, '<bot-token>')
    .replace(/\bgsk_[A-Za-z0-9]{20,}\b/g, '<groq-key>')
    .replace(/\bloore_(?:live|mgmt)_[A-Za-z0-9_-]{4,}/g, '<loore-key>')
    .replace(/\bsk-[A-Za-z0-9-]{20,}\b/g, '<api-key>')
    .replace(/[Bb]earer\s+[A-Za-z0-9._-]{10,}/g, 'Bearer <redacted>')
}

export function redact(input: string): string {
  return redactSecretsStrict(input)
    // Privacy-only masking (NOT a secret): server IPs in output shown to
    // public groups. Kept out of redactSecretsStrict so the leak check
    // doesn't false-positive on the loopback webhook URL. 0.0.0.0 and
    // 127.0.0.0/8 are exempt — they identify interfaces, not servers, and
    // masking them strips the actionable part of the webhook-bind FAIL.
    .replace(/\b(?!0\.0\.0\.0\b)(?!127\.)(\d{1,3}\.){3}\d{1,3}\b/g, '<ip>')
}

/** Redact every string field of a check — the single boundary for safe output. */
export function redactCheck(c: Check): Check {
  return {
    id: redact(c.id),
    title: redact(c.title),
    status: c.status,
    detail: redact(c.detail),
    ...(c.fix !== undefined ? { fix: redact(c.fix) } : {}),
  }
}

/**
 * Path-boundary aware "same tree" test — `/srv/agent/plugin` and
 * `/srv/agent/plugin-old` are NOT the same tree, which a bare startsWith would
 * get wrong.
 */
export function sameTree(a: string, b: string): boolean {
  const na = a.replace(/\/+$/, '') + '/'
  const nb = b.replace(/\/+$/, '') + '/'
  return na.startsWith(nb) || nb.startsWith(na)
}

export function parseSemver(v: string): [number, number, number] | null {
  const m = v.match(/(\d+)\.(\d+)(?:\.(\d+))?/)
  if (!m) return null
  return [Number(m[1] ?? 0), Number(m[2] ?? 0), Number(m[3] ?? 0)]
}

/** Returns negative if a<b, 0 if equal, positive if a>b. */
export function cmpSemver(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
}

export function checkVersion(
  id: string,
  title: string,
  rawOutput: string,
  min: readonly [number, number, number],
): Check {
  const parsed = parseSemver(rawOutput)
  if (!parsed) {
    return {
      id,
      title,
      status: 'fail',
      detail: `could not parse version from: ${redact(rawOutput.trim().slice(0, 80))}`,
      fix: 'install/upgrade the tool, then re-run the doctor',
    }
  }
  const ok = cmpSemver(parsed, min) >= 0
  const got = parsed.join('.')
  const want = min.join('.')
  return ok
    ? { id, title, status: 'pass', detail: `${got} (>= ${want})` }
    : {
        id,
        title,
        status: 'fail',
        detail: `${got} is below the required ${want}`,
        fix: `upgrade to >= ${want}`,
      }
}

export interface PluginVersionReport {
  installed: string
  packageVersion: string
  latest: string
  verdict: 'up to date' | 'outdated' | 'unknown'
  source: string
  checkedAt: string | null
  consistent: boolean
  installRoot: string | null
}

export const UPSTREAM_MANIFEST = 'https://raw.githubusercontent.com/qwwiwi/dashi-plugin-claude-code/main/.claude-plugin/plugin.json'

function manifestVersion(value: unknown): string {
  if (value === null || typeof value !== 'object') return 'UNKNOWN'
  const v = (value as Record<string, unknown>)['version']
  return typeof v === 'string' && /^\d+\.\d+\.\d+$/.test(v) ? v : 'UNKNOWN'
}

/** Only query the public manifest when explicitly requested; never send local data. */
export async function pluginVersionReport(
  pluginDir: string | null,
  checkLatest: boolean,
  read: (p: string) => string | null = readFileSafe,
  fetchManifest: () => Promise<unknown> = async () => {
    const response = await fetch(UPSTREAM_MANIFEST, { signal: AbortSignal.timeout(5000), redirect: 'error' })
    if (!response.ok) throw new Error('upstream unavailable')
    return response.json() as Promise<unknown>
  },
): Promise<PluginVersionReport> {
  const root = pluginDir === null ? null : dirname(resolve(pluginDir))
  const installed = root === null ? 'UNKNOWN' : manifestVersion(parseJsonSafe(read(join(root, '.claude-plugin/plugin.json'))))
  const packageVersion = pluginDir === null ? 'UNKNOWN' : manifestVersion(parseJsonSafe(read(join(pluginDir, 'package.json'))))
  let latest = 'UNKNOWN'
  const checkedAt = checkLatest ? new Date().toISOString() : null
  if (checkLatest) {
    try { latest = manifestVersion(await fetchManifest()) } catch { /* Unavailable evidence stays unknown. */ }
  }
  const consistent = installed !== 'UNKNOWN' && installed === packageVersion
  const a = parseSemver(installed)
  const b = parseSemver(latest)
  const comparison = a && b && consistent ? cmpSemver(a, b) : null
  return {
    installed, packageVersion, latest, consistent, installRoot: root,
    verdict: comparison === 0 ? 'up to date' : comparison !== null && comparison < 0 ? 'outdated' : 'unknown',
    source: UPSTREAM_MANIFEST, checkedAt,
  }
}

export function versionCheck(v: PluginVersionReport): Check {
  return {
    id: 'plugin-version', title: 'Plugin version',
    // «unknown» only because nobody asked to compare is not a problem of this installation.
    status: v.verdict === 'up to date' ? 'pass' : v.checkedAt === null && v.consistent && v.installRoot !== null ? 'info' : 'warn',
    detail: `INSTALLED: ${v.installed} (plugin/package.json: ${v.packageVersion}; root: ${v.installRoot ?? 'UNKNOWN'}). LATEST: ${v.latest} (upstream main manifest, not a published-release check). Verdict: ${v.verdict}. Source: ${v.source}; checked: ${v.checkedAt ?? 'not requested'}.${v.consistent ? '' : ' Installed manifests missing, invalid or mismatched.'}`,
    fix: 'Check https://github.com/qwwiwi/dashi-plugin-claude-code/blob/main/.claude-plugin/plugin.json manually or use --check-latest; confirm the actual installed root with --plugin-dir <installed-root>/plugin. For updates follow the skill Update section; a newer local version needs manual review.',
  }
}

/**
 * Walk up from the plugin directory looking for the workspace CLAUDE.md.
 * The plugin MUST live inside `<workspace>/.claude/...` so Claude Code's
 * upward CWD search picks up the agent's project CLAUDE.md. Placing it in
 * ~/projects or /opt is the single most common first-run failure (identity
 * drift — the bot answers as "default Claude").
 */
export function findEnclosingClaudeMd(
  pluginDir: string,
  fileExists: (p: string) => boolean = existsSync,
): string | null {
  // A relative pluginDir (e.g. `--plugin-dir plugin`) must not break the
  // upward walk: dirname('plugin') is '.', dirname('.') is '.', and the
  // parent===dir guard exits after two levels — reporting a false FAIL
  // even though <workspace>/.claude/CLAUDE.md exists (fleet doctor sweep,
  // 2026-06-09). Resolve against cwd first so the walk sees real ancestors.
  let dir = resolve(pluginDir)
  for (let i = 0; i < 12; i++) {
    const candidate = join(dir, 'CLAUDE.md')
    if (fileExists(candidate)) return candidate
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

export function checkWorkspacePlacement(
  pluginDir: string,
  fileExists: (p: string) => boolean = existsSync,
): Check {
  const claudeMd = findEnclosingClaudeMd(pluginDir, fileExists)
  if (!claudeMd) {
    return {
      id: 'workspace-placement',
      title: 'Plugin inside an agent workspace (CLAUDE.md reachable)',
      status: 'fail',
      detail: `no CLAUDE.md found walking up from ${pluginDir}`,
      fix: 'move the plugin under <workspace>/.claude/dashi-plugin-claude-code/plugin so CLAUDE.md is reachable, else the agent loses its identity',
    }
  }
  const insideDotClaude = pluginDir.includes(`${join('.claude')}/`) || pluginDir.includes('/.claude/')
  if (!insideDotClaude) {
    return {
      id: 'workspace-placement',
      title: 'Plugin inside an agent workspace (CLAUDE.md reachable)',
      status: 'warn',
      detail: `CLAUDE.md found at ${claudeMd} but plugin is not under a .claude/ directory`,
      fix: 'conventionally the plugin lives at <workspace>/.claude/dashi-plugin-claude-code/plugin',
    }
  }
  return {
    id: 'workspace-placement',
    title: 'Plugin inside an agent workspace (CLAUDE.md reachable)',
    status: 'pass',
    detail: `CLAUDE.md reachable at ${claudeMd}`,
  }
}

interface SettingsHookEntry {
  matcher?: string
  marker?: string
  hooks?: Array<{ command?: string }>
  command?: string
}
interface SettingsShape {
  hooks?: Record<string, SettingsHookEntry[]>
}

/** Collect every command string reachable from a settings hook entry. */
function entryCommands(entry: SettingsHookEntry): string[] {
  const cmds: string[] = []
  if (typeof entry.command === 'string') cmds.push(entry.command)
  for (const h of entry.hooks ?? []) {
    if (typeof h.command === 'string') cmds.push(h.command)
  }
  return cmds
}

/**
 * True only when an entry both carries the marker AND has a runnable command —
 * a marker on an entry with no command would pass a substring test but never
 * actually fire the hook.
 */
function hasWorkingHook(entries: SettingsHookEntry[], marker: string): boolean {
  return entries.some((e) => e.marker === marker && entryCommands(e).some((c) => c.length > 0))
}

/**
 * Owner-ID fix hint, the same text update.sh prints when it refuses (#167).
 * Copy of plugin/scripts/config-probe.ts ownerFixHint: doctor stays self-contained;
 * doctor.test.ts pins the two to be identical.
 */
export function ownerFixHint(configPath: string, envFile: string): string {
  const placeholder = '<your Telegram user ID>'
  return `Добавьте "allowed_user_ids": [${placeholder}] в ${configPath} или задайте TELEGRAM_ALLOWED_USER_IDS=${placeholder} в ${envFile}; числовой ID пришлёт @userinfobot в Telegram. / `
    + `Add "allowed_user_ids": [${placeholder}] to ${configPath} or set TELEGRAM_ALLOWED_USER_IDS=${placeholder} in ${envFile}; @userinfobot in Telegram replies with your numeric ID. `
    + 'The ID is never written automatically / ID автоматически не записывается.'
}

/** An install.sh installation whose env file doctor inspects (install.json beside it names that env file). */
export interface InstalledLaunch {
  stateDir: string
  /** cwd of the channel (tmux -c): relative env paths resolve here. */
  workspace: string
  /** The wrapper's pinned TELEGRAM_CONFIG_FILE. */
  configFile: string
}

export function installedLaunch(envPath: string | undefined): InstalledLaunch | null {
  if (!envPath) return null
  const stateDir = dirname(resolve(envPath))
  const meta = parseJsonSafe(readFileSafe(join(stateDir, 'install.json')))
  if (!objectRecord(meta) || typeof meta.envFile !== 'string' || resolve(meta.envFile) !== resolve(envPath)) return null
  if (typeof meta.workspace !== 'string' || !isAbsolute(meta.workspace) || typeof meta.stateDir !== 'string' || !isAbsolute(meta.stateDir)) return null
  return { stateDir, workspace: meta.workspace, configFile: join(meta.stateDir, 'config.json') }
}

/** Verdict of plugin/scripts/config-probe.ts: the runtime's own loadConfig under the launcher env. */
export interface RuntimeConfigProbe {
  ok: boolean
  reason?: 'missing' | 'invalid' | 'unreadable' | 'token'
  configPath: string | null
  /** null = a probe older than the doctor. */
  displays: DisplayFacts | null
  webhookToken: boolean | null
}

/** The probe exists but gave no verdict (workspace gone, other account, missing deps): update.sh refuses in this state. */
export interface RuntimeConfigUnverified {
  unverified: string
}

/** null = this checkout has no probe (older code): callers keep the diagnostic resolution. */
function runConfigProbe(pluginDir: string, stateDir: string): RuntimeConfigProbe | RuntimeConfigUnverified | null {
  const probe = join(pluginDir, 'scripts', 'config-probe.ts')
  if (!existsSync(probe)) return null
  const child = spawnSync(process.execPath, [probe, '--state-dir', stateDir, '--json', '--displays'], { encoding: 'utf8', timeout: 90_000, stdio: ['ignore', 'pipe', 'ignore'] })
  const parsed = parseJsonSafe(typeof child.stdout === 'string' ? child.stdout.trim().split('\n').pop() ?? null : null)
  if (!objectRecord(parsed) || typeof parsed.ok !== 'boolean') return { unverified: 'the check produced no result (plugin dependencies missing? run bun install in the plugin directory)' }
  const configPath = typeof parsed.configPath === 'string' ? parsed.configPath : null
  if (parsed.ok) return { ok: true, configPath, displays: displayFacts(parsed.displays), webhookToken: typeof parsed.webhookToken === 'boolean' ? parsed.webhookToken : null }
  const reason = parsed.reason
  if (reason !== 'missing' && reason !== 'invalid' && reason !== 'unreadable' && reason !== 'token') {
    return { unverified: typeof parsed.detail === 'string' && parsed.detail ? parsed.detail : 'the check could not run' }
  }
  return { ok: false, reason, configPath, displays: null, webhookToken: null }
}

/** The runtime's own answer (config-probe.ts): who gets the displays, what policy.yaml says about that chat. */
export interface DisplayFacts {
  recipient: { chat: string } | { chat: null, reason: 'ambiguous-owner' | 'owner-chat-not-allowed' }
  /** null = multichat is off; error = the runtime cannot load the file. */
  policy: { path: string, error: boolean, listed: boolean, mirror: boolean, live: boolean } | null
}

function displayFacts(value: unknown): DisplayFacts | null {
  if (!objectRecord(value) || !objectRecord(value.recipient)) return null
  const { chat, reason } = value.recipient
  if (typeof chat !== 'string' && reason !== 'ambiguous-owner' && reason !== 'owner-chat-not-allowed') return null
  const p = value.policy
  if (p !== null && (!objectRecord(p) || typeof p.path !== 'string')) return null
  return {
    recipient: typeof chat === 'string' ? { chat } : { chat: null, reason: reason === 'ambiguous-owner' ? reason : 'owner-chat-not-allowed' },
    policy: p === null ? null : { path: String(p.path), error: p.error === true, listed: p.listed === true, mirror: p.mirror === true, live: p.live === true },
  }
}

/** The same answer for a setup without install.json: the resolved config goes to the runtime's code. */
function displayFactsOf(pluginDir: string, config: Record<string, unknown>, workspaceEnv: string | null, launchDir: string): DisplayFacts | null {
  const probe = join(pluginDir, 'scripts', 'config-probe.ts')
  if (!existsSync(probe)) return null
  const env = { HOME: process.env.HOME ?? '', PATH: process.env.PATH ?? '', ...(workspaceEnv ? { CLAUDE_WORKSPACE_DIR: workspaceEnv } : {}) }
  const child = spawnSync(process.execPath, [probe, '--displays-of', launchDir], { encoding: 'utf8', timeout: 90_000, input: JSON.stringify(config), env, stdio: ['pipe', 'pipe', 'ignore'] })
  return child.status === 0 ? displayFacts(parseJsonSafe(child.stdout)) : null
}

/** Diagnostic subset of loadConfig: env > file > runtime defaults; never imports the server. */
export interface DoctorConfigResolution {
  stateDir: string
  configPath: string
  config: Record<string, unknown> | null
  /** config.json as written: tells an absent key from an explicit false. */
  file?: Record<string, unknown>
  check: Check
}

function objectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Parse only literal shell assignments; never source or evaluate the file. */
function literalShellEnv(text: string): Map<string, string> | null {
  const values = new Map<string, string>()
  for (const line of text.split('\n')) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/)
    if (!match || values.has(match[1]!)) return null
    const raw = match[2]!.trim()
    const quoted = raw.match(/^'([^']*)'(?:\s+#.*)?$/) ?? raw.match(/^"([^"\\$`]*)"(?:\s+#.*)?$/)
    const bare = raw.replace(/\s+#.*$/, '')
    if (quoted) values.set(match[1]!, quoted[1]!)
    else if (/^[A-Za-z0-9_./:@,+%=-]*$/.test(bare)) values.set(match[1]!, bare)
    else return null
  }
  return values
}

export function resolveDoctorConfig(
  envText: string | null,
  home: string = homedir(),
  read: (path: string) => string = (path) => readFileSync(path, 'utf8'),
  runtimeDir: string = process.cwd(),
  envLoader: 'unknown' | 'shell' = 'unknown',
  /** The installed wrapper exports TELEGRAM_CONFIG_FILE=<state>/config.json after sourcing the env file. */
  pinnedConfigFile?: string,
): DoctorConfigResolution {
  const shellValues = envLoader === 'shell' && envText !== null ? literalShellEnv(envText) : null
  const value = (key: string): string | undefined => envText === null ? undefined
    : envLoader === 'shell' ? shellValues?.get(key) : envValue(envText, key, true) ?? undefined
  const stateDir = resolve(runtimeDir, value('TELEGRAM_STATE_DIR') ?? join(home, '.claude', 'channels', 'dashi-telegram-canary'))
  const configFile = pinnedConfigFile ?? value('TELEGRAM_CONFIG_FILE')
  const configPath = resolve(runtimeDir, configFile ?? join(stateDir, 'config.json'))
  const source = pinnedConfigFile !== undefined ? 'TELEGRAM_CONFIG_FILE pinned by the installed wrapper'
    : configFile !== undefined ? 'TELEGRAM_CONFIG_FILE' : value('TELEGRAM_STATE_DIR') !== undefined ? 'TELEGRAM_STATE_DIR/config.json' : 'default state directory'
  const incomplete = (reason = 'env/config unavailable or invalid'): DoctorConfigResolution => ({ stateDir, configPath, config: null, check: {
    id: 'config-source', title: 'Effective runtime configuration', status: 'warn',
    detail: `${source}: ${configPath}; incomplete coverage — ${reason}`,
    fix: 'pass --env for this service and make its selected config readable valid JSON; do not treat dependent checks as verified',
  } })
  if (envText === null) return incomplete()
  if (envLoader === 'shell' && shellValues === null) return incomplete('shell env contains nonliteral syntax or duplicate assignments; only literal assignments are supported')
  // Shell/systemd takes the last assignment; server.ts's .env loader takes the
  // first. Without launch provenance, duplicate keys cannot be resolved safely.
  const seen = new Set<string>()
  for (const line of envLoader === 'shell' ? [] : envText.split('\n')) {
    const key = line.match(/^\s*(?:export\s+)?(TELEGRAM_[A-Z0-9_]+)=/)?.[1]
    if (key === undefined) continue
    // server.ts loads raw KEY=value; shell normalization can change its meaning.
    const runtime = line.match(/^(\w+)=(.*)$/)
    if (runtime?.[1] !== key || runtime[2] !== envValue(line, key, true)) {
      return incomplete('env syntax differs between service and runtime .env loaders; verify the effective service environment')
    }
    if (seen.has(key)) return incomplete('duplicate env assignments; verify the effective service environment')
    seen.add(key)
  }
  let file: Record<string, unknown> = {}
  let fileSource = 'file'
  try {
    const parsed: unknown = JSON.parse(read(configPath))
    if (!objectRecord(parsed)) return incomplete()
    file = parsed
  } catch (error: unknown) {
    if (objectRecord(error) && error['code'] === 'ENOENT') fileSource = 'file absent; schema defaults'
    else return incomplete()
  }
  // Only fields consumed by doctor checks are projected. This is not full Zod validation.
  const config: Record<string, unknown> = {
    allowed_user_ids: [], ...file,
  }
  const defaults: Record<string, Record<string, unknown>> = {
    status: { enabled: false }, progress: { enabled: false },
    tmux_mirror: { enabled: false }, task_mirror: { enabled: true }, hud: { enabled: true },
    permission_gate: { enabled: false }, ask_user_question: { enabled: false },
    webhook: { enabled: false, host: '127.0.0.1', port: 0 }, multichat: { enabled: false },
  }
  for (const [key, fallback] of Object.entries(defaults)) {
    if (file[key] !== undefined && !objectRecord(file[key])) return incomplete()
    const block = { ...fallback, ...(objectRecord(file[key]) ? file[key] : {}) }
    config[key] = block
  }
  const overrides: string[] = []
  const assign = (key: string, field: string, block?: string, parse: (v: string) => unknown = (v) => v): void => {
    const raw = value(key)
    if (raw === undefined) return
    const target = block === undefined ? config : config[block]
    if (!objectRecord(target)) throw new Error('invalid block')
    target[field] = parse(raw)
    overrides.push(key)
  }
  const integer = (raw: string): number => {
    const n = Number(raw)
    if (!Number.isInteger(n)) throw new Error('invalid number')
    return n
  }
  const users = (raw: string): number[] => raw.split(',').map((v) => v.trim()).filter(Boolean).map((v) => {
    const n = integer(v)
    if (n <= 0) throw new Error('invalid user id')
    return n
  })
  const chats = (raw: string): Array<number | string> => raw.split(',').map((v) => v.trim()).filter(Boolean).map((v) => {
    if (v.startsWith('@')) return v
    const n = integer(v)
    if (n === 0) throw new Error('invalid chat id')
    return n
  })
  const enabled = (v: string): boolean => /^(1|true|yes|on)$/i.test(v)
  try {
    assign('TELEGRAM_ALLOWED_USER_IDS', 'allowed_user_ids', undefined, users)
    assign('TELEGRAM_ALLOWED_CHAT_IDS', 'allowed_chat_ids', undefined, chats)
    if (config.allowed_chat_ids === undefined) config.allowed_chat_ids = config.allowed_user_ids
    assign('TELEGRAM_WORKSPACE_ROOT', 'workspace_root')
    assign('TELEGRAM_WEBHOOK_HOST', 'host', 'webhook')
    assign('TELEGRAM_WEBHOOK_PORT', 'port', 'webhook', integer)
    assign('TELEGRAM_ASK_USER_QUESTION_ENABLED', 'enabled', 'ask_user_question', enabled)
    assign('TELEGRAM_MULTICHAT_ENABLED', 'enabled', 'multichat', enabled)
    for (const field of ['POLICY_PATH', 'STATE_DIR', 'WORKSPACE_DIR']) {
      assign(`TELEGRAM_MULTICHAT_${field}`, field.toLowerCase(), 'multichat')
    }
    for (const key of Object.keys(defaults)) {
      const block = config[key]
      if (!objectRecord(block) || typeof block.enabled !== 'boolean') return incomplete()
    }
    if (!Array.isArray(config.allowed_user_ids) || !config.allowed_user_ids.every((v: unknown) => typeof v === 'number' && Number.isInteger(v) && v > 0)) return incomplete()
    if (!Array.isArray(config.allowed_chat_ids) || !config.allowed_chat_ids.every((v: unknown) => typeof v === 'string' || typeof v === 'number')) return incomplete()
    const webhook = config.webhook
    if (!objectRecord(webhook) || typeof webhook.host !== 'string' || typeof webhook.port !== 'number' || !Number.isInteger(webhook.port) || webhook.port < 0) return incomplete()
  } catch { return incomplete() }
  return { stateDir, configPath, config, file, check: {
    id: 'config-source', title: 'Effective runtime configuration', status: 'pass',
    detail: `${source}: ${configPath} (${fileSource}); defaults + env overrides: ${overrides.join(', ') || 'none'}. Coverage: doctor fields only; full runtime schema and live process env not validated.`,
  } }
}

/**
 * Map the channel state config to the hook profile in force.
 * Labels describe progress surfaces, not hook exemptions. Current lifecycle
 * and task hooks are required in every profile (HUD/task mirror default on).
 */
export function selectHookProfile(stateConfig: unknown): HookProfile {
  if (stateConfig === null || typeof stateConfig !== 'object') return 'unknown'
  const cfg = stateConfig as Record<string, { enabled?: boolean } | undefined>
  if (cfg['status']?.enabled === true || cfg['progress']?.enabled === true) return 'hook-feeders'
  if (cfg['tmux_mirror']?.enabled === true) return 'mirror'
  return 'none'
}

/**
 * Verify the channel hook events required by the active profile are registered
 * with a runnable command, and that no secret ever leaked into settings.json
 * (the patcher refuses to write the webhook token; anything secret-shaped here
 * is about to be committed).
 */
export function checkSettingsHooks(settings: unknown, profile: HookProfile = 'unknown'): Check[] {
  const out: Check[] = []
  const raw = JSON.stringify(settings ?? {})
  // Shape-based leak detection: if SECRET-class redaction changes the
  // serialized settings, something secret-shaped is present (a token value, a
  // bearer literal, a known secret-key assignment) regardless of the key name.
  // Strict variant on purpose: full redact() also masks IPs, and the loopback
  // webhook URL that install-hooks writes would false-positive every setup.
  const leaked = /TELEGRAM_WEBHOOK_TOKEN/.test(raw) || redactSecretsStrict(raw) !== raw
  out.push(
    leaked
      ? {
          id: 'settings-no-token',
          title: 'No secret leaked into settings.json',
          status: 'fail',
          detail: 'a secret-shaped value is present in settings.json',
          fix: 'remove it — tokens belong in runtime env only, never in settings.json (it gets committed)',
        }
      : {
          id: 'settings-no-token',
          title: 'No secret leaked into settings.json',
          status: 'pass',
          detail: 'no secret leaked into settings',
        },
  )

  const hooks = (settings as SettingsShape)?.hooks ?? {}
  const stopEntries = Array.isArray(hooks['Stop']) ? hooks['Stop'] : []
  // Match the current installer for every profile: HUD and tasks also consume hooks.
  for (const ev of REQUIRED_HOOK_EVENTS) {
    const entries = Array.isArray(hooks[ev]) ? hooks[ev] : []
    const registered = hasWorkingHook(entries, HOOK_MARKER)
    const working = registered && (ev !== 'PostToolUse' || entries.some((e) =>
      e.marker === HOOK_MARKER && e.matcher === TASK_MATCHER && entryCommands(e).some((c) => c.length > 0)))
    const fallbackOnly = ev === 'Stop' && !registered && hasWorkingHook(entries, FALLBACK_MARKER)
    out.push(working
      ? { id: `hook-${ev}`, title: `Hook registered: ${ev}`, status: 'pass', detail: `marker ${HOOK_MARKER}, command registered${ev === 'PostToolUse' ? `; matcher ${TASK_MATCHER}` : ''}` }
      : {
          id: `hook-${ev}`, title: `Hook registered: ${ev}`, status: 'warn',
          detail: fallbackOnly ? 'only fallback Stop registered; primary delivery hook has no runnable command'
            : registered ? `${ev} must use task matcher ${TASK_MATCHER}`
            : `${ev}: no runnable command registered for ${HOOK_MARKER}${profile === 'unknown' ? ' (profile unknown; config coverage incomplete)' : ''}`,
          fix: 'ask the operator to run plugin/scripts/install-hooks.sh with this session settings and webhook URL; lifecycle/task hooks are needed for the pinned HUD and tasks too',
        })
  }
  const reminderEntries = Array.isArray(hooks['UserPromptSubmit']) ? hooks['UserPromptSubmit'] : []
  const reminder = reminderEntries.some((e) => e.marker === REMINDER_MARKER && entryCommands(e).some((c) => c.includes('channel-reminder.ts')))
  out.push(reminder
    ? { id: 'channel-reminder-hook', title: 'Channel reminder', status: 'pass', detail: 'channel-reminder.ts command registered on UserPromptSubmit' }
    : { id: 'channel-reminder-hook', title: 'Channel reminder', status: 'warn', detail: 'channel reminder missing or wrong helper; agent may forget to reply in Telegram', fix: 'ask the operator to reinstall hooks without --no-reminder for this session' })

  // DM fallback-reply (PR #47) — optional but recommended: guarantees the chief
  // gets an answer even when the agent forgets to call the reply tool.
  out.push(
    hasWorkingHook(stopEntries, FALLBACK_MARKER)
      ? { id: 'fallback-reply-hook', title: 'DM fallback-reply Stop-hook (PR #47)', status: 'pass', detail: 'silent-turn fallback is registered' }
      : {
          id: 'fallback-reply-hook',
          title: 'DM fallback-reply Stop-hook (PR #47)',
          status: 'warn',
          detail: 'no fallback-reply Stop-hook — a forgotten reply will be silently lost in DMs',
          fix: 'optional: add the Stop hook exactly as shown in plugin/README.md, section «DM fallback reply»; install.sh does not register it',
        },
  )
  return out
}

/** Configuration readiness only; command state and Telegram delivery require an operator smoke. */
export function checkMirror(config: unknown, settings: unknown): Check[] {
  const cfg = objectRecord(config) ? config : null
  const hooks = checkSettingsHooks(settings).filter((c) => c.id.startsWith('hook-') || c.id === 'channel-reminder-hook')
  const installed = settings != null && hooks.every((c) => c.status === 'pass')
  const out: Check[] = [{
    id: 'mirror-hooks', title: 'Mirror hooks installed', status: installed ? 'pass' : 'warn',
    detail: `hooks installed: ${installed ? 'yes' : settings == null ? 'unknown' : 'no'} (lifecycle, task matcher and channel reminder; helper execution unverified)`,
    ...(!installed ? { fix: 'ask the operator to install the current hooks for this session; see hook checks above' } : {}),
  }]
  const active = (key: string, fallback: boolean): string => {
    if (cfg === null) return 'UNKNOWN'
    const block = cfg[key]
    return String(objectRecord(block) && typeof block.enabled === 'boolean' ? block.enabled : fallback)
  }
  out.push({
    id: 'mirror-view', title: 'What you will see in Telegram', status: 'skip',
    detail: `When configured and working: one rolling terminal message shows recent work/progress; the pinned HUD shows context and current tasks. hud.enabled=${active('hud', true)}; task_mirror.enabled=${active('task_mirror', true)}. The live progress message shows the steps of the current turn. Configuration does not prove display; delivery unverified — ask the operator to send a real DM and inspect the rolling message and pin.`,
  })
  return out
}

export const LIVE_PROGRESS_MARKER = 'dashi-live-progress-hook'
/** Events that carry the steps of the live message (install-hooks.sh --live-progress). */
export const LIVE_PROGRESS_EVENTS = ['PreToolUse', 'PostToolUse', 'PreCompact'] as const

export interface DisplayInput {
  /** Effective config with tmux_mirror / live_progress as written in the file (absent stays absent). */
  config: Record<string, unknown> | null
  settings: unknown
  /** TELEGRAM_WEBHOOK_TOKEN is present in the launcher env; null = env unknown. */
  webhookToken: boolean | null
  /** TELEGRAM_LIVE_PROGRESS=0 in the launcher env. */
  liveKillSwitch: boolean
  /** The owner sent /live off (state file). */
  liveSwitchedOff: boolean
  /** The runtime's own recipient and policy verdict; null = it could not be asked. */
  facts: DisplayFacts | null
  configPath: string
  /** The pane the mirror reads; null = could not be inspected. */
  pane: { state: 'ok' | 'missing' | 'not-started' | 'several', target: string } | null
  /** One command that repairs absent keys, hooks and the token; null = installation unknown. */
  fixCommand: string | null
}

/**
 * Terminal mirror and live progress message: on in the config, fed by the
 * hooks, able to read the pane, sent to the owner's private chat and not
 * blocked by the multichat policy. Who the owner is and what the policy allows
 * comes from the runtime's own code (facts). An explicit off is INFO.
 */
export function checkDisplays(input: DisplayInput): Check[] {
  const MIRROR = 'Terminal mirror'
  const LIVE = 'Live progress message'
  const { config, facts } = input
  if (config === null) {
    const detail = 'the config could not be read, so this was not checked; see config-source'
    return [{ id: 'mirror-terminal', title: MIRROR, status: 'skip', detail }, { id: 'live-progress', title: LIVE, status: 'skip', detail }]
  }
  const RESTART = 'then restart the channel'
  const block = (key: string): Record<string, unknown> => { const v = config[key]; return objectRecord(v) ? v : {} }
  const mirror = block('tmux_mirror')
  const live = block('live_progress')
  const liveOn = live.enabled === true && !input.liveKillSwitch
  const chat = facts?.recipient.chat ?? null
  const autoFix = (manual: string): string => input.fixCommand ?? manual
  /** Without a verified owner nothing is sent, whatever the switches say. */
  const noRecipient = (id: string, title: string): Check | null => {
    if (facts === null) return { id, title, status: 'warn', detail: 'the plugin could not say who receives it, so the destination was not checked; see config-source and owner-id-configured', fix: 'run ./update.sh (or bun install in the plugin directory), then repeat' }
    if (facts.recipient.chat !== null) return null
    if (facts.recipient.reason === 'ambiguous-owner') return { id, title, status: 'warn', detail: 'nothing is sent: several people may use this bot and the config does not say whose terminal it is', fix: `add the line "owner_chat_ids": [<your Telegram user ID>] to ${input.configPath}, ${RESTART}` }
    return { id, title, status: 'fail', detail: 'nothing is sent: the private chat of the owner is not in allowed_chat_ids; a group or another person never gets it', fix: `add your own numeric Telegram ID to "allowed_chat_ids" in ${input.configPath} (or to TELEGRAM_ALLOWED_CHAT_IDS in channel.env when it is set there), ${RESTART}` }
  }
  const blocked = (id: string, title: string, flag: 'tmux_mirror' | 'live_progress'): Check | null => {
    const policy = facts?.policy ?? null
    if (policy === null) return null
    if (policy.error) return { id, title, status: 'warn', detail: `multichat is on, but the plugin cannot load ${policy.path} (missing, unreadable or with a mistake), so it works without multichat`, fix: `correct ${policy.path} (the plugin log names the mistake), or set multichat.enabled to false; ${RESTART}` }
    if (flag === 'tmux_mirror' ? policy.mirror : policy.live) return null
    return { id, title, status: 'fail', detail: `on in config.json, but silently blocked: ${policy.listed ? `chat ${chat} has no ${flag}: true` : `chat ${chat} is not listed`} in ${policy.path}`,
      fix: policy.listed ? `in ${policy.path}, under chats: → "${chat}":, add the line \`${flag}: true\` (or change it there), ${RESTART}` : `add chat ${chat} with \`${flag}: true\` under chats: in ${policy.path} (example: docs/GUIDE.md), ${RESTART}` }
  }

  const out: Check[] = []
  const M = { id: 'mirror-terminal', title: MIRROR }
  if (mirror.enabled === false) out.push({ ...M, status: 'info', detail: 'switched off in config.json (tmux_mirror.enabled is false); kept as you set it' })
  else if (mirror.enabled !== true) out.push(chat === null && noRecipient(M.id, MIRROR) || { ...M, status: 'warn', detail: 'off: tmux_mirror.enabled is not set in config.json', fix: autoFix(`set tmux_mirror.enabled to true in config.json, ${RESTART}`) })
  else {
    const unsent = noRecipient(M.id, MIRROR)
    if (unsent !== null) out.push(unsent)
    else if (liveOn && live.with_mirror === false) out.push({ ...M, status: 'info', detail: 'waits while the live progress message is on (live_progress.with_mirror is false); kept as you set it' })
    else if (liveOn && live.with_mirror !== true) out.push({ ...M, status: 'warn', detail: 'on, but stopped by the live progress message: live_progress.with_mirror is not set in config.json', fix: autoFix(`set live_progress.with_mirror to true in config.json, ${RESTART}`) })
    else out.push(blocked(M.id, MIRROR, 'tmux_mirror')
      ?? { ...M, status: 'pass', detail: `on, goes to the owner's private chat ${chat}. In Telegram: /mirror status, /mirror off, /mirror on` })
    const P = { id: 'mirror-pane', title: 'Terminal the mirror reads' }
    if (input.pane === null) out.push({ ...P, status: 'skip', detail: 'not checked: the tmux session is unknown or tmux is not available to the doctor' })
    else if (input.pane.state === 'missing') out.push({ ...P, status: 'fail', detail: `tmux has no pane "${input.pane.target}", so the mirror stays empty`, fix: `remove tmux_mirror.pane_target and tmux_mirror.socket_name from config.json (and JARVIS_PANE_TARGET from channel.env): the pane is then found automatically; ${RESTART}` })
    else if (input.pane.state === 'several') out.push({ ...P, status: 'warn', detail: `the session ${input.pane.target} has several panes: the mirror reads only the pane the plugin itself runs in, and when it cannot tell which one that is, nothing is sent`, fix: `keep one pane in this session, or name the right one in tmux_mirror.pane_target in config.json (find it with: tmux list-panes -s -t '${exactSession(input.pane.target)}' -F '#{pane_id} #{pane_current_command}'), ${RESTART}` })
    else if (input.pane.state === 'not-started') out.push({ ...P, status: 'info', detail: 'the session is not running; the pane is found when it starts' })
    else out.push({ ...P, status: 'pass', detail: `found (${input.pane.target})` })
  }

  const L = { id: 'live-progress', title: LIVE }
  if (input.liveKillSwitch) return [...out, { ...L, status: 'info', detail: 'switched off by TELEGRAM_LIVE_PROGRESS in channel.env; kept as you set it' }]
  if (live.enabled === false) return [...out, { ...L, status: 'info', detail: 'switched off in config.json (live_progress.enabled is false); kept as you set it' }]
  if (live.enabled !== true) return [...out, chat === null && noRecipient(L.id, LIVE) || { ...L, status: 'warn', detail: 'off: live_progress.enabled is not set in config.json', fix: autoFix(`set live_progress.enabled and live_progress.with_mirror to true in config.json, run plugin/scripts/install-hooks.sh again, ${RESTART}`) }]
  if (input.liveSwitchedOff) return [...out, { ...L, status: 'info', detail: 'switched off in Telegram with /live off; send /live on to bring it back' }]
  const unsent = noRecipient(L.id, LIVE)
  if (unsent !== null && facts !== null) return [...out, unsent]
  out.push(unsent ?? blocked(L.id, LIVE, 'live_progress') ?? { ...L, status: 'pass', detail: `on, goes to the owner's private chat ${chat}. In Telegram: /live off, /live on` })

  const hooks = (input.settings as SettingsShape | null)?.hooks ?? {}
  const webhook = block('webhook')
  const commands = LIVE_PROGRESS_EVENTS.map((event) => {
    const entries = hooks[event]
    return { event, commands: (Array.isArray(entries) ? entries : []).filter((e) => e.marker === LIVE_PROGRESS_MARKER).flatMap(entryCommands).filter((c) => c !== '') }
  })
  const missing = commands.filter((c) => c.commands.length === 0).map((c) => c.event)
  const all = commands.flatMap((c) => c.commands)
  const wrongChat = all.map((c) => extractEnvAssignment(c, 'TELEGRAM_HOOK_CHAT_ID')).find((id) => id !== null && chat !== null && id !== chat)
  // 0 / absent = the plugin's default port.
  const port = String(typeof webhook.port === 'number' && webhook.port > 0 ? webhook.port : 8089)
  const wrongPort = all.map((c) => /:(\d+)\//.exec(extractEnvAssignment(c, 'TELEGRAM_WEBHOOK_URL') ?? '')?.[1]).find((p) => p !== undefined && p !== port)
  const problem = missing.length > 0 ? `not registered for ${missing.join(', ')}, so the message stays empty`
    : wrongChat !== undefined ? `they report to chat ${wrongChat}, but the message is in chat ${chat}`
      : wrongPort !== undefined ? `they report to port ${wrongPort}, but the plugin listens on ${port}` : null
  const H = { id: 'live-progress-hooks', title: 'Live progress hooks' }
  out.push(problem === null ? { ...H, status: 'pass', detail: `registered: ${LIVE_PROGRESS_EVENTS.join(', ')}` }
    : { ...H, status: 'fail', detail: problem, fix: autoFix(`run plugin/scripts/install-hooks.sh --live-progress for this session settings with --chat-id ${chat ?? '<your Telegram user ID>'}, ${RESTART}`) })

  const W = { id: 'live-progress-webhook', title: 'Local address that receives the steps' }
  if (webhook.enabled !== true) out.push({ ...W, status: 'fail', detail: 'webhook.enabled is not true in config.json, so nobody receives the steps', fix: `set webhook.enabled to true in config.json, ${RESTART}` })
  else if (input.webhookToken === null) out.push({ ...W, status: 'skip', detail: 'channel.env was not read, so its local password was not checked' })
  else if (!input.webhookToken) out.push({ ...W, status: 'fail', detail: 'TELEGRAM_WEBHOOK_TOKEN is missing in channel.env, so every step is refused', fix: autoFix(`add a line TELEGRAM_WEBHOOK_TOKEN=<random string, for example from openssl rand -hex 32> to channel.env, ${RESTART}`) })
  else out.push({ ...W, status: 'pass', detail: 'on, its local password is set (not shown)' })
  return out
}

interface SettingsPermShape {
  permissions?: { defaultMode?: string }
  hooks?: Record<string, SettingsHookEntry[]>
}

/**
 * The gate is opt-in. bypassPermissions without a gate is the supported
 * autonomous profile. A configured gate must have a hook, and a registered
 * hook must have its server enabled; otherwise the optional feature is broken.
 */
export function checkPermissionGate(
  settings: unknown,
  fileExists: (p: string) => boolean = existsSync,
  /** True when the supervising unit/wrapper launch carries a permission-bypass flag. */
  unitBypass: boolean | null = null,
  /** permission_gate.enabled from the state config; null = state config unreadable. */
  gateEnabled: boolean | null = null,
  /** ask_user_question.enabled from the state config; null = state config unreadable. */
  askEnabled: boolean | null = null,
): Check[] {
  const s = (settings as SettingsPermShape) ?? {}
  const bypassActive = unitBypass === true || s.permissions?.defaultMode === 'bypassPermissions'
  const pre = Array.isArray(s.hooks?.PreToolUse) ? s.hooks!.PreToolUse! : []
  const gate = pre.find((e) => e.marker === GATE_MARKER)
  if (!gate) {
    if (gateEnabled === true) {
      return [{
        id: 'permission-gate',
        title: 'Permission gate (interactive Allow/Deny)',
        status: 'fail',
        detail: 'permission_gate.enabled=true in the effective config but no gate PreToolUse hook is registered — the configured gate never fires',
        fix: 'run plugin/scripts/install-hooks.sh --permission-gate to register the gate hook',
      }]
    }
    return [{
      id: 'permission-gate',
      title: 'Permission gate (interactive Allow/Deny)',
      status: bypassActive ? 'pass' : 'skip',
      detail: bypassActive ? 'autonomous profile: confirmations off by design' : 'no permission-gate PreToolUse hook — optional gate is off',
    }]
  }
  const out: Check[] = []
  const cmds = entryCommands(gate)
  const runnable = cmds.some((c) => c.length > 0)
  const pointsAtHelper = cmds.some((c) => c.includes('permission-gate-hook.ts'))
  out.push(
    runnable && pointsAtHelper
      ? { id: 'permission-gate', title: 'Permission gate (interactive Allow/Deny)', status: 'pass', detail: `${GATE_MARKER} registered on PreToolUse` }
      : {
          id: 'permission-gate',
          title: 'Permission gate (interactive Allow/Deny)',
          status: 'warn',
          detail: runnable ? `${GATE_MARKER} entry does not point at permission-gate-hook.ts` : `${GATE_MARKER} entry has no runnable command`,
          fix: 'run plugin/scripts/install-hooks.sh --permission-gate to (re)register the gate hook',
        },
  )
  // Config↔hook match: the gate hook only works when permission_gate.enabled is
  // true in the state config. With the hook registered but the flag off, the
  // /hooks/permission/request route is feature-gated to 503 — the gate helper
  // then fails CLOSED to DENY on every command, silently wedging the session.
  if (gateEnabled === false) {
    out.push({
      id: 'permission-gate-config-match',
      title: 'Permission gate: hook matches permission_gate.enabled',
      status: 'fail',
      detail: 'gate hook registered but permission_gate.enabled is not true → /hooks/permission/request answers 503, every confirm fails closed to DENY',
      fix: 'set permission_gate.enabled=true in <TELEGRAM_STATE_DIR>/config.json so the route is live',
    })
  } else if (gateEnabled === true) {
    out.push({ id: 'permission-gate-config-match', title: 'Permission gate: hook matches permission_gate.enabled', status: 'pass', detail: 'permission_gate.enabled=true and the gate hook is registered' })
  } else {
    out.push({ id: 'permission-gate-config-match', title: 'Permission gate: hook matches permission_gate.enabled', status: 'warn', detail: 'gate hook registered but state config unreadable — cannot confirm permission_gate.enabled', fix: 'pass --env so the doctor can read the state config and verify the flag' })
  }

  // Bearer-token leak in the gate command (the patcher refuses to write it).
  if (cmds.some((c) => c.includes('TELEGRAM_WEBHOOK_TOKEN'))) {
    out.push({
      id: 'permission-gate-token',
      title: 'Permission gate: no bearer token in the hook command',
      status: 'fail',
      detail: 'TELEGRAM_WEBHOOK_TOKEN is hard-coded in the gate hook command',
      fix: 'remove it — the gate hook reads the token from the agent runtime env, never from settings.json',
    })
  }
  // bypassPermissions advisory — the gate is the SOLE permission authority only
  // when the session runs --permission-mode bypassPermissions. We can read an
  // explicit settings.permissions.defaultMode but the flag is usually on the
  // CLI/systemd ExecStart, so a non-match is unverified, not a hard fail.
  const mode = s.permissions?.defaultMode
  if (bypassActive) {
    out.push({ id: 'permission-gate-mode', title: 'Permission gate: session in bypassPermissions', status: 'pass', detail: mode === 'bypassPermissions' ? 'permissions.defaultMode=bypassPermissions' : '--permission-mode bypassPermissions on the supervisor launch' })
  } else {
    out.push({
      id: 'permission-gate-mode',
      title: 'Permission gate: session in bypassPermissions',
      status: 'warn',
      detail: mode ? `permissions.defaultMode=${mode} (not bypassPermissions)` : 'permissions.defaultMode unset in settings — verify the session runs with --permission-mode bypassPermissions',
      fix: 'the gate only suppresses native prompts under bypassPermissions; otherwise interactive prompts still wedge the headless session',
    })
  }

  // AskUserQuestion relay must ride along with the gate: under
  // bypassPermissions a bare AskUserQuestion renders in a pane nobody watches,
  // so without the relay the session silently hangs on the first question.
  const ask = pre.find((e) => e.marker === ASK_MARKER)
  const askWorking = ask !== undefined && entryCommands(ask).some((c) => c.includes('ask-user-question-hook.ts'))
  out.push(
    askWorking
      ? { id: 'permission-gate-ask-hook', title: 'AskUserQuestion relay next to the gate', status: 'pass', detail: `${ASK_MARKER} registered on PreToolUse` }
      : {
          id: 'permission-gate-ask-hook',
          title: 'AskUserQuestion relay next to the gate',
          status: 'warn',
          detail: 'gate is on but no ask-user-question relay — a question in the pane wedges the session',
          fix: 'register the ask-user-question PreToolUse hook alongside the gate',
        },
  )

  // Ask-relay config↔hook match. Two failure shapes:
  //   - relay hook registered but ask_user_question.enabled=false → the relay
  //     route is feature-gated off, so the hook posts into a dead endpoint;
  //   - ask enabled AND this is a bypass session but NO relay hook → the first
  //     AskUserQuestion renders in the unwatched pane and hangs the session.
  // askEnabled===null (state unreadable) → no opinion; the warn above already
  // flags a missing relay.
  if (askEnabled === false && askWorking) {
    out.push({
      id: 'permission-gate-ask-config-match',
      title: 'AskUserQuestion relay: hook matches ask_user_question.enabled',
      status: 'fail',
      detail: 'ask relay hook registered but ask_user_question.enabled is not true → the relay route is off and questions never reach Telegram',
      fix: 'set ask_user_question.enabled=true in <TELEGRAM_STATE_DIR>/config.json',
    })
  } else if (askEnabled === true && bypassActive && !askWorking) {
    out.push({
      id: 'permission-gate-ask-config-match',
      title: 'AskUserQuestion relay: hook matches ask_user_question.enabled',
      status: 'fail',
      detail: 'ask_user_question.enabled=true under bypassPermissions but no ask relay hook is registered → the first question wedges the unwatched pane',
      fix: 'register the ask-user-question PreToolUse hook alongside the gate',
    })
  } else if (askEnabled === true && askWorking) {
    out.push({ id: 'permission-gate-ask-config-match', title: 'AskUserQuestion relay: hook matches ask_user_question.enabled', status: 'pass', detail: 'ask_user_question.enabled=true and the relay hook is registered' })
  }

  // The policy file the gate command points at must exist. A missing file is
  // not fatal at runtime (the hook falls back to confirm-everything) but it
  // means the operator's policy — including confirm_overrides — is silently
  // not in force.
  const policyPath = extractEnvAssignment(cmds.join('\n'), 'TELEGRAM_PERMISSION_POLICY_PATH')
  if (policyPath) {
    out.push(
      fileExists(policyPath)
        ? { id: 'gate-policy-path', title: 'Permission gate: policy file exists', status: 'pass', detail: `policy at ${policyPath}` }
        : {
            id: 'gate-policy-path',
            title: 'Permission gate: policy file exists',
            status: 'warn',
            detail: `gate command points at ${policyPath} but the file does not exist — fallback confirm-everything policy is in force`,
            fix: 'create the policy file or fix TELEGRAM_PERMISSION_POLICY_PATH in the gate hook command',
          },
    )
  }
  return out
}

/** Result of a safe HTTP liveness probe — the status code only, never a body. */
export interface ProbeCode {
  code: number
}

/**
 * SAFE liveness probe for the permission webhook (gap 5, 2026-06-10).
 *
 * The gate is the sole confirm path under bypassPermissions, so a dead webhook
 * means every confirm silently fails closed. We MUST verify the endpoint is up
 * WITHOUT ever exercising the real permission route — POSTing
 * /hooks/permission/request would card the owner. Two layers:
 *   (a) the parsed listener table — gate required but nothing on the port = FAIL;
 *   (b) GET /health (unauthenticated, 200, no side effects) via an injected
 *       probe so the check is pure-unit-testable.
 *
 * Criteria: gate not required → skip; port/listeners unknown → skip; required +
 * no listener → fail; required + /health 200 → pass; required + listening but
 * non-200 → warn; required + listening but probe error/missing → warn.
 */
export function checkPermissionEndpoint(
  gateRequired: boolean,
  port: string | null,
  listeners: Listener[] | null,
  httpProbe: ((url: string) => ProbeCode | null) | null,
): Check {
  const id = 'permission-endpoint'
  const title = 'Permission webhook reachable (safe /health probe)'
  if (!gateRequired) return { id, title, status: 'skip', detail: 'gate not required (not a bypass session / gate off) — endpoint probe skipped' }
  if (!port) return { id, title, status: 'skip', detail: 'webhook port unknown (no env) — pass --env or run with autodetect' }
  if (listeners === null) return { id, title, status: 'skip', detail: 'no listener probe available (ss/lsof missing)' }

  const listening = listeners.some((l) => l.port === port)
  if (!listening) {
    return {
      id,
      title,
      status: 'fail',
      detail: `gate is required but nothing listens on webhook port ${port} — confirms cannot be delivered and every gated command fails closed`,
      fix: 'start the channel service so the permission webhook is up, then re-run',
    }
  }
  if (httpProbe === null) {
    return { id, title, status: 'warn', detail: `port ${port} is listening but no /health probe is available — endpoint health unverified`, fix: 'no action needed if the service is up; the socket bind alone is a good sign' }
  }
  // GET /health only — never the real permission route.
  const res = httpProbe(`http://127.0.0.1:${port}/health`)
  if (res === null) {
    return { id, title, status: 'warn', detail: `port ${port} is listening but GET /health did not respond — endpoint may be wedged`, fix: 'check the channel service logs' }
  }
  if (res.code === 200) {
    return { id, title, status: 'pass', detail: `GET http://127.0.0.1:${port}/health → 200` }
  }
  return { id, title, status: 'warn', detail: `port ${port} is listening but GET /health → ${res.code} (expected 200) — the webhook is up but unhealthy`, fix: 'check the channel service logs' }
}

/**
 * Extract a KEY='value' / KEY="value" / KEY=value assignment from a shell
 * command string (the install scripts prefix hook commands with env vars).
 */
export function extractEnvAssignment(command: string, key: string): string | null {
  const m = command.match(new RegExp(`${key}=('([^']*)'|"([^"]*)"|(\\S+))`))
  if (!m) return null
  return m[2] ?? m[3] ?? m[4] ?? null
}

interface McpShape {
  mcpServers?: Record<string, unknown>
}
interface SettingsLocalShape {
  enableAllProjectMcpServers?: boolean
  enabledMcpjsonServers?: string[]
}

/**
 * The landmine from 2026-06-02: with enableAllProjectMcpServers=false, every
 * server declared in .mcp.json must be listed explicitly in
 * enabledMcpjsonServers, or it is silently dropped on the NEXT restart — the
 * live session survives, so the breakage is latent and shows up hours later as
 * "the agent went silent".
 */
export function checkCommsConsistency(mcp: unknown, settingsLocal: unknown): Check {
  const servers = Object.keys((mcp as McpShape)?.mcpServers ?? {})
  const sl = (settingsLocal as SettingsLocalShape) ?? {}
  if (servers.length === 0) {
    return {
      id: 'comms-consistency',
      title: 'MCP comms servers enabled consistently',
      status: 'skip',
      detail: 'no .mcp.json servers declared',
    }
  }
  if (sl.enableAllProjectMcpServers === true) {
    return {
      id: 'comms-consistency',
      title: 'MCP comms servers enabled consistently',
      status: 'pass',
      detail: `enableAllProjectMcpServers=true covers all ${servers.length} server(s)`,
    }
  }
  if (sl.enabledMcpjsonServers !== undefined && !Array.isArray(sl.enabledMcpjsonServers)) {
    return {
      id: 'comms-consistency',
      title: 'MCP comms servers enabled consistently',
      status: 'fail',
      detail: 'enabledMcpjsonServers is not an array — settings.local.json is malformed',
      fix: 'make enabledMcpjsonServers a JSON array of server names',
    }
  }
  const enabled = new Set(Array.isArray(sl.enabledMcpjsonServers) ? sl.enabledMcpjsonServers : [])
  const missing = servers.filter((s) => !enabled.has(s))
  if (missing.length > 0) {
    return {
      id: 'comms-consistency',
      title: 'MCP comms servers enabled consistently',
      status: 'fail',
      detail: `dropped on next restart: ${missing.join(', ')}`,
      fix: 'add every .mcp.json server to enabledMcpjsonServers (or set enableAllProjectMcpServers=true) — a missing comms server goes silent after the next restart',
    }
  }
  return {
    id: 'comms-consistency',
    title: 'MCP comms servers enabled consistently',
    status: 'pass',
    detail: `all ${servers.length} server(s) explicitly enabled`,
  }
}

/**
 * Read a CSV env var value, tolerating `export ` prefixes, surrounding quotes,
 * and trailing `# comments` — all of which appear in real channel.env files and
 * would otherwise corrupt the parse (e.g. `=42 # me` → id "42 # me").
 */
export function parseEnvList(envText: string, key: string): string[] | null {
  const m = envText.match(new RegExp(`^(?:export\\s+)?${key}=(.*)$`, 'm'))
  if (!m) return null
  let v = (m[1] ?? '').trim()
  v = v.replace(/\s+#.*$/, '').trim() // strip inline comment
  v = v.replace(/^["']|["']$/g, '') // strip surrounding quotes
  return v
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

function allowlistCheck(id: string, title: string, key: string, ids: string[] | null, wanted?: string): Check {
  if (ids === null) {
    return { id, title, status: 'warn', detail: `${key} unavailable — effective membership unverified`, fix: `verify the effective allowlist and supply the intended numeric id` }
  }
  if (ids.length === 0) {
    return { id, title, status: wanted ? 'fail' : 'warn', detail: `${key} explicitly empty — no messages are allowed; defaults do not apply`, fix: `add the intended ${wanted ?? 'user/chat id'} to ${key}` }
  }
  if (!wanted) {
    return { id, title, status: 'pass', detail: `${key} set (${ids.length} id(s)); pass the id to verify membership` }
  }
  return ids.includes(wanted)
    ? { id, title, status: 'pass', detail: `${wanted} is in ${key}` }
    : { id, title, status: 'fail', detail: `${wanted} is NOT in ${key} — your messages are silently dropped`, fix: `add ${wanted} to ${key}` }
}

/**
 * The runtime gate requires BOTH user and chat membership (in a DM chat.id ==
 * user.id, but a drifted config can allow a user without the matching chat and
 * silently drop). So we verify both lists. Symptom of a miss: queue pending=0
 * but no reply and no error.
 */
export function checkAllowlist(envText: string, userId?: string, chatId?: string): Check[] {
  const out: Check[] = [
    allowlistCheck('allowlist-user', 'Telegram user allowlist', 'TELEGRAM_ALLOWED_USER_IDS', parseEnvList(envText, 'TELEGRAM_ALLOWED_USER_IDS'), userId),
  ]
  const chats = parseEnvList(envText, 'TELEGRAM_ALLOWED_CHAT_IDS')
  const effectiveChatId = chatId ?? userId
  if (chats !== null || effectiveChatId) {
    out.push(allowlistCheck('allowlist-chat', 'Telegram chat allowlist', 'TELEGRAM_ALLOWED_CHAT_IDS', chats, effectiveChatId))
  }
  return out
}

/**
 * Exactly one progress surface should be enabled in the channel state config.
 * 2026-06-09 (Mac mini migration): StatusManager + ProgressReporter both
 * defaulted ON, so a fresh install with hooks rendered two hook-driven
 * «working/running» Telegram windows next to the tmux mirror — the owner saw
 * duplicate windows. Defaults are all-off now; this check catches explicit
 * double-enables so the bug cannot quietly return.
 *
 * Scope: validates <TELEGRAM_STATE_DIR>/config.json ONLY. That is the single
 * layer able to enable these surfaces — the env schema has no
 * status/progress enable switches (TELEGRAM_WEBHOOK_* set host/port only),
 * and since 2026-06-09 the schema defaults are all-off.
 */
export function checkProgressSurfaces(stateConfig: unknown): Check {
  const id = 'progress-surfaces'
  const title = 'Single progress surface (status / progress / tmux_mirror)'
  if (stateConfig === null || typeof stateConfig !== 'object') {
    return { id, title, status: 'warn', detail: 'state config.json missing or not an object — cannot verify progress surfaces', fix: 'create <TELEGRAM_STATE_DIR>/config.json or check its JSON syntax' }
  }
  const cfg = stateConfig as Record<string, { enabled?: boolean } | undefined>
  const enabled: string[] = []
  for (const key of ['status', 'progress', 'tmux_mirror'] as const) {
    if (cfg[key]?.enabled === true) enabled.push(key)
  }
  if (enabled.length > 1) {
    return { id, title, status: 'warn', detail: `${enabled.length} surfaces enabled together (${enabled.join(' + ')}) — the owner gets duplicate Telegram windows`, fix: 'keep exactly one: tmux_mirror for a terminal view, or one hook-driven reporter. Disable the rest in the state config.json' }
  }
  const detail = enabled.length === 1 ? `exactly one surface enabled (${enabled[0]})` : 'no surface explicitly enabled'
  return { id, title, status: 'pass', detail }
}

/**
 * Pick the settings.json the doctor should inspect. Claude Code loads project
 * hooks ONLY from the session cwd's .claude/ — for a channel session that is
 * <plugin-dir>/.claude/settings.json. Defaulting to ~/.claude/settings.json
 * produced 5 false hook WARNs + a false gate SKIP on every correct setup.
 */
export function resolveSettingsPath(
  pluginDir: string,
  homeSettingsPath: string,
  fileExists: (p: string) => boolean = existsSync,
): { path: string; source: 'plugin-dir' | 'home' } {
  const pluginSettings = join(resolve(pluginDir), '.claude', 'settings.json')
  if (fileExists(pluginSettings)) return { path: pluginSettings, source: 'plugin-dir' }
  return { path: homeSettingsPath, source: 'home' }
}

/**
 * The effective plugin dir to inspect. Running the doctor from the repo root
 * (cwd ≠ the plugin/ the live session runs in) made settings resolve to
 * user-level → a FALSE gate FAIL (2026-06-10 self-FP, found running the new
 * permission-gate checks on a server). When autodetect matched a systemd unit
 * whose WorkingDirectory IS a real plugin checkout (has a .claude/), trust the
 * unit: that is the dir the live session actually runs from, so its
 * .claude/settings.json is the one that fires. An explicit --plugin-dir always
 * wins (the operator asked for a specific dir).
 */
export function resolveEffectivePluginDir(
  cwdPluginDir: string,
  pluginDirExplicit: boolean,
  unitWorkingDir: string | null,
  // Must test for a `.claude/` DIRECTORY, not just any node (Codex Low
  // 2026-06-10) — a stray `.claude` file must not trigger adoption.
  dirExists: (p: string) => boolean = (p) => { try { return statSync(p).isDirectory() } catch { return false } },
): string {
  if (!pluginDirExplicit && unitWorkingDir && dirExists(join(unitWorkingDir, '.claude'))) {
    return resolve(unitWorkingDir)
  }
  return cwdPluginDir
}

export interface RuntimeCandidate {
  pid: string
  cwd: string
}

/**
 * Multi-agent aware dev-vs-runtime match: on a fleet host several plugin
 * servers run at once, and "the first pgrep PID" is usually ANOTHER agent's
 * server — comparing its CWD to our plugin dir produced a false WARN. Match
 * by CWD across all candidates instead.
 */
export function findMatchingRuntime(
  candidates: RuntimeCandidate[],
  pluginDir: string,
): { match: RuntimeCandidate | null; others: number } {
  const dir = resolve(pluginDir)
  const match = candidates.find((c) => c.cwd !== '' && sameTree(dir, c.cwd)) ?? null
  return { match, others: candidates.length - (match ? 1 : 0) }
}

export interface Listener {
  addr: string
  port: string
}

/**
 * Parse `ss -ltn` / `lsof -nP -iTCP -sTCP:LISTEN` output into address:port
 * pairs. Tolerates IPv4, bracketed IPv6, `*` wildcards and surrounding noise.
 */
export function parseListeners(text: string): Listener[] {
  const out: Listener[] = []
  for (const m of text.matchAll(/(?:^|\s)((?:\d{1,3}\.){3}\d{1,3}|\[[^\]\s]*\]|\*):(\d+)(?:\s|$)/gm)) {
    const addr = m[1]
    const port = m[2]
    if (addr !== undefined && port !== undefined) out.push({ addr, port })
  }
  return out
}

// 127.0.0.0/8, [::1], and the v4-mapped loopback form ([::ffff:127.0.0.1])
// that ss/lsof emit for dual-stack sockets — a false security FAIL on a
// legitimate loopback bind trains operators to ignore the check.
const LOOPBACK_ADDR_RE = /^(127\.|\[::1\]$|\[::ffff:127\.)/

/**
 * The plugin's hook webhook must listen on loopback ONLY. A 0.0.0.0 / public
 * bind exposes the hook surface (and historically a webhook→sudo→root chain)
 * to the network. FAIL is deliberate — this is a security boundary, not a
 * style preference.
 */
export function checkWebhookBind(port: string | null, listeners: Listener[] | null): Check {
  const id = 'webhook-bind'
  const title = 'Webhook listens on loopback only'
  if (!port) return { id, title, status: 'skip', detail: 'webhook port unknown (no env) — pass --env or run with autodetect' }
  if (listeners === null) return { id, title, status: 'skip', detail: 'no listener probe available (ss/lsof missing)' }
  const hits = listeners.filter((l) => l.port === port)
  if (hits.length === 0) {
    return { id, title, status: 'warn', detail: `nothing listens on port ${port} — the plugin server is not up (or runs on another host)`, fix: 'start the channel service, then re-run' }
  }
  const offending = hits.filter((l) => !LOOPBACK_ADDR_RE.test(l.addr))
  if (offending.length > 0) {
    return {
      id,
      title,
      status: 'fail',
      detail: `port ${port} is bound to ${offending.map((l) => l.addr).join(', ')} — the hook webhook is reachable from the network`,
      fix: 'bind the webhook to 127.0.0.1 (TELEGRAM_WEBHOOK_HOST) — a public hook surface is a remote-control primitive',
    }
  }
  return { id, title, status: 'pass', detail: `port ${port} bound to loopback only` }
}

/**
 * The channel env file carries the bot token. World-readable mode means any
 * local user can hijack the bot. Cheap stat check, big payoff.
 */
export function checkEnvFileMode(mode: number | null, path: string): Check {
  const id = 'env-file-mode'
  const title = 'Channel env file is private (token inside)'
  if (mode === null) return { id, title, status: 'skip', detail: `cannot stat ${path}` }
  const bits = mode & 0o777
  // ANY other-access fails (write is config injection on the next restart,
  // read is token theft), and group-WRITE fails too — only group-read is a
  // warn (sometimes a deliberate ops-group share).
  if (bits & 0o007) {
    return { id, title, status: 'fail', detail: `${path} is world-accessible (mode ${bits.toString(8)})`, fix: 'chmod 600 the env file — it holds the bot token and is sourced by the service' }
  }
  if (bits & 0o020) {
    return { id, title, status: 'fail', detail: `${path} is group-writable (mode ${bits.toString(8)})`, fix: 'chmod 600 — a group member can inject config the service loads on restart' }
  }
  if (bits & 0o040) {
    return { id, title, status: 'warn', detail: `${path} is group-readable (mode ${bits.toString(8)})`, fix: 'chmod 600 unless the group share is deliberate' }
  }
  return { id, title, status: 'pass', detail: `mode ${bits.toString(8)}` }
}

// Dashi-specific markers only: generic filenames like `post-hook.ts` belong
// to anybody and made an unrelated tool's hook a hard FAIL (review L2).
const CHANNEL_HOOK_MARKERS_RE = /dashi-channel-hook|dashi-permission-gate-hook|dashi-ask-user-question-hook|dashi-channel-fallback-reply/

/**
 * Channel hooks in the USER-level ~/.claude/settings.json fire in EVERY
 * session of every agent on the host and route through one agent's bot/port
 * (fleet invariant a). Previously only the --fleet mode caught this; a
 * single-agent run must too.
 */
export function checkSharedSettingsClean(homeRaw: string | null, selectedIsHome: boolean): Check {
  const id = 'shared-settings-clean'
  const title = 'User-level ~/.claude/settings.json free of channel hooks'
  if (selectedIsHome) {
    // The operator deliberately keeps hooks in the user file (single-agent
    // legacy layout). The per-event checks already validate it; flagging it
    // here would contradict them.
    return { id, title, status: 'skip', detail: 'user-level settings IS the inspected file (legacy single-agent layout)' }
  }
  if (homeRaw === null) return { id, title, status: 'pass', detail: 'no user-level settings.json' }
  return CHANNEL_HOOK_MARKERS_RE.test(homeRaw)
    ? { id, title, status: 'fail', detail: 'channel hook markers found in the user-level settings — they fire in EVERY agent session on this host', fix: 'move channel hooks into <plugin-dir>/.claude/settings.json (fleet invariant a)' }
    : { id, title, status: 'pass', detail: 'no channel hook markers in the shared file' }
}

// ---------------------------------------------------------------------------
// Permission-policy lint (P1). The gate's own zod schema rejects unknown
// confirm_overrides at runtime; the doctor adds an OPERATOR-level lint:
// even schema-valid overrides can be dangerous (lifting sudo / rm -rf), and
// a policy that flips the default tier to allow deserves a flag. Minimal
// line-based extraction — no YAML dependency, conservative on misses.
// ---------------------------------------------------------------------------

/**
 * Built-in confirm rules whose lift via confirm_overrides is surfaced as a WARN
 * (eyes-open elevation). `pipe-interpreter` / `git-exec-surface` are the named
 * detectors that became overridable by explicit operator opt-in (owner
 * decision 2026-10-17) — lifting them lets download-and-execute and git
 * config/hook code execution run silently.
 */
export const DANGEROUS_OVERRIDE_RULES: readonly string[] = ['sudo ', 'rm -rf ', 'rm -fr ', 'pipe-interpreter', 'git-exec-surface']

/** The named detectors among DANGEROUS_OVERRIDE_RULES (lifted for allowlisted shapes only). */
export const DETECTOR_OVERRIDE_RULES: readonly string[] = ['pipe-interpreter', 'git-exec-surface']

/** What a detector lift relaxes (mirrors gitLiftAllowed / pipeLiftAllowed in the gate). */
export const DETECTOR_LIFT_NOTE =
  '; a lifted detector relaxes ALLOWLISTED SIMPLE commands only — git-exec-surface: one bare `git -c <allowlisted key>=<value> <allowlisted subcommand>` (no wrapper, env prefix, redirection, expansion or operator; push without force/delete); pipe-interpreter: `curl|wget <one URL> | sh|bash|python3`; everything else still confirms'

/**
 * One YAML scalar item: quoted → cut at the closing quote (a `#` inside quotes
 * is data); bare → strip the ` # comment` tail. A trailing comment used to
 * corrupt the value (`"sudo " # note` ≠ 'sudo ') and silently pass the lint.
 */
function yamlScalar(raw: string): string {
  const s = raw.trim()
  const quoted = s.match(/^(["'])(.*?)\1/)
  if (quoted?.[2] !== undefined) return quoted[2]
  return s.replace(/\s+#.*$/, '').trim()
}

export interface OverridesExtract {
  rules: string[]
  /** confirm_overrides present but in a form the extractor cannot read (flow map etc.). */
  opaque: boolean
}

/** Items of `confirm_overrides: { builtin_rules: [...] }` — block or inline form. */
export function extractConfirmOverrides(policyText: string): OverridesExtract {
  const lines = policyText.split('\n')
  const rules: string[] = []
  let opaque = false
  let inOverrides = false
  let inRules = false
  let rulesIndent = 0
  for (const line of lines) {
    if (/^\s*#/.test(line)) continue
    const overrides = line.match(/^(\s*)confirm_overrides:\s*(\S.*)?$/)
    if (overrides) {
      // `confirm_overrides: { ... }` (flow form) — the line-based extractor
      // cannot read it; a silent pass would invert the lint, so mark opaque.
      if (overrides[2] !== undefined && overrides[2].trim() !== '') opaque = true
      inOverrides = overrides[2] === undefined || overrides[2].trim() === ''
      inRules = false
      continue
    }
    if (inOverrides) {
      const inline = line.match(/^\s*builtin_rules:\s*\[(.*)\]\s*(#.*)?$/)
      if (inline?.[1] !== undefined) {
        rules.push(...inline[1].split(',').map(yamlScalar).filter(Boolean))
        inOverrides = false
        continue
      }
      const block = line.match(/^(\s*)builtin_rules:\s*$/)
      if (block) {
        inRules = true
        rulesIndent = (block[1] ?? '').length
        continue
      }
      // builtin_rules with an unreadable payload on the same line.
      if (/^\s*builtin_rules:/.test(line)) {
        opaque = true
        inOverrides = false
        continue
      }
      if (inRules) {
        const item = line.match(/^(\s*)-\s*(.+?)\s*$/)
        // YAML allows list items at the key's OWN indent (`builtin_rules:` /
        // `- "sudo "` at the same column) — `>` missed them and the sudo lint
        // silently passed. A sibling key cannot match the `- ` regex, so >= is safe.
        if (item && (item[1] ?? '').length >= rulesIndent) {
          const v = yamlScalar(item[2] ?? '')
          if (v) rules.push(v)
          continue
        }
        if (line.trim() !== '') {
          inRules = false
          inOverrides = false
        }
      } else if (/^\S/.test(line)) {
        inOverrides = false
      }
    }
  }
  return { rules, opaque }
}

/** First top-level `key: value` scalar in the policy text. */
export function extractTopLevelScalar(policyText: string, key: string): string | null {
  const m = policyText.match(new RegExp(`^${key}:\\s*["']?([^"'#\\n]+?)["']?\\s*(#.*)?$`, 'm'))
  return m?.[1]?.trim() ?? null
}

export function checkPermissionPolicy(policyText: string | null, policyPath: string): Check[] {
  const out: Check[] = []
  if (policyText === null) {
    return [{ id: 'permission-policy', title: 'Permission policy lint', status: 'skip', detail: `policy file not readable at ${policyPath}` }]
  }
  if (policyText.trim() === '') {
    return [{ id: 'permission-policy', title: 'Permission policy lint', status: 'warn', detail: `${policyPath} is empty — the gate falls back to confirm-everything`, fix: 'write a policy or remove the env override' }]
  }
  const { rules: overrides, opaque } = extractConfirmOverrides(policyText)
  const dangerous = overrides.filter((o) => DANGEROUS_OVERRIDE_RULES.some((d) => o === d || o === d.trim()))
  if (dangerous.length > 0) {
    // WARN, not FAIL (owner ultra-autonomy order 2026-06-10): sudo / rm -rf
    // are BUILTIN_CONFIRM rules (overridable by design), not hard-deny — lifting
    // them is a legitimate, deliberate owner choice. The genuinely catastrophic
    // forms (rm -rf /, fork bomb, dd-to-disk) and secret reads stay hard-denied
    // in code regardless of this list, so this is "eyes-open elevation", not a
    // safety hole. We still surface it so an UNINTENDED lift is visible.
    out.push({
      id: 'permission-policy-risky-override',
      title: 'confirm_overrides lifts sudo / rm -rf / exec detectors (ultra-autonomy)',
      status: 'warn',
      detail: `confirm_overrides lifts ${dangerous.join(', ')} to run silently — deliberate under ultra-autonomy; catastrophic forms (rm -rf /, fork bomb, secrets, own-channel systemctl, force push) and the operator deny list stay enforced in code regardless${dangerous.some((d) => DETECTOR_OVERRIDE_RULES.includes(d)) ? DETECTOR_LIFT_NOTE : ''}`,
      fix: 'intended? leave it. If not, remove these from confirm_overrides.builtin_rules',
    })
  } else if (opaque) {
    out.push({
      id: 'permission-policy-risky-override',
      title: 'confirm_overrides does not lift sudo / rm -rf / exec detectors',
      status: 'warn',
      detail: 'confirm_overrides is present in a form this lint cannot read (flow/one-line YAML) — review it by hand',
      fix: 'use the block form (confirm_overrides: / builtin_rules: / - "rule") so the doctor can lint it',
    })
  } else {
    out.push({ id: 'permission-policy-risky-override', title: 'confirm_overrides does not lift sudo / rm -rf / exec detectors', status: 'pass', detail: overrides.length > 0 ? `overrides: ${overrides.join(', ')}` : 'no confirm_overrides' })
  }
  const tier = extractTopLevelScalar(policyText, 'default_tier')
  out.push(
    tier === 'allow'
      ? { id: 'permission-policy-default-tier', title: 'Policy default tier', status: 'warn', detail: 'default_tier: allow — anything the rules miss runs without confirmation', fix: 'prefer default_tier: confirm; allow-list specific safe patterns instead' }
      : { id: 'permission-policy-default-tier', title: 'Policy default tier', status: 'pass', detail: tier ? `default_tier: ${tier}` : 'default_tier unset (gate default applies: confirm)' },
  )
  return out
}

// ---------------------------------------------------------------------------
// Multichat lint (P1). chats/policy.yaml routes per-chat sessions. Two
// invariants the plugin cannot enforce for the operator:
//   - the terminal mirror is DM-only (a mirror in a public group leaks the
//     kitchen: paths, repo names, sometimes redacted-adjacent output);
//   - every chat directory on disk has a policy entry (an orphan dir means a
//     chat is served by defaults nobody reviewed).
// ---------------------------------------------------------------------------

export interface ChatPolicy {
  id: string
  mode: string | null
  tmuxMirror: boolean | null
  liveProgress: boolean | null
}

/**
 * Per-chat `mode`, `tmux_mirror` and `live_progress` from the top-level chats
 * map; null = not valid YAML. A real parser: a block or an inline map, block
 * scalars and non-numeric template keys cannot be misread.
 */
export function extractChatPolicies(policyText: string): ChatPolicy[] | null {
  let parsed: unknown
  try { parsed = Bun.YAML.parse(policyText) } catch { return null }
  const chats = objectRecord(parsed) ? parsed.chats : null
  if (!objectRecord(chats)) return []
  const flag = (v: unknown): boolean | null => typeof v === 'boolean' ? v : null
  return Object.entries(chats).flatMap(([id, chat]) => /^-?\d+$/.test(id) && objectRecord(chat)
    ? [{ id, mode: typeof chat.mode === 'string' ? chat.mode : null, tmuxMirror: flag(chat.tmux_mirror), liveProgress: flag(chat.live_progress) }] : [])
}

/**
 * Mirror is DM-only: a public chat with tmux_mirror=true leaks the terminal.
 * A NEGATIVE chat id is a group/channel by Telegram convention — mirror on a
 * group fails even when `mode:` is missing or misspelled (a typo must not
 * disable a security invariant); only an explicit `mode: private` is trusted.
 */
export function checkMultichatMirror(policies: ChatPolicy[] | null): Check {
  const id = 'multichat-dm-mirror'
  const title = 'Terminal mirror is DM-only (public chats: no mirror)'
  if (policies === null) return { id, title, status: 'warn', detail: 'policy.yaml is not valid YAML, so it was not checked', fix: 'correct policy.yaml; the plugin works without multichat until then' }
  const leaking = policies.filter(
    (p) => p.tmuxMirror === true && (p.mode === 'public' || (p.id.startsWith('-') && p.mode !== 'private')),
  )
  if (leaking.length > 0) {
    return { id, title, status: 'fail', detail: `group/public chat(s) with tmux_mirror=true: ${leaking.map((p) => p.id).join(', ')} — the terminal (paths, repos, tool output) streams into a group`, fix: 'set tmux_mirror: false for every group/public chat' }
  }
  return { id, title, status: 'pass', detail: `${policies.length} chat polic(ies), no public mirror` }
}

/** Every chat dir on disk should have a policy entry (no unreviewed defaults). */
export function checkMultichatDirs(policyIds: string[], dirIds: string[]): Check {
  const id = 'multichat-dirs'
  const title = 'Every chat directory has a policy entry'
  const known = new Set(policyIds)
  const orphans = dirIds.filter((d) => !known.has(d))
  if (orphans.length > 0) {
    return { id, title, status: 'warn', detail: `chat dir(s) without a policy entry: ${orphans.join(', ')} — these chats run on defaults nobody reviewed`, fix: 'add the chat to chats/policy.yaml or remove the stale directory' }
  }
  return { id, title, status: 'pass', detail: `${dirIds.length} chat dir(s), all covered` }
}

/**
 * PR #32 regression guard: spawn-chat-shell must FORWARD TMUX_PANE through the
 * env -i wipe. Require an actual assignment (`TMUX_PANE=...`) outside a
 * comment — a mention in prose must not satisfy a regression guard.
 */
export function checkSpawnChatShell(scriptText: string | null): Check {
  const id = 'spawn-chat-shell-tmux-pane'
  const title = 'spawn-chat-shell forwards TMUX_PANE'
  if (scriptText === null) return { id, title, status: 'skip', detail: 'spawn-chat-shell.sh not found (multichat shells not in use)' }
  const forwards = scriptText.split('\n').some((l) => /TMUX_PANE=/.test(l.replace(/#.*$/, '')))
  return forwards
    ? { id, title, status: 'pass', detail: 'TMUX_PANE forwarding present' }
    : { id, title, status: 'fail', detail: 'no TMUX_PANE= assignment in spawn-chat-shell.sh — the per-chat inbox watcher silently dies (PR #32 regression)', fix: 'forward TMUX and TMUX_PANE through the env -i wipe' }
}

/**
 * Interpret a getUpdates response. A 409 means a second consumer holds the same
 * bot token — the most common migration landmine. Do NOT theorise about a
 * Claude version regression; hunt the second process.
 */
export function classifyQueue(getUpdatesJson: unknown, justMessaged = false): Check {
  const r = getUpdatesJson as { ok?: boolean; error_code?: number; result?: unknown[] }
  if (r?.error_code === 409) {
    return {
      id: 'telegram-queue',
      title: 'Telegram getUpdates has a single consumer',
      status: 'fail',
      detail: '409 Conflict — a second process holds the same bot token',
      fix: 'stop the channel, wait 45s, curl getUpdates again. If 409 persists, the second consumer is external (old gateway / debug session / a PM2 app with a leaked token). Find and stop it.',
    }
  }
  if (r?.ok !== true) {
    return {
      id: 'telegram-queue',
      title: 'Telegram getUpdates has a single consumer',
      status: 'warn',
      detail: 'getUpdates did not return ok=true',
      fix: 'check the bot token and network',
    }
  }
  const pending = Array.isArray(r.result) ? r.result.length : 0
  if (justMessaged && pending > 0) {
    return {
      id: 'telegram-queue',
      title: 'Telegram getUpdates has a single consumer',
      status: 'warn',
      detail: `pending=${pending} after you messaged — the poller is not draining updates`,
      fix: 'the polling loop is stuck; check the channel is running and past the welcome prompt',
    }
  }
  return {
    id: 'telegram-queue',
    title: 'Telegram getUpdates has a single consumer',
    status: 'pass',
    detail: `ok, pending=${pending}`,
  }
}

/** The two first-run prompts that block the channel until answered. */
const WELCOME_PROMPT_RE =
  /Do you trust the files|dangerously-load-development-channels is for local|external CLAUDE\.md file imports|❯\s*1\.\s*Yes/i

/**
 * A stuck welcome prompt is detected POSITIVELY — by the prompt text — not by
 * the absence of the startup marker. On a busy session the one-time
 * "Listening…" line scrolls out of the capture window, so marker-absence alone
 * is not evidence of a hang (that was a false-positive in review).
 */
export function detectWelcomeHang(tmuxCapture: string): boolean {
  return WELCOME_PROMPT_RE.test(tmuxCapture)
}

/** True when we can positively confirm the channel is listening. */
export function detectListening(tmuxCapture: string): boolean {
  return tmuxCapture.includes(LIVE_MARKER)
}

export function detectAuthExpired(tmuxCapture: string): boolean {
  // Line-anchored so the words appearing inside a quoted error, a memory note,
  // or this skill's own prose scrolling through the pane do not trip a scary
  // "re-login" FAIL on an already-authenticated session.
  return /^.*(?:API Error: 401|Invalid authentication credentials)/m.test(tmuxCapture) || /^\s*(?:Please run )?\/login\b/im.test(tmuxCapture)
}

export function detectCrashLoop(serviceStatus: string): boolean {
  return (
    /no server running on/.test(serviceStatus) ||
    (/activating \(auto-restart\)/.test(serviceStatus) && /status=0\/SUCCESS/.test(serviceStatus))
  )
}

// ---------------------------------------------------------------------------
// Channel process checks. A channel session can look alive (tmux pane, bun
// webhook port, outbound replies) while inbound is lost: a duplicate claude on
// the same socket, a claude relaunched by `/restart` WITHOUT the
// dev-channels flag, a plugin bun child that is dead or never started because
// `bun` was not on PATH. All inspection is injected (ProcInfo lists, pids), so
// the logic below is pure and unit-tested on fixtures.
// ---------------------------------------------------------------------------

export interface ProcInfo {
  pid: number
  ppid: number
  /** `ps lstart` text, e.g. "Thu Dec 11 17:35:13 2026" (same layout on Linux and macOS). */
  started: string
  args: string
}

/** Parse `ps -axo pid=,ppid=,lstart=,args=` (procps and macOS/BSD ps agree on this layout). */
export function parsePsOutput(text: string): ProcInfo[] {
  const out: ProcInfo[] = []
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+\d{1,2}:\d{2}:\d{2}\s+\d{4})\s+(.*\S)\s*$/)
    if (m?.[1] && m[2] && m[3] && m[4]) out.push({ pid: Number(m[1]), ppid: Number(m[2]), started: m[3], args: m[4] })
  }
  return out
}

/** Parse `lsof -Fp` output: one `p<pid>` field line per owning process. */
export function parseLsofPids(text: string): number[] {
  const pids: number[] = []
  for (const line of text.split('\n')) {
    const m = line.match(/^p(\d+)$/)
    if (m?.[1]) pids.push(Number(m[1]))
  }
  return pids
}

function channelServer(mcp: unknown): { name: string; script: string } | null {
  const servers = (mcp as McpShape | null)?.mcpServers
  if (!objectRecord(servers)) return null
  for (const [name, def] of Object.entries(servers)) {
    if (!objectRecord(def)) continue
    const parts = [def.command, ...(Array.isArray(def.args) ? def.args : [])]
    const script = parts.find((p): p is string => typeof p === 'string' && /server\.ts$/.test(p))
    if (script) return { name, script }
  }
  return null
}

/** The `.mcp.json` server name that launches the channel plugin (`… server.ts`), or null. */
export function channelServerName(mcp: unknown): string | null {
  return channelServer(mcp)?.name ?? null
}

/** The plugin script (`… server.ts`) the channel server runs per `.mcp.json`, or null. */
export function channelServerScript(mcp: unknown): string | null {
  return channelServer(mcp)?.script ?? null
}

function argv(args: string): string[] {
  return args.split(/\s+/).filter((t) => t !== '')
}

function baseName(token: string | undefined): string {
  return (token ?? '').split('/').pop() ?? ''
}

function isClaudeProc(args: string): boolean {
  const t = argv(args)
  if (baseName(t[0]) === 'claude') return true
  return (baseName(t[0]) === 'node' || baseName(t[0]) === 'bun') && baseName(t[1]) === 'claude'
}

/** A headless claude (`-p` / `--print`) is a helper, never a channel session. Options end at `--`. */
function isHeadlessClaude(args: string): boolean {
  for (const tok of argv(args).slice(1)) {
    if (tok === '--') return false
    if (tok === '-p' || tok === '--print' || tok.startsWith('--print=')) return true
  }
  return false
}

const BUN_VALUE_OPTIONS = new Set(['--cwd', '--config', '-c', '--env-file', '--preload', '-r', '--tsconfig-override', '--port'])

/** Entry point of a `bun` command line: first non-option argument, after an optional `run` subcommand. */
function bunEntryPoint(args: string): string | null {
  const t = argv(args)
  if (baseName(t[0]) !== 'bun') return null
  const skipOptions = (from: number): number => {
    let i = from
    while ((t[i] ?? '').startsWith('-') && t[i] !== '--') i += BUN_VALUE_OPTIONS.has(t[i] ?? '') ? 2 : 1
    return t[i] === '--' ? i + 1 : i
  }
  let i = skipOptions(1)
  if (t[i] === 'run') i = skipOptions(i + 1)
  return t[i] ?? null
}

function normalizeScript(path: string): string {
  return path.replace(/^\$\{[^}]*\}\//, '').replace(/^(\.\/)+/, '')
}

/** True when the bun entry point is the plugin script (`.mcp.json` path, or any `server.ts` when it is unknown). */
function isPluginBunProc(args: string, serverScript: string | null): boolean {
  const entry = bunEntryPoint(args)
  if (entry === null) return false
  if (serverScript === null) return /server\.ts$/.test(entry)
  const a = normalizeScript(entry)
  const b = normalizeScript(serverScript)
  return a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`)
}

const DEV_CHANNEL_FLAGS = ['--dangerously-load-development-channels', '--channels']

/** True when argv carries a dev-channels flag that names the channel server (`server:<name>`). */
export function hasDevChannelsFlag(args: string, serverName: string | null): boolean {
  const t = argv(args)
  for (let i = 0; i < t.length; i++) {
    const tok = t[i] ?? ''
    if (tok === '--') break // everything after `--` is a prompt, not an option
    const flag = DEV_CHANNEL_FLAGS.find((f) => tok === f || tok.startsWith(`${f}=`))
    if (!flag) continue
    // `--flag=value` carries exactly its attached value; `--flag a b` takes values up to the next option.
    const values: string[] = []
    if (tok.startsWith(`${flag}=`)) values.push(tok.slice(flag.length + 1))
    else for (let j = i + 1; j < t.length && !(t[j] ?? '').startsWith('-'); j++) values.push(t[j] ?? '')
    if (values.some((v) => (serverName ? v === `server:${serverName}` : v.startsWith('server:')))) return true
  }
  return false
}

export interface ChannelProcessInput {
  /** Shell pids of every tmux pane on the channel socket; null = tmux not inspectable. */
  panePids: number[] | null
  /** Process table; null = ps not inspectable. */
  procs: ProcInfo[] | null
  /** Channel server name from .mcp.json, when known. */
  serverName: string | null
  /** Plugin script from .mcp.json (e.g. `./src/server.ts`); null/absent = unknown, any `server.ts` entry matches. */
  serverScript?: string | null
  webhookPort: string | null
  /** Pids listening on webhookPort; null = no listener probe available. */
  listenerPids: number[] | null
}

const PROC_TITLES = {
  single: 'Exactly one claude on the channel tmux socket',
  flag: 'Channel session launched with the dev-channels flag',
  plugin: 'Channel plugin process (bun server.ts) is running',
  owner: 'Webhook port is owned by the plugin process',
} as const

function describeProcs(ps: ProcInfo[]): string {
  return ps.map((p) => `pid ${p.pid} (started ${p.started})`).join(', ')
}

function procGraph(procs: ProcInfo[]): { byPid: Map<number, ProcInfo>; descendants: (root: number) => ProcInfo[]; nearestClaude: (p: ProcInfo) => ProcInfo | null } {
  const children = new Map<number, ProcInfo[]>()
  const byPid = new Map<number, ProcInfo>()
  for (const p of procs) {
    byPid.set(p.pid, p)
    children.set(p.ppid, [...(children.get(p.ppid) ?? []), p])
  }
  const descendants = (root: number): ProcInfo[] => {
    const out: ProcInfo[] = []
    const seen = new Set<number>([root])
    const stack = [root]
    while (stack.length > 0) {
      for (const c of children.get(stack.pop() ?? -1) ?? []) {
        if (seen.has(c.pid)) continue
        seen.add(c.pid)
        out.push(c)
        stack.push(c.pid)
      }
    }
    return out
  }
  // Closest claude (headless or not) above `p`: the process that owns it as a child.
  const nearestClaude = (p: ProcInfo): ProcInfo | null => {
    const seen = new Set<number>([p.pid])
    let cur = byPid.get(p.ppid)
    while (cur && !seen.has(cur.pid)) {
      if (isClaudeProc(cur.args)) return cur
      seen.add(cur.pid)
      cur = byPid.get(cur.ppid)
    }
    return null
  }
  return { byPid, descendants, nearestClaude }
}

/**
 * Interactive claude processes under the tmux panes. Headless helpers
 * (`claude -p` / `--print`) are excluded explicitly; a nested interactive
 * claude is a session of its own and counts.
 */
export function findChannelClaudes(panePids: number[], procs: ProcInfo[]): ProcInfo[] {
  const { byPid, descendants } = procGraph(procs)
  const found = new Map<number, ProcInfo>()
  for (const pane of panePids) {
    for (const p of [byPid.get(pane), ...descendants(pane)]) {
      if (p && isClaudeProc(p.args) && !isHeadlessClaude(p.args)) found.set(p.pid, p)
    }
  }
  return [...found.values()].sort((a, b) => a.pid - b.pid)
}

export const CHANNEL_PROCESS_CHECK_IDS = ['channel-single-claude', 'channel-dev-channels', 'channel-plugin-process', 'channel-webhook-owner'] as const

/** SKIP for every process check: the probe tool (tmux/ps) is unavailable, which is not evidence of a broken channel. */
export function skipChannelProcessChecks(detail: string): Check[] {
  const titles = [PROC_TITLES.single, PROC_TITLES.flag, PROC_TITLES.plugin, PROC_TITLES.owner]
  return CHANNEL_PROCESS_CHECK_IDS.map((id, i) => ({ id, title: titles[i] ?? id, status: 'skip' as const, detail }))
}

export function checkChannelProcesses(input: ChannelProcessInput): Check[] {
  const { panePids, procs, serverName, webhookPort, listenerPids } = input
  const serverScript = input.serverScript ?? null
  const skipAll = skipChannelProcessChecks
  if (panePids === null) return skipAll('tmux panes on the channel socket could not be listed')
  if (procs === null) return skipAll('process table (ps) could not be read')

  const { descendants, nearestClaude } = procGraph(procs)
  const claudes = findChannelClaudes(panePids, procs)

  if (claudes.length === 0) {
    return [
      { id: 'channel-single-claude', title: PROC_TITLES.single, status: 'fail', detail: 'no claude process runs under the channel tmux socket — the session is dead or only a shell is left', fix: 'start the channel with the launcher command in a fresh tmux window, then re-run the doctor' },
      ...skipAll('no claude process to inspect').slice(1),
    ]
  }

  const checks: Check[] = []
  checks.push(
    claudes.length > 1
      ? { id: 'channel-single-claude', title: PROC_TITLES.single, status: 'fail', detail: `${claudes.length} claude processes on one socket (duplicate session): ${describeProcs(claudes)}`, fix: 'keep the one started by the launcher, close the other from outside the channel, then re-run the doctor; a duplicate can hide a session whose plugin is dead' }
      : { id: 'channel-single-claude', title: PROC_TITLES.single, status: 'pass', detail: `one claude, pid ${claudes[0]?.pid}` },
  )

  const noFlag = claudes.filter((c) => !hasDevChannelsFlag(c.args, serverName))
  const wanted = serverName ? `server:${serverName}` : 'server:<name>'
  checks.push(
    noFlag.length > 0
      ? { id: 'channel-dev-channels', title: PROC_TITLES.flag, status: 'fail', detail: `inbound disabled: claude ${noFlag.map((c) => `pid ${c.pid}`).join(', ')} runs without --dangerously-load-development-channels ${wanted} (or --channels) — the plugin may answer, but channel messages are never injected`, fix: 'relaunch with the launcher command, never /restart (it drops the flag); confirm the dev-channels warning and check the "Channels (experimental)" banner' }
      : { id: 'channel-dev-channels', title: PROC_TITLES.flag, status: 'pass', detail: `dev-channels flag names ${wanted}` },
  )

  // A bun child counts for its NEAREST claude only: a nested or headless claude owns its own children.
  const bunByClaude = claudes.map((c) => ({ claude: c, bun: descendants(c.pid).filter((d) => isPluginBunProc(d.args, serverScript) && nearestClaude(d)?.pid === c.pid) }))
  const dead = bunByClaude.filter((x) => x.bun.length === 0)
  checks.push(
    dead.length > 0
      ? { id: 'channel-plugin-process', title: PROC_TITLES.plugin, status: 'fail', detail: `plugin dead: claude ${dead.map((x) => `pid ${x.claude.pid}`).join(', ')} has no \`bun … server.ts\` child — the bot gets no inbound`, fix: 'check the MCP log (channel-mcp-log) for the cause, usually bun missing from PATH; relaunch with the launcher command in a window whose PATH includes ~/.bun/bin' }
      : { id: 'channel-plugin-process', title: PROC_TITLES.plugin, status: 'pass', detail: `bun server.ts child: ${bunByClaude.flatMap((x) => x.bun.map((b) => `pid ${b.pid}`)).join(', ')}` },
  )

  const bunPids = bunByClaude.flatMap((x) => x.bun.map((b) => b.pid))
  if (!webhookPort) {
    checks.push({ id: 'channel-webhook-owner', title: PROC_TITLES.owner, status: 'skip', detail: 'webhook port unknown (webhook not configured)' })
  } else if (bunPids.length === 0) {
    checks.push({ id: 'channel-webhook-owner', title: PROC_TITLES.owner, status: 'skip', detail: 'no plugin process to own the port' })
  } else if (listenerPids === null) {
    checks.push({ id: 'channel-webhook-owner', title: PROC_TITLES.owner, status: 'skip', detail: 'no listener-owner probe available (lsof missing or not permitted)' })
  } else if (listenerPids.length === 0) {
    checks.push({ id: 'channel-webhook-owner', title: PROC_TITLES.owner, status: 'fail', detail: `nothing listens on port ${webhookPort} although the plugin process runs`, fix: 'the plugin did not bind its webhook; read its MCP log and relaunch with the launcher command' })
  } else if (!listenerPids.some((p) => bunPids.includes(p))) {
    checks.push({ id: 'channel-webhook-owner', title: PROC_TITLES.owner, status: 'fail', detail: `port ${webhookPort} is held by pid ${listenerPids.join(', ')}, not by the plugin (pid ${bunPids.join(', ')})`, fix: 'a stale or foreign process owns the webhook port; close it from outside the channel and relaunch' })
  } else {
    checks.push({ id: 'channel-webhook-owner', title: PROC_TITLES.owner, status: 'pass', detail: `port ${webhookPort} owned by the plugin process` })
  }
  return checks
}

/** Claude Code's cache roots (MCP logs live in `<root>/<project>/mcp-logs-<server>/`). */
export function mcpLogRoots(os: OS, home: string): string[] {
  if (os === 'macos') return [join(home, 'Library', 'Caches', 'claude-cli-nodejs')]
  return [join(home, '.cache', 'claude-cli-nodejs')]
}

/**
 * Newest MCP log file of the channel server FOR THE RUNNING SESSION. Claude
 * Code names the project directory after the session cwd with non-alphanumerics
 * turned into `-`; only that directory counts (a log of another project says
 * nothing about this session), and only a file modified at or after the claude
 * process start (an older one is a previous session's evidence). Null when
 * either anchor is unknown or nothing qualifies.
 */
export function findLatestMcpLog(roots: string[], serverName: string, cwd: string | null, notBeforeMs: number | null): string | null {
  if (cwd === null || notBeforeMs === null) return null
  const mine = cwd.replace(/[^A-Za-z0-9]/g, '-')
  const fresh: { path: string; mtime: number }[] = []
  for (const root of roots) {
    const dir = join(root, mine, `mcp-logs-${serverName}`)
    try {
      for (const f of readdirSync(dir)) {
        const mtime = statSync(join(dir, f)).mtimeMs
        if (mtime >= notBeforeMs) fresh.push({ path: join(dir, f), mtime })
      }
    } catch {
      /* no logs for this project in this root */
    }
  }
  return fresh.sort((a, b) => b.mtime - a.mtime)[0]?.path ?? null
}

/** The plugin never started when its launcher (`bun`) is not on the PATH of the window that started claude. */
export function checkMcpLog(logText: string | null, serverName: string | null): Check {
  const id = 'channel-mcp-log'
  const title = 'Latest MCP log of the channel server has no missing-executable error'
  if (logText === null) return { id, title, status: 'skip', detail: `no MCP log of this project newer than the running claude${serverName ? ` for ${serverName}` : ''} (Claude Code cache dir; a log of another project or an earlier session is not evidence)` }
  if (/Executable not found in \$PATH/.test(logText)) {
    const exe = logText.match(/Executable not found in \$PATH: \\?"([^"\\]+)/)?.[1]
    return {
      id,
      title,
      status: 'fail',
      detail: `MCP log reports "Executable not found in $PATH"${exe ? ` for "${exe}"` : ''} — the plugin was never started in that session`,
      fix: 'the window that launched claude lacked ~/.bun/bin on PATH: relaunch from a fresh window with PATH including ~/.bun/bin (or an absolute bun path in .mcp.json)',
    }
  }
  return { id, title, status: 'pass', detail: 'no missing-executable error in the latest MCP log' }
}

export function worstStatus(checks: Check[]): Status {
  if (checks.some((c) => c.status === 'fail')) return 'fail'
  if (checks.some((c) => c.status === 'warn')) return 'warn'
  if (checks.some((c) => c.status === 'pass')) return 'pass'
  return 'skip'
}

const ICON: Record<Status, string> = { pass: 'OK  ', warn: 'WARN', fail: 'FAIL', skip: 'SKIP', info: 'INFO' }

export function renderReport(checks: Check[]): string {
  const lines: string[] = []
  let mirrorHeading = false
  for (const c of checks) {
    if (c.id.startsWith('mirror-') && !mirrorHeading) {
      lines.push('\nMirror and live progress')
      mirrorHeading = true
    }
    lines.push(`[${ICON[c.status]}] ${c.title}`)
    if (c.detail) lines.push(`        ${redact(c.detail)}`)
    if (c.fix && (c.status === 'warn' || c.status === 'fail')) {
      lines.push(`        fix: ${redact(c.fix)}`)
    }
  }
  const fails = checks.filter((c) => c.status === 'fail').length
  const warns = checks.filter((c) => c.status === 'warn').length
  lines.push('')
  lines.push(`Summary: ${checks.length} checks, ${fails} FAIL, ${warns} WARN`)
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// Impure probes (not unit-tested; thin wrappers over the system)
// ---------------------------------------------------------------------------

interface ProbeResult {
  code: number
  stdout: string
  stderr: string
}

function probe(cmd: string, args: string[], timeoutMs = 8000): ProbeResult {
  try {
    const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: timeoutMs })
    return { code: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
  } catch {
    return { code: -1, stdout: '', stderr: '' }
  }
}

/** launchd's PATH often excludes /usr/sbin, the macOS home of lsof. */
export function probeLsof(os: OS, args: string[], run = probe): ProbeResult {
  const result = run('lsof', args)
  return os === 'macos' && result.code === -1 ? run('/usr/sbin/lsof', args) : result
}

function readFileSafe(p: string): string | null {
  try {
    return existsSync(p) ? readFileSync(p, 'utf8') : null
  } catch {
    return null
  }
}

/**
 * Synchronous, SAFE HTTP probe for the permission webhook's GET /health.
 *
 * gatherChecks is synchronous and the doctor must not pull in an external curl,
 * so we run a short bun one-liner under spawnSync (same shape as every other
 * `probe`): it does a `fetch` with a 2s AbortController and prints only the
 * numeric status code. Returns null on any error / timeout / non-bun host.
 * The one-liner only ever issues a GET to /health — it never touches the real
 * /hooks/permission/request route, so probing cannot card the owner.
 */
function healthHttpProbe(url: string): ProbeCode | null {
  // Only loopback /health is ever probed — refuse anything else as defence in
  // depth (a malformed env should never make the doctor hit a foreign host).
  if (!/^http:\/\/127\.0\.0\.1:\d+\/health$/.test(url)) return null
  const bun = process.execPath.endsWith('bun') ? process.execPath : 'bun'
  const script =
    `const c=new AbortController();const t=setTimeout(()=>c.abort(),2000);` +
    `fetch(${JSON.stringify(url)},{signal:c.signal}).then(r=>{clearTimeout(t);process.stdout.write(String(r.status))}).catch(()=>{clearTimeout(t);process.exit(1)})`
  const r = probe(bun, ['-e', script], 4000)
  if (r.code !== 0) return null
  const code = parseInt(r.stdout.trim(), 10)
  return Number.isFinite(code) ? { code } : null
}

/** Working directory of a live PID — cross-platform (no `pwdx`, absent on macOS). */
function liveCwd(pid: string, os: OS): string {
  if (os === 'linux') {
    const r = probe('readlink', ['-f', `/proc/${pid}/cwd`])
    if (r.stdout.trim()) return r.stdout.trim()
  }
  // lsof exists on both macOS and Linux. `-Fn` prints an `n<path>` field line.
  const r = probeLsof(os, ['-a', '-p', pid, '-d', 'cwd', '-Fn'])
  const line = r.stdout.split('\n').find((l) => l.startsWith('n'))
  return line ? line.slice(1).trim() : ''
}

function parseJsonSafe(text: string | null): unknown {
  if (text == null) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Fleet (multi-agent) checks — docs/GUIDE.md section 14. N agents on one host under
// one subscription is only safe when the five isolation invariants hold:
// per-workspace hooks, distinct webhook ports, distinct bot tokens, dedicated
// tmux sockets, webhook.enabled per state config. `--fleet` discovers every
// channel-*.service unit and verifies the invariants ACROSS agents — the
// single-agent checks above cannot see cross-agent collisions.
// ---------------------------------------------------------------------------

export interface FleetAgent {
  name: string
  unitPath: string
  /** Distinct tmux socket names used by the unit's Exec lines ('' = default socket). */
  sockets: string[]
  envPath: string | null
  envReadable: boolean
  port: string | null
  /** sha256 hex digest of the bot token — never the token itself. */
  tokenDigest: string | null
  stateDir: string | null
  workspaceRoot: string | null
  /** true/false from <state-dir>/config.json; null = config missing/unreadable. */
  webhookEnabled: boolean | null
  /** Webhook ports referenced by hook commands in the agent's workspace settings. */
  hookPorts: string[]
  /** Path of the workspace settings.json actually found; null = could not locate/read. */
  settingsPath: string | null
  /** WorkingDirectory= from the unit (autodetect anchor). */
  workingDirectory: string | null
  /** tmux session name from ExecStart `new-session -s <name>`. */
  sessionName: string | null
  /** ExecStart carries --permission-mode bypassPermissions. */
  bypassPermissions: boolean
  /** permission_gate.enabled from <state-dir>/config.json; null = config missing/unreadable. */
  gateEnabled: boolean | null
  /** A dashi-permission-gate-hook PreToolUse entry is registered in the agent's workspace settings. */
  gateHookRegistered: boolean
}

export interface ParsedUnit {
  envPath: string | null
  sockets: string[]
  workingDirectory: string | null
  /** tmux session name from `new-session … -s <name>` (ExecStart). */
  sessionName: string | null
  /** True when any ExecStart payload carries a permission-bypass launch flag. */
  bypassPermissions: boolean
}

/** Parse a systemd unit: EnvironmentFile + tmux socket/session per Exec line. Pure. */
export function parseUnitFile(text: string): ParsedUnit {
  let envPath: string | null = null
  let workingDirectory: string | null = null
  let sessionName: string | null = null
  let bypassPermissions = false
  const sockets = new Set<string>()
  for (const line of text.split('\n')) {
    const env = line.match(/^\s*EnvironmentFile=-?(\S+)/)
    if (env?.[1]) envPath = env[1]
    const wd = line.match(/^\s*WorkingDirectory=(\S+)/)
    if (wd?.[1]) workingDirectory = wd[1]
    if (/^\s*ExecStart=/.test(line) && /(?:^|[\s'"])--(?:dangerously-skip-permissions|permission-mode(?:=|\s+)bypassPermissions)(?=$|[\s'"])/.test(line)) {
      bypassPermissions = true
    }
    if (/^\s*Exec(Start|StartPost|Stop|StopPost)=.*tmux/.test(line)) {
      // Only inspect tmux's OWN argv: everything before the first quote is
      // tmux args, the quoted tail is the nested payload (`'claude ... -L x'`
      // must not read as a tmux socket).
      const cmdPart = line.slice(line.indexOf('tmux'))
      const quoteIdx = cmdPart.search(/['"]/)
      const argsPart = quoteIdx === -1 ? cmdPart : cmdPart.slice(0, quoteIdx)
      const sock = argsPart.match(/\s-L\s+(\S+)/)
      sockets.add(sock?.[1] ?? '')
      const sess = argsPart.match(/\s-s\s+(\S+)/)
      if (/^\s*ExecStart=/.test(line) && sess?.[1]) sessionName = sess[1]
    }
  }
  return { envPath, sockets: [...sockets], workingDirectory, sessionName, bypassPermissions }
}

/**
 * First value of KEY=... in env-file text. Pure. Strips `export `, surrounding
 * quotes and trailing ` # comments` the same way parseEnvList does — systemd's
 * EnvironmentFile accepts `KEY="value"`, and the raw quotes broke the
 * webhook-port and state-dir lookups (false "nothing listens" / profile=unknown).
 */
export function envValue(envText: string, key: string, preserveEmpty = false): string | null {
  for (const line of envText.split('\n')) {
    const m = line.match(new RegExp(`^\\s*(?:export\\s+)?${key}=(.*)$`))
    if (m) {
      let v = (m[1] ?? '').trim()
      v = v.replace(/\s+#.*$/, '').trim()
      v = v.replace(/^["']|["']$/g, '')
      return preserveEmpty ? v : v || null
    }
  }
  return null
}

/** Webhook ports referenced by hook commands in a serialized settings.json. Pure. */
export function hookPortsInSettings(settingsRaw: string | null): string[] {
  if (!settingsRaw) return []
  const ports = new Set<string>()
  // Any localhost spelling counts — 127.0.0.1, localhost, 0.0.0.0, [::1].
  for (const m of settingsRaw.matchAll(/(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\]):(\d+)\/hooks\/agent/g)) {
    const p = m[1]
    if (p !== undefined) ports.add(p)
  }
  return [...ports]
}

/** Cross-agent invariant checks. Pure — agents prepared by scanFleet. */
export function checkFleet(agents: FleetAgent[], sharedSettingsRaw: string | null): Check[] {
  const out: Check[] = []
  const names = agents.map((a) => a.name).join(', ')
  out.push(
    agents.length > 0
      ? { id: 'fleet-size', title: 'Fleet discovery', status: 'pass', detail: `${agents.length} channel unit(s): ${names}` }
      : { id: 'fleet-size', title: 'Fleet discovery', status: 'fail', detail: 'no channel-*.service units found', fix: 'pass --fleet-dir <dir with channel-*.service files>' },
  )
  if (agents.length === 0) return out

  const unreadable = agents.filter((a) => !a.envReadable).map((a) => a.name)
  if (unreadable.length > 0) {
    out.push({
      id: 'fleet-env-readable',
      title: 'Fleet env files readable',
      status: 'warn',
      detail: `cannot read channel.env for: ${unreadable.join(', ')} — port/token checks are partial`,
      fix: 'run the doctor as a user that can read the env files',
    })
  }

  // A readable env that lacks PORT or TOKEN makes the uniqueness checks below
  // silently skip that agent — surface it instead of reporting a hollow PASS.
  const missingKeys = agents
    .filter((a) => a.envReadable)
    .map((a) => {
      const miss = [a.port == null ? 'TELEGRAM_WEBHOOK_PORT' : null, a.tokenDigest == null ? 'TELEGRAM_BOT_TOKEN' : null].filter(Boolean)
      return miss.length > 0 ? `${a.name} (${miss.join(', ')})` : null
    })
    .filter((x): x is string => x != null)
  if (missingKeys.length > 0) {
    out.push({
      id: 'fleet-env-keys',
      title: 'Fleet env files carry PORT and TOKEN',
      status: 'warn',
      detail: `missing keys: ${missingKeys.join('; ')} — these agents are excluded from the uniqueness checks`,
      fix: 'set TELEGRAM_WEBHOOK_PORT and TELEGRAM_BOT_TOKEN in each channel.env',
    })
  }

  const dupBy = (label: string, key: (a: FleetAgent) => string | null): string[] => {
    const seen = new Map<string, string[]>()
    for (const a of agents) {
      const v = key(a)
      if (v == null) continue
      seen.set(v, [...(seen.get(v) ?? []), a.name])
    }
    return [...seen.values()].filter((group) => group.length > 1).map((group) => `${group.join(' & ')} share a ${label}`)
  }

  const portDupes = dupBy('webhook port', (a) => a.port)
  out.push(
    portDupes.length === 0
      ? { id: 'fleet-ports-unique', title: 'Webhook ports unique across agents', status: 'pass', detail: agents.map((a) => `${a.name}:${a.port ?? '?'}`).join(', ') }
      : { id: 'fleet-ports-unique', title: 'Webhook ports unique across agents', status: 'fail', detail: portDupes.join('; '), fix: 'give every agent its own TELEGRAM_WEBHOOK_PORT (invariant b)' },
  )

  const tokenDupes = dupBy('bot token', (a) => a.tokenDigest)
  out.push(
    tokenDupes.length === 0
      ? { id: 'fleet-tokens-unique', title: 'Bot tokens unique across agents', status: 'pass', detail: 'all token digests differ' }
      : { id: 'fleet-tokens-unique', title: 'Bot tokens unique across agents', status: 'fail', detail: tokenDupes.join('; '), fix: 'one token = one getUpdates consumer; a shared token means 409 Conflict (invariant c)' },
  )

  // Sockets: a unit whose Exec lines disagree is broken on its own; across
  // units, any duplicate socket (including two on the default '') races at boot.
  const inconsistent = agents.filter((a) => a.sockets.length > 1).map((a) => a.name)
  const socketOf = (a: FleetAgent): string | null => (a.sockets.length === 1 ? (a.sockets[0] ?? null) : null)
  const socketDupes = dupBy('tmux socket', (a) => socketOf(a) === '' ? '<default>' : socketOf(a))
  const onDefault = agents.filter((a) => socketOf(a) === '').map((a) => a.name)
  if (inconsistent.length > 0) {
    out.push({ id: 'fleet-sockets', title: 'Dedicated tmux socket per unit', status: 'fail', detail: `Exec lines disagree on -L inside: ${inconsistent.join(', ')}`, fix: 'use the same tmux -L <socket> in ExecStart, ExecStartPost AND ExecStop' })
  } else if (socketDupes.length > 0) {
    out.push({ id: 'fleet-sockets', title: 'Dedicated tmux socket per unit', status: 'fail', detail: socketDupes.join('; '), fix: 'two Type=forking units on one socket race at boot — give each unit tmux -L channel-<agent> (invariant d)' })
  } else if (onDefault.length === 1 && agents.length > 1) {
    out.push({ id: 'fleet-sockets', title: 'Dedicated tmux socket per unit', status: 'warn', detail: `${onDefault[0]} runs on the default socket (no -L)`, fix: 'works while unique, but a future unit without -L will race it — prefer a dedicated socket' })
  } else {
    out.push({ id: 'fleet-sockets', title: 'Dedicated tmux socket per unit', status: 'pass', detail: agents.map((a) => `${a.name}:${socketOf(a) === '' ? '<default>' : socketOf(a)}`).join(', ') })
  }

  const sharedDirty = sharedSettingsRaw != null && CHANNEL_HOOK_MARKERS_RE.test(sharedSettingsRaw)
  out.push(
    sharedDirty
      ? { id: 'fleet-shared-settings', title: 'Shared ~/.claude/settings.json free of channel hooks', status: 'fail', detail: 'channel hooks found in the user-level settings — they fire in EVERY agent session and route through one agent\'s bot/port', fix: 'move channel hooks into each agent\'s <workspace>/.claude/settings.json (invariant a)' }
      : { id: 'fleet-shared-settings', title: 'Shared ~/.claude/settings.json free of channel hooks', status: 'pass', detail: 'no channel hook markers in the shared file' },
  )

  for (const [id, label, key, fix] of [
    ['fleet-state-dirs-unique', 'State dirs unique across agents', (a: FleetAgent) => a.stateDir, 'give every agent its own TELEGRAM_STATE_DIR'],
    ['fleet-workspaces-unique', 'Workspace roots unique across agents', (a: FleetAgent) => a.workspaceRoot, 'give every agent its own TELEGRAM_WORKSPACE_ROOT (identity isolation)'],
  ] as const) {
    const dupes = dupBy(label.toLowerCase(), key)
    out.push(
      dupes.length === 0
        ? { id, title: label, status: 'pass', detail: 'no collisions' }
        : { id, title: label, status: 'fail', detail: dupes.join('; '), fix },
    )
  }

  const webhookOff = agents.filter((a) => a.webhookEnabled !== true).map((a) => `${a.name} (${a.webhookEnabled === false ? 'enabled=false' : 'state config missing'})`)
  out.push(
    webhookOff.length === 0
      ? { id: 'fleet-webhook-enabled', title: 'webhook.enabled=true in every state config', status: 'pass', detail: 'all agents have a live webhook endpoint' }
      : { id: 'fleet-webhook-enabled', title: 'webhook.enabled=true in every state config', status: 'warn', detail: webhookOff.join('; '), fix: 'env only sets host/port — write {"webhook":{"enabled":true,...}} to <state-dir>/config.json (invariant e)' },
  )

  // ANY foreign port is a failure even when the own port is also present —
  // a stale last-install-wins hook next to a correct one still double-routes.
  const foreign = agents
    .filter((a) => a.port != null)
    .map((a) => ({ a, alien: a.hookPorts.filter((p) => p !== a.port) }))
    .filter(({ alien }) => alien.length > 0)
    .map(({ a, alien }) => `${a.name} hooks point at foreign port(s) ${alien.join(',')} (own webhook: ${a.port})`)
  // Hooks we could not inspect are an unverified state, not a pass.
  const unverified = agents
    .filter((a) => a.envReadable && a.settingsPath == null)
    .map((a) => a.name)
  if (foreign.length > 0) {
    out.push({ id: 'fleet-hook-ports', title: 'Each agent\'s hooks point at its own port', status: 'fail', detail: foreign.join('; '), fix: 're-run install-hooks.sh with --settings <that agent\'s settings.json> and the agent\'s own --webhook-url, and remove stale hook blocks' })
  } else if (unverified.length > 0) {
    out.push({ id: 'fleet-hook-ports', title: 'Each agent\'s hooks point at its own port', status: 'warn', detail: `workspace settings not found for: ${unverified.join(', ')} — hook routing unverified`, fix: 'expected at <TELEGRAM_WORKSPACE_ROOT>/settings.json or <root>/.claude/settings.json' })
  } else {
    out.push({ id: 'fleet-hook-ports', title: 'Each agent\'s hooks point at its own port', status: 'pass', detail: 'no foreign-port hooks' })
  }

  // The autonomous profile needs no gate. Validate only opt-in wiring,
  // regardless of whether native confirmations are enabled.
  const gateGaps = agents
    .filter((a) => (a.gateEnabled === true && !a.gateHookRegistered) || (a.gateHookRegistered && a.gateEnabled === false))
    .map((a) => `${a.name} (${!a.gateHookRegistered ? 'configured gate has no hook' : 'gate hook registered but permission_gate.enabled=false'})`)
  const gateUnknown = agents
    .filter((a) => a.gateHookRegistered && a.gateEnabled === null)
    .map((a) => `${a.name} (permission_gate.enabled unverified — state config unreadable)`)
  const title = 'Optional permission gates match effective config'
  if (gateGaps.length > 0) {
    out.push({ id: 'fleet-gate', title, status: 'fail', detail: gateGaps.join('; '), fix: 'align each optional gate hook with permission_gate.enabled; remove the hook for autonomous operation or register and enable it for confirmations' })
  } else if (gateUnknown.length > 0) {
    out.push({ id: 'fleet-gate', title, status: 'warn', detail: gateUnknown.join('; '), fix: 'make the effective config readable to verify the optional gate' })
  } else {
    const autonomous = agents.filter((a) => a.bypassPermissions && !a.gateHookRegistered)
    out.push({ id: 'fleet-gate', title, status: 'pass', detail: autonomous.length > 0
      ? `${autonomous.map((a) => a.name).join(', ')}: autonomous profile: confirmations off by design; optional gate wiring consistent`
      : 'optional gate wiring consistent' })
  }

  return out
}

/** Discover channel-*.service units and build FleetAgents. IO wrapper around the pure parsers. */
export function scanFleet(unitDir: string): FleetAgent[] {
  let entries: string[] = []
  try {
    entries = readdirSync(unitDir).filter((f) => /^channel-.+\.service$/.test(f))
  } catch {
    return []
  }
  const agents: FleetAgent[] = []
  for (const f of entries.sort()) {
    const unitPath = join(unitDir, f)
    const text = readFileSafe(unitPath)
    if (text == null) continue
    const name = f.replace(/^channel-/, '').replace(/\.service$/, '')
    const { envPath, sockets, workingDirectory, sessionName, bypassPermissions } = parseUnitFile(text)
    // Not every channel-*.service is a channel: helper units (webhook
    // listeners, sync timers) share the prefix but never run tmux. A channel
    // unit always supervises a tmux session — skip anything that doesn't.
    if (sockets.length === 0) continue
    const envText = envPath ? readFileSafe(envPath) : null
    const token = envText ? envValue(envText, 'TELEGRAM_BOT_TOKEN') : null
    const effective = resolveDoctorConfig(envText, homedir(), undefined, workingDirectory ?? process.cwd())
    const stateDir = effective.stateDir
    const workspaceRoot = typeof effective.config?.workspace_root === 'string' ? effective.config.workspace_root : null
    const webhook = effective.config?.webhook
    const gateConfig = effective.config?.permission_gate
    const webhookEnabled = objectRecord(webhook) ? webhook.enabled === true : null
    const gateEnabled = objectRecord(gateConfig) ? gateConfig.enabled === true : null
    // Workspace settings: both layouts exist in the wild — the workspace root
    // IS the .claude dir (settings.json directly inside), or the root contains
    // a .claude/ subdir.
    let hookPorts: string[] = []
    let settingsPath: string | null = null
    let gateHookRegistered = false
    if (workspaceRoot) {
      for (const cand of [join(workspaceRoot, 'settings.json'), join(workspaceRoot, '.claude', 'settings.json')]) {
        const raw = readFileSafe(cand)
        if (raw != null) {
          hookPorts = hookPortsInSettings(raw)
          settingsPath = cand
          // A gate PreToolUse hook with a runnable command pointing at the helper.
          const pre = (parseJsonSafe(raw) as SettingsPermShape | null)?.hooks?.PreToolUse ?? []
          const gate = Array.isArray(pre) ? pre.find((e) => e.marker === GATE_MARKER) : undefined
          gateHookRegistered = gate !== undefined && entryCommands(gate).some((c) => c.includes('permission-gate-hook.ts'))
          break
        }
      }
    }
    agents.push({
      name,
      unitPath,
      sockets,
      envPath,
      envReadable: envText != null,
      port: objectRecord(webhook) && typeof webhook.port === 'number' ? String(webhook.port) : null,
      tokenDigest: token ? createHash('sha256').update(token).digest('hex') : null,
      stateDir,
      workspaceRoot,
      webhookEnabled,
      hookPorts,
      settingsPath,
      workingDirectory,
      sessionName,
      bypassPermissions,
      gateEnabled,
      gateHookRegistered,
    })
  }
  return agents
}

/**
 * Find the fleet unit this plugin checkout belongs to: WorkingDirectory or
 * TELEGRAM_WORKSPACE_ROOT shares a tree with the plugin dir. Pure.
 */
export function matchAgentForPlugin(agents: FleetAgent[], pluginDir: string): FleetAgent | null {
  const dir = resolve(pluginDir)
  return (
    agents.find((a) => a.workingDirectory != null && sameTree(dir, a.workingDirectory)) ??
    agents.find((a) => a.workspaceRoot != null && sameTree(dir, a.workspaceRoot)) ??
    null
  )
}

interface LaunchWrapper {
  envPath: string | null
  sessionName: string | null
  sockets: string[]
  bypassPermissions: boolean | null
  socketKnown: boolean
}

/** Deliberately not a shell evaluator: expansions, escapes and operators stay unknown. */
function shellLiteral(raw: string): string | null {
  const value = raw.trim().replace(/\s+#.*$/, '').trim()
  if (/^'[^'\n]*'$/.test(value)) return value.slice(1, -1)
  if (/^"[^"\\$`\n]*"$/.test(value)) return value.slice(1, -1)
  return /^[A-Za-z0-9_./:@+-]+$/.test(value) ? value : null
}

/** Infer only single literal assignments actually used by one tmux launch. */
export function parseLaunchWrapper(text: string): LaunchWrapper {
  const lines = text.split('\n').filter((line) => !/^\s*#/.test(line))
  // Constants before shell control flow are the supported subset. Do not try
  // to resolve functions, conditions or loops, even when not indented.
  const barrier = lines.findIndex((line) => /^\s*(?:(?:if|for|while|until|case|select|function)\b|[A-Za-z_][A-Za-z0-9_]*\s*\(\s*\)\s*\{|[({])/.test(line))
  const assignment = (key: string): string | null => {
    const mentions = lines.filter((line) => new RegExp(`\\b${key}\\s*=`).test(line))
    if (mentions.length !== 1) return null
    if (barrier !== -1 && lines.indexOf(mentions[0]!) >= barrier) return null
    // No indented/conditional assignments or inline shell statements.
    const match = mentions[0]!.match(new RegExp(`^(?:export )?${key}=(.*)$`))
    return match ? shellLiteral(match[1]!) : null
  }
  const env = assignment('ENV_FILE')
  const sourced = lines.some((line) => /^\s*(?:\.|source)\s+"?\$(?:\{ENV_FILE\}|ENV_FILE)"?\s*(?:#.*)?$/.test(line))
  const envPath = sourced && env?.startsWith('/') ? env : null
  const launches = lines.filter((line) => /\bnew-session\b/.test(line))
  const empty: LaunchWrapper = { envPath, sessionName: null, sockets: [], bypassPermissions: null, socketKnown: false }
  if (launches.length !== 1) return empty
  const launch = launches[0]!.trim()
  if (!/^(?:"\$(?:\{TMUX_BIN\}|TMUX_BIN)"|(?:\/[A-Za-z0-9_.+-]+)*\/tmux|tmux)\s/.test(launch)) return empty
  if (launch.startsWith('"$') && !/^(?:\/[A-Za-z0-9_.+-]+)*\/?tmux$/.test(assignment('TMUX_BIN') ?? '')) return empty
  const token = `("[^"\n]*"|'[^'\n]*'|[^\\s]+)`
  const sessions = [...launch.matchAll(new RegExp(`(?:^|\\s)-s\\s+${token}`, 'g'))]
  const session = sessions.length === 1 ? sessions[0]?.[1] : undefined
  const variableValue = (raw: string | undefined): string | null => {
    if (!raw) return null
    const variable = raw.match(/^"?\$(?:\{([A-Z_]+)\}|([A-Z_]+))"?$/)
    return variable ? assignment(variable[1] ?? variable[2]!) : shellLiteral(raw)
  }
  const sessionName = variableValue(session)
  const sockets = [...launch.slice(0, launch.indexOf('new-session')).matchAll(new RegExp(`(?:^|\\s)-L\\s+${token}`, 'g'))]
  const socket = sockets.length === 1 ? sockets[0]?.[1] : undefined
  const socketName = variableValue(socket)
  // Read a literal command only when this launch actually uses it. Comments
  // and arbitrary flags elsewhere in the wrapper are not launch evidence.
  const command = /"\$(?:\{CLAUDE_CMD\}|CLAUDE_CMD)"\s*$/.test(launch) ? assignment('CLAUDE_CMD') : null
  const bypassPermissions = literalClaudeMode(command)
  return { envPath, sessionName: sessionName && /^[A-Za-z0-9_.-]+$/.test(sessionName) ? sessionName : null,
    sockets: socketName ? [socketName] : [], bypassPermissions, socketKnown: sockets.length === 0 || (sockets.length === 1 && socketName !== null) }
}

/** Recognize the documented simple launch; unknown CLI grammar stays unknown. */
function literalClaudeMode(command: string | null): boolean | null {
  if (command === null || /['"\\;$`|&<>()\n]/.test(command)) return null
  const args = command.trim().split(/\s+/)
  if (!/^(?:\/[A-Za-z0-9_.+-]+)*\/?claude$/.test(args.shift() ?? '')) return null
  let mode: boolean | null = null
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--permission-mode' || arg.startsWith('--permission-mode=') || arg === '--dangerously-skip-permissions') {
      if (mode !== null) return null // Repeated mode flags are ambiguous.
      const value = arg === '--dangerously-skip-permissions' ? 'bypassPermissions' : arg === '--permission-mode' ? args[++i] : arg.slice('--permission-mode='.length)
      if (!value || value.startsWith('-')) return null
      mode = value === 'bypassPermissions'
    } else if (arg === '--model' || arg === '-m' || arg === '--dangerously-load-development-channels') {
      if (!args[++i] || args[i]!.startsWith('-')) return null
    } else if (arg !== '--continue' && arg !== '-c' && arg !== 'server:dashi-channel') {
      return null
    }
  }
  return mode ?? false
}

interface LaunchDiscovery extends LaunchWrapper {
  wrapperPath: string | null
  check: Check
}

function readLaunchPlist(path: string): unknown {
  const result = probe('/usr/bin/plutil', ['-convert', 'json', '-o', '-', path])
  return result.code === 0 ? parseJsonSafe(result.stdout) : null
}

/** Read plists/wrappers, never source or execute them. Explicit flags win in gatherChecks. */
export function discoverLaunchd(
  pluginDir: string,
  launchDir = join(homedir(), 'Library', 'LaunchAgents'),
  readPlist: (path: string) => unknown = readLaunchPlist,
  read: (path: string) => string | null = readFileSafe,
): LaunchDiscovery {
  const unknown = (reason: string): LaunchDiscovery => ({
    envPath: null, sessionName: null, sockets: [], bypassPermissions: null, socketKnown: false, wrapperPath: null,
    check: { id: 'autodetect', title: 'Autodetect: launchd agent matched to this plugin', status: 'warn',
      detail: `incomplete coverage — ${reason}`, fix: 'inspect the actual plist/wrapper and pass --env and --session explicitly' },
  })
  let entries: string[]
  try { entries = readdirSync(launchDir).filter((name) => name.endsWith('.plist')).sort() }
  catch { return unknown('LaunchAgents directory unreadable') }
  const matches: Record<string, unknown>[] = []
  let unreadable = false
  for (const name of entries) {
    let plist: unknown = null
    try { plist = readPlist(join(launchDir, name)) } catch { /* no error contents in output */ }
    if (!objectRecord(plist)) { unreadable = true; continue }
    if (typeof plist.WorkingDirectory === 'string' && plist.WorkingDirectory.startsWith('/') && resolve(plist.WorkingDirectory) === resolve(pluginDir)) matches.push(plist)
  }
  if (unreadable) return unknown('one or more plists unreadable; unique match cannot be verified')
  if (matches.length !== 1) return unknown(matches.length > 1 ? 'multiple matching launchd agents' : 'no exact WorkingDirectory match')
  const plist = matches[0]!
  const args = plist.ProgramArguments
  if (!Array.isArray(args) || !args.every((arg) => typeof arg === 'string') || args.length === 0) return unknown('ProgramArguments does not identify a wrapper')
  const program = typeof plist.Program === 'string' ? plist.Program : args[0]
  if (program !== args[0]) return unknown('Program and ProgramArguments are ambiguous')
  let wrapperPath: string | null = null
  if (/^\/bin\/(?:ba|z|k)?sh$/.test(program)) {
    if (args.length === 2 && !args[1].startsWith('-')) wrapperPath = args[1]
    else if (args.length === 3 && args[1] === '--') wrapperPath = args[2]
  } else if (args.length === 1) wrapperPath = program
  if (!wrapperPath?.startsWith('/')) return unknown('wrapper command is dynamic or ambiguous')
  const wrapper = read(wrapperPath)
  if (wrapper === null) return unknown('wrapper unreadable')
  const inferred = parseLaunchWrapper(wrapper)
  const missing = [!inferred.envPath ? 'ENV_FILE' : null, !inferred.sessionName ? 'tmux session' : null, !inferred.socketKnown ? 'tmux socket' : null, inferred.bypassPermissions === null ? 'launch permission mode' : null].filter(Boolean)
  return { ...inferred, wrapperPath,
    check: { id: 'autodetect', title: 'Autodetect: launchd agent matched to this plugin',
      status: missing.length > 0 ? 'warn' : 'pass',
      detail: missing.length > 0 ? `incomplete coverage — nonliteral, absent or ambiguous ${missing.join(', ')}` : 'unique WorkingDirectory match; literal env source, tmux session and launch mode inferred (values omitted)',
      ...(missing.length > 0 ? { fix: 'inspect the wrapper and pass --env and --session explicitly; verify launch mode separately' } : {}) },
  }
}

interface Options {
  json: boolean
  checkLatest?: boolean
  os: OS
  pluginDir: string
  /** True when --plugin-dir was given explicitly (autodetect must not override it). */
  pluginDirExplicit: boolean
  settingsPath: string
  /** True when --settings was given explicitly (never overridden by resolution). */
  settingsExplicit: boolean
  mcpPath?: string
  settingsLocalPath?: string
  envPath?: string
  envLoader?: 'unknown' | 'shell'
  userId?: string
  chatId?: string
  tmuxSession?: string
  queueJsonPath?: string
  fleet?: boolean
  fleetDir?: string
  noAutodetect?: boolean
  /** Installed state directory (has install.json). */
  stateDir?: string
  fix?: boolean
  /** Right after an installation: an absent session is expected. */
  notStarted?: boolean
}

interface Installation {
  stateDir: string
  agent: string
  settings: string
  envFile: string
  session: string
  pluginDir: string
  platform: string
}

function readInstallation(stateDir: string): Installation | null {
  const meta = parseJsonSafe(readFileSafe(join(stateDir, 'install.json')))
  if (!objectRecord(meta)) return null
  const text = (key: string): string => { const v = meta[key]; return typeof v === 'string' ? v : '' }
  const found = { stateDir, agent: text('agent'), settings: text('settings'), envFile: text('envFile'), session: text('session'), pluginDir: text('pluginDir'), platform: text('platform') }
  return isAbsolute(found.settings) && isAbsolute(found.envFile) && isAbsolute(found.pluginDir) && /^[a-z][a-z0-9_-]*$/.test(found.agent) && found.session === `channel-${found.agent}` ? found : null
}

/** The rendered wrapper hands this file to claude itself (quoted once or twice by the renderer). */
function launcherLoadsMcp(stateDir: string, mcpPath: string): boolean {
  const wrapper = readFileSafe(join(stateDir, 'channel-wrapper.sh'))?.replaceAll(/['"\\]/g, '') ?? ''
  return wrapper.includes(`--mcp-config ${mcpPath.replaceAll(/['"\\]/g, '')}`)
}

function realPath(path: string): string {
  try { return realpathSync(path) } catch { return resolve(path) }
}

/** Installations of this checkout: the given/current plugin directory, else the one the doctor itself belongs to. */
function findInstallations(opts: Options): Installation[] {
  const here = [opts.pluginDir, join(opts.pluginDir, 'plugin')]
  const isPlugin = here.some((dir) => existsSync(join(dir, 'src', 'server.ts')))
  const wanted = new Set((isPlugin || opts.pluginDirExplicit ? here : [resolve(import.meta.dir, '..', '..', '..', 'plugin')]).map(realPath))
  const root = join(homedir(), '.claude', 'channels')
  let names: string[]
  try { names = readdirSync(root).sort() } catch { return [] }
  return names.map((name) => readInstallation(join(root, name))).filter((i): i is Installation => i !== null && wanted.has(realPath(i.pluginDir)))
}

const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`
const doctorCommand = (stateDir: string, flags = ''): string => `bun ${shellQuote(import.meta.path)} --state-dir ${shellQuote(stateDir)}${flags}`

/** Fills the inputs from install.json. Explicit flags win. Returns the check to show, or a usage error. */
function adoptInstallation(opts: Options): { installation: Installation | null, check: Check | null } | { error: string } {
  const title = 'Installation found'
  let installation: Installation | null = null
  if (opts.stateDir !== undefined) {
    installation = readInstallation(opts.stateDir)
    if (installation === null) return { error: `--state-dir: no valid install.json in ${opts.stateDir}; install.sh creates it (usually in ~/.claude/channels/<agent>)` }
  } else if (opts.envPath !== undefined && installedLaunch(opts.envPath) !== null) {
    // install.sh / update.sh pass every input themselves.
    return { installation: readInstallation(dirname(resolve(opts.envPath))), check: null }
  } else if (!opts.noAutodetect && !opts.fleet && opts.envPath === undefined && opts.tmuxSession === undefined) {
    const found = findInstallations(opts)
    if (found.length > 1) {
      const list = found.map((i) => doctorCommand(i.stateDir)).join('; ')
      if (opts.fix) return { error: `--fix: several agents are installed, choose one with --state-dir: ${found.map((i) => i.stateDir).join(', ')}` }
      return { installation: null, check: { id: 'installation', title, status: 'skip', detail: `several agents are installed from this checkout; check each one: ${list}` } }
    }
    installation = found[0] ?? null
  }
  if (installation === null) return { installation: null, check: null }
  if (!opts.pluginDirExplicit || !existsSync(join(opts.pluginDir, 'src', 'server.ts'))) opts.pluginDir = installation.pluginDir
  opts.pluginDirExplicit = true
  if (!opts.settingsExplicit) opts.settingsPath = installation.settings
  opts.settingsExplicit = true
  const mcp = join(installation.stateDir, 'channel.mcp.json')
  if (opts.mcpPath === undefined && existsSync(mcp)) opts.mcpPath = mcp
  opts.envPath ??= installation.envFile
  opts.envLoader ??= 'shell'
  opts.tmuxSession ??= installation.session
  opts.noAutodetect = true
  return { installation, check: { id: 'installation', title, status: 'pass', detail: `agent ${installation.agent}, state directory ${installation.stateDir}` } }
}

/** --fix: the plugin's own script does the writing; the doctor reports what changed. */
function applyFix(installation: Installation): Check {
  const title = 'Automatic fix'
  const script = join(installation.pluginDir, 'scripts', 'display-defaults.ts')
  if (!existsSync(script)) return { id: 'fix', title, status: 'fail', detail: `${script} is missing: this checkout is older than the doctor`, fix: 'run update.sh, then repeat' }
  const files = [join(installation.stateDir, 'config.json'), installation.envFile, installation.settings]
  const before = files.map(readFileSafe)
  const child = spawnSync(process.execPath, [script, '--state-dir', installation.stateDir, '--hooks'], { encoding: 'utf8', timeout: 180_000, stdio: ['ignore', 'pipe', 'pipe'] })
  // stderr: stdout belongs to the report (--json).
  process.stderr.write(redact(`${child.stdout ?? ''}${child.stderr ?? ''}`))
  if (child.status !== 0) return { id: 'fix', title, status: 'fail', detail: 'the fix could not be applied; the reason is printed above', fix: 'remove that cause, then repeat' }
  const changed = files.filter((path, i) => readFileSafe(path) !== before[i])
  const restart = installation.platform === 'Darwin' ? `launchctl kickstart -k gui/$(id -u)/com.dashi-plugin.channel-${installation.agent}` : `sudo systemctl restart channel-${installation.agent}.service`
  return { id: 'fix', title, status: 'pass', detail: changed.length === 0 ? 'nothing to change; no restart needed'
    : `changed: ${changed.join(', ')}. If the channel is running, restart it to apply: ${restart}` }
}

function parseArgs(argv: string[]): Options | { error: string } {
  const opts: Options = {
    json: false,
    os: detectOS(),
    pluginDir: process.cwd(),
    pluginDirExplicit: false,
    settingsPath: join(homedir(), '.claude', 'settings.json'),
    settingsExplicit: false,
  }
  let err = ''
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    // Consume the next token as a flag value. A following token that itself
    // looks like a flag means the value was omitted (e.g. `--user --json`).
    const next = (): string => {
      const v = argv[i + 1]
      if (v === undefined || v.startsWith('--')) {
        err = `missing value for ${a}`
        return ''
      }
      i++
      return v
    }
    switch (a) {
      case '--check-latest':
        opts.checkLatest = true
        break
      case '--json':
        opts.json = true
        break
      case '--plugin-dir':
        // Resolve once: every downstream comparison (sameTree, .claude/
        // detection, unit matching) assumes an absolute path; a relative
        // `--plugin-dir plugin` broke two checks (fleet sweep, 2026-06-09).
        opts.pluginDir = resolve(next())
        opts.pluginDirExplicit = true
        break
      case '--settings':
        opts.settingsPath = next()
        opts.settingsExplicit = true
        break
      case '--no-autodetect':
        opts.noAutodetect = true
        break
      case '--mcp':
        opts.mcpPath = next()
        break
      case '--settings-local':
        opts.settingsLocalPath = next()
        break
      case '--env':
        opts.envPath = next()
        break
      case '--env-loader': {
        const loader = next()
        if (loader !== 'shell' && loader !== 'unknown') return { error: '--env-loader must be shell or unknown' }
        opts.envLoader = loader
        break
      }
      case '--user':
        opts.userId = next()
        break
      case '--chat':
        opts.chatId = next()
        break
      case '--session':
        opts.tmuxSession = next()
        break
      case '--queue-json':
        opts.queueJsonPath = next()
        break
      case '--state-dir':
        opts.stateDir = resolve(next())
        break
      case '--fix':
        opts.fix = true
        break
      case '--not-started':
        opts.notStarted = true
        break
      case '--fleet':
        opts.fleet = true
        break
      case '--fleet-dir':
        opts.fleetDir = next()
        break
      case '--help':
      case '-h':
        return { error: 'help' }
      default:
        return { error: `unknown argument: ${a}` }
    }
    if (err) return { error: err }
  }
  return opts
}

const USAGE = `doctor-dashi-plugin — migrate from the legacy gateway to the channel plugin safely.

Usage:
  bun skills/doctor-dashi-plugin/scripts/doctor.ts [options]

Options:
  --state-dir <path>       an installed agent (~/.claude/channels/<agent>): every
                           input below is read from its install.json. Without any
                           option the only installation of this checkout is used
  --fix                    switch on the terminal mirror and live progress where
                           the config does not mention them, register the hooks,
                           create the local webhook token. An explicit false is
                           kept; changed config and settings are backed up
  --not-started            the channel has not been started yet: an absent
                           session is expected, not a FAIL
  --plugin-dir <path>      plugin directory (default: cwd)
  --settings <path>        ~/.claude/settings.json to inspect
  --mcp <path>             project .mcp.json
  --settings-local <path>  project .claude/settings.local.json
  --env <path>             channel.env to inspect (allowlists)
  --env-loader <mode>      shell: known shell-loaded literal env; default unknown
  --user <id>              your numeric Telegram user id
  --chat <id>              a Telegram chat id to verify (group id is -100...)
  --session <name>         tmux channel session (e.g. channel-myagent)
  --queue-json <path>      a saved getUpdates JSON response to classify (409 / drain)
  --no-autodetect          do not infer --env/--session from systemd units or
                           ~/Library/LaunchAgents/*.plist (macOS requires an
                           exact WorkingDirectory match and literal wrapper inputs)
  --fleet                  multi-agent mode: discover channel-*.service units and
                           verify the five isolation invariants ACROSS agents
                           (docs/GUIDE.md section 14)
  --fleet-dir <path>       where to look for unit files (default: /etc/systemd/system)
  --check-latest           opt-in GET of the public upstream main manifest (5s timeout)
  --json                   machine-readable output
  -h, --help               this help

Read-only without --fix. Never restarts a service, never prints a secret.
INFO = your own choice or an expected state, not a problem.
Exit 0 = no FAIL, 1 = at least one FAIL, 2 = usage error.`

/** tmux target of exactly this session: a bare name also matches a sibling whose name starts with it. */
function exactSession(name: string): string {
  return /^[\w-]+$/.test(name) ? `=${name}:` : name
}

interface SessionProbe {
  cap: ProbeResult
  /** Socket that answered ('' = default, null = none). */
  socket: string | null
  /** tmux could not run at all: unknown, not «session dead». */
  unavailable: boolean
}

/**
 * Fleet convention since a migration: channel units run their tmux
 * session on a DEDICATED socket named after the session (`tmux -L
 * channel-<agent>`), so two Type=forking/launchd units never race on the
 * default socket and env never bleeds between agents. The default-socket probe
 * misses those sessions entirely (false «session not found» across the whole
 * Mac fleet, 2026-06-09): when it fails, retry on the known sockets. The REAL
 * socket of the matched unit goes first, its name can differ from the session.
 */
function probeSession(session: string, sockets: (string | undefined)[]): SessionProbe {
  const args = ['capture-pane', '-t', exactSession(session), '-p', '-S', '-200']
  const cap = probe('tmux', args)
  if (cap.code === 0) return { cap, socket: '', unavailable: false }
  if (cap.code === -1) return { cap, socket: null, unavailable: true }
  for (const socket of new Set([...sockets, session].filter((s): s is string => !!s))) {
    const other = probe('tmux', ['-L', socket, ...args])
    if (other.code === 0) return { cap: other, socket, unavailable: false }
  }
  return { cap, socket: null, unavailable: false }
}

/** The pane the mirror reads: an explicit one must exist, otherwise the plugin uses its own. */
function probeMirrorPane(config: Record<string, unknown> | null, envText: string | null, session: SessionProbe | null, name: string | undefined): DisplayInput['pane'] {
  if (session === null || name === undefined || session.unavailable) return null
  const mirror = config?.tmux_mirror
  const text = (key: string): string => { const v = objectRecord(mirror) ? mirror[key] : undefined; return typeof v === 'string' ? v : '' }
  const explicit = text('pane_target') || (envText === null ? '' : envValue(envText, 'JARVIS_PANE_TARGET') ?? '')
  const target = explicit || 'automatic: the terminal the plugin runs in'
  if (session.socket === null) return { state: 'not-started', target }
  if (!explicit) {
    const socketArgs = session.socket ? ['-L', session.socket] : []
    const panes = probe('tmux', [...socketArgs, 'list-panes', '-s', '-t', exactSession(name), '-F', '#{pane_id}'])
    const count = panes.code === 0 ? panes.stdout.split('\n').filter((line) => /^%\d+$/.test(line.trim())).length : 0
    return count === 0 ? null : count === 1 ? { state: 'ok', target } : { state: 'several', target: name }
  }
  const socket = text('socket_name')
  const found = probe('tmux', [...(socket ? ['-L', socket] : []), 'capture-pane', '-t', explicit, '-p'])
  return found.code === -1 ? null : { state: found.code === 0 ? 'ok' : 'missing', target }
}

async function gatherChecks(opts: Options, installation: Installation | null = null, first: Check[] = []): Promise<{ checks: Check[]; version: PluginVersionReport }> {
  const checks: Check[] = [...first]

  // Pre-flight: toolchain
  const claude = probe('claude', ['--version'])
  checks.push(
    claude.code === 0 || claude.stdout
      ? checkVersion('claude-version', 'Claude Code >= 2.1', claude.stdout || claude.stderr, MIN_CLAUDE)
      : {
          id: 'claude-version',
          title: 'Claude Code >= 2.1',
          status: 'fail',
          detail: 'claude CLI not found on PATH',
          fix: 'install Claude Code and log in with Anthropic Max',
        },
  )
  const bun = probe(process.execPath.endsWith('bun') ? process.execPath : 'bun', ['--version'])
  checks.push(
    bun.stdout
      ? checkVersion('bun-version', 'Bun >= 1.3.9', bun.stdout, MIN_BUN)
      : { id: 'bun-version', title: 'Bun >= 1.3.9', status: 'fail', detail: 'bun not found', fix: 'install bun' },
  )
  const tmux = probe('tmux', ['-V'])
  checks.push(
    tmux.stdout
      ? { id: 'tmux', title: 'tmux installed (TTY supervisor)', status: 'pass', detail: tmux.stdout.trim() }
      : { id: 'tmux', title: 'tmux installed (TTY supervisor)', status: 'fail', detail: 'tmux not found', fix: 'install tmux — the channel runs claude inside a tmux session' },
  )

  // Workspace placement (identity)
  // install.sh keeps the plugin and the workspace apart: the agent's identity comes from the recorded workspace.
  const installedIn = installation === null ? null : installedLaunch(installation.envFile)
  checks.push(installedIn === null ? checkWorkspacePlacement(opts.pluginDir)
    : { id: 'workspace-placement', title: 'Agent workspace', status: existsSync(installedIn.workspace) ? 'pass' : 'fail',
      detail: `the agent runs in ${installedIn.workspace} (recorded by install.sh)`, fix: 'restore this directory or run install.sh again with the right --workspace' })
  const claudeMd = findEnclosingClaudeMd(opts.pluginDir)
  const workspaceDir = claudeMd ? dirname(claudeMd) : null

  // Autodetect (P0): on a systemd host, find the unit whose WorkingDirectory /
  // workspace covers this plugin dir and fill in --env/--session so the
  // default flag-less run reaches full coverage. Explicit flags always win.
  let unitAgent: FleetAgent | null = null
  let launchAgent: LaunchDiscovery | null = null
  if (!opts.noAutodetect && opts.os === 'linux') {
    const unitDir = opts.fleetDir ?? '/etc/systemd/system'
    const agents = scanFleet(unitDir)
    unitAgent = matchAgentForPlugin(agents, opts.pluginDir)
    if (unitAgent) {
      // Adopt the unit's WorkingDirectory as the plugin dir (unless --plugin-dir
      // was explicit): running from the repo root otherwise resolves settings to
      // user-level and false-FAILs the gate (2026-06-10 self-FP). Must happen
      // BEFORE settings resolution below. NOTE (Codex Medium 2026-06-10): systemd
      // WorkingDirectory is the INITIAL cwd; if the live process cd'd elsewhere
      // the adopted dir could differ from the running copy. The `dev-vs-runtime`
      // check below independently compares this pluginDir against the actual
      // pgrep'd server cwd and WARNs on a mismatch, so an adopted-but-wrong dir
      // cannot silently pass as healthy.
      opts.pluginDir = resolveEffectivePluginDir(opts.pluginDir, opts.pluginDirExplicit, unitAgent.workingDirectory)
      const inferred: string[] = []
      if (!opts.envPath && unitAgent.envPath) {
        opts.envPath = unitAgent.envPath
        inferred.push('env')
      }
      if (!opts.tmuxSession) {
        opts.tmuxSession = unitAgent.sessionName ?? `channel-${unitAgent.name}`
        inferred.push('session')
      }
      checks.push({
        id: 'autodetect',
        title: 'Autodetect: systemd unit matched to this plugin',
        status: 'pass',
        detail: `unit channel-${unitAgent.name}${inferred.length > 0 ? ` — inferred: ${inferred.join(', ')}` : ' — all inputs were explicit'}`,
      })
    } else if (agents.length > 0) {
      checks.push({
        id: 'autodetect',
        title: 'Autodetect: systemd unit matched to this plugin',
        status: 'skip',
        detail: `${agents.length} channel unit(s) found but none matches this plugin dir — pass --env/--session explicitly`,
      })
    }
  }

  if (!opts.noAutodetect && opts.os === 'macos') {
    launchAgent = discoverLaunchd(opts.pluginDir)
    checks.push(launchAgent.check)
    if (!opts.envPath && launchAgent.envPath) opts.envPath = launchAgent.envPath
    if (!opts.tmuxSession && launchAgent.sessionName) opts.tmuxSession = launchAgent.sessionName
  }

  // Dev-copy vs runtime-copy divergence (lessons §1). The service runs the
  // RUNTIME copy; patching a different checkout silently does nothing. On a
  // fleet host several plugin servers run at once — match by CWD across ALL
  // of them ("first pgrep PID" compared another agent's server, 2026-06-09).
  let runtimeMatched = false
  const live = probe('pgrep', ['-f', 'bun.*src/server.ts'])
  const pids = live.stdout.trim().split(/\s+/).filter(Boolean)
  if (pids.length > 0) {
    const candidates: RuntimeCandidate[] = pids.map((p) => ({ pid: p, cwd: liveCwd(p, opts.os) }))
    const { match, others } = findMatchingRuntime(candidates, opts.pluginDir)
    runtimeMatched = match !== null
    checks.push(
      match
        ? { id: 'dev-vs-runtime', title: 'Inspected plugin matches a running copy', status: 'pass', detail: `runtime CWD ${match.cwd} (PID ${match.pid})${others > 0 ? `; ${others} other channel server(s) on this host` : ''}` }
        : {
            id: 'dev-vs-runtime',
            title: 'Inspected plugin matches a running copy',
            status: 'warn',
            detail: `${candidates.length} channel server(s) running, none from ${opts.pluginDir} — this agent's service is down or runs another checkout`,
            fix: 'if this agent should be live, check its service; if you are patching, remember the service runs ITS copy, not this one',
          },
    )
  }

  // Settings resolution (P0): hooks load from the session cwd's .claude/ —
  // prefer <plugin-dir>/.claude/settings.json unless --settings was explicit.
  let selectedIsHome = true
  if (!opts.settingsExplicit) {
    const resolved = resolveSettingsPath(opts.pluginDir, opts.settingsPath)
    opts.settingsPath = resolved.path
    selectedIsHome = resolved.source === 'home'
    checks.push({
      id: 'settings-source',
      title: 'Settings file selected',
      status: 'pass',
      detail: resolved.source === 'plugin-dir' ? `plugin-level ${resolved.path} (session cwd layout)` : `user-level ${resolved.path} (no plugin-level settings.json found)`,
    })
  } else {
    selectedIsHome = resolve(opts.settingsPath) === resolve(join(homedir(), '.claude', 'settings.json'))
  }

  // Channel hooks in the USER-level file fire in every agent session on the
  // host (fleet invariant a) — checked always now, not only under --fleet.
  checks.push(checkSharedSettingsClean(readFileSafe(join(homedir(), '.claude', 'settings.json')), selectedIsHome))

  // No env source at all (launchd host, no matching unit, no --env): the
  // env-dependent checks below (webhook bind, env mode, allowlist, profile)
  // silently don't run — leave a breadcrumb instead of false confidence.
  if (!opts.envPath) {
    checks.push({
      id: 'env-unknown',
      title: 'Channel env located',
      status: 'skip',
      detail: 'no channel.env found (no --env or unambiguous service/wrapper env source) — effective config, webhook bind, allowlists and hook profile have incomplete coverage',
      fix: 'pass --env <channel.env path> to enable the env-dependent checks',
    })
  }

  // Resolve the same config path and diagnostic fields as runtime before checks.
  const envText = opts.envPath ? readFileSafe(opts.envPath) : null
  // An install.sh installation is launched from its workspace with config.json pinned by the wrapper.
  const launch = installedLaunch(opts.envPath)
  const effective = resolveDoctorConfig(envText, homedir(), undefined, launch?.workspace ?? opts.pluginDir, opts.envLoader, launch?.configFile)
  checks.push(effective.check)
  const stateConfig = effective.config
  // Same verdict as update.sh: the runtime's loadConfig under the launcher env (#167).
  const runtimeVerdict = launch === null ? null : runConfigProbe(opts.pluginDir, launch.stateDir)
  const envLabel = opts.envPath ?? '<channel env file>'
  if (runtimeVerdict !== null && 'unverified' in runtimeVerdict) {
    // Never fall back to the static reading here: the updater refuses in this state.
    checks.push({
      id: 'owner-id-configured', title: 'Owner ID configured',
      status: 'warn',
      detail: `owner ID unverified: the runtime config check could not run under the installed launcher env (${runtimeVerdict.unverified}); update.sh refuses in this state`,
      fix: 'restore the recorded workspace and plugin dependencies, and run doctor as the account that owns the installation; then rerun doctor',
    })
  } else if (runtimeVerdict !== null) {
    const configPath = runtimeVerdict.configPath ?? effective.configPath
    checks.push({
      id: 'owner-id-configured', title: 'Owner ID configured',
      status: runtimeVerdict.ok ? 'pass' : 'fail',
      detail: runtimeVerdict.ok ? 'the runtime config loader accepts the owner allowlist under the installed launcher env'
        : `the runtime config loader refuses startup under the installed launcher env (${runtimeVerdict.reason}); implicit owner access has been removed`,
      fix: runtimeVerdict.reason === 'unreadable' ? `make ${configPath} a readable JSON object`
        : runtimeVerdict.reason === 'token' ? `set TELEGRAM_BOT_TOKEN in ${envLabel}`
          : ownerFixHint(configPath, envLabel),
    })
  } else checks.push({
    id: 'owner-id-configured', title: 'Owner ID configured',
    status: stateConfig === null ? 'warn' : Array.isArray(stateConfig.allowed_user_ids) && stateConfig.allowed_user_ids.length > 0 ? 'pass' : 'fail',
    detail: stateConfig === null ? 'effective config unavailable — owner ID coverage unverified'
      : Array.isArray(stateConfig.allowed_user_ids) && stateConfig.allowed_user_ids.length > 0
        ? 'effective owner user allowlist is configured'
        : 'owner ID absent or empty; runtime refuses startup; implicit owner access has been removed',
    fix: stateConfig === null
      ? 'set allowed_user_ids in the selected config.json or TELEGRAM_ALLOWED_USER_IDS to positive Telegram owner user IDs; resolve config-source first if coverage is unverified'
      : ownerFixHint(effective.configPath, envLabel),
  })
  const profile = selectHookProfile(stateConfig)
  const flag = (key: string): boolean | null => {
    const block = stateConfig?.[key]
    return objectRecord(block) && typeof block.enabled === 'boolean' ? block.enabled : null
  }
  const gateEnabled = flag('permission_gate')
  const askEnabled = flag('ask_user_question')
  const unitBypass = unitAgent ? unitAgent.bypassPermissions : launchAgent?.bypassPermissions ?? null

  // settings.json hooks + token leak
  const settings = parseJsonSafe(readFileSafe(opts.settingsPath))
  let gateRegistered = false
  if (settings == null) {
    checks.push({
      id: 'settings-readable',
      title: 'settings.json readable',
      status: 'warn',
      detail: `could not read/parse ${opts.settingsPath}`,
      fix: 'pass --settings <path> to the agent settings.json',
    })
    if (gateEnabled === true) {
      checks.push({
        id: 'permission-gate',
        title: 'Permission gate (interactive Allow/Deny)',
        status: 'warn',
        detail: 'permission_gate.enabled=true but settings.json is unreadable — gate hook registration unverified; incomplete coverage',
        fix: 'make the effective settings.json readable, then re-run',
      })
    }
  } else {
    checks.push(...checkSettingsHooks(settings, profile))
    const gateChecks = checkPermissionGate(settings, existsSync, unitBypass, gateEnabled, askEnabled)
    // Policy/endpoint checks apply only to an actual opt-in gate hook.
    gateRegistered = ((settings as SettingsPermShape)?.hooks?.PreToolUse ?? []).some((e) => e.marker === GATE_MARKER)
    checks.push(...gateChecks)
  }

  const session = opts.tmuxSession ? probeSession(opts.tmuxSession, [unitAgent?.sockets[0], launchAgent?.sockets[0]]) : null
  const fixCommand = installation === null ? null : doctorCommand(installation.stateDir, ' --fix')
  const file = effective.file ?? {}
  // Recipient, policy and password as the runtime itself resolves them; an installed agent is never second-guessed.
  const runtimeAnswer = runtimeVerdict !== null && 'ok' in runtimeVerdict ? runtimeVerdict : null
  const facts = runtimeVerdict !== null ? runtimeAnswer?.displays ?? null : stateConfig === null ? null
    : displayFactsOf(opts.pluginDir, stateConfig, envText === null ? null : envValue(envText, 'CLAUDE_WORKSPACE_DIR'), launch?.workspace ?? opts.pluginDir)
  const [mirrorHooks, ...mirrorView] = checkMirror(stateConfig, settings)
  const liveState = parseJsonSafe(readFileSafe(join(effective.stateDir, 'live-progress.json')))
  checks.push(mirrorHooks!, ...checkDisplays({
    config: stateConfig === null ? null : { ...stateConfig, tmux_mirror: file.tmux_mirror, live_progress: file.live_progress },
    settings,
    webhookToken: runtimeAnswer?.webhookToken ?? (envText === null ? null : !!envValue(envText, 'TELEGRAM_WEBHOOK_TOKEN')),
    liveKillSwitch: /^(0|false|no|off)$/i.test(envText === null ? '' : envValue(envText, 'TELEGRAM_LIVE_PROGRESS') ?? ''),
    liveSwitchedOff: objectRecord(liveState) && liveState.switched_off === true,
    facts,
    configPath: runtimeAnswer?.configPath ?? effective.configPath,
    pane: probeMirrorPane(stateConfig, envText, session, opts.tmuxSession),
    fixCommand,
  }), ...mirrorView)
  // A known installation: one command registers every channel hook.
  if (fixCommand !== null) {
    for (const c of checks) {
      if (c.status === 'warn' && (/^hook-/.test(c.id) || c.id === 'channel-reminder-hook' || c.id === 'mirror-hooks' || (c.id === 'settings-readable' && !existsSync(opts.settingsPath)))) c.fix = fixCommand
    }
  }

  // Permission policy lint (P1): the file the gate actually reads — path from
  // the gate hook command, else the workspace convention.
  if (gateRegistered) {
    const gateEntry = ((settings as SettingsPermShape)?.hooks?.PreToolUse ?? []).find((e) => e.marker === GATE_MARKER)
    const gateCmd = gateEntry ? entryCommands(gateEntry).join('\n') : ''
    const policyPath =
      extractEnvAssignment(gateCmd, 'TELEGRAM_PERMISSION_POLICY_PATH') ??
      (workspaceDir ? join(workspaceDir, 'chats', 'permission-policy.yaml') : null)
    if (policyPath) {
      checks.push(...checkPermissionPolicy(readFileSafe(policyPath), policyPath))
    }
    // The unit must run bypassPermissions when the gate is the sole authority.
    if (unitAgent) {
      checks.push(
        unitAgent.bypassPermissions
          ? { id: 'unit-permission-mode', title: 'Unit runs --permission-mode bypassPermissions', status: 'pass', detail: `channel-${unitAgent.name} ExecStart carries the flag` }
          : { id: 'unit-permission-mode', title: 'Unit runs --permission-mode bypassPermissions', status: 'warn', detail: `gate is registered but channel-${unitAgent.name} ExecStart does not carry --permission-mode bypassPermissions`, fix: 'without bypassPermissions native prompts still render in the unwatched pane and wedge the session' },
      )
    }
  }

  // Multichat lint (P1): only when the workspace uses chats/policy.yaml.
  const chatPolicyPath = facts?.policy?.path ?? (workspaceDir ? join(workspaceDir, 'chats', 'policy.yaml') : null)
  if (chatPolicyPath !== null) {
    const chatsDir = dirname(chatPolicyPath)
    const policyText = readFileSafe(chatPolicyPath)
    if (policyText !== null) {
      const policies = extractChatPolicies(policyText)
      checks.push(checkMultichatMirror(policies))
      let dirIds: string[] = []
      try {
        dirIds = readdirSync(chatsDir).filter((d) => /^-?\d+$/.test(d))
      } catch {
        /* unreadable chats dir — dir consistency is simply not checkable */
      }
      checks.push(checkMultichatDirs((policies ?? []).map((p) => p.id), dirIds))
      checks.push(checkSpawnChatShell(readFileSafe(join(opts.pluginDir, 'scripts', 'spawn-chat-shell.sh'))))
    }
  }

  // Webhook bind (P0, security): the hook webhook must listen on loopback only.
  const webhookCfg = stateConfig?.webhook
  const webhookPort = objectRecord(webhookCfg) && typeof webhookCfg.port === 'number' ? String(webhookCfg.port) : null
  let parsedListeners: Listener[] | null = null
  if (webhookPort) {
    let listenersText: string | null = null
    const ss = probe('ss', ['-ltn'])
    if (ss.code === 0 && ss.stdout) {
      listenersText = ss.stdout
    } else {
      const lsof = probeLsof(opts.os, ['-nP', '-iTCP', '-sTCP:LISTEN'])
      if (lsof.code === 0 && lsof.stdout) listenersText = lsof.stdout
    }
    parsedListeners = listenersText == null ? null : parseListeners(listenersText)
    const bind = checkWebhookBind(webhookPort, parsedListeners)
    checks.push(opts.notStarted && bind.status === 'warn' ? { ...bind, status: 'info', detail: `port ${webhookPort} opens when the channel starts` } : bind)
  }

  // Only configured/registered gates need a permission endpoint. Autonomous
  // bypass sessions must not fail because an unused confirm endpoint is down.
  const gateRequired = gateRegistered || gateEnabled === true
  if (gateRequired) {
    checks.push(checkPermissionEndpoint(true, webhookPort, parsedListeners, healthHttpProbe))
  }

  // Env file privacy (P0, security): the bot token lives here.
  if (opts.envPath) {
    let mode: number | null = null
    try {
      mode = statSync(opts.envPath).mode
    } catch {
      mode = null
    }
    checks.push(checkEnvFileMode(mode, opts.envPath))
  }

  // comms consistency (.mcp.json vs settings.local.json) — distinguish a missing
  // file from one present but unparseable (a malformed .mcp.json is itself a
  // bug). Defaults to the plugin-dir copies when no flags are given, so the
  // silent-after-restart landmine is caught by the flag-less run too.
  const mcpPath = opts.mcpPath ?? (existsSync(join(opts.pluginDir, '.mcp.json')) ? join(opts.pluginDir, '.mcp.json') : undefined)
  const settingsLocalPath = opts.settingsLocalPath ?? (existsSync(join(opts.pluginDir, '.claude', 'settings.local.json')) ? join(opts.pluginDir, '.claude', 'settings.local.json') : undefined)
  if (mcpPath || settingsLocalPath) {
    const mcpRaw = readFileSafe(mcpPath ?? '')
    const slRaw = readFileSafe(settingsLocalPath ?? '')
    if (mcpPath && mcpRaw !== null && parseJsonSafe(mcpRaw) === null) {
      checks.push({ id: 'comms-consistency', title: 'MCP comms servers enabled consistently', status: 'fail', detail: `${mcpPath} is present but not valid JSON`, fix: 'fix the .mcp.json syntax' })
    } else if (launch !== null && mcpPath === join(launch.stateDir, 'channel.mcp.json') && launcherLoadsMcp(launch.stateDir, mcpPath)) {
      checks.push({ id: 'comms-consistency', title: 'MCP comms servers enabled consistently', status: 'pass', detail: `the launcher passes ${mcpPath} with --mcp-config, so no project allowlist is needed` })
    } else {
      checks.push(checkCommsConsistency(parseJsonSafe(mcpRaw), parseJsonSafe(slRaw)))
    }
  }

  // Effective allowlists include file values, runtime defaults and env overrides.
  if (stateConfig !== null) {
    const list = (key: string): string[] | null => Array.isArray(stateConfig[key]) ? stateConfig[key].map(String) : null
    checks.push(allowlistCheck('allowlist-user', 'Telegram user allowlist', 'TELEGRAM_ALLOWED_USER_IDS', list('allowed_user_ids'), opts.userId))
    checks.push(allowlistCheck('allowlist-chat', 'Telegram chat allowlist', 'TELEGRAM_ALLOWED_CHAT_IDS', list('allowed_chat_ids'), opts.chatId ?? opts.userId))
  } else {
    checks.push({ id: 'allowlist-user', title: 'Telegram access coverage', status: 'warn', detail: 'effective config unavailable — user and chat membership unverified', fix: 'resolve config-source first, then re-run with --user (and --chat for a group)' })
  }
  checks.push(checkProgressSurfaces(stateConfig))

  // Telegram queue (409 / drain) from a saved getUpdates response
  if (opts.queueJsonPath) {
    const raw = readFileSafe(opts.queueJsonPath)
    const parsed = parseJsonSafe(raw)
    if (parsed == null) {
      checks.push({ id: 'telegram-queue', title: 'Telegram getUpdates has a single consumer', status: 'warn', detail: `could not read/parse ${opts.queueJsonPath}` })
    } else {
      checks.push(classifyQueue(parsed))
    }
  }

  // Fleet (multi-agent) invariants — cross-agent collisions invisible to the
  // single-agent checks above. The shared-settings probe always reads the
  // USER-level file (the one that fires in every session), regardless of
  // where --settings points.
  if (opts.fleet) {
    const agents = scanFleet(opts.fleetDir ?? '/etc/systemd/system')
    checks.push(...checkFleet(agents, readFileSafe(join(homedir(), '.claude', 'settings.json'))))
  }

  // live session state (crash loop / auth / welcome hang / listening)
  if (opts.tmuxSession && session !== null) {
    // The process checks below inspect the socket that answered.
    const { cap, socket: liveSocket, unavailable: tmuxUnavailable } = session
    const text = `${cap.stdout}\n${cap.stderr}`
    if (tmuxUnavailable) {
      checks.push({ id: 'live-session', title: `Channel session ${opts.tmuxSession} alive`, status: 'skip', detail: 'tmux is not available to the doctor (not installed, not on PATH, or not permitted) — the session cannot be inspected' })
    } else if (cap.code !== 0 && opts.notStarted) {
      checks.push({ id: 'live-session', title: `Channel session ${opts.tmuxSession}`, status: 'info', detail: 'not started yet; start it, then run the doctor again without --not-started' })
    } else if (cap.code !== 0 || detectCrashLoop(text)) {
      checks.push({ id: 'live-session', title: `Channel session ${opts.tmuxSession} alive`, status: 'fail', detail: detectCrashLoop(text) ? 'tmux server gone — crash loop (claude exits, supervisor relaunches)' : 'tmux session not found', fix: 'stop the service, run claude by hand with a TTY to read the real error, fix it, then start' })
    } else if (detectAuthExpired(cap.stdout)) {
      checks.push({ id: 'auth', title: 'Claude Code authenticated', status: 'fail', detail: 'session shows a /login or 401 prompt', fix: 'attach the tmux session and run /login under Anthropic Max' })
    } else if (detectWelcomeHang(cap.stdout)) {
      checks.push({ id: 'welcome-hang', title: 'Channel past the welcome prompts', status: 'fail', detail: 'a welcome prompt is on screen — the channel has not started', fix: 'attach the tmux session and press Enter through the welcome prompts' })
    } else if (detectListening(cap.stdout)) {
      checks.push({ id: 'live-session', title: `Channel session ${opts.tmuxSession} listening`, status: 'pass', detail: 'live marker present' })
    } else {
      checks.push({ id: 'live-session', title: `Channel session ${opts.tmuxSession} listening`, status: 'warn', detail: 'no welcome prompt and no live marker in view — the marker may have scrolled out', fix: 'send the bot a test message; expect the reaction flow 👀 → ⚙️ → ✅' })
    }

    // Process-level checks: duplicate claude, missing dev-channels flag, dead plugin, port owner, MCP log.
    const channelMcp = mcpPath ? parseJsonSafe(readFileSafe(mcpPath)) : null
    const serverName = channelServerName(channelMcp)
    if (tmuxUnavailable) {
      // An unavailable probe tool is SKIP everywhere: unknown is not «broken».
      checks.push(...skipChannelProcessChecks('tmux is not available to the doctor — the channel processes cannot be located'))
      checks.push(checkMcpLog(null, serverName))
    } else if (liveSocket !== null) {
      const sockArgs = liveSocket === '' ? [] : ['-L', liveSocket]
      const panes = probe('tmux', [...sockArgs, 'list-panes', '-a', '-F', '#{pane_pid}'])
      const panePids = panes.code === 0 ? panes.stdout.split('\n').filter((l) => /^\d+$/.test(l.trim())).map((l) => Number(l.trim())) : null
      const ps = probe('ps', ['-axo', 'pid=,ppid=,lstart=,args='])
      const procs = ps.code === 0 ? parsePsOutput(ps.stdout) : null
      let listenerPids: number[] | null = null
      if (webhookPort) {
        const owners = probeLsof(opts.os, ['-nP', `-iTCP:${webhookPort}`, '-sTCP:LISTEN', '-Fp'])
        const pids = parseLsofPids(owners.stdout)
        // lsof prints nothing for other users' processes: use the plain listener list before claiming "nobody listens".
        // A missing lsof (code -1) cannot name an owner at all: SKIP, whatever the listener list says.
        if (owners.code === -1) listenerPids = null
        else listenerPids = pids.length > 0 ? pids : parsedListeners?.some((l) => l.port === webhookPort) === false ? [] : null
      }
      checks.push(...checkChannelProcesses({ panePids, procs, serverName, serverScript: channelServerScript(channelMcp), webhookPort, listenerPids }))
      // The MCP log counts only when it is this project's and newer than the running claude.
      const startTimes = panePids && procs ? findChannelClaudes(panePids, procs).map((c) => new Date(c.started).getTime()).filter((n) => Number.isFinite(n)) : []
      const notBefore = startTimes.length > 0 ? Math.min(...startTimes) : null
      const logFile = serverName ? findLatestMcpLog(mcpLogRoots(opts.os, homedir()), serverName, workspaceDir ?? opts.pluginDir, notBefore) : null
      checks.push(checkMcpLog(logFile ? readFileSafe(logFile) : null, serverName))
    }
  }

  const version = await pluginVersionReport(opts.pluginDirExplicit || unitAgent !== null || launchAgent?.wrapperPath != null || runtimeMatched ? opts.pluginDir : null, opts.checkLatest === true)
  checks.unshift(versionCheck(version))
  return { checks, version }
}

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2))
  if ('error' in parsed) {
    if (parsed.error === 'help') {
      process.stdout.write(USAGE + '\n')
      process.exit(0)
    }
    process.stderr.write(`${parsed.error}\n\n${USAGE}\n`)
    process.exit(2)
  }
  const usage = (error: string): never => {
    process.stderr.write(`${error}\n`)
    process.exit(2)
  }
  const adopted = adoptInstallation(parsed)
  if ('error' in adopted) return usage(adopted.error)
  const first = adopted.check === null ? [] : [adopted.check]
  if (parsed.fix) {
    if (adopted.installation === null) return usage('--fix needs an installation made by install.sh: pass --state-dir ~/.claude/channels/<agent>')
    first.push(applyFix(adopted.installation))
  }
  const { checks, version } = await gatherChecks(parsed, adopted.installation, first)
  // Redact at the single output boundary so BOTH the text and JSON paths are safe.
  const safe = checks.map(redactCheck)
  if (parsed.json) {
    process.stdout.write(JSON.stringify({ os: parsed.os, summary: worstStatus(safe), version: JSON.parse(redact(JSON.stringify(version))) as unknown, checks: safe }, null, 2) + '\n')
  } else {
    process.stdout.write(renderReport(safe) + '\n')
  }
  process.exit(checks.some((c) => c.status === 'fail') ? 1 : 0)
}

if (import.meta.main) await main()
