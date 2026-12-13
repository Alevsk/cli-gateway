#!/usr/bin/env bash
# Acceptance tests 1-7 for cli-gateway.
# Usage:
#   scripts/acceptance.sh              # fixtures (default)
#   scripts/acceptance.sh --real       # use config.yaml with real CLIs
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
PY="${ROOT}/.venv/bin/python"
if [[ ! -x "$PY" ]]; then
  uv venv "$ROOT/.venv"
  uv pip install --python "$PY" pyyaml
fi

# Each test gateway takes its port from GATEWAY_PORT (+1..+3 for the extra ones).
unset CLI_GATEWAY_HOST CLI_GATEWAY_PORT CLI_GATEWAY_API_KEY

MODE="fixtures"
if [[ "${1:-}" == "--real" ]]; then MODE="real"; fi

GATEWAY_PORT="${GATEWAY_PORT:-8080}"
LITELLM_PORT="${LITELLM_PORT:-4000}"
GATEWAY_URL="http://127.0.0.1:${GATEWAY_PORT}"
LITELLM_KEY="${LITELLM_MASTER_KEY:-sk-local}"
LITELLM_URL="http://127.0.0.1:${LITELLM_PORT}"

if [[ "$MODE" == "fixtures" ]]; then
  CONFIG="$ROOT/config.fixtures.yaml"
else
  CONFIG="${CLI_GATEWAY_CONFIG:-$ROOT/config.yaml}"
  if [[ ! -f "$CONFIG" ]]; then
    echo "Missing $CONFIG — copy config.example.yaml and point executables at real CLIs."
    exit 1
  fi
fi

if [[ ! -d node_modules ]]; then pnpm install --frozen-lockfile; fi
pnpm run build

# Refuse to run on a busy port instead of killing whatever holds it (8080 and
# 4000 are common). Use GATEWAY_PORT / LITELLM_PORT to pick free ones.
require_free_port() {
  local port="$1"
  if (exec 3<>"/dev/tcp/127.0.0.1/${port}") 2>/dev/null; then
    echo "port ${port} is already in use; set GATEWAY_PORT (uses it..+3) / LITELLM_PORT to free ports" >&2
    exit 1
  fi
}
for p in "$GATEWAY_PORT" "$LITELLM_PORT"; do
  if [[ ! "$p" =~ ^[0-9]+$ ]]; then echo "invalid port: $p" >&2; exit 1; fi
done
# The extra test gateways use GATEWAY_PORT+1..+3; LiteLLM must not sit in that window.
if (( LITELLM_PORT >= GATEWAY_PORT && LITELLM_PORT <= GATEWAY_PORT + 3 )); then
  echo "LITELLM_PORT=${LITELLM_PORT} overlaps ${GATEWAY_PORT}..$((GATEWAY_PORT + 3)), the gateway ports this script uses; pick a LITELLM_PORT outside that range" >&2
  exit 1
fi
require_free_port "$GATEWAY_PORT"
require_free_port "$LITELLM_PORT"

