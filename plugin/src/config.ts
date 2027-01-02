// Config loader with Zod validation and state-dir path resolution.
// All env vars and config.json keys are validated at boundary. The installation
// owner is required explicitly; no user receives implicit access.

import { existsSync, readFileSync } from 'fs'
import { homedir } from 'os'
import { isAbsolute, join } from 'path'
import { z } from 'zod'

import { DEFAULT_GUEST_COLLAPSE_THRESHOLD } from './format/guest-layout.js'
import { configFilePath } from './preboot-env.js'

// ─────────────────────────────────────────────────────────────────────
// AppConfig — the merged, validated runtime config.
// ─────────────────────────────────────────────────────────────────────

// Multichat config — opt-in fleet of per-chat tmux sessions routed by
// the MultichatRouter. Default OFF: the entire feature is gated behind
// `multichat.enabled = true` so existing deployments keep their legacy
// single-DM behaviour without touching wiring. When enabled, the policy
// file (`chats/policy.yaml`) defines per-chat allowlists, streaming
// modes, persona files, and deny rules — see src/chats/policy-loader.ts.
//
// Path defaults:
//   policy_path  -> `{workspace_dir}/chats/policy.yaml`
//   state_dir    -> `{workspace_dir}/state/multichat`
//   workspace_dir -> $CLAUDE_WORKSPACE_DIR, else `path.resolve(cwd, '..')`
// All three are pure strings here so unit tests can assert what the
// caller passed without invoking server.ts. The resolution itself
// happens inside server.ts where `path` is already imported.
export const MultichatConfigSchema = z.object({
  enabled: z.boolean().default(false),
  policy_path: z.string().optional(),
  state_dir: z.string().optional(),
  workspace_dir: z.string().optional(),
})
export type MultichatConfig = z.infer<typeof MultichatConfigSchema>

// One character on screen that is a picture: an emoji, a flag or a keycap.
function isOneEmoji(text: string): boolean {
  const characters = [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(text)]
  return characters.length === 1
    && /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}{2}|[0-9#*]\uFE0F?\u20E3)/u.test(text)
}

// One state of the live phrase line. Everything is optional: a missing phrase
// is the Russian default, a missing id means the phrase stands without an icon.
// The id has 19 digits, more than a JSON number holds, hence a string.
const PhraseTextSchema = z.string().trim().min(1).max(64).regex(/^[^\r\n]*$/, 'live_phrase: a phrase is one line')
const PhraseIconSchema = z.string().regex(/^\d{1,32}$/, 'live_phrase: an icon id is a string of digits, in quotes')
// The ordinary emoji the icon is attached to (the Bot API wants one).
const PhraseFallbackSchema = z.string().max(32).refine(isOneEmoji, 'live_phrase: fallback is one emoji and nothing else')
const LivePhraseStateSchema = z.object({
  phrase: PhraseTextSchema.optional(),
  custom_emoji_id: PhraseIconSchema.optional(),
  fallback: PhraseFallbackSchema.optional(),
}).optional()

const TopicToolSchema = z.string().min(1).max(128).regex(/^(?:\*[^\s*]+|[^\s*]+\*?)$/)
const TopicExtensionSchema = z.string().regex(/^\.?[\p{L}\p{N}_+-]{1,32}$/u)
  .transform((extension) => extension.replace(/^\./, '').toLowerCase())
const LivePhraseTopicSchema = z.object({
  name: z.string().trim().min(1).max(64).regex(/^[^\r\n]+$/),
  phrase: PhraseTextSchema,
  sticker: z.string().min(1).optional(),
  fallback: PhraseFallbackSchema.optional(),
  icon: PhraseIconSchema.optional(),
  tools: z.array(TopicToolSchema).optional(),
  files: z.array(TopicExtensionSchema).optional(),
  commands: z.array(z.string().min(1).max(128).regex(/^[^\s]+$/)).optional(),
})
export type LivePhraseTopic = z.infer<typeof LivePhraseTopicSchema>

const MAX_PHRASE_TOPICS = 32

export function parseLivePhraseTopics(value: unknown, warn?: (reason: string) => void): LivePhraseTopic[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) {
    warn?.('expected an ordered list')
    return []
  }
  if (value.length > MAX_PHRASE_TOPICS) warn?.(`only the first ${MAX_PHRASE_TOPICS} entries are considered`)
  const names = new Set<string>()
  return value.slice(0, MAX_PHRASE_TOPICS).flatMap((entry, index) => {
    const parsed = LivePhraseTopicSchema.safeParse(entry)
    if (!parsed.success) {
      warn?.(`entry ${index + 1} has an invalid ${parsed.error.issues[0]?.path[0] ?? 'value'}`)
      return []
    }
    if (names.has(parsed.data.name)) {
      warn?.(`entry ${index + 1} has a duplicate name`)
      return []
    }
    names.add(parsed.data.name)
    return [parsed.data]
  })
}

const LocalVoiceArgSchema = z.string().refine((arg) => !arg.includes('\0'), 'argument contains a NUL byte')
const GigaamPathSchema = LocalVoiceArgSchema.refine(isAbsolute, 'GigaAM paths must be absolute')

