// Voice transcription providers: Loore (recommended) and Groq.
// No real network: fetch is always stubbed, keys are obvious fakes.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'

import * as media from '../../src/telegram/media.js'
import { buildVoiceDescriptor } from '../../src/telegram/media-descriptors.js'
import { loadConfig, RuntimeEnvSchema, type AppConfig } from '../../src/config.js'
import { createLogger } from '../../src/log.js'

const LOORE_KEY = 'loore_live_FAKEFAKEfakefake0000'
const MGMT_KEY = 'loore_mgmt_FAKEFAKEfakefake0000'
const GROQ_KEY = 'gsk_fake_test_key'
const LOORE_URL = 'https://mcp.loore.ai/v1/audio-transcribe'
const GROQ_URL = 'https://api.groq.com/openai/v1/audio/transcriptions'
const MB = 1024 * 1024

type Env = { GROQ_API_KEY?: string; LOORE_API_KEY?: string }

function cfg(voice: Partial<Record<'provider' | 'language' | 'model', string>> = {}): AppConfig {
  return {
    voice: { provider: 'auto', language: 'ru', model: 'whisper-large-v3-turbo', ...voice },
  } as unknown as AppConfig
}

function looreOk(text: string): Response {
  return new Response(JSON.stringify({ status: 'ok', result: { text } }), { status: 200 })
}

interface Call {
  url: string
  init: RequestInit
}

interface Run {
  result: media.VoiceTranscriptionResult
  calls: Call[]
  downloads: number
}

async function run(
  env: Env,
  config: AppConfig = cfg(),
  opts: {
    respond?: (url: string, init: RequestInit) => Response | Promise<Response>
    size?: number
    downloadedSize?: number
    timeoutMs?: number
  } = {},
): Promise<Run> {
  const calls: Call[] = []
  let downloads = 0
  const respond =
    opts.respond ?? ((url: string) => (url === LOORE_URL ? looreOk('loore text') : new Response('groq text')))
  const result = await media.maybeTranscribeVoice(
    {
      fileId: 'v',
      size: opts.size ?? 1000,
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      downloadFile: async () => {
        downloads++
        return { path: '/tmp/inbox/voice.oga', size: opts.downloadedSize ?? 1000, mime: 'audio/ogg' }
      },
      readFile: async () => new Uint8Array([1, 2, 3, 4]),
      fetchImpl: (async (url: string | URL, init?: RequestInit) => {
        calls.push({ url: String(url), init: init ?? {} })
        return respond(String(url), init ?? {})
      }) as unknown as typeof fetch,
    },
    config,
    env,
  )
  return { result, calls, downloads }
}

function formOf(call: Call | undefined): FormData {
  if (!call) throw new Error('no request was made')
  return call.init.body as FormData
}

describe('voice provider choice', () => {
  const both = { LOORE_API_KEY: LOORE_KEY, GROQ_API_KEY: GROQ_KEY }
  const cases: Array<[string, string, Env, string | null]> = [
    ['auto, both keys', 'auto', both, LOORE_URL],
    ['auto, only Loore', 'auto', { LOORE_API_KEY: LOORE_KEY }, LOORE_URL],
    ['auto, only Groq', 'auto', { GROQ_API_KEY: GROQ_KEY }, GROQ_URL],
    ['auto, no key', 'auto', {}, null],
    ['auto, empty Loore value', 'auto', { LOORE_API_KEY: '', GROQ_API_KEY: GROQ_KEY }, GROQ_URL],
    ['auto, blank Loore value', 'auto', { LOORE_API_KEY: '  ', GROQ_API_KEY: GROQ_KEY }, GROQ_URL],
    ['explicit loore, both keys', 'loore', both, LOORE_URL],
    ['explicit loore, only Groq', 'loore', { GROQ_API_KEY: GROQ_KEY }, null],
    ['explicit groq, both keys', 'groq', both, GROQ_URL],
    ['explicit groq, only Loore', 'groq', { LOORE_API_KEY: LOORE_KEY }, null],
  ]
  for (const [name, provider, env, url] of cases) {
    test(name, async () => {
      const r = await run(env, cfg({ provider }))
      if (url === null) {
        expect(r.result.status).toBe('missing_key')
        expect(r.calls).toHaveLength(0)
        expect(r.downloads).toBe(0)
      } else {
        expect(r.result.status).toBe('ok')
        expect(r.calls.map((c) => c.url)).toEqual([url])
      }
    })
  }

  test('provider none → skipped, nothing downloaded or sent', async () => {
    const r = await run(both, cfg({ provider: 'none' }))
    expect(r.result.status).toBe('skipped')
    expect(r.calls).toHaveLength(0)
    expect(r.downloads).toBe(0)
  })

  test('a Loore failure never falls back to Groq', async () => {
    const r = await run(both, cfg(), { respond: () => new Response('down', { status: 503 }) })
    expect(r.result.status).toBe('failed')
    expect(r.calls.map((c) => c.url)).toEqual([LOORE_URL])
  })
})

