#!/usr/bin/env bun
// What the owner sees by default: the terminal mirror and the live progress
// message, both in the owner's private chat.
//
// The runtime schema keeps both OFF (the mirror shows the terminal, so code
// that merely imports the plugin must not switch it on). Installations get them
// through explicit config keys written here:
//   - scripts/render-install.ts uses the pure functions for a new config and
//     for a rerun over an existing one;
//   - update.sh and `doctor --fix` run the CLI over an installed state dir;
//   - the first update from 1.5.1 is run by the old update.sh, which knows only
//     install-hooks.sh: that script hands over to this CLI once.
//
// Rules: only ABSENT keys are added, an explicit value always wins; only for a
// verified owner (resolveDisplayRecipient in src/config.ts); the config is
// backed up before a change; a second run changes nothing. What was added is
// recorded, so `--undo` restores the state from before (run it before going
// back to an older version). The bearer token of the local webhook is created
// when the launcher gives none, because without it every hook event is refused
// and the live message stays empty. It is never printed, and channel.env is
// never copied (it holds the bot token).
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { probeInstallation } from './config-probe.js'
import { backupPrivately, withStateLock, writeAtomic } from './private-files.js'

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
  const mirror = config.tmux_mirror
  // `with_mirror: false` means «one display at a time»: the mirror is not added
  // to it, and next to a mirror that is on the live message would stop it.
  const oneDisplay = isBlock(live) && live.with_mirror === false
  if (!oneDisplay) add('tmux_mirror', 'enabled')
  if (!(oneDisplay && isBlock(mirror) && mirror.enabled === true)) add('live_progress', 'enabled')
  add('live_progress', 'with_mirror')
  return { config, added }
}

const RECORD_FILE = 'display-defaults.json'

/** Keys this installation got from us and not from the owner; [] when nothing is recorded. */
function recordedKeys(stateDir: string): string[] {
  const path = join(stateDir, RECORD_FILE)
  if (!existsSync(path)) return []
  const added = (JSON.parse(readFileSync(path, 'utf8')) as { added?: unknown }).added
  return Array.isArray(added) ? added.filter((key): key is string => typeof key === 'string') : []
}

/** Remembers what was absent before. Written before the config, so a killed run can still be undone. */
export function recordDisplayDefaults(stateDir: string, added: string[]): void {
  const all = [...new Set([...recordedKeys(stateDir), ...added])]
  writeAtomic(join(stateDir, RECORD_FILE), `${JSON.stringify({ version: 1, added: all }, null, 2)}\n`, 0o600)
}

/** Takes out the recorded keys that still hold our value; a value the owner changed stays. */
export function removeDisplayDefaults(input: Block, added: readonly string[]): Block {
  const config = { ...input }
  for (const name of added) {
    const [block = '', key = ''] = name.split('.')
    const current = config[block]
    if (!isBlock(current) || current[key] !== true) continue
    const { [key]: _ours, ...rest } = current
    if (Object.keys(rest).length > 0) config[block] = rest
    else delete config[block]
  }
  return config
}

/** The exact line that names the owner, for every place that has to ask for it. */
export function ownerChatHint(configPath: string, reason: 'ambiguous-owner' | 'owner-chat-not-allowed', owner = '<your Telegram user ID>'): string {
  return reason === 'ambiguous-owner'
    ? `several people may use this bot and the config does not say whose terminal it is: add the line "owner_chat_ids": [${owner}] to ${configPath}`
    : `the private chat of the owner is not allowed: add ${owner} to "allowed_chat_ids" in ${configPath} (or to TELEGRAM_ALLOWED_CHAT_IDS in channel.env when it is set there)`
}

const TOKEN_LINE = /^([ \t]*(?:export[ \t]+)?TELEGRAM_WEBHOOK_TOKEN=)(.*)$/gm

