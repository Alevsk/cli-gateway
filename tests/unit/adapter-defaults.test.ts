import { describe, it, expect } from "vitest";
import { ClaudeAdapter } from "../../src/adapters/claude.js";
import { CodexAdapter } from "../../src/adapters/codex.js";
import { GrokAdapter } from "../../src/adapters/grok.js";
import { OpenCodeAdapter } from "../../src/adapters/opencode.js";
import { AntigravityAdapter } from "../../src/adapters/antigravity.js";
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

const DANGEROUS = [
  "--always-approve",
  "--dangerously-skip-permissions",
  "--dangerously-bypass-approvals-and-sandbox",
  "--full-auto",
  "danger-full-access",
  "bypassPermissions",
  "--auto",
  "--yolo",
];

function expectNoDangerous(args: string[]) {
  for (const flag of DANGEROUS) expect(args).not.toContain(flag);
}

function valueOf(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

describe("least-privilege tool levels", () => {
  it("claude tools: none disables built-in tools and ignores MCP configs", () => {
    const { args } = new ClaudeAdapter().buildInvocation(req, cfg({ adapter: "claude", tools: "none" }));
    expectNoDangerous(args);
    expect(valueOf(args, "--tools")).toBe("");
    expect(args).toContain("--strict-mcp-config");
  });

  it("codex tools: read_only pins the read-only sandbox and can run outside a git repo", () => {
    const { args } = new CodexAdapter().buildInvocation(req, cfg({ adapter: "codex", tools: "read_only" }));
    expectNoDangerous(args);
    expect(valueOf(args, "--sandbox")).toBe("read-only");
    expect(args).toContain("--skip-git-repo-check");
    expect(args[0]).toBe("exec");
    expect(args.at(-1)).toBe("-");
  });

  it("grok tools: none uses dontAsk permission mode", () => {
    const { args } = new GrokAdapter().buildInvocation(req, cfg({ adapter: "grok", tools: "none" }));
    expectNoDangerous(args);
    expect(valueOf(args, "--permission-mode")).toBe("dontAsk");
  });

  it("antigravity tools: none attaches the -p value so it does not swallow the next flag", () => {
    const { args } = new AntigravityAdapter().buildInvocation(
      req,
      cfg({ adapter: "antigravity", tools: "none" }),
    );
    expectNoDangerous(args);
    expect(args).not.toContain("-p");
    expect(args.some((a) => a.startsWith("-p=") || a.startsWith("--print="))).toBe(true);
    expect(valueOf(args, "--output-format")).toBe("stream-json");
  });

  it("opencode adds no permission flag and no 2.x-only --standalone unless asked", () => {
    const { args } = new OpenCodeAdapter().buildInvocation(req, cfg({ adapter: "opencode", tools: "full" }));
    // Its own permission config applies; --auto would also approve what it leaves at "ask".
    expectNoDangerous(args);
    // opencode 1.18.x (npm / official installer) rejects --standalone and prints usage.
    expect(args).not.toContain("--standalone");
    expect(args.slice(0, 3)).toEqual(["run", "--format", "json"]);
  });

  it("only levels each CLI can enforce are offered", () => {
    const levels = (a: { toolFlags: object }) => Object.keys(a.toolFlags).sort();
    expect(levels(new ClaudeAdapter())).toEqual(["full", "none"]);
    expect(levels(new AntigravityAdapter())).toEqual(["full", "none"]);
    expect(levels(new GrokAdapter())).toEqual(["full", "none"]);
    // codex read-only still runs (read-only) shell commands: no tools-off mode.
    expect(levels(new CodexAdapter())).toEqual(["full", "read_only"]);
    // opencode's tools run by default and no flag turns them off.
    expect(levels(new OpenCodeAdapter())).toEqual(["full"]);
  });
});
