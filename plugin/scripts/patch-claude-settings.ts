#!/usr/bin/env bun
// Idempotently patch a Claude Code per-agent settings.json with the five
// hook entries that route to plugin/scripts/post-hook.ts.
//
// Hard invariants:
//   * Never write the bearer token. The hook command pulls
//     TELEGRAM_WEBHOOK_TOKEN from the agent's process env at runtime.
//   * Preserve unrelated keys and existing hook entries.
//   * Stable marker — `hooks[event][].marker = "dashi-channel-hook"` — lets
//     re-runs replace the previous entry instead of duplicating.
//   * Atomic write through a temp file in the same dir so a partial write
//     cannot corrupt settings.json.
//
// CLI:
//   bun scripts/patch-claude-settings.ts \
//     --settings /path/to/settings.json \
//     --chat-id 123456789 \
//     --webhook-url http://127.0.0.1:8089/hooks/agent \
//     [--agent-id dashi-channel] \
//     [--helper /abs/path/to/post-hook.ts]

import { readFileSync, writeFileSync, renameSync, existsSync, unlinkSync } from 'fs'
import { homedir } from 'os'
import { basename, dirname, join, normalize, resolve as pathResolve } from 'path'
import { fileURLToPath } from 'url'

import { bootEnv } from '../src/preboot-env.js'
import { parseLivePhraseTopics } from '../src/config.js'
import { LIVE_STEP_TOOLS, TASK_TOOLS } from '../src/hooks/live-tool-feeder.js'

const MARKER = 'dashi-channel-hook'
// Permission-gate PreToolUse hook (2026-06-09). Distinct marker so it
// installs/updates alongside the notification-mirror hook without either
// clobbering the other. Only added when --permission-gate-helper is given.
const GATE_MARKER = 'dashi-permission-gate-hook'
// Channel-reminder UserPromptSubmit hook (2026-06-12). Distinct marker so it
// installs/updates alongside the notification-mirror hook. Re-injects the
// Telegram-bridge reply discipline on every turn (the MCP server states it
// only once at session start; agents forget over a long session). On-by-
// default: parseArgs defaults --reminder-helper to the sibling script, so a
// plain install wires it without an opt-in flag.
const REMINDER_MARKER = 'dashi-channel-reminder-hook'
// PermissionRequest hook: sends the dialogs Claude Code itself raises to the
// owner's Telegram chat through the permission-gate relay. Distinct marker;
// lives on its own event, so it is handled apart from HOOK_EVENTS below.
// Unlike the PreToolUse gate it asks nothing of its own. Once registered it
// survives a plain re-run (update.sh re-registers the standard hooks without
// flags); only --no-permission-request removes it.
const PERMISSION_REQUEST_MARKER = 'dashi-permission-request-hook'
const PERMISSION_REQUEST_EVENT = 'PermissionRequest'
const DEFAULT_PERMISSION_REQUEST_TIMEOUT_MS = 300_000
// The hook script aborts its own wait 5 s after the requested wait; Claude
// Code's `timeout` (seconds) sits another 15 s above that, so the script
// always answers (deny) before it would be killed without an answer.
const PERMISSION_REQUEST_SCRIPT_MARGIN_MS = 5_000
const PERMISSION_REQUEST_SETTINGS_MARGIN_S = 15
// The directory of this patcher and of the hook scripts it registers. An entry
// without our marker is ours only when it runs a script by its exact path:
// here, or the one this run registers. A file name alone says nothing, other
// people's hooks may well be called the same.
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const POST_HOOK = 'post-hook.ts'
const REMINDER_HOOK = 'channel-reminder.ts'
const GATE_HOOK = 'permission-gate-hook.ts'
const PERMISSION_REQUEST_HOOK = 'permission-request-hook.ts'
// Nine digits: the hook reads no more, and setTimeout ends at 2^31-1 ms.
const MAX_PERMISSION_REQUEST_TIMEOUT_MS = 999_999_999
// Live-message feeders (the "work progress" message). Distinct marker so the
// narrow notification feeders above stay exactly as they were and the wide-
// feeder warning can tell a scoped live feeder from an old `.*` install.
// Only added with --live-progress (or live_progress.enabled in the plugin
// config); every entry is `async` so a tool call never waits for the feeder.
const LIVE_MARKER = 'dashi-live-progress-hook'

// The script an entry with each of our markers runs.
const SCRIPT_BY_MARKER: ReadonlyMap<string, string> = new Map([
  [MARKER, POST_HOOK],
  [REMINDER_MARKER, REMINDER_HOOK],
  [GATE_MARKER, GATE_HOOK],
  [PERMISSION_REQUEST_MARKER, PERMISSION_REQUEST_HOOK],
  [LIVE_MARKER, POST_HOOK],
])

