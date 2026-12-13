import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { GatewayError, type CliInvocation } from "../types.js";
import { logError, logWarn, redact } from "../logging/logger.js";
import { CLI_AUTH_FAILURE_RE } from "../adapters/base.js";

export type RunOptions = {
  timeoutMs: number;
  maxOutputBytes: number;
  killGraceMs: number;
  signal?: AbortSignal;
  onStdoutLine?: (line: string) => void;
  onStdoutChunk?: (chunk: string) => void;
  lineMode?: boolean;
};

export type RunResult = {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  aborted: boolean;
  truncated: boolean;
  /** Killed because the gateway is shutting down. */
  terminated?: boolean;
};

export class ConcurrencyLimiter {
  private active = 0;
  private readonly waiters: Array<{
    resolve: () => void;
    reject: (err: Error) => void;
  }> = [];

  constructor(
    private readonly maxConcurrency: number,
    private readonly maxQueue: number,
  ) {}

  async acquire(): Promise<() => void> {
    if (this.active < this.maxConcurrency) {
      this.active += 1;
      return () => this.release();
    }
    if (this.waiters.length >= this.maxQueue) {
      throw new GatewayError(
        "rate_limit_error",
        "Too many concurrent requests for this adapter; queue is full.",
        429,
      );
    }
    await new Promise<void>((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
    this.active += 1;
    return () => this.release();
  }

  private release(): void {
    this.active = Math.max(0, this.active - 1);
    const next = this.waiters.shift();
    if (next) next.resolve();
  }

  get stats() {
    return { active: this.active, queued: this.waiters.length };
  }
}

/** Gateway-only secrets that must never reach spawned agent CLIs. */
export const GATEWAY_ONLY_ENV = ["CLI_GATEWAY_API_KEY", "LITELLM_MASTER_KEY", "LITELLM_GATEWAY_KEY"];

export function childEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  for (const key of GATEWAY_ONLY_ENV) delete env[key];
  return env;
}

type TrackedChild = { terminate: () => void; done: Promise<void> };
const activeChildren = new Set<TrackedChild>();

/** Number of CLI processes currently running (for shutdown/tests). */
export function activeChildCount(): number {
  return activeChildren.size;
}

/**
 * Terminate every running CLI (SIGTERM, then SIGKILL after each run's
 * kill grace) and resolve once all of them have exited.
 */
export async function terminateAllChildren(): Promise<void> {
  const tracked = [...activeChildren];
  for (const t of tracked) t.terminate();
  await Promise.all(tracked.map((t) => t.done));
}

/**
 * Write `content` to a private temp file, open it read-only and unlink it, so
 * the returned fd is the only handle to the data (nothing is left on disk even
 * if the gateway crashes). The caller must close the fd once it was handed to
 * the child.
 */
function openUnlinkedStdinFile(content: string): number {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-gateway-stdin-"));
  const file = path.join(dir, "stdin");
  try {
    fs.writeFileSync(file, content, { mode: 0o600 });
    return fs.openSync(file, "r");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export async function runProcess(
  invocation: CliInvocation,
  opts: RunOptions,
): Promise<RunResult> {
  return new Promise<RunResult>((resolve) => {
    let child: ChildProcessWithoutNullStreams;
    let stdinFd: number | undefined;
    try {
      if (invocation.stdinAsFile && invocation.stdin != null) {
        stdinFd = openUnlinkedStdinFile(invocation.stdin);
      }
      // Spawn in its own process group on POSIX (`detached: true`) so aborting or
      // timing out signals the entire process tree (e.g. pnpm #!/bin/sh shims and
      // their native grandchildren) rather than stranding orphaned descendants
      // holding stdout/stderr open.
      const useProcessGroup = process.platform !== "win32";
      child = spawn(invocation.executable, invocation.args, {
        shell: false,
        detached: useProcessGroup,
        cwd: invocation.cwd,
        env: childEnv(invocation.env),
        stdio: [stdinFd ?? "pipe", "pipe", "pipe"],
      }) as ChildProcessWithoutNullStreams;
    } catch (err) {
      if (stdinFd !== undefined) fs.closeSync(stdinFd);
      const msg = err instanceof Error ? err.message : String(err);
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT" || /ENOENT/.test(msg)) {
        resolve({
          stdout: "",
          stderr: msg,
          exitCode: null,
          signal: null,
          timedOut: false,
          aborted: false,
          truncated: false,
        });
        return;
      }
      resolve({
        stdout: "",
        stderr: msg,
        exitCode: null,
        signal: null,
        timedOut: false,
        aborted: false,
        truncated: false,
      });
      return;
    }

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let aborted = false;
    let truncated = false;
    let settled = false;
    let spawnEnoent = false;
    let terminated = false;
    let killTimer: NodeJS.Timeout | undefined;
    let outputBytes = 0;
    let markDone!: () => void;
    const tracked: TrackedChild = {
      terminate: () => {
        terminated = true;
        softKill();
      },
      done: new Promise<void>((r) => (markDone = r)),
    };
    activeChildren.add(tracked);

    const finish = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      opts.signal?.removeEventListener("abort", onAbort);
      activeChildren.delete(tracked);
      markDone();
      resolve({ stdout, stderr, exitCode, signal, timedOut, aborted, truncated, terminated });
    };

    const signalTree = (sig: NodeJS.Signals) => {
      if (!child.pid) return;
      if (process.platform !== "win32") {
        try {
          process.kill(-child.pid, sig);
          return;
        } catch {
          /* fall through to direct child kill */
        }
      }
      try {
        child.kill(sig);
      } catch {
        /* ignore */
      }
    };

    const forceKill = () => {
      signalTree("SIGKILL");
    };

    const softKill = () => {
      if (killTimer) return; // already terminating
      signalTree("SIGTERM");
      killTimer = setTimeout(forceKill, opts.killGraceMs);
    };

    const onAbort = () => {
      aborted = true;
      softKill();
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      softKill();
    }, opts.timeoutMs);

    if (opts.signal) {
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    child.on("error", (err) => {
      const code = (err as NodeJS.ErrnoException).code;
      stderr += err.message;
      if (code === "ENOENT") {
        spawnEnoent = true;
        // close may or may not follow; finish idempotently
        finish(null, null);
      }
    });

    if (opts.lineMode && opts.onStdoutLine) {
      const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
      rl.on("line", (line) => {
        outputBytes += Buffer.byteLength(line, "utf8") + 1;
        if (outputBytes > opts.maxOutputBytes) {
          truncated = true;
          softKill();
          return;
        }
        stdout += line + "\n";
        try {
          opts.onStdoutLine!(line);
        } catch (e) {
          logWarn("onStdoutLine handler failed", {
            error: e instanceof Error ? e.message : String(e),
          });
        }
      });
    } else {
      child.stdout.on("data", (buf: Buffer) => {
        outputBytes += buf.length;
        if (outputBytes > opts.maxOutputBytes) {
          truncated = true;
          softKill();
          return;
        }
        const chunk = buf.toString("utf8");
        stdout += chunk;
        opts.onStdoutChunk?.(chunk);
      });
    }

    child.stderr.on("data", (buf: Buffer) => {
      stderr += buf.toString("utf8");
      if (stderr.length > opts.maxOutputBytes) {
        stderr = stderr.slice(0, opts.maxOutputBytes);
      }
    });

    child.on("close", (code, signal) => {
      finish(code, signal);
    });

    if (stdinFd !== undefined) {
      // The child has its own copy of the descriptor now.
      fs.closeSync(stdinFd);
      return;
    }
    // A CLI that exits (or never starts) before reading its prompt closes the
    // pipe: the write then fails with EPIPE, emitted as an 'error' event on
    // stdin. Without a listener that is an uncaught exception that would take
    // the whole gateway down; the run's own outcome (exit code, stderr) is
    // reported through 'close' as usual.
    child.stdin.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code !== "EPIPE") logWarn("stdin error", { error: err.message });
    });
    if (invocation.stdin != null) {
      child.stdin.write(invocation.stdin, (err) => {
        if (err && (err as NodeJS.ErrnoException).code !== "EPIPE") {
          logWarn("stdin write failed", { error: err.message });
        }
        child.stdin.end();
      });
    } else {
      child.stdin.end();
    }
  });
}

