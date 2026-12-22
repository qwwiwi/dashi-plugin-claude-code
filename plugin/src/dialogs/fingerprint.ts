// Fingerprint of a dialog on the screen: the same dialog gives the same value
// on every capture, another dialog gives another. A press from Telegram is
// applied only while the fingerprint taken at that moment equals the one the
// card was made for.
//
// The caller decides what goes in (pane, kind, title, option labels) and what
// stays out (cursor position, counters).

import { createHash } from 'crypto'

export function fingerprintOf(parts: ReadonlyArray<string>): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32)
}
