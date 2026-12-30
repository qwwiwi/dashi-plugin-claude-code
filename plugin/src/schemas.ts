// Zod schemas for Telegram channel plugin.
// Wire-level and tool-arg shapes that are validated at boundaries.

import { z } from 'zod'

// Bot identity (from getMe)
export const BotIdentitySchema = z.object({
  id: z.number().int().positive(),
  username: z.string(),
  is_bot: z.literal(true),
})
export type BotIdentity = z.infer<typeof BotIdentitySchema>

// Guest answer URL button: https:// links only (incl. https://t.me/...).
// The literal prefix, no whitespace/control characters and no userinfo are
// required, and the CANONICAL form (URL.href) is what gets sent, so what was
// validated is what ships.
const URL_FORBIDDEN_CHARS_RE = /[\s\u0000-\u001f\u007f-\u009f]/

function canonicalHttpsUrl(value: string): string | undefined {
  if (value.length > 2048) return undefined
  if (!value.startsWith('https://') || URL_FORBIDDEN_CHARS_RE.test(value)) return undefined
  try {
    const u = new URL(value)
    if (u.protocol !== 'https:' || u.hostname === '' || u.username !== '' || u.password !== '') {
      return undefined
    }
    return u.href
  } catch {
    return undefined
  }
}

export const GuestButtonSchema = z
  .object({
    text: z
      .string()
      .min(1)
      .max(40)
      .refine(t => t.trim().length > 0, { message: 'button text must not be blank' }),
    url: z
      .string()
      .refine(v => canonicalHttpsUrl(v) !== undefined, {
        message: 'url must be a literal https:// link without spaces or control characters (https://t.me/... allowed)',
      })
      .transform(v => canonicalHttpsUrl(v) as string),
  })
  .strict()
export type GuestButton = z.infer<typeof GuestButtonSchema>

// Tool args - reply
export const ReplyArgsSchema = z.object({
  chat_id: z.string().min(1),
  text: z.string().min(1),
  reply_to: z.string().optional(),
  files: z.array(z.string()).optional(),
  // Default 'html' — markdown (**bold**, headings, tables, ```code```) is
  // converted to Telegram's HTML subset via markdownToTelegramHtml. Plain
  // text without markdown markers passes through unchanged. Pass 'text'
  // explicitly only when the caller needs a literal `<` / `>` / `&` in
  // the body (rare). Inspired by openclaw/extensions/telegram (MIT).
  //
  // 'rich' (M1, Bot API 10.1): ship RAW markdown that Telegram renders
  // server-side (tables/math/headings/task-lists/<details>/footnotes). It is
  // NOT required to request it — when `richMessages.enabled` is on, an 'html'
  // (the default) reply to a DM is auto-upgraded to rich with a transparent
  // HTML fallback. The explicit 'rich' value is reserved for forcing the rich
  // attempt; behaviourally it joins the same auto-upgrade gate as 'html'.
  format: z.enum(['text', 'markdownv2', 'html', 'rich']).default('html'),
  // Guest Mode: when the inbound <channel> meta carried guest_query_id,
  // pass it back here — the reply is delivered via answerGuestQuery into
  // the chat where the bot was @-mentioned (the bot is NOT a member of
  // that chat, so chat_id-based sendMessage cannot reach it). One-shot:
  // Telegram accepts exactly one answer per guest query. Attachments and
  // reply_to are unsupported on this path and rejected loudly.
  guest_query_id: z.string().min(1).optional(),
  // Guest Mode only: ONE optional inline URL button under the collapsed
  // answer. Strict (no callback_data / web_app / switch_inline_query), https
  // only (https://t.me/... is a https link). Validated here so a bad button
  // fails the tool call BEFORE the one-shot query is claimed.
  guest_button: GuestButtonSchema.optional(),
})
export type ReplyArgs = z.infer<typeof ReplyArgsSchema>

// Tool args - react
export const ReactArgsSchema = z.object({
  chat_id: z.string().min(1),
  message_id: z.string().min(1),
  emoji: z.string().min(1),
})
export type ReactArgs = z.infer<typeof ReactArgsSchema>

