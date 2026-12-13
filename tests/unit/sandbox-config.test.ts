import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ConfigError, loadConfig } from "../../src/config/load.js";
import { ModelRegistry } from "../../src/config/models.js";

let dir: string;
let n = 0;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-gateway-sbcfg-"));
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function write(yamlText: string): string {
  const p = path.join(dir, `c${n++}.yaml`);
  fs.writeFileSync(p, yamlText);
  return p;
}

const load = (yamlText: string) => loadConfig(write(yamlText), {});

/** The list of problems a config is rejected with. */
function problems(yamlText: string): string[] {
  try {
    load(yamlText);
  } catch (err) {
    if (err instanceof ConfigError) return err.problems;
    throw err;
  }
  throw new Error("config was accepted");
}

const SANDBOXED = `
sandboxes:
  isolated:
    backend: bwrap
models:
  agy-cli:
    adapter: antigravity
    executable: agy
    sandbox: isolated
    tools: full
    extra_args: ["--effort", "high"]
    timeout_seconds: 120
    max_concurrency: 1
  agy-chat:
    extends: agy-cli
    tools: none
  agy-chat-default-effort:
    extends: agy-chat
    extra_args: null
`;

describe("config: sandboxes and extends", () => {
  it("parses sandbox profiles and resolves them onto models", () => {
    const cfg = load(SANDBOXED);
    expect(cfg.sandboxes.isolated).toEqual({ backend: "bwrap" });
    expect(cfg.models["agy-cli"]!.sandbox).toBe("isolated");
    expect(cfg.models["agy-cli"]!.sandbox_config?.backend).toBe("bwrap");
    expect(cfg.models["agy-cli"]!.tools).toBe("full");
  });

  it("extends inherits every key; the child's keys win", () => {
    const chat = load(SANDBOXED).models["agy-chat"]!;
    expect(chat).toMatchObject({
      adapter: "antigravity",
      executable: "agy",
      tools: "none",
      timeout_seconds: 120,
      max_concurrency: 1,
      extra_args: ["--effort", "high"],
    });
    expect(chat.sandbox_config?.backend).toBe("bwrap");
  });

  it("an explicit null in a child clears the inherited value", () => {
    expect(load(SANDBOXED).models["agy-chat-default-effort"]!.extra_args).toBeUndefined();
  });

  it("resolves multi-level extends regardless of declaration order", () => {
    const cfg = load(`
models:
  c:
    extends: b
    max_concurrency: 3
  b:
    extends: a
    timeout_seconds: 50
  a:
    adapter: claude
    executable: claude
    tools: none
    max_concurrency: 3
`);
    expect(cfg.models.c).toMatchObject({ adapter: "claude", timeout_seconds: 50, max_concurrency: 3 });
  });

  it("rejects extends cycles and unknown bases", () => {
    expect(problems(`models:\n  a:\n    extends: b\n  b:\n    extends: a\n`)).toEqual([
      "models.a.extends: cycle a -> b -> a",
    ]);
    expect(
      problems(`models:\n  a:\n    extends: nope\n    adapter: claude\n    executable: claude\n    tools: none\n`),
    ).toEqual(["models.a.extends: unknown model 'nope'"]);
  });

  it("sandbox: null in a child clears an inherited sandbox", () => {
    const cfg = load(`
sandboxes:
  isolated: { backend: bwrap }
models:
  a:
    adapter: claude
    executable: claude
    tools: none
    sandbox: isolated
  b:
    extends: a
    sandbox: null
`);
    expect(cfg.models.b!.sandbox).toBeUndefined();
    expect(cfg.models.b!.sandbox_config).toBeUndefined();
  });

  it("rejects unknown sandbox references and backends", () => {
    expect(
      problems(`models:\n  a:\n    adapter: claude\n    executable: claude\n    tools: none\n    sandbox: nope\n`),
    ).toEqual(["models.a.sandbox: unknown sandbox 'nope' (no 'sandboxes' are defined)"]);
    expect(
      problems(
        `sandboxes:\n  s:\n    backend: firecracker\nmodels:\n  a:\n    adapter: claude\n    executable: claude\n    tools: none\n`,
      )[0],
    ).toMatch(/^sandboxes\.s\.backend: /);
  });
});

