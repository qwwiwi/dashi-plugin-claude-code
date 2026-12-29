import { spawn } from 'node:child_process'

import type { AppConfig } from '../config.js'
import { redactSecrets } from '../safety/redact.js'

const QUEUE_TIMEOUT_MS = 60_000
const MAX_TIMER_MS = 2 ** 31 - 1
const STDOUT_LIMIT = 256 * 1024
const STDERR_CAPTURE_LIMIT = 4 * 1024
const STDERR_LOG_LIMIT = 200

type LocalConfig = NonNullable<AppConfig['voice']['local']>
type CommandFailure = 'exit_nonzero' | 'timeout' | 'spawn_error' | 'output_limit' | 'io_error' | 'cleanup_error'
export type LocalVoiceResult =
  | { transcript: string }
  | { reason: CommandFailure | 'empty' | 'queue_timeout'; stderr?: string }

type ReleaseSlot = () => void
const waiters = new Set<() => boolean>()
let slotHeld = false

function releaseSlot(): void {
  for (const grant of waiters) {
    if (grant()) return
  }
  slotHeld = false
}

export async function acquireLocalVoiceSlot(): Promise<ReleaseSlot | undefined> {
  if (!slotHeld) {
    slotHeld = true
    return releaseSlot
  }
  return new Promise((resolve) => {
    const deadline = performance.now() + QUEUE_TIMEOUT_MS
    const grant = (): boolean => {
      // Check the deadline here too, in case the release beat a due timer.
      const inTime = performance.now() < deadline
      clearTimeout(timer)
      waiters.delete(grant)
      resolve(inTime ? releaseSlot : undefined)
      return inTime
    }
    const timer = setTimeout(() => {
      waiters.delete(grant)
      resolve(undefined)
    }, QUEUE_TIMEOUT_MS)
    waiters.add(grant)
  })
}

export async function runLocalVoice(
  config: LocalConfig,
  path: string,
  secrets: readonly string[],
): Promise<LocalVoiceResult> {
  const [executable, ...args] = config.command
  const { PATH, HOME, LANG } = process.env
  const deadline = performance.now() + config.timeout_ms
  let child
  try {
    child = spawn(executable, [...args, path], {
      detached: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH, HOME, LANG },
    })
  } catch {
    return { reason: 'spawn_error' }
  }

  return new Promise((resolve) => {
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let stderrTruncated = false
    let failure: CommandFailure | undefined
    let stopped = false

    const stopGroup = (): void => {
      if (stopped || child.pid === undefined) return
      stopped = true
      try {
        // A detached child leads its own process group on Linux and macOS.
        // The group may outlive its leader if a descendant holds a pipe open.
        process.kill(-child.pid, 'SIGKILL')
      } catch (error) {
        if (error instanceof Error && (error as NodeJS.ErrnoException).code === 'ESRCH') return
        failure = 'cleanup_error'
        try {
          child.kill('SIGKILL')
        } catch {
          // Keep the fixed cleanup failure reason.
        }
      }
    }

    const abort = (reason: CommandFailure): void => {
      if (failure) return
      failure = reason
      stopGroup()
      // Once signalled, wait for the child's close, without waiting for
      // inherited pipe descriptors to drain.
      child.stdout.destroy()
      child.stderr.destroy()
    }

    const scheduleTimeout = (): ReturnType<typeof setTimeout> => setTimeout(() => {
      if (performance.now() >= deadline) abort('timeout')
      else timer = scheduleTimeout()
    }, Math.min(MAX_TIMER_MS, Math.max(1, Math.ceil(deadline - performance.now()))))
    let timer = scheduleTimeout()

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length
      if (stdoutBytes > STDOUT_LIMIT) abort('output_limit')
      else stdout.push(chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      const remaining = STDERR_CAPTURE_LIMIT - stderrBytes
      if (chunk.length > remaining) stderrTruncated = true
      const kept = chunk.subarray(0, remaining)
      if (!kept.length) return
      stderrBytes += kept.length
      stderr.push(kept)
    })
    child.stdout.once('error', () => abort('io_error'))
    child.stderr.once('error', () => abort('io_error'))
    child.once('error', () => abort('spawn_error'))
    child.once('close', (code) => {
      clearTimeout(timer)
      // Also clean up descendants that detached from the pipes but stayed in
      // the group. Release the queue slot only after signalling the group.
      stopGroup()
      if (!failure && performance.now() >= deadline) failure = 'timeout'
      const transcript = Buffer.concat(stdout).toString('utf8').trim()
      if (!failure && code === 0 && transcript) {
        resolve({ transcript })
        return
      }
      const reason = failure ?? (code === 0 ? 'empty' : 'exit_nonzero')
      let diagnostic = ''
      // Avoid stderr that may echo text also present on stdout. Drop a
      // truncated last line before redacting so a partial key isn't logged.
      if (!transcript && stdoutBytes <= STDOUT_LIMIT) {
        const text = Buffer.concat(stderr).toString('utf8')
        const prefix = stderrTruncated ? text.slice(0, text.lastIndexOf('\n') + 1) : text
        diagnostic = redactSecrets(prefix, secrets).trim().slice(0, STDERR_LOG_LIMIT)
      }
      resolve(diagnostic ? { reason, stderr: diagnostic } : { reason })
    })
  })
}
