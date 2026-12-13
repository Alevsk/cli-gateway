# Security Policy

## Reporting a vulnerability

Report vulnerabilities privately through GitHub: the repository's **Security**
tab → **Report a vulnerability** (private vulnerability reporting). Please
don't open a public issue for a vulnerability. Don't paste working
credentials, tokens or other secrets into the report; describe where they
leak instead. Include steps to reproduce and the affected commit. Expect an
initial response within a week.

## Threat model

cli-gateway turns HTTP requests into runs of locally authenticated AI CLIs
(Claude Code, Codex, Grok, OpenCode, Antigravity). Treat access to the gateway
as access to those subscriptions **and** to whatever the agents can do:

- The CLIs are agents. They can read and write files and run commands in their
  working directory, as the gateway's user, with the gateway's credentials.
  Each model declares `tools: none | read_only | full`; the restricted levels
  avoid auto-approve and deny tools (see docs/adapters.md). Models with
  `tools: full` must run in a `bwrap` sandbox
  (fresh namespaces, private $HOME with only that CLI's login, gateway code,
  config and env hidden) or the gateway refuses to start, unless the model
  sets `allow_unsandboxed: true`, which is at your own risk. In the Docker
  image started with `--cap-add NET_ADMIN`, an egress filter keeps agents off
  private networks; sandboxed agent models refuse to start without it (or
  without an API key) unless `CLI_GATEWAY_EGRESS_FILTER=off`. A sandboxed agent
  can still read and exfiltrate the one login it runs on: keep untrusted input
  (scraped pages, emails) on tool-less models. Without a `working_directory`,
  each request runs in a fresh private temp dir. If you set one, use a
  dedicated scratch directory, never `$HOME` or a repository.
- The gateway binds `127.0.0.1` by default. When it binds anything else
  (e.g. `0.0.0.0` in Docker), set `CLI_GATEWAY_API_KEY` and keep published
  ports on `127.0.0.1` or a private network.
- The LiteLLM `sk-local` master key is a localhost-only default. Use a strong
  `LITELLM_MASTER_KEY` before exposing LiteLLM anywhere.
- In Docker, mount only the CLIs' own auth/config directories, never your whole
  home directory. Don't bake credentials into images.

In scope: command/argument injection into spawned CLIs, auth bypass of
`CLI_GATEWAY_API_KEY`, secrets leaking into logs or HTTP responses.
Out of scope: what an authorized caller makes an agent do inside its configured
working directory; vulnerabilities in the upstream CLIs themselves.
