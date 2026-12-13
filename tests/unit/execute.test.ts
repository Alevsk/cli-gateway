import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { executeAdapterRequest } from "../../src/server/execute.js";
import { ClaudeAdapter } from "../../src/adapters/claude.js";
import { GrokAdapter } from "../../src/adapters/grok.js";
import type { CliAdapter } from "../../src/adapters/base.js";
import { ConcurrencyLimiter } from "../../src/process/runner.js";
import type { GatewayError, ModelConfig, ServerConfig } from "../../src/types.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.resolve(here, "../fixtures/fake-scenario.mjs");

const server: ServerConfig = {
  host: "127.0.0.1",
  port: 0,
  request_body_limit_bytes: 1_048_576,
  max_output_bytes: 1_048_576,
  kill_grace_seconds: 1,
  queue_size: 4,
  debug_log_prompts: false,
  fallback_cooldown_seconds: 300,
};

function cfg(over: Partial<ModelConfig> = {}): ModelConfig {
  return {
    adapter: "claude",
    executable: fixture,
    tools: "none",
    timeout_seconds: 15,
    max_concurrency: 2,
    ...over,
  };
}

/** Runs `scenario` (named in the prompt, see tests/fixtures/fake-scenario.mjs). */
async function run(adapter: CliAdapter, config: ModelConfig, scenario: string) {
  const deltas: string[] = [];
  let text: string | undefined;
  let error: GatewayError | undefined;
  await executeAdapterRequest({
    requestId: "test",
    request: { model: "m", messages: [{ role: "user", content: `scenario=${scenario}` }], stream: true },
    config,
    adapter,
    limiter: new ConcurrencyLimiter(config.max_concurrency, server.queue_size),
    server,
    callbacks: {
      onDelta: (d) => deltas.push(d),
      onComplete: (t) => {
        text = t;
      },
      onError: (e) => {
        error = e;
      },
    },
  });
  return { deltas, text, error };
}


describe("unauthenticated CLI output", () => {
  it("claude 'Not logged in' maps to 401 authentication_error without streaming the CLI text", async () => {
    const r = await run(new ClaudeAdapter(), cfg(), "claude-unauth");
    expect(r.error?.type).toBe("authentication_error");
    expect(r.error?.status).toBe(401);
    expect(r.error?.message).not.toContain("Not logged in · Please run /login");
    expect(r.error?.message).toMatch(/log/i);
    expect(r.deltas.join("")).not.toContain("Not logged in");
    expect(r.text).toBeUndefined();
  });

  it("grok 'Not signed in' maps to 401 with a sanitized message", async () => {
    const r = await run(new GrokAdapter(), cfg({ adapter: "grok" }), "grok-unauth");
    expect(r.error?.type).toBe("authentication_error");
    expect(r.error?.status).toBe(401);
    expect(r.error?.message).not.toContain("device-code");
  });
});

describe("successful runs with auth-looking stderr", () => {
  it("exit 0 with '401 Unauthorized' on stderr completes normally", async () => {
    const r = await run(new ClaudeAdapter(), cfg(), "ok-401-stderr");
    expect(r.error).toBeUndefined();
    expect(r.text).toBe("hello");
  });
});

describe("default working directory isolation", () => {
  it("runs in a fresh temp dir (not the gateway cwd) and removes it afterwards", async () => {
    const r = await run(new ClaudeAdapter(), cfg(), "write-cwd-file");
    expect(r.error).toBeUndefined();
    const cwd = r.text!;
    expect(fs.realpathSync(process.cwd())).not.toBe(cwd);
    expect(cwd.startsWith(fs.realpathSync(os.tmpdir()))).toBe(true);
    expect(fs.existsSync(cwd)).toBe(false);
  });

  it("uses a different directory per request", async () => {
    const a = await run(new ClaudeAdapter(), cfg(), "print-cwd");
    const b = await run(new ClaudeAdapter(), cfg(), "print-cwd");
    expect(a.text).toBeTruthy();
    expect(a.text).not.toBe(b.text);
  });

  it("honors per-model working_directory and does not delete it", async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cgw-wd-test-")));
    try {
      const r = await run(new ClaudeAdapter(), cfg({ working_directory: dir }), "write-cwd-file");
      expect(r.error).toBeUndefined();
      expect(r.text).toBe(dir);
      expect(fs.existsSync(path.join(dir, "marker.txt"))).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("sandboxed execution lifecycle", () => {
  it("a sandbox setup failure becomes one error response (no hang) and leaves no temp dirs", async () => {
    // A private temp root (os.tmpdir() reads TMPDIR per call), so directories that
    // tests in other files create concurrently can't show up as leftovers here.
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "execute-tmp-"));
    const oldTmpdir = process.env.TMPDIR;
    process.env.TMPDIR = tmpRoot;
    try {
      const r = await run(
        new ClaudeAdapter(),
        cfg({
          executable: "definitely-not-an-installed-cli",
          sandbox: "isolated",
          sandbox_config: { backend: "bwrap" },
        }),
        "ok",
      );
      expect(r.error?.type).toBe("cli_not_found");
      expect(r.text).toBeUndefined();
      expect(fs.readdirSync(tmpRoot)).toEqual([]);
    } finally {
      if (oldTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = oldTmpdir;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
