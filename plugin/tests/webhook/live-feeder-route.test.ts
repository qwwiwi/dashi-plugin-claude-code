// Events of the live-message feeders on /hooks/agent (review 4bfc, B4). A
// feeder installed for the live message marks its payload with
// `hook_source: "live"`. Such an event goes to the live message only: with the
// classic status bubble and the classic progress card both switched on, neither
// of them (nor the memory writer) ever sees it.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { getStatePaths, loadConfig, type AppConfig, type StatePaths } from '../../src/config.js'
import type { ActivityStatusEvent } from '../../src/hooks/claude-events.js'
import { createLogger } from '../../src/log.js'
import { ensureStateDirs } from '../../src/state/store.js'
import { startWebhookServer, type WebhookServerHandle } from '../../src/webhook/server.js'

const FAKE_TOKEN = '123456789:AAH-fake_test_token_with_at_least_thirty_chars'
const WEBHOOK_TOKEN = 'wh_test_token_32_chars__________'
const OWNER = 164795011
const FIXTURE_COMMAND = 'cat /srv/fixture/private-notes.txt'

const silentLog = createLogger('test', {
  stream: { write: () => true } as unknown as NodeJS.WritableStream,
})

let stateDir: string
let paths: StatePaths
let config: AppConfig
let handle: WebhookServerHandle | null = null
let classicStatus: ActivityStatusEvent[]
let classicProgress: ActivityStatusEvent[]
let memory: unknown[]
let live: ActivityStatusEvent[]

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'dashi-channel-live-feeder-'))
  const env = {
    TELEGRAM_BOT_TOKEN: FAKE_TOKEN,
    TELEGRAM_ALLOWED_USER_IDS: String(OWNER),
    TELEGRAM_STATE_DIR: stateDir,
  }
  const base = loadConfig(env)
  // Both classic modes on, plus memory: the widest set of other consumers.
  config = {
    ...base,
    webhook: { enabled: true, host: '127.0.0.1', port: 0 },
    status: { ...base.status, enabled: true },
    progress: { ...base.progress, enabled: true },
    memory: { ...base.memory, enabled: true },
  }
  paths = getStatePaths(config, env)
  ensureStateDirs(paths)
  process.env.TELEGRAM_WEBHOOK_TOKEN = WEBHOOK_TOKEN
  classicStatus = []
  classicProgress = []
  memory = []
  live = []
})

afterEach(async () => {
  if (handle) await handle.close()
  handle = null
  delete process.env.TELEGRAM_WEBHOOK_TOKEN
  rmSync(stateDir, { recursive: true, force: true })
})

async function start(withLive = true): Promise<WebhookServerHandle> {
  const h = await startWebhookServer(config, {
    mcpServer: { notification: async () => {} } as never,
    config,
    statePaths: paths,
    log: silentLog,
    statusManager: {
      recordActivityByChatId: async (_chatId: string, event: ActivityStatusEvent) => {
        classicStatus.push(event)
      },
    } as never,
    progressReporter: {
      recordEvent: async (_chatId: string, event: ActivityStatusEvent) => {
        classicProgress.push(event)
      },
    } as never,
    memoryWriter: {
      onHook: async (payload: unknown) => {
        memory.push(payload)
      },
    } as never,
    ...(withLive
      ? {
          liveHooks: {
            handleDisplayText: () => {},
            handleCompact: () => {},
            handleEvent: (_chatId: string, event: ActivityStatusEvent) => {
              live.push(event)
            },
          },
        }
      : {}),
  })
  if (!h) throw new Error('expected handle')
  handle = h
  return h
}

function post(h: WebhookServerHandle, body: Record<string, unknown>): Promise<Response> {
  return fetch(`http://${h.host}:${h.port}/hooks/agent`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${WEBHOOK_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

const BASH_START = {
  chatId: OWNER,
  session_id: 's1',
  transcript_path: '/tmp/t.jsonl',
  cwd: '/tmp',
  prompt_id: 'turn-1',
  hook_event_name: 'PreToolUse',
  tool_name: 'Bash',
  tool_use_id: 'toolu_1',
  tool_input: { command: FIXTURE_COMMAND, description: 'Прочитать заметки' },
}

describe('a live feeder event with the classic status and progress both on', () => {
  test('reaches the live message only: no status bubble, no progress card, no memory', async () => {
    const h = await start()
    const resp = await post(h, { ...BASH_START, hook_source: 'live' })
    expect(resp.status).toBe(200)

    expect(live).toHaveLength(1)
    expect(live[0]).toMatchObject({ kind: 'tool_start', toolName: 'Bash', toolUseId: 'toolu_1', turnId: 'turn-1' })
    expect(classicStatus).toEqual([])
    expect(classicProgress).toEqual([])
    expect(memory).toEqual([])
    // The fixture command never reached a classic renderer.
    expect(JSON.stringify([classicStatus, classicProgress, memory])).not.toContain(FIXTURE_COMMAND)
  })

  test('the end of the step and a helper step take the same route', async () => {
    const h = await start()
    await post(h, { ...BASH_START, hook_source: 'live', hook_event_name: 'PostToolUse' })
    await post(h, { ...BASH_START, hook_source: 'live', agent_id: 'agent_1', tool_use_id: 'toolu_2' })
    expect(live.map((e) => e.kind)).toEqual(['tool_end', 'tool_start'])
    expect(live[1]).toMatchObject({ subagent: true })
    expect(classicStatus).toEqual([])
    expect(classicProgress).toEqual([])
  })

  test('is accepted and dropped when the plugin runs without the live message', async () => {
    const h = await start(false)
    const resp = await post(h, { ...BASH_START, hook_source: 'live' })
    expect(resp.status).toBe(200)
    expect(classicStatus).toEqual([])
    expect(classicProgress).toEqual([])
    expect(memory).toEqual([])
  })

  test('a failure in the live message never reaches the hook', async () => {
    const h = await startWebhookServer(config, {
      mcpServer: { notification: async () => {} } as never,
      config,
      statePaths: paths,
      log: silentLog,
      liveHooks: {
        handleDisplayText: () => {},
        handleCompact: () => {},
        handleEvent: () => {
          throw new Error('boom')
        },
      },
    })
    if (!h) throw new Error('expected handle')
    handle = h
    const resp = await post(h, { ...BASH_START, hook_source: 'live' })
    expect(resp.status).toBe(200)
  })

  test('the same event from an ordinary feeder still takes the classic route (base behaviour)', async () => {
    const h = await start()
    const resp = await post(h, BASH_START)
    expect(resp.status).toBe(200)
    expect(classicStatus).toHaveLength(1)
    expect(classicProgress).toHaveLength(1)
    expect(memory).toHaveLength(1)
    // The route itself hands nothing to the live message here: the progress
    // reporter decides (it forwards when the live message is on for the chat).
    expect(live).toEqual([])
  })
})
