# Authenticating the CLIs

The gateway never logs in for you: each CLI keeps its own login (OAuth tokens or API keys), and
the gateway runs that CLI on its behalf. Log each CLI in once, as the user the gateway runs as.
After that the CLIs refresh their tokens themselves, and for sandboxed models the gateway copies
refreshed tokens back after every request.

Until a CLI is logged in, its models answer **401 `authentication_error`** with a hint on how to
log in. Nothing else breaks: other models keep working.

## Quick reference

| CLI | Login command | What you do | Login state (home-relative) | Env-var alternative |
|---|---|---|---|---|
| claude | `claude auth login` | Open the printed claude.ai URL, sign in, paste the code back | `.claude/.credentials.json` (with `CLAUDE_CONFIG_DIR=~/.claude`) | `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`) or `ANTHROPIC_API_KEY` |
| codex | `codex login --device-auth` | Open the printed URL, enter the one-time code (expires in 15 min) | `.codex/auth.json` | `CODEX_API_KEY` / `OPENAI_API_KEY` |
| grok | `grok login --device-auth` | Open the printed URL, confirm the code | `.grok/auth.json` | `XAI_API_KEY` |
| opencode | `opencode auth login` | Pick a provider in the menu (type to search, e.g. `z.ai`), paste its API key | `.local/share/opencode/auth.json` | Provider keys, e.g. `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` |
| agy | `agy` (first run) | Open the printed URL, sign in, paste the code back | `.gemini/antigravity-cli/antigravity-oauth-token` | `GEMINI_API_KEY` plus `{"modelProvider":"gemini"}` in `settings.json` |

Device-code and paste-back flows work over SSH and inside containers: the CLI prints a URL, you
open it in a browser on your own machine.

## `cli-gateway-login <model-id>`

Instead of remembering each CLI's command, log in **by model id**:

```bash
cli-gateway-login <model-id>
```

It reads the gateway config, runs that model's CLI login command with the right `HOME` (and, for
claude, `CLAUDE_CONFIG_DIR`), so the login lands exactly where the gateway reads it, including a
model's [account](#several-accounts-of-one-cli). It prints which models share that login and,
when it ends, which login files it found:

```text
Logging in claude account 'work' (login state: /home/node/.cli-gateway/accounts/work).
Models using this login: work/opus, work/opus:chat, work/sonnet, work/sonnet:chat

...the CLI's own login flow...

Login files present: .claude/.credentials.json
```

