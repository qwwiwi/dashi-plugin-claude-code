// Faults of a disk: replaces methods of every open file of `fs/promises`.
import { open, type FileHandle } from 'fs/promises'

type Method = 'write' | 'sync' | 'utimes'
type Original = (...args: unknown[]) => Promise<unknown>
type Fault = (original: Original, args: unknown[]) => Promise<unknown>

/** The way back is the result; call it before the test ends. */
export async function breakFiles(method: Method, fault: Fault): Promise<() => void> {
  const some: FileHandle = await open('/dev/null', 'r')
  const proto = Object.getPrototypeOf(some) as Record<Method, Original>
  await some.close()
  const original = proto[method]
  proto[method] = function broken(this: unknown, ...args: unknown[]): Promise<unknown> {
    return fault((...changed) => original.apply(this, changed), args)
  }
  return () => {
    proto[method] = original
  }
}

/** Only the first `length` bytes of what was to be written, whatever the form of the call. */
export function writeOnly(length: number, original: Original, args: unknown[]): Promise<unknown> {
  const [data, a, b, c] = args
  const text = typeof data === 'string'
  const offset = text ? 0 : Number(a ?? 0)
  const all = text ? Buffer.from(data) : Buffer.from(data as Uint8Array).subarray(offset, offset + Number(b))
  return original(all, 0, Math.min(length, all.length), Number(text ? a : c))
}
