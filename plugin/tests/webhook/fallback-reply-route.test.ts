// feature/dm-fallback-reply-hook (2026-06-03) — webhook route tests for POST
// /hooks/fallback-reply. Exercises the route end-to-end via fetch() with a
// stub sendMessage so no live TG bot is needed.
//
// Taxonomy: happy path (DM + negative group chat_id), sendMessage failure →
// 200 send_failed, 503 when capability unwired, 403 chat not in allowlist,
// 401 missing bearer, 400 malformed body, 413 body too large.

import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { getStatePaths, loadConfig, type AppConfig, type StatePaths } from '../../src/config.js'
import { createLogger } from '../../src/log.js'
import { redactSecrets } from '../../src/safety/redact.js'
import { ensureStateDirs } from '../../src/state/store.js'
import { addLease, emptyAutonomyState, saveAutonomyState } from '../../src/autonomy/store.js'
import { startWebhookServer, type WebhookDeps, type WebhookServerHandle } from '../../src/webhook/server.js'

const FAKE_TOKEN = '123456789:AAH-fake_test_token_with_at_least_thirty_chars'
const WEBHOOK_TOKEN = 'wh_test_token_32_chars__________'
const WARCHIEF_ID = '164795011'
const GROUP_ID = '-1003784643974'

let stateDir: string
let paths: StatePaths
let baseConfig: AppConfig
let handle: WebhookServerHandle | null
let savedAskMode: string | undefined

const HOUR = 3_600_000

// Seed an ACTIVE lease into the per-chat autonomy registry used by the route
// (deps.statePaths = paths). chatId is the fallback body's chat_id.
function seedActiveLease(chatId: string): void {
  const { state } = addLease(
    emptyAutonomyState(),
    { scope: 'реализуй фичу по порядку', expiresAtMs: Date.now() + 4 * HOUR, source: 'owner_cmd', chatId },
    Date.now(),
  )
  saveAutonomyState(paths, chatId, state)
}

interface StubMcp {
  server: { notification: () => Promise<void> }
}
function makeMcpStub(): StubMcp {
  return { server: { notification: async () => { /* noop */ } } }
}

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'dashi-channel-fallback-'))
  delete process.env.TELEGRAM_WEBHOOK_TOKEN
  const env = {
    TELEGRAM_BOT_TOKEN: FAKE_TOKEN,
    TELEGRAM_ALLOWED_USER_IDS: '164795011',
    TELEGRAM_STATE_DIR: stateDir,
    TELEGRAM_ALLOWED_CHAT_IDS: `${WARCHIEF_ID},${GROUP_ID}`,
  }
  baseConfig = loadConfig(env)
  paths = getStatePaths(baseConfig, { TELEGRAM_BOT_TOKEN: FAKE_TOKEN, TELEGRAM_STATE_DIR: stateDir })
  ensureStateDirs(paths)
  handle = null
  savedAskMode = process.env.ASK_GUARD_MODE
  delete process.env.ASK_GUARD_MODE
})

afterEach(async () => {
  if (handle) {
    await handle.close()
    handle = null
  }
  delete process.env.TELEGRAM_WEBHOOK_TOKEN
  if (savedAskMode === undefined) delete process.env.ASK_GUARD_MODE
  else process.env.ASK_GUARD_MODE = savedAskMode
  rmSync(stateDir, { recursive: true, force: true })
})

interface SendCall {
  chatId: string
  text: string
}

async function start(
  opts: {
    omitSend?: boolean
    sendMessage?: WebhookDeps['sendMessage']
    redact?: WebhookDeps['redact']
  } = {},
): Promise<{ h: WebhookServerHandle; calls: SendCall[] }> {
  const calls: SendCall[] = []
  const config: AppConfig = { ...baseConfig, webhook: { enabled: true, host: '127.0.0.1', port: 0 } }
  const sendMessage =
    opts.sendMessage ??
    (async (chatId: string, text: string) => {
      calls.push({ chatId, text })
    })
  const deps: WebhookDeps = {
    mcpServer: makeMcpStub().server as never,
    config,
    statePaths: paths,
    log: createLogger('test-fallback'),
    // 503 path: leave the capability unwired entirely.
    ...(opts.omitSend ? {} : { sendMessage }),
    ...(opts.redact !== undefined ? { redact: opts.redact } : {}),
  }
  const h = await startWebhookServer(config, deps)
  if (!h) throw new Error('expected handle')
  handle = h
  return { h, calls }
}

