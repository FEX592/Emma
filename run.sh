#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

if ! ./scripts/install.sh; then
  # pnpm 11 can return ERR_PNPM_IGNORED_BUILDS on the first install. Approve
  # pending dependency scripts, then retry setup before launching the agent.
  pnpm approve-builds --all
  ./scripts/install.sh
else
  # Also catch builds that were deferred without making the initial install fail.
  pnpm approve-builds --all
  pnpm install
fi
exec node apps/server/index.mjs
