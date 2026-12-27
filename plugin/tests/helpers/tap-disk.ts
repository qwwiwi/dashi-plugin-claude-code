// A real disk for the update tap that can fail, hang or die at any step.
import { open, readdir, rename } from 'fs/promises'

import type { Disk } from '../../src/telegram/update-tap.js'

export const STEPS = ['readdir', 'open', 'write', 'sync', 'close', 'rename', 'renamed'] as const
export type Step = (typeof STEPS)[number]

/** `before` is awaited at every step; `name` is that of the file, without the dot of a draft. */
export function diskThat(before: (step: Step, name: string) => Promise<void> | void): Disk {
  const nameOf = (path: string): string => path.replace(/^.*\/\.?/, '')
  return {
    async readdir(dir) {
      await before('readdir', '')
      return await readdir(dir)
    },
    async open(path, flags, mode) {
      const name = nameOf(path)
      await before('open', name)
      const file = await open(path, flags, mode)
      return {
        writeFile: async (data) => { await before('write', name); await file.writeFile(data) },
        sync: async () => { await before('sync', name); await file.sync() },
        close: async () => { await file.close(); await before('close', name) },
      }
    },
    async rename(from, to) {
      await before('rename', nameOf(to))
      await rename(from, to)
      await before('renamed', nameOf(to))
    },
  }
}
