import type { CliInvocation, ModelConfig, NormalizedRequest, TokenUsage } from "../types.js";
import { GatewayError } from "../types.js";
import { formatRequestPrompt } from "../normalization/request.js";
import { collectRequestAttachments, isImageMime } from "../normalization/attachments.js";

/**
 * grok's plan-limit refusals (its `error` event), e.g. "You’ve reached your free
 * Grok Build usage limit for now", "You’ve hit the rate limit for your plan",
 * "subscription:free-usage-exhausted". Not its transient "Rate limited: stream
 * error ... Semaphore timeout", which is no plan limit.
 */
const GROK_QUOTA_RE =
  /you[’']ve (?:reached|hit) (?:your|the) .*?\b(?:usage|rate|credit) limit|team[’']s API rate limit|free-usage-exhausted|weekly limit|out of credits|spending cap|insufficient_quota/i;

/** Stay safely below Linux MAX_ARG_STRLEN (128 KiB) when passing `--prompt-json` on argv. */
const GROK_PROMPT_JSON_MAX_BYTES = 96 * 1024;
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
 * xAI Grok Build CLI headless invocation.
 * VERIFIED against @xai-official/grok@1.0.46 --help and
 * https://docs.x.ai/build/cli/headless-scripting
 *
 * `-p/--single` requires a prompt value; prefer `--prompt-file /dev/stdin` so the
 * prompt is not placed on the argv (avoids process-list exposure / length limits).
 * Output: `--output-format streaming-json` (NDJSON events: text, end, error, …).
 */
export class GrokAdapter implements CliAdapter {
  readonly name = "grok";

  // none: `--permission-mode dontAsk` never prompts and denies any tool call
  // that is not pre-approved by an --allow rule (extra_args can't add one, so
  // none is). full: `--always-approve` auto-approves every tool (shell, file edits).
  readonly toolFlags = {
    none: ["--permission-mode", "dontAsk"],
    full: ["--always-approve"],
  } as const;
  readonly modelFlag = "--model";
  readonly extraArgs = {
    "--reasoning-effort": { takesValue: true },
    "--max-turns": { takesValue: true },
    "--disable-web-search": { takesValue: false },
    "--no-subagents": { takesValue: false },
  } as const;
  readonly credentialFiles = [".grok/auth.json"] as const;
  readonly configFiles = [".grok/config.toml"] as const;
  readonly authEnv = ["XAI_API_KEY"] as const;
  readonly loginArgs = ["login", "--device-auth"] as const;
  readonly homeEnv = {} as const;

  buildInvocation(request: NormalizedRequest, config: ModelConfig): CliInvocation {
    const flags = policyArgs(this, config);
    const attachments = collectRequestAttachments(request.messages);
    const imageAtts = attachments.filter((a) => isImageMime(a.mimeType));

    // When image attachments exist, prefer Grok's native ACP `--prompt-json`
    // content blocks if the payload fits safely within argv limits — giving
    // native vision under `--permission-mode dontAsk`.
    if (imageAtts.length > 0) {
      const prompt = formatRequestPrompt(request, {
        attachmentMode: "native-media",
        includeStagedInstructions: false,
      });
      const acpBlocks: Array<Record<string, unknown>> = imageAtts.map((a) => ({
        type: "image",
        mimeType: a.mimeType,
        data: a.data.toString("base64"),
      }));
      acpBlocks.push({ type: "text", text: prompt });
      const promptJson = JSON.stringify(acpBlocks);
      if (Buffer.byteLength(promptJson, "utf8") <= GROK_PROMPT_JSON_MAX_BYTES) {
        return {
          executable: config.executable,
          args: ["--prompt-json", promptJson, "--output-format", "streaming-json", ...flags],
          cwd: config.working_directory,
        };
      }
    }

    const args = ["--prompt-file", "/dev/stdin", "--output-format", "streaming-json", ...flags];
    return {
      executable: config.executable,
      args,
      stdin: formatRequestPrompt(request),
      // grok opens --prompt-file by path. On Linux, Node's stdin pipe is a
      // socketpair and opening /dev/stdin on it fails with ENXIO
      // ("Failed to read '/dev/stdin': No such device or address"), so hand the
      // prompt over as an unlinked regular file instead.
      stdinAsFile: true,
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
      const text =
        typeof evt.data === "string"
          ? evt.data
          : typeof evt.text === "string"
            ? evt.text
            : typeof evt.content === "string"
              ? evt.content
              : "";
      if (text) {
        state.fullText += text;
        deltas.push({ content: text });
      }
    } else if (type === "content" && typeof evt.text === "string") {
      state.fullText += evt.text;
      deltas.push({ content: evt.text });
    } else if (type === "end") {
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
        const output = typeof usageObj.output_tokens === "number" ? usageObj.output_tokens : 0;
        const cacheRead =
          typeof usageObj.cache_read_input_tokens === "number"
            ? usageObj.cache_read_input_tokens
            : 0;
        const cacheCreate =
          typeof usageObj.cache_creation_input_tokens === "number"
            ? usageObj.cache_creation_input_tokens
            : 0;
        if (input > 0 || output > 0) {
          state.usage = {
            inputTokens: input,
            outputTokens: output,
            ...(cacheRead > 0 ? { cachedInputTokens: cacheRead } : {}),
            ...(cacheCreate > 0 ? { cacheCreationTokens: cacheCreate } : {}),
          };
        }
      }
      return { deltas, done: true };
    } else if (type === "error") {
      const msg = typeof evt.message === "string" ? evt.message : "Grok CLI error.";
      return {
        deltas: [],
        done: true,
        error: GROK_QUOTA_RE.test(msg)
          ? quotaError("grok", msg)
          : CLI_AUTH_FAILURE_RE.test(msg)
            ? cliAuthError("grok")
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
      return cliAuthError("grok");
    }
    return null;
  }
}
