// POST /hooks/permission/request — interactive permission-gate route.
// Extracted verbatim from server.ts during the route-module split; no
// behaviour change.

import type { IncomingMessage, ServerResponse } from 'http'
import { appendFileSync, mkdirSync } from 'fs'
import { dirname } from 'path'

import type { StatePaths } from '../../config.js'
import { resolvePermissionGateAllowedUserIds } from '../../config.js'
import type { Logger } from '../../log.js'
import { PermissionCancelRouteSchema, PermissionRequestRouteSchema, type PermissionRequestRoute } from '../../schemas.js'
import { maskSecrets, redactSecrets } from '../../safety/redact.js'
import type { WebhookDeps } from '../server.js'
import { silenceAllowedNote, type PermissionGateCardSource } from '../../telegram/permission-gate-ui.js'
import { authGate, readJsonBody, reply } from './shared.js'

// Permission-request bodies carry tool_name + a bounded preview/reason
// (4096 + 1024 chars) and, from the PermissionRequest hook, the whole command
// (full_text, up to 100 000 chars) so the owner can read all of it. 1 MB
// covers the worst-case JSON-escaped multibyte body; the route is loopback +
// bearer only.
const PERMISSION_REQUEST_BODY_LIMIT_BYTES = 1024 * 1024
// Margin added on top of the relay's logical timeout for the socket-level
// request timeout, mirroring ASK_SOCKET_TIMEOUT_MARGIN_MS — the relay's clean
// timeout verdict must win over a socket abort.
const PERMISSION_SOCKET_TIMEOUT_MARGIN_MS = 15_000

const MAX_SUMMARY = 160

// The shared redaction knows secrets by their shape. A line that stays in a file
// also loses whatever is secret by its name or place; hiding too much is fine.
const SECRET_BY_PLACE: ReadonlyArray<readonly [RegExp, string]> = [
  [/:\/\/[^\s/@]+@/g, '://***@'],
  [/(\s(?:-u|--user)[\s=]+)\S+/g, '$1***'],
  [/(\s-p)[^\s-]\S*/g, '$1***'],
  [
    /([\w-]*(?:pass|pwd|token|secret|api[-_]?key|credential|auth)[\w-]*["']?(?:\s*[=:]\s*|\s+))(?:"[^"]*"|'[^']*'|(?:(?:bearer|basic)\s+)?[^\s"',}]+)/gi,
    '$1***',
  ],
]

