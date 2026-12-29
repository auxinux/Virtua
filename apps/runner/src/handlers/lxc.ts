import { execFile } from "child_process";
import { createHash, randomBytes } from "crypto";
import { promisify } from "util";
import * as fs from "fs/promises";
import * as net from "net";
import * as os from "os";
import * as path from "path";

import { resolveCompressor, resolveCompressorForFilename, retargetArchiveExt, decompressorFor, runTarPipeline } from "./compression.js";
import type { ProgressEmitter } from "../runner.js";
import { isExternalRootfs, buildBackupTarArgs, checkSnapshotRestorable, retargetContainerConfig, XATTR_ARGS } from "./lxcLayout.js";
import { auditLxcRootfsPermissions, isProtectedHostDir, listLxcRootfs } from "./lxcRootfsGuard.js";
import { copyContainerTree, isPopulatedDir, readGuestFile, readGuestRegularFile, treeSizeBytes, withGuestDir, writeGuestFile } from "./lxcGuestFs.js";
import { withGuestOp, withKeyedLock, type GuestOp } from "./guestOps.js";
import { ReadCache } from "./readCache.js";
import { writeFileAtomic } from "./atomicFile.js";
import { assertFreeSpace, freeBytes } from "./diskSpace.js";
import { clampTail, processStartTicks, processUptimeSeconds, readFileTail } from "./procFs.js";
import { buildPveCtConf, buildPveLxcConfig, ctNicIpv4, lxcIncludeCandidates, parsePveCtConfig, parseSnapshotRef, pveOstypeFromOsRelease, validatePbsConnection, type PruneKeep } from "./pbsConfig.js";
import { backupToPbs, prunePbsGroup, readPbsBlob, restorePbsArchive } from "./pbsClient.js";
import { IDMAP_SIZE, applyUnprivilegedConfig, ensureRootSubIds, listFileCaps, parseIdmap, restoreFileCaps, shiftOwnership, usernsExecPrefix, usernsIncludeFor } from "./lxcUserns.js";
import { buildUsbConfigBlock, parseUsbMarkers, removeUsbBlocks, rewriteUsbBlocks } from "./lxcUsb.js";
import { sanitizeRestoredLxcConfig } from "./lxcRestoreConfig.js";

export { readGuestRegularFile };

const execFileAsync = promisify(execFile);

const LXC_DIR = process.env.LXC_DIR ?? "/var/lib/lxc";
const AUXINUX_DATA_DIR = process.env.AUXINUX_DATA_DIR ?? "/var/lib/auxinuxvirtual";
const TEMPLATE_CACHE_TTL = 6 * 60 * 60 * 1000;
const LXC_IMAGE_SERVER = (process.env.LXC_IMAGE_SERVER ?? "https://images.linuxcontainers.org").replace(/\/+$/, "");
const LXC_DOWNLOAD_CACHE_DIR = process.env.LXC_DOWNLOAD_CACHE_DIR ?? "/var/cache/lxc/download";
// Not in /var/tmp: any local user could plant the file (or a link) there.
const TEMPLATE_CACHE_FILE = path.join(path.dirname(LXC_DOWNLOAD_CACHE_DIR), "auxinux-templates.json");
const LXC_LOG_DIR = process.env.LXC_LOG_DIR ?? "/var/log/lxc";
const CGROUP_ROOT = process.env.CGROUP_ROOT ?? "/sys/fs/cgroup";
const LXC_TEMPLATE_CONFIG_DIR = process.env.LXC_TEMPLATE_CONFIG_DIR ?? "/usr/share/lxc/config";
const LXC_SNAPSHOT_DIR = process.env.LXC_SNAPSHOT_DIR ?? path.join(path.dirname(LXC_DIR), "lxcsnaps");
const LXC_MANUAL_SNAPSHOT_DIR = process.env.LXC_MANUAL_SNAPSHOT_DIR ?? path.join(AUXINUX_DATA_DIR, "snapshots", "lxc");
const LXC_SNAPSHOT_MODE = (process.env.LXC_SNAPSHOT_MODE ?? "manual").toLowerCase();
const STABLE_USB_DIR = path.join(AUXINUX_DATA_DIR, "usb");

/**
 * Containers whose rootfs carries the recursive permission damage of the
 * Virtua <= 0.8.2 installer. Detection only (see lxcRootfsGuard.ts). Always
 * covers the default pools; the API adds the local pools it knows about.
 */
async function runLxcRootfsAudit(poolPaths?: unknown) {
  const requested = Array.isArray(poolPaths)
    ? poolPaths.filter((entry): entry is string => typeof entry === "string" && path.isAbsolute(entry))
    : [];
  const poolsRoot = path.join(AUXINUX_DATA_DIR, "pools");
  const defaultPools = await fs.readdir(poolsRoot, { withFileTypes: true })
    .then((entries) => entries.filter((entry) => entry.isDirectory()).map((entry) => path.join(poolsRoot, entry.name)))
    .catch(() => [] as string[]);
  return auditLxcRootfsPermissions({
    lxcDir: LXC_DIR,
    snapshotDir: LXC_MANUAL_SNAPSHOT_DIR,
    poolPaths: [...new Set([...defaultPools, ...requested])],
  });
}

/** Journal warning at runner start for every container the audit flags. */
export async function logLxcRootfsAudit(): Promise<void> {
  const report = await runLxcRootfsAudit();
  for (const entry of report.affected) {
    const subject = entry.snapshot ? `snapshot ${entry.snapshot} of ${entry.container}` : entry.container;
    const traces = entry.issues.map((issue) => `${issue.path} ${issue.code}`).join(", ");
    console.warn(
      `[runner] LXC ${subject}: ${entry.rootfsPath} shows permission damage from Virtua 0.8.2 or earlier (${traces}). ` +
      "Not repaired automatically: restore it from a backup taken before the damage. See Health in the Virtua UI.",
    );
  }
}

interface LxcTemplateSpec {
  dist: string;
  release: string;
  arch: string;
  variant: string;
}

interface LxcImageIndexEntry extends LxcTemplateSpec {
  build: string;
  path: string;
}

interface CachedLxcTemplate {
  entry: LxcImageIndexEntry;
  cacheDir: string;
  metaPath: string;
  rootfsPath: string;
}

/**
 * v1 captured only /var/lib/lxc/<name>. Once a container's rootfs could be
 * relocated onto a storage pool, that directory holds nothing but the config —
 * so v1 snapshots of pool-backed containers are empty and their rollback is a
 * no-op. v2 records where the rootfs actually lived and stores it alongside.
 */
const MANUAL_SNAPSHOT_FORMATS = ["auxinux-lxc-snapshot-v1", "auxinux-lxc-snapshot-v2"] as const;

interface ManualLxcSnapshotMetadata {
  format: typeof MANUAL_SNAPSHOT_FORMATS[number];
  containerName: string;
  snapshotName: string;
  createdAt: string;
  description?: string;
  /** Absolute path of the rootfs when it lives outside /var/lib/lxc/<name>. */
  externalRootfsPath?: string;
}

// Values below end up as `key = value` lines in /var/lib/lxc/<name>/config
// (or as path components): one stray newline would add an arbitrary config
// line such as lxc.hook.pre-start, run as root. Validated here, for every
// caller (web API, VDM, CLI), whatever the API-side schema says.
// Names created outside Virtua may contain dots: allowed, but never "/" or "..".
const LXC_NAME_RE = /^(?!.*\.\.)[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;
const LXC_BRIDGE_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,14}$/;
const LXC_MAC_RE = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i;
const LXC_IPV4_RE = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

export function assertLxcParams(p: Record<string, unknown> | undefined): void {
  if (!p || typeof p !== "object") return;
  const bad = (field: string) => { throw new Error(`Invalid ${field}`); };
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : v === undefined || v === null ? "" : String(v));
  for (const field of ["name", "newName"]) {
    if (p[field] !== undefined && !LXC_NAME_RE.test(str(p[field]))) bad(`container ${field}`);
  }
  if (p.bridge !== undefined && p.bridge !== "" && !LXC_BRIDGE_RE.test(str(p.bridge))) bad("bridge name");
  if (p.macAddress !== undefined && p.macAddress !== "" && !LXC_MAC_RE.test(str(p.macAddress))) bad("MAC address");
  if (p.ipv4 !== undefined) {
    const v = str(p.ipv4);
    const [ip, prefix, extra] = v.split("/");
    const ok = v === "" || v.toLowerCase() === "dhcp"
      || (extra === undefined && LXC_IPV4_RE.test(ip) && (prefix === undefined || (/^\d{1,2}$/.test(prefix) && Number(prefix) <= 32)));
    if (!ok) bad("IPv4 address (expected a.b.c.d/nn or dhcp)");
  }
  if (p.ipv4Gateway !== undefined) {
    const v = str(p.ipv4Gateway);
    if (v !== "" && v !== "auto" && !LXC_IPV4_RE.test(v)) bad("IPv4 gateway");
  }
  if (p.dnsServers !== undefined) {
    if (!Array.isArray(p.dnsServers) || p.dnsServers.some((d) => net.isIP(str(d)) === 0)) bad("DNS server list");
  }
  // Numbers are interpolated into config lines too: a string or an array
  // ("512\nlxc.hook…") must not get there.
  for (const [field, min, max] of [["cpuCores", 0.01, 4096], ["memoryMb", 16, 64 * 1024 * 1024], ["diskGb", 1, 1024 * 1024]] as const) {
    const v = p[field];
    if (v !== undefined && !(typeof v === "number" && v >= min && v <= max)) bad(field);
  }
  if (p.index !== undefined && !(Number.isInteger(p.index) && (p.index as number) >= 0 && (p.index as number) < 100)) bad("network interface index");
  for (const field of ["debRepoUrl", "kernelRepoUrl"]) {
    if (p[field] !== undefined && p[field] !== "" && !/^https?:\/\/[^\s\\'"]+$/.test(str(p[field]))) bad(field);
  }
  // Belt and braces: no control character in any top-level string parameter.
  for (const [key, value] of Object.entries(p)) {
    if (typeof value === "string" && /[\r\n\0]/.test(value) && key !== "description") bad(key);
  }
}

const reads = new ReadCache();
/** Long enough to absorb several browsers and the watchers, short enough to go unnoticed. */
const READ_TTL_MS = 1000;

const READ_ACTIONS = new Set([
  "lxc_containers", "lxc_rootfs_permission_audit", "lxc_info", "lxc_stats", "lxc_logs", "lxc_net_list",
  "lxc_templates", "lxc_cache_list", "lxc_snapshot_list",
]);
/** Actions that do not work on one container given by `name`. */
const NAMELESS_ACTIONS = new Set([
  "lxc_containers", "lxc_rootfs_permission_audit", "lxc_templates", "lxc_cache_template", "lxc_cache_list",
  "lxc_cache_delete", "lxc_cache_delete_entry",
]);

export async function handleLxc(action: string, params: unknown, emit?: ProgressEmitter): Promise<unknown> {
  const p = (params ?? {}) as Record<string, unknown>;
  // The name becomes a path component under /var/lib/lxc and the snapshot
  // directory: ".." in a delete, rollback or backup would act on the parent.
  if (!NAMELESS_ACTIONS.has(action) && (typeof p.name !== "string" || !p.name)) throw new Error("Invalid container name");
  assertLxcParams(p);
  if (READ_ACTIONS.has(action)) return runLxcAction(action, p, emit);
  reads.invalidate();
  try {
    return await runLxcAction(action, p, emit);
  } finally {
    reads.invalidate();
  }
}

/** Run an operation that owns the container's files until it ends (see guestOps.ts). */
function exclusive<T>(names: unknown | unknown[], label: string, fn: (op: GuestOp) => Promise<T>): Promise<T> {
  return withGuestOp("ct", (Array.isArray(names) ? names : [names]) as string[], label, fn);
}

/** Same, for an operation that only reads the container: it may be started meanwhile. */
function exclusiveRead<T>(name: string, label: string, fn: () => Promise<T>): Promise<T> {
  return exclusive(name, label, (op) => { op.allowStart = true; return fn(); });
}

/** Short change (config, device) that may also happen while a backup reads the container. */
function compatible<T>(name: string, label: string, fn: () => Promise<T>): Promise<T> {
  return withGuestOp("ct", name, label, fn, { starting: true });
}

async function runLxcAction(action: string, p: Record<string, unknown>, emit?: ProgressEmitter): Promise<unknown> {
  const name = p.name as string;
  switch (action) {
    case "lxc_containers": return reads.get("list", READ_TTL_MS, listContainers);
    case "lxc_rootfs_permission_audit": return runLxcRootfsAudit(p.poolPaths);
    case "lxc_create": return exclusive(name, "creation", () => createContainer(p));
    case "lxc_delete": return exclusive(name, "deletion", () => deleteContainer(name));
    case "lxc_action": return containerAction(name, p.action as string);
    case "lxc_info": return reads.get(`info:${name}`, READ_TTL_MS, () => getContainerInfo(name));
    case "lxc_stats": return reads.get(`stats:${name}`, READ_TTL_MS, () => getContainerStats(name));
    case "lxc_logs": return getContainerLogs(name, p.tail);
    case "lxc_update_config": return compatible(name, "configuration change", () => updateContainerConfig(p));
    case "lxc_net_list": return listLxcNics(name);
    case "lxc_net_add": return compatible(name, "network change", () => addLxcNic(p));
    case "lxc_net_update": return compatible(name, "network change", () => updateLxcNic(p));
    case "lxc_net_delete": return compatible(name, "network change", () => deleteLxcNic(name, p.index as number));
    case "lxc_rename": return exclusive([name, p.newName], "rename", () => renameContainer(name, p.newName as string));
    case "lxc_make_unprivileged": return exclusive(name, "conversion to unprivileged", () => makeContainerUnprivileged(name));
    case "lxc_templates": return getTemplates((p.refresh as boolean) ?? false);
    case "lxc_cache_template": return cacheTemplate(p);
    case "lxc_cache_list": return listCache();
    case "lxc_cache_delete": return clearCache();
    case "lxc_cache_delete_entry": return deleteCacheEntry(p.dist as string, p.release as string);
    case "lxc_snapshot_create": return exclusive(name, "snapshot", (op) => createSnapshot(name, p.snapName as string, op, p.description as string | undefined, p.freeze === true, emit));
    case "lxc_snapshot_list": return listSnapshots(name);
    case "lxc_snapshot_rollback": return exclusive(name, "snapshot rollback", () => rollbackSnapshot(name, p.snapName as string));
    case "lxc_snapshot_delete": return exclusiveRead(name, "snapshot deletion", () => deleteSnapshot(name, p.snapName as string));
    case "lxc_backup": return exclusiveRead(name, "backup", () => backupContainer(p, emit));
    case "lxc_restore_backup": return exclusive(name, "restore", () => restoreContainerBackup(p));
    case "lxc_restore_pbs": return exclusive(name, "restore", () => restoreContainerFromPbs(p, emit));
    case "lxc_backup_pbs": return exclusiveRead(name, "backup", () => backupContainerToPbs(p, emit));
    case "lxc_usb_attach": return compatible(name, "USB attach", () => attachUsbDevice(p));
    case "lxc_usb_detach": return compatible(name, "USB detach", () => detachUsbDevice(p));
    case "lxc_gpu_attach": return compatible(name, "GPU attach", () => attachGpuDevice(p));
    case "lxc_gpu_detach": return compatible(name, "GPU detach", () => detachGpuDevice(p));
    default: throw new Error(`Unknown lxc action: ${action}`);
  }
}

/**
 * B16: `lxc-attach` runs a command inside a tenant-controlled container that
 * can hang forever (a guest `dhclient`/`systemctl` that never returns, a
 * shell waiting on input...). Every attach gets a hard timeout.
 */
const LXC_ATTACH_TIMEOUT_MS = 60_000;

/**
 * A stuck LXC monitor makes these commands wait forever, and the caller's lock
 * with them. lxc-stop itself waits 60 s before killing the container.
 */
const LXC_TIMEOUTS_MS: Record<string, number> = {
  "lxc-attach": LXC_ATTACH_TIMEOUT_MS,
  "lxc-info": 30_000,
  "lxc-ls": 60_000,
  "lxc-freeze": 60_000,
  "lxc-unfreeze": 60_000,
  "lxc-start": 5 * 60_000,
  "lxc-stop": 5 * 60_000,
};

async function lxcCmd(cmd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(cmd, args, {
    maxBuffer: 5 * 1024 * 1024,
    timeout: LXC_TIMEOUTS_MS[cmd] ?? 0,
    killSignal: "SIGKILL",
  });
  return stdout;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function validateSafePart(value: string, field: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(value)) {
    throw new Error(`Invalid LXC ${field}: ${value}`);
  }
}

function normalizeUsbId(value: unknown, field: string): string {
  if (typeof value !== "string" || !/^(?:0x)?[0-9a-f]{4}$/i.test(value.trim())) {
    throw new Error(`Invalid ${field}: must be 4 hexadecimal digits`);
  }
  return value.trim().toLowerCase().replace(/^0x/, "");
}

function normalizeUsbAddress(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const raw = String(value).trim();
  if (!/^\d{1,3}$/.test(raw)) throw new Error(`Invalid USB ${field}: must be 1-3 digits`);
  return raw.padStart(3, "0");
}

async function resolveUsbBusDevice(vendorId: string, productId: string, bus?: string, device?: string) {
  if (bus && device) return { bus, device };
  const { stdout } = await execFileAsync("lsusb", [], { maxBuffer: 1024 * 1024 });
  const matches = stdout.split("\n").map((line) => {
    const match = line.match(/^Bus\s+(\d{3})\s+Device\s+(\d{3}):\s+ID\s+([0-9a-f]{4}):([0-9a-f]{4})\s*/i);
    if (!match) return null;
    return { bus: match[1], device: match[2], vendorId: match[3].toLowerCase(), productId: match[4].toLowerCase() };
  }).filter((entry): entry is { bus: string; device: string; vendorId: string; productId: string } => !!entry)
    .filter((entry) => entry.vendorId === vendorId && entry.productId === productId);
  if (matches.length === 0) throw new Error(`USB device ${vendorId}:${productId} not found on host`);
  if (matches.length > 1) throw new Error(`Multiple USB devices match ${vendorId}:${productId}; provide bus and device`);
  return { bus: matches[0].bus, device: matches[0].device };
}

function stableUsbHostPath(vendorId: string, productId: string) {
  return path.join(STABLE_USB_DIR, `${vendorId}-${productId}`);
}

async function ensureStableUsbLink(vendorId: string, productId: string, bus?: string, device?: string) {
  const resolved = await resolveUsbBusDevice(vendorId, productId, bus, device);
  const currentHostPath = `/dev/bus/usb/${resolved.bus}/${resolved.device}`;
  await fs.access(currentHostPath);
  await fs.mkdir(STABLE_USB_DIR, { recursive: true });
  const stablePath = stableUsbHostPath(vendorId, productId);
  if (await fs.readlink(stablePath).catch(() => "") !== currentHostPath) {
    const tmp = `${stablePath}.${process.pid}.tmp`;
    await fs.rm(tmp, { force: true });
    await fs.symlink(currentHostPath, tmp);
    await fs.rename(tmp, stablePath);
  }
  return { ...resolved, currentHostPath, stablePath };
}

function parseLxcUsbDevices(cfg: string) {
  return [...cfg.matchAll(/^#\s*auxinux\.usb\s+([0-9a-f]{4}):([0-9a-f]{4})(?:\s+bus=(\d{3})\s+device=(\d{3}))?(?:\s+persistent=(true|false))?/gim)].map((match) => {
    const [, vendorId, productId, bus, device, persistentRaw] = match;
    const persistent = persistentRaw !== "false";
    return {
      type: "usb" as const,
      id: `${vendorId}:${productId}${bus && device ? `:${bus}:${device}` : ""}`,
      vendorId,
      productId,
      label: `${vendorId}:${productId}`,
      bus,
      device,
      devPath: bus && device ? `/dev/bus/usb/${bus}/${device}` : "/dev/bus/usb",
      persistent,
    };
  });
}

function normalizeGpuId(value: unknown): "dri" | "nvidia" {
  if (value === "dri" || value === "nvidia") return value;
  throw new Error("Invalid GPU device id");
}

function parseLxcGpuDevices(cfg: string) {
  return [...cfg.matchAll(/^#\s*auxinux\.gpu\s+(dri|nvidia)\b/gim)].map((match) => {
    const id = match[1].toLowerCase() as "dri" | "nvidia";
    return {
      type: "gpu" as const,
      id,
      label: id === "dri" ? "DRI render GPU (/dev/dri)" : "NVIDIA GPU (/dev/nvidia*)",
      devPaths: id === "dri" ? ["/dev/dri"] : ["/dev/nvidia*"],
    };
  });
}

function normalizeTemplateSpec(distRaw: unknown, releaseRaw: unknown, archRaw?: unknown, variantRaw?: unknown): LxcTemplateSpec {
  if (typeof distRaw !== "string" || typeof releaseRaw !== "string") {
    throw new Error("LXC dist and release are required");
  }

  let dist = distRaw.trim().toLowerCase();
  let release = releaseRaw.trim().toLowerCase();
  const arch = (typeof archRaw === "string" && archRaw.trim() ? archRaw.trim().toLowerCase() : "amd64");
  const variant = (typeof variantRaw === "string" && variantRaw.trim() ? variantRaw.trim().toLowerCase() : "default");

  const distAliases: Record<string, string> = {
    rocky: "rockylinux",
    "rocky-linux": "rockylinux",
  };
  dist = distAliases[dist] ?? dist;

  const ubuntuReleaseAliases: Record<string, string> = {
    "18.04": "bionic",
    "20.04": "focal",
    "22.04": "jammy",
    "24.04": "noble",
    "26.04": "resolute",
  };
  if (dist === "ubuntu") {
    release = ubuntuReleaseAliases[release] ?? release;
  }

  validateSafePart(dist, "distribution");
  validateSafePart(release, "release");
  validateSafePart(arch, "architecture");
  validateSafePart(variant, "variant");
  return { dist, release, arch, variant };
}

function templateKey(spec: LxcTemplateSpec) {
  return `${spec.dist}/${spec.release}/${spec.arch}/${spec.variant}`;
}

function buildImageUrl(entry: LxcImageIndexEntry, filename: string) {
  if (!entry.path.startsWith("/images/") || entry.path.includes("..")) {
    throw new Error(`Invalid LXC image path in remote index: ${entry.path}`);
  }
  return `${LXC_IMAGE_SERVER}${entry.path}${filename}`;
}

async function fetchTextWithFallback(url: string, timeoutMs = 20_000): Promise<string> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: { "user-agent": "AuxiNux-LXC/1.0" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`);
      }
      return await response.text();
    } catch (error) {
      lastError = error;
      await sleep(500);
    }
  }

  try {
    const { stdout } = await execFileAsync("curl", ["-fsSL", "--retry", "2", "--connect-timeout", "15", url], {
      maxBuffer: 20 * 1024 * 1024,
      timeout: timeoutMs + 10_000,
    });
    return stdout;
  } catch (curlError) {
    throw new Error(`Failed to download ${url}: ${errorMessage(curlError)}; fetch fallback: ${errorMessage(lastError)}`);
  }
}

async function downloadFileWithFallback(url: string, destination: string) {
  await fs.mkdir(path.dirname(destination), { recursive: true });
  const temporary = `${destination}.tmp-${process.pid}-${Date.now()}`;
  let lastError: unknown;

  try {
    const response = await fetch(url, {
      headers: { "user-agent": "AuxiNux-LXC/1.0" },
      signal: AbortSignal.timeout(15 * 60_000),
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText}`);
    }
    if (!response.body) {
      throw new Error("Remote response had no body");
    }

    const file = await fs.open(temporary, "w");
    try {
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) await file.write(value);
      }
    } finally {
      await file.close();
    }
    await fs.rename(temporary, destination);
    return;
  } catch (error) {
    lastError = error;
    await fs.rm(temporary, { force: true }).catch(() => {});
  }

  try {
    await execFileAsync("curl", ["-fL", "--retry", "3", "--connect-timeout", "15", "-o", temporary, url], {
      maxBuffer: 1024 * 1024,
      timeout: 15 * 60_000,
    });
    await fs.rename(temporary, destination);
  } catch (curlError) {
    await fs.rm(temporary, { force: true }).catch(() => {});
    throw new Error(`Failed to download ${url}: ${errorMessage(curlError)}; fetch fallback: ${errorMessage(lastError)}`);
  }
}

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  const file = await fs.open(filePath, "r");
  try {
    for await (const chunk of file.createReadStream()) {
      hash.update(chunk);
    }
  } finally {
    await file.close();
  }
  return hash.digest("hex");
}

