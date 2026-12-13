import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { GatewayError, type CliInvocation, type SandboxConfig } from "../types.js";
import { findOnPath } from "../process/which.js";
import { logError, logWarn } from "../logging/logger.js";
import { forceRemove } from "../process/cleanup.js";
import { GATEWAY_ONLY_ENV, childEnv } from "../process/runner.js";
import type { SandboxBackend, SandboxContext, SandboxSession } from "./index.js";

const execFileAsync = promisify(execFile);

/** Env vars every CLI may need, passed through when set (secrets come from adapters' authEnv). */
const BASE_ENV = [
  "PATH",
  "LANG",
  "LC_ALL",
  "TZ",
  "TERM",
  "USER",
  "LOGNAME",
  "NO_COLOR",
  "DISABLE_AUTOUPDATER",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
];

/** Top-level entries that are symlinks on merged-/usr distros (or real dirs elsewhere). */
const ROOT_LINKS = ["/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32"];

/**
 * Per-request bubblewrap sandbox.
 *
 * Each request gets new user/pid/ipc/uts/cgroup namespaces (the network is
 * shared: the CLIs need their provider APIs and web tools; private ranges are
 * blocked by the container's egress filter, see docker/egress.nft), a fresh
 * /proc and /dev, an empty /tmp, and:
 *   - read-only: /usr (+ /bin, /lib... links), /etc, /opt (CLI installs), `ro_binds`
 *   - read-write: the request's working directory (same path as outside) and a
 *     private, throwaway $HOME holding only the model's credential and config
 *     files (only refreshed credentials ever come back out)
 * Not visible: the gateway's code and config, the real $HOME (other CLIs'
 * logins, past conversations), other requests' files and processes, and the
 * gateway's env (cleared; only BASE_ENV, the adapter's authEnv and `env` pass).
 */
export class BwrapSandbox implements SandboxBackend {
  private rootArgs?: string[];

  constructor(private readonly config: SandboxConfig) {}

  private get bwrapPath(): string {
    return this.config.executable ?? "bwrap";
  }

  async open(ctx: SandboxContext): Promise<SandboxSession> {
    const realHome = process.env.HOME || os.homedir();
    const privateHome = await fsp.mkdtemp(path.join(os.tmpdir(), "cli-gateway-home-"));
    let credentials: Map<string, CopiedCredential>;
    try {
      await copyIn(ctx.stateHome, privateHome, ctx.configFiles);
      credentials = await copyCredentialsIn(ctx.stateHome, privateHome, ctx.credentialFiles);
    } catch (err) {
      await forceRemove(privateHome).catch(() => {});
      throw err;
    }
    const rootArgs = this.rootArgs ?? (this.rootArgs = buildRootArgs(this.config.ro_binds ?? []));
    const envNames = [...BASE_ENV, ...ctx.authEnv, ...(this.config.env ?? [])];
    let closed = false;

    return {
      wrap: (invocation: CliInvocation): CliInvocation => {
        const executable = resolveOnPath(invocation.executable);
        const env = childEnv(invocation.env);
        const names = new Set([...envNames, ...Object.keys(invocation.env ?? {})]);
        const setenv: string[] = [];
        for (const name of names) {
          if (GATEWAY_ONLY_ENV.includes(name) || name === "HOME" || name === "TMPDIR") continue;
          const value = env[name];
          if (value !== undefined) setenv.push("--setenv", name, value);
        }
        setenv.push("--setenv", "HOME", realHome, "--setenv", "TMPDIR", "/tmp");

        const cwd = invocation.cwd ?? ctx.workDir;
        const args = [
          "--die-with-parent",
          "--new-session",
          "--unshare-all",
          "--share-net",
          "--clearenv",
          ...setenv,
          ...rootArgs,
          "--proc",
          "/proc",
          "--dev",
          "/dev",
          "--tmpfs",
          "/tmp",
          "--tmpfs",
          "/var/tmp",
          "--bind",
          privateHome,
          realHome,
          "--bind",
          ctx.workDir,
          ctx.workDir,
          "--chdir",
          cwd,
          "--",
          executable,
          ...invocation.args,
        ];
        return { ...invocation, executable: this.bwrapPath, args, cwd: ctx.workDir, env: undefined };
      },
      close: async () => {
        if (closed) return;
        closed = true;
        try {
          await copyCredentialsBack(ctx.stateHome, privateHome, credentials, ctx.requestId);
        } finally {
          await forceRemove(privateHome).catch((e: unknown) => {
            logError("failed to remove sandbox home", {
              request_id: ctx.requestId,
              error: e instanceof Error ? e.message : String(e),
            });
          });
        }
      },
    };
  }

