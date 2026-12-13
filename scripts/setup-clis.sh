#!/usr/bin/env bash
# Install / ensure AI CLIs on PATH (~/.local/bin). Idempotent. No login.
set -euo pipefail

# Load login PATH (nvm, etc.) when present
if [[ -d "${HOME}/.nvm/versions/node" ]]; then
  LATEST_NODE=$(ls -1 "${HOME}/.nvm/versions/node" | tail -1)
  export PATH="${HOME}/.nvm/versions/node/${LATEST_NODE}/bin:${PATH}"
fi
export PATH="${HOME}/.local/bin:${PATH}"
mkdir -p "${HOME}/.local"

# pnpm global installs, isolated from your own `pnpm -g` setup: shims go to
# ~/.local/bin (already on PATH for the scripts and Makefile), packages to
# ~/.local/share/cli-gateway/pnpm-global.
PNPM_GLOBAL_DIR="${HOME}/.local/share/cli-gateway/pnpm-global"
PNPM_BIN_DIR="${HOME}/.local/bin"

ensure_pnpm() {
  if command -v pnpm >/dev/null 2>&1; then return 0; fi
  if command -v corepack >/dev/null 2>&1; then
    echo "  pnpm not found; enabling it via corepack"
    corepack enable pnpm 2>/dev/null || corepack enable --install-directory "${PNPM_BIN_DIR}" pnpm
    hash -r 2>/dev/null || true
  fi
  if ! command -v pnpm >/dev/null 2>&1; then
    echo "ERROR: pnpm not found. Install it (corepack enable pnpm, or https://pnpm.io/installation)" >&2
    exit 1
  fi
}

ensure_pnpm_pkg() {
  local pkg="$1"
  local bin="$2"
  if command -v "$bin" >/dev/null 2>&1; then
    echo "  $bin already on PATH: $(command -v "$bin") ($($bin --version 2>/dev/null | head -1 || true))"
    return 0
  fi
  echo "  installing $pkg ..."
  # pnpm 10 skips dependency build scripts unless allowed. These CLIs use a
  # postinstall step to link or download their native binary, so allow it for
  # the package being installed (and nothing else).
  pnpm add -g "$pkg" \
    --allow-build="$pkg" \
    --config.global-dir="${PNPM_GLOBAL_DIR}" \
    --config.global-bin-dir="${PNPM_BIN_DIR}"
  hash -r 2>/dev/null || true
  if command -v "$bin" >/dev/null 2>&1; then
    echo "  installed $bin -> $(command -v "$bin")"
  else
    echo "  WARN: $pkg installed but $bin not found on PATH" >&2
  fi
}

echo "==> Ensuring pnpm is available"
ensure_pnpm
mkdir -p "${PNPM_BIN_DIR}" "${PNPM_GLOBAL_DIR}"

echo "==> Claude Code (@anthropic-ai/claude-code)"
ensure_pnpm_pkg "@anthropic-ai/claude-code" "claude"

echo "==> Codex (@openai/codex)"
ensure_pnpm_pkg "@openai/codex" "codex"

echo "==> Grok (@xai-official/grok)"
ensure_pnpm_pkg "@xai-official/grok" "grok"

echo "==> OpenCode (opencode-ai)"
ensure_pnpm_pkg "opencode-ai" "opencode"

echo "==> Antigravity CLI (agy)"
if command -v agy >/dev/null 2>&1; then
  echo "  agy already on PATH: $(command -v agy)"
else
  echo "  installing via https://antigravity.google/cli/install.sh ..."
  # The server sometimes returns the script gzipped without Content-Encoding;
  # `gzip -dcf` decompresses that and passes plain text through unchanged.
  if curl -fsSL https://antigravity.google/cli/install.sh | gzip -dcf | bash; then
    export PATH="${HOME}/.local/bin:${PATH}"
    hash -r 2>/dev/null || true
  else
    echo "  WARN: antigravity install script failed (network/unavailable). Override executable in config.yaml if needed." >&2
  fi
  if command -v agy >/dev/null 2>&1; then
    echo "  installed agy -> $(command -v agy)"
  else
    echo "  WARN: agy still not on PATH after installer" >&2
  fi
fi

echo "==> CLI inventory"
for b in claude codex grok opencode agy; do
  if command -v "$b" >/dev/null 2>&1; then
    echo "  OK  $b -> $(command -v "$b")"
  else
    echo "  MISSING  $b"
  fi
done
