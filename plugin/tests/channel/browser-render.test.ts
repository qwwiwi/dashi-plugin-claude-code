// Html -> PNG with an installed browser. Failure paths use fake browsers (shell
// scripts); the last block needs a real Chrome/Chromium and is skipped without.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { closeSync, existsSync, fstatSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import {
  availableMemoryMb,
  BrowserRenderer,
  findBrowser,
  HANG_PAUSE_MS,
  MIN_AVAILABLE_MB,
  RENDER_QUEUE_MAX,
  type BrowserRendererOptions,
} from '../../src/channel/browser-render.js'
import { componentPicture } from '../../src/channel/component-picture.js'
import { createLogger } from '../../src/log.js'

const log = createLogger('test', { stream: { write: () => true } as unknown as NodeJS.WritableStream })

let dir = ''
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'fake-browser-'))
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

function fakeBrowser(name: string, body: string): string {
  const path = join(dir, name)
  writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  return path
}

function renderer(browser: string, extra: Partial<BrowserRendererOptions> = {}): BrowserRenderer {
  return new BrowserRenderer({ browser, log, availableMb: () => undefined, ...extra })
}

const profiles = (): string[] => readdirSync(tmpdir()).filter(f => f.startsWith('dashi-picture-'))

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe('findBrowser', () => {
  const only = (...paths: string[]) => (path: string): boolean => paths.includes(path)

  test('the setting wins; a broken one is reported, not replaced by another browser', () => {
    expect(findBrowser('/opt/my', 'linux', only('/opt/my', '/usr/bin/chromium'))).toEqual({ ok: true, path: '/opt/my' })
    const broken = findBrowser('/opt/gone', 'linux', only('/usr/bin/chromium'))
    expect(broken).toMatchObject({ ok: false })
    expect(JSON.stringify(broken)).toContain('TELEGRAM_COMPONENT_BROWSER')
  })

  test('off switches pictures off', () => {
    expect(findBrowser('off', 'linux', () => true).ok).toBe(false)
  })

  test('the usual places', () => {
    expect(findBrowser(undefined, 'linux', only('/usr/bin/chromium-browser'))).toEqual({ ok: true, path: '/usr/bin/chromium-browser' })
    expect(findBrowser('', 'linux', only('/usr/bin/google-chrome-stable'))).toEqual({ ok: true, path: '/usr/bin/google-chrome-stable' })
    expect(findBrowser(undefined, 'darwin', path => path.includes('Google Chrome.app')).ok).toBe(true)
    expect(findBrowser(undefined, 'linux', () => false)).toEqual({ ok: false, reason: 'no Chrome or Chromium on this machine' })
  })
})

describe('BrowserRenderer — failures are reasons, never exceptions', () => {
  test('a hang: the whole group is killed at the timeout, the profile removed, the next call does not wait', async () => {
    const pids = join(dir, 'pids')
    const hang = fakeBrowser('hang', `sleep 60 & echo "$! $$" > '${pids}'; wait`)
    let now = 0
    const r = renderer(hang, { timeoutMs: 1500, now: () => now })
    const before = profiles()
    const out = await r.render('<p>x')
    expect(out).toMatchObject({ ok: false })
    expect(JSON.stringify(out)).toContain('did not finish')
    for (const pid of readFileSync(pids, 'utf8').trim().split(' ')) expect(alive(Number(pid))).toBe(false)
    expect(profiles()).toEqual(before)

    rmSync(pids)
    expect(JSON.stringify(await r.render('<p>x'))).toContain('paused')
    expect(existsSync(pids)).toBe(false)
    now += HANG_PAUSE_MS
    await r.render('<p>x')
    expect(existsSync(pids)).toBe(true)
  })

  test('a browser that cannot start its sandbox is not started without it', async () => {
    const args = join(dir, 'args')
    const refuse = fakeBrowser('root', `echo "$@" >> '${args}'; echo 'Running as root without --no-sandbox is not supported.' >&2; exit 1`)
    const out = await renderer(refuse).render('<p>x')
    expect(JSON.stringify(out)).toContain('cannot start its sandbox')
    const lines = readFileSync(args, 'utf8').trim().split('\n')
    expect(lines).toHaveLength(1)
    expect(lines[0]).not.toContain('--no-sandbox')
  })

  test('a browser that quits: a reason without its stderr', async () => {
    const out = await renderer(fakeBrowser('quit', 'echo "/home/someone/private" >&2; exit 3')).render('<p>x')
    expect(out).toEqual({ ok: false, reason: 'the browser quit before the picture was ready' })
  })

  test('its environment has no tokens, its HOME is the temp profile', async () => {
    const seen = join(dir, 'env')
    const spy = fakeBrowser('spy', `env > '${seen}'`)
    process.env.TELEGRAM_BOT_TOKEN_TEST_ONLY = 'not-a-real-token'
    try {
      await renderer(spy).render('<p>x')
    } finally {
      delete process.env.TELEGRAM_BOT_TOKEN_TEST_ONLY
    }
    const env = readFileSync(seen, 'utf8')
    expect(env).not.toContain('TELEGRAM_')
    expect(env).toMatch(/^HOME=.*dashi-picture-/m)
  })

  test('one at a time, a short queue, one more is refused at once', async () => {
    const running = join(dir, 'running')
    const overlap = join(dir, 'overlap')
    const slow = fakeBrowser('slow', `[ -e '${running}' ] && touch '${overlap}'; touch '${running}'; sleep 0.1; rm '${running}'`)
    const r = renderer(slow)
    const all = Array.from({ length: RENDER_QUEUE_MAX + 2 }, () => r.render('<p>x'))
    expect(JSON.stringify(await all.at(-1))).toContain('still being drawn')
    const rest = await Promise.all(all.slice(0, -1))
    expect(rest.every(o => !o.ok && o.reason.includes('quit'))).toBe(true)
    expect(existsSync(overlap)).toBe(false)
  })

  test('too little memory: no browser is started', async () => {
    const started = join(dir, 'started')
    const out = await renderer(fakeBrowser('mem', `touch '${started}'`), { availableMb: () => MIN_AVAILABLE_MB - 1 }).render('<p>x')
    expect(JSON.stringify(out)).toContain('memory')
    expect(existsSync(started)).toBe(false)
    expect(availableMemoryMb(() => 'MemTotal: 3900000 kB\nMemAvailable:    1048576 kB\n')).toBe(1024)
    expect(availableMemoryMb(() => { throw new Error('no /proc') })).toBeUndefined()
  })

  test('stop() kills the running browser and refuses new ones', async () => {
    const r = renderer(fakeBrowser('long', 'sleep 60'))
    const before = profiles()
    const running = r.render('<p>x')
    await Bun.sleep(100)
    await r.stop()
    expect((await running).ok).toBe(false)
    expect(profiles()).toEqual(before)
    expect(JSON.stringify(await r.render('<p>x'))).toContain('shutting down')
  })

  // Bun closes EXTRA stdio pipes twice; the second close hit whatever file or
  // socket had got the number by then. This pins the way around it.
  test('files opened after a render stay open', async () => {
    const quick = fakeBrowser('quick', 'cat <&3 >/dev/null & sleep 0.02')
    let lost = 0
    for (let i = 0; i < 10; i++) {
      await renderer(quick).render('<p>x')
      const fds = Array.from({ length: 12 }, () => openSync('/dev/null', 'r'))
      for (let k = 0; k < 3; k++) {
        Bun.gc(true)
        await Bun.sleep(5)
      }
      for (const fd of fds) {
        try {
          fstatSync(fd)
          closeSync(fd)
        } catch {
          lost += 1
        }
      }
    }
    expect(lost).toBe(0)
  })
})

