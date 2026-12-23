// Where the terminal mirror looks for the agent's pane when the config names none.
import { describe, expect, test } from 'bun:test'

import { resolvePaneTarget, verifyPaneTarget } from '../../src/status/pane-target.js'
import { capturePaneText, type TmuxExec } from '../../src/status/pane-capture.js'
import { TmuxMirror } from '../../src/status/tmux-mirror.js'
import { createLogger } from '../../src/log.js'
import type { TelegramApi } from '../../src/channel/tools.js'

const none = { pane_target: '', socket_name: '' }

describe('resolvePaneTarget', () => {
  test('an explicit pane_target wins, with its socket', () => {
    expect(resolvePaneTarget({ pane_target: 'my:0.1', socket_name: 'sock' }, { TMUX: '/tmp/s,1,0', TMUX_PANE: '%3' }))
      .toEqual({ paneTarget: 'my:0.1', socketName: 'sock', via: 'config' })
  })
  test('without one, the pane the plugin itself runs in is used, on its own socket', () => {
    expect(resolvePaneTarget(none, { TMUX: '/private/tmp/tmux-501/default,812,0', TMUX_PANE: '%7', AGENT_ID: 'student' }))
      .toEqual({ paneTarget: '%7', socketPath: '/private/tmp/tmux-501/default', via: 'own-pane' })
  })
  test('JARVIS_PANE_TARGET still overrides the automatic pane', () => {
    expect(resolvePaneTarget({ pane_target: '', socket_name: 's' }, { JARVIS_PANE_TARGET: ' x:0.0 ', TMUX: '/s,1,0', TMUX_PANE: '%7' }))
      .toEqual({ paneTarget: 'x:0.0', socketName: 's', via: 'env' })
  })
  test('no tmux environment: the exact session name the installer gives this agent', () => {
    expect(resolvePaneTarget(none, { AGENT_ID: 'student' })).toEqual({ paneTarget: '=channel-student:', via: 'agent-session' })
  })
  test('nothing to go by: undefined, never the session of some other host', () => {
    expect(resolvePaneTarget(none, {})).toBeUndefined()
    expect(resolvePaneTarget(none, { AGENT_ID: 'bad name;rm' })).toBeUndefined()
  })
})

describe('verifyPaneTarget: a session name is not a pane', () => {
  const tmux = (stdout: string, exitCode = 0) => {
    const seen: string[][] = []
    const exec: TmuxExec = async (args) => { seen.push([...args]); return { stdout, stderr: '', exitCode } }
    return { exec, seen }
  }
  const session = resolvePaneTarget({ pane_target: '', socket_name: 'sock' }, { AGENT_ID: 'student' })
  test('exactly one pane in the session: that pane, by its id', async () => {
    const t = tmux('%4\n')
    expect(await verifyPaneTarget(session, t.exec)).toEqual({ paneTarget: '%4', socketName: 'sock', via: 'agent-session' })
    expect(t.seen).toEqual([['-L', 'sock', 'list-panes', '-s', '-t', '=channel-student:', '-F', '#{pane_id}']])
  })
  test('several panes: none, the active one may belong to something else', async () => {
    expect(await verifyPaneTarget(session, tmux('%4\n%9\n').exec)).toBeUndefined()
  })
  test('no session, no tmux or an answer that is not a pane id: none', async () => {
    expect(await verifyPaneTarget(session, tmux('', 1).exec)).toBeUndefined()
    expect(await verifyPaneTarget(session, tmux('').exec)).toBeUndefined()
    expect(await verifyPaneTarget(session, tmux('oops\n').exec)).toBeUndefined()
  })
  test('an explicit target and our own pane id are taken as they are, tmux is not asked', async () => {
    const t = tmux('%1\n%2\n')
    for (const target of [resolvePaneTarget({ pane_target: 'my:0.1', socket_name: '' }, {}), resolvePaneTarget(none, { TMUX: '/s,1,0', TMUX_PANE: '%7' }), resolvePaneTarget(none, { JARVIS_PANE_TARGET: 'x:0.0' })]) expect(await verifyPaneTarget(target, t.exec)).toBe(target)
    expect(await verifyPaneTarget(undefined, t.exec)).toBeUndefined()
    expect(t.seen).toEqual([])
  })
  test('a TMUX_PANE that is not a pane id is not trusted', () => {
    expect(resolvePaneTarget(none, { TMUX: '/s,1,0', TMUX_PANE: 'channel-other' })).toBeUndefined()
  })
})

describe('socket path reaches tmux', () => {
  test('capturePaneText passes -S before the command', async () => {
    const seen: string[][] = []
    const exec: TmuxExec = async (args) => { seen.push([...args]); return { stdout: 'x', stderr: '', exitCode: 0 } }
    await capturePaneText(exec, { paneTarget: '%7', socketPath: '/tmp/s', lineCount: 5 })
    expect(seen[0]).toEqual(['-S', '/tmp/s', 'capture-pane', '-p', '-t', '%7', '-S', '-5'])
  })
  test('the mirror captures its own pane on that socket', async () => {
    const seen: string[][] = []
    const exec: TmuxExec = async (args) => { seen.push([...args]); return { stdout: 'x', stderr: '', exitCode: 0 } }
    const api = { sendMessage: async () => ({ message_id: 1 }), deleteMessage: async () => {} } as unknown as TelegramApi
    const mirror = new TmuxMirror({ api, log: createLogger('t'), chatId: '42', paneTarget: '%7', socketPath: '/tmp/s', pollIntervalMs: 60_000, lineCount: 5, exec })
    await mirror.start()
    await mirror.stop()
    expect(seen[0]!.slice(0, 6)).toEqual(['-S', '/tmp/s', 'capture-pane', '-p', '-t', '%7'])
  })
})
