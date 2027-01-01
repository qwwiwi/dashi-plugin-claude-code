// Media descriptor rendering and voice transcription.
//
// Ports the BEHAVIOR of gateway.py:863-931 (download_telegram_file +
// transcribe_audio) and gateway.py:2117-2171 (auto-transcribe voice in
// groups) for the inbound-prompt path. Each inbound media message produces
// one MediaDescriptor that the prompt builder renders as a single
// `<media kind="..." ... />` tag concatenated above the user's text.
//
// Why a tag, not free-form prose: Claude needs to distinguish operator-typed
// caption ("trusted") from attachment metadata ("structured fact"). A tag is
// trivially parseable and never confused with a sentence the user actually
// typed.
//
// Voice transcription is optional. With no local command or cloud key, the
// descriptor carries `transcription_status="missing_key"`.

import { join } from 'node:path'

import gigaamProtocol from '../../gigaam/protocol.json'
import { escapeHtmlAttr } from '../format/html.js'
import { redactSecrets } from '../safety/redact.js'
import { acquireLocalVoiceSlot, runLocalVoice, type LocalVoiceResult } from './voice-local.js'
import {
  checkLooreSetup,
  LOORE_LOCAL_FAILURE_REASON,
  LOORE_TOO_LARGE_REASON,
  transcribeWithLoore,
} from './voice-loore.js'
import type { AppConfig } from '../config.js'
import type { Logger } from '../log.js'

// ─────────────────────────────────────────────────────────────────────
// MediaDescriptor — discriminated union over the eight media kinds the
// inbound Telegram handlers recognize. Fields stay minimal: anything that
// requires a download (full file content) goes through the
// download_attachment tool on Claude's request — the descriptor is just
// the metadata the agent needs to decide whether to download.
// ─────────────────────────────────────────────────────────────────────

export type MediaDescriptor =
  | {
      kind: 'photo'
      fileId: string
      uniqueId?: string
      localPath?: string
      width?: number
      height?: number
      size?: number
    }
  | {
      kind: 'document'
      fileId: string
      name?: string
      mime?: string
      size?: number
    }
  | {
      kind: 'voice'
      fileId: string
      mime?: string
      size?: number
      durationSec?: number
      transcript?: string
      transcriptionStatus: 'ok' | 'missing_key' | 'failed' | 'skipped'
      transcriptionError?: string
    }
  | {
      kind: 'audio'
      fileId: string
      name?: string
      title?: string
      performer?: string
      mime?: string
      size?: number
      durationSec?: number
    }
  | {
      kind: 'video'
      fileId: string
      name?: string
      mime?: string
      size?: number
      durationSec?: number
      width?: number
      height?: number
    }
  | {
      kind: 'video_note'
      fileId: string
      size?: number
      durationSec?: number
    }
  | {
      // Animation (GIF / silent looping MP4). Telegram sets this field AND,
      // for backward compatibility, the `document` field on the same message
      // (Bot API «Message.animation»). We surface it as its own kind so the
      // agent sees "GIF" rather than a generic document. Fields mirror
      // `video` — an animation is a soundless short video from the API's
      // point of view.
      kind: 'animation'
      fileId: string
      name?: string
      mime?: string
      size?: number
      durationSec?: number
      width?: number
      height?: number
    }
  | {
      kind: 'sticker'
      fileId: string
      emoji?: string
      setName?: string
      size?: number
    }

// ─────────────────────────────────────────────────────────────────────
// Filename sanitation — same character class as gateway.py:896-898
// (server.ts:safeName equivalent in this codebase). We strip the
// characters that break HTML attribute parsing or could be mistaken for
// shell metacharacters by downstream tooling.
//
// We do NOT replace path separators — `name` is metadata only, never
// concatenated into a filesystem path here (downloads use uuid-derived
// names via downloadFile / downloadPhotoToInbox).
// ─────────────────────────────────────────────────────────────────────

const UNSAFE_NAME_CHARS = /[<>[\]\r\n;]/g

export function safeMediaName(s: string | undefined): string | undefined {
  if (s === undefined || s === null) return undefined
  if (s === '') return undefined
  return s.replace(UNSAFE_NAME_CHARS, '_')
}