describe('Loore request', () => {
  test('address, header, fields and no url', async () => {
    const r = await run({ LOORE_API_KEY: `${LOORE_KEY}\r` })
    const call = r.calls[0]
    expect(call?.url).toBe(LOORE_URL)
    expect(call?.init.method).toBe('POST')
    expect(call?.init.headers).toEqual({ Authorization: `Bearer ${LOORE_KEY}` })
    expect(call?.init.redirect).toBe('error')
    expect(call?.init.signal).toBeInstanceOf(AbortSignal)
    const form = formOf(call)
    expect([...form.keys()].sort()).toEqual(['file', 'language', 'model'])
    expect(form.get('model')).toBe('fast')
    expect(form.get('language')).toBe('ru')
    const file = form.get('file') as File
    expect(file.name).toBe('voice.ogg')
    expect(file.size).toBe(4)
  })

  for (const [configured, sent] of [
    ['whisper-large-v3-turbo', 'fast'],
    ['whisper-large-v3', 'accurate'],
    ['fast', 'fast'],
    ['accurate', 'accurate'],
  ] as const) {
    test(`model ${configured} → ${sent}`, async () => {
      const r = await run({ LOORE_API_KEY: LOORE_KEY }, cfg({ model: configured }))
      expect(formOf(r.calls[0]).get('model')).toBe(sent)
    })
  }

  for (const model of ['distil-whisper', 'constructor', LOORE_KEY, 'pasted-secret-0000']) {
    test(`unknown model ${model} → accepted values listed, the value not echoed`, async () => {
      const r = await run({ LOORE_API_KEY: LOORE_KEY }, cfg({ model }))
      expect(r.result.status).toBe('failed')
      expect(r.result.userError).toBe(
        'Unknown voice.model for Loore. Use one of: whisper-large-v3-turbo, whisper-large-v3, fast, accurate',
      )
      expect(JSON.stringify(r.result)).not.toContain(model)
      expect(r.calls).toHaveLength(0)
      expect(r.downloads).toBe(0)
    })
  }

  for (const language of ['', 'rus', 'ru-RU', 'r1']) {
    test(`language ${JSON.stringify(language)} is not sent`, async () => {
      const r = await run({ LOORE_API_KEY: LOORE_KEY }, cfg({ language }))
      expect(formOf(r.calls[0]).has('language')).toBe(false)
    })
  }

  test('management key → clear error without a network call', async () => {
    const r = await run({ LOORE_API_KEY: MGMT_KEY, GROQ_API_KEY: GROQ_KEY })
    expect(r.result.status).toBe('failed')
    expect(r.result.userError).toContain('management key')
    expect(r.result.userError).toContain('https://app.loore.ai/cabinet/management-keys')
    expect(JSON.stringify(r.result)).not.toContain(MGMT_KEY)
    expect(r.calls).toHaveLength(0)
    expect(r.downloads).toBe(0)
  })

  const tooLarge = 'The audio file is too large for Loore (limit 25 MB)'

  test('over 25 MB by metadata → skipped before download, with the reason', async () => {
    const r = await run({ LOORE_API_KEY: LOORE_KEY }, cfg(), { size: 25 * MB + 1 })
    expect(r.result.status).toBe('skipped')
    expect(r.result.userError).toBe(tooLarge)
    expect(r.downloads).toBe(0)
  })

  test('over 25 MB after download → skipped before upload, with the reason', async () => {
    const r = await run({ LOORE_API_KEY: LOORE_KEY }, cfg(), { downloadedSize: 25 * MB + 1 })
    expect(r.result.status).toBe('skipped')
    expect(r.result.userError).toBe(tooLarge)
    expect(r.calls).toHaveLength(0)
  })
})

