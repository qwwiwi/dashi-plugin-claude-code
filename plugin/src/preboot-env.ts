// Preboot env resolution shared by server.ts and scripts/config-probe.ts.
// Plugin-spawned servers don't get an env block — the token may live in
// ${STATE_DIR}/.env. Real env wins over file values. The update guard runs the
// same code, so its verdict cannot drift from what the server does at boot.

import { readFileSync } from 'fs'
import { homedir } from 'os'
import { join, resolve } from 'path'

/**
 * State root used to find `.env` BEFORE loadConfig() can run. Matches the
 * default in config.ts (intentional duplicate). L6: homedir() for parity with
 * config.ts (handles unset $HOME on macOS/Linux + Windows USERPROFILE fallback).
 * A relative value resolves against the process cwd, as the server does.
 */
export function prebootStateDir(env: NodeJS.ProcessEnv): string {
  if (env.TELEGRAM_STATE_DIR) return env.TELEGRAM_STATE_DIR
  return join(homedir(), '.claude', 'channels', 'dashi-telegram-canary')
}

/** `${prebootStateDir}/.env`, the file loadEnvFile reads at boot. */
export function prebootEnvFile(env: NodeJS.ProcessEnv): string {
  return `${prebootStateDir(env)}/.env`
}

/** Raw KEY=value lines; fills only keys that are still unset. Missing file is a no-op. */
export function loadEnvFile(envFile: string, env: NodeJS.ProcessEnv): void {
  let raw: string
  try {
    raw = readFileSync(envFile, 'utf8')
  } catch {
    return
  }
  for (const line of raw.split('\n')) {
    const m = line.match(/^(\w+)=(.*)$/)
    if (!m) continue
    const key = m[1]
    const value = m[2]
    if (key === undefined || value === undefined) continue
    if (env[key] === undefined) env[key] = value
  }
}

/**
 * The config.json loadConfig reads: TELEGRAM_CONFIG_FILE, else
 * <TELEGRAM_STATE_DIR or the default state dir>/config.json. Relative paths
 * resolve against the process cwd (the launch workspace for the channel).
 */
export function configFilePath(env: { TELEGRAM_STATE_DIR?: string | undefined, TELEGRAM_CONFIG_FILE?: string | undefined }): string {
  const stateRoot = env.TELEGRAM_STATE_DIR
    ?? join(homedir(), '.claude', 'channels', 'dashi-telegram-canary')
  return env.TELEGRAM_CONFIG_FILE ?? join(stateRoot, 'config.json')
}

/**
 * What the server knows after its boot, for the scripts next to it: `<state>/.env`
 * is applied and both paths are absolute. `cwd` stands for the directory the
 * server was started in.
 */
export function bootEnv(
  env: NodeJS.ProcessEnv, cwd: string = process.cwd(),
): NodeJS.ProcessEnv & { TELEGRAM_STATE_DIR: string, TELEGRAM_CONFIG_FILE: string } {
  const settings: NodeJS.ProcessEnv = { ...env }
  loadEnvFile(resolve(cwd, prebootEnvFile(env)), settings)
  return {
    ...settings,
    TELEGRAM_STATE_DIR: resolve(cwd, prebootStateDir(settings)),
    TELEGRAM_CONFIG_FILE: resolve(cwd, configFilePath({ TELEGRAM_STATE_DIR: settings.TELEGRAM_STATE_DIR, TELEGRAM_CONFIG_FILE: settings.TELEGRAM_CONFIG_FILE })),
  }
}

/**
 * For the Claude Code hooks: fills an unset TELEGRAM_WEBHOOK_TOKEN from the same
 * `<state>/.env` the server reads at boot. Only that key. Only with an explicit
 * state directory: group-chat sessions are stripped of it on purpose and must
 * not pick up the owner's password from the default place. A relative directory
 * is relative to where Claude Code was started, not to where the session is now.
 */
export function loadHookPassword<T extends Record<string, string | undefined>>(env: T): T {
  if (env.TELEGRAM_WEBHOOK_TOKEN !== undefined || !env.TELEGRAM_STATE_DIR) return env
  const file: NodeJS.ProcessEnv = {}
  loadEnvFile(resolve(env.CLAUDE_PROJECT_DIR || '.', prebootEnvFile(env)), file)
  return file.TELEGRAM_WEBHOOK_TOKEN === undefined ? env : { ...env, TELEGRAM_WEBHOOK_TOKEN: file.TELEGRAM_WEBHOOK_TOKEN }
}
