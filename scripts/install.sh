#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

# shellcheck source=lib/runtime-env.sh
source "$ROOT/scripts/lib/runtime-env.sh"

emma_prepare_runtime "$ROOT"
emma_require_node
emma_require_pnpm

pnpm install
home="${EMMA_HOME:-$HOME/.emma}"
mkdir -p "$home/data" "$home/auth" "$home/logs"
chmod 700 "$home" "$home/data" "$home/auth" "$home/logs" 2>/dev/null || true
if [ -f .env.example ] && [ ! -f "$home/.env.example" ]; then
  cp .env.example "$home/.env.example" 2>/dev/null || true
fi
printf 'Install ready. Starting the local control plane at http://%s:%s\n' "${EMMA_HOST:-127.0.0.1}" "${EMMA_PORT:-3000}"