describe('Loore responses', () => {
  const loore = { LOORE_API_KEY: LOORE_KEY }
  const json = (status: number, body: unknown) => () => new Response(JSON.stringify(body), { status })

  test('200 → ok with trimmed text', async () => {
    const r = await run(loore, cfg(), { respond: () => looreOk('  привет  ') })
    expect(r.result).toEqual({ status: 'ok', transcript: 'привет' })
  })

  for (const [name, status, body] of [
    ['error.code', 422, { status: 'error', error: { code: 'no_speech', message: 'silent' } }],
    ['top-level code', 400, { code: 'no_speech' }],
    ['error string', 422, { status: 'error', error: 'no_speech' }],
    ['detail.code', 422, { detail: { code: 'no_speech' } }],
    ['200 envelope', 200, { status: 'error', result: { code: 'no_speech' } }],
  ] as const) {
    test(`no_speech (${name}) → ok with empty text`, async () => {
      const r = await run(loore, cfg(), { respond: json(status, body) })
      expect(r.result).toEqual({ status: 'ok', transcript: '' })
    })
  }

  test('a transcript that says no_speech stays a transcript', async () => {
    const r = await run(loore, cfg(), { respond: () => looreOk('no_speech') })
    expect(r.result.transcript).toBe('no_speech')
  })

  for (const [name, body] of [
    ['not JSON', 'plain text'],
    ['without result.text', '{"status":"ok","result":{}}'],
    ['not status ok', '{"status":"error","result":{"text":"x"}}'],
  ] as const) {
    test(`200 that is ${name} → failed`, async () => {
      const r = await run(loore, cfg(), { respond: () => new Response(body) })
      expect(r.result.status).toBe('failed')
      expect(r.result.transcript).toBeUndefined()
      expect(r.result.userError).toContain('unexpected')
    })
  }

  for (const [status, reason] of [
    [401, 'wrong or revoked'],
    [402, 'Top up at Loore'],
    [403, 'no right'],
    [413, 'too large'],
    [428, 'Nothing was charged'],
    [429, 'Too many requests'],
    [500, 'temporarily unavailable'],
    [503, 'temporarily unavailable'],
    [418, 'HTTP 418'],
  ] as const) {
    test(`HTTP ${status} → failed with a readable reason, one request only`, async () => {
      const r = await run(loore, cfg(), {
        respond: json(status, { error: { code: 'x', echo: `Bearer ${LOORE_KEY}` } }),
      })
      expect(r.result.status).toBe('failed')
      expect(r.result.userError).toContain(reason)
      expect(r.result.errorMessage).toContain(`loore HTTP ${status}`)
      expect(JSON.stringify(r.result)).not.toContain(LOORE_KEY)
      expect(r.calls).toHaveLength(1)
    })
  }

  const words = 'call mom about the money'
  const splitKey = 'loore_live_FAKEFAKE fakefake0000'
  const escapedKey = 'loore_live_FAKE\\u0046AKEfakefake0000'
  for (const [name, status, body, logged] of [
    ['live bad key answer', 401, '{"status":"error","error":"unauthorized"}', 'loore HTTP 401: unauthorized'],
    [
      'error.code next to words',
      402,
      JSON.stringify({ error: { code: 'insufficient_funds', message: words } }),
      'loore HTTP 402: insufficient_funds',
    ],
    ['error_code', 403, JSON.stringify({ error_code: 'forbidden', note: words }), 'loore HTTP 403: forbidden'],
    ['reason', 429, JSON.stringify({ reason: 'rate_limited', note: words }), 'loore HTTP 429: rate_limited'],
    ['issues[].code', 422, JSON.stringify({ issues: [{ code: 'bad_audio' }] }), 'loore HTTP 422: bad_audio'],
    ['code of 40 characters', 400, JSON.stringify({ code: 'a'.repeat(40) }), `loore HTTP 400: ${'a'.repeat(40)}`],
    ['code of 41 characters', 400, JSON.stringify({ code: 'a'.repeat(41) }), 'loore HTTP 400'],
    ['words in error', 400, JSON.stringify({ error: words }), 'loore HTTP 400'],
    ['key in code', 400, JSON.stringify({ code: LOORE_KEY }), 'loore HTTP 400'],
    ['split key', 401, JSON.stringify({ error: splitKey, detail: splitKey }), 'loore HTTP 401'],
    ['escaped key', 401, `{"detail":"Bearer ${escapedKey}"}`, 'loore HTTP 401'],
    ['unknown field', 400, JSON.stringify({ message: 'secret_word' }), 'loore HTTP 400'],
    ['not JSON', 500, `${words} ${splitKey}`, 'loore HTTP 500'],
    ['unexpected 200', 200, JSON.stringify({ status: 'ok', result: { words } }), 'loore HTTP 200'],
  ] as const) {
    test(`log diagnostic has no body: ${name}`, async () => {
      const r = await run(loore, cfg(), { respond: () => new Response(body, { status }) })
      expect(r.result.status).toBe('failed')
      expect(r.result.errorMessage).toBe(logged)
    })
  }

  for (const [name, body] of [
    ['issues[].details', { status: 'error', issues: [{ details: 'no_speech' }] }],
    ['details string', { status: 'error', details: 'no_speech' }],
    ['issues[].code', { status: 'error', issues: [{ code: 'no_speech' }] }],
  ] as const) {
    test(`silence reported in ${name} → ok with empty text`, async () => {
      const r = await run(loore, cfg(), { respond: json(422, body) })
      expect(r.result).toEqual({ status: 'ok', transcript: '' })
    })
  }

  test('request timeout → failed, no retry', async () => {
    const r = await run(loore, cfg(), {
      timeoutMs: 20,
      respond: (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason))
        }),
    })
    expect(r.result.status).toBe('failed')
    expect(r.result.userError).toContain('did not answer')
    expect(r.calls).toHaveLength(1)
  })

  test('thrown transport error → key redacted, exact and by pattern', async () => {
    const other = 'loore_live_SOMEOTHERfake1111'
    const r = await run(loore, cfg(), {
      respond: () => {
        throw new Error(`proxy saw Bearer ${LOORE_KEY} and ${other}`)
      },
    })
    expect(r.result.status).toBe('failed')
    expect(r.result.errorMessage).toContain('[REDACTED]')
    expect(r.result.errorMessage).not.toContain(LOORE_KEY)
    expect(r.result.errorMessage).not.toContain(other)
  })

  const localReason = 'Could not download or read the voice file. Send the voice message again'
  const fileUrl = 'https://api.telegram.org/file/bot123456789:AAH-fake_bot_token/voice/file_1.oga'

  for (const [name, broken] of [
    ['download', 'downloadFile'],
    ['read', 'readFile'],
  ] as const) {
    test(`${name} error → fixed reason for the agent, key redacted in the log`, async () => {
      const boom = async (): Promise<never> => {
        throw new Error(`disk full near ${LOORE_KEY} while fetching ${fileUrl}`)
      }
      const result = await media.maybeTranscribeVoice(
        {
          fileId: 'v',
          downloadFile: async () => ({ path: '/tmp/inbox/voice.oga' }),
          [broken]: boom,
        },
        cfg(),
        loore,
      )
      expect(result.status).toBe('failed')
      expect(result.userError).toBe(localReason)
      expect(result.errorMessage).toContain('disk full')
      expect(result.errorMessage).not.toContain(LOORE_KEY)
    })
  }
})