export const AppConfigSchema = z.object({
  // The bot this installation belongs to; the poller refuses to start when
  // getMe() reports another one. loadConfig takes it from
  // TELEGRAM_EXPECTED_BOT_ID, config.json, else the number before the colon in
  // the bot token.
  bot_id: z.number().int().positive(),
  // `dm_only` predates the multichat router. With `multichat.enabled=false`
  // (default) the legacy gate.ts behaviour is preserved: DM-only with
  // hardcoded drop in the gate. With `multichat.enabled=true` the gate
  // consults the loaded policy instead and this flag is effectively
  // ignored. Kept here for backward compatibility with existing
  // config.json files; do NOT remove without a migration pass.
  dm_only: z.boolean().default(true),
  allowed_user_ids: z.array(z.number().int().positive(), {
    required_error: 'owner ID not configured: set allowed_user_ids in config.json or TELEGRAM_ALLOWED_USER_IDS',
  }).min(1, 'owner ID not configured: set allowed_user_ids in config.json or TELEGRAM_ALLOWED_USER_IDS'),
  allowed_chat_ids: z.array(z.union([z.number(), z.string()])).default([]),
  // Owner DM chat ids for OWNER-ONLY surfaces (the pinned context HUD + the
  // owner command menu). Distinct from `allowed_chat_ids`, which in multichat
  // ALSO lists group/supergroup ids — a HUD with destructive buttons or the
  // command menu must NEVER be pinned in a public group (FIX-8). Optional: when
  // omitted, `resolveOwnerChatIds` falls back to `allowed_user_ids` (in a DM the
  // chat id equals the positive user id). Positive ids only.
  owner_chat_ids: z.array(z.number().int().positive()).optional(),
  workspace_root: z.string().optional(),
  // Model context-window size in tokens, used by /status (context usage) and
  // the context HUD. Optional — resolved via `resolveContextWindowTokens`,
  // which applies the 200k default so the field stays absent-friendly for the
  // many test config literals that predate it.
  context_window_tokens: z.number().int().positive().optional(),
  // 2026-06-09 duplicate-windows fix: StatusManager and ProgressReporter
  // both defaulted ON, so a fresh install with hooks registered rendered two
  // hook-driven «working/running» Telegram windows next to the tmux mirror.
  // Exactly one progress surface should be a deliberate operator choice —
  // both hook-driven reporters are now opt-in (config.json / state config).
  status: z.object({
    enabled: z.boolean().default(false),
    interval_ms: z.number().int().positive().default(700),
    ttl_ms: z.number().int().positive().default(300_000),
    delete_on_complete: z.boolean().default(true),
    // Owner request 2026-05-27: the bare «Печатает...» bubble is visual
    // noise on top of the TmuxMirror status card. When true, StatusManager
    // skips the initial sendMessage while state is `typing` — the bubble is
    // created lazily on the first thinking/tool/activity transition. Native
    // sendChatAction (header animation) is unaffected.
    suppress_typing_bubble: z.boolean().default(true),
  }).default({}),
  album: z.object({
    flush_ms: z.number().int().positive().default(2000),
  }).default({}),
  voice: z.object({
    // auto: Loore when LOORE_API_KEY is set, otherwise Groq when GROQ_API_KEY is set.
    provider: z.enum(['auto', 'loore', 'groq', 'gigaam', 'none']).default('auto'),
    language: z.string().default('ru'),
    model: z.string().default('whisper-large-v3-turbo'),
    gigaam: z.object({
      node_path: GigaamPathSchema.optional(),
      runner_dir: GigaamPathSchema.optional(),
      ffmpeg_path: GigaamPathSchema.optional(),
      fallback: z.enum(['auto', 'none']).default('auto'),
      threads: z.number().int().positive().safe().optional(),
    }).optional(),
    local: z.object({
      command: z.tuple([LocalVoiceArgSchema.refine(isAbsolute, 'the executable must be an absolute path')])
        .rest(LocalVoiceArgSchema),
      timeout_ms: z.number().int().positive().safe().default(60_000),
    }).optional(),
  }).default({}),
  webhook: z.object({
    enabled: z.boolean().default(false),
    host: z.string().default('127.0.0.1'),
    port: z.number().int().min(0).default(0),
  }).default({}),
  permission_relay: z.object({
    enabled: z.boolean().default(true),
    allowed_user_ids: z.array(z.number().int().positive()).default([]),
    bash_only_proof: z.boolean().default(true),
  }).default({}),
  commands: z.object({
    help: z.boolean().default(true),
    status: z.boolean().default(true),
    stop: z.boolean().default(true),
    reset: z.boolean().default(true),
    new: z.boolean().default(true),
  }).default({}),
  // Phase 8: Memory hooks parity with gateway.py:1938-2035. When a Claude
  // hook (UserPromptSubmit / Stop) fires, the plugin writes a turn entry to
  // <workspace_path>/core/hot/recent.md and a lossless record to
  // <workspace_parent>/logs/verbose-YYYY-MM-DD.jsonl.
  //
  // Deviation from PLAN.md T1: `enabled` defaults to false (plan said true).
  // With default-true, parsing the bare default ({}) trips the superRefine
  // below because workspace_path is required when enabled — that would
  // break every existing test fixture that calls loadConfig() without a
  // memory block. enabled=false off-by-default matches the runtime gate
  // in T7 ("instantiate when enabled=true AND workspace_path set"). The
  // refine still triggers when enabled is explicitly turned on without a
  // workspace, which is the only assertion T1's acceptance demands.
  memory: z.object({
    enabled: z.boolean().default(false),
    workspace_path: z.string().optional(),
    logs_path: z.string().optional(),
    source_tag: z.string().default('tg'),
    agent_label: z.string().optional(),
    max_hot_bytes: z.number().int().positive().default(20480),
    trim_keep_lines: z.number().int().positive().default(600),
    buffer_ttl_ms: z.number().int().positive().default(5 * 60 * 1000),
    buffer_max_entries: z.number().int().positive().default(100),
  }).default({}).superRefine((m, ctx) => {
    if (m.enabled && (m.workspace_path === undefined || m.workspace_path === '')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'memory.workspace_path required when memory.enabled=true',
      })
    }
  }),
  // ProgressReporter (2026-05-18) — persistent Telegram thread that shows
  // tool-by-tool activity in real time. StatusManager owns the transient
  // status bubble; ProgressReporter owns a separate, persistent thread
  // edited via editMessageText. Two surfaces, two concerns. Disable here
  // to fall back to silent-then-final UX.
  //
  // session_ttl_ms guards against stuck entries when a `session_stop`
  // hook is lost (Claude crash, dropped webhook). After this idle period
  // the next event for the chat starts a fresh progress thread instead
  // of editing into the old (now stale) message.
  //
  // recent_buffer aligned with StatusManager.ACTIVITY_MAX_BUFFER (10)
  // so the two surfaces report the same "+N earlier" tail count.
  progress: z.object({
    enabled: z.boolean().default(false),
    edit_throttle_ms: z.number().int().nonnegative().default(3000),
    recent_buffer: z.number().int().positive().default(10),
    session_ttl_ms: z.number().int().positive().default(10 * 60 * 1000),
  }).default({}),
  // TaskMirror (PR-A2, 2026-05-20) — third rolling Telegram message per chat,
  // showing Claude's TodoWrite milestones (in-progress / pending / completed).
  // Coexists with StatusManager bubble and ProgressReporter activity thread —
  // never shares state. Single-slot queue + throttle + TTL exactly mirror
  // ProgressReporter so behaviour stays predictable.
  //
  // collapse_completed_after: keep last N completed items in the rendered
  // list, older ones collapse to «+M завершено ранее» — the owner wants
  // to see the active milestone, not a wall of done items.
  task_mirror: z.object({
    enabled: z.boolean().default(true),
    edit_throttle_ms: z.number().int().nonnegative().default(3000),
    session_ttl_ms: z.number().int().positive().default(10 * 60 * 1000),
    collapse_completed_after: z.number().int().nonnegative().default(5),
  }).default({}),
  // InboundWatcher (PR-A3, 2026-05-20) — auto-reply «Агент занят» when the
  // owner sends plain text while a Claude session is mid-tool. Debounced
  // per chat (debounce_ms = 10s by default) so a burst of messages doesn't
  // bury the conversation in auto-acks. Busy threshold is the ProgressReporter
  // lastActivityMs window — anything more recent than busy_threshold_ms
  // counts as «still working».
  //
  // The watcher NEVER replaces the channel notification — it auto-replies
  // AND lets the original message flow to Claude through the normal path.
  watcher: z.object({
    enabled: z.boolean().default(true),
    debounce_ms: z.number().int().nonnegative().default(10_000),
    busy_threshold_ms: z.number().int().positive().default(30_000),
  }).default({}),
  // TmuxMirror (2026-05-20) — read-only view of the agent's terminal pane
  // mirrored into one rolling Telegram message via editMessageText. Pulls
  // `tmux capture-pane` on a timer, dedups by hash, and self-heals when
  // the message is deleted (re-sends on next poll).
  //
  // Default-OFF: pane content can include unexpected secrets, and the
  // owner should opt in explicitly. Enable via config.json or env.
  // pane_target follows the `session:window.pane` syntax — empty string
  // means «the pane this plugin runs in» (see status/pane-target.ts).
  tmux_mirror: z.object({
    enabled: z.boolean().default(false),
    pane_target: z.string().default(''),
    // tmux socket name (`tmux -L <name>`). Empty = default socket. Needed
    // when the channel unit runs its session on a dedicated socket (two
    // Type=forking channel units on one host race at boot on the default
    // socket) — capture-pane must address the same socket or it finds
    // nothing (a migration, 2026-06-05).
    socket_name: z.string().default(''),
    poll_interval_ms: z.number().int().min(500).default(5000),
    line_count: z.number().int().min(5).max(500).default(50),
    // Segments to drop from the rendered mirror. Default hides the boot
    // banner (Claude Code splash + email + path), the inbound-injection
    // warning, the footer hints (bypass-perms, auto-update, focus-events,
    // /btw Tip line) AND the input box (the bordered prompt area —
    // ── separators + ❯/> cursor). `inbound_preview` stays visible by
    // default because `latest_inbound_only` mode anchors on it; hiding
    // it would silently turn the mode into a no-op (filter applies mode
    // BEFORE hide, but only `latest_inbound_only` survives that order —
    // see tmux-pane-filter.filterPane). Pass an empty list to mirror
    // raw pane content. Validated against the SegmentType enum to keep
    // typos out of production — bad values fail config load loud.
    hide_segments: z
      .array(
        z.enum([
          'boot_banner',
          'inbound_warning',
          'channel_status',
          'conversation',
          'footer_hints',
          'input_box',
          'inbound_preview',
        ]),
      )
      .default(['boot_banner', 'inbound_warning', 'footer_hints', 'input_box']),
    // Anchor mode for the rolling mirror. `latest_inbound_only` (default,
    // 2026-05-22) drops every pane segment up to and including the last
    // `← <channel>: …` preview Claude Code emitted — only what the agent
    // is doing AFTER the owner's most recent message remains. Falls
    // back to `full_pane` automatically when no preview exists in the
    // current capture (fresh session). Set to `full_pane` to mirror the
    // whole pane (pre-2026-05-22 behaviour).
    mode: z.enum(['full_pane', 'latest_inbound_only']).default('latest_inbound_only'),
    // Max lines kept in the rendered mirror, post-filter. Default 14 —
    // empirically that fits one iPhone-screen worth of Telegram <pre>
    // content (the owner asked for ≤70% screen height on 2026-05-22).
    // Truncation removes from the TOP (oldest), preserving the live
    // tail, and prepends a `… +N lines` marker that counts toward the
    // cap. Set to 0 to disable (uncapped, only the 4096-char body cap
    // in renderBody still applies). Codex review 2026-05-22 [medium]
    // tightened the allowed range to `0` or `4..100` — values 1..3
    // render only the marker plus 0..2 lines, which is degenerate and
    // not useful in production.
    max_lines: z
      .number()
      .int()
      .refine((n) => n === 0 || (n >= 4 && n <= 100), {
        message: 'max_lines must be 0 (disabled) or an integer in 4..100',
      })
      .default(14),
    // Flood control (incident 2026-10-16, ~7h bot-wide 429 ban): minimum gap
    // between two mirror edits, and a hard edit budget per rolling minute.
    // poll_interval_ms stays the capture cadence; a pane change that lands
    // inside the gap is shipped by the first poll after it. 0 disables
    // (debug only — Telegram bans repeated edits of one message).
    min_edit_interval_ms: z.number().int().min(0).default(20_000),
    max_edits_per_min: z.number().int().min(0).max(20).default(3),
  }).default({}),
  // Multichat router (Phase 3, 2026-05-23). Default OFF. When enabled,
  // server.ts loads `chats/policy.yaml`, instantiates TmuxSessionPool +
  // MultichatRouter, and routes inbound traffic through them. Schema
  // declared above AppConfigSchema so the type can be re-exported.
  multichat: MultichatConfigSchema.default({}),
  // AskUserQuestion relay (Phase ?, 2026-05-27, PRX-1 TASK-6). Bridges
  // Claude Code's native AskUserQuestion tool requests into Telegram so
  // the owner can answer from his phone while a session runs headless.
  //
  // Default OFF: until a smoke run on staging proves the round-trip,
  // AskUserQuestion still flows through the native Claude Code UI and
  // the relay stays dormant. Flip `enabled=true` once TASK-1..TASK-5
  // are wired and the audit JSONL is healthy.
  //
  // `allowed_user_ids` left undefined means «inherit from permission_relay
  // at runtime» — TASK-1 / TASK-3 must resolve `?? permission_relay
  // .allowed_user_ids` at the moment they need a recipient set. We
  // deliberately do NOT copy the default here: duplicating the owner
  // id would create two sources of truth that can drift. The fallback
  // is enforced in code (see resolveAskUserQuestionAllowedUserIds below)
  // so a single change to permission_relay.allowed_user_ids propagates
  // to AskUserQuestion automatically.
  //
  // `timeout_ms` caps how long the relay waits for a Telegram answer
  // before emitting a `request_timeout` event and letting Claude fall
  // back to its native flow. 5 min matches typical owner response
  // latency without leaving stale callbacks behind.
  //
  // `max_preview_chars` bounds the per-option preview rendered in the
  // Telegram question card. Claude's option.preview can be long; this
  // truncates per-option content before grammy formats the message.
  //
  // `yield_to_message`: an ordinary message of a person who may answer closes
  // the open question of that chat, so the agent goes on with the message at
  // once instead of waiting for a button or for `timeout_ms`.
  ask_user_question: z.object({
    enabled: z.boolean().default(false),
    timeout_ms: z.number().int().positive().default(300_000),
    allowed_user_ids: z.array(z.number().int().positive()).optional(),
    max_preview_chars: z.number().int().positive().default(1000),
    yield_to_message: z.boolean().default(false),
  }).default({}),
  // Permission gate (2026-06-09) — the INTERACTIVE confirm relay for the
  // owner's bypassPermissions DM session. The PreToolUse hook
  // (scripts/permission-gate-hook.ts) classifies every tool call; `confirm`
  // tier POSTs /hooks/permission/request, and this relay sends an Allow/Deny
  // keyboard to Telegram. Distinct from `permission_relay` (the headless MCP
  // `--permission-prompt-tool` path that never fires interactively).
  //
  // Default OFF: dormant until activation (flip bypassPermissions + register
  // the hook + restart channel-<agent>). While off, the HTTP route answers
  // 503 and the hook's confirm tier fails closed to deny.
  //
  // `timeout_ms` caps how long the relay waits for a tap before fail-closing
  // to deny — 2 min keeps a forgotten prompt from pinning a tool call for the
  // hook's whole HTTP window.
  //
  // `allowed_user_ids` omitted → inherit permission_relay.allowed_user_ids
  // (single source of truth; see resolvePermissionGateAllowedUserIds).
  //
  // `on_silence` says what no answer within `timeout_ms` means: "deny"
  // (default) or "allow". Read it through resolveSilenceAllowMs only. A value
  // that is not exactly one of the two is a deny, not a start-up error. There
  // is deliberately NO environment override: config.json is the only place.
  permission_gate: z.object({
    enabled: z.boolean().default(false),
    timeout_ms: z.number().int().positive().default(120_000),
    allowed_user_ids: z.array(z.number().int().positive()).optional(),
    on_silence: z.enum(['deny', 'allow']).optional().catch(undefined),
  }).default({}),
  // Guest Mode (Bot API 10.0, 2026-07-04) — @-mention the bot in ANY chat
  // (including chats the bot is not a member of); Telegram delivers a
  // one-shot `guest_message` update and the bot answers exactly once via
  // answerGuestQuery. Requires the owner to flip the Guest Mode toggle in
  // BotFather (getMe.supports_guest_queries turns true).
  //
  // Default OFF: the handler is only registered when enabled, so existing
  // deployments see zero behaviour change until the operator opts in.
  //
  // `allowed_user_ids` omitted → inherit the top-level `allowed_user_ids`
  // (the owner DM allowlist) via resolveGuestModeAllowedUserIds — same
  // single-source-of-truth pattern as permission_relay inheritance. The
  // gate is fail-closed on the author, `from.id`: mentions from anyone
  // else, from bots and on behalf of a chat are silently dropped (no
  // answerGuestQuery spent).
  //
  // The whole block is OPTIONAL (no `.default({})`) — same trick as `hud`
  // below — so the many pre-guest test config literals stay valid without
  // adding the field. `resolveGuestModeEnabled` applies the off-by-default
  // fallback in one place.
  guest_mode: z.object({
    enabled: z.boolean().default(false),
    allowed_user_ids: z.array(z.number().int().positive()).optional(),
    // Visible-character threshold above which a guest answer is wrapped in
    // one collapsed expandable quote (default 350; see resolveGuestCollapseThreshold).
    collapse_threshold: z.number().int().min(0).optional(),
  }).optional(),
  // Ask-guard (autonomy M3, 2026-07-10) — the ENFORCEMENT of owner-granted
  // autonomy mandates on the owner-egress reply path. When the agent holds an
  // ACTIVE lease for a chat and still writes a «жду го / дай добро»-style
  // self-gating permission-ask, the guard intercepts (see safety/ask-guard.ts).
  //
  //   `mode`:
  //     'off'      — never engage (equivalent to the kill-switch);
  //     'advisory' — the reply IS sent, plus an `ask_guard_hint` nudging the
  //                  agent to act-with-veto (the calibration-week default);
  //     'block'    — the reply is REFUSED (isError, not sent); the agent must
  //                  act in-scope and report, or ask via the AskUserQuestion
  //                  card (that path is never guarded).
  //
  // The block is OPTIONAL (no `.default({})`), like `hud`/`guest_mode` below,
  // so the many pre-M3 test config literals stay valid without adding it.
  // `resolveAskGuardMode` applies the 'advisory' default and the env overrides
  // (`ASK_GUARD_MODE`, kill-switch `ASK_GUARD_ENABLED=0`) in one place.
  ask_guard: z.object({
    mode: z.enum(['off', 'advisory', 'block']).default('advisory'),
  }).optional(),
  // Context HUD (wave 3B) — a single pinned Telegram message in the owner's
  // chat that shows context-window usage (bar + percentage) plus the «Сжать»
  // action button, refreshed after each turn (SessionStart / Stop hooks).
  // Default ON.
  //
  // The whole block is OPTIONAL (no `.default({})`) so `hud` reads as
  // `hud?: { enabled: boolean }` on the inferred type — existing full-config
  // test literals that predate this field stay valid without adding it.
  // `resolveHudEnabled` applies the enabled-by-default fallback in one place.
  hud: z.object({
    enabled: z.boolean().default(true),
  }).optional(),
  // Rich Messages (M1, Bot API 10.1, 2026-06-14). When enabled, a DM reply
  // whose body fits 32768 bytes ships as a single RAW-markdown rich message
  // (Telegram renders tables/math/headings/task-lists/<details>/footnotes)
  // with a TRANSPARENT fallback to the HTML path on any rejection. Default
  // ON: the fallback makes it safe to enable everywhere — a build without the
  // method latches off after one call and behaves exactly like before.
  //
  // `perChatOptOut` holds chat_ids (as strings, matching the inbound
  // <channel chat_id="…">) that should NEVER receive rich messages — they
  // always take the HTML path. Use it to pin a specific chat to the legacy
  // rendering while the feature rolls out.
  //
  // Kill switch: set env TELEGRAM_RICH_MESSAGES to a falsy value (0/false/
  // no/off) to force enabled=false fleet-wide without editing config.json.
  richMessages: z.object({
    enabled: z.boolean().default(true),
    perChatOptOut: z.array(z.string()).default([]),
  }).default({}),
  // Model-free status card (#151): the plugin itself runs `command` on a timer
  // and keeps ONE private-chat widget up to date, with no model involvement.
  // Default OFF. OPTIONAL block (no `.default({})`), like `hud`, so existing
  // config literals stay valid. `command` is an argv array run WITHOUT a shell;
  // its stdout is the card state JSON (see docs/widgets.md).
  status_widget: z.object({
    enabled: z.boolean().default(false),
    chat_id: z.union([z.string(), z.number()]).transform((v) => String(v)).optional(),
    command: z.array(z.string().min(1)).default([]),
    interval_sec: z.number().int().min(15).default(60),
    timeout_ms: z.number().int().min(100).max(60_000).default(5000),
  }).superRefine((w, ctx) => {
    // Widgets work only in a private chat with the bot (positive integer id).
    if (w.chat_id !== undefined && !/^[1-9]\d*$/.test(w.chat_id)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['chat_id'],
        message: 'status_widget.chat_id must be a private chat id (a positive integer); groups, supergroups and channels are not supported by widgets',
      })
    }
    if (w.enabled && w.chat_id === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['chat_id'],
        message: 'status_widget.chat_id required when status_widget.enabled=true',
      })
    }
    if (w.enabled && w.command.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['command'],
        message: 'status_widget.command (a non-empty argv array) required when status_widget.enabled=true',
      })
    }
  }).optional(),
  // Dialogs on the session's screen (2026-12). The watchdog reads the agent's
  // pane every `poll_ms` and tells the owner when the session waits on a
  // dialog that no card in Telegram covers: after `after_ms` one message with
  // the redacted text of the screen and the /keys keypad. With `relay` on, a
  // dialog from the table in dialogs/detector.ts arrives as option buttons
  // instead, once it stayed for `relay.after_ms`.
  //
  // Default OFF, both. The buttons need the watchdog (it owns the capture
  // loop): `relay.enabled` alone does nothing.
  //
  // The bounds keep the promise «the owner hears within a minute»:
  // after_ms + poll_ms never exceeds 45 s.
  //
  // `picker_timeout_ms`: a picker (model, effort, resume) nobody answered is
  // closed with Esc, which changes nothing. Trust and bypass-mode dialogs are
  // never answered automatically.
  //
  // OPTIONAL block (no `.default({})`), resolved by resolveDialogsConfig.
  dialogs: z.object({
    watchdog: z.object({
      enabled: z.boolean().default(false),
      after_ms: z.number().int().min(5_000).max(30_000).default(20_000),
      poll_ms: z.number().int().min(1_000).max(15_000).default(5_000),
    }).default({}),
    relay: z.object({
      enabled: z.boolean().default(false),
      after_ms: z.number().int().min(0).max(30_000).default(3_000),
    }).default({}),
    picker_timeout_ms: z.number().int().min(30_000).max(3_600_000).default(300_000),
  }).optional(),
  // Live message: one silent Telegram message per turn segment with short
  // human-readable steps, edited in place and folded into one line when the
  // segment closes. Private owner chat only. Default OFF. OPTIONAL block (no
  // `.default({})`), like `status_widget`, so existing config literals stay
  // valid; read it through `resolveLiveProgressConfig`.
  //   min_edit_interval_ms / max_edits_per_min / max_edits_per_hour: the
  //     flood rules (an edit only when the content changed, never on a timer).
  //   fold_min_steps / fold_min_sec: a closed segment folds into one line when
  //     it reached either threshold and is deleted otherwise.
  //   with_mirror: run next to the terminal mirror in the same private chat
  //     instead of replacing it; /live and /mirror then switch separately.
  // Kill switch: env TELEGRAM_LIVE_PROGRESS with a falsy value (0/false/no/off).
  live_progress: z.object({
    enabled: z.boolean().default(false),
    min_edit_interval_ms: z.number().int().nonnegative().default(6000),
    max_edits_per_min: z.number().int().positive().default(6),
    max_edits_per_hour: z.number().int().positive().default(90),
    fold_min_steps: z.number().int().positive().default(3),
    fold_min_sec: z.number().int().nonnegative().default(30),
    with_mirror: z.boolean().default(false),
  }).optional(),
  // Live phrase: while an answer is prepared the owner's private chat shows one
  // short line, «icon + phrase», that follows the real step and disappears with
  // the answer (status/live-phrase.ts). Default OFF. OPTIONAL block (no
  // `.default({})`), like `live_progress`. Where it is on, the status bubble,
  // the live message, the progress card and the task mirror stay silent.
  //   min_edit_interval_ms: the shortest gap between two edits; it grows with
  //     the number of edits in the last hour (flood control).
  //   ttl_ms: a line with no event for this long is removed.
  //   typing: also show «печатает…» under the bot's name while the turn works.
  //   sticker: absolute path of a .tgs, .webp or .webm file, shown above the
  //     phrase when Telegram does not let the bot send custom emoji. The file
  //     is checked at start; a value that cannot be used is warned about and
  //     ignored, hence the catch.
  live_phrase: z.object({
    enabled: z.boolean().default(false),
    typing: z.boolean().default(true),
    min_edit_interval_ms: z.number().int().min(2000).default(2000),
    ttl_ms: z.number().int().min(10_000).default(600_000),
    sticker: z.string().optional().catch(''),
    topics: z.unknown().transform((value) =>
      parseLivePhraseTopics(value, (reason) => console.warn(`live_phrase.topics: ${reason}`))),
    topic_hold_ms: z.number().int().nonnegative().max(60_000).catch(2500),
    topic_min_gap_ms: z.number().int().nonnegative().max(600_000).catch(8000),
    states: z.object({
      thinking: LivePhraseStateSchema,
      reading: LivePhraseStateSchema,
      searching: LivePhraseStateSchema,
      editing: LivePhraseStateSchema,
      command: LivePhraseStateSchema,
      writing: LivePhraseStateSchema,
    }).default({}),
  }).optional(),
  // Updates of groups and channels as files for another program on this
  // machine, see telegram/update-tap.ts. No key: nothing is written, and
  // Telegram is asked for the same updates as ever. A block that makes no sense
  // names no folder: the tap stays off and says so, the channel runs.
  update_tap: z.object({
    dir: z.string(),
    max_files: z.number().int().positive(),
  }).optional().catch({ dir: '', max_files: 1 }),
})
export type AppConfig = z.infer<typeof AppConfigSchema>
export type LiveProgressConfig = NonNullable<AppConfig['live_progress']>
export type LivePhraseConfig = NonNullable<AppConfig['live_phrase']>