describe("config: strict schema", () => {
  it("rejects unknown keys at every level instead of ignoring them", () => {
    expect(
      problems(`
servr: {}
server:
  prot: 1
sandboxes:
  s: { backend: bwrap, ro_bind: [] }
models:
  a:
    adapter: claude
    executable: claude
    tools: none
    sandox: s
`).sort(),
    ).toEqual([
      "models.a.sandox: unknown key",
      "sandboxes.s.ro_bind: unknown key",
      "server.prot: unknown key",
      "servr: unknown key",
    ]);
  });

  it("points removed keys at their replacements", () => {
    const out = problems(`
models:
  a:
    adapter: claude
    executable: claude
    flags: ["--dangerously-skip-permissions"]
    args: ["-p"]
`);
    expect(out).toContain(
      "models.a.flags: `flags` was removed: set `tools` (none | read_only | full), `model`, and `extra_args` for any other CLI options",
    );
    expect(out.some((p) => p.startsWith("models.a.args: `args` was removed"))).toBe(true);
  });

  it("type-checks values instead of passing strings through", () => {
    const out = problems(`
server:
  port: "not-a-port"
  queue_size: "lots"
models:
  a:
    adapter: claude
    executable: claude
    tools: none
    timeout_seconds: "300"
    max_concurrency: 0
    extra_args: "--effort high"
`);
    expect(out.map((p) => p.split(":")[0]).sort()).toEqual([
      "models.a.extra_args",
      "models.a.max_concurrency",
      "models.a.timeout_seconds",
      "server.port",
      "server.queue_size",
    ]);
  });

  it("reports every problem at once, across models", () => {
    const out = problems(`
models:
  a:
    adapter: claude
    executable: claude
  b:
    adapter: codex
    executable: codex
    tools: none
  c:
    adapter: opencode
    executable: opencode
    tools: full
`);
    expect(out).toEqual([
      "models.a.tools: is required (none | read_only | full), on this model or one it extends",
      "models.b.tools: the codex adapter cannot enforce 'none' (supported: read_only, full)",
      expect.stringMatching(/^models\.c\.tools: 'full' auto-approves every tool but the model has no sandbox/),
    ]);
  });

  it("names the config file and lists each problem on its own line", () => {
    const file = write(`models:\n  a:\n    adapter: nope\n    executable: x\n    tools: none\n`);
    expect(() => loadConfig(file, {})).toThrow(
      new RegExp(`^Invalid config ${file.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}:\n  - models\\.a\\.adapter: `),
    );
  });

  it("requires at least one model", () => {
    expect(problems(`models: {}\n`)).toEqual(["models: define at least one model"]);
  });
});