function parseSha256Sums(content: string) {
  const sums = new Map<string, string>();
  for (const line of content.split("\n")) {
    const match = line.trim().match(/^([a-f0-9]{64})\s+\*?(.+)$/i);
    if (match) {
      sums.set(path.basename(match[2].trim()), match[1].toLowerCase());
    }
  }
  return sums;
}

async function ensureChecksum(filePath: string, expected?: string) {
  if (!expected) {
    throw new Error(`Missing SHA256 checksum for ${path.basename(filePath)}`);
  }
  const actual = await sha256File(filePath);
  if (actual !== expected.toLowerCase()) {
    await fs.rm(filePath, { force: true }).catch(() => {});
    throw new Error(`Checksum mismatch for ${path.basename(filePath)}`);
  }
}

async function fileMatchesChecksum(filePath: string, expected?: string) {
  if (!expected) return false;
  try {
    return (await sha256File(filePath)) === expected.toLowerCase();
  } catch {
    return false;
  }
}

function parseLxcImageIndex(content: string): LxcImageIndexEntry[] {
  const entries: LxcImageIndexEntry[] = [];
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const [dist, release, arch, variant, build, imagePath] = trimmed.split(";");
    if (!dist || !release || !arch || !variant || !build || !imagePath) continue;
    if (!imagePath.startsWith("/images/") || imagePath.includes("..")) continue;
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/.test(build)) continue;
    entries.push({
      dist,
      release,
      arch,
      variant,
      build,
      path: imagePath.endsWith("/") ? imagePath : `${imagePath}/`,
    });
  }
  return entries;
}

async function fetchLxcImageIndex() {
  const indexText = await fetchTextWithFallback(`${LXC_IMAGE_SERVER}/meta/1.0/index-system`);
  const entries = parseLxcImageIndex(indexText);
  if (entries.length === 0) {
    throw new Error("LXC image index is empty or malformed");
  }
  return entries;
}

async function resolveLxcImageEntry(spec: LxcTemplateSpec): Promise<LxcImageIndexEntry> {
  const entries = await fetchLxcImageIndex();
  const match = entries.find((entry) =>
    entry.dist === spec.dist &&
    entry.release === spec.release &&
    entry.arch === spec.arch &&
    entry.variant === spec.variant
  );
  if (match) return match;

  const alternatives = entries
    .filter((entry) => entry.dist === spec.dist && entry.arch === spec.arch)
    .slice(0, 12)
    .map((entry) => `${entry.release}:${entry.variant}`)
    .join(", ");
  throw new Error(`LXC template ${spec.dist}:${spec.release}:${spec.arch}:${spec.variant} was not found${alternatives ? `. Available for ${spec.dist}/${spec.arch}: ${alternatives}` : ""}`);
}

function cacheDirForEntry(entry: LxcImageIndexEntry) {
  return path.join(LXC_DOWNLOAD_CACHE_DIR, entry.dist, entry.release, entry.arch, entry.variant, entry.build);
}

async function readCachedTemplateEntry(spec: LxcTemplateSpec): Promise<CachedLxcTemplate | null> {
  const variantDir = path.join(LXC_DOWNLOAD_CACHE_DIR, spec.dist, spec.release, spec.arch, spec.variant);
  const directMetaPath = path.join(variantDir, "meta.tar.xz");
  const directRootfsPath = path.join(variantDir, "rootfs.tar.xz");
  try {
    await Promise.all([fs.access(directMetaPath), fs.access(directRootfsPath)]);
    return {
      entry: { ...spec, build: "cached", path: "" },
      cacheDir: variantDir,
      metaPath: directMetaPath,
      rootfsPath: directRootfsPath,
    };
  } catch {}

  const builds = await fs.readdir(variantDir).catch(() => []);
  const sortedBuilds = builds.filter((build) => /^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/.test(build)).sort().reverse();
  for (const build of sortedBuilds) {
    const cacheDir = path.join(variantDir, build);
    const metaPath = path.join(cacheDir, "meta.tar.xz");
    const rootfsPath = path.join(cacheDir, "rootfs.tar.xz");
    const markerPath = path.join(cacheDir, "index.json");
    try {
      await Promise.all([fs.access(metaPath), fs.access(rootfsPath)]);
      const marker = JSON.parse(await fs.readFile(markerPath, "utf8").catch(() => "{}")) as Partial<LxcImageIndexEntry>;
      return {
        entry: {
          dist: spec.dist,
          release: spec.release,
          arch: spec.arch,
          variant: spec.variant,
          build,
          path: typeof marker.path === "string" ? marker.path : "",
        },
        cacheDir,
        metaPath,
        rootfsPath,
      };
    } catch {}
  }
  return null;
}

async function ensureCachedLxcTemplate(spec: LxcTemplateSpec): Promise<CachedLxcTemplate> {
  let entry: LxcImageIndexEntry;
  try {
    entry = await resolveLxcImageEntry(spec);
  } catch (error) {
    const cached = await readCachedTemplateEntry(spec);
    if (cached) return cached;
    throw error;
  }

  const cacheDir = cacheDirForEntry(entry);
  const metaPath = path.join(cacheDir, "meta.tar.xz");
  const rootfsPath = path.join(cacheDir, "rootfs.tar.xz");
  const sumsPath = path.join(cacheDir, "SHA256SUMS");
  await fs.mkdir(cacheDir, { recursive: true });

  const sumsText = await fetchTextWithFallback(buildImageUrl(entry, "SHA256SUMS"));
  const sums = parseSha256Sums(sumsText);
  await fs.writeFile(sumsPath, sumsText);

  const downloads: Array<{ filename: string; filePath: string }> = [
    { filename: "meta.tar.xz", filePath: metaPath },
    { filename: "rootfs.tar.xz", filePath: rootfsPath },
  ];
  for (const download of downloads) {
    const expected = sums.get(download.filename);
    if (!(await fileMatchesChecksum(download.filePath, expected))) {
      await downloadFileWithFallback(buildImageUrl(entry, download.filename), download.filePath);
      await ensureChecksum(download.filePath, expected);
    }
  }

  await fs.writeFile(path.join(cacheDir, "index.json"), JSON.stringify(entry, null, 2));
  await fs.unlink(TEMPLATE_CACHE_FILE).catch(() => {});
  // The images are rebuilt every day: without this each creation could leave
  // another few hundred megabytes on the system disk. The previous build stays,
  // another creation may be unpacking it.
  const builds = (await fs.readdir(path.dirname(cacheDir), { withFileTypes: true }).catch(() => []))
    .filter((dirent) => dirent.isDirectory()).map((dirent) => dirent.name).sort().reverse();
  for (const old of builds.filter((build) => build !== entry.build).slice(1)) {
    await fs.rm(path.join(path.dirname(cacheDir), old), { recursive: true, force: true }).catch(() => {});
  }
  return { entry, cacheDir, metaPath, rootfsPath };
}

async function metaConfigIncludesExist(content: string) {
  const includes = [...content.matchAll(/^lxc\.include\s*=\s*(.+)$/gim)].map((match) => match[1].trim());
  if (includes.length === 0) return true;
  for (const include of includes) {
    if (include.startsWith("/") && !(await fs.stat(include).then(() => true).catch(() => false))) {
      return false;
    }
  }
  return true;
}

async function readBestMetaConfig(metaDir: string) {
  const candidates = ["config.4", "config.3", "config.2", "config.1", "config"];
  let fallback = "";
  for (const candidate of candidates) {
    const candidatePath = path.join(metaDir, candidate);
    const raw = await fs.readFile(candidatePath, "utf8").catch(() => "");
    if (!raw.trim()) continue;
    const normalized = raw.replace(/LXC_TEMPLATE_CONFIG/g, LXC_TEMPLATE_CONFIG_DIR).trim();
    fallback ||= normalized;
    if (await metaConfigIncludesExist(normalized)) {
      return normalized;
    }
  }
  return fallback || `lxc.include = ${path.join(LXC_TEMPLATE_CONFIG_DIR, "common.conf")}`;
}

/**
 * Resolve the container's rootfs path from its config (`lxc.rootfs.path`),
 * falling back to the legacy `/var/lib/lxc/<name>/rootfs` location. This is the
 * single source of truth so a container whose rootfs was relocated onto a
 * dedicated storage pool is still found by every host-side write (hostname,
 * DNS, network, OS detection, apt sources).
 */
async function containerRootfsPath(name: string): Promise<string> {
  try {
    const cfg = await readConfig(name);
    const raw = getCfgValue(cfg, "lxc.rootfs.path");
    if (raw) {
      // Only a `dir:` rootfs is a plain host path we can write to directly.
      // Other backings (zfs:, btrfs:, lvm:, overlayfs:…) are mounted by LXC at
      // the legacy /var/lib/lxc/<name>/rootfs mountpoint, so we must fall back
      // to that path rather than treat the backing spec as a filesystem path.
      // A bare absolute path is the same thing (LXC detects the backing).
      const cleaned = raw.startsWith("dir:") ? raw.slice("dir:".length).trim() : raw;
      if (raw.startsWith("dir:") ? cleaned : await fs.stat(cleaned).then((st) => st.isDirectory(), () => false)) return cleaned;
    }
  } catch {
    /* fall through to legacy path */
  }
  return path.join(LXC_DIR, name, "rootfs");
}

/**
 * SÉCURITÉ — écritures host-root dans un rootfs de conteneur.
 * Le contenu du rootfs est contrôlé par le root du conteneur : il peut
 * remplacer `etc` (ou un fichier cible) par un symlink vers un chemin de
 * l'hôte, y compris pendant l'opération. Tout passe par lxcGuestFs.ts :
 * répertoires ouverts un à un sans suivre de lien et gardés ouverts.
 */
async function withRootfsDir<T>(name: string, relDir: string, fn: (dir: string) => Promise<T>): Promise<T> {
  return withGuestDir(await containerRootfsPath(name), relDir, { create: true }, fn);
}

async function writeContainerHostname(name: string, hostname = name) {
  await withRootfsDir(name, "etc", async (etc) => {
    await writeGuestFile(etc, "hostname", `${hostname}\n`);

    const fallbackHosts = "127.0.0.1\tlocalhost\n::1\tlocalhost ip6-localhost ip6-loopback\n";
    let hosts = (await readGuestRegularFile(`${etc}/hosts`)) ?? fallbackHosts;
    if (/^127\.0\.1\.1\s+/m.test(hosts)) {
      hosts = hosts.replace(/^127\.0\.1\.1\s+.*$/m, `127.0.1.1\t${hostname}`);
    } else {
      hosts = `${hosts.trimEnd()}\n127.0.1.1\t${hostname}\n`;
    }
    await writeGuestFile(etc, "hosts", hosts);
  });
}

/** Read-modify-write of a container's config: one at a time, and never half a file on disk. */
function editConfig(name: string, change: (cfg: string) => string): Promise<string> {
  return withKeyedLock(`ct-config:${name}`, async () => {
    const cfgPath = path.join(LXC_DIR, name, "config");
    const before = await fs.readFile(cfgPath, "utf8");
    const after = change(before);
    if (after !== before) await writeFileAtomic(cfgPath, after);
    return after;
  });
}