  /** Start a minimal sandbox; throws with a hint when the container blocks it. */
  async selfTest(): Promise<void> {
    const rootArgs = this.rootArgs ?? (this.rootArgs = buildRootArgs(this.config.ro_binds ?? []));
    const args = [
      "--die-with-parent",
      "--unshare-all",
      "--share-net",
      "--clearenv",
      ...rootArgs,
      "--proc",
      "/proc",
      "--dev",
      "/dev",
      "--tmpfs",
      "/tmp",
      "--",
      resolveOnPath("true"),
    ];
    try {
      await execFileAsync(this.bwrapPath, args, { timeout: 15_000 });
    } catch (err) {
      const e = err as NodeJS.ErrnoException & { stderr?: string };
      const detail = (e.stderr || e.message || String(err)).trim();
      throw new Error(
        `bwrap sandbox self-test failed: ${detail}. ` +
          (e.code === "ENOENT"
            ? `Install bubblewrap or set sandboxes.<name>.executable.`
            : `In a container, user namespaces must be allowed and /proc unmasked ` +
              `(podman/docker: --security-opt systempaths=unconfined; Docker may also need ` +
              `seccomp=unconfined and apparmor=unconfined).`),
      );
    }
  }
}

/** Read-only root layout: /usr, the merged-/usr links, /etc, /opt and extra ro_binds. */
function buildRootArgs(extraRo: readonly string[]): string[] {
  const args = ["--ro-bind", "/usr", "/usr"];
  for (const p of ROOT_LINKS) {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(p);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) args.push("--symlink", fs.readlinkSync(p), p);
    else if (st.isDirectory()) args.push("--ro-bind", p, p);
  }
  args.push("--ro-bind", "/etc", "/etc", "--ro-bind-try", "/opt", "/opt");
  for (const p of extraRo) args.push("--ro-bind-try", p, p);
  return args;
}

/** Absolute path of a bare executable name, looked up on the gateway's PATH. */
function resolveOnPath(executable: string): string {
  const found = findOnPath(executable);
  if (found) return found;
  throw new GatewayError(
    "cli_not_found",
    `CLI executable '${executable}' was not found.`,
    503,
  );
}

/** Reject absolute paths and `..` so credential/config file entries cannot reach outside $HOME. */
function safeRelative(rel: string): string | null {
  const norm = path.posix.normalize(rel);
  if (path.posix.isAbsolute(norm) || norm === "." || norm.startsWith("../") || norm === "..") {
    return null;
  }
  return norm;
}

/** Login files larger than this are never copied back (tokens are a few KiB). */
const MAX_CREDENTIAL_BYTES = 1024 * 1024;

type CopiedCredential = {
  /** Digest of the real file when it was copied in (compare-and-swap on the way back). */
  digest: string;
  /** The real file parsed as JSON: the refreshed one must too. */
  json: boolean;
};

function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function isJson(data: Buffer): boolean {
  try {
    JSON.parse(data.toString("utf8"));
    return true;
  } catch {
    return false;
  }
}

/** Read a trusted file from the real home (null when missing or not a regular file). */
async function readRegular(file: string): Promise<Buffer | null> {
  try {
    const st = await fsp.stat(file);
    if (!st.isFile()) return null;
    return await fsp.readFile(file);
  } catch {
    return null;
  }
}

