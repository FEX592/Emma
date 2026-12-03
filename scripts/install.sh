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

if command -v pnpm >/dev/null 2>&1; then
  if [[ -f pnpm-lock.yaml ]]; then
    pnpm install --frozen-lockfile
  else
    pnpm install
  fi
else
  npm install
fi
home="${EMMA_HOME:-$HOME/.emma}"
mkdir -p "$home/data" "$home/auth" "$home/logs"
chmod 700 "$home" "$home/data" "$home/auth" "$home/logs" 2>/dev/null || true
cp -n .env.example "$home/.env.example" 2>/dev/null || true
printf 'Install ready. Starting the local control plane at http://%s:%s\n' "${EMMA_HOST:-127.0.0.1}" "${EMMA_PORT:-3000}"
