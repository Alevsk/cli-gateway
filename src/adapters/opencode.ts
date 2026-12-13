import type { CliInvocation, ModelConfig, NormalizedRequest, TokenUsage } from "../types.js";
import { GatewayError } from "../types.js";
import { formatRequestPrompt } from "../normalization/request.js";
import { collectRequestAttachments } from "../normalization/attachments.js";
import {
  type AdapterParseState,
  CLI_AUTH_FAILURE_RE,
  type CliAdapter,
  cliAuthError,
  type LineParseResult,
  policyArgs,
  quotaError,
} from "./base.js";

/**
 * OpenCode CLI headless invocation.
 * VERIFIED with a real chat completion against opencode-ai@1.18.35 (Linux, Docker),
 * `opencode run --help` and
 * https://opencode.ai/docs/cli/
 *
 * `opencode run --format json [message...]` — prompt is a positional argument
 * (no documented stdin prompt mode). spawn({shell:false}) still prevents injection.
 * We ALSO write the prompt to stdin for fixture compatibility / future CLI support.
 */
/** opencode 2.x error types for a usage/plan limit (not request errors like a context limit). */
const OPENCODE_QUOTA_TYPES: ReadonlySet<string> = new Set([
  "provider.quota",
  "provider.rate-limit",
  "free-limit",
  "go-limit",
  "budget-limit",
  "chatgpt-limit",
]);

export class OpenCodeAdapter implements CliAdapter {
  readonly name = "opencode";

  // opencode's own default permissions already allow its tools (bash, edit,
  // webfetch) without asking and no CLI flag denies them, so `full` is the only
  // level it can honestly offer. It adds no flag: `--auto` would also approve
  // whatever the operator's opencode.json leaves at "ask", and the gateway
  // never grants more than the CLI's own config does.
  readonly toolFlags = { full: [] } as const;
  readonly modelFlag = "--model";
  readonly extraArgs = {
    // Needed by builds that attach to a shared background service (Homebrew 2.0.x).
    "--standalone": { takesValue: false },
    "--log-level": { takesValue: true },
  } as const;
  readonly credentialFiles = [".local/share/opencode/auth.json"] as const;
  readonly configFiles = [".config/opencode/opencode.json", ".config/opencode/config.json"] as const;
  readonly authEnv = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY"] as const;
  readonly loginArgs = ["auth", "login"] as const;
  readonly homeEnv = {} as const;

  buildInvocation(request: NormalizedRequest, config: ModelConfig): CliInvocation {
    const attachments = collectRequestAttachments(request.messages);
    const fileFlags: string[] = [];
    for (const att of attachments) {
      if (att.stagedPath) {
        fileFlags.push("-f", att.stagedPath);
      }
    }
    // When staged files are attached natively via `-f`, avoid duplicating large
    // text bodies onto the positional argv prompt (Linux MAX_ARG_STRLEN is 128 KiB).
    const prompt =
      fileFlags.length > 0
        ? formatRequestPrompt(request, {
            attachmentMode: "native-media",
            includeStagedInstructions: false,
          })
        : formatRequestPrompt(request);
    // The prompt is always the final argv element, after the protocol args,
    // policy args and any `-f <file>` flags (there is no stdin prompt mode). The
    // serialized prompt starts with "[ROLE]", so it is never parsed as a flag;
    // spawn({shell:false}) keeps it injection-safe. It is also written to stdin for fixtures.
    // No `--standalone`: opencode 1.x (npm `opencode-ai`, the official
    // installer and GitHub releases; 1.18.35 at time of writing) rejects it and
    // prints usage. 1.x `run` already starts its own in-process server. Builds
    // that attach to a shared background service (e.g. Homebrew 2.0.x) need
    // `extra_args: ["--standalone"]`.
    return {
      executable: config.executable,
      args: ["run", "--format", "json", ...policyArgs(this, config), ...fileFlags, prompt],
      stdin: prompt,
      cwd: config.working_directory,
    };
  }

