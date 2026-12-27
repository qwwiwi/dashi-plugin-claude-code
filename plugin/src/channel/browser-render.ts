// Html -> PNG with a Chromium that is already installed. One browser per
// picture: started headless, used once, killed with its whole process group.
//
// - It is driven over --remote-debugging-pipe (descriptors 3 and 4): no
//   debugging port another local process could use, no html file on disk, and
//   the browser quits by itself when this process dies and the pipe closes.
// - Its profile is a fresh private temp folder removed afterwards, HOME points
//   there too, and the environment is an allowlist without the bot's tokens.
//   The person's own browser, profile and windows are never touched.
// - The Chromium sandbox stays ON. Where it cannot start (root, a container
//   without user namespaces) the render fails and the caller sends text: a
//   picture is not worth an unsandboxed browser next to the bot token.
// - At most one browser at a time, a short queue, a hard timeout.

import { spawn, type ChildProcess } from 'child_process'
import { accessSync, constants, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'fs'
import { homedir, tmpdir } from 'os'
import { join } from 'path'
import type { Readable, Writable } from 'stream'

import type { Logger } from '../log.js'

export type PictureResult = { ok: true; png: Buffer } | { ok: false; reason: string }

export interface PictureRenderer {
  render(html: string): Promise<PictureResult>
}

export const RENDER_TIMEOUT_MS = 15_000
// Waiting renders behind the running one; one more is refused at once.
export const RENDER_QUEUE_MAX = 2
// After a hang the next components do not each pay the full timeout.
export const HANG_PAUSE_MS = 10 * 60_000
// Below this much available memory (Linux) no browser is started: the kernel
// could answer with the OOM killer, and its victim could be the agent.
export const MIN_AVAILABLE_MB = 500

// The components are drawn for a 320-430 px bubble. 360 css px at scale 3 is
// 1080 px: sharp on a phone and inside the 1280 px Telegram keeps for a photo.
export const PICTURE_WIDTH = 360
// Telegram takes a photo with width + height up to 10000 px.
const PHOTO_SIDES_MAX = 10_000
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

// ─── Finding the browser ─────────────────────────────────────────────

const MAC_BROWSERS = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
]
// chromium-browser comes last: on Ubuntu it is a snap, whose confinement makes
// it the least predictable of these.
const LINUX_BROWSERS = [
  '/usr/bin/chromium',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium-browser',
  '/snap/bin/chromium',
]

export type BrowserChoice = { ok: true; path: string } | { ok: false; reason: string }

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return statSync(path).isFile()
  } catch {
    return false
  }
}

// `setting` is TELEGRAM_COMPONENT_BROWSER: a path, `off`, or unset (the usual
// places). A path that does not work is reported, not silently replaced by
// another browser of the machine.
export function findBrowser(
  setting: string | undefined,
  platform: NodeJS.Platform = process.platform,
  isExecutable: (path: string) => boolean = isExecutableFile,
): BrowserChoice {
  const wanted = setting?.trim() ?? ''
  if (wanted.toLowerCase() === 'off') {
    return { ok: false, reason: 'pictures are switched off (TELEGRAM_COMPONENT_BROWSER=off)' }
  }
  if (wanted !== '') {
    return isExecutable(wanted)
      ? { ok: true, path: wanted }
      : { ok: false, reason: 'TELEGRAM_COMPONENT_BROWSER does not point to an executable file' }
  }
  const found = (platform === 'darwin' ? MAC_BROWSERS : LINUX_BROWSERS).find(isExecutable)
  return found !== undefined ? { ok: true, path: found } : { ok: false, reason: 'no Chrome or Chromium on this machine' }
}

// A snap cannot see a hidden folder or the host's /tmp, and needs the real
// HOME: its temp profile goes to the folder snapd gives the application.
function isSnap(path: string): boolean {
  try {
    const real = realpathSync(path)
    if (real === '/usr/bin/snap' || real.startsWith('/snap/')) return true
    return statSync(real).size < 65_536 && readFileSync(real, 'utf8').includes('/snap/bin/')
  } catch {
    return false
  }
}

// MemAvailable of /proc/meminfo in MB; undefined where there is none (macOS).
export function availableMemoryMb(read: () => string = () => readFileSync('/proc/meminfo', 'utf8')): number | undefined {
  try {
    const kb = /^MemAvailable:\s+(\d+) kB$/m.exec(read())?.[1]
    return kb !== undefined ? Math.floor(Number(kb) / 1024) : undefined
  } catch {
    return undefined
  }
}

// ─── One browser ─────────────────────────────────────────────────────

// The browser wants its pipe on descriptors 3 and 4. Bun (seen on 1.3.14) closes
// EXTRA stdio pipes a second time after the child ended, and by then the number
// may belong to another file or socket of this process, a Telegram connection
// included. So only the standard pipes are used and sh moves them; `exec` keeps
// the pid, and with it the process group.
const SH_ON_PIPE_3_4 = 'exec "$0" "$@" 3<&0 4>&1 </dev/null >/dev/null'

