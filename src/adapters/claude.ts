import type { CliInvocation, ModelConfig, NormalizedRequest, TokenUsage } from "../types.js";
import { GatewayError } from "../types.js";
import { formatRequestPrompt } from "../normalization/request.js";
import {
  collectRequestAttachments,
  isClaudeNativeImageMime,
} from "../normalization/attachments.js";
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
 * Claude Code (claude) headless invocation.
 * VERIFIED against @anthropic-ai/claude-code@2.1.289 --help and
 * https://code.claude.com/docs/en/cli-reference / headless docs.
 *
 * Prefer stream-json on stdin/stdout for structured + incremental output.
 */
export class ClaudeAdapter implements CliAdapter {
  readonly name = "claude";

  // none: `--tools ""` disables every built-in tool (Bash/Edit/Read/WebFetch/...)
  // and `--strict-mcp-config` (with no --mcp-config) ignores user/project MCP
  // servers, so the CLI can only chat. No read-only mode is offered.
  readonly toolFlags = {
    none: ["--tools", "", "--strict-mcp-config"],
    full: ["--dangerously-skip-permissions"],
  } as const;
  readonly modelFlag = "--model";
  readonly extraArgs = {
    "--effort": { takesValue: true },
    "--append-system-prompt": { takesValue: true },
    "--max-budget-usd": { takesValue: true },
  } as const;
  readonly credentialFiles = [".claude/.credentials.json"] as const;
  // CLAUDE_CONFIG_DIR=~/.claude in the image puts .claude.json inside it.
  readonly configFiles = [".claude/.claude.json", ".claude.json"] as const;
  readonly authEnv = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "CLAUDE_CONFIG_DIR"] as const;
  readonly loginArgs = ["auth", "login"] as const;
  readonly homeEnv = { CLAUDE_CONFIG_DIR: ".claude" } as const;

  buildInvocation(request: NormalizedRequest, config: ModelConfig): CliInvocation {
    const args = [
      "-p",
      "--output-format",
      "stream-json",
      "--input-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      ...policyArgs(this, config),
    ];

    const attachments = collectRequestAttachments(request.messages);
    const prompt = formatRequestPrompt(request, {
      attachmentMode: "native-media",
      includeStagedInstructions: false,
    });

    // Native stream-json user message on stdin (no prompt in argv).
    // Images (png/jpeg/gif/webp) and PDFs are passed as native Anthropic content
    // blocks so they work even with `--tools ""` (zero local file tools).
    const contentBlocks: Array<Record<string, unknown>> = [];
    for (const att of attachments) {
      if (isClaudeNativeImageMime(att.mimeType)) {
        contentBlocks.push({
          type: "image",
          source: {
            type: "base64",
            media_type: att.mimeType,
            data: att.data.toString("base64"),
          },
        });
      } else if (att.mimeType === "application/pdf") {
        contentBlocks.push({
          type: "document",
          source: {
            type: "base64",
            media_type: "application/pdf",
            data: att.data.toString("base64"),
          },
        });
      }
    }
    contentBlocks.push({ type: "text", text: prompt });

    const stdin =
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: contentBlocks,
        },
      }) + "\n";

    return {
      executable: config.executable,
      args,
      stdin,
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
      // Non-JSON line: treat as plain text delta (fixture-friendly).
      state.fullText += trimmed;
      return { deltas: [{ content: trimmed }] };
    }

    const type = evt.type;
    const deltas: LineParseResult["deltas"] = [];

    if (type === "rate_limit_event") {
      // {"type":"rate_limit_event","rate_limit_info":{"status":"rejected","resetsAt":1793944200,
      //  "rateLimitType":"five_hour",...}}. Only remember when the limit resets: the turn may
      // still go on (e.g. on overage). Whether it was refused shows in the error that follows
      // (a synthetic rate_limit message, a 429 or usage_limit_reached result).
      const info = evt.rate_limit_info as { status?: unknown; resetsAt?: unknown } | undefined;
      if (info?.status === "rejected" && typeof info.resetsAt === "number") {
        state.quota = { ...state.quota, retryAt: info.resetsAt * 1000 };
      }
      return { deltas };
    }

    if (type === "stream_event") {
      const event = evt.event as Record<string, unknown> | undefined;
      const delta = event?.delta as Record<string, unknown> | undefined;
      if (delta?.type === "text_delta" && typeof delta.text === "string") {
        state.fullText += delta.text;
        deltas.push({ content: delta.text });
      }
    } else if (type === "assistant") {
      // Claude emits synthetic assistant messages for API/auth failures, e.g.
      // {"type":"assistant","message":{"model":"<synthetic>","content":[{"text":"Not logged in · Please run /login"}]},
      //  "error":"authentication_failed","is_api_error_message":true}
      // Never forward those as model content.
      if (evt.is_api_error_message === true || typeof evt.error === "string") {
        const message = evt.message as { content?: Array<{ text?: string }> } | undefined;
        const text = (message?.content ?? []).map((b) => b.text ?? "").join("");
        if (evt.error === "authentication_failed" || CLI_AUTH_FAILURE_RE.test(text)) {
          return { deltas: [], done: true, error: cliAuthError("claude") };
        }
        // "You've hit your 5-hour limit · resets 1:50pm" / "Credit balance is too low"
        if (evt.error === "rate_limit" || evt.error === "billing_error") {
          state.quota = { ...state.quota, refused: true };
        }
        return { deltas: [] };
      }
      const message = evt.message as { content?: Array<{ type?: string; text?: string }> } | undefined;
      const text = (message?.content ?? [])
        .filter((b) => b.type === "text" && typeof b.text === "string")
        .map((b) => b.text!)
        .join("");
      if (text && !state.fullText.includes(text)) {
        // Only emit if we didn't already get it via partials.
        if (!state.fullText) {
          state.fullText += text;
          deltas.push({ content: text });
        }
      }
    } else if (type === "result") {
      const usageObj = evt.usage as
        | {
            input_tokens?: unknown;
            output_tokens?: unknown;
            cache_read_input_tokens?: unknown;
            cache_creation_input_tokens?: unknown;
          }
        | undefined;
      if (usageObj && typeof usageObj === "object") {
        const input = typeof usageObj.input_tokens === "number" ? usageObj.input_tokens : 0;
        const cacheRead =
          typeof usageObj.cache_read_input_tokens === "number"
            ? usageObj.cache_read_input_tokens
            : 0;
        const cacheCreate =
          typeof usageObj.cache_creation_input_tokens === "number"
            ? usageObj.cache_creation_input_tokens
            : 0;
        const output = typeof usageObj.output_tokens === "number" ? usageObj.output_tokens : 0;
        const totalInput = input + cacheRead + cacheCreate;
        if (totalInput > 0 || output > 0) {
          state.usage = {
            inputTokens: totalInput,
            outputTokens: output,
            ...(cacheRead > 0 ? { cachedInputTokens: cacheRead } : {}),
            ...(cacheCreate > 0 ? { cacheCreationTokens: cacheCreate } : {}),
          };
        }
      }
      if (evt.is_error) {
        const msg =
          typeof evt.result === "string"
            ? evt.result
            : "Claude CLI returned an error result.";
        if (CLI_AUTH_FAILURE_RE.test(msg)) {
          return { deltas: [], done: true, error: cliAuthError("claude") };
        }
        if (state.quota?.refused || evt.api_error_status === 429 || evt.api_error === "usage_limit_reached") {
          return { deltas: [], done: true, error: quotaError("claude", msg, state.quota?.retryAt) };
        }
        return {
          deltas: [],
          done: true,
          error: new GatewayError("api_error", msg, 502),
        };
      }
      if (typeof evt.result === "string" && evt.result && !state.fullText) {
        state.fullText = evt.result;
        deltas.push({ content: evt.result });
      }
      return { deltas, done: true };
    } else if (type === "content" && typeof evt.text === "string") {
      // Fixture-friendly simplified event
      state.fullText += evt.text;
      deltas.push({ content: evt.text });
    } else if (type === "error") {
      const msg =
        typeof evt.message === "string" ? evt.message : "Claude CLI error event.";
      return {
        deltas: [],
        done: true,
        error: CLI_AUTH_FAILURE_RE.test(msg)
          ? cliAuthError("claude")
          : new GatewayError("api_error", msg, 502),
      };
    }

    return { deltas };
  }

  finalize(state: AdapterParseState, stdout: string): { text: string; usage?: TokenUsage } {
    if (state.fullText) return { text: state.fullText, ...(state.usage ? { usage: state.usage } : {}) };
    // Fallback: try last JSON result line
    for (const line of stdout.split("\n").reverse()) {
      try {
        const evt = JSON.parse(line) as { type?: string; result?: string };
        if (evt.type === "result" && typeof evt.result === "string") {
          return { text: evt.result, ...(state.usage ? { usage: state.usage } : {}) };
        }
      } catch {
        /* continue */
      }
    }
    return { text: stdout.trim(), ...(state.usage ? { usage: state.usage } : {}) };
  }

  detectError(stderr: string, exitCode: number | null): GatewayError | null {
    if (CLI_AUTH_FAILURE_RE.test(stderr)) {
      return cliAuthError("claude");
    }
    if (exitCode === 127) {
      return new GatewayError("cli_not_found", "CLI executable 'claude' was not found.", 503);
    }
    return null;
  }
}
