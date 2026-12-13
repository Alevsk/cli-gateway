import type {
  CliInvocation,
  ModelConfig,
  NormalizedRequest,
  StreamDelta,
  TokenUsage,
  ToolLevel,
} from "../types.js";
import { GatewayError } from "../types.js";

export type AdapterParseState = {
  buffer: string;
  fullText: string;
  usage?: TokenUsage;
  /**
   * Usage-limit signals seen so far (claude): `refused` once the CLI said the
   * turn was refused for a usage limit, `retryAt` from its rate-limit event.
   */
  quota?: { refused?: boolean; retryAt?: number };
};

export type LineParseResult = {
  deltas: StreamDelta[];
  done?: boolean;
  error?: GatewayError;
};

export interface CliAdapter {
  readonly name: string;

  /**
   * CLI flags for each tool level this adapter can enforce. A level missing
   * here is refused at config load (e.g. codex has no tools-off mode).
   */
  readonly toolFlags: Readonly<Partial<Record<ToolLevel, readonly string[]>>>;

  /** CLI flag that selects the model (`model:` in config). */
  readonly modelFlag: string;

  /**
   * The only CLI options a model may add through `extra_args` (fail closed:
   * anything else, including aliases and alternative spellings of these, is
   * refused at config load). Keyed by the exact spelling the CLI accepts.
   * Options that touch tools, permissions, the model, prompt/output plumbing,
   * sessions or the working directory are never listed: those are owned by the
   * adapter and by the `tools`/`model` keys.
   */
  readonly extraArgs: Readonly<Record<string, ExtraArgSpec>>;

  /**
   * Home-relative login files (OAuth tokens). Copied into each sandbox's
   * private home and, when the CLI refreshed them, copied back (only files
   * that existed before, still regular single-link files, same format, and
   * only if no other request replaced the real file meanwhile). Overridable
   * per model (`credential_files`).
   */
  readonly credentialFiles: readonly string[];

  /**
   * Home-relative CLI config files (settings, model choice). Copied in only,
   * never back: an agent must not be able to plant hooks/MCP servers that run
   * in later requests. Overridable per model (`config_files`).
   */
  readonly configFiles: readonly string[];

  /** Env vars that carry credentials for this CLI; passed into its sandbox when set. */
  readonly authEnv: readonly string[];

  /** Args that start this CLI's interactive login (run by `cli-gateway-login`). */
  readonly loginArgs: readonly string[];

  /**
   * Env vars that locate this CLI's state inside $HOME, as home-relative paths
   * (claude: CLAUDE_CONFIG_DIR -> .claude). `cli-gateway-login` re-points them
   * at the login home it logs into.
   */
  readonly homeEnv: Readonly<Record<string, string>>;

  /** Build argv + stdin. Args must never incorporate unsanitized shell syntax. */
  buildInvocation(request: NormalizedRequest, config: ModelConfig): CliInvocation;

  /** Create mutable parse state for a single execution. */
  createParseState(): AdapterParseState;

  /** Parse one stdout line (JSONL adapters) or return empty. */
  parseLine(line: string, state: AdapterParseState): LineParseResult;

  /** Finalize after process exit: extract any remaining text and optional real token usage. */
  finalize(state: AdapterParseState, stdout: string): { text: string; usage?: TokenUsage };

  /** Optional adapter-specific exit/stderr mapping. */
  detectError?(stderr: string, exitCode: number | null): GatewayError | null;
}

/**
 * The credential env vars a model's CLI may receive. A model with an `account`
 * gets none of them (only the ones that locate its home, like
 * CLAUDE_CONFIG_DIR): a token in the environment (e.g. CLAUDE_CODE_OAUTH_TOKEN)
 * takes precedence over the account's own login and would make every account
 * the same login.
 */
export function credentialEnv(adapter: CliAdapter, config: ModelConfig): readonly string[] {
  return config.account === undefined
    ? adapter.authEnv
    : adapter.authEnv.filter((name) => Object.hasOwn(adapter.homeEnv, name));
}

/** One option allowed in `extra_args`. */
export type ExtraArgSpec =
  | { readonly takesValue: false }
  | {
      readonly takesValue: true;
      /** Extra check on the value; returns why it is refused, or undefined. */
      readonly checkValue?: (value: string) => string | undefined;
    };

/**
 * Problems with a model's `extra_args`: every token must be an option the
 * adapter allows (as `--opt`, or `--opt=value` / `--opt value` for options
 * that take a value). A separate value may not start with `-`, so it can never
 * be read as another flag. Returns one message per problem.
 */
