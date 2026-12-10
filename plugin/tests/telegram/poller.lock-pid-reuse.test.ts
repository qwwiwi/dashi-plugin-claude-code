// PID reuse after a reboot: bot.pid kept a pid that now belongs to another
// process (06.12 and 09.12.2026: another agent's channel server got the same
// number), so the lock looked live and the agent lost Telegram. The lock now
// records the boot id; a lock from an earlier boot is stale whatever its pid.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import type { StatePaths } from '../../src/config.js'
import {
  acquireWithHooks,
  currentBootId,
  isPreviousBoot,
  readLock,
  tokenLock,
  type AcquireHooks,
} from '../../src/telegram/poller.js'

const NOW = '11111111-2222-3333-4444-555555555555'
const OLD = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'

let dir: string
let lockPath: string
let bootIdPath: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lock-reuse-'))
  lockPath = join(dir, 'bot.pid')
  bootIdPath = join(dir, 'boot_id')
  writeFileSync(bootIdPath, `${NOW}\n`)
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('isPreviousBoot / readLock', () => {
  test('same boot id: not stale', () => {
    expect(isPreviousBoot(NOW, bootIdPath)).toBe(false)
  })

  test('other boot id: stale, no clock involved', () => {
    expect(isPreviousBoot(OLD, bootIdPath)).toBe(true)
  })

  test('current boot id unreadable: conservative, not stale', () => {
    expect(isPreviousBoot(OLD, join(dir, 'missing'))).toBe(false)
  })

  test('legacy (empty), partial or malformed boot id: never stale', () => {
    expect(isPreviousBoot('', bootIdPath)).toBe(false)
    expect(isPreviousBoot(OLD.slice(0, 20), bootIdPath)).toBe(false)
    expect(isPreviousBoot('boot-old', bootIdPath)).toBe(false)
  })

  test('readLock takes pid and boot id from one read', () => {
    writeFileSync(lockPath, `123\n${OLD}\n`)
    expect(readLock(lockPath)).toEqual({ pid: 123, bootId: OLD })
    writeFileSync(lockPath, '456')
    expect(readLock(lockPath)).toEqual({ pid: 456, bootId: '' })
    expect(Number.isNaN(readLock(join(dir, 'none')).pid)).toBe(true)
  })
})

