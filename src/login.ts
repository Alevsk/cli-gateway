#!/usr/bin/env node
/**
 * `cli-gateway-login <model-id>`: run the model's CLI login interactively,
 * writing the login into the place the gateway reads it from (the gateway
 * user's home, or the model's `account` home). Run it as the gateway user,
 * e.g. `podman exec -it --user node cli-gateway cli-gateway-login claude-work/opus`.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createAdapter } from "./adapters/index.js";
import { loginStateHome } from "./config/accounts.js";
import { ConfigError, loadConfig, resolveConfigPath } from "./config/load.js";
import { loginKey } from "./config/models.js";
import type { AppConfig, ModelConfig } from "./types.js";

const USAGE = "usage: cli-gateway-login [--config <path>] <model-id>";

/**
 * The env for logging `cfg`'s CLI in. Without an account: unchanged (the CLI's
 * usual login). With one: HOME and the CLI's home-located dirs (claude's
 * CLAUDE_CONFIG_DIR) point at the account's home, and credential env vars are
 * removed so the CLI logs in instead of using a token from the environment.
 */
export function loginEnvironment(
  cfg: ModelConfig,
  env: NodeJS.ProcessEnv,
): { stateHome: string; env: NodeJS.ProcessEnv } {
  const stateHome = loginStateHome(cfg.account, env.HOME);
  if (cfg.account === undefined) return { stateHome, env };
  const adapter = createAdapter(cfg.adapter);
  const out: NodeJS.ProcessEnv = { ...env, HOME: stateHome };
  for (const name of adapter.authEnv) delete out[name];
  for (const [name, rel] of Object.entries(adapter.homeEnv)) out[name] = path.join(stateHome, rel);
  return { stateHome, env: out };
}

/** Model ids that use the same login as `id` (they all change with this login). */
function sharingLogin(config: AppConfig, id: string): string[] {
  const key = loginKey(config.models[id]!);
  return Object.keys(config.models).filter((other) => loginKey(config.models[other]!) === key);
}

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(2);
}

function main(argv: string[]): number {
  const positional = argv.filter((a, i) => !a.startsWith("--") && argv[i - 1] !== "--config");
  if (positional.length !== 1) fail(USAGE);
  const id = positional[0]!;
  if (process.getuid?.() === 0) {
    fail(
      "Run this as the gateway user, not root (a root login writes files the gateway can't read), " +
        "e.g. `podman exec -it --user node cli-gateway cli-gateway-login <model-id>`.",
    );
  }

  let config: AppConfig;
  try {
    config = loadConfig(resolveConfigPath(argv));
  } catch (err) {
    fail(err instanceof ConfigError ? err.message : `cli-gateway-login: ${(err as Error).message}`);
  }
  const members = Object.hasOwn(config.fallbacks, id) ? config.fallbacks[id] : undefined;
  if (members) {
    fail(`'${id}' is a fallback list; log in its members instead: ${members.join(", ")}`);
  }
  const cfg = Object.hasOwn(config.models, id) ? config.models[id] : undefined;
  if (!cfg) fail(`Unknown model '${id}'. Configured models: ${Object.keys(config.models).join(", ")}`);

  const adapter = createAdapter(cfg.adapter);
  const { stateHome, env } = loginEnvironment(cfg, process.env);
  fs.mkdirSync(stateHome, { recursive: true, mode: 0o700 });
  process.stderr.write(
    `Logging in ${adapter.name}${cfg.account ? ` account '${cfg.account}'` : ""} (login state: ${stateHome}).\n` +
      `Models using this login: ${sharingLogin(config, id).join(", ")}\n\n`,
  );

  const result = spawnSync(cfg.executable, [...adapter.loginArgs], { stdio: "inherit", env, cwd: stateHome });
  if (result.error) fail(`cli-gateway-login: could not run '${cfg.executable}': ${result.error.message}`);

  const credentials = cfg.credential_files ?? adapter.credentialFiles;
  const found = credentials.filter((rel) => fs.existsSync(path.join(stateHome, rel)));
  process.stderr.write(
    found.length > 0
      ? `\nLogin files present: ${found.join(", ")}\n`
      : `\nNo login file found (expected one of: ${credentials.join(", ")} under ${stateHome}).\n`,
  );
  return result.status ?? 1;
}

// Run only as the entry point (the module is also imported by tests).
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