/** channel.env text with a webhook token, or null when it already has one. */
export function withWebhookToken(envText: string): string | null {
  const token = randomBytes(32).toString('hex')
  const last = [...envText.matchAll(TOKEN_LINE)].at(-1) // the shell takes the last assignment
  if (last !== undefined) {
    const empty = /^(?:''|"")?(\s*(?:#.*)?)$/.exec(last[2]!)
    if (empty === null) return null
    return `${envText.slice(0, last.index)}${last[1]}${token}${empty[1]}${envText.slice(last.index + last[0].length)}`
  }
  const head = envText === '' || envText.endsWith('\n') ? envText : `${envText}\n`
  return `${head}\n# Local password between the Claude Code hooks and the plugin (created automatically).\nTELEGRAM_WEBHOOK_TOKEN=${token}\n`
}

interface Run {
  stateDir: string
  settings: string | undefined
  hooks: boolean
  undo: boolean
}

/** Rewrites config.json with a private backup; nothing happens when the content is the same. */
function saveConfig(path: string, config: Block): string {
  const backup = backupPrivately(path)
  writeAtomic(path, `${JSON.stringify(config, null, 2)}\n`, statSync(path).mode & 0o777)
  return backup
}

/** The chat our hooks in this settings file report to; null when there are none. Throws on broken JSON. */
function registeredChat(settings: string): string | null {
  const text = existsSync(settings) ? readFileSync(settings, 'utf8') : ''
  if (text.trim() === '') return null
  JSON.parse(text)
  return /TELEGRAM_HOOK_CHAT_ID='(-?\d+)'/.exec(text)?.[1] ?? null
}

/** Everything below runs under the lock of the state directory. */
function apply(run: Run): number {
  // The runtime's own verdict on this installation; it also refuses to touch
  // files of another account.
  const probe = probeInstallation(run.stateDir)
  if (!probe.ok) { console.error(`display-defaults: ${probe.detail}; nothing changed`); return 1 }
  const meta = JSON.parse(readFileSync(join(run.stateDir, 'install.json'), 'utf8')) as { agent: string, settings: string, stateDir: string, envFile: string }
  const recipient = probe.displays.recipient
  const settings = run.settings ?? meta.settings
  let chat = recipient.chat
  let hooks = run.hooks

  if (run.undo) {
    // The record goes last: a run that failed half-way can be repeated.
    const added = recordedKeys(run.stateDir)
    if (!existsSync(join(run.stateDir, RECORD_FILE))) { console.log('Nothing to undo: this installation has no record of settings switched on automatically'); return 0 }
    const current = existsSync(probe.configPath) ? JSON.parse(readFileSync(probe.configPath, 'utf8')) as Block : {}
    const restored = removeDisplayDefaults(current, added)
    if (!isDeepStrictEqual(restored, current)) {
      const backup = saveConfig(probe.configPath, restored)
      console.log(`Taken out of ${probe.configPath}: ${added.join(', ')} (backup: ${backup})`)
    }
    // With an unclear owner the hooks keep the chat they already report to.
    chat ??= registeredChat(settings)
    hooks = chat !== null && existsSync(settings)
  } else {
    if (recipient.chat === null) {
      // No password and no hooks either: they would report to whoever comes first in the list.
      console.log(`Terminal mirror, live progress and hooks not switched on, what is there stays as it is: ${ownerChatHint(probe.configPath, recipient.reason)}, then run this again.`)
      return 0
    }
    if (existsSync(probe.configPath)) {
      const { config, added } = fillDisplayDefaults(JSON.parse(readFileSync(probe.configPath, 'utf8')) as Block)
      recordDisplayDefaults(run.stateDir, added)
      if (added.length > 0) {
        const backup = saveConfig(probe.configPath, config)
        console.log(`Switched on by default in ${probe.configPath}: ${added.join(', ')} (backup: ${backup})`)
      } else console.log('Terminal mirror and live progress: your settings are kept as they are')
    }

    // The launcher may get the password from elsewhere (a sourced file, <state>/.env): then it stays.
    const envText = probe.webhookToken ? null : withWebhookToken(readFileSync(meta.envFile, 'utf8'))
    if (envText !== null) {
      writeAtomic(meta.envFile, envText, 0o600)
      console.log(`Created TELEGRAM_WEBHOOK_TOKEN in ${meta.envFile} (not shown)`)
    }
  }

  if (hooks && chat !== null) {
    const backup = existsSync(settings) ? backupPrivately(settings) : null
    const host = probe.webhookHost === '::1' ? '[::1]' : probe.webhookHost
    const child = spawnSync('bash', [join(import.meta.dir, 'install-hooks.sh'), '--settings', settings, '--chat-id', chat,
      '--webhook-url', `http://${host}:${probe.webhookPort}/hooks/agent`, '--agent-id', meta.agent],
    { env: { ...process.env, DASHI_DISPLAY_DEFAULTS: 'skip', TELEGRAM_STATE_DIR: meta.stateDir, TELEGRAM_CONFIG_FILE: probe.configPath }, stdio: ['ignore', 'inherit', 'inherit'] })
    if (child.status !== 0) { console.error('display-defaults: hook registration failed'); return 1 }
    // A second run changes nothing: do not pile up identical backups of our own.
    if (backup !== null && readFileSync(backup).equals(readFileSync(settings))) unlinkSync(backup)
  }
  if (run.undo) unlinkSync(join(run.stateDir, RECORD_FILE))
  return 0
}

/**
 * CLI: `--state-dir <abs> [--hooks] [--settings <abs>]`, or `--undo` in place of `--hooks`.
 * Exit 0 done (also when nothing was needed), 1 refused or failed.
 */
function main(argv: string[]): number {
  const value = (flag: string): string | undefined => { const at = argv.indexOf(flag); return at >= 0 ? argv[at + 1] ?? '' : undefined }
  const stateDir = value('--state-dir') ?? ''
  const settings = value('--settings')
  if (!isAbsolute(stateDir)) { console.error('display-defaults: --state-dir <absolute path> required'); return 1 }
  if (settings !== undefined && !isAbsolute(settings)) { console.error('display-defaults: --settings needs an absolute path'); return 1 }
  // Another account's directory: no lock file there either, the probe says why.
  const uid = process.geteuid?.()
  const foreign = !existsSync(stateDir) || (uid !== undefined && statSync(stateDir).uid !== uid)
  const run: Run = { stateDir, settings, hooks: argv.includes('--hooks'), undo: argv.includes('--undo') }
  if (foreign) { const probe = probeInstallation(stateDir); console.error(`display-defaults: ${probe.ok ? 'the state directory belongs to another account' : probe.detail}; nothing changed`); return 1 }
  try {
    return withStateLock(stateDir, () => apply(run))
  } catch (error: unknown) {
    // A parser message can quote the file: name only our own errors and file-system ones.
    console.error(`display-defaults: ${error instanceof SyntaxError ? 'a JSON file of this installation cannot be read' : error instanceof Error ? error.message : 'unknown error'}`)
    return 1
  }
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2))
