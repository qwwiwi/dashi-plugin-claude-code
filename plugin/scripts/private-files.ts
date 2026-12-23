// Writes to the private files of an installation (config.json, channel.env):
// one writer at a time, and a file is either the old one or the new one.
import { Database } from 'bun:sqlite'
import { randomBytes } from 'node:crypto'
import { chmodSync, closeSync, existsSync, fsyncSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

const LOCK_FILE = '.lifecycle.lock'
const LOCK_WAIT_MS = 60_000
/** What writeAtomic writes in a state directory, and the names it stages under. */
const OWN_FILE = /^(?:config\.json|channel\.env|display-defaults\.json|install\.json|channel\.mcp\.json|channel-wrapper\.sh|channel-[a-z0-9_-]+\.service)$/
const STAGED = /^(.+)\.tmp\.\d+\.[0-9a-f]{8}$/

/**
 * A run killed in the middle of writeAtomic leaves its staged copy behind, and
 * that of channel.env holds the bot token. Call it only under the lock: then no
 * such file belongs to a live run. A symlinked file is staged beside its target.
 */
function removeStaged(stateDir: string): void {
  const clean = (dir: string, own: (name: string) => boolean): void => {
    try {
      for (const name of readdirSync(dir)) {
        const target = STAGED.exec(name)?.[1]
        if (target !== undefined && own(target)) unlinkSync(join(dir, name))
      }
    } catch {
      console.error(`Leftover temporary files in ${dir} could not be removed; delete *.tmp.* there by hand`)
    }
  }
  clean(stateDir, (name) => OWN_FILE.test(name))
  for (const name of ['config.json', 'channel.env']) {
    const path = join(stateDir, name)
    const real = existsSync(path) ? realpathSync(path) : path
    clean(dirname(real), (staged) => staged === basename(real))
  }
}

/**
 * Runs `fn` while no other installer, updater or `doctor --fix` writes to this
 * state directory. Take it BEFORE reading what will be rewritten. The lock is
 * SQLite's own file lock: the system releases it when the process dies, so a
 * killed run never blocks the next one.
 */
export function withStateLock<T>(stateDir: string, fn: () => T): T {
  const path = join(stateDir, LOCK_FILE)
  const db = new Database(path, { create: true, readwrite: true })
  try {
    chmodSync(path, 0o600)
    db.exec(`PRAGMA busy_timeout = ${LOCK_WAIT_MS}`)
    try {
      db.exec('BEGIN EXCLUSIVE')
    } catch {
      throw new Error(`another installation step is still writing to ${stateDir}; try again when it is done`)
    }
    removeStaged(stateDir)
    return fn()
  } finally {
    db.close()
  }
}

/** Replaces the file as a whole through a private temporary file. False = it already had this content. */
export function writeAtomic(path: string, content: string, mode: number): boolean {
  const target = existsSync(path) ? realpathSync(path) : path // keep a symlinked file a symlink
  if (existsSync(target) && readFileSync(target, 'utf8') === content) {
    if ((statSync(target).mode & 0o777) !== mode) chmodSync(target, mode)
    return false
  }
  const tmp = `${target}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`
  const fd = openSync(tmp, 'wx', 0o600)
  try {
    writeFileSync(fd, content)
    fsyncSync(fd)
    closeSync(fd)
    chmodSync(tmp, mode)
    renameSync(tmp, target)
  } catch (error) {
    unlinkSync(tmp)
    throw error
  }
  return true
}

/** Copy beside the original, readable by the owner only from its first byte. Returns its path. */
export function backupPrivately(path: string, mode = 0o600): string {
  const backup = `${path}.bak.${new Date().toISOString().replaceAll(':', '-')}-${process.pid}`
  writeFileSync(backup, readFileSync(path), { mode: 0o600, flag: 'wx' })
  chmodSync(backup, mode)
  return backup
}