// All hook events we TOUCH — we filter our own (marker / legacy / gate) entries
// out of each and rebuild. PreToolUse is iterated so the permission-gate hook
// still installs there, even though it no longer carries a notification feeder.
const HOOK_EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'SessionEnd',
  'Stop',
] as const

// Events that carry only live-message feeders. We strip our own entries (the
// live marker, nothing else) from them on every run, so a run without the
// flag removes a previous registration.
const LIVE_ONLY_EVENTS = ['PreCompact', 'MessageDisplay', 'PostToolUseFailure'] as const

type HookEvent = (typeof HOOK_EVENTS)[number] | (typeof LIVE_ONLY_EVENTS)[number]

// Tools that become a step of the live message, plus every MCP tool (the
// channel's own reply tools close a segment). Reads and lookups (Read / Grep /
// Glob / ToolSearch) are left out on purpose: they are the bulk of tool calls
// and never make a step, so they must not spawn a feeder process.
const LIVE_PRE_MATCHER = [...LIVE_STEP_TOOLS, 'mcp__.*'].join('|')
// PostToolUse already has the synchronous task feeder for the three task
// tools; the live feeder covers the rest so no tool fires two feeders.
const LIVE_POST_MATCHER = [...LIVE_STEP_TOOLS.filter(
  (t) => !(TASK_TOOLS as ReadonlyArray<string>).includes(t),
), 'mcp__.*'].join('|')

// The live phrase says «reading a file» as well, so it needs the lookups that
// the live message leaves out. Registered only with live_phrase.enabled.
const PHRASE_EXTRA_TOOLS = ['Read', 'Grep', 'Glob'] as const

// NARROW canonical notification-feeder set (2026-07-09). The feeder spawns a
// `bun` process + HTTP POST for every event it fires on; a `.*` PreToolUse /
// PostToolUse feeder therefore paid that cost on EVERY tool call — far too much
// on a 7.8 GB VPS, and the status/progress surfaces that once consumed the
// per-tool stream are disabled. The surfaces still in use (pinned context HUD +
// task mirror) need only: session lifecycle (SessionStart / SessionEnd),
// per-turn context refresh (UserPromptSubmit / Stop), and the task tools
// (PostToolUse scoped to TaskCreate|TaskUpdate|TodoWrite).
const FEEDER_EVENTS: ReadonlySet<HookEvent> = new Set<HookEvent>([
  'SessionStart',
  'UserPromptSubmit',
  'PostToolUse',
  'SessionEnd',
  'Stop',
])

// Claude Code hook matchers accept `|`-separated EXACT tool names. Scoping the
// PostToolUse feeder to the three task tools is what keeps the feeder off the
// hot path (Bash/Read/Edit/… no longer fire it).
const MATCHER_BY_EVENT: Partial<Record<HookEvent, string>> = {
  PostToolUse: 'TaskCreate|TaskUpdate|TodoWrite',
}

export interface PatchOptions {
  readonly settingsPath: string
  readonly chatId: string
  readonly webhookUrl: string
  readonly agentId?: string
  readonly helperPath: string
  /** When set, also register the permission-gate PreToolUse hook pointing at
   *  this helper (scripts/permission-gate-hook.ts). */
  readonly permissionGateHelperPath?: string
  /** Optional explicit policy path for the gate hook (TELEGRAM_PERMISSION_POLICY_PATH). */
  readonly policyPath?: string
  /** When set, register the channel-reminder UserPromptSubmit hook pointing at
   *  this helper (scripts/channel-reminder.ts). Defaulted by the CLI. */
  readonly reminderHelperPath?: string
  /** The RESOLVED plugin state root, baked into the reminder hook command as
   *  inline TELEGRAM_STATE_DIR (review 2026-07-10 fix-loop #5). Without it the
   *  hook process often has no TELEGRAM_* env at all (default installs don't
   *  export it; multichat sessions strip it) and would silently never find
   *  the autonomy registry the MCP tool writes. Defaulted by the CLI from
   *  env.TELEGRAM_STATE_DIR ?? ~/.claude/channels/dashi-telegram-canary. */
  readonly reminderStateDir?: string
  /** When set, register the PermissionRequest hook pointing at this helper
   *  (scripts/permission-request-hook.ts). */
  readonly permissionRequestHelperPath?: string
  /** How long the hook waits for the owner's press; default 300000. The
   *  plugin clamps it to permission_gate.timeout_ms. */
  readonly permissionRequestTimeoutMs?: number
  /** Remove a previously registered PermissionRequest hook. */
  readonly removePermissionRequest?: boolean
  /** Register the live-message step feeders: scoped async PreToolUse and
   *  PostToolUse entries plus PreCompact. Off unless asked for. */
  readonly liveProgress?: boolean
  /** Register the feeders of the live phrase: the same scoped async PreToolUse
   *  and PostToolUse entries, with Read / Grep / Glob on top, and PreCompact. */
  readonly livePhrase?: boolean
  readonly livePhraseTopics?: boolean
  /** Baked into the reminder command together with livePhrase: the config file
   *  the plugin reads, when it is not <state dir>/config.json. */
  readonly reminderConfigFile?: string
  /** EXPERIMENTAL. The MessageDisplay feeder (sentences between the steps):
   *  `true` registers it, `false` removes it, absent keeps an earlier explicit
   *  opt-in (our own MessageDisplay entry already in the settings) and never
   *  adds one. Only with liveProgress. Not part of the release: a sentence may
   *  reach the plugin after the step it precedes. */
  readonly liveSentences?: boolean
}

