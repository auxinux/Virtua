import * as fsSync from "fs";
import * as os from "os";
import * as path from "path";
import { randomBytes } from "crypto";

/**
 * Private scratch directory for the runner's temporary files (libvirt XML
 * definitions carry VNC/SPICE console passwords). Before, these were written
 * straight into /tmp with a predictable name and mode 0644 — readable by every
 * local account, and pre-creatable as a symlink.
 *
 * The directory comes from mkdtemp (mode 0700, owned by the runner = root) and
 * is re-created if a tmp cleaner removed it. File names additionally get a
 * random suffix, so concurrent calls never collide.
 */
let privateDir: string | null = null;

function ensurePrivateDir(): string {
  if (privateDir) {
    try {
      const st = fsSync.lstatSync(privateDir);
      if (st.isDirectory() && !st.isSymbolicLink() && (st.mode & 0o077) === 0) return privateDir;
    } catch {
      /* removed by a tmp cleaner: re-create below */
    }
  }
  privateDir = fsSync.mkdtempSync(path.join(os.tmpdir(), "virtua-runner-"));
  fsSync.chmodSync(privateDir, 0o700);
  return privateDir;
}

/** Make a label safe as a single file-name component. */
export function sanitizeTmpLabel(label: string): string {
  const cleaned = label.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "_").slice(0, 120);
  return cleaned || "tmp";
}

/**
 * Absolute path of a new temporary file inside the runner's private 0700
 * directory. Callers still write it with mode 0600 (see TMP_FILE_MODE) and
 * unlink it when done.
 */
export function runnerTmpFile(label: string): string {
  const safe = sanitizeTmpLabel(label);
  const ext = path.extname(safe);
  const base = ext ? safe.slice(0, -ext.length) : safe;
  return path.join(ensurePrivateDir(), `${base}-${randomBytes(6).toString("hex")}${ext}`);
}

/** Mode for temp files that may contain secrets. */
export const TMP_FILE_MODE = 0o600;
