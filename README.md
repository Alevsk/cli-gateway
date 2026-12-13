# cli-gateway

OpenAI-compatible gateway for locally installed subscription-authenticated AI CLIs with LiteLLM.

```
Application  ──OpenAI HTTP──►  LiteLLM :4000  ──OpenAI HTTP──►  CLI Gateway :8080
                                                                    │
                                                                    ├─ AI CLI (adapter)
                                                                    ├─ AI CLI (adapter)
                                                                    └─ ...
```

The gateway never implements provider OAuth/API keys. It spawns each local CLI with `shell: false` and a fixed argv so the CLI’s existing login session is used.

## Architecture

```
OpenAI API Layer (server/routes.ts)
        │
Request Normalizer (normalization/)
        │
Adapter Registry (config/models.ts) ── explicit ids only: claude-cli, …
        │
   ┌────┴────┬──────────┬─────────┬──────────┐
Claude    Codex   Antigravity   Grok    OpenCode
        │
Process Runner (process/runner.ts)
  spawn(shell:false), timeout, max output, SIGTERM→SIGKILL,
  abort on client disconnect, per-login concurrency + bounded queue → 429
```

## Requirements

- Node.js ≥ 22 (see `.nvmrc`)
- pnpm 10 (`corepack enable pnpm` picks up the version pinned in `package.json`; the Makefile falls back to `corepack pnpm` if `pnpm` isn't on `PATH`)
- Locally installed + authenticated CLIs (for real use)
- Python/`uv` if you run LiteLLM via `uv tool install 'litellm[proxy]'`
- Linux or macOS. The helper scripts use `curl` and put `~/.local/bin` and the newest nvm Node on `PATH`. They never kill processes they didn't start: if 8080 or 4000 is taken they stop with an error, and you pick other ports (see [Ports](#ports)).
- Or just Docker; see [Docker](#docker).

## Setup

```bash
git clone <your-remote>/cli-gateway.git
cd cli-gateway
make setup    # pnpm install + build + LiteLLM + AI CLIs (no login)
```

`make setup` is idempotent. It installs Node deps with `pnpm install --frozen-lockfile`, builds the gateway, installs LiteLLM via `uv tool install 'litellm[proxy]'`, and ensures CLIs on `~/.local/bin`. The npm-registry CLIs are installed with `pnpm add -g` into a private global dir (`~/.local/share/cli-gateway/pnpm-global`, shims in `~/.local/bin`), separate from your own `pnpm -g` packages:

- `@anthropic-ai/claude-code` → `claude`
- `@openai/codex` → `codex`
- `@xai-official/grok` → `grok`
- `opencode-ai` → `opencode`
- Antigravity via `curl …/antigravity.google/cli/install.sh` → `agy`

pnpm 10 blocks dependency build scripts by default. `setup-clis.sh` allows them only for the CLI package being installed (`--allow-build=<pkg>`), because Claude Code, Grok and OpenCode use a postinstall step to link their native binary. It installs Antigravity by piping its official installer to `bash`; review it first if that matters to you.

It does **not** authenticate any CLI. Until you log in locally (`claude auth login`, `codex login`, `grok login`, etc.), chat completions through LiteLLM will return HTTP 401 `authentication_error` naming the CLI and how to log in — that is expected.

### Run the stack

```bash
make start          # gateway :8080 + LiteLLM :4000 (127.0.0.1)
make test-litellm   # models list + sample chat (auth failure OK)
make stop
```

Or separately: `make start-gateway`, `make start-litellm`.

`run-stack.sh` uses `config.yaml`, falling back to `config.example.yaml` if it doesn't exist. It reads these env vars: `CLI_GATEWAY_CONFIG`, `GATEWAY_HOST`/`GATEWAY_PORT` (passed to the gateway), `LITELLM_HOST`/`LITELLM_PORT`, `LITELLM_CONFIG`, `LITELLM_MASTER_KEY` (default `sk-local`), `PID_DIR`, `LOG_DIR` (default `.run/`).

Manual equivalents:

```bash
pnpm start --config config.yaml   # 127.0.0.1:8080
litellm --config litellm/config.yaml --host 127.0.0.1 --port 4000
```

### Smoke tests with curl

With the stack running, pick any logical model (`claude-sub`, `codex-sub`, `antigravity-sub`, `grok-sub`, `opencode-sub`):

```bash
BASE=http://127.0.0.1:4000   # LiteLLM; adjust if you set LITELLM_PORT
KEY=sk-local                 # LITELLM_MASTER_KEY (local-stack default)

# Non-streaming chat — expect the marker string back. Until that CLI is logged
# in you get HTTP 401 authentication_error naming it, which is expected.
curl -s "$BASE/v1/chat/completions" \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"model":"grok-sub","messages":[{"role":"user","content":"Reply with exactly: GROK-OK"}]}'

# Streaming — SSE chunks terminated by "data: [DONE]"
curl -N "$BASE/v1/chat/completions" \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"model":"antigravity-sub","stream":true,"messages":[{"role":"user","content":"Count from 1 to 5"}]}'

# Multi-turn — the full message history is flattened into one prompt for the CLI
curl -s "$BASE/v1/chat/completions" \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"model":"opencode-sub","messages":[
        {"role":"user","content":"My name is Testy McTestface."},
        {"role":"assistant","content":"Noted."},
        {"role":"user","content":"What is my name? Answer with just the name."}]}'
```

You can also skip LiteLLM and hit the gateway directly — use the **bare model id** (`grok-cli`, `antigravity-cli`, …). LiteLLM strips the `openai/` prefix from its `openai/<name>-cli` aliases before forwarding; a direct client sending `openai/grok-cli` gets `400 Unknown model`:

```bash
curl -s http://127.0.0.1:8080/v1/chat/completions -H "Content-Type: application/json" \
  -d '{"model":"grok-cli","messages":[{"role":"user","content":"Reply with exactly: DIRECT-OK"}]}'
```

`usage` counts in responses are always 0: the CLIs don't report token usage and the gateway never fabricates it.

`make test-litellm` runs the health/models/chat probes above as a script; `scripts/acceptance.sh` (fixture mode by default) additionally covers streaming, LiteLLM routing, provider selection, injection resistance, cancellation and missing CLIs — but not multi-turn history.

### Ports

The gateway listens on **8080** and LiteLLM on **4000** by default. Both are only defaults; override them when something else already uses them.

| What | Gateway | LiteLLM |
|------|---------|---------|
| `make start`, `scripts/*.sh` | `GATEWAY_PORT=18080 make start` | `LITELLM_PORT=14000 make start` |
| Gateway process directly | `CLI_GATEWAY_PORT=18080` or `server.port` in the config | `litellm --port 14000` |
| `docker run` | `-p 127.0.0.1:18080:8080` (container port stays 8080) | n/a |
| `docker compose` / `make compose-up` | `GATEWAY_PORT=18080` in `.env` | `LITELLM_PORT=14000` in `.env` |

`litellm/config.yaml` points at `http://127.0.0.1:8080/v1`. With a different `GATEWAY_PORT`, `make start` and `scripts/acceptance.sh` write a copy with the right port to `.run/litellm.config.yaml` (or `acceptance-artifacts/`) and use that. If you start LiteLLM by hand on a non-default gateway port, edit `api_base` yourself. Inside compose the services talk over the compose network on fixed container ports, so only the host-side ports change.

`scripts/acceptance.sh` also uses `GATEWAY_PORT+1` to `GATEWAY_PORT+3` for its extra test gateways, so `LITELLM_PORT` must be outside `GATEWAY_PORT`..`GATEWAY_PORT+3` (the script exits early otherwise).

### Alternative environments: iximiuz Labs playground

Recommended image: **`coding-agent-base`** (Claude Code / Codex / Gemini / OpenCode preinstalled). After `labctl playground start coding-agent-base …`, copy this repo onto the VM and run `make setup && make start && make test-litellm`. Services bind to `127.0.0.1` only; use `labctl ssh` or `labctl port-forward` to reach them. Do not commit credentials — authenticate CLIs interactively on the playground when ready.

Point your app at:

```
OPENAI_BASE_URL=http://127.0.0.1:4000/v1
OPENAI_API_KEY=sk-local
```

Logical models: `claude-sub`, `codex-sub`, `antigravity-sub`, `grok-sub`, `opencode-sub`.

LiteLLM maps those to gateway ids `openai/<name>-cli` (e.g. downstream model **`claude-cli`**). The gateway routes on that downstream id, not the public alias.

## Docker

The image runs the gateway as the non-root `node` user (uid 1000) under `tini`, listens on `0.0.0.0:8080` inside the container, and reads its config from `/config/config.yaml`.

### Why the CLIs are installed in the image

The five CLIs ship platform-native binaries, so a macOS host's `claude`, `codex`, `grok`, `opencode` or `agy` (Mach-O) can't run in a Linux container. Choose one:

1. **Install them in the image** (recommended) with the `INSTALL_CLIS` build arg. It accepts any of `claude codex opencode grok agy`. The npm-registry CLIs are installed with `npm install -g`, one at a time (each ships a large native binary; one process installing all four ran out of memory on a 4 GB host), into `/opt/cli-tools` (root-owned, read-only for the runtime user; binaries in `/opt/cli-tools/bin`), and the build fails if any CLI doesn't answer `--version`, `agy` comes from its official installer, and version build args (`CLAUDE_CODE_VERSION`, `CODEX_VERSION`, `OPENCODE_VERSION`, `GROK_VERSION`) let you pin.
2. **Mount Linux binaries** for the container's architecture at `/opt/cli-bin`. It comes first on `PATH`, for example `-v /path/to/linux-bins:/opt/cli-bin:ro`.

Either way, auth and config are mounted at runtime and never baked into the image.

### Build and run

```bash
docker build -t cli-gateway --build-arg INSTALL_CLIS="claude codex opencode grok agy" .
# or: make docker-build INSTALL_CLIS="claude codex"

export CLI_GATEWAY_API_KEY=$(openssl rand -hex 32)
# Docker's default seccomp/AppArmor profiles block the user namespaces the
# per-request sandbox needs (rootless podman's allow them): with Docker, also
# pass --security-opt seccomp=unconfined --security-opt apparmor=unconfined
# (README "Sandbox", container requirements).
docker run -d --name cli-gateway \
  -p 127.0.0.1:8080:8080 \
  --cap-add NET_ADMIN --security-opt systempaths=unconfined \
  -e CLI_GATEWAY_API_KEY \
  -v "$PWD/config.docker.example.yaml:/config/config.yaml:ro" \
  -v cli-gateway_claude:/home/node/.claude \
  -v cli-gateway_codex:/home/node/.codex \
  -v cli-gateway_grok:/home/node/.grok \
  -v cli-gateway_opencode-config:/home/node/.config/opencode \
  -v cli-gateway_opencode-data:/home/node/.local/share/opencode \
  -v cli-gateway_agy:/home/node/.gemini/antigravity-cli \
  -v cli-gateway_workspace:/workspace \
  cli-gateway

curl -s http://127.0.0.1:8080/health
curl -s -H "Authorization: Bearer $CLI_GATEWAY_API_KEY" http://127.0.0.1:8080/v1/models
```

`config.docker.example.yaml` uses bare executable names that are looked up on `PATH`, and a sandboxed `<name>-cli` agent plus a tool-less `<name>-chat` model per CLI (see [Models, tools and sandboxes](#models-tools-and-sandboxes)); `--cap-add NET_ADMIN` and `systempaths=unconfined` are what the sandbox and egress filter need. It sets no `working_directory`, so each request runs in a fresh private temp dir under `/tmp` that is deleted afterwards; the `/workspace` volume is only used by models you point at it with `working_directory: /workspace`. Copy it to `config.docker.yaml` (git-ignored) to customise it. Drop the models you don't install. For every model of every CLI (agents plus tool-less `:chat` twins, two Claude accounts and `chat`/`agent` fallback lists), start from **`config.full.example.yaml`**.

### Docker Compose (gateway + LiteLLM)

```bash
cp .env.example .env    # set LITELLM_MASTER_KEY and CLI_GATEWAY_API_KEY
docker compose up -d --build    # or: make compose-up
set -a; . ./.env; set +a        # load the keys into this shell for the curl below
curl -s http://127.0.0.1:4000/v1/models -H "Authorization: Bearer $LITELLM_MASTER_KEY"
```

In compose, LiteLLM (`litellm/config.docker.yaml`) maps `<name>-sub` to the gateway's `<name>-chat` (tools off) and `<name>-agent` to `<name>-cli` (sandboxed agent with tools). opencode only has `opencode-agent` (it has no tools-off mode). The local stack (`make start`, `litellm/config.yaml`) keeps `<name>-sub` → `<name>-cli` with each adapter's least-privilege defaults.

Compose reads keys from `.env`, but a variable exported in your shell takes precedence over `.env`. Don't keep a weak `LITELLM_MASTER_KEY` (e.g. `sk-local` from local-stack experiments) exported when you run compose.

**Everything in `.env` reaches the agents.** The gateway container loads the whole `.env` (`env_file`), and the CLIs it spawns inherit that environment, minus `CLI_GATEWAY_API_KEY`, `LITELLM_MASTER_KEY` and `LITELLM_GATEWAY_KEY`. Agents can run tools, so keep only the keys they need (CLI auth tokens) in `.env`.

`compose.yaml` builds the gateway with `INSTALL_CLIS` (default `claude codex opencode grok`) and runs `ghcr.io/berriai/litellm` with `litellm/config.docker.yaml`. That config reaches the gateway at `http://gateway:8080/v1` and reads every key from the environment. Both services publish on `127.0.0.1` only, on `GATEWAY_PORT` (default 8080) and `LITELLM_PORT` (default 4000). Set `GATEWAY_CONFIG=./config.docker.yaml` to use your own gateway config. The `env_file` with `required: false` syntax needs Docker Compose ≥ 2.24.

### Authenticating the CLIs in a container

Each CLI keeps its own login; log each one in once, inside the container and as `node`:

```bash
docker compose exec -it -u node gateway cli-gateway-login <model-id>     # Compose
docker exec -it -u node cli-gateway cli-gateway-login <model-id>         # docker run
ssh -t user@gateway-host docker exec -it -u node cli-gateway cli-gateway-login <model-id>   # remote host
```

`cli-gateway-login` runs that model's CLI login (claude `auth login`, codex/grok `login
--device-auth`, opencode `auth login`, agy's first run) and writes it where the gateway reads it,
including a model's [account](#several-accounts-of-one-cli). Persist each CLI's state directory
in a writable volume (`compose.yaml` declares them). **[docs/authentication.md](docs/authentication.md)**
covers every CLI's flow, several accounts, env-var and copied-token alternatives, checking a
login, and troubleshooting.

**Notes per CLI** (checked with real logins in the image: claude 2.1.292, codex 0.160.1, opencode 1.18.35, grok 1.0.46, agy 1.3.0; plain and `stream: true` chat completions):

- **claude:** without a login, requests return 401 `authentication_error`.
- **codex:** chat works with the default `--sandbox read-only`. Codex's bubblewrap sandbox can't create a user namespace under Docker's default seccomp profile, so any shell command the model tries fails. That is fine for chat; don't switch to `danger-full-access` for it.
- **opencode:** uses opencode's default model for your logged-in providers. If your plan doesn't include that model, the request fails with 502 and the provider's message (for example, "Your current subscription plan does not yet include access to …"); pin one with `model: PROVIDER/MODEL` (list them with `opencode models`).
- **grok:** the gateway hands the prompt to `--prompt-file /dev/stdin` as a regular file, because Linux can't open `/dev/stdin` on Node's socket-based stdio pipes.
- **agy:** reads `antigravity-oauth-token` from the volume and refreshes it in place. No `settings.json` is needed for the default model.

## Models, tools and sandboxes

Each entry under `models` is one model id clients can ask for. It names an adapter (which CLI
protocol to speak), the executable, what the agent may do, and how to run it:

```yaml
sandboxes:                      # named, reusable isolation profiles
  isolated:
    backend: bwrap              # bwrap | none

models:
  antigravity-cli:              # agent: every tool auto-approved, sandboxed per request
    adapter: antigravity
    executable: agy
    tools: full
    sandbox: isolated
    max_concurrency: 1

  antigravity-chat:             # same CLI and login, no tools: for untrusted input (scraped pages, RSS...)
    extends: antigravity-cli    # copy every key, override only what is set here
    tools: none

  antigravity-claude:           # agy running a Claude model, still with no tools
    extends: antigravity-chat
    model: claude-sonnet-5-5-medium
```

- **`tools`** (required) says what the agent may do. The adapter translates it into its CLI's own
  permission flags, so the security policy is declared, never inferred from flags:

  | `tools` | Meaning | claude | codex | antigravity | grok | opencode |
  |---|---|---|---|---|---|---|
  | `none` | chat only, no tools | `--tools "" --strict-mcp-config` | — | deny-all `--settings`, `--disable-slash-commands` | `--permission-mode dontAsk` | — |
  | `read_only` | tools inside the CLI's read-only sandbox | — | `--sandbox read-only` | — | — | — |
  | `full` | every tool auto-approved | `--dangerously-skip-permissions` | `--dangerously-bypass-approvals-and-sandbox` | `--dangerously-skip-permissions` | `--always-approve` | (no flag: its own permission config applies) |

  A level a CLI can't enforce (—) is refused at startup: codex still runs read-only shell
  commands, so it has no `none`; opencode runs its tools by default and no flag turns them off.
- **`model`** picks the CLI's model (its `--model` flag). Choosing a model never touches the tool
  policy. Unset: the CLI's default.
- **`extra_args`** appends extra CLI options (`["--effort", "high"]`): YAML list, passed as argv,
  never through a shell. It is an **allowlist**: each adapter accepts only the options below
  (as `--opt value` or `--opt=value`), and anything else is refused at startup. CLIs accept
  aliases and alternative spellings of their permission flags (agy reads `-settings` as
  `--settings`, grok `--allowedTools` as `--allow`, codex `-c=key=value`), so a list of forbidden
  flags can't be complete; tool permissions come only from `tools`, the model only from `model`.
  A value given as a separate item may not start with `-`.

  | adapter | allowed `extra_args` |
  |---|---|
  | claude | `--effort <level>`, `--append-system-prompt <text>`, `--max-budget-usd <amount>` |
  | codex | `-c`/`--config <key=value>` for `model_reasoning_effort`, `model_reasoning_summary`, `model_verbosity`; `--ephemeral` |
  | antigravity | `--effort <level>`, `--print-timeout <duration>` |
  | grok | `--reasoning-effort <level>`, `--max-turns <n>`, `--disable-web-search`, `--no-subagents` |
  | opencode | `--standalone`, `--log-level <level>` |

  Adding an option is a one-line change in the adapter (`extraArgs`), reviewed like code.
- **`extends`** copies another model and overrides the keys it sets. Lists are replaced, not
  merged; `null` clears an inherited key. Chains work; cycles are rejected.
- **`sandbox`** names a profile under `sandboxes`. Without one the CLI is spawned directly.
- **A list instead of a model** (`n8n-chat: [a, b, c]`) is a fallback list (see
  [Fallback lists](#fallback-lists)).
- **`account`** selects one of several logins of the same CLI (see
  [Several accounts of one CLI](#several-accounts-of-one-cli)).
- **`x-` keys.** Top-level keys starting with `x-` are ignored (as in Compose files), so YAML
  anchors can hold shared settings: `x-agent: &agent {...}` and then `<<: *agent` in each model.
- **Guard:** `tools: full` is refused at startup unless the model has a `bwrap` sandbox or sets
  `allow_unsandboxed: true`.
- **Concurrency is per login.** Models with the same adapter, executable and account share one CLI login
  (one quota, one refresh token), so they share one `max_concurrency` limit and must declare the
  same value; the gateway refuses to start if they disagree.
- **Strict config.** Unknown keys, wrong types and out-of-range values are startup errors, and the
  gateway lists every problem with its path (`models.agy-chat.tools: ...`) in one go.
- **Adding a CLI** is one adapter class (`src/adapters/`): its protocol args, `toolFlags` per
  level, `modelFlag`, `extraArgs`, `credentialFiles`, `configFiles` and `authEnv`. Adding a
  variant is YAML.
- **Agents need two things at startup:** an API key (`CLI_GATEWAY_API_KEY`; agents share the
  gateway's network and could otherwise call it over loopback) and the loaded egress filter
  (or `CLI_GATEWAY_EGRESS_FILTER=off` to accept agents reaching private networks). The gateway
  refuses to start a sandboxed `tools: full` model without them.
- **Refresh tokens:** each sandbox refreshes its own copy of the login. For CLIs whose provider
  rotates refresh tokens (codex, claude OAuth) keep `max_concurrency: 1` per login.

`config.docker.example.yaml` defines a `<name>-cli` (`tools: full`) and `<name>-chat`
(`tools: none`; codex: `read_only`) pair for every CLI.

### Fallback lists

A `models` entry can be an ordered list of other model ids instead of a model. Clients request the
list's id; the gateway tries its members in order and answers with the first that works:

```yaml
models:
  n8n-chat: [agy/gemini-4-neon-medium:chat, agy/claude-sonnet-5-5-medium:chat, claude-work/sonnet:chat]
```

- **When it moves on:** only when a member fails because of its *login*: the provider refused
  it for a usage, quota or credit limit (detected from each CLI's own structured error output:
  agy `RESOURCE_EXHAUSTED`/"quota reached", claude `rate_limit_event`, codex "usage limit",
  grok plan limits, opencode 429/`provider.quota`), the CLI isn't logged in, or it isn't
  installed. Any other failure (timeout, CLI error, invalid request, client disconnect) ends the
  request with that error.
- **Never after output:** if a member already produced answer text, its failure is returned as
  is; the request is not re-run on another model. This holds even when the gateway was still
  buffering that text (requests with tools are answered at the end).
- **Cooldown:** a member refused for quota is skipped by later requests until the reset time its
  CLI reported (agy, claude, opencode), else for `server.fallback_cooldown_seconds` (default
  300). Cooldown is per model id: limits differ per model (agy's Gemini and Claude quotas,
  Claude's Opus-only weekly limit), so a list with two models of one exhausted login tries the
  second once before moving on. If every member is cooling down, all are tried anyway. Requests
  for a member's own id always try it. The quota error that reaches the client carries
  `Retry-After` when the CLI reported a reset.
- **Not on a full queue:** a member whose login is busy (`max_concurrency` and queue full)
  answers 429 without falling back; that is capacity, not quota.
- **Same power, same isolation:** all members must have the same `tools` level and `sandbox`,
  and none may set `working_directory`, so a fallback never changes what the model may do or
  lets a retry see files a failed attempt wrote. Lists contain single models only (no nesting).
- **Errors:** when every member fails for its login, the first member's error is returned (e.g.
  429 `rate_limit_error` with the CLI's message). Logs record each step (`fallback`, `served_by`).
- **Agents:** a `tools: full` member may have run tools in its throwaway sandbox before its
  quota ran out mid-run (no answer text yet); the next member then runs the request from the
  start. Effects outside the sandbox (network calls) can repeat.

### Several accounts of one CLI

A model with `account: <name>` uses its own login of the CLI instead of the CLI's usual one. The
account's login files live in `~/.cli-gateway/accounts/<name>/` (same layout as a home
directory). Each request copies them into the sandbox's private `$HOME` at the usual paths, and
copies refreshed tokens back to the account, so the CLI doesn't know about accounts. Each account
is its own login: its own concurrency limit and quota, and its own `max_concurrency`.

```yaml
x-claude: &claude { adapter: claude, executable: claude, tools: full, sandbox: isolated, max_concurrency: 1 }
models:
  claude-work/opus:     { <<: *claude, account: claude-work, model: opus }
  claude-personal/opus: { <<: *claude, account: claude-personal, model: opus }
```

Log each account in once: `cli-gateway-login claude-work/opus` (as `node`, inside the container).
Persist `/home/node/.cli-gateway` (a volume). `account` needs a bwrap sandbox: without one the
CLI would read the gateway user's own login.

Models with an `account` never receive the CLI's credential env vars (`CLAUDE_CODE_OAUTH_TOKEN`,
`ANTHROPIC_API_KEY`, `CODEX_API_KEY`, ...): a token in the environment takes precedence over a
stored login and would make every account the same one. Log accounts in with
`cli-gateway-login`; env-var tokens work only for models without an account.

### Sandbox (`backend: bwrap`)

Every request runs in a fresh [bubblewrap](https://github.com/containers/bubblewrap) sandbox:

| | Inside the sandbox |
|---|---|
| Namespaces | new user, pid, ipc, uts, cgroup; network shared (the CLIs need their APIs) |
| Filesystem | `/usr`, `/etc`, `/opt` (CLI installs) and `ro_binds` read-only; fresh `/proc`, `/dev`, empty `/tmp` |
| Writable | the request's working directory (same path as outside, attachments included) and a private, throwaway `$HOME` |
| `$HOME` | only the model's `credential_files` (login tokens) and `config_files` (CLI settings), defaults from the adapter. A refreshed login file is copied back atomically if it existed before, is still a regular single-link file under 1 MiB, kept its format (JSON stays JSON) and no other request replaced the real file meanwhile. Config files and everything else (history, caches) are never copied back |
| Not visible | the gateway's code, config and env (`--clearenv`), the real `$HOME` (other CLIs' logins, past conversations), other requests' files and processes |
| Env | cleared, then `PATH`, `LANG`, `LC_ALL`, `TZ`, `TERM`, `USER`, `LOGNAME`, `NO_COLOR`, `DISABLE_AUTOUPDATER`, `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR` (when set), the adapter's `authEnv`, the profile's `env` list, `HOME` and `TMPDIR=/tmp` |
| Limits | the request timeout kills the whole sandbox at once (`kill_grace_seconds` doesn't apply to sandboxed models); pids and memory are the container's (`pids_limit`, `mem_limit`). Give the container a size-limited tmpfs at `/tmp` (compose: `tmpfs`), where work dirs and private homes live, so an agent can't fill the host disk |

The gateway self-tests each sandbox profile at startup and refuses to start if it can't run.

**What a sandbox can't stop:** an agent with tools and internet access can read the login it runs
on and send it somewhere. The sandbox limits the damage to that one CLI's (revocable) login.
Keep untrusted input on `-chat` models.

**Container requirements.** bwrap needs user namespaces and a fresh `/proc` inside the container:

```bash
docker run ... --cap-add NET_ADMIN --security-opt systempaths=unconfined ...
```

Rootless podman's defaults allow the user namespaces. Docker's default seccomp and AppArmor
profiles block them: if the log says `bwrap sandbox self-test failed`, add
`--security-opt seccomp=unconfined --security-opt apparmor=unconfined`
(`make docker-run DOCKER_SANDBOX_OPTS=...`). That widens the container's own attack surface, and
on rootful Docker `systempaths=unconfined` also unmasks `/proc/sys` for container root: prefer
rootless podman or rootless Docker for agent models.

### Egress filter

The image entrypoint loads `docker/egress.nft` into the container's network namespace as root,
then drops to `node` with no capabilities (`setpriv`, empty bounding set, `no_new_privs`). It
rejects new outbound connections to private and special ranges (RFC 1918, CGNAT/Tailscale,
link-local and cloud metadata, ULA, multicast), so agents reach the internet but not the
databases and services next to the gateway, the host, the LAN or the tailnet. Replies to inbound
clients, loopback and DNS to the container's own resolvers (read from `/etc/resolv.conf` at start) still work. It needs `--cap-add NET_ADMIN` (only effective inside the
container's own network namespace). `CLI_GATEWAY_EGRESS_FILTER=required` (set in `compose.yaml`)
refuses to start without it; mount your own rules at `/etc/cli-gateway/egress.nft` to allow a
specific internal host.

## Environment variables

| Variable | Default | Meaning |
|----------|---------|---------|
| `CLI_GATEWAY_CONFIG` | `./config.yaml` (`/config/config.yaml` in Docker) | Config path; `--config <path>` / `--config=<path>` take precedence |
| `CLI_GATEWAY_HOST` | `server.host` → `127.0.0.1` (`0.0.0.0` in Docker) | Bind address; overrides YAML |
| `CLI_GATEWAY_PORT` | `server.port` → `8080` | Bind port; overrides YAML |
| `GATEWAY_PORT` / `LITELLM_PORT` | `8080` / `4000` | Host ports for `make start`, `scripts/*.sh` and compose (see [Ports](#ports)) |
| `CLI_GATEWAY_API_KEY` | unset | If set, `/v1/*` and `/models` require `Authorization: Bearer <key>`; `/health` stays open. Overrides `server.api_key` |
| `LITELLM_MASTER_KEY` | `sk-local` (local scripts only) | LiteLLM client key; **required** for compose (set it in `.env`) |
| `LITELLM_GATEWAY_KEY` | `$CLI_GATEWAY_API_KEY`, else `sk-local` (local scripts) | Bearer the local `litellm/config.yaml` sends to the gateway. Set `CLI_GATEWAY_API_KEY` before `make start` and both sides match |
| `CLI_GATEWAY_BASE_URL` | `http://gateway:8080/v1` (compose) | Gateway URL used by `litellm/config.docker.yaml` |
| `CLI_GATEWAY_EGRESS_FILTER` | `auto` | Image entrypoint: `required` (refuse to start unless the egress filter loaded), `auto` (load it if possible, warn otherwise), `off` |
| `CLI_GATEWAY_EGRESS_RULES` | `/etc/cli-gateway/egress.nft` | nftables file the entrypoint loads |
| `INSTALL_CLIS` | `""` (image), `claude codex opencode grok` (compose/make) | CLIs installed at image build |

## API endpoints

| Method | Path | Notes |
|--------|------|-------|
| `GET` | `/health` | Liveness. `status` is `ok`, or `degraded` with a `missing` list when a configured CLI binary isn't on `PATH`; still HTTP 200 so an image with a subset of CLIs stays healthy. `/health?strict=1` returns 503 when anything is missing. No auth |
| `GET` | `/v1/models`, `/models`, `/v1/v1/models` | Configured model ids (accepts `Authorization: Bearer` or `x-api-key`) |
| `POST` | `/v1/chat/completions`, `/chat/completions` | OpenAI Chat Completions (`stream: true`, `tools` / `tool_calls`, `image_url`, `file`, `input_audio`, `role: "developer"`, `max_completion_tokens`) |
| `POST` | `/v1/messages`, `/messages`, `/v1/v1/messages` | Anthropic Messages API (`x-api-key` or Bearer, `stream: true`, `tools` / `tool_use` / `tool_result`, `image`, `document`) |
| `POST` | `/v1/responses`, `/responses` | OpenAI Responses API (`stream: true`, `instructions`, `input` items, `input_image`, `input_file`, `input_audio`, `function_call` / `function_call_output`) |
| `POST/GET/DELETE` | `/v1/files`, `/v1/files/:id`, `/v1/files/:id/content` | Bounded OpenAI-compatible Files store (multipart upload → `file-...` ID usable in `type: "file"` / `type: "input_file"`; 1h TTL, 64 MiB cap) |

### File & image attachments

Pass artifacts inline (base64 `data:` URI or base64 `file_data`) or upload once via `POST /v1/files` and reference `file_id`:

- **Antigravity (`agy`):** Staged into each request's private temp workspace (mode `0600`, deleted immediately after completion) and inspected natively via `agy`'s built-in `read_file` (images, PDFs, audio, video, text). Small UTF-8 text/code files (≤ 64 KiB) are also inlined for single-turn speed.
- **Claude (`claude`):** Images (`png`/`jpeg`/`gif`/`webp`) and PDFs (`application/pdf`) are passed natively as Anthropic `image`/`document` content blocks on `stream-json` stdin (works with `--tools ""`); UTF-8 text files are inlined.
- **Codex (`codex`):** Images are passed natively via repeatable `-i <file>` flags; non-image artifacts are staged in the read-only request workspace; small UTF-8 text files are inlined.
- **OpenCode (`opencode`):** All staged attachments are passed natively via repeatable `-f <file>` flags.
- **Grok (`grok`):** Small image attachments (≤ 96 KiB JSON payload) use native ACP `--prompt-json` blocks under `--permission-mode dontAsk`; UTF-8 text files are inlined and larger files are staged in the request workspace.
- **Security:** Remote `http(s)://` URLs in `image_url`/`file_url`/`source.url` are rejected (`400`) to prevent SSRF inside private networks. Per-request caps default to `max_attachments_per_request: 16` and `max_attachment_bytes: 10 MiB`.

## Config reference

See `config.example.yaml` (local), `config.docker.example.yaml` (Docker, one agent and one chat model per CLI) and `config.full.example.yaml` (Docker, every model of every CLI, several Claude accounts, fallback lists).

| Key | Meaning |
|-----|---------|
| `server.host/port` | Bind address (default `127.0.0.1:8080`) |
| `server.request_body_limit_bytes` | Max HTTP body |
| `server.max_output_bytes` | Max CLI stdout |
| `server.kill_grace_seconds` | SIGTERM→SIGKILL grace (timeouts, client disconnects, and gateway shutdown: on SIGTERM running CLIs are killed and in-flight requests get a 503) |
| `server.queue_size` | Per-login wait queue before 429 |
| `server.debug_log_prompts` | If true, log prompts (off by default) |
| `server.api_key` | Optional bearer token (prefer `CLI_GATEWAY_API_KEY`) |
| `models.<id>.adapter` | `claude` \| `codex` \| `antigravity` \| `grok` \| `opencode` |
| `models.<id>.executable` | Binary name (looked up on `PATH`) or path; relative paths resolve against the config file's directory |
| `sandboxes.<name>.backend` | `bwrap` (fresh sandbox per request) or `none` |
| `sandboxes.<name>.executable` | bwrap binary (default `bwrap` on `PATH`) |
| `sandboxes.<name>.ro_binds` | Extra host paths mounted read-only at the same path (skipped when missing) |
| `sandboxes.<name>.env` | Extra env var names passed into the sandbox |
| `models.<id>.tools` | **Required.** `none` \| `read_only` \| `full`; the adapter maps it to its CLI's permission flags |
| `models.<id>.model` | CLI model name (its `--model` flag); unset = the CLI's default |
| `models.<id>.extra_args` | Extra CLI options (list), appended; only the adapter's allowlisted options are accepted |
| `models.<id>.extends` | Copy another model and override the keys set here |
| `models.<id>.sandbox` | Sandbox profile name (unset: spawn the CLI directly) |
| `models.<id>.account` | One of several logins of the same CLI; its login lives in `~/.cli-gateway/accounts/<account>` (needs a bwrap sandbox) |
| `x-*` (top level) | Ignored; use for YAML anchors shared by several models |
| `models.<id>: [a, b, ...]` | A [fallback list](#fallback-lists): other model ids tried in order when a login is out of quota |
| `server.fallback_cooldown_seconds` | How long a quota-refused fallback member is skipped when its CLI gave no reset time (default 300) |
| `models.<id>.credential_files` | Home-relative login files copied into the sandbox's private `$HOME` and back when refreshed (default: the adapter's) |
| `models.<id>.config_files` | Home-relative CLI config files copied in only, never back (default: the adapter's) |
| `models.<id>.allow_unsandboxed` | Allow `tools: full` without a sandbox (refused otherwise) |
| `models.<id>.timeout_seconds` | Subprocess timeout (default 300) |
| `models.<id>.max_concurrency` | Parallel runs per login (default 2); models with the same adapter, executable and account must agree |
| `models.<id>.working_directory` | cwd for the CLI (default: a fresh private temp dir per request, deleted afterwards; a configured dir is used as-is and never deleted) |
| `models.<id>.kill_grace_seconds` | Per-model override of `server.kill_grace_seconds` |
| `models.<id>.max_output_bytes` | Per-model override of `server.max_output_bytes` |

## Security notes

See [SECURITY.md](SECURITY.md) for the threat model and how to report vulnerabilities.

- Binds to localhost by default. Treat exposure as access to your AI subscriptions.
- **The CLIs are agents.** A prompt can make them read and write files and run commands as the gateway's user. The `none`/`read_only` levels are least-privilege (no auto-approve, Claude tools/MCP off, Codex read-only sandbox, agy deny-all permissions; see [docs/adapters.md](docs/adapters.md)). To give a model real tools, set `tools: full` and a `bwrap` sandbox ([Models, tools and sandboxes](#models-tools-and-sandboxes)); the gateway refuses `tools: full` without one. Keep untrusted input (scraped pages, emails, RSS) on tool-less models.
- When binding anything other than loopback (Docker sets `0.0.0.0`), set `CLI_GATEWAY_API_KEY` and publish ports only on `127.0.0.1` (`-p 127.0.0.1:8080:8080`) or a private network. Never `-p 8080:8080` on a public host.
- `sk-local` is a localhost-only LiteLLM default. Generate a real key (`echo "sk-$(openssl rand -hex 32)"`) before exposing LiteLLM.
- No shell interpolation; user content is never passed through a shell.
- Clients cannot choose executables or CLI flags.
- A CLI's stderr is logged redacted, not returned. Error responses carry the gateway's own message, or for CLI-reported errors (e.g. a usage limit) the CLI's short error text; login errors never include CLI output.
- Prompts are not logged unless `debug_log_prompts: true`.
- Token counts are never fabricated.

## Tests

```bash
pnpm test            # unit tests
pnpm run typecheck
pnpm run acceptance  # fixtures + LiteLLM (tests 1–7); needs uv, curl, Linux or macOS
```

On a machine with real authenticated CLIs:

```bash
cp config.example.yaml config.yaml
# ensure binaries are on PATH / set executable paths
scripts/acceptance.sh --real
```

Fixture mode uses `config.fixtures.yaml` and `tests/fixtures/fake-*.mjs`.

## Adapter details

See [docs/adapters.md](docs/adapters.md) for per-CLI argv, streaming, verification status, and auth error detection.

## Scripts

| Script | Description |
|--------|-------------|
| `pnpm run build` | `tsc` |
| `pnpm start` | Run `dist/index.js` |
| `pnpm test` | Vitest unit tests |
| `pnpm run lint` / `typecheck` | `tsc --noEmit` (no separate linter) |
| `pnpm run acceptance` | `scripts/acceptance.sh` |
| `make setup` / `start` / `stop` / `test-litellm` | Install CLIs+LiteLLM, run stack, probe LiteLLM |
| `make docker-build` / `docker-run` | Build / run the image (named volumes for CLI state) |
| `make compose-up` / `compose-down` | Gateway + LiteLLM via `compose.yaml` |

## Troubleshooting

- **`cli_not_found` (503):** the executable isn't on the gateway's `PATH`. Check `GET /health` (`status: degraded`, `missing: [...]`). In Docker, rebuild with `INSTALL_CLIS` or mount binaries at `/opt/cli-bin`.
- **`authentication_error` (401) from a model:** that CLI isn't logged in for the gateway's user/`HOME`. In Docker, see [Authenticating the CLIs](#authenticating-the-clis-in-a-container).
- **401 `Missing or invalid gateway API key`:** send `Authorization: Bearer $CLI_GATEWAY_API_KEY`. With compose, LiteLLM does this for you.
- **`rate_limit_error` (429):** either the login's subscription is out of quota (the message is the CLI's, e.g. "usage limit reached"; `Retry-After` says when it resets, if the CLI told), or the login's `max_concurrency` and `queue_size` are full (models with the same adapter, executable and account share them; raise them or retry). A [fallback list](#fallback-lists) moves on after a quota refusal, not after a full queue.
- **Gateway unreachable from another container:** it is bound to `127.0.0.1`. Set `CLI_GATEWAY_HOST=0.0.0.0` (the image already does).

## Contributing

Issues and pull requests are welcome. Run `pnpm run typecheck && pnpm test` (and ideally `pnpm run acceptance`) before opening a PR. Use pnpm only; `pnpm-lock.yaml` is the lockfile and npm/yarn lockfiles shouldn't be committed. Never commit credentials, `.env`, or CLI auth directories. CI runs gitleaks on every push.

## Disclaimer

This project isn't affiliated with Anthropic, OpenAI, xAI, Google or the OpenCode authors. You're responsible for using each CLI and subscription according to its terms of service.

## License

[MIT](LICENSE)