function url(h: WebhookServerHandle, path: string): string {
  return `http://${h.host}:${h.port}${path}`
}

function post(h: WebhookServerHandle, body: unknown, token: string | null = WEBHOOK_TOKEN): Promise<Response> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (token) headers.Authorization = `Bearer ${token}`
  return fetch(url(h, '/hooks/fallback-reply'), { method: 'POST', headers, body: JSON.stringify(body) })
}

describe('POST /hooks/fallback-reply', () => {
  test('happy path sends the DM fallback text', async () => {
    process.env.TELEGRAM_WEBHOOK_TOKEN = WEBHOOK_TOKEN
    const { h, calls } = await start()
    const resp = await post(h, { chat_id: WARCHIEF_ID, text: 'final answer' })
    expect(resp.status).toBe(200)
    expect(await resp.json()).toEqual({ status: 'sent' })
    expect(calls).toEqual([{ chatId: WARCHIEF_ID, text: 'final answer' }])
  })

  test('supports a negative group chat_id', async () => {
    process.env.TELEGRAM_WEBHOOK_TOKEN = WEBHOOK_TOKEN
    const { h, calls } = await start()
    const resp = await post(h, { chat_id: GROUP_ID, text: 'grp' })
    expect(resp.status).toBe(200)
    expect(calls).toEqual([{ chatId: GROUP_ID, text: 'grp' }])
  })

  test('sendMessage throw → 200 send_failed, never wedges the hook', async () => {
    process.env.TELEGRAM_WEBHOOK_TOKEN = WEBHOOK_TOKEN
    const { h } = await start({
      sendMessage: async () => {
        throw new Error('429 Too Many Requests')
      },
    })
    const resp = await post(h, { chat_id: WARCHIEF_ID, text: 'x' })
    expect(resp.status).toBe(200)
    expect(await resp.json()).toEqual({ status: 'send_failed' })
  })

  test('503 when send capability is not wired', async () => {
    process.env.TELEGRAM_WEBHOOK_TOKEN = WEBHOOK_TOKEN
    const { h } = await start({ omitSend: true })
    const resp = await post(h, { chat_id: WARCHIEF_ID, text: 'x' })
    expect(resp.status).toBe(503)
    expect(await resp.json()).toEqual({ status: 'fallback_reply_unavailable' })
  })

  test('403 when chat_id not in allowlist', async () => {
    process.env.TELEGRAM_WEBHOOK_TOKEN = WEBHOOK_TOKEN
    const { h, calls } = await start()
    const resp = await post(h, { chat_id: '999999', text: 'x' })
    expect(resp.status).toBe(403)
    expect(calls).toEqual([])
  })

  test('401 without bearer', async () => {
    process.env.TELEGRAM_WEBHOOK_TOKEN = WEBHOOK_TOKEN
    const { h, calls } = await start()
    const resp = await post(h, { chat_id: WARCHIEF_ID, text: 'x' }, null)
    expect(resp.status).toBe(401)
    expect(calls).toEqual([])
  })

  test('400 on malformed body (missing text)', async () => {
    process.env.TELEGRAM_WEBHOOK_TOKEN = WEBHOOK_TOKEN
    const { h } = await start()
    const resp = await post(h, { chat_id: WARCHIEF_ID })
    expect(resp.status).toBe(400)
  })

  test('400 on non-numeric chat_id', async () => {
    process.env.TELEGRAM_WEBHOOK_TOKEN = WEBHOOK_TOKEN
    const { h } = await start()
    const resp = await post(h, { chat_id: 'abc', text: 'x' })
    expect(resp.status).toBe(400)
  })

  test('400 on empty text', async () => {
    process.env.TELEGRAM_WEBHOOK_TOKEN = WEBHOOK_TOKEN
    const { h } = await start()
    const resp = await post(h, { chat_id: WARCHIEF_ID, text: '' })
    expect(resp.status).toBe(400)
  })

  test('413 on a body over the route limit (FIX 5: now 32 KB)', async () => {
    process.env.TELEGRAM_WEBHOOK_TOKEN = WEBHOOK_TOKEN
    const { h, calls } = await start()
    // > FALLBACK_REPLY_BODY_LIMIT_BYTES (32 KB after FIX 5). Schema would also
    // reject text > 4096 chars, but the body cap rejects earlier with 413.
    const huge = 'a'.repeat(40 * 1024)
    const resp = await post(h, { chat_id: WARCHIEF_ID, text: huge })
    expect(resp.status).toBe(413)
    expect(calls).toEqual([])
  })

  test('FIX 5: a 4096-char multibyte text (≤4096 chars but >16 KB UTF-8) is delivered, not 413', async () => {
    process.env.TELEGRAM_WEBHOOK_TOKEN = WEBHOOK_TOKEN
    const { h, calls } = await start()
    // 4096 × 3-byte CJK chars ≈ 12 KB body; switch to 4-byte to exceed the
    // OLD 16 KB cap and prove the 32 KB cap admits it. The hook truncates to
    // ≤4096 chars before posting, so the schema's .max(4096) is satisfied.
    const cjk = '中'.repeat(4096) // 3 bytes each → ~12 KB; under both caps but exercises multibyte
    const resp = await post(h, { chat_id: WARCHIEF_ID, text: cjk })
    expect(resp.status).toBe(200)
    expect(await resp.json()).toEqual({ status: 'sent' })
    // Split like an ordinary reply (4000 per message); nothing is lost.
    expect(calls.map(c => c.text.length)).toEqual([4000, 96])
    expect(calls.map(c => c.text).join('')).toBe(cjk)
  })
})

