import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, readlinkSync, readdirSync, renameSync, rmSync, utimesSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const setup = fileURLToPath(new URL('../setup.mjs', import.meta.url))
const wrapper = fileURLToPath(new URL('../../../install-gigaam.sh', import.meta.url))
const node = process.versions.bun ? 'node' : process.execPath

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'gigaam-setup-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const config = join(dir, 'config.json')
  const runner = join(dir, 'gigaam')
  writeFileSync(config, '{"voice":{"provider":"auto"}}\n')
  return { dir, config, runner, env: { ...process.env, HOME: dir },
    args: ['--agent', 'test', '--state-dir', dir] }
}

function cli(state, command, args, env = state.env) {
  // Capture to files so this also runs in sandboxes without socketpair-backed pipes.
  const stdout = join(state.dir, 'stdout')
  const stderr = join(state.dir, 'stderr')
  const out = openSync(stdout, 'w')
  const err = openSync(stderr, 'w')
  try {
    const result = spawnSync(command, args, { env, stdio: ['ignore', out, err], timeout: 15_000 })
    return { ...result, stdout: readFileSync(stdout, 'utf8'), stderr: readFileSync(stderr, 'utf8') }
  } finally {
    closeSync(out)
    closeSync(err)
  }
}

function fakeInstall(t) {
  const state = fixture(t)
  const source = join(state.dir, 'checkout', 'plugin', 'gigaam')
  const bin = join(state.dir, 'bin')
  mkdirSync(source, { recursive: true })
  mkdirSync(bin)
  for (const file of ['setup.mjs', 'transcribe.mjs', 'protocol.json', 'package.json', 'package-lock.json']) {
    copyFileSync(new URL(`../${file}`, import.meta.url), join(source, file))
  }
  writeFileSync(join(source, 'model.json'), JSON.stringify({
    file: 'model.gguf', bytes: 1, sha256: createHash('sha256').update('x').digest('hex'),
    url: 'https://example.invalid/model',
  }))
  const scripts = {
    ffmpeg: 'exit 0',
    'test-node': 'exit 0',
    npm: 'printf "%s\\n" "$@" > "$TEST_NPM_ARGS"',
    curl: 'while [ "$1" != --output ]; do shift; done\nprintf x > "$2"',
  }
  for (const [name, script] of Object.entries(scripts)) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o700 })
  }
  return { ...state, setup: join(source, 'setup.mjs'), env: {
    ...state.env, PATH: `${bin}:${process.env.PATH}`, GIGAAM_SETUP_NODE: join(bin, 'test-node'),
    TEST_NPM_ARGS: join(state.dir, 'npm-args'),
  } }
}

test('F1 removal refuses an unmanaged nonempty GigaAM folder', (t) => {
  const state = fixture(t)
  const stage = join(state.runner, '.stage-personal')
  mkdirSync(stage, { recursive: true })
  const sentinel = join(stage, 'keep')
  writeFileSync(sentinel, 'personal')
  const model = JSON.parse(readFileSync(new URL('../model.json', import.meta.url), 'utf8')).file
  writeFileSync(join(state.runner, model), 'personal model')
  const result = cli(state, node, [setup, 'remove', ...state.args, '--yes'])
  assert.equal(existsSync(sentinel), true)
  assert.equal(readFileSync(join(state.runner, model), 'utf8'), 'personal model')
  assert.equal(result.status, 1)
  assert.match(result.stderr, /not managed by GigaAM setup/i)
})

test('F1 install refuses an unmanaged nonempty GigaAM folder', (t) => {
  const state = fakeInstall(t)
  mkdirSync(join(state.runner, '.stage-personal'), { recursive: true })
  const result = cli(state, node, [state.setup, 'install', ...state.args, '--yes'])
  assert.equal(existsSync(join(state.runner, '.stage-personal')), true)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /not managed by GigaAM setup/i)
})

