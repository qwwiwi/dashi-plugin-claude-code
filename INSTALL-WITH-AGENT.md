# Install with an agent

You are helping a user install the Telegram channel plugin on a Linux server. The user may be non-technical. Explain what you do in plain language. Do every step yourself and stop only where this guide says **the user**: nobody else can do those parts. The examples use the agent name `myagent`. Run server commands as the dedicated non-root account unless stated otherwise. For macOS, use the [macOS guide](docs/03-installation-macos.md).

## What only the user can give

1. A server or computer, and access to it (steps 1–2).
2. Signing in to Claude in the browser (step 5).
3. The bot token and their numeric Telegram ID (step 6).
4. One "yes" to the two things in [Ask once](#ask-once).
5. The `sudo` password, if the account needs one.

Everything else is yours. The installer asks nothing when it is started as in step 7.

## Ask once

Ask both questions before you start, in one message, and do not ask again:

- "The agent will work **without asking for confirmations** (`--permission-mode bypassPermissions`): it can do everything this user account can do. Is that all right?" If the user wants confirmations, stop and use the [permission gate section of the guide](docs/GUIDE.md#the-permission-gate-is-optional).
- "I will use administrator rights (`sudo`) to install Git and tmux if they are missing, and to register and start one service, `channel-myagent`. Is that all right?" For any other `sudo` command ask separately.

## Safety first

- Never request, print, copy, capture or log passwords, OAuth codes, bot tokens, private keys or secret files. Do not ask the user to paste them into agent chat. The user enters them privately in their own terminal or browser. Do not use a terminal tool that records their input or session.
- Use `sudo` only for what the user agreed to in [Ask once](#ask-once). Never run destructive commands. Never disable a firewall or permission gate unless the user explicitly asks.
- Never widen who may write to the bot. The installer allows one person: the owner whose ID you pass. The terminal mirror and the live message go to that private chat only.
- Run installation and maintenance through SSH, not through the Telegram channel being changed. Do not display raw logs or terminal captures to the chat without checking for secrets first.

## 1. Choose a server

**Ask:** Do you already have an Ubuntu server, its public address and SSH access? If not, suggest a Linux VPS with Ubuntu 22.04 or 24.04, 2 vCPU and 2–4 GB RAM, in a region where Claude is supported, such as the Netherlands, Germany or Finland. Do not recommend Russia, China or another unsupported region. Check the current [supported countries](https://www.anthropic.com/supported-countries) before purchase. [VDSina](https://vdsina.com/?partner=6x47zemriu8q) is a partner/referral link; other providers are fine. The user purchases the server and keeps credentials private.

**Command:** None until the server exists. **Verify:** Ask for the server address, SSH username and port, not a password or private key. **On failure:** Use the provider's console or support to restore access; do not change firewall settings without the user's request.

## 2. Connect and use a non-root account

**Ask:** Can you connect with SSH, and is the login root? Have the user verify the host fingerprint with their provider. From the user's machine, run or give them this command, replacing the placeholders with their actual values:

```bash
ssh -p PORT USER@SERVER
```

If logged in as root and there is no suitable non-root account, ask before creating one. The root shell can run `useradd -m -s /bin/bash agentctl`; an existing non-root administrator would need permission to use `sudo useradd -m -s /bin/bash agentctl`. Arrange the provider's approved SSH access for that account with the user; do not copy private keys. Ensure an administrator can run the service registration commands later. Connect as that account or, with permission, use `sudo -iu agentctl` from an administrator account.

**Verify:** `id -un` must show the dedicated account, not `root`. **On failure:** Resolve SSH authentication or sudo access with the provider/user; do not proceed as root or weaken SSH security.

## 3. Install prerequisites

Check first, install only what is missing. On Ubuntu, for missing Git or tmux:

```bash
sudo apt-get update
sudo apt-get install -y git tmux curl unzip
```

As the non-root account, the installer suggests these official installation commands for missing Claude Code and Bun:

```bash
curl -fsSL https://claude.ai/install.sh | bash
curl -fsSL https://bun.sh/install | bash
```

**Verify:** Run `claude --version`, `bun --version`, `tmux -V`, and `git --version`. The installer requires Claude 2.1.0+ and Bun 1.3.9+; the README recommends Claude 2.1.80+. **On failure:** Read the error, open a fresh shell if PATH changed, and follow the installer's hints; stop if prerequisites remain unavailable.

## 4. Put the plugin on the server

As the service user:

```bash
mkdir -p "$HOME/.claude-lab/myagent/.claude"
cd "$HOME/.claude-lab/myagent/.claude"
git clone https://github.com/qwwiwi/dashi-plugin-claude-code.git
cd dashi-plugin-claude-code
```

For an archive, ask the user to upload it using their provider's file-transfer tool or `scp` from their machine. Ask for its server path, inspect its file list first, and unpack only trusted files into the workspace above. For a trusted `.tar.gz` that contains one repository directory, the user can upload it from their own machine with `scp -P PORT /path/to/plugin.tar.gz USER@SERVER:~/plugin.tar.gz`. On the server, inspect `tar -tzf "$HOME/plugin.tar.gz"`, then run `tar -xzf "$HOME/plugin.tar.gz" -C "$HOME/.claude-lab/myagent/.claude"` and enter the extracted repository root. Confirm the listed paths stay inside the target directory and do not overwrite existing files. An archive without Git history cannot use `update.sh`; later use a clean Git clone and migrate with the user.

**Verify:** `test -f install.sh && test -f update.sh && test -d plugin` succeeds in the repository root. **On failure:** Check the upload, archive layout or clone error; do not continue with a partial checkout.

## 5. Sign in to Claude

**The user** needs a Claude subscription with Claude Code. They run `claude` themselves in their private SSH terminal, as the service account and **inside the workspace** (`cd ~/.claude-lab/myagent/.claude`), sign in through the browser and agree to trust this folder. That answer is remembered, so the service will not stop on the same question later. They must not share passwords, authorization codes or login links with the agent. Exit Claude after login.

**Verify:** Ask the user to confirm the login succeeded; do not inspect credential files. **On failure:** Have them follow the CLI's login instructions or their provider's support, then retry privately.

## 6. Create the Telegram bot

**The user** creates a bot with [@BotFather](https://t.me/BotFather) (`/newbot`), opens it and presses Start, and gets their numeric ID from [@userinfobot](https://t.me/userinfobot). They tell you the ID and the bot username. The token must not go into the agent chat: the user saves it into a private file with one command in their own terminal, as the service account. Nothing is shown while they paste it:

```bash
bash -c 'umask 077; read -rsp "Bot token: " t; echo; printf %s "$t" > ~/.myagent-bot-token'
```

**Verify** without reading the file: `test -s ~/.myagent-bot-token && echo saved`. The ID is a positive whole number. **On failure:** repeat the step. If the token was shown to anyone, the user revokes it in BotFather and saves the new one.

## 7. Install

From the repository root. Replace `123456789` with the user's ID:

```bash
TELEGRAM_BOT_TOKEN="$(cat ~/.myagent-bot-token)" ./install.sh --non-interactive \
  --agent myagent --workspace ~/.claude-lab/myagent/.claude --owner-id 123456789
echo "exit code: $?"
```

On macOS add `--start`: the installer then registers and starts the service itself.

It asks nothing. The token goes into `channel.env` (mode 600) and is never printed. At the end it runs the doctor. Read the last lines:

| Exit code | `RESULT:` line | What to do |
|---|---|---|
| `0` | `installed; doctor: no FAIL` | Go on. WARN and INFO lines do not stop you |
| `3` | `installed; doctor: FAIL …` | Do what each `fix:` line says, then run the command after `Doctor:` until it exits with `0` |
| `1` | none | Not installed; the reason is printed. Fix it and run the same command again: existing `config.json` and `channel.env` are kept |

After `0` or `3` delete the token file: `rm ~/.myagent-bot-token`.

**Already on, do not configure it:**

| What | Where it is set | How the user turns it off |
|---|---|---|
| Terminal mirror | `config.json`, `tmux_mirror.enabled` | `/mirror off` until the next restart; `false` in the file for good |
| Live progress message | `config.json`, `live_progress.enabled` and `with_mirror` | `/live off`; `false` in the file |
| Pinned card with memory and tasks | on in the code | `hud.enabled: false` in `config.json` |
| Hooks that feed them | `<workspace>/.claude/settings.json` | – |
| Local password and port of the hooks | `channel.env`, chosen by the installer | – |

The plugin finds the terminal to mirror by itself: do not set `pane_target`.

## 8. Start and test

**Linux.** The installer printed the exact registration commands. If `sudo -n true` succeeds, run them yourself; otherwise the user runs them in their terminal:

```bash
sudo install -m 644 ~/.claude/channels/myagent/channel-myagent.service /etc/systemd/system/channel-myagent.service
sudo systemctl daemon-reload
sudo systemctl enable --now channel-myagent.service
```

**macOS:** already started by `--start`.

**The first screen.** Wait 20 seconds and ask what the session shows; this presses nothing:

```bash
bash scripts/confirm-startup-screen.sh --classify channel-myagent
```

| Answer | What to do |
|---|---|
| `ready` | Go on |
| `dev-channels` | Wait: the plugin confirms this one itself |
| `trust-folder`, `external-imports`, `bypass-permissions` | Claude Code's own safety question. The user already agreed in [Ask once](#ask-once), and it is asked once. Look at it: `tmux capture-pane -p -t channel-myagent`. Move the `❯` cursor to the "yes" answer with `tmux send-keys -t channel-myagent Down`, look again, and press `tmux send-keys -t channel-myagent Enter` only when the cursor stands on it. Never press Enter blindly: the first option is often "No, exit" |
| `login` | **The user** signs in: `tmux attach -t '=channel-myagent:'`, then `Ctrl-b`, `d` to leave |
| anything else | Look at the screen as above and read what it says |

**Check:**

```bash
bun skills/doctor-dashi-plugin/scripts/doctor.ts --state-dir ~/.claude/channels/myagent
```

Exit code `0` means no FAIL. If a line about the mirror, the live message or the hooks is not `OK`, run the same command with `--fix` and restart the service.

**The user** writes to the bot, for example "Hello! Which folder are you working in?". They should get an answer and, while the agent works, see the live message and the terminal mirror. That message is the only proof that the whole chain works: ask the user what they see.

**On failure:** `systemctl status channel-myagent.service --no-pager`, `journalctl -u channel-myagent.service -n 100 --no-pager`, then [Troubleshooting](docs/05-troubleshooting.md). Logs may contain private data: do not paste them into a chat unread.

## 9. Update and stop

Work from a separate terminal, never from the session that serves the bot: a mistake there silences the chat.

**Update,** when the user asks for it. From the repository root:

```bash
./update.sh --state-dir ~/.claude/channels/myagent
```

It refuses to run if the plugin folder has local changes, saves copies of the settings, downloads, tests, and returns to the previous version if the dependencies, the settings or the tests fail. Where the config says nothing about the mirror and the live message it switches them on; the user's own `false` stays. The exit codes are the same as in step 7. If the `RESULT:` line says a step failed, fix the reason and run it again before restarting. Then run the restart command it printed, run the doctor and ask the user to write to the bot. Installed from an archive? Then there is no Git history and `update.sh` cannot work: move to a Git clone.

**Stop:** `sudo systemctl stop channel-myagent.service` (Linux), `launchctl bootout gui/$(id -u)/com.dashi-plugin.channel-myagent` (macOS). After a reboot it starts again; on Linux `sudo systemctl disable channel-myagent.service` prevents that.