// Webhook route body - POST /hooks/react (read-receipt hook → plugin).
// The read-receipt Stop hook posts here once per inbound message it has
// actually read in a turn, so `👀` deterministically means "the agent read
// this through the plugin" rather than "the bot received it". message_id is
// coerced from a numeric string because hook payloads carry it as text.
// emoji defaults to 👀 so the common read-receipt call body is just
// {chat_id, message_id}.
export const ReactRouteRequestSchema = z.object({
  chat_id: z.string().min(1),
  message_id: z.coerce.number().int().positive(),
  emoji: z.string().min(1).default('👀'),
})
export type ReactRouteRequest = z.infer<typeof ReactRouteRequestSchema>

// Webhook route body - POST /hooks/fallback-reply (DM fallback Stop hook →
// plugin). 2026-06-03. The owner's DM session normally replies through the
// `mcp__dashi-channel__reply` MCP tool. When a turn ends WITHOUT having sent
// such a reply, the fallback-reply Stop hook posts the turn's final assistant
// text here so it still reaches his Telegram. chat_id is a numeric string
// (matching the inbound `<channel ... chat_id="...">`), groups are negative.
// text is bounded at Telegram's 4096-char sendMessage cap.
export const FallbackReplyRouteRequestSchema = z.object({
  chat_id: z.string().regex(/^-?\d+$/),
  text: z.string().min(1).max(4096),
  // Set by the hook when it had to cut the text: the first characters of what
  // it cut off, unmasked, so that the server can see a secret the cut went
  // through. `cut_more`: the cut part was longer than `cut_tail`.
  cut_tail: z.string().max(4096).optional(),
  cut_more: z.boolean().optional(),
  // The hook's name for the turn (its dedup token). A repeat with the same
  // name is the same answer asked for again after a failed send.
  turn: z.string().min(1).max(256).optional(),
  // `prompt_id` of the Stop payload: the turn as the other hooks name it. Only
  // the live phrase reads it, so an odd one must not cost the owner the answer.
  prompt_id: z.string().min(1).max(256).optional().catch(undefined),
})
export type FallbackReplyRouteRequest = z.infer<typeof FallbackReplyRouteRequestSchema>

// Webhook route body — POST /hooks/permission/request (2026-06-09). The
// PreToolUse permission-gate hook posts a `confirm`-tier tool call here; the
// plugin sends an Allow/Deny keyboard to the owner and long-waits for the
// tap. preview/reason are bounded so a hostile/huge tool input can't blow the
// body cap; the safe-telegram-api redacts secrets before any of it reaches the
// chat. timeout_ms is optional (server clamps to permission_gate.timeout_ms).
export const PermissionRequestRouteSchema = z.object({
  session_id: z.string().max(256).default(''),
  tool_use_id: z.string().max(256).default(''),
  tool_name: z.string().min(1).max(256),
  preview: z.string().max(4096).default(''),
  reason: z.string().max(1024).default(''),
  timeout_ms: z.number().int().positive().optional(),
  // How long the hook itself stays alive, from now. Without it silence can only
  // refuse: nobody knows whether the hook would still be there for an allow.
  limit_ms: z.number().int().positive().optional(),
  // PermissionRequest hook (scripts/permission-request-hook.ts) only. All
  // are optional so the PreToolUse gate hook keeps posting its old body.
  //   description: the tool call's own plain-words description;
  //   full_text:   the WHOLE command / path (the card shows a cut of it and
  //                attaches the rest as a file); the hook refuses to ask about
  //                anything longer than this cap;
  //   source:      which hook asked (selects the default reason line);
  //   cwd:         working directory of the session;
  //   flags:       simple arguments full_text does not show;
  //   origin_tool_use_id: the event's own id, for the audit only. The
  //                request is keyed by tool_use_id, fresh for every dialog.
  description: z.string().max(2000).optional(),
  full_text: z.string().max(100_000).optional(),
  source: z.enum(['pre_tool_use', 'permission_request']).optional(),
  cwd: z.string().max(4096).optional(),
  flags: z.array(z.object({ name: z.string().max(200), value: z.string().max(200) })).max(20).optional(),
  origin_tool_use_id: z.string().max(256).optional(),
})
export type PermissionRequestRoute = z.infer<typeof PermissionRequestRouteSchema>

