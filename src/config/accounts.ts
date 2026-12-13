import os from "node:os";
import path from "node:path";

/** Account names are single path segments: letters, digits, `.`, `_`, `-`, starting alphanumeric. */
export const ACCOUNT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** The gateway user's home: where each CLI's default login lives. */
export function gatewayHome(): string {
  return process.env.HOME || os.homedir();
}

/**
 * Where a model's login state (credential and config files) lives. Without an
 * account, the CLI's usual place in the gateway user's home; with one, a
 * separate home under `~/.cli-gateway/accounts/<account>`, so several
 * accounts of one CLI can be logged in side by side.
 */
export function loginStateHome(account: string | undefined, home: string = gatewayHome()): string {
  return account === undefined ? home : path.join(home, ".cli-gateway", "accounts", account);
}
