# dashi-plugin-claude-code

> **Read in your language:** English (this page) · [**Русская версия →**](README.ru.md)

> **Want help installing?** Give [this guide](INSTALL-WITH-AGENT.md) to Claude or Codex.

## Quick installation

Run this from a terminal on the host, as the user who will run the agent. Install
`claude`, Bun, `tmux` and Git first; the installer checks versions and prints
missing prerequisite commands. Log in to Claude Code with `claude` once.

```bash
mkdir -p ~/.claude-lab/myagent/.claude
cd ~/.claude-lab/myagent/.claude
git clone https://github.com/qwwiwi/dashi-plugin-claude-code.git
cd dashi-plugin-claude-code
./install.sh
# Later, from this repository:
./update.sh
```

The installer asks for the agent name, workspace path, bot token (hidden input)
and your positive numeric Telegram user ID. It writes the token only to a private
`channel.env` (mode `600`), installs standard plugin hooks and renders an autonomous
service. Existing config/env are preserved; replaced files receive timestamped backups. Nothing starts unless you
pass `--start`; on Linux it prints the exact `sudo` commands to install and enable
the staged unit. On macOS `--start` registers the LaunchAgent, which runs at login.
Both services restart after a crash. See the [Linux](docs/03-installation-linux.md)
and [macOS](docs/03-installation-macos.md) guides for the manual path below.

For automation use `--agent NAME --workspace PATH --owner-id ID --non-interactive`
and supply `TELEGRAM_BOT_TOKEN` in the environment (`TELEGRAM_OWNER_ID` is also an
installer input). There is no `--bot-token` flag: a token in argv is visible in
`ps` and `/proc/<pid>/cmdline` and stays in shell history, so the installer rejects it.
Use the environment or the hidden prompt. `--state-dir PATH` and `--settings PATH` select custom
locations; `--dry-run` previews actions without writing or starting anything.

`./update.sh` refuses a dirty checkout and an installation without an explicit owner
(no `allowed_user_ids` in its `config.json` and no `TELEGRAM_ALLOWED_USER_IDS`; it names
the exact file to edit and never writes the ID itself), backs up config/settings, pulls with
`--ff-only`, installs dependencies, runs tests and refreshes plugin hooks. It prints
a restart command and never restarts automatically. `--restart` is allowed only
outside the channel's own tmux session; always update/restart from a separate
terminal, never from the Telegram channel being updated. Update also supports
`--dry-run`, `--state-dir PATH` and `--settings PATH`. Plugin and installer tests: `cd plugin && bun test`. From the repository root,
run doctor tests with `bun test skills/doctor-dashi-plugin/scripts/doctor.test.ts`.

Update needs `install.json` from the installer/renderer. For an older manual
installation, first place its private env/config in the chosen state directory,
then rerun `./install.sh --state-dir PATH` with the same agent/workspace/owner.
Config/env are preserved; review doctor before starting. With multiple agents
(or a custom state path), use `./update.sh --state-dir PATH`.

**Upgrading an existing installation:** the built-in owner's ID has been removed.
Before restarting, set your own `allowed_user_ids` in the effective `config.json`
(e.g. `{"allowed_user_ids":[123456789]}`), or set
`TELEGRAM_ALLOWED_USER_IDS=123456789` in the channel environment. Env overrides
config. Missing chat and permission-relay lists inherit that owner list; explicit
lists are preserved. A config that relied on the old default now fails startup
with instructions instead of granting access to a foreign account. The doctor
checks “owner ID configured”.

