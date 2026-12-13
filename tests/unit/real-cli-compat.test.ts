// Regressions found by running the real CLIs inside the Docker image
// (claude 2.1.292, codex 0.160.1, opencode 1.18.35, grok 1.0.46, agy 1.3.0).
import { describe, it, expect } from "vitest";
import { GrokAdapter } from "../../src/adapters/grok.js";
import { OpenCodeAdapter } from "../../src/adapters/opencode.js";
import { AntigravityAdapter } from "../../src/adapters/antigravity.js";
import { runProcess } from "../../src/process/runner.js";
import type { ModelConfig, NormalizedRequest } from "../../src/types.js";

const req: NormalizedRequest = {
  model: "m",
  messages: [{ role: "user", content: "Reply with exactly: OK" }],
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

const cfg = (executable: string, over: Partial<ModelConfig> = {}): ModelConfig => ({
  ...LEAST_PRIVILEGE[executable]!,
  executable,
  timeout_seconds: 10,
  max_concurrency: 1,
  ...over,
});

describe("grok prompt delivery", () => {
  it("passes the prompt as a regular file on stdin (Linux /dev/stdin on a socket is ENXIO)", () => {
    const inv = new GrokAdapter().buildInvocation(req, cfg("grok"));
    expect(inv.args).toEqual(expect.arrayContaining(["--prompt-file", "/dev/stdin"]));
    expect(inv.stdinAsFile).toBe(true);
    expect(inv.stdin).toContain("Reply with exactly: OK");
  });
});

describe("runProcess stdinAsFile", () => {
  it("lets the child open /dev/stdin by path and read the whole prompt", async () => {
    const prompt = "[USER]\nline one\nline two ünïcödé";
    const result = await runProcess(
      {
        executable: process.execPath,
        args: ["-e", "process.stdout.write(require('fs').readFileSync('/dev/stdin','utf8'))"],
        stdin: prompt,
        stdinAsFile: true,
      },
      { timeoutMs: 10_000, maxOutputBytes: 1_000_000, killGraceMs: 100 },
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(prompt);
  });

  it("still reports a missing executable", async () => {
    const result = await runProcess(
      { executable: "/nonexistent/cli-gateway-test-bin", args: [], stdin: "x", stdinAsFile: true },
      { timeoutMs: 5_000, maxOutputBytes: 1_000, killGraceMs: 100 },
    );
    expect(result.exitCode).toBeNull();
    expect(result.stderr).toMatch(/ENOENT/);
  });
});

describe("opencode argv", () => {
  it("appends the prompt after the policy args", () => {
    const { args } = new OpenCodeAdapter().buildInvocation(req, cfg("opencode"));
    expect(args.slice(0, 3)).toEqual(["run", "--format", "json"]);
    expect(args.at(-1)).toMatch(/^\[USER\]\nReply with exactly: OK$/);
  });

  it("2.x builds take --standalone through extra_args; the prompt stays last", () => {
    const { args } = new OpenCodeAdapter().buildInvocation(
      req,
      cfg("opencode", { model: "p/m", extra_args: ["--standalone"] }),
    );
    expect(args).toEqual([
      "run",
      "--format",
      "json",
      "--model",
      "p/m",
      "--standalone",
      "[USER]\nReply with exactly: OK",
    ]);
  });
});

describe("antigravity stream-json (agy 1.3.0)", () => {
  it("sends the turn keyed by `event`", () => {
    const inv = new AntigravityAdapter().buildInvocation(req, cfg("agy"));
    const msg = JSON.parse(inv.stdin!.trim()) as {
      event: string;
      message: { content: Array<{ type: string; text: string }> };
    };
    expect(msg.event).toBe("user");
    expect(msg.message.content[0]).toEqual({ type: "text", text: expect.stringContaining("OK") });
  });

  it("streams agent_response text_delta and does not duplicate it from the result", () => {
    const a = new AntigravityAdapter();
    const st = a.createParseState();
    const lines = [
      { event: "init", conversation_id: "c", init: { cwd: "/tmp/x", tools: [] } },
      { event: "step_update", step_update: { step_type: "tool", state: "DONE", tool_name: "run_command" } },
      { event: "step_update", step_update: { step_type: "agent_response", state: "ACTIVE", text_delta: "O" } },
      { event: "step_update", step_update: { step_type: "agent_response", state: "ACTIVE", text_delta: "K" } },
      { event: "result", result: { status: "SUCCESS", response: "OK\n" } },
    ];
    const deltas: string[] = [];
    let done = false;
    for (const l of lines) {
      const r = a.parseLine(JSON.stringify(l), st);
      for (const d of r.deltas) if (d.content) deltas.push(d.content);
      if (r.done) done = true;
      expect(r.error).toBeUndefined();
    }
    expect(deltas).toEqual(["O", "K"]);
    expect(done).toBe(true);
    expect(a.finalize(st, "").text).toBe("OK");
  });
});
