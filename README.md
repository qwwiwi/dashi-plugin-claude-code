<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/banner-dark.png"><source media="(prefers-color-scheme: light)" srcset="docs/images/banner-light.png"><img src="docs/images/banner-dark.png" alt="Dashi Plugin for Claude Code" width="100%"></picture></p>

# Dashi Plugin for Claude Code

> **Read in your language:** English (this page) · [**Русская версия →**](README.ru.md)

[![Release](https://img.shields.io/github/v/release/qwwiwi/dashi-plugin-claude-code?include_prereleases&sort=semver&labelColor=1A1B18&color=696A61&style=flat-square)](https://github.com/qwwiwi/dashi-plugin-claude-code/releases)
[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-696A61?labelColor=1A1B18&color=696A61&style=flat-square)](LICENSE)
[![Bun 1.3.9+](https://img.shields.io/badge/Bun-1.3.9+-696A61?labelColor=1A1B18&color=696A61&style=flat-square)](https://bun.sh)
[![Claude Code v2.1.80+](https://img.shields.io/badge/Claude_Code-v2.1.80+-696A61?labelColor=1A1B18&color=696A61&style=flat-square)](https://code.claude.com/docs/en/channels-reference)
[![Platform: Linux | macOS](https://img.shields.io/badge/platform-Linux_%7C_macOS-696A61?labelColor=1A1B18&color=696A61&style=flat-square)](#quick-start)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-696A61?labelColor=1A1B18&color=696A61&style=flat-square)](#license-and-author)

## Your Claude Code session, in your Telegram.

**This plugin connects a running Claude Code session to a Telegram bot.** Claude Code is Anthropic's AI agent that works in a terminal: it reads and edits files, runs commands and uses the tools you give it. The session runs on your computer or server. You write to the bot from your phone, the session does the work there and answers in the same chat.

- **One conversation that continues.** The plugin keeps one Claude Code session open and passes your messages into it, so the agent remembers what you discussed before. It does not start a new process for every message.
- **You see what is going on.** A pinned card shows how full the agent's memory of the conversation is and which tasks it has. A live message lists the steps while the agent works, and another one mirrors the terminal.
- **You can steer it from the phone.** Stop the current task, shorten or clear the conversation, press keys in the session, answer its questions with buttons.
- **It answers only the people you allow.** The bot drops messages from everyone else and hides strings that look like keys and tokens before a message goes to Telegram.

The bot's own cards, command descriptions and most buttons are in Russian; the buttons of Claude Code's own permission requests are in English. The agent answers in whatever language you write to it.

---

## Quick start

You need a Linux or macOS computer that stays on, a Claude account that can use Claude Code, and Telegram. Versions: Bun 1.3.9 or newer, Claude Code 2.1.80 or newer (the installer stops only below 2.1.0).

> **Rather not do it by hand?** Give [this guide](INSTALL-WITH-AGENT.md) to Claude or Codex: it walks you through every step.

> **Know this first.** The installer sets up an agent that works without asking for confirmations (`--permission-mode bypassPermissions`). It can do everything your user account on that computer can do. Use a separate non-root account, or a computer with nothing on it you cannot afford to lose. How to run it with confirmations: [Safety](#safety).

**1. Install the programs.** On Ubuntu or Debian:

```bash
sudo apt-get update && sudo apt-get install git tmux curl unzip
curl -fsSL https://claude.ai/install.sh | bash    # Claude Code
curl -fsSL https://bun.sh/install | bash          # Bun, the program that runs the plugin
```

On macOS replace the first line with `xcode-select --install` and `brew install tmux`. Then open a new terminal window. tmux keeps the session running when you close the terminal.

**2. Create a bot.** In Telegram, write `/newbot` to [@BotFather](https://t.me/BotFather) and follow its questions. It gives you a *token*, the bot's password: do not show it to anyone. Then write to [@userinfobot](https://t.me/userinfobot): it replies with your numeric ID. Open your new bot and press Start.

**3. Download the plugin and sign in to Claude.** The folder `~/.claude-lab/myagent/.claude` is the agent's workspace: the session runs there, and the plugin must be inside it.

```bash
mkdir -p ~/.claude-lab/myagent/.claude
cd ~/.claude-lab/myagent/.claude
git clone https://github.com/qwwiwi/dashi-plugin-claude-code.git
claude          # sign in, agree to trust this folder, then type /exit
```

**4. Run the installer.**

```bash
cd dashi-plugin-claude-code
echo ~/.claude-lab/myagent/.claude    # copy this path: the installer asks for it
./install.sh
```

On a first install it asks four things: the agent name (`myagent`), the workspace (the path you copied), your numeric ID and the bot token (you will not see it as you type). It starts nothing yet. The live message and the terminal mirror are switched on for you, in your private chat only.

At the end the installer checks itself. `RESULT: installed; doctor: no FAIL` means the files and settings passed the check; the real test is step 6. If it says `FAIL`, do what the "fix" lines above it say.

**5. Start it.** On Linux:

```bash
sudo install -m 644 ~/.claude/channels/myagent/channel-myagent.service /etc/systemd/system/channel-myagent.service
sudo systemctl daemon-reload
sudo systemctl enable --now channel-myagent.service
```

On macOS:

```bash
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/com.dashi-plugin.channel-myagent.plist
```

Now look at the session once:

```bash
tmux attach -t '=channel-myagent:'
```

On the first start Claude Code may ask whether you trust the folder, allow imported files and accept the mode without confirmations. Choose the "yes" answer with the arrow keys and press Enter. The start script confirms only the warning about development channels; any other question is yours to answer. When you see an ordinary input line, leave the session running: press `Ctrl-b`, then `d`.

**6. Write to your bot.** Send "Hello! Which folder are you working in?". The answer arrives in the same chat, and the session keeps running after you close the terminal.

No answer? Run the check from the repository folder, `dashi-plugin-claude-code`: `bun skills/doctor-dashi-plugin/scripts/doctor.ts`. It says what to fix; with `--fix` at the end it adds missing settings of the live message and the mirror, refreshes the hooks and creates the local hook password if there is none. Then see [Troubleshooting](docs/05-troubleshooting.md) (in Russian).

To give the agent a role and rules, write them in plain words into `~/.claude-lab/myagent/.claude/CLAUDE.md`: Claude Code reads this file when a session starts.

For an agent that works on its own, start from the [public-architecture-claude-code](https://github.com/qwwiwi/public-architecture-claude-code) (in Russian): permissions, checks before "done", memory. Add [agent-jobs](https://github.com/qwwiwi/agent-jobs) for long background work: the live message names its actions in plain words, and a [status card](plugin/docs/widgets.md#example-producer-scriptsstatus-widget-statemjs) can list up to five jobs.

**Keep the context small.** A long session re-reads its whole context on every step. Recent Claude Code versions already compact current 1M-window models [near 400K tokens](https://code.claude.com/docs/en/model-config#default-auto-compact-thresholds), with some exceptions. To fix the value yourself, run `/autocompact 400k` in the session, or add this to the agent's `~/.claude-lab/myagent/.claude/.claude/settings.json` and restart. Our own agent runs with this value, and compaction starts at about 368,000 tokens.

```json
{ "env": { "CLAUDE_CODE_AUTO_COMPACT_WINDOW": "400000" } }
```

---

## Why this plugin

<p align="center"><img src="docs/images/hero.png" alt="A phone with a Telegram chat on one side, a live Claude Code session on the other; messages, progress and files travel between them" width="100%"></p>

**The agent works where your files are, and you are somewhere else.** Claude Code runs in a terminal. To see what it does or to answer its question you have to sit at that terminal. With the plugin the chat is enough: you send a task, a photo or a voice message and get the result back.

**A session instead of one-off runs.** A common way to connect Claude to Telegram is to start a separate `claude -p` run for each message. Every run loads everything again, and you have to pass the history yourself. Here one interactive session stays open, with its files, tools and conversation.

**It uses your Claude login.** The plugin has no model of its own and needs no API key for the agent: the session works within the limits of the account you signed in with. How Anthropic counts different kinds of use is described in the guide: [Subscription and billing](docs/GUIDE.md#13-subscription-and-billing).

**What it does not do.** It is a connection, not an agent framework: it does not split work between agents and does not work with other models. One plugin process serves one bot. If the session restarts, a new conversation starts; the agent still has its files and a short note of the last exchanges ([guide, section 8](docs/GUIDE.md#8-reconnects-and-restarts)).

---

## What you get in Telegram

<p align="center"><img src="docs/images/features.png" alt="What you see in Telegram: a reply, live progress, permission buttons, a voice message, files, the terminal mirror" width="100%"></p>

"After the quick start" shows what already works once you have finished the steps above.

| What | How it works | After the quick start |
|---|---|---|
| Replies | Formatted text with headings, lists, tables and code; a long answer arrives whole or split at paragraphs | on |
| Photos and files | A photo is downloaded at once; the agent fetches a document, video or audio file when it needs it (each up to 20 MB). It can send back files up to 50 MB | on |
| Pinned card | How full the conversation's memory is, the task list and a «Сжать» (shorten) button | on |
| Commands | `/stop`, `/compact`, `/new`, `/status` and others, [see below](#commands) | on |
| Charts and cards | The agent can send ready-made visuals: key numbers, a chart, a plan, a comparison ([widgets](plugin/docs/widgets.md)) | on in a private chat; other chats get plain text |
| Voice messages | Transcribed locally or by a cloud service | needs a local command or cloud key, [see below](#voice-messages) |
| Live progress | One silent message lists the steps in plain words and goes away when the answer arrives; a longer job (3 steps or 30 seconds) leaves one line | on, private chat only |
| Live phrase | One short line says what the agent is doing now and disappears when the answer arrives; you can add an icon to it | off, [switch on](plugin/docs/live-phrase.md) (in Russian) |
| Terminal mirror | The last lines of the terminal in one message that updates itself ([guide](docs/GUIDE.md#6-terminal-mirror)) | on, private chat only |
| Permission buttons | Claude Code's permission dialog comes to the chat with «Разрешить» (allow) and «Отклонить» (deny) | off, [switch on](#live-progress-and-buttons) |
| Session dialogs | If the session is stuck on a menu, you get its options as buttons or the text of the screen | off, [switch on](#live-progress-and-buttons) |
| Questions with options | The agent's multiple-choice questions become buttons | off, [guide](docs/GUIDE.md#askuserquestion-relay) |
| Groups | One bot serves several chats, each with its own session and rules | off, [see below](#several-chats-several-agents) |
| Guest mode | An allowed person mentions the bot in a chat it is not a member of, and it answers once | off, [guide](docs/GUIDE.md#guest-mode) |

### Commands

They work only in a private chat and only for people on your list. Most need no help from the model.

| Command | What it does |
|---|---|
| `/help`, `/status` | The list of commands; the state of the plugin and the session |
| `/stop` | Interrupts the current task |
| `/compact` | Shortens the conversation to free up memory |
| `/new` | Clears the conversation, after a confirmation button |
| `/keys` | A keypad: one tap presses one key in the session |
| `/cc <command>` | Runs a Claude Code command, for example `/cc model opus`, and reports the result; without a command it shows buttons. A draft typed in the terminal stays |
| `/mirror off`, `/live off` | Switch the terminal mirror or the live progress off; `on` brings them back |
| `/lease <scope>` | A time-limited permission for the agent to act on its own |
| `/card` | A fresh status card, once [`status_widget`](plugin/docs/widgets.md#status-card-without-the-model) is set up |

Every command in detail: [guide, section 5](docs/GUIDE.md#channel-control-commands).

### Voice messages

The agent reads a transcribed voice message as ordinary text. GigaAM-Dev runs on your CPU and made fewer errors than Whisper Large V3 Turbo in our Russian Telegram voice-message test. Run the command from the plugin checkout with your agent's name in place of `myagent`.

```bash
./install-gigaam.sh --agent myagent
```

You need Linux x64 or macOS arm64, Node.js 22+, npm, ffmpeg, curl, disk space for the model and runner, and about 1.2 GB of free memory. If GigaAM fails, the recording goes to a cloud service you have a key for (Loore first, then Groq); `--cloud-fallback none` keeps recognition local. `./install-gigaam.sh status` and `remove`, with the same `--agent`, check and uninstall it. Another recognizer can be set as [your own command](docs/GUIDE.md#local-command-optional). [GigaAM setup, measurements and limits](docs/GUIDE.md#gigaam-local-recognition)

For cloud recognition, Loore takes 1 coin per started minute with the default model. [Loore](https://loore.ai/register)

1. Sign up at <https://loore.ai/register>, open <https://app.loore.ai/cabinet/management-keys>, press «Создать ключ» (create key) and choose «Ключ агента» (agent key). The key is shown once. Set a spending limit for it.
2. Add it to `~/.claude/channels/myagent/channel.env` as a new line without spaces: `LOORE_API_KEY=your_key`.
3. Restart the bot (the command is in [Everyday use](#everyday-use)) and send it a voice message.

Cloud recognition sends the recording to the chosen service. If you already have a Groq key, `GROQ_API_KEY` works too. The guide covers local setup, models, limits and errors. [Guide, section 7](docs/GUIDE.md#7-media-and-voice)

### Live progress and buttons

**The live message and the terminal mirror** work right after the installation. `/live off` hides the live message at once and for good; `/mirror off` hides the mirror until the next restart. To switch them off for good, set `"enabled": false` in the `live_progress` or `tmux_mirror` block of `~/.claude/channels/myagent/config.json` and restart the bot. Updates and the check never change your `false`.

**The buttons** are off until you switch them on. The settings below bring two things to the chat: Claude Code's permission dialogs (`permission_gate` with the `--permission-request` hook) and menus the session is stuck on (`dialogs`). Add the blocks to the same file, inside the outer braces and separated by commas:

```json
"permission_gate": { "enabled": true, "timeout_ms": 300000 },
"dialogs": { "watchdog": { "enabled": true }, "relay": { "enabled": true } }
```

Then, from the repository folder, register the *hooks*: small scripts that Claude Code runs at each step and that report to the plugin. Put your own Telegram ID instead of `123456789`, and your own port if `TELEGRAM_WEBHOOK_PORT` in `channel.env` is not `8089`. The path for `--settings` is recorded as `settings` in `~/.claude/channels/myagent/install.json`:

```bash
TELEGRAM_STATE_DIR=~/.claude/channels/myagent bash plugin/scripts/install-hooks.sh \
  --settings ~/.claude-lab/myagent/.claude/.claude/settings.json \
  --chat-id 123456789 --agent-id myagent \
  --webhook-url http://127.0.0.1:8089/hooks/agent \
  --permission-request
```

Restart the bot. Silence counts as a refusal; the [`on_silence`](docs/GUIDE.md#what-silence-means-a-refusal-or-a-permission-permission_gateon_silence) setting can change that. The agent's multiple-choice questions need [a hook of their own](docs/GUIDE.md#askuserquestion-relay); its `yield_to_message` setting lets you answer with an ordinary message. How each part looks and how to switch it off: [install notes](plugin/docs/install-live-progress-and-dialogs.md).

---

## How it fits together

<p align="center"><img src="docs/images/architecture.png" alt="Telegram, the plugin, a tmux session with Claude Code, and hooks that carry progress back to Telegram" width="100%"></p>

1. You write to the bot. The plugin asks Telegram for new messages, so your computer needs no public address.
2. The plugin checks the sender against your list and drops strangers before doing anything else.
3. The message, with its photo or the text of the voice message, goes into the Claude Code session. The session lives in tmux.
4. Claude works with your files and tools and sends the answer through the plugin. The plugin hides secrets, checks the formatting and keeps to Telegram's sending limits.
5. Meanwhile hooks report the session's events to the plugin on the same computer (`127.0.0.1`). The pinned card and the progress message come from them.

After a network failure the plugin reconnects by itself. If the session crashes, the system service (systemd on Linux, launchd on macOS) starts it again. Details: [guide, section 1](docs/GUIDE.md#1-how-the-plugin-works) and [section 8](docs/GUIDE.md#8-reconnects-and-restarts).

---

## Safety

- **Who can write.** In a private chat only the Telegram IDs in `allowed_user_ids`, writing from a chat in `allowed_chat_ids`; the installer puts yours in both. Groups have their own list in `policy.yaml`, and guest mode can have one too. Without at least one ID the plugin refuses to start. Change the list in the file on the computer, never because a chat message asked for it.
- **What the agent may do.** By default it asks nothing. To get confirmations, remove `--permission-mode bypassPermissions` from the start command in `~/.claude/channels/myagent/channel-wrapper.sh`: Claude Code will then ask for permission. To get its questions in the chat with buttons, switch them on in [Live progress and buttons](#live-progress-and-buttons). You can also keep the mode and add the plugin's own check of risky commands: [permission gate](docs/GUIDE.md#the-permission-gate-is-optional).
- **Secrets.** The bot token is stored in `channel.env`, readable only by your user. Before sending, the plugin hides known key formats and long random strings. This is a safety net, not a guarantee: a secret written in ordinary words is not recognised.
- **What leaves your computer.** Messages go through Telegram, and the conversation goes to Anthropic as in any Claude Code session. Cloud recognition sends voice recordings to the service you chose.
- **If a token leaks,** ask @BotFather for a new one, replace it in `channel.env` and restart the bot. For a token of a different bot, change `TELEGRAM_EXPECTED_BOT_ID` there too.

All the layers and their limits: [guide, section 10](docs/GUIDE.md#10-security).

---

## Several chats, several agents

**One agent, several chats.** Set `multichat.enabled` in `config.json` and describe the chats in `policy.yaml`: who may write, what each chat sees, how the agent behaves there. Each group gets a session of its own. The chats need their hooks copied too; the guide has the command. For a public group, set `streaming: off` and `tmux_mirror: false` in that file: people there see the "typing" sign and the final answer. To pass the messages of groups and channels to another program as files, there is [`update_tap`](plugin/README.md#обновления-чатов-файлами-update_tap-по-умолчанию-выключено) (in Russian). [Guide, section 3](docs/GUIDE.md#3-several-chats-multichat).

**Several agents on one computer.** Run `./install.sh` once per agent. Each needs its own folder with the plugin inside and its own bot; the installer picks a free port for each (from `8089` to `8188`). They share the limits of one Claude account, and each session takes memory. The rules that keep them apart, a checklist and an example: [guide, section 14](docs/GUIDE.md#14-several-agents-on-one-computer).

---

## Everyday use

Run these on the computer itself, not through the bot you are changing: if it stops halfway, the chat goes silent and cannot fix itself.

| Task | Linux | macOS |
|---|---|---|
| Restart | `sudo systemctl restart channel-myagent.service` | `launchctl kickstart -k gui/$(id -u)/com.dashi-plugin.channel-myagent` |
| Stop | `sudo systemctl stop channel-myagent.service` | `launchctl bootout gui/$(id -u)/com.dashi-plugin.channel-myagent` |
| See the session | `tmux attach -t '=channel-myagent:'` | the same |
| Update the plugin | `./update.sh`, then restart | the same |
| Check the setup | `bun skills/doctor-dashi-plugin/scripts/doctor.ts` | the same |

Run the last two from the repository folder; if one copy of the plugin serves several agents, add `--state-dir ~/.claude/channels/myagent`. `./update.sh` needs a copy without your own code changes. It saves copies of the settings, downloads the new version and tests it. If the dependencies, the settings or the tests fail, it goes back to the previous version. It does not restart the bot: it prints the command. If your settings say nothing about the live message and the mirror, it switches them on; your own choice stays. The check runs at the end by itself.

The files you may want to edit are in `~/.claude/channels/myagent/`; restart the bot after a change:

| File | What is in it |
|---|---|
| `channel.env` | Bot token, keys, IDs, port. What is set here wins over `config.json` |
| `config.json` | Features and their settings |

The usual settings are in the examples: [config.example.json](examples/config.example.json), [channel.env.example](examples/channel.env.example); every key and its default is in [config.ts](plugin/src/config.ts).

---

## The four repositories together

Our own Claude Code setup has four parts. Each one installs separately and works without the others.

| Repository | What it gives | When you need it |
|---|---|---|
| [public-architecture-claude-code](https://github.com/qwwiwi/public-architecture-claude-code) | The agent's rules, command checks and file memory (in Russian) | Start here: it works on its own |
| [agent-jobs](https://github.com/qwwiwi/agent-jobs) | Long tasks in the background, with a report at the end | When waiting in the chat gets in the way |
| **dashi-plugin-claude-code** (you are here) | Talking to the agent in Telegram | When you want to write from your phone |
| [public-gbrain-agentos](https://github.com/qwwiwi/public-gbrain-agentos) | Shared memory for several agents, on your own server (in Russian) | When you have more than one agent |

## Documentation

- [docs/GUIDE.md](docs/GUIDE.md): the full guide, every feature with its settings and limits
- [INSTALL-WITH-AGENT.md](INSTALL-WITH-AGENT.md): installation by an AI assistant, step by step
- Installation in detail: [Linux](docs/03-installation-linux.md), [macOS](docs/03-installation-macos.md) (in Russian)
- [Where to place the plugin](docs/02-where-to-place-plugin.md) and [how Claude Code finds its files](docs/06-how-claude-loads-session.md) (in Russian): if the agent does not see its `CLAUDE.md`
- [Troubleshooting](docs/05-troubleshooting.md) (in Russian) and [the doctor](skills/doctor-dashi-plugin/SKILL.md), a check of the setup that changes nothing unless you add `--fix`
- [Migration](docs/04-migration-from-gateway.md) from the older `claude -p` gateway (in Russian)
- [CHANGELOG.md](CHANGELOG.md): what changed in each version

Contributing: open an issue or a pull request. Before a pull request run `bun test` and `bun run typecheck` in `plugin/`. How versions are released: [docs/RELEASING.md](docs/RELEASING.md).

## License and author

Apache 2.0 (see [LICENSE](LICENSE)). Based on the idea of Anthropic's Telegram plugin.

[@qwwiwi](https://github.com/qwwiwi) (Dashi Eshiev) · EdgeLab AI. Found a bug or have an idea? Open an issue. To move from an old gateway, tag it `migration` and describe your setup.
