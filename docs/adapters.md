# Adapter invocation reference

Research date: 2026-10-05, re-checked 2026-10-06 against the locally installed binaries
(`claude` 2.1.280, `codex-cli` 0.160.0, `grok` 1.0.30, `opencode` 2.0.20 (Homebrew), `agy` 1.2.17).
Validated 2026-10-06 with real logins inside the Docker image (linux/arm64): `claude` 2.1.292
(unauthenticated only), `codex-cli` 0.160.1, `opencode` 1.18.35, `grok` 1.0.46, `agy` 1.3.0.
Each answered "Reply with exactly: OK" with `OK` through the gateway (HTTP 200); codex and agy
were also checked with `stream: true`.
**Do not trust example flags without checking this file.** Each model declares `tools` (`none` | `read_only` | `full`) and optionally `model`; the adapter maps them to the flags below and always adds its protocol args. `extra_args` appends other CLI options, and flags the adapter reserves are refused at startup. API clients can never override any of them.

## Summary

| Adapter | Binary (default) | Status | Streaming | Least-privilege `tools` level | Attachments / files |
|---------|------------------|--------|-----------|--------------------------|---------------------|
| claude | `claude` | **VERIFIED** (`--help` + docs + live E2E) | Incremental JSONL (`stream-json` + partial messages) | `none`: all built-in tools disabled, MCP servers ignored | Native `image` + PDF `document` blocks on `stream-json` stdin; small UTF-8 text inlined |
| codex | `codex` | **VERIFIED** (`codex exec --help` + live E2E) | JSONL via `--json` | `read_only`: codex `read-only` sandbox (no `none`) | Native `-i <file>` for images; non-image files staged in `cwd`; small UTF-8 text inlined |
| antigravity | `agy` | **VERIFIED** (live E2E on `agy 1.5.24`) | Incremental `stream-json` NDJSON (`step_update.text_delta`) | `none`: deny-all `--settings` | Staged in request `cwd` and read natively via `read_file` (images, PDFs, audio, video, text); small UTF-8 text inlined |
| grok | `grok` | **VERIFIED** (`--help` + live E2E) | Incremental NDJSON (`streaming-json`) | `none`: `dontAsk`, unapproved tools are denied | Native ACP `--prompt-json` for images (≤ 96 KiB JSON); UTF-8 text inlined; larger files staged in `cwd` |
| opencode | `opencode` | **VERIFIED** (live E2E) | JSONL `--format json` (`text` events) | `full` only (no flag turns its tools off) | Native repeatable `-f <file>` flags for all staged attachments |

---

## Security defaults

The gateway runs CLIs unattended, on behalf of whoever can reach the endpoint. So the defaults
are least-privilege. Each CLI can still answer a plain chat prompt, but none of them
auto-approves tools that touch the host.

### Working directory

If a model sets no `working_directory`, **each request runs in a fresh private directory**
(`mkdtemp(os.tmpdir()/cli-gateway-XXXXXX)`, mode 0700). The gateway removes the directory after
the CLI exits. Earlier versions used the gateway's own cwd, which let agentic CLIs read or
modify the gateway's source and config.

Why a fresh directory per request instead of one shared `server.default_working_directory`:
nothing needs to be configured, nothing persists between requests, and one request (or client)
cannot read files that another request's CLI wrote. There is no config key to get wrong. Set
`models.<id>.working_directory` to run a model in a fixed directory on purpose. The gateway
uses that directory as given and never deletes it.

### Tool levels and the flags they map to

| CLI | `tools: full` (every tool auto-approved) | Restricted level |
|-----|-----------------------------------------|------------------|
| claude | `--dangerously-skip-permissions` | `none`: `--tools "" --strict-mcp-config` |
| codex | `--dangerously-bypass-approvals-and-sandbox` | `read_only`: `--sandbox read-only` (pins it even if `~/.codex/config.toml` says otherwise) |
| grok | `--always-approve` | `none`: `--permission-mode dontAsk` |
| opencode | no flag: its own permission config applies (its defaults let the tools run) | none offered: no flag turns its tools off |
| agy | `--dangerously-skip-permissions` | `none`: `--settings '{"permissions":{"deny":["command(*)","read_file(*)","write_file(*)","read_url(*)","execute_url(*)","mcp(*)"]}}' --disable-slash-commands` |

