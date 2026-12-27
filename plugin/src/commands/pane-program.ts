// Is Claude Code the program that reads the keys of this pane right now?
//
// The screen alone does not say: a Claude Code that exited leaves its input box
// and footer above the shell prompt. So the kernel is asked: tmux names the
// pane's terminal, `ps` names the processes in the foreground of that terminal
// («+» in STAT), and one of them must be Claude Code. `pane_current_command` is
// not enough: under a start script it names the script.
//
// Whatever cannot be found out is «no».

import { execFile } from 'child_process'
import { basename } from 'path'
import { promisify } from 'util'

import { defaultKeysCaptureExec, tmuxSocketArgs, type KeysCaptureExec, type TmuxKeysTarget } from './keys.js'

const execFileAsync = promisify(execFile)

// «STAT COMMAND» of every process on this terminal; '' when it cannot be read.
export type TtyProcesses = (tty: string, timeoutMs: number) => Promise<string>

const psOfTty: TtyProcesses = async (tty, timeoutMs) => {
  try {
    const { stdout } = await execFileAsync('ps', ['-t', tty, '-o', 'stat=', '-o', 'comm='], {
      encoding: 'utf8',
      timeout: timeoutMs,
    })
    return stdout
  } catch {
    return ''
  }
}

// The program names itself «claude»; started by its full path it may carry the
// name of the file, which is its version.
const CLAUDE_RE = /^(?:claude|\d+\.\d+\.\d+)$/

export function claudeInForeground(processes: string): boolean {
  return processes.split('\n').some((line) => {
    const m = /^\s*(\S+)\s+(\S.*?)\s*$/.exec(line)
    return m !== null && m[1]!.includes('+') && CLAUDE_RE.test(basename(m[2]!))
  })
}

export async function claudeHasPane(
  target: TmuxKeysTarget,
  timeoutMs: () => number,
  captureExec: KeysCaptureExec = defaultKeysCaptureExec,
  processes: TtyProcesses = psOfTty,
): Promise<boolean> {
  const res = await captureExec(
    [...tmuxSocketArgs(target), 'display-message', '-p', '-t', target.paneTarget, '#{pane_in_mode} #{pane_tty}'],
    { timeoutMs: timeoutMs() },
  )
  // In copy mode the keys go to tmux, not to the program.
  const m = res.exitCode === 0 ? /^0 \/dev\/(\S+)$/.exec(res.stdout.trim()) : null
  return m !== null && claudeInForeground(await processes(m[1]!, timeoutMs()))
}
