# Install notes: live message, screen dialogs, permission dialogs

One install, one restart. After `./install.sh` the live message is already on,
next to the terminal mirror, with its hooks registered. The dialogs are off until
their config block says otherwise. Each part can be switched off on its own.

## 1. Config blocks

In the plugin's `config.json` (all keys besides `enabled` are optional, the
values shown are the defaults, except the switches: every `enabled` and
`with_mirror` are `false` in the code; `./install.sh` turns on `live_progress`
with `with_mirror`):

```json
{
  "live_progress": {
    "enabled": true,
    "min_edit_interval_ms": 6000,
    "max_edits_per_min": 6,
    "max_edits_per_hour": 90,
    "fold_min_steps": 3,
    "fold_min_sec": 30,
    "with_mirror": true
  },
  "dialogs": {
    "watchdog": { "enabled": true, "after_ms": 20000, "poll_ms": 5000 },
    "relay": { "enabled": true, "after_ms": 3000 },
    "picker_timeout_ms": 300000
  }
}
```

- `live_progress`: the live «Ход работы» message. Details:
  [live-progress.md](live-progress.md). In multichat the owner's chat also
  needs `live_progress: true` in `policy.yaml`.
- `dialogs.watchdog`: reads the session's screen and tells the owner about a
  dialog no message in Telegram covers.
- `dialogs.relay`: option buttons for the known menus. It does nothing
  without the watchdog.
- The permission dialogs of Claude Code itself (the `PermissionRequest` hook)
  need `permission_gate.enabled: true`; see [Claude Code's own dialogs
  in Telegram](../../docs/GUIDE.md#claude-codes-own-dialogs-in-telegram-the-permissionrequest-hook)
  in the guide.

## 2. Hooks

One run of the installer registers everything in the agent's `settings.json`:

```bash
scripts/install-hooks.sh \
  --settings <the agent's settings.json> \
  --chat-id <the owner's chat id> \
  --webhook-url http://127.0.0.1:<webhook port>/hooks/agent \
  --live-progress \
  --permission-request
```

- `--live-progress`: the step feeders of the live message (async `PreToolUse`
  and `PostToolUse` for the tools that make a step, plus `PreCompact`).
  Without the flag the installer follows `live_progress.enabled` in the plugin
  config.
- `--permission-request`: the `PermissionRequest` hook. Optional flag
  `--permission-request-timeout-ms <ms>` (digits only, only together with
  `--permission-request`).
- `--permission-gate` (with `--policy-path`): the separate `PreToolUse` gate.
  Not needed for anything on this page.
- `--live-sentences` is experimental and off by default; leave it out.
- The screen dialogs (`dialogs`) need no hook.

A later run without flags (an update) keeps what is installed: the
`PermissionRequest` entry, the gate entry, the live feeders while
`live_progress.enabled` is true, an earlier `--live-sentences` opt-in, and
every entry that is not the installer's own. A kept gate entry also keeps the
webhook address and the script path it was installed with; after a port or
path change run the installer again with `--permission-gate`.

## 3. What needs a restart

| Change | Takes effect after |
|---|---|
| Plugin code, `config.json` (`live_progress`, `dialogs`, `permission_gate`) | a restart of the channel (the plugin reads both at start) |
| Hooks in `settings.json` (step 2) | a restart of the Claude Code session |
| `/live on`, `/live off` | at once, no restart; the choice survives a restart |

When the channel service starts both the plugin and the session, one restart
of that service covers everything.

## 4. Switching a part off

| Part | Off |
|---|---|
| Live message | `/live off` in the chat (at once), or `live_progress.enabled: false` and a restart, or `TELEGRAM_LIVE_PROGRESS=0` in the plugin's environment. Remove its hooks: the installer with `--no-live-progress` (they stay while `live_phrase.enabled` is true, which needs them too). |
| Sentences in the live message | the installer with `--no-live-sentences` |
| Screen watchdog | `dialogs.watchdog.enabled: false` (or remove the block) and a restart. This switches the buttons off too. |
| Option buttons only | `dialogs.relay.enabled: false` and a restart; dialogs then arrive as text with the keypad |
| `PermissionRequest` hook | the installer with `--no-permission-request`. Switching off only `permission_gate.enabled` leaves the hook in place, and it then answers every dialog with a deny. |
| `PreToolUse` gate | delete the entry with the marker `dashi-permission-gate-hook` from `settings.json` |

With every block absent the plugin sends none of these messages and starts
none of these loops.