interface HookEntry {
  marker?: string
  matcher?: string
  hooks: Array<{ type: 'command'; command: string; timeout?: number; async?: boolean }>
  [k: string]: unknown
}

interface SettingsShape {
  hooks?: Partial<Record<HookEvent | typeof PERMISSION_REQUEST_EVENT, HookEntry[] | undefined>>
  [k: string]: unknown
}

function buildCommand(opts: PatchOptions): string {
  // Single-quote env exports — the host shell (zsh/bash) keeps them literal
  // so a token-shaped chat id can't trigger expansion.
  const envParts: string[] = [
    `TELEGRAM_HOOK_CHAT_ID='${opts.chatId.replace(/'/g, "'\\''")}'`,
  ]
  if (opts.agentId) {
    envParts.push(
      `TELEGRAM_HOOK_AGENT_ID='${opts.agentId.replace(/'/g, "'\\''")}'`,
    )
  }
  envParts.push(
    `TELEGRAM_WEBHOOK_URL='${opts.webhookUrl.replace(/'/g, "'\\''")}'`,
  )
  return `${envParts.join(' ')} bun '${opts.helperPath.replace(/'/g, "'\\''")}'`
}

function buildEntryFor(event: HookEvent, opts: PatchOptions): HookEntry {
  const entry: HookEntry = {
    marker: MARKER,
    hooks: [{ type: 'command', command: buildCommand(opts) }],
  }
  const matcher = MATCHER_BY_EVENT[event]
  if (matcher !== undefined) entry.matcher = matcher
  return entry
}

function buildLiveEntry(opts: PatchOptions, matcher?: string): HookEntry {
  // The source mark makes the plugin hand these events to the live message
  // only: they never reach the classic status bubble or progress card.
  const command = `TELEGRAM_HOOK_SOURCE='live' ${buildCommand(opts)}`
  const entry: HookEntry = {
    marker: LIVE_MARKER,
    hooks: [{ type: 'command', command, async: true }],
  }
  if (matcher !== undefined) entry.matcher = matcher
  return entry
}

function sq(v: string): string {
  return `'${v.replace(/'/g, "'\\''")}'`
}

// Origin (scheme://host:port) of the webhook URL — the gate hook appends its
// own /hooks/permission/request path, so we hand it the bare origin.
function webhookOrigin(webhookUrl: string): string {
  try {
    const u = new URL(webhookUrl)
    return `${u.protocol}//${u.host}`
  } catch {
    return webhookUrl
  }
}

// PreToolUse command for the permission-gate hook. The bearer token is NOT
// written here — the gate hook reads TELEGRAM_WEBHOOK_TOKEN from the agent's
// runtime env, same invariant as the notification hook.
function buildGateCommand(opts: PatchOptions): string {
  const helper = opts.permissionGateHelperPath!
  const envParts: string[] = [
    `CHAT_ID=${sq(opts.chatId)}`,
    `TELEGRAM_WEBHOOK_URL=${sq(webhookOrigin(opts.webhookUrl))}`,
  ]
  if (opts.policyPath) envParts.push(`TELEGRAM_PERMISSION_POLICY_PATH=${sq(opts.policyPath)}`)
  return `${envParts.join(' ')} bun ${sq(helper)}`
}