// Webhook route body — POST /hooks/permission/cancel. The PermissionRequest
// hook withdraws its own pending request (by the tool_use_id it posted) when
// its process is stopped before a verdict.
export const PermissionCancelRouteSchema = z.object({
  tool_use_id: z.string().min(1).max(256),
})

// Tool args - download_attachment. chat_id is required so the tool can
// gate the download through the chat allowlist — without it, Claude could
// be tricked into fetching an arbitrary file_id (e.g. one leaked into a
// prompt) that never originated from an allowlisted chat.
export const DownloadAttachmentArgsSchema = z.object({
  chat_id: z.string().min(1),
  file_id: z.string().min(1),
  // Guest Mode: when the inbound <channel> meta carried guest_query_id, pass
  // it back here to authorize a download from the FOREIGN chat the bot was
  // @-mentioned in. The chat allowlist cannot authorize that chat (the bot is
  // not a member), so authorization is registry membership — mirrors
  // ReplyArgsSchema.guest_query_id. Non-consuming: several attachments may be
  // fetched before the single guest reply.
  guest_query_id: z.string().min(1).optional(),
})
export type DownloadAttachmentArgs = z.infer<typeof DownloadAttachmentArgsSchema>

// Tool args - edit_message
export const EditMessageArgsSchema = z.object({
  chat_id: z.string().min(1),
  message_id: z.string().min(1),
  text: z.string().min(1),
  // Same values and default as ReplyArgsSchema.format (#149): an edited
  // status must render exactly like the reply that created it. 'html' (the
  // default) converts markdown via markdownToTelegramHtml; 'rich' joins the
  // same rich-edit gate as 'html'; 'text' / 'markdownv2' pass through raw.
  format: z.enum(['text', 'markdownv2', 'html', 'rich']).default('html'),
})
export type EditMessageArgs = z.infer<typeof EditMessageArgsSchema>

// Tool args - send_widget (Bot API sendWidget, #151 slice 1: send only, no
// allow_queries). Byte-size / NUL / zlib limits are NOT checked here: they
// need Buffer + zlib and live in channel/widget.ts so the refusal text can
// name the measured size. caption is required on purpose: it is the only text
// clients without widget support show.
export const SendWidgetArgsSchema = z.object({
  chat_id: z.string().min(1),
  html: z.string().min(1),
  caption: z
    .string({
      required_error:
        'caption is required — it is the fallback text clients without widget support show',
    })
    .min(1, 'caption must not be empty — it is the fallback text clients without widget support show'),
  chat_data: z.string().optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
})
export type SendWidgetArgs = z.infer<typeof SendWidgetArgsSchema>

// Tool args - edit_widget_data (Bot API editMessageWidgetData). message_id is
// a string like edit_message; the handler converts it to a number.
export const EditWidgetDataArgsSchema = z.object({
  chat_id: z.string().min(1),
  message_id: z.string().regex(/^\d+$/, 'message_id must be a positive integer'),
  chat_data: z.string(),
})
export type EditWidgetDataArgs = z.infer<typeof EditWidgetDataArgsSchema>

// The 16 html-components packs vendored under plugin/vendor/html-components
// (a test pins this list to the vendored packs/ folder).
export const COMPONENT_NAMES = [
  'kpi',
  'bars',
  'progress',
  'steps',
  'compare',
  'pros-cons',
  'faq',
  'status',
  'flowchart',
  'architecture',
  'line-area',
  'donut',
  'timeline-roadmap',
  'radar',
  'bars3d',
  'network3d',
] as const
export type ComponentName = (typeof COMPONENT_NAMES)[number]

// `data` is only checked to be a JSON object here: the pack schema is applied
// by the renderer, and data it rejects still reaches the owner as plain text.
const componentData = z.record(z.unknown(), {
  invalid_type_error: 'data must be a JSON object with the component fields (see component_schema)',
})