describe('Groq stays as before', () => {
  let stateDir: string
  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'voice-cfg-'))
  })
  afterEach(() => {
    rmSync(stateDir, { recursive: true, force: true })
  })

  const load = (): AppConfig =>
    loadConfig({
      TELEGRAM_BOT_TOKEN: '123456789:AAH-fake_test_token_with_at_least_thirty_chars',
      TELEGRAM_STATE_DIR: stateDir,
      TELEGRAM_ALLOWED_USER_IDS: '42',
    })

  test('Groq failures and oversized files get no transcription_error', async () => {
    const env = { GROQ_API_KEY: GROQ_KEY }
    const big = await run(env, cfg(), { size: 25 * MB + 1 })
    expect(big.result).toEqual({
      status: 'skipped',
      errorMessage: `file too large for whisper (${25 * MB + 1} > ${25 * MB} bytes)`,
    })
    const down = await run(env, cfg(), {
      respond: () => {
        throw new Error('socket closed')
      },
    })
    expect(down.result).toEqual({ status: 'failed', errorMessage: 'socket closed' })
  })

  test('default provider is auto; loore is a valid explicit value', () => {
    expect(load().voice.provider).toBe('auto')
    writeFileSync(join(stateDir, 'config.json'), JSON.stringify({ voice: { provider: 'loore' } }))
    expect(load().voice.provider).toBe('loore')
  })

  for (const [name, fileConfig, env] of [
    ['no voice block, Groq key only', {}, { GROQ_API_KEY: GROQ_KEY }],
    [
      'explicit groq block, both keys',
      { voice: { provider: 'groq', language: 'ru', model: 'whisper-large-v3-turbo' } },
      { GROQ_API_KEY: GROQ_KEY, LOORE_API_KEY: LOORE_KEY },
    ],
  ] as const) {
    test(`existing config: ${name} → the same Groq request`, async () => {
      writeFileSync(join(stateDir, 'config.json'), JSON.stringify(fileConfig))
      const r = await run(env, load())
      expect(r.result).toEqual({ status: 'ok', transcript: 'groq text' })
      expect(r.calls[0]?.url).toBe(GROQ_URL)
      expect(r.calls[0]?.init.headers).toEqual({ Authorization: `Bearer ${GROQ_KEY}` })
      const form = formOf(r.calls[0])
      expect([...form.keys()]).toEqual(['file', 'model', 'language', 'response_format'])
      expect(form.get('model')).toBe('whisper-large-v3-turbo')
      expect(form.get('language')).toBe('ru')
      expect(form.get('response_format')).toBe('text')
    })
  }
})

