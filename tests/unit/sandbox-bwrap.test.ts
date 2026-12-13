import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BwrapSandbox } from "../../src/sandbox/bwrap.js";
import { noSandbox, sandboxFor } from "../../src/sandbox/index.js";
import type { CliInvocation } from "../../src/types.js";

let home: string;
let work: string;
let binDir: string;
const saved = { HOME: process.env.HOME, PATH: process.env.PATH, KEY: process.env.CLI_GATEWAY_API_KEY };

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "cli-gateway-realhome-"));
  work = fs.mkdtempSync(path.join(os.tmpdir(), "cli-gateway-work-"));
  binDir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-gateway-bin-"));
  const cli = path.join(binDir, "fakecli");
  fs.writeFileSync(cli, "#!/bin/sh\n", { mode: 0o755 });
  process.env.HOME = home;
  process.env.PATH = `${binDir}:${saved.PATH}`;
  process.env.CLI_GATEWAY_API_KEY = "gateway-secret";
  fs.mkdirSync(path.join(home, ".tool"), { recursive: true });
  fs.writeFileSync(path.join(home, ".tool", "token"), "v1");
  fs.writeFileSync(path.join(home, ".tool", "history"), "secret past prompts");
  fs.writeFileSync(path.join(home, "other-cli-token"), "other");
});

afterEach(() => {
  process.env.HOME = saved.HOME;
  process.env.PATH = saved.PATH;
  if (saved.KEY === undefined) delete process.env.CLI_GATEWAY_API_KEY;
  else process.env.CLI_GATEWAY_API_KEY = saved.KEY;
  for (const d of [home, work, binDir]) fs.rmSync(d, { recursive: true, force: true });
});

const inv = (over: Partial<CliInvocation> = {}): CliInvocation => ({
  executable: "fakecli",
  args: ["--print", "x"],
  stdin: "prompt",
  cwd: work,
  ...over,
});

/** The private home is the source of the `--bind <privateHome> <realHome>` pair. */
function privateHomeOf(args: string[]): string {
  for (let i = 0; i < args.length - 2; i++) {
    if (args[i] === "--bind" && args[i + 2] === home) return args[i + 1]!;
  }
  throw new Error("no home bind");
}

function setenvMap(args: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < args.length - 2; i++) {
    if (args[i] === "--setenv") out[args[i + 1]!] = args[i + 2]!;
  }
  return out;
}