export function extraArgsProblems(adapter: CliAdapter, extraArgs: readonly string[]): string[] {
  const allowed = Object.keys(adapter.extraArgs);
  const allowedList = allowed.length > 0 ? allowed.join(", ") : "none";
  const out: string[] = [];
  for (let i = 0; i < extraArgs.length; i++) {
    const token = extraArgs[i]!;
    const eq = token.startsWith("--") ? token.indexOf("=") : -1;
    const name = eq > 0 ? token.slice(0, eq) : token;
    const spec = Object.hasOwn(adapter.extraArgs, name) ? adapter.extraArgs[name] : undefined;
    if (!spec) {
      out.push(
        `'${token}' is not an option the ${adapter.name} adapter allows (allowed: ${allowedList}). ` +
          "Tool permissions come from `tools`, the model from `model`; prompt, output and session " +
          "options are set by the adapter",
      );
      continue;
    }
    if (!spec.takesValue) {
      if (eq > 0) out.push(`'${token}': ${name} takes no value`);
      continue;
    }
    let value: string | undefined;
    if (eq > 0) {
      value = token.slice(eq + 1);
    } else {
      value = extraArgs[++i];
      if (value === undefined) {
        out.push(`'${name}' needs a value`);
        continue;
      }
      if (value.startsWith("-")) {
        out.push(`'${name} ${value}': the value may not start with '-' (use '${name}=${value}' if it must)`);
        continue;
      }
    }
    const why = spec.checkValue?.(value);
    if (why) out.push(`'${name} ${value}': ${why}`);
  }
  return out;
}

/**
 * The model's policy args: tool flags, then the model flag, then `extra_args`.
 * `toolArgs` lets an adapter substitute request-specific tool flags (agy
 * scopes its deny-all settings to staged attachments).
 */
export function policyArgs(
  adapter: CliAdapter,
  config: ModelConfig,
  toolArgs: readonly string[] | undefined = adapter.toolFlags[config.tools],
): string[] {
  if (!toolArgs) {
    // loadConfig refuses unsupported levels; reaching this is a programming error.
    throw new GatewayError(
      "api_error",
      `The ${adapter.name} adapter cannot enforce tools: ${config.tools}.`,
      500,
    );
  }
  return [
    ...toolArgs,
    ...(config.model ? [adapter.modelFlag, config.model] : []),
    ...(config.extra_args ?? []),
  ];
}

/**
 * Text patterns that indicate the CLI itself is not authenticated (observed strings
 * are recorded in tests/unit/adapter-auth.test.ts and docs/adapters.md).
 */
export const CLI_AUTH_FAILURE_RE =
  /not\s+logged\s+in|not\s+signed\s+in|unauthenticated|authentication[\s_](?:required|failed|error)|please\s+(?:run\s+\/?)?(?:log|sign)\s*in|\b401\b|unauthorized|invalid\s+(?:x-)?api[\s-]?key|no\s+credentials|providerautherror/i;

/**
 * A CLI's login refused for a usage/quota/credit limit: 429 `rate_limit_error`
 * with reason "quota", so a fallback list can move on to another login. The
 * CLI's own message is kept (it says which limit and often when it resets).
 */
export function quotaError(cli: string, message: string, retryAt?: number): GatewayError {
  return new GatewayError(
    "rate_limit_error",
    `The ${cli} login on the gateway reached its usage limit: ${message}`,
    429,
    undefined,
    { reason: "quota", retryAt },
  );
}

/** Epoch ms of a relative reset such as "Resets in 132h6m57s" (agy), or undefined. */
export function resetInToEpoch(text: string, now: number = Date.now()): number | undefined {
  const m = /resets? in\s+(?:(\d+)h)?\s*(?:(\d+)m)?\s*(?:(\d+)s)?/i.exec(text);
  if (!m || (!m[1] && !m[2] && !m[3])) return undefined;
  const seconds = Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0);
  return now + seconds * 1000;
}

/** How the operator logs each CLI in on the gateway host. */
const LOGIN_HINTS: Record<string, string> = {
  claude: "run `claude` and complete /login, or `claude setup-token`",
  codex: "run `codex login`",
  grok: "run `grok login`, or set XAI_API_KEY for the gateway process",
  opencode: "run `opencode auth` to add provider credentials",
  antigravity: "run `agy` interactively once to sign in",
};

/**
 * Sanitized 401 for an unauthenticated CLI. Never includes the CLI's own
 * stdout/stderr text (which can carry account details, URLs or request ids);
 * stderr is only logged server-side (redacted) by mapProcessFailure.
 */
export function cliAuthError(cli: string): GatewayError {
  const hint = LOGIN_HINTS[cli] ?? `log the '${cli}' CLI in`;
  return new GatewayError(
    "authentication_error",
    `The ${cli} CLI on the gateway host is not logged in. Log it in as the user the gateway runs as (${hint}) and retry.`,
    401,
  );
}