// The live message settings with defaults applied (the block is optional).
export function resolveLiveProgressConfig(config: AppConfig): LiveProgressConfig {
  return config.live_progress ?? {
    enabled: false,
    min_edit_interval_ms: 6000,
    max_edits_per_min: 6,
    max_edits_per_hour: 90,
    fold_min_steps: 3,
    fold_min_sec: 30,
    with_mirror: false,
  }
}

// ─────────────────────────────────────────────────────────────────────
// RuntimeEnv — environment variables that can override config.json
// ─────────────────────────────────────────────────────────────────────

export const RuntimeEnvSchema = z.object({
  TELEGRAM_BOT_TOKEN: z.string().min(1),
  TELEGRAM_STATE_DIR: z.string().optional(),
  TELEGRAM_CONFIG_FILE: z.string().optional(),
  TELEGRAM_EXPECTED_BOT_ID: z.coerce.number().int().positive().optional(),
  TELEGRAM_ALLOWED_USER_IDS: z.string().optional(), // CSV
  // CSV of chat ids; entries may be integers (user/group/channel id, possibly
  // negative for supergroups) or @username strings. In a Telegram DM
  // `chat.id == user.id`, so a DM-only deployment typically sets this to the
  // same value as TELEGRAM_ALLOWED_USER_IDS — without this, gate.ts:
  // chat_not_allowed silently drops every inbound DM.
  TELEGRAM_ALLOWED_CHAT_IDS: z.string().optional(),
  TELEGRAM_WORKSPACE_ROOT: z.string().optional(),
  TELEGRAM_STATUS_INTERVAL_MS: z.coerce.number().int().positive().optional(),
  TELEGRAM_ALBUM_FLUSH_MS: z.coerce.number().int().positive().optional(),
  GROQ_API_KEY: z.string().optional(),
  LOORE_API_KEY: z.string().optional(),
  TELEGRAM_WEBHOOK_HOST: z.string().optional(),
  TELEGRAM_WEBHOOK_PORT: z.coerce.number().int().min(0).optional(),
  TELEGRAM_WEBHOOK_TOKEN: z.string().optional(),
  // Phase 8 memory env overrides. ENABLED accepts the usual truthy strings
  // (1/true/yes, case-insensitive); anything else parses as false so a
  // typo doesn't silently turn the feature on.
  TELEGRAM_MEMORY_ENABLED: z
    .string()
    .transform((v) => /^(1|true|yes|on)$/i.test(v))
    .optional(),
  TELEGRAM_MEMORY_WORKSPACE: z.string().optional(),
  TELEGRAM_MEMORY_LOGS_PATH: z.string().optional(),
  TELEGRAM_MEMORY_SOURCE_TAG: z.string().optional(),
  TELEGRAM_MEMORY_AGENT_LABEL: z.string().optional(),
  // PLAN.md Scope A only ships static allowlist mode; `pairing` is reserved
  // for Scope B. We accept both values at the schema level so we can emit
  // a clear, scope-aware error message (the bare `z.enum(['static'])` form
  // gave a cryptic "Invalid enum value" that didn't explain why).
  TELEGRAM_ACCESS_MODE: z
    .enum(['static', 'pairing'])
    .refine((v) => v === 'static', {
      message:
        "TELEGRAM_ACCESS_MODE=pairing not supported in this server build (use 'allowlist'); see PLAN.md Scope B",
    })
    .optional(),
  // Multichat (Phase 3, 2026-05-23). ENABLED accepts the same truthy
  // strings as TELEGRAM_MEMORY_ENABLED so the two flags share a mental
  // model. Paths are passed through verbatim — server.ts resolves
  // defaults relative to workspace_dir.
  TELEGRAM_MULTICHAT_ENABLED: z
    .string()
    .transform((v) => /^(1|true|yes|on)$/i.test(v))
    .optional(),
  TELEGRAM_MULTICHAT_POLICY_PATH: z.string().optional(),
  TELEGRAM_MULTICHAT_STATE_DIR: z.string().optional(),
  TELEGRAM_MULTICHAT_WORKSPACE_DIR: z.string().optional(),
  // AskUserQuestion relay (PRX-1 TASK-6, 2026-05-27). ENABLED follows the
  // same truthy convention as the multichat/memory flags so operators
  // memorise one mental model. ALLOWED_USER_IDS is CSV (parsed below with
  // a stricter parser than z.coerce — negative / non-integer / empty
  // entries must throw clearly, not silently coerce to NaN).
  TELEGRAM_ASK_USER_QUESTION_ENABLED: z
    .string()
    .transform((v) => /^(1|true|yes|on)$/i.test(v))
    .optional(),
  TELEGRAM_ASK_USER_QUESTION_TIMEOUT_MS: z.coerce.number().int().positive().optional(),
  TELEGRAM_ASK_USER_QUESTION_ALLOWED_USER_IDS: z.string().optional(), // CSV
  TELEGRAM_ASK_USER_QUESTION_MAX_PREVIEW_CHARS: z.coerce.number().int().positive().optional(),
  // Rich Messages (M1, 2026-06-14). Kill switch: a falsy value
  // (0/false/no/off, case-insensitive) forces richMessages.enabled=false;
  // anything else (1/true/yes/on …) forces it true. Unset = config.json /
  // schema default (true). Parsed to a boolean here; layered onto the
  // richMessages block in loadConfig.
  TELEGRAM_RICH_MESSAGES: z
    .string()
    .transform((v) => !/^(0|false|no|off)$/i.test(v.trim()))
    .optional(),
  // CSV of chat_ids that always take the HTML path (never rich). Mirrors the
  // CSV chat-id parsing used for the allowlist; stored as strings to match
  // the inbound <channel chat_id="…"> form the reply tool compares against.
  TELEGRAM_RICH_MESSAGES_PER_CHAT_OPT_OUT: z.string().optional(), // CSV
  // Live message kill switch: a falsy value (0/false/no/off) forces
  // live_progress.enabled=false. Any other value changes nothing: the
  // feature is switched on only in config.json.
  TELEGRAM_LIVE_PROGRESS: z
    .string()
    .transform((v) => !/^(0|false|no|off)$/i.test(v.trim()))
    .optional(),
})
export type RuntimeEnv = z.infer<typeof RuntimeEnvSchema>