None of these flags can be set through `extra_args`: it only accepts each adapter's allowlist
(see "Extra CLI options" below). opencode `full` deliberately adds no `--auto` ("Auto-approve
permissions that are not explicitly denied"), so whatever the operator's opencode.json leaves at
"ask" is still not approved.

**agy needs the explicit deny list.** agy 1.5.24 runs its tools in print mode without asking even
when `--dangerously-skip-permissions` is absent: a plain chat prompt ran `id` and listed the
OAuth token directory. Deny beats allow and ask, so the default `--settings` blocks every tool
category; `--disable-slash-commands` stops prompt text from expanding slash commands and skills.
Choosing a model (`model:`) adds `--model` next to these settings and never replaces them.

To give a model real tools, set `tools: full` and run it in a `bwrap` sandbox (README "Models,
tools and sandboxes"). The gateway refuses `tools: full` on a model without one:

```yaml
sandboxes:
  isolated: { backend: bwrap }
models:
  grok-cli:
    adapter: grok
    executable: grok
    sandbox: isolated
    tools: full
```

## Unauthenticated output

Captured by running each installed CLI with `env -i`, a fresh empty `HOME` /
`CLAUDE_CONFIG_DIR` / `CODEX_HOME` / `XDG_*` from `mktemp -d`, and (except codex/opencode)
outbound network denied with `sandbox-exec`. None of these runs used real credentials. These
strings are recorded as fixtures in `tests/unit/adapter-auth.test.ts`.

| CLI | Observed (exit code) |
|-----|----------------------|
| claude | exit 1. stdout `{"type":"assistant","message":{"model":"<synthetic>","content":[{"type":"text","text":"Not logged in · Please run /login"}]},"error":"authentication_failed","is_api_error_message":true}`, then `{"type":"result","is_error":true,"result":"Not logged in · Please run /login",...}`. stderr is empty. |
| codex | exit 1 after ~10 retries. stdout `{"type":"error","message":"Reconnecting... 2/5 (unexpected status 401 Unauthorized: Missing bearer or basic authentication in header, url: wss://api.openai.com/v1/responses, ...)"}` … `{"type":"turn.failed","error":{"message":"unexpected status 401 Unauthorized: Missing bearer or basic authentication in header, ..."}}` |
| grok | exit 1. stdout `{"type":"error","message":"Not signed in. To authenticate without a browser, run:\n  grok login --device-code\n\nAlternatively, set the XAI_API_KEY environment variable or run `grok login` on a machine with a browser."}`. The same text goes to stderr, prefixed `Error: `. |
| agy | exit 1. stdout `{"event":"result","result":{"conversation_id":"","status":"ERROR","response":"","error":"authentication failed or timed out",...}}`. stderr `Error: authentication required. Run 'agy' to log in, then retry.` |
| opencode | No unauthenticated state: an empty home runs the anonymous default model. A provider with no credentials gives exit 1 and `{"type":"error","error":{"type":"provider.no-route","message":"Model unavailable: openai/gpt-5"}}`. The gateway maps that to `api_error` 502. Only `ProviderAuthError` / auth-pattern errors map to 401. |

All of these map to **HTTP 401, `type: authentication_error`**. The gateway returns a fixed
message that names the CLI and says how to log it in on the gateway host. The CLI's
stdout/stderr is never echoed to the client; stderr is only logged server-side, redacted.
Claude's synthetic "Not logged in" assistant message is suppressed, so it never reaches the
stream as model content. Codex fails fast on the first 401 instead of waiting out its retries.
Its transient `Reconnecting...` errors without a 401 are no longer treated as terminal.

The generic fallback (`mapProcessFailure`) checks output for auth patterns only when the exit
code is non-zero. A successful answer that happens to mention "401 Unauthorized" is not an error.

---

## claude — VERIFIED

- **Checked:** `@anthropic-ai/claude-code@2.1.289` `--help`; https://code.claude.com/docs/en/cli-reference ; https://code.claude.com/docs/en/headless. Default argv parsed by 2.1.280 (reaches the auth check).
- **Default argv:**
  ```
  claude -p --output-format stream-json --input-format stream-json --verbose --include-partial-messages --tools "" --strict-mcp-config
  ```
  `--tools ""` disables every built-in tool. `--strict-mcp-config` (with no `--mcp-config`) ignores user and project MCP servers.
- **Input:** stdin NDJSON user message:
  `{"type":"user","message":{"role":"user","content":[{"type":"text","text":"<prompt>"}]}}`
  The prompt is role-serialized (`[SYSTEM]…[USER]…`) and then wrapped as a single user text block.
- **Output parsing:**
  - `stream_event` → `event.delta.type == text_delta` → `delta.text`
  - `assistant` with `is_api_error_message` / `error` → never emitted; `authentication_failed` → 401
  - terminal `result` with `result` string / `is_error`
- **Limitations:** Requires Claude Code print mode.

## codex — VERIFIED

- **Checked:** `@openai/codex@0.160.0` `codex exec --help`; https://developers.openai.com/codex/noninteractive
- **Default argv:**
  ```
  codex exec --json --sandbox read-only --skip-git-repo-check -
  ```
  `--skip-git-repo-check` is required because the default working directory is a non-git temp dir. Without it, codex exits with `Not inside a trusted directory and --skip-git-repo-check was not specified.`
- **Input:** full prompt on stdin (`-` forces stdin as prompt).
- **Output parsing:** JSONL events. Handles `content` (fixtures), `item.agent_message` / nested `msg` shapes, `error` / `turn.failed` (`Reconnecting...` without a 401 is non-terminal), and `done` / `turn.completed`.
- **Docker:** plain chat works with `--sandbox read-only`. Under Docker's default seccomp profile, bubblewrap can't create a user namespace (`codex sandbox linux -- true` → `bwrap: No permissions to create a new namespace`), so every shell command the model attempts fails. For a chat gateway that is the safe outcome; `danger-full-access` is not needed.
- **Limitations:** The JSONL schema differs across Codex versions, so the parser is defensive. Progress may also appear on stderr; it is logged redacted and not returned to clients.

## antigravity — VERIFIED

- **Checked:** `agy --help` (1.2.17, 1.3.0), unauthenticated runs (1.2.17) and real chat, plain and streamed, on 1.3.0 in Docker; https://antigravity.google/docs/cli/headless/
- **Argv for `tools: none`** (policy args first, then the protocol args the adapter always adds):
  ```
  agy --settings '{"permissions":{...deny every tool...}}' --disable-slash-commands \
      --output-format stream-json --input-format stream-json -p=
  ```
  Checked on 1.5.24: without the deny list, print mode runs `run_command`/`read_file`/`write_file` unasked.
  `-p`/`--print` is a string flag. A bare `-p` followed by another flag fails with `Error: -p took "--output-format" as its prompt`. The empty attached value plus `--input-format stream-json` sends the turn on stdin.
- **Input:** one stdin NDJSON line keyed by `event`:
  `{"event":"user","message":{"content":[{"type":"text","text":"<prompt>"}]}}`
  The Claude-style `{"type":"user",...}` shape is rejected by 1.3.0 with `stream input message is missing the "event" field` (exit 1, mapped to 502).
- **Output parsing:** `{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"..."}}` → incremental deltas (tool steps ignored); terminal `{"event":"result","result":{status,response,error}}` (its `response` is used only if no deltas arrived; `status: ERROR` / auth error → 401 or 502). Best-effort `stream_event`, `assistant`/`message`, `content` (fixtures) and `error` shapes are still accepted.
- **Auth:** the file token `~/.gemini/antigravity-cli/antigravity-oauth-token` is read and refreshed in place on Linux (1.3.0); no `settings.json` is needed for the default model. The known 1.3.0 file-token read-back issue did not reproduce here.
- **Hardening option:** `agy --sandbox` ("terminal restrictions"), or `--settings '{"permissions":{"allow":[],"ask":[],"deny":["command(*)","read_file(*)","write_file(*)","read_url(*)","execute_url(*)","mcp(*)"]}}'` to block all tool categories. When `read_file(*)` is present in `--settings` `permissions.deny`, `AntigravityAdapter` keeps `read_file(*)` denied on text-only and inline-text requests, and for requests with staged binary/media attachments automatically replaces `read_file(*)` for that invocation only with a complement path deny-list blocking every sibling directory outside the request's private `.cli-gateway-attachments` directory (plus an explicit `read_file(<stagingDir>)` allow rule).

## grok — VERIFIED

- **Checked:** `grok --help` (1.0.30); https://docs.x.ai/build/cli/headless-scripting
- **Default argv:**
  ```
  grok --prompt-file /dev/stdin --output-format streaming-json --permission-mode dontAsk
  ```
- **Input:** prompt text on stdin via `--prompt-file /dev/stdin`, which keeps the prompt out of argv and the process list. grok opens that path rather than reading fd 0, and on Linux Node's stdio pipes are socketpairs, which `/dev/stdin` can't open (`Failed to read '/dev/stdin': No such device or address (os error 6)`). The adapter therefore sets `stdinAsFile`: the runner writes the prompt to a 0600 temp file, opens it, unlinks it, and passes that fd as the child's stdin. (macOS was unaffected.)
- **Output parsing:** NDJSON `type=text` (`data` or `text` field), terminal `type=end`, `type=error`.
- **Permissions:** `dontAsk` never prompts. A tool call not pre-approved by an `--allow` rule is denied, so plain chat still works. The previous default, `--always-approve`, ran shell and edit tools unattended; it is now `tools: full`, which needs a sandboxed model. Other options: `--disable-web-search`, `--no-subagents`, `--deny <rule>`, `--sandbox <profile>`. The `read-only`/`strict`/`workspace` sandbox profiles refused to start on this macOS host (`runtime-socket deny resolution failed: ... /run/docker.sock: endpoint is a symlink`), so none is enabled by default.

## opencode — VERIFIED

- **Checked:** `opencode run --help` (1.18.35 from npm `opencode-ai` / GitHub releases; 2.0.20 from Homebrew); real chat on 1.18.35 in Docker; https://opencode.ai/docs/cli/
- **Default argv:**
  ```
  opencode run --format json <prompt>
  ```
  `--standalone` is **not** in the default: 1.18.x (what `make setup` and the Docker image install) rejects it and prints usage (exit 1). 1.x `run` already starts its own in-process server. The Homebrew 2.0.x build attaches to a shared background service by default and hung with an empty home; for it, set `extra_args: ["--standalone"]`.
- **Input:** prompt as the final argv element (there is no documented stdin prompt mode), appended after `run --format json`, the policy args (`--model`, `extra_args`) and any `-f <file>` flags. The serialized prompt starts with `[ROLE]`, so it can't be parsed as a flag, and `spawn({shell:false})` keeps it injection-safe. It is also written to stdin for fixtures.
- **Model:** without `--model`, opencode picks its default for the logged-in providers. With a z.ai coding plan that was a model the plan didn't include, giving 502 `Your current subscription plan does not yet include access to ...` after ~75 s of retries. Pin a model with `model: PROVIDER/MODEL` (`opencode models` lists them).
- **Output parsing:** JSONL `type=text` with `part.text`; `step_finish` with `reason=stop`; `error`, in both the v1 (`error.data.message`) and v2 (`error.message`) shapes.
- **Limitations:** The prompt appears in argv (length limits, visible in `ps`).

---

## Extra CLI options

There is no argv override: each adapter owns its protocol args (prompt delivery, output format)
and the flags for each `tools` level. `extra_args` appends options from the adapter's allowlist
(`extraArgs` in `src/adapters/`), after the policy args:

```yaml
models:
  grok-cli:
    adapter: grok
    executable: /usr/local/bin/grok
    tools: none
    extra_args: ["--disable-web-search", "--reasoning-effort", "high"]
```

Anything not on the list is refused at startup. A denylist of "dangerous" flags was tried and
missed real spellings each CLI accepts: agy parses Go-style single-dash flags (`-settings`, last
one wins), grok takes `--allowedTools` as an alias of `--allow`, claude takes kebab-case
`--allowed-tools`, and codex (clap) reads `-c=key=value`. Prompt delivery follows each
adapter's `buildInvocation`: stdin for most adapters; for OpenCode the prompt is the last argv
element.

| adapter | allowed `extra_args` |
|---|---|
| claude | `--effort <level>`, `--append-system-prompt <text>`, `--max-budget-usd <amount>` |
| codex | `-c`/`--config <key=value>` for `model_reasoning_effort`, `model_reasoning_summary`, `model_verbosity`; `--ephemeral` |
| antigravity | `--effort <level>`, `--print-timeout <duration>` |
| grok | `--reasoning-effort <level>`, `--max-turns <n>`, `--disable-web-search`, `--no-subagents` |
| opencode | `--standalone`, `--log-level <level>` |