  createParseState(): AdapterParseState {
    return { buffer: "", fullText: "" };
  }

  parseLine(line: string, state: AdapterParseState): LineParseResult {
    const trimmed = line.trim();
    if (!trimmed) return { deltas: [] };
    let evt: Record<string, unknown>;
    try {
      evt = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      state.fullText += trimmed;
      return { deltas: [{ content: trimmed }] };
    }

    const deltas: LineParseResult["deltas"] = [];
    const type = evt.type;

    if (type === "text") {
      const part = evt.part as { text?: string } | undefined;
      const text =
        typeof part?.text === "string"
          ? part.text
          : typeof evt.text === "string"
            ? evt.text
            : "";
      if (text) {
        state.fullText += text;
        deltas.push({ content: text });
      }
    } else if (type === "content" && typeof evt.text === "string") {
      state.fullText += evt.text;
      deltas.push({ content: evt.text });
    } else if (type === "step_finish") {
      const part = evt.part as
        | {
            reason?: string;
            tokens?: {
              input?: unknown;
              output?: unknown;
              cache?: { read?: unknown; write?: unknown };
            };
          }
        | undefined;
      if (part?.tokens && typeof part.tokens === "object") {
        const input = typeof part.tokens.input === "number" ? part.tokens.input : 0;
        const output = typeof part.tokens.output === "number" ? part.tokens.output : 0;
        const cacheRead =
          typeof part.tokens.cache?.read === "number" ? part.tokens.cache.read : 0;
        const cacheWrite =
          typeof part.tokens.cache?.write === "number" ? part.tokens.cache.write : 0;
        if (input > 0 || output > 0) {
          state.usage = {
            inputTokens: input + cacheRead + cacheWrite,
            outputTokens: output,
            ...(cacheRead > 0 ? { cachedInputTokens: cacheRead } : {}),
            ...(cacheWrite > 0 ? { cacheCreationTokens: cacheWrite } : {}),
          };
        }
      }
      if (!part?.reason || part.reason === "stop") {
        return { deltas, done: true };
      }
    } else if (type === "error") {
      // v1: {error:{name:"ProviderAuthError",data:{message}}}
      // v2 (2.0.20): {error:{type:"provider.no-route",message:"Model unavailable: openai/gpt-5"}}
      const err = evt.error as
        | {
            data?: { message?: string; statusCode?: unknown };
            name?: string;
            type?: string;
            message?: string;
            status?: unknown;
            retryAfterMs?: unknown;
          }
        | undefined;
      const msg =
        err?.data?.message ??
        err?.message ??
        (typeof evt.message === "string" ? evt.message : "OpenCode error.");
      const kind = `${err?.name ?? ""} ${err?.type ?? ""}`;
      // v1: APIError with data.statusCode 429 (after its own retries); v2: typed
      // provider.quota / provider.rate-limit and its plan limits.
      if (err?.data?.statusCode === 429 || err?.status === 429 || OPENCODE_QUOTA_TYPES.has(err?.type ?? "")) {
        const retryAt = typeof err?.retryAfterMs === "number" ? Date.now() + err.retryAfterMs : undefined;
        return { deltas: [], done: true, error: quotaError("opencode", msg, retryAt) };
      }
      return {
        deltas: [],
        done: true,
        error:
          /auth/i.test(kind) || CLI_AUTH_FAILURE_RE.test(msg)
            ? cliAuthError("opencode")
            : new GatewayError("api_error", msg, 502),
      };
    }

    return { deltas };
  }

  finalize(state: AdapterParseState, stdout: string): { text: string; usage?: TokenUsage } {
    if (state.fullText) {
      return { text: state.fullText, ...(state.usage ? { usage: state.usage } : {}) };
    }
    return { text: stdout.trim(), ...(state.usage ? { usage: state.usage } : {}) };
  }

  detectError(stderr: string): GatewayError | null {
    if (CLI_AUTH_FAILURE_RE.test(stderr)) {
      return cliAuthError("opencode");
    }
    return null;
  }
}
