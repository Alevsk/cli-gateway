import fs from "node:fs/promises";
import path from "node:path";

/**
 * Remove a directory tree that an agent may have tried to make undeletable
 * (e.g. `chmod 000` on a subdirectory): first give every directory u+rwx,
 * walking with lstat so symlinks are never followed, then rm -rf.
 */
export async function forceRemove(dir: string): Promise<void> {
  const unlock = async (p: string): Promise<void> => {
    let st;
    try {
      st = await fs.lstat(p);
    } catch {
      return;
    }
    if (!st.isDirectory()) return;
    await fs.chmod(p, 0o700).catch(() => {});
    let entries: string[] = [];
    try {
      entries = await fs.readdir(p);
    } catch {
      return;
    }
    for (const e of entries) await unlock(path.join(p, e));
  };
  await unlock(dir);
  await fs.rm(dir, { recursive: true, force: true });
}