describe('Loore key on the way to the agent and the log', () => {
  const originalFetch = globalThis.fetch
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'voice-desc-'))
    writeFileSync(join(dir, 'voice.oga'), new Uint8Array([1]))
  })
  afterEach(() => {
    globalThis.fetch = originalFetch
    rmSync(dir, { recursive: true, force: true })
  })

  test('the descriptor carries the reason, neither it nor the log carries the key', async () => {
    globalThis.fetch = (async () =>
      new Response(`no coins for Bearer ${LOORE_KEY}`, { status: 402 })) as unknown as typeof fetch
    const stream = new PassThrough()
    let logged = ''
    stream.on('data', (chunk: Buffer) => (logged += chunk.toString()))

    const [md] = await buildVoiceDescriptor(
      { file_id: 'f1', file_unique_id: 'u1', duration: 3 },
      {
        config: cfg(),
        env: { LOORE_API_KEY: LOORE_KEY },
        downloadFile: async () => ({ path: join(dir, 'voice.oga') }),
        log: createLogger('t', { stream }),
      },
    )
    if (!md) throw new Error('no descriptor')
    const tag = media.renderMediaDescriptor(md)
    expect(tag).toContain('transcription_status="failed"')
    expect(tag).toContain('transcription_error="Not enough coins')
    expect(tag).not.toContain(LOORE_KEY)
    expect(logged).toContain('loore HTTP 402')
    expect(logged).not.toContain(LOORE_KEY)
  })

  test('the logger masks Loore keys even without being told about them', () => {
    const stream = new PassThrough()
    let logged = ''
    stream.on('data', (chunk: Buffer) => (logged += chunk.toString()))
    createLogger('t', { stream }).error(`boom ${LOORE_KEY}`, { other: MGMT_KEY })
    expect(logged).toContain('boom')
    expect(logged).not.toContain(LOORE_KEY)
    expect(logged).not.toContain(MGMT_KEY)
  })

  test('env schema keeps LOORE_API_KEY', () => {
    const env = RuntimeEnvSchema.parse({ TELEGRAM_BOT_TOKEN: 'x', LOORE_API_KEY: LOORE_KEY })
    expect((env as Record<string, unknown>).LOORE_API_KEY).toBe(LOORE_KEY)
  })

  test('voice env and secret list include both keys', () => {
    const env = { TELEGRAM_BOT_TOKEN: 'x', LOORE_API_KEY: LOORE_KEY, GROQ_API_KEY: GROQ_KEY }
    expect(media.pickVoiceEnv(env)).toEqual({ LOORE_API_KEY: LOORE_KEY, GROQ_API_KEY: GROQ_KEY })
    expect(media.voiceSecrets(env).sort()).toEqual([GROQ_KEY, LOORE_KEY].sort())
    expect(media.pickVoiceEnv({})).toEqual({})
    expect(media.voiceSecrets({})).toEqual([])
  })

  // server.ts boots a live bot on import, so its wiring is pinned by source.
  test('server.ts wires the key into env parsing, redaction lists and handlers', () => {
    const source = readFileSync(join(import.meta.dir, '../../src/server.ts'), 'utf8')
    expect(source).toContain('LOORE_API_KEY: process.env.LOORE_API_KEY')
    expect(source).toMatch(
      /for \(const secret of voiceSecrets\(env\)\) \{\s*logSecrets\.push\(secret\)\s*crashSecrets\.push\(secret\)/,
    )
    expect(source).toContain('env: pickVoiceEnv(env),')
  })
})