// Seconds. Where silence may allow, the hook always answers within 575 s: a PreToolUse hook that
// Claude Code stops does not block the call, so it must never come to that.
const GATE_SETTINGS_TIMEOUT_S = 600

function buildGateEntry(opts: PatchOptions): HookEntry {
  return {
    marker: GATE_MARKER,
    matcher: '.*',
    hooks: [{ type: 'command', command: buildGateCommand(opts), timeout: GATE_SETTINGS_TIMEOUT_S }],
  }
}

// PermissionRequest entry. No matcher: the hook must see every dialog Claude
// Code raises, whatever the tool. The bearer token is NOT written here — the
// hook reads TELEGRAM_WEBHOOK_TOKEN from the session's runtime env.
function buildPermissionRequestEntry(opts: PatchOptions): HookEntry {
  const waitMs = opts.permissionRequestTimeoutMs ?? DEFAULT_PERMISSION_REQUEST_TIMEOUT_MS
  const envParts: string[] = [
    `TELEGRAM_WEBHOOK_URL=${sq(webhookOrigin(opts.webhookUrl))}`,
    `PERMISSION_REQUEST_TIMEOUT_MS=${sq(String(waitMs))}`,
  ]
  const timeout =
    Math.ceil((waitMs + PERMISSION_REQUEST_SCRIPT_MARGIN_MS) / 1000) + PERMISSION_REQUEST_SETTINGS_MARGIN_S
  return {
    marker: PERMISSION_REQUEST_MARKER,
    hooks: [
      {
        type: 'command',
        command: `${envParts.join(' ')} bun ${sq(opts.permissionRequestHelperPath!)}`,
        timeout,
      },
    ],
  }
}

// UserPromptSubmit command for the channel-reminder hook. The hook reads
// CHAT_ID from env to pick the DM vs group reminder, and TELEGRAM_STATE_DIR
// to locate the autonomy registry (autonomy-<chat>.json) for the per-turn
// mandate/question block. The state dir is BAKED into the command (fix-loop
// #5): the hook's process env carries no TELEGRAM_* on default installs, and
// multichat sessions strip it — an inline shell assignment survives both.
// No token, no webhook — the hook emits additionalContext to stdout and
// never makes a network call.
function buildReminderCommand(opts: PatchOptions): string {
  const envParts: string[] = [`CHAT_ID=${sq(opts.chatId)}`]
  if (opts.reminderStateDir !== undefined && opts.reminderStateDir.length > 0) {
    envParts.push(`TELEGRAM_STATE_DIR=${sq(opts.reminderStateDir)}`)
  }
  if (opts.livePhrase === true && opts.reminderConfigFile !== undefined) {
    envParts.push(`TELEGRAM_CONFIG_FILE=${sq(opts.reminderConfigFile)}`)
  }
  return `${envParts.join(' ')} bun ${sq(opts.reminderHelperPath!)}`
}

function buildReminderEntry(opts: PatchOptions): HookEntry {
  return {
    marker: REMINDER_MARKER,
    hooks: [{ type: 'command', command: buildReminderCommand(opts) }],
  }
}

