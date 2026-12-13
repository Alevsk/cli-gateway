#!/usr/bin/env bash
# Start/stop the CLI gateway + LiteLLM proxy.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

if [[ -d "${HOME}/.nvm/versions/node" ]]; then
  LATEST_NODE=$(ls -1 "${HOME}/.nvm/versions/node" | sort -V | tail -1)
  export PATH="${HOME}/.nvm/versions/node/${LATEST_NODE}/bin:${PATH}"
fi
export PATH="${HOME}/.local/bin:${PATH}"
export LITELLM_MASTER_KEY="${LITELLM_MASTER_KEY:-sk-local}"
export LITELLM_DANGEROUSLY_PERMIT_WEAK_OR_UNSET_MASTER_KEY="${LITELLM_DANGEROUSLY_PERMIT_WEAK_OR_UNSET_MASTER_KEY:-true}"
# Key LiteLLM sends to the gateway (litellm/config.yaml). Matches the gateway's
# CLI_GATEWAY_API_KEY when auth is enabled; otherwise any value works.
export LITELLM_GATEWAY_KEY="${LITELLM_GATEWAY_KEY:-${CLI_GATEWAY_API_KEY:-sk-local}}"

PID_DIR="${PID_DIR:-$ROOT/.run}"
LOG_DIR="${LOG_DIR:-$ROOT/.run}"
mkdir -p "$PID_DIR" "$LOG_DIR"

GATEWAY_HOST="${GATEWAY_HOST:-127.0.0.1}"
GATEWAY_PORT="${GATEWAY_PORT:-8080}"
LITELLM_HOST="${LITELLM_HOST:-127.0.0.1}"
LITELLM_PORT="${LITELLM_PORT:-4000}"
CONFIG="${CLI_GATEWAY_CONFIG:-$ROOT/config.yaml}"
if [[ ! -f "$CONFIG" ]]; then
  CONFIG="$ROOT/config.example.yaml"
fi
LITELLM_CONFIG="${LITELLM_CONFIG:-$ROOT/litellm/config.yaml}"

cmd="${1:-}"

# Stop our own previous instance (pidfile), then refuse to start if anything
# else still holds the port. Never kills processes this script didn't start.
ensure_port_free() {
  local name="$1" host="$2" port="$3" var="$4"
  stop_one "$name"
  [[ "$host" == "0.0.0.0" ]] && host=127.0.0.1
  local i
  for i in $(seq 1 30); do  # give a just-stopped instance time to release it
    (exec 3<>"/dev/tcp/${host}/${port}") 2>/dev/null || return 0
    sleep 0.1
  done
  if (exec 3<>"/dev/tcp/${host}/${port}") 2>/dev/null; then
    echo "port ${port} is already in use by another process; stop it or set ${var}=<free port>" >&2
    exit 1
  fi
}

start_gateway() {
  if [[ ! -f "$ROOT/dist/index.js" ]]; then
    echo "dist/index.js missing — run 'make setup' / 'pnpm run build' first" >&2
    exit 1
  fi
  ensure_port_free gateway "$GATEWAY_HOST" "$GATEWAY_PORT" GATEWAY_PORT
  CLI_GATEWAY_HOST="$GATEWAY_HOST" CLI_GATEWAY_PORT="$GATEWAY_PORT" \
    nohup node "$ROOT/dist/index.js" --config "$CONFIG" \
    >"$LOG_DIR/gateway.log" 2>&1 &
  echo $! >"$PID_DIR/gateway.pid"
  for i in $(seq 1 50); do
    if curl -sf "http://${GATEWAY_HOST}:${GATEWAY_PORT}/health" >/dev/null; then
      echo "gateway listening on http://${GATEWAY_HOST}:${GATEWAY_PORT} (pid $(cat "$PID_DIR/gateway.pid"))"
      return 0
    fi
    sleep 0.1
  done
  echo "gateway failed to become healthy; see $LOG_DIR/gateway.log" >&2
  tail -40 "$LOG_DIR/gateway.log" >&2 || true
  exit 1
}

start_litellm() {
  if ! command -v litellm >/dev/null 2>&1; then
    echo "litellm not on PATH — run 'make setup' first" >&2
    exit 1
  fi
  ensure_port_free litellm "$LITELLM_HOST" "$LITELLM_PORT" LITELLM_PORT
  local litellm_config="$LITELLM_CONFIG"
  if [[ "$GATEWAY_PORT" != "8080" && "$LITELLM_CONFIG" == "$ROOT/litellm/config.yaml" ]]; then
    # The tracked config targets the default gateway port; point it at ours.
    litellm_config="$PID_DIR/litellm.config.yaml"
    sed "s#http://127.0.0.1:8080/v1#http://${GATEWAY_HOST}:${GATEWAY_PORT}/v1#" \
      "$LITELLM_CONFIG" >"$litellm_config"
  fi
  nohup litellm --config "$litellm_config" --host "$LITELLM_HOST" --port "$LITELLM_PORT" \
    >"$LOG_DIR/litellm.log" 2>&1 &
  echo $! >"$PID_DIR/litellm.pid"
  for i in $(seq 1 80); do
    if curl -sf "http://${LITELLM_HOST}:${LITELLM_PORT}/v1/models" \
      -H "Authorization: Bearer ${LITELLM_MASTER_KEY}" >/dev/null 2>&1; then
      echo "litellm listening on http://${LITELLM_HOST}:${LITELLM_PORT} (pid $(cat "$PID_DIR/litellm.pid"))"
      return 0
    fi
    sleep 0.25
  done
  echo "litellm failed to become ready; see $LOG_DIR/litellm.log" >&2
  tail -50 "$LOG_DIR/litellm.log" >&2 || true
  exit 1
}

stop_one() {
  local name="$1"
  local pidfile="$PID_DIR/${name}.pid"
  if [[ -f "$pidfile" ]]; then
    local pid
    pid=$(cat "$pidfile")
    if kill "$pid" 2>/dev/null; then
      wait "$pid" 2>/dev/null || true
      echo "stopped $name (pid $pid)"
    fi
    rm -f "$pidfile"
  fi
}

case "$cmd" in
  start)
    start_gateway
    start_litellm
    ;;
  start-gateway)
    start_gateway
    ;;
  start-litellm)
    start_litellm
    ;;
  stop)
    stop_one litellm
    stop_one gateway
    echo "stack stopped"
    ;;
  *)
    echo "Usage: $0 {start|start-gateway|start-litellm|stop}" >&2
    exit 1
    ;;
esac
