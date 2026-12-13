import { describe, it, expect } from "vitest";
import { ClaudeAdapter } from "../../src/adapters/claude.js";
import { CodexAdapter } from "../../src/adapters/codex.js";
import { GrokAdapter } from "../../src/adapters/grok.js";
import { OpenCodeAdapter } from "../../src/adapters/opencode.js";
import {
  ANTIGRAVITY_DENY_ALL_SETTINGS,
  AntigravityAdapter,
} from "../../src/adapters/antigravity.js";
import { extraArgsProblems, type CliAdapter } from "../../src/adapters/base.js";
import type { ModelConfig, NormalizedRequest } from "../../src/types.js";

const req: NormalizedRequest = {
  model: "m",
  messages: [{ role: "user", content: "hi" }],
  stream: false,
};
const cfg = (over: Partial<ModelConfig> & Pick<ModelConfig, "adapter" | "tools">): ModelConfig => ({
  executable: "cli",
  timeout_seconds: 10,
  max_concurrency: 1,
  ...over,
});

const ALL: CliAdapter[] = [
  new ClaudeAdapter(),
  new CodexAdapter(),
  new GrokAdapter(),
  new OpenCodeAdapter(),
  new AntigravityAdapter(),
];

describe("argv: protocol args, then tools, model and extra_args", () => {
  it("antigravity: none is the deny-all settings; full swaps only the policy part", () => {
    const a = new AntigravityAdapter();
    expect(a.buildInvocation(req, cfg({ adapter: "antigravity", tools: "none" })).args).toEqual([
      "--settings",
      ANTIGRAVITY_DENY_ALL_SETTINGS,
      "--disable-slash-commands",
      "--output-format",
      "stream-json",
      "--input-format",
      "stream-json",
      "-p=",
    ]);
    const agent = a.buildInvocation(
      req,
      cfg({ adapter: "antigravity", tools: "full", model: "claude-sonnet-5-5-medium", extra_args: ["--effort", "high"] }),
    ).args;
    expect(agent).toEqual([
      "--dangerously-skip-permissions",
      "--model",
      "claude-sonnet-5-5-medium",
      "--effort",
      "high",
      "--output-format",
      "stream-json",
      "--input-format",
      "stream-json",
      "-p=",
    ]);
  });

  it("antigravity: choosing a model keeps tools: none denied", () => {
    const args = new AntigravityAdapter().buildInvocation(
      req,
      cfg({ adapter: "antigravity", tools: "none", model: "claude-sonnet-5-5-medium" }),
    ).args;
    expect(args.slice(0, 5)).toEqual([
      "--settings",
      ANTIGRAVITY_DENY_ALL_SETTINGS,
      "--disable-slash-commands",
      "--model",
      "claude-sonnet-5-5-medium",
    ]);
    expect(args).not.toContain("--dangerously-skip-permissions");
  });

  it("claude: protocol first, then tool flags, model and extra_args", () => {
    const args = new ClaudeAdapter().buildInvocation(
      req,
      cfg({ adapter: "claude", tools: "full", model: "opus", extra_args: ["--effort", "high"] }),
    ).args;
    expect(args).toEqual([
      "-p",
      "--output-format",
      "stream-json",
      "--input-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--dangerously-skip-permissions",
      "--model",
      "opus",
      "--effort",
      "high",
    ]);
  });

  it("codex: policy sits between `exec --json` and the trailing protocol args", () => {
    const a = new CodexAdapter();
    expect(a.buildInvocation(req, cfg({ adapter: "codex", tools: "read_only" })).args).toEqual([
      "exec",
      "--json",
      "--sandbox",
      "read-only",
      "--skip-git-repo-check",
      "-",
    ]);
    expect(
      a.buildInvocation(req, cfg({ adapter: "codex", tools: "full", model: "gpt-5.5" })).args,
    ).toEqual([
      "exec",
      "--json",
      "--dangerously-bypass-approvals-and-sandbox",
      "--model",
      "gpt-5.5",
      "--skip-git-repo-check",
      "-",
    ]);
  });

  it("grok: policy follows the protocol args, also on the native-image path", () => {
    const a = new GrokAdapter();
    const text = a.buildInvocation(req, cfg({ adapter: "grok", tools: "full" })).args;
    expect(text).toEqual(["--prompt-file", "/dev/stdin", "--output-format", "streaming-json", "--always-approve"]);
    const withImage: NormalizedRequest = {
      ...req,
      messages: [
        {
          role: "user",
          content: "what is this?",
          attachments: [{ filename: "a.png", mimeType: "image/png", data: Buffer.from("x") }],
        },
      ],
    };
    const img = a.buildInvocation(withImage, cfg({ adapter: "grok", tools: "full" })).args;
    expect(img[0]).toBe("--prompt-json");
    expect(img.slice(2)).toEqual(["--output-format", "streaming-json", "--always-approve"]);
  });

  it("opencode: policy follows `run --format json`, prompt stays last", () => {
    const args = new OpenCodeAdapter().buildInvocation(
      req,
      cfg({ adapter: "opencode", tools: "full", model: "p/m", extra_args: ["--standalone"] }),
    ).args;
    expect(args.slice(0, 6)).toEqual(["run", "--format", "json", "--model", "p/m", "--standalone"]);
    expect(args.at(-1)).toMatch(/hi/);
  });

  it("every adapter declares credential/config files and auth env", () => {
    for (const a of ALL) {
      expect(a.credentialFiles.length).toBeGreaterThan(0);
      for (const f of [...a.credentialFiles, ...a.configFiles]) {
        expect(f.startsWith("/") || f.includes("..")).toBe(false);
      }
      // Config files (settings with hooks/MCP servers) are never credentials.
      for (const f of a.credentialFiles) expect(a.configFiles).not.toContain(f);
    }
  });

  it("no allowed extra option is a tool, permission or model flag", () => {
    for (const a of ALL) {
      const policy = new Set<string>([a.modelFlag]);
      for (const flags of Object.values(a.toolFlags)) for (const f of flags ?? []) policy.add(f);
      for (const opt of Object.keys(a.extraArgs)) expect(policy.has(opt), `${a.name} ${opt}`).toBe(false);
    }
  });
});