// ─────────────────────────────────────────────────────────────────────
// renderMediaDescriptor — emits a single self-closing XML-ish tag with
// HTML-attribute-escaped values. Numbers are stringified; undefined
// attributes are omitted (so the rendered tag is deterministic for a
// given input shape and tests can grep for exact substrings).
//
// The tag name is always `media`; the `kind` attribute discriminates.
// Why `media` and not `attachment`: keeps it short and distinct from
// gateway.py's `[attached file X]` plain-text prefix that we are
// deliberately replacing.
// ─────────────────────────────────────────────────────────────────────

function attr(name: string, value: string | number | undefined): string {
  if (value === undefined) return ''
  if (typeof value === 'string' && value.length === 0) return ''
  const str = typeof value === 'number' ? String(value) : value
  return ` ${name}="${escapeHtmlAttr(str)}"`
}

export function renderMediaDescriptor(media: MediaDescriptor): string {
  const parts: string[] = [`<media kind="${media.kind}"`]
  parts.push(attr('file_id', media.fileId))

  switch (media.kind) {
    case 'photo': {
      parts.push(attr('unique_id', media.uniqueId))
      parts.push(attr('width', media.width))
      parts.push(attr('height', media.height))
      parts.push(attr('size', media.size))
      parts.push(attr('local_path', media.localPath))
      break
    }
    case 'document': {
      parts.push(attr('name', safeMediaName(media.name)))
      parts.push(attr('mime', media.mime))
      parts.push(attr('size', media.size))
      break
    }
    case 'voice': {
      parts.push(attr('mime', media.mime))
      parts.push(attr('size', media.size))
      parts.push(attr('duration_sec', media.durationSec))
      // Transcript is potentially long — escapeHtmlAttr handles quotes/<>.
      // Status is always emitted so Claude can act on missing_key / failed
      // without inferring it from the absence of `transcript`.
      parts.push(attr('transcript', media.transcript))
      parts.push(attr('transcription_status', media.transcriptionStatus))
      parts.push(attr('transcription_error', media.transcriptionError))
      break
    }
    case 'audio': {
      parts.push(attr('name', safeMediaName(media.name)))
      parts.push(attr('title', safeMediaName(media.title)))
      parts.push(attr('performer', safeMediaName(media.performer)))
      parts.push(attr('mime', media.mime))
      parts.push(attr('size', media.size))
      parts.push(attr('duration_sec', media.durationSec))
      break
    }
    case 'video': {
      parts.push(attr('name', safeMediaName(media.name)))
      parts.push(attr('mime', media.mime))
      parts.push(attr('size', media.size))
      parts.push(attr('duration_sec', media.durationSec))
      parts.push(attr('width', media.width))
      parts.push(attr('height', media.height))
      break
    }
    case 'video_note': {
      parts.push(attr('size', media.size))
      parts.push(attr('duration_sec', media.durationSec))
      break
    }
    case 'animation': {
      // Same attribute set/order as `video` — animations carry the same
      // shape (name/mime/size/duration/width/height) in the Bot API.
      parts.push(attr('name', safeMediaName(media.name)))
      parts.push(attr('mime', media.mime))
      parts.push(attr('size', media.size))
      parts.push(attr('duration_sec', media.durationSec))
      parts.push(attr('width', media.width))
      parts.push(attr('height', media.height))
      break
    }
    case 'sticker': {
      parts.push(attr('emoji', media.emoji))
      parts.push(attr('set_name', safeMediaName(media.setName)))
      parts.push(attr('size', media.size))
      break
    }
  }

  parts.push(' />')
  // Single-physical-line invariant: escapeHtmlAttr neutralizes quotes/<>
  // but passes CR/LF/tabs through, and a Whisper transcript can contain
  // them. The multichat watcher pastes prompts line-oriented into a tmux
  // composer and fingerprints the first line — a descriptor split across
  // lines would corrupt both. Collapse all control chars to one space.
  // eslint-disable-next-line no-control-regex
  return parts.join('').replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
}