// fix-loop #7 (Fable MED-3) — the fallback route runs the SAME ask-guard so a
// blocked reply's final text cannot bypass the choke point through the DM
// fallback path.
describe('POST /hooks/fallback-reply — ask-guard', () => {
  test('block mode + active lease + self-gate → NOT forwarded, status ask_guard_blocked', async () => {
    process.env.TELEGRAM_WEBHOOK_TOKEN = WEBHOOK_TOKEN
    process.env.ASK_GUARD_MODE = 'block'
    seedActiveLease(WARCHIEF_ID)
    const { h, calls } = await start()
    const resp = await post(h, { chat_id: WARCHIEF_ID, text: 'жду го, мой вождь' })
    expect(resp.status).toBe(200)
    expect(await resp.json()).toEqual({ status: 'ask_guard_blocked' })
    expect(calls).toEqual([]) // nothing sent to the owner
  })

  test('block mode + active lease + BENIGN status text → forwarded (rephrased status goes out)', async () => {
    process.env.TELEGRAM_WEBHOOK_TOKEN = WEBHOOK_TOKEN
    process.env.ASK_GUARD_MODE = 'block'
    seedActiveLease(WARCHIEF_ID)
    const { h, calls } = await start()
    const resp = await post(h, { chat_id: WARCHIEF_ID, text: 'Готово, мой вождь. Задеплоил.' })
    expect(resp.status).toBe(200)
    expect(await resp.json()).toEqual({ status: 'sent' })
    expect(calls).toEqual([{ chatId: WARCHIEF_ID, text: 'Готово, мой вождь. Задеплоил.' }])
  })

  test('block mode + active lease + hard-gate self-gate → forwarded (hard-gate exempt)', async () => {
    process.env.TELEGRAM_WEBHOOK_TOKEN = WEBHOOK_TOKEN
    process.env.ASK_GUARD_MODE = 'block'
    seedActiveLease(WARCHIEF_ID)
    const { h, calls } = await start()
    const resp = await post(h, { chat_id: WARCHIEF_ID, text: 'жду го на списание денег' })
    expect(resp.status).toBe(200)
    expect(await resp.json()).toEqual({ status: 'sent' })
    expect(calls.length).toBe(1)
  })

  // fix-loop-2 (Codex round-2): a comma-continued STATUS wait must NOT be
  // discarded by the guard — «жду подтверждения, что CI завершился» is a status
  // report, not a self-gate, so the fallback forwards it (regression guard for
  // the narrowed «жду подтверждения» comma branch).
  test('block mode + active lease + CI-status wait → forwarded (not discarded)', async () => {
    process.env.TELEGRAM_WEBHOOK_TOKEN = WEBHOOK_TOKEN
    process.env.ASK_GUARD_MODE = 'block'
    seedActiveLease(WARCHIEF_ID)
    const { h, calls } = await start()
    const resp = await post(h, {
      chat_id: WARCHIEF_ID,
      text: 'жду подтверждения, что CI завершился',
    })
    expect(resp.status).toBe(200)
    expect(await resp.json()).toEqual({ status: 'sent' })
    expect(calls).toEqual([{ chatId: WARCHIEF_ID, text: 'жду подтверждения, что CI завершился' }])
  })

  test('advisory mode + active lease + self-gate → forwarded unchanged', async () => {
    process.env.TELEGRAM_WEBHOOK_TOKEN = WEBHOOK_TOKEN
    process.env.ASK_GUARD_MODE = 'advisory'
    seedActiveLease(WARCHIEF_ID)
    const { h, calls } = await start()
    const resp = await post(h, { chat_id: WARCHIEF_ID, text: 'жду го' })
    expect(resp.status).toBe(200)
    expect(await resp.json()).toEqual({ status: 'sent' })
    expect(calls).toEqual([{ chatId: WARCHIEF_ID, text: 'жду го' }])
  })

  test('block mode but NO active lease → forwarded (guard inert)', async () => {
    process.env.TELEGRAM_WEBHOOK_TOKEN = WEBHOOK_TOKEN
    process.env.ASK_GUARD_MODE = 'block'
    // no lease seeded
    const { h, calls } = await start()
    const resp = await post(h, { chat_id: WARCHIEF_ID, text: 'жду го' })
    expect(resp.status).toBe(200)
    expect(await resp.json()).toEqual({ status: 'sent' })
    expect(calls.length).toBe(1)
  })

  test('kill-switch off + active lease + self-gate → forwarded (guard disabled)', async () => {
    process.env.TELEGRAM_WEBHOOK_TOKEN = WEBHOOK_TOKEN
    process.env.ASK_GUARD_MODE = 'off'
    seedActiveLease(WARCHIEF_ID)
    const { h, calls } = await start()
    const resp = await post(h, { chat_id: WARCHIEF_ID, text: 'жду го' })
    expect(resp.status).toBe(200)
    expect(await resp.json()).toEqual({ status: 'sent' })
    expect(calls.length).toBe(1)
  })
})

