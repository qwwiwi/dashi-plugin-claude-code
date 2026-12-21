#!/usr/bin/env bun
// permission-request-hook.ts — PermissionRequest hook for the owner's session.
//
// Claude Code fires PermissionRequest when it is about to show a permission
// dialog in the terminal. In a channel session the owner is in Telegram and
// cannot see that dialog, so the agent hangs. This hook sends the dialog to
// the owner's private chat through the EXISTING permission-gate relay and
// card (POST /hooks/permission/request) and returns the owner's press as the
// dialog's decision.
//
// It asks ONLY when Claude Code itself was going to ask. It has no rules of
// its own and adds no confirmation to anything that runs without a dialog
// (that is the job of the separate, opt-in PreToolUse gate,
// permission-gate-hook.ts).
//
// Hard invariants:
//   * allow is emitted only for `{status:"allow"}` from the plugin, which the
//     relay produces only on the owner's press. Everything else — plugin
//     down, HTTP error, malformed answer, timeout, bad stdin — is a deny with
//     a message for the agent. Nothing here allows by default and nothing
//     leaves the agent waiting without a limit.
//   * «Always allow» does not exist: the decision never carries
//     updatedPermissions or updatedInput.
//   * The bearer token is never written to stdout/stderr and is sent to a
//     loopback URL only.
//   * Exit code 0 in every path; the decision travels in the stdout JSON.
//
// If this process is told to stop (SIGTERM / SIGINT / SIGHUP: the dialog was
// answered in the terminal, the turn was interrupted, the session stopped), it
// withdraws the request (POST /hooks/permission/cancel) and the plugin marks
// the card closed. A SIGKILL cannot be caught: the card then stays until the
// relay timeout, and a press on it reaches nobody.
//
// Env (written into the hook command by install-hooks.sh, except the token):
//   TELEGRAM_WEBHOOK_URL    base, e.g. http://127.0.0.1:8093 (path is replaced)
//   TELEGRAM_WEBHOOK_TOKEN  bearer token, from the session's runtime env
//   TELEGRAM_WEBHOOK_PORT   loopback port allowlist hint (default 8093)
//   PERMISSION_REQUEST_TIMEOUT_MS  how long to wait for a press, default
//                           300000; the plugin clamps it to
//                           permission_gate.timeout_ms

import { randomUUID } from 'node:crypto'

import { validateLoopbackUrl, isConnectionRefused } from './ask-user-question-hook.js'

export const DEFAULT_PERMISSION_REQUEST_TIMEOUT_MS = 300_000
// Margin between the plugin's own timeout verdict and this script's abort, so
// the clean `timeout` answer wins over a cut connection.
export const HTTP_MARGIN_MS = 5_000
// Above this the text cannot be shown to the owner in full, so it is not asked.
// Matches the `full_text` cap of PermissionRequestRouteSchema.
export const MAX_FULL_TEXT_CHARS = 100_000
// Cap of the legacy `preview` field of the route.
const MAX_PREVIEW_CHARS = 4096
const MAX_DESCRIPTION_CHARS = 2000

// Bun's fetch has its own 300 s limit that fires before a longer
// AbortController. `timeout: false` switches it off, so the abort signal is
// the only limit on a long wait (same approach as the AskUserQuestion hook).
export interface HookFetchInit extends RequestInit {
  timeout: false
}

export type HookFetch = (url: string, init: HookFetchInit) => Promise<Response>

// ── stdout rendering (PermissionRequest contract) ───────────────────────

export function renderAllow(): string {
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } },
  })
}

export function renderDeny(message: string): string {
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message } },
  })
}

// ── envelope → what the owner is asked about ────────────────────────────

export interface PermissionAsk {
  readonly toolName: string
  // The exact command / path, whole.
  readonly fullText: string
  // The tool call's own plain-words description, when it has one.
  readonly description: string
}

function asRecord(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}

