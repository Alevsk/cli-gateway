#!/usr/bin/env bash
# Probe LiteLLM endpoint health. Unauthenticated CLI failures are OK.
set -euo pipefail

if [[ -d "${HOME}/.nvm/versions/node" ]]; then
  LATEST_NODE=$(ls -1 "${HOME}/.nvm/versions/node" | sort -V | tail -1)
  export PATH="${HOME}/.nvm/versions/node/${LATEST_NODE}/bin:${PATH}"
fi
export PATH="${HOME}/.local/bin:${PATH}"
BASE="${LITELLM_URL:-http://127.0.0.1:${LITELLM_PORT:-4000}}"
KEY="${LITELLM_MASTER_KEY:-sk-local}"
GW="${GATEWAY_URL:-http://127.0.0.1:${GATEWAY_PORT:-8080}}"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

echo "==> Gateway /health"
curl -sS -w "\nHTTP %{http_code}\n" "$GW/health" || true
echo
echo "==> Gateway /v1/models"
curl -sS -w "\nHTTP %{http_code}\n" "$GW/v1/models" || true
echo

echo "==> LiteLLM /v1/models"
MODELS_HTTP=$(curl -sS -o "$TMP_DIR/models.json" -w "%{http_code}" \
  "$BASE/v1/models" -H "Authorization: Bearer $KEY" || echo "000")
echo "HTTP $MODELS_HTTP"
head -c 2000 "$TMP_DIR/models.json" 2>/dev/null; echo
if [[ "$MODELS_HTTP" != "200" ]]; then
  echo "FAIL: LiteLLM /v1/models expected 200, got $MODELS_HTTP" >&2
  exit 1
fi
if ! grep -q 'claude-sub' "$TMP_DIR/models.json"; then
  echo "FAIL: expected claude-sub in models list" >&2
  exit 1
fi
echo "PASS: LiteLLM models lists *-sub aliases"

echo "==> LiteLLM /v1/chat/completions (claude-sub)"
CHAT_HTTP=$(curl -sS -o "$TMP_DIR/chat.json" -w "%{http_code}" \
  "$BASE/v1/chat/completions" \
  -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"claude-sub","messages":[{"role":"user","content":"ping from make test-litellm"}]}' \
  || echo "000")
echo "HTTP $CHAT_HTTP"
head -c 2000 "$TMP_DIR/chat.json" 2>/dev/null; echo

# Success criteria: connection worked and we got a JSON body.
# 200 with content OR structured upstream/auth/cli error (4xx/5xx with error object) are OK.
# Connection refused / empty / non-JSON is NOT OK.
if [[ "$CHAT_HTTP" == "000" ]]; then
  echo "FAIL: could not reach LiteLLM chat endpoint" >&2
  exit 1
fi
if ! grep -qE '"error"|"choices"|"content"' "$TMP_DIR/chat.json"; then
  echo "FAIL: chat response was not structured JSON with error or choices" >&2
  exit 1
fi

if grep -qiE 'authentication_error|cli_not_found|api_error|unauthenticated|not logged|Unauthorized|Error' "$TMP_DIR/chat.json" \
  || [[ "$CHAT_HTTP" == "200" ]]; then
  echo "PASS: LiteLLM chat endpoint reachable (auth/cli failure expected until CLIs are logged in)"
  exit 0
fi

echo "PASS: LiteLLM chat returned HTTP $CHAT_HTTP with structured body"
