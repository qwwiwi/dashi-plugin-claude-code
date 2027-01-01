import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import * as childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'

import { AppConfigSchema, type AppConfig } from '../../src/config.js'
import { createLogger, type Logger } from '../../src/log.js'
import { buildVoiceDescriptor } from '../../src/telegram/media-descriptors.js'
import { maybeTranscribeVoice, type VoiceEnv } from '../../src/telegram/media.js'
import { runLocalVoice } from '../../src/telegram/voice-local.js'

const GROQ = { GROQ_API_KEY: 'test-groq-fixture' }
const LOORE = { LOORE_API_KEY: 'loore_live_fixtureonly' }
const audio = 'original audio fixture'
const voice = { file_id: 'voice', file_unique_id: 'unique', duration: 1 }

function config(voiceConfig: unknown = {}): AppConfig {
  return AppConfigSchema.parse({ bot_id: 1, allowed_user_ids: [1], voice: voiceConfig })
}

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'voice-local-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function script(source: string, ...args: string[]): string[] {
  const path = join(dir, 'command.mjs')
  writeFileSync(path, source)
  return [process.execPath, '--no-env-file', path, ...args]
}

function local(command: string[], timeout_ms = 2_000, voiceConfig?: unknown): AppConfig {
  const cfg = config(voiceConfig)
  return config({ ...cfg.voice, local: { command, timeout_ms } })
}

function logCapture(): { log: Logger; lines: () => string } {
  const stream = new PassThrough()
  let output = ''
  stream.on('data', (chunk: Buffer) => { output += chunk.toString() })
  return { log: createLogger('voice-test', { stream }), lines: () => output }
}

function harness(name = 'voice', downloadedSize?: number) {
  const path = join(dir, name + '.oga')
  writeFileSync(path, audio)
  let downloads = 0
  const uploads: { url: string; name: string; bytes: string }[] = []
  const { log, lines } = logCapture()
  const downloadFile = async () => {
    downloads++
    return { path, size: downloadedSize ?? Buffer.byteLength(audio) }
  }
  return {
    path,
    log,
    lines,
    downloadFile,
    downloads: () => downloads,
    uploads,
    run: (cfg: AppConfig, env: VoiceEnv = GROQ, size?: number, durationSec?: number) => maybeTranscribeVoice(
      {
        fileId: name,
        ...(size === undefined ? {} : { size }),
        ...(durationSec === undefined ? {} : { durationSec }),
        log,
        downloadFile,
        fetchImpl: (async (url: string | URL, init?: RequestInit) => {
          const file = (init?.body as FormData).get('file')
          if (!(file instanceof File)) throw new Error('Expected a multipart voice file')
          uploads.push({ url: String(url), name: file.name, bytes: await file.text() })
          return env.LOORE_API_KEY
            ? Response.json({ status: 'ok', result: { text: 'cloud transcript' } })
            : new Response('cloud transcript')
        }) as typeof fetch,
      },
      cfg,
      env,
    ),
  }
}

function stubCommand(hasPid = true) {
  const child = Object.assign(new EventEmitter(), {
    pid: hasPid ? 42_001 : undefined, stdout: new PassThrough(), stderr: new PassThrough(),
  })
  const spawn = spyOn(childProcess, 'spawn').mockReturnValue(child as unknown as childProcess.ChildProcess)
  const kill = spyOn(process, 'kill').mockReturnValue(true)
  return {
    child,
    kill,
    restore: () => { spawn.mockRestore(); kill.mockRestore() },
  }
}

describe('local voice command lifecycle', () => {
  test.each(['timeout', 'spawn_error', 'output_limit', 'io_error'] as const)(
    '%s settles and cleans up without child close', async (reason) => {
      const { child, kill, restore } = stubCommand(reason !== 'spawn_error')
      try {
        const result = runLocalVoice({ command: ['/example/program'], timeout_ms: 20 }, 'voice.oga')
        if (reason === 'spawn_error') child.emit('error', new Error('test spawn failure'))
        if (reason === 'output_limit') child.stdout.emit('data', Buffer.alloc(256 * 1024 + 1))
        if (reason === 'io_error') child.stdout.emit('error', new Error('test stream failure'))

        const beforeClose = await Promise.race([result, Bun.sleep(200).then(() => 'pending')])
        const destroyed = child.stdout.destroyed
        child.emit('close', 0)
        expect(beforeClose).toEqual({ reason })
        expect(await result).toEqual({ reason })
        expect(destroyed).toBe(true)
        expect(kill.mock.calls).toEqual(reason === 'spawn_error' ? [] : [[-42_001, 'SIGKILL']])
      } finally {
        restore()
      }
    },
  )

  test('normal exit never signals the former process group', async () => {
    const { child, kill, restore } = stubCommand()
    try {
      const result = runLocalVoice({ command: ['/example/program'], timeout_ms: 2_000 }, 'voice.oga')
      child.stdout.emit('data', Buffer.from('local transcript'))
      child.emit('exit', 0, null)
      child.emit('close', 0)
      expect(await result).toEqual({ transcript: 'local transcript' })
      expect(kill).not.toHaveBeenCalled()
    } finally {
      restore()
    }
  })
})