function browserArgs(profile: string): string[] {
  return [
    '--headless',
    '--remote-debugging-pipe',
    `--user-data-dir=${profile}`,
    // Every host name AND ip address resolves to nothing: no request leaves.
    '--host-resolver-rules=MAP * ~NOTFOUND',
    '--no-first-run',
    '--no-default-browser-check',
    '--no-startup-window',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-extensions',
    '--disable-sync',
    '--disable-breakpad',
    '--disable-crash-reporter',
    '--disable-features=MediaRouter,OptimizationHints,Translate',
    // No keychain / keyring prompt on the person's desktop.
    '--use-mock-keychain',
    '--password-store=basic',
    '--mute-audio',
    '--hide-scrollbars',
    '--force-color-profile=srgb',
    '--disable-gpu',
    // Containers often have a 64 MB /dev/shm.
    '--disable-dev-shm-usage',
    '--renderer-process-limit=1',
  ]
}

function browserEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { HOME: home, PATH: '/usr/local/bin:/usr/bin:/bin' }
  for (const name of ['LANG', 'LC_ALL', 'TMPDIR']) {
    const value = process.env[name]
    if (value !== undefined) env[name] = value
  }
  return env
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

interface PendingCall {
  resolve: (result: Record<string, unknown>) => void
  reject: (err: Error) => void
}

// The DevTools protocol over the pipe: json messages separated by a NUL.
class DevTools {
  private nextId = 0
  private readonly pending = new Map<number, PendingCall>()
  private chunks: Buffer[] = []
  private onLoaded: (() => void) | undefined
  // Set after attaching to the page: later commands go there.
  sessionId: string | undefined

  constructor(private readonly input: Writable, output: Readable) {
    // A browser that died is reported by its exit, not by a broken pipe.
    input.on('error', () => {})
    output.on('error', () => {})
    output.on('data', (chunk: Buffer) => this.read(chunk))
  }

  call(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.input.write(JSON.stringify({ id, method, params, sessionId: this.sessionId }) + '\0')
    })
  }

  pageLoaded(): Promise<void> {
    return new Promise(resolve => {
      this.onLoaded = resolve
    })
  }

  private read(chunk: Buffer): void {
    let rest = chunk
    for (let end = rest.indexOf(0); end >= 0; end = rest.indexOf(0)) {
      this.chunks.push(rest.subarray(0, end))
      const message = Buffer.concat(this.chunks).toString('utf8')
      this.chunks = []
      rest = rest.subarray(end + 1)
      this.handle(message)
    }
    if (rest.length > 0) this.chunks.push(rest)
  }

  private handle(text: string): void {
    let message: unknown
    try {
      message = JSON.parse(text)
    } catch {
      return
    }
    if (!isRecord(message)) return
    if (message.method === 'Page.loadEventFired') this.onLoaded?.()
    if (typeof message.id !== 'number') return
    const waiting = this.pending.get(message.id)
    this.pending.delete(message.id)
    if (isRecord(message.error)) waiting?.reject(new Error(`the browser refused a command: ${String(message.error.message)}`))
    else waiting?.resolve(isRecord(message.result) ? message.result : {})
  }
}

// Load, measure, resize to the content, take the picture.
async function screenshot(tools: DevTools, html: string): Promise<Buffer> {
  const { targetId } = await tools.call('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await tools.call('Target.attachToTarget', { targetId, flatten: true })
  if (typeof sessionId !== 'string') throw new Error('the browser opened no page')
  tools.sessionId = sessionId
  const setSize = (height: number, scale: number): Promise<unknown> =>
    tools.call('Emulation.setDeviceMetricsOverride', { width: PICTURE_WIDTH, height, deviceScaleFactor: scale, mobile: false })
  await tools.call('Page.enable')
  await setSize(100, 1)
  // Dark: see docs/widgets.md. The packs choose their colours by this query.
  await tools.call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] })
  const loaded = tools.pageLoaded()
  // A data: page has an opaque origin: no files, no storage, no other site.
  await tools.call('Page.navigate', { url: `data:text/html;charset=utf-8;base64,${Buffer.from(html, 'utf8').toString('base64')}` })
  await loaded
  const measured = await tools.call('Runtime.evaluate', {
    expression: 'document.fonts.ready.then(()=>Math.ceil(document.body.getBoundingClientRect().bottom))',
    awaitPromise: true,
    returnByValue: true,
  })
  const height = isRecord(measured.result) ? measured.result.value : undefined
  if (typeof height !== 'number' || height <= 0) throw new Error('the page came out empty')
  const scale = [3, 2].find(s => (PICTURE_WIDTH + height) * s <= PHOTO_SIDES_MAX)
  if (scale === undefined) throw new Error('the picture would be too high for Telegram')
  await setSize(height, scale)
  const { data } = await tools.call('Page.captureScreenshot', { format: 'png' })
  const png = Buffer.from(typeof data === 'string' ? data : '', 'base64')
  if (!png.subarray(0, 8).equals(PNG_SIGNATURE)) throw new Error('the browser returned no picture')
  return png
}

