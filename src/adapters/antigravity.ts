import fs from "node:fs";
import path from "node:path";
import type {
  CliInvocation,
  ModelConfig,
  NormalizedAttachment,
  NormalizedRequest,
  TokenUsage,
} from "../types.js";
import { GatewayError } from "../types.js";
import {
  collectRequestAttachments,
  isTextLikeAttachment,
  MAX_INLINE_TEXT_BYTES,
} from "../normalization/attachments.js";
import { formatRequestPrompt } from "../normalization/request.js";
import {
  type AdapterParseState,
  CLI_AUTH_FAILURE_RE,
  type CliAdapter,
  cliAuthError,
  type LineParseResult,
  policyArgs,
  quotaError,
  resetInToEpoch,
} from "./base.js";

function tryRealpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function isSameOrAncestor(candidate: string, target: string): boolean {
  if (candidate === target) return true;
  const prefix = candidate.endsWith("/") ? candidate : `${candidate}/`;
  return target.startsWith(prefix);
}

/**
 * Enumerate every existing filesystem sibling outside `allowedDirs` along the
 * ancestor chain from `/` down to each allowed directory, producing
 * `read_file(<path>)` deny rules. Returns `null` if root enumeration fails
 * (caller must fail closed and keep `read_file(*)`).
 */
function buildComplementReadDenyRules(allowedDirs: string[]): string[] | null {
  if (path.sep !== "/" || allowedDirs.length === 0) return null;

  const logicalAllowed = allowedDirs.map((d) => path.resolve(d));
  const canonicalAllowed = allowedDirs.map((d) => tryRealpath(d));
  const allAllowedTargets = Array.from(new Set([...logicalAllowed, ...canonicalAllowed]));

  const visited = new Set<string>();
  const denySet = new Set<string>();

  for (const walkTarget of allAllowedTargets) {
    const segments = walkTarget.split("/").filter(Boolean);
    let cur = "/";
    for (const seg of segments) {
      if (!visited.has(cur)) {
        visited.add(cur);
        let entries: string[];
        try {
          entries = fs.readdirSync(cur);
        } catch {
          if (cur === "/") return null; // fail closed if we cannot inspect root
          cur = path.posix.join(cur, seg);
          continue;
        }
        for (const entry of entries) {
          // Skip names that cannot safely fit in `read_file(...)` rule syntax.
          if (/[\r\n)]/.test(entry)) continue;
          const fullPath = path.posix.join(cur, entry);
          const entryReal = tryRealpath(fullPath);
          const overlapsAllowed = allAllowedTargets.some(
            (target) => isSameOrAncestor(fullPath, target) || isSameOrAncestor(entryReal, target),
          );
          if (!overlapsAllowed) {
            denySet.add(`read_file(${fullPath})`);
          }
        }
      }
      cur = path.posix.join(cur, seg);
    }
  }

  return Array.from(denySet);
}

/**
 * agy `--settings` for `tools: none`. Deny beats allow, so the deny-all
 * `read_file(*)` would also block per-request staged attachments. For requests
 * with non-inlined staged files on disk, `read_file(*)` is replaced (for this
 * invocation only) by explicit denies on every path outside the request's
 * private attachment directory plus an allow rule for that directory. Requests
 * without staged disk files get the plain deny-all policy, and so does any
 * request whose complement rules cannot be built (fail closed).
 */
export function antigravityNoToolsSettings(diskFiles: NormalizedAttachment[]): string {
  if (diskFiles.length === 0) return ANTIGRAVITY_DENY_ALL_SETTINGS;
  const allowedDirs = Array.from(
    new Set(
      diskFiles
        .map((f) => f.stagedPath)
        .filter((p): p is string => Boolean(p))
        .map((p) => path.dirname(p)),
    ),
  );
  const complementDenies = buildComplementReadDenyRules(allowedDirs);
  if (!complementDenies) return ANTIGRAVITY_DENY_ALL_SETTINGS;

  const allow = Array.from(
    new Set(
      allowedDirs.flatMap((dir) => {
        const resolved = path.resolve(dir);
        const canonical = tryRealpath(dir);
        return resolved === canonical
          ? [`read_file(${canonical})`]
          : [`read_file(${canonical})`, `read_file(${resolved})`];
      }),
    ),
  );
  const deny = Array.from(
    new Set([
      ...ANTIGRAVITY_DENY_ALL_RULES.filter((r) => r !== "read_file(*)"),
      ...complementDenies,
    ]),
  );
  return JSON.stringify({ permissions: { allow, ask: [], deny } });
}