test('F1 first install can be retried and cleanup preserves unrecorded folders, names and backups', (t) => {
  const state = fakeInstall(t)
  const run = (action, nodeArgs = []) => cli(state, node, [...nodeArgs, state.setup, action, ...state.args, '--yes'])
  const stop = join(state.dir, 'interrupt-before-npm.mjs')
  writeFileSync(stop, `
    import childProcess from 'node:child_process'
    import { syncBuiltinESMExports } from 'node:module'
    const spawnSync = childProcess.spawnSync
    childProcess.spawnSync = (command, args, options) => {
      if (args[0] === 'ci') process.exit(73)
      return spawnSync(command, args, options)
    }
    syncBuiltinESMExports()
  `)
  const interrupted = run('install', ['--import', stop])
  assert.equal(interrupted.status, 73, interrupted.stdout + interrupted.stderr)
  const stages = readdirSync(state.runner).filter((entry) => entry.startsWith('.stage-'))
  assert.equal(stages.length, 1)
  const interruptedStage = join(state.runner, stages[0])
  const stage = join(state.runner, '.stage-personal')
  const release = join(state.runner, '.runner-00000000-0000-4000-8000-000000000000')
  const names = join(state.runner, 'names.json')
  mkdirSync(stage)
  mkdirSync(release)
  writeFileSync(names, '{}')
  const installed = run('install')
  assert.equal(installed.status, 0, installed.stderr)
  assert.equal(existsSync(interruptedStage), false)
  assert.equal(existsSync(stage), true)
  assert.equal(existsSync(release), true)
  assert.match(readFileSync(state.env.TEST_NPM_ARGS, 'utf8'), /^--ignore-scripts$/m)
  const entry = join(state.runner, 'transcribe.mjs')
  const installedRelease = join(state.runner, readlinkSync(entry), '..')
  const removed = run('remove')
  assert.equal(removed.status, 0, removed.stderr)
  assert.equal(existsSync(stage), true)
  assert.equal(existsSync(release), true)
  assert.equal(existsSync(entry), false)
  assert.equal(existsSync(installedRelease), false)
  assert.equal(readFileSync(names, 'utf8'), '{}')
  assert.equal(readdirSync(state.dir).filter((name) => name.startsWith('config.json.bak.gigaam-')).length, 2)
})

test('F1 cleanup keeps a replacement directory at a recorded stage name and retains a preexisting empty root', (t) => {
  const state = fakeInstall(t)
  mkdirSync(state.runner)
  const preload = join(state.dir, 'replace-stage.mjs')
  writeFileSync(preload, `
    import childProcess from 'node:child_process'
    import { mkdirSync, renameSync } from 'node:fs'
    import { syncBuiltinESMExports } from 'node:module'
    const spawnSync = childProcess.spawnSync
    childProcess.spawnSync = (command, args, options) => {
      if (args[0] !== 'ci') return spawnSync(command, args, options)
      renameSync(options.cwd, options.cwd + '-saved')
      mkdirSync(options.cwd)
      return { status: 1 }
    }
    syncBuiltinESMExports()
  `)
  const failed = cli(state, node, ['--import', preload, state.setup, 'install', ...state.args, '--yes'])
  assert.equal(failed.status, 1)
  const kept = readdirSync(state.runner).filter((entry) => entry.startsWith('.stage-'))
  assert.equal(kept.length, 2)
  assert.match(failed.stderr, /\[NPM_CI\]/)
  for (const entry of kept) renameSync(join(state.runner, entry), join(state.dir, entry))
  const removed = cli(state, node, [state.setup, 'remove', ...state.args, '--yes'])
  assert.equal(removed.status, 0, removed.stderr)
  assert.deepEqual(readdirSync(state.runner), [])
})

for (const yes of [false, true]) {
  test(`F2 ${yes ? '--yes' : 'interactive approval'} refuses a config changed after it was read`, (t) => {
    const state = fakeInstall(t)
    const preload = join(state.dir, 'edit-config.mjs')
    const edited = '{"voice":{"provider":"none","gigaam":{"fallback":"none"}}}\n'
    writeFileSync(preload, `
      import { writeFileSync } from 'node:fs'
      import { syncBuiltinESMExports } from 'node:module'
      import readline from 'node:readline/promises'
      const log = console.log.bind(console)
      const edit = () => writeFileSync(${JSON.stringify(state.config)}, ${JSON.stringify(edited)})
      if (${yes}) {
        console.log = (message) => {
          if (message.startsWith('After a local failure')) edit()
          log(message)
        }
      } else {
        Object.defineProperty(process.stdin, 'isTTY', { value: true })
        readline.createInterface = () => ({ question: async () => { edit(); return 'yes' }, close() {} })
        syncBuiltinESMExports()
      }
    `)
    const result = cli(state, node, ['--import', preload, state.setup, 'install', ...state.args, ...(yes ? ['--yes'] : [])])
    assert.match(result.stdout, /After a local failure/)
    assert.equal(readFileSync(state.config, 'utf8'), edited)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /config changed.*run .*again/i)
    assert.equal(readdirSync(state.dir).some((name) => name.includes('.bak.gigaam-')), false)
  })
}

