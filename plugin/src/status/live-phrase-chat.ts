// Which chat shows the live phrase. One rule for the plugin and for the
// reminder hook (scripts/channel-reminder.ts), so they cannot disagree.

import { shouldLiveProgressForChat, shouldStreamForChat, type MultichatPolicy } from '../chats/policy-loader.js'
import { resolveDisplayRecipient, type AppConfig } from '../config.js'

const PRIVATE_CHAT_ID_RE = /^[1-9]\d*$/

/** Whether the verified recipient can see live steps under the chat policy. */
export function isLiveProgressChat(chatId: string, recipient: string | null, policy: MultichatPolicy | null): boolean {
  return chatId === recipient && PRIVATE_CHAT_ID_RE.test(chatId) && shouldLiveProgressForChat(policy, chatId)
}

/** Hooks may carry the session's chat while a reply goes to a different chat. */
export function isForeignLiveReply(chatId: string, toolName: string, toolInput: Record<string, unknown>): boolean {
  if (!/^mcp__dashi-channel__(reply|send_widget|send_component|update_component)$/.test(toolName)) return false
  const { chat_id: target, guest_query_id: guest } = toolInput
  return typeof guest === 'string' || (typeof target === 'string' && target !== chatId)
}

/** The one private chat that has the live phrase, or '' when nobody has it. */
export function livePhraseChat(config: AppConfig, policy: MultichatPolicy | null): string {
  if (config.live_phrase?.enabled !== true) return ''
  const chat = resolveDisplayRecipient(config).chat ?? ''
  return PRIVATE_CHAT_ID_RE.test(chat) && shouldStreamForChat(policy, chat) ? chat : ''
}