// A Telegram message id given as a string: digits only, > 0 and within
// Number.MAX_SAFE_INTEGER, so Number(id) is exact (a bare /^\d+$/ let "0" and
// ids past 2^53 through, which Number() silently rounds).
function messageIdString(field: string) {
  return z
    .string()
    .regex(/^\d+$/, `${field} must be a message id (digits)`)
    .refine(v => {
      const n = Number(v)
      return Number.isSafeInteger(n) && n > 0
    }, `${field} must be a positive safe integer`)
}

// Tool args - send_component. caption replaces the generated fallback caption
// of the widget; reply_to threads it like reply.reply_to.
export const SendComponentArgsSchema = z.object({
  chat_id: z.string().min(1),
  component: z.enum(COMPONENT_NAMES),
  data: componentData,
  caption: z.string().min(1).max(1024, 'caption must be at most 1024 characters').optional(),
  reply_to: messageIdString('reply_to').optional(),
})
export type SendComponentArgs = z.infer<typeof SendComponentArgsSchema>

// Tool args - update_component. message_id is the widget to replace.
export const UpdateComponentArgsSchema = z.object({
  chat_id: z.string().min(1),
  message_id: messageIdString('message_id'),
  component: z.enum(COMPONENT_NAMES),
  data: componentData,
})
export type UpdateComponentArgs = z.infer<typeof UpdateComponentArgsSchema>

// Tool args - component_schema.
export const ComponentSchemaArgsSchema = z.object({
  component: z.enum(COMPONENT_NAMES),
})
export type ComponentSchemaArgs = z.infer<typeof ComponentSchemaArgsSchema>

// Tool args - status (T11 wires this).
//   state: which status label to render next.
//   tool_name: required when state='tool', renders as `🔧 <name>`.
//   reason: optional context for stopped/error.
//   chat_id: which active status to update. If absent we fail with a clear
//     error — the agent must pass it from the inbound <channel> meta.
export const StatusArgsSchema = z.object({
  chat_id: z.string().min(1),
  state: z.enum(['typing', 'thinking', 'tool', 'stopped', 'error']),
  tool_name: z.string().min(1).optional(),
  reason: z.string().optional(),
})
export type StatusArgs = z.infer<typeof StatusArgsSchema>

// Tool args - autonomy (PR-1, 2026-07-10). A READ + resolve surface over the
// per-chat autonomy registry (leases + open questions). It can NEVER grant a
// lease — granting arrives in PR-2 via the authenticated button relay.
//   status            → compact human-readable dump of active leases + open Qs.
//   consume           → mark a lease consumed (requires lease_id).
//   revoke            → withdraw a lease's authority (requires lease_id,
//                       optional reason; revokedBy='agent'). Self-revoke only
//                       SHRINKS authority, so the tool may do it — it still
//                       can never GRANT.
//   resolve_question  → set a question answered/bypassed (requires question_id
//                       + resolution).
export const AutonomyArgsSchema = z
  .object({
    chat_id: z.union([z.number(), z.string()]).transform((v) => String(v)),
    action: z.enum(['status', 'consume', 'revoke', 'resolve_question']),
    lease_id: z.string().min(1).optional(),
    question_id: z.string().min(1).optional(),
    resolution: z.enum(['answered', 'bypassed']).optional(),
    reason: z.string().min(1).max(1000).optional(),
  })
  .superRefine((a, ctx) => {
    if ((a.action === 'consume' || a.action === 'revoke') && a.lease_id === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `action="${a.action}" requires lease_id`, path: ['lease_id'] })
    }
    if (a.action === 'resolve_question') {
      if (a.question_id === undefined) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'action="resolve_question" requires question_id', path: ['question_id'] })
      }
      if (a.resolution === undefined) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'action="resolve_question" requires resolution', path: ['resolution'] })
      }
    }
  })
export type AutonomyArgs = z.infer<typeof AutonomyArgsSchema>

