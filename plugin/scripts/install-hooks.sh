#!/usr/bin/env bash
# Install Claude Code hooks that route stdin to the dashi-channel plugin's
# webhook. Operator passes the per-agent settings.json explicitly — no
# auto-discovery of ~/.claude/settings.json.
#
# Usage:
#   scripts/install-hooks.sh \
#     --settings /path/to/agent/settings.json \
#     --chat-id 123456789 \
#     --webhook-url http://127.0.0.1:8089/hooks/agent \
#     [--agent-id dashi-channel] \
#     [--permission-gate] [--gate-helper /abs/permission-gate-hook.ts] \
#     [--policy-path /abs/permission-policy.yaml] \
#     [--permission-request] [--permission-request-helper /abs/permission-request-hook.ts] \
#     [--permission-request-timeout-ms 300000] [--no-permission-request] \
#     [--live-progress | --no-live-progress] \
#     [--live-sentences | --no-live-sentences]
#
# --permission-request registers the PermissionRequest hook: the dialogs
# Claude Code itself raises go to the owner's Telegram chat as an Allow/Deny
# card. It adds no confirmations of its own. Needs permission_gate.enabled=true
# in the plugin config. Once registered it survives a plain re-run;
# --no-permission-request removes it.
#
# --permission-gate also registers the interactive permission-gate PreToolUse
# hook (Allow/Deny via Telegram for a bypassPermissions session). The gate
# hook reads TELEGRAM_WEBHOOK_TOKEN from the agent runtime env — never written
# to settings.json.
#
# --live-progress registers the step feeders of the live "work progress"
# message (async, scoped PreToolUse/PostToolUse + PreCompact). Without the flag
# the plugin config decides (live_progress.enabled); --no-live-progress removes
# them. Only entries with the installer's own marker are touched.
# live_phrase.enabled in the plugin config registers the same step feeders with
# Read|Grep|Glob on top, and PreCompact (docs/live-phrase.md); it has no flag.
# --live-sentences is EXPERIMENTAL and off by default: it adds the
# MessageDisplay feeder (a sentence may arrive after the step it precedes).
# A re-run without it keeps an earlier opt-in; --no-live-sentences removes it.
#
# Hard rules:
#   * The bearer token (TELEGRAM_WEBHOOK_TOKEN) is NEVER written to
#     settings.json — operator exports it in the agent's runtime env.
#   * Idempotent: re-running the same command replaces the previous entry
#     rather than duplicating it (stable marker = "dashi-channel-hook").

set -euo pipefail

SETTINGS=""
CHAT_ID=""
WEBHOOK_URL=""
AGENT_ID=""
HELPER=""
PERMISSION_GATE=""
GATE_HELPER=""
POLICY_PATH=""
PERMISSION_REQUEST=""
PERMISSION_REQUEST_HELPER=""
PERMISSION_REQUEST_TIMEOUT_MS=""
PERMISSION_REQUEST_TIMEOUT_SET=""
NO_PERMISSION_REQUEST=""
LIVE_ARGS=()
# 1 while only the four basic arguments were given.
PLAIN=1

while [ $# -gt 0 ]; do
  case "$1" in --settings|--chat-id|--webhook-url|--agent-id) ;; *) PLAIN=0;; esac
  case "$1" in
    --settings)
      SETTINGS="$2"; shift 2;;
    --chat-id)
      CHAT_ID="$2"; shift 2;;
    --webhook-url)
      WEBHOOK_URL="$2"; shift 2;;
    --agent-id)
      AGENT_ID="$2"; shift 2;;
    --helper)
      HELPER="$2"; shift 2;;
    --permission-gate)
      # Also register the PreToolUse permission-gate hook (interactive
      # Allow/Deny via Telegram for a bypassPermissions session).
      PERMISSION_GATE="1"; shift 1;;
    --gate-helper)
      GATE_HELPER="$2"; shift 2;;
    --policy-path)
      POLICY_PATH="$2"; shift 2;;
    --permission-request)
      PERMISSION_REQUEST="1"; shift 1;;
    --permission-request-helper)
      PERMISSION_REQUEST_HELPER="$2"; shift 2;;
    --permission-request-timeout-ms)
      PERMISSION_REQUEST_TIMEOUT_MS="$2"; PERMISSION_REQUEST_TIMEOUT_SET="1"; shift 2;;
    --no-permission-request)
      NO_PERMISSION_REQUEST="1"; shift 1;;
    --live-progress|--no-live-progress|--live-sentences|--no-live-sentences)
      LIVE_ARGS+=("$1"); shift 1;;
    -h|--help)
      sed -n 's/^# \{0,1\}//p' "$0" | head -n 36
      exit 0;;
    *)
      echo "install-hooks.sh: unknown arg '$1'" >&2
      exit 2;;
  esac
done

if [ -z "$SETTINGS" ] || [ -z "$CHAT_ID" ] || [ -z "$WEBHOOK_URL" ]; then
  echo "install-hooks.sh: --settings, --chat-id, --webhook-url are required" >&2
  exit 2
fi

