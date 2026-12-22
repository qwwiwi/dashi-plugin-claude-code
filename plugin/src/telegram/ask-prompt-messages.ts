// The «Другое» prompt messages of one UI: what is on screen, what shutdown has
// to wait for, and the on-disk ids a crash or a kill leaves for the next start.
//
// The record holds every prompt message not yet confirmed deleted. A reply to a
// prompt of an earlier run is an ordinary message: only its id is kept.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'

import { atomicWriteInRoot, type AutonomyPaths } from '../autonomy/store.js'
import type { TelegramApi } from '../channel/tools.js'
import type { Logger } from '../log.js'

export const PROMPT_RECORD_FILE = 'ask-other-prompts.json'

const PromptRecordSchema = z.array(z.object({ chat_id: z.string(), message_id: z.number().int() }))
type PromptRecord = z.infer<typeof PromptRecordSchema>[number]

export interface PromptMessages {
  /** Note a prompt that reached the chat. */
  remember(chatId: string, messageId: number): void
  /** Delete a prompt message. Never rejects; a failure leaves it on record. */
  remove(chatId: string, messageId: number): Promise<void>
  /** Make `settled()` wait for this work. */
  track(work: Promise<void>): Promise<void>
  /** Resolves once nothing tracked is under way. */
  settled(): Promise<void>
  /** Delete what an earlier run left open. One attempt each. */
  removeEarlier(): Promise<void>
}

export function createPromptMessages(deps: {
  telegramApi: TelegramApi
  log: Logger
  /** State root for the record; without it nothing survives the process. */
  paths: AutonomyPaths | undefined
}): PromptMessages {
  const { telegramApi, log, paths } = deps
  const recorded = new Map<string, PromptRecord>()
  const keyOf = (chatId: string, messageId: number): string => `${chatId}:${messageId}`

  function load(): PromptRecord[] {
    if (paths === undefined) return []
    try {
      return PromptRecordSchema.parse(
        JSON.parse(readFileSync(join(paths.root, PROMPT_RECORD_FILE), 'utf8')),
      )
    } catch (err) {
      if ((err as { code?: unknown }).code !== 'ENOENT') {
        log.warn('ask_user_question prompt record unreadable', {
          error: err instanceof Error ? err.message : String(err),
        })
      }
      return []
    }
  }

  function save(): void {
    if (paths === undefined) return
    try {
      atomicWriteInRoot(paths, PROMPT_RECORD_FILE, JSON.stringify([...recorded.values()]))
    } catch (err) {
      log.warn('ask_user_question prompt record not saved', {
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  const earlier = load()
  for (const r of earlier) recorded.set(keyOf(r.chat_id, r.message_id), r)

  const inFlight = new Set<Promise<void>>()
  function track(work: Promise<void>): Promise<void> {
    inFlight.add(work)
    const done = (): void => { inFlight.delete(work) }
    void work.then(done, done)
    return work
  }

  function forget(chatId: string, messageId: number): void {
    if (recorded.delete(keyOf(chatId, messageId))) save()
  }

  // A failure (already deleted, no rights, network) only leaves the client's
  // reply panel behind.
  function remove(chatId: string, messageId: number): Promise<void> {
    return track((async () => {
      try {
        await telegramApi.deleteMessage(chatId, messageId)
        forget(chatId, messageId)
      } catch (err) {
        log.warn('ask_user_question other prompt delete failed', {
          chat_id: chatId,
          message_id: messageId,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    })())
  }

  return {
    remember(chatId, messageId) {
      recorded.set(keyOf(chatId, messageId), { chat_id: chatId, message_id: messageId })
      save()
    },
    remove,
    track,
    async settled() {
      while (inFlight.size > 0) await Promise.allSettled([...inFlight])
    },
    async removeEarlier() {
      await Promise.all(earlier.splice(0).map(async r => {
        await remove(r.chat_id, r.message_id)
        // An old message may be undeletable for good: do not keep it forever.
        forget(r.chat_id, r.message_id)
      }))
    },
  }
}