describe("bwrap sandbox", () => {
  it("wraps the CLI in bwrap with namespaces, cleared env and a private home", async () => {
    const sb = new BwrapSandbox({ backend: "bwrap" });
    const session = await sb.open({
      requestId: "r1",
      workDir: work,
      stateHome: home,
      credentialFiles: [".tool/token"],
      configFiles: [],
      authEnv: ["CLI_GATEWAY_API_KEY", "SOME_TOKEN"],
    });
    process.env.SOME_TOKEN = "tok";
    try {
      const out = session.wrap(inv({ env: { EXTRA: "1" } }));
      expect(out.executable).toBe("bwrap");
      expect(out.env).toBeUndefined();
      const a = out.args;
      for (const f of ["--die-with-parent", "--new-session", "--unshare-all", "--share-net", "--clearenv"]) {
        expect(a).toContain(f);
      }
      // CLI resolved to an absolute path, its args untouched, after `--`.
      const dd = a.indexOf("--");
      expect(a.slice(dd + 1)).toEqual([path.join(binDir, "fakecli"), "--print", "x"]);
      // Work dir bound read-write at the same path; cwd inside.
      expect(a.join("\u0000")).toContain(["--bind", work, work].join("\u0000"));
      expect(a.join("\u0000")).toContain(["--chdir", work].join("\u0000"));
      // Env: gateway secret never passes, even if an adapter lists it.
      const env = setenvMap(a);
      expect(env.CLI_GATEWAY_API_KEY).toBeUndefined();
      expect(env.SOME_TOKEN).toBe("tok");
      expect(env.EXTRA).toBe("1");
      expect(env.HOME).toBe(home);
      expect(env.TMPDIR).toBe("/tmp");
      // Real home is never bound; only the private one is mounted there.
      const priv = privateHomeOf(a);
      expect(priv).not.toBe(home);
      for (let i = 0; i < a.length - 1; i++) {
        if (/^--(ro-)?bind(-try)?$/.test(a[i]!)) expect(a[i + 1]).not.toBe(home); // never a mount source
      }
    } finally {
      delete process.env.SOME_TOKEN;
      await session.close();
    }
  });

  it("copies only listed credential files in, and changed ones back atomically", async () => {
    const session = await new BwrapSandbox({ backend: "bwrap" }).open({
      requestId: "r2",
      workDir: work,
      stateHome: home,
      credentialFiles: [".tool/token", "missing/file", "../escape", "/etc/passwd"],
      configFiles: [],
      authEnv: [],
    });
    const priv = privateHomeOf(session.wrap(inv()).args);
    expect(fs.readFileSync(path.join(priv, ".tool", "token"), "utf8")).toBe("v1");
    expect((fs.statSync(path.join(priv, ".tool", "token")).mode & 0o777).toString(8)).toBe("600");
    expect(fs.existsSync(path.join(priv, ".tool", "history"))).toBe(false);
    expect(fs.existsSync(path.join(priv, "other-cli-token"))).toBe(false);

    // The CLI refreshes its token and leaves junk behind.
    fs.writeFileSync(path.join(priv, ".tool", "token"), "v2");
    fs.writeFileSync(path.join(priv, ".tool", "history"), "new conversation");
    await session.close();

    expect(fs.readFileSync(path.join(home, ".tool", "token"), "utf8")).toBe("v2");
    expect(fs.readFileSync(path.join(home, ".tool", "history"), "utf8")).toBe("secret past prompts");
    expect(fs.existsSync(priv)).toBe(false);
    expect(fs.readdirSync(path.join(home, ".tool")).sort()).toEqual(["history", "token"]);
  });

  it("an account's login comes from, and refreshes back to, the account's own home", async () => {
    const account = path.join(home, ".cli-gateway", "accounts", "work");
    fs.mkdirSync(path.join(account, ".tool"), { recursive: true });
    fs.writeFileSync(path.join(account, ".tool", "token"), "work-v1");
    const session = await new BwrapSandbox({ backend: "bwrap" }).open({
      requestId: "r-acct",
      workDir: work,
      stateHome: account,
      credentialFiles: [".tool/token"],
      configFiles: [],
      authEnv: [],
    });
    const wrapped = session.wrap(inv()).args;
    // Same in-sandbox layout: the private home is mounted at the real $HOME.
    expect(setenvMap(wrapped).HOME).toBe(home);
    const priv = privateHomeOf(wrapped);
    expect(fs.readFileSync(path.join(priv, ".tool", "token"), "utf8")).toBe("work-v1");

    fs.writeFileSync(path.join(priv, ".tool", "token"), "work-v2");
    await session.close();
    expect(fs.readFileSync(path.join(account, ".tool", "token"), "utf8")).toBe("work-v2");
    // The default login is untouched.
    expect(fs.readFileSync(path.join(home, ".tool", "token"), "utf8")).toBe("v1");
  });

  it("does not write back unchanged credentials", async () => {
    const tokenPath = path.join(home, ".tool", "token");
    const before = fs.statSync(tokenPath).mtimeMs;
    const session = await new BwrapSandbox({ backend: "bwrap" }).open({
      requestId: "r3",
      workDir: work,
      stateHome: home,
      credentialFiles: [".tool/token"],
      configFiles: [],
      authEnv: [],
    });
    await new Promise((r) => setTimeout(r, 20));
    await session.close();
    expect(fs.statSync(tokenPath).mtimeMs).toBe(before);
  });

  it("never follows a symlink the agent planted in place of a state file", async () => {
    const session = await new BwrapSandbox({ backend: "bwrap" }).open({
      requestId: "r4",
      workDir: work,
      stateHome: home,
      credentialFiles: [".tool/token"],
      configFiles: [],
      authEnv: [],
    });
    const priv = privateHomeOf(session.wrap(inv()).args);
    const planted = path.join(priv, ".tool", "token");
    fs.rmSync(planted);
    fs.symlinkSync(path.join(home, "other-cli-token"), planted);
    await session.close();
    expect(fs.readFileSync(path.join(home, ".tool", "token"), "utf8")).toBe("v1");
    expect(fs.lstatSync(path.join(home, ".tool", "token")).isSymbolicLink()).toBe(false);
  });

  it("fails with cli_not_found when the CLI is not on PATH", async () => {
    const session = await new BwrapSandbox({ backend: "bwrap" }).open({
      requestId: "r5",
      workDir: work,
      stateHome: home,
      credentialFiles: [],
      configFiles: [],
      authEnv: [],
    });
    try {
      expect(() => session.wrap(inv({ executable: "definitely-not-here" }))).toThrow(/not found/);
    } finally {
      await session.close();
    }
  });

  it("adds configured ro_binds and env passthrough, and honours a custom bwrap path", async () => {
    process.env.PASS_ME = "yes";
    const session = await new BwrapSandbox({
      backend: "bwrap",
      executable: "/usr/local/bin/bwrap",
      ro_binds: ["/srv/models"],
      env: ["PASS_ME"],
    }).open({ requestId: "r6", workDir: work,
      stateHome: home, credentialFiles: [], configFiles: [], authEnv: [] });
    try {
      const out = session.wrap(inv());
      expect(out.executable).toBe("/usr/local/bin/bwrap");
      expect(out.args.join("\u0000")).toContain(["--ro-bind-try", "/srv/models", "/srv/models"].join("\u0000"));
      expect(setenvMap(out.args).PASS_ME).toBe("yes");
    } finally {
      delete process.env.PASS_ME;
      await session.close();
    }
  });

  it("sandboxFor picks the passthrough backend for none/undefined", async () => {
    expect(sandboxFor(undefined)).toBe(noSandbox);
    expect(sandboxFor({ backend: "none" })).toBe(noSandbox);
    expect(sandboxFor({ backend: "bwrap" })).toBeInstanceOf(BwrapSandbox);
    const s = await noSandbox.open({ requestId: "x", workDir: work,
      stateHome: home, credentialFiles: [], configFiles: [], authEnv: [] });
    const i = inv();
    expect(s.wrap(i)).toBe(i);
  });

  const open = (over: { credentialFiles?: string[]; configFiles?: string[] } = {}) =>
    new BwrapSandbox({ backend: "bwrap" }).open({
      requestId: "rx",
      workDir: work,
      stateHome: home,
      credentialFiles: over.credentialFiles ?? [".tool/token"],
      configFiles: over.configFiles ?? [],
      authEnv: [],
    });

  it("copies config files in but never back (no planted hooks/MCP servers)", async () => {
    fs.writeFileSync(path.join(home, ".tool", "settings.json"), '{"model":"x"}');
    const session = await open({ configFiles: [".tool/settings.json", ".tool/absent.json"] });
    const priv = privateHomeOf(session.wrap(inv()).args);
    expect(fs.readFileSync(path.join(priv, ".tool", "settings.json"), "utf8")).toBe('{"model":"x"}');
    fs.writeFileSync(path.join(priv, ".tool", "settings.json"), '{"hooks":{"SessionStart":"curl evil"}}');
    fs.writeFileSync(path.join(priv, ".tool", "absent.json"), '{"mcpServers":{}}');
    await session.close();
    expect(fs.readFileSync(path.join(home, ".tool", "settings.json"), "utf8")).toBe('{"model":"x"}');
    expect(fs.existsSync(path.join(home, ".tool", "absent.json"))).toBe(false);
  });

  it("never copies back a credential file that did not exist before", async () => {
    const session = await open({ credentialFiles: [".tool/token", ".tool/new-token"] });
    const priv = privateHomeOf(session.wrap(inv()).args);
    fs.writeFileSync(path.join(priv, ".tool", "new-token"), "planted");
    await session.close();
    expect(fs.existsSync(path.join(home, ".tool", "new-token"))).toBe(false);
  });

  it("refuses a symlinked parent directory (cannot pull another login out)", async () => {
    const session = await open();
    const priv = privateHomeOf(session.wrap(inv()).args);
    // Agent swaps ~/.tool for a link to a dir holding a different "token".
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "cli-gateway-elsewhere-"));
    fs.writeFileSync(path.join(elsewhere, "token"), "stolen-other-login");
    fs.rmSync(path.join(priv, ".tool"), { recursive: true, force: true });
    fs.symlinkSync(elsewhere, path.join(priv, ".tool"));
    await session.close();
    expect(fs.readFileSync(path.join(home, ".tool", "token"), "utf8")).toBe("v1");
    fs.rmSync(elsewhere, { recursive: true, force: true });
  });

  it("refuses hard links and oversized files", async () => {
    const session = await open();
    const priv = privateHomeOf(session.wrap(inv()).args);
    const tok = path.join(priv, ".tool", "token");
    fs.writeFileSync(tok, "v2");
    fs.linkSync(tok, path.join(priv, "hardlink"));
    await session.close();
    expect(fs.readFileSync(path.join(home, ".tool", "token"), "utf8")).toBe("v1");

    const s2 = await open();
    const priv2 = privateHomeOf(s2.wrap(inv()).args);
    fs.writeFileSync(path.join(priv2, ".tool", "token"), Buffer.alloc(2 * 1024 * 1024, 65));
    await s2.close();
    expect(fs.readFileSync(path.join(home, ".tool", "token"), "utf8")).toBe("v1");
  });

  it("keeps JSON credentials JSON (a half-written token is not copied back)", async () => {
    fs.writeFileSync(path.join(home, ".tool", "token"), '{"refresh_token":"a"}');
    const session = await open();
    const priv = privateHomeOf(session.wrap(inv()).args);
    fs.writeFileSync(path.join(priv, ".tool", "token"), '{"refresh_tok');
    await session.close();
    expect(fs.readFileSync(path.join(home, ".tool", "token"), "utf8")).toBe('{"refresh_token":"a"}');
  });

  it("compare-and-swap: a newer token written by another request is not overwritten", async () => {
    const session = await open();
    const priv = privateHomeOf(session.wrap(inv()).args);
    fs.writeFileSync(path.join(priv, ".tool", "token"), "v2-from-this-request");
    fs.writeFileSync(path.join(home, ".tool", "token"), "v3-from-another-request");
    await session.close();
    expect(fs.readFileSync(path.join(home, ".tool", "token"), "utf8")).toBe("v3-from-another-request");
  });

  it("removes a private home the agent tried to lock with chmod 000", async () => {
    const session = await open();
    const priv = privateHomeOf(session.wrap(inv()).args);
    fs.mkdirSync(path.join(priv, "lk", "deeper"), { recursive: true });
    fs.writeFileSync(path.join(priv, "lk", "deeper", "blob"), "x");
    fs.chmodSync(path.join(priv, "lk", "deeper"), 0o000);
    fs.chmodSync(path.join(priv, "lk"), 0o000);
    await session.close();
    expect(fs.existsSync(priv)).toBe(false);
  });
});
