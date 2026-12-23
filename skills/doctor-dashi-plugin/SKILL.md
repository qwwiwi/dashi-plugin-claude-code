---
name: doctor-dashi-plugin
description: Use when diagnosing a Dashi Channel Telegram installation, plugin versions, updates, gateway migration, a silent bot, missing terminal mirror or pinned tasks, broken hooks, identity drift, or Telegram 409 conflicts on Linux or macOS.
---

# Doctor: diagnose the channel installation

## Version — read this block first

The first doctor check reports **INSTALLED**, `plugin/package.json`, **LATEST**,
source, check time, and `up to date | outdated | unknown`.

- Point `--plugin-dir` at the **actual installed root's `plugin/`**, not an
  unrelated diagnostic checkout. The two installed manifests must agree.
  Without an explicit or discovered installation, INSTALLED is UNKNOWN.
- LATEST is UNKNOWN unless `--check-latest` is supplied and succeeds. That
  optional read fetches the public upstream **main-branch manifest**, not the
  latest published release. It never uploads local data.
- On UNKNOWN, check the linked upstream manifest manually and report what
  remains unverified. Never infer LATEST from installed files or a README badge.
- A newer local version or mismatched manifests gives `unknown`, not a downgrade
  instruction. Follow [Update](#update) after reviewing the actual installation.
- Installed files do not prove what the running session loaded. Record RUNNING
  as UNKNOWN unless existing runtime evidence identifies it; do not start
  another server to obtain its version.

Explain the result in plain language: what is installed, what is newer or
unknown, and the next operator action. Exit `0` means no FAIL; WARN and missing
coverage can remain. It does not prove that Telegram delivery works.

## When to run the doctor

Run it after **any** channel restart or relaunch, and after closing a duplicate
session. A restarted session can look alive (tmux pane, webhook port, replies)
while inbound is silently lost: two `claude` processes on one tmux socket, a
session relaunched without `--dangerously-load-development-channels`, or a
plugin that never started because `bun` was not on PATH. The `channel-*` checks
(see [failure modes 11–13](references/02-failure-modes.md)) catch these. Never
use `/restart` inside a channel session; relaunch only with the launcher's exact
command ([lesson 13](references/03-lessons-learned.md#13-never-restart-inside-a-channel-session-relaunch-only-with-the-launcher-command)).

## Run from any directory

Locate **this SKILL.md** first. Set `doctor_skill_dir` to its absolute parent
folder. The doctor lives at `scripts/doctor.ts` relative to that folder. The
skill may belong to a diagnostic checkout different from the installed copy.
Do not assume a marketplace cache location or move a managed installation to
satisfy a workspace warning.

### An installation made by install.sh (start here)

```bash
doctor_skill_dir="/absolute/path/to/skills/doctor-dashi-plugin"
bun "$doctor_skill_dir/scripts/doctor.ts" --state-dir "$HOME/.claude/channels/<agent>"
```

`--state-dir` reads every other input from `install.json`. Without any option the
doctor uses the only installation of this checkout; with several it lists the
commands to choose from. `install.sh` and `update.sh` run the doctor themselves:
their last line is `RESULT: …` and exit code `3` means the doctor found a FAIL or
the line names a step that failed.

- `--fix` switches on the terminal mirror and the live progress message where
  `config.json` does not mention them, registers the channel hooks and creates
  the local webhook token. It needs an `install.json`. An explicit `false` is
  kept, config and hook settings are backed up, nothing is restarted: the
  `Automatic fix` line names the changed files and the restart command.
- `--not-started` is for the moment between installation and first start: an
  absent session is INFO instead of FAIL.

The sections below are for installations without `install.json`.

### Linux — systemd

```bash
doctor_skill_dir="/absolute/path/to/skills/doctor-dashi-plugin"
bun "$doctor_skill_dir/scripts/doctor.ts" \
  --plugin-dir "/absolute/installed-root/plugin" \
  --user "<numeric-owner-user-id>"
```

The doctor scans physical `/etc/systemd/system/channel-*.service` files and
matches WorkingDirectory/workspace to infer env and tmux session. `--fleet-dir`
changes that directory. Effective drop-ins, user units and wrappers are not
fully resolved: inspect the actual service and use explicit inputs below for
such layouts. Run as the channel service user so its home/default state path
is inspected. `--fleet` adds cross-agent checks; it is not launchd discovery.

### macOS — launchd (also unusual Linux layouts)

On macOS the doctor scans `~/Library/LaunchAgents/*.plist` using the system
`plutil` and requires one exact `WorkingDirectory` match to `--plugin-dir`.
It reads that agent's wrapper without executing it. Only a single literal
absolute `ENV_FILE` source and literal tmux session are inferred; expansions,
conditional/repeated assignments, shell `-c` launches and multiple matches
produce **incomplete coverage**. Env values and wrapper contents are never
printed. Literal `CLAUDE_CMD` launch mode and a literal tmux socket can also be
recognized. The example wrapper uses variable expansion, so supply explicit
inputs unless you have replaced those fields with literals. Discovery describes
files on disk, not proof of the loaded launchd job. Verify the actual plist,
wrapper, launch arguments and live process CWD separately.

Explicit `--env` and `--session` always win; `--no-autodetect` disables discovery.
For unusual layouts, use the same `doctor_skill_dir` assignment above:

```bash
bun "$doctor_skill_dir/scripts/doctor.ts" \
  --plugin-dir "/absolute/installed-root/plugin" \
  --settings "/absolute/session/.claude/settings.json" \
  --env "/absolute/channel.env" \
  --user "<numeric-owner-user-id>" \
  --session "<actual-tmux-session>" \
  --no-autodetect
```

Include only known deployment files. Optional `--mcp` and `--settings-local`
select the actual session's MCP files. Defaults are the copies inside
`plugin/`; settings default to `plugin/.claude/settings.json` when present,
otherwise `~/.claude/settings.json`. This is file selection, not a merge of all
Claude settings layers: pass the effective settings and inspect other layers
if hooks or permission mode are configured there.

For a DM, `--user` also checks chat membership with the same ID. For a group,
provide its explicit `--chat`. Custom tmux sockets may require separate
read-only inspection: no dedicated socket flag exists. The script tries the
default socket, the detected systemd/launchd socket, then the session-name socket.
On macOS it retries `/usr/sbin/lsof` if `lsof` is missing from PATH, for both
runtime CWD and listener probes.

Add `--check-latest` for the optional upstream version lookup, `--json` for
structured version/check output, or `--help` for all flags. `--queue-json` reads
an already saved response; never create another getUpdates consumer on a live
bot. Exit codes: `0` no FAIL, `1` FAIL present, `2` usage error.
INFO marks an explicit choice (a display switched off) or an expected state; it is never a problem.

## Effective config and coverage

The doctor follows `plugin/src/config.ts` for fields used by its checks:
`TELEGRAM_CONFIG_FILE` wins; otherwise use `TELEGRAM_STATE_DIR/config.json`,
otherwise `~/.claude/channels/dashi-telegram-canary/config.json`. File values
merge over runtime defaults; applicable env overrides win. The report names
the selected path/source and override **keys**, never their credential values.
An absent config file uses defaults, as runtime does, but owner access has no default.
The `owner-id-configured` check fails when the effective `allowed_user_ids` is absent
or empty; its fix names the exact config.json and env file, with the same text `update.sh`
prints when it refuses an update for this reason. For an install.sh installation
(`install.json` beside the `--env` file) the check runs the same probe as `update.sh`
(`plugin/scripts/config-probe.ts`: the real `loadConfig` under the launcher env, with
`<state>/.env`, the launch workspace as cwd and the wrapper's pinned `<state>/config.json`),
and the config source names that pinned file. When that probe cannot run (recorded workspace
removed, doctor started by an account that does not own the installation, plugin dependencies
missing) the check is WARN «owner ID unverified», never a static PASS: `update.sh` refuses in
the same state. Set it in the selected config.json or use `TELEGRAM_ALLOWED_USER_IDS`
(CSV positive user IDs) before restarting. Missing chat and permission-relay lists
inherit those explicitly configured owner IDs; explicit lists are preserved. An unreadable/invalid
file, unknown env source or duplicate env assignments produces incomplete
coverage, not PASS. Shell/systemd and the server .env loader resolve duplicates
differently; verify the actual effective environment before trusting a value.
For a known shell-loaded service env (including files rendered by `install.sh`),
pass `--env-loader shell`. This permits literal single-quoted paths with spaces
and other literal characters without executing the file. Only literal assignments
are accepted; expansions, command substitution and duplicate assignments still
produce incomplete coverage. Leave the default `--env-loader unknown` when the
loader is not established; quoted assignments then remain unverified.

This standalone diagnostic projects only fields it checks; it does not run
full runtime schema validation or inspect the live process environment. Pass
`--env` for the service's actual env file; compare wrapper/service overrides
separately without printing credentials. Do not source an unknown env file as
shell code. Relative config/state paths use the inspected runtime directory (`--plugin-dir`
or the matched unit WorkingDirectory); default state paths use the diagnostic
user's home.

## Mirror

`install.sh` switches on both displays, for the owner's private chat only: the
terminal mirror (`tmux_mirror.enabled`) and the live progress message
(`live_progress.enabled`, with `with_mirror: true` so that they run together).
The defaults in the code stay off. The section «Mirror and live progress» checks:

| Check | Question |
|---|---|
| `mirror-hooks` | Are the lifecycle, task and reminder hooks registered? |
| `mirror-terminal` | Is the mirror on, does it go to the owner's private chat, does `policy.yaml` allow it? |
| `mirror-pane` | Is there a terminal to read? Without `pane_target` the plugin reads its own pane; WARN when the session has several |
| `live-progress` | Is the live message on, for the owner, allowed by `policy.yaml`? |
| `live-progress-hooks` | Do `PreToolUse`, `PostToolUse`, `PreCompact` report to this chat and port? |
| `live-progress-webhook` | Is the local address on and its password (`TELEGRAM_WEBHOOK_TOKEN`) set? |

Who the owner is and what `policy.yaml` allows is answered by the plugin's own
code, not by a second reading. The owner is `owner_chat_ids`, or the only person in
`allowed_user_ids`. Several people and no `owner_chat_ids`: nothing is sent, WARN
with the line to add; `--fix` does not guess. Ask the person whose terminal it is
for the ID, never pick one from the list.

`--fix` never edits `policy.yaml`: it decides who sees what, so the `fix` line names
the file and the exact line, and you add it by hand.

Before going back to a version older than 1.6.0 run
`bun plugin/scripts/display-defaults.ts --state-dir <state> --undo`: it takes out
only what the installer or the update switched on.

A key that is absent from `config.json` is WARN with the `--fix` command. An
explicit `false`, `/live off` or `TELEGRAM_LIVE_PROGRESS=0` is INFO: the owner
decided so, do not turn it back on. With multichat both flags (`tmux_mirror: true`,
`live_progress: true`) must stand in the policy of the owner's chat; never set
them for a group: the terminal shows files and command output.

In the chat: `/mirror on|off|status`, `/live on|off`. `/live off` survives a
restart, `/mirror off` does not. Neither command works when the config switches
the display off: set the key and restart outside this channel.

Required hooks: `SessionStart`, `UserPromptSubmit`, `SessionEnd`, `Stop`, and
`PostToolUse` with matcher `TaskCreate|TaskUpdate|TodoWrite` (marker
`dashi-channel-hook`); `dashi-channel-reminder-hook` with `channel-reminder.ts` on
`UserPromptSubmit`; `dashi-live-progress-hook` for the live message. A registered
command does not prove its helper runs, and a green report does not prove that
Telegram shows anything: ask the owner to send a real request and say what they see.

## Autonomous profile and optional confirmations

The supported default launch is `--permission-mode bypassPermissions` with no
permission-gate hook. The `permission-gate` check is **OK** with detail
`autonomous profile: confirmations off by design`; do not install a gate to
"fix" this profile. This applies to CLI launch flags and a settings-only
`permissions.defaultMode=bypassPermissions`, including fleet checks. An unused
permission endpoint is not required for this profile.

For an explicitly configured gate, `permission_gate.enabled=true` without its
hook is FAIL (the configured gate never fires); a registered gate with the
server-side flag disabled is FAIL (requests fail closed). Unreadable settings
or config mean unverified coverage, not evidence of either mismatch. Secret
leak checks and the separate optional relay checks still apply.

## What to do for FAIL / WARN

Read the first causal failure, give the student one concrete next step, and
re-run after the operator applies it. Preserve original check IDs/statuses.
Every warning/failure class has an action below; SKIP means unverified or
unused, not healthy.

| Check / class | What to do |
|---|---|
| `installation`, `fix` | Several agents: pick one with `--state-dir`. A failed fix prints its reason above the report; remove that cause and repeat. |
| `plugin-version` | Confirm the installed root and both versions; check upstream if UNKNOWN; follow Update if outdated. |
| `claude-version`, `bun-version`, `tmux` | Ask the operator to install/upgrade the missing tool. The script floors are Claude 2.1.0 and Bun 1.3.9; README asks Claude 2.1.80+. Passing the lower floor does not settle that support-policy difference. |
| `workspace-placement`, `dev-vs-runtime` | Confirm which copy and session CWD actually run and which CLAUDE.md is loaded. For a clone, use the workspace layout in installation docs; for a managed install, inspect metadata instead of moving its cache. |
| `autodetect`, `env-unknown`, `settings-source`, `settings-readable`, `config-source` | Supply the actual service env/settings paths; fix readability or JSON syntax. Recheck defaults and service overrides as the service user. Report missing coverage explicitly. |
| `hook-*`, `channel-reminder-hook`, `fallback-reply-hook`, `mirror-hooks` | Ask the operator to install current hooks for this session's settings, chat and webhook URL using `plugin/scripts/install-hooks.sh`. Check helper paths; use the script's fix and README for required arguments. |
| `settings-no-token`, `permission-gate-token` | Have the operator remove credentials from settings and keep them in private runtime env. Never repeat their values in output. |
| `shared-settings-clean`, `fleet-shared-settings` | Have the operator scope channel hooks to the intended agent's session so other agents do not inherit them. |
| `permission-gate`, `permission-gate-config-match` | Autonomous bypass without a gate is OK by design. For a real config/hook mismatch, have the operator align the optional gate: remove its hook and disable it for autonomy, or register the hook and enable `permission_gate.enabled` for requested confirmations. Unreadable settings/config require explicit verification. |
| `permission-gate-mode`, `unit-permission-mode` | Verify actual launch mode and settings together; the headless gate expects bypass mode. Ask the operator to reconcile them outside this session. |
| `permission-gate-ask-hook`, `permission-gate-ask-config-match` | Have the operator register the AskUserQuestion relay and align `ask_user_question.enabled` with it so questions reach Telegram. |
| `gate-policy-path`, `permission-policy*` | Have the operator check the policy path, syntax and default tier. Review risky `confirm_overrides` deliberately: ordinary sudo/rm rules can be lifted; catastrophic forms retain separate hard denies. |
| `webhook-bind`, `permission-endpoint` | Ask the operator to restore the loopback listener and verify GET `/health`; never POST a permission request as a probe. |
| `env-file-mode` | Have the operator restrict env-file permissions to the service account (normally mode 600). |
| `owner-id-configured` | Set `allowed_user_ids` in the selected config.json or `TELEGRAM_ALLOWED_USER_IDS` to the actual owner ID. Default-only installations must configure it before their next restart. |
| `allowlist-*` | Have the operator allow the intended user AND chat in effective config/env. For DM both IDs are equal; re-run with `--user`. Group policy needs separate inspection. |
| `mirror-terminal`, `mirror-pane`, `live-progress`, `live-progress-hooks`, `live-progress-webhook` | Run the exact `fix` line, usually the same command with `--fix`, then restart. A blocked `policy.yaml` flag, a wrong destination or a wrong `pane_target` is edited by hand as the line says. INFO: leave it, somebody chose it. |
| `progress-surfaces` | Keep the mirror and the live message; switch off `status` or `progress`, which would duplicate them. |
| `multichat-dm-mirror`, `multichat-dirs`, `spawn-chat-shell-tmux-pane` | Have the operator reconcile actual policy/chat folders, keep terminal output private, and use the current spawn helper with TMUX_PANE forwarding. |
| `comms-consistency` | Have the operator fix MCP JSON and enable the same intended servers in actual session settings; Gbrain is optional for students. |
| `fleet-env-readable`, `fleet-env-keys`, `fleet-webhook-enabled`, `fleet-hook-ports`, `fleet-gate` | Resolve each named agent's env/config/hooks independently; confirm its own enabled webhook and any opt-in gate wiring, not another agent's files. |
| `fleet-ports-unique`, `fleet-tokens-unique`, `fleet-sockets`, `fleet-size`, `fleet-state-dirs-unique`, `fleet-workspaces-unique` | Have the operator verify discovery and give each agent its own port, bot token, tmux socket, state directory and workspace. Do not print token values. |
| `telegram-queue` | With existing 409 evidence, identify the competing consumer and let the operator coordinate stop/start. Do not issue getUpdates yourself. An empty saved queue does not prove delivery. |
| `channel-single-claude` | Exactly one `claude` must run on the channel tmux socket. More than one is a duplicate session: have the operator close the extra one from outside the channel (the FAIL lists pids and start times), then re-run. Zero means the session is dead. |
| `channel-dev-channels` | FAIL means inbound is disabled: the session runs without `--dangerously-load-development-channels server:<name>` (typically after `/restart`). Relaunch with the launcher's exact command, never `/restart`. |
| `channel-plugin-process`, `channel-webhook-owner` | The `bun … server.ts` child of claude must exist and own the webhook port. If not, the plugin is dead or a foreign process holds the port: read `channel-mcp-log`, then relaunch with the launcher command. |
| `channel-mcp-log` | "Executable not found in $PATH" means the launching window lacked `~/.bun/bin`. Relaunch from a window whose PATH includes it. SKIP when the server name is unknown, or no log of this project is newer than the running claude (another project's or an older session's log is not evidence). A missing `tmux`, `ps` or `lsof` is SKIP too, never FAIL. |
| `live-session`, `auth`, `welcome-hang` | Have the operator inspect the real tmux pane, authenticate or clear first-run prompts; repair launch errors from an external terminal. A visible marker or reaction alone does not prove replies. |

## Update

For clone installations, run the repository's [update.sh](../../update.sh) from
the actual installation root in an external terminal:

```bash
./update.sh
```

The updater records the current commit, refuses local changes, backs up config
and settings, pulls with `--ff-only`, installs dependencies, runs plugin tests,
switches on the mirror and the live message where the config does not mention them,
re-registers standard hooks, and ends with doctor `--check-latest`. A test failure
returns the checkout to the recorded commit and exits non-zero. Preserve any
local work before retrying and inspect [CHANGELOG](../../CHANGELOG.md), especially
the explicit owner-ID migration, before the next channel restart.

By default it prints the exact service restart command. `./update.sh --restart`
requests restart only outside the channel's own tmux session; never restart your
own communication channel mid-session. After an external restart verify a real
DM reply, mirror and pinned tasks. Updated files are not proof of what a running
session loaded. Manual procedures remain in [Linux Update](../../docs/03-installation-linux.md#update-плагина)
and [macOS Update](../../docs/03-installation-macos.md#update-плагина).

For marketplace installs, [RELEASING](../../docs/RELEASING.md) explains
`/plugin update` and the manifest version requirement: source commits alone
do not trigger an update. The repository does not provide a complete student
marketplace runbook; use its supported management mechanism, not clone commands
inside an assumed cache. Use `update.sh` only for a clone installation, not a managed cache.

## Boundaries and further references

Read-only without `--fix`: no config edits, updates, restarts, hook execution, Telegram sends,
permission POSTs, competing pollers or credential output. Do not conclude
"healthy" without observed end-to-end delivery. Rich Messages diagnostics,
secret-path exceptions, Guest Mode, removed private ElevenLabs broker tooling,
and dynamic launchd wrappers are outside this script's coverage.

For migration use [migration guide](../../docs/04-migration-from-gateway.md);
for symptoms use [troubleshooting](../../docs/05-troubleshooting.md). The
[macOS installation guide](../../docs/03-installation-macos.md) is authoritative
for the current wrapper/plist (`KeepAlive.SuccessfulExit=false`); the older
[skill migration reference](references/01-migration-steps.md) contains historical
launchd guidance. [Failure modes](references/02-failure-modes.md) and
[lessons](references/03-lessons-learned.md) are historical context, not a promise
that every learning or optional external integration is checked automatically.

Doctor implementation/tests: `scripts/doctor.ts`, `scripts/doctor.test.ts`,
`scripts/doctor-displays.test.ts` relative to this skill. Run
`bun test "$doctor_skill_dir/scripts"`.