// Words of a hook command with quotes and backslashes removed: enough to read a
// script path out of it. Nothing is expanded.
function commandWords(command: string): string[] {
  const words = command.match(/(?:[^\s'"\\;&|<>]+|'[^']*'|"(?:[^"\\]|\\.)*"|\\.)+/g) ?? []
  return words.map((w) =>
    w.replace(
      /'([^']*)'|"((?:[^"\\]|\\.)*)"|\\(.)/g,
      (_m, single?: string, double?: string, escaped?: string) =>
        single ?? double?.replace(/\\(["\\$`])/g, '$1') ?? escaped ?? '',
    ),
  )
}

// The paths under which one of our scripts counts as ours.
function ourPaths(script: string, registered?: string): string[] {
  return [join(SCRIPT_DIR, script), ...(registered !== undefined ? [registered] : [])].map((p) => normalize(p))
}

function runsOneOf(command: unknown, paths: ReadonlyArray<string>): boolean {
  return typeof command === 'string' && commandWords(command).some((w) => paths.includes(normalize(w)))
}

// Which commands of a group that carries our marker are ours: those at our
// paths; else (the plugin has moved) those that run the script of this marker;
// else the first one, the place the installer writes.
function commandsOfMarkedGroup(
  hooks: HookEntry['hooks'],
  script: string,
  paths: ReadonlyArray<string>,
): HookEntry['hooks'] {
  const atPath = hooks.filter((h) => runsOneOf(h?.command, paths))
  if (atPath.length > 0) return atPath
  const byName = hooks.filter(
    (h) => typeof h?.command === 'string' && commandWords(h.command).some((w) => basename(w) === script),
  )
  return byName.length > 0 ? byName : hooks.slice(0, 1)
}

// Entries without ours. Only our commands go: a foreign command next to one
// stays, with the matcher and the other fields of its group. `markers` are the
// groups this run replaces; `paths` find our commands where no marker is.
function withoutOurs(
  entries: ReadonlyArray<HookEntry>,
  markers: ReadonlyArray<string>,
  paths: ReadonlyArray<string>,
): HookEntry[] {
  return entries.flatMap((e) => {
    if (!e) return [e]
    const marked = e.marker !== undefined && markers.includes(e.marker)
    if (!Array.isArray(e.hooks)) return marked ? [] : [e]
    const script = marked ? SCRIPT_BY_MARKER.get(e.marker!) : undefined
    const ours =
      script !== undefined
        ? commandsOfMarkedGroup(e.hooks, script, [...paths, ...ourPaths(script)])
        : e.hooks.filter((h) => runsOneOf(h?.command, paths))
    if (ours.length === 0) return marked ? [] : [e]
    const foreign = e.hooks.filter((h) => !ours.includes(h))
    if (foreign.length === 0) return []
    const rest: HookEntry = { ...e, hooks: foreign }
    // What is left is not ours: with our marker a later run would take it away.
    if (marked) delete rest.marker
    return [rest]
  })
}

/** Pure patcher — exposed for unit tests. */
export function applyPatch(settings: SettingsShape, opts: PatchOptions): SettingsShape {
  const hooks: NonNullable<SettingsShape['hooks']> = { ...(settings.hooks ?? {}) }
  const withGate = opts.permissionGateHelperPath !== undefined
  const withLive = opts.liveProgress === true
  const withPhrase = opts.livePhrase === true
  const withTopics = withPhrase && opts.livePhraseTopics === true
  const stepMatcher = (tools: string): string => withPhrase ? [...PHRASE_EXTRA_TOOLS, tools].join('|') : tools
  // Sentences are an explicit, separate opt-in. A run that says nothing about
  // them keeps what an earlier run was told: the hook stays when our own
  // MessageDisplay entry is already there, and is never added otherwise.
  const hadSentences = (settings.hooks?.MessageDisplay ?? []).some((e) => e?.marker === LIVE_MARKER)
  const withSentences = withLive && (opts.liveSentences ?? hadSentences)
  const liveOnly: ReadonlyArray<HookEvent> = LIVE_ONLY_EVENTS
  // What this run replaces on the other events: the notification feeder, the
  // reminder, the live feeders, and the gate when it is registered anew. A run
  // that does not mention the gate leaves its entry as it is.
  const markers = [MARKER, REMINDER_MARKER, LIVE_MARKER, ...(withGate ? [GATE_MARKER] : [])]
  const paths = [
    ...ourPaths(POST_HOOK, opts.helperPath),
    ...(withGate ? ourPaths(GATE_HOOK, opts.permissionGateHelperPath) : []),
  ]
  for (const event of [...HOOK_EVENTS, ...LIVE_ONLY_EVENTS]) {
    const existing = hooks[event] ?? []
    // Drop what is ours (see withoutOurs); unrelated entries survive untouched.
    // This also STRIPS a previously-installed `.*` PreToolUse/PostToolUse
    // feeder (same MARKER), so re-running the patch migrates an old wide
    // install to the narrow set.
    //
    // On live-only events just the live marker marks our own entry.
    const filtered = liveOnly.includes(event)
      ? withoutOurs(existing, [LIVE_MARKER], [])
      : withoutOurs(existing, markers, paths)
    const rebuilt = [...filtered]
    // The notification feeder is added ONLY for the narrow FEEDER_EVENTS set.
    // PreToolUse is iterated (for the gate below) but no longer gets a feeder.
    if (FEEDER_EVENTS.has(event)) {
      rebuilt.push(buildEntryFor(event, opts))
    }
    // Both live displays consume the same hook events. Register their union
    // once, including the phrase's lookup tools and optional topic feeders.
    if (withLive || withPhrase) {
      if (event === 'PreToolUse') rebuilt.push(buildLiveEntry(opts, withTopics ? '.*' : stepMatcher(LIVE_PRE_MATCHER)))
      if (event === 'PostToolUse') {
        // The ordinary post feeder already covers task tools.
        const matcher = withTopics ? `^(?!(?:${TASK_TOOLS.join('|')})$).+` : stepMatcher(LIVE_POST_MATCHER)
        rebuilt.push(buildLiveEntry(opts, matcher))
      }
      if (event === 'PostToolUseFailure' && withTopics) rebuilt.push(buildLiveEntry(opts, '.*'))
      if (event === 'PreCompact') rebuilt.push(buildLiveEntry(opts))
    }
    if (event === 'MessageDisplay' && withSentences) rebuilt.push(buildLiveEntry(opts))
    // The gate hook lives on PreToolUse only, and is registered FIRST so its
    // deny verdict is evaluated before any later hook runs.
    if (event === 'PreToolUse' && withGate) {
      rebuilt.unshift(buildGateEntry(opts))
    }
    // The channel-reminder hook lives on UserPromptSubmit only. Appended after
    // the mirror entry — both run; the mirror emits no stdout, the reminder
    // emits additionalContext, so order is immaterial.
    if (event === 'UserPromptSubmit' && opts.reminderHelperPath !== undefined) {
      rebuilt.push(buildReminderEntry(opts))
    }
    // Don't leave an empty array behind (e.g. PreToolUse with no gate): drop
    // the key so the patched settings stay clean.
    if (rebuilt.length > 0) {
      hooks[event] = rebuilt
    } else {
      delete hooks[event]
    }
  }
  // PermissionRequest: replace our entry when a helper is given, drop it on
  // an explicit remove, otherwise leave whatever is there untouched.
  if (opts.permissionRequestHelperPath !== undefined || opts.removePermissionRequest === true) {
    const kept = withoutOurs(
      hooks[PERMISSION_REQUEST_EVENT] ?? [],
      [PERMISSION_REQUEST_MARKER],
      ourPaths(PERMISSION_REQUEST_HOOK, opts.permissionRequestHelperPath),
    )
    if (opts.permissionRequestHelperPath !== undefined && opts.removePermissionRequest !== true) {
      kept.push(buildPermissionRequestEntry(opts))
    }
    if (kept.length > 0) {
      hooks[PERMISSION_REQUEST_EVENT] = kept
    } else {
      delete hooks[PERMISSION_REQUEST_EVENT]
    }
  }
  return { ...settings, hooks }
}

function parseArgs(argv: ReadonlyArray<string>): PatchOptions {
  let settingsPath = ''
  let chatId = ''
  let webhookUrl = ''
  let agentId: string | undefined
  let helperPath = ''
  let permissionGateHelperPath: string | undefined
  let policyPath: string | undefined
  let reminderHelperPath: string | undefined
  let noReminder = false
  let permissionRequestHelperPath: string | undefined
  let permissionRequestTimeoutMs: number | undefined
  let removePermissionRequest = false
  let liveFlag: boolean | undefined
  let liveSentences: boolean | undefined
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const next = argv[i + 1]
    if (a === '--settings' && next) { settingsPath = next; i++; continue }
    if (a === '--chat-id' && next) { chatId = next; i++; continue }
    if (a === '--webhook-url' && next) { webhookUrl = next; i++; continue }
    if (a === '--agent-id' && next) { agentId = next; i++; continue }
    if (a === '--helper' && next) { helperPath = next; i++; continue }
    if (a === '--permission-gate-helper' && next) { permissionGateHelperPath = next; i++; continue }
    if (a === '--policy-path' && next) { policyPath = next; i++; continue }
    if (a === '--reminder-helper' && next) { reminderHelperPath = next; i++; continue }
    if (a === '--no-reminder') { noReminder = true; continue }
    if (a === '--permission-request-helper' && next) { permissionRequestHelperPath = next; i++; continue }
    if (a === '--permission-request-timeout-ms') {
      // Digits only: parseInt would store `300s` as 300 ms.
      const n = /^[1-9]\d*$/.test(next ?? '') ? Number(next) : Number.NaN
      if (!(n <= MAX_PERMISSION_REQUEST_TIMEOUT_MS)) {
        process.stderr.write(
          'patch-claude-settings.ts: --permission-request-timeout-ms must be a whole number of milliseconds, ' +
            `1 to ${MAX_PERMISSION_REQUEST_TIMEOUT_MS}, digits only\n`,
        )
        process.exit(2)
      }
      permissionRequestTimeoutMs = n
      i++
      continue
    }
    if (a === '--no-permission-request') { removePermissionRequest = true; continue }
    if (a === '--live-progress') { liveFlag = true; continue }
    if (a === '--no-live-progress') { liveFlag = false; continue }
    if (a === '--live-sentences') { liveSentences = true; continue }
    if (a === '--no-live-sentences') { liveSentences = false; continue }
  }
  if (!settingsPath || !chatId || !webhookUrl) {
    process.stderr.write(
      'Usage: patch-claude-settings.ts --settings PATH --chat-id ID --webhook-url URL [--agent-id ID] [--helper PATH]\n',
    )
    process.exit(2)
  }
  if (permissionRequestTimeoutMs !== undefined && (!permissionRequestHelperPath || removePermissionRequest)) {
    process.stderr.write(
      'patch-claude-settings.ts: --permission-request-timeout-ms works only when the PermissionRequest hook is registered in the same run\n',
    )
    process.exit(2)
  }
  if (!helperPath) {
    // Default to sibling post-hook.ts. `import.meta.dir` is a Bun extension;
    // resolve via `fileURLToPath(import.meta.url)` so the script also works
    // when invoked under plain Node (review M5).
    helperPath = pathResolve(SCRIPT_DIR, POST_HOOK)
  }
  // Channel reminder is on by default (sibling channel-reminder.ts) unless
  // explicitly disabled with --no-reminder. This keeps the durable invariant
  // in plugin/CLAUDE.md ("a hook re-states this every turn") true on every
  // agent without a manual settings.json edit.
  if (!noReminder && !reminderHelperPath) {
    reminderHelperPath = pathResolve(SCRIPT_DIR, REMINDER_HOOK)
  }
  // Resolve the state root the same way loadConfig does (fix-loop #5) so the
  // reminder hook reads the SAME registry files the running server writes.
  const reminderStateDir =
    process.env.TELEGRAM_STATE_DIR ??
    join(homedir(), '.claude', 'channels', 'dashi-telegram-canary')
  const phrase = readPluginSection(process.env, 'live_phrase')
  const topics = parseLivePhraseTopics(phrase?.topics)
  const opts: PatchOptions = {
    settingsPath,
    chatId,
    webhookUrl,
    helperPath,
    ...(agentId ? { agentId } : {}),
    ...(permissionGateHelperPath ? { permissionGateHelperPath } : {}),
    ...(policyPath ? { policyPath } : {}),
    ...(reminderHelperPath ? { reminderHelperPath, reminderStateDir } : {}),
    ...(process.env.TELEGRAM_CONFIG_FILE ? { reminderConfigFile: pathResolve(process.env.TELEGRAM_CONFIG_FILE) } : {}),
    ...(permissionRequestHelperPath ? { permissionRequestHelperPath } : {}),
    ...(permissionRequestTimeoutMs !== undefined ? { permissionRequestTimeoutMs } : {}),
    ...(removePermissionRequest ? { removePermissionRequest } : {}),
    // Without a flag the plugin config decides, so re-running the installer on
    // an agent that has the live message on does not silently drop its feeders.
    ...((liveFlag ?? pluginSectionEnabled(process.env, 'live_progress')) ? { liveProgress: true } : {}),
    ...(phrase?.enabled === true ? { livePhrase: true, livePhraseTopics: topics.length > 0 } : {}),
    // Absent = keep an earlier explicit opt-in (see PatchOptions.liveSentences).
    ...(liveSentences !== undefined ? { liveSentences } : {}),
  }
  return opts
}

function readSettings(path: string): SettingsShape {
  if (!existsSync(path)) return {}
  const raw = readFileSync(path, 'utf8')
  if (raw.trim().length === 0) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('settings.json must be a JSON object')
    }
    return parsed as SettingsShape
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    throw new Error(`failed to parse ${path}: ${msg}`)
  }
}

