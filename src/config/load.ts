import fs from "node:fs";
import path from "node:path";
import yaml from "js-yaml";
import type { z } from "zod";
import type { AppConfig, ModelConfig, SandboxConfig, ServerConfig } from "../types.js";
import { validateFallbacks, validateModels } from "./models.js";
import {
  ConfigFileSchema,
  FallbackListSchema,
  formatIssues,
  isExtensionKey,
  type ModelEntry,
  ModelEntrySchema,
  unknownKeyProblem,
  unknownKeys,
  ResolvedModelSchema,
  SandboxSchema,
  ServerSchema,
} from "./schema.js";

/** Parse a TCP port from an env var; throws on anything outside 1-65535. */
function parsePort(value: string, name: string): number {
  const port = Number(value);
  if (!/^\d+$/.test(value.trim()) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${name} must be an integer between 1 and 65535 (got '${value}')`);
  }
  return port;
}

/**
 * Environment overrides applied over the YAML `server` block. Lets containers
 * bind 0.0.0.0 without editing the mounted config file.
 */
export function applyServerEnvOverrides(
  server: ServerConfig,
  env: NodeJS.ProcessEnv = process.env,
): ServerConfig {
  const out = { ...server };
  const host = env.CLI_GATEWAY_HOST?.trim();
  if (host) out.host = host;
  const port = env.CLI_GATEWAY_PORT?.trim();
  if (port) out.port = parsePort(port, "CLI_GATEWAY_PORT");
  const apiKey = env.CLI_GATEWAY_API_KEY?.trim();
  if (apiKey) out.api_key = apiKey;
  return out;
}

/**
 * Relative executable paths (`./bin/foo`, `tests/fixtures/x.mjs`) resolve
 * against the config file's directory so configs are portable. Bare names
 * (`claude`) are left alone and looked up on PATH at spawn time.
 */
export function resolveExecutable(executable: string, configDir: string): string {
  if (path.isAbsolute(executable)) return executable;
  if (!executable.includes("/") && !executable.includes("\\")) return executable;
  return path.resolve(configDir, executable);
}

/** `--config <path>` / `--config=<path>`, else CLI_GATEWAY_CONFIG, else ./config.yaml. */
export function resolveConfigPath(
  argv: readonly string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const eq = argv.find((a) => a.startsWith("--config="));
  if (eq) return eq.slice("--config=".length);
  const idx = argv.indexOf("--config");
  if (idx >= 0 && argv[idx + 1]) return argv[idx + 1]!;
  if (env.CLI_GATEWAY_CONFIG) return env.CLI_GATEWAY_CONFIG;
  return path.resolve(process.cwd(), "config.yaml");
}

/** Every problem found in a config file, reported together. */
export class ConfigError extends Error {
  readonly problems: string[];

  constructor(file: string, problems: string[]) {
    super(`Invalid config ${file}:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.name = "ConfigError";
    this.problems = problems;
  }
}

/** Drop `null` values: in a model entry `null` means "clear the inherited key". */
function withoutNulls(entry: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(entry).filter(([, v]) => v !== null && v !== undefined));
}

/**
 * Validate each entry of a mapping on its own: one bad entry is reported and
 * skipped instead of hiding the problems of the others.
 */
function parseEach<T>(
  entries: Record<string, unknown>,
  schema: z.ZodType<T>,
  section: string,
  problems: string[],
): { valid: Record<string, T>; invalid: Set<string> } {
  const valid: Record<string, T> = {};
  const invalid = new Set<string>();
  for (const [id, value] of Object.entries(entries)) {
    const result = schema.safeParse(value ?? {});
    if (result.success) valid[id] = result.data;
    else {
      invalid.add(id);
      problems.push(...formatIssues(result.error.issues, [section, id]));
    }
  }
  return { valid, invalid };
}

/**
 * Resolve `extends: <model-id>` chains. The child's own keys win; list fields
 * (extra_args, credential_files, config_files) are replaced, never merged, so
 * what a model says is exactly what runs. `null` clears an inherited key.
 * A model extending an entry that is already reported invalid is skipped
 * without a second, derived error.
 */
function resolveExtends(
  entries: Record<string, ModelEntry>,
  invalid: ReadonlySet<string>,
  problems: string[],
): Record<string, Record<string, unknown>> {
  const resolved: Record<string, Record<string, unknown> | null> = {};
  const resolve = (id: string, chain: string[]): Record<string, unknown> | null => {
    if (id in resolved) return resolved[id]!;
    if (chain.includes(id)) {
      problems.push(`models.${chain[0]}.extends: cycle ${[...chain, id].join(" -> ")}`);
      return null;
    }
    const own = entries[id]!;
    let merged: Record<string, unknown> = { ...own };
    if (own.extends !== undefined) {
      const parentId = own.extends;
      if (!Object.hasOwn(entries, parentId)) {
        if (!invalid.has(parentId)) problems.push(`models.${id}.extends: unknown model '${parentId}'`);
        resolved[id] = null;
        return null;
      }
      const parent = resolve(parentId, [...chain, id]);
      if (!parent) {
        resolved[id] = null;
        return null;
      }
      merged = { ...parent, ...own };
    }
    delete merged.extends;
    resolved[id] = merged;
    return merged;
  };
  const out: Record<string, Record<string, unknown>> = {};
  for (const id of Object.keys(entries)) {
    const merged = resolve(id, []);
    if (merged) out[id] = merged;
  }
  return out;
}