// The exact thing to approve: the command for Bash, the path for file tools,
// the URL for a fetch, otherwise the whole input as JSON.
export function exactText(toolName: string, toolInput: Record<string, unknown>): string {
  if (toolName === 'Bash' && typeof toolInput.command === 'string') return toolInput.command
  for (const key of ['file_path', 'notebook_path', 'path', 'url'] as const) {
    const v = toolInput[key]
    if (typeof v === 'string' && v.length > 0) return v
  }
  if (Object.keys(toolInput).length === 0) return ''
  try {
    return JSON.stringify(toolInput, null, 2)
  } catch {
    return ''
  }
}

export function describeAsk(envelope: Record<string, unknown>): PermissionAsk | null {
  const toolName = envelope.tool_name
  if (typeof toolName !== 'string' || toolName.length === 0 || toolName.length > 256) return null
  const toolInput = asRecord(envelope.tool_input)
  const description = typeof toolInput.description === 'string' ? toolInput.description : ''
  return {
    toolName,
    fullText: exactText(toolName, toolInput),
    description: description.slice(0, MAX_DESCRIPTION_CHARS),
  }
}

// ── request building ────────────────────────────────────────────────────

export interface PermissionHookRequest {
  readonly url: string
  readonly headers: Readonly<Record<string, string>>
  readonly body: string
  readonly waitMs: number
  // For withdrawing the request if this process is told to stop.
  readonly cancelUrl: string
  readonly toolUseId: string
}

function parsePositiveInt(raw: string | undefined): number | null {
  if (raw === undefined) return null
  const n = Number.parseInt(raw, 10)
  return Number.isFinite(n) && n > 0 ? n : null
}

export function buildRequest(args: {
  readonly env: Readonly<Record<string, string | undefined>>
  readonly envelope: Record<string, unknown>
  readonly ask: PermissionAsk
}): PermissionHookRequest | { readonly deny: string } {
  const { env, envelope, ask } = args
  const base = env.TELEGRAM_WEBHOOK_URL
  const token = env.TELEGRAM_WEBHOOK_TOKEN
  if (!base) return { deny: 'the Telegram relay is not configured (TELEGRAM_WEBHOOK_URL unset)' }
  if (!token) return { deny: 'the Telegram relay is not configured (TELEGRAM_WEBHOOK_TOKEN unset)' }
  let origin: string
  try {
    const u = new URL(base)
    origin = `${u.protocol}//${u.host}`
  } catch {
    return { deny: 'the Telegram relay URL is not parseable' }
  }
  // Loopback only: a misconfigured URL must not receive the bearer token.
  const loopback = validateLoopbackUrl(origin, env)
  if (!loopback.ok) return { deny: `the Telegram relay URL is refused (${loopback.reason ?? 'loopback gate'})` }

  const waitMs = parsePositiveInt(env.PERMISSION_REQUEST_TIMEOUT_MS) ?? DEFAULT_PERMISSION_REQUEST_TIMEOUT_MS
  // PermissionRequest carries no id of its own in every version, and the relay
  // keys a request by this id: two dialogs at once must never share one.
  const toolUseId =
    typeof envelope.tool_use_id === 'string' && envelope.tool_use_id.length > 0 && envelope.tool_use_id.length <= 256
      ? envelope.tool_use_id
      : `preq-${randomUUID()}`
  const body = JSON.stringify({
    session_id: typeof envelope.session_id === 'string' ? envelope.session_id.slice(0, 256) : '',
    tool_use_id: toolUseId,
    tool_name: ask.toolName,
    preview: ask.fullText.slice(0, MAX_PREVIEW_CHARS),
    full_text: ask.fullText,
    description: ask.description,
    // The event carries no reason field this script knows of; the card states
    // that Claude Code itself asked.
    reason: '',
    source: 'permission_request',
    timeout_ms: waitMs,
  })
  return {
    url: `${origin}/hooks/permission/request`,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body,
    waitMs,
    cancelUrl: `${origin}/hooks/permission/cancel`,
    toolUseId,
  }
}

// ── plugin answer → decision ────────────────────────────────────────────

const NOT_PERFORMED = 'The action was NOT performed.'