async function createContainerFromDownloadedTemplate(name: string, spec: LxcTemplateSpec) {
  const containerDir = path.join(LXC_DIR, name);
  const rootfsDir = path.join(containerDir, "rootfs");
  const cached = await ensureCachedLxcTemplate(spec);
  const metaDir = await fs.mkdtemp(path.join(os.tmpdir(), "auxinux-lxc-meta-"));

  await fs.rm(containerDir, { recursive: true, force: true }).catch(() => {});
  // Not readable by the host's users: the unpacked rootfs still holds real setuid-root files.
  await fs.mkdir(containerDir, { recursive: true, mode: 0o770 });
  await fs.mkdir(rootfsDir, { recursive: true });

  try {
    await execFileAsync("tar", ["-xJf", cached.metaPath, "-C", metaDir], { maxBuffer: 5 * 1024 * 1024 });
    await execFileAsync("tar", ["--numeric-owner", ...XATTR_ARGS, "-xJf", cached.rootfsPath, "-C", rootfsDir], { maxBuffer: 5 * 1024 * 1024 });

    let config = await readBestMetaConfig(metaDir);
    config = config
      .replace(/^lxc\.rootfs\.path\s*=.*$/gim, "")
      .replace(/^lxc\.uts\.name\s*=.*$/gim, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim();

    await fs.writeFile(
      path.join(containerDir, "config"),
      `${config}\nlxc.rootfs.path = dir:${rootfsDir}\nlxc.uts.name = ${name}\n`,
    );
    await writeContainerHostname(name, name);
  } catch (error) {
    await fs.rm(containerDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  } finally {
    await fs.rm(metaDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function interfaceExists(name: string) {
  try {
    await execFileAsync("ip", ["link", "show", "dev", name]);
    return true;
  } catch {
    return false;
  }
}

async function waitForInterface(name: string, timeoutMs = 15_000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (await interfaceExists(name)) {
      return true;
    }
    await sleep(500);
  }
  return false;
}

async function ensureLxcNetDefaults() {
  const configPath = "/etc/default/lxc-net";
  const defaults: Array<[string, string]> = [
    ["LXC_BRIDGE", '"lxcbr0"'],
    ["LXC_ADDR", '"10.0.3.1"'],
    ["LXC_NETMASK", '"255.255.255.0"'],
    ["LXC_NETWORK", '"10.0.3.0/24"'],
    ["LXC_DHCP_RANGE", '"10.0.3.2,10.0.3.254"'],
    ["LXC_DHCP_MAX", '"253"'],
  ];

  let content = await fs.readFile(configPath, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  const before = content;
  const append = (key: string, value: string) => {
    content += `${content.endsWith("\n") || !content ? "" : "\n"}${key}=${value}\n`;
  };
  if (/^USE_LXC_BRIDGE=.*$/m.test(content)) content = content.replace(/^USE_LXC_BRIDGE=.*$/m, 'USE_LXC_BRIDGE="true"');
  else append("USE_LXC_BRIDGE", '"true"');
  // The administrator's own subnet stays: resetting it to 10.0.3.0/24 because
  // the bridge was down once would cut every container with a static address.
  if (!/^LXC_[A-Z_]+=/m.test(content)) for (const [key, value] of defaults) append(key, value);
  if (content !== before) await writeFileAtomic(configPath, content);
}

async function ensureLxcBridgeReady() {
  if (await interfaceExists("lxcbr0")) {
    return;
  }

  await ensureLxcNetDefaults();
  try {
    await execFileAsync("systemctl", ["enable", "lxc-net.service"]).catch(() => {});
    await execFileAsync("systemctl", ["restart", "lxc-net.service"]);
  } catch {
    await execFileAsync("systemctl", ["start", "lxc-net.service"]).catch(() => {});
  }

  if (await waitForInterface("lxcbr0")) {
    return;
  }

  throw new Error("Bridge lxcbr0 is unavailable. Ensure lxc-net is installed and running.");
}

async function ensureVirbrBridgeReady() {
  if (await interfaceExists("virbr0")) {
    return;
  }

  await execFileAsync("virsh", ["net-autostart", "default"]).catch(() => {});
  await execFileAsync("virsh", ["net-start", "default"]).catch(() => {});

  if (await waitForInterface("virbr0")) {
    return;
  }

  throw new Error("Bridge virbr0 is unavailable. Ensure the libvirt default network is active.");
}

async function ensureHostBridgeReady(bridge: string) {
  const normalized = bridge.trim();
  if (!normalized) {
    throw new Error("A bridge name is required for LXC networking");
  }

  if (normalized === "lxcbr0") {
    await ensureLxcBridgeReady();
    return;
  }
  if (normalized === "virbr0") {
    await ensureVirbrBridgeReady();
    return;
  }
  if (!(await interfaceExists(normalized))) {
    throw new Error(`Bridge ${normalized} does not exist on the host`);
  }
}

/** Generates a random locally-administered unicast MAC address (02:xx:xx:xx:xx:xx style). */
function generateRandomMac(): string {
  // Use a cryptographically secure RNG (not Math.random) so MAC addresses are
  // unpredictable — important on shared L2 segments and to avoid collisions.
  const bytes = Array.from(randomBytes(6));
  // Set locally administered (bit 1) and clear multicast (bit 0) on the first byte
  bytes[0] = (bytes[0] & 0xfe) | 0x02;
  return bytes.map((b) => b.toString(16).padStart(2, "0")).join(":");
}

// ── OVH / off-link gateway helpers ───────────────────────────────────────────
// OVH "IP failover" addresses are routed to the host as /32 and the gateway
// (the block's .254, or the host's own bridge IP in routed mode) is OUTSIDE the
// guest's subnet. Standard "iface inet static + gateway" then fails with
// "Network is unreachable" because the kernel can't reach the gateway. The fix
// is an on-link / point-to-point route: first pin a host route to the gateway
// via the device, then add the default route through it.

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    value = (value * 256) + n;
  }
  return value >>> 0;
}

function prefixToMask(prefix: number): string {
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return [24, 16, 8, 0].map((shift) => (mask >>> shift) & 0xff).join(".");
}

/**
 * Returns true when `gateway` is reachable on-link given `ipCidr` (e.g.
 * "203.0.113.5/32"). When false, the caller must add an explicit on-link route
 * to the gateway before the default route (OVH failover / routed mode).
 */
function gatewayIsOnLink(ipCidr: string | undefined, gateway: string | undefined): boolean {
  if (!ipCidr || !gateway || gateway === "auto" || gateway === "dev") return true;
  const [ipStr, prefixStr] = ipCidr.split("/");
  const prefix = Number(prefixStr ?? "32");
  const ipInt = ipv4ToInt(ipStr);
  const gwInt = ipv4ToInt(gateway);
  if (ipInt === null || gwInt === null || !Number.isInteger(prefix)) return true;
  if (prefix >= 31) return false; // /31 and /32 can never contain a distinct gateway
  const maskInt = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (ipInt & maskInt) === (gwInt & maskInt);
}

function normalizeIpv4Cidr(value: string | undefined, defaultPrefix = 32): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || trimmed.toLowerCase() === "dhcp") return undefined;
  if (/^(?:(?:25[0-5]|2[0-4]\d|[01]?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d?\d)$/.test(trimmed)) {
    return `${trimmed}/${defaultPrefix}`;
  }
  return trimmed;
}

function replaceIfupdownEth0Config(existing: string, block: string) {
  const withoutManaged = existing.replace(
    /^\s*# AuxiNux Virtua eth0 start\s*$[\s\S]*?^\s*# AuxiNux Virtua eth0 end\s*$/gim,
    "",
  );
  const withoutEth0 = withoutManaged
    .replace(/^\s*(?:auto|allow-hotplug)\s+eth0\s*\n/gi, "")
    .replace(/^\s*iface\s+eth0\s+inet\s+\S+\s*\n(?:^[ \t].*\n?)*/gim, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const managedBlock = ["# AuxiNux Virtua eth0 start", block.trim(), "# AuxiNux Virtua eth0 end"].join("\n");
  return `${withoutEth0 ? `${withoutEth0}\n\n` : ""}${managedBlock}\n`;
}

/** Tries to read the runtime MAC that LXC actually assigned to the container interface. */
async function runtimeMac(name: string): Promise<string | null> {
  try {
    const out = await lxcCmd("lxc-attach", "-n", name, "--", "cat", "/sys/class/net/eth0/address");
    const mac = out.trim().toLowerCase();
    return /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(mac) ? mac : null;
  } catch {
    return null;
  }
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseField(text: string, field: string): string | null {
  const m = text.match(new RegExp(`^${field}:\\s*(.+)$`, "im"));
  return m ? m[1].trim() : null;
}

/**
 * Returns the best IPv4 address from `lxc-info` output.
 * lxc-info can print multiple `IP:` lines (IPv4 + IPv6).
 * We always prefer a dotted-decimal IPv4 and skip fe80:: link-local addresses.
 */
function parseContainerIP(infoText: string): string | null {
  const all = [...infoText.matchAll(/^IP:\s*(.+)$/gim)].map((m) => m[1].trim());
  return (
    all.find((ip) => /^\d{1,3}(\.\d{1,3}){3}/.test(ip)) ??
    all.find((ip) => !ip.startsWith("fe80")) ??
    null
  );
}

function normalizeState(state: string): "running" | "stopped" | "frozen" | "unknown" {
  const s = state.toLowerCase();
  if (s.includes("running")) return "running";
  if (s.includes("stopped")) return "stopped";
  if (s.includes("frozen")) return "frozen";
  return "unknown";
}

async function readConfig(name: string): Promise<string> {
  return fs.readFile(path.join(LXC_DIR, name, "config"), "utf8");
}

async function hasUsableContainer(name: string) {
  try {
    await lxcCmd("lxc-info", "-n", name);
    return true;
  } catch {
    return false;
  }
}

function stripInvalidDhcpAutoLines(cfg: string) {
  return cfg
    .replace(/^lxc\.net\.0\.ipv4\.address\s*=\s*auto\s*$/gim, "")
    .replace(/^lxc\.net\.0\.ipv4\.gateway\s*=\s*auto\s*$/gim, "")
    .replace(/^lxc\.network\.dns\.nameserver\s*=.*$/gim, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function findDirectoryContaining(root: string, needle: string): Promise<string | null> {
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const fullPath = path.join(root, entry.name);
    if (!entry.isDirectory()) continue;
    if (entry.name === needle) {
      return fullPath;
    }
    const nested = await findDirectoryContaining(fullPath, needle);
    if (nested) return nested;
  }
  return null;
}

async function findFileRecursive(root: string, matcher: (fullPath: string) => boolean): Promise<string | null> {
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const fullPath = path.join(root, entry.name);
    if (entry.isDirectory()) {
      const nested = await findFileRecursive(fullPath, matcher);
      if (nested) return nested;
      continue;
    }
    if (matcher(fullPath)) {
      return fullPath;
    }
  }
  return null;
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function sanitizeInvalidDhcpConfig(name: string) {
  const cfgPath = path.join(LXC_DIR, name, "config");
  try {
    const cfg = await fs.readFile(cfgPath, "utf8");
    const sanitized = stripInvalidDhcpAutoLines(cfg);
    if (sanitized !== cfg.trim()) {
      await writeFileAtomic(cfgPath, `${sanitized}\n`);
      return true;
    }
  } catch {}
  return false;
}

async function cleanupContainerArtifacts(name: string, keepRootfs = false) {
  try { await lxcCmd("lxc-stop", "-n", name, "-k"); } catch {}
  if (keepRootfs) {
    await fs.rm(path.join(LXC_DIR, name), { recursive: true, force: true }).catch(() => {});
    return;
  }
  try { await lxcCmd("lxc-destroy", "-n", name); } catch {}
  // If the rootfs was relocated onto a storage pool, lxc-destroy normally removes
  // it (it reads lxc.rootfs.path), but a failed destroy leaves it behind. Read the
  // config first and remove the relocated rootfs explicitly so no orphan data
  // stays on the pool. Only paths OUTSIDE /var/lib/lxc are treated as relocated.
  try {
    const cfg = await readConfig(name);
    const raw = getCfgValue(cfg, "lxc.rootfs.path");
    // Only a `dir:` rootfs is a real host path we relocated; other backings
    // (zfs:, btrfs:, …) are managed by LXC itself and must not be rm'd here.
    const rootfs = raw?.startsWith("dir:") ? path.resolve(raw.slice("dir:".length).trim()) : undefined;
    // Only a Virtua-relocated rootfs (<pool>/<name>/rootfs) is removed here —
    // the parent is removed only when empty (it used to be rm -rf'd) —
    // never a system directory a tampered config could point at.
    if (rootfs && !rootfs.startsWith(`${LXC_DIR}${path.sep}`)
      && path.basename(rootfs) === "rootfs"
      && !isProtectedHostDir(rootfs) && !isProtectedHostDir(path.dirname(rootfs))) {
      await fs.rm(rootfs, { recursive: true, force: true }).catch(() => {});
      // Also remove the pool container dir (<pool>/<name>) — only if now empty.
      await fs.rmdir(path.dirname(rootfs)).catch(() => {});
    }
  } catch {}
  await fs.rm(path.join(LXC_DIR, name), { recursive: true, force: true }).catch(() => {});
}

function getCfgValue(cfg: string, key: string): string | null {
  const matches = [...cfg.matchAll(new RegExp(`^${key.replace(/\./g, "\\.")}\\s*=\\s*(.+)$`, "img"))];
  if (matches.length === 0) return null;
  return matches[matches.length - 1][1].trim();
}

async function getHostDnsServers() {
  try {
    const resolvConf = await fs.readFile("/etc/resolv.conf", "utf8");
    const servers = resolvConf
      .split("\n")
      .map((line) => line.match(/^\s*nameserver\s+(\S+)\s*$/)?.[1] ?? null)
      .filter((value): value is string => !!value)
      .filter((value) => !value.startsWith("127.") && value !== "::1");
    return [...new Set(servers)];
  } catch {
    return [];
  }
}

async function readContainerDns(name: string) {
  // Through the guarded reader: with a FIFO in place of resolv.conf a plain
  // read blocked one of Node's four I/O threads per poll, i.e. the whole runner.
  const resolvConf = await readGuestFile(await containerRootfsPath(name), "etc", "resolv.conf") ?? "";
  return resolvConf
    .split("\n")
    .map((line) => line.match(/^\s*nameserver\s+(\S+)\s*$/)?.[1] ?? null)
    .filter((value): value is string => !!value);
}

async function writeContainerDns(name: string, dnsServers?: string[]) {
  // N'accepte que des adresses IP littérales : évite l'injection de directives
  // arbitraires dans resolv.conf via une entrée contenant espace/nouvelle ligne.
  const requested = (dnsServers ?? []).map((server) => String(server).trim()).filter((server) => net.isIP(server) !== 0);
  const effectiveDns = (requested.length > 0 ? requested : await getHostDnsServers()).filter((server) => net.isIP(server) !== 0);
  if (effectiveDns.length === 0) return;

  const content = `${effectiveDns.map((server) => `nameserver ${server}`).join("\n")}\n`;
  // writeGuestFile retire un éventuel symlink (ex: stub systemd-resolved) avant d'écrire.
  await withRootfsDir(name, "etc", (etc) => writeGuestFile(etc, "resolv.conf", content));
}

/**
 * Writes network configuration files directly into the container rootfs so that
 * every major init system (systemd-networkd, NetworkManager, ifupdown) will
 * automatically configure eth0 via DHCP (or static) on first boot — regardless
 * of whether the distro is Fedora, Debian, Ubuntu, Alpine, etc.
 */
// Stable UUID shared by every eth0 profile we write (keyfile + ifcfg).
// Same UUID → NM sees ONE connection, not two competing auto-connect profiles.
const ETH0_CONN_UUID = "00000000-0000-4000-a000-000000000001";

/** Maps a Debian release (version or codename) to its apt suite codename. */
function debianSuite(release: string): string | null {
  const r = release.trim().toLowerCase();
  const byVersion: Record<string, string> = { "11": "bullseye", "12": "bookworm", "13": "trixie", "14": "forky" };
  if (byVersion[r]) return byVersion[r];
  if (["bullseye", "bookworm", "trixie", "forky", "sid"].includes(r)) return r;
  return null;
}

/**
 * Replaces the container's apt sources with the AuxiNux DEB mirror and adds the
 * VIRTUA KERNEL repo. Debian only — the DEB mirror is a full Debian archive
 * (dists/<suite>, pool/). The kernel repo is treated as a flat, trusted repo
 * ("deb [trusted=yes] URL ./"), suitable for an unsigned single-component repo.
 */
async function overwriteAptSources(name: string, dist: string, release: string, debRepoUrl?: string, kernelRepoUrl?: string): Promise<void> {
  if (dist.trim().toLowerCase() !== "debian") return; // only Debian is supported for now
  const suite = debianSuite(release);
  if (!debRepoUrl || !suite) return;
  const writeSource = (relDir: string, file: string, content: string) => withRootfsDir(name, relDir, (dir) => writeGuestFile(dir, file, content));

  const base = debRepoUrl.replace(/\/*$/, "/");
  const components = "main contrib non-free non-free-firmware";
  const sources = [
    "# Managed by AuxiNux Virtua",
    `deb ${base} ${suite} ${components}`,
    `deb ${base} ${suite}-updates ${components}`,
    "",
  ].join("\n");
  await writeSource("etc/apt", "sources.list", sources);

  // Debian 12+ may also ship a deb822 file that would shadow sources.list — clear it.
  await writeSource("etc/apt/sources.list.d", "debian.sources", "").catch(() => {});

  if (kernelRepoUrl) {
    // Flat, unsigned repo: "deb [trusted=yes] <url> ./" (no trailing slash on URL).
    const kbase = kernelRepoUrl.replace(/\/+$/, "");
    await writeSource(
      "etc/apt/sources.list.d",
      "virtua-kernel.list",
      `# Managed by AuxiNux Virtua\ndeb [trusted=yes] ${kbase} ./\n`,
    ).catch(() => {});
  }
}

async function configureContainerNetwork(name: string, ipv4?: string, gateway?: string) {
  // Écritures best-effort (comme avant), mais via les helpers anti-symlink :
  // si un répertoire du rootfs est un symlink, on n'écrit simplement pas.
  const tryWriteRootfs = async (relDir: string, fileName: string, content: string, mode?: number) => {
    try {
      await withRootfsDir(name, relDir, (dir) => writeGuestFile(dir, fileName, content, mode));
    } catch { /* best-effort */ }
  };
  const normalizedIpv4 = normalizeIpv4Cidr(ipv4);
  const isDhcp = !normalizedIpv4;
  // When the gateway is outside the guest's subnet (OVH "IP failover" uses /32
  // addresses whose gateway is the block's .254 or the host bridge IP), it is
  // NOT reachable on-link. We then emit explicit on-link / point-to-point routes
  // for each init system instead of a plain default gateway.
  const onLink = gatewayIsOnLink(normalizedIpv4, gateway);

  // ── 1. NetworkManager global conf.d ───────────────────────────────────────
  // CRITICAL: "[main] managed=true" is NOT a valid NM key — NM silently ignores
  // it. The correct keys are:
  //   plugins=keyfile,ifcfg-rh  → read both profile formats (Fedora ≤35 uses
  //                               ifcfg-rh; Fedora ≥36 / Debian use keyfile)
  //   no-auto-default=           → empty means ALL interfaces get auto-default
  //                               DHCP, overriding any "no-auto-default=eth0"
  //                               in the template's NetworkManager.conf
  //   [connectivity] enabled=0  → disable portal-check to avoid NM stalling
  await tryWriteRootfs(
    "etc/NetworkManager/conf.d",
    "auxinux.conf",
    "[main]\nplugins=keyfile,ifcfg-rh\nno-auto-default=\n\n[connectivity]\nenabled=0\n",
  );

  // ── 2. NetworkManager keyfile (Fedora ≥36, Debian/Ubuntu with NM) ─────────
  // [ipv6] method=disabled: avoids 30-second RA-timeout stall before IPv4 is
  // considered "done", which was causing the container to stay IPv6-only.
  const nmContent = isDhcp
    ? [
        "[connection]", `id=eth0`, `uuid=${ETH0_CONN_UUID}`,
        "type=ethernet", "interface-name=eth0", "autoconnect=true",
        "", "[ethernet]",
        "", "[ipv4]", "method=auto",
        "", "[ipv6]", "method=disabled",
      ].join("\n") + "\n"
    : [
        "[connection]", `id=eth0`, `uuid=${ETH0_CONN_UUID}`,
        "type=ethernet", "interface-name=eth0", "autoconnect=true",
        "", "[ethernet]",
        "", "[ipv4]", "method=manual",
        // On-link gateway → inline gateway. Off-link (OVH failover) → omit the
        // inline gateway and add an explicit on-link default route instead.
        gateway && onLink ? `address1=${normalizedIpv4},${gateway}` : `address1=${normalizedIpv4}`,
        ...(gateway && !onLink ? [`route1=0.0.0.0/0,${gateway}`, "route1_options=onlink=true"] : []),
        "", "[ipv6]", "method=disabled",
      ].join("\n") + "\n";
  await tryWriteRootfs("etc/NetworkManager/system-connections", "eth0.nmconnection", nmContent, 0o600);

  // ── 3. ifcfg (Fedora ≤35, RHEL 8, CentOS — same UUID → NM deduplicates) ──
  // Without the shared UUID, NM would load BOTH this ifcfg AND the keyfile
  // above as two separate auto-connect profiles → race condition → DHCP fails.
  const ifcfgLines = isDhcp
    ? [
        "DEVICE=eth0", "TYPE=Ethernet", `UUID=${ETH0_CONN_UUID}`,
        "BOOTPROTO=dhcp", "ONBOOT=yes", "NM_CONTROLLED=yes", "IPV6INIT=no",
      ]
    : [
        "DEVICE=eth0", "TYPE=Ethernet", `UUID=${ETH0_CONN_UUID}`,
        "BOOTPROTO=none", "ONBOOT=yes", "NM_CONTROLLED=yes",
        `IPADDR=${normalizedIpv4?.split("/")[0] ?? ""}`,
        `PREFIX=${normalizedIpv4?.split("/")[1] ?? "24"}`,
        gateway && onLink ? `GATEWAY=${gateway}` : null,
        "IPV6INIT=no",
      ].filter(Boolean) as string[];
  try {
    await withRootfsDir(name, "etc/sysconfig/network-scripts", async (dir) => {
      await writeGuestFile(dir, "ifcfg-eth0", ifcfgLines.join("\n") + "\n");
      if (!isDhcp && gateway && !onLink) {
        await writeGuestFile(dir, "route-eth0", `${gateway}/32 dev eth0\ndefault via ${gateway} dev eth0\n`);
      } else {
        await fs.rm(`${dir}/route-eth0`, { force: true }).catch(() => {});
      }
    });
  } catch { /* best-effort */ }

  // ── 4. ifupdown (Debian/Ubuntu without NM, Alpine) ────────────────────────
  // For OVH "IP failover" the address is a /32 and the gateway is OUTSIDE the
  // guest subnet. A plain "gateway X" then fails ("Network is unreachable"), so
  // when the gateway is off-link we add a point-to-point route to the gateway
  // first, then the default route through it.
  let block: string;
  if (isDhcp) {
    block = "auto eth0\niface eth0 inet dhcp\n";
  } else {
    const addr = normalizedIpv4?.split("/")[0] ?? "";
    const prefix = normalizedIpv4?.split("/")[1] ?? "24";
    const netmask = prefixToMask(Number(prefix) || 24);
    const lines = [
      "auto eth0", "iface eth0 inet static",
      `    address ${addr}`,
      `    netmask ${netmask}`,
    ];
    if (gateway) {
      if (onLink) {
        lines.push(`    gateway ${gateway}`);
      } else {
        // off-link gateway (OVH failover): point-to-point route then default
        lines.push(`    post-up ip route add ${gateway} dev eth0`);
        lines.push(`    post-up ip route add default via ${gateway} dev eth0`);
        lines.push(`    pre-down ip route del default via ${gateway} dev eth0`);
        lines.push(`    pre-down ip route del ${gateway} dev eth0`);
      }
    }
    block = lines.join("\n") + "\n";
  }
  try {
    await withRootfsDir(name, "etc/network", async (dir) => {
      const existingIfaces = (await readGuestRegularFile(`${dir}/interfaces`)) ?? "";
      await writeGuestFile(dir, "interfaces", replaceIfupdownEth0Config(existingIfaces, block));
    });
  } catch { /* best-effort */ }

  // ── 5. systemd-networkd (Ubuntu Server / Debian without NM) ──────────────
  // DHCP=ipv4 (not "yes") + IPv6AcceptRA=no → only request IPv4.
  // NM always takes priority over networkd for interfaces it has a profile for,
  // so this file is a no-op on Fedora/NM containers.
  let networkdContent: string;
  if (isDhcp) {
    networkdContent = "[Match]\nName=eth0\n\n[Network]\nDHCP=ipv4\nIPv6AcceptRA=no\n";
  } else {
    const lines = ["[Match]", "Name=eth0", "", "[Network]", `Address=${normalizedIpv4}`];
    if (gateway) {
      if (onLink) {
        lines.push(`Gateway=${gateway}`);
      } else {
        // off-link gateway (OVH failover): on-link route to gw, then default via gw
        lines.push("", "[Route]", `Destination=${gateway}/32`, "Scope=link");
        lines.push("", "[Route]", `Gateway=${gateway}`, "GatewayOnLink=yes");
      }
    }
    networkdContent = lines.join("\n") + "\n";
  }
  await tryWriteRootfs("etc/systemd/network", "10-eth0.network", networkdContent);

  // ── 6. netplan (Ubuntu 20.04+ Server) ─────────────────────────────────────
  let netplanContent: string;
  if (isDhcp) {
    netplanContent = "network:\n  version: 2\n  ethernets:\n    eth0:\n      dhcp4: true\n      dhcp6: false\n";
  } else {
    let routes = "";
    if (gateway) {
      if (onLink) {
        routes = `      routes:\n        - to: default\n          via: ${gateway}\n`;
      } else {
        // off-link gateway (OVH failover): on-link route to gw, then default on-link
        routes =
          `      routes:\n` +
          `        - to: ${gateway}/32\n          scope: link\n` +
          `        - to: default\n          via: ${gateway}\n          on-link: true\n`;
      }
    }
    netplanContent = `network:\n  version: 2\n  ethernets:\n    eth0:\n      dhcp4: false\n      addresses:\n        - ${normalizedIpv4}\n${routes}`;
  }
  await tryWriteRootfs("etc/netplan", "10-eth0.yaml", netplanContent);

  // ── 7. Boot-time fallback for DHCP inside systemd-based containers ───────
  try {
    const removeFrom = (relDir: string, file: string) => withRootfsDir(name, relDir, (dir) => fs.rm(`${dir}/${file}`, { force: true })).catch(() => {});

    if (isDhcp) {
      await withRootfsDir(name, "usr/local/sbin", (dir) => writeGuestFile(dir, "auxinux-eth0-bootstrap.sh", `#!/bin/sh
set -eu
[ -e /sys/class/net/eth0 ] || exit 0
ip link set eth0 up || true
if ip -4 -o addr show dev eth0 scope global | grep -q . 2>/dev/null; then
  exit 0
fi
if command -v nmcli >/dev/null 2>&1; then
  nmcli connection up eth0 >/dev/null 2>&1 || nmcli dev connect eth0 >/dev/null 2>&1 || true
fi
if ip -4 -o addr show dev eth0 scope global | grep -q . 2>/dev/null; then
  exit 0
fi
if command -v networkctl >/dev/null 2>&1; then
  networkctl reload >/dev/null 2>&1 || true
  networkctl renew eth0 >/dev/null 2>&1 || true
fi
if ip -4 -o addr show dev eth0 scope global | grep -q . 2>/dev/null; then
  exit 0
fi
if command -v dhclient >/dev/null 2>&1; then
  dhclient -4 -1 eth0 >/dev/null 2>&1 || true
fi
if ip -4 -o addr show dev eth0 scope global | grep -q . 2>/dev/null; then
  exit 0
fi
if command -v udhcpc >/dev/null 2>&1; then
  udhcpc -i eth0 -q -n >/dev/null 2>&1 || true
fi
exit 0
`, 0o755));
      await withRootfsDir(name, "etc/systemd/system", (dir) => writeGuestFile(dir, "auxinux-eth0-bootstrap.service", `[Unit]
Description=AuxiNux LXC eth0 DHCP bootstrap
After=network-pre.target
Wants=network-pre.target

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/auxinux-eth0-bootstrap.sh
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
`));
      await withRootfsDir(name, "etc/systemd/system/multi-user.target.wants", async (dir) => {
        await fs.rm(`${dir}/auxinux-eth0-bootstrap.service`, { force: true });
        await fs.symlink("../auxinux-eth0-bootstrap.service", `${dir}/auxinux-eth0-bootstrap.service`);
      }).catch(() => {});
    } else {
      await removeFrom("etc/systemd/system/multi-user.target.wants", "auxinux-eth0-bootstrap.service");
      await removeFrom("etc/systemd/system", "auxinux-eth0-bootstrap.service");
      await removeFrom("usr/local/sbin", "auxinux-eth0-bootstrap.sh");
    }
  } catch { /* best-effort */ }
}

/**
 * Written for a Proxmox container restored with a manual network: its own
 * network files must survive every start, until an address is set in Virtua.
 */
const MANUAL_NETWORK_MARK = "# auxinux.net manual";
const isManualNetwork = (cfg: string) => /^#\s*auxinux\.net\s+manual\s*$/im.test(cfg);
const dropManualNetworkMark = (cfg: string) => cfg.replace(/^#\s*auxinux\.net\s+manual[ \t]*\n?/gim, "");

function parseContainerConfig(cfg: string) {
  const cpuMax = getCfgValue(cfg, "lxc.cgroup2.cpu.max");
  const cpuQuota = cpuMax?.split(/\s+/)[0];
  const cpus = cpuQuota && cpuQuota !== "max" ? Math.max(1, Math.round(parseInt(cpuQuota, 10) / 100000)) : 1;

  const memMax = getCfgValue(cfg, "lxc.cgroup2.memory.max");
  const memoryMiB = memMax && memMax !== "max" ? parseInt(memMax.replace(/[^\d]/g, ""), 10) || 512 : 512;

  const diskOpt = getCfgValue(cfg, "lxc.rootfs.options") ?? "";
  const diskGb = parseInt(diskOpt.match(/size=(\d+)G/i)?.[1] ?? "8", 10);

  const ipv4 = getCfgValue(cfg, "lxc.net.0.ipv4.address");
  const ipAddress = ipv4 && ipv4 !== "auto" ? ipv4 : undefined;
  const gateway = getCfgValue(cfg, "lxc.net.0.ipv4.gateway");
  const bridge = getCfgValue(cfg, "lxc.net.0.link") ?? "lxcbr0";
  const macAddress = getCfgValue(cfg, "lxc.net.0.hwaddr") ?? undefined;
  const autostart = getCfgValue(cfg, "lxc.start.auto") === "1";
  const usbDevices = parseLxcUsbDevices(cfg);
  const gpuDevices = parseLxcGpuDevices(cfg);
  const arch = getCfgValue(cfg, "lxc.arch") ?? "amd64";
  const unprivileged = parseIdmap(cfg) !== null;

  return {
    unprivileged,
    cpus,
    memoryMiB,
    memoryMb: memoryMiB,
    diskGb,
    rootfsSizeGb: diskGb,
    arch,
    ipAddress,
    gateway: gateway && gateway !== "auto" ? gateway : undefined,
    bridge,
    macAddress,
    usbDevices,
    gpuDevices,
    autostart,
  };
}

// ── Multi-NIC management (lxc.net.0, lxc.net.1, …) ──────────────────────────
interface LxcNic {
  index: number;
  type: string;       // veth, macvlan, …
  link: string;       // host bridge
  flags: string;      // up
  hwaddr?: string;    // MAC
  ipv4?: string;      // CIDR or undefined (DHCP)
  ipv4Gateway?: string;
  name?: string;      // in-guest interface name (eth0, eth1, …)
  extra?: string[];   // other "key = value" settings (mtu, ipv6…), kept as they are
}
const LXC_NIC_KEYS = new Set(["type", "link", "flags", "hwaddr", "ipv4.address", "ipv4.gateway", "name"]);

/** Parse every lxc.net.N.* block from a container config into ordered NICs. */
function parseLxcNics(cfg: string): LxcNic[] {
  const indices = new Set<number>();
  for (const m of cfg.matchAll(/^\s*lxc\.net\.(\d+)\./gim)) indices.add(parseInt(m[1], 10));
  const nics: LxcNic[] = [];
  for (const i of [...indices].sort((a, b) => a - b)) {
    const get = (k: string) => getCfgValue(cfg, `lxc.net.${i}.${k}`);
    const ipv4 = get("ipv4.address");
    const gw = get("ipv4.gateway");
    const extra = [...cfg.matchAll(new RegExp(`^[ \\t]*lxc\\.net\\.${i}\\.([a-z0-9_.]+)[ \\t]*=[ \\t]*(.*)$`, "gim"))]
      .filter((m) => !LXC_NIC_KEYS.has(m[1].toLowerCase())).map((m) => `${m[1]} = ${m[2].trim()}`);
    nics.push({
      index: i,
      type: get("type") ?? "veth",
      link: get("link") ?? "lxcbr0",
      flags: get("flags") ?? "up",
      hwaddr: get("hwaddr") ?? undefined,
      ipv4: ipv4 && ipv4 !== "auto" ? ipv4 : undefined,
      ipv4Gateway: gw && gw !== "auto" ? gw : undefined,
      name: get("name") ?? undefined,
      ...(extra.length > 0 ? { extra } : {}),
    });
  }
  return nics;
}

function renderLxcNic(i: number, nic: LxcNic): string {
  const lines = [
    `lxc.net.${i}.type = ${nic.type || "veth"}`,
    `lxc.net.${i}.link = ${nic.link}`,
    `lxc.net.${i}.flags = ${nic.flags || "up"}`,
  ];
  if (nic.name) lines.push(`lxc.net.${i}.name = ${nic.name}`);
  if (nic.hwaddr) lines.push(`lxc.net.${i}.hwaddr = ${nic.hwaddr}`);
  if (nic.ipv4) {
    lines.push(`lxc.net.${i}.ipv4.address = ${nic.ipv4}`);
    // The PRIMARY NIC's gateway is kept verbatim: it is metadata read back by
    // parseContainerConfig() and fed to configureContainerNetwork() to build the
    // guest's default route — including the OFF-LINK OVH failover case, which the
    // guest handles with an on-link route. Stripping it would leave the guest
    // with no default route after a restart.
    //
    // SECONDARY NICs get NO gateway: a second gateway would be an off-link /32
    // route that LXC can't set up at start (silently dropping the whole
    // interface), and would also create a default-route conflict with eth0.
    if (i === 0) {
      lines.push(`lxc.net.${i}.ipv4.gateway = ${nic.ipv4Gateway ?? "auto"}`);
    }
  }
  // Dropping these would e.g. put a container restored from Proxmox back to
  // MTU 1500 on a jumbo/VXLAN bridge the day another card is added.
  for (const setting of nic.extra ?? []) lines.push(`lxc.net.${i}.${setting}`);
  return lines.join("\n");
}

/** Change the NIC list; ALL net.* lines are rewritten as a contiguous (0..n-1) set. */
async function editLxcNics(name: string, change: (nics: LxcNic[]) => LxcNic[]): Promise<void> {
  await editConfig(name, (cfg) => {
    const nics = change(parseLxcNics(cfg));
    const rest = cfg.replace(/^\s*lxc\.net\.\d+\..*$/gim, "").replace(/\n{3,}/g, "\n\n").trim();
    return `${rest}\n${nics.map((n, idx) => renderLxcNic(idx, n)).join("\n")}\n`;
  });
}

async function listLxcNics(name: string) {
  const cfg = await readConfig(name);
  return parseLxcNics(cfg).map(({ extra: _extra, ...n }, idx) => ({ ...n, index: idx, primary: idx === 0 }));
}

async function addLxcNic(p: Record<string, unknown>) {
  const name = p.name as string;
  const link = ((p.bridge as string) || "lxcbr0").trim();
  // Secondary NICs are internal LAN interfaces: a bare IP defaults to /24 (a
  // connected subnet) rather than /32, so the guest can actually reach its peers.
  const ipv4 = normalizeIpv4Cidr(p.ipv4 as string | undefined, 24);
  const gateway = (p.ipv4Gateway as string | undefined)?.trim() || undefined;
  const hwaddr = (p.macAddress as string | undefined)?.trim() || generateRandomMac();
  await ensureHostBridgeReady(link);
  let index = 0;
  await editLxcNics(name, (nics) => {
    index = nics.length;
    return [...nics, { index, type: "veth", link, flags: "up", hwaddr, ipv4: ipv4 || undefined, ipv4Gateway: gateway }];
  });
  return { ok: true, index };
}

async function updateLxcNic(p: Record<string, unknown>) {
  const name = p.name as string;
  const index = p.index as number;
  const bridge = p.bridge === undefined ? "" : String(p.bridge).trim();
  if (bridge) await ensureHostBridgeReady(bridge);
  await editLxcNics(name, (nics) => {
    const nic = nics.find((n) => n.index === index);
    if (!nic) throw new Error(`Network interface #${index} not found`);
    if (bridge) nic.link = bridge;
    if (p.macAddress !== undefined) nic.hwaddr = String(p.macAddress).trim() || undefined;
    if (p.ipv4 !== undefined) nic.ipv4 = normalizeIpv4Cidr(p.ipv4 as string | undefined, 24) || undefined;
    if (p.ipv4Gateway !== undefined) nic.ipv4Gateway = String(p.ipv4Gateway).trim() || undefined;
    return nics;
  });
  return { ok: true };
}

async function deleteLxcNic(name: string, index: number) {
  if (index === 0) throw new Error("The primary network interface (#0) cannot be removed");
  await editLxcNics(name, (nics) => {
    if (!nics.some((n) => n.index === index)) throw new Error(`Network interface #${index} not found`);
    return nics.filter((n) => n.index !== index); // re-indexes contiguously
  });
  return { ok: true };
}

// Reads the guest OS name from the container's rootfs os-release (best-effort).
async function readContainerOs(name: string): Promise<string | undefined> {
  const rootfs = await containerRootfsPath(name);
  // /etc/os-release is a symlink to ../usr/lib/os-release on most distributions.
  const content = await readGuestFile(rootfs, "etc", "os-release") ?? await readGuestFile(rootfs, "usr/lib", "os-release");
  if (!content) return undefined;
  const pretty = content.match(/^PRETTY_NAME\s*=\s*"?(.+?)"?\s*$/im)?.[1];
  const nameMatch = content.match(/^NAME\s*=\s*"?(.+?)"?\s*$/im)?.[1];
  return pretty ?? nameMatch ?? undefined;
}

interface ContainerRuntime {
  state: ReturnType<typeof normalizeState>;
  pid?: number;
  ip?: string;
}

/** Init pid of the running containers, with its start time: stats need no process while it lives. */
const initPids = new Map<string, { pid: number; startTicks: number }>();

async function rememberInitPid(name: string, pid: number | undefined): Promise<void> {
  const startTicks = pid ? await processStartTicks(pid) : undefined;
  if (pid && startTicks !== undefined) initPids.set(name, { pid, startTicks });
  else initPids.delete(name);
}

/** One line per container: `web1 RUNNING 4242 10.0.3.5, 172.17.0.1 fd00::5`. */
export function parseLxcLs(out: string): Map<string, ContainerRuntime> {
  const runtimes = new Map<string, ContainerRuntime>();
  for (const line of out.split("\n").slice(1)) {
    const [name, state, pid, ipv4, ipv6] = line.trim().replace(/,\s+/g, ",").split(/\s+/);
    if (!name || !state) continue;
    const ips = [ipv4, ipv6].flatMap((list) => (list && list !== "-" ? list.split(",") : []));
    runtimes.set(name, {
      state: normalizeState(state),
      pid: Number(pid) > 0 ? Number(pid) : undefined,
      ip: parseContainerIP(ips.map((ip) => `IP: ${ip}`).join("\n")) ?? undefined,
    });
  }
  return runtimes;
}

/** State, init pid and address of every container, in one process. */
async function containerRuntimes(): Promise<Map<string, ContainerRuntime>> {
  return reads.get("runtimes", READ_TTL_MS, async () => {
    const runtimes = parseLxcLs(await lxcCmd("lxc-ls", "--fancy", "--fancy-format", "NAME,STATE,PID,IPV4,IPV6"));
    await Promise.all([...runtimes].map(([name, runtime]) => rememberInitPid(name, runtime.pid)));
    return runtimes;
  });
}

/** Containers on disk, including those whose config LXC cannot read any more (lxc-ls hides them). */
async function definedContainers(): Promise<string[]> {
  const entries = await fs.readdir(LXC_DIR, { withFileTypes: true }).catch(() => []);
  const names = await Promise.all(entries
    .filter((entry) => entry.isDirectory() && LXC_NAME_RE.test(entry.name))
    .map((entry) => fs.access(path.join(LXC_DIR, entry.name, "config")).then(() => entry.name, () => "")));
  return names.filter(Boolean);
}

async function describeContainer(name: string, runtime: ContainerRuntime) {
  const parsed = parseContainerConfig(await readConfig(name));
  // The config decides the MAC at every start. The one seen inside the guest
  // is only asked for when the config has none: a guest changing its own MAC
  // must not rewrite the host's config, nor undo a change made in the UI.
  let macAddress = parsed.macAddress;
  if (runtime.state === "running" && !/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(macAddress ?? "")) {
    const liveMac = await runtimeMac(name);
    if (liveMac) {
      macAddress = liveMac;
      await editConfig(name, (cfg) => (/^lxc\.net\.0\.hwaddr\s*=/im.test(cfg)
        ? cfg.replace(/^lxc\.net\.0\.hwaddr\s*=.*$/im, `lxc.net.0.hwaddr = ${liveMac}`)
        : `${cfg.trimEnd()}\nlxc.net.0.hwaddr = ${liveMac}\n`)).catch(() => {});
    }
  }
  const [dns, os] = await Promise.all([readContainerDns(name), readContainerOs(name)]);
  return {
    name,
    state: runtime.state,
    ...parsed,
    os,
    ipAddress: runtime.ip ?? parsed.ipAddress,
    macAddress,
    dns,
  };
}

async function listContainers() {
  const [runtimes, defined] = await Promise.all([
    containerRuntimes().catch((error) => {
      console.error("[lxc] lxc-ls failed:", errorMessage(error));
      return new Map<string, ContainerRuntime>();
    }),
    definedContainers(),
  ]);
  const names = [...new Set([...runtimes.keys(), ...defined])].sort();
  return Promise.all(names.map(async (name) => {
    try {
      return await describeContainer(name, runtimes.get(name) ?? { state: "unknown" });
    } catch {
      return {
        name,
        state: "unknown",
        cpus: 1,
        memoryMiB: 512,
        diskGb: 8,
        autostart: false,
      };
    }
  }));
}

// ── Unprivileged containers ────────────────────────────────────────────────
/**
 * Bring a stopped container to the unprivileged layout: config idmap at root's
 * subordinate range and a rootfs owned by the shifted ids. Handles a privileged
 * container (ids 0..65535), a rootfs mapped at another base (archive from
 * another host) and a config that already has the idmap over a rootfs that was
 * extracted as host root. Re-running it is a no-op.
 */
async function ensureUnprivileged(name: string): Promise<{ converted: boolean; changedFiles: number }> {
  const base = await ensureRootSubIds();
  const containerDir = path.join(LXC_DIR, name);
  const cfgPath = path.join(containerDir, "config");
  const cfg = await fs.readFile(cfgPath, "utf8");
  const current = parseIdmap(cfg);
  const rootfs = await containerRootfsPath(name);
  const rootfsReady = await fs.lstat(path.join(rootfs, "etc")).then((st) => st.isDirectory(), () => false);
  const rootStat = await fs.lstat(rootfs).catch(() => null);

  let from: { uid: number; gid: number } | null;
  if (current && current.uidBase === base && current.gidBase === base) {
    // Mapped already. A rootfs still owned by host root came from an extraction
    // done outside the namespace (direct downloader, restore): shift it.
    from = rootfsReady && rootStat && rootStat.uid === 0 ? { uid: 0, gid: 0 } : null;
    if (!from) return { converted: false, changedFiles: 0 };
  } else {
    if (!rootfsReady) {
      // A non-directory backing (ZFS, LVM…) is only mounted while the container
      // runs: there is nothing here to shift, and a config-only switch would
      // leave a rootfs container root cannot read.
      throw Object.assign(new Error(`Root filesystem of ${name} is not reachable at ${rootfs}; cannot convert it to unprivileged`), { code: "ROOTFS_UNREACHABLE" });
    }
    from = current ? { uid: current.uidBase, gid: current.gidBase } : { uid: 0, gid: 0 };
  }

  const caps = await listFileCaps(rootfs);
  const shifted = await shiftOwnership(rootfs, from, { uid: base, gid: base }, IDMAP_SIZE);
  let include = path.join(LXC_TEMPLATE_CONFIG_DIR, "userns.conf");
  for (const candidate of usernsIncludeFor(cfg, LXC_TEMPLATE_CONFIG_DIR)) {
    if (await fs.access(candidate).then(() => true, () => false)) { include = candidate; break; }
  }
  await writeFileAtomic(cfgPath, applyUnprivilegedConfig(cfg, base, include));
  // Container root must be able to reach its rootfs through the container
  // directory (lxc-create sets the same ownership, mode 0770).
  await fs.lchown(containerDir, base, base).catch(() => {});
  await restoreFileCaps(caps, base);
  return { converted: true, changedFiles: shifted.changed };
}

async function makeContainerUnprivileged(name: string) {
  validateSafePart(name, "name");
  if (!(await hasUsableContainer(name))) {
    throw Object.assign(new Error(`LXC container ${name} not found`), { code: "NOT_FOUND" });
  }
  const state = (await lxcCmd("lxc-info", "-n", name, "-sH").catch(() => "")).trim().toUpperCase();
  if (state && state !== "STOPPED") {
    throw Object.assign(new Error("Stop the container before converting it to unprivileged"), { code: "NOT_STOPPED" });
  }
  const result = await ensureUnprivileged(name);
  return { ok: true, name, ...result };
}

/** /etc/lxc/default.conf + the idmap, for `lxc-create -f`. */
async function unprivilegedCreateConfig(base: number): Promise<string> {
  const defaults = await fs.readFile("/etc/lxc/default.conf", "utf8").catch(() => "");
  const kept = defaults.replace(/^\s*lxc\.(?:idmap|id_map)\s*=.*$/gim, "").trim();
  return `${kept ? `${kept}\n` : ""}lxc.idmap = u 0 ${base} ${IDMAP_SIZE}\nlxc.idmap = g 0 ${base} ${IDMAP_SIZE}\n`;
}

/** Through stdin: on a command line the password is readable by every user of the host (ps). */
function setContainerRootPassword(name: string, password: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = execFile("lxc-attach", ["-n", name, "--", "sh", "-lc", "chpasswd"], { timeout: LXC_ATTACH_TIMEOUT_MS, killSignal: "SIGKILL" }, (error, _stdout, stderr) => {
      if (error) reject(new Error(`Could not set the root password of ${name}: ${stderr.trim() || error.message}`));
      else resolve();
    });
    child.stdin?.on("error", () => { /* reported by the exit code */ });
    child.stdin?.end(`root:${password}\n`);
  });
}

async function createContainer(p: Record<string, unknown>) {
  const name = p.name as string;
  const template = normalizeTemplateSpec(p.dist, p.release, p.arch, p.variant);
  const { dist, release, arch, variant } = template;
  const password = p.password;
  if (typeof password !== "string" || !password) throw new Error("A root password is required");
  const cpuCores = (p.cpuCores as number) ?? 1;
  const memoryMb = (p.memoryMb as number) ?? 512;
  const diskGb = (p.diskGb as number) ?? 8;
  const bridge = (p.bridge as string) ?? "lxcbr0";
  const overwriteSources = (p.overwriteSources as boolean | undefined) ?? false;
  const debRepoUrl = (p.debRepoUrl as string | undefined)?.trim() || undefined;
  const kernelRepoUrl = (p.kernelRepoUrl as string | undefined)?.trim() || undefined;
  const macAddress = (p.macAddress as string | undefined)?.trim() || undefined;
  const ipv4 = normalizeIpv4Cidr(p.ipv4 as string | undefined);
  const gateway = (p.ipv4Gateway as string | undefined)?.trim() || undefined;
  const dns = (p.dnsServers as string[]) ?? [];
  const autostart = (p.autostart as boolean) ?? false;
  const nesting = (p.nesting as boolean | undefined) ?? false;
  // Optional storage pool path (already resolved by the API from the pool name).
  // When set, the container's rootfs is relocated there so its data lives on the
  // dedicated pool instead of the boot disk. The config stays in /var/lib/lxc.
  const storagePoolPath = (p.storagePool as string | undefined)?.trim() || undefined;
  if (storagePoolPath && !path.isAbsolute(storagePoolPath)) {
    throw new Error("Invalid storagePool: must be an absolute path");
  }
  const containerDir = path.join(LXC_DIR, name);

  await ensureHostBridgeReady(bridge);

  // The lxc-download template shipped in Debian 13's lxc-templates package no
  // longer exposes a --no-validate flag (it never validates GPG signatures in
  // that version, so the flag is gone). Passing it would make getopt fail
  // with "unrecognized option" before any download is attempted.
  // On a ZFS host, back the new container on its own dataset so the disk size is
  // a REAL quota (otherwise the rootfs is a plain dir and the guest sees the whole
  // pool). Falls back to a directory rootfs on non-ZFS hosts. NEW containers only.
  // When an explicit storage pool path is requested, we always use a directory
  // rootfs on that pool (generic, works everywhere) and skip the ZFS dataset.
  const zfsRoot = storagePoolPath ? null : await detectZfsLxcRoot();
  const backingArgs: string[] = [];
  if (zfsRoot) {
    await execFileAsync("zfs", ["create", "-p", zfsRoot]).catch(() => {});
    backingArgs.push("-B", "zfs", "--zfsroot", zfsRoot);
  }
  const createArgs = ["-n", name, ...backingArgs, "-t", "download", "--", "-d", dist, "-r", release, "-a", arch];
  if (variant && variant !== "default") {
    createArgs.push("--variant", variant);
  }

  // B10: the existence of /var/lib/lxc/<name> means "exists" — even when its
  // config can no longer be read (lxc-info fails). It used to be treated as
  // free and wiped, destroying a container whose config was merely damaged.
  const dirExists = await fs.lstat(containerDir).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return false;
    throw error;
  });
  if (dirExists || await hasUsableContainer(name)) {
    throw Object.assign(new Error(`Container ${name} already exists (${containerDir} is present; delete the container first)`), { code: "EXISTS" });
  }
  // `mv` below would put the new rootfs INSIDE one left on the pool (container
  // of another node, failed deletion) and start the new tenant on the old data.
  if (storagePoolPath && await isPopulatedDir(path.join(storagePoolPath, name))) {
    throw Object.assign(new Error(`${path.join(storagePoolPath, name)} already exists on the storage pool: pick another name`), { code: "EXISTS" });
  }
  // Orphaned snapshots of a previously deleted container with this name
  // (pre-B9 deletions) must not be inherited by the new tenant.
  await removeContainerSnapshots(name);

  // Unprivileged from the start: lxc-create runs the download template inside
  // the user namespace, so the rootfs is unpacked with the shifted ids.
  const idBase = await ensureRootSubIds();
  const createConfDir = await fs.mkdtemp(path.join(os.tmpdir(), "auxinux-lxc-create-"));
  const createConf = path.join(createConfDir, "default.conf");
  await fs.writeFile(createConf, await unprivilegedCreateConfig(idBase));
  createArgs.splice(2, 0, "-f", createConf);

  try {
    await execFileAsync("lxc-create", createArgs, { maxBuffer: 20 * 1024 * 1024, timeout: 15 * 60_000 });
  } catch (error) {
    const sanitized = await sanitizeInvalidDhcpConfig(name);
    if (!sanitized || !(await hasUsableContainer(name))) {
      await cleanupContainerArtifacts(name);
      try {
        await createContainerFromDownloadedTemplate(name, template);
      } catch (directError) {
        throw new Error(`LXC template download failed. Native lxc-create: ${errorMessage(error)}. Direct downloader: ${errorMessage(directError)}`);
      }
    }
  } finally {
    await fs.rm(createConfDir, { recursive: true, force: true }).catch(() => {});
  }

  // Always persist a MAC so config and runtime stay in sync across restarts.
  const effectiveMac = macAddress || generateRandomMac();

  let relocatedRootfsPath: string | undefined;
  try {
    // Apply the disk size as a REAL ZFS quota — only if the container was actually
    // created on its own dataset (guarded by existence so a dir fallback is a no-op).
    if (zfsRoot && diskGb > 0) {
      const dataset = `${zfsRoot}/${name}`;
      const exists = await execFileAsync("zfs", ["list", "-H", "-o", "name", dataset]).then(() => true).catch(() => false);
      if (exists) {
        await execFileAsync("zfs", ["set", `quota=${diskGb}G`, dataset]).catch(() => {});
        await execFileAsync("zfs", ["set", `refquota=${diskGb}G`, dataset]).catch(() => {});
      }
    }

    // Relocate the rootfs onto the requested storage pool. lxc-create placed it at
    // /var/lib/lxc/<name>/rootfs; move it to <pool>/<name>/rootfs and point
    // lxc.rootfs.path there so the container's data lives on the dedicated pool
    // instead of the boot disk. The config stays in /var/lib/lxc/<name>/config.
    if (storagePoolPath) {
      const legacyRootfs = path.join(containerDir, "rootfs");
      const poolContainerDir = path.join(storagePoolPath, name);
      const poolRootfs = path.join(poolContainerDir, "rootfs");
      await assertFreeSpace(storagePoolPath, await treeSizeBytes(legacyRootfs) ?? 0, `container '${name}'`);
      await fs.mkdir(poolContainerDir, { recursive: true });
      // Use `mv` (not fs.rename): the pool is typically on a DIFFERENT filesystem
      // than /var/lib/lxc (that's the whole point), and fs.rename fails with EXDEV
      // across devices. `mv` transparently copies+deletes in that case.
      relocatedRootfsPath = poolRootfs;
      await execFileAsync("mv", ["-T", "--", legacyRootfs, poolRootfs]);
    }

    const cfgPath = path.join(LXC_DIR, name, "config");
    await sanitizeInvalidDhcpConfig(name);

    const createdRootfsPath = getCfgValue(await fs.readFile(cfgPath, "utf8"), "lxc.rootfs.path") ?? undefined;
    const netSection = ipv4
      ? `lxc.net.0.ipv4.address = ${ipv4}\nlxc.net.0.ipv4.gateway = ${gateway ?? "auto"}`
      : "";
    const extraConfig = [
      `lxc.cgroup2.cpu.max = ${cpuCores * 100000} 100000`,
      `lxc.cgroup2.memory.max = ${memoryMb}M`,
      `lxc.cgroup2.memory.swap.max = 0`,
      `lxc.net.0.type = veth`,
      `lxc.net.0.link = ${bridge}`,
      `lxc.net.0.flags = up`,
      `lxc.net.0.hwaddr = ${effectiveMac}`,
      netSection,
      `lxc.rootfs.options = size=${diskGb}G`,
      // Always explicit: without it an unprivileged container cannot mount its
      // /dev, and a zfs:/btrfs: backing written by lxc-create must survive.
      `lxc.rootfs.path = ${relocatedRootfsPath ? `dir:${relocatedRootfsPath}` : (createdRootfsPath ?? `dir:${path.join(containerDir, "rootfs")}`)}`,
      autostart ? "lxc.start.auto = 1" : "",
      // Container nesting (run Docker/LXC inside this container) — opt-in, NEW containers only.
      nesting ? "lxc.apparmor.allow_nesting = 1" : "",
    ].filter(Boolean).join("\n");

    // Remove keys we are about to rewrite — lxc-create copies /etc/lxc/default.conf
    // which often already defines lxc.net.0.{type,link,flags,...}.  Duplicate keys
    // cause LXC to create a second veth interface (eth1) instead of configuring eth0
    // properly, which is why DHCP never gets an IP.
    let existingCfg = stripInvalidDhcpAutoLines(await fs.readFile(cfgPath, "utf8"));
    existingCfg = existingCfg
      .replace(/^lxc\.net\.\d+\.[^\n]*$/gim, "")
      .replace(/^lxc\.cgroup2?\.[^\n]*$/gim, "")
      .replace(/^lxc\.rootfs\.options\s*=.*$/gim, "")
      .replace(/^lxc\.rootfs\.path\s*=.*$/gim, "")
      .replace(/^lxc\.start\.auto\s*=.*$/gim, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    await writeFileAtomic(cfgPath, `${existingCfg}\n${extraConfig}\n`);
    // Native lxc-create already produced a mapped rootfs (no-op then); the direct
    // downloader unpacked it as host root and gets shifted here.
    await ensureUnprivileged(name);
    await writeContainerHostname(name, name);

    // Écrire les fichiers de config réseau dans le rootfs AVANT le premier démarrage
    // → NetworkManager / systemd-networkd / ifupdown / netplan configurent eth0 automatiquement
    await configureContainerNetwork(name, ipv4, gateway);

    // Optionally repoint apt at the AuxiNux DEB mirror + VIRTUA KERNEL repo (Debian).
    if (overwriteSources) {
      await overwriteAptSources(name, dist, release, debRepoUrl, kernelRepoUrl).catch(() => {});
    }
  } catch (error) {
    // Nothing usable yet: do not leave a half-made container that keeps the
    // name taken and its rootfs on the pool.
    await cleanupContainerArtifacts(name);
    if (relocatedRootfsPath) await fs.rm(path.dirname(relocatedRootfsPath), { recursive: true, force: true }).catch(() => {});
    throw error;
  }

  let startedForBootstrap = false;
  try {
    await lxcCmd("lxc-start", "-n", name, "-d");
    startedForBootstrap = true;

    // Attendre que le conteneur soit RUNNING
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const state = (await lxcCmd("lxc-info", "-n", name, "-sH").catch(() => "")).trim().toUpperCase();
      if (state === "RUNNING") break;
      await sleep(500);
    }

    // Pour le mode DHCP, attendre jusqu'à 20s qu'une IP v4 soit assignée.
    // Si au bout de 5s rien n'est arrivé, déclencher le client DHCP manuellement
    // comme filet de sécurité (dhclient, dhcpcd, ou nmcli selon la distro).
    if (!ipv4) {
      let hasIpv4 = false;
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const info = await lxcCmd("lxc-info", "-n", name).catch(() => "");
        const runtimeIp = parseContainerIP(info);
        if (runtimeIp) {
          hasIpv4 = true;
          break;
        }
        if (attempt === 4) {
          // Tentatives de secours — ignorer les erreurs, la distro peut ne pas avoir ces commandes
          await lxcCmd("lxc-attach", "-n", name, "--", "dhclient", "-4", "-1", "eth0").catch(() => {});
          await lxcCmd("lxc-attach", "-n", name, "--", "dhcpcd", "-4", "eth0").catch(() => {});
          await lxcCmd("lxc-attach", "-n", name, "--", "udhcpc", "-i", "eth0", "-f", "-q").catch(() => {});
          await lxcCmd("lxc-attach", "-n", name, "--", "ip", "link", "set", "eth0", "up").catch(() => {});
          await lxcCmd("lxc-attach", "-n", name, "--", "systemctl", "restart", "NetworkManager").catch(() => {});
          await lxcCmd("lxc-attach", "-n", name, "--", "systemctl", "restart", "systemd-networkd").catch(() => {});
        }
        await sleep(1000);
      }
      // Même sans IPv4 on continue — l'utilisateur peut la réassigner manuellement
      void hasIpv4;
    }

    await setContainerRootPassword(name, password);
    await writeContainerDns(name, dns);

    // Persist the actual runtime MAC in case LXC overrode our value
    const actualMac = await runtimeMac(name);
    if (actualMac && actualMac !== effectiveMac) {
      await editConfig(name, (cfg) => cfg.replace(/^lxc\.net\.0\.hwaddr\s*=.*$/im, `lxc.net.0.hwaddr = ${actualMac}`));
    }
  } finally {
    if (startedForBootstrap) {
      try {
        await lxcCmd("lxc-stop", "-n", name);
      } catch {}
    }
  }

  // Si autostart demandé, redémarrer le conteneur maintenant qu'il est configuré
  if (autostart) {
    await lxcCmd("lxc-start", "-n", name, "-d").catch(() => {});
  }

  return { ok: true, name };
}