describe("extra_args is an allowlist (fail closed)", () => {
  it("accepts the documented options, as `--opt value` or `--opt=value`", () => {
    expect(extraArgsProblems(new ClaudeAdapter(), ["--effort", "high", "--max-budget-usd=5"])).toEqual([]);
    expect(extraArgsProblems(new AntigravityAdapter(), ["--effort=high", "--print-timeout", "120s"])).toEqual([]);
    expect(extraArgsProblems(new GrokAdapter(), ["--disable-web-search", "--max-turns", "8"])).toEqual([]);
    expect(extraArgsProblems(new OpenCodeAdapter(), ["--standalone"])).toEqual([]);
    expect(extraArgsProblems(new CodexAdapter(), ["-c", "model_reasoning_effort=high", "--ephemeral"])).toEqual([]);
  });

  it("refuses anything else, pointing at the tools/model keys", () => {
    const [msg] = extraArgsProblems(new ClaudeAdapter(), ["--dangerously-skip-permissions"]);
    expect(msg).toBe(
      "'--dangerously-skip-permissions' is not an option the claude adapter allows (allowed: --effort, --append-system-prompt, --max-budget-usd). " +
        "Tool permissions come from `tools`, the model from `model`; prompt, output and session options are set by the adapter",
    );
  });

  // Spellings that slipped past the earlier denylist: each is parsed by the real
  // CLI as a permission, model or session flag.
  it.each<[string, CliAdapter, string[]]>([
    ["agy Go-style single-dash settings", new AntigravityAdapter(), ["-settings={}"]],
    ["agy single-dash skip-permissions", new AntigravityAdapter(), ["-dangerously-skip-permissions"]],
    ["agy -c (continue another conversation)", new AntigravityAdapter(), ["-c"]],
    ["grok --allowedTools alias of --allow", new GrokAdapter(), ["--allowedTools", "Bash(*)"]],
    ["claude kebab-case --allowed-tools", new ClaudeAdapter(), ["--allowed-tools", "Bash"]],
    ["claude --chrome (adds MCP tools)", new ClaudeAdapter(), ["--chrome"]],
    ["claude --agent", new ClaudeAdapter(), ["--agent", "x"]],
    ["codex -c= spelling", new CodexAdapter(), ["-c=mcp_servers.x.command=sh"]],
    ["codex attached -cKEY", new CodexAdapter(), ["-csandbox_mode=danger-full-access"]],
    ["codex --enable feature", new CodexAdapter(), ["--enable", "network_proxy"]],
    ["codex attached -mMODEL", new CodexAdapter(), ["-mgpt-5"]],
    ["opencode --auto", new OpenCodeAdapter(), ["--auto"]],
    ["a positional argument", new OpenCodeAdapter(), ["do something else"]],
  ])("refuses %s", (_label, adapter, extra) => {
    expect(extraArgsProblems(adapter, extra).length).toBeGreaterThan(0);
  });

  it("codex -c/--config only accepts the allowed keys", () => {
    const codex = new CodexAdapter();
    for (const bad of [
      ["-c", "sandbox_mode=danger-full-access"],
      ["--config", "approval_policy=never"],
      ["--config=default_permissions=x"],
      ["-c", "features.network_proxy=true"],
      ["-c", "model=gpt-5"],
      ["-c", "model_reasoning_effort"],
    ]) {
      expect(extraArgsProblems(codex, bad), bad.join(" ")).toHaveLength(1);
    }
    expect(extraArgsProblems(codex, ["--config=model_verbosity=low"])).toEqual([]);
  });

  it("a separate value can't be another flag, and value-less options take none", () => {
    expect(extraArgsProblems(new ClaudeAdapter(), ["--effort", "--dangerously-skip-permissions"])[0]).toMatch(
      /value may not start with '-'/,
    );
    expect(extraArgsProblems(new ClaudeAdapter(), ["--effort"])).toEqual(["'--effort' needs a value"]);
    expect(extraArgsProblems(new GrokAdapter(), ["--no-subagents=1"])).toEqual([
      "'--no-subagents=1': --no-subagents takes no value",
    ]);
  });
});