// ─────────────────────────────────────────────────────────────────────
// Local and cloud voice transcription.
//
// Ports gateway.py:904-931. Key differences from the Python version:
//   - We never write API key into log or error message (gateway.py:927
//     truncates response body which could include the key on certain
//     misroutes — we mask it explicitly).
//   - 25MB hard cap before we even download (the limit of both services;
//     downloading a 100MB file to discover it cannot be transcribed
//     wastes bandwidth and disk on the bot host).
//   - Returns a discriminated result, never `null` — the descriptor
//     ALWAYS includes a transcription_status attribute so Claude does
//     not need to guess "is empty transcript a bug or a silent file?".
//   - One service per message: a failure never sends the audio to the
//     other one.
// ─────────────────────────────────────────────────────────────────────

// 25MB limit of Loore and Groq. Conservative: include HTTP overhead margin.
const VOICE_MAX_BYTES = 25 * 1024 * 1024
const LOCAL_VOICE_FAILURE = 'Local voice transcription failed. Send the voice message again'

const gigaamErrors: Readonly<Record<string, string>> = {
  not_installed: 'Run the GigaAM setup command for this agent.',
  too_long: 'Send a voice message of four minutes or less.',
  low_memory: 'Free about 1.2 GB of memory and try again.',
  empty: 'No speech was recognised. Send the voice message again.',
  timeout: 'Recognition timed out. Try a shorter voice message.',
  queue_timeout: 'Recognition was busy. Send the voice message again.',
  busy: 'Recognition was busy. Send the voice message again.',
  spawn_error: 'Check the GigaAM installation with the status command.',
  exit_nonzero: 'Check the GigaAM installation with the status command.',
}

function gigaamLocalCommand(config: AppConfig['voice']['gigaam']): AppConfig['voice']['local'] {
  if (!config?.node_path || !config.runner_dir) return undefined
  return {
    command: [
      config.node_path, join(config.runner_dir, 'transcribe.mjs'),
      ...(config.ffmpeg_path === undefined ? [] : ['--ffmpeg', config.ffmpeg_path]),
      ...(config.threads === undefined ? [] : ['--threads', String(config.threads)]),
      '--',
    ],
    timeout_ms: gigaamProtocol.timeoutMs,
  }
}

function gigaamFailureMessage(reason: string | undefined, cloudDisabled: boolean): string {
  const hint = (reason && gigaamErrors[reason]) || 'Send the voice message again.'
  const cloud = cloudDisabled ? ' Cloud fallback is off.' : ''
  return `GigaAM could not transcribe the recording. ${hint}${cloud}`
}

function gigaamFailureReason(attempt: Exclude<LocalVoiceResult, { transcript: string }>): string {
  if (attempt.reason === 'exit_nonzero') {
    for (const [reason, code] of Object.entries(gigaamProtocol.exit)) {
      if (code === attempt.exitCode) return reason
    }
  }
  return attempt.reason
}

export interface VoiceTranscriptionInput {
  fileId: string
  durationSec?: number
  size?: number
  mime?: string
  // Dependency injection so tests can stub without spinning a Telegram
  // mock. Production wires this to telegramApi.downloadFile bound to the
  // inbox directory.
  downloadFile: (fileId: string) => Promise<{ path: string; mime?: string; size?: number }>
  // Optional override for tests — `fetch` global is used otherwise.
  fetchImpl?: typeof fetch
  // Optional file-reader override so unit tests can avoid touching disk.
  readFile?: (path: string) => Promise<Uint8Array>
  // Optional override of the Loore request timeout (tests).
  timeoutMs?: number
  log?: Pick<Logger, 'info'>
}

export interface VoiceTranscriptionResult {
  transcript?: string
  status: 'ok' | 'missing_key' | 'failed' | 'skipped'
  // Diagnostic for the log.
  errorMessage?: string
  // Human-readable reason for the agent.
  userError?: string
}

export interface VoiceEnv {
  GROQ_API_KEY?: string | undefined
  LOORE_API_KEY?: string | undefined
}

export interface VoiceUpload {
  blob: Blob
  filename: string
}