describe('voice.local config', () => {
  test('optional and defaults timeout to 60000 when configured', () => {
    expect(config().voice).not.toHaveProperty('local')
    expect(config({ local: { command: ['/example/program', '--flag'] } }).voice)
      .toHaveProperty('local', { command: ['/example/program', '--flag'], timeout_ms: 60_000 })
    expect(config({ local: { command: ['/example/program'], timeout_ms: 250 } }).voice)
      .toHaveProperty('local', { command: ['/example/program'], timeout_ms: 250 })
  })

  test.each([
    null,
    {},
    { command: [] },
    { command: 'program' },
    { command: [''] },
    { command: ['./program'] },
    { command: ['/example/program', 5] },
    { command: ['/example/program'], timeout_ms: 0 },
    { command: ['/example/program'], timeout_ms: -1 },
    { command: ['/example/program'], timeout_ms: 1.5 },
    { command: ['/example/program'], timeout_ms: '100' },
  ])('rejects invalid local config %#', (...args) => {
    const parsed = AppConfigSchema.safeParse({ bot_id: 1, allowed_user_ids: [1], voice: { local: args[0] } })
    expect(parsed.success).toBe(false)
  })
})

describe('GigaAM preset', () => {
  function preset(source: string, fallback?: 'auto' | 'none') {
    writeFileSync(join(dir, 'transcribe.mjs'), source)
    return config({
      provider: 'gigaam',
      gigaam: { node_path: process.execPath, runner_dir: dir, fallback },
      local: { command: script("console.log('unrelated local command')") },
    })
  }

  test('uses the installed GigaAM entry point and the downloaded path', async () => {
    const h = harness('voice with spaces')
    const cfg = preset(`
      import { readFileSync } from 'node:fs'
      if (readFileSync(process.argv.at(-1), 'utf8') !== ${JSON.stringify(audio)}) process.exit(1)
      console.log('GigaAM transcript')
    `)
    expect(await h.run(cfg, { ...LOORE, ...GROQ })).toEqual({ status: 'ok', transcript: 'GigaAM transcript' })
    expect(h.uploads).toEqual([])
    expect(h.lines()).toContain('"provider":"gigaam"')
  })

  test('defaults to one Loore fallback when both keys are present', async () => {
    const h = harness()
    expect(await h.run(preset("console.log('  ')"), { ...LOORE, ...GROQ }))
      .toEqual({ status: 'ok', transcript: 'cloud transcript' })
    expect(h.uploads.map(({ url, bytes }) => [url, bytes])).toEqual([
      ['https://mcp.loore.ai/v1/audio-transcribe', audio],
    ])
    expect(h.lines()).toContain('"localFailure":"empty"')
  })

  test('empty local text fails and never uploads when fallback is off', async () => {
    const h = harness()
    expect(await h.run(preset("console.log('  ')", 'none'), { ...LOORE, ...GROQ }))
      .toMatchObject({ status: 'failed', errorMessage: 'empty', userError: expect.stringContaining('GigaAM') })
    expect(h.uploads).toEqual([])
    expect(h.lines()).toContain('"fallback":"disabled"')
  })

  test('a runner low-memory exit gives the agent a readable error without a key', async () => {
    const h = harness()
    expect(await h.run(preset('process.exit(21)'), {}))
      .toMatchObject({ status: 'failed', errorMessage: 'low_memory', userError: expect.stringContaining('memory') })
    expect(h.uploads).toEqual([])
  })

  test('long metadata skips the runner and can go straight to Groq', async () => {
    const h = harness()
    expect(await h.run(preset("console.log('should not run')"), GROQ, undefined, 241))
      .toEqual({ status: 'ok', transcript: 'cloud transcript' })
    expect(h.uploads.map(({ url }) => url)).toEqual(['https://api.groq.com/openai/v1/audio/transcriptions'])
    expect(h.lines()).toContain('"localFailure":"too_long"')
  })

  test('fallback can be disabled before the GigaAM runner is installed', async () => {
    const h = harness()
    const cfg = config({ provider: 'gigaam', gigaam: { fallback: 'none' } })
    expect(await h.run(cfg, { ...LOORE, ...GROQ })).toMatchObject({
      status: 'failed', errorMessage: 'not_installed', userError: expect.stringContaining('Cloud fallback is off'),
    })
    expect(h.uploads).toEqual([])
    expect(h.downloads()).toBe(0)
  })

  test('a missing GigaAM setup fails clearly without using voice.local', async () => {
    const h = harness()
    const cfg = config({ provider: 'gigaam', local: { command: script("console.log('unrelated')") } })
    expect(await h.run(cfg, {})).toMatchObject({
      status: 'failed', errorMessage: 'not_installed', userError: expect.stringContaining('setup'),
    })
    expect(h.downloads()).toBe(0)
  })
})