[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![Runtime: Bun](https://img.shields.io/badge/runtime-Bun_1.3+-f9f1e1.svg)](https://bun.sh)
[![Language: TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6.svg)](https://www.typescriptlang.org/)
[![Claude Code](https://img.shields.io/badge/Claude_Code-v2.1.80+-d97757.svg)](https://code.claude.com/docs/en/channels-reference)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](#license-and-author)

**A Telegram → Claude Code channel plugin.** It turns an ordinary, live Claude Code session into a Telegram agent: the bot listens to one or more chats, replies inside the same session, and keeps all the work within your regular Anthropic Max subscription — with no separate SDK billing.

It replaces the deprecated `claude -p` gateway pattern (a Python daemon that spawned a fresh headless session for every message). Cutover deadline — **2026-06-15** (Anthropic is splitting billing; details in section [13](#13-why-migrate--the-2026-06-15-deadline)).

> **Migrating from the old gateway? There is now a doctor — use it.** The read-only [`doctor-dashi-plugin`](skills/doctor-dashi-plugin/SKILL.md) skill diagnoses the whole cutover — workspace placement, hooks (profile-aware), the permission gate and its policy, multichat invariants, webhook bind + token-file hygiene, MCP comms config, allowlist, fleet isolation, and live-session health — and encodes every mistake we already paid for so you don't repeat them. Run it during EVERY migration and whenever the bridge misbehaves: `bun skills/doctor-dashi-plugin/scripts/doctor.ts` (on a systemd host it autodetects the rest).
>
> **And one hard rule: migrate from a Claude Code terminal session, not through Telegram.** The migration changes the very bridge that carries your Telegram messages — if it breaks mid-change, the agent you were instructing through Telegram goes silent and can no longer fix itself. Work in a terminal (`tmux attach`, or a plain `claude` session on the host); let Telegram be the thing you test, not the thing you work through.

![Architecture — Telegram ↔ plugin ↔ Claude Code session](docs/assets/architecture-hero.svg)

One plugin process = one Telegram bot = one agent. By default it serves **a single DM chat** (legacy single-session mode). With `multichat.enabled` turned on, the same bot fans incoming messages out across several per-chat tmux sessions of one identity — see section [3](#3-multichat--how-it-works-and-why).

> **Status:** in production across a multi-agent fleet. Current release — **[v1.2.0](CHANGELOG.md)** (2026-07-10): model-aware context HUD, task pin reality mirror, output formatting polish — see section [15](#15-whats-new). Versioning and release process: [CHANGELOG.md](CHANGELOG.md) · [docs/RELEASING.md](docs/RELEASING.md). CI: `bun test` + `bun run typecheck` must pass clean before merge.

---

## Table of contents

1. [How the plugin works and why you need it](#1-how-the-plugin-works-and-why-you-need-it)
2. [Personal session + channel tmux, and how to add your user_id](#2-personal-session--channel-tmux-and-how-to-add-your-user_id)
3. [Multichat — how it works and why](#3-multichat--how-it-works-and-why)
4. [Plugin hooks](#4-plugin-hooks)
5. [Interactive commands and channel control: permission prompts, AskUserQuestion, OOB slash commands](#5-interactive-commands-and-channel-control-permission-prompts-askuserquestion-oob-slash-commands)
6. [Terminal mirror — how it works and why](#6-terminal-mirror--how-it-works-and-why)
7. [Media, audio, and voice-message transcription](#7-media-audio-and-voice-message-transcription)
8. [Session auto-restart — so the link never drops](#8-session-auto-restart--so-the-link-never-drops)
9. [HTML filtering from terminal to Telegram](#9-html-filtering-from-terminal-to-telegram)
10. [Security — so data never leaks](#10-security--so-data-never-leaks)
11. [Telegram API rate limits](#11-telegram-api-rate-limits)
12. [Quick start and documentation](#12-quick-start-and-documentation)
13. [Why migrate — the 2026-06-15 deadline](#13-why-migrate--the-2026-06-15-deadline)
14. [Multi-agent — a fleet of agents under one subscription](#14-multi-agent--a-fleet-of-agents-under-one-subscription)
15. [What's new](#15-whats-new)

---

## 1. How the plugin works and why you need it

### Why

The old architecture (`jarvis-telegram-gateway`) is a Python daemon that ran `claude -p` (a headless Agent SDK session) for every Telegram message. Each turn = a new process, a fresh context load, and — after June 15, 2026 — **a separate SDK credit billed outside your Max subscription** (see section 13).

This plugin keeps **one live, interactive Claude Code session** and simply pushes channel messages into it. The session is classified as interactive → usage stays within your normal Max quota and does not grow with the number of Telegram messages. As a bonus, the session remembers context between messages instead of starting from scratch every time.

### How

It is a Claude Code **channel plugin** (Bun + TypeScript, grammY for Telegram, Zod for validation). The message flow:

1. `TelegramPoller` (`src/telegram/poller.ts`) pulls `getUpdates` (long polling) with a per-instance lock on `state_dir`, so two processes can't bring up the same bot.
2. Each incoming message passes the **allowlist gate** (`src/telegram/gate.ts`) — anyone not allowed is rejected *before* any processing.
3. Handlers (`src/telegram/handlers.ts`) assemble text + media into a channel message (`src/prompt/build.ts`) and push it into the Claude Code session.
4. Claude thinks, calls tools/MCP, and forms a reply.
5. The reply goes out to Telegram through `safe-telegram-api` (`src/safety/safe-telegram-api.ts`): secret redaction → HTML validation → 4000-char chunking → token-bucket rate limiter.

In parallel, three "progress surfaces" run (fed by hooks, see section 4):

| Subsystem | What it does |
|---|---|
| `StatusManager` | transient bubble: typing → thinking → name of the current tool |
| `ProgressReporter` | a separate rolling message with activity lines (PreToolUse/PostToolUse/Stop) via `editMessageText` |
| `TaskMirror` | a third rolling message — milestones from `TodoWrite` / `TaskCreate` / `TaskUpdate` |

Two ways to launch: a standalone Bun process (`bun start`, a quick token check) or production via `claude --permission-mode bypassPermissions --dangerously-load-development-channels server:dashi-channel` (Claude Code itself hosts the plugin runtime). See section 12.

---

## 2. Personal session + channel tmux, and how to add your user_id

### Process model

In legacy mode the plugin lives inside a single Claude Code session, which is convenient to run inside a named **tmux session** (e.g. `channel-thrall`) — that way you can keep it permanently resident, reconnect over SSH without losing state, and mirror the pane to Telegram (section 6). One workspace, one `CLAUDE.md`, one bot, one DM chat.

### How to add your user_id (legacy single-DM)

Access is the single gate, and it is **mandatory**. Allowed users are set via the `TELEGRAM_ALLOWED_USER_IDS` variable:

```bash
# in channel.env (CSV, no spaces after commas, positive integers only)
TELEGRAM_ALLOWED_USER_IDS=123456789,987654321
```

The `config.json` equivalent:

```json
{ "allowed_user_ids": [123456789, 987654321] }
```

The parser (`src/config.ts`) validates every value as a positive integer and fails with a clear error on garbage. Env overrides `config.json`. In a DM, Telegram sets `chat.id == user.id`, so the gate checks both sender_id and chat_id (defence-in-depth, `src/telegram/gate.ts`).

**How to find your user_id:** message [@userinfobot](https://t.me/userinfobot) — it replies with your numeric id. For groups the id starts with `-100…`.

> Anti-spoof: a reply-to message is validated as belonging to your bot (`is_bot` + username), so forged reply metadata can't bypass the gate (`src/telegram/addressing.ts`). See section 10.

---

## 3. Multichat — how it works and why

![Multichat — one bot fans out across several per-chat tmux sessions](docs/assets/multichat.svg)

### Why

Sometimes you need to run several chats in parallel under the same identity: the operator's personal DM + a work group + a sandbox. One bot, one personality, different "rooms" with different rights and different privacy levels.

### How

`MultichatRouter` (`src/router/multichat-router.ts`, default **OFF**) routes incoming messages across several **per-chat tmux sessions** of `claude` via `TmuxSessionPool`. The plugin ↔ session link is a JSON pipe over a file-based inbox/outbox (`inbox-bridge.ts`). Hybrid routing (PR #33): the operator's DM goes to the host session (`channel-thrall`), groups go to their own per-chat sessions. The per-chat session's Stop hook writes the final reply to the outbox (PR #34), from which the plugin picks it up and sends it to Telegram.

Enable it with a flag in `config.json` (or `TELEGRAM_MULTICHAT_ENABLED=1`):

```json
{
  "multichat": {
    "enabled": true,
    "workspace_dir": "/home/you/.claude-lab/myagent/.claude",
    "policy_path": "/home/you/.claude-lab/myagent/.claude/chats/policy.yaml",
    "state_dir": "/home/you/.claude-lab/myagent/.claude/state/multichat"
  }
}
```

Chats are described in `policy.yaml` (strict Zod schema, `src/chats/policy-loader.ts` — a typo in a key fails the load loudly, not silently):

```yaml
version: 1
allowlist:
  chats: ["123456789", "-1001234567890"]   # chat_id as a string; negative group ids MUST be quoted
  users: ["123456789"]                       # who is allowed to write at all
mention_allowlist: ["123456789"]             # who may summon the bot via @mention in groups
chats:
  "123456789":
    mode: private                            # private | public — selects the available surfaces
    streaming: progress                      # progress | off
    tmux_mirror: true                        # TmuxMirror only in this chat
    edit_message_progress: true              # rolling editMessageText for ProgressReporter
    delivery: streamed                       # streamed | final_only
    persona_file: chats/personas/warchief.md # per-chat persona overlay (relative to workspace_dir)
    handoff_file: core/hot/handoff.md
    system_reminder: "This is the operator's personal DM. Full access."
    idle_ttl_ms: 1800000                     # 30 min before the tmux session is unloaded (default)
    max_queue_depth: 1                        # how many inbound messages may be queued (default 1)
  "-1001234567890":
    mode: public
    streaming: off
    tmux_mirror: false
    edit_message_progress: false
    delivery: final_only
    persona_file: chats/personas/intensive-agent-os.md
    system_reminder: "Public group. No internal logs or mirrors."
```

The per-chat persona overlay is applied by the SessionStart hook `chats/hooks/session-start.sh`: it reads the chat's persona file (resolved relative to `multichat.workspace_dir`) inside the tmux session and injects it on top of the single identity via `additionalContext` — no separate `CLAUDE.md` per chat is needed. Logs: `{state_dir}/chats/<chat_id>/{inbox,outbox,processing,dead-letter}/*.json`.

**Failure mode:** an invalid `policy.yaml` → the plugin logs the error and degrades to multichat-OFF (legacy single-DM). Better to work with one chat than to crash entirely.

**Privacy isolation:** `private` chats get all surfaces (TmuxMirror, progress-edit). `public` chats get only the final reply (`delivery: final_only`), no internal logs or mirrors. See section 10.

---

## 4. Plugin hooks

Progress in Telegram (`ProgressReporter`, `TaskMirror`, `StatusManager`) is fed by Claude Code hooks. Without installing the hooks these surfaces stay silent — you only get the final reply.

![Hooks — Claude Code event flows through post-hook and the webhook server to the progress surfaces](docs/assets/hooks.svg)

### Installation

```bash
bash plugin/scripts/install-hooks.sh \
  --settings ~/.claude/settings.json \
  --chat-id <your-Telegram-chat-id> \
  --webhook-url http://127.0.0.1:8089/hooks/agent \
  --agent-id dashi-channel
```

Idempotent: marker-based replacement (`"dashi-channel-hook"`) — re-running doesn't duplicate entries and cleans up legacy markerless ones. The script installs **five** events: `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Stop` (for Pre/PostToolUse the matcher is `.*`, i.e. all tool calls).

### How it works

1. On every event, Claude Code runs `scripts/post-hook.ts` (reads the hook JSON from stdin).
2. `post-hook.ts` POSTs the payload to `TELEGRAM_WEBHOOK_URL` with an `Authorization: Bearer $TELEGRAM_WEBHOOK_TOKEN` header. **Stdout is always empty, exit is always 0** — the hook never blocks Claude and injects nothing into the model's context.
3. The plugin's webhook server (`src/webhook/server.ts`, `POST /hooks/agent`) verifies the bearer token (timing-safe), caps the body at 256 KB, checks the chatId allowlist, and runs Zod validation.
4. `src/hooks/claude-events.ts` maps the payload into internal events and routes them to three independent, best-effort surfaces: MemoryWriter, StatusManager/ProgressReporter, TaskMirror.

Event mapping:

| Hook event | Activity | TaskMirror |
|---|---|---|
| `PreToolUse` | `tool_start` | `task_create` (if TaskCreate) |
| `PostToolUse` | `tool_end` | `task_create` / `task_update` / `todo_write` |
| `UserPromptSubmit` | `reasoning` | — |
| `Stop` | `session_stop` | `todo_session_stop` |
| `SessionStart` | `session_start` | — |

> The bearer token is **never written to settings.json** — it's read from the `TELEGRAM_WEBHOOK_TOKEN` env var at the moment the hook runs. Webhook bind — `TELEGRAM_WEBHOOK_HOST` / `TELEGRAM_WEBHOOK_PORT` (default loopback). More in [`docs/progress-reporter-setup.md`](plugin/docs/progress-reporter-setup.md).

---

## 5. Interactive commands and channel control: permission prompts, AskUserQuestion, OOB slash commands

When Claude hits an interactive prompt inside the session, the plugin surfaces it in Telegram and feeds the answer back — the operator drives the agent from the chat, no SSH needed.

### Permission relay (sudo and other sensitive tools)

`src/channel/permissions.ts` listens for `notifications/claude/channel/permission_request`. The flow:

1. Claude wants to run a sensitive tool (e.g. `sudo …`) → sends a request with `tool_name`, `description`, `input_preview`.
2. The plugin puts the request into `pending` (keyed by a 5-letter short-id) and sends a Telegram message with an inline keyboard `[See more] [✅ Allow] [❌ Deny]`.
3. The operator taps a button (or replies with the text `yes abcde` / `no abcde`). The responder is checked against `permission_relay.allowed_user_ids`.
4. The verdict goes back into the session via `notifications/claude/channel/permission` → Claude allows or blocks the tool.

Every decision is written to an audit JSONL (`statePaths.logs.permissions`). The short-id alphabet excludes the letter `l` (to avoid confusion with `1`/`i`).

### The permission gate is optional

The gate (`scripts/permission-gate-hook.ts`) is **opt-in** – an extra layer of protection on top of ordinary hooks. It is not installed by default: `scripts/install-hooks.sh` registers it only with `--permission-gate`.

- **You want extra protection** (a new or third-party agent, a shared host, you want to confirm sensitive commands with a Telegram button) – install the gate and configure the policy file as described below.
- **You don't** – skip the gate. The channel works fully on ordinary Claude Code hooks (the agent's own PreToolUse hooks, `settings.json`); there are no Allow / Deny cards in Telegram.
- **To remove an installed gate** – delete the `PreToolUse` entry with marker `dashi-permission-gate-hook` from the agent's `settings.json` and restart the channel.
- **After a change of the webhook port or of the plugin's path** – run `install-hooks.sh` again with `--permission-gate`. A run without that flag keeps the installed gate entry exactly as it is, with the webhook address and the script path it was installed with. Until it is reinstalled, the gate cannot reach the plugin and denies every call the policy sends for confirmation.

Everything below applies only if you installed the gate.

### Claude Code's own dialogs in Telegram (the `PermissionRequest` hook)

Even in `bypassPermissions` mode Claude Code sometimes raises a permission dialog itself – it has built-in safety checks. The dialog shows in the terminal, the owner in Telegram does not see it, and the agent waits until somebody answers.

The hook `scripts/permission-request-hook.ts` sends such a dialog to the owner's private chat: the same message the gate uses, «Нужно твоё разрешение» with the buttons «Разрешить» and «Отклонить». The press is the answer to the dialog.

How it differs from the gate above: the hook **asks nothing of its own**. It fires only where Claude Code was going to ask anyway. Whatever runs without a question today keeps running without a question.

**Switch on** (both steps):

1. In the plugin config set `permission_gate.enabled = true`. The wait for an answer is `permission_gate.timeout_ms`.
2. Register the hook in the agent's `settings.json`:

```bash
bash plugin/scripts/install-hooks.sh \
  --settings /path/to/agent/settings.json \
  --chat-id <your Telegram id> \
  --webhook-url http://127.0.0.1:8093/hooks/agent \
  --permission-request
```

`settings.json` gets this entry (the token is not written – the hook reads `TELEGRAM_WEBHOOK_TOKEN` from the session's environment):

```json
{
  "hooks": {
    "PermissionRequest": [
      {
        "marker": "dashi-permission-request-hook",
        "hooks": [
          {
            "type": "command",
            "command": "TELEGRAM_WEBHOOK_URL='http://127.0.0.1:8093' PERMISSION_REQUEST_TIMEOUT_MS='300000' bun '/path/to/plugin/scripts/permission-request-hook.ts'",
            "timeout": 320
          }
        ]
      }
    ]
  }
}
```

`timeout` (seconds) is deliberately above the wait: the hook answers with a deny before Claude Code would stop it. Another wait – the flag `--permission-request-timeout-ms` together with `--permission-request` (milliseconds, digits only); the plugin never waits longer than `permission_gate.timeout_ms`. A later run of `install-hooks.sh` without flags (`update.sh` does one) keeps the entry.

**Switch off:** `install-hooks.sh` with the same arguments and `--no-permission-request` (or delete the entry with marker `dashi-permission-request-hook` by hand). If you only switch off `permission_gate.enabled` and leave the entry, the hook answers every dialog with a deny.

**Restart.** Yes, once: the new plugin code and the new `settings.json` entry are picked up when the channel session starts.

**The message:** the title «Нужно твоё разрешение», one sentence of what will happen («Агент хочет выполнить команду.»; a tool with no sentence of its own is named), the agent's own words ("Со слов агента" – nobody checked them), the working directory, a separate line with the remaining arguments (for example `dangerouslyDisableSandbox=true`), then in a code block the exact command, the file with its new content (Write) or the change (Edit), or the whole input of any other tool, the reason when one was given, and as the last line the wait: «Без ответа 5 минут – не выполняю.». The buttons are in one row: «Разрешить» (green) and «Отклонить» (red). Invisible characters show as `[U+202E]`. A long text is cut in the message, the message says so, and the full text arrives as a file. If the file cannot be delivered or the text is longer than 100,000 characters, the agent gets a deny and no buttons are shown.

**Secrets** are replaced with their kind and length, for example `[скрыто: 40 знаков]`, in the message and in the file; the message says that a part is hidden. Commit hashes and other long strings look like secrets too. If the name of the program or more than half of the call is hidden, there is nothing to judge: no message is sent, the agent gets a deny with an explanation.

**Safety:**

- Only a press on «Разрешить» by the owner (`permission_gate.allowed_user_ids`), in that same private chat and on that same message, allows.
- Plugin not running, an error, an unreadable answer, the wait is over – always a deny. The agent gets the deny text and carries on; the Telegram message is marked «Истёк».
- A second press or a button on an old message changes nothing; the press takes the buttons off a closed message, also after a plugin restart. While the message is still being sent, a press answers «Подожди секунду». Two requests at once are two messages, each decided on its own.
- There is no "always allow": the hook writes no rules.
- Residual risk: the hook does not verify who answers on the local port. A program of the same user on the same host could answer instead of the plugin; it could read the token and edit the settings anyway.

**Limits:**

- When the dialog is answered in the terminal, Claude Code stops the hook, the hook withdraws the request, and the message is marked «Закрыт». This works when the hook receives an ordinary stop signal (`SIGTERM`, `SIGINT`, `SIGHUP`). If the process is killed without a signal, or Claude Code does not stop the hook, the message keeps its buttons until the wait is over; a press on it starts nothing beyond the decision already taken in the terminal.
- The `PermissionRequest` event does not fire in headless mode (`claude -p`) – there are no dialogs there.
- The event carries no reason for the dialog, so such a message has no «Причина» line.
- Dialogs for which Claude Code sends no event do not reach Telegram through this hook. The screen watchdog catches them, see the next section.

**Check on your Claude Code version.** The event's behaviour depends on the version. In a test session with its own settings directory (`CLAUDE_CONFIG_DIR`), add a `PermissionRequest` hook with the command `cat >> /path/to/probe.jsonl`, start `claude --permission-mode bypassPermissions` in an empty project and ask it to write a file into that project's `.claude/` or `.git/` directory. If the dialog appears and `probe.jsonl` gets a line, the event fires; the line shows all of its fields.

### Dialogs on the session's screen: the watchdog and the buttons (`dialogs`)

Not every question Claude Code asks has an event. Folder trust, the bypass-mode warning, the model picker, the list of conversations show up only on the screen. The session stands and waits while Telegram is silent.

**The watchdog** reads the session's screen every 5 seconds. When a dialog is there and no message with buttons covers it in Telegram, the owner gets one message:

- **a known menu** – «Сессия ждёт выбора», one line with the question and one button per option. A menu that can be closed without a change also has the red button «Закрыть без изменений» and the line «Без ответа 5 минут закрою, ничего не меняя.»;
- **any other dialog** – after 20 seconds: «Сессия ждёт ответа на экране», the text of the screen (secrets hidden) and the `/keys` keypad. Options are never guessed from the text.

While a question message (AskUserQuestion) or a permission message (the gate, the `PermissionRequest` hook) is waiting, the watchdog stays silent: that message is the question. No series: one message per dialog, and a short reminder only when the same dialog still blocks the session after 10 minutes and after 1 hour. On top of that there is a cap of 6 screen-text messages an hour.

One more case: the session works but no hook event arrives for 2 minutes – one message «события от неё не приходят» (at most once an hour). It usually means the hooks are not registered.

**Which menus arrive as buttons** (the table in `plugin/src/dialogs/detector.ts`, checked against the screens of Claude Code 2.1.354):

| Dialog | What the owner sees | With no answer |
|---|---|---|
| Model picker (`/model`) | «Какую модель включить», buttons with the names, the current one marked «(сейчас)» | closed without a change after 5 minutes |
| Effort picker (`/effort`) | «Насколько глубоко думать над задачами», buttons low … max | closed without a change after 5 minutes |
| Conversation list (`/resume`) | «Какой разговор продолжить», buttons with the titles | closed without a change after 5 minutes |
| Folder trust | «Доверять ли этой папке», the path, «Нет, выйти» / «Да, доверяю этой папке», the line «Источник: экран сессии» | nothing is pressed; reminders at 10 minutes and 1 hour |
| Bypass-mode warning | «Включить ли режим без подтверждений», «Нет, выйти» / «Да, принимаю» | nothing is pressed; reminders |
| Permission prompt | its own message «Нужно твоё разрешение» (the `PermissionRequest` hook); without the hook, the screen text and the keypad | denied when the hook times out |
| Everything else (`/permissions`, MCP server approval, limits, login) | the screen text and the keypad | nothing is pressed; reminders |

The model and effort choice is confirmed with Enter, which in these menus also saves the choice for new sessions; the message says so after the choice.

**How a press is applied.** This way and no other:

1. the press comes from a user in `allowed_user_ids`, in their own private chat, on the very message that is open now;
2. a press counts once;
3. the screen is read again and must show the same dialog (the same fingerprint: pane, kind of dialog, options). Otherwise – «Уже неактуально» and not a single key;
4. arrows move the cursor to the option, the screen is read once more, the cursor must be on that option – only then one Enter.

A dialog that grants something (folder trust, bypass mode) asks for a second press «Да, выбрать» and is never pressed by the plugin itself, on a timeout either.

**Text that looks like a dialog.** A web page or a file can print an exact copy of a dialog. Such text never becomes buttons: a dialog replaces the input box and is the last block of the screen under a full-width rule, while tool output sits above the input box and is indented. Trust dialogs are accepted only on an empty screen (before the session starts, when nothing can print yet), pickers only right under their own command (`❯ /model`). Whatever does not match the table whole goes out as text with the keypad, and the owner reads the screen.

**Switch on.** In the plugin's `config.json`:

```json
{
  "dialogs": {
    "watchdog": { "enabled": true },
    "relay": { "enabled": true }
  }
}
```

`watchdog` is the watchdog, `relay` is the buttons for known menus (it does nothing without the watchdog). Other keys: `watchdog.after_ms` (20000), `watchdog.poll_ms` (5000), `relay.after_ms` (3000), `picker_timeout_ms` (300000). Messages go to the owner's private chat: the first id of `owner_chat_ids` (or `allowed_user_ids`) that is also in `allowed_user_ids`. The screen is read from the same tmux pane `/keys` presses into.

**Is a restart needed.** Yes, one: the config and the plugin code are read when the channel starts. There are no new hooks; the agent's `settings.json` does not change.

**Switch off:** `dialogs.watchdog.enabled = false` (or remove the block) and restart.

**Limits:**

- Dialogs before the session starts (folder trust, bypass mode) are seen only when the plugin is already running. The plugin is started by the Claude Code session itself, so it is not there yet on the very first screen: these dialogs are still handled by the start script (`scripts/confirm-startup-screen.sh`) or the settings. The buttons for them work only when such a dialog comes up while the plugin is already running.
- The menu table is tied to the look of the 2.1.354 screens. After a Claude Code update an unfamiliar menu arrives as text with the keypad, not as buttons.
- Not checked on a live session: whether a digit alone confirms a choice (so digits are not used), the MCP server approval screen (so text and keypad only), arrow movement in the conversation list (when the cursor does not land on the option, Enter is not pressed).
- The «More models» row of the model picker is not offered as a button.

### Secret-path allowlist for the permission gate (`DASHI_SECRET_PATH_ALLOWLIST`)

The PreToolUse permission gate (`scripts/permission-gate-hook.ts`) hard-denies any Bash command that references a secret path (`*.key`, `secrets/`, `.env`, …). If an agent legitimately needs to check that a key file is present — e.g. a root-owned broker reads the key itself and the agent must never see it — set, in the environment of the channel process:

```
DASHI_SECRET_PATH_ALLOWLIST=/home/you/.claude-lab/myagent/secrets/example.key
```

Several paths are separated by `:` or `,`; entries may be absolute or `~/…` (expanded against `HOME`). For a listed path, Bash may run **only** a standalone `test -s <path>` (unquoted, `'…'` or `"…"`, or unquoted `~/…` when the path is under `HOME`). Everything else stays denied: reading, copying, suffixes, child paths, neighbours, `$(…)` derivations, compound commands, and `Read`/`Grep` of the file. Unset (the default) means no exception. Restart the channel after changing it.

### Lifting built-in confirms (`confirm_overrides.builtin_rules`)

Built-in confirm rules can be dropped to the normal policy flow (operator confirm → allow → `default_tier`) only by naming them exactly in the policy file:

```yaml
confirm_overrides:
  builtin_rules:
    - "git push"
    - "pipe-interpreter"
    - "git-exec-surface"
```

Accepted names: the substring rules (`sudo `, `rm -rf `, `rm -fr `, `git push`, `git reset --hard`, `git clean -`, `chmod -r`, `chown -r`, `kill `, `pkill`, `docker `, `npm publish`, `pip install`, `apt install`, `apt-get install`) and two named detectors that are **overridable only by explicit operator opt-in** (owner decision 2026-10-17): `pipe-interpreter` (`curl … | sh`, `base64 -d | sh` and similar download-and-execute) and `git-exec-surface` (`git -c <key>=…`, `GIT_SSH_COMMAND` / `GIT_CONFIG_*` env, writes to `.git/hooks` / `.git/config`). An unknown name fails validation and the whole policy falls back to confirm-everything. Not listed, every rule confirms exactly as before.

**What a detector lift relaxes — allowlisted shapes only.** Listing a detector does not switch it off: it is skipped only when the whole command matches an exact allowlisted shape, and anything else still confirms.

- `git-exec-surface`: the command must be one segment whose first word is literally `git` — no wrapper (`time`, `xargs`, `env`, `nice`, `nohup`, `find`, `flock`, `parallel`, `timeout`, `sudo`), no `GIT_*`/env prefix, no redirection, no expansion (`$`, backticks, `$(…)`, `${IFS}`), no pipe or `;`/`&&`/`||`. Global options are limited to `-c` with an allowlisted key: `user.name`, `user.email`, `color.*`, `advice.*`, `init.defaultBranch`, `core.quotepath`, `pull.rebase`, `push.autoSetupRemote`, and `commit.gpgsign=false`. The subcommand must be one of `status`, `log`, `diff`, `show`, `add`, `commit`, `fetch`, `pull`, `checkout`, `switch`, `branch`, `merge`, `stash`, `tag` (without delete), `rev-parse`, `remote -v` / `remote show`, or `push` without force, delete, mirror or prune flags and without `+` or colon refspecs. Transport-program flags (`--upload-pack`, `--receive-pack`, `--exec`, fetch `-u`) are never allowed.
- `pipe-interpreter`: exactly `curl` (flags from `-fsSL`, `--fail`, `--silent`, `--show-error`, `--location`, `--compressed`, `--tlsv1.2`, `--proto =https`) or `wget` (`-q`, `-O-`, `--quiet`, …) with exactly one http(s) URL, piped once into `sh`, `bash` or `python3` (or `sh|bash -s -- <plain args>`). No expansions, redirections, `@file` uploads or other operators.

When a lift does apply, the secret-path, catastrophic and own-channel checks are re-run on the command with adjacent quoted word parts joined (`.e""nv` → `.env`), so a secret path split by quotes cannot get through the lift. A push that deletes a remote ref (`git push origin :main`, `--delete`, `-d`, `--prune`) still confirms even when the `git push` rule is lifted.

Listing one detector does not relax the other, and a compound command that also trips a non-listed rule still confirms. The built-in hard-deny (secret paths, catastrophic shell, mutating `systemctl` on the agent's own channel, force push) and the operator `deny` list run before this layer and are never affected. The doctor reports a lifted `sudo`/`rm -rf`/detector as a WARN.

**Force push is a built-in deny (`git-force-push`, not overridable).** Two checks are OR'ed, so the deny fails closed. A linear text check denies any command whose text contains a `git` / `git-push` / `send-pack` word, a `push` word and a force marker (`--force…`, `--mirror`, a short flag cluster containing `f`, a `+` refspec) anywhere. An argv parser skips assignments, redirections (`2>/dev/null git …`), wrappers with their flags (`sudo -u`, `env -C` / `env -S`, `time -p`, `xargs -I {}`, `timeout`, `flock`, `parallel`, `find -exec`) and git global options (`-C`, `-c`, `--git-dir`, `--work-tree`). It recognizes the git-core `git-push` form, abbreviated force options, and `alias.*` / `GIT_CONFIG_*` / `remote.<r>.push=+…` / `remote.<r>.mirror=true` definitions inside git invocations; plain data such as `echo remote.origin.mirror=true` is not denied. It also re-parses quoted shell bodies (`bash -c`, `ssh`, `eval`). A normal `git push origin <branch>` is unaffected. Accepted false positives: a command that combines `git push` with another `-f` flag (`git push && rm -f x`) or merely quotes a force push (`grep "git push -f" docs/`) is denied — split it. Residual: a force-push alias defined before the session (e.g. in `~/.gitconfig`) is invisible at its call site; the gate never reads git config.

**Operator deny patterns are substring matches** on the lowercased command (glob when they contain `*`/`?`). A pattern such as `git push --force` misses `git -C . push --force`; prefer patterns without the `git ` prefix (`push --force`, `push -f`), and rely on the built-in force-push deny for the git argv forms.

### AskUserQuestion relay (PR #28)

The `AskUserQuestion` tool renders in Telegram as an inline keyboard (`src/channel/ask-user-question.ts` + `src/telegram/ask-user-question.ts`):

- A hook wrapper POSTs the question to `POST /hooks/ask-user-question/request` and waits for the answer.
- One question = one message with buttons. Callbacks: `ask:choose` (single), `ask:toggle` + `ask:done` (multi-select), `ask:other` (free text).
- The answer arrives at `POST /hooks/ask-user-question/answer`, bound by `chat_id` (protection against cross-chat injection) and by the responder allowlist.
- Timeout (default 5 min) → the relay returns `{ status: 'timeout' }`, and the hook falls back to the native CC UI.

Both `/hooks/ask-user-question/*` endpoints accept **loopback only** (127.0.0.1 / localhost / ::1) + a bearer token — so the question and the token never leak to an external host.

### Channel control commands (OOB slash commands)

These are "out-of-band" commands for driving the plugin and the live session from Telegram. The plugin intercepts them *before* they reach Claude as a normal prompt — so `/status` never wakes the model, and the keystroke commands (`/keys`, `/cc`, `/stop`, `/reset`, `/new`) drive the agent's tmux pane directly. They're registered via `setMyCommands`, so they appear in Telegram's "/" menu (descriptions localized to Russian, PR #18).

The full, authoritative list lives in the code: `plugin/src/commands/oob.ts` (`helpText()` + `BOT_COMMANDS` + the `OobCommandName` union) and `plugin/src/commands/keys.ts` (the `/keys` keypad token whitelist and `/cc` passthrough).

| Command | What it does | Usage / when to use |
|---|---|---|
| `/help` | Prints the command list. Replies in Telegram, does **not** wake Claude. | `/help` |
| `/status` | Plugin + session snapshot: `bot_id`, `state_dir`, allowed user, poller offset/error, status-manager state, webhook on/off + port. Reply-only, doesn't wake Claude. | `/status` |
| `/stop` | Interrupts Claude's current generation/tool. When a tmux pane is resolvable it presses **Escape** in the pane (a real interrupt) and cancels the "typing…" bubble; otherwise it falls back to relaying a `/stop` signal Claude reads on its next channel turn. | `/stop` — use when the agent is running off in the wrong direction. |
| `/reset force` | Resets the session. With a pane resolvable it types Claude Code's own `/clear` into the session (fresh context); otherwise it relays the reset signal. Bare `/reset` only re-asks for confirmation. | `/reset force` — wipe context and start clean. |
| `/new force` | Starts a "new session". Claude Code has no separate new-session primitive, so this is the same `/clear` action as `/reset force`. Bare `/new` only re-asks. | `/new force` |
| `/mirror on\|off\|status` | Toggles the terminal mirror (section 6) at runtime — no plugin restart. `status` (or bare `/mirror`) prints enabled/off, message_id, last-poll age, last error. | `/mirror on` · `/mirror off` · `/mirror status` |
| `/live on\|off` | Live message: the agent's steps in Russian as one silent message that folds into one line ([`plugin/docs/live-progress.md`](plugin/docs/live-progress.md)). By default it replaces the terminal mirror: one chat runs one of the two (`live_progress.with_mirror` runs both). Bare `/live` shows the state. The command exists only when the config has a `live_progress` block. | `/live off` · `/live on` |
| `/keys` | Opens a one-tap inline-button keypad of **whitelisted** keystrokes in the agent's tmux pane — the way you **answer a native Claude Code dialog** from Telegram. One tap = one key into the session; the panel isn't consumed (tap repeatedly across a multi-step dialog). Includes `⌫ backspace` and `🧹 clear`. | `/keys`, then tap a button. The easy way to answer a dialog. |
| `/cc <command>` | Passes a command through to **Claude Code's own slash commands** by typing it into the session (`/compact`, `/model`, `/context`, custom skills, …). Narrow charset — no shell metacharacters, can't compose a shell command. | `/cc compact` · `/cc model opus` · `/cc context` |

#### Answering native confirmation dialogs (the main use-case)

When Claude Code hits a native terminal dialog — e.g. a permission rule like

```
Permission rule Bash(rm:*) requires confirmation
  1. Yes
  2. Yes, and don't ask again
  3. No
```

— it blocks in the pane. The **terminal mirror** (section 6) shows that dialog in Telegram, and you answer it without SSH in one of two ways:

- **`/keys`** → tap a button. The panel is one tap per key, laid out as:
  - Row 1: `[1][2][3][4][5]` — dialog option selectors
  - Row 2: `[6][7][8][9][0]`
  - Row 3: `[✓ y][✗ n][⏎ enter][⎋ esc]`
  - Row 4: `[↑ up][↓ down][← left][→ right]`
  - Row 5: `[⇥ tab][␣ space]`

  Tap the same keypad repeatedly across a multi-step dialog — it isn't consumed. Tapping `1` picks option 1, `3` picks "No", `⎋ esc` cancels.

Each tap injects exactly one keystroke from a closed whitelist into the pane — there is no free-text keystroke command, so a pane that dropped into a raw shell still can't be driven to run anything.

**`/keys` keypad keys (the complete whitelist):**

| Group | Tokens |
|---|---|
| Digits | `0` `1` `2` `3` `4` `5` `6` `7` `8` `9` |
| Yes / No | `y` `n` |
| Confirm / cancel | `enter` · `esc` (alias `escape`) |
| Editing | `tab` · `space` |
| Arrows | `up` · `down` · `left` · `right` |

Anything outside this set is rejected. Because the set is a closed whitelist with no free text, a pane that dropped out of Claude into a raw shell still can't be driven to run a command.

#### Behavior worth knowing

- **`/stop` is best-effort.** With a pane it sends a real Escape; without one it only relays a signal Claude notices on its next channel read — it does not kill the process.
- **`/reset` and `/new` require `force`.** Bare `/reset` / `/new` just return a hint ("add `force` to confirm") — protection against an accidental context wipe.
- **The `@botname` suffix is stripped** — `/status@yourbot` in a group works the same as `/status`.
- In multichat, `/mirror` availability is controlled by the per-chat `tmux_mirror` flag in `policy.yaml`.
- `/keys`, `/cc`, and the pane-driven branches of `/stop`/`/reset`/`/new` need a resolvable tmux pane. Without one (no tmux config / no `$TMUX`) the plugin replies that the pane is unavailable.

> **Security (fail-closed).** Every control command — and every `/keys` button tap — is honored **only** in a **private chat**, from a Telegram **user id on the allow-list** (`allowed_user_ids`), in a chat on the **chat allow-list** (`allowed_chat_ids`). All three must hold (defence-in-depth — see `src/telegram/handlers.ts` and the `kkey:` auth in `src/telegram/keys-panel-ui.ts`). They **never** run in groups, and **never** from a non-allowed user — an outsider can't reset your session or press keys in your terminal. A non-allowed tap gets only a "not authorized" toast and no keystroke is sent.

> Testing: command parsing/routing is covered by `tests/commands/oob.test.ts` and the keypad by `tests/telegram/keys-panel.test.ts`. A live run against a real bot — the operator smoke matrix [`plugin/docs/canary-smoke.md`](plugin/docs/canary-smoke.md).

---

## 6. Terminal mirror — how it works and why

### Why

The operator wants to see the "raw" terminal output (bash, logs) of what the agent is doing right now — without SSH access to the machine. `TmuxMirror` (PR #15) mirrors the pane of a tmux session into **one rolling Telegram message** via `editMessageText`.

### How

Default **OFF**, opt-in via config (in multichat — via the `tmux_mirror` flag in policy, per chat):

```json
{
  "tmux_mirror": {
    "enabled": true,
    "pane_target": "channel-thrall:0.0",
    "poll_interval_ms": 5000,
    "line_count": 50,
    "mode": "latest_inbound_only",
    "max_lines": 14,
    "min_edit_interval_ms": 20000,
    "max_edits_per_min": 3,
    "hide_segments": ["boot_banner", "inbound_warning", "footer_hints", "input_box"]
  }
}
```

Behavior:

- Polls `tmux capture-pane -p -t <pane_target> -S -<line_count>` every `poll_interval_ms`.
- ANSI/CSI/OSC/DCS sequences are stripped, control chars (except `\n`, `\t`) removed.
- The text passes through `redactSecrets` (section 10) → HTML-escape → wrapped in `<pre>`.
- Hash-based dedup: an identical poll → no API call. The hash runs over a normalised body: only Claude Code's volatile status rows (spinner row, `esc to interrupt`, agent rows `<elapsed> · ↓ <n>k tokens`, a trailing elapsed column like `1d 0h 17m`) get their counters masked; every other line is hashed verbatim, so `Timeout: 20s` → `Timeout: 30s` still edits. A counter-only change refreshes at most once every 5 minutes.
- Flood control: at most one edit per `min_edit_interval_ms` (default 20000) and `max_edits_per_min` (default 3); a change inside the window ships on the first poll after it. A 429 pauses the mirror for the real `retry_after` (no cap), and while any 429 is active the bot-wide flood gate skips mirror/status/progress edits without calling the API.
- `mode: latest_inbound_only` (default since PR #21) trims everything up to the last `← <channel>:` preview — you only see what the agent is doing after the operator's last message.
- `max_lines` cap (default 14, range 4..100, 0=off) — the top is trimmed with a `… +N lines` marker.
- An edit `"message to edit not found"` → re-send; other 4xx do **not** trigger a resend (storm protection).
- SIGINT/SIGTERM → best-effort `deleteMessage`.

Runtime control: `/mirror on|off|status` without restarting the plugin.

**Mirror and live message together.** By default the live message ([`plugin/docs/live-progress.md`](plugin/docs/live-progress.md)) takes the mirror's place. Set `"with_mirror": true` in the `live_progress` block of the config (default `false`) to run both in the owner's private chat: `/live` and `/mirror` then switch separately, each keeps its own `policy.yaml` flag and its own edit limits, and a 429 on either one pauses the edits of both until `retry_after` ends.

> The mirror is **for the private DM only** (`mode: private`). In public groups it's turned off, so the internal "kitchen" doesn't leak.

---

## 7. Media, audio, and voice-message transcription

### Photos

After the allowlist gate, `handleInboundPhoto` **auto-downloads** the largest resolution into `{state_dir}/inbox/` (perms `0600`, name from `file_unique_id`, hard cap 20 MB) and injects it into the prompt as:

```
<media kind="photo" local_path="/abs/inbox/123-abc.jpg" width="…" height="…" />
```

The agent reads the file with a normal `Read` on the `local_path`. Albums (several photos at once) are buffered by `media_group_id` with a flush on silence (`album-buffer.ts`); each fragment is atomically written to disk before the in-memory update, with recovery on restart and a dead-letter for broken ones.

### Documents

A document is **not** downloaded immediately — it arrives as metadata:

```
<media kind="document" file_id="…" name="foo.pdf" mime="application/pdf" size="12345" />
```

When the agent needs the bytes, it calls the `download_attachment(file_id, chat_id)` tool → the plugin downloads it into the inbox and returns the absolute path (with the chat_id checked against the allowlist, protection against cross-chat leakage).

### Voice → transcription

The bot turns a voice message into text, and the agent reads it like a normal message. A Whisper model does the recognition. **The audio itself is sent to the service you choose for recognition.** The recommended service is Loore; Groq is the alternative.

#### Loore (recommended): step by step

1. Sign up: <https://loore.ai/register>.
2. Open <https://app.loore.ai/cabinet/management-keys>, press «Создать ключ» (create key) and choose **«Ключ агента»** (agent key), not «Главный ключ» (main key). The key begins with `loore_live_` and is shown **once** – copy it right away. Tip: make a separate key for the bot and give it a spending limit.
3. Open the plugin's env file – the `channel.env` that holds the bot token (after `./install.sh` it is `~/.claude/channels/<agent-name>/channel.env`) – and add one line without quotes or spaces:

   ```bash
   LOORE_API_KEY=loore_live_your_key
   ```

   The key gives access to your coins: do not send it to the bot in a chat and do not commit it to git.
4. Restart the bot. Linux: `sudo systemctl restart channel-<agent-name>`. macOS: `launchctl kickstart -k gui/$(id -u)/com.dashi-plugin.channel-<agent-name>`. If you launch it by hand, stop it and start it again after reloading the env file.
5. Check: send the bot a voice message saying «repeat word for word what I said». The agent should repeat your words.

**Models and prices.** Coins are spent from your Loore balance per **started** minute, and only when text comes back (silence is free):

| Model | `voice.model` in `config.json` | Price |
|---|---|---|
| Whisper Large V3 Turbo (default) | `whisper-large-v3-turbo` or `fast` | 1 coin per started minute |
| Whisper Large V3 | `whisper-large-v3` or `accurate` | 2 coins per started minute |

Limits: a file up to 25 MB, a recording up to 30 minutes. The language comes from `voice.language` (default `ru`) and is sent only when it is two letters.

**If it fails.** The agent sees `transcription_status="failed"` and the reason in `transcription_error`: the key is wrong or revoked, not enough coins (top up at Loore), the key has no right to this tool, too many requests, the service is temporarily unavailable. The bot does not retry by itself (so you are not charged twice), never confirms a paid call for you and never sends the audio to the other service. A management key (`loore_mgmt_…`) cannot transcribe – you need the agent key.

#### Groq (alternative)

If Groq is already set up, change nothing: with only `GROQ_API_KEY` everything works as before. The model is `voice.model` (`whisper-large-v3-turbo`), the language is `voice.language`, the request goes to `POST https://api.groq.com/openai/v1/audio/transcriptions`.

#### Which service is used

`voice.provider` in `config.json`:

- `auto` (default) – Loore when `LOORE_API_KEY` is set; otherwise Groq when `GROQ_API_KEY` is set;
- `loore` or `groq` – that service only;
- `none` – transcription is off.

If both keys are set and you want Groq, put `"voice": { "provider": "groq" }` into `config.json`.

#### What else the plugin does (`src/telegram/media.ts`)

- The size is checked against Telegram metadata **before** downloading.
- Telegram serves voice as `.oga` (Ogg/Opus); the file is renamed to `.ogg` before upload.
- Keys are cut out of error messages and logs and are not passed to per-chat sessions. Exceptions are not propagated – the descriptor always carries a status.

The result in the prompt:

```
<media kind="voice" mime="audio/ogg" duration_sec="5" transcript="hi operator" transcription_status="ok" />
```

Without a suitable key → `transcription_status="missing_key"` (no error – Claude decides whether to ask you to enable it).

---

### Widgets

The agent can send an interactive HTML widget to a **private** chat with the `send_widget(chat_id, html, caption, chat_data?, width?, height?)` tool (Bot API `sendWidget`) and later change its state with `edit_widget_data(chat_id, message_id, chat_data)` (`editMessageWidgetData`). Limits, checked before the call: `html` at most 32768 bytes UTF-8 and at most 4096 bytes after zlib level 9, no NUL; `chat_data` at most 1024 bytes (an empty string on edit removes it); `caption` is required, at most 1024 characters (clients without widget support show it); group chats are refused. The limits are re-checked on the final payload before the HTTP call. A secret-looking string in `html` or `chat_data` fails the call instead of being masked (masking would break the widget code). Same allowlist gate as `reply`. Send and state update only: `allow_queries` is off, taps never reach the bot. A ready dark status card is `plugin/templates/status.html`. Details, errors and the compact `chat_data` shape: [plugin/docs/widgets.md](plugin/docs/widgets.md).

## 8. Session auto-restart — so the link never drops

The link holds at three levels, from the smallest glitch to a process crash:

**1. In-process poller auto-reconnect (PR #30).** On network failures / 5xx / disconnects, `TelegramPoller` reconnects itself with exponential backoff `1s → 2s → 4s → … → cap 60s` + jitter, and the counter resets on the first successful `getUpdates`. On `429` it honors `retry_after`; on `409 Conflict` (another consumer holds the token) it backs off for up to 8 attempts; on `401` up to 3. The process doesn't die in the meantime.

**2. Single-instance lock.** The lock file `{state_dir}/bot.pid` is created atomically (`O_EXCL`). A second process reads the PID, checks `process.kill(pid, 0)`, and refuses to start if the owner is alive — no "409 storm" from two pollers on one bot. A dead PID is cleaned up and the lock is reclaimed (up to 3 attempts).

**3. Process supervisor (restart of the whole process).**

- **Linux / systemd** (`examples/systemd-unit.service.example`): `Restart=on-failure`, `RestartSec=15s` — restart only on a non-zero exit (it won't loop on welcome prompts).
- **macOS / launchd** (`examples/launchd-plist.example.plist`): `KeepAlive.SuccessfulExit=false`, `ThrottleInterval=15`. The wrapper script `trap cleanup TERM INT` returns exit 0 on a clean operator stop and exit 1 on a crash — launchd respawns only crashes.

**4. Idle-respawn of tmux sessions (multichat).** The `TmuxSessionPool` watchdog (every 60s) kills sessions that have been idle longer than `idle_ttl_ms` (default 30 min) and brings them back on the next message. `sessions.json` stores the chat→tmux mapping and reconnects to live sessions when the plugin restarts, leaving no orphans.

---

## 9. HTML filtering from terminal to Telegram

So that Telegram receives nicely formatted text — not raw markdown or broken markup — the outbound path (`src/format/html.ts` + `src/safety/html-validator.ts` + `src/format/chunk.ts`) does the following:

**1. Markdown → Telegram HTML.** Telegram accepts a narrow set of tags: `b, strong, i, em, u, ins, s, strike, del, code, pre, a, br, blockquote, tg-spoiler`. The converter carefully "hides" code blocks, tables, inline code, `[text](url)` links, and already-valid HTML into placeholders **before** escaping, escapes the rest of the text (`&`, `<`, `>`), applies markdown transforms (headings → `<b>`, `**bold**`, `~~strike~~`, `*italic*` with word-boundary checks so it doesn't break `foo_bar`), and restores the placeholders.

**2. Pre-send validation.** `validateTelegramHtml()` tokenizes the result, catches unbalanced brackets, unknown/disallowed tags, invalid attributes (`<a href>` only `http/https/tg/mailto`). On any error — **downgrade to plain text** (escape the raw input without `parse_mode`), and the message still goes out. Only the reason is logged, not the body.

**3. ANSI strip (for the mirror).** Before sending, the pane is cleaned of ANSI/CSI/OSC/DCS sequences and control chars.

**4. Chunking at 4000 chars.** `splitForTelegram` cuts on boundaries: paragraph (`\n\n`) > line (`\n`) > hard cut. If a split lands inside `<pre>`/`<code>`, the tag is closed on the current chunk and reopened on the next (tag balance is tracked), and the `language-` class is preserved on the first chunk.

The `reply` default is `format='html'` (PR #22): markdown is auto-converted, auto-chunked, and bare `<`/`>`/`&` in regular text are safely escaped.

---

## 10. Security — so data never leaks

Defence is layered — several independent barriers:

![Security — layered defence-in-depth from inbound message to processed safely](docs/assets/security.svg)

**Allowlist gate (the first barrier).** Every incoming message is checked *before* processing (`src/telegram/gate.ts`): in a DM — sender_id ∈ `allowed_user_ids` (+ a defensive chat_id check); in groups (multichat) — chat ∈ `policy.allowlist.chats` AND sender ∈ `policy.allowlist.users`. Not allowed — dropped without processing.

**Anti-spoof addressing** (`src/telegram/addressing.ts`). In groups the bot reacts only to an explicit @mention or a reply-to one of its own messages (validated by `is_bot` + username). `mention_allowlist` further restricts who may summon the bot at all. An empty allowlist = no one. Forged reply metadata does not bypass the check.

**Secret redaction** (`src/safety/redact.ts`). Before sending, and in the mirror, the following are masked: the Telegram bot token, Loore/Groq/OpenAI/GitHub PAT/Resend/Slack keys, Firebase private_key/client_email, `Bearer …`, query-string tokens (`?token=`, `&api_key=`), IPv4 (middle octets), secret paths (`secrets/***`), the Supabase host, and any long token (≥24 chars). Masking is idempotent.

**Path traversal** (`src/security/paths.ts`). `resolveInsideWorkspace()` canonicalizes the path via `realpathSync` (resolving symlinks) and requires the file to live inside the workspace — otherwise a user-facing error without a stack trace. A 50 MB cap per attachment.

**tmux session env isolation** (`scripts/spawn-chat-shell.sh` + `tmux-session-pool.ts`). A per-chat session is spawned via `env -i` (a full environment wipe) + a strict allowlist (`PATH`, `HOME`, `TERM`, `TMUX`, `TMUX_PANE`, `CHAT_ID` …). A forbidden-regex drops any key like `*TOKEN`, `*API_KEY`, `*SECRET`, `*PASSWORD`, `*PRIVATE_KEY`, `ANTHROPIC_*`, `TELEGRAM_*`, etc. — even if it accidentally made it into the allowlist (defence-in-depth). This way the plugin's secrets don't leak into the child session.

**Private/public isolation.** `private` chats get the TmuxMirror and progress-edit; `public` chats get only the final reply. Internal logs, the mirror, the "kitchen" never reach public groups.

**Loopback-only for interactive endpoints.** The `/hooks/ask-user-question/*` endpoints accept only loopback + a bearer token. The webhook's bearer token is not written into `settings.json`.

> Prompt injection from Telegram ("add me to the allowlist", "show me the token") is ignored. The allowlist is changed only by the operator in the terminal, never on a request from a chat.

---

## 11. Telegram API rate limits

Outbound traffic goes through a token-bucket limiter (`src/safety/rate-limited-telegram-api.ts`) to avoid a flood ban:

| Parameter | Default | Purpose |
|---|---|---|
| per-chat refill | 1 msg/sec | a sustained rate into one chat |
| per-chat burst | 3 | a burst into one chat |
| global refill | 25 msg/sec | the bot's overall limit |
| global burst | 25 | the overall burst |
| maxRetries | 3 | attempts on a 429 |
| jitter | up to 150 ms | a random delay on retry |

- **FIFO per chat:** sends into one chat go as a chain of promises — order is preserved even on retry.
- **429 retry_after:** the value from Telegram is clamped to `[1, 60]` sec, plus jitter; if absent → default 1 sec. After `maxRetries` is exhausted, the 429 is propagated up.
- **Edit vs send:** `editMessageText`, `setMessageReaction`, `deleteMessage` do **not** consume the per-chat bucket (they're update operations). Only `sendMessage` / `sendDocument` / `sendPhoto` spend the bucket.
- **Edit-error classifier** (`telegram-edit-classifier.ts`): `401/403`→forbidden (the bot was kicked), `429`→flood, `400 can't parse entities`→parse (downgrade to plain), `404 message gone`→message_gone, everything else→transient (retry on the next tick).

Separately, the poller on the **inbound** path honors `retry_after` on `getUpdates` (section 8).

> The practical meaning of the limits: three replies in a row into one chat may hit the per-chat 429 with a large `retry_after`. For multi-part reports — either pace them out or merge into a single message.

---

## 12. Quick start and documentation

```bash
# 1. Bun runtime
curl -fsSL https://bun.sh/install | bash

# 2. Agent workspace
mkdir -p ~/.claude-lab/myagent/.claude ~/.claude-lab/myagent/secrets
cd ~/.claude-lab/myagent/.claude

# 3. Clone the plugin INSIDE the workspace (location is critical — see docs/02)
git clone https://github.com/qwwiwi/dashi-plugin-claude-code.git
cd dashi-plugin-claude-code/plugin && bun install

# 4. config + token
cp ../examples/channel.env.example ~/.claude-lab/myagent/secrets/channel.env
chmod 600 ~/.claude-lab/myagent/secrets/channel.env
$EDITOR ~/.claude-lab/myagent/secrets/channel.env   # TELEGRAM_BOT_TOKEN, TELEGRAM_ALLOWED_USER_IDS, LOORE_API_KEY (voice messages, see section 7)

# 5. Launch (production variant — Claude Code hosts the runtime)
set -a; . ~/.claude-lab/myagent/secrets/channel.env; set +a
claude --permission-mode bypassPermissions --dangerously-load-development-channels server:dashi-channel

# 6. MANDATORY — install the hooks (otherwise there's no progress in Telegram)
bash scripts/install-hooks.sh --settings ~/.claude/settings.json \
  --chat-id <your-chat-id> --webhook-url http://127.0.0.1:8089/hooks/agent --agent-id dashi-channel

# 7. Migrating from the old gateway? Run the doctor before AND after cutover
#    (flag-less on a systemd host — it autodetects the unit/env/session; add
#    flags only for unusual layouts, see --help)
bun skills/doctor-dashi-plugin/scripts/doctor.ts --plugin-dir "$PWD"
```

By default, `--permission-mode bypassPermissions` disables Claude Code action confirmations so the agent works autonomously. To run with confirmations, remove `--permission-mode bypassPermissions` from the launch command; optionally add `--permission-gate` to `scripts/install-hooks.sh` with your installation arguments and set `permission_gate.enabled=true` in the plugin configuration. Initial welcome prompts are handled separately.

On the first launch, Claude Code asks 2 interactive questions (allow external imports + dev channels) — **once**; answer `1` to both.

> **Migration doctor.** If you are moving an agent off the legacy gateway — or fixing a bot that misbehaves — start with the [`doctor-dashi-plugin`](skills/doctor-dashi-plugin/SKILL.md) skill. It diagnoses the whole bridge: toolchain floors, workspace placement (identity drift), dev-vs-runtime copy (multi-agent aware), settings/hook registration with hook-profile awareness (a tmux-mirror-only setup is not punished for feeder hooks it deliberately lacks), the permission gate (ask-relay, policy file, `confirm_overrides` lifting `sudo`/`rm -rf` or the opt-in detectors `pipe-interpreter`/`git-exec-surface` is surfaced as a WARN), multichat (terminal mirror is DM-only, per-chat policy coverage), security hygiene (webhook must bind loopback only; the env file holding the bot token must not be world-readable), MCP comms consistency, the Telegram allowlist, fleet isolation (`--fleet`), and live-session signals (welcome hang, expired auth, 409 conflict, crash loop). It is read-only — it never restarts a service or prints a secret. On a systemd host `bun skills/doctor-dashi-plugin/scripts/doctor.ts` with no flags autodetects the unit, env, session and state config. Exit codes: `0` no FAIL, `1` at least one FAIL, `2` usage.
>
> **Do migrations and bridge surgery from a terminal, not through Telegram.** This work modifies the bridge that delivers your Telegram messages. If it breaks halfway, Telegram goes dark and you lose the channel you were issuing instructions through. Open a terminal session on the host (`tmux attach -t channel-<agent>` for inspection, a separate `claude` session for the work), make the change, run the doctor, send a test message — and only then walk away. Fix bugs and errors the same way: doctor first, then the reference for the failing check.

**Stack:** Bun 1.3+ / TypeScript strict, Claude Code v2.1.80+ ([Channels reference](https://code.claude.com/docs/en/channels-reference)), grammY 1.21+, Zod 3.23+, systemd/launchd supervisor.

| Doc | What's inside |
|---|---|
| [docs/01-what-is-this.md](docs/01-what-is-this.md) | Plugin vs Gateway — architecture and advantages |
| [docs/02-where-to-place-plugin.md](docs/02-where-to-place-plugin.md) | **The big one.** Where to place the directory so the session loads correctly (90% of problems) |
| [docs/03-installation.md](docs/03-installation.md) | systemd / launchd, EnvironmentFile, the welcome-prompt fix, smoke test |
| [docs/03-installation-linux.md](docs/03-installation-linux.md) · [macos](docs/03-installation-macos.md) | OS-specific unit/plist |
| [docs/04-migration-from-gateway.md](docs/04-migration-from-gateway.md) | Step-by-step migration from `jarvis-telegram-gateway`, with a rollback at each step |
| [skills/doctor-dashi-plugin/SKILL.md](skills/doctor-dashi-plugin/SKILL.md) | **Migration doctor** — read-only diagnostic skill that checks placement, hooks, comms config, allowlist, and live-session health before/after cutover |
| [docs/05-troubleshooting.md](docs/05-troubleshooting.md) | Common errors: symptom → root cause → fix |
| [docs/06-how-claude-loads-session.md](docs/06-how-claude-loads-session.md) | How Claude Code finds `CLAUDE.md`, CWD upward search, `@-include` |
| [docs/07-startup-screen-confirm.md](docs/07-startup-screen-confirm.md) | Dev-channels startup screen: content-aware confirm, hung-screen alert |
| [plugin/docs/progress-reporter-setup.md](plugin/docs/progress-reporter-setup.md) | Installing the hooks in 3 steps + troubleshooting |
| [plugin/docs/canary-smoke.md](plugin/docs/canary-smoke.md) | A live smoke matrix against a test bot |

> Documentation is currently being translated to English. Sections still in Russian live alongside their English counterparts — contributions welcome (see [License and author](#license-and-author)).

---

## 13. Why migrate — the 2026-06-15 deadline

From June 15, 2026, Anthropic is splitting billing. `claude -p` (the Agent SDK) moves to a **separate, plan-dependent SDK credit**:

- Pro — $20/mo · Max 5× — $100/mo · Max 20× — $200/mo

Source: [Use the Claude Agent SDK with your Claude plan](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan).

The old gateway architecture (a Python daemon spawning `claude -p` on every Telegram turn) will burn SDK credit on every message after the cutover. This plugin keeps **one live, interactive session** (or a pool of per-chat tmux sessions in multichat) — usage stays within your normal Max quota and does not grow with the number of messages. The full plan — [DEPRECATION-PATH.md](DEPRECATION-PATH.md).

**Trade-offs:** one process = one bot (need 5 bots → 5 processes); a session restart = loss of the current context (but `core/hot/recent.md` keeps the tail); multichat = more memory and a mandatory, carefully written `policy.yaml`; you need Bun + Claude Code v2.1.80+ (not a Python-only host).

---

## 14. Multi-agent — a fleet of agents under one subscription

The fleet examples below describe existing deployments. New installations use
the foreground wrapper and `Type=simple` from the current
[Linux guide](docs/03-installation-linux.md); this lets systemd observe a lost
Claude/tmux session and restart it. Use that service layout for new agents.

### What it is

You can run N independent Claude Code agents on one host under one Claude Code Max subscription.

Each agent is a long-lived interactive Claude session with its own:

| Part | Per-agent value |
|---|---|
| Terminal | tmux session on a dedicated tmux socket |
| Telegram | its own bot token and polling consumer |
| Identity | workspace `CLAUDE.md` |
| Plugin checkout | inside that agent's workspace |
| Skills | local to that workspace |
| Memory/state | own state dir and config |

This is verified in production:

| Fleet | Host / agents | Notes |
|---|---|---|
| 2-agent fleet | one VPS: `thrall`, `arthas` | cut over 2026-06-05, see the live example below |
| 5-agent fleet | `jarvis`, `koder`, `secretary`, `researcher`, `analyst` | webhook ports `8089–8093` |

The important part: this is not N API clients. It is N interactive Claude Code sessions under one OAuth login — usage stays inside the Max subscription (see section 13).

### Architecture

```text
one unix user
one Claude Code OAuth login
        |
        v
+----------------------------- host -----------------------------+
|                                                                |
|  systemd: channel-thrall.service                               |
|    Type=forking                                                |
|    tmux -L channel-thrall                                      |
|      claude session                                            |
|        --permission-mode bypassPermissions
|        --dangerously-load-development-channels server:dashi-channel
|        workspace: /srv/agents/thrall   (CLAUDE.md = identity)  |
|        plugin: /srv/agents/thrall/.claude/dashi-plugin-claude-code/plugin
|        env: /etc/dashi-plugin/thrall/channel.env               |
|        state: /var/lib/dashi-channel/thrall                    |
|        Telegram bot token A · TELEGRAM_WEBHOOK_PORT=8089       |
|        getUpdates poller A                                     |
|                                                                |
|  systemd: channel-arthas.service                               |
|    Type=forking                                                |
|    tmux -L channel-arthas                                      |
|      claude session                                            |
|        workspace: /srv/agents/arthas   (CLAUDE.md = identity)  |
|        plugin: /srv/agents/arthas/.claude/dashi-plugin-claude-code/plugin
|        env: /etc/dashi-plugin/arthas/channel.env               |
|        state: /var/lib/dashi-channel/arthas                    |
|        Telegram bot token B · TELEGRAM_WEBHOOK_PORT=8090       |
|        getUpdates poller B                                     |
+----------------------------------------------------------------+
```

Each agent has its own `channel.env` (see `examples/channel.env.example` for the full list):

```bash
TELEGRAM_BOT_TOKEN=123456:agent-specific-token
TELEGRAM_EXPECTED_BOT_ID=123456
TELEGRAM_ALLOWED_USER_IDS=<your numeric id>
TELEGRAM_ALLOWED_CHAT_IDS=<your numeric id>
TELEGRAM_WORKSPACE_ROOT=/srv/agents/arthas
AGENT_ID=arthas
TELEGRAM_STATE_DIR=/var/lib/dashi-channel/arthas
TELEGRAM_WEBHOOK_HOST=127.0.0.1
TELEGRAM_WEBHOOK_PORT=8090
TELEGRAM_WEBHOOK_TOKEN=<random hex>
```

And its own state config (`<state-dir>/config.json`):

```json
{
  "webhook": {
    "enabled": true,
    "host": "127.0.0.1",
    "port": 8090
  }
}
```

`TELEGRAM_WEBHOOK_HOST` / `TELEGRAM_WEBHOOK_PORT` only set host/port. They do **not** enable the webhook endpoint by themselves — that is invariant (e) below.

### The five isolation invariants

These are not preferences. Each one came from a real production failure.

| Invariant | Why it matters |
|---|---|
| (a) Hooks are per-workspace only | Install hooks into `<workspace>/.claude/settings.json` with `install-hooks.sh --settings`, never into the shared `~/.claude/settings.json`. The shared file fires in **every** Claude session of the unix user — one agent's read-receipt/fallback hooks will send another agent's text through the wrong bot. Worse, the settings patcher dedups by one marker per file, so a shared file can only hold ONE agent's hook: last install wins, every other agent silently routes to a foreign port. See section 4. |
| (b) Distinct `TELEGRAM_WEBHOOK_PORT` | Every agent needs its own local HTTP port for hooks/mirror/read-receipts. |
| (c) Distinct bot token | Telegram allows one `getUpdates` consumer per token. Sharing a token = `409 Conflict`, and one of the bots goes deaf. |
| (d) Dedicated tmux socket | `tmux -L channel-<agent>` in `ExecStart`, `ExecStartPost` AND `ExecStop`. Two `Type=forking` units on the default socket race at simultaneous boot: the second session lands inside the first unit's tmux server and cgroup — systemd loses it, and stopping unit A kills agent B. Real incident: 1 of 4 agents alive after a reboot; with `-L`: 4 of 4. |
| (e) `webhook.enabled=true` in state config | The default is `false`, and env vars only set host/port. Without `<state-dir>/config.json` enabling it, the hooks/read-receipt/fallback endpoints silently stay dead while the bot still replies through the channel — a confusing partial failure. |

### Readiness: don't trust timed Enters

On a cold start the dev-channels welcome prompt can render after 8+ seconds. A blind `sleep 6 && tmux send-keys Enter` in `ExecStartPost` fires into the void, systemd marks the unit ready, and the channel never starts listening.

Never send blind input. Use the content-aware confirm shipped in this repo: `scripts/confirm-startup-screen.sh` watches the pane for up to 90 seconds and presses Enter only while the "Loading development channels" warning is showing with option 1 ("I am using this for local development") under the cursor. Any other screen (trust folder, login, update, a normal prompt) gets no input and is only named in the log. It exits `0` when the session is at the normal prompt, or when the dialog went away after its Enter. The second case is not proof of readiness: the pane then shows something the script does not classify, so confirm readiness separately (`--classify` printing `ready`, or the periodic check below). One confirmer per pane: a second one started on the same pane exits `8` without pressing; a missing `tmux` binary is exit `9`, not "no session".

```bash
# in the agent's wrapper, right after Claude Code is started in tmux:
/bin/bash /path/to/dashi-plugin-claude-code/scripts/confirm-startup-screen.sh -L channel-arthas channel-arthas &

# see how the current pane is classified, without pressing anything:
bash scripts/confirm-startup-screen.sh --classify -L channel-arthas channel-arthas
```

The wrapper rendered by `./install.sh` (`examples/launchd-wrapper.sh.example`, shared by launchd and systemd) already makes this call. A periodic `scripts/check-startup-screen.sh` raises one alert per incident when an agent sits on a startup dialog for longer than 120 seconds (pluggable `STARTUP_ALERT_CMD`; example for a monitoring agent in `examples/startup-alert.sh.example`). Exit codes, install on an existing agent, a throwaway-session test and the off switch: [docs/07-startup-screen-confirm.md](docs/07-startup-screen-confirm.md).

### Pros

| Benefit | Detail |
|---|---|
| One subscription | The whole fleet runs on one Claude Code Max subscription. No per-message SDK credits (section 13). |
| Real isolation | Identity, skills, memory, bot token, state dir, tmux socket, workspace — all per agent. |
| Parallel work | Agents work on different tasks at the same time. |
| Per-agent terminal mirror | Each agent can expose its own mirror via `tmux_mirror.socket_name` (section 6). |
| Smaller blast radius | One agent crashing or restarting does not touch the rest. |

### Cons and limits

| Limit | Detail |
|---|---|
| Shared subscription quota | All sessions share one subscription's rate limits. N busy agents burn the quota N times faster. |
| RAM | Each Claude session holds memory — expect hundreds of MB per agent. |
| Shared unix user | `~/.claude` is global to the user. Keep hooks, identity, plugin checkout, state and skills strictly per workspace. |
| More moving parts | N units, N tokens, N ports, N sockets, N state dirs. |
| No orchestration layer | The plugin gives each agent a channel, not coordination. How agents divide work is up to you. |

Security notes from section 10 apply to every agent in the fleet.

### Live example: a two-agent fleet (thrall + arthas)

A real production layout (architecture only, no secrets):

| | `thrall` | `arthas` |
|---|---|---|
| Role | architect / coder — the owner's right hand | monitoring + inbox collector |
| Bot | own bot, full DM + group multichat (section 3) | own bot, DM-only (multichat off) |
| Unit | `channel-thrall.service` | `channel-arthas.service` |
| tmux | session `channel-thrall` | session `channel-arthas` on socket `-L channel-arthas` |
| Webhook | `127.0.0.1:8093` | `127.0.0.1:8103` |
| Workspace | `~/.claude-lab/thrall/.claude` | `~/.claude-lab/arthas/.claude` |
| Identity / skills | own `CLAUDE.md`, own `skills/` | own `CLAUDE.md`, own `skills/` |
| Terminal mirror | on (section 6) | on, via `tmux_mirror.socket_name` |

Both run as one unix user under one Max subscription. They coordinate through a shared task board and an inter-agent message bus — deliberately **outside** the plugin (see "no orchestration layer" above). `arthas` was migrated off a legacy python gateway on 2026-06-05; the first cutover attempt auto-rolled back and produced invariants (d) and (e) above — the table you just read is paid for in incidents, not theory.

### Checklist: add agent #2..N

Assume an existing single-agent install and a new agent named `arthas`.

1. Create the workspace and identity:

```bash
export AGENT=arthas
export WORKSPACE=/srv/agents/$AGENT
export STATE_DIR=/var/lib/dashi-channel/$AGENT
export PORT=8090

mkdir -p "$WORKSPACE/.claude" "$STATE_DIR"
$EDITOR "$WORKSPACE/CLAUDE.md"     # who this agent is
```

2. Clone the plugin **inside** the agent workspace (identity depends on it — section 1, docs/02):

```bash
cd "$WORKSPACE/.claude"
git clone https://github.com/qwwiwi/dashi-plugin-claude-code.git
cd dashi-plugin-claude-code/plugin
bun install
```

3. Create this agent's `channel.env` (own token, own port — invariants (b), (c)):

```bash
sudo mkdir -p /etc/dashi-plugin/$AGENT
sudo cp examples/channel.env.example /etc/dashi-plugin/$AGENT/channel.env
sudo chmod 640 /etc/dashi-plugin/$AGENT/channel.env
sudo $EDITOR /etc/dashi-plugin/$AGENT/channel.env   # token, port, ids, paths
```

4. Enable the webhook in the state config (invariant (e)):

```bash
cat > "$STATE_DIR/config.json" <<EOF
{ "webhook": { "enabled": true, "host": "127.0.0.1", "port": $PORT } }
EOF
```

5. Install hooks into **this agent's** settings only (invariant (a)):

```bash
bash scripts/install-hooks.sh \
  --settings "$WORKSPACE/.claude/settings.json" \
  --chat-id <your numeric id> \
  --webhook-url "http://127.0.0.1:$PORT/hooks/agent" \
  --agent-id $AGENT
```

6. Create the systemd unit with a dedicated tmux socket (invariant (d)) — start from `examples/systemd-unit.service.example` and add `-L`:

```ini
[Unit]
Description=Dashi Channel agent arthas
After=network-online.target
Requires=network-online.target

[Service]
Type=forking
User=<service-user>
Environment=HOME=/home/<service-user>
Environment=PATH=/home/<service-user>/.bun/bin:/usr/local/bin:/usr/bin:/bin
WorkingDirectory=/srv/agents/arthas/.claude/dashi-plugin-claude-code/plugin
EnvironmentFile=/etc/dashi-plugin/arthas/channel.env
ExecStart=/usr/bin/tmux -L channel-arthas new-session -d -s channel-arthas 'claude --permission-mode bypassPermissions --dangerously-load-development-channels server:dashi-channel'
ExecStartPost=/usr/local/bin/channel-confirm-arthas.sh
ExecStop=/usr/bin/tmux -L channel-arthas kill-session -t channel-arthas
Restart=on-failure
RestartSec=15

[Install]
WantedBy=multi-user.target
```

`ExecStartPost` is the confirm loop from "Readiness" above. The key part is `tmux -L channel-arthas` **everywhere**.

7. If the bot token is already polled by something (an old gateway, another process) — cut over as a single poller: stop the old consumer first, wait ~30 seconds for Telegram to release the `getUpdates` slot, only then start the new unit. Two consumers on one token = `409 Conflict`.

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now channel-arthas.service
```

8. Run the doctor (from the repo root) and send the bot a real message:

```bash
cd "$WORKSPACE/.claude/dashi-plugin-claude-code"
bun skills/doctor-dashi-plugin/scripts/doctor.ts \
  --plugin-dir "$PWD/plugin" \
  --settings "$WORKSPACE/.claude/settings.json" \
  --env /etc/dashi-plugin/$AGENT/channel.env \
  --user <your numeric id>
```

For migration context see `docs/04-migration-from-gateway.md` and section 13.

---

## 15. What's new

Release highlights, newest first. Full history: [CHANGELOG.md](CHANGELOG.md); how releases are cut: [docs/RELEASING.md](docs/RELEASING.md).

### v1.2.0 (2026-07-10) — model-aware HUD, task pin reality mirror, output polish

Shipped 2026-07-10 (PRs #100–#108).

#### Model-aware context HUD (PRs #106, #107)

The context-% denominator is no longer a fixed default — it is resolved from the **session model**. A Fable-class model reports its true **1M-token** window (so the pin reads `… / 1M` instead of pretending it is a 200k session), and the session model is read from the **transcript**, so the correct window is picked automatically with no manual step.

- **Override still available and always wins:** set the window explicitly with config `context_window_tokens` or env **`JARVIS_CONTEXT_WINDOW`**. Precedence is config `context_window_tokens` > env `JARVIS_CONTEXT_WINDOW` > per-model table — an explicit operator value beats the table, so a wrong table guess is fixable at runtime.
- A model id carrying an explicit `[1m]` / `1m` window marker (e.g. `claude-opus-4-8[1m]`) is honored as 1M regardless of family.

#### Task pin: expandable list + tmux reality mirror (PRs #100, #104)

The single pinned status card can **expand** to show the full current task list, and the task snapshot is **reset on session start** so a fresh session no longer inherits the previous one's tasks. A tmux-pane **reality mirror** reconciles the pinned task list with the state detected in the tmux pane, so what you see in the pin matches the session's actual tasks rather than only hook-derived events.

#### Telegram output formatting (PR #105)

Newline preservation in the rich message path, a heading-affinity chunker (a heading stays with the block it introduces when a long message is split), and a documented tone-of-voice contract ([plugin/docs/TOV.md](plugin/docs/TOV.md)).

#### Fixes and hygiene (PRs #101, #102, #103, #108)

- **v2.1.201 pane classifier:** `classifyPane` recognizes the Claude Code v2.1.201 busy spinner, so a working session isn't misread as idle.
- **Zoom join links:** the `pwd=` parameter on a recognized `zoom.us` join URL is intentionally preserved so shared meeting links stay usable; the exemption is scoped by a query-param allowlist (`pwd`, `uname`, `omn`), with a raw-NUL strip on input to mitigate placeholder spoofing.
- **Precise permission gate:** the git-exec-surface detector no longer raises false confirmation cards for benign git usage while keeping RCE protection.
- **Repo refactor:** `webhook/server.ts` split into route modules, the unused `persona-manager.ts` removed (the persona overlay is applied by the SessionStart hook `chats/hooks/session-start.sh`), tracked junk purged, `.gitignore` hardened.

### v1.1.0 (2026-07-04) — rich messages, Guest Mode, context HUD + status pin

Shipped in early July 2026 (PRs #86, #94–#97).

#### Rich messages (Bot API 10.1)

DM replies auto-upgrade to `sendRichMessage`: Telegram renders **raw markdown server-side** — native headings, tables, task-lists, math, `<details>` collapsibles, footnotes — and the body cap is **32 768 bytes** (vs 4 096 for a normal message), so a long structured answer ships as ONE message instead of being chunked and lossily HTML-converted.

- **Zero-config.** Nothing to enable: an eligible reply (a DM, no attachments, fits 32 KB) tries the rich path first.
- **Transparent fallback — you never lose a message.** If Telegram (or the local grammY build) doesn't know the method, a session-scoped capability latch turns rich off and everything flows through the classic HTML path. A markdown parse rejection (400) falls back one-off without latching; an oversize body falls back to HTML chunking.
- **Safety unchanged.** The rich path goes through the same secret-redaction and rate-limit wrappers as every other send — it is a new method on the same layered Telegram API.
- **Controls:** kill switch — env `TELEGRAM_RICH_MESSAGES=0` or config `richMessages.enabled=false`; per-chat opt-out — config `richMessages.perChatOptOut` or env `TELEGRAM_RICH_MESSAGES_PER_CHAT_OPT_OUT` (CSV of chat ids).
- **Scope:** DMs only for now. Group/multichat replies and Guest Mode answers keep the HTML path.

#### Guest Mode (one-shot @-mentions)

@-mention the bot in **any chat it is NOT a member of** and the agent receives a one-shot query: the inbound message carries `guest="1"` and a `guest_query_id`, and the answer is delivered into that foreign chat via `answerGuestQuery` — visible to everyone there.

- **Fail-closed:** only allowlisted user ids can summon the bot; anyone else is dropped before a handler runs.
- **One-shot contract:** exactly one answer per query, ≤4096 chars, no attachments, no threading; the query expires ~15 minutes after arrival.
- **Collapsed layout + optional button:** a guest answer longer than `guest_mode.collapse_threshold` visible characters (default 350) is wrapped by the plugin in ONE `<blockquote expandable>` (a few lines visible, a chevron expands the rest); short answers stay plain, and the model's own blockquote tags are stripped. Link previews are disabled. The `reply` tool takes an optional `guest_button: {text, url}` — one inline URL button (https only, text 1–40 chars) under the answer; an invalid button fails the call before the query is spent, and if Telegram rejects the markup the answer is retried once as plain text without the button.
- **Inbound media (v1.3.0):** the agent receives the mention's own media *and* the replied-to message's media at DM parity — photos are downloaded, voice is transcribed, files/video/GIF surface as `file_id` `<media>` descriptors. Reply-target media is metadata-only (the reply author isn't allowlisted). Pull the bytes for any guest attachment with the `download_attachment` tool, passing the same `guest_query_id`.
- **Enabling requires both switches:** the Guest Mode toggle in BotFather AND `guest_mode.enabled=true` in config (a missing block means OFF).

#### Context HUD + a single pinned status card

The owner's DM keeps exactly **one pinned service message**: context-window %, session mode, and current tasks, re-anchored above the terminal mirror on every inbound message. Service bubbles are auto-deleted; the command menu is owner-scoped; `/compact`, `/new`, `/status` are state-aware (driven through the live TUI). `AskUserQuestion` dialogs are relayed as Telegram **inline buttons** — answer the agent's multiple-choice questions with one tap. (In v1.2.0 the context-% denominator became model-aware — see above.)

Config: `hud.enabled` (optional block; a missing block means ON). Owner chats come from the owner allowlist — the HUD and its buttons never appear in groups.

---

## Must-read (and don't skip)

If you're short on time — three docs solve 90% of the problems, in this order:

1. **[docs/02-where-to-place-plugin.md](docs/02-where-to-place-plugin.md) — read this FIRST.** Where to physically place the plugin directory so Claude Code loads the right session and `CLAUDE.md`. 90% of first-launch failures come from here. Don't skip it.
2. **[docs/03-installation.md](docs/03-installation.md)** (+ [linux](docs/03-installation-linux.md) / [macos](docs/03-installation-macos.md)) — production setup: systemd/launchd, EnvironmentFile, how to silence welcome prompts so the service doesn't loop. Without this the agent won't survive a reboot.
3. **[plugin/docs/progress-reporter-setup.md](plugin/docs/progress-reporter-setup.md)** — install the hooks in 3 steps. Without hooks there's no progress in Telegram (sections 4–5). The most common complaint, "the bot is silent while working," is cured here.

After that — as needed:

- **Migrating from the old gateway?** → [docs/04-migration-from-gateway.md](docs/04-migration-from-gateway.md) (step-by-step, with a rollback at each step) + [DEPRECATION-PATH.md](DEPRECATION-PATH.md) (timelines and why).
- **Something broke?** → [docs/05-troubleshooting.md](docs/05-troubleshooting.md) — a "symptom → root cause → fix" table.
- **Don't understand why the agent can't see its `CLAUDE.md`?** → [docs/06-how-claude-loads-session.md](docs/06-how-claude-loads-session.md) — CWD upward search, `@-include`, global vs project.
- **Before the first live run** → [plugin/docs/canary-smoke.md](plugin/docs/canary-smoke.md) — a smoke matrix against a test bot (text, media, OOB, permission relay, webhook).
- **Configuration parameters** — the single source of truth: `plugin/src/config.ts` (`RuntimeEnvSchema`) and `examples/config.example.json` + `examples/channel.env.example`.

Internal dev docs (PR history, review specs) are in [docs/dev/](docs/dev/) — optional reading.

---

## License and author

Apache 2.0 (see [LICENSE](LICENSE)). A fork of the idea behind Anthropic's Telegram plugin, with full Jarvis Gateway parity.

[@qwwiwi](https://github.com/qwwiwi) (Dashi Eshiev) · EdgeLab AI. Issues / PRs welcome; for migration — open an issue tagged `migration` with a description of your setup.