// The part of the runtime env that handlers need for voice.
export function pickVoiceEnv(env: VoiceEnv): VoiceEnv {
  return {
    ...(env.LOORE_API_KEY !== undefined ? { LOORE_API_KEY: env.LOORE_API_KEY } : {}),
    ...(env.GROQ_API_KEY !== undefined ? { GROQ_API_KEY: env.GROQ_API_KEY } : {}),
  }
}

// Exact values the log and crash handlers must mask.
export function voiceSecrets(env: VoiceEnv): string[] {
  return Object.values(pickVoiceEnv(env)).filter((v): v is string => typeof v === 'string' && v !== '')
}

// `auto` prefers Loore. An explicit loore/groq never uses the other key.
function selectVoiceService(
  provider: AppConfig['voice']['provider'],
  env: VoiceEnv,
): { service: 'loore' | 'groq'; key: string } | undefined {
  // Trimmed: an env file with CRLF line ends leaves a trailing \r.
  const loore = env.LOORE_API_KEY?.trim()
  if (loore && (provider === 'auto' || provider === 'loore')) return { service: 'loore', key: loore }
  const groq = env.GROQ_API_KEY
  if (groq && (provider === 'auto' || provider === 'groq')) return { service: 'groq', key: groq }
  return undefined
}

function voiceTooLarge(size: number | undefined, loore: boolean, gigaam: boolean): VoiceTranscriptionResult | undefined {
  if (size !== undefined && size > VOICE_MAX_BYTES) {
    return {
      status: 'skipped',
      errorMessage: `file too large for ${gigaam ? 'voice transcription' : 'whisper'} (${size} > ${VOICE_MAX_BYTES} bytes)`,
      ...(gigaam ? { userError: 'The voice file is larger than 25 MB. Send a shorter recording.' }
        : loore ? { userError: LOORE_TOO_LARGE_REASON } : {}),
    }
  }
  return undefined
}

async function readVoiceFile(input: VoiceTranscriptionInput, path: string): Promise<Uint8Array> {
  if (input.readFile) return input.readFile(path)
  const fs = await import('node:fs/promises')
  return fs.readFile(path)
}