export function mapProcessFailure(
  result: RunResult,
  executable: string,
  stderrLogLabel: string,
): GatewayError | null {
  if (result.stderr) {
    logError("cli stderr", {
      adapter: stderrLogLabel,
      stderr: redact(result.stderr).slice(0, 2000),
    });
  }

  if (result.terminated) {
    return new GatewayError(
      "api_error",
      "Gateway is shutting down; CLI execution was cancelled.",
      503,
    );
  }

  if (result.timedOut) {
    return new GatewayError(
      "timeout_error",
      "CLI execution exceeded the configured timeout.",
    );
  }

  if (result.truncated) {
    return new GatewayError(
      "output_limit_error",
      "CLI output exceeded the configured maximum size.",
    );
  }

  // ENOENT / missing binary
  if (
    result.exitCode === null &&
    !result.aborted &&
    (/ENOENT/i.test(result.stderr) || result.stderr.includes("not found"))
  ) {
    return new GatewayError(
      "cli_not_found",
      `CLI executable '${executable}' was not found.`,
      503,
    );
  }

  if (result.aborted) {
    return new GatewayError("api_error", "Request aborted by client.", 499);
  }

  // Only inspect output for auth failures when the CLI actually failed: a
  // successful answer that merely mentions "401 Unauthorized" must not become an error.
  const failed = result.exitCode !== 0;
  const combined = `${result.stderr}\n${result.stdout}`;
  if (
    failed &&
    (CLI_AUTH_FAILURE_RE.test(combined) ||
      /auth(?:entication)?\s+(?:failed|error|required)/i.test(combined))
  ) {
    return new GatewayError(
      "authentication_error",
      `CLI '${executable}' is not logged in on the gateway host. Log it in as the user the gateway runs as and retry.`,
      401,
    );
  }

  if (result.exitCode !== null && result.exitCode !== 0) {
    return new GatewayError(
      "api_error",
      `CLI '${executable}' exited with code ${result.exitCode}.`,
      502,
    );
  }

  return null;
}
