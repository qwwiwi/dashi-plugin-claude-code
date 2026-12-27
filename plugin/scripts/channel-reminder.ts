#!/usr/bin/env bun
// channel-reminder.ts — UserPromptSubmit hook that re-injects the Telegram
// bridge invariant on EVERY owner turn.
//
// Why this exists (2026-06-12): agents run as long-lived `claude … server:
// dashi-channel` sessions. The dashi-channel MCP server states the reply
// discipline once at session start ("the sender reads Telegram, not this
// terminal"), and plugin/CLAUDE.md repeats it as a durable invariant — but
// over a long session both fade, and agents end turns with terminal-only
// text the owner never sees. A UserPromptSubmit hook fires on every
// inbound prompt, so emitting the reminder here re-grounds the model each
// turn instead of relying on start-of-session context alone.
//
// Output contract: a single JSON object on stdout carrying
// `hookSpecificOutput.additionalContext` — Claude Code prepends that string
// to the turn as context. It is NEVER sent to Telegram; the only way it
// reaches the chat is if the model parrots it, so the text stays terse.
//
// It also appends a short TONE-OF-VOICE / formatting reminder (2026-07-09) so
// replies stay readable on the phone: results-first, short headings on their
// own line with blank lines around, one item per line. The fleet baseline
// lives in docs/TOV-reminder.md; the hook mirrors it as an embedded constant
// and can be pointed at a per-agent override file via TOV_REMINDER_PATH.
//
// Hard invariants (shared with the other dashi hooks):
//   * Exit code 0 in EVERY path — a non-zero hook blocks the model; a
//     missing reminder must never gate the turn.
//   * stdout carries ONLY the JSON envelope (no logs, no secrets) — anything
//     else on stdout becomes additional model context.
//   * File reads are OPTIONAL and best-effort: the TOV reminder file (falls
//     back to the embedded constant) and the per-chat autonomy registry
//     (autonomy-<chat>.json; unreadable/corrupt → the block is omitted).
//     Neither can ever gate the turn. Everything else is env-only.
//   * The autonomy store module is loaded LAZILY inside a try (fix-loop #6):
//     a module-load failure (partial deploy, syntax error in src/) degrades
//     to «no autonomy block» — it can never kill the hook and lose the
//     channel-discipline reminder itself.
//
//   * The same holds for the live-phrase check, which reads the plugin config
//     with the plugin's own code: a failure there means «no live phrase».
//
// Env:
//   CHAT_ID              the Telegram chat id this session serves. Negative
//                        ids are groups/supergroups (multichat); anything
//                        else is a direct chat. Absent → DM-safe generic. Also
//                        keys the autonomy-registry lookup below.
//   TELEGRAM_STATE_DIR   the plugin state root, BAKED into the hook command by
//                        patch-claude-settings (fix-loop #5) so the hook reads
//                        the same registry the server writes. The per-turn
//                        autonomy block (active mandates + open owner
//                        questions) is read from
//                        <state-dir>/autonomy-<chat>.json and appended.
//                        MULTICHAT_STATE_DIR is a documented last-resort
//                        fallback for legacy per-chat sessions. Absent or
//                        unreadable → the block is silently omitted
//                        (fail-open; a broken registry never gates the turn).
//   TOV_REMINDER_ENABLED falsy (0/false/no/off, case-insensitive) disables
//                        the TOV block. Default: enabled.
//   TOV_REMINDER_PATH    per-agent override file for the TOV block. MUST live
//                        inside the plugin docs/ directory (realpath-checked,
//                        symlinks escaping it are rejected). Default:
//                        docs/TOV-reminder.md. Unreadable, out-of-tree, or
//                        over the size cap (8 lines / 1KB) → embedded
//                        constant.

