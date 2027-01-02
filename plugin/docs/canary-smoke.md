# Canary smoke runbook

Live verification of the Dashi Channel plugin against a dedicated test bot you own (referred to below as `<test-bot-id>`).

This runbook is for the human operator at the keyboard. The plugin runs as a Claude Code development channel; tests rely on real Telegram messages sent from your own user account, referred to below as `<your-telegram-user-id>` (your numeric Telegram user id — find it via [@userinfobot](https://t.me/userinfobot)).

> Use a separate test bot — never run the canary against a production bot token. Production traffic must stay on the production deployment.

## Pre-flight (run once)

```bash
cd ~/path/to/your/.claude-lab/<agent>/.claude/dashi-plugin-claude-code/plugin
~/.bun/bin/bun install
~/.bun/bin/bun run typecheck
~/.bun/bin/bun test tests/
```

Expected: all three commands exit with code 0.

Shortcut: `./scripts/smoke-local` runs all three steps and prints the launch hint.

## Stop any pre-cutover Python canary (one token, one consumer)

Telegram delivers each update to exactly one long-poll consumer. Before launching the channel plugin, stop any other process consuming this bot's updates so the bot token is free.

> ⚠ Pre-cutover (Python gateway.py) — applicable only if you are migrating from the legacy Python gateway plugin. After 2026-06-15 cutover, this section becomes legacy reference only. Skip if installing fresh.

```bash
# Confirm any pre-cutover Python canary is up
tmux ls | grep channel-canary || echo "no canary tmux session"

# Stop it
tmux kill-session -t channel-canary 2>/dev/null || true

# Verify no leftover python process holding the token
pgrep -af dashi-telegram-canary-bot || echo "clean"
```

Do NOT touch any other production tmux sessions you operate (for example `channel-<your-agent>` sessions running production bot tokens). Those should stay up during canary work.

## Launch the channel plugin

```bash
tmux new-session -d -s channel-canary-test \
  -c ~/path/to/your/.claude-lab/<agent>/.claude/dashi-plugin-claude-code/plugin \
  'TELEGRAM_ALLOWED_USER_IDS=<your-telegram-user-id> \
   TELEGRAM_BOT_TOKEN=$(cat ~/.claude-lab/shared/channel-runtime/canary/secrets/telegram-bot-token) \
   TELEGRAM_STATE_DIR=~/path/to/your/.claude-lab/shared/channel-runtime/canary/telegram \
   TELEGRAM_WORKSPACE_ROOT=/tmp/dashi-channel-canary-workspace \
   claude --dangerously-load-development-channels server:dashi-channel'
```

Here Claude Code takes the server from `plugin/.mcp.json`; a service made by `./install.sh` runs in the workspace instead. Confirm Claude Code's own start questions in the session.

Verify the session is alive:

```bash
tmux ls | grep channel-canary-test
tmux capture-pane -t channel-canary-test -p -S -50
```

Expected: Claude Code prints channel-connected line; plugin stderr shows `telegram channel up, bot_id=<test-bot-id>`.

## Smoke matrix

Each test sends a Telegram DM from your test account (`<your-telegram-user-id>`) to your test bot and verifies the plugin response. Run them sequentially; do not parallelize.

| # | Test | Send | Expected |
|---|------|------|----------|
| 1 | Plain text | "привет" | Claude replies through reply tool |
| 2 | Long answer (HTML chunking) | "напиши большой markdown post про typescript" | Multiple chunks, valid HTML formatting |
| 3 | Reply-to anti-spoof | reply to a bot message with "что ты сказал?" | Claude's prompt contains `<untrusted_metadata type="telegram_reply">` with `sender="agent_previous_message"` |
| 4 | Photo | send a photo | Claude reads inbox path |
| 5 | Document | send a PDF | Channel meta has `attachment_kind=document` |
| 6 | Voice (with LOORE_API_KEY, or GROQ_API_KEY as the alternative) | send voice message | Transcript in `<media>` tag |
| 7 | Voice (without cloud keys or `voice.local`) | send voice message | `transcription_status=missing_key` |
| 8 | Album | send 3 photos in album | Single channel notification with `album_size=3` |
| 9 | /status | "/status" | HTML reply with the state of the plugin and the session |
| 10 | /help | "/help" | HTML reply listing OOB commands |
| 11 | /stop during long task | start a long task, then "/stop" | Status canceled, ack reply |
| 12 | /new | "/new", then the confirm button | The conversation is cleared after the button, not before |
| 13 | Permission allow (Bash; start without `bypassPermissions`) | trigger Bash via Claude, then press Allow button | Bash runs |
| 14 | Permission deny | trigger Bash, press Deny | Bash refused |
| 15 | Webhook (if enabled) | `curl -X POST http://127.0.0.1:8089/hooks/agent -H 'Authorization: Bearer <TELEGRAM_WEBHOOK_TOKEN>' -d '{...}'` | `meta.source=webhook` in Claude context |

For tests 6/7, leave `voice.local` unset. Export `LOORE_API_KEY` or `GROQ_API_KEY` before launch for test 6 and leave both unset for test 7. Restart the tmux session after changing the environment. Cloud recognition sends the audio to the chosen service. The guide covers cloud keys, pricing and the local command. [Voice setup](../../docs/GUIDE.md#7-media-and-voice)

For test 15, only run if the canary launch includes `TELEGRAM_WEBHOOK_PORT` and `TELEGRAM_WEBHOOK_TOKEN`.

### Keystroke commands smoke (PR #81 / #83: `/keys`, `/cc`)

Rows K1–K4 cover the keystroke-injection commands. They require a resolvable tmux pane (a real agent session, not the test-bot canary launched without `$TMUX`). Run them against a live agent session in a private chat from an allow-listed user id.

| # | Test | Send | Expected |
|---|------|------|----------|
| K1 | `/keys` panel renders | "/keys" | Inline keypad reply: digit rows `[1..5]` `[6..0]`, `[✓ y][✗ n][⏎ enter][⎋ esc]`, arrows, `[⇥ tab][␣ space]`, plus `⌫ backspace` and `🧹 clear` |
| K2 | `/keys` tap injects one key | trigger a native Claude Code dialog, tap `1` | Exactly one keystroke lands in the pane (option 1 selected); panel is not consumed — still tappable |
| K3 | `/keys` unauthorized tap | tap a `kkey:` button from a non-allow-listed user id | "not authorized" toast only; no keystroke sent (check `logs/permissions.jsonl`) |
| K4 | `/cc` passthrough | "/cc compact" | `/compact` is typed into the session (Claude Code runs its own slash command); narrow charset rejects shell metacharacters |

Note: the former `/key <tokens>` text command was removed in favor of the `/keys` panel — only `/keys` and `/cc` exist now (see `src/commands/oob.ts` `KNOWN_COMMANDS`).

### Multichat-era smoke (PR #13, #22, #26)

Rows 16–25 cover features introduced after the initial canary baseline: the multichat router, per-chat tmux session pool, tmux mirror, task mirror, telegram-token redaction, and the HTML-by-default reply format. Switches: `TELEGRAM_MULTICHAT_ENABLED` in the environment or `multichat.enabled` in `config.json`, `tmux_mirror.enabled` in `config.json`; the group also needs `policy.yaml` and its hooks ([guide, section 3](../../docs/GUIDE.md#3-several-chats-multichat)). Restart after a change. Below, `<state>` is `multichat.state_dir`.

| # | Test | Send | Expected | Verify |
|---|------|------|----------|--------|
| 16 | MultichatRouter default-OFF | launch without `TELEGRAM_MULTICHAT_ENABLED`, send "ping" in DM from `<your-telegram-user-id>` | The main session handles the message | The reply arrives; `tmux ls` shows no `multichat-*` session |
| 17 | MultichatRouter enabled (group) | launch with `TELEGRAM_MULTICHAT_ENABLED=true` and an allowed group id, mention the bot with "ping" in that group | A session of its own handles the message, the response returns via the outbox | `tmux ls` shows `multichat-<chat-id>`; the reply arrives in the group |
| 18 | TmuxSessionPool reuse | in row 17's group, send a second message within the idle window | The same session answers | `tmux ls` shows the same `multichat-<chat-id>` with the same creation time |
| 19 | TmuxSessionPool idle-kill | wait longer than `idle_ttl_ms` of the chat after row 18, check, then send another message | The idle session is closed and a new one starts with the next message | `tmux ls`: the session is gone, then back with a new creation time; files in `<state>/chats/<chat-id>/outbox/dead-letter/` are still there |
| 20 | TmuxMirror enabled (DM) | with `tmux_mirror.enabled: true`, send "посмотри файлы" in DM from `<your-telegram-user-id>` | One message with the last lines of the terminal appears and is edited | Visually in the chat |
| 21 | TmuxMirror not enabled (group) | repeat row 20 in the group with `streaming: off` and `tmux_mirror: false` | No mirror or progress messages: the typing sign and the final reply | Visually in the group |
| 22 | TaskMirror update | run a task that uses the task list while connected from DM | The task list changes in place as tasks change state | The existing message (the pinned card where it is on) is edited, not reposted |
| 23 | safe-telegram-api redaction | have Claude reply with a made-up string in the form of a Telegram token | The string is replaced with `[REDACTED]` before sending | The chat message contains `[REDACTED]` |
| 24 | `format=html` default | trigger any reply whose content includes `**жирный**` markdown | Bold text in Telegram | Visually in the Telegram client |
| 25 | `format=text` override | ask Claude to reply with `format='text'` and content containing `**stars**` | Stars stay as they are | Visually in the chat |

## Inspection commands

```bash
# Live tail of plugin stderr
tmux capture-pane -t channel-canary-test -p -S -200

# Permission audit log
tail -f ~/.claude-lab/shared/channel-runtime/canary/telegram/logs/permissions.jsonl

# Dead-letter queue
ls -la ~/.claude-lab/shared/channel-runtime/canary/telegram/dead-letter/updates/
```

## Pass criteria

- Rows 1–15 (baseline) produce the expected behavior with no plugin crash.
- Rows 16–25 (multichat-era, conditional on PR #13/#22/#26 features being enabled) pass or are explicitly marked N/A.
- `permissions.jsonl` shows one `allow` entry for test 13 and one `deny` for test 14.
- Dead-letter queue empty (or contains only deliberate failures).
- No production bot received traffic during the run (check any production tmux capture for your own deployment).

If any row fails: stop the plugin, snapshot logs to a dated evidence folder under `loop-coding-runs/<date>-canary/T15-smoke-evidence/`, file an issue against the relevant T-task, and roll back to the previous known-good launcher.

## Rollback to the pre-cutover Python canary

> Applicable only if you are migrating from the legacy Python gateway. Skip this section if you are installing fresh.

```bash
# Stop channel plugin
tmux kill-session -t channel-canary-test

# Restart pre-cutover Python ACK canary
tmux new-session -d -s channel-canary \
  -c ~/path/to/your/.claude-lab/dashi-plugin-claude-code \
  'env DASHI_CHANNEL_RUNTIME_ROOT=~/path/to/your/.claude-lab/shared/channel-runtime PYTHONUNBUFFERED=1 \
   scripts/dashi-telegram-canary-bot --reply-mode claude --claude-max-budget-usd 0.20 --poll-timeout 20'

# Verify
tmux capture-pane -t channel-canary -p -S -30
```

Rollback should take under 30 seconds and is the standard recovery path for any plugin regression.

## Do NOT touch

- Production bot tokens for any of your operator deployments
- The legacy Python gateway path (`~/path/to/your/.claude-lab/shared/gateway/`) and its `config.json`
- any production launchd / systemd job that runs the legacy gateway
- production tmux sessions (anything matching `channel-<your-agent>` that is running a production bot token)

Production cutover requires explicit operator approval and a proven rollback path. Until then, the canary smoke described here is the only live exercise of this plugin.
