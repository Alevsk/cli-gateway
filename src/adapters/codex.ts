import type { CliInvocation, ModelConfig, NormalizedRequest, TokenUsage } from "../types.js";
import { GatewayError } from "../types.js";
import { formatRequestPrompt } from "../normalization/request.js";
import { collectRequestAttachments, isImageMime } from "../normalization/attachments.js";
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
 * codex's usage-limit refusals (its `error` / `turn.failed` message), e.g.
 * "You’ve hit your usage limit. ... try again at 6:57 PM." (U+2019 apostrophe),
 * workspace credit/spend caps, API-key quota, and a 429 after its retries.
 */
const CODEX_QUOTA_RE =
  /you[’']ve hit your usage limit|usage_limit_reached|quota exceeded|out of credits|spend (?:limit|cap)|upgrade to plus|last status: 429\b/i;

/** `-c key=value` settings a model may override: reasoning and output style only. */
const CODEX_ALLOWED_CONFIG_KEYS: ReadonlySet<string> = new Set([
  "model_reasoning_effort",
  "model_reasoning_summary",
  "model_verbosity",
]);

function checkCodexConfigOverride(value: string): string | undefined {
  const eq = value.indexOf("=");
  const key = eq > 0 ? value.slice(0, eq) : "";
  if (CODEX_ALLOWED_CONFIG_KEYS.has(key)) return undefined;
  return `codex config overrides are limited to ${[...CODEX_ALLOWED_CONFIG_KEYS].join(", ")} (as key=value)`;
}

/**
 * OpenAI Codex CLI headless invocation.
 * VERIFIED against @openai/codex@0.160.0 `codex exec --help` and
 * https://developers.openai.com/codex/noninteractive
 *
 * `codex exec --json -` reads the prompt from stdin; --json emits JSONL events.
 */
export class CodexAdapter implements CliAdapter {
  readonly name = "codex";

  // read_only: `--sandbox read-only` pins codex's own read-only sandbox even if
  // ~/.codex/config.toml selects workspace-write / danger-full-access. Codex
  // still runs (read-only) shell commands there, so it has no `none` level.
  // full: codex's bubblewrap sandbox can't nest inside the gateway's, so the
  // gateway's bwrap is the sandbox.
  readonly toolFlags = {
    read_only: ["--sandbox", "read-only"],
    full: ["--dangerously-bypass-approvals-and-sandbox"],
  } as const;
  readonly modelFlag = "--model";
  readonly extraArgs = {
    "-c": { takesValue: true, checkValue: checkCodexConfigOverride },
    "--config": { takesValue: true, checkValue: checkCodexConfigOverride },
    "--ephemeral": { takesValue: false },
  } as const;
  readonly credentialFiles = [".codex/auth.json"] as const;
  readonly configFiles = [".codex/config.toml"] as const;
  readonly authEnv = ["CODEX_API_KEY", "OPENAI_API_KEY"] as const;
  readonly loginArgs = ["login", "--device-auth"] as const;
  readonly homeEnv = {} as const;

  buildInvocation(request: NormalizedRequest, config: ModelConfig): CliInvocation {
    // `--skip-git-repo-check` is protocol, not policy: requests run in an
    // isolated, non-git temp directory by default (codex otherwise exits with
    // "Not inside a trusted directory and --skip-git-repo-check was not specified.").
    const baseArgs = [
      "exec",
      "--json",
      ...policyArgs(this, config),
      "--skip-git-repo-check",
      "-",
    ];

    // Pass staged image attachments natively via `-i <FILE>` before trailing `-`.
    const imageFlags: string[] = [];
    for (const att of collectRequestAttachments(request.messages)) {
      if (isImageMime(att.mimeType) && att.stagedPath) {
        imageFlags.push("-i", att.stagedPath);
      }
    }
    const args = [...baseArgs.slice(0, -1), ...imageFlags, "-"];

    return {
      executable: config.executable,
      args,
      stdin: formatRequestPrompt(request),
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
    const type = String(evt.type ?? evt.msg ?? "");

    // Observed / documented Codex JSONL shapes vary by version.
    // Handle common message fields and a fixture-friendly `content` type.
    if (type === "content" && typeof evt.text === "string") {
      state.fullText += evt.text;
      deltas.push({ content: evt.text });
      return { deltas };
    }
    if (type === "stream_event") {
      const event = evt.event as { delta?: { type?: string; text?: string } } | undefined;
      if (event?.delta?.type === "text_delta" && typeof event.delta.text === "string") {
        state.fullText += event.delta.text;
        deltas.push({ content: event.delta.text });
      }
      return { deltas };
    }
    if (type === "result") {
      if (typeof evt.result === "string" && evt.result && !state.fullText) {
        state.fullText = evt.result;
        deltas.push({ content: evt.result });
      }
      return { deltas, done: true };
    }
    if (type === "done" || type === "turn.completed" || type === "task_complete") {
      const usageObj = evt.usage as
        | { input_tokens?: unknown; cached_input_tokens?: unknown; output_tokens?: unknown }
        | undefined;
      if (usageObj && typeof usageObj === "object") {
        const input = typeof usageObj.input_tokens === "number" ? usageObj.input_tokens : 0;
        const cached =
          typeof usageObj.cached_input_tokens === "number" ? usageObj.cached_input_tokens : 0;
        const output = typeof usageObj.output_tokens === "number" ? usageObj.output_tokens : 0;
        if (input > 0 || output > 0) {
          state.usage = {
            inputTokens: input,
            outputTokens: output,
            ...(cached > 0 ? { cachedInputTokens: cached } : {}),
          };
        }
      }
      return { deltas, done: true };
    }
    if (type === "error" || type === "turn.failed") {
      const msg =
        typeof evt.message === "string"
          ? evt.message
          : typeof (evt.error as { message?: string })?.message === "string"
            ? (evt.error as { message: string }).message
            : "Codex CLI error.";
      if (CLI_AUTH_FAILURE_RE.test(msg)) {
        // Fail fast: codex otherwise retries a 401 ~10 times before turn.failed.
        return { deltas: [], done: true, error: cliAuthError("codex") };
      }
      // Codex reports transient retries as `error` events
      // ("Reconnecting... 2/5 (stream disconnected ...)"); they are not terminal.
      if (type === "error" && /^\s*reconnecting\b/i.test(msg)) {
        return { deltas: [] };
      }
      if (CODEX_QUOTA_RE.test(msg)) {
        return { deltas: [], done: true, error: quotaError("codex", msg) };
      }
      return {
        deltas: [],
        done: true,
        error: new GatewayError("api_error", msg, 502),
      };
    }

    // item.completed / agent_message style
    const item = evt.item as { type?: string; text?: string; content?: string } | undefined;
    if (item && (item.type === "agent_message" || item.type === "message")) {
      const text = item.text ?? item.content ?? "";
      if (text) {
        state.fullText += text;
        deltas.push({ content: text });
      }
    }

    if (typeof evt.text === "string" && (type.includes("message") || type === "agent_message")) {
      state.fullText += evt.text;
      deltas.push({ content: evt.text });
    }

    // Some versions nest under msg
    const msg = evt.msg as Record<string, unknown> | undefined;
    if (msg && typeof msg === "object") {
      if (typeof msg.text === "string") {
        state.fullText += msg.text;
        deltas.push({ content: msg.text });
      }
      const message = msg.message as { content?: string; text?: string } | undefined;
      const t = message?.content ?? message?.text;
      if (typeof t === "string") {
        state.fullText += t;
        deltas.push({ content: t });
      }
    }

    return { deltas };
  }

  finalize(state: AdapterParseState, stdout: string): { text: string; usage?: TokenUsage } {
    if (state.fullText) {
      return { text: state.fullText, ...(state.usage ? { usage: state.usage } : {}) };
    }
    // Non-JSON fallback: last non-empty line of plain stdout
    const lines = stdout.split("\n").map((l) => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        JSON.parse(lines[i]!);
      } catch {
        return { text: lines[i]!, ...(state.usage ? { usage: state.usage } : {}) };
      }
    }
    return { text: stdout.trim(), ...(state.usage ? { usage: state.usage } : {}) };
  }

  detectError(stderr: string): GatewayError | null {
    if (CLI_AUTH_FAILURE_RE.test(stderr) || /\bsign in\b|\bcodex login\b/i.test(stderr)) {
      return cliAuthError("codex");
    }
    return null;
  }
}