async function writePrivate(privateHome: string, rel: string, data: Buffer): Promise<void> {
  const dest = path.join(privateHome, rel);
  await fsp.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
  await fsp.writeFile(dest, data, { mode: 0o600 });
}

/** Copy config files into the private home. They are never copied back. */
async function copyIn(stateHome: string, privateHome: string, files: readonly string[]): Promise<void> {
  for (const raw of files) {
    const rel = safeRelative(raw);
    if (!rel) {
      logWarn("ignoring unsafe config_files entry", { entry: raw });
      continue;
    }
    const data = await readRegular(path.join(stateHome, rel));
    if (data) await writePrivate(privateHome, rel, data);
  }
}

/** Copy login files into the private home; remember what was copied for the way back. */
async function copyCredentialsIn(
  stateHome: string,
  privateHome: string,
  files: readonly string[],
): Promise<Map<string, CopiedCredential>> {
  const copied = new Map<string, CopiedCredential>();
  for (const raw of files) {
    const rel = safeRelative(raw);
    if (!rel) {
      logWarn("ignoring unsafe credential_files entry", { entry: raw });
      continue;
    }
    const src = path.join(stateHome, rel);
    let data: Buffer | null = null;
    try {
      data = await readRegular(src);
    } catch {
      data = null;
    }
    if (!data) {
      try {
        await fsp.access(src);
        logWarn("credential file not readable by the gateway user", { file: rel });
      } catch {
        /* missing: not logged in to this CLI */
      }
      continue;
    }
    await writePrivate(privateHome, rel, data);
    copied.set(rel, { digest: sha256(data), json: isJson(data) });
  }
  return copied;
}

/**
 * Read a file the sandboxed CLI may have tampered with, refusing symlinks in
 * any path component below `root` and hard links / non-regular files.
 */
async function readUntrusted(root: string, rel: string): Promise<Buffer | null> {
  let cur = root;
  for (const part of rel.split("/")) {
    cur = path.join(cur, part);
    let st: fs.Stats;
    try {
      st = await fsp.lstat(cur);
    } catch {
      return null;
    }
    if (st.isSymbolicLink()) return null;
  }
  let fh: fsp.FileHandle | undefined;
  try {
    fh = await fsp.open(cur, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const st = await fh.stat();
    if (!st.isFile() || st.nlink !== 1 || st.size > MAX_CREDENTIAL_BYTES) return null;
    return await fh.readFile();
  } catch {
    return null;
  } finally {
    await fh?.close();
  }
}

/**
 * Write refreshed login files back to the real home, atomically (temp file +
 * rename). Only files that were copied in, only when they changed, kept the
 * same format (JSON stays JSON), and only if the real file still holds what
 * was copied in: a concurrent request that refreshed first wins, an older
 * token never overwrites a newer one.
 */
async function copyCredentialsBack(
  stateHome: string,
  privateHome: string,
  copied: Map<string, CopiedCredential>,
  requestId: string,
): Promise<void> {
  for (const [rel, before] of copied) {
    const data = await readUntrusted(privateHome, rel);
    if (!data) continue;
    const digest = sha256(data);
    if (digest === before.digest) continue;
    if (before.json && !isJson(data)) {
      logWarn("not copying back a credential file that is no longer valid JSON", {
        request_id: requestId,
        file: rel,
      });
      continue;
    }
    const dest = path.join(stateHome, rel);
    const current = await readRegular(dest);
    if (!current || sha256(current) !== before.digest) {
      logWarn("credential file changed by another request; keeping the newer one", {
        request_id: requestId,
        file: rel,
      });
      continue;
    }
    const tmp = `${dest}.cli-gateway-${randomBytes(6).toString("hex")}`;
    try {
      await fsp.writeFile(tmp, data, { mode: 0o600 });
      await fsp.rename(tmp, dest);
    } catch (e) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      logError("failed to copy refreshed credential back", {
        request_id: requestId,
        file: rel,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }
}