test('F1 setup refuses a config inside the folder it cleans', (t) => {
  const state = fixture(t)
  mkdirSync(state.runner, { recursive: true })
  const inside = join(state.runner, 'config.json')
  writeFileSync(inside, '{}')
  for (const action of ['install', 'remove']) {
    const result = cli(state, node, [setup, action, ...state.args, '--config', inside, '--yes'])
    assert.equal(result.status, 1)
    assert.match(result.stderr, /outside the gigaam folder/)
    assert.equal(readFileSync(inside, 'utf8'), '{}')
  }
})

test('F3 removal restores the provider selected before the latest activation', async (t) => {
  const { configure, unconfigure } = await import('../setup.mjs')
  const { config, runner } = fixture(t)
  configure(config, runner, '/example/node', 'auto')
  const edited = JSON.parse(readFileSync(config, 'utf8'))
  edited.voice.provider = 'none'
  writeFileSync(config, JSON.stringify(edited))
  configure(config, runner, '/example/node', 'none')
  configure(config, runner, '/example/node', 'auto')
  unconfigure(config, runner)
  assert.deepEqual(JSON.parse(readFileSync(config, 'utf8')).voice, { provider: 'none' })
})

const node20 = 'data:text/javascript,Object.defineProperty(process.versions,"node",{value:"20.0.0"})'

test('F4 direct setup rejects Node 20', (t) => {
  const state = fixture(t)
  const result = cli(state, node, ['--import', node20, setup, 'status', ...state.args])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /Node\.js 22 or newer/)
})

test('F4 direct runner rejects Node 20', (t) => {
  const state = fixture(t)
  const runner = fileURLToPath(new URL('../transcribe.mjs', import.meta.url))
  const result = cli(state, node, ['--import', node20, runner, join(state.dir, 'audio.wav')])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /Node\.js 22 or newer/)
})

test('F4 wrapper rejects Node 20', (t) => {
  const state = fixture(t)
  writeFileSync(join(state.dir, 'node'), '#!/bin/sh\nexec "$TEST_NODE" --import "$TEST_NODE_VERSION" "$@"\n', { mode: 0o700 })
  const nodePath = cli(state, node, ['-p', 'process.execPath']).stdout.trim()
  const result = cli(state, 'bash', ['--', wrapper, 'status', ...state.args], {
    ...state.env, PATH: `${state.dir}:${process.env.PATH}`, TEST_NODE: nodePath, TEST_NODE_VERSION: node20,
  })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /^Install Node\.js 22 or newer/)
})

test('F4 runner manifests and both languages of the docs match the locked Node requirement', () => {
  const read = (file) => readFileSync(new URL(file, import.meta.url), 'utf8')
  const lock = JSON.parse(read('../package-lock.json')).packages
  const minimum = lock['node_modules/transcribe-cpp'].engines.node
  assert.equal(minimum, '>=22')
  assert.equal(JSON.parse(read('../package.json')).engines.node, minimum)
  assert.equal(lock[''].engines.node, minimum)
  for (const file of ['README.md', 'README.ru.md', 'docs/GUIDE.md', 'docs/GUIDE.ru.md']) {
    assert.match(read(`../../../${file}`), /Node\.js 22\+/, file)
  }
})

test('recognition slot rejects the current owner and clears a reused PID and an expired legacy marker', async (t) => {
  const { claimSlot } = await import('../transcribe.mjs')
  const { dir } = fixture(t)
  const root = join(dir, 'slots')
  const release = claimSlot(root)
  assert.equal(typeof release, 'function')
  assert.equal(claimSlot(root), undefined)
  release()
  const stale = join(root, `pid-${process.pid}-i30Zabcdef`)
  const legacy = join(root, `pid-${process.pid}-ifZabc`)
  mkdirSync(stale)
  mkdirSync(legacy)
  assert.equal(claimSlot(root), undefined)
  utimesSync(legacy, 0, 0)
  const acquired = claimSlot(root)
  assert.equal(typeof acquired, 'function')
  acquired()
  assert.deepEqual(readdirSync(root), [])
})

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