function writeAtomic(path: string, contents: string): void {
  // Stage the temp file in the SAME directory as the target so the final
  // rename is guaranteed same-filesystem and therefore atomic. Using
  // os.tmpdir() failed on Linux setups where /tmp is a separate fs
  // (tmpfs / different mount) — renameSync surfaced as EXDEV (review §5).
  const dir = dirname(path)
  const tmp = `${path}.tmp.${process.pid}.${Date.now()}`
  void dir
  writeFileSync(tmp, contents, { mode: 0o600 })
  try {
    renameSync(tmp, path)
  } catch (err) {
    // Best-effort cleanup of the staged file so a failed rename doesn't
    // leave a `*.tmp.<pid>.<ts>` orphan next to settings.json.
    try { unlinkSync(tmp) } catch { /* ignore */ }
    throw err
  }
}

// ─── wide-feeder narrowing warning (review 2026-07-09 SHOULD-fix) ──────
// Re-running the patch over an OLD wide install (a `.*` PreToolUse/PostToolUse
// dashi feeder) silently narrows the feeder set. That is correct for the
// current surfaces, but a fleet install whose plugin config still enables the
// per-tool consumers (status / progress reporters) would silently lose their
// event stream. Detect the narrowing + the enabled consumers and WARN loudly.

/** True when the pre-patch settings carry one of OUR feeders on a wide surface. */
export function hasWideDashiFeeder(settings: SettingsShape, helperPath?: string): boolean {
  const hooks = settings.hooks ?? {}
  const paths = ourPaths(POST_HOOK, helperPath)
  // A scoped live-message feeder is not an old wide install.
  const isOurs = (e: HookEntry | undefined): boolean =>
    e !== undefined
    && e.marker !== LIVE_MARKER
    && (e.marker === MARKER || (Array.isArray(e.hooks) && e.hooks.some((h) => runsOneOf(h?.command, paths))))
  for (const e of hooks.PreToolUse ?? []) {
    if (isOurs(e)) return true // PreToolUse feeder no longer installed at all
  }
  for (const e of hooks.PostToolUse ?? []) {
    if (isOurs(e) && (e.matcher === undefined || e.matcher === '.*' || e.matcher === '')) {
      return true // unscoped PostToolUse feeder — fired on every tool
    }
  }
  return false
}

