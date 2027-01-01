#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync } from 'node:fs'
import { availableParallelism, freemem, homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const modelFile = JSON.parse(readFileSync(join(here, 'model.json'), 'utf8')).file
export const protocol = JSON.parse(readFileSync(join(here, 'protocol.json'), 'utf8'))
const RATE = 16_000
const PIECE = 24 * RATE
const MAX_SAMPLES = protocol.maxDurationSec * RATE

class RunnerError extends Error {
  constructor(message, exitCode) {
    super(message)
    this.exitCode = exitCode
  }
}

export function runnerOptions(args, env = process.env, cores = availableParallelism()) {
  const values = {
    '--model': env.GIGAAM_MODEL ?? join(here, modelFile),
    '--names': env.GIGAAM_NAMES,
    '--threads': env.GIGAAM_THREADS ?? String(Math.min(4, cores)),
    '--ffmpeg': env.GIGAAM_FFMPEG ?? env.FFMPEG ?? 'ffmpeg',
  }
  let selfCheck = false
  let index = 0
  for (; index < args.length && args[index].startsWith('-'); index++) {
    const option = args[index]
    if (option === '--') {
      index++
      break
    }
    if (option === '--self-check') {
      selfCheck = true
      continue
    }
    if (!Object.hasOwn(values, option) || !args[index + 1]) throw new Error('Invalid runner option.')
    values[option] = args[++index]
  }
  if (index !== args.length - 1) throw new Error('Pass one audio file to the GigaAM runner.')
  const threads = Number(values['--threads'])
  if (!Number.isSafeInteger(threads) || threads < 1) throw new Error('Threads must be a positive integer.')
  return {
    file: resolve(args[index]), model: values['--model'], names: values['--names'],
    threads, ffmpeg: values['--ffmpeg'], selfCheck,
  }
}

export function availableMemory() {
  let available = freemem()
  if (process.platform === 'linux') {
    try {
      const match = /^MemAvailable:\s+(\d+) kB$/m.exec(readFileSync('/proc/meminfo', 'utf8'))
      if (match) available = Number(match[1]) * 1024
    } catch {
      // Fall back to the OS free-memory estimate.
    }
    const limit = process.constrainedMemory?.()
    if (limit) available = Math.min(available, limit, process.availableMemory?.() ?? available)
  } else if (process.platform === 'darwin') {
    try {
      const stats = execFileSync('/usr/bin/vm_stat', { encoding: 'utf8', timeout: 2_000 })
      const pageSize = Number(/page size of (\d+) bytes/.exec(stats)?.[1])
      const pages = [...stats.matchAll(/^Pages (?:free|inactive|speculative):\s+(\d+)\./gm)]
      if (pageSize && pages.length === 3) {
        available = pageSize * pages.reduce((sum, match) => sum + Number(match[1]), 0)
      }
    } catch {
      // Fall back to the OS free-memory estimate.
    }
  }
  return available
}

function processIsAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error.code === 'ESRCH') return false
    if (error.code === 'EPERM') return true
    throw error
  }
}

function processStart(pid) {
  try {
    if (process.platform === 'linux') {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      // The command name can contain spaces and closing parentheses.
      const start = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)[19]
      if (/^\d+$/.test(start ?? '')) return Buffer.from(start).toString('hex')
    } else if (process.platform === 'darwin') {
      const start = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2_000,
        env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
      }).trim()
      if (start) return Buffer.from(start).toString('hex')
    }
  } catch { /* Fall back to the marker age when start time is unavailable. */ }
}

