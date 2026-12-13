import type { AdapterName } from "./adapters/index.js";

export type Role = "system" | "developer" | "user" | "assistant" | "tool";

export type TokenUsage = {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  cacheCreationTokens?: number;
};

export type OpenAIToolCall = {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
};

export type ToolDefinition = {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
};

export type ToolChoice =
  | "none"
  | "auto"
  | "required"
  | { type: "function"; function: { name: string } };

export type NormalizedAttachment = {
  /** Original or inferred filename (sanitized before staging to disk). */
  filename: string;
  /** Lowercase MIME type (e.g. "image/png", "application/pdf", "text/plain"). */
  mimeType: string;
  /** Raw decoded bytes. */
  data: Buffer;
  /**
   * Absolute path where the attachment was materialized inside the request's
   * private working directory during execution. Cleared/deleted after the run.
   */
  stagedPath?: string;
  /** Path relative to the CLI's working directory (e.g. ".cli-gateway-attachments/1-shot.png"). */
  relativePath?: string;
};

export type NormalizedMessage = {
  role: Role;
  content: string;
  name?: string;
  tool_call_id?: string;
  tool_calls?: OpenAIToolCall[];
  attachments?: NormalizedAttachment[];
};

export type NormalizedRequest = {
  model: string;
  messages: NormalizedMessage[];
  stream: boolean;
  temperature?: number;
  maxTokens?: number;
  tools?: ToolDefinition[];
  toolChoice?: ToolChoice;
};

export type ErrorType =
  | "cli_not_found"
  | "authentication_error"
  | "timeout_error"
  | "invalid_request_error"
  | "api_error"
  | "rate_limit_error"
  | "output_limit_error";

export class GatewayError extends Error {
  readonly type: ErrorType;
  readonly status: number;
  readonly details?: string;
  /**
   * "quota": the provider refused this login's request for a usage, quota or
   * credit limit (another login may still work). Set only from the CLI's own
   * structured error output, never from model text.
   */
  readonly reason?: "quota";
  /** When the refused login is expected to work again (epoch ms), if the CLI said. */
  readonly retryAt?: number;

  constructor(
    type: ErrorType,
    message: string,
    status?: number,
    details?: string,
    extra: { reason?: "quota"; retryAt?: number } = {},
  ) {
    super(message);
    this.name = "GatewayError";
    this.type = type;
    this.reason = extra.reason;
    this.retryAt = extra.retryAt;
    this.status =
      status ??
      (type === "invalid_request_error"
        ? 400
        : type === "authentication_error"
          ? 401
          : type === "rate_limit_error"
            ? 429
            : type === "cli_not_found"
              ? 503
              : type === "timeout_error"
                ? 504
                : 500);
    this.details = details;
  }
}

export type StreamDelta = {
  content?: string;
  finishReason?: "stop" | "tool_calls" | "length" | null;
};

export type CliInvocation = {
  executable: string;
  args: string[];
  stdin?: string;
  /**
   * Deliver `stdin` as a regular (already unlinked) file instead of a pipe.
   * Needed by CLIs that open `/dev/stdin` by path (e.g. `--prompt-file /dev/stdin`):
   * on Linux, Node's stdio pipes are socketpairs and opening
   * `/proc/self/fd/0` on a socket fails with ENXIO.
   */
  stdinAsFile?: boolean;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
};

export type CliChunk =
  | { kind: "delta"; text: string }
  | { kind: "done"; text?: string }
  | { kind: "error"; error: GatewayError };

/**
 * Named, reusable isolation profile (top-level `sandboxes:` in config).
 * `none` spawns the CLI directly (legacy behaviour); `bwrap` runs every request
 * in a fresh bubblewrap sandbox (see src/sandbox/bwrap.ts).
 */
export type SandboxConfig = {
  backend: "none" | "bwrap";
  /** bwrap binary (bare name looked up on PATH, or absolute path). Default "bwrap". */
  executable?: string;
  /** Extra host paths mounted read-only at the same path (skipped when missing). */
  ro_binds?: string[];
  /** Extra env var names passed through from the gateway into the sandbox. */
  env?: string[];
};

/**
 * What an agent CLI may do on the gateway host. Each adapter maps a level to
 * its own CLI's flags and declares which levels it can enforce.
 *   none       no tools at all: a plain chat model
 *   read_only  may run tools, but the CLI's own sandbox keeps them read-only
 *   full       every tool auto-approved: needs a bwrap sandbox (or allow_unsandboxed)
 */
export const TOOL_LEVELS = ["none", "read_only", "full"] as const;
export type ToolLevel = (typeof TOOL_LEVELS)[number];

export type ModelConfig = {
  adapter: AdapterName;
  executable: string;
  /** Tool policy, translated by the adapter into its CLI's permission flags. */
  tools: ToolLevel;
  /** Model name passed to the CLI (its `--model`/`-m` flag). Unset: the CLI's default. */
  model?: string;
  /**
   * Extra CLI options appended after the gateway's own args. May not contain
   * flags the adapter reserves (prompt/output plumbing, tool permissions,
   * model, session and working directory selection).
   */
  extra_args?: string[];
  /**
   * Which login of this CLI to use. Unset: the CLI's usual login in the gateway
   * user's home. Set: a separate login under `~/.cli-gateway/accounts/<account>`
   * (log in with `cli-gateway-login <model-id>`). Needs a bwrap sandbox.
   */
  account?: string;
  /** Name of an entry under top-level `sandboxes`. Unset = no sandbox. */
  sandbox?: string;
  /** Resolved sandbox profile (filled in by loadConfig from `sandbox`). */
  sandbox_config?: SandboxConfig;
  /**
   * Home-relative login files copied into each sandbox's private home and,
   * when refreshed, back. Defaults to the adapter's `credentialFiles`.
   */
  credential_files?: string[];
  /**
   * Home-relative config files copied into the sandbox only (never back).
   * Defaults to the adapter's `configFiles`.
   */
  config_files?: string[];
  /** Accept `tools: full` without a sandbox (refused otherwise). */
  allow_unsandboxed?: boolean;
  timeout_seconds: number;
  /**
   * Parallel runs per login. Models with the same adapter and executable share
   * one login and therefore one limit, so they must declare the same value.
   */
  max_concurrency: number;
  kill_grace_seconds?: number;
  max_output_bytes?: number;
  working_directory?: string;
};

export type ServerConfig = {
  host: string;
  port: number;
  request_body_limit_bytes: number;
  max_output_bytes: number;
  kill_grace_seconds: number;
  queue_size: number;
  debug_log_prompts: boolean;
  /** Optional bearer token required on /v1/* and /models when set. */
  api_key?: string;
  /** Maximum number of file/media attachments allowed per request (default 16). */
  max_attachments_per_request?: number;
  /** Maximum decoded size in bytes of a single attachment (default 10 MiB). */
  max_attachment_bytes?: number;
  /**
   * After a fallback-list member's login reports its usage limit, skip it in
   * fallback lists for this long (seconds) unless the CLI said when it resets.
   */
  fallback_cooldown_seconds: number;
};

export type AppConfig = {
  server: ServerConfig;
  sandboxes: Record<string, SandboxConfig>;
  /** Models that run one CLI login. */
  models: Record<string, ModelConfig>;
  /**
   * Fallback lists: model ids whose `models:` entry is an ordered list of other
   * (single-login) model ids, tried in order when one's login is out of quota.
   */
  fallbacks: Record<string, string[]>;
};