export function decisionFromAnswer(payload: unknown, waitMs: number): string {
  const p = asRecord(payload)
  switch (p.status) {
    case 'allow':
      return renderAllow()
    case 'deny':
      return renderDeny(
        `Permission denied: ${typeof p.reason === 'string' && p.reason.length > 0 ? p.reason.slice(0, 300) : 'denied via Telegram'}. ` +
          `${NOT_PERFORMED} Do not retry the same call; continue without it or ask the owner what to do instead.`,
      )
    case 'timeout':
      return renderDeny(
        `Permission request timed out: the owner did not answer in Telegram within ${Math.round(waitMs / 1000)} s. ` +
          `${NOT_PERFORMED} The request is closed and a late press will not reach this session. ` +
          'Do not repeat the call in a loop: continue with the rest of the work and tell the owner what is waiting for their decision.',
      )
    default:
      return renderDeny(
        `Permission relay returned an unexpected answer. ${NOT_PERFORMED} Treated as denied.`,
      )
  }
}

// ── the whole hook, pure enough to test in-process ──────────────────────

export interface RunArgs {
  readonly raw: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly fetchImpl?: HookFetch
  readonly httpMarginMs?: number
  readonly warn?: (reason: string) => void
  // Fires when the hook process is told to stop (SIGTERM / SIGINT / SIGHUP):
  // the request is withdrawn so its card does not stay open in the chat.
  readonly stopSignal?: AbortSignal
}

const CANCEL_LIMIT_MS = 2_000

// Best effort: tell the plugin this request is no longer wanted.
async function withdraw(built: PermissionHookRequest, fetchImpl: HookFetch): Promise<void> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), CANCEL_LIMIT_MS)
  try {
    await fetchImpl(built.cancelUrl, {
      method: 'POST',
      headers: { ...built.headers },
      body: JSON.stringify({ tool_use_id: built.toolUseId }),
      signal: controller.signal,
      timeout: false,
    })
  } catch {
    // The plugin is gone or slow; the card then closes on its own timeout.
  } finally {
    clearTimeout(timer)
  }
}