/**
 * Rename an LXC container (must be stopped). Uses `lxc-copy -R` which moves the
 * container (incl. its rootfs / ZFS dataset). Throws coded errors → 400/404/409.
 */
async function renameContainer(name: string, newName: string) {
  if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,62}$/.test(newName)) {
    throw Object.assign(new Error("Invalid container name"), { code: "INVALID_NAME" });
  }
  if (name === newName) return { ok: true, name };
  if (!(await hasUsableContainer(name))) throw Object.assign(new Error("Container not found"), { code: "NOT_FOUND" });
  const targetExists = await fs.lstat(path.join(LXC_DIR, newName)).then(() => true, () => false);
  if (targetExists || await hasUsableContainer(newName)) throw Object.assign(new Error(`A container named '${newName}' already exists`), { code: "EXISTS" });
  if ((await getLxcState(name)) !== "STOPPED") {
    throw Object.assign(new Error("Container must be stopped before rename"), { code: "RUNNING" });
  }
  const spec = getCfgValue(await readConfig(name), "lxc.rootfs.path") ?? "";
  if (spec.startsWith("dir:") || spec === path.join(LXC_DIR, name, "rootfs")) {
    await renameDirContainer(name, newName);
    return { ok: true, name: newName };
  }
  try {
    // lxc-copy -R renames (moves) the container in place.
    await execFileAsync("lxc-copy", ["-n", name, "-N", newName, "-R"], { maxBuffer: 20 * 1024 * 1024 });
  } catch (err) {
    throw Object.assign(new Error(`lxc-copy rename failed: ${errorMessage(err)}`), { code: "RENAME_FAILED" });
  }
  if (!(await hasUsableContainer(newName)) || (await hasUsableContainer(name))) {
    throw Object.assign(new Error("Rename did not take effect cleanly"), { code: "RENAME_FAILED" });
  }
  await moveManualSnapshots(name, newName, {}).catch((error) => console.error(`[lxc] snapshots of ${name} not renamed:`, errorMessage(error)));
  await writeContainerHostname(newName, newName).catch(() => {});
  return { ok: true, name: newName };
}

