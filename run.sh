#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

# Pick up user-local pnpm installs when the shell hasn't sourced ~/.bashrc yet.
if ! command -v pnpm >/dev/null 2>&1; then
  for dir in "${PNPM_HOME:-}" "$HOME/.local/share/pnpm" "$HOME/.local/bin"; do
    if [ -n "$dir" ] && [ -x "$dir/pnpm" ]; then
      export PATH="$dir:$PATH"
      break
    fi
  done
fi

if ! ./scripts/install.sh; then
  # Only attempt pnpm build approval retry when node and pnpm are actually available.
  if ! command -v node >/dev/null 2>&1 || ! command -v pnpm >/dev/null 2>&1; then
    exit 1
  fi
  # pnpm 11+ can return ERR_PNPM_IGNORED_BUILDS on the first install. Approve
  # pending dependency scripts, then retry setup before launching the agent.
  pnpm approve-builds --all
  ./scripts/install.sh
else
  # Also catch builds that were deferred without making the initial install fail.
  pnpm approve-builds --all
  pnpm install
fi
exec node apps/server/index.mjs
