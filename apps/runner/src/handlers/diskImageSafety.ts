import { execFile } from "child_process";
import { promisify } from "util";
import * as fs from "fs/promises";
import * as path from "path";

const execFileAsync = promisify(execFile);

/**
 * Audit H2 — uploaded / imported / restored disk images are untrusted.
 *
 * A qcow2 whose header names a backing file (or an external data file) makes
 * QEMU — or `qemu-img convert`, which runs as root — open that host path: the
 * guest (or the converted copy) then exposes /etc/shadow, another tenant's
 * disk, etc. A multi-extent VMDK descriptor does the same through its extent
 * list. Every image that comes from a user must go through
 * assertSafeDiskImage() before libvirt or qemu-img touches it.
 */

export type DiskImageUse =
  /** Attached as-is to a VM: only plain qcow2/raw. */
  | "direct"
  /** Read once by `qemu-img convert` into a fresh qcow2 (import/restore). */
  | "convert";

const DIRECT_FORMATS = new Set(["qcow2", "raw"]);
const CONVERT_FORMATS = new Set(["qcow2", "raw", "vmdk", "vdi", "vhdx", "vpc", "qed"]);

export interface QemuImgInfoJson {
  format?: string;
  "backing-filename"?: string;
  "full-backing-filename"?: string;
  "backing-filename-format"?: string;
  "format-specific"?: {
    type?: string;
    data?: {
      "data-file"?: string;
      extents?: Array<{ filename?: string }>;
      [key: string]: unknown;
    };
  };
  [key: string]: unknown;
}

/** Host locations that are never VM disks (a raw "image" there is a host file). */
const SYSTEM_PATH_ROOTS = [
  "/etc", "/root", "/proc", "/sys", "/dev", "/boot", "/run", "/usr", "/bin", "/sbin",
  "/lib", "/lib32", "/lib64", "/libx32",
  "/var/lib/auxinux-vdm", "/opt/auxinux-virtua", "/opt/auxinux-vdm", "/opt/auxinuxvirtual", "/var/log",
  "/var/spool", "/var/lib/libvirt/qemu", "/var/lib/lxc",
  // Virtua's own secrets — not the whole data directory: it holds storage pools too.
  ...["/var/lib/auxinux", "/var/lib/auxinuxvirtual", process.env.AUXINUX_DATA_DIR ?? "/var/lib/auxinuxvirtual"]
    .flatMap((dir) => ["db", "ssl", "rdp", "firewall", "initial-admin-password"].map((name) => `${dir}/${name}`)),
];

/** True for a path inside a system directory (pure, for tests). */
export function isSystemPath(p: string): boolean {
  const n = path.posix.normalize(p);
  return SYSTEM_PATH_ROOTS.some((root) => n === root || n.startsWith(`${root}/`));
}

/**
 * Pure check of `qemu-img info --output=json` output. Returns the reason the
 * image must be refused, or null when it is safe for `use`.
 * `sourcePath` is the (real) path of the image: VMDK extents must live next to it.
 */
export function diskImageProblem(info: QemuImgInfoJson, sourcePath: string, use: DiskImageUse): string | null {
  const format = typeof info.format === "string" ? info.format : "";
  const allowed = use === "direct" ? DIRECT_FORMATS : CONVERT_FORMATS;
  if (!allowed.has(format)) {
    return `disk image format '${format || "unknown"}' is not accepted here (allowed: ${[...allowed].join(", ")})`;
  }
  if (info["backing-filename"] || info["full-backing-filename"]) {
    return "disk image references a backing file — refused (it could expose a host file to the VM)";
  }
  const specific = info["format-specific"]?.data;
  if (specific && typeof specific["data-file"] === "string" && specific["data-file"]) {
    return "disk image uses an external data file — refused";
  }
  if (format === "vmdk") {
    const dir = path.posix.dirname(sourcePath);
    for (const extent of specific?.extents ?? []) {
      const file = typeof extent.filename === "string" ? extent.filename : "";
      if (!file) continue;
      if (file === sourcePath) continue;
      if (file.startsWith("json:") || !file.startsWith("/") || path.posix.dirname(path.posix.normalize(file)) !== dir) {
        return `VMDK extent '${file}' lies outside the image directory — refused`;
      }
    }
  }
  return null;
}

/**
 * Run `qemu-img info` on an untrusted image and refuse anything with a backing
 * file, an external data file, out-of-directory VMDK extents, or a format not
 * accepted for `use`. Symlinks are resolved first so a link to a host file is
 * judged on its target. Returns the probed format.
 */
export async function assertSafeDiskImage(imagePath: string, use: DiskImageUse): Promise<string> {
  const st = await fs.lstat(imagePath).catch(() => null);
  if (!st) throw new Error(`Disk image not found: ${imagePath}`);
  const real = await fs.realpath(imagePath);
  if (isSystemPath(real)) throw new Error(`Refusing to use a system file as a disk image: ${imagePath}`);
  const realSt = await fs.stat(real);
  if (!realSt.isFile()) {
    throw new Error(`Disk image is not a regular file: ${imagePath}`);
  }
  let info: QemuImgInfoJson;
  try {
    // -U: the image may be in use (attach of a shared disk); a hard timeout
    // keeps a hostile image from pinning the runner.
    const { stdout } = await execFileAsync("qemu-img", ["info", "-U", "--output=json", real], { timeout: 60_000, maxBuffer: 8 * 1024 * 1024 });
    info = JSON.parse(stdout) as QemuImgInfoJson;
  } catch (err) {
    throw new Error(`Unable to inspect disk image ${imagePath}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const problem = diskImageProblem(info, real, use);
  if (problem) throw new Error(`${imagePath}: ${problem}`);
  return String(info.format);
}

/**
 * An ISO, floppy, kernel… handed to a VM: a regular file outside the system
 * directories. The runner makes it readable by QEMU (chown/chmod), so
 * "/etc/shadow" here meant changing the owner of the host's password file.
 */
export async function assertUsableMediaFile(file: string, what: string): Promise<void> {
  const real = await fs.realpath(file).catch(() => null);
  if (!real) throw new Error(`${what} not found: ${file}`);
  if (isSystemPath(real)) throw new Error(`Refusing to use a system file as ${what}: ${file}`);
  if (!(await fs.stat(real)).isFile()) throw new Error(`${what} is not a regular file: ${file}`);
}

/**
 * B2 — never let `qemu-img create`/`convert` overwrite an existing file. The
 * name is reserved atomically (O_EXCL) so two concurrent creates cannot both
 * pass the check; qemu-img then writes into our own empty placeholder.
 */
export async function reserveNewDiskPath(diskPath: string): Promise<void> {
  try {
    const handle = await fs.open(diskPath, "wx", 0o600);
    await handle.close();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      throw Object.assign(new Error(`Disk file already exists, refusing to overwrite it: ${diskPath}`), { code: "DISK_EXISTS" });
    }
    throw err;
  }
}

/**
 * An image found inside an extracted archive must really live there: a tar
 * member can be a symlink to a host file or another VM's disk.
 */
export async function assertSafeExtractedImage(imagePath: string, extractDir: string): Promise<string> {
  const st = await fs.lstat(imagePath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Archive member ${path.basename(imagePath)} is not a regular file — refused`);
  }
  const realDir = await fs.realpath(extractDir);
  const real = await fs.realpath(imagePath);
  if (!real.startsWith(`${realDir}/`)) {
    throw new Error(`Archive member ${path.basename(imagePath)} resolves outside the extraction directory — refused`);
  }
  return assertSafeDiskImage(real, "convert");
}
