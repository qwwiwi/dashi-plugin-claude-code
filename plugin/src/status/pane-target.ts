// Which tmux pane the terminal surfaces read (terminal mirror, task reconciler).
//
// Order, first hit wins:
//   1. tmux_mirror.pane_target from the config (with tmux_mirror.socket_name);
//   2. JARVIS_PANE_TARGET (with the same socket_name);
//   3. our own pane: Claude Code runs inside the agent's tmux session and hands
//      its environment to the plugin, so $TMUX/$TMUX_PANE name that pane and its
//      socket exactly, whatever the session is called and whatever base-index is;
//   4. the session scripts/render-install.ts names for this agent.
// Nothing found means «no pane»: a session name of some other host is never a
// useful guess.

export interface PaneTarget {
  paneTarget: string
  /** `tmux -L <name>`. */
  socketName?: string
  /** `tmux -S <path>`; never set together with socketName. */
  socketPath?: string
  via: 'config' | 'env' | 'own-pane' | 'agent-session'
}

export function resolvePaneTarget(
  mirror: { pane_target: string, socket_name: string },
  env: NodeJS.ProcessEnv = process.env,
): PaneTarget | undefined {
  const socket = mirror.socket_name ? { socketName: mirror.socket_name } : {}
  if (mirror.pane_target) return { paneTarget: mirror.pane_target, ...socket, via: 'config' }
  const override = (env.JARVIS_PANE_TARGET ?? '').trim()
  if (override) return { paneTarget: override, ...socket, via: 'env' }
  const socketPath = env.TMUX?.split(',')[0] // "socketPath,pid,sessionIdx"
  if (socketPath && env.TMUX_PANE) return { paneTarget: env.TMUX_PANE, socketPath, via: 'own-pane' }
  const agent = env.AGENT_ID ?? ''
  // `=` asks tmux for the exact name: without it `channel-a` also matches `channel-ab`.
  if (/^[a-z][a-z0-9_-]*$/.test(agent)) return { paneTarget: `=channel-${agent}:`, ...socket, via: 'agent-session' }
  return undefined
}