function removeSlot(marker) {
  try {
    rmdirSync(marker)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

// Publish a unique PID directory before looking for other contenders. If two
// start together they may both yield, but both cannot enter. SIGKILL can leave
// a directory behind. Keep an alphanumeric suffix readable by older runners.
export function claimSlot(root, maxAgeMs = 10 * 60_000) {
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const start = processStart(process.pid)
  const marker = mkdtempSync(join(root, `pid-${process.pid}-${start ? `i${start}Z` : ''}`))
  const release = () => removeSlot(marker)
  let acquired = false
  try {
    for (const entry of readdirSync(root)) {
      const match = /^pid-([1-9]\d{0,8})-(?:i([a-f0-9]+)Z[A-Za-z0-9]{6,}|[A-Za-z0-9]+)$/.exec(entry)
      const other = join(root, entry)
      if (!match || other === marker) continue
      const info = lstatSync(other, { throwIfNoEntry: false })
      if (!info?.isDirectory()) continue
      const pid = Number(match[1])
      if (processIsAlive(pid)) {
        const recorded = match[2]
        const current = recorded && processStart(pid)
        if (current ? recorded === current : Date.now() - info.mtimeMs < maxAgeMs) return undefined
      }
      removeSlot(other)
    }
    acquired = true
    return release
  } finally {
    if (!acquired) release()
  }
}

export async function samples(file, ffmpeg) {
  // Decode one extra second to detect over-limit audio even without metadata.
  const child = spawn(ffmpeg, [
    '-nostdin', '-v', 'error', '-protocol_whitelist', 'file,pipe', '-i', file, '-vn', '-sn', '-dn',
    '-t', String(protocol.maxDurationSec + 1), '-ac', '1', '-ar', String(RATE), '-f', 'f32le', '-',
  ], { stdio: ['ignore', 'pipe', 'ignore'] })
  // Resolve process errors here, while stdout is still being consumed.
  const done = new Promise((resolve) => {
    child.once('error', () => resolve(false))
    child.once('close', (code) => resolve(code === 0))
  })
  const parts = []
  let bytes = 0
  for await (const part of child.stdout) {
    bytes += part.length
    if (bytes > MAX_SAMPLES * 4) {
      child.kill('SIGKILL')
      // Leave the iterator so stdout closes before awaiting the child.
      break
    }
    parts.push(part)
  }
  const decoded = await done
  if (bytes > MAX_SAMPLES * 4) {
    throw new RunnerError('Send a recording of four minutes or less.', protocol.exit.too_long)
  }
  if (!decoded || bytes === 0 || bytes % 4 !== 0) throw new Error('ffmpeg could not decode the audio.')
  const all = Buffer.concat(parts)
  return new Float32Array(all.buffer, all.byteOffset, bytes / 4)
}

// Cut at the centre of the quietest 0.2 s within the last 6 s of a piece.
export function cut(pcm, from) {
  if (pcm.length - from <= PIECE) return pcm.length
  const step = RATE / 5
  let best = from + PIECE
  let least = Infinity
  for (let at = from + PIECE - 6 * RATE; at + step <= from + PIECE; at += step / 2) {
    let sum = 0
    for (let i = at; i < at + step; i++) sum += pcm[i] * pcm[i]
    if (sum < least) {
      least = sum
      best = at + step / 2
    }
  }
  return best
}

function readNames(path) {
  let raw
  try {
    raw = readFileSync(path ?? join(here, 'names.json'), 'utf8')
  } catch (error) {
    if (path === undefined && error.code === 'ENOENT') return []
    throw new Error('Could not read the optional GigaAM names file.')
  }
  let names
  try { names = JSON.parse(raw) } catch { /* Report a fixed error below. */ }
  if (!names || typeof names !== 'object' || Array.isArray(names) ||
      Object.entries(names).some(([heard, name]) => !heard.trim() || typeof name !== 'string' || !name.trim())) {
    throw new Error('GigaAM names must be a JSON object mapping heard words to replacement strings.')
  }
  return Object.entries(names)
}

export function replaceNames(text, names) {
  return names.reduce((all, [heard, name]) => {
    const literal = heard.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return all.replace(new RegExp(`(?<![\\p{L}\\p{N}])${literal}(?![\\p{L}\\p{N}])`, 'giu'), () => name)
  }, text)
}

export function claimRecognitionSlot() {
  return claimSlot(join(homedir(), '.claude', 'channels', '.gigaam-slots'))
}

async function transcribe(options) {
  if (Number(process.versions.node.split('.')[0]) < 22) {
    throw new RunnerError('GigaAM requires Node.js 22 or newer.', 1)
  }
  if (!['linux/x64', 'darwin/arm64'].includes(`${process.platform}/${process.arch}`)) {
    throw new Error('GigaAM requires Linux x64 or macOS arm64.')
  }
  const release = claimRecognitionSlot()
  if (!release) throw new RunnerError('Another GigaAM recognition is running.', protocol.exit.busy)
  try {
    if (availableMemory() < protocol.minAvailableBytes) {
      throw new RunnerError('Free about 1.2 GB of memory and try again.', protocol.exit.low_memory)
    }
    const names = readNames(options.names)
    const pcm = await samples(options.file, options.ffmpeg)
    const { TranscribeModel } = await import('transcribe-cpp')
    const model = await TranscribeModel.load(options.model)
    const said = []
    for (let from = 0; from < pcm.length;) {
      const to = cut(pcm, from)
      const { text } = await model.transcribe(pcm.slice(from, to), {
        nThreads: options.threads, sessionOptions: { nThreads: options.threads },
      })
      if (text.trim()) said.push(text.trim())
      from = to
    }
    if (options.selfCheck) return undefined
    if (said.length === 0) throw new RunnerError('GigaAM recognised no speech.', protocol.exit.empty)
    return replaceNames(said.join(' '), names)
  } finally {
    release()
  }
}

if (process.argv[1] && basename(process.argv[1]) === 'transcribe.mjs') {
  try {
    const text = await transcribe(runnerOptions(process.argv.slice(2)))
    if (text === undefined) process.exit(0)
    process.stdout.write(text + '\n', () => process.exit(0))
  } catch (error) {
    console.error(error instanceof RunnerError ? error.message :
      'GigaAM failed. Check Node, ffmpeg, the installed model and the optional names file.')
    process.exit(error instanceof RunnerError ? error.exitCode : 1)
  }
}
