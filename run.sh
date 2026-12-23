#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

# shellcheck source=scripts/lib/runtime-env.sh
source "$ROOT/scripts/lib/runtime-env.sh"

emma_prepare_runtime "$ROOT"

if [ ! -d "$ROOT/node_modules" ] || [ "${EMMA_FORCE_INSTALL:-0}" = "1" ]; then
  if emma_resolve_pnpm >/dev/null 2>&1; then
    bash "$ROOT/scripts/install.sh"
  elif command -v npm >/dev/null 2>&1; then
    echo "pnpm not found; installing dependencies with npm..."
    npm install --no-audit --no-fund
  else
    echo "Neither pnpm >= 11.25.0 nor npm is available. Install pnpm or npm and rerun ./run.sh." >&2
    exit 1
  fi
else
  # node_modules exists: check for dependency updates without auto-overwriting.
  echo "Checking for dependency updates..."
  if command -v node >/dev/null 2>&1; then
    node "$ROOT/scripts/check-updates.mjs" || true
  fi
fi

exec node "$ROOT/apps/server/index.mjs"