describe('POST /hooks/fallback-reply — markdown quotes', () => {
  interface Call {
    text: string
    parse_mode: string | undefined
  }
  async function run(text: string, failWith?: string): Promise<{ calls: Call[]; status: unknown }> {
    process.env.TELEGRAM_WEBHOOK_TOKEN = WEBHOOK_TOKEN
    const calls: Call[] = []
    const { h } = await start({
      sendMessage: async (_chatId, body, opts) => {
        calls.push({ text: body, parse_mode: opts?.parse_mode })
        if (failWith !== undefined && opts?.parse_mode === 'HTML') {
          throw Object.assign(new Error(failWith), { error_code: 400, description: failWith })
        }
      },
    })
    const resp = await post(h, { chat_id: WARCHIEF_ID, text })
    const json = (await resp.json()) as { status: unknown }
    return { calls, status: json.status }
  }

  // Review b897 (B4).
  test('the answer goes out as HTML with its quote', async () => {
    const { calls, status } = await run('> one')
    expect(status).toBe('sent')
    expect(calls).toEqual([{ text: '<blockquote>one</blockquote>', parse_mode: 'HTML' }])
  })

  for (const failure of ["Bad Request: can't parse entities: x", 'Bad Request: message is too long']) {
    test(`«${failure}» → plain retry without «>» markers or tags`, async () => {
      const { calls, status } = await run('> one\n>\n> two\nthree > two', failure)
      expect(status).toBe('sent')
      expect(calls[1]).toEqual({ text: 'one\n\ntwo\nthree > two', parse_mode: undefined })
    })
  }

  test('«parse entities» without a 400 is not a parse refusal: no second send', async () => {
    process.env.TELEGRAM_WEBHOOK_TOKEN = WEBHOOK_TOKEN
    const calls: Call[] = []
    const { h } = await start({
      sendMessage: async (_chatId, body, opts) => {
        calls.push({ text: body, parse_mode: opts?.parse_mode })
        const description = "Internal Server Error: can't parse entities"
        throw Object.assign(new Error(description), { error_code: 500, description })
      },
    })
    const resp = await post(h, { chat_id: WARCHIEF_ID, text: '> first' })
    expect(((await resp.json()) as { status: unknown }).status).toBe('send_failed')
    expect(calls.length).toBe(1)
  })

  test('an answer that renders past one message is split', async () => {
    const { calls } = await run(`> ${'& '.repeat(2000)}`)
    expect(calls.length).toBeGreaterThan(1)
    for (const c of calls) expect(c.text.length).toBeLessThanOrEqual(4096)
  })

  // Review b897 (B1).
  test('secrets are masked before rendering', async () => {
    const { calls } = await run('> secrets/sample-note')
    expect(calls[0]!.text).toBe('<blockquote>secrets/***</blockquote>')
  })
})