// ─────────────────────────────────────────────────────────────────────
// Secret redaction. Thin wrapper over the unified `redactSecrets` (see
// src/safety/redact.ts). Kept here for back-compat with src/log.ts and
// src/server.ts — those still import `redactToken` by name. Anything
// new should import `redactSecrets` directly.
// ─────────────────────────────────────────────────────────────────────

import { redactSecrets } from './safety/redact.js'

export function redactToken(message: string, extraSecrets: ReadonlyArray<string> = []): string {
  return redactSecrets(message, extraSecrets)
}

// ─────────────────────────────────────────────────────────────────────
// loadConfig — merges env + config.json into validated AppConfig.
// Order of precedence: env > config.json > schema defaults.
// Errors are re-thrown with the bot token redacted.
// ─────────────────────────────────────────────────────────────────────

function pickEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // Filter to only known keys so Zod's `unknownKeys` (default strip) is irrelevant
  // and we don't accidentally pipe unrelated env into validation.
  const keys = Object.keys(RuntimeEnvSchema.shape)
  const out: NodeJS.ProcessEnv = {}
  for (const k of keys) {
    if (env[k] !== undefined) out[k] = env[k]
  }
  return out
}

function parseCsvUserIds(csv: string): number[] {
  const ids: number[] = []
  for (const raw of csv.split(',')) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    const n = Number(trimmed)
    if (!Number.isInteger(n) || n <= 0) {
      throw new Error(`invalid user id in CSV: ${JSON.stringify(trimmed)}`)
    }
    ids.push(n)
  }
  return ids
}

