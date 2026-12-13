# syntax=docker/dockerfile:1
#
# cli-gateway container image.
#
#   docker build -t cli-gateway .
#   docker build -t cli-gateway --build-arg INSTALL_CLIS="claude codex opencode grok agy" .
#
# The agent CLIs are platform-native binaries. Host macOS binaries cannot run
# here; either install the Linux builds into the image (INSTALL_CLIS) or mount a
# directory of Linux binaries at /opt/cli-bin. Auth/config dirs are mounted at
# runtime (see README "Docker"). No credentials are ever baked into the image.

ARG NODE_VERSION=22
# Keep in sync with "packageManager" in package.json.
ARG PNPM_VERSION=10.27.0

# ---------- base: node + pnpm via corepack ----------
FROM node:${NODE_VERSION}-bookworm-slim AS base
ARG PNPM_VERSION
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable && corepack install -g "pnpm@${PNPM_VERSION}"

# ---------- build ----------
FROM base AS build
WORKDIR /app
COPY package.json pnpm-lock.yaml ./
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --ignore-scripts
COPY tsconfig.json ./
COPY src ./src
RUN pnpm run build

# ---------- production node_modules ----------
FROM base AS prod-deps
WORKDIR /app
COPY package.json pnpm-lock.yaml ./
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --prod --ignore-scripts

# ---------- runtime ----------
FROM base AS runtime

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git tini \
      bubblewrap nftables \
 && rm -rf /var/lib/apt/lists/*

# Space-separated subset of: claude codex opencode grok agy
ARG INSTALL_CLIS=""
# npm-registry version specs (e.g. 2.1.292). "latest" by default; pin for reproducible builds.
ARG CLAUDE_CODE_VERSION=latest
ARG CODEX_VERSION=latest
ARG OPENCODE_VERSION=latest
ARG GROK_VERSION=latest

# Optional CLIs, installed with npm into /opt/cli-tools (root-owned, read-only
# for the runtime user, so an agent cannot tamper with its own binaries;
# auto-updaters are disabled below). One `npm install -g` per CLI: these
# packages ship large native binaries, and a single pnpm process installing
# all four peaked at 6.4 GiB (pnpm buffers whole tarballs; it was OOM-killed on
# the 4 GB n8n host, and even one package at a time exceeded a 1.2 GiB cap),
# while npm streams them to disk (all four fit in 1.2 GiB). Some use
# postinstall to fetch/link their native binary, which npm runs. npm only
# warns when an optional (per-platform binary) dependency fails, so every CLI
# must answer --version here or the build fails. agy uses its official
# installer; its server sometimes sends the script gzipped without a
# Content-Encoding header, so `gzip -dcf` unpacks that and passes plain text.
ENV CLI_TOOLS_BIN=/opt/cli-tools/bin
RUN set -eu; \
    mkdir -p "$CLI_TOOLS_BIN" /opt/cli-bin; \
    for cli in ${INSTALL_CLIS}; do \
      case "$cli" in \
        claude)   pkg="@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" ;; \
        codex)    pkg="@openai/codex@${CODEX_VERSION}" ;; \
        opencode) pkg="opencode-ai@${OPENCODE_VERSION}" ;; \
        grok)     pkg="@xai-official/grok@${GROK_VERSION}" ;; \
        agy|antigravity) continue ;; \
        *) echo "unknown CLI in INSTALL_CLIS: $cli" >&2; exit 1 ;; \
      esac; \
      npm install -g --prefix /opt/cli-tools --cache /tmp/npm-cache \
        --no-audit --no-fund --loglevel=error "$pkg"; \
      "$CLI_TOOLS_BIN/$cli" --version; \
    done; \
    rm -rf /tmp/npm-cache /root/.npm /root/.grok /root/.cache; \
    case " ${INSTALL_CLIS} " in \
      *" agy "*|*" antigravity "*) \
        curl -fsSL https://antigravity.google/cli/install.sh | gzip -dcf \
          | bash -s -- --dir "$CLI_TOOLS_BIN"; \
        "$CLI_TOOLS_BIN/agy" --version ;; \
    esac; \
    ls -1 "$CLI_TOOLS_BIN"

# Pre-create CLI state dirs owned by `node` so named volumes inherit the owner.
RUN mkdir -p /config /workspace \
      /home/node/.claude /home/node/.codex /home/node/.grok \
      /home/node/.config/opencode /home/node/.local/share/opencode /home/node/.cache \
      /home/node/.gemini/antigravity-cli /home/node/.cli-gateway/accounts \
 && chown -R node:node /workspace /home/node

WORKDIR /app
COPY --from=build --chown=root:root /app/package.json ./
COPY --from=prod-deps --chown=root:root /app/node_modules ./node_modules
COPY --from=build --chown=root:root /app/dist ./dist
COPY config.docker.example.yaml /config/config.yaml
COPY config.docker.example.yaml /app/config.docker.example.yaml
COPY --chmod=0644 docker/egress.nft /etc/cli-gateway/egress.nft
COPY --chmod=0755 docker/entrypoint.sh /usr/local/bin/cli-gateway-entrypoint
# `podman exec -it --user node <container> cli-gateway-login <model-id>` logs a
# model's CLI (or account) in where the gateway reads it from.
RUN printf '#!/bin/sh\nexec node /app/dist/login.js "$@"\n' > /usr/local/bin/cli-gateway-login \
 && chmod 0755 /usr/local/bin/cli-gateway-login

ENV NODE_ENV=production \
    HOME=/home/node \
    PATH=/opt/cli-bin:/opt/cli-tools/bin:/home/node/.local/bin:$PATH \
    CLI_GATEWAY_CONFIG=/config/config.yaml \
    CLI_GATEWAY_HOST=0.0.0.0 \
    CLI_GATEWAY_PORT=8080 \
    CLAUDE_CONFIG_DIR=/home/node/.claude \
    DISABLE_AUTOUPDATER=1

# Starts as root only to load the egress filter (docker/entrypoint.sh), then
# drops to `node` with no capabilities before the gateway runs. Sandboxed models
# need user namespaces and an unmasked /proc in the container (see README "Sandbox").
EXPOSE 8080
STOPSIGNAL SIGTERM

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.CLI_GATEWAY_PORT||8080)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/cli-gateway-entrypoint", "node", "/app/dist/index.js"]