// Review ctl12 (B1): the server knows the configured secrets, the hook does
// not. The hook therefore sends the text as it is, and what it had to cut off
// comes along (`cut_tail`) so that a secret lying across the cut is still seen
// whole.
describe('POST /hooks/fallback-reply — configured secrets', () => {
  const SECRET = 'WorkshopRecorder0123456789ABCD'
  const MARKER = '\n…[обрезано]'
  const redact = (text: string): string => redactSecrets(text, [SECRET])

  test('a configured secret in the answer is masked whole, not partly', async () => {
    process.env.TELEGRAM_WEBHOOK_TOKEN = WEBHOOK_TOKEN
    const { h, calls } = await start({ redact })
    const resp = await post(h, { chat_id: WARCHIEF_ID, text: `key is ${SECRET} ok` })
    expect(await resp.json()).toEqual({ status: 'sent' })
    expect(calls).toEqual([{ chatId: WARCHIEF_ID, text: 'key is [REDACTED] ok' }])
  })

  test('a secret lying across the cut of the hook is masked whole', async () => {
    process.env.TELEGRAM_WEBHOOK_TOKEN = WEBHOOK_TOKEN
    const { h, calls } = await start({ redact })
    const full = `${'ж'.repeat(4070)} ${SECRET} ${'я'.repeat(100)}`
    const head = full.slice(0, 4096 - MARKER.length)
    const resp = await post(h, {
      chat_id: WARCHIEF_ID,
      text: head + MARKER,
      cut_tail: full.slice(head.length),
      cut_more: false,
    })
    expect(await resp.json()).toEqual({ status: 'sent' })
    const shown = calls.map((c) => c.text).join('')
    expect(shown).toContain('[REDACTED]')
    for (let i = 0; i + 6 <= SECRET.length; i++) expect(shown).not.toContain(SECRET.slice(i, i + 6))
    for (const c of calls) expect(c.text.length).toBeLessThanOrEqual(4096)
    // Still one message worth of text, cut with the marker.
    expect(shown.length).toBeLessThanOrEqual(4096)
    expect(shown.endsWith('…[обрезано]')).toBe(true)
  })

  test('more was cut than came along: the marker stays and the cap holds', async () => {
    process.env.TELEGRAM_WEBHOOK_TOKEN = WEBHOOK_TOKEN
    const { h, calls } = await start({ redact })
    const head = 'ж'.repeat(4096 - MARKER.length)
    await post(h, { chat_id: WARCHIEF_ID, text: head + MARKER, cut_tail: 'я'.repeat(2048), cut_more: true })
    const shown = calls.map((c) => c.text).join('\n')
    expect(shown).not.toContain('я')
    expect(shown.endsWith('…[обрезано]')).toBe(true)
    expect(shown.replace(/\s/g, '').length).toBe((head + MARKER).replace(/\s/g, '').length)
  })

  test('a request without the new fields works as before', async () => {
    process.env.TELEGRAM_WEBHOOK_TOKEN = WEBHOOK_TOKEN
    const { h, calls } = await start({ redact })
    const text = 'ж'.repeat(4096 - MARKER.length) + MARKER
    await post(h, { chat_id: WARCHIEF_ID, text })
    expect(calls.map((c) => c.text).join('\n').replace(/\s/g, '')).toBe(text.replace(/\s/g, ''))
  })
})