/**
 * Google Antigravity CLI headless invocation.
 * VERIFIED with a real chat completion against agy 1.3.0 (Linux, in Docker) and
 * https://antigravity.google/docs/cli/headless/ (stream-json input/output reference).
 */
const ANTIGRAVITY_DENY_ALL_RULES = [
  "command(*)",
  "read_file(*)",
  "write_file(*)",
  "read_url(*)",
  "execute_url(*)",
  "mcp(*)",
] as const;

/**
 * agy's quota/usage/credit refusals (its `result.error` text and AGY_ERROR
 * short_error), e.g. "Individual quota reached. ... Resets in 132h6m57s." and
 * "RESOURCE_EXHAUSTED (code 429): Third-party quota reached. ...".
 */
const ANTIGRAVITY_QUOTA_RE =
  /\b(?:individual|third-party)\s+quota\s+reached\b|\bRESOURCE_EXHAUSTED\b|\bcode\s+429\b|exhausted your quota|usage limit reached|credits balance is too low|prepaid balance is insufficient/i;

/** The GatewayError for an agy error result or error event. */
function antigravityError(text: string): GatewayError {
  if (ANTIGRAVITY_QUOTA_RE.test(text)) return quotaError("antigravity", text, resetInToEpoch(text));
  if (CLI_AUTH_FAILURE_RE.test(text)) return cliAuthError("antigravity");
  return new GatewayError("api_error", text, 502);
}

/** agy `--settings` value that denies every tool category (deny > ask > allow). */
export const ANTIGRAVITY_DENY_ALL_SETTINGS = JSON.stringify({
  permissions: { allow: [], ask: [], deny: ANTIGRAVITY_DENY_ALL_RULES },
});

export class AntigravityAdapter implements CliAdapter {
  readonly name = "antigravity";

  // agy (verified 1.5.24) runs its tools in print mode WITHOUT asking even when
  // --dangerously-skip-permissions is absent: a plain chat prompt ran `id` and
  // read the OAuth token dir. So `none` is an explicit deny-all permission
  // policy (deny beats allow/ask) plus no slash-command/skill expansion.
  readonly toolFlags = {
    none: ["--settings", ANTIGRAVITY_DENY_ALL_SETTINGS, "--disable-slash-commands"],
    full: ["--dangerously-skip-permissions"],
  } as const;
  readonly modelFlag = "--model";
  // agy parses flags Go-style (`-settings` == `--settings`, last one wins), so
  // only these exact spellings are accepted in extra_args.
  readonly extraArgs = {
    "--effort": { takesValue: true },
    "--print-timeout": { takesValue: true },
  } as const;
  readonly credentialFiles = [".gemini/antigravity-cli/antigravity-oauth-token"] as const;
  readonly configFiles = [
    ".gemini/antigravity-cli/settings.json",
    ".gemini/antigravity-cli/installation_id",
  ] as const;
  readonly authEnv = ["GEMINI_API_KEY"] as const;
  // agy has no login subcommand: the first interactive run signs in (paste the code back).
  readonly loginArgs = [] as const;
  readonly homeEnv = {} as const;