describe('local voice transcription', () => {
  test('uses UTF-8 stdout, appends the file path and keeps args literal without fetching', async () => {
    const h = harness('voice with spaces')
    const literal = 'literal ; $(unused)'
    const command = script(`
      import { readFileSync } from 'node:fs'
      if (process.argv.length !== 4 || process.argv[2] !== ${JSON.stringify(literal)}) process.exit(1)
      if (readFileSync(process.argv[3], 'utf8') !== ${JSON.stringify(audio)}) process.exit(2)
      console.log('  локальный текст  ')
    `, literal)
    expect(await h.run(local(command))).toEqual({ status: 'ok', transcript: 'локальный текст' })
    expect(h.downloads()).toBe(1)
    expect(h.uploads).toEqual([])
    expect(h.lines()).toContain('"route":"local"')
    expect(h.lines()).not.toContain('локальный текст')
  })

  test.each([
    ['non-zero', 'exit_nonzero', 'process.exit(4)'],
    ['timeout', 'timeout', 'setInterval(() => {}, 1_000)'],
    ['empty', 'empty', "console.log('  ')"],
    ['spawn error', 'spawn_error', null],
    ['oversized stdout', 'output_limit', "process.stdout.write('x'.repeat(256 * 1024 + 1))"],
  ] as const)('%s falls back once with the original download', async (name, reason, source) => {
    const h = harness()
    const command = source === null ? [join(dir, 'missing')] : script(source)
    expect(await h.run(local(command, name === 'timeout' ? 100 : 2_000)))
      .toEqual({ status: 'ok', transcript: 'cloud transcript' })
    expect(h.downloads()).toBe(1)
    expect(h.uploads).toEqual([{
      url: 'https://api.groq.com/openai/v1/audio/transcriptions',
      name: 'voice.ogg',
      bytes: audio,
    }])
    expect(h.lines()).toContain('"route":"cloud"')
    expect(h.lines()).toContain(`"localFailure":"${reason}"`)
    expect(h.lines()).not.toContain('cloud transcript')
  })

  test('falls back to Loore once with the original bytes even if the command changes the file', async () => {
    const h = harness()
    const command = script(`
      import { writeFileSync } from 'node:fs'
      writeFileSync(process.argv.at(-1), 'modified')
      process.exit(3)
    `)
    expect(await h.run(local(command), LOORE)).toEqual({ status: 'ok', transcript: 'cloud transcript' })
    expect(h.downloads()).toBe(1)
    expect(h.uploads).toEqual([{
      url: 'https://mcp.loore.ai/v1/audio-transcribe',
      name: 'voice.ogg',
      bytes: audio,
    }])
    expect(readFileSync(h.path, 'utf8')).toBe('modified')
  })

  test('local success needs no cloud key and reaches the voice descriptor', async () => {
    const h = harness()
    const cfg = local(script("console.log('offline transcript')"))
    const [descriptor] = await buildVoiceDescriptor(voice, {
      config: cfg, env: {}, log: h.log, downloadFile: h.downloadFile,
    })
    expect(descriptor).toMatchObject({ transcriptionStatus: 'ok', transcript: 'offline transcript' })
    expect(h.downloads()).toBe(1)
    expect(h.lines()).toContain('"route":"local"')
    expect(h.lines()).not.toContain('offline transcript')
  })

  test('without a key, local failure gives a fixed error and empty stdout gives an empty success', async () => {
    const h = harness()
    const cfg = local(script("console.error(process.argv.at(-1), 'private command diagnostic'); process.exit(3)"))
    const failed = await h.run(cfg, {})
    expect(failed.status).toBe('failed')
    expect(failed.userError).toBe('Local voice transcription failed. Send the voice message again')
    expect(JSON.stringify(failed)).not.toContain(h.path)
    expect(JSON.stringify(failed)).not.toContain('private command diagnostic')
    const empty = await h.run(local(script("console.log('  ')")), {})
    expect(empty).toEqual({ status: 'ok', transcript: '' })
    expect(h.downloads()).toBe(2)
    expect(h.uploads).toEqual([])
  })

  test('Loore setup errors only apply to the cloud fallback', async () => {
    const h = harness()
    const cfg = { model: 'unknown' }
    expect(await h.run(local(script("console.log('offline transcript')"), 2_000, cfg), LOORE))
      .toEqual({ status: 'ok', transcript: 'offline transcript' })
    const failed = await h.run(local(script('process.exit(3)'), 2_000, cfg), LOORE)
    expect(failed.status).toBe('failed')
    expect(failed.userError).toStartWith('Unknown voice.model for Loore')
    expect(h.downloads()).toBe(2)
    expect(h.uploads).toEqual([])
  })

  test('only PATH, HOME and LANG reach the command and stdin is at EOF', async () => {
    const h = harness()
    const command = script(`
      import { readFileSync } from 'node:fs'
      if (readFileSync(0).length !== 0) process.exit(4)
      console.log(JSON.stringify(Object.keys(process.env).sort()))
    `)
    const name = 'VOICE_TEST_PRIVATE_ENV'
    const old = process.env[name]
    process.env[name] = 'test-fixture-value'
    try {
      const expected = ['HOME', 'LANG', 'PATH'].filter((key) => process.env[key] !== undefined)
      expect(await h.run(local(command), { ...GROQ, ...LOORE }))
        .toEqual({ status: 'ok', transcript: JSON.stringify(expected) })
      expect(h.uploads).toEqual([])
    } finally {
      if (old === undefined) delete process.env[name]
      else process.env[name] = old
    }
  })

  test('logs only the fixed command failure reason and numeric exit code', async () => {
    const h = harness()
    const command = script(`
      console.error('private command diagnostic')
      process.exit(3)
    `)
    await h.run(local(command))
    expect(h.lines()).not.toContain('private command diagnostic')
    expect(h.lines()).toContain('"localFailure":"exit_nonzero"')
    expect(h.lines()).toContain('"exitCode":3')
  })

  test.each(['download_error', 'file_read_error'] as const)(
    'reports a fixed %s only when local voice is configured', async (reason) => {
      const h = harness()
      const fixtureError = 'failure at ' + h.path
      const fail = async () => { throw new Error(fixtureError) }
      const input = {
        fileId: voice.file_id,
        downloadFile: reason === 'download_error' ? fail : h.downloadFile,
        readFile: fail,
      }
      expect(await maybeTranscribeVoice(input, config(), GROQ))
        .toEqual({ status: 'failed', errorMessage: fixtureError })
      expect(await maybeTranscribeVoice(input, local(['/example/program']), GROQ))
        .toEqual({ status: 'failed', errorMessage: reason })
    },
  )

  test('kills descendants that hold the pipes open after the command exits', async () => {
    const h = harness()
    const ready = join(dir, 'ready')
    const survived = join(dir, 'survived')
    const command = script(`
      import { writeFileSync } from 'node:fs'
      if (process.argv[2] === 'child') {
        writeFileSync(${JSON.stringify(ready)}, '')
        await Bun.sleep(700)
        writeFileSync(${JSON.stringify(survived)}, '')
      } else {
        Bun.spawn([process.execPath, '--no-env-file', import.meta.path, 'child'], {
          stdout: 'inherit', stderr: 'inherit',
        }).unref()
        process.exit(0)
      }
    `)
    expect(await h.run(local(command, 350))).toEqual({ status: 'ok', transcript: 'cloud transcript' })
    expect(existsSync(ready)).toBe(true)
    expect(h.lines()).toContain('"localFailure":"timeout"')
    await Bun.sleep(750)
    expect(existsSync(survived)).toBe(false)
    expect(h.downloads()).toBe(1)
    expect(h.uploads).toHaveLength(1)
  })

  test('runs queued commands serially in order and starts each execution timeout on its turn', async () => {
    const trace = join(dir, 'trace')
    const command = script(`
      import { appendFileSync } from 'node:fs'
      import { basename } from 'node:path'
      const name = basename(process.argv.at(-1), '.oga')
      const mark = (step) => appendFileSync(${JSON.stringify(trace)}, name + ' ' + step + '\\n')
      mark('start')
      await Bun.sleep(name === 'first' ? 300 : 15)
      mark('end')
      console.log(name)
    `)
    const first = harness('first')
    const second = harness('second')
    const third = harness('third')
    const all = await Promise.all([
      first.run(local(command), {}),
      second.run(local(command, 200), {}),
      third.run(local(command, 200), {}),
    ])
    expect(all).toEqual([
      { status: 'ok', transcript: 'first' },
      { status: 'ok', transcript: 'second' },
      { status: 'ok', transcript: 'third' },
    ])
    expect(readFileSync(trace, 'utf8')).toBe('first start\nfirst end\nsecond start\nsecond end\nthird start\nthird end\n')
  })

  test('an expired queued voice goes to the cloud once and never runs late', async () => {
    const first = harness('first')
    const expired = harness('expired')
    const next = harness('next')
    const trace = join(dir, 'trace')
    const command = script(`
      import { appendFileSync } from 'node:fs'
      import { basename } from 'node:path'
      const name = basename(process.argv.at(-1), '.oga')
      appendFileSync(${JSON.stringify(trace)}, name + '\\n')
      if (name === 'first') await Bun.sleep(300)
      console.log(name)
    `)
    const setOriginal = globalThis.setTimeout
    let queueTimers = 0
    const setQueueTimer = (callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      const expireFirstWaiter = ms === 60_000 && ++queueTimers === 1
      return setOriginal(callback, expireFirstWaiter ? 50 : ms, ...args)
    }
    const clock = spyOn(globalThis, 'setTimeout').mockImplementation(setQueueTimer as unknown as typeof setTimeout)
    try {
      const [a, b, c] = await Promise.all([
        first.run(local(command), {}),
        expired.run(local(command)),
        next.run(local(command), {}),
      ])
      expect(a).toEqual({ status: 'ok', transcript: 'first' })
      expect(b).toEqual({ status: 'ok', transcript: 'cloud transcript' })
      expect(c).toEqual({ status: 'ok', transcript: 'next' })
      expect(queueTimers).toBe(2)
      expect(expired.downloads()).toBe(1)
      expect(expired.uploads).toHaveLength(1)
      expect(expired.lines()).toContain('"localFailure":"queue_timeout"')
      expect(readFileSync(trace, 'utf8')).toBe('first\nnext\n')
    } finally {
      clock.mockRestore()
    }
  })

  test('respects disabled provider and the size limit before starting local', async () => {
    const command = script("console.log('unexpected local transcript')")
    const h = harness()
    expect((await h.run(local(command, 2_000, { provider: 'none' }))).status).toBe('skipped')
    expect((await h.run(local(command), {}, 25 * 1024 * 1024 + 1)).status).toBe('skipped')
    expect(h.downloads()).toBe(0)
    const big = harness('big', 25 * 1024 * 1024 + 1)
    const result = await big.run(local(command), LOORE)
    expect(result.status).toBe('skipped')
    expect(result.userError).toBe('The audio file is too large for Loore (limit 25 MB)')
    expect(big.downloads()).toBe(1)
    expect(big.uploads).toEqual([])
  })

  test('without voice.local, missing key and existing cloud success behave as before', async () => {
    const h = harness()
    expect(await h.run(config(), {})).toEqual({ status: 'missing_key' })
    expect(h.downloads()).toBe(0)
    expect(await h.run(config())).toEqual({ status: 'ok', transcript: 'cloud transcript' })
    expect(h.downloads()).toBe(1)
    expect(h.uploads).toHaveLength(1)
    expect(h.lines()).toBe('')
  })
})
