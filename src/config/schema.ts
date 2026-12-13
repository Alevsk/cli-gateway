import { z } from "zod";
import { ADAPTER_NAMES } from "../adapters/index.js";
import { TOOL_LEVELS } from "../types.js";
import { ACCOUNT_NAME_RE } from "./accounts.js";

/**
 * Config file schema. Every object is strict: an unknown key (a typo, or a key
 * from an older config format) is an error, never silently ignored.
 */

const positiveInt = z.int().positive();
const nonNegativeInt = z.int().nonnegative();
const seconds = z.number().positive();
const stringList = z.array(z.string());
const envVarName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "must be an environment variable name");
const accountName = z
  .string()
  .regex(ACCOUNT_NAME_RE, "must be letters, digits, '.', '_' or '-', starting with a letter or digit");

export const ServerSchema = z.strictObject({
  host: z.string().min(1).default("127.0.0.1"),
  port: z.int().min(1).max(65535).default(8080),
  request_body_limit_bytes: positiveInt.default(33_554_432),
  max_output_bytes: positiveInt.default(8_388_608),
  kill_grace_seconds: z.number().nonnegative().default(3),
  queue_size: nonNegativeInt.default(32),
  debug_log_prompts: z.boolean().default(false),
  api_key: z.string().min(1).optional(),
  max_attachments_per_request: nonNegativeInt.default(16),
  max_attachment_bytes: positiveInt.default(10_485_760),
  fallback_cooldown_seconds: positiveInt.default(300),
});

export const SandboxSchema = z.strictObject({
  backend: z.enum(["none", "bwrap"]),
  executable: z.string().min(1).optional(),
  ro_binds: stringList.optional(),
  env: z.array(envVarName).optional(),
});

/**
 * One `models.<id>` entry as written. Every key may be omitted (inherited via
 * `extends`) or `null` (clears an inherited value).
 */
export const ModelEntrySchema = z.strictObject({
  extends: z.string().min(1).optional(),
  adapter: z.enum(ADAPTER_NAMES).nullish(),
  executable: z.string().min(1).nullish(),
  tools: z.enum(TOOL_LEVELS).nullish(),
  model: z.string().min(1).nullish(),
  extra_args: stringList.nullish(),
  account: accountName.nullish(),
  sandbox: z.string().min(1).nullish(),
  credential_files: stringList.nullish(),
  config_files: stringList.nullish(),
  allow_unsandboxed: z.boolean().nullish(),
  timeout_seconds: seconds.nullish(),
  max_concurrency: positiveInt.nullish(),
  kill_grace_seconds: z.number().nonnegative().nullish(),
  max_output_bytes: positiveInt.nullish(),
  working_directory: z.string().min(1).nullish(),
});
export type ModelEntry = z.infer<typeof ModelEntrySchema>;

/** Error message for a key that must be set (on the model or a model it extends). */
const required = (what: string) => (iss: { input?: unknown }) =>
  iss.input === undefined ? `is required (${what}), on this model or one it extends` : undefined;

/** A `models.<id>` entry that is a list: other model ids, tried in order (fallback). */
export const FallbackListSchema = z.array(z.string().min(1)).min(1, "list at least one model id");

/** A model after `extends` is resolved: what must be set somewhere in the chain. */
export const ResolvedModelSchema = z.strictObject({
  adapter: z.enum(ADAPTER_NAMES, { error: required(ADAPTER_NAMES.join(" | ")) }),
  executable: z.string({ error: required("binary name on PATH, or a path") }).min(1),
  tools: z.enum(TOOL_LEVELS, { error: required(TOOL_LEVELS.join(" | ")) }),
  model: z.string().min(1).optional(),
  extra_args: stringList.optional(),
  account: accountName.optional(),
  sandbox: z.string().min(1).optional(),
  credential_files: stringList.optional(),
  config_files: stringList.optional(),
  allow_unsandboxed: z.boolean().default(false),
  timeout_seconds: seconds.default(300),
  max_concurrency: positiveInt.default(2),
  kill_grace_seconds: z.number().nonnegative().optional(),
  max_output_bytes: positiveInt.optional(),
  working_directory: z.string().min(1).optional(),
});

/**
 * Top-level shape only. Each section (and each sandbox and model entry) is
 * validated on its own, so one bad entry doesn't hide the problems of others.
 * Unknown top-level keys are reported by the loader (see `unknownKeys`).
 */
export const ConfigFileSchema = z.object({
  server: z.unknown().optional(),
  sandboxes: z.record(z.string().min(1), z.unknown()).nullish(),
  models: z.record(z.string().min(1), z.unknown(), {
    error: (iss) => (iss.input === undefined ? "is required: a mapping of model id -> model" : undefined),
  }),
});

/** Keys from the previous config format, with what replaces them. */
const REMOVED_KEYS: Record<string, string> = {
  flags:
    "`flags` was removed: set `tools` (none | read_only | full), `model`, and `extra_args` for any other CLI options",
  args: "`args` was removed: the adapter builds the command line; set `tools`, `model` and `extra_args`",
};

/** "`path`: unknown key", or what replaced a key removed from the config format. */
export function unknownKeyProblem(path: ReadonlyArray<PropertyKey>): string {
  const key = String(path.at(-1));
  return `${formatPath(path)}: ${REMOVED_KEYS[key] ?? "unknown key"}`;
}

/**
 * Top-level keys starting with `x-` are ignored, as in Compose files: a place
 * for YAML anchors (`x-agent: &agent {...}`) that models merge with `<<: *agent`.
 */
export function isExtensionKey(key: string): boolean {
  return key.startsWith("x-");
}

/** Keys of `value` (a parsed YAML mapping) that `schema` doesn't declare. */
export function unknownKeys(value: unknown, schema: z.ZodObject): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  return Object.keys(value).filter((k) => !(k in schema.shape));
}

/** `models.a.extra_args[1]` from ["models", "a", "extra_args", 1]. */
export function formatPath(path: ReadonlyArray<PropertyKey>): string {
  let out = "";
  for (const seg of path) {
    if (typeof seg === "number") out += `[${seg}]`;
    else out += out ? `.${String(seg)}` : String(seg);
  }
  return out || "(top level)";
}

/** One readable line per issue, prefixed with its full config path. */
export function formatIssues(
  issues: ReadonlyArray<z.core.$ZodIssue>,
  prefix: ReadonlyArray<PropertyKey> = [],
): string[] {
  const out: string[] = [];
  for (const issue of issues) {
    const at = [...prefix, ...issue.path];
    if (issue.code === "unrecognized_keys") {
      for (const key of issue.keys) {
        out.push(unknownKeyProblem([...at, key]));
      }
      continue;
    }
    out.push(`${formatPath(at)}: ${issue.message}`);
  }
  return out;
}
