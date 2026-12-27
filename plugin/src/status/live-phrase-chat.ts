// Which chat shows the live phrase. One rule for the plugin and for the
// reminder hook (scripts/channel-reminder.ts), so they cannot disagree.

import { shouldStreamForChat, type MultichatPolicy } from '../chats/policy-loader.js'
import { resolveDisplayRecipient, type AppConfig } from '../config.js'

const PRIVATE_CHAT_ID_RE = /^[1-9]\d*$/

/** The one private chat that has the live phrase, or '' when nobody has it. */
export function livePhraseChat(config: AppConfig, policy: MultichatPolicy | null): string {
  if (config.live_phrase?.enabled !== true) return ''
  const chat = resolveDisplayRecipient(config).chat ?? ''
  return PRIVATE_CHAT_ID_RE.test(chat) && shouldStreamForChat(policy, chat) ? chat : ''
}
