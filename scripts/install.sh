#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

node_major="$(node -p 'Number(process.versions.node.split(".")[0])')"
node_minor="$(node -p 'Number(process.versions.node.split(".")[1])')"
if (( node_major < 22 || (node_major == 22 && node_minor < 13) )); then
  echo "EMMA requires Node.js >=22.13.0; found $(node --version)." >&2
  exit 1
fi
if ! command -v pnpm >/dev/null 2>&1; then
  echo "Install pnpm 11.25.0 with corepack, then rerun this script." >&2
  exit 1
fi
pnpm install --frozen-lockfile
mkdir -p "${EMMA_HOME:-$HOME/.emma}"/{data,auth,logs}
chmod 700 "${EMMA_HOME:-$HOME/.emma}" "${EMMA_HOME:-$HOME/.emma}/data" "${EMMA_HOME:-$HOME/.emma}/auth" "${EMMA_HOME:-$HOME/.emma}/logs"
cp -n .env.example "${EMMA_HOME:-$HOME/.emma}/.env.example" 2>/dev/null || true
printf 'Install ready. Start locally with: pnpm start\n'