// Chat ids are heterogeneous: groups/supergroups are negative ints, users
// are positive ints, channels can be referenced as @username strings. We
// keep @-prefixed entries as strings and require everything else to be a
// non-zero integer.
function parseCsvChatIds(csv: string): Array<number | string> {
  const ids: Array<number | string> = []
  for (const raw of csv.split(',')) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    if (trimmed.startsWith('@')) {
      ids.push(trimmed)
      continue
    }
    const n = Number(trimmed)
    if (!Number.isInteger(n) || n === 0) {
      throw new Error(`invalid chat id in CSV: ${JSON.stringify(trimmed)}`)
    }
    ids.push(n)
  }
  return ids
}

export function loadConfig(env: NodeJS.ProcessEnv): AppConfig {
  let parsedEnv: RuntimeEnv
  try {
    parsedEnv = RuntimeEnvSchema.parse(pickEnv(env))
  } catch (err) {
    throw new Error(redactToken(`invalid env: ${err instanceof Error ? err.message : String(err)}`))
  }

  const configPath = configFilePath(parsedEnv)

  // Read config.json if it exists. Missing file is fine — defaults apply.
  let fileConfig: Record<string, unknown> = {}
  if (existsSync(configPath)) {
    try {
      const raw = readFileSync(configPath, 'utf8')
      const parsed: unknown = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        fileConfig = parsed as Record<string, unknown>
      } else {
        throw new Error(`config.json must be a JSON object`)
      }
    } catch (err) {
      throw new Error(redactToken(
        `failed to read config ${configPath}: ${err instanceof Error ? err.message : String(err)}`,
      ))
    }
  }

  // Apply env overrides on top of file config. Env wins.
  const merged: Record<string, unknown> = { ...fileConfig }

  if (parsedEnv.TELEGRAM_EXPECTED_BOT_ID !== undefined) {
    merged.bot_id = parsedEnv.TELEGRAM_EXPECTED_BOT_ID
  } else if (merged.bot_id === undefined) {
    const own = /^([1-9]\d*):/.exec(parsedEnv.TELEGRAM_BOT_TOKEN)?.[1]
    if (own === undefined) {
      throw new Error('bot ID not configured: TELEGRAM_BOT_TOKEN does not look like <number>:<secret>; fix the token or set TELEGRAM_EXPECTED_BOT_ID')
    }
    merged.bot_id = Number(own)
  }
  if (parsedEnv.TELEGRAM_ALLOWED_USER_IDS !== undefined) {
    merged.allowed_user_ids = parseCsvUserIds(parsedEnv.TELEGRAM_ALLOWED_USER_IDS)
  }
  if (parsedEnv.TELEGRAM_ALLOWED_CHAT_IDS !== undefined) {
    merged.allowed_chat_ids = parseCsvChatIds(parsedEnv.TELEGRAM_ALLOWED_CHAT_IDS)
  }
  if (parsedEnv.TELEGRAM_WORKSPACE_ROOT !== undefined) {
    merged.workspace_root = parsedEnv.TELEGRAM_WORKSPACE_ROOT
  }

  // Nested overrides: status.interval_ms, album.flush_ms, webhook.{host,port}
  const status = (merged.status && typeof merged.status === 'object' ? merged.status : {}) as Record<string, unknown>
  if (parsedEnv.TELEGRAM_STATUS_INTERVAL_MS !== undefined) {
    status.interval_ms = parsedEnv.TELEGRAM_STATUS_INTERVAL_MS
  }
  if (Object.keys(status).length > 0) merged.status = status

  const album = (merged.album && typeof merged.album === 'object' ? merged.album : {}) as Record<string, unknown>
  if (parsedEnv.TELEGRAM_ALBUM_FLUSH_MS !== undefined) {
    album.flush_ms = parsedEnv.TELEGRAM_ALBUM_FLUSH_MS
  }
  if (Object.keys(album).length > 0) merged.album = album

  const webhook = (merged.webhook && typeof merged.webhook === 'object' ? merged.webhook : {}) as Record<string, unknown>
  if (parsedEnv.TELEGRAM_WEBHOOK_HOST !== undefined) webhook.host = parsedEnv.TELEGRAM_WEBHOOK_HOST
  if (parsedEnv.TELEGRAM_WEBHOOK_PORT !== undefined) webhook.port = parsedEnv.TELEGRAM_WEBHOOK_PORT
  if (Object.keys(webhook).length > 0) merged.webhook = webhook

  // Phase 8 memory env overrides.
  const memory = (merged.memory && typeof merged.memory === 'object' ? merged.memory : {}) as Record<string, unknown>
  if (parsedEnv.TELEGRAM_MEMORY_ENABLED !== undefined) memory.enabled = parsedEnv.TELEGRAM_MEMORY_ENABLED
  if (parsedEnv.TELEGRAM_MEMORY_WORKSPACE !== undefined) memory.workspace_path = parsedEnv.TELEGRAM_MEMORY_WORKSPACE
  if (parsedEnv.TELEGRAM_MEMORY_LOGS_PATH !== undefined) memory.logs_path = parsedEnv.TELEGRAM_MEMORY_LOGS_PATH
  if (parsedEnv.TELEGRAM_MEMORY_SOURCE_TAG !== undefined) memory.source_tag = parsedEnv.TELEGRAM_MEMORY_SOURCE_TAG
  if (parsedEnv.TELEGRAM_MEMORY_AGENT_LABEL !== undefined) memory.agent_label = parsedEnv.TELEGRAM_MEMORY_AGENT_LABEL
  if (Object.keys(memory).length > 0) merged.memory = memory

  // Multichat env overrides (Phase 3, 2026-05-23). Same pattern as the
  // memory block: take an existing config.json sub-object if present,
  // layer env on top, and only emit the sub-object when something is set
  // — leaving it undefined lets Zod apply schema defaults cleanly.
  const multichat = (merged.multichat && typeof merged.multichat === 'object' ? merged.multichat : {}) as Record<string, unknown>
  if (parsedEnv.TELEGRAM_MULTICHAT_ENABLED !== undefined) multichat.enabled = parsedEnv.TELEGRAM_MULTICHAT_ENABLED
  if (parsedEnv.TELEGRAM_MULTICHAT_POLICY_PATH !== undefined) multichat.policy_path = parsedEnv.TELEGRAM_MULTICHAT_POLICY_PATH
  if (parsedEnv.TELEGRAM_MULTICHAT_STATE_DIR !== undefined) multichat.state_dir = parsedEnv.TELEGRAM_MULTICHAT_STATE_DIR
  if (parsedEnv.TELEGRAM_MULTICHAT_WORKSPACE_DIR !== undefined) multichat.workspace_dir = parsedEnv.TELEGRAM_MULTICHAT_WORKSPACE_DIR
  if (Object.keys(multichat).length > 0) merged.multichat = multichat

  // AskUserQuestion env overrides (PRX-1 TASK-6, 2026-05-27). Same layering
  // pattern as the multichat block above.
  const askUserQuestion = (merged.ask_user_question && typeof merged.ask_user_question === 'object'
    ? merged.ask_user_question
    : {}) as Record<string, unknown>
  if (parsedEnv.TELEGRAM_ASK_USER_QUESTION_ENABLED !== undefined) {
    askUserQuestion.enabled = parsedEnv.TELEGRAM_ASK_USER_QUESTION_ENABLED
  }
  if (parsedEnv.TELEGRAM_ASK_USER_QUESTION_TIMEOUT_MS !== undefined) {
    askUserQuestion.timeout_ms = parsedEnv.TELEGRAM_ASK_USER_QUESTION_TIMEOUT_MS
  }
  if (parsedEnv.TELEGRAM_ASK_USER_QUESTION_ALLOWED_USER_IDS !== undefined) {
    askUserQuestion.allowed_user_ids = parseCsvUserIds(parsedEnv.TELEGRAM_ASK_USER_QUESTION_ALLOWED_USER_IDS)
  }
  if (parsedEnv.TELEGRAM_ASK_USER_QUESTION_MAX_PREVIEW_CHARS !== undefined) {
    askUserQuestion.max_preview_chars = parsedEnv.TELEGRAM_ASK_USER_QUESTION_MAX_PREVIEW_CHARS
  }
  if (Object.keys(askUserQuestion).length > 0) merged.ask_user_question = askUserQuestion

  // Rich Messages env overrides (M1, 2026-06-14). Same layering pattern: take
  // the config.json sub-object if present, layer env on top, emit only when
  // something is set so Zod applies schema defaults cleanly otherwise.
  const richMessages = (merged.richMessages && typeof merged.richMessages === 'object'
    ? merged.richMessages
    : {}) as Record<string, unknown>
  if (parsedEnv.TELEGRAM_RICH_MESSAGES !== undefined) {
    richMessages.enabled = parsedEnv.TELEGRAM_RICH_MESSAGES
  }
  if (parsedEnv.TELEGRAM_RICH_MESSAGES_PER_CHAT_OPT_OUT !== undefined) {
    // Chat ids stay as strings (matching the inbound <channel chat_id="…">).
    // Reuse parseCsvChatIds for validation, then stringify each entry.
    richMessages.perChatOptOut = parseCsvChatIds(parsedEnv.TELEGRAM_RICH_MESSAGES_PER_CHAT_OPT_OUT).map(String)
  }
  if (Object.keys(richMessages).length > 0) merged.richMessages = richMessages

  // Live message kill switch: env can only turn it OFF. It does not add the
  // block: an absent block means off already, and no /live command.
  if (parsedEnv.TELEGRAM_LIVE_PROGRESS === false && merged.live_progress !== undefined) {
    const liveProgress = (merged.live_progress && typeof merged.live_progress === 'object'
      ? merged.live_progress
      : {}) as Record<string, unknown>
    merged.live_progress = { ...liveProgress, enabled: false }
  }

  if (merged.allowed_user_ids === undefined || (Array.isArray(merged.allowed_user_ids) && merged.allowed_user_ids.length === 0)) {
    throw new Error('owner ID not configured: set allowed_user_ids in config.json or TELEGRAM_ALLOWED_USER_IDS (comma-separated positive Telegram user IDs); implicit owner access has been removed')
  }

  // An explicitly configured owner is the only source of implicit DM and
  // relay recipients. Explicit lists (including intentionally empty ones) win.
  if (merged.allowed_chat_ids === undefined) merged.allowed_chat_ids = merged.allowed_user_ids
  if (merged.permission_relay === undefined) {
    merged.permission_relay = { allowed_user_ids: merged.allowed_user_ids }
  } else if (merged.permission_relay !== null && typeof merged.permission_relay === 'object' && !Array.isArray(merged.permission_relay)) {
    const relay = merged.permission_relay as Record<string, unknown>
    if (relay.allowed_user_ids === undefined) {
      merged.permission_relay = { ...relay, allowed_user_ids: merged.allowed_user_ids }
    }
  }

  try {
    return AppConfigSchema.parse(merged)
  } catch (err) {
    throw new Error(redactToken(
      `invalid config: ${err instanceof Error ? err.message : String(err)}`,
    ))
  }
}

