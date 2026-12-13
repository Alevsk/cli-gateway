import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applyServerEnvOverrides, loadConfig, resolveExecutable } from "../../src/config/load.js";
import { ModelRegistry } from "../../src/config/models.js";
import { isAuthorized } from "../../src/server/routes.js";
import { childEnv } from "../../src/process/runner.js";

let dir: string;
let configPath: string;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-gateway-config-"));
  configPath = path.join(dir, "config.yaml");
  fs.writeFileSync(
    configPath,
    [
      "server:",
      "  host: 127.0.0.1",
      "  port: 8080",
      "models:",
      "  claude-cli:",
      "    adapter: claude",
      "    executable: claude",
      "    tools: none",
      "  fake-cli:",
      "    adapter: claude",
      "    executable: ./fixtures/fake.mjs",
      "    tools: none",
      "  abs-cli:",
      "    adapter: codex",
      "    executable: /usr/local/bin/codex",
      "    tools: read_only",
      "",
    ].join("\n"),
  );
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("loadConfig env overrides", () => {
  it("keeps YAML/default bind when no env is set", () => {
    const cfg = loadConfig(configPath, {});
    expect(cfg.server.host).toBe("127.0.0.1");
    expect(cfg.server.port).toBe(8080);
    expect(cfg.server.api_key).toBeUndefined();
  });

  it("defaults to 127.0.0.1:8080 when YAML has no server block", () => {
    const bare = path.join(dir, "bare.yaml");
    fs.writeFileSync(bare, "models:\n  c:\n    adapter: claude\n    executable: claude\n    tools: none\n");
    const cfg = loadConfig(bare, {});
    expect(cfg.server.host).toBe("127.0.0.1");
    expect(cfg.server.port).toBe(8080);
  });

  it("applies CLI_GATEWAY_HOST and CLI_GATEWAY_PORT over YAML", () => {
    const cfg = loadConfig(configPath, { CLI_GATEWAY_HOST: "0.0.0.0", CLI_GATEWAY_PORT: "18080" });
    expect(cfg.server.host).toBe("0.0.0.0");
    expect(cfg.server.port).toBe(18080);
  });

  it("ignores empty env values", () => {
    const out = applyServerEnvOverrides(
      { ...loadConfig(configPath, {}).server },
      { CLI_GATEWAY_HOST: "  ", CLI_GATEWAY_PORT: "" },
    );
    expect(out.host).toBe("127.0.0.1");
    expect(out.port).toBe(8080);
  });

  it.each(["abc", "0", "70000", "80.5", "-1"])("rejects invalid CLI_GATEWAY_PORT=%s", (port) => {
    expect(() => loadConfig(configPath, { CLI_GATEWAY_PORT: port })).toThrow(/CLI_GATEWAY_PORT/);
  });

  it("reads CLI_GATEWAY_API_KEY", () => {
    const cfg = loadConfig(configPath, { CLI_GATEWAY_API_KEY: "secret-value" });
    expect(cfg.server.api_key).toBe("secret-value");
  });
});

describe("executable resolution", () => {
  it("resolves relative paths against the config dir, keeps bare names and absolute paths", () => {
    const cfg = loadConfig(configPath, {});
    expect(cfg.models["claude-cli"]!.executable).toBe("claude");
    expect(cfg.models["fake-cli"]!.executable).toBe(path.join(dir, "fixtures/fake.mjs"));
    expect(cfg.models["abs-cli"]!.executable).toBe("/usr/local/bin/codex");
  });

  it("resolveExecutable handles nested relative paths", () => {
    expect(resolveExecutable("bin/x", "/etc/cfg")).toBe("/etc/cfg/bin/x");
    expect(resolveExecutable("x", "/etc/cfg")).toBe("x");
  });
});

describe("gateway auth", () => {
  it("allows everything when no key is configured", () => {
    expect(isAuthorized(undefined, undefined)).toBe(true);
  });

  it("requires a matching bearer token when a key is configured", () => {
    expect(isAuthorized(undefined, "k1")).toBe(false);
    expect(isAuthorized("Bearer wrong", "k1")).toBe(false);
    expect(isAuthorized("Basic k1", "k1")).toBe(false);
    expect(isAuthorized("Bearer k1", "k1")).toBe(true);
    expect(isAuthorized("bearer k1", "k1")).toBe(true);
  });
});

describe("child env", () => {
  it("strips gateway-only secrets from spawned CLI env", () => {
    process.env.CLI_GATEWAY_API_KEY = "gw-secret";
    process.env.LITELLM_MASTER_KEY = "master-secret";
    try {
      const env = childEnv({ FOO: "bar" });
      expect(env.FOO).toBe("bar");
      expect(env.CLI_GATEWAY_API_KEY).toBeUndefined();
      expect(env.LITELLM_MASTER_KEY).toBeUndefined();
    } finally {
      delete process.env.CLI_GATEWAY_API_KEY;
      delete process.env.LITELLM_MASTER_KEY;
    }
  });
});

describe("tracked reference YAML configs", () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

  it.each(["config.example.yaml", "config.docker.example.yaml", "config.full.example.yaml", "config.fixtures.yaml"])(
    "%s loads and passes ModelRegistry validation",
    (filename) => {
      const cfg = loadConfig(path.join(repoRoot, filename), {});
      const reg = new ModelRegistry(cfg.models, cfg.server.queue_size, cfg.fallbacks);
      expect(reg.listIds().length).toBeGreaterThanOrEqual(5);
      expect(cfg.server.max_attachments_per_request).toBe(16);
      expect(cfg.server.max_attachment_bytes).toBe(10_485_760);
    },
  );

  it("config.full.example.yaml: agents sandboxed, :chat twins tool-less, fallback lists resolve", () => {
    const cfg = loadConfig(path.join(repoRoot, "config.full.example.yaml"), {});
    const reg = new ModelRegistry(cfg.models, cfg.server.queue_size, cfg.fallbacks);
    expect(reg.listIds().slice(0, 2)).toEqual(["chat", "agent"]);
    for (const id of reg.modelIds()) {
      const tools = reg.get(id).config.tools;
      if (id.endsWith(":chat")) expect(tools, id).toBe("none");
      else if (id.endsWith(":read-only")) expect(tools, id).toBe("read_only");
      else expect(tools, id).toBe("full");
    }
    expect(reg.sandboxedAgentIds().length).toBeGreaterThan(30);
    expect(reg.resolve("chat").every((t) => t.config.tools === "none")).toBe(true);
    expect(reg.get("claude-work/opus").config.account).toBe("work");
  });

  it("config.docker.example.yaml isolates -cli agents and keeps -chat variants restricted", () => {
    const cfg = loadConfig(path.join(repoRoot, "config.docker.example.yaml"), {});
    const reg = new ModelRegistry(cfg.models, cfg.server.queue_size);
    expect(reg.sandboxedAgentIds().sort()).toEqual([
      "antigravity-cli",
      "claude-cli",
      "codex-cli",
      "grok-cli",
      "opencode-cli",
    ]);
    for (const chatId of ["claude-chat", "codex-chat", "antigravity-chat", "grok-chat"]) {
      expect(reg.has(chatId)).toBe(true);
      expect(reg.sandboxedAgentIds()).not.toContain(chatId);
    }
  });
});