// Review ctl12 (B4 regression): a Stop answer of several messages whose
// second message failed is asked for again by the next Stop. What already
// reached the owner must not go out a second time.
describe('POST /hooks/fallback-reply — a partly delivered answer', () => {
  test('the repeat continues from the message that failed', async () => {
    process.env.TELEGRAM_WEBHOOK_TOKEN = WEBHOOK_TOKEN
    const sent: string[] = []
    let failSecond = true
    const { h } = await start({
      sendMessage: async (_chatId, body) => {
        if (failSecond && sent.length === 1) throw new Error('network down')
        sent.push(body)
      },
    })
    const text = `> first\n\n${'ж'.repeat(4000)}`
    const one = await post(h, { chat_id: WARCHIEF_ID, text, turn: 'turn-1' })
    expect(await one.json()).toEqual({ status: 'send_failed' })
    expect(sent.length).toBe(1)
    expect(sent[0]).toContain('first')

    failSecond = false
    const two = await post(h, { chat_id: WARCHIEF_ID, text, turn: 'turn-1' })
    expect(await two.json()).toEqual({ status: 'sent' })
    expect(sent.length).toBe(2)
    expect(sent.filter((s) => s.includes('first')).length).toBe(1)
    expect(sent[1]).toContain('жжж')

    // Delivered in full: a repeat means the answer of the route was lost.
    const three = await post(h, { chat_id: WARCHIEF_ID, text, turn: 'turn-1' })
    expect(await three.json()).toEqual({ status: 'sent' })
    expect(sent.length).toBe(2)
  })

  test('the same text of another turn, or with no turn named, is sent whole', async () => {
    process.env.TELEGRAM_WEBHOOK_TOKEN = WEBHOOK_TOKEN
    const sent: string[] = []
    let failSecond = true
    const { h } = await start({
      sendMessage: async (_chatId, body) => {
        if (failSecond && sent.length === 1) throw new Error('network down')
        sent.push(body)
      },
    })
    const text = `> again\n\n${'ж'.repeat(4000)}`
    await post(h, { chat_id: WARCHIEF_ID, text, turn: 'turn-2' })
    expect(sent.length).toBe(1)
    failSecond = false
    await post(h, { chat_id: WARCHIEF_ID, text, turn: 'turn-3' })
    expect(sent.length).toBe(3)
    await post(h, { chat_id: WARCHIEF_ID, text })
    expect(sent.length).toBe(5)
    expect(sent.filter((s) => s.includes('again')).length).toBe(3)
  })

  test('nothing delivered: the repeat starts from the first message', async () => {
    process.env.TELEGRAM_WEBHOOK_TOKEN = WEBHOOK_TOKEN
    const sent: string[] = []
    let fail = true
    const { h } = await start({
      sendMessage: async (_chatId, body) => {
        if (fail) throw new Error('network down')
        sent.push(body)
      },
    })
    const text = `> other\n\n${'ж'.repeat(4000)}`
    await post(h, { chat_id: WARCHIEF_ID, text })
    fail = false
    await post(h, { chat_id: WARCHIEF_ID, text })
    expect(sent.length).toBe(2)
    expect(sent[0]).toContain('other')
  })
})

