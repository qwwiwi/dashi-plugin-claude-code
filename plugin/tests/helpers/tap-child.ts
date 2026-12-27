// A process that dies by SIGKILL at one step of the disk, while a batch with a
// private message is half handled. Arguments: state root, folder, step.
import { appendFileSync } from 'fs'
import { join } from 'path'
import type { Bot } from 'grammy'
import type { Update } from 'grammy/types'

import { getStatePaths, loadConfig } from '../../src/config.js'
import { createLogger } from '../../src/log.js'
import { TelegramPoller } from '../../src/telegram/poller.js'
import { startUpdateTap } from '../../src/telegram/update-tap.js'
import { diskThat } from './tap-disk.js'

const [root = '', updates = '', step = ''] = process.argv.slice(2)
const env = { TELEGRAM_BOT_TOKEN: '123456789:AAH-fake_test_token_with_at_least_thirty_chars', TELEGRAM_ALLOWED_USER_IDS: '164795011', TELEGRAM_STATE_DIR: root }
const config = loadConfig(env)
const log = createLogger('child')
const batch = JSON.parse(updates) as Update[]

let lastBegun = (): void => {}
const begun = new Promise<void>((resolve) => { lastBegun = resolve })
const disk = diskThat(async (at, name) => {
  if (at !== step || (at === 'readdir' ? !started : !name.endsWith('-1.json'))) return
  await begun // the private message before it is handed over, and noted
  process.kill(process.pid, 'SIGKILL')
  await new Promise(() => {})
})
let started = false
const tap = await startUpdateTap(config, log, { disk })
started = true
const poller = new TelegramPoller({
  bot: {} as Bot, config, statePaths: getStatePaths(config, env), log, ...(tap !== undefined ? { tap } : {}),
  onUpdate: async (update) => {
    appendFileSync(join(root, 'handed.log'), `${update.update_id}\n`)
    if (update.update_id !== batch.at(-1)?.update_id) return
    lastBegun()
    await new Promise(() => {})
  },
}, { getUpdates: async () => batch })
await poller.pollOnce()