function readYaml(file: string): unknown {
  if (!fs.existsSync(file)) {
    throw new Error(`Config file not found: ${file}`);
  }
  try {
    return yaml.load(fs.readFileSync(file, "utf8"));
  } catch (err) {
    throw new ConfigError(file, [`not valid YAML: ${err instanceof Error ? err.message : String(err)}`]);
  }
}

/**
 * Load, validate and resolve a config file. Throws a ConfigError listing every
 * problem (unknown keys, wrong types, missing required keys, broken `extends`,
 * unknown sandboxes, tool levels an adapter can't enforce, `extra_args` the
 * adapter doesn't allow, conflicting concurrency per login) instead of the first one.
 */
export function loadConfig(configPath: string, env: NodeJS.ProcessEnv = process.env): AppConfig {
  const file = path.resolve(configPath);
  const raw = readYaml(file) ?? {};
  const top = ConfigFileSchema.safeParse(raw);
  if (!top.success) {
    // Not a mapping, or a section of the wrong shape: nothing below is reliable.
    throw new ConfigError(file, formatIssues(top.error.issues));
  }
  const problems = unknownKeys(raw, ConfigFileSchema)
    .filter((key) => !isExtensionKey(key))
    .map((key) => unknownKeyProblem([key]));
  const configDir = path.dirname(file);

  const serverResult = ServerSchema.safeParse(top.data.server ?? {});
  let server: ServerConfig | undefined;
  if (!serverResult.success) problems.push(...formatIssues(serverResult.error.issues, ["server"]));
  try {
    // Validate the env overrides even when the server block is invalid, so both are reported.
    const applied = applyServerEnvOverrides(serverResult.data ?? ServerSchema.parse({}), env);
    if (serverResult.success) server = applied;
  } catch (err) {
    problems.push(err instanceof Error ? err.message : String(err));
  }

  const sandboxes = parseEach(top.data.sandboxes ?? {}, SandboxSchema, "sandboxes", problems);
  // A `models` entry is either one model (a mapping) or a fallback list (a YAML list).
  const listEntries = Object.fromEntries(Object.entries(top.data.models).filter(([, v]) => Array.isArray(v)));
  const fallbackLists = parseEach(listEntries, FallbackListSchema, "models", problems);
  const entries = parseEach(
    Object.fromEntries(Object.entries(top.data.models).filter(([, v]) => !Array.isArray(v))),
    ModelEntrySchema,
    "models",
    problems,
  );
  if (Object.keys(top.data.models).length === 0) {
    problems.push("models: define at least one model");
  }

  const models: Record<string, ModelConfig> = {};
  const defaultedConcurrency = new Set<string>();
  for (const [id, entry] of Object.entries(entries.valid)) {
    if (entry.extends !== undefined && Object.hasOwn(listEntries, entry.extends)) {
      problems.push(`models.${id}.extends: '${entry.extends}' is a fallback list, not a model`);
      entries.invalid.add(id);
      delete entries.valid[id];
    }
  }
  for (const [id, merged] of Object.entries(resolveExtends(entries.valid, entries.invalid, problems))) {
    if (merged.max_concurrency == null) defaultedConcurrency.add(id);
    const result = ResolvedModelSchema.safeParse(withoutNulls(merged));
    if (!result.success) {
      problems.push(...formatIssues(result.error.issues, ["models", id]));
      continue;
    }
    const m = result.data;
    let sandboxConfig: SandboxConfig | undefined;
    if (m.sandbox !== undefined) {
      sandboxConfig = sandboxes.valid[m.sandbox];
      if (!sandboxConfig) {
        if (!sandboxes.invalid.has(m.sandbox)) {
          const known = Object.keys(sandboxes.valid);
          problems.push(
            `models.${id}.sandbox: unknown sandbox '${m.sandbox}'` +
              (known.length > 0 ? ` (defined: ${known.join(", ")})` : " (no 'sandboxes' are defined)"),
          );
        }
        continue;
      }
    }
    models[id] = {
      ...m,
      executable: resolveExecutable(m.executable, configDir),
      sandbox_config: sandboxConfig,
    };
  }

  problems.push(...validateModels(models, defaultedConcurrency));
  // Members that failed validation above are already reported; don't report them twice.
  const knownInvalid = new Set([
    ...entries.invalid,
    ...fallbackLists.invalid,
    ...Object.keys(entries.valid).filter((id) => !Object.hasOwn(models, id)),
  ]);
  problems.push(...validateFallbacks(fallbackLists.valid, models, knownInvalid));
  if (problems.length > 0 || !server) throw new ConfigError(file, problems);
  return { server, sandboxes: sandboxes.valid, models, fallbacks: fallbackLists.valid };
}