# Reject non-http(s) URLs — a typo'd `file:///etc/passwd` or `javascript:`
# would otherwise be written into settings.json and become a hook command
# (review L3). The post-hook.ts helper uses fetch() which refuses file://
# anyway, but stop the bad value at install time so settings.json never
# carries it.
if [[ ! "$WEBHOOK_URL" =~ ^https?:// ]]; then
  echo "install-hooks.sh: --webhook-url must start with http:// or https:// (got '$WEBHOOK_URL')" >&2
  exit 2
fi

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

# First update from 1.5.1: the old update.sh is still in memory and calls only
# this script. For an installed agent that has not been switched over yet, the
# whole step (config keys, local password, hooks) is done here once. The agent
# is recognised by its settings or by its name: `update.sh --settings` may give
# another file than install.json, and the hooks then go into that one.
# Our own scripts say `skip`; explicit feeder flags mean a manual run.
if [ "${DASHI_DISPLAY_DEFAULTS:-}" != skip ] && [ -n "${TELEGRAM_STATE_DIR:-}" ] && [ "$PLAIN" = 1 ] \
  && [ ! -e "$TELEGRAM_STATE_DIR/display-defaults.json" ] \
  && grep -qF -e "\"settings\": \"$SETTINGS\"" -e "\"settings\":\"$SETTINGS\"" -e "\"agent\": \"$AGENT_ID\"" -e "\"agent\":\"$AGENT_ID\"" "$TELEGRAM_STATE_DIR/install.json" 2>/dev/null; then
  case "$SETTINGS" in /*) ;; *) SETTINGS="$PWD/$SETTINGS";; esac
  exec bun "$SCRIPT_DIR/display-defaults.ts" --state-dir "$TELEGRAM_STATE_DIR" --settings "$SETTINGS" --hooks
fi
PATCH_TS="$SCRIPT_DIR/patch-claude-settings.ts"

if [ ! -f "$PATCH_TS" ]; then
  echo "install-hooks.sh: missing helper '$PATCH_TS'" >&2
  exit 3
fi

if [ -z "$HELPER" ]; then
  HELPER="$SCRIPT_DIR/post-hook.ts"
fi

# Build arg array so paths with spaces survive intact.
ARGS=(
  "$PATCH_TS"
  --settings "$SETTINGS"
  --chat-id "$CHAT_ID"
  --webhook-url "$WEBHOOK_URL"
  --helper "$HELPER"
)
if [ -n "$AGENT_ID" ]; then
  ARGS+=(--agent-id "$AGENT_ID")
fi
if [ -n "$PERMISSION_GATE" ] || [ -n "$GATE_HELPER" ]; then
  if [ -z "$GATE_HELPER" ]; then
    GATE_HELPER="$SCRIPT_DIR/permission-gate-hook.ts"
  fi
  if [ ! -f "$GATE_HELPER" ]; then
    echo "install-hooks.sh: gate helper '$GATE_HELPER' not found" >&2
    exit 3
  fi
  ARGS+=(--permission-gate-helper "$GATE_HELPER")
  if [ -n "$POLICY_PATH" ]; then
    ARGS+=(--policy-path "$POLICY_PATH")
  fi
fi

if [ -n "$PERMISSION_REQUEST_TIMEOUT_SET" ] && { [ -n "$NO_PERMISSION_REQUEST" ] \
  || [ -z "$PERMISSION_REQUEST$PERMISSION_REQUEST_HELPER" ]; }; then
  echo "install-hooks.sh: --permission-request-timeout-ms needs --permission-request" >&2
  exit 2
fi

if [ -n "$NO_PERMISSION_REQUEST" ]; then
  if [ -n "$PERMISSION_REQUEST" ] || [ -n "$PERMISSION_REQUEST_HELPER" ]; then
    echo "install-hooks.sh: --no-permission-request cannot be combined with --permission-request" >&2
    exit 2
  fi
  ARGS+=(--no-permission-request)
elif [ -n "$PERMISSION_REQUEST" ] || [ -n "$PERMISSION_REQUEST_HELPER" ]; then
  if [ -z "$PERMISSION_REQUEST_HELPER" ]; then
    PERMISSION_REQUEST_HELPER="$SCRIPT_DIR/permission-request-hook.ts"
  fi
  if [ ! -f "$PERMISSION_REQUEST_HELPER" ]; then
    echo "install-hooks.sh: permission-request helper '$PERMISSION_REQUEST_HELPER' not found" >&2
    exit 3
  fi
  ARGS+=(--permission-request-helper "$PERMISSION_REQUEST_HELPER")
  if [ -n "$PERMISSION_REQUEST_TIMEOUT_SET" ]; then
    ARGS+=(--permission-request-timeout-ms "$PERMISSION_REQUEST_TIMEOUT_MS")
  fi
fi

if [ "${#LIVE_ARGS[@]}" -gt 0 ]; then
  ARGS+=("${LIVE_ARGS[@]}")
fi

# Ensure the parent dir exists so `bun` can write the file atomically.
mkdir -p "$(dirname "$SETTINGS")"

bun "${ARGS[@]}"

echo "install-hooks.sh: patched $SETTINGS" >&2