/**
 * Rename a directory-backed container by moving its directories. `lxc-copy -R`
 * copies the whole rootfs to /var/lib/lxc/<new> instead: a container living on
 * a storage pool landed on the system disk, and its snapshots kept the old name
 * (to be wiped with the next container created under it).
 */
async function renameDirContainer(name: string, newName: string): Promise<void> {
  const fromDir = path.join(LXC_DIR, name);
  const toDir = path.join(LXC_DIR, newName);
  const oldCfg = await readConfig(name);
  const rootfs = await externalRootfsPath(name);
  // Virtua's layout is <pool>/<name>/rootfs. Any other place stays where it is.
  const poolFrom = rootfs && path.basename(rootfs) === "rootfs" && path.basename(path.dirname(rootfs)) === name ? path.dirname(rootfs) : undefined;
  const poolTo = poolFrom && path.join(path.dirname(poolFrom), newName);
  if (poolTo && await fs.lstat(poolTo).then(() => true, () => false)) {
    throw Object.assign(new Error(`${poolTo} already exists on the storage pool: pick another name`), { code: "EXISTS" });
  }
  const move = {
    from: fromDir, to: toDir, name: newName,
    ...(rootfs && poolTo ? { rootfsFrom: rootfs, rootfsTo: path.join(poolTo, "rootfs") } : {}),
  };
  const undo: Array<() => Promise<unknown>> = [];
  try {
    if (poolFrom && poolTo) {
      await fs.rename(poolFrom, poolTo);
      undo.push(() => fs.rename(poolTo, poolFrom));
    }
    await fs.rename(fromDir, toDir);
    undo.push(() => fs.rename(toDir, fromDir));
    await writeFileAtomic(path.join(toDir, "config"), retargetContainerConfig(oldCfg, move));
    undo.push(() => writeFileAtomic(path.join(toDir, "config"), oldCfg));
    if (!(await hasUsableContainer(newName))) throw new Error("LXC does not recognise the renamed container");
    await moveManualSnapshots(name, newName, move);
  } catch (error) {
    for (const step of undo.reverse()) await step().catch((e) => console.error(`[lxc] undoing the rename of ${name}:`, errorMessage(e)));
    throw Object.assign(new Error(`Rename failed, the container keeps its name: ${errorMessage(error)}`), { code: "RENAME_FAILED" });
  }
  await writeContainerHostname(newName, newName).catch(() => {});
}

/** The snapshots follow their container: directory, recorded names and the saved configs. */
async function moveManualSnapshots(name: string, newName: string, move: { rootfsFrom?: string; rootfsTo?: string }): Promise<void> {
  const from = path.join(LXC_MANUAL_SNAPSHOT_DIR, name);
  const to = path.join(LXC_MANUAL_SNAPSHOT_DIR, newName);
  if (!(await fs.lstat(from).then(() => true, () => false))) return;
  await fs.rm(to, { recursive: true, force: true }); // orphans of an earlier container (B9)
  await fs.rename(from, to);
  for (const snap of await fs.readdir(to)) {
    const metadataPath = path.join(to, snap, "metadata.json");
    const metadata = await fs.readFile(metadataPath, "utf8").then((raw) => JSON.parse(raw) as ManualLxcSnapshotMetadata, () => null);
    if (!metadata || metadata.containerName !== name) continue;
    metadata.containerName = newName;
    if (move.rootfsFrom && metadata.externalRootfsPath === move.rootfsFrom) metadata.externalRootfsPath = move.rootfsTo;
    await writeFileAtomic(metadataPath, JSON.stringify(metadata, null, 2));
    const cfgPath = path.join(to, snap, "container", "config");
    const cfg = await fs.readFile(cfgPath, "utf8").catch(() => null);
    if (cfg !== null) {
      await writeFileAtomic(cfgPath, retargetContainerConfig(cfg, { from: path.join(LXC_DIR, name), to: path.join(LXC_DIR, newName), name: newName, ...move }));
    }
  }
}

/**
 * Another container whose config names this container's root filesystem:
 * overlay clones of it, or a restore that kept the path of its origin.
 */
async function rootfsSharedWith(name: string): Promise<string | undefined> {
  const mine = path.resolve(await containerRootfsPath(name));
  const all = await listLxcRootfs(LXC_DIR);
  return all.find((entry) => entry.container !== name && entry.paths.includes(mine))?.container;
}

async function deleteContainer(name: string) {
  // lxc-destroy removes the directory named by lxc.rootfs.path, whatever it is.
  const rootfs = await externalRootfsPath(name);
  const shared = await rootfsSharedWith(name);
  if (shared && !rootfs) {
    throw new Error(`The root filesystem of container '${name}' is also used by container '${shared}': delete '${shared}' first`);
  }
  // Someone else's files (or the host's): only this container's definition goes.
  const keepRootfs = shared !== undefined || (rootfs !== undefined && isProtectedHostDir(rootfs));
  await lxcCmd("lxc-stop", "-n", name, "-k").catch(() => {});
  const state = await getLxcState(name);
  if (state && state !== "STOPPED") throw new Error(`Container '${name}' could not be stopped (${state.toLowerCase()}): nothing was deleted`);
  if (!keepRootfs) {
    await execFileAsync("lxc-destroy", ["-n", name], { maxBuffer: 5 * 1024 * 1024 }).catch(() => {});
    // lxc-destroy leaves the empty <pool>/<name> behind.
    if (rootfs && path.basename(path.dirname(rootfs)) === name) await fs.rmdir(path.dirname(rootfs)).catch(() => {});
  }

  // Force-clean any leftover artifacts (config dir, ZFS dataset, snapshots).
  await cleanupContainerArtifacts(name, keepRootfs);
  // B9: snapshots live outside /var/lib/lxc/<name> (manual snapshots under the
  // Virtua data dir, lxc-snapshot's lxcsnaps): delete them too, or the next
  // container created with the same name inherits the old tenant's data.
  await removeContainerSnapshots(name);

  // CRITICAL: verify the container is really gone before reporting success.
  const stillRegistered = await hasUsableContainer(name);
  const dirStillThere = await fs.access(path.join(LXC_DIR, name)).then(() => true).catch(() => false);
  if (stillRegistered || dirStillThere) {
    throw new Error(`Failed to delete LXC container '${name}': it still exists after lxc-destroy`);
  }

  return { ok: true };
}