LOG_DIR="$ROOT/acceptance-artifacts"
mkdir -p "$LOG_DIR"
rm -f "$LOG_DIR"/*.log "$LOG_DIR"/stdin-*.txt "$LOG_DIR"/*.json "$LOG_DIR"/*.sse "$LOG_DIR"/*.yaml "$LOG_DIR"/*.mjs "$LOG_DIR"/*.txt "$LOG_DIR"/*.pid 2>/dev/null || true

echo "==> Starting gateway with $CONFIG"
CLI_GATEWAY_PORT="$GATEWAY_PORT" node dist/index.js --config "$CONFIG" >"$LOG_DIR/gateway.log" 2>&1 &
GW_PID=$!
echo "$GW_PID" >"$LOG_DIR/gateway.pid"

cleanup() {
  set +e
  for pid in "${LITELLM_PID:-}" "${INJ_PID:-}" "${SLOW_PID:-}" "${MISS_PID:-}" "${GW_PID:-}"; do
    if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null; fi
  done
}
trap cleanup EXIT

for i in $(seq 1 50); do
  if curl -sf "$GATEWAY_URL/health" >/dev/null; then break; fi
  sleep 0.1
  if ! kill -0 "$GW_PID" 2>/dev/null; then
    echo "Gateway died:"; cat "$LOG_DIR/gateway.log"; exit 1
  fi
done
curl -sf "$GATEWAY_URL/health" | tee "$LOG_DIR/health.json"
echo

pass() { echo "PASS: $1"; }
fail() { echo "FAIL: $1"; exit 1; }

echo "==> Test 1: non-streaming"
RESP=$(curl -sf "$GATEWAY_URL/v1/chat/completions" \
  -H "Content-Type: application/json" \
  -d '{"model":"claude-cli","messages":[{"role":"user","content":"Say hello"}]}')
echo "$RESP" | tee "$LOG_DIR/test1.json"
echo "$RESP" | grep -q '"object":"chat.completion"' || fail "test1 object"
echo "$RESP" | grep -q '"content"' || fail "test1 content"
pass "test1 non-streaming"

echo "==> Test 2: streaming"
STREAM=$(curl -sfN "$GATEWAY_URL/v1/chat/completions" \
  -H "Content-Type: application/json" \
  -d '{"model":"claude-cli","stream":true,"messages":[{"role":"user","content":"Count from 1 to 5"}]}')
echo "$STREAM" | tee "$LOG_DIR/test2.sse"
echo "$STREAM" | grep -q 'data: \[DONE\]' || fail "test2 missing DONE"
echo "$STREAM" | grep -q 'chat.completion.chunk' || fail "test2 missing chunk"
pass "test2 streaming"

echo "==> Test 3: LiteLLM routing"
export PATH="$HOME/.local/bin:$PATH"
if ! command -v litellm >/dev/null 2>&1; then
  echo "Installing LiteLLM via uv tool..."
  uv tool install 'litellm[proxy]'
fi
require_free_port "$LITELLM_PORT"
# litellm/config.yaml targets the default gateway port; point it at ours.
sed "s#http://127.0.0.1:8080/v1#http://127.0.0.1:${GATEWAY_PORT}/v1#" \
  "$ROOT/litellm/config.yaml" >"$LOG_DIR/litellm.config.yaml"
LITELLM_GATEWAY_KEY=sk-local LITELLM_MASTER_KEY="$LITELLM_KEY" LITELLM_DANGEROUSLY_PERMIT_WEAK_OR_UNSET_MASTER_KEY=true litellm --config "$LOG_DIR/litellm.config.yaml" --host 127.0.0.1 --port "$LITELLM_PORT" \
  >"$LOG_DIR/litellm.log" 2>&1 &
LITELLM_PID=$!
for i in $(seq 1 80); do
  bound_port=$(grep -o "Uvicorn running on http://[^:]*:[0-9]*" "$LOG_DIR/litellm.log" | grep -o "[0-9]*$" | tail -1 || true)
  if [[ -n "$bound_port" ]] && curl -sf "http://127.0.0.1:${bound_port}/v1/models" -H "Authorization: Bearer $LITELLM_KEY" >/dev/null 2>&1; then
    LITELLM_URL="http://127.0.0.1:${bound_port}"
    break
  fi
  sleep 0.25
  if ! kill -0 "$LITELLM_PID" 2>/dev/null; then
    echo "LiteLLM died:"; tail -50 "$LOG_DIR/litellm.log"; exit 1
  fi
done

LITELLM_RESP=$(curl -sf "$LITELLM_URL/v1/chat/completions" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $LITELLM_KEY" \
  -d '{"model":"claude-sub","messages":[{"role":"user","content":"Say hello"}]}')
echo "$LITELLM_RESP" | tee "$LOG_DIR/test3.json"
echo "$LITELLM_RESP" | grep -qi 'claude\|hello\|Say hello' || fail "test3 content"
grep -q 'claude-cli' "$LOG_DIR/gateway.log" || fail "test3 expected downstream model claude-cli in gateway logs"
# Document exact downstream model values seen
grep -oE '"model":"[^"]+"' "$LOG_DIR/gateway.log" | sort | uniq -c | tee "$LOG_DIR/downstream-model.txt"
pass "test3 LiteLLM (downstream model claude-cli)"

LITELLM_STREAM=$(curl -sfN "$LITELLM_URL/v1/chat/completions" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $LITELLM_KEY" \
  -d '{"model":"claude-sub","stream":true,"messages":[{"role":"user","content":"hi"}]}')
echo "$LITELLM_STREAM" | tee "$LOG_DIR/test3-stream.sse"
echo "$LITELLM_STREAM" | grep -Eq 'DONE|content' || fail "test3 stream"
pass "test3 LiteLLM streaming"

echo "==> Test 4: provider selection"
for pair in "claude-sub:claude" "codex-sub:codex" "antigravity-sub:antigravity" "grok-sub:grok" "opencode-sub:opencode"; do
  model="${pair%%:*}"
  expect="${pair##*:}"
  body=$(curl -sf "$LITELLM_URL/v1/chat/completions" \
    -H "Content-Type: application/json" \
    -H "Authorization: Bearer $LITELLM_KEY" \
    -d "{\"model\":\"$model\",\"messages\":[{\"role\":\"user\",\"content\":\"ping-$expect\"}]}")
  echo "$body" | tee "$LOG_DIR/test4-$expect.json"
  echo "$body" | grep -q "\[$expect\]" || fail "test4 $model did not hit $expect adapter (body=$body)"
done
pass "test4 provider selection"

echo "==> Test 5: command injection resistance"
INJECT='hello"; rm -rf /; echo "'
STDIN_FILE="$LOG_DIR/stdin-claude.txt"
cat > "$LOG_DIR/echo-claude.mjs" << 'INJ'
#!/usr/bin/env node
import { spawn } from "node:child_process";
import path from "node:path";
const root = process.env.CLI_GATEWAY_ROOT;
const target = path.join(root, "tests/fixtures/fake-cli.mjs");
const child = spawn(process.execPath, [target], {
  stdio: ["pipe", "pipe", "pipe"],
  env: {
    ...process.env,
    FAKE_CLI_NAME: "claude",
    FAKE_CLI_MODE: "stream-json",
    FAKE_CLI_ECHO_STDIN: "1",
    FAKE_CLI_STDIN_FILE: process.env.INJECT_STDIN_FILE,
  },
});
process.stdin.pipe(child.stdin);
child.stdout.pipe(process.stdout);
child.stderr.pipe(process.stderr);
child.on("close", (c) => process.exit(c ?? 1));
INJ
chmod +x "$LOG_DIR/echo-claude.mjs"

INJECT_PORT=$((GATEWAY_PORT + 1))
require_free_port "$INJECT_PORT"
"$PY" - << PY
import os, yaml
root = "$ROOT"
cfg = yaml.safe_load(open(f"{root}/config.fixtures.yaml"))
# Generated configs live in acceptance-artifacts/; pin relative executables to the repo root.
for m in cfg["models"].values():
    if "/" in m["executable"] and not m["executable"].startswith("/"):
        m["executable"] = os.path.normpath(os.path.join(root, m["executable"]))
cfg["server"]["port"] = $INJECT_PORT
cfg["models"]["claude-cli"]["executable"] = f"{root}/acceptance-artifacts/echo-claude.mjs"
open(f"{root}/acceptance-artifacts/config.inject.yaml","w").write(yaml.dump(cfg))
PY

CLI_GATEWAY_ROOT="$ROOT" INJECT_STDIN_FILE="$STDIN_FILE" \
  node dist/index.js --config "$LOG_DIR/config.inject.yaml" >"$LOG_DIR/gateway-inject.log" 2>&1 &
INJ_PID=$!
for i in $(seq 1 40); do curl -sf "http://127.0.0.1:$INJECT_PORT/health" >/dev/null && break; sleep 0.1; done

export INJECT_PROMPT="$INJECT"
"$PY" - <<'PY' >"$LOG_DIR/test5-body.json"
import json, os
print(json.dumps({
  "model": "claude-cli",
  "messages": [{"role": "user", "content": os.environ["INJECT_PROMPT"]}],
}))
PY
curl -sf "http://127.0.0.1:$INJECT_PORT/v1/chat/completions" \
  -H "Content-Type: application/json" \
  -d @"$LOG_DIR/test5-body.json" \
  >"$LOG_DIR/test5.json"

kill "$INJ_PID" 2>/dev/null || true
wait "$INJ_PID" 2>/dev/null || true
INJ_PID=""

[[ -d "$ROOT" ]] || fail "test5 workspace missing — injection executed?"
if [[ -f "$STDIN_FILE" ]]; then
  grep -F 'rm -rf /' "$STDIN_FILE" || fail "test5 stdin missing literal prompt"
  pass "test5 injection (literal stdin)"
else
  grep -q 'rm -rf' "$LOG_DIR/test5.json" || fail "test5 expected payload echoed"
  pass "test5 injection (response echo fallback)"
fi

echo "==> Test 6: cancellation"
SLOW_PORT=$((GATEWAY_PORT + 2))
require_free_port "$SLOW_PORT"
"$PY" - << PY
import os, yaml
root = "$ROOT"
cfg = yaml.safe_load(open(f"{root}/config.fixtures.yaml"))
# Generated configs live in acceptance-artifacts/; pin relative executables to the repo root.
for m in cfg["models"].values():
    if "/" in m["executable"] and not m["executable"].startswith("/"):
        m["executable"] = os.path.normpath(os.path.join(root, m["executable"]))
cfg["server"]["port"] = $SLOW_PORT
cfg["server"]["kill_grace_seconds"] = 1
cfg["models"]["claude-cli"]["executable"] = f"{root}/tests/fixtures/fake-slow.mjs"
cfg["models"]["claude-cli"]["timeout_seconds"] = 60
open(f"{root}/acceptance-artifacts/config.slow.yaml","w").write(yaml.dump(cfg))
PY
node dist/index.js --config "$LOG_DIR/config.slow.yaml" >"$LOG_DIR/gateway-slow.log" 2>&1 &
SLOW_PID=$!
for i in $(seq 1 40); do curl -sf "http://127.0.0.1:$SLOW_PORT/health" >/dev/null && break; sleep 0.1; done

curl -Ns "http://127.0.0.1:$SLOW_PORT/v1/chat/completions" \
  -H "Content-Type: application/json" \
  -d '{"model":"claude-cli","stream":true,"messages":[{"role":"user","content":"slow"}]}' \
  >"$LOG_DIR/test6.sse" 2>&1 &
CURL_PID=$!
sleep 0.8
pgrep -P "$SLOW_PID" -a | tee "$LOG_DIR/test6-children-before.txt" || true
pgrep -af "fake-slow.mjs|FAKE_CLI_MODE=slow" | tee -a "$LOG_DIR/test6-children-before.txt" || true
BEFORE_SLOW=$(pgrep -f "tests/fixtures/fake-slow.mjs" || true)
kill "$CURL_PID" 2>/dev/null || true
# Also close by killing curl's process group if needed
sleep 2.5
LEFT_CHILDREN=$(pgrep -P "$SLOW_PID" || true)
LEFT_SLOW=$(pgrep -f "tests/fixtures/fake-slow.mjs" || true)
if [[ -n "$LEFT_CHILDREN" || -n "$LEFT_SLOW" ]]; then
  sleep 1.5
  LEFT_CHILDREN=$(pgrep -P "$SLOW_PID" || true)
  LEFT_SLOW=$(pgrep -f "tests/fixtures/fake-slow.mjs" || true)
fi
echo "Left children: ${LEFT_CHILDREN:-none}; left slow: ${LEFT_SLOW:-none}" | tee "$LOG_DIR/test6-children-after.txt"
# Pass if no slow fixture remains (primary signal that abort worked)
[[ -z "$LEFT_SLOW" ]] || fail "test6 slow fixture still running: $LEFT_SLOW"
[[ -z "$LEFT_CHILDREN" ]] || fail "test6 child still running: $LEFT_CHILDREN"
kill "$SLOW_PID" 2>/dev/null || true
wait "$SLOW_PID" 2>/dev/null || true
SLOW_PID=""
pass "test6 cancellation"

echo "==> Test 7: missing CLI"
MISS_PORT=$((GATEWAY_PORT + 3))
require_free_port "$MISS_PORT"
"$PY" - << PY
import os, yaml
root = "$ROOT"
cfg = yaml.safe_load(open(f"{root}/config.fixtures.yaml"))
# Generated configs live in acceptance-artifacts/; pin relative executables to the repo root.
for m in cfg["models"].values():
    if "/" in m["executable"] and not m["executable"].startswith("/"):
        m["executable"] = os.path.normpath(os.path.join(root, m["executable"]))
cfg["server"]["port"] = $MISS_PORT
cfg["models"]["claude-cli"]["executable"] = "/nonexistent/path/to/claude-binary"
open(f"{root}/acceptance-artifacts/config.missing.yaml","w").write(yaml.dump(cfg))
PY
node dist/index.js --config "$LOG_DIR/config.missing.yaml" >"$LOG_DIR/gateway-missing.log" 2>&1 &
MISS_PID=$!
for i in $(seq 1 40); do curl -sf "http://127.0.0.1:$MISS_PORT/health" >/dev/null && break; sleep 0.1; done
MISS_RESP=$(curl -s "http://127.0.0.1:$MISS_PORT/v1/chat/completions" \
  -H "Content-Type: application/json" \
  -d '{"model":"claude-cli","messages":[{"role":"user","content":"hi"}]}')
echo "$MISS_RESP" | tee "$LOG_DIR/test7.json"
echo "$MISS_RESP" | grep -q 'cli_not_found' || fail "test7 expected cli_not_found"
curl -sf "http://127.0.0.1:$MISS_PORT/health" >/dev/null || fail "test7 server crashed"
kill "$MISS_PID" 2>/dev/null || true
wait "$MISS_PID" 2>/dev/null || true
MISS_PID=""
pass "test7 missing CLI"

echo
echo "All acceptance tests (1-7) PASSED (mode=$MODE)"
