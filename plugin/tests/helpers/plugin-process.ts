import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { readProcess } from '../../src/telegram/pid-inspect.js'

/** A live process with the command line of the plugin that takes no system lock: an old version. */
export function spawnOldPlugin(dir: string): ReturnType<typeof Bun.spawn> {
  const src = join(dir, 'old-plugin', 'src')
  mkdirSync(src, { recursive: true })
  writeFileSync(join(src, 'server.ts'), 'await new Promise((r) => setTimeout(r, 30000))')
  const child = Bun.spawn({ cmd: [process.execPath, join(src, 'server.ts')], stdio: ['ignore', 'ignore', 'ignore'] })
  // For a moment after the spawn the system shows no command line yet.
  for (let i = 0; i < 500 && readProcess(child.pid) === undefined; i++) Bun.sleepSync(2)
  return child
}
