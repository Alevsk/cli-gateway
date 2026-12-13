import { describe, it, expect } from "vitest";
import { ModelRegistry } from "../../src/config/models.js";
import { GatewayError } from "../../src/types.js";
import type { ModelConfig } from "../../src/types.js";

const models: Record<string, ModelConfig> = {
  "claude-cli": {
    adapter: "claude",
    executable: "claude",
    tools: "none",
    timeout_seconds: 10,
    max_concurrency: 1,
  },
  "codex-cli": {
    adapter: "codex",
    executable: "codex",
    tools: "read_only",
    timeout_seconds: 10,
    max_concurrency: 1,
  },
};

describe("ModelRegistry", () => {
  it("resolves explicit model ids only (no substring routing)", () => {
    const reg = new ModelRegistry(models, 4);
    expect(reg.get("claude-cli").adapter.name).toBe("claude");
    expect(reg.has("claude")).toBe(false);
    expect(() => reg.get("claude")).toThrow(GatewayError);
    expect(() => reg.get("something-claude-cli-extra")).toThrow(GatewayError);
  });

  it("lists configured models", () => {
    const reg = new ModelRegistry(models, 4);
    expect(reg.listIds().sort()).toEqual(["claude-cli", "codex-cli"]);
  });
});

describe("concurrency is per login (adapter + executable)", () => {
  const claudeChat: ModelConfig = { ...models["claude-cli"]!, model: "sonnet" };

  it("models sharing a login share one limiter; other logins get their own", async () => {
    const reg = new ModelRegistry({ ...models, "claude-chat": claudeChat }, 0);
    const shared = reg.get("claude-cli").limiter;
    expect(reg.get("claude-chat").limiter).toBe(shared);
    expect(reg.get("codex-cli").limiter).not.toBe(shared);

    // max_concurrency 1 and queue 0: the second run on the same login is refused,
    // whichever model id it came through; another login is unaffected.
    const release = await shared.acquire();
    await expect(reg.get("claude-chat").limiter.acquire()).rejects.toMatchObject({ status: 429 });
    const other = await reg.get("codex-cli").limiter.acquire();
    other();
    release();
  });

  it("refuses models of one login that declare different limits", () => {
    expect(
      () => new ModelRegistry({ ...models, "claude-chat": { ...claudeChat, max_concurrency: 3 } }, 4),
    ).toThrow(/models\.claude-chat\.max_concurrency: 3 conflicts with models\.claude-cli \(1\)/);
  });
});
