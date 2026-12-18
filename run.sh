#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

# shellcheck source=scripts/lib/runtime-env.sh
source "$ROOT/scripts/lib/runtime-env.sh"

emma_prepare_runtime "$ROOT"

if ! bash "$ROOT/scripts/install.sh"; then
  # Only attempt pnpm build approval retry when compatible node and pnpm are available.
  if ! emma_resolve_node || ! emma_resolve_pnpm; then
    exit 1
  fi
  # pnpm 11+ can return ERR_PNPM_IGNORED_BUILDS on the first install. Approve
  # pending dependency scripts when supported, then retry setup before launch.
  if pnpm approve-builds --help >/dev/null 2>&1; then
    pnpm approve-builds --all || true
  fi
  bash "$ROOT/scripts/install.sh"
else
  # Also catch builds that were deferred without making the initial install fail.
  if pnpm approve-builds --help >/dev/null 2>&1; then
    pnpm approve-builds --all || true
    pnpm install
  fi
fi

exec node "$ROOT/apps/server/index.mjs"
