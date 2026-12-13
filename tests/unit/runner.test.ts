import { describe, it, expect } from "vitest";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  runProcess,
  ConcurrencyLimiter,
  terminateAllChildren,
  activeChildCount,
  mapProcessFailure,
} from "../../src/process/runner.js";
import { GatewayError } from "../../src/types.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.resolve(here, "../fixtures/fake-cli.mjs");
const slow = path.resolve(here, "../fixtures/fake-slow.mjs");

describe("runProcess", () => {
  it("captures stdout and respects timeout", async () => {
    const result = await runProcess(
      {
        executable: process.execPath,
        args: [
          "-e",
          "setTimeout(()=>{}, 10000); process.stdin.resume();",
        ],
        stdin: "",
      },
      { timeoutMs: 200, maxOutputBytes: 1_000_000, killGraceMs: 100 },
    );
    expect(result.timedOut).toBe(true);
  }, 10000);

  it("enforces max output size", async () => {
    const result = await runProcess(
      {
        executable: process.execPath,
        args: ["-e", "process.stdout.write('x'.repeat(5000));"],
      },
      { timeoutMs: 5000, maxOutputBytes: 100, killGraceMs: 100 },
    );
    expect(result.truncated).toBe(true);
  });

  it("kills child on abort", async () => {
    const ac = new AbortController();
    const pending = runProcess(
      {
        executable: process.execPath,
        args: [slow],
        env: { ...process.env, FAKE_CLI_SLOW_MS: "20000", FAKE_CLI_MODE: "slow" },
      },
      { timeoutMs: 30000, maxOutputBytes: 1_000_000, killGraceMs: 200, signal: ac.signal },
    );
    await new Promise((r) => setTimeout(r, 300));
    ac.abort();
    const result = await pending;
    expect(result.aborted).toBe(true);
  }, 15000);

  it("kills grandchildren spawned via a shell wrapper shim without hanging stdout", async () => {
    if (process.platform === "win32") return;
    const ac = new AbortController();
    const started = Date.now();
    // Mimics pnpm's #!/bin/sh wrapper shim spawning a long-lived child holding stdout open
    const pending = runProcess(
      {
        executable: "/bin/sh",
        args: ["-c", `"${process.execPath}" -e "setInterval(() => {}, 1000)"`],
        stdin: "",
      },
      { timeoutMs: 30000, maxOutputBytes: 1_000_000, killGraceMs: 200, signal: ac.signal },
    );
    await new Promise((r) => setTimeout(r, 250));
    ac.abort();
    const result = await pending;
    expect(result.aborted).toBe(true);
    expect(Date.now() - started).toBeLessThan(3000);
  }, 10000);

  it("runs fixture and streams lines", async () => {
    const lines: string[] = [];
    const result = await runProcess(
      {
        executable: process.execPath,
        args: [fixture],
        stdin: "hello",
        env: { ...process.env, FAKE_CLI_NAME: "unit", FAKE_CLI_MODE: "stream-json", FAKE_CLI_DELAY_MS: "1" },
      },
      {
        timeoutMs: 5000,
        maxOutputBytes: 1_000_000,
        killGraceMs: 100,
        lineMode: true,
        onStdoutLine: (l) => lines.push(l),
      },
    );
    expect(result.exitCode).toBe(0);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.some((l) => l.includes("result"))).toBe(true);
  });
});

describe("CLI that exits without reading its prompt", () => {
  it("doesn't crash the gateway with an EPIPE on stdin", async () => {
    const result = await runProcess(
      {
        executable: process.execPath,
        args: ["-e", "process.exit(3)"],
        // Large enough that the write is still pending when the child is gone.
        stdin: "x".repeat(8 * 1024 * 1024),
      },
      { timeoutMs: 10_000, maxOutputBytes: 1024, killGraceMs: 100 },
    );
    expect(result.exitCode).toBe(3);
  });
});

describe("ConcurrencyLimiter", () => {
  it("queues then rejects with 429 when full", async () => {
    const lim = new ConcurrencyLimiter(1, 1);
    const r1 = await lim.acquire();
    const p2 = lim.acquire();
    await expect(lim.acquire()).rejects.toBeInstanceOf(GatewayError);
    r1();
    const r2 = await p2;
    r2();
  });
});

describe("terminateAllChildren", () => {
  it("kills running CLIs and marks results as terminated", async () => {
    // Wait until the child has installed its SIGTERM handler (it says so), not a
    // fixed delay: on a loaded machine node can take longer than any guess to
    // start, and a SIGTERM before the handler exists would just end it.
    let ready!: () => void;
    const isReady = new Promise<void>((r) => (ready = r));
    const run = runProcess(
      {
        executable: process.execPath,
        args: ["-e", "process.on('SIGTERM',()=>{}); console.log('ready'); setInterval(()=>{}, 1000);"],
        stdin: "",
      },
      {
        timeoutMs: 30_000,
        maxOutputBytes: 1_000_000,
        killGraceMs: 200,
        lineMode: true,
        onStdoutLine: (line) => {
          if (line === "ready") ready();
        },
      },
    );
    await isReady;
    expect(activeChildCount()).toBe(1);
    const started = Date.now();
    await terminateAllChildren();
    const result = await run;
    expect(Date.now() - started).toBeLessThan(5000);
    expect(result.terminated).toBe(true);
    expect(result.signal).toBe("SIGKILL");
    expect(activeChildCount()).toBe(0);
    const err = mapProcessFailure(result, "x", "x");
    expect(err?.status).toBe(503);
  }, 10000);
});