// Best-effort read of the PLUGIN config (not the Claude settings being
// patched) to see whether the per-tool consumers are enabled. The path is the
// server's own (bootEnv), `<state>/.env` included.
// Both status.enabled and progress.enabled default to FALSE in the schema, so
// only an explicit `true` in config.json counts.
function pluginConsumersEnabled(env: NodeJS.ProcessEnv): boolean {
  try {
    const configPath = bootEnv(env).TELEGRAM_CONFIG_FILE
    if (!existsSync(configPath)) return false
    const parsed = JSON.parse(readFileSync(configPath, 'utf8')) as {
      status?: { enabled?: unknown }
      progress?: { enabled?: unknown }
    }
    return parsed.status?.enabled === true || parsed.progress?.enabled === true
  } catch {
    return false
  }
}

// Same best-effort read for the switch of the live message or the live phrase
// (both default to false).
function pluginSectionEnabled(env: NodeJS.ProcessEnv, section: 'live_progress' | 'live_phrase'): boolean {
  return readPluginSection(env, section)?.enabled === true
}

function readPluginSection(
  env: NodeJS.ProcessEnv,
  section: 'live_progress' | 'live_phrase',
): { enabled?: unknown; topics?: unknown } | undefined {
  try {
    const configPath = bootEnv(env).TELEGRAM_CONFIG_FILE
    if (!existsSync(configPath)) return undefined
    const parsed = JSON.parse(readFileSync(configPath, 'utf8')) as {
      live_progress?: { enabled?: unknown }
      live_phrase?: { enabled?: unknown; topics?: unknown }
    }
    return parsed[section]
  } catch {
    return undefined
  }
}

