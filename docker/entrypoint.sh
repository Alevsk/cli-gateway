#!/bin/sh
# cli-gateway container entrypoint.
#
# As root: load the egress filter (docker/egress.nft) into the container's
# network namespace, then drop to `node` with no capabilities (empty bounding
# set, no_new_privs) and exec the gateway. Run as non-root (e.g. `--user node`)
# it skips the filter and execs directly.
#
#   CLI_GATEWAY_EGRESS_FILTER  required | auto (default) | off
#     required: refuse to start unless the filter loaded (needs --cap-add NET_ADMIN)
#     auto:     load it when possible, warn otherwise
#   CLI_GATEWAY_EGRESS_RULES   nft file to load (default /etc/cli-gateway/egress.nft)
#
# The gateway learns the filter is active from CLI_GATEWAY_EGRESS_LOADED=1 and
# refuses sandboxed agent models without it (unless CLI_GATEWAY_EGRESS_FILTER=off).
set -eu
unset CLI_GATEWAY_EGRESS_LOADED

mode="${CLI_GATEWAY_EGRESS_FILTER:-auto}"
rules="${CLI_GATEWAY_EGRESS_RULES:-/etc/cli-gateway/egress.nft}"

log() { printf '{"level":"%s","ts":"%s","msg":"%s"}\n' "$1" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$2" >&2; }

case "$mode" in required|auto|off) ;; *) log error "CLI_GATEWAY_EGRESS_FILTER must be required, auto or off (got '$mode')"; exit 64 ;; esac

if [ "$(id -u)" != "0" ]; then
  if [ "$mode" = "required" ]; then
    log error "egress filter required but the container is not running as root (cannot load nft rules)"
    exit 1
  fi
  [ "$mode" = "auto" ] && log warn "not root: egress filter not loaded; agents can reach private networks"
  exec "$@"
fi

# Allow DNS only to this container's resolvers (sets dns4/dns6 in the rules file).
add_resolvers() {
  for ns in $(awk '$1 == "nameserver" { print $2 }' /etc/resolv.conf 2>/dev/null); do
    case "$ns" in
      127.*|::1) ;;  # loopback is accepted anyway
      *:*) nft add element inet cli_gateway_egress dns6 "{ ${ns%%%*} }" ;;
      *)   nft add element inet cli_gateway_egress dns4 "{ $ns }" ;;
    esac
  done
}

if [ "$mode" != "off" ]; then
  if err=$(nft -f "$rules" 2>&1) && err=$(add_resolvers 2>&1); then
    export CLI_GATEWAY_EGRESS_LOADED=1
    log info "egress filter loaded from $rules"
  elif [ "$mode" = "required" ]; then
    log error "egress filter required but failed to load (add --cap-add NET_ADMIN): $(echo "$err" | tr '\n"' ' ' | cut -c1-300)"
    exit 1
  else
    log warn "egress filter not loaded (add --cap-add NET_ADMIN); agents can reach private networks"
  fi
fi

# Login files created by an interactive `exec <cli>` run as root would be
# unreadable for the gateway; the documented form is `exec -u node`, this is
# the safety net.
chown -R node:node /home/node 2>/dev/null || true

exec setpriv --reuid=node --regid=node --init-groups \
  --inh-caps=-all --bounding-set=-all --no-new-privs -- "$@"
