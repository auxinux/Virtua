import { execFile, spawn } from "child_process";
import { promisify } from "util";
import * as fs from "fs/promises";
import * as path from "path";
import { rclonePkillPattern, removeVirtuaEntries, upsertVirtuaEntry } from "./storageFstab.js";
import { probePoolAlive } from "./storageLiveness";
import { assertOutsideLxcRootfs, isProtectedHostDir } from "./lxcRootfsGuard";
import { writeFileAtomic } from "./atomicFile";
import { assertDeviceFree, blockTree, existingContent, flatten, guestBlockDevices, type BlockNode } from "./diskGuard";
import { withKeyedLock } from "./guestOps";
import { readFileTail } from "./procFs";
import { ReadCache } from "./readCache";

const execFileAsync = promisify(execFile);

let libvirtQemuGroup: Promise<number | null> | null = null;

async function getLibvirtQemuGroup(): Promise<number | null> {
  if (!libvirtQemuGroup) {
    libvirtQemuGroup = (async () => {
      for (const group of ["libvirt-qemu", "qemu"]) {
        try {
          const { stdout } = await execFileAsync("getent", ["group", group]);
          const gid = parseInt(stdout.trim().split(":")[2] ?? "", 10);
          if (Number.isInteger(gid)) return gid;
        } catch {
          /* try next common libvirt group */
        }
      }
      return null;
    })();
  }
  return libvirtQemuGroup;
}

/** execFile bounded by a wall-clock timeout. A FUSE mount whose connection is
 * stuck (daemon gone, kernel connection not aborted yet) can hang otherwise
 * innocuous commands — `umount`, `fusermount`, `df`, `findmnt`, even reading
 * /proc/self/mountinfo — indefinitely, which would pin the privileged runner
 * until the API's 120s call timeout. */