// Webhook payload for /hooks/agent — message variant.
// Today's `/hooks/agent` callers post `{ message, chatId, agentId? }` and the
// server forwards content as a channel notification (gateway.py:3531-3589 path).
export const WebhookMessagePayloadSchema = z.object({
  message: z.string().min(1).max(64 * 1024),
  chatId: z.union([z.number(), z.string()]).transform((v) => String(v)),
  agentId: z.string().optional(),
})
export type WebhookMessagePayload = z.infer<typeof WebhookMessagePayloadSchema>

// Common fields every Claude Code hook payload carries. Claude doesn't know
// which Telegram chat to update, so the plugin requires `chatId` as part of
// the same envelope — same gate as the message variant.
const ClaudeHookCommonShape = {
  chatId: z.union([z.number(), z.string()]).transform((v) => String(v)),
  agentId: z.string().optional(),
  session_id: z.string().min(1),
  transcript_path: z.string().min(1),
  cwd: z.string().min(1),
  permission_mode: z.string().optional(),
  agent_id: z.string().optional(),
  agent_type: z.string().optional(),
  // Set by the feeder itself, never by Claude Code: `live` marks an event of
  // a live-message feeder, which only the live message may consume.
  hook_source: z.string().optional(),
} as const

// Tool input is an opaque record per Claude hook spec; renderer reads explicit
// keys only and never embeds the raw object. `passthrough` keeps unknown
// fields from Claude (Bash `description`, `run_in_background`, etc.) usable
// downstream without forcing schema churn on every Claude version bump.
const ToolInputSchema = z.record(z.unknown())

// TodoWrite tool_input shape. Used by TaskMirror to render Claude's
// in-progress / pending / completed milestone list as a rolling Telegram
// thread. The wire `ClaudePostToolUseSchema.tool_input` stays as the
// permissive `ToolInputSchema` (opaque record) so we don't reject unknown
// TodoWrite shape variants at the webhook boundary — instead, the mapper
// in `src/hooks/claude-events.ts` calls `TodoWriteInputSchema.safeParse`
// on `tool_input` when `tool_name === 'TodoWrite'` and degrades gracefully
// when parsing fails.
//
// `.passthrough()` is mandatory on both schemas so the Claude Code harness
// can add fields (e.g. metadata, scheduling hints) without breaking parsing.
export const TodoItemSchema = z
  .object({
    id: z.string().optional(),
    content: z.string(),
    status: z.enum(['pending', 'in_progress', 'completed']),
    priority: z.enum(['high', 'medium', 'low']).optional(),
    activeForm: z.string().optional(),
  })
  .passthrough()
export type TodoItem = z.infer<typeof TodoItemSchema>

export const TodoWriteInputSchema = z
  .object({
    todos: z.array(TodoItemSchema),
  })
  .passthrough()
export type TodoWriteInput = z.infer<typeof TodoWriteInputSchema>

// Newer Claude Code harness uses TaskCreate/TaskUpdate/TaskList instead of a
// single TodoWrite tool. The shapes below capture only the fields TaskMirror
// renders; passthrough preserves the rest (metadata, owner, etc.) without
// fragilising the parse on harness version bumps. `taskId` on TaskUpdate is
// always a string in the harness output but we coerce defensively so a
// numeric id from a future version still parses.
export const TaskCreateInputSchema = z
  .object({
    subject: z.string().min(1),
    description: z.string().optional(),
    activeForm: z.string().optional(),
  })
  .passthrough()
export type TaskCreateInput = z.infer<typeof TaskCreateInputSchema>

export const TaskUpdateInputSchema = z
  .object({
    taskId: z.union([z.string(), z.number()]).transform((v) => String(v)),
    status: z
      .enum(['pending', 'in_progress', 'completed', 'deleted'])
      .optional(),
    subject: z.string().optional(),
    description: z.string().optional(),
    activeForm: z.string().optional(),
  })
  .passthrough()
export type TaskUpdateInput = z.infer<typeof TaskUpdateInputSchema>

