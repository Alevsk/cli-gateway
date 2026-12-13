import fs from "node:fs";
import { extraArgsProblems, type CliAdapter } from "../adapters/base.js";
import { createAdapter } from "../adapters/index.js";
import { ConcurrencyLimiter } from "../process/runner.js";
import { findOnPath } from "../process/which.js";
import type { ModelConfig, ToolLevel } from "../types.js";
import { GatewayError, TOOL_LEVELS } from "../types.js";

/** Whether the model runs in a real (non-`none`) sandbox. */
export function isSandboxed(cfg: ModelConfig): boolean {
  return cfg.sandbox_config !== undefined && cfg.sandbox_config.backend !== "none";
}

/**
 * Models with the same adapter, executable and account use the same CLI login (and its
 * quota, and its refresh-token rotation), so they share one concurrency limit.
 * The executable is identified by the file spawn() would run (`claude` and
 * `/opt/homebrew/bin/claude` are the same login).
 */
export function loginKey(cfg: ModelConfig): string {
  const found = findOnPath(cfg.executable);
  let file = found ?? cfg.executable;
  try {
    if (found) file = fs.realpathSync(found);
  } catch {
    /* keep the PATH match */
  }
  // Each account is its own login (own tokens, quota and refresh rotation).
  return cfg.account === undefined ? `${cfg.adapter}:${file}` : `${cfg.adapter}:${file}@${cfg.account}`;
}

function supportedLevels(adapter: CliAdapter): ToolLevel[] {
  return TOOL_LEVELS.filter((level) => adapter.toolFlags[level] !== undefined);
}

/**
 * Checks that need the adapter: the declared tool level is one the CLI can
 * enforce, `tools: full` is isolated (or explicitly accepted unisolated),
 * `extra_args` doesn't override what the gateway owns, and models sharing a
 * login agree on its concurrency. Returns one path-prefixed message per problem.
 */
export function validateModels(
  models: Record<string, ModelConfig>,
  /** Ids whose max_concurrency is the default (not written in the config), for clearer messages. */
  defaultedConcurrency: ReadonlySet<string> = new Set(),
): string[] {
  const errors: string[] = [];
  const concurrencyByLogin = new Map<string, { id: string; value: number }>();

  for (const [id, cfg] of Object.entries(models)) {
    const at = `models.${id}`;
    const adapter = createAdapter(cfg.adapter);

    if (!adapter.toolFlags[cfg.tools]) {
      errors.push(
        `${at}.tools: the ${adapter.name} adapter cannot enforce '${cfg.tools}' ` +
          `(supported: ${supportedLevels(adapter).join(", ")})`,
      );
    }

    if (cfg.tools === "full" && !isSandboxed(cfg) && !cfg.allow_unsandboxed) {
      errors.push(
        `${at}.tools: 'full' auto-approves every tool but the model has no sandbox. ` +
          `Set 'sandbox: <name>' (a profile under 'sandboxes' with backend: bwrap), or ` +
          `'allow_unsandboxed: true' to accept running the agent's tools as the gateway user`,
      );
    }

    if (cfg.account !== undefined && !isSandboxed(cfg)) {
      errors.push(
        `${at}.account: needs a bwrap sandbox ('sandbox: <name>'); the account's login is ` +
          `copied into the sandbox's private home, and without one the CLI would use the gateway user's own login`,
      );
    }

    for (const message of extraArgsProblems(adapter, cfg.extra_args ?? [])) {
      errors.push(`${at}.extra_args: ${message}`);
    }

    const key = loginKey(cfg);
    const seen = concurrencyByLogin.get(key);
    if (!seen) {
      concurrencyByLogin.set(key, { id, value: cfg.max_concurrency });
    } else if (seen.value !== cfg.max_concurrency) {
      const value = (mid: string, v: number) => (defaultedConcurrency.has(mid) ? `${v} (the default)` : `${v}`);
      errors.push(
        `${at}.max_concurrency: ${value(id, cfg.max_concurrency)} conflicts with models.${seen.id} ` +
          `(${value(seen.id, seen.value)}); models with the same adapter, executable and account share one login ` +
          `and one concurrency limit, so they must declare the same value`,
      );
    }
  }
  return errors;
}

/**
 * Checks for fallback lists (`models.<id>: [a, b, ...]`): every member is an
 * existing single-login model (lists don't nest), listed once, and all members
 * share one tool level and one sandbox and set no working_directory, so a
 * fallback never gives a request more (or less) power or isolation than its
 * first member, and a retry never lands in a directory the failed run wrote to.
 * `knownInvalid`: model ids already reported as invalid (not reported again).
 */
