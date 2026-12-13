# cli-gateway — local OpenAI-compatible gateway + LiteLLM
SHELL := /bin/bash
.SHELLFLAGS := -eu -o pipefail -c

.PHONY: setup build start start-gateway start-litellm stop test-litellm acceptance clean help \
	docker-build docker-run compose-up compose-down

export PATH := $(HOME)/.local/bin:$(PATH)
# Note: the sk-local LiteLLM key default lives in scripts/*.sh (local stack
# only). It is deliberately NOT exported here: shell env overrides .env in
# docker compose interpolation, so a global default would silently replace the
# strong key in .env for compose-up.

ROOT := $(abspath $(dir $(lastword $(MAKEFILE_LIST))))

IMAGE ?= cli-gateway:local
# Extra `docker run` options for the per-request sandbox. Rootless podman needs
# none; stock Docker's seccomp/AppArmor profiles block bwrap's user namespaces:
#   make docker-run DOCKER_SANDBOX_OPTS="--security-opt seccomp=unconfined --security-opt apparmor=unconfined"
DOCKER_SANDBOX_OPTS ?=
INSTALL_CLIS ?= claude codex opencode grok
# Host ports. Not exported (compose must keep reading them from .env); the
# scripts read GATEWAY_PORT / LITELLM_PORT from the environment themselves.
GW_PORT := $(or $(GATEWAY_PORT),8080)
LL_PORT := $(or $(LITELLM_PORT),4000)

help:
	@echo "Targets:"
	@echo "  setup          Install Node deps (pnpm), build gateway, LiteLLM, and AI CLIs"
	@echo "  start          Start gateway (:$(GW_PORT)) + LiteLLM (:$(LL_PORT))"
	@echo "  start-gateway  Start gateway only"
	@echo "  start-litellm  Start LiteLLM only"
	@echo "  stop           Stop both"
	@echo "  test-litellm   Probe LiteLLM models + chat (auth failures OK)"
	@echo "  acceptance     Run scripts/acceptance.sh (fixtures by default)"
	@echo "  build          tsc only"
	@echo "  docker-build   Build $(IMAGE) (INSTALL_CLIS=\"$(INSTALL_CLIS)\")"
	@echo "  docker-run     Run $(IMAGE) on 127.0.0.1:$(GW_PORT) (needs CLI_GATEWAY_API_KEY)"
	@echo "  compose-up     docker compose up -d (gateway + LiteLLM; needs .env)"
	@echo "  compose-down   docker compose down"

setup: ## Install everything needed to run the stack
	@echo "==> Node.js deps + build"
	@bash "$(ROOT)/scripts/bootstrap-path.sh" pnpm install --frozen-lockfile
	@bash "$(ROOT)/scripts/bootstrap-path.sh" pnpm run build
	@if [ ! -f "$(ROOT)/config.yaml" ]; then \
	  cp "$(ROOT)/config.example.yaml" "$(ROOT)/config.yaml"; \
	  echo "created config.yaml from config.example.yaml"; \
	fi
	@echo "==> LiteLLM proxy (uv tool)"
	@if command -v litellm >/dev/null 2>&1; then \
	  echo "litellm already installed: $$(command -v litellm)"; \
	else \
	  if command -v uv >/dev/null 2>&1; then \
	    uv tool install 'litellm[proxy]'; \
	  else \
	    echo "ERROR: uv not found; install uv or litellm manually" >&2; exit 1; \
	  fi; \
	fi
	@echo "==> AI CLIs (no authentication)"
	bash "$(ROOT)/scripts/setup-clis.sh"
	@echo "==> setup complete"
	@echo "Next: make start && make test-litellm"
	@echo "Note: chat completions fail until CLIs are authenticated (expected)."

build:
	@bash "$(ROOT)/scripts/bootstrap-path.sh" pnpm run build

start:
	bash "$(ROOT)/scripts/run-stack.sh" start

start-gateway:
	bash "$(ROOT)/scripts/run-stack.sh" start-gateway

start-litellm:
	bash "$(ROOT)/scripts/run-stack.sh" start-litellm

stop:
	bash "$(ROOT)/scripts/run-stack.sh" stop

test-litellm:
	bash "$(ROOT)/scripts/test-litellm.sh"

acceptance:
	bash "$(ROOT)/scripts/acceptance.sh"

clean:
	rm -rf dist .run acceptance-artifacts

docker-build:
	docker build -t "$(IMAGE)" --build-arg INSTALL_CLIS="$(INSTALL_CLIS)" "$(ROOT)"

docker-run:
	@test -n "$${CLI_GATEWAY_API_KEY:-}" || { echo "set CLI_GATEWAY_API_KEY (openssl rand -hex 32)" >&2; exit 1; }
	docker run --rm -it --name cli-gateway \
	  -p 127.0.0.1:$(GW_PORT):8080 \
	  --cap-add NET_ADMIN --security-opt systempaths=unconfined $(DOCKER_SANDBOX_OPTS) \
	  -e CLI_GATEWAY_API_KEY -e CLI_GATEWAY_EGRESS_FILTER=required \
	  -v "$(ROOT)/config.docker.example.yaml:/config/config.yaml:ro" \
	  -v cli-gateway_claude:/home/node/.claude \
	  -v cli-gateway_codex:/home/node/.codex \
	  -v cli-gateway_grok:/home/node/.grok \
	  -v cli-gateway_opencode-config:/home/node/.config/opencode \
	  -v cli-gateway_opencode-data:/home/node/.local/share/opencode \
	  -v cli-gateway_agy:/home/node/.gemini/antigravity-cli \
	  -v cli-gateway_workspace:/workspace \
	  "$(IMAGE)"

# Unset the local-stack defaults so .env is the only source of compose keys.
COMPOSE := env -u LITELLM_DANGEROUSLY_PERMIT_WEAK_OR_UNSET_MASTER_KEY docker compose -f "$(ROOT)/compose.yaml"

compose-up:
	$(COMPOSE) up -d --build

compose-down:
	$(COMPOSE) down