One login per CLI (or per account) is enough: every model id of that login shares it. Passing
a [fallback list](../README.md#fallback-lists) id prints its members instead; log those in.

`cli-gateway-login` is installed in the Docker image. From a source checkout, build first and
run `node dist/login.js [--config config.yaml] <model-id>`.

## Where to run it

### Gateway running directly on a host

Log in as the user that runs the gateway, with each CLI's own command or by model id:

```bash
claude auth login                 # or: node dist/login.js claude-cli
codex login --device-auth
grok login --device-auth
opencode auth login
agy
```

On macOS, Claude Code keeps its token in the Keychain; that works for a gateway running on the
same Mac. Several accounts of one CLI need a bwrap sandbox, so Linux (or the Docker image).

### Docker Compose

```bash
docker compose exec -it -u node gateway cli-gateway-login <model-id>
# or the CLI directly:
docker compose exec -it -u node gateway codex login --device-auth
```

### Plain Docker or Podman

```bash
docker exec -it -u node cli-gateway cli-gateway-login <model-id>
podman exec -it --user node cli-gateway cli-gateway-login <model-id>
```

**Always log in as `node`** (`-u node` / `--user node`). The container starts as root to load the
egress filter, and a root login writes files the gateway (uid 1000) can't read. The entrypoint
re-owns `/home/node` on the next start as a safety net.

### Remote host over SSH

Add `-t` so the login gets a terminal, then run the same command on the host:

```bash
ssh -t user@gateway-host docker exec -it -u node cli-gateway cli-gateway-login <model-id>
ssh -t user@gateway-host podman exec -it --user node cli-gateway cli-gateway-login <model-id>
```

Open the printed URL (or device-code page) in your local browser and paste the code back into
the same terminal. Without `-t`, interactive prompts (claude's paste-back, opencode's menu) can't
read your input and the login appears to hang.

To log everything in after a first deploy, run one command per login, for example:

```bash
for id in agy/gemini-4-neon-medium work/opus personal/opus codex/gpt-6.2-sol grok/grok-4.7; do
  ssh -t user@gateway-host docker exec -it -u node cli-gateway cli-gateway-login "$id"
done
```

## Several accounts of one CLI

Models with `account: <name>` use their own login, stored under
`~/.cli-gateway/accounts/<name>` (in the image: `/home/node/.cli-gateway/accounts/<name>`;
persist `/home/node/.cli-gateway` in a volume). Log each account in through any of its model ids:

```bash
docker exec -it -u node cli-gateway cli-gateway-login work/opus
docker exec -it -u node cli-gateway cli-gateway-login personal/opus
```

Each login opens the provider's sign-in page. **Sign in to the right account each time**: use a
separate browser profile or a private window per account, otherwise the browser's current
session logs every account in as the same user. See the README,
"[Several accounts of one CLI](../README.md#several-accounts-of-one-cli)".

## Persisting logins

Logins must survive container restarts and image rebuilds, and the CLIs must be able to rewrite
them (they refresh tokens in place), so mount **writable directories** (named volumes or bind
mounts), never single files (an atomic rename can't replace a bind-mounted file):

| CLI | Directory in the image |
|---|---|
| claude | `/home/node/.claude` |
| codex | `/home/node/.codex` |
| grok | `/home/node/.grok` |
| opencode | `/home/node/.config/opencode`, `/home/node/.local/share/opencode` |
| agy | `/home/node/.gemini/antigravity-cli` |
| accounts (`account:` models) | `/home/node/.cli-gateway` |

`compose.yaml` declares a named volume for each.

## Using an existing login instead

**Env vars.** Set the variables from the quick reference in `.env` (git-ignored, never sent to
the Docker build context). An empty value can shadow a stored login, so leave unused ones unset.
Sandboxed models receive only each adapter's credential variables (and those listed in
`sandboxes.<name>.env`); the gateway's own secrets (`CLI_GATEWAY_API_KEY`, `LITELLM_*`) never
reach a CLI.

**Copy a token file into a volume** (logins made on another machine). Claude on macOS keeps its
token in the Keychain, so for claude use `claude setup-token` or log in inside the container.
The other CLIs keep a token file:

| CLI | Host file | Volume (compose name) → path in volume |
|---|---|---|
| codex | `~/.codex/auth.json` | `cli-gateway_codex` → `auth.json` |
| grok | `~/.grok/auth.json` | `cli-gateway_grok` → `auth.json` |
| opencode | `~/.local/share/opencode/auth.json` | `cli-gateway_opencode-data` → `auth.json` |
| agy | `~/.gemini/antigravity-cli/antigravity-oauth-token` | `cli-gateway_agy` → `antigravity-oauth-token` |

```bash
# Example for codex; the image is only used for cp/chown. Nothing is printed.
# chown -R matters: a new volume is root-owned, and the CLI (uid 1000) must be
# able to write sessions and refreshed tokens there.
docker run --rm --user 0 --entrypoint /bin/bash \
  -v "$HOME/.codex/auth.json:/src/auth.json:ro" -v cli-gateway_codex:/dst \
  cli-gateway:local -c 'cp /src/auth.json /dst/auth.json && chmod 600 /dst/auth.json && chown -R 1000:1000 /dst'
```

Don't mount a Mac's CLI state directories wholesale: they hold macOS binaries and large local
databases. A copied login is a second session of the same account: if the provider rotates
refresh tokens, one of the two copies can get signed out. Logging in inside the container avoids
sharing a session. **Linux hosts** can bind their existing directories instead (see the comments
in `compose.yaml`); they must be readable and writable by uid 1000.

## Check a login

```bash
curl -s http://127.0.0.1:8080/v1/chat/completions \
  -H "Authorization: Bearer $CLI_GATEWAY_API_KEY" -H "Content-Type: application/json" \
  -d '{"model":"<model-id>","messages":[{"role":"user","content":"Reply with exactly: OK"}]}'
```

Use a tool-less (`:chat`) model id for checks. Responses you may see:

- **200 with `OK`**: logged in.
- **401 `authentication_error`**: not logged in (or the login expired). Run `cli-gateway-login`
  again for that model.
- **429 `rate_limit_error`** naming the CLI's usage limit: logged in, but that account's quota
  is used up. A [fallback list](../README.md#fallback-lists) moves on to its next model.

## Troubleshooting

- **The login seems to hang.** It's waiting for input: claude and agy wait for the pasted code,
  opencode's provider menu waits for you to type a search (e.g. `z.ai`) and pick with the arrow
  keys. Over SSH, make sure you passed `-t` and `-it`.
- **A login left running after a dropped connection.** It keeps waiting inside the container.
  Find and stop it: `docker top cli-gateway` shows it; `docker exec -u node cli-gateway sh -c 'kill <pid>'`.
- **Files owned by root.** You logged in without `-u node`. Restart the container (the entrypoint
  re-owns `/home/node`) and log in again as `node`.
- **Every account logs in as the same user.** The browser reused its session; sign out or use a
  separate browser profile per account.