export function validateFallbacks(
  fallbacks: Record<string, string[]>,
  models: Record<string, ModelConfig>,
  knownInvalid: ReadonlySet<string> = new Set(),
): string[] {
  const errors: string[] = [];
  for (const [id, members] of Object.entries(fallbacks)) {
    const at = `models.${id}`;
    const seen = new Set<string>();
    for (const member of members) {
      if (seen.has(member)) errors.push(`${at}: '${member}' is listed twice`);
      seen.add(member);
      if (Object.hasOwn(fallbacks, member)) {
        errors.push(`${at}: '${member}' is itself a fallback list; list single models only`);
      } else if (!Object.hasOwn(models, member) && !knownInvalid.has(member)) {
        errors.push(`${at}: unknown model '${member}'`);
      }
    }
    const valid = [...seen].filter((m) => Object.hasOwn(models, m));
    const describe = (pick: (cfg: ModelConfig) => string) =>
      valid.map((m) => `${m}: ${pick(models[m]!)}`).join(", ");
    if (new Set(valid.map((m) => models[m]!.tools)).size > 1) {
      errors.push(
        `${at}: members must share one tools level, so a fallback never changes what the ` +
          `model may do (${describe((c) => c.tools)})`,
      );
    }
    if (new Set(valid.map((m) => models[m]!.sandbox ?? "(none)")).size > 1) {
      errors.push(`${at}: members must share one sandbox (${describe((c) => c.sandbox ?? "(none)")})`);
    }
    const withWorkdir = valid.filter((m) => models[m]!.working_directory !== undefined);
    if (withWorkdir.length > 0) {
      errors.push(
        `${at}: members may not set working_directory (${withWorkdir.join(", ")}): a fallback ` +
          `re-runs the request, which must not see files the failed attempt wrote`,
      );
    }
  }
  return errors;
}

/** One single-login model, ready to run. */
export type ModelTarget = {
  id: string;
  config: ModelConfig;
  adapter: CliAdapter;
  limiter: ConcurrencyLimiter;
};

type ModelEntry = Omit<ModelTarget, "id">;

export class ModelRegistry {
  private readonly entries = new Map<string, ModelEntry>();
  private readonly fallbacks: Record<string, string[]>;

  /**
   * Builds every adapter and one limiter per login up front, from config that
   * `validateModels` accepts. `queueSize` bounds the waiters per login.
   */
  constructor(
    models: Record<string, ModelConfig>,
    queueSize: number,
    fallbacks: Record<string, string[]> = {},
  ) {
    this.fallbacks = fallbacks;
    const errors = [...validateModels(models), ...validateFallbacks(fallbacks, models)];
    if (errors.length > 0) {
      throw new Error(`Invalid model config:\n${errors.map((e) => `  - ${e}`).join("\n")}`);
    }
    const limiters = new Map<string, ConcurrencyLimiter>();
    for (const [id, config] of Object.entries(models)) {
      const key = loginKey(config);
      let limiter = limiters.get(key);
      if (!limiter) {
        limiter = new ConcurrencyLimiter(config.max_concurrency, queueSize);
        limiters.set(key, limiter);
      }
      this.entries.set(id, {
        config,
        adapter: createAdapter(config.adapter),
        limiter,
      });
    }
  }

  /** Ids of models whose agents run every tool (`tools: full`) inside a sandbox. */
  sandboxedAgentIds(): string[] {
    return [...this.entries]
      .filter(([, e]) => e.config.tools === "full" && isSandboxed(e.config))
      .map(([id]) => id);
  }

  /** Every id clients can request: fallback lists, then single-login models. */
  listIds(): string[] {
    return [...Object.keys(this.fallbacks), ...this.entries.keys()];
  }

  /** Ids of single-login models (not fallback lists). */
  modelIds(): string[] {
    return [...this.entries.keys()];
  }

  /** The models to try for `modelId`, in order: one for a model, the members for a fallback list. */
  resolve(modelId: string): ModelTarget[] {
    const members = Object.hasOwn(this.fallbacks, modelId) ? this.fallbacks[modelId]! : [modelId];
    return members.map((id) => ({ id, ...this.get(id) }));
  }

  get(modelId: string): ModelEntry {
    const entry = this.entries.get(modelId);
    if (!entry) {
      throw new GatewayError("invalid_request_error", `Unknown model '${modelId}'.`, 400);
    }
    return entry;
  }

  has(modelId: string): boolean {
    return this.entries.has(modelId) || Object.hasOwn(this.fallbacks, modelId);
  }
}
