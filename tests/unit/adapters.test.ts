import { describe, it, expect } from "vitest";
import { ClaudeAdapter } from "../../src/adapters/claude.js";
import { CodexAdapter } from "../../src/adapters/codex.js";
import { GrokAdapter } from "../../src/adapters/grok.js";
import { OpenCodeAdapter } from "../../src/adapters/opencode.js";
import { AntigravityAdapter } from "../../src/adapters/antigravity.js";
import type { ModelConfig, NormalizedRequest } from "../../src/types.js";

const req: NormalizedRequest = {
  model: "claude-cli",
  messages: [
    { role: "system", content: "sys" },
    { role: "user", content: 'hello"; rm -rf /; echo "' },
  ],
  stream: false,
};

/** The adapter and its least-privilege tool level, keyed by CLI binary name. */
const LEAST_PRIVILEGE: Record<string, Pick<ModelConfig, "adapter" | "tools">> = {
  claude: { adapter: "claude", tools: "none" },
  codex: { adapter: "codex", tools: "read_only" },
  grok: { adapter: "grok", tools: "none" },
  opencode: { adapter: "opencode", tools: "full" },
  agy: { adapter: "antigravity", tools: "none" },
};

const baseCfg = (executable: string): ModelConfig => ({
  ...LEAST_PRIVILEGE[executable]!,
  executable,
  timeout_seconds: 10,
  max_concurrency: 1,
});

describe("adapters build safe invocations", () => {
  it("claude puts prompt on stdin, not interpolated shell", () => {
    const inv = new ClaudeAdapter().buildInvocation(req, baseCfg("claude"));
    expect(inv.args).not.toContain(req.messages[1]!.content);
    expect(inv.stdin).toContain("rm -rf");
    expect(inv.args).toEqual(
      expect.arrayContaining(["-p", "--output-format", "stream-json", "--input-format", "stream-json"]),
    );
  });

  it("codex uses exec --json - and stdin", () => {
    const inv = new CodexAdapter().buildInvocation(req, baseCfg("codex"));
    expect(inv.args.slice(0, 2)).toEqual(["exec", "--json"]);
    expect(inv.args.at(-1)).toBe("-");
    expect(inv.stdin).toContain("rm -rf");
  });

  it("grok uses --prompt-file /dev/stdin", () => {
    const inv = new GrokAdapter().buildInvocation(req, baseCfg("grok"));
    expect(inv.args).toEqual(
      expect.arrayContaining(["--prompt-file", "/dev/stdin", "--output-format", "streaming-json"]),
    );
    expect(inv.stdin).toContain("rm -rf");
  });

  it("opencode includes prompt as argv element with shell:false safety", () => {
    const inv = new OpenCodeAdapter().buildInvocation(req, baseCfg("opencode"));
    expect(inv.args[0]).toBe("run");
    expect(inv.args).toContain("--format");
    expect(inv.args.some((a) => a.includes("rm -rf"))).toBe(true);
    expect(inv.stdin).toContain("rm -rf");
  });

  it("antigravity uses stream-json stdin", () => {
    const inv = new AntigravityAdapter().buildInvocation(req, baseCfg("agy"));
    expect(inv.args).toEqual(
      expect.arrayContaining(["--output-format", "stream-json", "--input-format", "stream-json"]),
    );
    expect(inv.stdin).toContain("rm -rf");
  });
});

describe("adapter parsers", () => {
  it("parses claude stream_event deltas", () => {
    const a = new ClaudeAdapter();
    const st = a.createParseState();
    const r = a.parseLine(
      JSON.stringify({
        type: "stream_event",
        event: { delta: { type: "text_delta", text: "Hi" } },
      }),
      st,
    );
    expect(r.deltas[0]?.content).toBe("Hi");
  });

  it("parses grok text events", () => {
    const a = new GrokAdapter();
    const st = a.createParseState();
    const r = a.parseLine(JSON.stringify({ type: "text", data: "Yo" }), st);
    expect(r.deltas[0]?.content).toBe("Yo");
  });

  it("parses opencode text parts", () => {
    const a = new OpenCodeAdapter();
    const st = a.createParseState();
    const r = a.parseLine(
      JSON.stringify({ type: "text", part: { text: "OC" } }),
      st,
    );
    expect(r.deltas[0]?.content).toBe("OC");
  });
});