/** B9: every snapshot store of a container (manual + native lxcsnaps). */
async function removeContainerSnapshots(name: string): Promise<void> {
  validateSafePart(name, "name");
  for (const dir of [path.join(LXC_MANUAL_SNAPSHOT_DIR, name), path.join(LXC_SNAPSHOT_DIR, name)]) {
    if (path.dirname(dir) !== LXC_MANUAL_SNAPSHOT_DIR && path.dirname(dir) !== LXC_SNAPSHOT_DIR) continue;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function containerAction(name: string, action: string) {
  // A start waits for (or is refused by) an operation on the container's files;
  // stopping is never blocked.
  if (action !== "start" && action !== "restart" && action !== "reboot") return applyContainerAction(name, action);
  return withGuestOp("ct", name, "start", async () => {
    // Throws for an unknown container: nothing may be written for a name that has no config.
    const cfg = await readConfig(name);
    const parsed = parseContainerConfig(cfg);
    await ensureHostBridgeReady(parsed.bridge);
    if (!isManualNetwork(cfg)) await configureContainerNetwork(name, parsed.ipAddress, parsed.gateway);
    await refreshUsbPassthrough(name);
    return applyContainerAction(name, action);
  }, { starting: true });
}

async function applyContainerAction(name: string, action: string) {
  switch (action) {
    case "start": await lxcCmd("lxc-start", "-n", name, "-d"); break;
    case "stop": await lxcCmd("lxc-stop", "-n", name); break;
    case "restart":
    case "reboot":
      try { await lxcCmd("lxc-stop", "-n", name); } catch {}
      await lxcCmd("lxc-start", "-n", name, "-d");
      break;
    case "freeze":
    case "pause": await lxcCmd("lxc-freeze", "-n", name); break;
    case "unfreeze":
    case "resume": await lxcCmd("lxc-unfreeze", "-n", name); break;
    default: throw new Error(`Unknown LXC action: ${action}`);
  }
  return { ok: true };
}

async function getContainerInfo(name: string) {
  const info = await lxcCmd("lxc-info", "-n", name);
  const pid = Number(parseField(info, "PID")) || undefined;
  await rememberInitPid(name, pid);
  return describeContainer(name, {
    state: normalizeState(parseField(info, "State") ?? "unknown"),
    pid,
    ip: parseContainerIP(info) ?? undefined,
  });
}

/**
 * If LXC_DIR lives on a ZFS pool, return the dataset under which new containers
 * should be created (e.g. "zp0/lxc"). Returns null on non-ZFS hosts → callers
 * fall back to the classic directory rootfs (no behavior change). This is only
 * ever used for NEW containers; existing dir-backed containers are untouched.
 */
async function detectZfsLxcRoot(): Promise<string | null> {
  try {
    const { stdout: fstype } = await execFileAsync("df", ["--output=fstype", LXC_DIR]);
    if (!/\bzfs\b/i.test(fstype)) return null;
    const { stdout: source } = await execFileAsync("df", ["--output=source", LXC_DIR]);
    const dataset = source.split("\n")[1]?.trim();
    if (!dataset || !dataset.includes("/") && !/^[a-zA-Z0-9._-]+$/.test(dataset)) return null;
    const pool = dataset.split("/")[0];
    if (!pool) return null;
    return `${pool}/lxc`;
  } catch {
    return null;
  }
}

async function readCgroupPath(pid: number): Promise<string | null> {
  try {
    const content = await fs.readFile(`/proc/${pid}/cgroup`, "utf8");
    const line = content.split("\n").find((entry) => entry.startsWith("0::"));
    return line ? line.split("::")[1] : null;
  } catch {
    return null;
  }
}

const EMPTY_STATS = { cpuPercent: 0, memUsedBytes: 0, memTotalBytes: 0, diskRdBytes: 0, diskWrBytes: 0, netRxBytes: 0, netTxBytes: 0 };

/** Last CPU reading per container: the next poll measures since then instead of waiting. */
const cpuSamples = new Map<string, { pid: number; usageUsec: number; atMs: number }>();

async function runningInitPid(name: string): Promise<number | undefined> {
  const known = initPids.get(name);
  if (known && await processStartTicks(known.pid) === known.startTicks) return known.pid;
  return (await containerRuntimes()).get(name)?.pid;
}

async function getContainerStats(name: string) {
  try {
    const pid = await runningInitPid(name);
    if (!pid) {
      cpuSamples.delete(name);
      return { ...EMPTY_STATS };
    }

    // The init pid's cgroup (v2) is usually the container's `.../init.scope`
    // leaf, which only accounts the init process (~3 MB) and has no memory.max.
    // Walk up to the CONTAINER cgroup (parent of init.scope) which aggregates
    // ALL container processes and carries the limits we set (memory.max/cpu.max).
    const cgBase = path.join(CGROUP_ROOT, (await readCgroupPath(pid) ?? "").replace(/\/init\.scope$/, ""));
    const readCgRaw = (file: string) => fs.readFile(path.join(cgBase, file), "utf8").then((text) => text.trim(), () => null);
    const readCgNumber = async (file: string) => {
      const value = await readCgRaw(file);
      if (value === null || value === "max") return 0;
      return parseInt(value, 10) || 0;
    };

    // ── CPU% : cpu.stat usage_usec between two readings, normalized to allocated cores ──
    const readUsage = async () => ({
      pid,
      usageUsec: parseInt((await readCgRaw("cpu.stat"))?.match(/usage_usec\s+(\d+)/)?.[1] ?? "0", 10) || 0,
      atMs: Date.now(),
    });
    const cpuMaxRaw = await readCgRaw("cpu.max"); // "<quota> <period>" or "max <period>"
    let allowedCores = 1;
    if (cpuMaxRaw) {
      const [quota, period] = cpuMaxRaw.split(/\s+/);
      if (quota && quota !== "max") {
        const q = parseInt(quota, 10);
        const p = parseInt(period ?? "100000", 10) || 100000;
        if (q > 0) allowedCores = Math.max(1, q / p);
      } else {
        allowedCores = os.cpus().length || 1; // unlimited → host cores
      }
    }
    let last = await readUsage();
    let previous = cpuSamples.get(name);
    if (!previous || previous.pid !== pid || last.atMs - previous.atMs < 500 || last.atMs - previous.atMs > 60_000) {
      previous = last;
      await sleep(250);
      last = await readUsage();
    }
    cpuSamples.set(name, last);
    const wallUsec = Math.max(1, (last.atMs - previous.atMs) * 1000);
    const cpuPercent = last.usageUsec > previous.usageUsec
      ? Math.min(100, Math.round(((last.usageUsec - previous.usageUsec) / wallUsec) * 100 / allowedCores * 10) / 10)
      : 0;

    const [memoryCurrent, memoryMax, events, ioStat] = await Promise.all([
      readCgNumber("memory.current"),
      readCgNumber("memory.max"),
      readCgRaw("cgroup.events"),
      readCgRaw("io.stat"),
    ]);

    // io.stat counts the whole container; /proc/<pid>/io only its init process.
    let diskRdBytes = 0;
    let diskWrBytes = 0;
    if (ioStat !== null) {
      for (const m of ioStat.matchAll(/\brbytes=(\d+)\s+wbytes=(\d+)/g)) {
        diskRdBytes += Number(m[1]);
        diskWrBytes += Number(m[2]);
      }
    } else {
      const ioContent = await fs.readFile(`/proc/${pid}/io`, "utf8").catch(() => "");
      diskRdBytes = parseInt(ioContent.match(/^read_bytes:\s+(\d+)/m)?.[1] ?? "0", 10);
      diskWrBytes = parseInt(ioContent.match(/^write_bytes:\s+(\d+)/m)?.[1] ?? "0", 10);
    }

    let netRxBytes = 0;
    let netTxBytes = 0;
    try {
      const netContent = await fs.readFile(`/proc/${pid}/net/dev`, "utf8");
      for (const line of netContent.split("\n").slice(2)) {
        // "eth0:123" has no space once the counter is wide enough.
        const [iface, counters] = line.split(":");
        if (!counters || iface.trim() === "lo") continue;
        const parts = counters.trim().split(/\s+/);
        netRxBytes += parseInt(parts[0] ?? "0", 10) || 0;
        netTxBytes += parseInt(parts[8] ?? "0", 10) || 0;
      }
    } catch {}

    const state = /^frozen 1$/m.test(events ?? "") ? "frozen" as const : "running" as const;
    return {
      state,
      cpuPercent,
      memUsedBytes: memoryCurrent,
      memTotalBytes: memoryMax,
      uptimeSeconds: state === "running" ? await processUptimeSeconds(pid) : undefined,
      diskRdBytes,
      diskWrBytes,
      netRxBytes,
      netTxBytes,
    };
  } catch {
    return { ...EMPTY_STATS };
  }
}

async function getContainerLogs(name: string, tail: unknown) {
  return readFileTail(path.join(LXC_LOG_DIR, `${name}.log`), clampTail(tail)).catch(() => "");
}

async function updateContainerConfig(p: Record<string, unknown>) {
  const name = p.name as string;
  if (p.bridge !== undefined) {
    await ensureHostBridgeReady(String(p.bridge));
  }
  const cfg = await editConfig(name, (before) => applyConfigChanges(before, p));
  if (p.dnsServers !== undefined) {
    await writeContainerDns(name, p.dnsServers as string[]);
  }

  // Si des paramètres réseau ont changé, réécrire les fichiers de config réseau
  // dans le rootfs (pour les conteneurs existants qui n'ont pas ces fichiers)
  if (!isManualNetwork(cfg) && (p.ipv4 !== undefined || p.ipv4Gateway !== undefined || p.bridge !== undefined || p.macAddress !== undefined)) {
    const effectiveIpv4 = normalizeIpv4Cidr(getCfgValue(cfg, "lxc.net.0.ipv4.address") ?? undefined);
    const rawGateway = getCfgValue(cfg, "lxc.net.0.ipv4.gateway") ?? undefined;
    const effectiveGateway = rawGateway && rawGateway !== "auto" ? rawGateway : undefined;
    await configureContainerNetwork(name, effectiveIpv4, effectiveGateway);
  }

  return { ok: true };
}

function applyConfigChanges(before: string, p: Record<string, unknown>): string {
  let cfg = stripInvalidDhcpAutoLines(before);
  if (p.ipv4 !== undefined || p.ipv4Gateway !== undefined) cfg = dropManualNetworkMark(cfg);

  const setOrAdd = (key: string, value: string) => {
    // Use 'g' flag to replace ALL occurrences (lxc-create may add duplicates via default.conf)
    const reAll = new RegExp(`^${key.replace(/\./g, "\\\.")}\\s*=.*$`, "img");
    if (reAll.test(cfg)) {
      reAll.lastIndex = 0;
      cfg = cfg.replace(reAll, `${key} = ${value}`);
    } else {
      cfg += `\n${key} = ${value}`;
    }
  };

  const replaceMany = (key: string, values: string[]) => {
    cfg = cfg.replace(new RegExp(`^${key.replace(/\./g, "\\.")}\\s*=.*$`, "img"), "").replace(/\n{3,}/g, "\n\n");
    if (values.length) {
      cfg += `\n${values.map((value) => `${key} = ${value}`).join("\n")}`;
    }
  };

  const removeKey = (key: string) => {
    cfg = cfg.replace(new RegExp(`^${key.replace(/\./g, "\\.")}\\s*=.*$`, "img"), "").replace(/\n{3,}/g, "\n\n");
  };

  // Always ensure net type/flags are correct — also deduplicates legacy configs
  // created before the fix where lxc-create duplicated these from default.conf
  setOrAdd("lxc.net.0.type", "veth");
  setOrAdd("lxc.net.0.flags", "up");

  if (p.cpuCores !== undefined) setOrAdd("lxc.cgroup2.cpu.max", `${(p.cpuCores as number) * 100000} 100000`);
  if (p.memoryMb !== undefined) setOrAdd("lxc.cgroup2.memory.max", `${p.memoryMb}M`);
  if (p.diskGb !== undefined) setOrAdd("lxc.rootfs.options", `size=${p.diskGb}G`);
  if (p.bridge !== undefined) setOrAdd("lxc.net.0.link", p.bridge as string);
  if (p.macAddress !== undefined) {
    const macAddress = String(p.macAddress).trim();
    if (!macAddress) removeKey("lxc.net.0.hwaddr");
    else setOrAdd("lxc.net.0.hwaddr", macAddress);
  }
  if (p.ipv4 !== undefined) {
    const ipv4 = normalizeIpv4Cidr(String(p.ipv4));
    if (!ipv4) {
      removeKey("lxc.net.0.ipv4.address");
      removeKey("lxc.net.0.ipv4.gateway");
    } else {
      setOrAdd("lxc.net.0.ipv4.address", ipv4);
    }
  }
  if (p.ipv4Gateway !== undefined) {
    const gateway = String(p.ipv4Gateway).trim();
    if (!gateway) removeKey("lxc.net.0.ipv4.gateway");
    else setOrAdd("lxc.net.0.ipv4.gateway", gateway);
  }
  if (p.autostart !== undefined) setOrAdd("lxc.start.auto", p.autostart ? "1" : "0");

  return `${cfg.trim()}\n`;
}

async function existingCharacterDevices(dir: string, pattern: RegExp) {
  const names = await fs.readdir(dir).catch(() => []);
  const devices: string[] = [];
  for (const entry of names.filter((name) => pattern.test(name))) {
    const devPath = path.join(dir, entry);
    const isChar = await fs.stat(devPath).then((stat) => stat.isCharacterDevice()).catch(() => false);
    if (isChar) devices.push(devPath);
  }
  return devices.sort();
}

async function charDeviceMajor(devPath: string) {
  const { stdout } = await execFileAsync("stat", ["-c", "%t", devPath], { timeout: 5000 });
  const major = parseInt(stdout.trim(), 16);
  return Number.isFinite(major) ? major : undefined;
}

async function gpuConfigLines(id: "dri" | "nvidia") {
  if (id === "dri") {
    await fs.access("/dev/dri");
    return [
      "# auxinux.gpu dri",
      "lxc.cgroup2.devices.allow = c 226:* rwm",
      "lxc.mount.entry = /dev/dri dev/dri none bind,optional,create=dir 0 0",
    ];
  }

  const rootDevices = await existingCharacterDevices("/dev", /^nvidia(?:\d+|ctl|uvm|uvm-tools|modeset)$/);
  const capDevices = await existingCharacterDevices("/dev/nvidia-caps", /^nvidia-cap\d+$/);
  const allDevices = [...rootDevices, ...capDevices];
  if (allDevices.length === 0) {
    throw new Error("No NVIDIA character devices found on host");
  }

  const majors = new Set<number>();
  for (const devPath of allDevices) {
    const major = await charDeviceMajor(devPath).catch(() => undefined);
    if (major !== undefined) majors.add(major);
  }

  const lines = ["# auxinux.gpu nvidia"];
  for (const major of [...majors].sort((a, b) => a - b)) {
    lines.push(`lxc.cgroup2.devices.allow = c ${major}:* rwm`);
  }
  for (const devPath of rootDevices) {
    lines.push(`lxc.mount.entry = ${devPath} ${devPath.replace(/^\//, "")} none bind,optional,create=file 0 0`);
  }
  if (capDevices.length > 0) {
    lines.push("lxc.mount.entry = /dev/nvidia-caps dev/nvidia-caps none bind,optional,create=dir 0 0");
  }
  return lines;
}

async function restartLxcIfRunning(name: string) {
  const state = normalizeState((await lxcCmd("lxc-info", "-n", name, "-sH").catch(() => "")).trim());
  if (state === "running") {
    await lxcCmd("lxc-stop", "-n", name);
    await lxcCmd("lxc-start", "-n", name, "-d");
  }
}

async function attachGpuDevice(p: Record<string, unknown>) {
  const name = p.name as string;
  validateSafePart(name, "name");
  const id = normalizeGpuId(p.id);
  const lines = await gpuConfigLines(id);
  await editConfig(name, (cfg) => (new RegExp(`^#\\s*auxinux\\.gpu\\s+${id}\\b`, "im").test(cfg) ? cfg : `${cfg.trim()}\n${lines.join("\n")}\n`));
  await restartLxcIfRunning(name);
  return { ok: true, id };
}

async function detachGpuDevice(p: Record<string, unknown>) {
  const name = p.name as string;
  validateSafePart(name, "name");
  const id = normalizeGpuId(p.id);
  const markerRe = new RegExp(`^#\\s*auxinux\\.gpu\\s+${id}\\b\\n(?:lxc\\.cgroup2\\.devices\\.allow\\s*=\\s*c\\s+\\d+:\\*\\s+rwm\\n)*(?:lxc\\.mount\\.entry\\s*=.*\\n)*`, "gim");
  await editConfig(name, (cfg) => {
    const after = cfg.replace(markerRe, "");
    if (after === cfg) throw new Error(`GPU ${id} is not attached to LXC ${name}`);
    return `${after.trim()}\n`;
  });
  await restartLxcIfRunning(name);
  return { ok: true };
}

async function attachUsbDevice(p: Record<string, unknown>) {
  const name = p.name as string;
  validateSafePart(name, "name");
  const vendorId = normalizeUsbId(p.vendorId, "vendorId");
  const productId = normalizeUsbId(p.productId, "productId");
  const requestedBus = normalizeUsbAddress(p.bus, "bus");
  const requestedDevice = normalizeUsbAddress(p.device, "device");
  const persistent = p.persistent !== false;
  const { bus, device } = await resolveUsbBusDevice(vendorId, productId, requestedBus, requestedDevice);
  const hostPath = `/dev/bus/usb/${bus}/${device}`;
  await fs.access(hostPath);
  const stablePath = persistent ? (await ensureStableUsbLink(vendorId, productId, bus, device)).stablePath : "";

  // Audit §6: only the selected device is exposed — one device node and one
  // cgroup rule for its exact minor — in both modes. "Persistent" re-resolves
  // the device by vendor:product before each start (refreshUsbPassthrough).
  // The last step converts any legacy whole-bus block of other devices too.
  await editConfig(name, (cfg) => rewriteUsbBlocks(
    `${removeUsbBlocks(cfg, vendorId, productId).trim()}\n${buildUsbConfigBlock({ vendorId, productId, bus, device, persistent })}\n`,
    () => undefined,
  ));
  await restartLxcIfRunning(name);
  return { ok: true, devPath: hostPath, currentDevPath: hostPath, stablePath, persistent };
}

/**
 * Before a start: re-resolve "persistent" USB devices (new bus/device number
 * after a replug) and migrate legacy whole-bus entries to per-device ones.
 * Best effort — never blocks the start.
 */
async function refreshUsbPassthrough(name: string): Promise<void> {
  try {
    const cfg = await readConfig(name);
    const markers = parseUsbMarkers(cfg);
    if (markers.length === 0) return;
    const resolved = new Map<string, { bus: string; device: string }>();
    for (const m of markers.filter((x) => x.persistent)) {
      const key = `${m.vendorId}:${m.productId}`;
      if (resolved.has(key)) continue;
      const found = await resolveUsbBusDevice(m.vendorId, m.productId).catch(() => undefined);
      if (found) resolved.set(key, found);
    }
    await editConfig(name, (current) => rewriteUsbBlocks(current, (v, pr) => resolved.get(`${v}:${pr}`)));
  } catch {
    /* best effort */
  }
}

async function detachUsbDevice(p: Record<string, unknown>) {
  const name = p.name as string;
  validateSafePart(name, "name");
  const vendorId = normalizeUsbId(p.vendorId, "vendorId");
  const productId = normalizeUsbId(p.productId, "productId");
  const bus = normalizeUsbAddress(p.bus, "bus");
  const device = normalizeUsbAddress(p.device, "device");
  const cfg = await editConfig(name, (before) => {
    let after = removeUsbBlocks(before, vendorId, productId, bus, device);
    if (after === before) throw new Error(`USB device ${vendorId}:${productId} is not attached to LXC ${name}`);
    if (!/^#\s*auxinux\.usb\s+/im.test(after)) {
      after = after.replace(/^lxc\.cgroup2\.devices\.allow\s*=\s*c\s+189:\*\s+rwm\s*$/gim, "");
    }
    return `${after.trim()}\n`;
  });
  if (!new RegExp(`^#\\s*auxinux\\.usb\\s+${vendorId}:${productId}\\b`, "im").test(cfg)) {
    await fs.rm(stableUsbHostPath(vendorId, productId), { force: true }).catch(() => {});
  }
  await restartLxcIfRunning(name);
  return { ok: true };
}

/** Returns the LXC arch names that are compatible with the host CPU architecture. */
function getAllowedLxcArchs(): string[] {
  const nodeArch = os.arch(); // "x64" | "arm64" | "arm" | "ia32" | ...
  if (nodeArch === "arm64" || nodeArch === "arm") {
    return ["arm64", "armhf", "armel", "arm"];
  }
  // Default: x86_64 host → only amd64 / i386
  return ["amd64", "i386"];
}

async function getTemplates(refresh: boolean) {
  const allowedArchs = getAllowedLxcArchs();

  if (!refresh) {
    try {
      const stat = await fs.stat(TEMPLATE_CACHE_FILE);
      if (Date.now() - stat.mtimeMs < TEMPLATE_CACHE_TTL) {
        const all = JSON.parse(await fs.readFile(TEMPLATE_CACHE_FILE, "utf8")) as Array<{ arch: string }>;
        return all.filter((t) => allowedArchs.includes(t.arch));
      }
    } catch {}
  }

  try {
    const cached = new Set(await listCache());
    const templates = (await fetchLxcImageIndex()).map((entry) => ({
      name: `${entry.dist}:${entry.release}:${entry.arch}:${entry.variant}`,
      dist: entry.dist,
      release: entry.release,
      arch: entry.arch,
      variant: entry.variant,
      description: `${entry.dist} ${entry.release} on ${entry.arch} (${entry.variant})`,
      cached: cached.has(templateKey(entry)) || cached.has(`${entry.dist}/${entry.release}`),
    })).sort((a, b) => a.name.localeCompare(b.name));
    // Cache all architectures; filtering happens at read time based on current arch
    await fs.mkdir(path.dirname(TEMPLATE_CACHE_FILE), { recursive: true });
    await writeFileAtomic(TEMPLATE_CACHE_FILE, JSON.stringify(templates));
    return templates.filter((t) => allowedArchs.includes(t.arch));
  } catch (error) {
    const cached = await listCache();
    const cachedTemplates = cached
      .map((key) => {
        const [dist, release, arch, variant] = key.split("/");
        if (!dist || !release || !arch || !variant) return null;
        return {
          name: `${dist}:${release}:${arch}:${variant}`,
          dist,
          release,
          arch,
          variant,
          description: `${dist} ${release} on ${arch} (${variant}) - cached`,
          cached: true,
        };
      })
      .filter((entry): entry is { name: string; dist: string; release: string; arch: string; variant: string; description: string; cached: boolean } => !!entry);

    const fallback = [
      { name: "debian:trixie:amd64:default", dist: "debian", release: "trixie", arch: "amd64", variant: "default", description: `debian trixie on amd64 (default) - catalog unavailable: ${errorMessage(error)}`, cached: false },
      { name: "debian:bookworm:amd64:default", dist: "debian", release: "bookworm", arch: "amd64", variant: "default", description: "debian bookworm on amd64 (default)", cached: false },
      { name: "ubuntu:noble:amd64:default", dist: "ubuntu", release: "noble", arch: "amd64", variant: "default", description: "ubuntu noble on amd64 (default)", cached: false },
      { name: "ubuntu:jammy:amd64:default", dist: "ubuntu", release: "jammy", arch: "amd64", variant: "default", description: "ubuntu jammy on amd64 (default)", cached: false },
      { name: "alpine:3.21:amd64:default", dist: "alpine", release: "3.21", arch: "amd64", variant: "default", description: "alpine 3.21 on amd64 (default)", cached: false },
      { name: "rockylinux:10:amd64:default", dist: "rockylinux", release: "10", arch: "amd64", variant: "default", description: "rockylinux 10 on amd64 (default)", cached: false },
      { name: "debian:trixie:arm64:default", dist: "debian", release: "trixie", arch: "arm64", variant: "default", description: "debian trixie on arm64 (default)", cached: false },
      { name: "ubuntu:noble:arm64:default", dist: "ubuntu", release: "noble", arch: "arm64", variant: "default", description: "ubuntu noble on arm64 (default)", cached: false },
      { name: "alpine:3.21:arm64:default", dist: "alpine", release: "3.21", arch: "arm64", variant: "default", description: "alpine 3.21 on arm64 (default)", cached: false },
      { name: "rockylinux:10:arm64:default", dist: "rockylinux", release: "10", arch: "arm64", variant: "default", description: "rockylinux 10 on arm64 (default)", cached: false },
    ];
    const byName = new Map([...fallback, ...cachedTemplates].map((entry) => [entry.name, entry]));
    return [...byName.values()].filter((t) => allowedArchs.includes(t.arch));
  }
}

async function listCache() {
  const cacheDir = LXC_DOWNLOAD_CACHE_DIR;
  try {
    const entries = new Set<string>();
    const dists = await fs.readdir(cacheDir);
    for (const dist of dists) {
      const releases = await fs.readdir(path.join(cacheDir, dist)).catch(() => []);
      for (const release of releases) {
        const releaseDir = path.join(cacheDir, dist, release);
        const archs = await fs.readdir(releaseDir).catch(() => []);
        for (const arch of archs) {
          const archDir = path.join(releaseDir, arch);
          const variants = await fs.readdir(archDir).catch(() => []);
          for (const variant of variants) {
            const variantDir = path.join(archDir, variant);
            const hasVariantFiles = await Promise.all([
              fs.access(path.join(variantDir, "meta.tar.xz")).then(() => true).catch(() => false),
              fs.access(path.join(variantDir, "rootfs.tar.xz")).then(() => true).catch(() => false),
            ]);
            if (hasVariantFiles.every(Boolean)) {
              entries.add(`${dist}/${release}/${arch}/${variant}`);
            }

            const builds = await fs.readdir(variantDir).catch(() => []);
            for (const build of builds) {
              const buildDir = path.join(variantDir, build);
              const hasFiles = await Promise.all([
                fs.access(path.join(buildDir, "meta.tar.xz")).then(() => true).catch(() => false),
                fs.access(path.join(buildDir, "rootfs.tar.xz")).then(() => true).catch(() => false),
              ]);
              if (hasFiles.every(Boolean)) {
                entries.add(`${dist}/${release}/${arch}/${variant}`);
              }
            }
          }
        }

        const hasLegacyFiles = await Promise.all([
          fs.access(path.join(releaseDir, "meta.tar.xz")).then(() => true).catch(() => false),
          fs.access(path.join(releaseDir, "rootfs.tar.xz")).then(() => true).catch(() => false),
        ]);
        if (hasLegacyFiles.every(Boolean)) {
          entries.add(`${dist}/${release}`);
        }
      }
    }
    return [...entries];
  } catch {
    return [];
  }
}

async function cacheTemplate(p: Record<string, unknown>) {
  const spec = normalizeTemplateSpec(p.dist, p.release, p.arch, p.variant);
  await ensureCachedLxcTemplate(spec);
  return { ok: true, ...spec };
}

async function clearCache() {
  await fs.rm(LXC_DOWNLOAD_CACHE_DIR, { recursive: true, force: true });
  await fs.unlink(TEMPLATE_CACHE_FILE).catch(() => {});
  return { ok: true };
}

async function deleteCacheEntry(dist: string, release: string) {
  if (!dist || !release) throw new Error("dist and release are required");
  // Prevent path traversal: only allow safe distribution/release name characters
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(dist) || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(release)) {
    throw new Error("Invalid dist or release format");
  }
  const target = path.join(LXC_DOWNLOAD_CACHE_DIR, dist, release);
  // Ensure resolved path stays inside the expected base directory
  const baseDir = LXC_DOWNLOAD_CACHE_DIR;
  if (!target.startsWith(baseDir + "/")) {
    throw new Error("Path traversal detected");
  }
  await fs.rm(target, { recursive: true, force: true });
  const distDir = path.join(LXC_DOWNLOAD_CACHE_DIR, dist);
  const remaining = await fs.readdir(distDir).catch(() => []);
  if (remaining.length === 0) {
    await fs.rm(distDir, { recursive: true, force: true }).catch(() => {});
  }
  await fs.unlink(TEMPLATE_CACHE_FILE).catch(() => {});
  return { ok: true };
}

function validateSnapshotName(value: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(value)) {
    throw new Error("Invalid snapshot name: use 1-64 alphanumeric, dot, hyphen or underscore characters");
  }
  return value;
}