// What the browser said when it quit, as a reason of our own: its stderr is
// noisy and may name paths, so it is never passed on.
function exitReason(stderr: string): string {
  return /no usable sandbox|without --no-sandbox|sandbox.*(failed|denied|not permitted)/i.test(stderr)
    ? 'the browser cannot start its sandbox here (root or a container), and it is not started without one'
    : 'the browser quit before the picture was ready'
}

class RenderTimeout extends Error {}

export interface BrowserRendererOptions {
  // TELEGRAM_COMPONENT_BROWSER.
  browser: string | undefined
  log: Logger
  timeoutMs?: number
  availableMb?: () => number | undefined
  now?: () => number
}

export class BrowserRenderer implements PictureRenderer {
  private tail: Promise<unknown> = Promise.resolve()
  private queued = 0
  private pausedUntil = 0
  private stopped = false
  private killCurrent: (() => void) | undefined

  constructor(private readonly opts: BrowserRendererOptions) {}

  // Never throws: every failure is a reason the caller can show.
  render(html: string): Promise<PictureResult> {
    if (this.queued > RENDER_QUEUE_MAX) {
      return Promise.resolve({ ok: false, reason: 'other pictures are still being drawn' })
    }
    this.queued += 1
    const result = this.tail.then(() => this.renderNow(html)).finally(() => {
      this.queued -= 1
    })
    this.tail = result
    return result
  }

  // Shutdown: kill the running browser and wait until its files are gone.
  async stop(): Promise<void> {
    this.stopped = true
    this.killCurrent?.()
    await this.tail
  }

  private async renderNow(html: string): Promise<PictureResult> {
    const { log } = this.opts
    const now = this.opts.now ?? Date.now
    if (this.stopped) return { ok: false, reason: 'the channel is shutting down' }
    if (now() < this.pausedUntil) return { ok: false, reason: 'the browser hung a short while ago, pictures are paused' }
    const browser = findBrowser(this.opts.browser)
    if (!browser.ok) return browser
    const freeMb = (this.opts.availableMb ?? availableMemoryMb)()
    if (freeMb !== undefined && freeMb < MIN_AVAILABLE_MB) {
      return { ok: false, reason: `too little free memory to start a browser (${freeMb} MB)` }
    }
    const started = now()
    try {
      const png = await this.runBrowser(browser.path, html)
      log.info('component picture drawn', { ms: now() - started, bytes: png.length })
      return { ok: true, png }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      if (err instanceof RenderTimeout) this.pausedUntil = now() + HANG_PAUSE_MS
      log.warn('component picture failed', { ms: now() - started, reason })
      return { ok: false, reason }
    }
  }

  private async runBrowser(path: string, html: string): Promise<Buffer> {
    const timeoutMs = this.opts.timeoutMs ?? RENDER_TIMEOUT_MS
    const snap = isSnap(path)
    // mkdtemp creates the folder with mode 0700.
    const profile = mkdtempSync(join(snap ? join(homedir(), 'snap', 'chromium', 'common') : tmpdir(), 'dashi-picture-'))
    let child: ChildProcess | undefined
    let closed: Promise<unknown> = Promise.resolve()
    let timer: ReturnType<typeof setTimeout> | undefined
    // The whole group: the browser's helpers do not outlive it.
    const kill = (): void => {
      if (child?.pid === undefined) return
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {
        /* the group is already gone */
      }
    }
    try {
      const running = spawn('/bin/sh', ['-c', SH_ON_PIPE_3_4, path, ...browserArgs(profile)], {
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: browserEnv(snap ? homedir() : profile),
      })
      child = running
      this.killCurrent = kill
      let stderr = ''
      running.stderr.on('data', (chunk: Buffer) => {
        stderr = (stderr + chunk.toString('utf8')).slice(-8192)
      })
      closed = new Promise(resolve => running.once('close', resolve))
      const failed = new Promise<never>((_resolve, reject) => {
        running.once('error', () => reject(new Error('the browser could not be started')))
        running.once('close', () => reject(new Error(exitReason(stderr))))
        timer = setTimeout(
          () => reject(new RenderTimeout(`the browser did not finish in ${Math.round(timeoutMs / 1000)} s and was killed`)),
          timeoutMs,
        )
      })
      const tools = new DevTools(running.stdin, running.stdout)
      return await Promise.race([screenshot(tools, html), failed])
    } finally {
      clearTimeout(timer)
      kill()
      this.killCurrent = undefined
      // SIGKILL is not negotiable, but a helper that left the group could keep
      // the pipes open: do not wait for that longer than a moment.
      if (child?.pid !== undefined) await Promise.race([closed, new Promise(resolve => setTimeout(resolve, 2000))])
      try {
        rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      } catch (err) {
        this.opts.log.warn('temp browser profile not removed', { error: err instanceof Error ? err.message : String(err) })
      }
    }
  }
}