export async function maybeTranscribeVoice(
  input: VoiceTranscriptionInput,
  config: AppConfig,
  env: VoiceEnv,
): Promise<VoiceTranscriptionResult> {
  // Voice provider can be disabled in config.json (provider: 'none').
  if (config.voice.provider === 'none') {
    return { status: 'skipped', errorMessage: 'voice provider disabled in config' }
  }

  const { provider, gigaam, model } = config.voice
  const isGigaam = provider === 'gigaam'
  const cloudDisabled = isGigaam && gigaam?.fallback === 'none'
  const selected = cloudDisabled ? undefined : selectVoiceService(isGigaam ? 'auto' : provider, env)
  let local = config.voice.local
  let localFailure: string | undefined
  if (isGigaam) {
    local = gigaamLocalCommand(gigaam)
    if (!local) localFailure = 'not_installed'
    else if (input.durationSec !== undefined && input.durationSec > gigaamProtocol.maxDurationSec) {
      local = undefined
      localFailure = 'too_long'
    }
    if (localFailure) {
      input.log?.info('voice transcription route', {
        route: selected ? 'cloud' : 'local', provider: selected?.service ?? 'gigaam',
        ...(selected ? { localProvider: 'gigaam' } : {}),
        localFailure, ...(cloudDisabled ? { fallback: 'disabled' } : {}),
      })
      if (!selected) {
        return { status: 'failed', errorMessage: localFailure, userError: gigaamFailureMessage(localFailure, cloudDisabled) }
      }
    }
  }
  if (!local && !selected) return { status: 'missing_key' }
  const usesLoore = selected?.service === 'loore'
  // Keep the cloud-only preflight before download. With local enabled,
  // defer it until the local attempt needs a fallback.
  let loore = !local && usesLoore ? checkLooreSetup(selected.key, model) : undefined
  if (loore && !loore.ok) return loore.result

  const reportedOversize = voiceTooLarge(input.size, usesLoore, isGigaam)
  if (reportedOversize) return reportedOversize

  const fetchFn = input.fetchImpl ?? fetch
  let localError = 'download_error'
  try {
    const downloaded = await input.downloadFile(input.fileId)
    localError = 'transcription_error'

    // Re-check actual size after download — Telegram metadata can lag.
    const downloadedOversize = voiceTooLarge(downloaded.size, usesLoore, isGigaam)
    if (downloadedOversize) return downloadedOversize

    let bytes: Uint8Array | undefined
    if (local) {
      let attempt: LocalVoiceResult = { reason: 'queue_timeout' }
      const release = await acquireLocalVoiceSlot()
      if (release) {
        try {
          // Keep the downloaded bytes for the cloud even if the command
          // changes the file. Queued requests don't hold audio buffers.
          localError = 'file_read_error'
          bytes = await readVoiceFile(input, downloaded.path)
          localError = 'transcription_error'
          const oversize = voiceTooLarge(bytes.byteLength, usesLoore, isGigaam)
          if (oversize) return oversize
          attempt = await runLocalVoice(local, downloaded.path)
        } finally {
          release()
        }
      }

      if ('transcript' in attempt) {
        input.log?.info('voice transcription route', { route: 'local', ...(isGigaam ? { provider: 'gigaam' } : {}) })
        return { status: 'ok', transcript: attempt.transcript }
      }

      localFailure = isGigaam ? gigaamFailureReason(attempt) : attempt.reason
      input.log?.info('voice transcription route', {
        route: selected ? 'cloud' : 'local',
        provider: selected?.service ?? (isGigaam ? 'gigaam' : undefined),
        ...(isGigaam && selected ? { localProvider: 'gigaam' } : {}),
        ...(cloudDisabled ? { fallback: 'disabled' } : {}),
        localFailure,
        exitCode: attempt.exitCode,
      })
    }

    if (!selected) {
      if (!isGigaam && localFailure === 'empty') return { status: 'ok', transcript: '' }
      return {
        status: 'failed',
        userError: isGigaam ? gigaamFailureMessage(localFailure, cloudDisabled) : LOCAL_VOICE_FAILURE,
        ...(localFailure !== undefined ? { errorMessage: localFailure } : {}),
      }
    }

    if (local && usesLoore) {
      loore = checkLooreSetup(selected.key, model)
      if (!loore.ok) return loore.result
    }

    // At this point both local and cloud-only paths have selected a cloud.
    // The local path can arrive without a snapshot after a queue timeout.
    localError = 'file_read_error'
    bytes ??= await readVoiceFile(input, downloaded.path)
    localError = 'transcription_error'
    const oversize = (local || isGigaam) && voiceTooLarge(bytes.byteLength, usesLoore, isGigaam)
    if (oversize) return oversize

    // Groq Whisper validates by FILENAME extension and rejects `.oga` even
    // though the bytes are valid Ogg/Opus. Telegram voice messages always
    // arrive with the `.oga` extension. Normalize to `.ogg` so the server
    // multipart parser accepts the file.
    const rawName = downloaded.path.split('/').pop() ?? 'voice.ogg'
    const mime = downloaded.mime ?? input.mime ?? 'audio/ogg'
    const upload: VoiceUpload = {
      blob: new Blob([new Uint8Array(bytes)], { type: mime }),
      filename: rawName.replace(/\.oga$/i, '.ogg'),
    }

    return loore
      ? await transcribeWithLoore(upload, selected.key, loore.model, config.voice.language, fetchFn, input.timeoutMs)
      : await transcribeWithGroq(upload, selected.key, config, fetchFn)
  } catch (err) {
    const userError = isGigaam
      ? 'Could not download or read the voice file. Send the voice message again.'
      : usesLoore ? LOORE_LOCAL_FAILURE_REASON : local && !selected ? LOCAL_VOICE_FAILURE : undefined
    return {
      status: 'failed',
      errorMessage: local || isGigaam
        ? localError
        : redactSecrets(err instanceof Error ? err.message : String(err), selected ? [selected.key] : []),
      // Fixed text: the exception may quote a file URL with the bot token.
      ...(userError !== undefined ? { userError } : {}),
    }
  }
}

