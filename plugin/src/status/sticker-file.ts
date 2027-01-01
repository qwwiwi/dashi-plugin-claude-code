// The file of the `live_phrase.sticker` setting. It is read once, at start:
// what is checked here is what gets uploaded, the path is never opened again.

import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs'
import { extname, isAbsolute } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { z } from 'zod'

// An animated sticker is Lottie JSON, gzipped. The bound keeps a small file
// from unpacking into all the memory there is.
const MAX_TGS_JSON_BYTES = 4 * 1024 * 1024
const LottieSchema = z.object({ layers: z.array(z.unknown()) })
const EBML_HEADER = Buffer.from([0x1a, 0x45, 0xdf, 0xa3])

interface StickerType {
  maxBytes: number
  holds: (bytes: Buffer) => boolean
}

const TYPES: ReadonlyMap<string, StickerType> = new Map<string, StickerType>([
  ['.tgs', { maxBytes: 64 * 1024, holds: isLottie }],
  ['.webp', {
    maxBytes: 512 * 1024,
    holds: (b) => b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP',
  }],
  ['.webm', { maxBytes: 256 * 1024, holds: (b) => b.subarray(0, EBML_HEADER.length).equals(EBML_HEADER) }],
])

/** The checked content of the file and the name it is uploaded under. */
export interface StickerFile {
  bytes: Buffer
  filename: string
}

/** The sticker, or why there is none. The reason never holds the path or any content. */
export function readStickerFile(path: string): StickerFile | { problem: string } {
  if (!isAbsolute(path)) return { problem: 'not an absolute path' }
  const ext = extname(path).toLowerCase()
  const type = TYPES.get(ext)
  if (type === undefined) return { problem: 'not a .tgs, .webp or .webm file' }
  let fd: number | undefined
  try {
    // No link is followed, and a pipe does not hold up the start.
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    if (!fstatSync(fd).isFile()) return { problem: 'not a regular file' }
    // One byte more than allowed tells a file that is too large.
    const buffer = Buffer.alloc(type.maxBytes + 1)
    let size = 0
    while (size < buffer.length) {
      const read = readSync(fd, buffer, size, buffer.length - size, null)
      if (read === 0) break
      size += read
    }
    if (size > type.maxBytes) return { problem: `a ${ext} file over ${type.maxBytes / 1024} KB` }
    const bytes = Buffer.from(buffer.subarray(0, size))
    if (!type.holds(bytes)) return { problem: `the content is not a ${ext} sticker` }
    return { bytes, filename: `sticker${ext}` }
  } catch (err) {
    // The code only: the message of a file error carries the path.
    const code = (err as NodeJS.ErrnoException | null)?.code ?? 'unknown'
    return { problem: code === 'ELOOP' ? 'a symbolic link' : `cannot be read (${code})` }
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function isLottie(bytes: Buffer): boolean {
  try {
    const json = gunzipSync(bytes, { maxOutputLength: MAX_TGS_JSON_BYTES })
    return LottieSchema.safeParse(JSON.parse(json.toString('utf8'))).success
  } catch {
    return false // not gzip, too large when unpacked, or not JSON
  }
}