const real = findBrowser(process.env.TELEGRAM_COMPONENT_BROWSER)

describe.skipIf(!real.ok)('BrowserRenderer — a real browser', () => {
  const size = (png: Buffer): { width: number; height: number } => ({ width: png.readUInt32BE(16), height: png.readUInt32BE(20) })

  async function draw(html: string, browser = real.ok ? real.path : ''): Promise<Buffer> {
    const out = await renderer(browser).render(html)
    if (!out.ok) throw new Error(out.reason)
    return out.png
  }

  test('the height follows the content: no tail, nothing cut; scale 3, 2 when very high', async () => {
    const block = (height: number): string => `<!doctype html><style>body{margin:0}</style><div style="height:${height}px">x</div>`
    expect(size(await draw(block(123)))).toEqual({ width: 1080, height: 369 })
    expect(size(await draw(block(4000)))).toEqual({ width: 720, height: 8000 })
    expect((await renderer(real.ok ? real.path : '').render(block(9000))).ok).toBe(false)
  }, 30_000)

  test('a component is drawn, and nothing of the browser is left', async () => {
    const before = profiles()
    const data = { title: 'Итоги', metrics: [{ label: 'Занятий', value: 12 }] }
    const out = componentPicture('kpi', data, text => text)
    if (!out.ok) throw new Error(out.reason)
    const png = await draw(out.html)
    expect(size(png).width).toBe(1080)
    expect(png.length).toBeGreaterThan(5000)
    expect(profiles()).toEqual(before)
  }, 30_000)

  // Chrome itself keeps such a page away from local addresses. That check is
  // switched off here, so what is tested is our own rule.
  test('no request leaves the page, even from html without a CSP', async () => {
    const open = fakeBrowser('open', `exec '${real.ok ? real.path : ''}' "$@" --disable-features=LocalNetworkAccessChecks,BlockInsecurePrivateNetworkRequests`)
    const hits: string[] = []
    const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: req => (hits.push(req.url), new Response('x')) })
    try {
      const at = `127.0.0.1:${server.port}`
      await draw(
        `<!doctype html><link rel=stylesheet href="http://${at}/css"><img src="http://${at}/img"><iframe src="http://${at}/frame"></iframe>` +
          `<script>fetch('http://${at}/fetch',{mode:'no-cors'});new WebSocket('ws://${at}/ws');fetch('http://localhost:${server.port}/name',{mode:'no-cors'})</script>text`,
        open,
      )
      await Bun.sleep(100)
      expect(hits).toEqual([])
      await fetch(`http://${at}/control`)
      expect(hits).toHaveLength(1)
    } finally {
      await server.stop(true)
    }
  }, 30_000)
})