async function transcribeWithGroq(
  upload: VoiceUpload,
  key: string,
  config: AppConfig,
  fetchFn: typeof fetch,
): Promise<VoiceTranscriptionResult> {
  const form = new FormData()
  form.append('file', upload.blob, upload.filename)
  form.append('model', config.voice.model)
  form.append('language', config.voice.language)
  form.append('response_format', 'text')

  const res = await fetchFn('https://api.groq.com/openai/v1/audio/transcriptions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}` },
    body: form,
  })

  if (!res.ok) {
    // Read body for diagnostic but redact the key just in case the
    // server echoes the Authorization header (some misconfigured proxies
    // do). Truncate to 200 chars like gateway.py:927.
    const rawBody = await res.text().catch(() => '')
    const safeBody = redactSecrets(rawBody, [key]).slice(0, 200)
    return {
      status: 'failed',
      errorMessage: `groq HTTP ${res.status}: ${safeBody}`,
    }
  }

  const text = (await res.text()).trim()
  if (text.length === 0) {
    // Empty transcript = the audio was silent or unintelligible. Not
    // a failure of the pipeline — surface it as status=ok with empty
    // transcript so Claude can mention "I couldn't make out the audio"
    // instead of pretending the user typed nothing.
    return { transcript: '', status: 'ok' }
  }
  return { transcript: text, status: 'ok' }
}

// ─────────────────────────────────────────────────────────────────────
// Photo download (post-allowlist).
//
// Ports gateway.py:863-901 photo branch. The Bot API getFile call gives
// us a relative `file_path` we suffix onto the file-CDN URL with the
// bot token. We persist into the inbox directory under a name derived
// from the unique_id + extension so Claude can Read the file later via
// download_attachment.
//
// Returns `undefined` on any failure — callers should still emit a
// descriptor without `local_path`, so Claude knows the file exists
// and can re-request it via the download_attachment tool.
// ─────────────────────────────────────────────────────────────────────

interface GetFileResult {
  file_id?: string
  file_unique_id?: string
  file_path?: string
  file_size?: number
}

export interface BotApiForDownload {
  api: {
    getFile: (fileId: string) => Promise<GetFileResult>
  }
}

export interface DownloadPhotoDeps {
  fetchImpl?: typeof fetch
  writeFile?: (path: string, data: Uint8Array) => Promise<void>
  mkdir?: (path: string) => Promise<void>
  now?: () => number
}

export async function downloadPhotoToInbox(
  bot: BotApiForDownload,
  token: string,
  fileId: string,
  inboxDir: string,
  deps: DownloadPhotoDeps = {},
): Promise<string | undefined> {
  const fetchFn = deps.fetchImpl ?? fetch
  try {
    const file = await bot.api.getFile(fileId)
    if (!file.file_path) return undefined

    // 20MB Bot API download cap — matches Telegram's documented limit
    // and gateway.py:873 TG_MAX_FILE_MB default.
    const maxBytes = 20 * 1024 * 1024
    if (file.file_size !== undefined && file.file_size > maxBytes) return undefined

    const url = `https://api.telegram.org/file/bot${token}/${file.file_path}`
    const res = await fetchFn(url)
    if (!res.ok) return undefined
    const buf = new Uint8Array(await res.arrayBuffer())

    const rawExt = file.file_path.includes('.') ? (file.file_path.split('.').pop() ?? 'jpg') : 'jpg'
    const ext = rawExt.replace(/[^a-zA-Z0-9]/g, '') || 'jpg'
    const uniqueId = (file.file_unique_id ?? '').replace(/[^a-zA-Z0-9_-]/g, '') || 'photo'
    const ts = deps.now ? deps.now() : Date.now()
    const path = `${inboxDir}/${ts}-${uniqueId}.${ext}`

    if (deps.mkdir) {
      await deps.mkdir(inboxDir)
    } else {
      const fs = await import('node:fs/promises')
      await fs.mkdir(inboxDir, { recursive: true })
    }
    if (deps.writeFile) {
      await deps.writeFile(path, buf)
    } else {
      const fs = await import('node:fs/promises')
      await fs.writeFile(path, buf)
    }
    return path
  } catch {
    // Any failure → undefined; caller emits descriptor without local_path.
    return undefined
  }
}
