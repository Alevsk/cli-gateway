#!/usr/bin/env bash
# Put Node (nvm install) and ~/.local on PATH, then exec the remaining args.
# Avoids `source nvm.sh` which conflicts when ~/.npmrc has a prefix setting.
set -euo pipefail
if [[ -d "${HOME}/.nvm/versions/node" ]]; then
  LATEST_NODE=$(ls -1 "${HOME}/.nvm/versions/node" | sort -V | tail -1)
  export PATH="${HOME}/.nvm/versions/node/${LATEST_NODE}/bin:${PATH}"
fi
export PATH="${HOME}/.local/bin:${PATH}"
cd "$(cd "$(dirname "$0")/.." && pwd)"
# No global pnpm? Run the version pinned in package.json ("packageManager")
# through corepack, which ships with Node 20/22.
if [[ "${1:-}" == "pnpm" ]] && ! command -v pnpm >/dev/null 2>&1; then
  if command -v corepack >/dev/null 2>&1; then
    shift
    exec corepack pnpm "$@"
  fi
  echo "pnpm not found: run 'corepack enable pnpm' or see https://pnpm.io/installation" >&2
  exit 127
fi
exec "$@"