// Returns the text for stdout. An empty string means "not our event".
export async function runPermissionRequestHook(args: RunArgs): Promise<string> {
  const warn = args.warn ?? (() => {})
  let envelope: unknown
  try {
    envelope = JSON.parse(args.raw)
  } catch {
    warn('stdin is not valid JSON')
    return renderDeny(`Permission hook received an unreadable request. ${NOT_PERFORMED}`)
  }
  if (envelope === null || typeof envelope !== 'object' || Array.isArray(envelope)) {
    warn('stdin payload is not an object')
    return renderDeny(`Permission hook received an unreadable request. ${NOT_PERFORMED}`)
  }
  const e = envelope as Record<string, unknown>
  // Registered on a different event by mistake: stay silent. This script must
  // never turn into a gate for calls Claude Code runs without a dialog.
  if (typeof e.hook_event_name === 'string' && e.hook_event_name !== 'PermissionRequest') return ''
  if (e.hook_event_name !== 'PermissionRequest') {
    warn('envelope has no hook_event_name')
    return renderDeny(`Permission hook received an unreadable request. ${NOT_PERFORMED}`)
  }

  const ask = describeAsk(e)
  if (ask === null) {
    warn('envelope has no tool_name')
    return renderDeny(`Permission hook received a request without a tool name. ${NOT_PERFORMED}`)
  }
  if (ask.fullText.length > MAX_FULL_TEXT_CHARS) {
    return renderDeny(
      `The ${ask.toolName} call is too long to show to the owner for approval ` +
        `(${ask.fullText.length} characters, limit ${MAX_FULL_TEXT_CHARS}). ${NOT_PERFORMED} ` +
        'Split it into smaller steps or put the content into a file first.',
    )
  }

  const built = buildRequest({ env: args.env, envelope: e, ask })
  if ('deny' in built) {
    warn(built.deny)
    return renderDeny(`Permission could not be requested: ${built.deny}. ${NOT_PERFORMED}`)
  }

  const fetchImpl: HookFetch = args.fetchImpl ?? fetch
  const controller = new AbortController()
  let limitHit = false
  let stopped = false
  const timer = setTimeout(() => {
    limitHit = true
    controller.abort()
  }, built.waitMs + (args.httpMarginMs ?? HTTP_MARGIN_MS))
  const onStop = (): void => {
    stopped = true
    controller.abort()
  }
  if (args.stopSignal?.aborted) onStop()
  else args.stopSignal?.addEventListener('abort', onStop, { once: true })
  let response: Response
  try {
    response = await fetchImpl(built.url, {
      method: 'POST',
      headers: { ...built.headers },
      body: built.body,
      signal: controller.signal,
      timeout: false,
    })
  } catch (err) {
    if (stopped) {
      await withdraw(built, fetchImpl)
      return renderDeny(`Permission request was withdrawn: the hook was stopped before an answer. ${NOT_PERFORMED}`)
    }
    if (limitHit) {
      return renderDeny(
        `Permission request got no answer within ${Math.round(built.waitMs / 1000)} s. ${NOT_PERFORMED} ` +
          'Continue with the rest of the work and tell the owner what is waiting for their decision.',
      )
    }
    if (isConnectionRefused(err)) {
      return renderDeny(
        `Permission could not be requested: the Telegram channel is unreachable (plugin not running). ${NOT_PERFORMED}`,
      )
    }
    warn('relay request failed')
    return renderDeny(
      `Permission relay connection failed before an answer arrived. ${NOT_PERFORMED} Treated as denied.`,
    )
  } finally {
    clearTimeout(timer)
    args.stopSignal?.removeEventListener('abort', onStop)
  }

  if (!response.ok) {
    warn(`relay responded ${response.status}`)
    return renderDeny(
      `Permission could not be requested: the Telegram relay returned HTTP ${response.status}. ${NOT_PERFORMED}`,
    )
  }
  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    warn('relay response is not valid JSON')
    return renderDeny(`Permission relay returned a malformed answer. ${NOT_PERFORMED} Treated as denied.`)
  }
  return decisionFromAnswer(payload, built.waitMs)
}

// ── runtime wiring ──────────────────────────────────────────────────────

function warnStderr(reason: string): void {
  const safe = reason.length > 160 ? `${reason.slice(0, 157)}...` : reason
  process.stderr.write(`permission-request-hook: ${safe.replace(/Bearer\s+\S+/gi, 'Bearer ***')}\n`)
}

async function readStdin(): Promise<string> {
  try {
    const bun = (globalThis as { Bun?: { stdin?: { text?: () => Promise<string> } } }).Bun
    const fn = bun?.stdin?.text
    if (typeof fn === 'function') return await fn.call(bun?.stdin)
  } catch {
    /* fall through */
  }
  return await new Promise<string>((resolve) => {
    const chunks: Buffer[] = []
    process.stdin.on('data', (c: Buffer) => chunks.push(c))
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    process.stdin.on('error', () => resolve(''))
  })
}

async function main(): Promise<void> {
  const raw = await readStdin()
  // Claude Code stops a hook whose dialog is no longer needed. Withdraw the
  // request first so the card in the chat is marked closed, then leave.
  const stop = new AbortController()
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    process.on(sig, () => stop.abort())
  }
  const out = await runPermissionRequestHook({ raw, env: process.env, warn: warnStderr, stopSignal: stop.signal })
  if (out.length > 0) process.stdout.write(out)
}

const isMainModule = (() => {
  try {
    const arg = process.argv[1] ?? ''
    return arg.endsWith('permission-request-hook.ts') || arg.endsWith('permission-request-hook.js')
  } catch {
    return false
  }
})()

if (isMainModule) {
  // Any unexpected throw is a deny, never silence and never allow.
  await main().catch((err) => {
    warnStderr(err instanceof Error ? err.message : 'unknown error')
    process.stdout.write(renderDeny(`Permission hook failed. ${NOT_PERFORMED} Treated as denied.`))
  })
}