export const ClaudePreToolUseSchema = z
  .object({
    ...ClaudeHookCommonShape,
    hook_event_name: z.literal('PreToolUse'),
    tool_name: z.string().min(1),
    tool_use_id: z.string().min(1),
    tool_input: ToolInputSchema,
  })
  .passthrough()

export const ClaudePostToolUseSchema = z
  .object({
    ...ClaudeHookCommonShape,
    hook_event_name: z.literal('PostToolUse'),
    tool_name: z.string().min(1),
    tool_use_id: z.string().min(1),
    tool_input: ToolInputSchema,
    tool_result: z.unknown().optional(),
  })
  .passthrough()

export const ClaudeStopSchema = z
  .object({
    ...ClaudeHookCommonShape,
    hook_event_name: z.literal('Stop'),
    effort: z.unknown().optional(),
    // Stop carries the model of the turn that just ended, so a mid-session model
    // switch (e.g. Opus → Fable) is observable at turn boundaries and the
    // context HUD can follow the window. Optional — older harness builds omit it.
    model: z.string().optional(),
  })
  .passthrough()

export const ClaudeUserPromptSubmitSchema = z
  .object({
    ...ClaudeHookCommonShape,
    hook_event_name: z.literal('UserPromptSubmit'),
    // We require prompt to validate Claude's contract but the renderer must
    // never display it (private to the user → leaking into Telegram would
    // double-broadcast the question that triggered the agent).
    prompt: z.string(),
  })
  .passthrough()

export const ClaudeSessionStartSchema = z
  .object({
    ...ClaudeHookCommonShape,
    hook_event_name: z.literal('SessionStart'),
    source: z.enum(['startup', 'resume', 'clear', 'compact']).optional(),
    model: z.string().optional(),
  })
  .passthrough()

// SessionEnd is a REAL Claude Code hook event (unlike Stop, which is turn-end).
// It fires once when the session actually terminates (clear / logout /
// prompt_input_exit / other). The task surfaces (TaskMirror, context HUD)
// finalize on THIS event, never on Stop. `reason` is an open string because
// the harness may add reasons across versions; passthrough keeps unknown
// fields riding through.
export const ClaudeSessionEndSchema = z
  .object({
    ...ClaudeHookCommonShape,
    hook_event_name: z.literal('SessionEnd'),
    reason: z.string().optional(),
  })
  .passthrough()

// Hook events only the live message consumes. They are kept OUT of
// ClaudeHookPayloadSchema on purpose: every other consumer (status, HUD,
// memory, task mirror) switches over the six events above and must not see
// these. The text fields are loose because the harness contract for
// MessageDisplay is young: a chunk may come as `delta` or `text`, with or
// without a message id.
export const ClaudeMessageDisplaySchema = z
  .object({
    ...ClaudeHookCommonShape,
    hook_event_name: z.literal('MessageDisplay'),
    message_id: z.string().min(1).optional(),
    delta: z.string().optional(),
    text: z.string().optional(),
  })
  .passthrough()

export const ClaudePreCompactSchema = z
  .object({
    ...ClaudeHookCommonShape,
    hook_event_name: z.literal('PreCompact'),
    // «manual» for /compact, «auto» when the context gets full during a turn.
    trigger: z.unknown().optional(),
  })
  .passthrough()

export const ClaudeLiveHookPayloadSchema = z.discriminatedUnion('hook_event_name', [
  ClaudeMessageDisplaySchema,
  ClaudePreCompactSchema,
])
export type ClaudeLiveHookPayload = z.infer<typeof ClaudeLiveHookPayloadSchema>

// The reduced live feeder sends the tool name and ids, with an optional Read
// extension for topic matching.
const LookupShape = {
  chatId: ClaudeHookCommonShape.chatId,
  agentId: z.string().optional(),
  hook_source: z.literal('live'),
  session_id: z.string().min(1),
  prompt_id: z.string().optional(),
  agent_id: z.string().optional(),
  tool_name: z.string().min(1),
  tool_use_id: z.string().min(1),
} as const
export const ClaudeLookupHookSchema = z.discriminatedUnion('hook_event_name', [
  z.object({
    ...LookupShape,
    hook_event_name: z.literal('PreToolUse'),
    file_extension: z.string().regex(/^[\p{L}\p{N}_+-]{1,32}$/u).optional(),
  }).strict(),
  z.object({ ...LookupShape, hook_event_name: z.literal('PostToolUse') }).strict(),
  z.object({ ...LookupShape, hook_event_name: z.literal('PostToolUseFailure') }).strict(),
])
export type ClaudeLookupHook = z.infer<typeof ClaudeLookupHookSchema>

