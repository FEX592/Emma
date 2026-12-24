#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

# shellcheck source=lib/runtime-env.sh
source "$ROOT/scripts/lib/runtime-env.sh"

emma_prepare_runtime "$ROOT"
emma_require_node
if emma_resolve_pnpm >/dev/null 2>&1; then
  pnpm install
elif command -v npm >/dev/null 2>&1; then
  echo "pnpm not found; installing dependencies with npm..."
  npm install --no-audit --no-fund
else
  emma_require_pnpm
fi
if [ "${EMMA_SKIP_LATEST_INSTALL:-0}" != "1" ] && command -v node >/dev/null 2>&1 && [ -f "$ROOT/scripts/check-updates.mjs" ]; then
  node "$ROOT/scripts/check-updates.mjs" --install-latest || true
fi
home="${EMMA_HOME:-$HOME/.emma}"
mkdir -p "$home/data" "$home/auth" "$home/logs"
chmod 700 "$home" "$home/data" "$home/auth" "$home/logs" 2>/dev/null || true
if [ -f .env.example ] && [ ! -f "$home/.env.example" ]; then
  cp .env.example "$home/.env.example" 2>/dev/null || true
fi
printf 'Install ready. Starting the local control plane at http://%s:%s\n' "${EMMA_HOST:-127.0.0.1}" "${EMMA_PORT:-3000}"