import { readFileSync, realpathSync } from 'node:fs'
import { dirname, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const DM_REMINDER =
  'Telegram bridge: the sender reads Telegram, not this terminal — terminal/transcript text never reaches them. ' +
  'Every reply, question, confirmation, status update, or final answer for this chat MUST go through the ' +
  'mcp__dashi-channel__reply tool (pass chat_id) before you end the turn. Do not end a turn that owes the sender ' +
  'a response without calling reply.'

const GROUP_REMINDER =
  'Telegram bridge: this turn comes from a public/multichat group — the sender reads Telegram, not this terminal. ' +
  'Final text is delivered by the channel outbox path, so do not assume terminal-only text is visible, but also do ' +
  'not force a manual reply call where the group outbox already handles delivery.'

// Generic, DM-safe wording for the case where CHAT_ID is unset — it states
// the invariant without asserting a specific delivery path.
const GENERIC_REMINDER =
  'Telegram bridge: the sender reads Telegram, not this terminal. Anything meant for them must be delivered through ' +
  'the channel (the mcp__dashi-channel__reply tool in a direct chat); terminal-only text is not visible to the sender.'

/**
 * Pick the reminder for a chat id. Negative id → group; a present non-negative
 * id → DM; absent/blank → generic DM-safe.
 */
export function reminderForChat(chatId: string | undefined): string {
  const trimmed = (chatId ?? '').trim()
  if (trimmed === '') return GENERIC_REMINDER
  if (trimmed.startsWith('-')) return GROUP_REMINDER
  return DM_REMINDER
}

// Embedded fleet-baseline TOV reminder — a byte-for-byte mirror of
// docs/TOV-reminder.md. Used when the file is disabled or unreadable so the
// hook never depends on filesystem state to emit the baseline.
export const EMBEDDED_TOV_REMINDER =
  'Пиши владельцу по-русски, кратко и прямо; сначала вывод или решение.\n' +
  'В длинном ответе используй короткие заголовки отдельной строкой: **Заголовок**.\n' +
  'Оставляй пустую строку до и после каждого заголовка и между смысловыми блоками.\n' +
  'Один абзац – 1-3 предложения. Каждый пункт списка – с новой строки.\n' +
  'Выделяй жирным только важные числа, сроки и решения. Без emoji; кавычки «»; тире –.'

/** Falsy env values that switch a boolean-ish flag OFF. Mirrors config.ts. */
function isFalsyEnv(value: string | undefined): boolean {
  if (value === undefined) return false
  return ['0', 'false', 'no', 'off'].includes(value.trim().toLowerCase())
}

// Caps on injected TOV content (review fix 2026-07-09): the block rides into
// EVERY turn's context, so an oversized or mis-pointed file must not bloat
// per-turn tokens or leak arbitrary file contents into model context.
// Over-cap or out-of-tree → embedded baseline (never truncated fragments).
const TOV_MAX_BYTES = 1024
const TOV_MAX_LINES = 8

/** The plugin docs/ directory (this script lives in <plugin>/scripts).
 *  Resolved from the module URL so it works regardless of process cwd. */
function tovDocsDir(): string {
  const here = dirname(fileURLToPath(import.meta.url))
  return resolve(here, '..', 'docs')
}

function defaultTovPath(): string {
  return resolve(tovDocsDir(), 'TOV-reminder.md')
}

/**
 * Resolve the TOV reminder block. Returns undefined when disabled. Reads the
 * override/default file best-effort with two guards, any failure → embedded
 * baseline (the block is always emitted when enabled):
 *   * containment — realpath of BOTH the file and docs/ must place the file
 *     inside the plugin docs/ directory. Rejects TOV_REMINDER_PATH pointing
 *     elsewhere (e.g. a .env) AND a symlink inside docs/ escaping it.
 *   * size cap — over TOV_MAX_BYTES bytes or TOV_MAX_LINES lines → baseline,
 *     keeping the per-turn injected context bounded.
 */
export function tovReminder(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (isFalsyEnv(env.TOV_REMINDER_ENABLED)) return undefined
  const requested = env.TOV_REMINDER_PATH?.trim() || defaultTovPath()
  try {
    const real = realpathSync(requested)
    const docsReal = realpathSync(tovDocsDir())
    if (!real.startsWith(docsReal + sep)) return EMBEDDED_TOV_REMINDER
    const text = readFileSync(real, 'utf8').trim()
    if (
      text.length > 0 &&
      Buffer.byteLength(text, 'utf8') <= TOV_MAX_BYTES &&
      text.split('\n').length <= TOV_MAX_LINES
    ) {
      return text
    }
  } catch {
    // fall through to embedded baseline
  }
  return EMBEDDED_TOV_REMINDER
}

/**
 * Resolve the per-turn AUTONOMY block from the durable registry, or undefined
 * when there is nothing active / the state can't be located. FAIL-OPEN: any
 * error returns undefined so the reminder still ships without the block — a
 * broken registry must never gate the turn.
 *
 * State dir resolution: the CANONICAL source is the inline TELEGRAM_STATE_DIR
 * that patch-claude-settings bakes into the hook command (fix-loop #5) — that
 * is the SAME resolved root the running server writes its registry into.
 * MULTICHAT_STATE_DIR is honored only as a documented last-resort fallback
 * for legacy per-chat sessions whose command predates the baked var. When
 * neither a state dir nor a chat id is available, the block is simply omitted.
 *
 * The store module is imported LAZILY inside the try (fix-loop #6): a static
 * top-level import from ../src/ would make a module-load failure (partial
 * deploy, syntax error) kill the WHOLE hook — losing the channel-discipline
 * reminder too. A failed dynamic import degrades to «no autonomy block».
 */
export async function autonomyReminder(
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  try {
    const chatId = (env.CHAT_ID ?? '').trim()
    if (chatId === '') return undefined
    const stateDir = env.TELEGRAM_STATE_DIR ?? env.MULTICHAT_STATE_DIR
    if (!stateDir || stateDir.trim() === '') return undefined
    const { buildAutonomyReminderBlock, loadAutonomyState } = await import(
      '../src/autonomy/store.js'
    )
    const state = loadAutonomyState({ root: stateDir }, chatId)
    return buildAutonomyReminderBlock(state, Date.now())
  } catch {
    // Never gate the turn on an autonomy-state / module-load failure.
    return undefined
  }
}

const LIVE_STEPS_REMINDER =
  'Live progress: the owner sees each Bash and Agent call as one step line in Telegram. Give every such call a ' +
  '`description` in Russian: a short human step of at most 80 characters, e.g. «Проверить состояние сервера»; ' +
  'no commands, paths, file names, ids or addresses in it.'

/**
 * Does the plugin show the live phrase in this chat? Asked of the plugin's own
 * code over the plugin's own settings (its `.env` and config file, the owner,
 * the chat policy): a raw look at `live_phrase.enabled` would hide the line
 * about the steps in a chat that has no phrase. Loaded only when the config
 * switches the phrase on, so nobody else pays for it.
 */
async function hasLivePhrase(env: NodeJS.ProcessEnv, chatId: string): Promise<boolean> {
  try {
    // Relative paths mean the directory Claude Code was started in, as for the plugin.
    const { loadEnvFile, prebootEnvFile } = await import('../src/preboot-env.js')
    const cwd = env.CLAUDE_PROJECT_DIR || process.cwd()
    const settings: NodeJS.ProcessEnv = { ...env }
    loadEnvFile(resolve(cwd, prebootEnvFile(env)), settings)
    const stateDir = resolve(cwd, settings.TELEGRAM_STATE_DIR ?? '')
    settings.TELEGRAM_STATE_DIR = stateDir
    settings.TELEGRAM_CONFIG_FILE = resolve(cwd, settings.TELEGRAM_CONFIG_FILE || resolve(stateDir, 'config.json'))
    const raw: unknown = JSON.parse(readFileSync(settings.TELEGRAM_CONFIG_FILE, 'utf8'))
    if ((raw as { live_phrase?: { enabled?: unknown } } | null)?.live_phrase?.enabled !== true) return false

    const [{ loadConfig }, { loadPolicyFromPath, resolveMultichatPaths }, { livePhraseChat }] = await Promise.all([
      import('../src/config.js'),
      import('../src/chats/policy-loader.js'),
      import('../src/status/live-phrase-chat.js'),
    ])
    // The token decides nothing here; a hook may have to do without it.
    const config = loadConfig({ ...settings, TELEGRAM_BOT_TOKEN: settings.TELEGRAM_BOT_TOKEN || '1:not-used-by-the-reminder' })
    const loadPolicy = (): ReturnType<typeof loadPolicyFromPath> | null => {
      if (!config.multichat.enabled) return null
      try {
        return loadPolicyFromPath(resolveMultichatPaths(config.multichat, settings, cwd).policyPath)
      } catch {
        return null // the plugin runs without the policy then, too
      }
    }
    return livePhraseChat(config, loadPolicy()) === chatId
  } catch {
    return false
  }
}

/**
 * One line asking for human step descriptions, emitted only while the live
 * message is on for this direct chat: `live_progress.enabled` in the plugin
 * config (state dir from the baked TELEGRAM_STATE_DIR) and not switched off
 * by `/live off` or the TELEGRAM_LIVE_PROGRESS kill switch. FAIL-OPEN: any
 * missing or unreadable file means no line; it can never gate the turn.
 */
export async function liveStepsReminder(env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  try {
    const chatId = (env.CHAT_ID ?? '').trim()
    if (!/^[1-9]\d*$/.test(chatId)) return undefined
    if (isFalsyEnv(env.TELEGRAM_LIVE_PROGRESS)) return undefined
    const stateDir = (env.TELEGRAM_STATE_DIR ?? '').trim()
    if (stateDir === '') return undefined
    const configPath = env.TELEGRAM_CONFIG_FILE?.trim() || resolve(stateDir, 'config.json')
    const config: unknown = JSON.parse(readFileSync(configPath, 'utf8'))
    const live = (config as { live_progress?: { enabled?: unknown } } | null)?.live_progress
    if (live?.enabled !== true) return undefined
    try {
      const state: unknown = JSON.parse(readFileSync(resolve(stateDir, 'live-progress.json'), 'utf8'))
      if ((state as { switched_off?: unknown } | null)?.switched_off === true) return undefined
    } catch {
      // No state file yet: the switch is on.
    }
    // The live phrase stands instead of the live message: nobody sees the steps.
    if (await hasLivePhrase(env, chatId)) return undefined
    return LIVE_STEPS_REMINDER
  } catch {
    return undefined
  }
}

/** Compose the full additionalContext string: channel discipline first, then
 *  the optional live-steps line, the optional autonomy block, then the optional
 *  TOV block — each separated by a blank line. Async because the autonomy
 *  block loads its module lazily. */
export async function composeReminder(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const channel = reminderForChat(env.CHAT_ID)
  const live = await liveStepsReminder(env)
  const autonomy = await autonomyReminder(env)
  const tov = tovReminder(env)
  return [channel, live, autonomy, tov]
    .filter((s): s is string => s !== undefined && s.length > 0)
    .join('\n\n')
}

/** The exact stdout envelope Claude Code reads for UserPromptSubmit context. */
export function renderContext(text: string): string {
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext: text,
    },
  })
}

// Side-effecting entrypoint — skipped when imported by tests.
if (import.meta.main) {
  // We do not even need to read stdin: the reminder is independent of the
  // prompt body, and reading it would only risk echoing private content.
  // Set exitCode and let the process terminate naturally — calling
  // process.exit() right after an async stdout write can truncate the
  // payload before the stream flushes (Codex review). The payload is one
  // short line, but natural termination is the safe pattern.
  try {
    const text = await composeReminder(process.env)
    process.stdout.write(renderContext(text))
  } catch {
    // Never gate the turn on a reminder failure. Emit the bare channel
    // reminder as the floor so the discipline text still reaches the turn.
    try {
      process.stdout.write(renderContext(reminderForChat(process.env.CHAT_ID)))
    } catch {
      // truly nothing to do
    }
  }
  process.exitCode = 0
}