// ─────────────────────────────────────────────────────────────────────
// StatePaths — all on-disk locations relative to state root.
// ─────────────────────────────────────────────────────────────────────

export type StatePaths = {
  root: string
  env: string
  config: string
  allowlist: string
  pid: string
  lock: string
  updateOffset: string
  inbox: string
  sessionIds: string
  deadLetterUpdates: string
  deadLetterWebhook: string
  // M4 (2026-07-10): quarantine bucket for OUTBOUND Telegram sends that failed
  // after the bounded retry policy exhausted (network / 5xx / 429). Distinct
  // from the inbound `updates`/`webhook` buckets so operators can triage
  // delivery failures separately.
  deadLetterOutbound: string
  logs: {
    server: string
    telegram: string
    permissions: string
    webhook: string
    /**
     * AskUserQuestion relay audit JSONL (PRX-1 TASK-6, 2026-05-27).
     * Event types written by TASK-1: `request_created`, `request_answered`,
     * `request_timeout`, `request_unauthorized`, `request_duplicate`.
     * Path is exposed here; TASK-1 is the only writer.
     */
    ask_user_question: string
    /**
     * Permission-gate relay audit JSONL (2026-06-09). Event types:
     * `request_created`, `request_resolved`. Written by the webhook route.
     */
    permission_gate: string
  }
}

export function getStatePaths(_config: AppConfig, env: RuntimeEnv): StatePaths {
  const root = env.TELEGRAM_STATE_DIR ?? join(homedir(), '.claude', 'channels', 'dashi-telegram-canary')
  return {
    root,
    env: join(root, '.env'),
    config: configFilePath(env),
    // M4 (PLAN.md alignment): the persisted allowlist file is `allowlist.json`.
    // Earlier code used `access.json` (inherited from the official plugin).
    // The boot path in server.ts performs a one-shot migration of any stale
    // `access.json` → `allowlist.json` so existing deployments don't lose state.
    allowlist: join(root, 'allowlist.json'),
    pid: join(root, 'bot.pid'),
    lock: join(root, 'bot.lock'),
    updateOffset: join(root, 'update-offset'),
    inbox: join(root, 'inbox'),
    sessionIds: join(root, 'session-ids'),
    deadLetterUpdates: join(root, 'dead-letter', 'updates'),
    deadLetterWebhook: join(root, 'dead-letter', 'webhook'),
    deadLetterOutbound: join(root, 'dead-letter', 'outbound'),
    logs: {
      server: join(root, 'logs', 'server.log'),
      telegram: join(root, 'logs', 'telegram.log'),
      // L3 (PLAN.md alignment): the audit log is JSONL, not plain log lines.
      // Renamed so log shippers configured for *.jsonl pick it up correctly.
      permissions: join(root, 'logs', 'permissions.jsonl'),
      webhook: join(root, 'logs', 'webhook.log'),
      ask_user_question: join(root, 'logs', 'ask-user-question.jsonl'),
      permission_gate: join(root, 'logs', 'permission-gate.jsonl'),
    },
  }
}

// ─────────────────────────────────────────────────────────────────────
// resolveAskUserQuestionAllowedUserIds — single source of truth for the
// AskUserQuestion recipient set. When the operator omits
// `ask_user_question.allowed_user_ids` in config.json / env, the relay
// inherits `permission_relay.allowed_user_ids`. Callers (TASK-1 state
// machine, TASK-3 HTTP routes) MUST go through this helper rather than
// reading the raw field, so a single change to permission_relay
// propagates automatically and the two lists can never drift.
//
// The optional `log` argument lets boot code emit a single line noting
// whether the fallback fired — useful in tests (spy on the logger) and
// in prod (operator sees the resolved set in server.log on startup).
// ─────────────────────────────────────────────────────────────────────

export interface AllowedUserIdsLogger {
  info: (msg: string, fields?: Record<string, unknown>) => void
}

export function resolveAskUserQuestionAllowedUserIds(
  config: AppConfig,
  log?: AllowedUserIdsLogger,
): readonly number[] {
  const explicit = config.ask_user_question.allowed_user_ids
  if (explicit !== undefined) {
    if (log) {
      log.info('ask_user_question: using explicit allowed_user_ids', {
        count: explicit.length,
        fallback: false,
      })
    }
    return explicit
  }
  const inherited = config.permission_relay.allowed_user_ids
  if (log) {
    log.info('ask_user_question: allowed_user_ids unset, inheriting from permission_relay', {
      count: inherited.length,
      fallback: true,
    })
  }
  return inherited
}

// ─────────────────────────────────────────────────────────────────────
// resolvePermissionGateAllowedUserIds — single source of truth for the
// permission-gate Allow/Deny answerer set. Same inheritance contract as
// AskUserQuestion: explicit `permission_gate.allowed_user_ids` wins,
// otherwise inherit `permission_relay.allowed_user_ids`. This set
// authorizes both who the prompt is sent to (DM chat == first id) and who
// may resolve it.
// ─────────────────────────────────────────────────────────────────────

export function resolvePermissionGateAllowedUserIds(
  config: AppConfig,
  log?: AllowedUserIdsLogger,
): readonly number[] {
  const explicit = config.permission_gate.allowed_user_ids
  if (explicit !== undefined) {
    if (log) log.info('permission_gate: using explicit allowed_user_ids', { count: explicit.length, fallback: false })
    return explicit
  }
  const inherited = config.permission_relay.allowed_user_ids
  if (log) log.info('permission_gate: allowed_user_ids unset, inheriting from permission_relay', { count: inherited.length, fallback: true })
  return inherited
}

// Outside these limits `timeout_ms` is taken for a slip (seconds written as
// milliseconds; a number a timer cannot hold fires at once), and a slip must
// not shorten the owner's time to refuse.
const SILENCE_ALLOW_MIN_MS = 10_000
const SILENCE_ALLOW_MAX_MS = 3_600_000