// What was allowed, in one short line for the audit: the command, or the file
// without its content. Secrets are hidden first, the cut comes after.
function auditSummary(payload: PermissionRequestRoute, redact: (text: string) => string): string {
  const whole = payload.full_text ?? payload.preview
  const isFile = ['Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(payload.tool_name)
  const what = isFile ? whole.split('\n', 1)[0]! : whole
  const safe = SECRET_BY_PLACE.reduce((t, [re, to]) => t.replace(re, to), redact(what))
  return Array.from(safe.replace(/\s+/g, ' ').trim()).slice(0, MAX_SUMMARY).join('')
}

// Append-only audit JSONL for the permission-gate route. Mirrors
// writeAskAuditEvent; failures are swallowed (audit loss must never block a
// route response). Single writer is handlePermissionRequest.
function writePermissionAuditEvent(
  statePaths: StatePaths,
  log: Logger,
  event: Record<string, unknown>,
): void {
  const auditPath = statePaths.logs.permission_gate
  const line = JSON.stringify({ ts: new Date().toISOString(), ...event }) + '\n'
  try {
    mkdirSync(dirname(auditPath), { recursive: true, mode: 0o700 })
    appendFileSync(auditPath, line, { mode: 0o600 })
  } catch (err) {
    log.warn('permission_gate audit write failed', {
      path: auditPath,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

// 2026-06-09: POST /hooks/permission/request — interactive permission confirm.
// The PreToolUse permission-gate hook posts a `confirm`-tier tool call here.
// We submit to the relay, send the Allow/Deny keyboard via permissionUi, and
// long-wait for the verdict, then respond
// {status: 'allow'|'silence_allow'|'deny'|'timeout'}.
// Auth: loopback origin + bearer (same fence as the ask routes). The hook is
// fail-closed: any non-200 / non-allow verdict denies the tool, so the unhappy
// paths here all map to a safe deny on the hook side.
export async function handlePermissionRequest(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookDeps,
  webhookToken: string | undefined,
): Promise<void> {
  const { config, statePaths, log, permissionRelay, permissionUi } = deps

  if (!authGate(req, res, webhookToken)) return

  // Feature gate: when the gate isn't enabled we tell the hook to fail closed
  // (the hook treats a 503 as deny). We do NOT 200/pass_through here — unlike
  // AskUserQuestion (which falls back to native UI), there is no native UI in
  // bypassPermissions, so "disabled" must mean deny, not allow.
  if (config.permission_gate.enabled !== true) {
    reply(res, 503, { error: 'permission_gate disabled' })
    return
  }
  if (!permissionRelay || !permissionUi) {
    log.warn('permission/request received but relay or ui not wired', {
      has_relay: permissionRelay !== undefined,
      has_ui: permissionUi !== undefined,
    })
    reply(res, 503, { error: 'permission_gate relay not wired' })
    return
  }

  const parsed = await readJsonBody(
    req,
    res,
    log,
    PERMISSION_REQUEST_BODY_LIMIT_BYTES,
    PermissionRequestRouteSchema,
    'permission/request',
  )
  if (!parsed.ok) return
  // Cast: readJsonBody's generic binds to the schema INPUT shape, where
  // `.default()` fields read as optional. The runtime values are guaranteed
  // present (Zod applied the defaults) — cast to the output type.
  const payload = parsed.value as PermissionRequestRoute

  // Recipient = first allowed user id (DM chat == user id in Telegram). Same
  // helper authorizes the answerer in the UI, so prompt destination and
  // answer authz can never drift.
  const allowed = resolvePermissionGateAllowedUserIds(config)
  const chatId = allowed[0] === undefined ? undefined : String(allowed[0])
  if (chatId === undefined) {
    log.warn('permission/request no chatId available — fail-closed deny')
    reply(res, 200, { status: 'deny', reason: 'no permission-gate recipient configured; fail-closed' })
    return
  }

  const configTimeoutMs = config.permission_gate.timeout_ms
  const requestedTimeoutMs = payload.timeout_ms ?? configTimeoutMs
  const effectiveTimeoutMs = Math.min(requestedTimeoutMs, configTimeoutMs)

  // The owner's time may start only at the delivery of the card, so the socket
  // stays open at least as long as the hook does.
  const socketTimeoutMs = Math.max(effectiveTimeoutMs, payload.limit_ms ?? 0) + PERMISSION_SOCKET_TIMEOUT_MARGIN_MS
  try {
    req.setTimeout(socketTimeoutMs)
    res.setTimeout(socketTimeoutMs)
  } catch {
    /* old runtime — best effort */
  }

  // The audit file gets the caller's labels, not a secret that got into them.
  const label = (v: string): string =>
    maskSecrets(v.replace(/\u0000/g, ''), webhookToken ? [webhookToken] : [], { identifier: true }).text
  // Every answer names the request it belongs to; the PermissionRequest hook
  // accepts nothing else.
  const answer = (body: Record<string, unknown>): void =>
    reply(res, 200, { ...body, tool_use_id: payload.tool_use_id })

  const { requestId, result, attached } = permissionRelay.submit({
    toolUseId: payload.tool_use_id,
    sessionId: payload.session_id,
    toolName: payload.tool_name,
    preview: payload.preview,
    reason: payload.reason,
    chatId,
    timeoutMs: effectiveTimeoutMs,
    ...(payload.limit_ms !== undefined ? { limitMs: payload.limit_ms } : {}),
    ...(payload.description !== undefined ? { description: payload.description } : {}),
    ...(payload.full_text !== undefined ? { fullText: payload.full_text } : {}),
    ...(payload.source !== undefined ? { source: payload.source } : {}),
    ...(payload.cwd !== undefined ? { cwd: payload.cwd } : {}),
    ...(payload.flags !== undefined ? { flags: payload.flags } : {}),
  })

  // Fresh request → send the keyboard. Replay / sync-resolution → skip
  // (requestId undefined means the relay already has a verdict; attached means
  // the first submit of this request sends the one card and closes it).
  let sentMessageId: number | undefined
  // Snapshot of the request for the closing edit: the relay forgets a request
  // the moment it settles.
  let card: PermissionGateCardSource | undefined
  if (requestId !== undefined && attached !== true) {
    writePermissionAuditEvent(statePaths, log, {
      event: 'request_created',
      request_id: requestId,
      tool_use_id: label(payload.tool_use_id),
      ...(payload.origin_tool_use_id !== undefined ? { origin_tool_use_id: label(payload.origin_tool_use_id) } : {}),
      session_id: label(payload.session_id),
      tool_name: label(payload.tool_name),
      chat_id: chatId,
      timeout_ms: effectiveTimeoutMs,
    })
    try {
      await permissionUi.sendPrompt(requestId)
      // Capture the keyboard's message id while the request is still pending so
      // we can strip it on timeout (Codex high: a left-over Allow button could
      // resolve a future id-reusing request).
      const pending = permissionRelay.getPending(requestId)
      sentMessageId = pending?.telegramMessageId
      card = pending
    } catch (err) {
      // If we can't deliver the keyboard the owner can never tap → there is
      // no point waiting out the timeout. Fail closed immediately.
      log.warn('permission/request sendPrompt failed — fail-closed deny', {
        request_id: requestId,
        error: err instanceof Error ? err.message : String(err),
      })
      permissionRelay.expire(requestId, 'keyboard delivery failed; fail-closed')
    }
  }

  const verdict = await result
  writePermissionAuditEvent(statePaths, log, {
    event: 'request_resolved',
    request_id: verdict.requestId ?? requestId,
    tool_use_id: label(payload.tool_use_id),
    // A joined or replayed request is the same permission: no second line of it.
    ...(verdict.status === 'silence_allow' && sentMessageId === undefined
      ? { status: 'silence_allow_replay' }
      : { status: verdict.status }),
    ...(verdict.status === 'silence_allow' && sentMessageId !== undefined
      ? {
          tool_name: label(payload.tool_name),
          summary: auditSummary(payload, deps.redact ?? ((t) => redactSecrets(t, webhookToken ? [webhookToken] : []))),
        }
      : {}),
  })

  // The hook withdrew the request (POST /hooks/permission/cancel: its process
  // was stopped because the dialog was answered in the terminal, the turn was
  // interrupted or the session ended). Mark the card closed; the answer below
  // goes to a hook that is already leaving and is a deny either way.
  if (verdict.status === 'cancelled') {
    if (sentMessageId !== undefined && permissionUi.clearKeyboard) {
      await permissionUi
        .clearKeyboard(
          chatId,
          sentMessageId,
          'Закрыт без ответа из Телеграма: на диалог ответили в терминале или запрос отменён',
          card,
        )
        .catch(() => {})
    }
    answer({ status: 'deny', reason: verdict.reason ?? 'cancelled' })
    return
  }

  // Map the relay status to the hook's {allow|silence_allow|deny|timeout}
  // contract. Anything that isn't an explicit allow becomes deny on the hook
  // side anyway, but we surface the precise status for the hook's reason
  // string + audit.
  switch (verdict.status) {
    case 'allow':
      answer({ status: 'allow' })
      return
    case 'silence_allow':
      // The hook first: its own limit is running, and the edit may have to wait
      // for the chat's rate budget.
      answer({ status: 'silence_allow' })
      if (sentMessageId !== undefined && permissionUi.clearKeyboard) {
        await permissionUi
          .clearKeyboard(chatId, sentMessageId, silenceAllowedNote(configTimeoutMs), card)
          .catch(() => {})
      }
      return
    case 'timeout':
      // Strip the stale keyboard so a late tap can't resolve a future request.
      if (sentMessageId !== undefined && permissionUi.clearKeyboard) {
        await permissionUi
          .clearKeyboard(chatId, sentMessageId, 'Истёк: ответа не было, действие отклонено', card)
          .catch(() => {})
      }
      answer({
        status: 'timeout',
        reason: verdict.reason ?? `no tap in ${effectiveTimeoutMs}ms`,
        timeout_ms: effectiveTimeoutMs,
      })
      return
    case 'deny':
    case 'pass_through':
    case 'idempotent':
    default:
      answer({ status: 'deny', reason: verdict.reason ?? 'denied' })
      return
  }
}

// POST /hooks/permission/cancel — the hook withdraws its own pending request.
// Sent by scripts/permission-request-hook.ts when its process is told to stop
// before a verdict. Bun's node:http does not report a dropped client, so the
// long-waiting request above cannot notice by itself that the hook is gone.
// A cancel can only close a request (never allow it), so loopback + bearer is
// enough. Unknown id → 200 `{cancelled:false}`: the request already settled.
export async function handlePermissionCancel(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookDeps,
  webhookToken: string | undefined,
): Promise<void> {
  const { log, permissionRelay } = deps
  if (!authGate(req, res, webhookToken)) return
  if (!permissionRelay) {
    reply(res, 503, { error: 'permission_gate relay not wired' })
    return
  }
  const parsed = await readJsonBody(req, res, log, 4096, PermissionCancelRouteSchema, 'permission/cancel')
  if (!parsed.ok) return
  const cancelled = permissionRelay.cancel(parsed.value.tool_use_id, 'withdrawn by the hook before a verdict')
  reply(res, 200, { cancelled })
}
