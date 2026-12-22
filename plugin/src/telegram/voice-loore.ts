// Voice transcription through Loore (Whisper Large V3 Turbo / Whisper Large V3).
//
// Contract: POST multipart `file` + `model` (+ two-letter `language`) with a
// Bearer key. The request is paid per started minute, so there is no retry
// and HTTP 428 is never confirmed automatically. We upload the bytes and
// never send `url`: a Telegram file link carries the bot token.

import { redactSecrets } from '../safety/redact.js'
import type { VoiceTranscriptionResult, VoiceUpload } from './media.js'

const LOORE_TRANSCRIBE_URL = 'https://mcp.loore.ai/v1/audio-transcribe'
const LOORE_KEYS_URL = 'https://app.loore.ai/cabinet/management-keys'
const LOORE_TIMEOUT_MS = 120_000

// Fixed reasons for the agent that are also needed outside this file.
export const LOORE_TOO_LARGE_REASON = 'The audio file is too large for Loore (limit 25 MB)'
export const LOORE_LOCAL_FAILURE_REASON = 'Could not download or read the voice file. Send the voice message again'

export type LooreModel = 'fast' | 'accurate'

// Values of config.voice.model accepted for Loore. The Groq-style names keep
// existing config.json files working.
const LOORE_MODELS: ReadonlyMap<string, LooreModel> = new Map<string, LooreModel>([
  ['whisper-large-v3-turbo', 'fast'],
  ['whisper-large-v3', 'accurate'],
  ['fast', 'fast'],
  ['accurate', 'accurate'],
])

export type LooreSetup =
  | { ok: true; model: LooreModel }
  | { ok: false; result: VoiceTranscriptionResult }

function failed(userError: string, errorMessage: string = userError): VoiceTranscriptionResult {
  return { status: 'failed', userError, errorMessage }
}

// Checks that need no download and no network.
export function checkLooreSetup(key: string, configuredModel: string): LooreSetup {
  if (key.startsWith('loore_mgmt_')) {
    return {
      ok: false,
      result: failed(
        `LOORE_API_KEY is a management key, it cannot transcribe. Create an agent key (loore_live_) at ${LOORE_KEYS_URL}`,
      ),
    }
  }
  const model = LOORE_MODELS.get(configuredModel)
  if (model === undefined) {
    // The value is not echoed: it may be a key pasted into the wrong field.
    return {
      ok: false,
      result: failed(`Unknown voice.model for Loore. Use one of: ${[...LOORE_MODELS.keys()].join(', ')}`),
    }
  }
  return { ok: true, model }
}

const ERROR_CODE_FIELDS = /^(code|error|error_code|reason)$/
// Silence may also be reported in `details`.
const NO_SPEECH_FIELDS = /^(code|error|error_code|reason|details)$/
const MACHINE_CODE = /^[a-z_]{1,40}$/

// The exact place of the error code inside the envelope is not fixed, so we
// look for it under the usual names at any shallow depth.
function findString(
  value: unknown,
  fields: RegExp,
  accept: (candidate: string) => boolean,
  depth = 0,
): string | undefined {
  if (depth > 4 || typeof value !== 'object' || value === null) return undefined
  for (const [name, v] of Object.entries(value)) {
    if (fields.test(name) && typeof v === 'string' && accept(v)) return v
    const nested = findString(v, fields, accept, depth + 1)
    if (nested !== undefined) return nested
  }
  return undefined
}

// Text of a successful answer: {"status":"ok","result":{"text":"..."}}.
function successText(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null) return undefined
  const { status, result } = body as { status?: unknown; result?: unknown }
  if (status !== 'ok' || typeof result !== 'object' || result === null) return undefined
  const { text } = result as { text?: unknown }
  return typeof text === 'string' ? text : undefined
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    // Not JSON: the HTTP status alone decides the outcome.
    return undefined
  }
}

// Fixed texts shown to the agent: nothing from the server body goes there.
function httpReason(status: number): string {
  switch (status) {
    case 401:
      return `Loore rejected the API key (wrong or revoked). Create a new agent key at ${LOORE_KEYS_URL}`
    case 402:
      return 'Not enough coins on the Loore balance. Top up at Loore and send the voice message again'
    case 403:
      return 'This Loore key has no right to use audio transcription. Check the key or create a new agent key'
    case 413:
      return LOORE_TOO_LARGE_REASON
    case 428:
      return 'Loore asks the user to confirm this paid call. Nothing was charged; the bot never confirms it by itself'
    case 429:
      return 'Too many requests to Loore. Send the voice message again a bit later'
    default:
      return status >= 500
        ? 'Loore transcription is temporarily unavailable. Try again later'
        : `Loore refused the request (HTTP ${status})`
  }
}

export async function transcribeWithLoore(
  upload: VoiceUpload,
  key: string,
  model: LooreModel,
  language: string,
  fetchFn: typeof fetch,
  timeoutMs: number = LOORE_TIMEOUT_MS,
): Promise<VoiceTranscriptionResult> {
  const form = new FormData()
  form.append('file', upload.blob, upload.filename)
  form.append('model', model)
  if (/^[a-z]{2}$/i.test(language)) form.append('language', language)

  const signal = AbortSignal.timeout(timeoutMs)
  try {
    const res = await fetchFn(LOORE_TRANSCRIBE_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}` },
      body: form,
      // The audio goes to this address only.
      redirect: 'error',
      signal,
    })
    const raw = await res.text()
    const body = parseJson(raw)
    if (res.ok) {
      const text = successText(body)
      if (text !== undefined) return { status: 'ok', transcript: text.trim() }
    }
    // Silent audio is reported as an error and is free: same as an empty transcript.
    if (findString(body, NO_SPEECH_FIELDS, (v) => v === 'no_speech') !== undefined) {
      return { status: 'ok', transcript: '' }
    }
    // Status and machine code only: the body may carry the key or the user's words.
    const code = findString(body, ERROR_CODE_FIELDS, (v) => MACHINE_CODE.test(v))
    const detail = `loore HTTP ${res.status}${code === undefined ? '' : `: ${code}`}`
    return failed(res.ok ? 'Loore returned an unexpected response' : httpReason(res.status), detail)
  } catch (err) {
    const message = redactSecrets(err instanceof Error ? err.message : String(err), [key])
    return failed(
      signal.aborted
        ? `Loore did not answer in ${Math.ceil(timeoutMs / 1000)} s. The bot does not retry`
        : 'Could not reach Loore',
      `loore request failed: ${message}`,
    )
  }
}
