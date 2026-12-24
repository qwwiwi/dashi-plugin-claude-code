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
//   * allow is emitted only for two explicit statuses of the plugin: `allow`
//     (the owner's press) and `silence_allow` (the relay itself decided that
//     the owner's setting and a delivered card make silence an allow; this
//     script never concludes that from a timeout). Everything else — plugin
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
import { loadHookPassword } from '../src/preboot-env.js'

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

export interface PermissionFlag {
  readonly name: string
  readonly value: string
}

export interface PermissionAsk {
  readonly toolName: string
  // The command, the file and its change, or the whole input.
  readonly fullText: string
  // Simple arguments fullText does not show (dangerouslyDisableSandbox, timeout).
  readonly flags: readonly PermissionFlag[]
  readonly cwd: string
  // The tool call's own plain-words description, when it has one.
  readonly description: string
}

function asRecord(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}

// Longer than this, or not a plain value, is not a flag: the whole input is
// shown instead.
const MAX_FLAG_CHARS = 100
const MAX_FLAGS_TOTAL_CHARS = 200

function prefixed(prefix: string, text: string): string {
  return text.split('\n').map((l) => `${prefix}${l}`).join('\n')
}

// The readable form of a built-in tool call, and the arguments it covers. Null
// for every other tool: a `path` next to an `action` of an unknown tool is not
// the thing to approve, the whole input is.
function readableForm(
  toolName: string,
  input: Record<string, unknown>,
): { readonly text: string; readonly covers: readonly string[] } | null {
  if (toolName === 'Bash') {
    return typeof input.command === 'string' 
      ? { text: input.command, covers: typeof input.description === 'string' ? ['command', 'description'] : ['command'] }
      : null
  }
  if (typeof input.file_path !== 'string') return null
  // The path is always the whole first line.
  const path = input.file_path.replace(/\n/g, '[U+000A]')
  switch (toolName) {
    case 'Read':
      return { text: path, covers: ['file_path'] }
    case 'Write':
      return typeof input.content === 'string'
        ? { text: `${path}\n\n${input.content}`, covers: ['file_path', 'content'] }
        : null
    case 'Edit':
      return typeof input.old_string === 'string' && typeof input.new_string === 'string'
        ? {
            text: `${path}\n\n${prefixed('- ', input.old_string)}\n${prefixed('+ ', input.new_string)}`,
            covers: ['file_path', 'old_string', 'new_string'],
          }
        : null
    default:
      return null
  }
}

// Everything the owner has to see: the command, the file with its new content
// or change, or the whole input as JSON. Arguments the text does not cover come
// back as flags, so nothing is left out silently.
export function describeInput(
  toolName: string,
  toolInput: unknown,
): { readonly fullText: string; readonly flags: readonly PermissionFlag[] } {
  if (toolInput === undefined) return { fullText: '', flags: [] }
  const whole = { fullText: JSON.stringify(toolInput, null, 2), flags: [] }
  const input = asRecord(toolInput)
  const form = readableForm(toolName, input)
  if (form === null) return whole
  const rest = Object.entries(input).filter(([name]) => !form.covers.includes(name))
  if (rest.some(([, v]) => !['string', 'number', 'boolean'].includes(typeof v))) return whole
  const flags = rest.map(([name, v]) => ({ name, value: String(v) }))
  const lengths = flags.map((f) => f.name.length + f.value.length)
  if (lengths.some((n) => n > MAX_FLAG_CHARS) || lengths.reduce((a, n) => a + n + 3, 0) > MAX_FLAGS_TOTAL_CHARS) return whole
  return { fullText: form.text, flags }
}

export function describeAsk(envelope: Record<string, unknown>): PermissionAsk | null {
  const toolName = envelope.tool_name
  if (typeof toolName !== 'string' || toolName.length === 0 || toolName.length > 256) return null
  const toolInput = asRecord(envelope.tool_input)
  const description = typeof toolInput.description === 'string' ? toolInput.description : ''
  return {
    toolName,
    ...describeInput(toolName, envelope.tool_input),
    description: description.slice(0, MAX_DESCRIPTION_CHARS),
    cwd: typeof envelope.cwd === 'string' ? envelope.cwd : '',
  }
}

// ── request building ────────────────────────────────────────────────────

export interface PermissionHookRequest {
  readonly url: string
  readonly headers: Readonly<Record<string, string>>
  readonly body: string
  readonly waitMs: number
  // When this script gives up; the plugin is told, so it never promises more.
  readonly limitMs: number
  // For withdrawing the request if this process is told to stop.
  readonly cancelUrl: string
  readonly toolUseId: string
}

function parsePositiveInt(raw: string | undefined): number | null {
  // Digits only: parseInt would read `300s` as 300 ms.
  return raw !== undefined && /^[1-9]\d{0,8}$/.test(raw) ? Number(raw) : null
}

