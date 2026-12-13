import fs from "node:fs";
import path from "node:path";

/**
 * Absolute path of an executable as spawn() would find it: paths containing a
 * `/` are returned as given, bare names are looked up on the gateway's PATH.
 * Undefined when a bare name is not on PATH.
 */
export function findOnPath(executable: string): string | undefined {
  if (executable.includes("/")) return executable;
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, executable);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      /* keep looking */
    }
  }
  return undefined;
}