function execWithTimeout(cmd: string, args: string[], timeoutMs: number): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const child = execFile(cmd, args, (error, stdout, stderr) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve({ stdout: String(stdout), stderr: String(stderr) });
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      reject(new Error(`${cmd} timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    // Nobody is there to answer a question (mdadm asks several): end of input
    // instead of waiting forever.
    child.stdin?.on("error", () => {});
    child.stdin?.end();
  });
}

const DISK_TOOL_TIMEOUT_MS = 30 * 60_000;

/** One destructive disk operation at a time: what was checked is still true when it runs. */
function withDiskLock<T>(fn: () => Promise<T>): Promise<T> {
  return withKeyedLock("disks", fn);
}

const FSTAB = process.env.VIRTUA_FSTAB ?? "/etc/fstab";
const CREDENTIALS_DIR = process.env.VIRTUA_CREDENTIALS_DIR ?? "/etc/auxinuxvirtual/credentials";

/** True when a syscall failed because the FUSE transport is gone. */
function isNotConnectedError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOTCONN" || code === "ESTALE" || code === "EIO" || code === "EHOSTDOWN";
}

/** Release any stale FUSE mountpoint before touching the path. Every
 * filesystem operation — even `mkdir` — on a dead FUSE mountpoint fails with
 * ENOTCONN ("socket is not connected"), and hangs forever when the kernel
 * FUSE connection has not been aborted yet. A lazy unmount (-uz) releases the
 * mountpoint and aborts the connection in both cases, which is what makes a
 * reconciliation remount possible after the rclone daemon died. */
async function clearStaleFuseMount(poolPath: string): Promise<void> {
  for (const cmd of ["fusermount3", "fusermount"]) {
    await execWithTimeout(cmd, ["-uz", poolPath], 10_000).catch(() => {});
  }
}

/** Kill any rclone daemon still running for this pool's config. A previous
 * daemon that half-died (endpoint down, stuck reconnecting) can hold the FUSE
 * connection open and make the new `rclone mount` hang; SIGTERM it before
 * remounting so the fresh daemon owns the mountpoint cleanly. */
async function killStaleRcloneDaemon(configPath: string): Promise<void> {
  // B12: anchored on this pool's own config file — `rclone.*virtua-data` also
  // killed the daemon of pool "data2".
  await execWithTimeout("pkill", ["-f", rclonePkillPattern(configPath)], 5_000).catch(() => {});
  // Give the daemon a moment to tear down its FUSE connection.
  await new Promise((resolve) => setTimeout(resolve, 500));
}

/** Probes still stuck in the kernel, per path: a second one would only add to them. */
const stuckProbes = new Set<string>();

/**
 * Look at a path from another process. On a wedged FUSE or NFS mount the
 * syscall never returns; made from here it kept one of the four I/O threads of
 * the runner each time, and after a few polls every file operation of every
 * action was blocked.
 */
function probePath(target: string, readEntries: boolean, timeoutMs: number): Promise<void> {
  if (stuckProbes.has(target)) return Promise.reject(Object.assign(new Error(`${target} does not respond`), { code: "ETIMEDOUT" }));
  return new Promise((resolve, reject) => {
    const [cmd, args] = readEntries ? ["find", [target, "-mindepth", "1", "-maxdepth", "1", "-print", "-quit"]] : ["stat", ["-c", "%F", target]];
    const child = spawn(cmd as string, args as string[], { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => { if (stderr.length < 4096) stderr += chunk.toString("utf8"); });
    const timer = setTimeout(() => {
      stuckProbes.add(target);
      child.kill("SIGKILL");
      child.unref();
      reject(Object.assign(new Error(`${target} does not respond (${timeoutMs} ms)`), { code: "ETIMEDOUT" }));
    }, timeoutMs);
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code) => { // not "exit": stderr has to be complete
      clearTimeout(timer);
      stuckProbes.delete(target);
      if (code === 0) { resolve(); return; }
      const reason = stderr.trim() || `${String(cmd)} exited with code ${code}`;
      reject(Object.assign(new Error(reason), {
        code: /not connected/i.test(reason) ? "ENOTCONN" : /stale file handle/i.test(reason) ? "ESTALE" : /input\/output error/i.test(reason) ? "EIO" : /no such file/i.test(reason) ? "ENOENT" : undefined,
      }));
    });
  });
}

/** Launch a daemon detached from the runner and DON'T wait for it. `rclone
 * mount --daemon` does not return until the initial FUSE handshake (which does
 * a network listing) completes; waiting on it and then killing the parent on a
 * timeout leaves a half-mounted daemon (df shows the mount, but the runner
 * already reported failure, so the pool is never registered). Detach + unref
 * so the daemon outlives the runner call, then poll the mountpoint instead. */
function spawnDetached(command: string, args: string[]): void {
  const child = spawn(command, args, { detached: true, stdio: "ignore" });
  // Without a listener a missing binary would bring the whole runner down.
  child.on("error", (error) => console.error(`[storage] ${command}: ${error.message}`));
  child.unref();
}

/** True once the path is a real, readable mountpoint (findmnt + readdir). */
async function isMountpointReadable(mountPath: string): Promise<boolean> {
  try {
    await execWithTimeout("findmnt", ["-n", "-o", "TARGET", mountPath], 5_000);
  } catch {
    return false;
  }
  try {
    await probePath(mountPath, true, 5_000);
    return true;
  } catch {
    return false;
  }
}

/** Serialize mount/umount operations per mountpoint. The 60s reconciliation
 * and a manual mount/unmount can overlap on the same path; without a lock the
 * second caller lazily unmounts what the first just mounted (or vice versa),
 * which manifests as endless mount-fail loops in the logs. */
function withPoolOpLock<T>(poolPath: string, fn: () => Promise<T>): Promise<T> {
  return withKeyedLock(`pool:${path.resolve(poolPath)}`, fn);
}

async function ensureLibvirtPoolAccess(poolPath: string): Promise<void> {
  // A pool never sits inside a container filesystem: its directory is about to
  // become root:libvirt-qemu 2775. First make sure the path answers at all: on
  // a dead mount every call below would block for good.
  await probePath(poolPath, false, 10_000).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
  await assertOutsideLxcRootfs(poolPath, "storage pool permissions");
  await fs.mkdir(poolPath, { recursive: true });
  const dataDir = process.env.AUXINUX_DATA_DIR ?? "/var/lib/auxinuxvirtual";
  if (poolPath === dataDir || poolPath.startsWith(`${dataDir}${path.sep}`)) {
    await fs.chmod(dataDir, 0o711).catch(() => {});
    await fs.chmod(path.join(dataDir, "pools"), 0o755).catch(() => {});
  }
  if (isProtectedHostDir(poolPath)) return;
  const gid = await getLibvirtQemuGroup();
  if (gid !== null) {
    await fs.chown(poolPath, 0, gid).catch(() => {});
    await fs.chmod(poolPath, 0o2775).catch(() => {});
  } else {
    await fs.chmod(poolPath, 0o755).catch(() => {});
  }
}

// `rclone mount --allow-other` (and any FUSE mount with allow_other) requires
// `user_allow_other` in /etc/fuse.conf. Without it the daemon dies right after
// mounting. The runner runs as root, so it can guarantee this on the fly.
async function ensureFuseAllowOther(): Promise<void> {
  const fuseConf = "/etc/fuse.conf";
  try {
    const existing = await fs.readFile(fuseConf, "utf8").catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return ""; throw error; });
    if (existing.split("\n").some((l) => l.trim() === "user_allow_other")) return;
    await writeFileAtomic(fuseConf, `${existing}${existing && !existing.endsWith("\n") ? "\n" : ""}user_allow_other\n`, { mode: 0o644 });
  } catch {
    // Non-fatal: if we can't write fuse.conf, rclone will surface the error.
  }
}

const ALLOWED_FSTAB_MOUNT_TYPES = new Set([
  "ext4", "xfs", "btrfs", "ext3", "ext2", "f2fs",
  "nfs", "nfs4", "cifs", "smbfs", "glusterfs",
  "bind", "auto",
]);

const ALLOWED_FS_FORMATS = new Set(["ext4", "xfs", "btrfs"]);

function assertNoFstabMetachars(value: string, field: string): string {
  if (/[\t\n\r\0]/.test(value)) {
    throw new Error(`Invalid ${field}: control characters (tab/newline/null) are not allowed`);
  }
  // Prevent line-based injection via multi-space tricks is less critical, but keep backslashes out (mount escapes).
  if (/\\/.test(value)) {
    throw new Error(`Invalid ${field}: backslashes are not allowed`);
  }
  return value;
}

function validateDevicePath(value: unknown, field: string): string {
  if (typeof value !== "string") throw new Error(`Invalid ${field}: must be a string`);
  const trimmed = value.trim();
  // Must be an absolute path under /dev/ with a safe name — no whitespace, no shell metas, no traversal
  if (!/^\/dev\/[a-zA-Z0-9._\/-]{1,128}$/.test(trimmed)) {
    throw new Error(`Invalid ${field}: must be an absolute path under /dev/ with safe characters only`);
  }
  if (trimmed.includes("..")) {
    throw new Error(`Invalid ${field}: path traversal is not allowed`);
  }
  return trimmed;
}

export function validateMountPath(value: unknown, field: string): string {
  if (typeof value !== "string") throw new Error(`Invalid ${field}: must be a string`);
  const trimmed = value.trim();
  if (!trimmed.startsWith("/")) {
    throw new Error(`Invalid ${field}: must be an absolute path`);
  }
  if (trimmed.length > 512) {
    throw new Error(`Invalid ${field}: path too long`);
  }
  assertNoFstabMetachars(trimmed, field);
  const normalized = trimmed.length > 1 ? trimmed.replace(/\/+$/, "") : trimmed;
  // Reject obviously dangerous mount targets
  const forbidden = ["/", "/boot", "/etc", "/proc", "/sys", "/dev", "/bin", "/sbin", "/usr", "/lib", "/lib64", "/root"];
  if (forbidden.includes(normalized)) {
    throw new Error(`Invalid ${field}: cannot mount over system directory ${normalized}`);
  }
  // …and anything *inside* the kernel-managed trees. A pool path of /dev/sda1
  // is a block device node, not a mountpoint: the previous check only matched
  // "/dev" exactly, so the path slipped through and failed much later with a
  // bare `EEXIST: mkdir /dev/sda1`, which says nothing useful.
  const forbiddenTrees = ["/dev", "/proc", "/sys", "/run"];
  const tree = forbiddenTrees.find((root) => normalized.startsWith(`${root}/`));
  if (tree) {
    const hint = tree === "/dev"
      ? ` — "${normalized}" is a block device, not a directory. Give a mountpoint (e.g. /mnt/${path.basename(normalized)}) and pass the device as the pool's source so Virtua mounts it there.`
      : "";
    throw new Error(`Invalid ${field}: ${tree} is managed by the kernel and cannot hold a storage pool${hint}`);
  }
  const systemTree = ["/etc", "/boot", "/bin", "/sbin", "/lib", "/lib64", "/usr/bin", "/usr/sbin", "/usr/lib"].find((root) => normalized.startsWith(`${root}/`));
  if (systemTree || normalized.split("/").some((part) => part === ".." || part === ".")) {
    throw new Error(`Invalid ${field}: a storage pool cannot live in ${systemTree ?? "a relative path"}`);
  }
  return normalized;
}

function validateMountSource(value: unknown, field: string): string {
  if (typeof value !== "string") throw new Error(`Invalid ${field}: must be a string`);
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 512) {
    throw new Error(`Invalid ${field}: empty or too long`);
  }
  assertNoFstabMetachars(trimmed, field);
  return trimmed;
}

function validateMountType(value: string): string {
  if (!ALLOWED_FSTAB_MOUNT_TYPES.has(value)) {
    throw new Error(`Invalid mount type: ${value}`);
  }
  return value;
}