export const ClaudeHookPayloadSchema = z.discriminatedUnion('hook_event_name', [
  ClaudePreToolUseSchema,
  ClaudePostToolUseSchema,
  ClaudeStopSchema,
  ClaudeUserPromptSubmitSchema,
  ClaudeSessionStartSchema,
  ClaudeSessionEndSchema,
])
export type ClaudeHookPayload = z.infer<typeof ClaudeHookPayloadSchema>

// Unified webhook payload. Transform tags the variant so `server.ts` can
// branch without re-sniffing fields.
//
// Discriminator: presence of `hook_event_name` selects the Claude hook
// schema; everything else falls through to message. We pre-check at the
// schema boundary instead of relying on `z.union` evaluation order — the
// message schema has very permissive optional fields, so a payload like
// `{ message, chatId, hook_event_name }` would otherwise match message
// first and silently drop the hook fields (review §3).
export const WebhookPayloadSchema = z.preprocess(
  (raw) => raw,
  z.unknown(),
).transform((value, ctx) => {
  // Empty / non-object payloads fall through to message validation so the
  // existing "missing required" 400 path still fires with a helpful summary.
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    const parsed = WebhookMessagePayloadSchema.safeParse(value)
    if (!parsed.success) {
      for (const issue of parsed.error.issues) ctx.addIssue(issue)
      return z.NEVER
    }
    return { kind: 'message' as const, ...parsed.data }
  }
  const obj = value as Record<string, unknown>
  if (typeof obj.hook_event_name === 'string') {
    const parsed = ClaudeHookPayloadSchema.safeParse(obj)
    if (!parsed.success) {
      for (const issue of parsed.error.issues) ctx.addIssue(issue)
      return z.NEVER
    }
    return { kind: 'claude_hook' as const, ...parsed.data }
  }
  const parsed = WebhookMessagePayloadSchema.safeParse(obj)
  if (!parsed.success) {
    for (const issue of parsed.error.issues) ctx.addIssue(issue)
    return z.NEVER
  }
  return { kind: 'message' as const, ...parsed.data }
})
export type WebhookPayload = z.infer<typeof WebhookPayloadSchema>

// Telegram Update — minimal runtime guard before dispatch.
// PLAN.md:580 requires runtime validation + dead-letter on validation
// failure so a malformed update can't crash the dispatcher loop or get
// looped over forever. We assert only the fields downstream actually
// reads from (`update_id` required, one of message/edited_message/
// callback_query present). `.passthrough()` lets unknown fields ride
// through so future Telegram additions don't trip validation.
export const TelegramUpdateSchema = z
  .object({
    update_id: z.number().int(),
    message: z.unknown().optional(),
    edited_message: z.unknown().optional(),
    channel_post: z.unknown().optional(),
    edited_channel_post: z.unknown().optional(),
    callback_query: z.unknown().optional(),
    // Comes only with config.update_tap; no handler takes it.
    my_chat_member: z.unknown().optional(),
    // Guest Mode (Bot API 10.0): one-shot @-mention from a chat the bot is
    // not a member of. Payload is a Message with guest_query_id; the handler
    // validates the fields it reads (guest_bot_caller_user/chat mean another
    // guest bot sent it, so it is dropped).
    guest_message: z.unknown().optional(),
  })
  .passthrough()
export type TelegramUpdate = z.infer<typeof TelegramUpdateSchema>

// Permission notification (incoming from Claude Code)
export const PermissionRequestParamsSchema = z.object({
  request_id: z.string().regex(/^[a-km-z]{5}$/i),
  tool_name: z.string(),
  description: z.string(),
  input_preview: z.string().max(200),
})
export type PermissionRequestParams = z.infer<typeof PermissionRequestParamsSchema>