describe("config: tools, model and extra_args", () => {
  const model = (extra: string) =>
    load(`
sandboxes:
  isolated: { backend: bwrap }
  off: { backend: none }
models:
  m:
    adapter: antigravity
    executable: agy
${extra}
`).models;

  it("refuses tools: full without a sandbox (backend none counts as none)", () => {
    expect(() => model(`    tools: full`)).toThrow(/models\.m\.tools: 'full' auto-approves every tool/);
    expect(() => model(`    tools: full\n    sandbox: off`)).toThrow(/no sandbox/);
  });

  it("allows tools: full in a bwrap sandbox, or with allow_unsandboxed", () => {
    expect(() => model(`    tools: full\n    sandbox: isolated`)).not.toThrow();
    expect(() => model(`    tools: full\n    allow_unsandboxed: true`)).not.toThrow();
  });

  it("tools: none needs no sandbox", () => {
    expect(() => model(`    tools: none`)).not.toThrow();
  });

  it("choosing a model never changes the tool policy (agy stays denied)", () => {
    const models = model(`    tools: none\n    model: claude-sonnet-5-5-medium`);
    const reg = new ModelRegistry(models, 4);
    expect(reg.sandboxedAgentIds()).toEqual([]);
    const { args } = reg.get("m").adapter.buildInvocation(
      { model: "m", messages: [{ role: "user", content: "hi" }], stream: false },
      models.m!,
    );
    expect(args[0]).toBe("--settings");
    expect(args).toContain("--model");
    expect(args).not.toContain("--dangerously-skip-permissions");
  });

  it("refuses extra_args the adapter doesn't allow, pointing at the tools/model keys", () => {
    expect(() => model(`    tools: none\n    extra_args: ["--dangerously-skip-permissions"]`)).toThrow(
      /models\.m\.extra_args: '--dangerously-skip-permissions' is not an option the antigravity adapter allows \(allowed: --effort, --print-timeout\)\. Tool permissions come from `tools`, the model from `model`/,
    );
    // agy parses Go-style single-dash flags: a later -settings would replace the deny-all policy.
    expect(() => model(`    tools: none\n    extra_args: ["-settings={}"]`)).toThrow(/not an option/);
    expect(() => model(`    tools: none\n    extra_args: ["--model", "x"]`)).toThrow(/not an option/);
    expect(() => model(`    tools: none\n    extra_args: ["--effort", "high"]`)).not.toThrow();
  });

  it("sandboxedAgentIds lists only sandboxed models with tools: full", () => {
    const reg = new ModelRegistry(
      load(`
sandboxes:
  isolated: { backend: bwrap }
models:
  agent:
    adapter: antigravity
    executable: agy
    sandbox: isolated
    tools: full
  chat:
    extends: agent
    tools: none
`).models,
      4,
    );
    expect(reg.sandboxedAgentIds()).toEqual(["agent"]);
  });

  it("refuses models of one login that declare different concurrency", () => {
    expect(
      problems(`
models:
  a:
    adapter: claude
    executable: claude
    tools: none
    max_concurrency: 1
  b:
    extends: a
    max_concurrency: 2
`),
    ).toEqual([
      "models.b.max_concurrency: 2 conflicts with models.a (1); models with the same adapter, executable and account share one login and one concurrency limit, so they must declare the same value",
    ]);
  });

  it("says when the conflicting value is the default nobody wrote", () => {
    expect(
      problems(`
models:
  a:
    adapter: claude
    executable: claude
    tools: none
    max_concurrency: 4
  b:
    adapter: claude
    executable: claude
    tools: none
`)[0],
    ).toMatch(/^models\.b\.max_concurrency: 2 \(the default\) conflicts with models\.a \(4\)/);
  });

  it("treats a bare name and its PATH location as one login", () => {
    const bin = fs.mkdtempSync(path.join(dir, "bin-"));
    fs.writeFileSync(path.join(bin, "claude"), "#!/bin/sh\n", { mode: 0o755 });
    const oldPath = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${oldPath ?? ""}`;
    try {
      expect(
        problems(`
models:
  a:
    adapter: claude
    executable: claude
    tools: none
    max_concurrency: 1
  b:
    adapter: claude
    executable: ${path.join(bin, "claude")}
    tools: none
    max_concurrency: 3
`)[0],
      ).toMatch(/^models\.b\.max_concurrency: 3 conflicts with models\.a \(1\)/);
    } finally {
      process.env.PATH = oldPath;
    }
  });

  it("reports a bad CLI_GATEWAY_PORT together with an invalid server block", () => {
    const file = write(`server:\n  queue_size: -1\nmodels:\n  a:\n    adapter: claude\n    executable: claude\n    tools: none\n`);
    let out: string[] = [];
    try {
      loadConfig(file, { CLI_GATEWAY_PORT: "nope" });
    } catch (err) {
      out = (err as ConfigError).problems;
    }
    expect(out.map((p) => p.split(":")[0])).toEqual(["server.queue_size", "CLI_GATEWAY_PORT must be an integer between 1 and 65535 (got 'nope')"]);
  });
});

describe("config: accounts", () => {
  const ACCOUNTS = `
sandboxes:
  isolated: { backend: bwrap }
models:
  work/opus:
    adapter: claude
    executable: claude
    tools: full
    sandbox: isolated
    account: claude-work
    model: opus
    max_concurrency: 1
  work/sonnet:
    extends: work/opus
    model: sonnet
  home/opus:
    extends: work/opus
    account: claude-home.2
    max_concurrency: 2
  default:
    extends: work/opus
    account: null
    max_concurrency: 3
`;

  it("each account is its own login: own limiter, own max_concurrency", () => {
    const reg = new ModelRegistry(load(ACCOUNTS).models, 4);
    expect(reg.get("work/sonnet").limiter).toBe(reg.get("work/opus").limiter);
    expect(reg.get("home/opus").limiter).not.toBe(reg.get("work/opus").limiter);
    expect(reg.get("default").limiter).not.toBe(reg.get("work/opus").limiter);
  });

  it("needs a bwrap sandbox", () => {
    expect(
      problems(`models:\n  a:\n    adapter: claude\n    executable: claude\n    tools: none\n    account: work\n`),
    ).toEqual([
      "models.a.account: needs a bwrap sandbox ('sandbox: <name>'); the account's login is copied into the sandbox's private home, and without one the CLI would use the gateway user's own login",
    ]);
  });

  it.each(["../x", "a/b", ".hidden", ""])("rejects account name %j", (name) => {
    const out = problems(`
sandboxes:
  isolated: { backend: bwrap }
models:
  a:
    adapter: claude
    executable: claude
    tools: none
    sandbox: isolated
    account: ${JSON.stringify(name)}
`);
    expect(out[0]).toMatch(/^models\.a\.account: /);
  });
});

describe("config: x- extension keys", () => {
  it("are ignored at the top level, so YAML anchors can hold shared settings", () => {
    const cfg = load(`
x-agent: &agent
  adapter: grok
  executable: grok
  tools: full
  sandbox: isolated
  max_concurrency: 1
sandboxes:
  isolated: { backend: bwrap }
models:
  grok/grok-4.7: { <<: *agent, model: grok-4.7 }
  grok/grok-4.7:chat: { <<: *agent, model: grok-4.7, tools: none }
`);
    expect(Object.keys(cfg.models)).toEqual(["grok/grok-4.7", "grok/grok-4.7:chat"]);
    expect(cfg.models["grok/grok-4.7:chat"]).toMatchObject({ model: "grok-4.7", tools: "none", sandbox: "isolated" });
  });

  it("only at the top level", () => {
    expect(
      problems(`models:\n  a:\n    adapter: grok\n    executable: grok\n    tools: none\n    x-note: hi\n`),
    ).toEqual(["models.a.x-note: unknown key"]);
  });
});

describe("config: fallback lists", () => {
  const BASE = `
sandboxes:
  isolated: { backend: bwrap }
x-chat: &chat { tools: none, sandbox: isolated, max_concurrency: 1 }
models:
  agy/gemini:chat:   { <<: *chat, adapter: antigravity, executable: agy, model: gemini-4-neon-medium }
  agy/claude:chat:   { <<: *chat, adapter: antigravity, executable: agy, model: claude-sonnet-5-5-medium }
  claude-a/sonnet:chat: { <<: *chat, adapter: claude, executable: claude, account: a, model: sonnet }
  grok/agent:        { tools: full, sandbox: isolated, adapter: grok, executable: grok, max_concurrency: 1 }
`;

  it("a list entry is an ordered fallback list of other models", () => {
    const cfg = load(`${BASE}  n8n-chat: [agy/gemini:chat, agy/claude:chat, claude-a/sonnet:chat]\n`);
    expect(cfg.fallbacks).toEqual({ "n8n-chat": ["agy/gemini:chat", "agy/claude:chat", "claude-a/sonnet:chat"] });
    const reg = new ModelRegistry(cfg.models, 4, cfg.fallbacks);
    expect(reg.listIds()[0]).toBe("n8n-chat");
    expect(reg.resolve("n8n-chat").map((t) => t.id)).toEqual(["agy/gemini:chat", "agy/claude:chat", "claude-a/sonnet:chat"]);
    expect(reg.resolve("grok/agent").map((t) => t.id)).toEqual(["grok/agent"]);
    expect(reg.has("n8n-chat")).toBe(true);
  });

  it("members must share one tools level (a fallback never changes what the model may do)", () => {
    expect(problems(`${BASE}  mixed: [agy/gemini:chat, grok/agent]\n`)).toEqual([
      "models.mixed: members must share one tools level, so a fallback never changes what the model may do (agy/gemini:chat: none, grok/agent: full)",
    ]);
  });

  it("members must share one sandbox and set no working_directory", () => {
    const out = problems(`${BASE}  plain: { tools: none, adapter: grok, executable: grok, max_concurrency: 1 }
  wd: { <<: *chat, adapter: codex, executable: codex, tools: none, working_directory: /tmp }
  l1: [agy/gemini:chat, plain]
`);
    expect(out).toContain("models.l1: members must share one sandbox (agy/gemini:chat: isolated, plain: (none))");
    expect(out.some((p) => p.startsWith("models.wd.tools: the codex adapter cannot enforce 'none'"))).toBe(true);
  });

  it("rejects unknown, duplicate and nested members, empty lists and extends of a list", () => {
    const out = problems(`${BASE}  l1: [agy/gemini:chat, nope, agy/gemini:chat]
  l2: [l1]
  l3: []
  x: { extends: l1 }
`);
    expect(out).toEqual(
      expect.arrayContaining([
        "models.l1: unknown model 'nope'",
        "models.l1: 'agy/gemini:chat' is listed twice",
        "models.l2: 'l1' is itself a fallback list; list single models only",
        expect.stringMatching(/^models\.l3: /),
        "models.x.extends: 'l1' is a fallback list, not a model",
      ]),
    );
  });

  it("server.fallback_cooldown_seconds defaults to 300", () => {
    expect(load(BASE).server.fallback_cooldown_seconds).toBe(300);
  });
});
