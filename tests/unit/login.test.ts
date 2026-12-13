import { describe, it, expect } from "vitest";
import { loginEnvironment } from "../../src/login.js";
import { credentialEnv } from "../../src/adapters/base.js";
import { ClaudeAdapter } from "../../src/adapters/claude.js";
import type { ModelConfig } from "../../src/types.js";

const base: ModelConfig = {
  adapter: "claude",
  executable: "claude",
  tools: "full",
  timeout_seconds: 300,
  max_concurrency: 1,
};

describe("cli-gateway-login environment", () => {
  it("logs an account into its own home, re-pointing the CLI's home-located dirs", () => {
    const { stateHome, env } = loginEnvironment(
      { ...base, account: "claude-work" },
      { HOME: "/home/node", CLAUDE_CONFIG_DIR: "/home/node/.claude", PATH: "/usr/bin", CLAUDE_CODE_OAUTH_TOKEN: "tok" },
    );
    expect(stateHome).toBe("/home/node/.cli-gateway/accounts/claude-work");
    expect(env.HOME).toBe(stateHome);
    expect(env.CLAUDE_CONFIG_DIR).toBe("/home/node/.cli-gateway/accounts/claude-work/.claude");
    expect(env.PATH).toBe("/usr/bin");
    // An env token would override the account's own login.
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
  });

  it("without an account, logs into the gateway user's own home", () => {
    const { stateHome, env } = loginEnvironment(
      { ...base, adapter: "grok", executable: "grok" },
      { HOME: "/home/node" },
    );
    expect(stateHome).toBe("/home/node");
    expect(env.HOME).toBe("/home/node");
  });

  it("without an account, leaves the environment alone (the CLI's usual login)", () => {
    const input = { HOME: "/Users/me", PATH: "/usr/bin" };
    expect(loginEnvironment(base, input).env).toBe(input);
  });

  it("account models get no credential env vars, only the home-locating ones", () => {
    const claude = new ClaudeAdapter();
    expect(credentialEnv(claude, base)).toEqual(claude.authEnv);
    expect(credentialEnv(claude, { ...base, account: "work" })).toEqual(["CLAUDE_CONFIG_DIR"]);
  });
});
