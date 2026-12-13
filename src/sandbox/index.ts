import type { CliInvocation, SandboxConfig } from "../types.js";
import { BwrapSandbox } from "./bwrap.js";

/** What a sandbox needs to know about one request. */
export type SandboxContext = {
  requestId: string;
  /** The request's working directory (fresh temp dir, or the model's working_directory). */
  workDir: string;
  /**
   * Where the login state lives (the gateway user's home, or an account's
   * home): credential and config files are read from here and refreshed
   * credentials written back here. Inside the sandbox they land at the same
   * home-relative paths under the private $HOME.
   */
  stateHome: string;
  /** Home-relative login files: copied in, and back when refreshed (compare-and-swap). */
  credentialFiles: readonly string[];
  /** Home-relative config files: copied in only. */
  configFiles: readonly string[];
  /** Credential env vars the CLI may use (passed through when set). */
  authEnv: readonly string[];
};

/** One request's sandbox: wrap the invocation, then close (copy state back, clean up). */
export interface SandboxSession {
  wrap(invocation: CliInvocation): CliInvocation;
  close(): Promise<void>;
}

/** Pluggable isolation backend, selected per model through `sandboxes.<name>.backend`. */
export interface SandboxBackend {
  open(ctx: SandboxContext): Promise<SandboxSession>;
  /** Fail fast at startup when the backend cannot work on this host. */
  selfTest?(): Promise<void>;
}

const PASSTHROUGH: SandboxSession = {
  wrap: (invocation) => invocation,
  close: async () => {},
};

/** Spawns the CLI directly (legacy behaviour). */
export const noSandbox: SandboxBackend = {
  open: async () => PASSTHROUGH,
};

const backends = new Map<string, SandboxBackend>();

/** Backend for a model's resolved sandbox profile (cached per profile). */
export function sandboxFor(config: SandboxConfig | undefined): SandboxBackend {
  if (!config || config.backend === "none") return noSandbox;
  const key = JSON.stringify(config);
  let backend = backends.get(key);
  if (!backend) {
    backend = new BwrapSandbox(config);
    backends.set(key, backend);
  }
  return backend;
}
