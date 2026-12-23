#!/usr/bin/env bun
// What the owner sees by default: the terminal mirror and the live progress
// message, both in the owner's private chat.
//
// The runtime schema keeps both OFF (the mirror shows the terminal, so code
// that merely imports the plugin must not switch it on). Installations get them
// through explicit config keys written here:
//   - scripts/render-install.ts uses the pure functions for a new config and
//     for a rerun over an existing one;
//   - update.sh and `doctor --fix` run the CLI over an installed state dir.
//
// Rules: only ABSENT keys are added, an explicit value always wins; the config
// is backed up before a change; a second run changes nothing. The bearer token
// of the local webhook is created when missing, because without it every hook
// event is refused and the live message stays empty. It is never printed, and
// channel.env is never copied (it holds the bot token).
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

import { probeInstallation } from './config-probe.js'

type Block = Record<string, unknown>
const isBlock = (v: unknown): v is Block => v !== null && typeof v === 'object' && !Array.isArray(v)

export interface FillResult {
  config: Block
  /** Dotted names of the keys that were added. */
  added: string[]
}

/** Adds the absent display keys; never changes a present one. */
export function fillDisplayDefaults(input: Block): FillResult {
  const config = { ...input }
  const added: string[] = []
  const add = (block: string, key: string): void => {
    const current = config[block]
    if (current !== undefined && !isBlock(current)) return // malformed: the runtime names it
    if (current?.[key] !== undefined) return
    config[block] = { ...current, [key]: true }
    added.push(`${block}.${key}`)
  }
  const live = config.live_progress
  // `with_mirror: false` means «one display at a time», and such a mirror goes
  // to the first chat of the list, private or not: not ours to switch on.
  if (!(isBlock(live) && live.with_mirror === false)) add('tmux_mirror', 'enabled')
  add('live_progress', 'enabled')
  add('live_progress', 'with_mirror')
  return { config, added }
}

const TOKEN_LINE = /^[ \t]*(?:export[ \t]+)?TELEGRAM_WEBHOOK_TOKEN=(.*)$/m

/** channel.env text with a webhook token, or null when it already has one. */
export function withWebhookToken(envText: string): string | null {
  const line = `TELEGRAM_WEBHOOK_TOKEN=${randomBytes(32).toString('hex')}`
  const found = TOKEN_LINE.exec(envText)
  if (found !== null) return /^(?:''|"")?\s*(?:#.*)?$/.test(found[1]!) ? envText.replace(TOKEN_LINE, () => line) : null
  const head = envText === '' || envText.endsWith('\n') ? envText : `${envText}\n`
  return `${head}\n# Local password between the Claude Code hooks and the plugin (created automatically).\n${line}\n`
}

function writeAtomic(path: string, content: string, mode: number): void {
  const target = realpathSync(path) // keep a symlinked file a symlink
  const tmp = `${target}.tmp.${process.pid}`
  writeFileSync(tmp, content, { mode })
  chmodSync(tmp, mode)
  renameSync(tmp, target)
}

function backupName(path: string): string {
  return `${path}.bak.${new Date().toISOString().replaceAll(':', '-')}-${process.pid}`
}

/** CLI: `--state-dir <abs> [--hooks]`. Exit 0 done (also when nothing was needed), 1 refused. */
function main(argv: string[]): number {
  const at = argv.indexOf('--state-dir')
  const stateDir = at >= 0 ? argv[at + 1] ?? '' : ''
  if (!isAbsolute(stateDir)) { console.error('display-defaults: --state-dir <absolute path> required'); return 1 }
  // The runtime's own verdict on this installation; it also refuses to touch
  // files of another account.
  const probe = probeInstallation(stateDir)
  if (!probe.ok) { console.error(`display-defaults: ${probe.detail}; nothing changed`); return 1 }
  const meta = JSON.parse(readFileSync(join(stateDir, 'install.json'), 'utf8')) as { agent: string, settings: string, stateDir: string, envFile: string }

  if (probe.displayChat === null) {
    console.log('Terminal mirror and live progress not switched on: the private chat they would use is not the first owner. '
      + 'Set owner_chat_ids to your own Telegram ID in config.json (and keep that ID in allowed_chat_ids), then run this again.')
  } else if (existsSync(probe.configPath)) {
    const current = JSON.parse(readFileSync(probe.configPath, 'utf8')) as Block
    const { config, added } = fillDisplayDefaults(current)
    if (added.length > 0) {
      const backup = backupName(probe.configPath)
      copyFileSync(probe.configPath, backup)
      chmodSync(backup, 0o600)
      writeAtomic(probe.configPath, `${JSON.stringify(config, null, 2)}\n`, statSync(probe.configPath).mode & 0o777)
      console.log(`Switched on by default in ${probe.configPath}: ${added.join(', ')} (backup: ${backup})`)
    } else console.log('Terminal mirror and live progress: your settings are kept as they are')
  }

  const envText = withWebhookToken(readFileSync(meta.envFile, 'utf8'))
  if (envText !== null) {
    writeAtomic(meta.envFile, envText, 0o600)
    console.log(`Created TELEGRAM_WEBHOOK_TOKEN in ${meta.envFile} (not shown)`)
  }

  if (argv.includes('--hooks')) {
    const backup = existsSync(meta.settings) ? backupName(meta.settings) : null
    if (backup !== null) copyFileSync(meta.settings, backup)
    const host = probe.webhookHost === '::1' ? '[::1]' : probe.webhookHost
    const child = spawnSync('bash', [join(import.meta.dir, 'install-hooks.sh'), '--settings', meta.settings, '--chat-id', probe.chat,
      '--webhook-url', `http://${host}:${probe.webhookPort}/hooks/agent`, '--agent-id', meta.agent],
    { env: { ...process.env, TELEGRAM_STATE_DIR: meta.stateDir, TELEGRAM_CONFIG_FILE: probe.configPath }, stdio: ['ignore', 'inherit', 'inherit'] })
    if (child.status !== 0) { console.error('display-defaults: hook registration failed'); return 1 }
    // A second run changes nothing: do not pile up identical backups of our own.
    if (backup !== null && readFileSync(backup).equals(readFileSync(meta.settings))) unlinkSync(backup)
  }
  return 0
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2))