  buildInvocation(request: NormalizedRequest, config: ModelConfig): CliInvocation {
    // agy 1.2.17 parses -p/--print as a string flag: a bare `-p` followed by
    // another flag fails with 'Error: -p took "--output-format" as its prompt'.
    // Attach an empty value and feed the turn as stream-json on stdin.
    const diskFiles = collectRequestAttachments(request.messages).filter(
      (a) => a.stagedPath && !(isTextLikeAttachment(a) && a.data.length <= MAX_INLINE_TEXT_BYTES),
    );
    const toolArgs =
      config.tools === "none"
        ? ["--settings", antigravityNoToolsSettings(diskFiles), "--disable-slash-commands"]
        : undefined;
    const args = [
      ...policyArgs(this, config, toolArgs),
      "--output-format",
      "stream-json",
      "--input-format",
      "stream-json",
      "-p=",
    ];
    const prompt = formatRequestPrompt(request);
    // agy stream-json input is keyed by `event` (not `type`); 1.3.0 rejects other
    // shapes with 'stream input message is missing the "event" field'.
    const stdin =
      JSON.stringify({
        event: "user",
        message: { content: [{ type: "text", text: prompt }] },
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
      state.fullText += trimmed;
      return { deltas: [{ content: trimmed }] };
    }

    const deltas: LineParseResult["deltas"] = [];
    const type = evt.type;

    // Incremental answer text (agy 1.3.0):
    // {"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"OK",...}}
    // Tool steps (step_type "tool") carry no answer text and are ignored.
    if (evt.event === "step_update" && evt.step_update && typeof evt.step_update === "object") {
      const s = evt.step_update as { step_type?: string; text_delta?: unknown };
      if (s.step_type === "agent_response" && typeof s.text_delta === "string" && s.text_delta) {
        state.fullText += s.text_delta;
        deltas.push({ content: s.text_delta });
      }
      return { deltas };
    }

    // Observed agy 1.2.17–1.5.x envelope:
    // {"event":"result","result":{"status":"SUCCESS","response":"...","usage":{"input_tokens":...,"output_tokens":...,"cache_read_tokens":...}}}
    if (evt.event === "result" && evt.result && typeof evt.result === "object") {
      const r = evt.result as {
        status?: string;
        response?: unknown;
        error?: unknown;
        usage?: {
          input_tokens?: unknown;
          output_tokens?: unknown;
          cache_read_tokens?: unknown;
        };
      };
      if (r.usage && typeof r.usage === "object") {
        const input = typeof r.usage.input_tokens === "number" ? r.usage.input_tokens : 0;
        const cacheRead =
          typeof r.usage.cache_read_tokens === "number" ? r.usage.cache_read_tokens : 0;
        const output = typeof r.usage.output_tokens === "number" ? r.usage.output_tokens : 0;
        if (input > 0 || output > 0 || cacheRead > 0) {
          state.usage = {
            inputTokens: input,
            outputTokens: output,
            ...(cacheRead > 0 ? { cachedInputTokens: cacheRead } : {}),
          };
        }
      }
      const errText = typeof r.error === "string" ? r.error : "";
      if (String(r.status ?? "").toUpperCase() === "ERROR" || errText) {
        return { deltas: [], done: true, error: antigravityError(errText || "Antigravity CLI error.") };
      }
      if (typeof r.response === "string" && r.response && !state.fullText) {
        state.fullText = r.response;
        deltas.push({ content: r.response });
      }
      return { deltas, done: true };
    }

    if (type === "content" && typeof evt.text === "string") {
      state.fullText += evt.text;
      deltas.push({ content: evt.text });
    } else if (type === "assistant" || type === "message") {
      const message = evt.message as { content?: unknown } | undefined;
      const content = message?.content ?? evt.content ?? evt.text;
      const text =
        typeof content === "string"
          ? content
          : Array.isArray(content)
            ? content
                .map((b: { text?: string; type?: string }) =>
                  b?.type === "text" || b?.text ? b.text ?? "" : "",
                )
                .join("")
            : "";
      if (text) {
        state.fullText += text;
        deltas.push({ content: text });
      }
    } else if (type === "result" || type === "done") {
      if (typeof evt.result === "string" && !state.fullText) {
        state.fullText = evt.result;
        deltas.push({ content: evt.result });
      }
      return { deltas, done: true };
    } else if (type === "error") {
      const msg = typeof evt.message === "string" ? evt.message : "Antigravity CLI error.";
      return { deltas: [], done: true, error: antigravityError(msg) };
    } else if (type === "stream_event") {
      const event = evt.event as { delta?: { type?: string; text?: string } } | undefined;
      if (event?.delta?.type === "text_delta" && event.delta.text) {
        state.fullText += event.delta.text;
        deltas.push({ content: event.delta.text });
      }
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
    // agy >= 1.2.13 prints one structured line for API failures (and exits 3):
    // AGY_ERROR: {"short_error":"RESOURCE_EXHAUSTED (code 429): Individual quota reached. ... Resets in 1h1m35s.",
    //             "status":"RESOURCE_EXHAUSTED","error_code":429,...}
    const agyError = /^AGY_ERROR:\s*(\{.*\})\s*$/m.exec(stderr);
    if (agyError) {
      try {
        const e = JSON.parse(agyError[1]!) as { short_error?: unknown; status?: unknown; error_code?: unknown };
        const text = typeof e.short_error === "string" ? e.short_error : "";
        if (e.status === "RESOURCE_EXHAUSTED" || e.error_code === 429 || ANTIGRAVITY_QUOTA_RE.test(text)) {
          return quotaError("antigravity", text || "RESOURCE_EXHAUSTED", resetInToEpoch(text));
        }
      } catch {
        /* not JSON: fall through to the text checks */
      }
    }
    if (CLI_AUTH_FAILURE_RE.test(stderr) || /not authenticated|please sign in/i.test(stderr)) {
      return cliAuthError("antigravity");
    }
    return null;
  }
}
