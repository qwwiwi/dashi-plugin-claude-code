# Guide: Dashi Plugin for Claude Code

> **Read in your language:** English (this page) · [**Русская версия →**](GUIDE.ru.md)

The full reference behind the [README](../README.md): every feature with its settings, defaults and limits. For the first installation start with the [quick start](../README.md#quick-start).

Paths such as `src/...` are inside the `plugin/` folder. "The session" is the running Claude Code session; "the operator" is the person who owns the bot. In the examples the agent is called `myagent`; after `./install.sh` its settings are in `~/.claude/channels/myagent/`.

## Contents

1. [How the plugin works](#1-how-the-plugin-works)
2. [Who may write to the bot](#2-who-may-write-to-the-bot)
3. [Several chats (multichat)](#3-several-chats-multichat)
4. [Hooks](#4-hooks)
5. [Permissions, questions and commands](#5-permissions-questions-and-commands)
6. [Terminal mirror](#6-terminal-mirror)
7. [Media and voice](#7-media-and-voice)
8. [Reconnects and restarts](#8-reconnects-and-restarts)
9. [Message formatting](#9-message-formatting)
10. [Security](#10-security)
11. [Telegram sending limits](#11-telegram-sending-limits)
12. [Installer, updates and the doctor](#12-installer-updates-and-the-doctor)
13. [Subscription and billing](#13-subscription-and-billing)
14. [Several agents on one computer](#14-several-agents-on-one-computer)
15. [Rich messages, guest mode and the pinned card](#15-rich-messages-guest-mode-and-the-pinned-card)

---

## 1. How the plugin works

![Architecture – Telegram ↔ plugin ↔ Claude Code session](assets/architecture-hero.svg)

An older way to connect Claude to Telegram, our own `jarvis-telegram-gateway` included, is a program that runs `claude -p` (one run without a terminal) for every message. Each message then means a new process and a fresh load of the context.

This plugin keeps **one live, interactive Claude Code session** and passes the messages into it, so the session remembers the conversation. One plugin process = one Telegram bot = one agent. By default the bot serves one private chat; with `multichat.enabled` the same bot also serves groups ([section 3](#3-several-chats-multichat)).

It is a Claude Code **channel plugin**: a channel is Claude Code's way to push messages from outside into a running session. It is written in TypeScript, runs on Bun and uses grammY for Telegram and Zod for validation. The path of a message:

1. `TelegramPoller` (`src/telegram/poller.ts`) asks Telegram for updates (`getUpdates`, long polling). A lock on `state_dir` stops a second process with the same state folder; two installations with one token are not stopped by it, Telegram answers them with `409`.
2. Each message passes the **allowlist gate** (`src/telegram/gate.ts`): anyone not allowed is rejected *before* any processing.
3. The handlers (`src/telegram/handlers.ts`) assemble text and media into a channel message (`src/prompt/build.ts`) and push it into the session.
4. Claude thinks, calls tools and forms a reply.
5. The `reply` tool converts Markdown and splits a long text (`src/channel/tools.ts`). Each part then goes through secret redaction and HTML validation (`src/safety/safe-telegram-api.ts`) and the rate limiter.

What shows the progress meanwhile, fed by [hooks](#4-hooks):

| Part | What it does | Default |
|---|---|---|
| Pinned card (`hud`) | context fill, tasks, a «Сжать» button ([section 15](#pinned-card)) | on |
| `TaskMirror` (`task_mirror`) | a message with the agent's task list from `TodoWrite` / `TaskCreate` / `TaskUpdate` | on |
| `StatusManager` (`status`) | a temporary bubble: typing → thinking → the current tool | off |
| `ProgressReporter` (`progress`) | a message with a line per tool call; needs per-tool hooks that the installer does not register | off |
| Live message (`live_progress`) | the steps in plain words, folded into one line at the end ([live-progress.md](../plugin/docs/live-progress.md)) | off in the code; on after `./install.sh` |
| Terminal mirror (`tmux_mirror`) | the last lines of the terminal ([section 6](#6-terminal-mirror)) | off in the code; on after `./install.sh` |

---

## 2. Who may write to the bot

The plugin lives inside one Claude Code session, which runs in a named **tmux session** (after `./install.sh` it is `channel-myagent`). tmux keeps it running, lets you reconnect over SSH and is what the terminal mirror and the `/keys` keypad work with. One workspace, one `CLAUDE.md`, one bot, one private chat.

Access is a mandatory list of Telegram user IDs. In `channel.env`:

```bash
# comma-separated, no spaces, positive integers only
TELEGRAM_ALLOWED_USER_IDS=123456789,987654321
```

The same in `config.json`:

```json
{ "allowed_user_ids": [123456789, 987654321] }
```

The parser (`src/config.ts`) validates every value as a positive integer and fails with a clear error on garbage. Env overrides `config.json`. In a DM, Telegram sets `chat.id == user.id`, so the gate checks both sender_id and chat_id (defence-in-depth, `src/telegram/gate.ts`).

**How to find an ID:** write to [@userinfobot](https://t.me/userinfobot), it replies with your numeric ID. The ID of a group starts with `-100…`.

Without an owner ID the plugin does not start and says what to set. Missing lists of chats and permission approvers inherit the owner list; explicit lists are kept.

---

## 3. Several chats (multichat)

![Multichat – one bot fans out across several per-chat tmux sessions](assets/multichat.svg)

Several chats under one identity: the operator's private chat, a work group, a sandbox. One bot, one personality, different "rooms" with different rights.

`MultichatRouter` (`src/router/multichat-router.ts`, default **OFF**) routes incoming messages across several **per-chat tmux sessions** of `claude` via `TmuxSessionPool`. The plugin ↔ session link is a JSON pipe over a file-based inbox/outbox (`inbox-bridge.ts`). The operator's private chat goes to the main session (`channel-myagent`), groups go to their own per-chat sessions. The per-chat session's Stop hook writes the final reply to the outbox, from which the plugin picks it up and sends it to Telegram.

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

Chats are described in `policy.yaml` (strict Zod schema, `src/chats/policy-loader.ts` – a typo in a key fails the load loudly, not silently):

```yaml
version: 1
allowlist:
  chats: ["123456789", "-1001234567890"]   # chat_id as a string; negative group ids MUST be quoted
  users: ["123456789"]                       # who is allowed to write at all
mention_allowlist: ["123456789"]             # who may summon the bot via @mention in groups
chats:
  "123456789":
    mode: private                            # private | public (public: typing sign, answer as a reply)
    streaming: progress                      # progress | off
    tmux_mirror: true                        # TmuxMirror only in this chat
    live_progress: true                      # optional: the live message, private chat only
    edit_message_progress: true              # required, not read yet (see below)
    delivery: streamed                       # streamed | final_only; required, not read yet
    persona_file: chats/personas/owner.md   # required, not read yet (see below)
    handoff_file: core/hot/handoff.md       # required, not read yet (see below)
    system_reminder: "This is the operator's personal DM. Full access."
    idle_ttl_ms: 1800000                     # 30 min before the tmux session is unloaded (default)
    max_queue_depth: 1                        # how many inbound messages may be queued (default 1)
  "-1001234567890":
    mode: public
    streaming: off
    tmux_mirror: false
    edit_message_progress: false
    delivery: final_only
    persona_file: chats/personas/work-group.md
    handoff_file: core/hot/handoff.md
    system_reminder: "Public group. No internal logs or mirrors."
```

What each chat shows is set by `streaming`, `tmux_mirror` and `live_progress`. `mode: public` does not switch anything off by itself: for a public group set `streaming: off` and `tmux_mirror: false`, as in the example, and only the final answer is sent there. `idle_ttl_ms`, `max_queue_depth`, `system_reminder` and the persona apply to the per-chat sessions of groups; the private chat runs in the main session. An optional `deny` block adds denied tools for a chat (`src/chats/policy-loader.ts`).

**Persona.** A group's instructions are read from a fixed place, `<workspace_dir>/chats/<chat_id>/persona.md`. The SessionStart hook `session-start.sh` adds this file and `system_reminder` on top of the common identity, so a separate `CLAUDE.md` per chat is not needed. Without the file the session starts in a degraded mode, and its tool calls may be denied. The keys `persona_file`, `handoff_file`, `edit_message_progress` and `delivery` must be present in the policy, but the current code does not use their values.

**Hooks of the per-chat sessions.** Copy them into the workspace when you switch multichat on and after an update of the plugin, always naming your own folder (the script does not create it):

```bash
mkdir -p <workspace>/chats/hooks
bash plugin/scripts/sync-multichat-hooks.sh --deploy-dir <workspace>/chats/hooks
```

Message queues: `{state_dir}/chats/<chat_id>/inbox/` and `{state_dir}/chats/<chat_id>/outbox/` with `processing/` and `dead-letter/` inside.

**If the policy is wrong:** an invalid `policy.yaml` → the plugin logs the error and works without multichat, with the private chat only.

---

## 4. Hooks

Hooks are small scripts that Claude Code runs on its events: the session started, a prompt arrived, a tool was called, the turn ended. The plugin's hooks tell it about these events. Without them the replies still arrive, but the pinned card, the task list and the progress messages stay empty.

![Hooks – Claude Code event flows through post-hook and the webhook server to the progress surfaces](assets/hooks.svg)

### Installation

`./install.sh` and `./update.sh` register the hooks. By hand, from the repository root:

```bash
TELEGRAM_STATE_DIR=~/.claude/channels/myagent bash plugin/scripts/install-hooks.sh \
  --settings <settings.json of this agent> \
  --chat-id <your Telegram ID> \
  --webhook-url http://127.0.0.1:8089/hooks/agent \
  --agent-id myagent
```

After `./install.sh` the settings file is `<workspace>/.claude/settings.json`. Give each agent its own file, not the shared `~/.claude/settings.json` ([why](#the-five-isolation-rules)). A repeated run does not duplicate the entries: they are found by the marker `dashi-channel-hook`, and other hooks stay.

Two conditions for the events to arrive:

- `webhook.enabled: true` in `config.json`. The installer's config has it; the default in the code is `false`, and the environment variables set only host and port.
- `TELEGRAM_WEBHOOK_TOKEN` in `channel.env`. `./install.sh` creates a random one, `./update.sh` and `doctor --fix` add it when it is missing (not while the owner is unclear, see `owner_chat_ids`). A token in the `.env` of the state directory works too: the hooks and the plugin both read it there. Nobody has to know it. Without it the plugin answers every event with `503`.

What a plain run registers:

| Event | Matcher | What the plugin does with it |
|---|---|---|
| `SessionStart` | – | starts a clean task list, refreshes the pinned card |
| `UserPromptSubmit` | – | status "thinking"; a second hook, `channel-reminder.ts`, reminds the agent on each turn how to answer in Telegram |
| `PostToolUse` | `TaskCreate\|TaskUpdate\|TodoWrite` | updates the task list |
| `Stop` | – | closes the status, refreshes the pinned card |
| `SessionEnd` | – | closes the status and the task list |

Optional flags: `--live-progress` adds asynchronous `PreToolUse` / `PostToolUse` hooks for the tools that make a step, and `PreCompact`; `--permission-gate` adds a `PreToolUse` hook for all tools; `--permission-request` adds `PermissionRequest`. Without a flag `config.json` decides: with `live_progress.enabled: true` (the installer's config has it) or `live_phrase.enabled: true` the step hooks are added too.

### How it works

1. On an event Claude Code runs `scripts/post-hook.ts`, which reads the hook's JSON from stdin.
2. `post-hook.ts` sends it to `TELEGRAM_WEBHOOK_URL` with the header `Authorization: Bearer $TELEGRAM_WEBHOOK_TOKEN`. **Its stdout is always empty and its exit code is always 0**: it never blocks Claude and adds nothing to the model's context. (The reminder hook does add its short text: that is its job.)
3. The plugin's webhook server (`src/webhook/server.ts`, `POST /hooks/agent`) checks the token in constant time, limits the body to 256 KB, checks the chat against the allowlist and validates the data.
4. `src/hooks/claude-events.ts` turns the data into internal events for the memory writer, the status, the task list and the live message. Each of them works on its own: a failure in one does not stop the others.

> The token is **never written to settings.json**: the hook reads it from `TELEGRAM_WEBHOOK_TOKEN` when it runs. The address is set by `TELEGRAM_WEBHOOK_HOST` / `TELEGRAM_WEBHOOK_PORT`, by default this computer only. More in [progress-reporter-setup.md](../plugin/docs/progress-reporter-setup.md) (in Russian).

---

## 5. Permissions, questions and commands

When Claude hits an interactive prompt inside the session, the plugin surfaces it in Telegram and feeds the answer back – the operator drives the agent from the chat, no SSH needed.

There are several mechanisms, and they do not depend on each other:

| Mechanism | What it catches | Default |
|---|---|---|
| [Permission relay](#permission-relay) | permission questions Claude Code sends to a channel | on; rarely fires in `bypassPermissions` mode |
| [`PermissionRequest` hook](#claude-codes-own-dialogs-in-telegram-the-permissionrequest-hook) | permission dialogs Claude Code raises itself | off |
| [Permission gate](#the-permission-gate-is-optional) | the plugin's own check of risky calls | off |
| [Screen watchdog](#dialogs-on-the-sessions-screen-the-watchdog-and-the-buttons-dialogs) | dialogs that show only on the screen | off |
| [AskUserQuestion relay](#askuserquestion-relay) | the agent's multiple-choice questions | off |

### Permission relay

`src/channel/permissions.ts` listens for `notifications/claude/channel/permission_request`. The flow:

1. Claude Code needs a permission → sends a request with `tool_name`, `description`, `input_preview`.
2. The plugin puts the request into `pending` (keyed by a 5-letter short-id) and sends a Telegram message with an inline keyboard `[See more] [✅ Allow] [❌ Deny]`.
3. The operator taps a button (or replies with the text `yes abcde` / `no abcde`). The responder is checked against `permission_relay.allowed_user_ids`.
4. The verdict goes back into the session via `notifications/claude/channel/permission` → Claude allows or blocks the tool.

Every decision is written to an audit JSONL (`statePaths.logs.permissions`). The short-id alphabet excludes the letter `l` (to avoid confusion with `1`/`i`).

### The permission gate is optional

The gate (`scripts/permission-gate-hook.ts`) is **opt-in** – an extra layer of protection on top of ordinary hooks. It is not installed by default: `scripts/install-hooks.sh` registers it only with `--permission-gate`.

- **You want extra protection** (a new or third-party agent, a shared host, you want to confirm sensitive commands with a Telegram button) – install the gate, set `permission_gate.enabled = true` in the plugin config (default `false`; without it every call sent for confirmation is denied) and configure the policy file as described below.
- **You don't** – skip the gate. The channel works fully on ordinary Claude Code hooks (the agent's own PreToolUse hooks, `settings.json`); the gate then sends no cards to Telegram.
- **To remove an installed gate** – delete the `PreToolUse` entry with marker `dashi-permission-gate-hook` from the agent's `settings.json` and restart the channel.
- **After a change of the webhook port or of the plugin's path** – run `install-hooks.sh` again with `--permission-gate`. A run without that flag keeps the installed gate entry exactly as it is, with the webhook address and the script path it was installed with. Until it is reinstalled, the gate cannot reach the plugin and denies every call the policy sends for confirmation.

The gate's policy file: [example](../plugin/docs/permission-policy.example.yaml). Its fine tuning is described [below](#secret-path-allowlist-for-the-permission-gate-dashi_secret_path_allowlist).

### Claude Code's own dialogs in Telegram (the `PermissionRequest` hook)

Even in `bypassPermissions` mode Claude Code sometimes raises a permission dialog itself – it has built-in safety checks. The dialog shows in the terminal, the owner in Telegram does not see it, and the agent waits until somebody answers.

The hook `scripts/permission-request-hook.ts` sends such a dialog to the owner's private chat: the same message the gate uses, «Нужно твоё разрешение» with the buttons «Разрешить» and «Отклонить». The press is the answer to the dialog.

How it differs from the gate above: the hook **asks nothing of its own**. It fires only where Claude Code was going to ask anyway. Whatever runs without a question today keeps running without a question.

**Switch on** (both steps):

1. In the plugin config set `permission_gate.enabled = true`. The wait for an answer is `permission_gate.timeout_ms`: 2 minutes by default, `300000` gives 5 minutes.
2. Register the hook in the agent's `settings.json`:

```bash
bash plugin/scripts/install-hooks.sh \
  --settings /path/to/agent/settings.json \
  --chat-id <your Telegram id> \
  --webhook-url http://127.0.0.1:8089/hooks/agent \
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
            "command": "TELEGRAM_WEBHOOK_URL='http://127.0.0.1:8089' PERMISSION_REQUEST_TIMEOUT_MS='300000' bun '/path/to/plugin/scripts/permission-request-hook.ts'",
            "timeout": 320
          }
        ]
      }
    ]
  }
}
```

`timeout` (seconds) is deliberately above the wait: the hook answers with a deny before Claude Code would stop it. Another wait – the flag `--permission-request-timeout-ms` together with `--permission-request` (milliseconds, digits only); the plugin never waits longer than `permission_gate.timeout_ms`. The question goes to the first person who may approve permissions. A later run of `install-hooks.sh` without flags (`update.sh` does one) keeps the entry.

**Switch off:** `install-hooks.sh` with the same arguments and `--no-permission-request` (or delete the entry with marker `dashi-permission-request-hook` by hand). If you only switch off `permission_gate.enabled` and leave the entry, the hook answers every dialog with a deny.

**Restart.** Yes, once: the new plugin code and the new `settings.json` entry are picked up when the channel session starts.

**The message:** the title «Нужно твоё разрешение», one sentence of what will happen («Агент хочет выполнить команду.»; a tool with no sentence of its own is named), the agent's own words ("Со слов агента" – nobody checked them), the working directory, a separate line with the remaining arguments (for example `dangerouslyDisableSandbox=true`), then in a code block the exact command, the file with its new content (Write) or the change (Edit), or the whole input of any other tool, the reason when one was given, and as the last line the wait: «Без ответа N минут – не выполняю.». The buttons are in one row: «Разрешить» (green) and «Отклонить» (red). Invisible characters show as `[U+202E]`. A long text is cut in the message, the message says so, and the full text arrives as a file. If the file cannot be delivered or the text is longer than 100,000 characters, the agent gets a deny and no buttons are shown.

**Secrets** are replaced with their kind and length, for example `[скрыто: 40 знаков]`, in the message and in the file; the message says that a part is hidden. Commit hashes and other long strings look like secrets too. If the name of the program or more than half of the call is hidden, there is nothing to judge: no message is sent, the agent gets a deny with an explanation.

**Safety:**

- Only a press on «Разрешить» by the owner (`permission_gate.allowed_user_ids`), in that same private chat and on that same message, allows. The exception is [the setting `on_silence: "allow"`](#what-silence-means-a-refusal-or-a-permission-permission_gateon_silence), which the owner switches on personally.
- Plugin not running, an error, an unreadable answer, the wait is over (without that setting) – always a deny. The agent gets the deny text and carries on; the Telegram message is marked «Истёк».
- A second press or a button on an old message changes nothing; the press takes the buttons off a closed message, also after a plugin restart. While the message is still being sent, a press answers «Подожди секунду». Two requests at once are two messages, each decided on its own.
- There is no "always allow": the hook writes no rules.
- Residual risk: the hook does not verify who answers on the local port. A program of the same user on the same host could answer instead of the plugin; it could read the token and edit the settings anyway.

**Limits:**

- When the dialog is answered in the terminal, Claude Code stops the hook, the hook withdraws the request, and the message is marked «Закрыт». This works when the hook receives an ordinary stop signal (`SIGTERM`, `SIGINT`, `SIGHUP`). If the process is killed without a signal, or Claude Code does not stop the hook, the message keeps its buttons until the wait is over; a press on it starts nothing beyond the decision already taken in the terminal.
- The `PermissionRequest` event does not fire in headless mode (`claude -p`) – there are no dialogs there.
- The event carries no reason for the dialog, so such a message has no «Причина» line.
- Dialogs for which Claude Code sends no event do not reach Telegram through this hook. The screen watchdog catches them, see the next section.

**Check on your Claude Code version.** The event's behaviour depends on the version. In a test session with its own settings directory (`CLAUDE_CONFIG_DIR`), add a `PermissionRequest` hook with the command `cat >> /path/to/probe.jsonl`, start `claude --permission-mode bypassPermissions` in an empty project and ask it to write a file into that project's `.claude/` or `.git/` directory. If the dialog appears and `probe.jsonl` gets a line, the event fires; the line shows all of its fields.

### What silence means: a refusal or a permission (`permission_gate.on_silence`)

Normally silence is a refusal: no answer within the wait, and the action does not run. Every installation works this way until its owner changes the setting.

`on_silence: "allow"` turns that around: no answer within the wait, and the agent gets the permission. It covers **every** «Нужно твоё разрешение» message (the gate and Claude Code's own dialogs alike), with no exceptions by kind of action. Only the agent's questions to you are not covered, see below.

> **The risk.** While you sleep, travel or have no connection, irreversible actions pass too: deleted files, sent messages, a deploy, a payment. They cannot be undone later. Switch it on only if an idle agent costs you more than such a mistake. Put whatever must never run into `permissions.deny` of `settings.json`: those rules still win.

**Switch on.** In `config.json` of the channel's state directory (usually `~/.claude/channels/<agent>/config.json`):

```json
"permission_gate": { "enabled": true, "on_silence": "allow", "timeout_ms": 120000 }
```

`timeout_ms` is the wait in milliseconds, `120000` is 2 minutes. Then restart the channel: the setting is read once, at start. The plugin log gets a line `permission_gate: what silence means` with the value in force.

**Switch off:** set `"deny"` or remove the key, and restart the channel.

**Silence allows** only when all of this is true: Telegram accepted the message and returned its id; the full wait has passed since then; no button was pressed; and after that the plugin asked Telegram once more and received everything that was waiting there. So a press that got stuck on the way is found and counts. This last check usually takes a moment, at most 10 seconds.

**Still a refusal:** the message was not delivered, or too late; the plugin is down or restarted while waiting; the connection to Telegram is lost and the last check does not succeed within 10 seconds; another program reads the same bot's updates or a webhook is set on the bot (Telegram answers 409); Telegram asked the plugin to wait longer than that; a message or press of that time could not be handled; an error or an unreadable answer; a withdrawn request; too much of the call is hidden as a secret. A typo in `on_silence`, or a wait under 10 seconds or over an hour, is a refusal as well, as if the setting were absent.

**What you see.** The last line of the message is «Не ответишь за 2 минуты – разрешу сам.» After the wait: «Разрешено автоматически: ответа не было 2 минуты». «Отклонить» works until the last second, and during the last check too. A later press changes nothing, and its popup says what was decided. If the message cannot be updated after two attempts, a short new message tells the verdict. Only a button is an answer: the word "no" in the chat does not close the message.

**Journal.** Every automatic permission is one line with `"status":"silence_allow"` in `logs/permission-gate.jsonl` of the state directory: time, tool, request id and a short summary. For a shell command that is the programs and their subcommands (`git push`), for a file its path, for other tools the names of the input fields. Arguments and values are not written.

**Another wait.** The hook has to outlive the message. When you raise `timeout_ms`:

- the gate is ready for the default 2 minutes; for more, add `PERMISSION_CONFIRM_TIMEOUT_MS=` with the same number to `channel.env` (at most `540000`, 9 minutes);
- the hook for Claude Code's dialogs waits 5 minutes. From 4 and a half minutes up, register it again with `--permission-request-timeout-ms`, 30 seconds above the wait.

The hook needs at least 12 seconds on top of the wait: 10 for the last check and 2 for the answer, plus the time to deliver the message. If it has less, silence stays a refusal, and the message says so.

**What it does not touch.** The agent's questions to you: options to choose from (AskUserQuestion), the approval of a plan (ExitPlanMode), the consent to start planning (EnterPlanMode), and the questions about autonomy and mandates. Silence there is never a yes. A tool of a connected MCP server counts as an ordinary action, even if it asks you something.

**Without the setting** nothing changes: the same texts and the same waiting times as before. The deny rules of `settings.json`, the gate's hard denies and other blocking hooks still win.

**Who can switch it on.** Whoever can edit `config.json` or the launch environment of the channel, and restart it. There is no tool, chat command or environment variable for this setting. Known limit: an agent that writes files as the same system user can technically edit `config.json` too, and the setting works after a restart. The plugin does not protect against that. Running the agent as a separate user helps, and so does a `permissions.deny` rule for writing that file (shell commands get around the latter).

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
| «Switch model?» (after `/model` in a conversation with history) | «Сменить модель на …», «Да, включить …» / «Нет, оставить как есть» | closed without a change after 5 minutes |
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
- The menu table is tied to the look of the 2.1.354 screens («Switch model?»: to the words in the program itself, 2.1.331–2.1.358). After a Claude Code update an unfamiliar menu arrives as text with the keypad, not as buttons.
- Not checked on a live session: whether a digit alone confirms a choice (so digits are not used), the MCP server approval screen (so text and keypad only), arrow movement in the conversation list (when the cursor does not land on the option, Enter is not pressed).
- The «More models» row of the model picker is not offered as a button.

### Secret-path allowlist for the permission gate (`DASHI_SECRET_PATH_ALLOWLIST`)

The PreToolUse permission gate (`scripts/permission-gate-hook.ts`) hard-denies any Bash command that references a secret path (`*.key`, `secrets/`, `.env`, …). If an agent legitimately needs to check that a key file is present – e.g. a root-owned broker reads the key itself and the agent must never see it – set, in the environment of the channel process:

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

Accepted names: the substring rules (`sudo `, `rm -rf `, `rm -fr `, `git push`, `git reset --hard`, `git clean -`, `chmod -r`, `chown -r`, `kill `, `pkill`, `docker `, `npm publish`, `pip install`, `apt install`, `apt-get install`) and two named detectors that are **overridable only by explicit operator opt-in**: `pipe-interpreter` (`curl … | sh`, `base64 -d | sh` and similar download-and-execute) and `git-exec-surface` (`git -c <key>=…`, `GIT_SSH_COMMAND` / `GIT_CONFIG_*` env, writes to `.git/hooks` / `.git/config`). An unknown name fails validation and the whole policy falls back to confirm-everything. Not listed, every rule confirms exactly as before.

**What a detector lift relaxes – allowlisted shapes only.** Listing a detector does not switch it off: it is skipped only when the whole command matches an exact allowlisted shape, and anything else still confirms.

- `git-exec-surface`: the command must be one segment whose first word is literally `git` – no wrapper (`time`, `xargs`, `env`, `nice`, `nohup`, `find`, `flock`, `parallel`, `timeout`, `sudo`), no `GIT_*`/env prefix, no redirection, no expansion (`$`, backticks, `$(…)`, `${IFS}`), no pipe or `;`/`&&`/`||`. Global options are limited to `-c` with an allowlisted key: `user.name`, `user.email`, `color.*`, `advice.*`, `init.defaultBranch`, `core.quotepath`, `pull.rebase`, `push.autoSetupRemote`, and `commit.gpgsign=false`. The subcommand must be one of `status`, `log`, `diff`, `show`, `add`, `commit`, `fetch`, `pull`, `checkout`, `switch`, `branch`, `merge`, `stash`, `tag` (without delete), `rev-parse`, `remote -v` / `remote show`, or `push` without force, delete, mirror or prune flags and without `+` or colon refspecs. Transport-program flags (`--upload-pack`, `--receive-pack`, `--exec`, fetch `-u`) are never allowed.
- `pipe-interpreter`: exactly `curl` (flags from `-fsSL`, `--fail`, `--silent`, `--show-error`, `--location`, `--compressed`, `--tlsv1.2`, `--proto =https`) or `wget` (`-q`, `-O-`, `--quiet`, …) with exactly one http(s) URL, piped once into `sh`, `bash` or `python3` (or `sh|bash -s -- <plain args>`). No expansions, redirections, `@file` uploads or other operators.

When a lift does apply, the secret-path, catastrophic and own-channel checks are re-run on the command with adjacent quoted word parts joined (`.e""nv` → `.env`), so a secret path split by quotes cannot get through the lift. A push that deletes a remote ref (`git push origin :main`, `--delete`, `-d`, `--prune`) still confirms even when the `git push` rule is lifted.

Listing one detector does not relax the other, and a compound command that also trips a non-listed rule still confirms. The built-in hard-deny (secret paths, catastrophic shell, mutating `systemctl` on the agent's own channel, force push) and the operator `deny` list run before this layer and are never affected. The doctor reports a lifted `sudo`/`rm -rf`/detector as a WARN.

**Force push is a built-in deny (`git-force-push`, not overridable).** Two checks are OR'ed, so the deny fails closed. A linear text check denies any command whose text contains a `git` / `git-push` / `send-pack` word, a `push` word and a force marker (`--force…`, `--mirror`, a short flag cluster containing `f`, a `+` refspec) anywhere. An argv parser skips assignments, redirections (`2>/dev/null git …`), wrappers with their flags (`sudo -u`, `env -C` / `env -S`, `time -p`, `xargs -I {}`, `timeout`, `flock`, `parallel`, `find -exec`) and git global options (`-C`, `-c`, `--git-dir`, `--work-tree`). It recognizes the git-core `git-push` form, abbreviated force options, and `alias.*` / `GIT_CONFIG_*` / `remote.<r>.push=+…` / `remote.<r>.mirror=true` definitions inside git invocations; plain data such as `echo remote.origin.mirror=true` is not denied. It also re-parses quoted shell bodies (`bash -c`, `ssh`, `eval`). A normal `git push origin <branch>` is unaffected. Accepted false positives: a command that combines `git push` with another `-f` flag (`git push && rm -f x`) or merely quotes a force push (`grep "git push -f" docs/`) is denied – split it. Residual: a force-push alias defined before the session (e.g. in `~/.gitconfig`) is invisible at its call site; the gate never reads git config.

**Operator deny patterns are substring matches** on the lowercased command (glob when they contain `*`/`?`). A pattern such as `git push --force` misses `git -C . push --force`; prefer patterns without the `git ` prefix (`push --force`, `push -f`), and rely on the built-in force-push deny for the git argv forms.

### AskUserQuestion relay

`AskUserQuestion` is Claude Code's tool for a question with ready answers. With the relay on, the question arrives in Telegram as buttons (`src/channel/ask-user-question.ts` + `src/telegram/ask-user-question.ts`). Off by default. To switch it on:

1. Set `ask_user_question.enabled = true` in the plugin's `config.json`; `webhook.enabled` must be `true` too.
2. Add the hook to the agent's `settings.json` by hand, following [settings.ask-user-question.example.json](../examples/settings.ask-user-question.example.json) with your own port and path: `install-hooks.sh` does not register it. It must be the file the agent's own session reads: after `./install.sh` it is the path in `settings` of `~/.claude/channels/myagent/install.json`.
3. Restart the channel.

How it works:

- The hook sends the question to `POST /hooks/ask-user-question/request` and waits.
- One question = one message with buttons: one answer, several answers with a "done" button, or your own text.
- An answer is accepted only from the chat and the people it was addressed to.
- No answer within the wait (5 minutes by default) → the call is denied, and the agent is told to ask again if it still needs the answer. If the plugin is not running, Claude Code shows the question in the terminal as usual.

**Answering with a message** (`ask_user_question.yield_to_message`, off by default; set it to `true` in `config.json` and restart the channel). Without it the agent waits for a button until the time is up, and a message sent meanwhile stays unanswered. With it:

- Any ordinary message (text, voice, photo, file, sticker, a forward) from a person who may answer, in the chat of the question, closes the question at once. The buttons go away and the card says «Ответили сообщением».
- The agent is told that you answered with a message and what you had already chosen, and then gets the message itself the usual way.
- After «Другое» a plain text is the answer even without a reply to the prompt.
- Bot commands, `yes <id>` / `no <id>` while a permission message waits, other people and other chats do not close a question. When a command interrupts the session (`/stop`, `/compact`, a confirmed `/new`, the esc key of `/keys`), the card is withdrawn: «Вопрос снят».
- Permission messages are not affected, and a message never grants a mandate.

The `/hooks/ask-user-question/*` addresses accept **this computer only** (loopback) and require the token.

### Channel control commands

The plugin handles these commands itself, *before* they reach Claude as a message. `/help`, `/status` and `/card` do not involve the model; `/keys`, `/cc`, `/stop`, `/compact` and `/new` act on the session's terminal. They appear in Telegram's "/" menu with Russian descriptions.

The complete list is in the code: `src/commands/oob.ts` and `src/commands/keys.ts` (the keypad).

| Command | What it does |
|---|---|
| `/help` | The list of commands. |
| `/status` | A snapshot of the plugin and the session: `bot_id`, `state_dir`, allowed user, polling position and last error, webhook, model, context usage, uptime. |
| `/stop` | Interrupts the current work: presses **Escape** in the session. `/cc` commands that still wait in the queue are not run, each gets a short answer. If the terminal is unavailable, it passes a `/stop` signal that Claude reads on its next turn. |
| `/compact` | Runs Claude Code's `/compact`, interrupting the current work if needed, and reports the real result, or that it is not visible yet. |
| `/new` | Clears the conversation (Claude Code's `/clear`). First sends a card with a confirmation button that is valid for 60 seconds. |
| `/mirror on\|off\|status` | The terminal mirror ([section 6](#6-terminal-mirror)) without a restart. `status` or a bare `/mirror` shows its state. Works when `tmux_mirror.enabled` is `true`. |
| `/live on\|off` | The live message ([live-progress.md](../plugin/docs/live-progress.md)). Runs next to the terminal mirror when `live_progress.with_mirror` is `true` (so after `./install.sh`), otherwise replaces it. A bare `/live` shows the state. Exists only when the config has a `live_progress` block. |
| `/keys` | A keypad of allowed keys: one tap = one key in the session. The way to answer a Claude Code dialog. The keypad stays, so you can tap several times. |
| `/cc <command>` | Types a Claude Code command into the session: `/cc model opus`, `/cc context`, your own skills. A narrow set of characters: a shell command cannot be built. A bare `/cc` opens buttons for the common commands. `/cc clear` asks for confirmation like `/new`. If the session is busy, the plugin does not type blindly and says so; if it waits on a window, that window comes at once with its buttons or the keypad. If the input line holds other text, the plugin neither sends nor wipes it and says so. |
| `/cc model <name>`, `/cc effort <level>` | The answer is the result read back from the session: «Модель: Sonnet 5.6», «Усилие: high»; if it is not visible within 10 seconds, the answer says so. The wait does not hold `/stop` or buttons. If Claude Code asks «Switch model?», the question comes to you; the plugin never answers a window by itself. The command is typed only when Claude Code itself is in front of the pane and free, otherwise the answer says why not. The screen and the result are shown only in the private chat of the verified owner (see `owner_chat_ids`); other allowed users get a general status. Without a name, and from the buttons of `/cc`, the choice comes as buttons (`dialogs.relay`), otherwise as text with the keypad. |
| `/card` | A fresh [status card](../plugin/docs/widgets.md), without the model. Needs `status_widget` in the config. |
| `/lease <scope>` | Gives the agent a time-limited mandate to act on its own, for example `/lease staging deploy; ttl=48h`. Without an argument lists the active ones. |

#### Answering a dialog from Telegram

When Claude Code shows a dialog in the terminal, for example

```
Permission rule Bash(rm:*) requires confirmation
  1. Yes
  2. Yes, and don't ask again
  3. No
```

the session waits. The [terminal mirror](#6-terminal-mirror) or the [screen watchdog](#dialogs-on-the-sessions-screen-the-watchdog-and-the-buttons-dialogs) shows it in Telegram, and you answer with `/keys`:

- Row 1: `[1][2][3][4][5]` – the options of the dialog
- Row 2: `[6][7][8][9][0]`
- Row 3: `[✓ y][✗ n][⏎ enter][⎋ esc]`
- Row 4: `[↑ up][↓ down][← left][→ right]`
- Row 5: `[⇥ tab][␣ space][⌫ backspace][🧹 clear]`

`1` picks option 1, `3` picks "No", `⎋ esc` cancels. This is the whole set of keys, and there is no free text: even if the terminal has dropped out of Claude into an ordinary shell, the keypad cannot be used to type a command there.

#### Worth knowing

- **`/stop` does its best.** It sends a real Escape but cannot guarantee an interruption in the middle of a tool call, and it does not kill the process.
- **The `@botname` suffix is dropped:** `/status@yourbot` is the same as `/status`.
- `/keys`, `/cc`, `/compact` and `/new` need the session's tmux pane. Without it the plugin says that it is unavailable.

> **Who can use the commands.** Only a person from `allowed_user_ids`, in a **private chat** that is in `allowed_chat_ids`; all three conditions together, for commands and for every `/keys` tap (`src/telegram/handlers.ts`, `src/telegram/keys-panel-ui.ts`). They never work in groups. A tap by anyone else gets only a refusal, and no key is pressed.

Tests: `tests/commands/oob.test.ts`, `tests/telegram/keys-panel.test.ts`. A manual check on a real bot: [canary-smoke.md](../plugin/docs/canary-smoke.md).

---

## 6. Terminal mirror

Shows the raw terminal output of the session in **one Telegram message** that is edited in place, so you see what the agent is doing without SSH.

On after `./install.sh`, only in the owner's private chat. In the code it is off, so a manual setup needs `"enabled": true` in `config.json`; with multichat the policy also needs `tmux_mirror: true` for the chat. Leave `pane_target` out: the plugin then reads the terminal it runs in, on Linux and macOS alike. To switch the mirror off for good, set `"enabled": false`. All keys:

```json
{
  "tmux_mirror": {
    "enabled": true,
    "pane_target": "channel-myagent:0.0",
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

Behaviour:

- Polls `tmux capture-pane -p -t <pane_target> -S -<line_count>` every `poll_interval_ms`.
- ANSI/CSI/OSC/DCS sequences are stripped, control chars (except `\n`, `\t`) removed.
- The text passes through `redactSecrets` ([section 10](#10-security)) → HTML-escape → wrapped in `<pre>`.
- Hash-based dedup: an identical poll → no API call. The hash runs over a normalised body: only Claude Code's volatile status rows (spinner row, `esc to interrupt`, agent rows `<elapsed> · ↓ <n>k tokens`, a trailing elapsed column like `1d 0h 17m`) get their counters masked; every other line is hashed verbatim, so `Timeout: 20s` → `Timeout: 30s` still edits. A counter-only change refreshes at most once every 5 minutes.
- Flood control: at most one edit per `min_edit_interval_ms` (default 20000) and `max_edits_per_min` (default 3); a change inside the window ships on the first poll after it. A 429 pauses the mirror for the real `retry_after` (no cap), and while any 429 is active the bot-wide flood gate skips mirror/status/progress edits without calling the API.
- `mode: latest_inbound_only` (default) trims everything up to the last `← <channel>:` preview – you only see what the agent is doing after the operator's last message.
- `max_lines` cap (default 14, range 4..100, 0=off) – the top is trimmed with a `… +N lines` marker.
- An edit `"message to edit not found"` → re-send; other 4xx do **not** trigger a resend (storm protection).
- SIGINT/SIGTERM → best-effort `deleteMessage`.

Runtime control: `/mirror on|off|status` without restarting the plugin.

If the session runs on a separate tmux socket and you set `pane_target` yourself, name the socket in `tmux_mirror.socket_name`.

> The mirror is meant for the private chat. Keep `tmux_mirror: false` for groups: the terminal shows file contents and command output.

**Mirror and live message together.** After `./install.sh` both run in the owner's private chat: the config has `"with_mirror": true` in the `live_progress` block. In the code the default is `false`: the live message then takes the mirror's place. `/live` and `/mirror` then switch separately, each keeps its own `policy.yaml` flag and edit limits, and a 429 on either one pauses the edits of both until `retry_after` ends.

**Who receives them.** Only the owner, in a private chat that is in `allowed_chat_ids`; never a group, never another person. The owner is the person in `owner_chat_ids`; without that key it is the only person in `allowed_user_ids`. If several people may write to the bot and `owner_chat_ids` is absent, nothing is sent, the installer and the update create no webhook password and register no hooks (existing ones stay as they are), and the doctor prints the line to add: `"owner_chat_ids": [<your Telegram user ID>]`. If `policy.yaml` forbids the display for the owner's chat, nothing is sent either: it never moves to another chat.

**Which terminal.** The plugin reads the tmux pane it runs in itself. If it cannot tell which pane that is, it takes the pane of the session `channel-<agent>` only when the session has exactly one. With several panes it sends nothing until you name one in `tmux_mirror.pane_target`.

---

**«печатает…»** With the [live phrase](../plugin/docs/live-phrase.md) on, Telegram also shows «печатает…» under the bot's name in the owner's private chat while the agent works; `live_phrase.typing: false` switches it off.

## 7. Media and voice

### Photos

After the allowlist gate, `handleInboundPhoto` **auto-downloads** the largest resolution into `{state_dir}/inbox/` (a private `0700` directory, the name is `<time>-<file_unique_id>`, at most 20 MB) and injects it into the prompt as:

```
<media kind="photo" local_path="/abs/inbox/123-abc.jpg" width="…" height="…" />
```

The agent reads the file with a normal `Read` on the `local_path`. Albums (several photos at once) are buffered by `media_group_id` with a flush on silence (`album-buffer.ts`); each fragment is atomically written to disk before the in-memory update, with recovery on restart and a dead-letter for broken ones.

### Documents, video, audio files

They are **not** downloaded immediately – the agent sees a description:

```
<media kind="document" file_id="…" name="foo.pdf" mime="application/pdf" size="12345" />
```

When the agent needs the bytes, it calls the `download_attachment(file_id, chat_id)` tool → the plugin downloads it into the inbox and returns the absolute path. The plugin checks that `chat_id` is allowed; it does not check that the file came from that chat.

### Voice

The bot turns a voice message into text, and the agent reads it like a normal message. You can run recognition locally or send the audio to Loore or Groq.

#### GigaAM local recognition

[GigaAM-Dev](https://huggingface.co/alesha-pro/GigaAM-Dev-GGUF) is a community fine-tune of Salute Developers' [GigaAM v4](https://huggingface.co/ai-sage/GigaAM-v4) for developer terminology. Both models use the MIT license. The pinned Q8_0 model supports Russian and English and runs on a CPU. The runner uses `transcribe-cpp` (MIT).

Run this from the plugin checkout with your channel agent's name in place of `myagent`.

```bash
./install-gigaam.sh --agent myagent
```

Use Linux x64 or macOS arm64 with native Node.js 22+, npm, ffmpeg and curl. Allow disk space for the 255,076,352-byte model, about 71 MB of runner dependencies, and temporary installation files. Keep about 1.2 GB of memory available. Setup downloads the pinned model from Hugging Face, verifies its size and SHA-256, installs the runner in the agent's state directory outside the plugin checkout, and runs it on a short generated sound. The sound checks decoding, model loading and inference. It is expected to contain no speech.

Setup asks before enabling GigaAM, saves a copy of the agent's config, and prints the restart command. `--yes` gives consent from a non-interactive terminal. For a custom agent state directory or config path, pass `--state-dir PATH` or `--config FILE` and use the same options for status and removal.

**Cloud fallback.** With `voice.provider: "gigaam"` the plugin uses the installed runner. If it fails, it sends the same recording once to Loore if its key is set, otherwise to Groq if its key is set. To keep speech recognition local, install with `--cloud-fallback none` or set `voice.gigaam.fallback` to `"none"`, then restart the channel. The recording still arrives through Telegram and the transcript goes to the agent as usual.

**Limits and adjustments.** Each recognition starts a new process and loads the model again. The runner handles one recognition at a time for the OS user. If another agent under the same OS user is already recognising a recording, the current request immediately uses the configured cloud fallback or returns an error. The channel waits in its local queue for up to 60 seconds and allows up to 60 seconds for the command, including model loading. At the timeout it kills the runner and its children. The plugin caps audio files at 25 MB. GigaAM sends recordings over four minutes to the configured fallback, or reports a failure if fallback is unavailable. ffmpeg decodes audio to 16 kHz mono float32. For longer pieces the runner cuts at the quietest 0.2-second window in the final six seconds of each 24-second piece. By default it uses the number of available CPU cores, capped at four threads. Set `voice.gigaam.threads` if you need a different thread count.

For recurring names or English terms written in Cyrillic, put an optional `names.json` in the agent's `gigaam` folder. Use a short JSON object such as `{"гитхаб":"GitHub"}` and leave ordinary words out. When running `transcribe.mjs` directly with Node, supply the audio path last. `--model`, `--names`, `--threads` and `--ffmpeg` override `GIGAAM_MODEL`, `GIGAAM_NAMES`, `GIGAAM_THREADS` and `GIGAAM_FFMPEG`, respectively.

**Our measurements, December 29, 2026.** Three recognizers processed 1,038 real Telegram voice messages from one Russian speaker, in Ogg/Opus and with many product and developer names. Another language model blindly judged the three transcripts for 200 messages. The comparison used no human reference transcript.

| Recognizer | Errors per 100 words |
|---|---:|
| GigaAM-Dev | 7.6 |
| Whisper Large V3 Turbo via Groq | 12.3 |
| Telegram TinyASR with a list of names as a hint | 12.8 |

On two CPU cores over 100 recordings, GigaAM ran at 6.8× real time with a median of 1.6 seconds per message, including model loading. It processed about 80 seconds of speech in 14 seconds and peaked at 666 MB of memory. The model author's separate FLEURS WER figures are 3.66% for GigaAM-Dev, 3.47% for stock GigaAM v4, and 4.48% for v3.

**Troubleshooting and removal.**

```bash
./install-gigaam.sh status --agent myagent
./install-gigaam.sh remove --agent myagent
```

Status shows whether the runner and verified model are present, whether the agent config selects GigaAM, and the fallback setting. If a download or self-check fails, check disk space, available memory, Node and ffmpeg, and rerun setup. It reuses a verified model. If the agent reports a timeout, send a shorter recording. Empty recognition, insufficient memory and a busy runner count as local failures. The `voice transcription route` log entry shows the route, provider and any local failure reason.

Removal asks for consent and restores the previous voice choice if GigaAM still owns it. Other config fields, saved config copies and the optional names list are preserved. Run the printed restart command to apply the change.

#### Local command (optional)

Set `voice.local` in `config.json`, for example:

```json
{
  "voice": {
    "local": { "command": ["/path/to/transcribe"], "timeout_ms": 60000 }
  }
}
```

The first array entry must be an absolute executable path. Add any fixed arguments after it. The plugin appends the downloaded file path, runs without a shell, closes stdin and passes only `PATH`, `HOME` and `LANG`. The command should exit with code 0 and print UTF-8 text to stdout (up to 256 KiB). Stdout must contain only the transcript. The local command accepts audio files up to 25 MiB.

The execution timeout defaults to 60 seconds. Commands run one at a time per channel process. After up to 60 seconds in the queue, or if the command fails or returns empty text, the plugin tries the selected cloud provider once if its key is configured. Local success works without a cloud key. `voice.provider: "none"` disables voice transcription entirely.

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

Limits: a file up to 25 MB (checked by the plugin), a recording up to 30 minutes (Loore's limit). The language comes from `voice.language` (default `ru`) and is sent only when it is two letters.

**If it fails.** The agent sees `transcription_status="failed"` and the reason in `transcription_error`: the key is wrong or revoked, not enough coins (top up at Loore), the key has no right to this tool, too many requests, the service is temporarily unavailable. The bot does not retry by itself (so you are not charged twice), never confirms a paid call for you and never sends the audio to the other service. A management key (`loore_mgmt_…`) cannot transcribe – you need the agent key.

#### Groq (alternative)

If Groq is already set up, change nothing: with only `GROQ_API_KEY` everything works as before. The model is `voice.model` (`whisper-large-v3-turbo`), the language is `voice.language`, the request goes to `POST https://api.groq.com/openai/v1/audio/transcriptions`.

#### Which service is used

`voice.provider` in `config.json`:

- `auto` (default) – Loore when `LOORE_API_KEY` is set; otherwise Groq when `GROQ_API_KEY` is set;
- `gigaam` – local GigaAM-Dev with optional Loore or Groq fallback;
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

Without a local command or a suitable cloud key → `transcription_status="missing_key"` (Claude decides whether to ask you to enable it).

### Widgets

The agent can send an interactive HTML widget to a **private** chat with the `send_widget(chat_id, html, caption, chat_data?, width?, height?)` tool (Bot API `sendWidget`) and later change its state with `edit_widget_data(chat_id, message_id, chat_data)` (`editMessageWidgetData`). Limits, checked before the call: `html` at most 32768 bytes UTF-8 and at most 4096 bytes after zlib level 9, no NUL; `chat_data` at most 1024 bytes (an empty string on edit removes it); `caption` is required, at most 1024 characters (clients without widget support show it); group chats are refused. The limits are re-checked on the final payload before the HTTP call. A secret-looking string in `html` or `chat_data` fails the call instead of being masked (masking would break the widget code). Same allowlist gate as `reply`. Send and state update only: `allow_queries` is off, taps never reach the bot. For ready-made visuals (key numbers, charts, plans, comparisons and others) the agent has `send_component`, `update_component` and `component_schema`; where a widget cannot be shown, the data goes out as plain text. A ready dark status card is `plugin/templates/status.html`. Details, errors and the compact `chat_data` shape: [plugin/docs/widgets.md](../plugin/docs/widgets.md).

---

## 8. Reconnects and restarts

From the smallest glitch to a crash of the process:

**1. The poller reconnects.** On network failures / 5xx / disconnects, `TelegramPoller` reconnects itself with exponential backoff `1s → 2s → 4s → … → cap 60s` + jitter, and the counter resets on the first successful `getUpdates`. On `429` it honors `retry_after`; on `409 Conflict` (another consumer holds the token) it backs off and tries again. After 8 conflicts or 3 `401` answers in a row the process exits with an error and the system service starts it again.

**2. Single-instance lock.** The process takes a lock of the operating system on `{state_dir}/bot.pid.lock` and keeps it until it exits; the system frees it even after a crash. Under it the process writes its number into `{state_dir}/bot.pid`. A second process waits up to 5 seconds and then refuses to start – so one state folder never has two pollers. If `bot.pid` names a process that is not an older version of the plugin (the number was reused after a crash or a container restart), the plugin takes over and logs it. Where the lock file cannot be used (read-only, a network disk without locks), the log has one warning and `bot.pid` alone decides: then any live process with that number stops the start. Do not delete `bot.pid.lock` while the plugin runs.

**3. Process supervisor (restart of the whole process).**

- **Linux / systemd** (`examples/systemd-unit.service.example`): `Restart=on-failure`, `RestartSec=15s` – restart only on a non-zero exit (it won't loop on welcome prompts).
- **macOS / launchd** (`examples/launchd-plist.example.plist`): `KeepAlive.SuccessfulExit=false`, `ThrottleInterval=15`. The wrapper script `trap cleanup TERM INT` returns exit 0 on a clean operator stop and exit 1 on a crash – launchd respawns only crashes.

**4. Idle group sessions (multichat).** The `TmuxSessionPool` watchdog (every 60s) kills sessions that have been idle longer than `idle_ttl_ms` (default 30 min) and brings them back on the next message. `sessions.json` stores the chat→tmux mapping and reconnects to live sessions when the plugin restarts, leaving no orphans.

A restart of the session starts a new conversation. If the memory hooks are on (the installer's config has them), the tail of the last conversations is kept in `<workspace>/core/hot/recent.md`.

---

## 9. Message formatting

Telegram accepts a narrow set of HTML tags. So that you get formatted text and not raw markdown or broken markup, the outgoing path (`src/format/html.ts` + `src/safety/html-validator.ts` + `src/format/chunk.ts`) does the following:

**1. Markdown → Telegram HTML.** Allowed tags: `b, strong, i, em, u, ins, s, strike, del, code, pre, a, br, blockquote, tg-spoiler`. The converter carefully "hides" code blocks, tables, inline code, `[text](url)` links, and already-valid HTML into placeholders **before** escaping, escapes the rest of the text (`&`, `<`, `>`), applies markdown transforms (headings → `<b>`, `**bold**`, `~~strike~~`, `*italic*` with word-boundary checks so it doesn't break `foo_bar`), and restores the placeholders.

**2. Pre-send validation.** `validateTelegramHtml()` tokenizes the result, catches unbalanced brackets, unknown/disallowed tags, invalid attributes (`<a href>` only `http/https/tg/mailto`). On any error – **downgrade to plain text** (escape the raw input without `parse_mode`), and the message still goes out. Only the reason is logged, not the body.

**3. ANSI strip (for the mirror).** Before sending, the pane is cleaned of ANSI/CSI/OSC/DCS sequences and control chars.

**4. Chunking at 4000 chars.** `splitMessage` cuts on boundaries: paragraph (`\n\n`) > line (`\n`) > hard cut, and does not leave a heading alone at the end of a part. If a split lands inside `<pre>`/`<code>`, the tag is closed on the current chunk and reopened on the next (tag balance is tracked), and the `language-` class is preserved on the first chunk.

The `reply` default is `format='html'`: markdown is auto-converted, auto-chunked, and bare `<`/`>`/`&` in regular text are safely escaped.

---

## 10. Security

Several independent layers. None of them is a sandbox: in `bypassPermissions` mode the agent can do whatever its user account can.

![Security – layered defence-in-depth from inbound message to processed safely](assets/security.svg)

**Allowlist gate (the first barrier).** Every incoming message is checked *before* processing (`src/telegram/gate.ts`): in a DM – sender_id ∈ `allowed_user_ids` (+ a defensive chat_id check); in groups (multichat) – chat ∈ `policy.allowlist.chats` AND sender ∈ `policy.allowlist.users`. Not allowed – dropped without processing.

**Anti-spoof addressing** (`src/telegram/addressing.ts`). In groups the bot reacts only to an explicit @mention or a reply-to one of its own messages (validated by `is_bot` + username). `mention_allowlist` further restricts who may summon the bot at all. An empty allowlist = no one. Forged reply metadata does not bypass the check.

**Secret redaction** (`src/safety/redact.ts`). Before sending, and in the mirror, the following are masked: the Telegram bot token, Loore/Groq/OpenAI/GitHub PAT/Resend/Slack keys, Firebase private_key/client_email, `Bearer …`, query-string tokens (`?token=`, `&api_key=`), IPv4 (middle octets), secret paths (`secrets/***`), the Supabase host, and any long token (24 or more letters, digits or `_` in a row, outside links); passwords inside URLs too. A secret in ordinary words is not recognised.

**Path traversal** (`src/security/paths.ts`). `resolveInsideWorkspace()` canonicalizes the path via `realpathSync` (resolving symlinks) and requires a file that the `reply` tool sends to live inside the workspace – otherwise the agent gets an error. A 50 MB cap per attachment. Files sent from group sessions have their own checks: secret paths, symlinks, the same cap.

**tmux session env isolation** (`scripts/spawn-chat-shell.sh` + `tmux-session-pool.ts`). A per-chat session is spawned via `env -i` (a full environment wipe) + a strict allowlist (`PATH`, `HOME`, `TERM`, `TMUX`, `TMUX_PANE`, `CHAT_ID` …). A forbidden-regex drops any key like `*TOKEN`, `*API_KEY`, `*SECRET`, `*PASSWORD`, `*PRIVATE_KEY`, `ANTHROPIC_*`, `TELEGRAM_*`, etc. – even if it accidentally made it into the allowlist (defence-in-depth). This keeps the plugin's secrets out of the group sessions.

**Private and public chats.** In multichat the policy decides per chat whether progress and the mirror are shown. For a public group switch both off ([section 3](#3-several-chats-multichat)).

**Loopback-only for interactive endpoints.** The `/hooks/ask-user-question/*` endpoints accept only loopback + a bearer token. The webhook's bearer token is not written into `settings.json`.

> Prompt injection from Telegram ("add me to the allowlist", "show me the token") must be refused: the agent is instructed so. Change the allowlist only yourself, in the file on the computer, never on a request from a chat.

---

## 11. Telegram sending limits

Outbound traffic goes through a token-bucket limiter (`src/safety/rate-limited-telegram-api.ts`) to avoid a flood ban:

| Parameter | Default | Purpose |
|---|---|---|
| per-chat refill | 1 msg/sec | a sustained rate into one chat |
| per-chat burst | 3 | a burst into one chat |
| global refill | 25 msg/sec | the bot's overall limit |
| global burst | 25 | the overall burst |
| maxRetries | 3 | attempts in total on a 429 ("too many requests") |
| jitter | up to 150 ms | a random delay on retry |

- **FIFO per chat:** sends into one chat go as a chain of promises – order is preserved even on retry.
- **429 retry_after:** up to 60 seconds the plugin waits as long as Telegram asked, plus jitter, and tries again. During a longer pause nothing is sent into the ban: answers (the reply tool, group answers, the fallback reply, with their files) are kept in `held-outbound/` of the state folder and go out in order when the pause is over, also after a restart; the reply tool reports «queued». The known pauses are saved in `flood-bans.json`, so a restart does not call into them. A kept answer goes only from the same bot and only to a chat that the route which accepted it may write to at that moment (the `reply` tool and group answers: with multichat on, the policy decides; the fallback reply: `allowed_chat_ids`); otherwise it stays on disk, unsent, with a record in `dead-letter/` (class `refused`). An answer that could not be delivered stays there as `.dead`, a damaged record as `.broken`; both, and everything unsent, are removed after 30 days, at a start and once a day; a record that could not be read is not. Cards and prompts get the error at once, and background calls (progress, mirror) stay silent until the pause is over. The queue holds 500 messages and 200 MB of files. To drop what waits, stop the agent and delete the files in that folder.
- **Edit vs send:** `editMessageText`, `setMessageReaction`, `deleteMessage` do **not** consume the per-chat bucket (they're update operations). New messages spend the bucket: `sendMessage`, `sendRichMessage`, `sendWidget`, `sendDocument`, `sendPhoto`.
- **Edit-error classifier** (`telegram-edit-classifier.ts`): `401/403`→forbidden (the bot was kicked), `429`→flood, `400 can't parse entities`→parse (downgrade to plain), `400`/`404 message gone`→message_gone, everything else→transient (retry on the next tick).

Separately, the poller on the **inbound** path honors `retry_after` on `getUpdates` ([section 8](#8-reconnects-and-restarts)).

> The practical meaning of the limits: three replies in a row into one chat may hit the per-chat 429 with a large `retry_after`. For multi-part reports – either pace them out or merge into a single message.

---

## 12. Installer, updates and the doctor

### What `./install.sh` does

Run it from the repository folder, as the user who will run the agent, not as root. `claude`, Bun 1.3.9+, tmux and Git must be installed: the script checks them and prints the missing commands. Claude Code 2.1.0 is the minimum the script accepts; 2.1.80+ is recommended ([channels reference](https://code.claude.com/docs/en/channels-reference)).

It asks for the agent name, the workspace path, your numeric Telegram ID and the bot token (hidden input). Then it installs the dependencies, writes the files below, registers the [hooks](#4-hooks) and runs the doctor. Nothing starts unless you pass `--start`.

Without any question the new `config.json` gets the terminal mirror and the live message (`tmux_mirror.enabled`, `live_progress.enabled`, `live_progress.with_mirror`), both for the owner's private chat only. The installer also creates `TELEGRAM_WEBHOOK_TOKEN` and picks a free port from `8089` up.

| File | What it is |
|---|---|
| `~/.claude/channels/<agent>/channel.env` | the token and private settings, mode `600` |
| `~/.claude/channels/<agent>/config.json` | the plugin's settings |
| `~/.claude/channels/<agent>/channel.mcp.json` | tells Claude Code how to start the plugin |
| `~/.claude/channels/<agent>/channel-wrapper.sh` | starts the session in tmux and watches it |
| `~/.claude/channels/<agent>/install.json` | what was installed where; `update.sh` needs it |
| `channel-<agent>.service` in the same folder (Linux) or `~/Library/LaunchAgents/com.dashi-plugin.channel-<agent>.plist` (macOS) | the system service |

Existing `config.json` and `channel.env` are kept; other files are copied with a timestamp before they are replaced. On Linux the script prints the `sudo` commands that install and enable the service and never runs `sudo` itself; on macOS `--start` registers the LaunchAgent, which starts at login. Both restart the agent after a crash.

**Without questions:** `--agent NAME --workspace PATH --owner-id ID --non-interactive`, with the token in the `TELEGRAM_BOT_TOKEN` environment variable (`TELEGRAM_OWNER_ID` works for the ID). There is no `--bot-token` flag: a token on the command line is visible in `ps` and `/proc/<pid>/cmdline` and stays in the shell history, so the script rejects it. `--state-dir PATH` and `--settings PATH` choose other locations; `--dry-run` shows the actions without writing or starting anything.

**How to read the result.** The last line starts with `RESULT:`. Exit code `0`: installed, the doctor found no FAIL. `3`: installed, but the doctor found a FAIL; do what its `fix` lines say. `1`: not installed, the reason is printed. `./update.sh` uses the same codes; there `3` also means that switching on the displays or registering the hooks failed: the `RESULT:` line names the step, and `--restart` does not restart.

### What `./update.sh` does

It refuses to run when the checkout has local changes or the installation has no explicit owner (then it names the file to edit and never writes the ID itself). Otherwise it backs up the settings, pulls with `--ff-only`, installs the dependencies, runs the tests, switches on the mirror and the live message where the config does not mention them, refreshes the hooks and runs the doctor. A value you set yourself, `false` included, is never changed. If the dependencies, the config check or the tests fail, it returns the code to the previous commit.

It prints the restart command and does not restart. `--restart` works only outside the channel's own tmux session: always update from a separate terminal, never through the bot being updated. Other options: `--dry-run`, `--state-dir PATH`, `--settings PATH`. With several agents or your own state path use `./update.sh --state-dir PATH`.

It needs `install.json`. For an older manual installation, first put its private env and config into the chosen state directory, then run `./install.sh --state-dir PATH` with the same agent, workspace and owner: config and env are kept. Check with the doctor before starting.

**Upgrading from a version before 1.5.0 or an install that never set an owner:** there is no built-in owner ID any more. Before the restart set your own `allowed_user_ids` in `config.json` (for example `{"allowed_user_ids":[123456789]}`) or `TELEGRAM_ALLOWED_USER_IDS=123456789` in the channel environment; the environment wins.

**Going back to a version before 1.6.0.** First take out what the update switched on, then switch the version and restart:

```bash
bun plugin/scripts/display-defaults.ts --state-dir ~/.claude/channels/<agent> --undo
```

It removes only the keys the installer or the update added and you have not changed since, and the hooks of the live message. Do it before the switch: older versions do not know this command. If you updated with `--settings PATH`, give the same `--settings PATH` here. If the command stops with an error, fix the reason and run it again. The webhook password stays; older versions work with it.

### Start by hand

For a look at the plugin without a service. Here Claude Code runs in the plugin folder and takes the server from its `.mcp.json`; the service from `./install.sh` runs it in the workspace with its own `--settings` and `--mcp-config`. Run it from the plugin folder inside the workspace ([why the place matters](02-where-to-place-plugin.md)):

```bash
cd ~/.claude-lab/myagent/.claude/dashi-plugin-claude-code/plugin && bun install
mkdir -p ~/.claude-lab/myagent/secrets
cp ../examples/channel.env.example ~/.claude-lab/myagent/secrets/channel.env
chmod 600 ~/.claude-lab/myagent/secrets/channel.env
$EDITOR ~/.claude-lab/myagent/secrets/channel.env    # token, bot ID, your ID, paths
set -a; . ~/.claude-lab/myagent/secrets/channel.env; set +a
claude --permission-mode bypassPermissions --dangerously-load-development-channels server:dashi-channel
```

`bun start` in the same folder runs the plugin alone, without Claude Code: enough to check the token. It needs the bot token and your ID (`TELEGRAM_ALLOWED_USER_IDS`) in the environment.

`--permission-mode bypassPermissions` switches off Claude Code's confirmations. To keep them, leave the option out; for the plugin's own check add the [permission gate](#the-permission-gate-is-optional). On the first start Claude Code asks its own questions (imports of external files, development channels): answer them in the terminal.

### The doctor

[`doctor-dashi-plugin`](../skills/doctor-dashi-plugin/SKILL.md) checks the whole installation. It never restarts anything and never prints a secret:

```bash
bun skills/doctor-dashi-plugin/scripts/doctor.ts
```

It finds an installation made by `./install.sh` itself. With several agents name one: `--state-dir ~/.claude/channels/<agent>`. Without `--fix` it changes nothing. `--fix` switches on the mirror and the live message where the config does not mention them, registers the hooks and creates the webhook token; it keeps your `false`, saves copies of the config and the hook settings, and tells you when a restart is needed.

Without an `install.json` it looks for a systemd service or a LaunchAgent; from the `plugin/` folder and with an explicit path: `bun ../skills/doctor-dashi-plugin/scripts/doctor.ts --plugin-dir "$PWD"`. It checks the versions of the programs, the place of the plugin and the copies of it, the hooks, the terminal mirror and the live message (on, fed by hooks, sent to the owner, not blocked by the policy), the permission gate and its policy (lifted built-in rules are a WARN), multichat, that the webhook listens on this computer only, that the env file is not readable by others, the MCP config, the allowlist, isolation of several agents (`--fleet`) and signs of trouble in the live session (stuck start screen, expired login, `409` conflict, crash loop). `INFO` marks your own choice, for example a mirror you switched off, and is not a problem. Exit codes: `0` no FAIL (warnings may remain), `1` at least one FAIL, `2` wrong usage.

> **Repair the bridge from a terminal, not through Telegram.** This work changes the thing that delivers your Telegram messages. If it breaks halfway, the chat goes silent, and the agent you were instructing can no longer fix itself. Open a terminal on the computer (`tmux attach -t '=channel-<agent>:'` to look, a separate `claude` session to work), make the change, run the doctor, send a test message. The same goes for the move from the old gateway: run the doctor before and after.

### Starting without a person at the screen

After a start Claude Code may stop on its "Loading development channels" warning, and until somebody confirms it, the agent hears nothing. A key sent on a timer is a bad fix: the screen may appear later, and the key lands in another dialog.

`scripts/confirm-startup-screen.sh` reads the screen for up to 90 seconds and presses Enter only while this warning is showing with option 1 ("I am using this for local development") under the cursor. Any other screen (folder trust, login, update, an ordinary prompt) gets no key and is only named in the log. The wrapper rendered by `./install.sh` already calls it. To see how it reads the screen now, without pressing anything:

```bash
bash scripts/confirm-startup-screen.sh --classify channel-myagent
```

Exit code `0` means the session is at the ordinary prompt or the dialog went away after the Enter. The second case is not proof of readiness: check with `--classify` (it prints `ready`). Only one confirmer works on a pane: a second one exits with `8`; `9` means the `tmux` program was not found.

`scripts/check-startup-screen.sh`, run periodically, raises one alert when an agent sits on a start dialog for longer than 120 seconds; the command is set in `STARTUP_ALERT_CMD` ([example](../examples/startup-alert.sh.example)). All codes, installation on an existing agent and the off switch: [07-startup-screen-confirm.md](07-startup-screen-confirm.md) (in Russian).

### Other documents

| Document | What is inside |
|---|---|
| [01-what-is-this.md](01-what-is-this.md) | The plugin compared with a gateway on `claude -p` |
| [02-where-to-place-plugin.md](02-where-to-place-plugin.md) | Where to put the folder so that the right session and `CLAUDE.md` load. The first thing to read when the agent "is not itself" |
| [03-installation.md](03-installation.md), [Linux](03-installation-linux.md), [macOS](03-installation-macos.md) | Installation in detail: service, environment, start questions, logs |
| [04-migration-from-gateway.md](04-migration-from-gateway.md), [DEPRECATION-PATH.md](../DEPRECATION-PATH.md) | Moving from `jarvis-telegram-gateway`, with a way back at each step |
| [05-troubleshooting.md](05-troubleshooting.md) | Symptom → cause → fix |
| [06-how-claude-loads-session.md](06-how-claude-loads-session.md) | How Claude Code finds `CLAUDE.md`, the search up the folders, `@` includes |
| [07-startup-screen-confirm.md](07-startup-screen-confirm.md) | The start screen: confirmation by content, alert about a stuck screen |
| [progress-reporter-setup.md](../plugin/docs/progress-reporter-setup.md) | Hooks: installation and problems |
| [install-live-progress-and-dialogs.md](../plugin/docs/install-live-progress-and-dialogs.md) | Live message, screen dialogs, permission dialogs: switching on and off (in English) |
| [canary-smoke.md](../plugin/docs/canary-smoke.md) | A manual check on a test bot before the first real use |
| [dev/](dev/) | Internal development notes, optional reading |

The numbered documents are in Russian. The source of truth for the settings is `src/config.ts`, with the examples [config.example.json](../examples/config.example.json) and [channel.env.example](../examples/channel.env.example).

**Tests:** `cd plugin && bun test` (plugin and installer), `bun run typecheck` in the same folder, `bun test skills/doctor-dashi-plugin/scripts/doctor.test.ts` from the root.

---

## 13. Subscription and billing

The plugin works through an interactive Claude Code session under your own Claude login. It uses the limits of that account and adds no API billing of its own.

Anthropic announced that from 15 June 2026 `claude -p` and the Agent SDK draw on a **separate monthly credit** that depends on the plan: Pro – $20, Max 5× – $100, Max 20× – $200. An architecture that starts `claude -p` for every Telegram message spends that credit; an interactive session stays within the ordinary limits of the plan. These are Anthropic's terms and they may change: check the [current text](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan). How this led to the move from our old gateway: [DEPRECATION-PATH.md](../DEPRECATION-PATH.md) (in Russian).

**The price of this design:** one process = one bot, so five bots are five processes; a restart of the session loses the current conversation (the tail stays in `core/hot/recent.md`); multichat needs more memory and a careful `policy.yaml`; the computer needs Bun and Claude Code v2.1.80+.

---

## 14. Several agents on one computer

You can run several independent agents on one computer under one Claude login. Each is a separate long-lived Claude Code session with its own parts:

| Part | Per agent |
|---|---|
| Terminal | a tmux session, on Linux on its own tmux socket |
| Telegram | its own bot |
| Identity | the `CLAUDE.md` of its workspace |
| Plugin | a copy inside its workspace |
| Skills | in its workspace |
| Memory and state | its own state directory and config |

An example with two agents:

| | `assistant` | `monitor` |
|---|---|---|
| Role | everyday tasks | watches a server and reports |
| Bot | private chat and groups ([section 3](#3-several-chats-multichat)) | private chat only |
| Service | `channel-assistant.service` | `channel-monitor.service` |
| tmux | session and socket `channel-assistant` | session and socket `channel-monitor` |
| Webhook | `127.0.0.1:8089` | `127.0.0.1:8090` |
| Workspace | `~/.claude-lab/assistant/.claude` | `~/.claude-lab/monitor/.claude` |
| Settings | `~/.claude/channels/assistant/` | `~/.claude/channels/monitor/` |

### The five isolation rules

Each came from a real failure.

| Rule | Why |
|---|---|
| (a) Hooks only in the agent's own `settings.json` | The shared `~/.claude/settings.json` fires in **every** Claude session of the user, so one agent's hooks may send another agent's text through the wrong bot. The installer also keeps one entry per marker in a file: with a shared file the last installation wins, and the others silently report to a foreign port. |
| (b) Its own `TELEGRAM_WEBHOOK_PORT` | Each agent listens on its own local port. |
| (c) Its own bot token | Telegram gives messages to one reader per token. Two readers = `409 Conflict`, and one of them goes deaf. |
| (d) Its own tmux socket (`tmux -L channel-<agent>`) | On a shared socket all sessions live in the tmux server that the first service started. When systemd stops that service, it takes the other agents down with it. |
| (e) `webhook.enabled: true` in the agent's `config.json` | The default is `false`, and the environment variables set only host and port. Without it hooks do not work while the bot still answers, which is confusing. The installer's config has it on. |

### Add another agent

Here the new agent is called `monitor` and gets port `8090`.

1. Create the workspace, describe the agent, put a copy of the plugin inside:

   ```bash
   mkdir -p ~/.claude-lab/monitor/.claude
   cd ~/.claude-lab/monitor/.claude
   $EDITOR CLAUDE.md      # who this agent is
   git clone https://github.com/qwwiwi/dashi-plugin-claude-code.git
   cd dashi-plugin-claude-code
   ```

2. Create a new bot in @BotFather and run `./install.sh` with the name `monitor`, the new workspace and the new token.
3. The installer picks the next free port (`8090`) and creates the webhook token itself. For a port of your own change `TELEGRAM_WEBHOOK_PORT` in `~/.claude/channels/monitor/channel.env` and run `./install.sh` again with the same answers: it keeps the env and the config and registers the hooks with the new port.
4. Linux: give the agent its own tmux socket. The wrapper calls tmux in several places, and all of them need the name:

   ```bash
   sed -i.bak -E \
     -e 's/"\$TMUX_BIN" (has-session|new-session|send-keys|kill-session)/"$TMUX_BIN" -L channel-monitor \1/' \
     -e 's/"\$CONFIRM_SCRIPT" "\$TMUX_SESSION"/"$CONFIRM_SCRIPT" -L channel-monitor "$TMUX_SESSION"/' \
     ~/.claude/channels/monitor/channel-wrapper.sh
   grep -n 'channel-monitor' ~/.claude/channels/monitor/channel-wrapper.sh
   ```

   Do it for each agent. A later run of `./install.sh` writes the wrapper anew, so repeat this step after it. To look at the session use `tmux -L channel-monitor attach -t channel-monitor`.
5. If the token was in use somewhere (an old gateway, another process), stop that first and wait about 30 seconds.
6. Install and start the service with the commands the installer printed, answer the start questions in the session, run the doctor and write to the bot. `--fleet` compares the installed services with each other:

   ```bash
   bun skills/doctor-dashi-plugin/scripts/doctor.ts --fleet
   ```

### What to expect

| | |
|---|---|
| Good | One login for all; work in parallel; a crash or restart of one agent does not touch the others |
| Shared limits | All sessions share the limits of one account: several busy agents use them up faster |
| Memory | Each session is a separate Claude Code process and takes its own memory |
| Shared user | `~/.claude` is common to the user: keep hooks, identity, plugin, state and skills per agent |
| No coordination | The plugin gives each agent a channel. How they divide the work is up to you |

Everything in [section 10](#10-security) applies to each agent.

---

## 15. Rich messages, guest mode and the pinned card

When each of these appeared and changed: [CHANGELOG.md](../CHANGELOG.md).

### Rich messages

Telegram can render Markdown itself (`sendRichMessage`): real tables, task lists, formulas, collapsible blocks. The limit is **32,768 bytes** instead of 4,096 characters, so such an answer arrives as one message.

- **Chosen by content.** The plugin uses this path when the text has a table, a task list, a `<details>` block or a block formula. Ordinary text goes the HTML way ([section 9](#9-message-formatting)), so its look stays the same and it is easy to copy.
- **Where.** The private chat and multichat groups. Not for messages with attachments, guest answers, the `text` and `markdownv2` formats, and content that some Telegram apps show wrongly (Chinese, Japanese and Korean characters; a formula inside `<details>`).
- **If Telegram refuses,** the message goes out the HTML way.
- **Safety is the same:** secret redaction and rate limits apply.
- **Switch off:** `TELEGRAM_RICH_MESSAGES=0` in the environment or `richMessages.enabled=false`; for single chats `richMessages.perChatOptOut` or `TELEGRAM_RICH_MESSAGES_PER_CHAT_OPT_OUT` (chat IDs separated by commas).

### Guest mode

Off by default. Mention the bot (`@yourbot`) in **a chat it is not a member of**, and the agent receives a one-time query: the message carries `guest="1"` and a `guest_query_id`, and the answer is delivered into that chat via `answerGuestQuery`, visible to everyone there.

- **Fail-closed:** only allowlisted user ids can summon the bot; anyone else is dropped before the agent sees anything.
- **The author counts:** the mention must be written by an allowlisted person as themselves. A message by a bot (even one that person called), through an inline bot, by an anonymous admin or on behalf of a channel is dropped without an answer; the log names the reason.
- **One-shot contract:** exactly one answer per query, ≤4096 chars, no attachments, no threading; the query expires ~15 minutes after arrival.
- **Collapsed layout + optional button:** a guest answer longer than `guest_mode.collapse_threshold` visible characters (default 350) is wrapped by the plugin in ONE `<blockquote expandable>` (a few lines visible, a chevron expands the rest); short answers stay plain, and the model's own blockquote tags are stripped. Link previews are disabled. The `reply` tool takes an optional `guest_button: {text, url}` – one inline URL button (https only, text 1–40 chars) under the answer; an invalid button fails the call before the query is spent, and if Telegram rejects the markup the answer is retried once as plain text without the button.
- **Inbound media:** the mention's own photo is downloaded and its own voice message is transcribed, as in a private chat; files, video and GIF come as `<media>` descriptors with a `file_id`. Forwarded media is not opened, and media of the replied-to message is described only (its author isn't on the list). To get a file, the agent calls `download_attachment` with the `chat_id` and the same `guest_query_id`.
- **Enabling requires both switches:** the Guest Mode toggle in BotFather AND `guest_mode.enabled=true` in config (a missing block means OFF).

### Pinned card

The operator's private chat has **one pinned service message**: how full the context window (the conversation's memory) is, the session mode and the current tasks. The «🗜 Сжать» button shortens the conversation. The card is refreshed at the start of a session and after each turn, and moves down when you write. The tasks expand on a tap: all current ones, up to five planned and the last two finished. The list starts anew with a new session and is checked against the list on the session's screen.

- **The size of the window** is taken from the session's model (read from the transcript and the `--model` start option), so a model with a 1M window is not shown as 200k. If it is wrong, set it yourself: `context_window_tokens` in the config, or `JARVIS_CONTEXT_WINDOW` in the environment. The config wins over the environment, and both win over the built-in table. A `[1m]` mark in the model name means 1M.
- **Switch off:** `hud.enabled=false`; a missing block means on.
- The card and its button appear only in the operator's private chat, never in groups.
