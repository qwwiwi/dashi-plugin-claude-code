import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

test('runner defaults to at most four threads and accepts paths with spaces', async () => {
  const { runnerOptions } = await import('../transcribe.mjs')
  const file = '/example/a voice.oga'
  assert.equal(runnerOptions([file], {}, 2).threads, 2)
  assert.equal(runnerOptions([file], {}, 8).threads, 4)
  assert.deepEqual(
    runnerOptions(['--model', '/example/local model', '--threads', '3', '--', file],
      { GIGAAM_THREADS: '2', GIGAAM_NAMES: '/example/names list.json' }, 8),
    { file, model: '/example/local model', threads: 3, names: '/example/names list.json',
      ffmpeg: 'ffmpeg', selfCheck: false },
  )
  assert.throws(() => runnerOptions(['--threads', '0', file], {}, 8), /threads/i)
})

test('runner cuts long audio near the quietest pause and replaces literal whole names', async () => {
  const { cut, replaceNames } = await import('../transcribe.mjs')
  const pcm = new Float32Array(25 * 16_000).fill(1)
  pcm.fill(0, 20 * 16_000, 20 * 16_000 + 3_200)
  assert.equal(cut(pcm, 0), 20 * 16_000 + 1_600)
  assert.equal(cut(pcm, 20 * 16_000), pcm.length)
  assert.equal(replaceNames('си++ СИ++ и префиксси++', [['си++', 'C++']]), 'C++ C++ и префиксси++')
})

test('setup backs up the config and restores just its own voice fields on removal', async (t) => {
  const { configure, unconfigure } = await import('../setup.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'gigaam-setup-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'config.json')
  const runner = join(dir, 'runner')
  const original = { custom: { flag: true }, voice: { provider: 'groq', local: { command: ['/example/stt'] } } }
  const raw = JSON.stringify(original)
  writeFileSync(file, raw)
  const backup = configure(file, runner, '/example/node', 'none')
  assert.equal(readFileSync(backup, 'utf8'), raw)
  const changed = JSON.parse(readFileSync(file, 'utf8'))
  assert.deepEqual(changed.voice, {
    ...original.voice, provider: 'gigaam',
    gigaam: { node_path: '/example/node', runner_dir: runner, fallback: 'none' },
  })
  assert.equal(configure(file, runner, '/example/node', 'none'), undefined)
  changed.custom.flag = false
  changed.voice.language = 'en'
  writeFileSync(file, JSON.stringify(changed))
  unconfigure(file, runner)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
    custom: { flag: false }, voice: { ...original.voice, language: 'en' },
  })
})

const ffmpegAvailable = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0

test('runner rejects over-limit decoded audio while ffmpeg is still writing', { skip: !ffmpegAvailable }, async (t) => {
  const { samples, protocol } = await import('../transcribe.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'gigaam-decode-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'long audio.wav')
  const duration = protocol.maxDurationSec + 1
  const result = spawnSync('ffmpeg', [
    '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono', '-t', String(duration), file,
  ], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  await assert.rejects(samples(file, 'ffmpeg'), { exitCode: protocol.exit.too_long })
})
