#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js >=22.13.0 is required. Install Node 22 using the README platform instructions, then rerun this command." >&2
  exit 1
fi
node_major="$(node -p 'Number(process.versions.node.split(".")[0])')"
node_minor="$(node -p 'Number(process.versions.node.split(".")[1])')"
if (( node_major < 22 || (node_major == 22 && node_minor < 13) )); then
  echo "EMMA requires Node.js >=22.13.0; found $(node --version)." >&2
  exit 1
fi

required_pnpm="11.25.0"
pnpm_version=""
if command -v pnpm >/dev/null 2>&1; then
  pnpm_version="$(pnpm --version 2>/dev/null || true)"
fi

# Corepack may expose a pnpm shim even when its signature metadata is stale.
# Validate the shim, then use npm's direct package install if it is broken.
if [[ "$pnpm_version" != "$required_pnpm" ]] && command -v npm >/dev/null 2>&1; then
  echo "Installing pinned pnpm ${required_pnpm} directly with npm (bypassing Corepack)." >&2
  npm install --global --force "pnpm@${required_pnpm}"
  hash -r
  pnpm_version="$(pnpm --version 2>/dev/null || true)"
fi

if [[ "$pnpm_version" != "$required_pnpm" ]]; then
  echo "EMMA requires pnpm ${required_pnpm}; found ${pnpm_version:-unavailable}. Install it directly with: npm install --global --force pnpm@${required_pnpm}" >&2
  exit 1
fi

pnpm install --frozen-lockfile
home="${EMMA_HOME:-$HOME/.emma}"
mkdir -p "$home/data" "$home/auth" "$home/logs"
chmod 700 "$home" "$home/data" "$home/auth" "$home/logs"
cp -n .env.example "$home/.env.example" 2>/dev/null || true
printf 'Install ready. Starting the local control plane at http://127.0.0.1:%s\n' "${EMMA_PORT:-3000}"
