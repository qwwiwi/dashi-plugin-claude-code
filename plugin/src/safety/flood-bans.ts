// Flood bans: one deadline per bot, method and chat.
//
// Every 429 of any call is noted here, every call asks here first. A deadline
// is only ever extended: the answer to a call that was already on its way must
// not shorten a longer ban. The list is saved, so a restart does not call into
// a ban it has forgotten. A list that cannot be saved is obeyed from memory
// and saved by a later call.

import { readFileSync } from 'node:fs'

import { z } from 'zod'

import type { Logger } from '../log.js'
import { writeFileAtomic } from '../state/store.js'

// An absurd retry_after or a damaged file must not silence a chat for ever.
// Far above any ban seen (hours), so a real one is honoured in full.
export const MAX_BAN_S = 30 * 24 * 60 * 60

// [key, saved at, until], both epoch ms.
const FileSchema = z.array(z.tuple([z.string(), z.number(), z.number()]))

export interface FloodBansOptions {
  now?: () => number
  /** Absent: in memory only. */
  file?: string
  /** A ban belongs to the bot, not to the folder. */
  botId?: string
  log?: Logger
}

export class FloodBans {
  private readonly until = new Map<string, number>()
  private readonly now: () => number
  private unsaved = false

  constructor(private readonly o: FloodBansOptions = {}) {
    this.now = o.now ?? ((): number => Date.now())
    if (o.file === undefined) return
    try {
      for (const [key, savedAt, until] of FileSchema.parse(JSON.parse(readFileSync(o.file, 'utf8')))) {
        if (until - savedAt > MAX_BAN_S * 1000) continue // never written: damaged
        // The clock may have been ahead when this was saved: count from now.
        this.until.set(key, Math.min(savedAt, this.now()) + until - savedAt)
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.warn('not readable, starting without it', err)
    }
  }

  /** Epoch ms of the end of the last known ban; 0 when there was none. */
  untilMs(method: string, chatId: string): number {
    if (this.unsaved) this.save()
    return this.until.get(this.key(method, chatId)) ?? 0
  }

  leftMs(method: string, chatId: string): number {
    return Math.max(0, this.untilMs(method, chatId) - this.now())
  }

  note(method: string, chatId: string, retryAfterS: number): void {
    const key = this.key(method, chatId)
    const until = this.now() + retryAfterS * 1000
    if (until <= (this.until.get(key) ?? 0)) return
    this.until.set(key, until)
    this.save()
  }

  private key(method: string, chatId: string): string {
    return `${this.o.botId ?? ''}:${method}:${chatId}`
  }

  private save(): void {
    if (this.o.file === undefined) return
    const now = this.now()
    const rows = [...this.until].filter(([, until]) => until > now).map(([key, until]) => [key, now, until])
    try {
      writeFileAtomic(this.o.file, JSON.stringify(rows))
      this.unsaved = false
    } catch (err) {
      if (!this.unsaved) this.warn('not saved, will be tried again', err)
      this.unsaved = true
    }
  }

  private warn(what: string, err: unknown): void {
    this.o.log?.warn(`flood bans: ${what}`, { error: err instanceof Error ? err.message : String(err) })
  }
}