/**
 * How long the owner may stay silent before a permission card is allowed
 * automatically, or undefined when silence is a refusal (the default, and the
 * answer for anything missing, unreadable or implausible).
 */
export function resolveSilenceAllowMs(config: AppConfig): number | undefined {
  const { on_silence: onSilence, timeout_ms: timeoutMs } = config.permission_gate
  if (onSilence !== 'allow') return undefined
  return timeoutMs >= SILENCE_ALLOW_MIN_MS && timeoutMs <= SILENCE_ALLOW_MAX_MS ? timeoutMs : undefined
}

// ─────────────────────────────────────────────────────────────────────
// resolveGuestModeAllowedUserIds — single source of truth for who may
// summon the bot via a guest @-mention. Explicit `guest_mode
// .allowed_user_ids` wins; otherwise inherit the top-level
// `allowed_user_ids` (the owner DM allowlist). Callers MUST go through
// this helper so the fallback lives in exactly one place.
// ─────────────────────────────────────────────────────────────────────

export interface DialogsConfig {
  watchdogEnabled: boolean
  /** Option buttons for known menus; needs the watchdog. */
  relayEnabled: boolean
  afterMs: number
  pollMs: number
  menuAfterMs: number
  pickerTimeoutMs: number
}

// resolveDialogsConfig — the `dialogs` block with its defaults. A missing
// block means everything is off.
export function resolveDialogsConfig(config: AppConfig): DialogsConfig {
  const d = config.dialogs
  const watchdogEnabled = d?.watchdog.enabled ?? false
  return {
    watchdogEnabled,
    relayEnabled: watchdogEnabled && (d?.relay.enabled ?? false),
    afterMs: d?.watchdog.after_ms ?? 20_000,
    pollMs: d?.watchdog.poll_ms ?? 5_000,
    menuAfterMs: d?.relay.after_ms ?? 3_000,
    pickerTimeoutMs: d?.picker_timeout_ms ?? 300_000,
  }
}

// resolveGuestModeEnabled — whether Guest Mode handling is active. The
// `guest_mode` block is optional; a missing block means OFF (unlike `hud`,
// which defaults ON — guest handling must be a deliberate opt-in).
export function resolveGuestModeEnabled(config: AppConfig): boolean {
  return config.guest_mode?.enabled ?? false
}

// resolveGuestCollapseThreshold — visible characters above which a guest
// answer is collapsed into one expandable quote. Default 350.
export function resolveGuestCollapseThreshold(config: AppConfig): number {
  return config.guest_mode?.collapse_threshold ?? DEFAULT_GUEST_COLLAPSE_THRESHOLD
}

export function resolveGuestModeAllowedUserIds(
  config: AppConfig,
  log?: AllowedUserIdsLogger,
): readonly number[] {
  const explicit = config.guest_mode?.allowed_user_ids
  if (explicit !== undefined) {
    if (log) log.info('guest_mode: using explicit allowed_user_ids', { count: explicit.length, fallback: false })
    return explicit
  }
  const inherited = config.allowed_user_ids
  if (log) log.info('guest_mode: allowed_user_ids unset, inheriting from allowed_user_ids', { count: inherited.length, fallback: true })
  return inherited
}

// ─────────────────────────────────────────────────────────────────────
// resolveContextWindowTokens — the model context-window size used by
// /status (context usage) and the context HUD. Callers MUST go through this
// helper rather than reading the raw field so the 200k default is applied in
// exactly one place. Default matches the Claude 200k-token window.
// ─────────────────────────────────────────────────────────────────────

export const DEFAULT_CONTEXT_WINDOW_TOKENS = 200_000

// ─────────────────────────────────────────────────────────────────────
// Model → context-window table. Matched by case-insensitive SUBSTRING on the
// session model id (the id the SessionStart/Stop hook reports, e.g.
// `claude-fable-5`, `claude-opus-4-8`, `claude-sonnet-5`). First match wins,
// so order from most-specific/largest to least. A wrong guess here is never
// fatal — it is correctable at runtime via the `context_window_tokens` config
// key or the `JARVIS_CONTEXT_WINDOW` env var (resolveContextWindowOverride),
// which ALWAYS win over this table.
//
// Sonnet-5 is kept at 200k: the repo carries no evidence of a 1M Sonnet-5
// window at time of writing. If that changes, either add a rule or set the
// override — no other code touch needed.
// ─────────────────────────────────────────────────────────────────────

export interface ModelContextWindowRule {
  // Lowercased substring matched against the (lowercased) model id.
  match: string
  // Context-window size in tokens for a model whose id contains `match`.
  windowTokens: number
}

export const MODEL_CONTEXT_WINDOWS: ReadonlyArray<ModelContextWindowRule> = [
  // Fable 5 ships a 1M-token context window.
  { match: 'fable', windowTokens: 1_000_000 },
  // Opus 5.x ships a 1M-token context window, with or without the [1m] marker
  // (issue #122). A plan that still gives 200k: set `context_window_tokens`.
  { match: 'claude-opus-5', windowTokens: 1_000_000 },
  // Opus 4.x (any minor) — 200k.
  { match: 'claude-opus-4', windowTokens: 200_000 },
  // Sonnet 5 / Sonnet 4 — 200k (see note above re: Sonnet-5).
  { match: 'claude-sonnet-5', windowTokens: 200_000 },
  { match: 'sonnet-4', windowTokens: 200_000 },
  // Haiku — 200k.
  { match: 'haiku', windowTokens: 200_000 },
]

// Explicit «[1m]» / «1m» context-window marker. Claude Code annotates a
// 1M-window model variant this way (e.g. `claude-opus-4-8[1m]`), so the marker
// is authoritative and beats the family table — an Opus-1M session must not be
// under-reported as 200k. Matches the bracketed form and a standalone `1m`
// token (word-boundaried so it never trips on unrelated ids).
const ONE_MILLION_MARKER = /\[1m\]|(?:^|[^a-z0-9])1m(?:[^a-z0-9]|$)/i

// The 1M marker is NOT always echoed back by the API. Claude Code launched as
// `claude --model claude-opus-5[1m]` serves turns whose transcript `model` is
// the BARE id `claude-opus-5` — the marker survives only in the CLI argv. So a
// transcript id alone cannot tell a 200k Opus-5 session from a 1M one, and the
// family table (honest 200k default) under-reports the window by 5x. The launch
// flag is the missing fact: when it carries the marker AND names the same model
// the transcript reports, the session IS the 1M variant.
//
// Parse the model id out of a Claude Code argv array (`--model <id>` or
// `--model=<id>`). PURE. Returns undefined when the flag is absent or has no
// value. The LAST occurrence wins, matching CLI flag semantics.
export function parseLaunchModelFlag(argv: readonly string[]): string | undefined {
  let found: string | undefined
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === undefined) continue
    // `--` ends option parsing; everything after it is positional (codex LOW).
    if (arg === '--') break
    if (arg === '--model') {
      // Reset FIRST: a later malformed `--model` overrides an earlier good one,
      // matching real CLI semantics — the flag was re-specified (codex LOW).
      found = undefined
      const next = argv[i + 1]
      // A bare trailing `--model`, or one followed by another flag, has no value.
      if (next !== undefined && next.length > 0 && !next.startsWith('-')) found = next
      continue
    }
    if (arg.startsWith('--model=')) {
      const value = arg.slice('--model='.length)
      found = value.length > 0 ? value : undefined
    }
  }
  return found
}

// Strip an explicit window marker from a model id, leaving the bare id used to
// compare a launch flag against a transcript-reported model.
function stripWindowMarker(id: string): string {
  return id.replace(/\[1m\]/gi, '').trim()
}

// Does `launchModel` prove that `id` (a transcript model id, lowercased, with no
// marker of its own) is running the 1M variant? Only when the launch flag both
// carries the marker AND names EXACTLY the model the transcript reports.
//
// Exact equality, not a family match: a family match in either direction lets a
// short alias (`--model opus[1m]`) claim a 1M window for every Opus id the
// session might later serve, which is not proof of anything (codex HIGH,
// 2026-08-18).
//
// KNOWN LIMIT: a mid-session `/model` switch BETWEEN the 1M and 200k variants of
// the SAME model is invisible here — both serve the identical bare transcript id
// (`claude-opus-5`), so the launch flag stays the only evidence and the HUD keeps
// reporting 1M until restart. Switching to any OTHER model is handled correctly
// (different id → no match). The operator override remains the escape hatch.
function launchProvesOneMillion(id: string, launchModel: string | undefined): boolean {
  if (launchModel === undefined || launchModel.length === 0) return false
  const launch = launchModel.toLowerCase()
  if (!ONE_MILLION_MARKER.test(launch)) return false
  return stripWindowMarker(launch) === id
}

// Normalize an operator-supplied window value to a usable token count, or
// undefined when it is unusable. Floor FIRST, then accept only >= 1 — the
// other order lets a fractional 0.5 pass the `> 0` check and floor to 0,
// producing a zero denominator (codex review MED, 2026-07-10).
function normalizeWindowValue(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined
  const floored = Math.floor(value)
  return floored >= 1 ? floored : undefined
}

// Token-boundary match of a family id against a model id (both lowercased).
// A raw substring check made 'claude-unfabled-5' match 'fable' → 1M (codex
// review LOW, 2026-07-10). The family must be delimited by a separator
// (- / : _ .) or the start/end of the string on BOTH sides; separators INSIDE
// the family id (e.g. 'claude-opus-4') still match normally.
const FAMILY_SEPARATORS = new Set(['-', '/', ':', '_', '.'])

