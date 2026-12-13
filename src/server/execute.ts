import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { credentialEnv, type CliAdapter } from "../adapters/base.js";
import { type ConcurrencyLimiter, mapProcessFailure, runProcess } from "../process/runner.js";
import { logError, logInfo, logWarn } from "../logging/logger.js";
import { forceRemove } from "../process/cleanup.js";
import { sandboxFor, type SandboxSession } from "../sandbox/index.js";
import { loginStateHome } from "../config/accounts.js";
import {
  stageRequestAttachments,
  validateRequestAttachments,
} from "../normalization/attachments.js";
import {
  GatewayError,
  type ModelConfig,
  type NormalizedRequest,
  type ServerConfig,
  type TokenUsage,
} from "../types.js";

export type ExecuteCallbacks = {
  onDelta: (text: string) => void;
  onComplete: (fullText: string, usage?: TokenUsage) => void;
  onError: (err: GatewayError) => void;
};

export async function executeAdapterRequest(opts: {
  requestId: string;
  request: NormalizedRequest;
  /** The single-login model actually run, when it differs from request.model (a fallback list). */
  modelId?: string;
  config: ModelConfig;
  adapter: CliAdapter;
  /** The model's login-wide limiter (ModelRegistry builds one per login). */
  limiter: ConcurrencyLimiter;
  server: ServerConfig;
  signal?: AbortSignal;
  callbacks: ExecuteCallbacks;
}): Promise<void> {
  const { requestId, request, config, adapter, limiter, server, signal } = opts;
  // Exactly one terminal callback per request, whatever path ends it.
  let responded = false;
  const callbacks: ExecuteCallbacks = {
    onDelta: (text) => {
      if (!responded) opts.callbacks.onDelta(text);
    },
    onComplete: (fullText, usage) => {
      if (responded) return;
      responded = true;
      opts.callbacks.onComplete(fullText, usage);
    },
    onError: (err) => {
      if (responded) return;
      responded = true;
      opts.callbacks.onError(err);
    },
  };
  const started = Date.now();
  const servedBy = opts.modelId && opts.modelId !== request.model ? { served_by: opts.modelId } : {};

  let release: (() => void) | undefined;
  let tempDir: string | undefined;
  let attachmentStagingDir: string | undefined;
  let stagedAttachments: Array<{ stagedPath?: string; relativePath?: string }> | undefined;
  let sandbox: SandboxSession | undefined;
  try {
    release = await limiter.acquire();
  } catch (err) {
    if (err instanceof GatewayError) {
      callbacks.onError(err);
      return;
    }
    throw err;
  }

  const cleanupWorkspace = async () => {
    if (sandbox) {
      const s = sandbox;
      sandbox = undefined;
      await s.close().catch((e: unknown) => {
        logWarn("failed to close sandbox", {
          request_id: requestId,
          error: e instanceof Error ? e.message : String(e),
        });
      });
    }
    if (stagedAttachments) {
      for (const att of stagedAttachments) {
        delete att.stagedPath;
        delete att.relativePath;
      }
      stagedAttachments = undefined;
    }
    if (attachmentStagingDir) {
      const dir = attachmentStagingDir;
      attachmentStagingDir = undefined;
      await forceRemove(dir).catch((e: unknown) => {
        logError("failed to remove staged attachment directory", {
          request_id: requestId,
          error: e instanceof Error ? e.message : String(e),
        });
      });
    }
    if (tempDir) {
      const dir = tempDir;
      tempDir = undefined;
      await forceRemove(dir).catch((e: unknown) => {
        logError("failed to remove request working directory", {
          request_id: requestId,
          error: e instanceof Error ? e.message : String(e),
        });
      });
    }
  };

  try {
    validateRequestAttachments(request, {
      maxCount: server.max_attachments_per_request,
      maxBytes: server.max_attachment_bytes,
    });

    if (server.debug_log_prompts) {
      logInfo("debug prompt", {
        request_id: requestId,
        model: request.model,
        ...servedBy,
        prompt: request.messages.map((m) => `${m.role}:${m.content}`).join(" | "),
      });
    }

    // Prepare the per-request working directory BEFORE buildInvocation so any
    // attachments can be materialized to disk and referenced by adapter flags
    // (codex -i, opencode -f) or workspace reads (agy read_file).
    let workDir = config.working_directory;
    if (!workDir) {
      // No per-model working_directory: never run in the gateway's own cwd (the
      // repo / install dir), where agentic CLIs could read or edit gateway source
      // and config. Use a fresh private (0700) dir per request, removed afterwards,
      // so requests cannot see each other's files either.
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "cli-gateway-"));
      workDir = tempDir;
    }

    const safeReqId = requestId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 36) || "req";
    const subDirName = tempDir
      ? ".cli-gateway-attachments"
      : path.join(".cli-gateway-attachments", safeReqId);
    const staged = await stageRequestAttachments(request, workDir, subDirName);
    if (staged) {
      stagedAttachments = staged.attachments;
      // Only remove stagingDir explicitly when using a caller-owned working_directory
      // (tempDir is removed recursively in full below).
      if (!tempDir) {
        attachmentStagingDir = staged.stagingDir;
      }
    }

    let invocation = adapter.buildInvocation(request, config);
    if (!invocation.cwd) {
      invocation.cwd = workDir;
    }
    sandbox = await sandboxFor(config.sandbox_config).open({
      requestId,
      workDir,
      stateHome: loginStateHome(config.account),
      credentialFiles: config.credential_files ?? adapter.credentialFiles,
      configFiles: config.config_files ?? adapter.configFiles,
      authEnv: credentialEnv(adapter, config),
    });
    invocation = sandbox.wrap(invocation);
    const state = adapter.createParseState();
    let streamError: GatewayError | undefined;

    const result = await runProcess(invocation, {
      timeoutMs: config.timeout_seconds * 1000,
      maxOutputBytes: config.max_output_bytes ?? server.max_output_bytes,
      killGraceMs: (config.kill_grace_seconds ?? server.kill_grace_seconds) * 1000,
      signal,
      lineMode: true,
      onStdoutLine: (line) => {
        const parsed = adapter.parseLine(line, state);
        for (const d of parsed.deltas) {
          if (d.content) callbacks.onDelta(d.content);
        }
        if (parsed.error) streamError = parsed.error;
      },
    });

    const duration = Date.now() - started;

    if (streamError) {
      logInfo("request complete", {
        request_id: requestId,
        model: request.model,
        ...servedBy,
        adapter: adapter.name,
        duration_ms: duration,
        exit_code: result.exitCode,
        streaming: request.stream,
        error_type: streamError.type,
      });
      callbacks.onError(streamError);
      return;
    }

    // Adapter stderr heuristics only apply to a genuine CLI failure. A successful
    // run whose stderr merely mentions "401"/"unauthorized" (e.g. an MCP server
    // warning) must complete normally, and timeouts/truncation/aborts keep their
    // own error mapping in mapProcessFailure.
    const cliFailed =
      result.exitCode !== 0 && !result.timedOut && !result.truncated && !result.aborted;
    const adapterErr = cliFailed
      ? (adapter.detectError?.(result.stderr, result.exitCode) ?? null)
      : null;
    const procErr =
      adapterErr ??
      mapProcessFailure(result, config.executable, adapter.name);

    // If aborted, mapProcessFailure returns api_error 499 — surface that.
    if (procErr) {
      // Missing binary: spawn error with null exit and ENOENT in stderr
      if (
        result.exitCode === null &&
        !result.timedOut &&
        !result.aborted &&
        (result.stderr.includes("ENOENT") || /spawn .* ENOENT/i.test(result.stderr))
      ) {
        const err = new GatewayError(
          "cli_not_found",
          `CLI executable '${config.executable}' was not found.`,
          503,
        );
        logInfo("request complete", {
          request_id: requestId,
          model: request.model,
          ...servedBy,
          adapter: adapter.name,
          duration_ms: duration,
          exit_code: result.exitCode,
          streaming: request.stream,
          error_type: err.type,
        });
        callbacks.onError(err);
        return;
      }

      logInfo("request complete", {
        request_id: requestId,
        model: request.model,
        ...servedBy,
        adapter: adapter.name,
        duration_ms: duration,
        exit_code: result.exitCode,
        streaming: request.stream,
        error_type: procErr.type,
      });
      callbacks.onError(procErr);
      return;
    }

    const { text, usage } = adapter.finalize(state, result.stdout);
    await cleanupWorkspace();
    logInfo("request complete", {
      request_id: requestId,
      model: request.model,
      ...servedBy,
      adapter: adapter.name,
      duration_ms: duration,
      exit_code: result.exitCode,
      streaming: request.stream,
      error_type: null,
    });
    callbacks.onComplete(text, usage);
  } catch (err) {
    // Callers start this without awaiting/catching (routes wrap it in a bare
    // Promise), so a throw here (attachment validation, sandbox setup, a CLI
    // missing from PATH) must become an error response, not a hung request.
    if (!(err instanceof GatewayError)) {
      logError("request failed", {
        request_id: requestId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    const gatewayErr =
      err instanceof GatewayError
        ? err
        : new GatewayError("api_error", "Gateway failed to run the CLI (see gateway logs).", 500);
    logInfo("request complete", {
      request_id: requestId,
      model: request.model,
      ...servedBy,
      adapter: adapter.name,
      duration_ms: Date.now() - started,
      exit_code: null,
      streaming: request.stream,
      error_type: gatewayErr.type,
    });
    callbacks.onError(gatewayErr);
  } finally {
    // Copy refreshed credentials back and remove the workspace BEFORE the next
    // queued request for this CLI starts (it copies the same login in).
    await cleanupWorkspace();
    release?.();
  }
}
