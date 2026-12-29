import { spawn } from 'node:child_process'

import type { AppConfig } from '../config.js'

const QUEUE_TIMEOUT_MS = 60_000
const MAX_TIMER_MS = 2 ** 31 - 1
const STDOUT_LIMIT = 256 * 1024

type LocalConfig = NonNullable<AppConfig['voice']['local']>
type CommandFailure = 'exit_nonzero' | 'timeout' | 'spawn_error' | 'output_limit' | 'io_error' | 'cleanup_error'
export type LocalVoiceResult =
  | { transcript: string }
  | { reason: CommandFailure | 'empty' | 'queue_timeout'; exitCode?: number }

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

export async function runLocalVoice(config: LocalConfig, path: string): Promise<LocalVoiceResult> {
  const [executable, ...args] = config.command
  const { PATH, HOME, LANG } = process.env
  const deadline = performance.now() + config.timeout_ms
  let child
  try {
    child = spawn(executable, [...args, path], {
      detached: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { PATH, HOME, LANG },
    })
  } catch {
    return { reason: 'spawn_error' }
  }

  return new Promise((resolve) => {
    const output = child.stdout
    const stdout: Buffer[] = []
    let stdoutBytes = 0
    let exited = false
    let settled = false

    const abort = (reason: CommandFailure): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      // On Linux and macOS, a descendant can keep the detached group's stdout
      // pipe open after the leader exits. Once both are gone, the group ID can be reused.
      if (child.pid !== undefined && (!exited || (!output.readableEnded && !output.destroyed))) {
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch (error) {
          if (!(error instanceof Error && (error as NodeJS.ErrnoException).code === 'ESRCH')) {
            reason = 'cleanup_error'
            if (!exited) {
              try {
                child.kill('SIGKILL')
              } catch {
                // Keep the fixed cleanup reason.
              }
            }
          }
        }
      }
      output.destroy()
      resolve({ reason })
    }

    const scheduleTimeout = (): ReturnType<typeof setTimeout> => setTimeout(() => {
      if (performance.now() >= deadline) abort('timeout')
      else timer = scheduleTimeout()
    }, Math.min(MAX_TIMER_MS, Math.max(1, Math.ceil(deadline - performance.now()))))
    let timer = scheduleTimeout()

    output.on('data', (chunk: Buffer) => {
      if (settled) return
      stdoutBytes += chunk.length
      if (stdoutBytes > STDOUT_LIMIT) abort('output_limit')
      else stdout.push(chunk)
    })
    output.on('error', () => abort('io_error'))
    child.on('error', () => abort('spawn_error'))
    child.once('exit', () => { exited = true })
    child.once('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (performance.now() >= deadline) {
        resolve({ reason: 'timeout' })
      } else if (code !== 0) {
        resolve(typeof code === 'number' ? { reason: 'exit_nonzero', exitCode: code } : { reason: 'exit_nonzero' })
      } else {
        const transcript = Buffer.concat(stdout).toString('utf8').trim()
        resolve(transcript ? { transcript } : { reason: 'empty' })
      }
    })
  })
}