// ─────────────────────────────────────────────────────────────────────
// AskUserQuestion HTTP relay (PRX-1 TASK-3, 2026-05-27).
//
// Shapes mirror the Claude Code AskUserQuestion tool_input plus the
// transport-only fields the hook wrapper adds (session_id, tool_use_id,
// transcript_path, timeout_ms). Constraints below are intentionally
// strict so a malformed `/request` payload returns a clean 400 instead
// of being silently coerced into a degenerate prompt that wastes the
// owner's attention.
//
// Caps come from CC docs (1..4 questions, 2..4 options/question) and
// the body-limit budget reserved for AskUserQuestion (~64 KB). Total
// JSON payload size is enforced separately at the HTTP layer (the
// generic 256 KB cap; the per-route 64 KB check lives in server.ts so
// we can short-circuit before paying Zod's parse cost on giant blobs).
// ─────────────────────────────────────────────────────────────────────

export const AskUserQuestionOptionSchema = z.object({
  label: z.string().min(1).max(200),
  description: z.string().min(1).max(1000),
  // Preview is optional per CC's AskUserQuestion contract — when absent
  // TASK-2 renders only label + description. Cap mirrors the upper
  // bound on `max_preview_chars` we'd realistically configure in
  // ask_user_question.max_preview_chars (1000 default → 8000 hard cap).
  preview: z.string().max(8000).optional(),
})
export type AskUserQuestionOption = z.infer<typeof AskUserQuestionOptionSchema>

export const AskUserQuestionItemSchema = z.object({
  question: z.string().min(1).max(2000),
  header: z.string().min(1).max(200),
  multiSelect: z.boolean(),
  options: z.array(AskUserQuestionOptionSchema).min(2).max(4),
})
export type AskUserQuestionItem = z.infer<typeof AskUserQuestionItemSchema>

export const AskUserQuestionRequestSchema = z.object({
  session_id: z.string().min(1).max(200),
  tool_use_id: z.string().min(1).max(200),
  transcript_path: z.string().max(2048).optional(),
  // Optional override; server clamps against config.ask_user_question.timeout_ms.
  timeout_ms: z.number().int().positive().max(60 * 60 * 1000).optional(),
  questions: z.array(AskUserQuestionItemSchema).min(1).max(4),
})
export type AskUserQuestionRequest = z.infer<typeof AskUserQuestionRequestSchema>

// Short-id regex shared with the permission relay — keeps audit grep
// patterns uniform. `SHORT_ID_RE` itself lives in channel/short-id.ts;
// we duplicate it here as a Zod-side guard so the schema fails fast.
const SHORT_ID_PATTERN = /^[a-km-z]{5}$/

// Index caps mirror AskUserQuestionRequestSchema: questions.min(1).max(4)
// and options.min(2).max(4). Indices are 0-based ⇒ max valid index = 3.
// A wider cap (the original .max(10)) would accept indices that can only
// ever index out of range, wasting a relay round-trip and polluting the
// audit log with rejected callbacks (Codex webhook #5).
export const AskUserQuestionAnswerSchema = z.object({
  request_id: z.string().regex(SHORT_ID_PATTERN, 'must be a 5-letter short id'),
  action: z.enum(['choose', 'toggle', 'done', 'other']),
  question_index: z.number().int().min(0).max(3).optional(),
  selected_option_index: z.number().int().min(0).max(3).optional(),
  selected_label: z.string().min(1).max(2000).optional(),
  user_id: z.number().int().positive(),
  // Coerce numeric chat ids (Telegram returns numbers for callback
  // `chat.id`) to string before length-check so callers can post
  // either form. Matches the WebhookMessagePayloadSchema convention.
  chat_id: z.union([z.number(), z.string()])
    .transform((v) => String(v))
    .refine((v) => v.length <= 64, { message: 'chat_id too long' })
    .optional(),
})
export type AskUserQuestionAnswer = z.infer<typeof AskUserQuestionAnswerSchema>