function matchesModelFamily(id: string, family: string): boolean {
  let from = 0
  while (from <= id.length - family.length) {
    const idx = id.indexOf(family, from)
    if (idx === -1) return false
    const before = idx === 0 ? undefined : id[idx - 1]
    const afterChar = id[idx + family.length]
    const boundary = (c: string | undefined): boolean =>
      c === undefined || FAMILY_SEPARATORS.has(c)
    if (boundary(before) && boundary(afterChar)) return true
    from = idx + 1
  }
  return false
}

/**
 * Resolve the context-window size (tokens) for a session model id.
 *
 * Priority (first hit wins):
 *  1. `opts.override` — an explicit operator value (config `context_window_tokens`
 *     / `JARVIS_CONTEXT_WINDOW`). ALWAYS wins so a wrong table guess is fixable
 *     without a code change.
 *  2. An explicit `[1m]` / `1m` window marker on the model id → 1M.
 *  3. `opts.launchModel` — the CLI `--model` flag — when it carries the marker
 *     and names the SAME model the transcript reports → 1M. Covers the ids the
 *     API returns bare (e.g. `claude-opus-5` served by `--model
 *     claude-opus-5[1m]`), where the marker exists only in the launch argv.
 *  4. The MODEL_CONTEXT_WINDOWS family table (first token-boundary match).
 *  5. `opts.fallback` (defaults to DEFAULT_CONTEXT_WINDOW_TOKENS = 200k) —
 *     unknown or absent model.
 *
 * PURE. Never throws, never returns 0 / negative — an honest 200k fallback is
 * always safer than a broken denominator.
 */
export function resolveContextWindowForModel(
  model: string | undefined,
  opts?: {
    override?: number | undefined
    fallback?: number | undefined
    launchModel?: string | undefined
  },
): number {
  const fallback = normalizeWindowValue(opts?.fallback) ?? DEFAULT_CONTEXT_WINDOW_TOKENS
  const override = normalizeWindowValue(opts?.override)
  if (override !== undefined) return override
  if (model === undefined || model.length === 0) return fallback
  const id = model.toLowerCase()
  if (ONE_MILLION_MARKER.test(id)) return 1_000_000
  if (launchProvesOneMillion(id, opts?.launchModel)) return 1_000_000
  for (const rule of MODEL_CONTEXT_WINDOWS) {
    if (matchesModelFamily(id, rule.match)) return rule.windowTokens
  }
  return fallback
}

/**
 * The EXPLICIT operator override for the context window, or `undefined` when
 * none is set. Precedence: config `context_window_tokens` > `JARVIS_CONTEXT_WINDOW`
 * env var. Returned separately from the default so callers with a session model
 * (the context HUD) can let the override win over model auto-detection while an
 * unset value falls through to the model table.
 */
export function resolveContextWindowOverride(config: AppConfig): number | undefined {
  // Normalize the config value like every other operator input. An UNUSABLE
  // config value (0, negative, NaN — possible when the config object bypassed
  // schema validation, e.g. test literals) must FALL THROUGH to the env check,
  // not suppress a valid JARVIS_CONTEXT_WINDOW (codex review MED, 2026-07-10).
  const fromConfig = normalizeWindowValue(config.context_window_tokens)
  if (fromConfig !== undefined) return fromConfig
  const env = process.env.JARVIS_CONTEXT_WINDOW
  if (env !== undefined && env.trim().length > 0) {
    return normalizeWindowValue(Number(env.trim()))
  }
  return undefined
}

/**
 * The configured context window with the 200k default applied. Legacy,
 * model-unaware callers (/status, oob) use this. Honors the same override
 * chain as resolveContextWindowOverride, then falls back to the 200k default.
 */
export function resolveContextWindowTokens(config: AppConfig): number {
  return resolveContextWindowOverride(config) ?? DEFAULT_CONTEXT_WINDOW_TOKENS
}

// ─────────────────────────────────────────────────────────────────────
// resolveHudEnabled — whether the pinned context HUD (wave 3B) is active.
// The `hud` config block is optional, so callers MUST go through this
// helper rather than reading `config.hud?.enabled` directly: the
// enabled-by-default fallback lives in exactly one place. A missing block
// (older config.json / test literal) and an explicit `{ enabled: true }`
// both resolve to true; only an explicit `{ enabled: false }` disables it.
// ─────────────────────────────────────────────────────────────────────

export function resolveHudEnabled(config: AppConfig): boolean {
  return config.hud?.enabled ?? true
}

// ─────────────────────────────────────────────────────────────────────
// resolveAskGuardMode — the effective ask-guard mode (autonomy M3). The
// `ask_guard` config block is optional, so callers MUST go through this
// helper rather than reading `config.ask_guard?.mode` directly: the
// 'advisory' default AND the direct-env overrides live in exactly one place.
//
// Precedence (first decisive wins):
//   1. kill-switch `ASK_GUARD_ENABLED` set to a falsy value (0/false/no/off)
//      → 'off' (a hard OFF that beats any configured mode);
//   2. `ASK_GUARD_MODE` env (off|advisory|block, case-insensitive);
//   3. `config.ask_guard.mode`;
//   4. 'advisory' (the calibration-week default).
//
// These two env vars are read from process.env directly (NOT via the
// TELEGRAM_-prefixed RuntimeEnvSchema) — the same pattern as
// resolveContextWindowOverride reading JARVIS_CONTEXT_WINDOW.
// ─────────────────────────────────────────────────────────────────────

export type AskGuardMode = 'off' | 'advisory' | 'block'

// Minimal structural logger (avoids importing the full Logger type here and a
// config.ts ↔ log.ts cycle). Matches Logger.warn's shape.
export interface AskGuardModeLogger {
  warn: (msg: string, ctx?: Record<string, unknown>) => void
}

export function resolveAskGuardMode(
  config: AppConfig,
  log?: AskGuardModeLogger,
): AskGuardMode {
  const enabled = process.env.ASK_GUARD_ENABLED
  if (enabled !== undefined && /^(0|false|no|off)$/i.test(enabled.trim())) {
    return 'off'
  }
  const envMode = process.env.ASK_GUARD_MODE
  if (envMode !== undefined && envMode.trim() !== '') {
    const m = envMode.trim().toLowerCase()
    if (m === 'off' || m === 'advisory' || m === 'block') return m
    // fix-loop #6 (Codex LOW-6): a SET-but-INVALID env value (e.g. «of», a typo
    // of «off») must NOT silently fall through to a configured `block` — that
    // would surprise-enable enforcement from a typo. Fail to the calibration
    // default (advisory) and warn, so the misconfiguration is visible.
    if (log) {
      log.warn('ASK_GUARD_MODE set to an invalid value — defaulting to advisory', {
        code: 'ask_guard_mode_invalid',
        value: envMode.trim().slice(0, 32),
      })
    }
    return 'advisory'
  }
  return config.ask_guard?.mode ?? 'advisory'
}

// ─────────────────────────────────────────────────────────────────────
// resolveOwnerChatIds — the OWNER DM chat ids for owner-only surfaces (the
// pinned context HUD + the owner command menu). FIX-8 (both reviews): these
// MUST come from the owner's DM ids, NEVER from `allowed_chat_ids` (which in
// multichat also lists group ids — a HUD with destructive buttons or the
// command menu pinned in a public group is a serious leak). Explicit
// `owner_chat_ids` wins; otherwise we fall back to `allowed_user_ids` (in a DM
// the chat id equals the positive user id). Positive ids only — a group id can
// never be an owner DM.
// ─────────────────────────────────────────────────────────────────────

export function resolveOwnerChatIds(config: AppConfig): readonly number[] {
  const explicit = config.owner_chat_ids
  if (explicit !== undefined && explicit.length > 0) {
    const positive = explicit.filter((n) => Number.isInteger(n) && n > 0)
    if (positive.length > 0) return positive
  }
  return config.allowed_user_ids
}

// ─────────────────────────────────────────────────────────────────────
// Who receives the terminal mirror and the live steps. ONE rule for the
// runtime, the installer, the updater and the doctor:
//   - owner_chat_ids names the owner;
//   - without it, the only allowed user is the owner;
//   - several allowed users without owner_chat_ids: nobody is verified. The
//     order of an allowlist says who may talk to the bot, not whose terminal it is.
// No recipient means nothing is sent; there is no fallback to another chat.
// ─────────────────────────────────────────────────────────────────────

export type OwnerSource = Pick<AppConfig, 'allowed_user_ids' | 'allowed_chat_ids' | 'owner_chat_ids'>

/** Private chats of the verified owners; empty when the config does not say who the owner is. */
export function resolveVerifiedOwnerIds(config: Omit<OwnerSource, 'allowed_chat_ids'>): readonly number[] {
  const explicit = (config.owner_chat_ids ?? []).filter((n) => Number.isInteger(n) && n > 0)
  if (explicit.length > 0) return explicit
  const users = [...new Set(config.allowed_user_ids)]
  return users.length === 1 ? users : []
}

export type DisplayRecipient =
  | { chat: string }
  | { chat: null, reason: 'ambiguous-owner' | 'owner-chat-not-allowed' }

/** The one private chat the terminal may be shown in: the first owner whose chat is allowed. */
export function resolveDisplayRecipient(config: OwnerSource): DisplayRecipient {
  const owners = resolveVerifiedOwnerIds(config).map(String)
  if (owners.length === 0) return { chat: null, reason: 'ambiguous-owner' }
  const allowed = new Set(config.allowed_chat_ids.map(String))
  const chat = owners.find((id) => allowed.has(id))
  return chat === undefined ? { chat: null, reason: 'owner-chat-not-allowed' } : { chat }
}