function warnIfNarrowing(settings: SettingsShape, env: NodeJS.ProcessEnv, helperPath: string): void {
  if (!hasWideDashiFeeder(settings, helperPath)) return
  if (!pluginConsumersEnabled(env)) return
  process.stderr.write(
    'WARNING: narrowing the dashi-channel hook feeders (dropping the wide ' +
      'PreToolUse/PostToolUse `.*` feeder) while the plugin config has ' +
      'status.enabled/progress.enabled=true — those surfaces consume the ' +
      'per-tool event stream and will stop updating per tool call. Disable ' +
      'them in config.json or keep a wide feeder manually.\n',
  )
}

export function patchSettingsFile(opts: PatchOptions): void {
  const settings = readSettings(opts.settingsPath)
  warnIfNarrowing(settings, process.env, opts.helperPath)
  const patched = applyPatch(settings, opts)
  const out = `${JSON.stringify(patched, null, 2)}\n`
  if (out.includes('TELEGRAM_WEBHOOK_TOKEN=')) {
    // Defence: nothing in our patch path writes the bearer token; if a
    // future change attempts to, fail loud.
    throw new Error('refusing to write TELEGRAM_WEBHOOK_TOKEN to settings.json')
  }
  writeAtomic(opts.settingsPath, out)
}

const isMainModule = (() => {
  const arg = process.argv[1] ?? ''
  return arg.endsWith('patch-claude-settings.ts') || arg.endsWith('patch-claude-settings.js')
})()

if (isMainModule) {
  const opts = parseArgs(process.argv.slice(2))
  patchSettingsFile(opts)
}
