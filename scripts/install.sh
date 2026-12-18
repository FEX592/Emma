#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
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

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js >=22.13.0 is required." >&2
  exit 1
fi

if ! command -v pnpm >/dev/null 2>&1; then
  echo "pnpm >= 11.25.0 is required. Install pnpm (curl -fsSL https://get.pnpm.io/install.sh | sh -), then restart your shell or run: source ~/.bashrc" >&2
  exit 1
fi

pnpm install
home="${EMMA_HOME:-$HOME/.emma}"
mkdir -p "$home/data" "$home/auth" "$home/logs"
chmod 700 "$home" "$home/data" "$home/auth" "$home/logs" 2>/dev/null || true
cp -n .env.example "$home/.env.example" 2>/dev/null || true
printf 'Install ready. Starting the local control plane at http://%s:%s\n' "${EMMA_HOST:-127.0.0.1}" "${EMMA_PORT:-3000}"

