// Boots the real server.ts (no network, a temporary HOME) next to a tmux whose
// agent session has two panes. Without verifyPaneTarget in the wiring the
// session name itself would become the pane that is mirrored.
import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

test('server.ts verifies the pane before the terminal mirror and before the task mirror read it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pane-wiring-')); roots.push(root)
  const state = join(root, 'state'); const bin = join(root, 'bin'); const calls = join(root, 'calls')
  mkdirSync(state); mkdirSync(bin)
  writeFileSync(join(bin, 'tmux'), `#!/bin/bash\necho "$*" >> '${calls}'\nif [[ "$*" == *list-panes* ]]; then printf '%%1\\n%%2\\n'; else echo TERMINAL-TEXT; fi\n`, { mode: 0o755 })
  writeFileSync(join(state, 'config.json'), JSON.stringify({ bot_id: 1, allowed_user_ids: [42], allowed_chat_ids: [42], tmux_mirror: { enabled: true }, webhook: { enabled: false } }))
  const nowhere = 'http://127.0.0.1:9' // every outgoing request fails at once
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, '../src/server.ts')], {
    cwd: root, stdin: 'pipe', stdout: 'ignore', stderr: 'pipe',
    env: { HOME: root, PATH: `${bin}:/usr/bin:/bin`, TELEGRAM_BOT_TOKEN: '1:TEST', TELEGRAM_STATE_DIR: state, AGENT_ID: 'student', JARVIS_TASK_RECONCILER: '1', HTTPS_PROXY: nowhere, HTTP_PROXY: nowhere },
  })
  const deadline = setTimeout(() => child.kill('SIGKILL'), 15_000)
  let log = ''
  const decoder = new TextDecoder()
  for await (const chunk of child.stderr) {
    log += decoder.decode(chunk)
    // One verdict per surface, whatever it is.
    if (/tmux mirror (enabled but|configured)[^\n]*\n/.test(log) && /task reality mirror [^\n]*\n/.test(log)) break
  }
  clearTimeout(deadline); child.kill('SIGKILL'); await child.exited
  expect(log).toContain('tmux mirror enabled but no verified tmux pane to read')
  expect(log).toContain('task reality mirror enabled but no verified tmux pane to read')
  const asked = existsSync(calls) ? readFileSync(calls, 'utf8') : ''
  expect(asked).toContain('list-panes'); expect(asked).not.toContain('capture-pane')
}, 20_000)
