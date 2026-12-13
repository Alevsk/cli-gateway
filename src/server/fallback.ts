import type { ModelTarget } from "../config/models.js";
import { logInfo } from "../logging/logger.js";
import type { GatewayError, NormalizedRequest, ServerConfig } from "../types.js";
import { executeAdapterRequest, type ExecuteCallbacks } from "./execute.js";

/** Until when (epoch ms) a model is skipped in fallback lists after its login reported its usage limit. */
const cooldowns = new Map<string, number>();

/** Upper bound for a cooldown taken from a CLI's reported reset time (agy reports weekly resets). */
const MAX_COOLDOWN_MS = 8 * 24 * 3600 * 1000;

/** Forget every cooldown (tests). */
export function resetCooldowns(): void {
  cooldowns.clear();
}

/**
 * Whether a failed attempt may move on to the next model: the failure is the
 * login's (out of quota, not logged in, CLI missing), not the request's, so
 * another login can still answer. Timeouts, CLI errors, invalid requests,
 * aborts and shutdown end the request.
 */
export function isFallbackError(err: GatewayError): boolean {
  return err.reason === "quota" || err.type === "authentication_error" || err.type === "cli_not_found";
}

/**
 * Run a request on its model, or on a fallback list's members in order.
 *
 * A member is skipped while it cools down after a quota refusal (until the
 * CLI's reported reset, else `server.fallback_cooldown_seconds`); if every
 * member is cooling down they are all tried anyway. The next member is tried
 * only when the attempt failed for its login (`isFallbackError`) before the
 * CLI produced any text, the client is still connected, and the attempt has
 * fully finished (limiter slot released, sandbox closed), since a fallback
 * re-runs the whole request. When every member fails for its login, the first
 * quota refusal is reported (else the first error); when a member fails for
 * another reason, that error is.
 */
export async function executeModel(opts: {
  requestId: string;
  request: NormalizedRequest;
  targets: readonly ModelTarget[];
  server: ServerConfig;
  signal?: AbortSignal;
  callbacks: ExecuteCallbacks;
  now?: () => number;
}): Promise<void> {
  const { requestId, request, targets, server, signal, callbacks } = opts;
  const now = opts.now ?? Date.now;
  const ready = targets.filter((t) => (cooldowns.get(t.id) ?? 0) <= now());
  const order = targets.length > 1 && ready.length > 0 ? ready : targets;
  if (order.length < targets.length) {
    logInfo("fallback skip", {
      request_id: requestId,
      model: request.model,
      cooling_down: targets.filter((t) => !order.includes(t)).map((t) => t.id),
    });
  }

  let reported: GatewayError | undefined;
  for (let i = 0; i < order.length; i++) {
    const target = order[i]!;
    let producedText = false;
    let completed = false;
    let error: GatewayError | undefined;
    await executeAdapterRequest({
      requestId,
      request,
      modelId: target.id,
      config: target.config,
      adapter: target.adapter,
      limiter: target.limiter,
      server,
      signal,
      callbacks: {
        onDelta: (text) => {
          producedText = true;
          callbacks.onDelta(text);
        },
        onComplete: (text, usage) => {
          completed = true;
          callbacks.onComplete(text, usage);
        },
        onError: (err) => {
          error = err;
        },
      },
    });
    if (completed || !error) return;

    const failed: GatewayError = error;
    if (failed.reason === "quota" && targets.length > 1) {
      const fallbackUntil = now() + server.fallback_cooldown_seconds * 1000;
      const until = Math.min(failed.retryAt ?? fallbackUntil, now() + MAX_COOLDOWN_MS);
      cooldowns.set(target.id, Math.max(until, now()));
    }
    // Of the login failures, report the first quota refusal (it says when to retry), else the first.
    if (!reported || (failed.reason === "quota" && reported.reason !== "quota")) reported = failed;
    const next = order[i + 1];
    if (!next || producedText || signal?.aborted || !isFallbackError(failed)) {
      callbacks.onError(isFallbackError(failed) ? reported : failed);
      return;
    }
    logInfo("fallback", {
      request_id: requestId,
      model: request.model,
      from: target.id,
      to: next.id,
      reason: failed.reason ?? failed.type,
    });
  }
}