export function buildRequest(args: {
  readonly env: Readonly<Record<string, string | undefined>>
  readonly envelope: Record<string, unknown>
  readonly ask: PermissionAsk
  readonly httpMarginMs?: number | undefined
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
  const limitMs = waitMs + (args.httpMarginMs ?? HTTP_MARGIN_MS)
  // The relay keys a request by this id, so every dialog gets a fresh one. The
  // id of the event, when there is one, goes along for the audit only.
  const toolUseId = `preq-${randomUUID()}`
  const originId = envelope.tool_use_id
  const body = JSON.stringify({
    session_id: typeof envelope.session_id === 'string' ? envelope.session_id.slice(0, 256) : '',
    tool_use_id: toolUseId,
    ...(typeof originId === 'string' && originId.length > 0 && originId.length <= 256
      ? { origin_tool_use_id: originId }
      : {}),
    cwd: ask.cwd,
    flags: ask.flags,
    tool_name: ask.toolName,
    preview: ask.fullText.slice(0, MAX_PREVIEW_CHARS),
    full_text: ask.fullText,
    description: ask.description,
    // The event carries no reason field this script knows of; the card states
    // that Claude Code itself asked.
    reason: '',
    source: 'permission_request',
    timeout_ms: waitMs,
    limit_ms: limitMs,
  })
  return {
    url: `${origin}/hooks/permission/request`,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body,
    waitMs,
    limitMs,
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
    case 'silence_allow':
      return renderAllow()
    case 'deny':
      return renderDeny(
        `Permission denied: ${typeof p.reason === 'string' && p.reason.length > 0 ? p.reason.slice(0, 300) : 'denied via Telegram'}. ` +
          `${NOT_PERFORMED} Do not retry the same call; continue without it or ask the owner what to do instead.`,
      )
    case 'timeout': {
      // The plugin may wait less than this hook asked for; it says how long.
      const waited = typeof p.timeout_ms === 'number' && p.timeout_ms > 0 && p.timeout_ms <= waitMs ? p.timeout_ms : waitMs
      return renderDeny(
        `Permission request timed out: the owner did not answer in Telegram within ${Math.max(1, Math.round(waited / 1000))} s. ` +
          `${NOT_PERFORMED} The request is closed and a late press will not reach this session. ` +
          'Do not repeat the call in a loop: continue with the rest of the work and tell the owner what is waiting for their decision.',
      )
    }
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
// The plugin's answer is a few short fields.
const MAX_ANSWER_BYTES = 64 * 1024

async function readBounded(response: Response): Promise<string> {
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength
    if (size > MAX_ANSWER_BYTES) throw new Error('relay answer too long')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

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
      redirect: 'manual',
    })
  } catch {
    // The plugin is gone or slow; the card then closes on its own timeout.
  } finally {
    clearTimeout(timer)
    controller.abort()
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

  const built = buildRequest({ env: args.env, envelope: e, ask, httpMarginMs: args.httpMarginMs })
  if ('deny' in built) {
    warn(built.deny)
    return renderDeny(`Permission could not be requested: ${built.deny}. ${NOT_PERFORMED}`)
  }

  const fetchImpl: HookFetch = args.fetchImpl ?? fetch
  const controller = new AbortController()
  // The limit and the stop signal hold until the whole answer is read. The
  // race makes sure of it even when reading does not react to the abort.
  const aborted = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
  })
  aborted.catch(() => {})
  let limitHit = false
  let stopped = false
  const timer = setTimeout(() => {
    limitHit = true
    controller.abort()
  }, built.limitMs)
  const onStop = (): void => {
    stopped = true
    controller.abort()
  }
  if (args.stopSignal?.aborted) onStop()
  else args.stopSignal?.addEventListener('abort', onStop, { once: true })
  const fetchAnswer = async (): Promise<{ readonly httpStatus: number; readonly text: string | null }> => {
    const response = await fetchImpl(built.url, {
      method: 'POST',
      headers: { ...built.headers },
      body: built.body,
      signal: controller.signal,
      timeout: false,
      // A redirect is an HTTP error here: the request goes to the relay or nowhere.
      redirect: 'manual',
    })
    return { httpStatus: response.status, text: response.ok ? await readBounded(response) : null }
  }
  let answer: { readonly httpStatus: number; readonly text: string | null }
  try {
    answer = await Promise.race([fetchAnswer(), aborted])
    if (controller.signal.aborted) throw new Error('aborted')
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
    // Drops a connection that is still open, so it cannot keep the process alive.
    controller.abort()
  }

  if (answer.text === null) {
    warn(`relay responded ${answer.httpStatus}`)
    return renderDeny(
      `Permission could not be requested: the Telegram relay returned HTTP ${answer.httpStatus}. ${NOT_PERFORMED}`,
    )
  }
  let payload: unknown
  try {
    payload = JSON.parse(answer.text)
  } catch {
    warn('relay response is not valid JSON')
    return renderDeny(`Permission relay returned a malformed answer. ${NOT_PERFORMED} Treated as denied.`)
  }
  if (asRecord(payload).tool_use_id !== built.toolUseId) {
    warn('relay answer does not carry the id of this request')
    return renderDeny(`Permission relay answered a different request. ${NOT_PERFORMED} Treated as denied.`)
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
  const out = await runPermissionRequestHook({ raw, env: loadHookPassword(process.env), warn: warnStderr, stopSignal: stop.signal })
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
