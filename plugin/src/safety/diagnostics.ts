// What may be kept and logged about an update that failed. With config.update_tap
// the plugin gets more of what other people write, so dead-letter keeps only the
// private chat of the owner whole, and the log gets codes: the text of an error
// may quote what it failed on. Without the key nothing changes.

import { BotError, GrammyError } from 'grammy'

import { resolveVerifiedOwnerIds, type AppConfig } from '../config.js'

type Config = Pick<AppConfig, 'allowed_user_ids' | 'owner_chat_ids' | 'update_tap'>

// The names of the runtime and of our libraries. Any other name is not a code.
const NAMES: ReadonlySet<string> = new Set([
  'AbortError', 'HttpError', 'McpError', 'RangeError', 'ReferenceError', 'SyntaxError', 'TimeoutError', 'TypeError', 'ZodError',
])

/** May a failed update or album of this chat be kept with its texts and names? */
export function mayKeepWhole(config: Config, chatId: string | number): boolean {
  return config.update_tap === undefined || resolveVerifiedOwnerIds(config).some((id) => String(id) === String(chatId))
}

/** A fixed word for an error, never its text. */
export function errorCode(err: unknown): string {
  const cause = err instanceof BotError ? err.error : err
  if (cause instanceof GrammyError) return `Telegram ${cause.error_code}`
  if (!(cause instanceof Error)) return 'not readable'
  if ('code' in cause && typeof cause.code === 'string' && /^E[A-Z0-9_]{2,40}$/.test(cause.code)) return cause.code
  return NAMES.has(cause.name) ? cause.name : 'Error'
}

/** The error as the log may have it. */
export function errorForLog(config: Config, err: unknown): string {
  if (config.update_tap !== undefined) return errorCode(err)
  return err instanceof Error ? err.message : String(err)
}