function normalizeSnapshotCreatedAt(value?: string | null) {
  if (!value) return "";
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : "";
}

function firstValidSnapshotDate(...values: Array<string | null | undefined>) {
  for (const value of values) {
    const normalized = normalizeSnapshotCreatedAt(value);
    if (normalized) return normalized;
  }
  return "";
}

async function getLxcState(name: string) {
  return (await lxcCmd("lxc-info", "-n", name, "-sH").catch(() => "")).trim().toUpperCase();
}

async function stopForSnapshot(name: string) {
  await lxcCmd("lxc-stop", "-n", name, "-t", "30").catch(async () => {
    await lxcCmd("lxc-stop", "-n", name, "-k");
  });
  // Frozen, stopping or unreadable is not stopped: its files are still in use.
  for (let attempt = 0; attempt < 30; attempt += 1) {
    if (await getLxcState(name) === "STOPPED") return;
    await sleep(1000);
  }
  throw new Error(`Container ${name} did not stop`);
}

function manualSnapshotDir(name: string, snapName: string) {
  return path.join(LXC_MANUAL_SNAPSHOT_DIR, name, snapName);
}

function manualSnapshotMetadataPath(name: string, snapName: string) {
  return path.join(manualSnapshotDir(name, snapName), "metadata.json");
}

function manualSnapshotContainerDir(name: string, snapName: string) {
  return path.join(manualSnapshotDir(name, snapName), "container");
}

/** Where a v2 snapshot stores a rootfs that lives outside /var/lib/lxc/<name>. */
function manualSnapshotRootfsDir(name: string, snapName: string) {
  return path.join(manualSnapshotDir(name, snapName), "rootfs");
}

/**
 * Resolve the rootfs only when it sits outside the container directory.
 * Returns undefined for the classic layout, where copying
 * /var/lib/lxc/<name> already includes rootfs/.
 */
async function externalRootfsPath(name: string): Promise<string | undefined> {
  const rootfs = await containerRootfsPath(name);
  return isExternalRootfs(path.join(LXC_DIR, name), rootfs) ? rootfs : undefined;
}

async function readManualSnapshotMetadata(name: string, snapName: string): Promise<ManualLxcSnapshotMetadata | null> {
  try {
    const raw = await fs.readFile(manualSnapshotMetadataPath(name, snapName), "utf8");
    const parsed = JSON.parse(raw) as Partial<ManualLxcSnapshotMetadata>;
    if (!MANUAL_SNAPSHOT_FORMATS.includes(parsed.format as typeof MANUAL_SNAPSHOT_FORMATS[number]) || parsed.containerName !== name || parsed.snapshotName !== snapName) {
      return null;
    }
    return parsed as ManualLxcSnapshotMetadata;
  } catch {
    return null;
  }
}

async function hasManualSnapshot(name: string, snapName: string) {
  if (!await readManualSnapshotMetadata(name, snapName)) return false;
  return fs.stat(manualSnapshotContainerDir(name, snapName)).then((stat) => stat.isDirectory()).catch(() => false);
}

/** Start again a container stopped for an operation; the operation's own result stands. */
async function restartAfter(name: string): Promise<string[]> {
  try {
    await lxcCmd("lxc-start", "-n", name, "-d");
    return [];
  } catch (error) {
    const message = `Container ${name} was stopped for this operation and could not be started again: ${errorMessage(error)}`;
    console.error(`[lxc] ${message}`);
    return [message];
  }
}

async function readSnapshotEntries(name: string) {
  const candidates = [
    path.join(LXC_DIR, name, "snaps"),
    path.join(LXC_SNAPSHOT_DIR, name),
    path.join(LXC_MANUAL_SNAPSHOT_DIR, name),
  ];
  const snapshots = new Map<string, { name: string; createdAt: string; description: string }>();
  for (const snapshotsDir of candidates) {
    const entries = await fs.readdir(snapshotsDir, { withFileTypes: true }).catch(() => []);
    await Promise.all(entries
      .filter((entry) => entry.isDirectory())
      .filter((entry) => !entry.name.startsWith(".tmp-"))
      .map(async (entry) => {
        const fullPath = path.join(snapshotsDir, entry.name);
        const stat = await fs.stat(fullPath).catch(() => null);
        const manual = await readManualSnapshotMetadata(name, entry.name);
        const existing = snapshots.get(entry.name);
        snapshots.set(entry.name, {
          name: entry.name,
          createdAt: firstValidSnapshotDate(existing?.createdAt, manual?.createdAt, stat?.mtime.toISOString()),
          description: existing?.description || manual?.description || "",
        });
      }));
  }
  return [...snapshots.values()].sort((a, b) => a.name.localeCompare(b.name));
}

async function createManualSnapshot(name: string, snapName: string, live: boolean, description?: string, emit?: ProgressEmitter) {
  const safeSnapName = validateSnapshotName(snapName);
  const sourceDir = path.join(LXC_DIR, name);
  const finalDir = manualSnapshotDir(name, safeSnapName);
  const parentDir = path.dirname(finalDir);
  const tmpDir = path.join(parentDir, `.tmp-${safeSnapName}-${Date.now()}`);

  if (await fs.lstat(finalDir).then(() => true, () => false)) {
    throw new Error(`Snapshot ${safeSnapName} already exists`);
  }

  await fs.mkdir(parentDir, { recursive: true });
  // One operation at a time per container: any other temporary copy was left by a crash.
  for (const stale of (await fs.readdir(parentDir)).filter((entry) => entry.startsWith(".tmp-"))) {
    await fs.rm(path.join(parentDir, stale), { recursive: true, force: true }).catch(() => {});
  }

  // A relocated rootfs is NOT under sourceDir, so copying sourceDir alone
  // produces a snapshot holding just the config — which is why rolling one back
  // changed nothing.
  const externalRootfs = await externalRootfsPath(name);
  await assertRootfsAvailable(name);

  // A manual snapshot is a full copy of the rootfs (tens of GB is common), so
  // report real progress: bytes consumed on the destination filesystem vs the
  // source size. statfs is O(1) — no tree walk while cp is hammering the disk.
  const sourceBytes = await treeSizeBytes(sourceDir);
  const externalBytes = externalRootfs ? await treeSizeBytes(externalRootfs) : 0;
  const totalBytes = sourceBytes !== undefined && externalBytes !== undefined ? sourceBytes + externalBytes : undefined;
  // The copy lands on the system disk by default: filling it stops the host.
  await assertFreeSpace(parentDir, totalBytes ?? 0, `the snapshot of container '${name}'`);
  const freeAtStart = await freeBytes(parentDir);
  const progressTimer = emit && totalBytes && freeAtStart !== null
    ? setInterval(() => {
        void freeBytes(parentDir).then((free) => {
          if (free === null) return;
          const copied = Math.max(0, Math.min(totalBytes, freeAtStart - free));
          emit({ percent: Math.floor((copied / totalBytes) * 100), bytesCurrent: copied, bytesTotal: totalBytes, message: "Copying container filesystem" });
        });
      }, 3000)
    : undefined;

  try {
    await fs.mkdir(tmpDir, { recursive: true, mode: 0o700 });
    await copyContainerTree(sourceDir, path.join(tmpDir, "container"), live);
    if (externalRootfs) await copyContainerTree(externalRootfs, path.join(tmpDir, "rootfs"), live);
    const metadata: ManualLxcSnapshotMetadata = {
      format: "auxinux-lxc-snapshot-v2",
      containerName: name,
      snapshotName: safeSnapName,
      createdAt: new Date().toISOString(),
      description: description?.trim() || undefined,
      externalRootfsPath: externalRootfs,
    };
    await fs.writeFile(path.join(tmpDir, "metadata.json"), JSON.stringify(metadata, null, 2));
    await fs.rename(tmpDir, finalDir);
    return { ok: true, fallback: "manual" };
  } catch (error) {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  } finally {
    if (progressTimer) clearInterval(progressTimer);
  }
}

/** An empty rootfs means its storage is not mounted: a copy of it would be a backup of nothing. */
async function assertRootfsAvailable(name: string): Promise<string> {
  const rootfs = await containerRootfsPath(name);
  if (!(await isPopulatedDir(rootfs))) {
    throw new Error(`The root filesystem of container '${name}' is missing or empty at ${rootfs} (storage not mounted?)`);
  }
  return rootfs;
}

async function createSnapshot(name: string, snapName: string, op: GuestOp, description?: string, freeze = false, emit?: ProgressEmitter) {
  const safeSnapName = validateSnapshotName(snapName);
  const state = await getLxcState(name);
  // Hot snapshot by default: production containers keep running. We only stop
  // the container when the caller explicitly asks for an app-consistent
  // snapshot (freeze). The crash-consistent copy of a synced rootfs is the
  // same guarantee as a live VM snapshot.
  const stopDuringSnapshot = freeze && state === "RUNNING";
  op.allowStart = !stopDuringSnapshot;

  // Flush dirty pages before copying the live rootfs.
  await execFileAsync("sync").catch(() => {});

  const take = async (): Promise<Record<string, unknown>> => {
    // Unless it was stopped here, the container may be started during the copy.
    const live = !stopDuringSnapshot;
    if (LXC_SNAPSHOT_MODE === "native") {
      let nativeError: unknown;
      try {
        await lxcCmd("lxc-snapshot", "-n", name, "-N", safeSnapName);
        const snapshots = await listSnapshots(name);
        if (snapshots.some((snapshot) => snapshot.name === safeSnapName)) {
          return { ok: true };
        }
        nativeError = new Error(`lxc-snapshot completed but ${safeSnapName} was not listed`);
      } catch (error) {
        nativeError = error;
      }

      const result = await createManualSnapshot(name, safeSnapName, live, description, emit);
      return { ...result, nativeError: errorMessage(nativeError) };
    }

    return createManualSnapshot(name, safeSnapName, live, description, emit);
  };

  if (!stopDuringSnapshot) return take();
  let warnings: string[] = [];
  let result: Record<string, unknown>;
  try {
    await stopForSnapshot(name);
    // Awaited here: the container used to be started again as soon as the copy
    // began, which defeated the point of stopping it.
    result = await take();
  } finally {
    warnings = await restartAfter(name);
  }
  return warnings.length > 0 ? { ...result, warnings } : result;
}

async function listSnapshots(name: string) {
  // Native snapshots live in one of these two directories: without either there is nothing to ask LXC.
  const hasNative = (await Promise.all([path.join(LXC_DIR, name, "snaps"), path.join(LXC_SNAPSHOT_DIR, name)].map(isPopulatedDir))).some(Boolean);
  const out = hasNative ? await lxcCmd("lxc-snapshot", "-n", name, "-L").catch(() => "") : "";
  const snaps = new Map<string, { name: string; createdAt: string; description: string }>();
  for (const line of out.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    if (lower === "no snapshots" || lower.startsWith("no snapshot")) continue;
    const snapshotName = trimmed.split(/\s+/)[0];
    if (!snapshotName || snapshotName.toLowerCase().includes("snapshot")) continue;
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(snapshotName)) continue;
    const rest = trimmed.slice(snapshotName.length).trim();
    const parentheticalValues = [...rest.matchAll(/\(([^)]+)\)/g)].map((match) => match[1]);
    const createdAt = firstValidSnapshotDate(rest.replace(/\([^)]*\)/g, " "), ...parentheticalValues);
    snaps.set(snapshotName, { name: snapshotName, createdAt, description: "" });
  }
  for (const entry of await readSnapshotEntries(name)) {
    const existing = snaps.get(entry.name);
    snaps.set(entry.name, existing ? { ...existing, createdAt: firstValidSnapshotDate(existing.createdAt, entry.createdAt) } : entry);
  }
  return [...snaps.values()].sort((a, b) => a.name.localeCompare(b.name));
}

async function rollbackSnapshot(name: string, snapName: string) {
  const safeSnapName = validateSnapshotName(snapName);
  if (!(await hasManualSnapshot(name, safeSnapName))) {
    const known = await listSnapshots(name);
    if (!known.some((snapshot) => snapshot.name === safeSnapName)) throw new Error(`Snapshot ${safeSnapName} not found`);
    const wasRunning = await stopForRollback(name);
    let warnings: string[] = [];
    try {
      await lxcCmd("lxc-snapshot", "-n", name, "-r", safeSnapName);
    } finally {
      if (wasRunning) warnings = await restartAfter(name);
    }
    return { ok: true, ...(warnings.length > 0 ? { warnings } : {}) };
  }

  const metadata = await readManualSnapshotMetadata(name, safeSnapName);
  const currentDir = path.join(LXC_DIR, name);
  const snapshotContainerDir = manualSnapshotContainerDir(name, safeSnapName);
  const snapshotRootfsDir = manualSnapshotRootfsDir(name, safeSnapName);

  // The snapshot's own record of where the rootfs lived wins: the current
  // config may have been edited since.
  const targetRootfs = metadata?.externalRootfsPath;
  const restorable = checkSnapshotRestorable(safeSnapName, targetRootfs, targetRootfs !== undefined && await isPopulatedDir(snapshotRootfsDir));
  if (!restorable.ok) throw new Error(restorable.reason);
  if (targetRootfs) {
    if (!path.isAbsolute(targetRootfs) || isProtectedHostDir(targetRootfs)) throw new Error(`Snapshot ${safeSnapName} names an invalid rootfs location: ${targetRootfs}`);
    if (!(await fs.stat(path.dirname(targetRootfs)).then((st) => st.isDirectory(), () => false))) {
      throw new Error(`${path.dirname(targetRootfs)} is not available (storage not mounted?): rolling back would fill the system disk instead`);
    }
  }

  // Everything is copied beside its final place first: the container keeps
  // running meanwhile, and a full disk or a failed copy changes nothing.
  const stamp = Date.now();
  const newDir = path.join(LXC_DIR, `.rollback-new-${name}-${stamp}`);
  const oldDir = path.join(LXC_DIR, `.rollback-${name}-${stamp}`);
  const newRootfs = targetRootfs && `${targetRootfs}.rollback-new-${stamp}`;
  const oldRootfs = targetRootfs && `${targetRootfs}.rollback-${stamp}`;
  const discard = (dir: string | undefined) => (dir ? fs.rm(dir, { recursive: true, force: true }).catch(() => {}) : undefined);
  let warnings: string[] = [];
  try {
    await assertFreeSpace(LXC_DIR, await treeSizeBytes(snapshotContainerDir) ?? 0, `the rollback of container '${name}'`);
    await copyContainerTree(snapshotContainerDir, newDir, false);
    if (targetRootfs && newRootfs) {
      await assertFreeSpace(path.dirname(targetRootfs), await treeSizeBytes(snapshotRootfsDir) ?? 0, `the rollback of container '${name}'`);
      await copyContainerTree(snapshotRootfsDir, newRootfs, false);
    }
    const wasRunning = await stopForRollback(name);
    const undo: Array<() => Promise<unknown>> = [];
    try {
      const swap = async (current: string, old: string, next: string) => {
        const hadCurrent = await fs.rename(current, old).then(() => true, (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return false;
          throw error;
        });
        if (hadCurrent) undo.push(() => fs.rename(old, current));
        await fs.rename(next, current);
        undo.push(() => fs.rename(current, next));
      };
      if (targetRootfs && oldRootfs && newRootfs) await swap(targetRootfs, oldRootfs, newRootfs);
      await swap(currentDir, oldDir, newDir);
      undo.length = 0;
    } finally {
      for (const step of undo.reverse()) await step().catch((error) => console.error(`[lxc] undoing the rollback of ${name}:`, errorMessage(error)));
      if (wasRunning) warnings = await restartAfter(name);
    }
    await discard(oldRootfs);
    await discard(oldDir);
  } finally {
    await discard(newRootfs);
    await discard(newDir);
  }
  return { ok: true, ...(warnings.length > 0 ? { warnings } : {}) };
}

/** Stop the container whatever its state; true when it was running (to be started again). */
async function stopForRollback(name: string): Promise<boolean> {
  const state = await getLxcState(name);
  if (state === "STOPPED") return false;
  if (!state) throw new Error(`The state of container ${name} cannot be read: not touching its files`);
  // A frozen container only stops once thawed.
  if (state === "FROZEN") await lxcCmd("lxc-unfreeze", "-n", name).catch(() => {});
  await stopForSnapshot(name);
  return true;
}

async function deleteSnapshot(name: string, snapName: string) {
  const safeSnapName = validateSnapshotName(snapName);
  if (await hasManualSnapshot(name, safeSnapName)) {
    await fs.rm(manualSnapshotDir(name, safeSnapName), { recursive: true, force: true });
    return { ok: true };
  }
  const existing = await listSnapshots(name);
  if (!existing.some((snapshot) => snapshot.name === safeSnapName)) {
    return { ok: true };
  }
  await lxcCmd("lxc-snapshot", "-n", name, "-d", safeSnapName).catch(async () => {
    await fs.rm(path.join(LXC_DIR, name, "snaps", safeSnapName), { recursive: true, force: true }).catch(() => {});
    await fs.rm(path.join(LXC_SNAPSHOT_DIR, name, safeSnapName), { recursive: true, force: true }).catch(() => {});
  });
  // A manual snapshot whose metadata is damaged is listed too, and must be deletable.
  await fs.rm(manualSnapshotDir(name, safeSnapName), { recursive: true, force: true });
  return { ok: true };
}

