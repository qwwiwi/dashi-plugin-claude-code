// The real server.ts between a played Telegram and a played tmux: two /cc come
// in one update batch, the first waits for its result, the process is told to
// stop. The owner must hear about the second one before the process is gone.
import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const shim = resolve(import.meta.dir, '../node_modules/grammy/out/shim.node.js')
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

test('SIGTERM while a /cc waits in the queue: «не выполнена, канал перезапускается», then the exit', async () => {
  const root = mkdtempSync(join(tmpdir(), 'shutdown-commands-')); roots.push(root)
  const state = join(root, 'state'); const bin = join(root, 'bin')
  const draft = join(root, 'draft'); const keys = join(root, 'keys'); const said = join(root, 'said')
  mkdirSync(state); mkdirSync(bin); writeFileSync(draft, '')
  const rule = '─'.repeat(60)
  writeFileSync(join(bin, 'tmux'), `#!/bin/bash
case "$*" in
  *list-panes*) echo '%1' ;;
  *display-message*) echo '0 /dev/ttys9' ;;
  *send-keys*) key="\${@: -1}"; echo "$key" >> '${keys}'
    if [[ "$*" == *" -l "* ]]; then printf '%s' "$key" > '${draft}'; else : > '${draft}'; fi ;;
  *capture-pane*) printf '%s\\n' '${rule}' "❯ $(cat '${draft}')" '${rule}' '  ? for shortcuts' ;;
esac
`, { mode: 0o755 })
  writeFileSync(join(bin, 'ps'), '#!/bin/bash\necho "Ss+  claude"\n', { mode: 0o755 })
  writeFileSync(join(root, 'telegram.ts'), `
import { appendFileSync } from 'node:fs'
let round = 0
const message = (id: number, text: string) => ({ update_id: id, message: { message_id: id, date: Math.floor(Date.now() / 1000), text,
  from: { id: 42, is_bot: false, first_name: 'o' }, chat: { id: 42, type: 'private' }, entities: [{ type: 'bot_command', offset: 0, length: 3 }] } })
const answer = async (input: unknown, init?: { body?: unknown }): Promise<Response> => {
  const url = String(input instanceof Request ? input.url : input)
  const method = url.slice(url.lastIndexOf('/') + 1)
  let result: unknown = true
  if (method === 'getMe') result = { id: 1, is_bot: true, first_name: 'b', username: 'b_bot' }
  if (method === 'getUpdates') {
    if (round++ > 0) await Bun.sleep(200)
    result = round === 1 ? [message(1, '/cc effort high'), message(2, '/cc context')] : []
  }
  if (method === 'sendMessage') {
    appendFileSync(${JSON.stringify(said)}, (typeof init?.body === 'string' ? init.body : await new Response(init?.body as BodyInit).text()) + '\\n')
    result = { message_id: 100, date: 1, chat: { id: 42, type: 'private' }, text: 'x' }
  }
  return new Response(JSON.stringify({ ok: true, result }), { headers: { 'content-type': 'application/json' } })
}
// The module grammY takes its fetch from.
Object.defineProperty(require(${JSON.stringify(shim)}), 'fetch', { value: answer })
`)
  writeFileSync(join(state, 'config.json'), JSON.stringify({ bot_id: 1, allowed_user_ids: [42], allowed_chat_ids: [42], webhook: { enabled: false } }))
  const child = Bun.spawn([process.execPath, '--preload', join(root, 'telegram.ts'), resolve(import.meta.dir, '../src/server.ts')], {
    cwd: root, stdin: 'pipe', stdout: 'ignore', stderr: 'ignore',
    env: { HOME: root, PATH: `${bin}:/usr/bin:/bin`, TMUX: '/tmp/none,1,0', TMUX_PANE: '%1', TELEGRAM_BOT_TOKEN: '1:TEST', TELEGRAM_STATE_DIR: state, AGENT_ID: 'student', HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9' },
  })
  const read = (file: string): string => (existsSync(file) ? readFileSync(file, 'utf8') : '')
  const kill = setTimeout(() => child.kill('SIGKILL'), 15_000)
  while (child.exitCode === null && child.signalCode === null && !read(keys).includes('Enter')) await Bun.sleep(20)
  await Bun.sleep(100)
  const start = performance.now()
  child.kill('SIGTERM')
  await child.exited
  clearTimeout(kill)
  expect(read(keys)).toBe('/effort high\nEnter\n')
  expect(read(said)).toContain('/context</code> не выполнена, канал перезапускается')
  expect(performance.now() - start).toBeLessThan(4000)
}, 20_000)
