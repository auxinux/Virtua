import * as fs from "fs/promises";
import * as path from "path";
import { randomBytes } from "crypto";

/**
 * Replace a file in one step: written beside it, flushed to disk, then renamed.
 * A crash or a full disk leaves the previous content, never half a file.
 */
export async function writeFileAtomic(file: string, data: string | Buffer, opts: { mode?: number } = {}): Promise<void> {
  // Follow an administrator's symlink (e.g. /etc/resolv.conf) instead of replacing it.
  const target = await fs.realpath(file).catch(() => file);
  const previous = await fs.stat(target).catch(() => null);
  const mode = opts.mode ?? (previous ? previous.mode & 0o7777 : 0o644);
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.${randomBytes(6).toString("hex")}.tmp`);
  const handle = await fs.open(tmp, "wx", 0o600);
  try {
    try {
      await handle.writeFile(data);
      if (previous) await handle.chown(previous.uid, previous.gid).catch(() => {});
      await handle.chmod(mode);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(tmp, target);
  } catch (error) {
    await fs.unlink(tmp).catch(() => {});
    throw error;
  }
}
