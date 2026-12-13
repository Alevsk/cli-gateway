import { describe, it, expect, beforeEach } from "vitest";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ClaudeAdapter } from "../../src/adapters/claude.js";
import type { CliAdapter } from "../../src/adapters/base.js";
import type { ModelTarget } from "../../src/config/models.js";
import { ConcurrencyLimiter } from "../../src/process/runner.js";
import { executeModel, resetCooldowns } from "../../src/server/fallback.js";
import { ModelRegistry } from "../../src/config/models.js";
import { createRequestListener } from "../../src/server/routes.js";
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

/** A claude model whose fake CLI plays `scenario`, counting how often it was started. */
function target(id: string, scenario: string): ModelTarget & { calls: () => number } {
  const config: ModelConfig = {
    adapter: "claude",
    executable: fixture,
    tools: "none",
    extra_args: ["--append-system-prompt", `scenario=${scenario}`],
    timeout_seconds: 15,
    max_concurrency: 1,
  };
  const real = new ClaudeAdapter();
  let calls = 0;
  const adapter: CliAdapter = Object.create(real);
  adapter.buildInvocation = (req, cfg) => {
    calls += 1;
    return real.buildInvocation(req, cfg);
  };
  return { id, config, adapter, limiter: new ConcurrencyLimiter(1, 4), calls: () => calls };
}

async function run(targets: ModelTarget[], now?: () => number, signal?: AbortSignal) {
  const deltas: string[] = [];
  let text: string | undefined;
  let error: GatewayError | undefined;
  await executeModel({
    requestId: "t",
    request: { model: "chain", messages: [{ role: "user", content: "hi" }], stream: true },
    targets,
    server,
    now,
    signal,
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

beforeEach(() => resetCooldowns());

describe("fallback lists", () => {
  it("moves on when a login is out of quota, and answers from the next model", async () => {
    const quota = target("a", "claude-quota");
    const ok = target("b", "ok");
    const r = await run([quota, ok]);
    expect(r.error).toBeUndefined();
    expect(r.text).toBe("answer from ok");
    expect([quota.calls(), ok.calls()]).toEqual([1, 1]);
  });

  it("skips a model that is cooling down, until its reported reset", async () => {
    const quota = target("a", "claude-quota");
    const ok = target("b", "ok");
    let clock = Date.parse("2026-12-13T00:00:00Z");
    await run([quota, ok], () => clock);
    await run([quota, ok], () => clock);
    expect(quota.calls()).toBe(1); // second request went straight to b

    // claude-quota reports resetsAt 2100-01-01: still skipped long after the default 300 s.
    clock += 3600_000;
    await run([quota, ok], () => clock);
    expect(quota.calls()).toBe(1);
  });

  it("tries cooling-down models anyway when every member is cooling down", async () => {
    const a = target("a", "claude-quota");
    const b = target("b", "claude-quota");
    await run([a, b]);
    const r = await run([a, b]);
    expect([a.calls(), b.calls()]).toEqual([2, 2]);
    expect(r.error?.reason).toBe("quota");
  });

  it("reports the first member's error when every member fails for its login", async () => {
    const r = await run([target("a", "claude-quota"), target("b", "claude-unauth")]);
    expect(r.error).toMatchObject({ type: "rate_limit_error", status: 429, reason: "quota" });
    expect(r.error?.message).toMatch(/claude login on the gateway reached its usage limit/);
  });

  it("moves on when a login is not authenticated", async () => {
    const r = await run([target("a", "claude-unauth"), target("b", "ok")]);
    expect(r.text).toBe("answer from ok");
  });

  it("never re-runs a request whose model already produced text", async () => {
    const partial = target("a", "text-then-quota");
    const ok = target("b", "ok");
    const r = await run([partial, ok]);
    expect(r.deltas).toEqual(["partial "]);
    expect(r.error?.reason).toBe("quota");
    expect(ok.calls()).toBe(0);
  });

  it("stops on errors that are the request's, not the login's", async () => {
    const failing = target("a", "cli-error");
    const ok = target("b", "ok");
    const r = await run([failing, ok]);
    expect(r.error).toMatchObject({ type: "api_error", message: "model overloaded" });
    expect(ok.calls()).toBe(0);
  });

  it("a single model never cools down (direct requests always try it)", async () => {
    const quota = target("a", "claude-quota");
    await run([quota]);
    await run([quota]);
    expect(quota.calls()).toBe(2);
  });

  it("moves on when a CLI is not installed", async () => {
    const missing = target("a", "ok");
    missing.config = { ...missing.config, executable: "/nonexistent/cli-gateway-missing-cli" };
    const r = await run([missing, target("b", "ok")]);
    expect(r.text).toBe("answer from ok");
  });

  it("reports the quota refusal (it says when to retry) over other login failures", async () => {
    const missing = target("a", "ok");
    missing.config = { ...missing.config, executable: "/nonexistent/cli-gateway-missing-cli" };
    const r = await run([missing, target("b", "claude-quota")]);
    expect(r.error).toMatchObject({ reason: "quota", retryAt: 4102444800_000 });
  });

  it("stops when the client is gone", async () => {
    const ac = new AbortController();
    ac.abort();
    const ok = target("b", "ok");
    const r = await run([target("a", "claude-quota"), ok], undefined, ac.signal);
    expect(r.error?.status).toBe(499);
    expect(ok.calls()).toBe(0);
  });
});

describe("fallback over HTTP", () => {
  it("a quota refusal answers 429 with Retry-After", async () => {
    const quota = target("a", "claude-quota");
    const models = { "a": quota.config };
    const registry = new ModelRegistry(models, 4, { list: ["a"] });
    const srv = http.createServer(
      createRequestListener({ server, sandboxes: {}, models, fallbacks: { list: ["a"] } }, registry),
    );
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = srv.address() as { port: number };
      const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "list", messages: [{ role: "user", content: "hi" }] }),
      });
      expect(res.status).toBe(429);
      expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(3600);
      const body = (await res.json()) as { error: { type: string; message: string } };
      expect(body.error.type).toBe("rate_limit_error");
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});