async function backupContainer(p: Record<string, unknown>, emit?: ProgressEmitter) {
  const name = p.name as string;
  const storagePool = p.storagePool;
  if (typeof storagePool !== "string" || !path.isAbsolute(storagePool)) throw new Error("Invalid storagePool: must be an absolute path");
  if (p.filename !== undefined && (typeof p.filename !== "string" || !/^[A-Za-z0-9_][A-Za-z0-9_.+-]{0,250}$/.test(p.filename))) throw new Error("Invalid file name");
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  // When the caller names the file, match the compressor to its extension so
  // contents and name agree; otherwise pick the best available compressor.
  // Reconcile the extension in case zstd was requested but unavailable (fallback).
  const level = typeof p.compressionLevel === "number" ? (p.compressionLevel as number) : undefined;
  const compressor = p.filename
    ? await resolveCompressorForFilename(p.filename as string, level)
    : await resolveCompressor(level);
  const filename = p.filename
    ? retargetArchiveExt(p.filename as string, compressor.ext)
    : `lxc-${name}-${timestamp}.${compressor.ext}`;
  const destDir = path.join(storagePool, "backups");
  await fs.mkdir(destDir, { recursive: true });
  const destPath = path.join(destDir, filename);
  // Never over an earlier backup: a failure would then delete it.
  if (await fs.lstat(destPath).then(() => true, () => false)) throw new Error(`${filename} already exists`);
  await assertRootfsAvailable(name);
  const state = (await lxcCmd("lxc-info", "-n", name, "-sH").catch(() => "")).trim().toUpperCase();
  // Hot backup by default: a running production container must keep serving.
  // Opt-in `freeze` gives an application-consistent snapshot at the cost of a
  // brief pause. Without it we take a crash-consistent backup of the live
  // rootfs (the same guarantee you get from a power-loss / VM live backup).
  const wantsFreeze = p.freeze === true;
  const isRunning = state === "RUNNING";
  let frozen = false;

  // Flush dirty pages so the on-disk image is as consistent as possible before
  // we start reading it while the container keeps writing.
  await execFileAsync("sync").catch(() => {});

  const containerDir = path.join(LXC_DIR, name);
  // When the rootfs was relocated onto a storage pool it is NOT under
  // containerDir; archiving containerDir alone yields a backup holding only the
  // config. Store it as a sibling `rootfs/` member so restore can find it.
  const externalRootfs = await externalRootfsPath(name);
  // Uncompressed source size → lets pv report a REAL progress percentage
  // (bytes archived / total), instead of a fictional ticking bar.
  // Keep the "unknown size" semantics: a partial total would make pv report a
  // wildly optimistic percentage, since the rootfs is the bulk of the archive.
  const containerBytes = await treeSizeBytes(containerDir);
  const rootfsBytes = externalRootfs ? await treeSizeBytes(externalRootfs) : 0;
  const totalBytes = containerBytes !== undefined && rootfsBytes !== undefined
    ? containerBytes + rootfsBytes
    : undefined;
  // Compressed size unknown: refuse what cannot fit even at a 10:1 ratio.
  await assertFreeSpace(destDir, (totalBytes ?? 0) * 0.1, `the backup of container '${name}'`);
  // tar streams the archive to stdout (`-cf -`); it tolerates files that change
  // while a running container is read (otherwise it exits 1 and "fails").
  const tarArgs = buildBackupTarArgs(containerDir, externalRootfs);

  try {
    if (wantsFreeze && isRunning) {
      await lxcCmd("lxc-freeze", "-n", name);
      frozen = true;
    }
    await runTarPipeline({ tarArgs, compressor, destPath, totalBytes, emit, tolerateTarExit1: true });
  } catch (err) {
    await fs.unlink(destPath).catch(() => {});
    throw err;
  } finally {
    if (frozen) {
      await lxcCmd("lxc-unfreeze", "-n", name).catch(() => {});
    }
  }

  const stat = await fs.stat(destPath);
  return { ok: true, filename, sizeBytes: stat.size, destPath };
}

async function restoreContainerBackup(p: Record<string, unknown>) {
  const sourcePath = p.sourcePath;
  if (typeof sourcePath !== "string" || !path.isAbsolute(sourcePath)) throw new Error("Invalid backup path: must be absolute");
  const archiveStat = await fs.stat(sourcePath);
  if (!archiveStat.isFile()) throw new Error("Invalid backup: not a regular file");
  const name = p.name as string;
  const bridge = (p.bridge as string | undefined) ?? "lxcbr0";
  // Always one in the config: without it the container gets a new address at every start.
  const macAddress = (p.macAddress as string | undefined)?.trim() || generateRandomMac();
  const ipv4 = (p.ipv4 as string | undefined)?.trim() || undefined;
  const ipv4Gateway = (p.ipv4Gateway as string | undefined)?.trim() || undefined;
  const dnsServers = ((p.dnsServers as string[] | undefined) ?? []).filter(Boolean);
  const autostart = (p.autostart as boolean | undefined) ?? false;

  await ensureHostBridgeReady(bridge);

  const destDir = path.join(LXC_DIR, name);
  // B10: an existing /var/lib/lxc/<name> (even with an unreadable config) is
  // an existing container — never wipe it to make room for a restore.
  const destExists = await fs.lstat(destDir).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return false;
    throw error;
  });
  if (destExists || await hasUsableContainer(name)) {
    throw Object.assign(new Error(`LXC container ${name} already exists`), { code: "EXISTS" });
  }
  await assertFreeSpace(LXC_DIR, archiveStat.size, `the restore of container '${name}'`);
  // Orphaned snapshots of an earlier container with this name (B9).
  await removeContainerSnapshots(name);

  // Extract under LXC_DIR (same filesystem as the destination) rather than
  // /tmp, so full container rootfs images don't hit a small tmpfs limit.
  const tempDir = await fs.mkdtemp(path.join(LXC_DIR, ".auxinux-lxc-restore-"));
  let restored = false;

  try {
    // Decompress by extension so both legacy .tar.gz and new .tar.zst restore.
    // --numeric-owner: container uids/gids come from the archive as-is, never
    // through the host's user names (older archives store names).
    await execFileAsync("tar", ["--use-compress-program", decompressorFor(sourcePath), "--numeric-owner", ...XATTR_ARGS, "-xf", sourcePath, "-C", tempDir], { maxBuffer: 64 * 1024 * 1024 });
    // Prefer a top-level "<container>/config": the recursive search below would
    // otherwise happily match something like rootfs/etc/config and treat a
    // guest directory as the container definition.
    const topLevel = await fs.readdir(tempDir, { withFileTypes: true }).catch(() => []);
    let directDir: string | null = null;
    for (const entry of topLevel) {
      if (!entry.isDirectory() || entry.name === "rootfs") continue;
      const candidate = path.join(tempDir, entry.name);
      if (await fs.stat(path.join(candidate, "config")).then((st) => st.isFile()).catch(() => false)) {
        directDir = candidate;
        break;
      }
    }
    const extractedDir = directDir ?? await findFileRecursive(tempDir, (fullPath) => path.basename(fullPath) === "config")
      .then((configFile) => configFile ? path.dirname(configFile) : null);
    const sourceDir = extractedDir ?? await findDirectoryContaining(tempDir, path.basename(destDir));
    if (!sourceDir) {
      throw new Error("Unable to locate extracted LXC container data");
    }

    // Moved, not copied: same filesystem, and a copy needed twice the space.
    await fs.rename(sourceDir, destDir);
    await fs.chmod(destDir, 0o770);

    // An archive produced from a container whose rootfs was relocated carries it
    // as a sibling `rootfs/` member. Put it back inside the restored container
    // so the result is self-contained.
    const archivedRootfs = path.join(tempDir, "rootfs");
    const hasArchivedRootfs = path.resolve(archivedRootfs) !== path.resolve(sourceDir)
      && await fs.lstat(archivedRootfs).then((st) => st.isDirectory()).catch(() => false);
    if (hasArchivedRootfs) {
      const restoredRootfs = path.join(destDir, "rootfs");
      await fs.rm(restoredRootfs, { recursive: true, force: true }).catch(() => {});
      await fs.rename(archivedRootfs, restoredRootfs);
    }

    // H2: the archive is untrusted. Its rootfs must be a real directory (a
    // `rootfs -> /` symlink would make the host's / the container's root) and
    // its config is rebuilt from an allow-list (no hooks, host mounts,
    // unconfined AppArmor, capability or device grants, phys NICs...).
    const rootfsStat = await fs.lstat(path.join(destDir, "rootfs")).catch(() => null);
    if (!rootfsStat || rootfsStat.isSymbolicLink() || !rootfsStat.isDirectory()) {
      throw new Error("Invalid LXC backup: the container rootfs is missing or is not a real directory");
    }
    const cfgStat = await fs.lstat(path.join(destDir, "config")).catch(() => null);
    if (!cfgStat || !cfgStat.isFile()) throw new Error("Invalid LXC backup: config is not a regular file");
    const sanitized = sanitizeRestoredLxcConfig(await fs.readFile(path.join(destDir, "config"), "utf8"), LXC_TEMPLATE_CONFIG_DIR);
    if (sanitized.dropped.length > 0) {
      console.warn(`[lxc] restore ${name}: dropped ${sanitized.dropped.length} unsafe config line(s): ${sanitized.dropped.join(" | ").slice(0, 2000)}`);
    }
    let cfg = dropManualNetworkMark(sanitized.config);
    const originalName = path.basename(sourceDir);

    cfg = cfg.replace(new RegExp(`/var/lib/lxc/${escapeRegExp(originalName)}/rootfs`, "g"), `/var/lib/lxc/${name}/rootfs`);
    // Any rootfs path inherited from the source container must be neutralised:
    // left as-is, a container restored under a new name would mount — and write
    // into — the ORIGINAL container's rootfs on the storage pool.
    cfg = cfg.replace(/^lxc\.rootfs\.path\s*=.*$/gim, `lxc.rootfs.path = dir:${path.join(destDir, "rootfs")}`);
    cfg = cfg.replace(/^lxc\.uts\.name\s*=.*$/gim, `lxc.uts.name = ${name}`);
    await writeContainerHostname(name, name);

    const setOrRemove = (key: string, value?: string) => {
      const regex = new RegExp(`^${key.replace(/\./g, "\\.")}\\s*=.*$`, "gim");
      if (value) {
        cfg = regex.test(cfg) ? cfg.replace(regex, `${key} = ${value}`) : `${cfg.trim()}\n${key} = ${value}\n`;
      } else {
        cfg = cfg.replace(regex, "");
      }
    };

    setOrRemove("lxc.net.0.link", bridge);
    setOrRemove("lxc.net.0.hwaddr", macAddress);
    if (ipv4) {
      setOrRemove("lxc.net.0.ipv4.address", ipv4);
      setOrRemove("lxc.net.0.ipv4.gateway", ipv4Gateway);
    } else {
      setOrRemove("lxc.net.0.ipv4.address");
      setOrRemove("lxc.net.0.ipv4.gateway");
    }
    setOrRemove("lxc.start.auto", autostart ? "1" : "0");
    // Optional resource overrides — only when the restore explicitly modifies
    // them; otherwise the container keeps its original CPU/RAM limits.
    if (p.cpuCores !== undefined) {
      setOrRemove("lxc.cgroup2.cpu.max", `${(p.cpuCores as number) * 100000} 100000`);
    }
    if (p.memoryMb !== undefined) {
      setOrRemove("lxc.cgroup2.memory.max", `${p.memoryMb as number}M`);
    }
    cfg = `${stripInvalidDhcpAutoLines(cfg)}\n`;
    // Restored beside its origin, the secondary cards would share their MAC.
    const usedMacs = await macsOfOtherContainers(name);
    cfg = cfg.replace(/^(lxc\.net\.[1-9]\d*\.hwaddr\s*=\s*)(\S+)$/gim, (line, key: string, mac: string) => (usedMacs.has(mac.toLowerCase()) ? `${key}${generateRandomMac()}` : line));
    await writeFileAtomic(path.join(destDir, "config"), cfg);
    // Archives of privileged containers (or from a host with another id range)
    // come back unprivileged, mapped on this host's range.
    await ensureUnprivileged(name);
    await configureContainerNetwork(name, ipv4, ipv4Gateway);
    await writeContainerDns(name, dnsServers);
    restored = true;
    return { ok: true, name, droppedConfigLines: sanitized.dropped.length };
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    // A failed restore must not leave a half-restored (and now "existing",
    // per B10) container directory behind. destDir did not exist before.
    if (!restored) await fs.rm(destDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function macsOfOtherContainers(name: string): Promise<Set<string>> {
  const macs = new Set<string>();
  for (const other of await definedContainers()) {
    if (other === name) continue;
    for (const nic of parseLxcNics(await readConfig(other).catch(() => ""))) if (nic.hwaddr) macs.add(nic.hwaddr.toLowerCase());
  }
  return macs;
}

/**
 * Restore a Proxmox CT from a PBS snapshot: the root.pxar archive is extracted
 * as root with its ownership untouched (Proxmox stores unprivileged CT files
 * with their in-container ids, 0-based), then shifted onto this host's
 * unprivileged id range.
 */
async function restoreContainerFromPbs(p: Record<string, unknown>, emit?: ProgressEmitter) {
  const conn = validatePbsConnection(p.connection);
  const snapshot = String(p.snapshot ?? "");
  if (parseSnapshotRef(snapshot).type !== "ct") throw new Error("This PBS snapshot is not a container backup");
  const name = String(p.name ?? "");
  validateSafePart(name, "name");
  const rootArchive = String(p.rootArchive ?? "root.pxar.didx");
  if (!/^root\.m?pxar\.didx$/.test(rootArchive)) throw new Error("Invalid root archive name");
  const defaultBridge = (p.bridge as string | undefined)?.trim() || "lxcbr0";
  const bridgeMap: Record<string, string> = {};
  for (const [from, to] of Object.entries((p.bridgeMap as Record<string, unknown> | undefined) ?? {})) {
    if (typeof to === "string" && to.trim()) bridgeMap[from] = to.trim();
  }
  for (const bridge of [defaultBridge, ...Object.values(bridgeMap)]) {
    if (!/^[a-zA-Z0-9_.-]{1,15}$/.test(bridge)) throw new Error(`Invalid bridge name: ${bridge}`);
  }
  const autostart = p.autostart === true;
  const totalBytes = typeof p.totalBytes === "number" && p.totalBytes > 0 ? p.totalBytes : undefined;
  const storagePoolPath = (p.storagePool as string | undefined)?.trim() || undefined;
  if (storagePoolPath && !path.isAbsolute(storagePoolPath)) throw new Error("Invalid storagePool: must be an absolute path");

  if (await hasUsableContainer(name)) throw new Error(`LXC container ${name} already exists`);
  const containerDir = path.join(LXC_DIR, name);
  // Same layout as lxc_create: config in /var/lib/lxc, rootfs optionally on a pool.
  const rootfsPath = storagePoolPath ? path.join(storagePoolPath, name, "rootfs") : path.join(containerDir, "rootfs");
  for (const dir of new Set([containerDir, path.dirname(rootfsPath)])) {
    const free = await fs.lstat(dir).then(() => false, () => true) || (dir !== containerDir && !(await isPopulatedDir(dir)));
    if (!free) throw new Error(`${dir} already exists — pick another name`);
  }
  await assertFreeSpace(storagePoolPath ?? LXC_DIR, totalBytes ?? 0, `the restore of container '${name}'`);
  // Orphaned snapshots of an earlier container with this name (B9).
  await removeContainerSnapshots(name);

  emit?.({ percent: 2, message: "Reading Proxmox configuration" });
  const spec = parsePveCtConfig(await readPbsBlob(conn, snapshot, "pct.conf.blob"));
  if (typeof p.cpuCores === "number") { spec.cores = p.cpuCores; spec.cpuLimit = undefined; }
  if (typeof p.memoryMb === "number") spec.memoryMb = p.memoryMb;

  const bridges = new Set([defaultBridge, ...spec.nics.map((n) => (n.bridge && bridgeMap[n.bridge]) || defaultBridge)]);
  for (const bridge of bridges) await ensureHostBridgeReady(bridge);

  try {
    await fs.mkdir(containerDir, { recursive: true, mode: 0o750 });
    await fs.mkdir(rootfsPath, { recursive: true });
    emit?.({ percent: 5, message: "Extracting the container filesystem from PBS" });
    let ticks = 0;
    await restorePbsArchive(conn, snapshot, rootArchive, rootfsPath, {
      extraArgs: ["--allow-existing-dirs"],
      onTick: async () => {
        // du walks the whole tree: only every ~15 s.
        if (!totalBytes || ticks++ % 5 !== 0) return;
        const current = await treeSizeBytes(rootfsPath);
        if (current !== undefined) emit?.({ percent: 5 + Math.min(85, (85 * current) / totalBytes), bytesCurrent: current, bytesTotal: totalBytes });
      },
    });

    emit?.({ percent: 92, message: "Writing the container configuration" });
    let include = "/usr/share/lxc/config/common.conf";
    for (const candidate of lxcIncludeCandidates(spec.ostype)) {
      if (await fs.access(candidate).then(() => true, () => false)) { include = candidate; break; }
    }
    const nic0 = spec.nics[0];
    // ip=manual means the guest manages its own network — leave its files alone.
    const manualNetwork = !nic0 || !nic0.ip || nic0.ip === "manual";
    const cfg = `${manualNetwork ? `${MANUAL_NETWORK_MARK}\n` : ""}${buildPveLxcConfig(spec, {
      name,
      rootfsPath,
      include,
      bridgeMap,
      defaultBridge,
      autostart,
      generateMac: generateRandomMac,
    })}`;
    await writeFileAtomic(path.join(containerDir, "config"), cfg);
    // pxar archives hold in-container ids (Proxmox stores unprivileged CTs that
    // way, and privileged ones are 0-based anyway): shift them onto our range.
    emit?.({ percent: 94, message: "Mapping file ownership for an unprivileged container" });
    await ensureUnprivileged(name);
    await writeContainerHostname(name, name);
    if (!manualNetwork) {
      await configureContainerNetwork(name, ctNicIpv4(nic0), nic0.gw);
    }
    await writeContainerDns(name, spec.nameservers);
    return { ok: true, name, warnings: spec.warnings, onboot: spec.onboot };
  } catch (error) {
    await fs.rm(containerDir, { recursive: true, force: true }).catch(() => {});
    if (storagePoolPath) await fs.rm(path.dirname(rootfsPath), { recursive: true, force: true }).catch(() => {});
    else await fs.rm(rootfsPath, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

/**
 * Back a container up to PBS in Proxmox VE's layout (ct/<name>: pct.conf +
 * root.pxar). Like the local hot backup, a running container is archived
 * live (crash-consistent). Restorable by Virtua and by Proxmox VE.
 */
async function backupContainerToPbs(p: Record<string, unknown>, emit?: ProgressEmitter) {
  const conn = validatePbsConnection(p.connection);
  const name = String(p.name ?? "");
  validateSafePart(name, "name");
  const keep = (p.keep ?? {}) as PruneKeep;

  const cfg = await readConfig(name);
  const parsed = parseContainerConfig(cfg);
  // Also what protects the older backups: they are pruned after this one.
  const rootfs = await assertRootfsAvailable(name);
  const idmap = parseIdmap(cfg);
  const cpuQuota = getCfgValue(cfg, "lxc.cgroup2.cpu.max")?.split(/\s+/)[0];
  const swapRaw = getCfgValue(cfg, "lxc.cgroup2.memory.swap.max");
  const swapMb = swapRaw && swapRaw !== "max" ? parseInt(swapRaw.replace(/[^\d]/g, ""), 10) || 0 : 512;

  // Never follow a guest-controlled symlink nor block on a FIFO (B16).
  const osRelease = await readGuestFile(rootfs, "etc", "os-release") ?? await readGuestFile(rootfs, "usr/lib", "os-release") ?? "";

  // Proxmox allocates the rootfs from this size on restore: take the
  // configured size, or the used space plus headroom.
  let rootfsSizeGb = parseInt((getCfgValue(cfg, "lxc.rootfs.options") ?? "").match(/size=(\d+)G/i)?.[1] ?? "0", 10);
  if (!rootfsSizeGb) {
    const { stdout } = await execFileAsync("du", ["-sxb", rootfs]).catch(() => ({ stdout: "0" }));
    rootfsSizeGb = Math.max(4, Math.ceil((parseInt(stdout, 10) * 1.3) / 1024 ** 3) + 1);
  }

  const conf = buildPveCtConf({
    hostname: name,
    arch: parsed.arch,
    ostype: osRelease ? pveOstypeFromOsRelease(osRelease) : undefined,
    cpuCores: cpuQuota && cpuQuota !== "max" ? Math.max(1, Math.round(parseInt(cpuQuota, 10) / 100000)) : undefined,
    memoryMb: parsed.memoryMb,
    swapMb,
    nesting: getCfgValue(cfg, "lxc.apparmor.allow_nesting") === "1",
    unprivileged: idmap !== null,
    autostart: parsed.autostart,
    rootfsSizeGb,
    nics: parseLxcNics(cfg),
    nameservers: (await readContainerDns(name)).filter((s) => net.isIP(s) !== 0),
  });

  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "auxinux-pbs-ct-"));
  let snapshot: string | undefined;
  try {
    const confPath = path.join(workDir, "pct.conf");
    await fs.writeFile(confPath, conf, { mode: 0o600 });
    emit?.({ percent: 5, message: "Uploading the container filesystem to Proxmox Backup Server" });
    if (idmap) {
      // Like Proxmox's vzdump: archive from inside the container's namespace,
      // so the pxar records in-container ids (what `unprivileged: 1` means).
      // The client runs as container root: it needs its own HOME and files.
      const home = path.join(workDir, "home");
      await fs.mkdir(home, { mode: 0o700 });
      const knownFingerprints = path.join(os.homedir(), ".config", "proxmox-backup", "fingerprints");
      if (await fs.access(knownFingerprints).then(() => true, () => false)) {
        await fs.mkdir(path.join(home, ".config", "proxmox-backup"), { recursive: true });
        await fs.copyFile(knownFingerprints, path.join(home, ".config", "proxmox-backup", "fingerprints"));
      }
      // Only the handful of files created above: never a recursive chown.
      const owned = [workDir, confPath, home, path.join(home, ".config"), path.join(home, ".config", "proxmox-backup"), path.join(home, ".config", "proxmox-backup", "fingerprints")];
      for (const entry of owned) await fs.lchown(entry, idmap.uidBase, idmap.gidBase).catch(() => {});
      snapshot = await backupToPbs(conn, [`pct.conf:${confPath}`, `root.pxar:${rootfs}`], { type: "ct", id: name }, {
        wrap: usernsExecPrefix(idmap),
        home,
      });
    } else {
      snapshot = await backupToPbs(conn, [`pct.conf:${confPath}`, `root.pxar:${rootfs}`], { type: "ct", id: name });
    }
  } finally {
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }

  const warnings: string[] = [];
  try {
    await prunePbsGroup(conn, `ct/${name}`, keep);
  } catch (error) {
    warnings.push(`Backup done, but pruning old backups failed: ${(error as Error).message}`);
  }
  return { ok: true, snapshot, warnings };
}
