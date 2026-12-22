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
    return {
      ok: false,
      result: failed(
        `Unknown voice.model "${configuredModel}" for Loore. Use whisper-large-v3-turbo or whisper-large-v3 (also: fast, accurate)`,
      ),
    }
  }
  return { ok: true, model }
}

// The exact place of the error code inside the envelope is not fixed, so we
// look for it under the usual names at any shallow depth.
function hasNoSpeechCode(value: unknown, depth = 0): boolean {
  if (depth > 4 || typeof value !== 'object' || value === null) return false
  return Object.entries(value).some(
    ([name, v]) =>
      (/^(code|error|error_code|reason)$/.test(name) && v === 'no_speech') || hasNoSpeechCode(v, depth + 1),
  )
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
      return 'The audio file is too large for Loore (limit 25 MB)'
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
    if (hasNoSpeechCode(body)) return { status: 'ok', transcript: '' }
    // Redact before truncating, so a cut key cannot slip through.
    const detail = `loore HTTP ${res.status}: ${redactSecrets(raw, [key]).slice(0, 200)}`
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