function sanitizeMountOptions(value: string): string {
  assertNoFstabMetachars(value, "mountOptions");
  // Options may include quotes via credentials paths; disallow anyway to be safe.
  if (/["']/.test(value)) {
    throw new Error("Invalid mountOptions: quotes are not allowed");
  }
  // In fstab a space ends the field: `nofail`, added last, would be lost and a
  // missing disk would stop the boot.
  value = value.split(",").map((entry) => entry.trim()).filter(Boolean).join(",");
  if (/\s/.test(value)) {
    throw new Error("Invalid mountOptions: spaces are not allowed");
  }
  if (value.length > 1024) {
    throw new Error("Invalid mountOptions: too long");
  }
  return value;
}

function validateSmbVersion(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new Error("Invalid smbVersion");
  // CIFS accepts 1.0, 2.0, 2.1, 3.0, 3.02, 3.11, or "default" / "3"
  if (!/^(?:default|1\.0|2\.0|2\.1|3|3\.0|3\.02|3\.11|3\.1\.1)$/.test(value)) {
    throw new Error("Invalid smbVersion: must be one of default, 1.0, 2.0, 2.1, 3, 3.0, 3.02, 3.11, 3.1.1");
  }
  return value;
}

function validateNfsVersion(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new Error("Invalid nfsVersion");
  if (!/^(?:3|4|4\.0|4\.1|4\.2)$/.test(value)) {
    throw new Error("Invalid nfsVersion: must be one of 3, 4, 4.0, 4.1, 4.2");
  }
  return value;
}

/** Polled reads: one run for every browser asking within the second. */
const reads = new ReadCache();
const READ_TTL_MS = 2000;

export async function handleStorage(action: string, params: unknown): Promise<unknown> {
  const p = (params ?? {}) as Record<string, unknown>;
  switch (action) {
    case "storage_disks_list": return reads.get("disks", READ_TTL_MS, listDisks);
    case "storage_mounts_list": return reads.get("mounts", READ_TTL_MS, listMounts);
    case "storage_raid_list": return reads.get("raid", READ_TTL_MS, listRaid);
    case "storage_raid_detail": return getRaidDetail(validateDevicePath(p.device, "device"));
    case "storage_pool_df": { const target = validateReadPath(p.path); return reads.get(`df:${target}`, READ_TTL_MS, () => getPoolDf(target)); }
    case "storage_pool_alive": { const target = validateReadPath(p.path); return reads.get(`alive:${target}`, READ_TTL_MS, () => isPoolAlive(target)); }
  }
  reads.invalidate();
  try {
    switch (action) {
      case "storage_disk_format": return await withDiskLock(() => formatDisk(p.device, p.fstype as string, p.label as string | undefined, p.force === true));
      case "storage_disk_wipe": return await withDiskLock(() => wipeDisk(p.device));
      case "storage_disk_partition": return await withDiskLock(() => partitionDisk(p));
      case "storage_raid_create": return await withDiskLock(() => createRaid(p));
      case "storage_raid_stop": return await withDiskLock(() => stopRaid(p.device));
      case "storage_raid_add": return await withDiskLock(() => addRaidMember(p.device, p.member));
      case "storage_raid_remove": return await withDiskLock(() => removeRaidMember(p.device, p.member));
      case "storage_pool_mount": return await mountPool(p);
      case "storage_pool_umount": return await umountPool(p);
      default: throw new Error(`Unknown storage action: ${action}`);
    }
  } finally {
    reads.invalidate();
  }
}

function validateReadPath(value: unknown): string {
  if (typeof value !== "string" || !value.startsWith("/") || value.includes("\0")) throw new Error("Invalid path: must be an absolute path");
  return value;
}

async function listMounts() {
  try {
    // A list (-l), not a tree: the tree only has "/" at its top and everything
    // else below it, so no other filesystem was ever shown.
    const { stdout } = await execWithTimeout("findmnt", ["-J", "-b", "-l", "--real", "-o", "TARGET,SOURCE,FSTYPE,SIZE,USED,AVAIL"], 10_000);
    const data = JSON.parse(stdout) as { filesystems?: Array<{ target: string; source?: string; fstype?: string; size?: string | number; used?: string | number; avail?: string | number }> };
    const bytes = (value: string | number | null | undefined) => parseInt(String(value ?? "0"), 10) || 0;
    const byTarget = new Map((data.filesystems ?? [])
      .filter((fs) => fs.target && !/^\/(snap|run|proc|sys|dev)(\/|$)/.test(fs.target) && !/^(overlay|squashfs|tmpfs|nsfs)$/.test(fs.fstype ?? ""))
      .map((fs) => [fs.target, fs])); // the last mount hides the previous ones
    return [...byTarget.values()]
      .map((fs) => ({
        mountpoint: fs.target,
        source: fs.source ?? "unknown",
        fstype: fs.fstype ?? "unknown",
        totalBytes: bytes(fs.size),
        usedBytes: bytes(fs.used),
        freeBytes: bytes(fs.avail),
        isRoot: fs.target === "/",
      }))
      .sort((a, b) => {
        if (a.isRoot) return -1;
        if (b.isRoot) return 1;
        return a.mountpoint.localeCompare(b.mountpoint);
      });
  } catch {
    return [];
  }
}

async function listDisks() {
  const tree = await blockTree();
  // lsblk knows nothing of ZFS: the label of a member is the name of its pool.
  const labels = new Set(flatten(tree).filter((node) => node.fstype === "zfs_member" && node.label).map((node) => node.label!));
  const imported = new Set<string>();
  for (const label of labels) if (await fs.access(path.join("/proc/spl/kstat/zfs", path.basename(label))).then(() => true, () => false)) imported.add(label);
  return describeDisks(tree, imported);
}

export function describeDisks(tree: BlockNode[], importedZfsPools: Set<string> = new Set()) {
  return tree.filter((d) => d.type === "disk").map((disk) => {
    const below = flatten(disk.children ?? []);
    const partitions = below.filter((node) => node.type === "part").map((p) => ({
      name: p.name,
      path: `/dev/${p.name}`,
      size: Number(p.size ?? 0) || 0,
      fstype: p.fstype ?? "unknown",
      mountpoint: p.mountpoint ?? undefined,
      label: p.label ?? undefined,
      uuid: p.uuid ?? undefined,
    }));
    // The array is a child of the disk or of one of its partitions.
    const inRaid = below.find((node) => /^raid\d+$|^linear$/.test(node.type))?.path;
    return {
      name: disk.name,
      path: `/dev/${disk.name}`,
      size: Number(disk.size ?? 0) || 0,
      type: detectDiskType(disk),
      model: disk.model ?? "",
      vendor: disk.vendor ?? "",
      serial: disk.serial ?? undefined,
      rotational: isRotational(disk),
      partitions,
      // Used by itself, by a partition, or by what is built on one (LVM, LUKS…).
      inUse: [disk, ...below].some((node) => (
        node.mountpoint || (node !== disk && node.type !== "part") || (node.fstype === "zfs_member" && importedZfsPools.has(node.label ?? ""))
      )),
      inRaid,
    };
  });
}

function isRotational(disk: BlockNode): boolean {
  return disk.rota !== false && disk.rota !== "0";
}

function detectDiskType(disk: BlockNode): string {
  if (disk.name.toLowerCase().startsWith("nvme")) return "nvme";
  return isRotational(disk) ? "hdd" : "ssd";
}

function validateFsLabel(label: string | undefined): string | undefined {
  if (!label) return undefined;
  if (!/^[a-zA-Z0-9._-]{1,16}$/.test(label)) {
    throw new Error("Invalid label: 1-16 alphanumeric/dot/underscore/hyphen characters");
  }
  return label;
}

async function formatDisk(rawDevice: unknown, fstype: string, rawLabel?: string, force = false) {
  const device = validateDevicePath(rawDevice, "device");
  if (!ALLOWED_FS_FORMATS.has(fstype)) throw new Error(`Unsupported filesystem: ${fstype}`);
  const label = validateFsLabel(rawLabel);
  if (label && fstype === "xfs" && label.length > 12) throw new Error("Invalid label: XFS labels have at most 12 characters");
  const node = await assertDeviceFree(device);
  const content = existingContent(node);
  // mkfs.ext4 only asks on a terminal: without one it overwrites silently.
  if (content && !force) throw new Error(`Refusing to format ${device}: it already contains data (${content}). Force the operation to erase it.`);

  const args = [...(force ? [fstype === "ext4" ? "-F" : "-f"] : []), ...(label ? ["-L", label] : []), device];
  await execWithTimeout(`mkfs.${fstype}`, args, DISK_TOOL_TIMEOUT_MS);
  return { ok: true };
}

export interface PartitionPlanEntry {
  /** Size in MiB. Omitted on the last entry means "use the remaining space". */
  sizeMb?: number;
  label?: string;
}

/**
 * Turn a partition plan into parted's start/end pairs, in MiB.
 *
 * The first partition starts at 1 MiB so it stays aligned with the erase block
 * of SSDs and the stripe of RAID arrays; a partition starting at sector 34
 * (parted's minimum for GPT) is misaligned and measurably slower.
 */
export function buildPartitionRanges(plan: PartitionPlanEntry[], diskSizeMb: number): Array<{ start: string; end: string; label?: string }> {
  if (plan.length === 0) throw new Error("At least one partition is required");
  if (plan.length > 128) throw new Error("Too many partitions (max 128)");
  const openEnded = plan.filter((entry) => entry.sizeMb === undefined);
  if (openEnded.length > 1) throw new Error("Only one partition can take the remaining space");
  if (openEnded.length === 1 && plan[plan.length - 1].sizeMb !== undefined) {
    throw new Error("Only the last partition can take the remaining space");
  }

  const ALIGNMENT_MB = 1;
  let cursor = ALIGNMENT_MB;
  const ranges: Array<{ start: string; end: string; label?: string }> = [];
  for (const [index, entry] of plan.entries()) {
    const isLast = index === plan.length - 1;
    if (entry.sizeMb === undefined) {
      if (!isLast) throw new Error("Only the last partition can take the remaining space");
      ranges.push({ start: `${cursor}MiB`, end: "100%", label: entry.label });
      return ranges;
    }
    if (!Number.isFinite(entry.sizeMb) || entry.sizeMb <= 0) {
      throw new Error("Partition size must be a positive number of MiB");
    }
    const end = cursor + Math.floor(entry.sizeMb);
    // Leave the last MiB free so the GPT backup header always fits.
    if (end > diskSizeMb - ALIGNMENT_MB) {
      throw new Error(`Partition plan exceeds the device capacity (${Math.floor(diskSizeMb)} MiB available)`);
    }
    ranges.push({ start: `${cursor}MiB`, end: `${end}MiB`, label: entry.label });
    cursor = end;
  }
  return ranges;
}

async function deviceSizeBytes(device: string): Promise<number> {
  const { stdout } = await execWithTimeout("lsblk", ["-bdn", "-o", "SIZE", device], 30_000);
  const bytes = parseInt(stdout.trim(), 10);
  if (!Number.isFinite(bytes) || bytes <= 0) throw new Error(`Cannot read the size of ${device}`);
  return bytes;
}

/**
 * Write a fresh partition table on a whole disk.
 *
 * Destructive by definition: it replaces the existing table, so every partition
 * on the device is lost. Guarded the same way as format/wipe — the device and
 * all of its children must be unmounted, and it must be a whole disk, never a
 * partition (repartitioning /dev/sda1 makes no sense and would corrupt sda).
 */
async function partitionDisk(p: Record<string, unknown>) {
  const device = validateDevicePath(p.device, "device");
  const table = (p.table as string | undefined) ?? "gpt";
  if (table !== "gpt" && table !== "msdos") throw new Error(`Unsupported partition table: ${table}`);

  const node = await assertDeviceFree(device);
  if (node.type !== "disk") throw new Error(`Refusing to partition ${device}: it is a ${node.type}, not a whole disk`);

  const plan = (p.partitions as PartitionPlanEntry[] | undefined) ?? [{}];
  const sizeMb = (await deviceSizeBytes(device)) / (1024 * 1024);
  const ranges = buildPartitionRanges(plan, sizeMb);
  // Everything that can be refused is, before the existing table is erased.
  const labels = ranges.map((range, index) => validateFsLabel(range.label) ?? `virtua${index + 1}`);
  if (table === "msdos" && ranges.length > 4) throw new Error("An MS-DOS partition table holds at most 4 partitions: use GPT");
  if (table === "msdos" && sizeMb > 2 * 1024 * 1024) throw new Error("An MS-DOS partition table cannot address more than 2 TiB: use GPT");

  await execWithTimeout("parted", ["--script", device, "mklabel", table], 60_000);
  for (const [index, range] of ranges.entries()) {
    await execWithTimeout("parted", ["--script", "--align", "optimal", device, "mkpart", table === "gpt" ? labels[index] : "primary", range.start, range.end], 60_000);
  }
  await rereadPartitions(device);
  return { ok: true, partitions: ranges.length };
}

/** Make the kernel pick up the new table before anyone tries to format it. */
async function rereadPartitions(device: string) {
  await execWithTimeout("partprobe", [device], 30_000).catch(() => {});
  await execWithTimeout("udevadm", ["settle", "--timeout=20"], 30_000).catch(() => {});
}

async function wipeDisk(rawDevice: unknown) {
  const device = validateDevicePath(rawDevice, "device");
  const node = await assertDeviceFree(device);
  // The partitions first: their old signatures (RAID, LVM…) would come back to
  // life when a new table happens to use the same limits.
  const partitions = flatten(node.children ?? []).map((part) => part.path);
  if (partitions.length > 0) await execWithTimeout("wipefs", ["-a", ...partitions], 60_000);
  await execWithTimeout("wipefs", ["-a", device], 60_000);
  await execWithTimeout("dd", ["if=/dev/zero", `of=${device}`, "bs=1M", "count=10", "conv=fsync"], 5 * 60_000).catch(() => {});
  if (node.type === "disk") await rereadPartitions(device);
  return { ok: true };
}

async function listRaid() {
  try {
    const { stdout } = await execWithTimeout("mdadm", ["--detail", "--scan"], 30_000);
    const arrays = stdout.trim().split("\n").filter((l) => l.startsWith("ARRAY"));
    const result = [];
    for (const arr of arrays) {
      const dev = arr.match(/ARRAY\s+(\S+)/)?.[1];
      if (!dev) continue;
      try {
        result.push(await getRaidDetail(dev));
      } catch {}
    }
    return result;
  } catch {
    return [];
  }
}

async function getRaidDetail(device: string) {
  const [{ stdout }, tree] = await Promise.all([
    execWithTimeout("mdadm", ["--detail", device], 30_000),
    blockTree(device).catch(() => [] as BlockNode[]),
  ]);
  // Whatever is mounted from the array, through LVM or LUKS too.
  const mountpoints = [...new Set(flatten(tree).map((node) => node.mountpoint).filter((m): m is string => !!m))];
  return { ...parseRaidDetail(device, stdout), mountpoints, inUse: mountpoints.length > 0 };
}

export function parseRaidDetail(device: string, stdout: string) {
  const getField = (field: string) => {
    const m = stdout.match(new RegExp(`^\\s+${field}\\s*:\\s*(.+)$`, "im"));
    return m ? m[1].trim() : null;
  };

  const level = parseInt((getField("Raid Level") ?? "1").replace("raid", "")) as 0 | 1 | 5 | 10;
  const state = getField("State")?.toLowerCase() ?? "unknown";
  const size = parseInt((getField("Array Size") ?? "0").split(" ")[0]) * 1024;

  // "   0   8   1   0   active sync   /dev/sda1", "   1   8   17   -   faulty   /dev/sdb1"
  const members: Array<{ device: string; role: string; errors: number }> = [];
  for (const line of stdout.split("\n")) {
    const m = line.match(/^\s+(?:\d+|-)\s+\d+\s+\d+\s+(?:\d+|-)\s+(\w.*?)\s+(\/dev\/\S+)\s*$/);
    if (!m) continue;
    const role = /faulty/.test(m[1]) ? "failed" : /^active/.test(m[1]) ? "active" : "spare";
    members.push({ device: m[2], role, errors: 0 });
  }

  const progress = stdout.match(/(?:Rebuild|Resync|Reshape) Status : (\d+)%/);
  const rebuildPercent = progress ? parseInt(progress[1]) : undefined;

  let raidState: "active" | "degraded" | "rebuilding" | "inactive" | "failed" = "active";
  // "clean, degraded, recovering": being repaired says more than degraded.
  if (/recovering|resyncing|reshaping/.test(state)) raidState = "rebuilding";
  else if (state.includes("degraded")) raidState = "degraded";
  else if (state.includes("inactive")) raidState = "inactive";
  else if (state.includes("failed") || state.includes("broken")) raidState = "failed";

  return {
    device,
    level,
    state: raidState,
    size,
    members,
    mountpoints: [] as string[],
    inUse: false,
    rebuildPercent,
    name: device.replace("/dev/", ""),
  };
}

const RAID_LEVELS = new Set([0, 1, 4, 5, 6, 10]);

async function createRaid(p: Record<string, unknown>) {
  const level = Number(p.level);
  if (typeof p.level === "object" || !RAID_LEVELS.has(level)) throw new Error("Invalid RAID level");
  const list = (value: unknown) => (Array.isArray(value) ? value : []).map((device) => validateDevicePath(device, "RAID member"));
  const devices = list(p.devices ?? p.members);
  const spares = list(p.spareDevices);
  const chunkKb = Number(p.chunkSizeKb ?? 512);
  if (!Number.isInteger(chunkKb) || chunkKb < 4 || chunkKb > 65_536 || (chunkKb & (chunkKb - 1)) !== 0) throw new Error("Invalid chunkSizeKb: must be a power of two, 4–65536");
  const allDevices = [...devices, ...spares];
  if (devices.length < 2) throw new Error("A RAID array needs at least two devices");
  if (new Set(await Promise.all(allDevices.map((device) => fs.realpath(device).catch(() => device)))).size !== allDevices.length) {
    throw new Error("The same device is given twice");
  }
  for (const device of allDevices) {
    const content = existingContent(await assertDeviceFree(device));
    if (content) throw new Error(`${device} already contains data (${content}). Wipe it first if it can be erased.`);
  }

  const mdstat = await fs.readFile("/proc/mdstat", "utf8").catch(() => "");
  const { stdout: scan } = await execWithTimeout("mdadm", ["--detail", "--scan"], 30_000).catch(() => ({ stdout: "" }));
  const existingNums = [...`${mdstat}\n${scan}`.matchAll(/(?:^|\/dev\/)md(\d+)\b/gm)].map((m) => parseInt(m[1]));
  let nextNum = 0;
  while (existingNums.includes(nextNum)) nextNum += 1;
  const device = `/dev/md${nextNum}`;

  const args = [
    "--create", device,
    // Nobody can answer its questions, and every disk was checked above.
    "--run",
    `--level=${level}`,
    `--raid-devices=${devices.length}`,
    "--force",
  ];
  // Without the bitmap a power cut means a full resync. Recent versions ask.
  if (level !== 0) args.push("--bitmap=internal");
  if (level !== 1) args.push(`--chunk=${chunkKb}`);
  if (spares.length > 0) args.push(`--spare-devices=${spares.length}`);
  args.push(...allDevices);

  await execWithTimeout("mdadm", args, 5 * 60_000);

  try {
    const { stdout: detail } = await execWithTimeout("mdadm", ["--detail", "--scan", device], 30_000);
    const mdadmConf = "/etc/mdadm/mdadm.conf";
    const existing = await fs.readFile(mdadmConf, "utf8").catch(() => "");
    if (detail.trim() && !existing.includes(detail.trim())) {
      await fs.appendFile(mdadmConf, `${existing && !existing.endsWith("\n") ? "\n" : ""}${detail.trim()}\n`);
    }
  } catch {}

  return { ok: true, device };
}

async function stopRaid(rawDevice: unknown) {
  const device = validateDevicePath(rawDevice, "device");
  await assertDeviceFree(device);
  await execWithTimeout("mdadm", ["--stop", device], 60_000);
  return { ok: true };
}

async function addRaidMember(rawDevice: unknown, rawMember: unknown) {
  const device = validateDevicePath(rawDevice, "device");
  const member = validateDevicePath(rawMember, "member");
  await getRaidDetail(device); // is an array
  const node = await assertDeviceFree(member);
  const content = existingContent(node);
  // A disk coming back to its array still carries the signature of that array.
  if (content && node.fstype !== "linux_raid_member") throw new Error(`${member} already contains data (${content}). Wipe it first if it can be erased.`);
  await execWithTimeout("mdadm", [device, "--add", member], 60_000);
  return { ok: true };
}

async function removeRaidMember(rawDevice: unknown, rawMember: unknown) {
  const device = validateDevicePath(rawDevice, "device");
  const member = validateDevicePath(rawMember, "member");
  const detail = await getRaidDetail(device);
  const role = detail.members.find((m) => m.device === member)?.role;
  if (!role) throw new Error(`${member} is not a member of ${device}`);
  if (role === "active") {
    // Failing one more disk of an array without redundancy destroys it.
    if (detail.level === 0) throw new Error(`${device} is a RAID 0: it does not survive the removal of a disk`);
    if (detail.state !== "active") throw new Error(`${device} is ${detail.state}: removing ${member} now would lose its data. Wait until it is whole again.`);
    await execWithTimeout("mdadm", [device, "--fail", member], 60_000);
    // The kernel lets go of the disk a moment later.
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  await execWithTimeout("mdadm", [device, "--remove", member], 60_000);
  return { ok: true };
}

async function getPoolDf(poolPath: string) {
  // A dead FUSE mount (rclone daemon crashed) makes `df` fail with ENOTCONN
  // ("Transport endpoint is not connected"). Report zeros instead of throwing,
  // so a dead mount surfaces as 0 bytes rather than a 500 on every status poll.
  // Bounded: on a stuck kernel FUSE connection `df` itself can hang forever.
  try {
    const { stdout } = await execWithTimeout("df", ["-B1", "--output=size,used,avail", poolPath], 5_000);
    const lines = stdout.trim().split("\n");
    if (lines.length < 2) return { totalBytes: 0, usedBytes: 0, freeBytes: 0 };
    const parts = lines[1].trim().split(/\s+/);
    return { totalBytes: parseInt(parts[0]) || 0, usedBytes: parseInt(parts[1]) || 0, freeBytes: parseInt(parts[2]) || 0 };
  } catch {
    return { totalBytes: 0, usedBytes: 0, freeBytes: 0 };
  }
}

// Liveness probe for a storage pool mount. Two failure modes must be caught:
//   1. NOT mounted at all — the path is just an empty directory (created by
//      ensureLibvirtPoolAccess). `stat` succeeds here, so it is NOT enough.
//   2. FUSE mount whose daemon died — `findmnt` still lists the kernel entry,
//      but any real access (readdir) fails with ENOTCONN.
// A pool is alive only if it is BOTH a real mountpoint (findmnt) AND readable
// (readdir). This distinguishes "mounted and healthy" from "empty dir" and
// "dead FUSE".
async function isPoolAlive(poolPath: string): Promise<{ alive: boolean }> {
  return probePoolAlive(poolPath, {
    isMountpoint: async (candidate) => {
      // `findmnt` reads kernel mount state, but on a stuck FUSE connection even
      // reading mountinfo can hang — bound it so the probe never pins the runner.
      await execWithTimeout("findmnt", ["-n", "-o", "TARGET", candidate], 5_000);
      return true;
    },
    // Its own process and time limit (probePath). A large bucket can take more
    // than two seconds to list: it was declared dead, then unmounted under its users.
    readDirectory: (candidate) => probePath(candidate, true, 5_000),
    accessTimeoutMs: 6_000,
  });
}

function dedupeOptions(options: string): string {
  const seen = new Set<string>();
  return options.split(",")
    .map((entry) => entry.trim())
    .filter((entry) => {
      if (!entry) return false;
      const key = entry.split("=")[0].toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .join(",");
}

function injectMountOption(options: string, key: string, value: string): string {
  const parts = options.split(",").map((entry) => entry.trim()).filter(Boolean);
  const filtered = parts.filter((entry) => entry.split("=")[0].toLowerCase() !== key.toLowerCase());
  filtered.push(`${key}=${value}`);
  return filtered.join(",");
}

async function mountPool(p: Record<string, unknown>) {
  const mountPath = validateMountPath(p.path, "path");
  // Serialize mount/umount per mountpoint: the VDM reconciliation loop and
  // manual actions can otherwise interleave and unmount each other's work.
  return withPoolOpLock(mountPath, () => mountPoolLocked(p, mountPath));
}

async function mountPoolLocked(p: Record<string, unknown>, mountPath: string) {
  const name = p.name as string | undefined;
  const rawType = (p.type as string | undefined) ?? "directory";
  if (!["directory", "nfs", "nfs4", "cifs", "smbfs", "glusterfs", "s3"].includes(rawType)) {
    throw new Error(`Invalid pool type: ${rawType}`);
  }
  const type = rawType;
  const source = (p.mountSource as string | undefined) ?? (p.mountDevice as string | undefined);
  const device = p.mountDevice as string | undefined;

  // S3 / object storage pool — handled by rclone mount (FUSE). It does not use
  // fstab or the classic mount() path, so branch before fstype validation.
  if (type === "s3") {
    return mountS3Pool({ name, mountPath, p });
  }

  const rawFstype = (p.fstype as string) ?? "ext4";
  if (!ALLOWED_FSTAB_MOUNT_TYPES.has(rawFstype)) {
    throw new Error(`Invalid fstype: ${rawFstype}`);
  }
  const fstype = rawFstype;
  const requestedOptions = p.mountOptions as string | undefined;
  const smbUsername = (p.smbUsername as string | undefined)?.trim();
  const smbPassword = p.smbPassword as string | undefined;
  const smbDomain = (p.smbDomain as string | undefined)?.trim();
  const smbVersion = validateSmbVersion(p.smbVersion);
  const nfsVersion = validateNfsVersion(p.nfsVersion);

  if (smbUsername && !/^[a-zA-Z0-9._@-]{1,128}$/.test(smbUsername)) {
    throw new Error("Invalid smbUsername");
  }
  if (smbDomain && !/^[a-zA-Z0-9._-]{1,64}$/.test(smbDomain)) {
    throw new Error("Invalid smbDomain");
  }

  let options = requestedOptions
    ?? (type === "nfs" || type === "nfs4"
      ? "defaults,_netdev"
      : type === "cifs" || type === "smbfs"
        ? "rw,iocharset=utf8,_netdev,noperm,uid=0,gid=0,file_mode=0664,dir_mode=0775"
        : "defaults");

  if (typeof options !== "string") {
    throw new Error("Invalid mountOptions");
  }
  options = sanitizeMountOptions(options);

  // Inject protocol version if requested
  if ((type === "cifs" || type === "smbfs") && smbVersion) {
    options = injectMountOption(options, "vers", smbVersion);
  } else if ((type === "cifs" || type === "smbfs") && !/(^|,)\s*vers=/i.test(options)) {
    options = injectMountOption(options, "vers", "3.0");
  }
  if ((type === "nfs" || type === "nfs4") && nfsVersion) {
    // NFS uses nfsvers= or vers=
    options = injectMountOption(options, "nfsvers", nfsVersion);
  }

  await ensureLibvirtPoolAccess(mountPath);
  if (type === "directory" && !source) {
    return { ok: true };
  }

  const mountSource = validateMountSource(source ?? device, "mountSource");
  const mountType = validateMountType(type === "directory" ? fstype : type);
  await assertNotHidingVirtuaData(mountPath);
  if (mountSource.startsWith("/dev/")) {
    // Two systems writing to the same filesystem destroy it.
    const owner = (await guestBlockDevices().catch(() => new Map<string, string>())).get(await fs.realpath(mountSource).catch(() => mountSource));
    if (owner) throw new Error(`${mountSource} is a disk of ${owner}: mounting it here would corrupt it`);
  }

  let newCredentials: string | undefined;
  if (type === "cifs" && smbUsername) {
    const credentialsDir = CREDENTIALS_DIR;
    const credentialsName = `${(name ?? path.basename(mountPath)).replace(/[^a-zA-Z0-9._-]/g, "_")}.cifs`;
    const credentialsPath = path.join(credentialsDir, credentialsName);
    // SMB password may legitimately contain almost anything; keep it as-is but reject newlines (the
    // credentials file is line-based and a newline would enable injection of extra directives).
    if (smbPassword && /[\n\r\0]/.test(smbPassword)) {
      throw new Error("Invalid smbPassword: control characters are not allowed");
    }
    const credentialLines = [
      `username=${smbUsername}`,
      `password=${smbPassword ?? ""}`,
      ...(smbDomain ? [`domain=${smbDomain}`] : []),
    ];
    await fs.mkdir(credentialsDir, { recursive: true });
    if (await fs.access(credentialsPath).then(() => false, () => true)) newCredentials = credentialsPath;
    await writeFileAtomic(credentialsPath, `${credentialLines.join("\n")}\n`, { mode: 0o600 });
    options = options
      .split(",")
      .filter((entry) => entry.trim() && !entry.trim().startsWith("username=") && !entry.trim().startsWith("password=") && !entry.trim().startsWith("domain=") && !entry.trim().startsWith("credentials="))
      .join(",");
    options = options ? `${options},credentials=${credentialsPath}` : `credentials=${credentialsPath}`;
  }
  options = dedupeOptions(sanitizeMountOptions(options));

  // B12: compute the new fstab BEFORE mounting — it refuses a mountpoint that a
  // foreign (non-Virtua) fstab entry already owns — and reference a local
  // block device by UUID with `nofail`, so a missing disk never sends the boot
  // into emergency mode (= no SSH, no web UI on a remote server).
  const isNetwork = ["nfs", "nfs4", "cifs", "smbfs", "glusterfs"].includes(mountType);
  const uuid = !isNetwork && mountSource.startsWith("/dev/") ? await blockDeviceUuid(mountSource) : undefined;
  const entry = { source: mountSource, uuid, mountPath, type: mountType, options, poolName: name };
  try {
    upsertVirtuaEntry(await readFstab(), entry);
    // Mounted already (the pool is being registered again, or an entry of the
    // same mount was written by hand): never stack a second mount over it.
    const present = await currentMount(mountPath);
    if (present && present.fstype !== "autofs") {
      if (!await sameMountSource(present.source, mountSource)) throw new Error(`${mountPath} already holds another mount (${present.source})`);
    } else {
      await execWithTimeout("mount", ["-t", mountType, "-o", options, "--", mountSource, mountPath], 100_000);
    }
    await editFstab((content) => upsertVirtuaEntry(content, entry));
  } catch (error) {
    // The password of a share that does not work is not kept.
    if (newCredentials) await fs.unlink(newCredentials).catch(() => {});
    throw error;
  }
  await ensureLibvirtPoolAccess(mountPath);
  return { ok: true };
}

/** Mounting over the data directory (or above it) hides the database and every disk image. */
async function assertNotHidingVirtuaData(mountPath: string): Promise<void> {
  const dataDir = process.env.AUXINUX_DATA_DIR ?? "/var/lib/auxinuxvirtual";
  const target = await fs.realpath(mountPath).catch(() => mountPath);
  for (const kept of [path.join(dataDir, "db"), "/var/lib/dpkg", "/var/lib/systemd"]) {
    if (kept === target || kept.startsWith(`${target}/`)) throw new Error(`Invalid path: mounting a disk on ${mountPath} would hide ${kept}`);
  }
}

/** Same source as findmnt reports it: resolved device, share with or without a final slash. */
async function sameMountSource(mounted: string, wanted: string): Promise<boolean> {
  const normalize = async (value: string) => {
    const tag = /^(UUID|LABEL|PARTUUID|PARTLABEL)=(.+)$/.exec(value);
    const device = tag ? `/dev/disk/by-${tag[1].toLowerCase()}/${tag[2]}` : value;
    return device.startsWith("/dev/") ? fs.realpath(device).catch(() => device) : value.replace(/\/+$/, "").toLowerCase();
  };
  return await normalize(mounted.replace(/\[.*\]$/, "")) === await normalize(wanted);
}

async function blockDeviceUuid(device: string): Promise<string | undefined> {
  const { stdout } = await execWithTimeout("blkid", ["-s", "UUID", "-o", "value", device], 10_000).catch(() => ({ stdout: "" }));
  const uuid = stdout.trim();
  return /^[0-9A-Fa-f-]{4,64}$/.test(uuid) ? uuid : undefined;
}

/** Unreadable is not empty: writing back only our entry would lose the system's own. */
async function readFstab(): Promise<string> {
  return fs.readFile(FSTAB, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
}

/** One writer at a time, from the current content: two pools mounted together must both keep their entry. */
async function editFstab(edit: (content: string) => string): Promise<void> {
  await withKeyedLock("fstab", async () => {
    const before = await readFstab();
    const after = edit(before);
    if (after !== before) await writeFileAtomic(FSTAB, after);
  });
}

/** Current mount at a path: source + fstype (bounded — FUSE can hang). */
async function currentMount(mountPath: string): Promise<{ source: string; fstype: string } | undefined> {
  const { stdout } = await execWithTimeout("findmnt", ["-n", "-o", "SOURCE,FSTYPE", "--mountpoint", mountPath], 5_000).catch(() => ({ stdout: "" }));
  const [source, fstype] = stdout.trim().split(/\s+/);
  return source && fstype ? { source, fstype } : undefined;
}

// ── S3 / object storage pool via rclone mount (FUSE) ─────────────────────
async function mountS3Pool(args: { name?: string; mountPath: string; p: Record<string, unknown> }) {
  const { name, mountPath, p } = args;
  const bucket = (p.s3Bucket as string | undefined)?.trim();
  const endpoint = (p.s3Endpoint as string | undefined)?.trim();
  const accessKey = (p.s3AccessKey as string | undefined)?.trim();
  const secretKey = (p.s3SecretKey as string | undefined)?.trim();
  const region = (p.s3Region as string | undefined)?.trim();
  const provider = (p.s3Provider as string | undefined) ?? "generic";
  const vfsCache = (p.s3VfsCacheMode as string | undefined) ?? "off";
  // The rclone configuration is made of lines: a line break in a field is
  // another setting (`type = local` turns the bucket into a host directory).
  for (const [field, value] of Object.entries({ bucket, endpoint, accessKey, secretKey, region })) {
    if (value && /[\x00-\x1f\x7f]/.test(value)) throw new Error(`Invalid S3 ${field}: control characters are not allowed`);
  }
  if (!["off", "minimal", "writes", "full"].includes(vfsCache)) throw new Error("Invalid S3 cache mode");
  if (!bucket) throw new Error("S3 bucket name is required");
  if (!accessKey || !secretKey) throw new Error("S3 access key and secret key are required");

  // Configure a per-pool rclone remote (isolated config file) to avoid clobbering
  // other rclone configs on the host. Type "s3" works for AWS, MinIO and most S3
  // compatible services; provider selection maps to the rclone provider name.
  const remoteName = `virtua-${(name ?? "s3").replace(/[^a-zA-Z0-9_-]/g, "_")}`;
  const credsDir = CREDENTIALS_DIR;
  await fs.mkdir(credsDir, { recursive: true });
  // The directory holds S3 keys in plaintext (rclone config) — restrict it to root.
  await fs.chmod(credsDir, 0o700).catch(() => {});
  const configPath = path.join(credsDir, `${remoteName}.conf`);
  const logPath = path.join(credsDir, `${remoteName}.log`);
  const providerMap: Record<string, string> = { aws: "AWS", minio: "Minio", b2: "B2", generic: "Other" };
  const rcloneProvider = providerMap[provider] ?? "Other";

  const lines = [
    `[${remoteName}]`,
    `type = s3`,
    `provider = ${rcloneProvider}`,
    `access_key_id = ${accessKey}`,
    `secret_access_key = ${secretKey}`,
    ...(endpoint ? [`endpoint = ${endpoint}`] : []),
    ...(region ? [`region = ${region}`] : []),
  ];
  const config = `${lines.join("\n")}\n`;
  const unchanged = await fs.readFile(configPath, "utf8").then((previous) => previous === config, () => false);
  const present = await currentMount(mountPath);
  if (unchanged && present?.source === `${remoteName}:${bucket}` && await isMountpointReadable(mountPath)) {
    // It works: remounting would cut the backup being written to it.
    return { ok: true };
  }
  if (present && !present.fstype.startsWith("fuse")) throw new Error(`${mountPath} already holds another mount (${present.source})`);
  await writeFileAtomic(configPath, config, { mode: 0o600 });
  // Nothing rotates it.
  if (await fs.stat(logPath).then((st) => st.size > 10 * 1024 * 1024, () => false)) await fs.truncate(logPath).catch(() => {});

  // rclone mount exposes the bucket as a FUSE filesystem at the mount path.
  // Clear any stale FUSE entry from a previous dead mount BEFORE touching the
  // path: any filesystem operation on a dead FUSE mountpoint — including the
  // mkdir in ensureLibvirtPoolAccess — fails with ENOTCONN (or hangs) and was
  // the reason reconciliation remounts failed in a loop on the same error.
  await clearStaleFuseMount(mountPath);
  try {
    await ensureLibvirtPoolAccess(mountPath);
  } catch (error) {
    if (!isNotConnectedError(error)) throw error;
    // The lazy unmount raced a stuck kernel connection; release and retry once.
    await clearStaleFuseMount(mountPath);
    await ensureLibvirtPoolAccess(mountPath);
  }
  // `--allow-other` requires `user_allow_other` in /etc/fuse.conf, otherwise the
  // rclone daemon dies right after mounting (mount registered, then ENOTCONN on
  // any access). Ensure it is present so the mount survives.
  await ensureFuseAllowOther();
  // Defensive second pass: the liveness probe or a concurrent caller may have
  // remounted between the first clear and now.
  await execWithTimeout("fusermount3", ["-uz", mountPath], 10_000).catch(() => {});
  await execWithTimeout("fusermount", ["-uz", mountPath], 10_000).catch(() => {});

  // Network timeouts so an unreachable endpoint / bad credentials fail FAST
  // instead of rclone retrying for minutes and pinning the runner until the
  // API's 120s timeout ("Runner timeout for action: storage_pool_mount").
  const netTimeoutArgs = ["--contimeout", "10s", "--timeout", "30s", "--low-level-retries", "1"];

  // A half-dead daemon from a previous attempt holds the FUSE connection open
  // and makes the new mount hang — kill it so the fresh daemon owns the path.
  await killStaleRcloneDaemon(configPath);

  // Pre-flight: verify the S3 backend actually answers BEFORE attempting the
  // mount. `rclone mount --daemon` can hang the whole runner call when the
  // endpoint is down; this surfaces the real reason in a few seconds instead.
  try {
    await execWithTimeout("rclone", [
      "--config", configPath, ...netTimeoutArgs,
      "lsd", `${remoteName}:${bucket}`, "--max-depth", "1",
    ], 25_000);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    await fs.unlink(configPath).catch(() => {});
    throw new Error(`S3 backend unreachable or credentials invalid: ${reason}`);
  }

  const cacheArg = vfsCache === "off" ? ["--vfs-cache-mode=off"] : [`--vfs-cache-mode=${vfsCache}`];
  // Launch rclone mount DETACHED and do not wait on it. `rclone mount --daemon`
  // blocks until the initial FUSE handshake (network listing) completes; on a
  // slow S3 endpoint killing the parent on a timeout leaves a half-mounted
  // daemon (df shows the mount but the pool is never registered). Instead we
  // fire-and-forget the daemon, then poll the mountpoint for up to ~60s.
  spawnDetached("rclone", [
    "--config", configPath, "mount", `${remoteName}:${bucket}`,
    mountPath, "--daemon", ...cacheArg, ...netTimeoutArgs,
    "--allow-other", "--dir-cache-time", "10m",
    "--log-file", logPath, "--log-level", "INFO",
  ]);

  // Poll until the mountpoint is registered AND readable. The poll window is
  // generous (slow OVH endpoints) but stays well under the API's 120s timeout.
  const deadline = Date.now() + 60_000;
  let mounted = false;
  while (Date.now() < deadline) {
    if (await isMountpointReadable(mountPath)) {
      mounted = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  if (!mounted) {
    const logTail = await readFileTail(logPath, 3).catch(() => "");
    const reason = logTail.trim().split("\n").join(" | ") || "rclone mount did not come up within 60s";
    // Clean up the dead attempt so a retry starts fresh (no stale FUSE entry).
    await execWithTimeout("fusermount3", ["-uz", mountPath], 10_000).catch(() => {});
    await execWithTimeout("fusermount", ["-uz", mountPath], 10_000).catch(() => {});
    await fs.unlink(configPath).catch(() => {});
    throw new Error(`S3 mount failed: ${reason}`);
  }
  return { ok: true };
}

async function umountPool(p: Record<string, unknown>) {
  const poolPath = validateMountPath(p.path, "path");
  return withPoolOpLock(poolPath, () => umountPoolLocked(p, poolPath));
}

async function umountPoolLocked(p: Record<string, unknown>, poolPath: string) {
  const poolName = p.name as string | undefined;
  // Optional hints from the API's pool record (B12): type + mount source.
  const poolType = typeof p.type === "string" ? p.type : undefined;
  const hintSource = typeof p.mountSource === "string" && p.mountSource.trim() ? p.mountSource.trim() : undefined;
  const safeName = poolName ? poolName.replace(/[^a-zA-Z0-9._-]/g, "_") : undefined;
  const rcloneConf = safeName ? path.join(CREDENTIALS_DIR, `virtua-${safeName}.conf`) : undefined;

  // B12: only unmount what Virtua mounted. A plain "folder" pool on a path the
  // admin mounted himself (/srv, a data disk...) used to be lazily unmounted
  // and its fstab line deleted.
  const fstab = await readFstab();
  const hintUuid = hintSource?.startsWith("/dev/") ? await blockDeviceUuid(hintSource) : undefined;
  const hints = { mountSource: hintSource, uuid: hintUuid };
  const fstabResult = removeVirtuaEntries(fstab, poolPath, hints);
  const mounted = await currentMount(poolPath);
  const isFuse = !!mounted && mounted.fstype.startsWith("fuse");
  // rclone reports its remote as the mount source: "virtua-<pool>:<bucket>".
  const ourRclone = isFuse && /rclone/.test(mounted!.fstype)
    && (mounted!.source.startsWith("virtua-") || (!!rcloneConf && await fs.access(rcloneConf).then(() => true, () => false)));
  const pureFolderPool = poolType === "directory" && !hintSource;
  const ours = !pureFolderPool && (
    fstabResult.removed > 0
    || ourRclone
    || (!!mounted && !!hintSource && (mounted.source === hintSource || (!!hintUuid && mounted.source === `UUID=${hintUuid}`)))
  );

  if (mounted && ours) {
    if (isFuse) {
      // A DEAD FUSE mount (rclone daemon crashed) refuses a normal unmount:
      // the lazy variants release the zombie entry. Every attempt is bounded.
      const alive = await isMountpointReadable(poolPath);
      await execWithTimeout("fusermount3", ["-u", poolPath], 10_000).catch(() => {});
      // It answers and does not let go: something is being written to it.
      if (alive && await isMountpointReadable(poolPath)) {
        await execWithTimeout("umount", [poolPath], 10_000).catch((error) => {
          throw Object.assign(new Error(`Cannot unmount ${poolPath} (still in use?): ${error instanceof Error ? error.message : String(error)}`), { code: "POOL_BUSY" });
        });
      }
      await execWithTimeout("fusermount3", ["-uz", poolPath], 10_000).catch(() => {});
      await execWithTimeout("fusermount", ["-u", poolPath], 10_000).catch(() => {});
      await execWithTimeout("fusermount", ["-uz", poolPath], 10_000).catch(() => {});
      await execWithTimeout("umount", ["-l", poolPath], 10_000).catch(() => {});
    } else {
      // Never a lazy unmount of a disk/network share: it would hide a busy
      // filesystem that guests keep writing to. Busy = refuse the deletion.
      // Except a network share whose server is gone: a normal unmount would
      // wait for it forever and the pool could never be removed.
      const deadShare = /^(nfs|nfs4|cifs|smb3|smbfs|fuse\.glusterfs)$/.test(mounted.fstype) && !await isMountpointReadable(poolPath);
      try {
        await execWithTimeout("umount", deadShare ? ["-f", "-l", poolPath] : [poolPath], 30_000);
      } catch (error) {
        throw Object.assign(new Error(`Cannot unmount ${poolPath} (still in use?): ${error instanceof Error ? error.message : String(error)}`), { code: "POOL_BUSY" });
      }
    }
  } else if (mounted && !ours) {
    console.warn(`[storage] pool ${poolName ?? poolPath}: ${poolPath} is mounted (${mounted.source}) but not by Virtua — left mounted`);
  }
  if (fstabResult.removed > 0) await editFstab((content) => removeVirtuaEntries(content, poolPath, hints).content);
  if (poolName && safeName) {
    const credentialsPath = path.join(CREDENTIALS_DIR, `${safeName}.cifs`);
    await fs.unlink(credentialsPath).catch(() => {});
    // Remove the rclone S3 credentials file if present
    const s3CredPath = path.join(CREDENTIALS_DIR, `${safeName}.s3`);
    await fs.unlink(s3CredPath).catch(() => {});
    // Remove the rclone remote config + log (the config holds the S3 keys in
    // plaintext — it MUST be deleted when the pool is removed).
    const remoteName = `virtua-${safeName}`;
    await fs.unlink(path.join(CREDENTIALS_DIR, `${remoteName}.conf`)).catch(() => {});
    await fs.unlink(path.join(CREDENTIALS_DIR, `${remoteName}.log`)).catch(() => {});
  }
  return { ok: true };
}
