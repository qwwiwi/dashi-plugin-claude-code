#!/usr/bin/env bash
# Install GigaAM for a single channel agent.
set -euo pipefail

if [[ ${1:-} == --help || ${1:-} == -h ]]; then
  echo 'Usage: ./install-gigaam.sh [install|status|remove] --agent NAME [--state-dir PATH] [--config FILE] [--cloud-fallback auto|none] [--yes]'
  echo 'Install is the default. --yes consents to enabling GigaAM or to removing it.'
  exit 0
fi
if ! GIGAAM_SETUP_NODE="$(command -v node)" || ! "$GIGAAM_SETUP_NODE" -e 'process.exit(Number(process.versions.node.split(".")[0]) < 22 ? 1 : 0)'; then
  echo 'Install Node.js 22 or newer, open a new terminal, and run this command again.' >&2
  exit 1
fi
export GIGAAM_SETUP_NODE
repo="$(cd "$(dirname "$0")" && pwd)"
exec "$GIGAAM_SETUP_NODE" "$repo/plugin/gigaam/setup.mjs" "$@"