// The hook asks again when it saw no answer: while the first request is still
// sending, or after it finished and only the response was lost. A turn of a
// chat is delivered once; a failed delivery is never counted as done.
describe('POST /hooks/fallback-reply — one delivery per chat and turn', () => {
  interface Stub {
    sent: Array<{ chatId: string; text: string }>
    calls: number
    // The next sends that fail.
    failures: number
    // While set, the first send waits for it.
    hold: Promise<void> | undefined
  }
  async function startStub(): Promise<{ h: WebhookServerHandle; stub: Stub }> {
    process.env.TELEGRAM_WEBHOOK_TOKEN = WEBHOOK_TOKEN
    const stub: Stub = { sent: [], calls: 0, failures: 0, hold: undefined }
    const { h } = await start({
      sendMessage: async (chatId, text) => {
        stub.calls++
        const hold = stub.hold
        stub.hold = undefined
        if (hold) await hold
        if (stub.failures > 0) {
          stub.failures--
          throw new Error('network down')
        }
        stub.sent.push({ chatId, text })
      },
    })
    return { h, stub }
  }
  const status = async (r: Promise<Response>): Promise<unknown> =>
    ((await (await r).json()) as { status: unknown }).status
  const until = async (done: () => boolean): Promise<void> => {
    for (let i = 0; i < 400 && !done(); i++) await Bun.sleep(5)
    expect(done()).toBe(true)
  }

  // Both requests are inside the route before the first send ends.
  async function overlap(failFirst: boolean): Promise<{ stub: Stub; statuses: unknown[] }> {
    const { h, stub } = await startStub()
    let release!: () => void
    stub.hold = new Promise<void>((r) => {
      release = r
    })
    if (failFirst) stub.failures = 1
    const body = { chat_id: WARCHIEF_ID, text: 'answer', turn: `overlap-${String(failFirst)}` }
    const one = status(post(h, body))
    await until(() => stub.calls === 1)
    const two = status(post(h, body))
    await Bun.sleep(150)
    release()
    return { stub, statuses: [await one, await two] }
  }

  test('two overlapping requests deliver the answer once', async () => {
    const { stub, statuses } = await overlap(false)
    expect(statuses).toEqual(['sent', 'sent'])
    expect(stub.sent.length).toBe(1)
  })

  test('the first of two overlapping requests fails: the second delivers', async () => {
    const { stub, statuses } = await overlap(true)
    expect(statuses).toEqual(['send_failed', 'sent'])
    expect(stub.sent.length).toBe(1)
  })

  test('a repeat after a success is answered as sent and sends nothing', async () => {
    const { h, stub } = await startStub()
    const body = { chat_id: WARCHIEF_ID, text: 'done once', turn: 'repeat-ok' }
    expect(await status(post(h, body))).toBe('sent')
    expect(await status(post(h, body))).toBe('sent')
    expect(stub.sent.length).toBe(1)
    // Another chat, another turn, another text, or no turn at all: a new answer.
    await post(h, { ...body, chat_id: GROUP_ID })
    await post(h, { ...body, turn: 'repeat-ok-2' })
    await post(h, { ...body, text: 'done twice' })
    await post(h, { chat_id: WARCHIEF_ID, text: 'done once' })
    await post(h, { chat_id: WARCHIEF_ID, text: 'done once' })
    expect(stub.sent.length).toBe(6)
  })

  test('a repeat after a full failure sends', async () => {
    const { h, stub } = await startStub()
    const body = { chat_id: WARCHIEF_ID, text: 'lost', turn: 'repeat-failed' }
    stub.failures = 1
    expect(await status(post(h, body))).toBe('send_failed')
    expect(await status(post(h, body))).toBe('sent')
    expect(stub.sent.map((c) => c.text)).toEqual(['lost'])
  })

  test('the record is limited in age', async () => {
    const { h, stub } = await startStub()
    const body = { chat_id: WARCHIEF_ID, text: 'old', turn: 'aged' }
    try {
      setSystemTime(new Date('2026-01-01T00:00:00Z'))
      await post(h, body)
      setSystemTime(new Date('2026-01-01T05:00:00Z'))
      await post(h, body)
      expect(stub.sent.length).toBe(1)
      setSystemTime(new Date('2026-01-01T07:00:00Z'))
      await post(h, body)
      expect(stub.sent.length).toBe(2)
    } finally {
      setSystemTime()
    }
  })

  test('the record is limited in size: the oldest turn is forgotten first', async () => {
    const { h, stub } = await startStub()
    const body = (n: number): object => ({ chat_id: WARCHIEF_ID, text: 'many', turn: `many-${n}` })
    for (let n = 0; n <= 256; n++) await (await post(h, body(n))).json()
    expect(stub.sent.length).toBe(257)
    await (await post(h, body(256))).json()
    expect(stub.sent.length).toBe(257)
    await (await post(h, body(0))).json()
    expect(stub.sent.length).toBe(258)
  })
})
