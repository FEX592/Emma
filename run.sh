#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

# shellcheck source=scripts/lib/runtime-env.sh
source "$ROOT/scripts/lib/runtime-env.sh"

emma_prepare_runtime "$ROOT"

MISSING_DEPS=0
if [ -d "$ROOT/node_modules" ] && command -v node >/dev/null 2>&1; then
  if ! node -e "const fs=require('fs'),p=require('path');const pkg=JSON.parse(fs.readFileSync('package.json','utf8'));for(const d of Object.keys(pkg.dependencies||{})){if(!fs.existsSync(p.join('node_modules',d,'package.json'))){console.log('Missing dependency: '+d);process.exit(1);}}"; then
    MISSING_DEPS=1
  fi
fi

if [ ! -d "$ROOT/node_modules" ] || [ "$MISSING_DEPS" = "1" ] || [ "${EMMA_FORCE_INSTALL:-0}" = "1" ]; then
  if emma_resolve_pnpm >/dev/null 2>&1; then
    bash "$ROOT/scripts/install.sh"
  elif command -v npm >/dev/null 2>&1; then
    echo "pnpm not found; installing dependencies with npm..."
    npm install --no-audit --no-fund
    if [ "${EMMA_SKIP_LATEST_INSTALL:-0}" != "1" ] && command -v node >/dev/null 2>&1 && [ -f "$ROOT/scripts/check-updates.mjs" ]; then
      node "$ROOT/scripts/check-updates.mjs" --install-latest || true
    fi
  else
    echo "Neither pnpm >= 11.25.0 nor npm is available. Install pnpm or npm and rerun ./run.sh." >&2
    exit 1
  fi
else
  # node_modules exists and has all dependencies: check for updates without auto-overwriting.
  echo "Checking for dependency updates..."
  if command -v node >/dev/null 2>&1; then
    node "$ROOT/scripts/check-updates.mjs" || true
  fi
fi

exec node "$ROOT/apps/server/index.mjs"