describe('acquireWithHooks across a reboot', () => {
  const paths = (): StatePaths => ({ pid: lockPath }) as unknown as StatePaths

  type CountingHooks = AcquireHooks & { created: number; unlinked: number }

  function hooks(over: Partial<AcquireHooks>): CountingHooks {
    const h: CountingHooks = {
      created: 0,
      unlinked: 0,
      tryExclusiveCreate: (): boolean => {
        // first call = fast path on an existing lock (EEXIST), later = success
        h.created++
        return h.created > 1
      },
      readPidFile: () => 4242,
      unlinkLock: () => {
        h.unlinked++
      },
      pidAlive: () => true,
      selfPid: 1000,
      ...over,
    }
    return h
  }

  test('live pid from an earlier boot: lock is taken over', () => {
    const h = hooks({ isPreviousBoot: () => true })
    expect(acquireWithHooks(paths(), h)).toBe(true)
    expect(h.unlinked).toBe(1)
  })

  test('live genuine holder of this boot: still refused', () => {
    const h = hooks({ isPreviousBoot: () => false })
    expect(acquireWithHooks(paths(), h)).toBe(false)
    expect(h.unlinked).toBe(0)
  })

  test('own pid in a lock from an earlier boot: rewritten, not trusted', () => {
    const h = hooks({ readPidFile: () => 1000, isPreviousBoot: () => true })
    expect(acquireWithHooks(paths(), h)).toBe(true)
    expect(h.unlinked).toBe(1)
  })

  test('own pid in a lock of this boot: no-op success', () => {
    const h = hooks({ readPidFile: () => 1000, isPreviousBoot: () => false })
    expect(acquireWithHooks(paths(), h)).toBe(true)
    expect(h.unlinked).toBe(0)
  })

  test('pid and boot id come from one snapshot (review r6)', () => {
    // readLock is used instead of readPidFile: the snapshot decides both
    let reads = 0
    const h = hooks({
      readLock: () => {
        reads++
        return { pid: 1000, bootId: 'snap' }
      },
      readPidFile: () => {
        throw new Error('must not be called when readLock exists')
      },
      isPreviousBoot: (id) => id === 'snap',
    })
    expect(acquireWithHooks(paths(), h)).toBe(true)
    expect(reads).toBe(1)
    expect(h.unlinked).toBe(1)
  })

  test('old-boot lock with own pid that cannot be unlinked: refused (it would stay stale for others)', () => {
    const h = hooks({
      readPidFile: () => 1000,
      isPreviousBoot: () => true,
      unlinkLock: () => {
        throw Object.assign(new Error('ro'), { code: 'EROFS' })
      },
    })
    expect(acquireWithHooks(paths(), h)).toBe(false)
  })

  test('old-boot lock of a foreign pid that cannot be unlinked: refused', () => {
    const h = hooks({
      isPreviousBoot: () => true,
      unlinkLock: () => {
        throw Object.assign(new Error('ro'), { code: 'EROFS' })
      },
    })
    expect(acquireWithHooks(paths(), h)).toBe(false)
  })

  test('own pid, old boot id, current boot id unreadable: rewritten, not trusted (review r8)', () => {
    const h = hooks({
      readLock: () => ({ pid: 1000, bootId: OLD }),
      isPreviousBoot: () => false, // current id unreadable
      bootId: () => '',
    })
    expect(acquireWithHooks(paths(), h)).toBe(true)
    expect(h.unlinked).toBe(1)
  })

  test('own pid with the current boot id: no-op success', () => {
    const h = hooks({
      readLock: () => ({ pid: 1000, bootId: NOW }),
      isPreviousBoot: () => false,
      bootId: () => NOW,
    })
    expect(acquireWithHooks(paths(), h)).toBe(true)
    expect(h.unlinked).toBe(0)
  })

  test('no hook (old callers): previous behaviour', () => {
    const h = hooks({})
    expect(acquireWithHooks(paths(), h)).toBe(false)
  })
})

describe('real lock on disk', () => {
  test('acquire writes pid and the current boot id', () => {
    const paths = { pid: lockPath } as unknown as StatePaths
    expect(tokenLock.acquire(paths)).toBe(true)
    const [pidLine, bootLine] = readFileSync(lockPath, 'utf8').split('\n')
    expect(Number.parseInt(pidLine ?? '', 10)).toBe(process.pid)
    expect(bootLine).toBe(currentBootId() ?? '')
  })

  test('lock of a live foreign pid from an earlier boot is taken over', () => {
    // our parent is alive; the boot id is not ours
    writeFileSync(lockPath, `${process.ppid}\n${OLD}\n`)
    const paths = { pid: lockPath } as unknown as StatePaths
    expect(tokenLock.acquire(paths)).toBe(true)
    expect(Number.parseInt(readFileSync(lockPath, 'utf8'), 10)).toBe(process.pid)
  })

  test('legacy pid-only lock of a live foreign pid is refused (as before)', () => {
    writeFileSync(lockPath, String(process.ppid))
    const old = new Date(Date.now() - 3_600_000)
    utimesSync(lockPath, old, old)
    const paths = { pid: lockPath } as unknown as StatePaths
    expect(tokenLock.acquire(paths)).toBe(false)
  })

  test('lock of a live foreign pid from this boot is refused', () => {
    writeFileSync(lockPath, `${process.ppid}\n${currentBootId() ?? ''}\n`)
    const paths = { pid: lockPath } as unknown as StatePaths
    expect(tokenLock.acquire(paths)).toBe(false)
  })
})
