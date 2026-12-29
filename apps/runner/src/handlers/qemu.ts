import { execFile, spawn } from "child_process";
import { randomBytes } from "crypto";
import { promisify } from "util";
import * as fs from "fs/promises";
import * as path from "path";
import { parseVirtuaConfig, isUnsafeArchivePath } from "@auxinux/shared";
import { resolveCompressor, resolveCompressorForFilename, retargetArchiveExt, decompressorFor, runTarPipeline } from "./compression.js";
import type { ProgressEmitter } from "../runner.js";
import { assertOutsideLxcRootfs, isProtectedHostDir } from "./lxcRootfsGuard.js";
import { assertSafeDiskImage, assertSafeExtractedImage, assertUsableMediaFile, diskImageProblem, reserveNewDiskPath, type QemuImgInfoJson } from "./diskImageSafety.js";
import { canonicalizeXml } from "./strictXml.js";
import { domainExists, listDomainNames, virsh, virshBatch } from "./virshCli.js";
import { withGuestOp, withKeyedLock, type GuestOp } from "./guestOps.js";
import { ReadCache } from "./readCache.js";
import { assertFreeSpace } from "./diskSpace.js";
import { writeFileAtomic } from "./atomicFile.js";
import { sanitizeRestoredDomainXml } from "./restoredDomainXml.js";
import { runnerTmpFile } from "./privateTmp.js";
import { assertGuestName, assertNotOptionLike, buildSnapshotXml, sanitizeSnapshotDescription, validateSnapshotName } from "./snapshotXml.js";
import { buildPveQemuConf, buildPveVmXml, parseLibvirtForPve, parsePveVmConfig, parseSnapshotRef, validatePbsConnection, type PruneKeep } from "./pbsConfig.js";
import { backupToPbs, prunePbsGroup, readPbsBlob, restorePbsArchive } from "./pbsClient.js";
import {
  applyFloppyToDomainXml,
  buildFloppyDiskXml,
  assertFloppyBootable,
  assertFloppySupported,
  bootOrderXmlLines,
  domainArchMachine,
  findFloppyDisk,
  type BootDevice,
} from "./floppy.js";
import { hardwareProblems, NETWORK_MODELS, isVintageCpu } from "@auxinux/shared";
import {
  applyCpuChoice,
  applyMachineType,
  buildCpuXml,
  domainCpuModel,
  domainListHardware,
  domainVirtType,
  readVirtuaMetadata,
  replaceCpuXml,
  stripVhostNet,
} from "./vmHardware.js";
import { buildSpiceAudioBlocks, buildSpiceGraphicsBlock, buildVideoBlock, buildVmDomainXml } from "./vmXml.js";
import {
  VMTMP_DISK,
  VMTMP_MANIFEST,
  assertBaseId,
  assertStandaloneQcow2,
  convertedDomainXml,
  domainNvramPath,
  hostBaseArch,
  manifestFromDomain,
  newBaseId,
  parseTarListing,
  primaryWritableDisk,
  selectVmtmpMembers,
} from "./disposable.js";
import { BaseManifestSchema, baseDomainHardware, baseOsLabel, type BaseInfo, type BaseManifest } from "@auxinux/shared";
import { createHash } from "crypto";
import { cpus as hostCpus } from "os";
import { QUICK_CREATE_PROFILES, QUICK_CREATE_USER, effectiveVcpus, quickCreateHostName } from "@auxinux/shared";
import {
  buildFat12Image,
  debianAppend,
  debianBasePreseed,
  generateGuestPassword,
  debianPreseed,
  initrdWithPreseed,
  stripDirectKernelBoot,
  stripInstallMedia,
  windowsAnswerFile,
} from "./quickCreate.js";
import { createReadStream } from "fs";

const execFileAsync = promisify(execFile);

/** Elapsed running time (seconds) of a host process, from /proc (no `ps` per poll). */
async function processUptimeSeconds(pid: number): Promise<number | undefined> {
  if (!Number.isFinite(pid) || pid <= 0) return undefined;
  try {
    const [stat, uptime] = await Promise.all([fs.readFile(`/proc/${pid}/stat`, "utf8"), fs.readFile("/proc/uptime", "utf8")]);
    // Field 22 (starttime, in USER_HZ = 100); the command name may contain spaces.
    const startTicks = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
    const secs = Math.floor(parseFloat(uptime) - startTicks / 100);
    return Number.isFinite(secs) && secs >= 0 ? secs : undefined;
  } catch {
    return undefined;
  }
}

/** Whether the domain XML provisions the org.qemu.guest_agent.0 virtio channel. */
function hasGuestAgentChannel(xml: string): boolean {
  return /<channel\b[\s\S]*?<target[^>]*name=['"]org\.qemu\.guest_agent\.0['"]/i.test(xml);
}

/** Live, uncached test that the in-guest qemu-guest-agent answers a ping. */
async function pingGuestAgent(name: string): Promise<boolean> {
  try {
    await execFileAsync(
      "virsh",
      ["qemu-agent-command", name, '{"execute":"guest-ping"}', "--timeout", "3"],
      { timeout: 5000 },
    );
    return true;
  } catch {
    return false;
  }
}

/** IPv4 addresses in `virsh domifaddr --full` output (Name MAC Protocol Address/CIDR), without loopback. */
function parseDomIfAddr(stdout: string): string[] {
  const ips: string[] = [];
  for (const line of stdout.split("\n")) {
    const m = line.match(/\s(ipv4)\s+(\d{1,3}(?:\.\d{1,3}){3})\/\d+/i);
    if (m && m[2] !== "127.0.0.1") ips.push(m[2]);
  }
  return [...new Set(ips)];
}

/**
 * Guest agent reachability and IPv4 addresses of a running VM: one agent call
 * answers both. The ping is only needed when the agent has no addresses to
 * give, and none is sent when nobody listens on the guest side of the channel.
 */
async function probeRunningGuest(name: string, agentReachable: boolean): Promise<{ agentOk: boolean; ipAddresses: string[] }> {
  let agentOk = false;
  if (agentReachable) {
    const fromAgent = await execFileAsync("virsh", ["domifaddr", name, "--source", "agent", "--full"], { timeout: 5000 })
      .then(({ stdout }) => parseDomIfAddr(stdout), () => null);
    if (fromAgent?.length) return { agentOk: true, ipAddresses: fromAgent };
    agentOk = fromAgent !== null || await pingGuestAgent(name);
  }
  const [lease = "", arp = ""] = await virshBatch([
    ["domifaddr", name, "--source", "lease", "--full"],
    ["domifaddr", name, "--source", "arp", "--full"],
  ]).catch(() => [] as string[]);
  const leased = parseDomIfAddr(lease);
  return { agentOk, ipAddresses: leased.length > 0 ? leased : parseDomIfAddr(arp) };
}

/** Resolve a running domain's QEMU pid from libvirt's pidfile. */
async function getVmPid(name: string): Promise<number | undefined> {
  for (const file of [`/run/libvirt/qemu/${name}.pid`, `/var/run/libvirt/qemu/${name}.pid`]) {
    try {
      const pid = parseInt((await fs.readFile(file, "utf8")).trim(), 10);
      if (Number.isFinite(pid) && pid > 0) return pid;
    } catch {
      /* try next path */
    }
  }
  return undefined;
}

const IMAGES_DIR = process.env.QEMU_IMAGES_DIR ?? "/var/lib/libvirt/images";
const ISOS_DIR = path.join(IMAGES_DIR, "isos");
/** Per-VM unattended install work dirs (preseeded initrd, answer-file floppy, state). */
const AUTOINSTALL_DIR = path.join(IMAGES_DIR, "autoinstall");
/** Disposable bases (read-only backing disks shared by the disposable VMs). */
const BASES_DIR = path.join(IMAGES_DIR, "bases");
const NVRAM_DIR = "/var/lib/libvirt/qemu/nvram";
const vmCpuSamples = new Map<string, { cpuTimeNs: number; sampledAtMs: number }>();

// ── Input sanitization helpers ──────────────────────────────────────────────
function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function validateVmName(value: string): string {
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,62}$/.test(value)) {
    throw new Error("Invalid VM name: only alphanumerics, dot, hyphen, underscore are allowed (max 63 chars)");
  }
  return value;
}

function validateMac(value: string): string {
  if (!/^[0-9a-fA-F]{2}(:[0-9a-fA-F]{2}){5}$/.test(value)) {
    throw new Error("Invalid MAC address");
  }
  return value;
}

function validateBridge(value: string): string {
  if (!/^[a-zA-Z0-9_-]{1,15}$/.test(value)) {
    throw new Error("Invalid bridge name");
  }
  return value;
}

function validateArch(value: string): string {
  const allowed = ["x86_64", "i686", "aarch64", "armv7l", "ppc64le", "s390x"];
  if (!allowed.includes(value)) {
    throw new Error(`Invalid architecture: must be one of ${allowed.join(", ")}`);
  }
  return value;
}

function validateMachine(value: string): string {
  if (!/^[a-zA-Z0-9_.-]{1,64}$/.test(value)) {
    throw new Error("Invalid machine type");
  }
  return value;
}

function validatePath(value: string, field: string): string {
  // Reject newlines, nulls, and control chars. Require absolute path.
  if (!value.startsWith("/") || /[\n\r\0<>"&]/.test(value)) {
    throw new Error(`Invalid ${field}: must be an absolute path without control characters or XML/shell metachars`);
  }
  return value;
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

let libvirtQemuIdentity: Promise<{ uid: number; gid: number } | null> | null = null;

async function getLibvirtQemuIdentity(): Promise<{ uid: number; gid: number } | null> {
  if (!libvirtQemuIdentity) {
    libvirtQemuIdentity = (async () => {
      for (const user of ["libvirt-qemu", "qemu"]) {
        try {
          const [uidOut, gidOut] = await Promise.all([
            execFileAsync("id", ["-u", user]),
            execFileAsync("id", ["-g", user]),
          ]);
          const uid = parseInt(uidOut.stdout.trim(), 10);
          const gid = parseInt(gidOut.stdout.trim(), 10);
          if (Number.isInteger(uid) && Number.isInteger(gid)) return { uid, gid };
        } catch {
          /* try next common libvirt account */
        }
      }
      return null;
    })();
  }
  return libvirtQemuIdentity;
}

async function ensureLibvirtStorageDir(dirPath: string): Promise<void> {
  await assertOutsideLxcRootfs(dirPath, "VM storage permissions");
  await fs.mkdir(dirPath, { recursive: true });
  const dataDir = process.env.AUXINUX_DATA_DIR ?? "/var/lib/auxinuxvirtual";
  if (dirPath === dataDir || dirPath.startsWith(`${dataDir}${path.sep}`)) {
    // QEMU/libvirt runs as libvirt-qemu/qemu and must be able to traverse the
    // Virtua data root to reach pool files. Execute-only for "others" is enough
    // and avoids making DB/SSL directories listable.
    await fs.chmod(dataDir, 0o711).catch(() => {});
    await fs.chmod(path.join(dataDir, "pools"), 0o755).catch(() => {});
  }
  // A disk attached from /dev (or any system directory) must not turn that
  // directory into root:libvirt-qemu 2775.
  if (isProtectedHostDir(dirPath)) return;
  const identity = await getLibvirtQemuIdentity();
  if (identity) {
    await fs.chown(dirPath, 0, identity.gid).catch(() => {});
    // setgid keeps new qemu-img outputs in the libvirt-readable group.
    await fs.chmod(dirPath, 0o2775).catch(() => {});
  } else {
    await fs.chmod(dirPath, 0o755).catch(() => {});
  }
}

async function ensureLibvirtDiskAccess(filePath: string): Promise<void> {
  await assertOutsideLxcRootfs(filePath, "VM disk permissions");
  await ensureLibvirtStorageDir(path.dirname(filePath));
  const identity = await getLibvirtQemuIdentity();
  if (identity) {
    await fs.chown(filePath, identity.uid, identity.gid).catch(() => {});
    await fs.chmod(filePath, 0o660).catch(() => {});
  } else {
    await fs.chmod(filePath, 0o666).catch(() => {});
  }
}

async function ensureLibvirtIsoDirAccess(dirPath: string): Promise<void> {
  await fs.mkdir(dirPath, { recursive: true });
  if (dirPath === IMAGES_DIR || dirPath.startsWith(`${IMAGES_DIR}${path.sep}`)) {
    await fs.chmod(IMAGES_DIR, 0o755).catch(() => {});
  }
  await fs.chmod(dirPath, 0o755).catch(() => {});
}

async function ensureLibvirtIsoAccess(filePath: string): Promise<void> {
  // chown/chmod follow symlinks: judge the file they would really land on.
  await assertUsableMediaFile(filePath, "media file");
  await ensureLibvirtIsoDirAccess(path.dirname(filePath));
  const identity = await getLibvirtQemuIdentity();
  if (identity) {
    await fs.chown(filePath, identity.uid, identity.gid).catch(() => {});
    await fs.chmod(filePath, 0o640).catch(() => {});
  } else {
    await fs.chmod(filePath, 0o644).catch(() => {});
  }
}

function validatePositiveInt(value: unknown, field: string, min: number, max: number): number {
  const n = Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min || n > max) {
    throw new Error(`Invalid ${field}: must be an integer between ${min} and ${max}`);
  }
  return n;
}

const reads = new ReadCache();
/** Long enough to absorb several browsers and the watchers, short enough to go unnoticed. */
const READ_TTL_MS = 1000;

const READ_ACTIONS = new Set([
  "qemu_vms", "qemu_info", "qemu_stats", "qemu_logs", "qemu_stop_reason", "qemu_rdp_console_info",
  "qemu_snapshot_list", "qemu_bridges", "qemu_machine_types", "qemu_isos_list", "qemu_bases_list",
]);
/** Actions that do not work on one existing (or new) VM given by `name`. */
const NAMELESS_ACTIONS = new Set([
  "qemu_vms", "qemu_bridges", "qemu_machine_types", "qemu_isos_list", "qemu_iso_delete", "qemu_bases_list",
  "qemu_base_delete", "qemu_base_import", "qemu_disposable_launch", "qemu_autoinstall_tick",
]);

export async function handleQemu(action: string, params: unknown, emit?: ProgressEmitter): Promise<unknown> {
  const p = (params ?? {}) as Record<string, unknown>;
  // Names are positional virsh arguments and path components: refuse "-x",
  // "..", "" and anything with a slash whatever the caller (audit §6).
  if (!NAMELESS_ACTIONS.has(action) || p.name !== undefined) assertGuestName(p.name, "VM name");
  if (p.newName !== undefined) assertGuestName(p.newName, "VM name");
  assertNotOptionLike(p.snapName, "snapshot name");
  if (p.name !== undefined) await assertNameIsNotAnId(p.name as string);
  if (READ_ACTIONS.has(action)) return runQemuAction(action, p, emit);
  reads.invalidate();
  try {
    return await runQemuAction(action, p, emit);
  } finally {
    reads.invalidate();
  }
}

/**
 * virsh takes a domain "name, id or uuid", id first: `virsh destroy 3` stops
 * the running domain number 3, not a VM named "3". Refuse a name virsh would
 * understand as another VM.
 */
async function assertNameIsNotAnId(name: string): Promise<void> {
  if (!/^\d+$/.test(name) && !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(name)) return;
  const resolved = await virsh("domname", name).then((out) => out.trim(), () => name);
  if (resolved !== name) throw new Error(`Ambiguous VM name '${name}': libvirt reads it as the id of VM '${resolved}'. Rename the VM with virt-manager or 'virsh domrename' while it is stopped.`);
}

/** Run an operation that owns the VM's disks/definition until it ends (see guestOps.ts). */
function exclusive<T>(names: unknown | unknown[], label: string, fn: (op: GuestOp) => Promise<T>): Promise<T> {
  return withGuestOp("vm", (Array.isArray(names) ? names : [names]) as string[], label, fn);
}

async function runQemuAction(action: string, p: Record<string, unknown>, emit?: ProgressEmitter): Promise<unknown> {
  const name = p.name as string;
  switch (action) {
    case "qemu_vms": return reads.get("vms", READ_TTL_MS, listVms);
    case "qemu_create": return exclusive(name, "creation", () => createVm(p));
    case "qemu_delete": return exclusive(name, "deletion", () => deleteVm(name, p.deleteDisks === undefined ? true : p.deleteDisks === true || p.deleteDisks === "true"));
    case "qemu_action": return vmAction(name, p.action as string);
    case "qemu_info": return reads.get(`info:${name}`, READ_TTL_MS, () => getVmInfo(name));
    case "qemu_ensure_spice": return ensureSpiceConsole(name);
    case "qemu_vnc_password": return { password: await ensureVncPassword(name) };
    case "qemu_rdp_console_info": return getRdpConsoleInfo(name);
    case "qemu_rdp_prepare": return prepareRdpConsole(name);
    case "qemu_update_config": return updateVmConfig(p);
    case "qemu_stats": return reads.get(`stats:${name}`, READ_TTL_MS, () => getVmStats(name));
    case "qemu_logs": return getVmLogs(name, (p.tail as number) ?? 100);
    case "qemu_stop_reason": return getDomainStopReason(name);
    case "qemu_attach_disk": return exclusive(name, "disk attach", () => attachDisk(p));
    case "qemu_detach_disk": return exclusive(name, "disk detach", () => detachDisk(name, p.device as string));
    case "qemu_resize_disk": return exclusive(name, "disk resize", () => resizeDisk(name, p.device as string, p.sizeGb as number));
    case "qemu_attach_network": return attachNetwork(p);
    case "qemu_detach_network": return detachNetwork(name, p.mac as string);
    case "qemu_update_network": return updateNetwork(p);
    case "qemu_attach_iso": return attachIso(name, p.isoPath as string);
    case "qemu_eject_iso": return ejectIso(name);
    case "qemu_attach_floppy": return attachFloppy(name, p.floppyPath as string, (p.readonly as boolean | undefined) ?? true);
    case "qemu_eject_floppy": return ejectFloppy(name, (p.remove as boolean | undefined) ?? false);
    case "qemu_usb_attach": return attachUsbDevice(p);
    case "qemu_usb_detach": return detachUsbDevice(p);
    case "qemu_snapshot_create": return exclusive(name, "snapshot", () => createSnapshot(name, p.snapName as string, p.description as string));
    case "qemu_snapshot_list": return listSnapshots(name);
    case "qemu_snapshot_rollback": return exclusive(name, "snapshot rollback", () => rollbackSnapshot(name, p.snapName as string));
    case "qemu_snapshot_delete": return exclusive(name, "snapshot deletion", () => deleteSnapshot(name, p.snapName as string));
    case "qemu_backup": return exclusive(name, "backup", (op) => backupVm(p, op, emit));
    case "qemu_restore_backup": return exclusive(name, "restore", () => restoreVmBackup(p));
    case "qemu_restore_pbs": return exclusive(name, "restore", () => restoreVmFromPbs(p, emit));
    case "qemu_backup_pbs": return exclusive(name, "backup", (op) => backupVmToPbs(p, op, emit));
    case "qemu_create_from_template": return exclusive(name, "creation", () => createVmFromTemplate(p));
    case "qemu_repair_disk": return exclusive(name, "disk repair", () => repairVmDisk(p));
    case "qemu_rename": return exclusive([name, p.newName], "rename", () => renameVm(name, p.newName as string));
    case "qemu_clone": return exclusive([name, p.newName], "clone", () => cloneVm(name, p.newName as string));
    case "qemu_export_template": return exclusive(name, "template export", () => exportVmAsTemplate(name, p.templateName as string, (p.description as string) ?? "", p.outputDir as string, emit));
    case "qemu_bridges": return listBridges();
    case "qemu_machine_types": return listMachineTypes(p.arch as string);
    case "qemu_isos_list": return listIsos();
    case "qemu_iso_delete": return deleteIso(p.filename as string);
    case "qemu_bases_list": return listBases();
    case "qemu_base_create": return exclusive(name, "base creation", () => createBaseFromVm(p, emit));
    case "qemu_base_delete": return withKeyedLock("vm-bases", () => deleteBase(p.id as string));
    case "qemu_base_import": return importBaseArchive(p.archivePath as string, emit);
    // Not while a base is being deleted: the new disk would point at nothing.
    case "qemu_disposable_launch": return withKeyedLock("vm-bases", () => launchDisposable(p));
    case "qemu_disposable_action": return exclusive(name, "disposable VM operation", () => disposableAction(name, p.action as string));
    case "qemu_quick_create": return exclusive(name, "creation", () => quickCreateVm(p));
    case "qemu_autoinstall_tick": return autoInstallTick();
    default: throw new Error(`Unknown qemu action: ${action}`);
  }
}

// Serializes "dumpxml -> modify -> virsh define" read-modify-write cycles per
// VM. Without this, concurrent callers (e.g. the VNC and SPICE tabs both
// ensuring their console password around the same time) race: each reads the
// same base XML, and whichever `virsh define` finishes last silently drops
// the other's change (lost update). Every function that redefines a domain
// after reading its current XML must go through this lock.
function withVmDefineLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
  return withKeyedLock(`vm-define:${name}`, fn);
}

async function getDomainState(name: string) {
  try {
    return normalizeState((await virsh("domstate", name)).trim());
  } catch {
    return "unknown";
  }
}

/**
 * Raison d'arrêt telle que libvirt la rapporte, ex. « shut off (crashed) ».
 *
 * `virsh domstate` seul ne dit que « shut off » : impossible d'y distinguer une
 * extinction propre d'un plantage. Le drapeau --reason porte cette information,
 * c'est elle qui permet au surveillant de pannes de ne pas relancer une VM que
 * l'invité a éteinte lui-même.
 */
async function getDomainStopReason(name: string) {
  const raw = (await virsh("domstate", name, "--reason").catch(() => "")).trim();
  const match = raw.match(/\(([^)]+)\)\s*$/);
  return { raw, state: normalizeState(raw), reason: match ? match[1].trim() : "" };
}

async function resumeIfUnexpectedlyPaused(name: string, initialState: string) {
  if (initialState !== "running") return;
  const currentState = await getDomainState(name);
  if (currentState === "paused") {
    await virsh("resume", name).catch(() => {});
  }
}

async function listVms() {
  const names = await listDomainNames();
  const outputs = await virshBatch(names.flatMap((name) => [["dominfo", name], ["dumpxml", name]]));
  return Promise.all(names.map(async (name, i) => {
    const [info, xml] = [outputs[2 * i], outputs[2 * i + 1]];
    // The domain vanished (or cannot be read) between the list and the dump.
    if (!info || !xml || parseField(info, "Name") !== name) {
      return { name, state: "unknown", vcpus: 0, maxMemoryKiB: 0, usedMemoryKiB: 0, memoryMb: 0, usedMemoryMb: 0, uuid: "", autostart: false, qemuAgentEnabled: false };
    }
    const state = parseField(info, "State") ?? "unknown";
    const vcpus = parseXmlNumberTag(xml, "vcpu") || parseInt(parseField(info, "CPU(s)") ?? "0", 10);
    const maxMem = parseMemoryKiB(xml, "memory") || parseInt(parseField(info, "Max memory") ?? "0", 10);
    const usedMem = parseMemoryKiB(xml, "currentMemory") || parseInt(parseField(info, "Used memory") ?? "0", 10);
    const uuid = parseField(info, "UUID") ?? "";
    const autostart = parseField(info, "Autostart") === "enable";
    const qemuAgentEnabled = hasGuestAgentChannel(xml);
    return {
      name, state: normalizeState(state), vcpus,
      maxMemoryKiB: maxMem, usedMemoryKiB: usedMem,
      memoryMb: Math.round(maxMem / 1024), usedMemoryMb: Math.round(usedMem / 1024),
      uuid, autostart, qemuAgentEnabled,
      disposable: readVirtuaMetadata(xml).disposable ?? null,
      // machine, cpuModel, periodSpeed, diskBus, mountedFloppy
      ...domainListHardware(xml),
      autoInstall: await readAutoInstallSummary(name),
    };
  }));
}

function parseField(text: string, field: string): string | null {
  const m = text.match(new RegExp(`^${field}:\\s*(.+)$`, "im"));
  return m ? m[1].trim() : null;
}

function normalizeState(s: string): string {
  if (s.includes("running")) return "running";
  if (s.includes("shut")) return "stopped";
  if (s.includes("paus")) return "paused";
  if (s.includes("suspend")) return "suspended";
  return "unknown";
}

function parseXmlNumberTag(xml: string, tag: string): number {
  const match = xml.match(new RegExp(`<${tag}(?:\\s+[^>]*)?>(\\d+)</${tag}>`, "i"));
  return match ? parseInt(match[1], 10) : 0;
}

function parseMemoryKiB(xml: string, tag: "memory" | "currentMemory"): number {
  const match = xml.match(new RegExp(`<${tag}(?:\\s+unit=['"]([^'"]+)['"])?(?:\\s+[^>]*)?>(\\d+)</${tag}>`, "i"));
  if (!match) return 0;
  const unit = (match[1] ?? "KiB").toLowerCase();
  const value = parseInt(match[2], 10);
  if (unit === "kib") return value;
  if (unit === "mib") return value * 1024;
  if (unit === "gib") return value * 1024 * 1024;
  if (unit === "b") return Math.floor(value / 1024);
  return value;
}

function parseDiskBlocks(xml: string) {
  return [...xml.matchAll(/<disk\b[\s\S]*?<\/disk>/g)]
    .map((match) => {
      const block = match[0];
      const deviceType = block.match(/device=['"]([^'"]+)['"]/)?.[1] ?? "";
      const source = xmlUnescape(block.match(/<source[^>]*file=['"]([^'"]+)['"]/)?.[1] ?? "");
      const device = block.match(/<target[^>]*dev=['"]([^'"]+)['"]/)?.[1] ?? "";
      const bus = block.match(/bus=['"]([^'"]+)['"]/)?.[1] ?? "virtio";
      // Without a declared type libvirt opens the image as raw (it never probes).
      const format = block.match(/<driver[^>]*type=['"]([^'"]+)['"]/)?.[1] ?? "raw";
      const readonly = /<readonly\s*\/?>/i.test(block) || deviceType === "cdrom";
      return { deviceType, source, device, bus, format, readonly };
    })
    .filter((disk) => disk.device && (disk.deviceType === "disk" || disk.deviceType === "cdrom"));
}

function parseDiskXmlBlocks(xml: string) {
  return [...xml.matchAll(/<disk\b[\s\S]*?<\/disk>/gi)]
    .map((match) => {
      const block = match[0];
      const deviceType = block.match(/device=['"]([^'"]+)['"]/)?.[1] ?? "";
      const source = block.match(/<source[^>]*file=['"]([^'"]+)['"]/)?.[1] ?? "";
      const device = block.match(/<target[^>]*dev=['"]([^'"]+)['"]/)?.[1] ?? "";
      const readonly = /<readonly\s*\/?>/i.test(block) || deviceType === "cdrom";
      return { block, deviceType, source, device, readonly };
    })
    .filter((disk) => disk.device);
}

const DISK_BUS_PREFIX = { virtio: "vd", sata: "sd", scsi: "sd", ide: "hd" } as const;
type DiskBus = keyof typeof DISK_BUS_PREFIX;

function nextDiskTarget(usedDevices: string[], bus: DiskBus = "sata") {
  const prefix = DISK_BUS_PREFIX[bus];
  const used = new Set(usedDevices);
  for (let i = 0; i < (bus === "ide" ? 4 : 26); i += 1) {
    const dev = `${prefix}${String.fromCharCode(97 + i)}`;
    if (!used.has(dev)) return dev;
  }
  throw new Error(`No available ${bus.toUpperCase()} target device`);
}

function parseInterfaceBlocks(xml: string) {
  return [...xml.matchAll(/<interface\b[\s\S]*?<\/interface>/gi)].map((match) => {
    const block = match[0];
    return {
      block,
      mac: block.match(/<mac[^>]*address=['"]([^'"]+)['"]/i)?.[1]?.toLowerCase() ?? "",
      bridge: block.match(/<source[^>]*bridge=['"]([^'"]+)['"]/i)?.[1] ?? "",
      network: block.match(/<source[^>]*network=['"]([^'"]+)['"]/i)?.[1] ?? "",
      model: block.match(/<model[^>]*type=['"]([^'"]+)['"]/i)?.[1] ?? "virtio",
    };
  });
}

function parseUsbHostdevBlocks(xml: string) {
  return [...xml.matchAll(/<hostdev\b[\s\S]*?<\/hostdev>/gi)]
    .map((match) => {
      const block = match[0];
      if (!/type=['"]usb['"]/i.test(block)) return null;
      const vendorId = block.match(/<vendor[^>]*id=['"](?:0x)?([0-9a-f]{4})['"]/i)?.[1]?.toLowerCase() ?? "";
      const productId = block.match(/<product[^>]*id=['"](?:0x)?([0-9a-f]{4})['"]/i)?.[1]?.toLowerCase() ?? "";
      const bus = block.match(/<address[^>]*bus=['"](\d+)['"]/i)?.[1]?.padStart(3, "0");
      const device = block.match(/<address[^>]*device=['"](\d+)['"]/i)?.[1]?.padStart(3, "0");
      if (!vendorId || !productId) return null;
      return {
        block,
        type: "usb" as const,
        id: `${vendorId}:${productId}${bus && device ? `:${bus}:${device}` : ""}`,
        vendorId,
        productId,
        label: `${vendorId}:${productId}`,
        bus,
        device,
        persistent: !(bus && device),
      };
    })
    .filter(Boolean) as Array<{ block: string; type: "usb"; id: string; vendorId: string; productId: string; label: string; bus?: string; device?: string; persistent?: boolean }>;
}

function extractSnapshotDescription(xml: string) {
  return xml.match(/<description>([\s\S]*?)<\/description>/i)?.[1]?.trim() ?? "";
}

function parseSnapshotDiskSources(xml: string) {
  return [...xml.matchAll(/<disk\b[\s\S]*?<\/disk>/g)].map((match) => {
    const block = match[0];
    const name = block.match(/name=['"]([^'"]+)['"]/)?.[1] ?? "";
    const snapshot = block.match(/snapshot=['"]([^'"]+)['"]/)?.[1] ?? "";
    const source = block.match(/<source[^>]*file=['"]([^'"]+)['"]/)?.[1] ?? "";
    return { name, snapshot, source };
  }).filter((disk) => disk.name);
}

async function pathExists(filePath: string) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

function xmlUnescape(value: string): string {
  return value.replace(/&quot;/g, "\"").replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

async function ensureInterfaceUp(name: string) {
  await execFileAsync("ip", ["link", "set", "dev", name, "up"]).catch(() => {});
}

async function ensureDefaultLibvirtNetworkDefined() {
  try {
    await execFileAsync("virsh", ["net-info", "default"]);
    return;
  } catch {
    // Define the standard libvirt default NAT network if the host does not have it yet.
  }

  const xml = [
    `<network>`,
    `  <name>default</name>`,
    `  <forward mode="nat"/>`,
    `  <bridge name="virbr0" stp="on" delay="0"/>`,
    `  <ip address="192.168.122.1" netmask="255.255.255.0">`,
    `    <dhcp>`,
    `      <range start="192.168.122.2" end="192.168.122.254"/>`,
    `    </dhcp>`,
    `  </ip>`,
    `</network>`,
  ].join("\n");

  const tmp = runnerTmpFile(`auxinux-libvirt-default-${Date.now()}.xml`);
  await fs.writeFile(tmp, xml, { mode: 0o600 });
  try {
    await execFileAsync("virsh", ["net-define", tmp]);
  } finally {
    await fs.unlink(tmp).catch(() => {});
  }
}

async function ensureLibvirtNetworkReady(networkName: string) {
  const normalized = networkName.trim();
  if (!normalized) {
    throw new Error("A libvirt network name is required");
  }

  if (normalized === "default") {
    await ensureDefaultLibvirtNetworkDefined();
  }

  await execFileAsync("systemctl", ["enable", "virtnetworkd.service"]).catch(() => {});
  await execFileAsync("systemctl", ["start", "virtnetworkd.service"]).catch(() => {});
  await execFileAsync("systemctl", ["start", "libvirtd.service"]).catch(() => {});
  await execFileAsync("virsh", ["net-autostart", normalized]).catch(() => {});
  await execFileAsync("virsh", ["net-start", normalized]).catch(() => {});

  if (normalized === "default") {
    if (await interfaceExists("virbr0")) {
      await ensureInterfaceUp("virbr0");
      return;
    }
    if (await waitForInterface("virbr0")) {
      await ensureInterfaceUp("virbr0");
      return;
    }
    throw new Error("Bridge virbr0 is unavailable. Ensure the libvirt default network is active.");
  }
}

/** Best-effort repair of an AuxiNux-managed bridge (missing, or uplink unenslaved). */
async function tryBridgeHeal(bridge: string) {
  await execFileAsync("/usr/local/sbin/virtua-bridge-heal", [bridge], { timeout: 60_000 }).catch(() => {});
}

/** True when the bridge has at least one enslaved port (uplink or guest veth). */
async function bridgeHasAnyPort(bridge: string) {
  const ports = await fs.readdir(`/sys/class/net/${bridge}/brif`).catch(() => null);
  return ports !== null && ports.length > 0;
}

async function ensureVmBridgeReady(bridge: string) {
  const normalized = bridge.trim();
  if (!normalized) {
    throw new Error("A bridge name is required for VM networking");
  }

  if (normalized === "virbr0") {
    await ensureLibvirtNetworkReady("default");
    return;
  }

  if (!(await interfaceExists(normalized))) {
    // A reboot/update may have torn the managed bridge down — self-heal first.
    await tryBridgeHeal(normalized);
    if (!(await interfaceExists(normalized))) {
      throw new Error(`Bridge ${normalized} does not exist on the host`);
    }
  } else if (!(await bridgeHasAnyPort(normalized))) {
    // Bridge exists but is port-less: if it is one of ours with a configured
    // uplink, re-enslave it so the guest actually gets connectivity. Harmless
    // no-op for unmanaged or intentionally isolated bridges.
    await tryBridgeHeal(normalized);
  }
  await ensureInterfaceUp(normalized);
}

async function ensureVmInterfacesReady(xml: string) {
  for (const iface of parseInterfaceBlocks(xml)) {
    if (iface.bridge) {
      await ensureVmBridgeReady(iface.bridge);
      continue;
    }
    if (iface.network) {
      await ensureLibvirtNetworkReady(iface.network);
    }
  }
}

/**
 * `qemu-img info` of a VM disk, read with the format its definition declares.
 * Never probe: the guest of a raw disk can write a qcow2 header naming
 * /etc/shadow as backing file, and qemu-img (root) would follow it.
 */
async function diskImageInfo(disk: { source: string; format: string }): Promise<QemuImgInfoJson & { "virtual-size"?: number; "actual-size"?: number }> {
  const { stdout } = await execFileAsync("qemu-img", ["info", "-U", "--output=json", "-f", disk.format, disk.source], { timeout: 60_000, maxBuffer: 8 * 1024 * 1024 });
  return JSON.parse(stdout) as QemuImgInfoJson & { "virtual-size"?: number; "actual-size"?: number };
}

function backingFileOf(info: QemuImgInfoJson, source: string): string | undefined {
  return info["full-backing-filename"]
    ?? (info["backing-filename"] ? path.resolve(path.dirname(source), info["backing-filename"]) : undefined);
}

/** Bytes `qemu-img convert -O qcow2` may write for this disk (its whole backing chain included). */
async function qcow2CopySize(disk: { source: string; format: string }): Promise<number> {
  try {
    const { stdout } = await execFileAsync("qemu-img", ["measure", "-U", "--output=json", "-O", "qcow2", "-f", disk.format, disk.source], { timeout: 120_000 });
    return Number((JSON.parse(stdout) as { required?: number }).required ?? 0);
  } catch {
    return fs.stat(disk.source).then((st) => st.blocks * 512, () => 0);
  }
}

/** Set the `<source file>` of one <disk> block (escaped, and safe with "$" or quotes in a file name). */
function withSourceFile(diskXml: string, file: string): string {
  const escaped = xmlEscape(file);
  if (/<source\b[^>]*file=['"][^'"]+['"][^>]*\/?>/i.test(diskXml)) {
    return diskXml.replace(/(<source\b[^>]*file=['"])[^'"]+(['"][^>]*\/?>)/i, (_m, head: string, tail: string) => `${head}${escaped}${tail}`);
  }
  const source = `\n      <source file="${escaped}"/>`;
  if (/<driver\b[^>]*\/>/i.test(diskXml)) return diskXml.replace(/<driver\b[^>]*\/>/i, (driver) => `${driver}${source}`);
  return diskXml.replace(/<disk\b[^>]*>/i, (open) => `${open}${source}`);
}

function replaceDiskSource(xml: string, device: string, nextSource: string, format?: string) {
  const targetDisk = parseDiskXmlBlocks(xml).find((disk) => disk.device === device);
  if (!targetDisk?.block) return xml;
  let next = withSourceFile(targetDisk.block, nextSource)
    // The recorded chain described the previous file.
    .replace(/\s*<backingStore\b[^>]*\/>/gi, "")
    .replace(/\s*<backingStore\b[\s\S]*<\/backingStore>/i, "");
  if (format) next = next.replace(/(<driver\b[^>]*\btype=)(['"])[^'"]*\2/i, (_m, head: string, q: string) => `${head}${q}${format}${q}`);
  return xml.replace(targetDisk.block, () => next);
}

function replaceXmlTag(xml: string, tag: string, value: string, attrs = "") {
  const replacement = `<${tag}${attrs}>${value}</${tag}>`;
  const regex = new RegExp(`<${tag}(?:\\s+[^>]*)?>[^<]*</${tag}>`, "i");
  return regex.test(xml) ? xml.replace(regex, replacement) : xml.replace("</domain>", `  ${replacement}\n</domain>`);
}

function ensureSerialConsole(xml: string) {
  let updated = xml;
  if (!/<serial\b/i.test(updated)) {
    updated = updated.replace("</devices>", `    <serial type="pty"><target port="0"/></serial>\n  </devices>`);
  }
  if (!/<console\b/i.test(updated)) {
    updated = updated.replace("</devices>", `    <console type="pty"><target type="serial" port="0"/></console>\n  </devices>`);
  }
  return updated;
}

function ensureGuestAgentChannel(xml: string, enabled: boolean) {
  const withoutAgent = xml.replace(/\s*<channel\b[\s\S]*?<target[^>]*name=['"]org\.qemu\.guest_agent\.0['"][\s\S]*?<\/channel>\n?/i, "\n");
  if (!enabled) return withoutAgent;
  if (/<channel\b[\s\S]*?<target[^>]*name=['"]org\.qemu\.guest_agent\.0['"][\s\S]*?<\/channel>/i.test(xml)) {
    return xml;
  }
  return withoutAgent.replace(
    "</devices>",
    `    <channel type="unix"><source mode="bind"/><target type="virtio" name="org.qemu.guest_agent.0"/></channel>\n  </devices>`
  );
}

function parseSpiceGraphics(xml: string): { enabled: boolean; host: string; port?: number; tlsPort?: number } {
  const block = xml.match(/<graphics\b[^>]*type=['"]spice['"][\s\S]*?(?:<\/graphics>|\/>)/i)?.[0];
  if (!block) return { enabled: false, host: "127.0.0.1" };
  const portRaw = block.match(/\bport=['"](-?\d+)['"]/i)?.[1];
  const tlsPortRaw = block.match(/\btlsPort=['"](-?\d+)['"]/i)?.[1];
  const listen =
    block.match(/<listen[^>]*address=['"]([^'"]+)['"]/i)?.[1]
    ?? block.match(/\blisten=['"]([^'"]+)['"]/i)?.[1]
    ?? "127.0.0.1";
  const port = portRaw ? parseInt(portRaw, 10) : undefined;
  const tlsPort = tlsPortRaw ? parseInt(tlsPortRaw, 10) : undefined;
  return {
    enabled: true,
    host: listen || "127.0.0.1",
    port: port && port > 0 ? port : undefined,
    tlsPort: tlsPort && tlsPort > 0 ? tlsPort : undefined,
  };
}

function parseVncGraphicsBlock(xml: string): string | undefined {
  return xml.match(/<graphics\b[^>]*type=['"]vnc['"][\s\S]*?(?:<\/graphics>|\/>)/i)?.[0];
}

function parseVncPassword(xml: string): string | undefined {
  const block = parseVncGraphicsBlock(xml);
  return block?.match(/\bpasswd=['"]([^'"]+)['"]/i)?.[1];
}

function setVncPasswordInXml(xml: string, password: string) {
  const block = parseVncGraphicsBlock(xml);
  if (!block) throw new Error("VM has no VNC graphics device");
  let nextBlock = block;
  if (/\bpasswd=['"][^'"]*['"]/i.test(nextBlock)) {
    nextBlock = nextBlock.replace(/\bpasswd=['"][^'"]*['"]/i, `passwd='${xmlEscape(password)}'`);
  } else {
    nextBlock = nextBlock.replace(/<graphics\b/i, `<graphics passwd='${xmlEscape(password)}'`);
  }
  return xml.replace(block, nextBlock);
}

function generateVncPassword(): string {
  // libvirt/QEMU VNC passwords are limited to 8 bytes.
  return randomBytes(4).toString("hex");
}

// Dump domain XML for a read-modify-write "virsh define" cycle. MUST include
// --security-info: without it libvirt redacts the <graphics passwd='...'>
// attribute (VNC and SPICE), so the following define silently wipes the console
// password. QEMU then starts the display with ticketing enabled but no password
// and refuses every client with "Permission denied". Falls back to the plain
// dump only if this libvirt build rejects the flag.
async function dumpDomainXmlForDefine(name: string, inactive: boolean): Promise<string> {
  const args = inactive ? ["dumpxml", name, "--inactive"] : ["dumpxml", name];
  return virsh(...args, "--security-info").catch(() => virsh(...args));
}

async function ensureVncPassword(name: string): Promise<string> {
  const password = await withVmDefineLock(name, async () => {
    // --security-info is required or libvirt redacts the passwd attribute
    // entirely from dumpxml output, making the "is there already a password"
    // check below always see nothing and regenerate (and redefine!) a brand
    // new password on every single call.
    const inactiveXml = await virsh("dumpxml", name, "--inactive", "--security-info").catch(() => virsh("dumpxml", name, "--security-info"));
    const existing = parseVncPassword(inactiveXml);
    const pw = existing && existing.length > 0 && existing.length <= 8 ? existing : generateVncPassword();
    if (!existing || existing !== pw) {
      const updated = setVncPasswordInXml(inactiveXml, pw);
      const tmp = runnerTmpFile(`virtua-${process.pid}-${Date.now()}-${name}-vnc.xml`);
      await fs.writeFile(tmp, updated, { encoding: "utf8", mode: 0o600 });
      try {
        await virsh("define", tmp);
      } finally {
        await fs.unlink(tmp).catch(() => {});
      }
    }
    return pw;
  });

  const state = await getDomainState(name);
  if (state === "running" || state === "paused") {
    const setPassword = {
      execute: "set_password",
      arguments: { protocol: "vnc", password, connected: "keep" },
    };
    const expirePassword = {
      execute: "expire_password",
      arguments: { protocol: "vnc", time: "never" },
    };
    await execFileAsync("virsh", ["qemu-monitor-command", name, JSON.stringify(setPassword)], { timeout: 5000 }).catch(async () => {
      await execFileAsync("virsh", ["qemu-monitor-command", name, "--hmp", `set_password vnc ${password}`], { timeout: 5000 });
    });
    await execFileAsync("virsh", ["qemu-monitor-command", name, JSON.stringify(expirePassword)], { timeout: 5000 }).catch(async () => {
      await execFileAsync("virsh", ["qemu-monitor-command", name, "--hmp", "expire_password vnc never"], { timeout: 5000 }).catch(() => {});
    });
  }
  return password;
}

function parseSpiceGraphicsBlock(xml: string): string | undefined {
  return xml.match(/<graphics\b[^>]*type=['"]spice['"][\s\S]*?(?:<\/graphics>|\/>)/i)?.[0];
}

function parseSpicePassword(xml: string): string | undefined {
  const block = parseSpiceGraphicsBlock(xml);
  return block?.match(/\bpasswd=['"]([^'"]+)['"]/i)?.[1];
}

function setSpicePasswordInXml(xml: string, password: string) {
  const block = parseSpiceGraphicsBlock(xml);
  if (!block) throw new Error("VM has no SPICE graphics device");
  let nextBlock = block;
  if (/\bpasswd=['"][^'"]*['"]/i.test(nextBlock)) {
    nextBlock = nextBlock.replace(/\bpasswd=['"][^'"]*['"]/i, `passwd='${xmlEscape(password)}'`);
  } else {
    nextBlock = nextBlock.replace(/<graphics\b/i, `<graphics passwd='${xmlEscape(password)}'`);
  }
  return xml.replace(block, nextBlock);
}

async function ensureSpicePassword(name: string): Promise<string> {
  const password = await withVmDefineLock(name, async () => {
    // Same libvirt redaction caveat as ensureVncPassword: without
    // --security-info the passwd attribute is stripped from dumpxml output.
    const inactiveXml = await virsh("dumpxml", name, "--inactive", "--security-info").catch(() => virsh("dumpxml", name, "--security-info"));
    const existing = parseSpicePassword(inactiveXml);
    // No hard length cap for SPICE (unlike VNC's 8-byte limit); keep it short
    // anyway for consistency and to match what's shown/copied in the UI.
    const pw = existing && existing.length > 0 && existing.length <= 16 ? existing : generateVncPassword();
    if (!existing || existing !== pw) {
      const updated = setSpicePasswordInXml(inactiveXml, pw);
      const tmp = runnerTmpFile(`virtua-${process.pid}-${Date.now()}-${name}-spice.xml`);
      await fs.writeFile(tmp, updated, { encoding: "utf8", mode: 0o600 });
      try {
        await virsh("define", tmp);
      } finally {
        await fs.unlink(tmp).catch(() => {});
      }
    }
    return pw;
  });

  const state = await getDomainState(name);
  const liveXml = state === "running" || state === "paused"
    ? await virsh("dumpxml", name).catch(() => "")
    : "";
  // A newly-added SPICE device exists only in the inactive XML until the VM
  // restarts. Do not send QMP password commands before the live device exists;
  // ensureSpiceConsole() will report requiresRestart to the caller instead.
  if ((state === "running" || state === "paused") && parseSpiceGraphicsBlock(liveXml)) {
    const setPassword = {
      execute: "set_password",
      arguments: { protocol: "spice", password, connected: "keep" },
    };
    const expirePassword = {
      execute: "expire_password",
      arguments: { protocol: "spice", time: "never" },
    };
    await execFileAsync("virsh", ["qemu-monitor-command", name, JSON.stringify(setPassword)], { timeout: 5000 }).catch(async () => {
      await execFileAsync("virsh", ["qemu-monitor-command", name, "--hmp", `set_password spice ${password}`], { timeout: 5000 });
    });
    await execFileAsync("virsh", ["qemu-monitor-command", name, JSON.stringify(expirePassword)], { timeout: 5000 }).catch(async () => {
      await execFileAsync("virsh", ["qemu-monitor-command", name, "--hmp", "expire_password spice never"], { timeout: 5000 }).catch(() => {});
    });
  }
  return password;
}

function ensureSpiceGraphics(xml: string) {
  let updated = xml;
  let changed = false;
  if (!/<graphics\b[^>]*type=['"]spice['"]/i.test(updated)) {
    updated = updated.replace("</devices>", `${buildSpiceGraphicsBlock()}\n  </devices>`);
    changed = true;
  } else {
    const graphicsBlock = updated.match(/<graphics\b[^>]*type=['"]spice['"][\s\S]*?<\/graphics>/i)?.[0];
    if (graphicsBlock) {
      const playback = graphicsBlock.match(/<playback\b[^>]*\/?\s*>/i)?.[0];
      const nextGraphics = !playback
        ? graphicsBlock.replace("</graphics>", `  <playback compression="on"/>\n    </graphics>`)
        : /\bcompression=['"]on['"]/i.test(playback)
          ? graphicsBlock
          : graphicsBlock.replace(
              playback,
              /\bcompression=['"][^'"]*['"]/i.test(playback)
                ? playback.replace(/\bcompression=['"][^'"]*['"]/i, `compression="on"`)
                : playback.replace(/\/?\s*>$/, ` compression="on"/>`),
            );
      if (nextGraphics !== graphicsBlock) {
        updated = updated.replace(graphicsBlock, nextGraphics);
        changed = true;
      }
    }
  }

  const spiceAudio = updated.match(/<audio\b[^>]*\btype=['"]spice['"][^>]*\/?\s*>/i)?.[0];
  let audioId = spiceAudio?.match(/\bid=['"](\d+)['"]/i)?.[1];
  if (!audioId) {
    const usedIds = [...updated.matchAll(/<audio\b[^>]*\bid=['"](\d+)['"]/gi)].map((match) => parseInt(match[1], 10));
    audioId = String(Math.max(0, ...usedIds) + 1);
    updated = updated.replace("</devices>", `    <audio id="${audioId}" type="spice"/>\n  </devices>`);
    changed = true;
  }

  const soundBlock = updated.match(/<sound\b[\s\S]*?<\/sound>/i)?.[0];
  const soundSelfClosing = updated.match(/<sound\b[^>]*\/>/i)?.[0];
  if (soundBlock) {
    const currentSoundAudioId = soundBlock.match(/<audio\b[^>]*\bid=['"](\d+)['"][^>]*\/>/i)?.[1];
    const nextSound = currentSoundAudioId === audioId
      ? soundBlock
      : currentSoundAudioId
        ? soundBlock.replace(/<audio\b[^>]*\bid=['"]\d+['"][^>]*\/>/i, `<audio id="${audioId}"/>`)
        : soundBlock.replace("</sound>", `  <audio id="${audioId}"/>\n    </sound>`);
    if (nextSound !== soundBlock) {
      updated = updated.replace(soundBlock, nextSound);
      changed = true;
    }
  } else if (soundSelfClosing) {
    const openSound = soundSelfClosing.replace(/\s*\/>$/, ">") + `<audio id="${audioId}"/></sound>`;
    updated = updated.replace(soundSelfClosing, openSound);
    changed = true;
  } else {
    updated = updated.replace("</devices>", `${buildSpiceAudioBlocks("    ", parseInt(audioId, 10)).split("\n").slice(0, 4).join("\n")}\n  </devices>`);
    changed = true;
  }

  return { xml: updated, changed };
}

function ensureVideoModel(xml: string, model: "vga" | "virtio" | "qxl") {
  const videoBlock = buildVideoBlock(model);
  if (/<video\b[\s\S]*?<\/video>/i.test(xml)) {
    return xml.replace(/<video\b[\s\S]*?<\/video>/i, videoBlock);
  }
  return xml.replace("</devices>", `${videoBlock}\n  </devices>`);
}

/**
 * `<cpu>` of a domain: host-passthrough by default, or the CPU model chosen
 * for the VM (Virtua metadata) — a period CPU must survive every redefine.
 */
function buildCpuBlock(vcpus: number, cpuModel = "auto") {
  return buildCpuXml(vcpus, cpuModel);
}

function ensurePerformanceDefaults(xml: string) {
  let updated = xml;
  const vcpus = parseXmlNumberTag(updated, "vcpu") || 1;
  const cpuBlock = buildCpuBlock(vcpus, domainCpuModel(updated));

  if (/<cpu\b[\s\S]*?<\/cpu>/i.test(updated) || /<cpu\b[^>]*\/>/i.test(updated)) {
    updated = replaceCpuXml(updated, cpuBlock);
  } else {
    updated = updated.replace(/(<features>[\s\S]*?<\/features>)/i, `$1\n  ${cpuBlock}`);
  }
  // Period speed (TCG): libvirt refuses vhost-net without KVM.
  const emulated = domainVirtType(updated) === "qemu";

  // One IOThread per virtio-blk disk gives it its own I/O thread instead of
  // sharing the main vCPU event loop, which cuts I/O latency under load.
  // (virtio-scsi disks get their iothread on the <controller>, not here —
  // left untouched to avoid disturbing existing scsi controller definitions.)
  const ioThreadCount = [...updated.matchAll(/<disk\b[\s\S]*?<\/disk>/gi)]
    .filter((m) => /device=['"]disk['"]/i.test(m[0]) && /bus=['"]virtio['"]/i.test(m[0])).length;

  let diskIndex = 0;
  updated = updated.replace(/<disk\b[\s\S]*?<\/disk>/gi, (block) => {
    if (!/device=['"]disk['"]/i.test(block)) return block;
    return block.replace(
      /<driver\s+name=['"]qemu['"]\s+type=['"]([^'"]+)['"][^>]*\/>/i,
      (_driverTag, type) => {
        if (/bus=['"]virtio['"]/i.test(block)) {
          diskIndex += 1;
          return `<driver name="qemu" type="${type}" cache="none" io="native" discard="unmap" iothread="${diskIndex}"/>`;
        }
        return `<driver name="qemu" type="${type}" cache="none" io="native" discard="unmap"/>`;
      }
    );
  });

  // Declare the iothread pool the disk drivers above reference, and drop it
  // again if no eligible (virtio/scsi) disk remains — keeps the XML consistent.
  updated = updated.replace(/\s*<iothreads>\d+<\/iothreads>\n?/i, "\n");
  if (ioThreadCount > 0) {
    updated = updated.replace(/(<vcpu\b[^>]*>[^<]*<\/vcpu>)/i, `$1\n  <iothreads>${ioThreadCount}</iothreads>`);
  }

  // Multiqueue virtio-net: one queue per vCPU (capped) so a single vCPU isn't
  // a network throughput bottleneck on multi-core guests.
  const netQueues = Math.min(8, Math.max(1, vcpus));
  if (emulated) return stripVhostNet(updated);
  updated = updated.replace(/<interface\b[\s\S]*?<\/interface>/gi, (block) => {
    if (!/<model\s+type=['"]virtio['"]/i.test(block)) return block;
    let next = block.replace(/\s*<driver\b[^>]*\/>\s*/i, "");
    next = next.replace(/(<model\s+type=['"]virtio['"]\s*\/>)/i, `<driver name="vhost" queues="${netQueues}"/>\n      $1`);
    return next;
  });

  return updated;
}

/**
 * The SPICE guest agent (vdagent / vdservice on Windows, shipped by the guest
 * tools) talks to the host over a spicevmc virtio-serial channel. Without the
 * channel device the agent is installed but MUTE: no display auto-resize, no
 * clipboard sync. The web console's ResizeObserver → resize_window() messages
 * land nowhere.
 */
function ensureSpiceAgentChannel(xml: string) {
  if (/<channel\b[^>]*type=['"]spicevmc['"]/i.test(xml) || /name=['"]com\.redhat\.spice\.0['"]/i.test(xml)) return xml;
  return xml.replace("</devices>", `    <channel type="spicevmc"><target type="virtio" name="com.redhat.spice.0"/></channel>\n  </devices>`);
}

/**
 * Guests must not be able to put the VM to sleep: Windows' default power plan
 * S3-suspends after ~30 min idle, leaving the domain "pmsuspended" — looks
 * dead from the panel and no console answers. Removing S3/S4 from the virtual
 * hardware makes the guest OS hide its sleep options entirely.
 */
function ensureGuestPmDisabled(xml: string) {
  const pmBlock = `  <pm><suspend-to-mem enabled="no"/><suspend-to-disk enabled="no"/></pm>`;
  const withoutPm = xml.replace(/\s*<pm\b[\s\S]*?<\/pm>/i, "").replace(/\s*<pm\b[^>]*\/>/i, "");
  return withoutPm.replace(/(\n\s*<devices>)/i, `\n${pmBlock}$1`);
}

/**
 * Graphical consoles (noVNC / SPICE web) need an absolute-coordinate pointer:
 * with the default PS/2 relative mouse the guest cursor drifts away from the
 * browser cursor and "escapes" the canvas edges. A USB tablet reports absolute
 * positions, so the cursor tracks 1:1 without any capture, on every guest OS.
 */
function ensureUsbTabletInput(xml: string) {
  if (/<input\b[^>]*type=['"]tablet['"]/i.test(xml)) return xml;
  return xml.replace("</devices>", `    <input type="tablet" bus="usb"/>\n  </devices>`);
}

function ensureTpm(xml: string, enabled: boolean) {
  const withoutTpm = xml.replace(/\s*<tpm\b[\s\S]*?<\/tpm>\n?/i, "\n");
  if (!enabled) return withoutTpm;
  return withoutTpm.replace("</devices>", `    <tpm model="tpm-crb"><backend type="emulator" version="2.0"/></tpm>\n  </devices>`);
}

function validateBootDevice(value: string): BootDevice {
  if (!["hd", "cdrom", "network", "fd"].includes(value)) {
    throw new Error("Invalid bootDevice: must be hd, cdrom, network, or fd");
  }
  return value as BootDevice;
}

function applyBootOrder(xml: string, primary: BootDevice) {
  const bootLines = bootOrderXmlLines(primary);
  const cleaned = xml.replace(/\s*<boot dev=['"][^'"]+['"]\s*\/>\n?/g, "\n");
  return cleaned.replace(/<os\b([^>]*)>([\s\S]*?)<\/os>/i, (_full, attrs, inner) => {
    return `<os${attrs}>${inner.replace(/\n\s*\n/g, "\n")}\n${bootLines}\n  </os>`;
  });
}

async function defineBootOrder(name: string, primary: BootDevice) {
  await withVmDefineLock(name, async () => {
    const xml = await dumpDomainXmlForDefine(name, true);
    const updated = applyBootOrder(xml, primary);
    const tmp = runnerTmpFile(`auxinux-boot-order-${name}-${Date.now()}.xml`);
    await fs.writeFile(tmp, updated, { mode: 0o600 });
    try {
      await virsh("define", tmp);
    } finally {
      await fs.unlink(tmp).catch(() => {});
    }
  });
}

/** Regular files only: in an extracted archive a symlink may point at any host file. */
async function findFilesRecursive(root: string, matcher: (fullPath: string) => boolean, results: string[] = []): Promise<string[]> {
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const fullPath = path.join(root, entry.name);
    if (entry.isDirectory()) {
      await findFilesRecursive(fullPath, matcher, results);
      continue;
    }
    if (entry.isFile() && matcher(fullPath)) {
      results.push(fullPath);
    }
  }
  return results;
}

function stripDomainIdentity(xml: string) {
  return xml
    .replace(/\s*<uuid>[\s\S]*?<\/uuid>\n?/i, "\n")
    .replace(/\s*<seclabel\b[\s\S]*?<\/seclabel>\n?/gi, "\n");
}

function updateInterfaceBridge(xml: string, bridge?: string, mac?: string) {
  const interfaceMatch = xml.match(/<interface\b[\s\S]*?<\/interface>/i);
  if (!interfaceMatch) return xml;
  let block = interfaceMatch[0];
  if (bridge) {
    if (/<source\b[^>]*bridge=['"][^'"]+['"]/i.test(block)) {
      block = block.replace(/(<source\b[^>]*bridge=['"])[^'"]+(['"][^>]*>)/i, `$1${bridge}$2`);
    } else {
      block = block.replace(/<interface\b([^>]*)>/i, `<interface$1><source bridge="${bridge}"/>`);
    }
  }
  if (mac) {
    if (/<mac\b[^>]*address=['"][^'"]+['"]/i.test(block)) {
      block = block.replace(/(<mac\b[^>]*address=['"])[^'"]+(['"][^>]*\/>)/i, `$1${mac}$2`);
    } else {
      block = block.replace(/<interface\b([^>]*)>/i, `<interface$1><mac address="${mac}"/>`);
    }
  }
  return xml.replace(interfaceMatch[0], block);
}

function buildImportedVmXml(options: {
  name: string;
  arch: string;
  machine: string;
  uefi: boolean;
  loader?: string;
  vcpus: number;
  memoryMb: number;
  diskPath: string;
  bridge: string;
  mac?: string;
  bootDevice: "hd" | "cdrom" | "network";
  qemuAgentEnabled: boolean;
  videoModel: "vga" | "virtio" | "qxl";
}) {
  const xmlLines = [
    `<domain type="kvm">`,
    `  <name>${options.name}</name>`,
    `  <memory unit="MiB">${options.memoryMb}</memory>`,
    `  <currentMemory unit="MiB">${options.memoryMb}</currentMemory>`,
    `  <vcpu>${options.vcpus}</vcpu>`,
    `  <os>`,
    `    <type arch="${options.arch}" machine="${options.machine}">hvm</type>`,
    options.uefi && options.loader ? `    <loader readonly="yes" type="pflash">${options.loader}</loader>` : "",
    `    <boot dev="${options.bootDevice}"/>`,
    ...["hd", "cdrom", "network"].filter((entry) => entry !== options.bootDevice).map((entry) => `    <boot dev="${entry}"/>`),
    `  </os>`,
    `  <features><acpi/><apic/></features>`,
    `  <pm><suspend-to-mem enabled="no"/><suspend-to-disk enabled="no"/></pm>`,
    `  ${buildCpuBlock(options.vcpus)}`,
    `  <devices>`,
    `    <emulator>/usr/bin/qemu-system-${options.arch}</emulator>`,
    `    <disk type="file" device="disk">`,
    `      <driver name="qemu" type="qcow2" cache="none" io="native" discard="unmap"/>`,
    `      <source file="${options.diskPath}"/>`,
    `      <target dev="vda" bus="virtio"/>`,
    `    </disk>`,
    `    <interface type="bridge">`,
    options.mac ? `      <mac address="${options.mac}"/>` : "",
    `      <source bridge="${options.bridge}"/>`,
    `      <model type="virtio"/>`,
    `    </interface>`,
    `    <graphics type="vnc" autoport="yes" listen="127.0.0.1"><listen type="address" address="127.0.0.1"/></graphics>`,
    buildSpiceGraphicsBlock(),
    buildSpiceAudioBlocks(),
    buildVideoBlock(options.videoModel),
    `    <input type="tablet" bus="usb"/>`,
    `    <channel type="spicevmc"><target type="virtio" name="com.redhat.spice.0"/></channel>`,
    options.qemuAgentEnabled ? `    <channel type="unix"><source mode="bind"/><target type="virtio" name="org.qemu.guest_agent.0"/></channel>` : "",
    `    <memballoon model="virtio"/>`,
    `    <rng model="virtio"><backend model="random">/dev/urandom</backend></rng>`,
    `  </devices>`,
    `</domain>`,
  ];
  return ensureGuestAgentChannel(ensureSerialConsole(xmlLines.filter(Boolean).join("\n")), options.qemuAgentEnabled);
}

interface UefiFirmware {
  loader: string;
  /** VARS template the per-VM NVRAM is initialized from (Secure Boot only). */
  nvramTemplate?: string;
}

async function resolveUefiFirmware(arch: string, secureBoot: boolean): Promise<UefiFirmware> {
  if (secureBoot) {
    if (arch !== "x86_64") {
      throw new Error(`Secure Boot firmware is not available for architecture ${arch}`);
    }
    // CODE and VARS sizes must match (4M with 4M). The .ms VARS templates ship
    // with Microsoft's keys enrolled, so Windows 11's Secure Boot check passes
    // without manual key enrollment in the OVMF setup screens.
    const pairs: Array<[string, string]> = [
      ["/usr/share/OVMF/OVMF_CODE_4M.ms.fd", "/usr/share/OVMF/OVMF_VARS_4M.ms.fd"],
      ["/usr/share/OVMF/OVMF_CODE_4M.secboot.fd", "/usr/share/OVMF/OVMF_VARS_4M.ms.fd"],
      ["/usr/share/OVMF/OVMF_CODE.secboot.fd", "/usr/share/OVMF/OVMF_VARS.ms.fd"],
      ["/usr/share/edk2/ovmf/OVMF_CODE.secboot.fd", "/usr/share/edk2/ovmf/OVMF_VARS.secboot.fd"],
    ];
    for (const [code, vars] of pairs) {
      try {
        await fs.access(code);
        await fs.access(vars);
        return { loader: code, nvramTemplate: vars };
      } catch {
        continue;
      }
    }
    throw new Error("Secure Boot UEFI firmware not found (ovmf package with OVMF_CODE_4M.ms.fd + OVMF_VARS_4M.ms.fd required)");
  }
  const candidates = arch === "aarch64"
    ? ["/usr/share/AAVMF/AAVMF_CODE.fd", "/usr/share/qemu-efi-aarch64/QEMU_EFI.fd"]
    : ["/usr/share/OVMF/OVMF_CODE.fd", "/usr/share/OVMF/OVMF_CODE_4M.fd"];
  for (const candidate of candidates) {
    try {
      await fs.access(candidate);
      return { loader: candidate };
    } catch {
      continue;
    }
  }
  throw new Error(`UEFI firmware not found for architecture ${arch}`);
}

async function resolveUefiLoader(arch: string) {
  return (await resolveUefiFirmware(arch, false)).loader;
}

function buildUefiLoaderLines(firmware: UefiFirmware, secureBoot: boolean, nvramPath?: string) {
  const secureAttr = secureBoot ? ` secure="yes"` : "";
  const lines = [`    <loader readonly="yes"${secureAttr} type="pflash">${xmlEscape(firmware.loader)}</loader>`];
  const template = secureBoot && firmware.nvramTemplate ? ` template="${xmlEscape(firmware.nvramTemplate)}"` : "";
  if (nvramPath) {
    // An existing store (seeded from a base) is used as is by libvirt.
    lines.push(`    <nvram${template}>${xmlEscape(nvramPath)}</nvram>`);
  } else if (template) {
    lines.push(`    <nvram${template}/>`);
  }
  return lines.join("\n");
}

/** Secure Boot needs SMM (the secboot OVMF stores variables in SMM-protected flash). */
function ensureSmmFeature(xml: string, enabled: boolean) {
  let out = xml.replace(/\s*<smm\b[^>]*\/>/gi, "").replace(/\s*<smm\b[^>]*>[\s\S]*?<\/smm>/gi, "");
  if (!enabled) return out;
  if (/<\/features>/i.test(out)) return out.replace(/<\/features>/i, `<smm state="on"/></features>`);
  if (/<features\s*\/>/i.test(out)) return out.replace(/<features\s*\/>/i, `<features><smm state="on"/></features>`);
  return out.replace(/(<\/os>)/i, `$1\n  <features><smm state="on"/></features>`);
}

function requireQ35ForSecureBoot(machine: string) {
  if (!machine.includes("q35")) {
    throw new Error(`Secure Boot requires the q35 machine type (current: ${machine || "unknown"})`);
  }
}

/** Network card models libvirt/QEMU get from Virtua (validated against the allow-list). */
function validateNetworkModel(value: unknown): string {
  const model = (value as string | undefined) ?? "virtio";
  if (!(NETWORK_MODELS as readonly string[]).includes(model)) {
    throw new Error(`Invalid network model: must be one of ${NETWORK_MODELS.join(", ")}`);
  }
  return model;
}

/** Throw the first hardware rule a choice breaks (same rules as the API schema). */
function assertHardware(choice: Parameters<typeof hardwareProblems>[0]) {
  const problem = hardwareProblems(choice)[0];
  if (problem) throw new Error(problem.message);
}

/** `virsh define` a freshly built domain XML (temp file, never a shell string). */
async function defineDomainXml(name: string, xml: string, autostart = false) {
  const tmpFile = runnerTmpFile(`auxinux-vm-${name}-${Date.now()}.xml`);
  await fs.writeFile(tmpFile, xml, { mode: 0o600 });
  try {
    await virsh("define", tmpFile);
    if (autostart) await virsh("autostart", name);
  } finally {
    await fs.unlink(tmpFile).catch(() => {});
  }
}

async function createVm(p: Record<string, unknown>) {
  const name = validateVmName(p.name as string);
  const vcpus = validatePositiveInt(p.vcpus, "vcpus", 1, 512);
  const memoryMb = validatePositiveInt(p.memoryMb, "memoryMb", 64, 1024 * 1024);
  const diskGb = p.diskGb != null ? validatePositiveInt(p.diskGb, "diskGb", 1, 65536) : undefined;
  const storagePool = p.storagePool ? validatePath(p.storagePool as string, "storagePool") : undefined;
  const isoFileRaw = (p.isoFile as string | undefined)?.trim();
  const isoFile = isoFileRaw ? validatePath(isoFileRaw, "isoFile") : undefined;
  const floppyFileRaw = (p.floppyFile as string | undefined)?.trim();
  const floppyFile = floppyFileRaw ? await validateFloppyImagePath(floppyFileRaw) : undefined;
  const bridge = validateBridge((p.bridge as string) ?? "virbr0");
  const macRaw = (p.mac as string | undefined)?.trim();
  const mac = macRaw ? validateMac(macRaw) : undefined;
  const arch = validateArch((p.arch as string) ?? "x86_64");
  const machine = validateMachine((p.machine as string) ?? (arch === "aarch64" ? "virt" : "q35"));
  const secureBoot = (p.secureBoot as boolean) ?? false;
  if (secureBoot) requireQ35ForSecureBoot(machine);
  // secureBoot implies UEFI: SeaBIOS has no Secure Boot at all.
  const uefi = ((p.uefi as boolean) ?? (arch === "aarch64")) || secureBoot;
  const bootDevice = validateBootDevice((p.bootDevice as string | undefined) ?? (isoFile ? "cdrom" : "hd"));
  if (floppyFile) assertFloppySupported(arch, machine);
  if (bootDevice === "fd") {
    if (!floppyFile) throw new Error("bootDevice fd requires a floppy image");
    assertFloppyBootable(uefi);
  }
  const tpmEnabled = (p.tpmEnabled as boolean) ?? false;
  const qemuAgentEnabled = (p.qemuAgentEnabled as boolean) ?? true;
  const requestedVideoModel = p.videoModel as string | undefined;
  const osType = ((p.os as string | undefined) ?? "linux").toLowerCase();
  // Windows + SPICE: dynamic resize only works with the QXL DOD driver (the
  // Windows virtio-gpu driver has a fixed mode list); Linux is best on virtio.
  const videoModelRaw = (requestedVideoModel ?? (osType === "windows" ? "qxl" : "virtio"));
  if (!["vga", "virtio", "qxl"].includes(videoModelRaw)) {
    throw new Error("Invalid videoModel: must be vga, virtio, or qxl");
  }
  const videoModel = videoModelRaw as "vga" | "virtio" | "qxl";
  const autostart = (p.autostart as boolean) ?? false;
  const cpuModel = (p.cpuModel as string | undefined) ?? "auto";
  const periodSpeed = (p.periodSpeed as boolean | undefined) ?? false;
  const networkModel = validateNetworkModel(p.networkModel);

  const diskBusRaw = (p.diskBus as string | undefined) ?? (osType === "windows" ? "sata" : "virtio");
  const diskBus = ["virtio", "sata", "ide", "scsi"].includes(diskBusRaw) ? diskBusRaw : "virtio";
  const existingPathRaw = (p.existingPath as string | undefined)?.trim();
  const existingPath = existingPathRaw ? validatePath(existingPathRaw, "existingPath") : undefined;
  if (isoFile) await assertUsableMediaFile(isoFile, "ISO image");
  const hasDisk = !!((diskGb && storagePool) || existingPath);
  // An IDE CD-ROM follows an IDE disk (a diskless VM gets a SATA CD-ROM).
  assertHardware({ arch, machine, cpuModel, periodSpeed, diskBus: hasDisk ? diskBus : undefined, networkModel, secureBoot });

  const firmwareLines = uefi
    ? buildUefiLoaderLines(await resolveUefiFirmware(arch, secureBoot), secureBoot, await unusedNvramPath(name))
    : "";

  await ensureVmBridgeReady(bridge);

  // B2: check the name BEFORE touching any disk — creating "web01" while a
  // "web01" exists used to run qemu-img create over the existing VM's disk.
  if (await domainExists(name)) {
    throw Object.assign(new Error(`VM ${name} already exists`), { code: "EXISTS" });
  }

  let diskPath: string | undefined;
  let diskFormat: "qcow2" | "raw" = "qcow2";
  let createdDisk: string | undefined;
  if (diskGb && storagePool) {
    diskPath = `${storagePool}/${name}.qcow2`;
    await ensureLibvirtStorageDir(storagePool);
    // Never overwrite an existing file (fails with DISK_EXISTS instead).
    await reserveNewDiskPath(diskPath);
    createdDisk = diskPath;
    try {
      await execFileAsync("qemu-img", ["create", "-f", "qcow2", diskPath, `${diskGb}G`]);
      await ensureLibvirtDiskAccess(diskPath);
    } catch (err) {
      await fs.unlink(diskPath).catch(() => {});
      throw err;
    }
  } else if (existingPath) {
    // H2: an existing/uploaded image must not carry a backing file.
    diskFormat = (await assertSafeDiskImage(existingPath, "direct")) as "qcow2" | "raw";
    await assertDiskNotInUse(existingPath);
    diskPath = existingPath;
    await ensureLibvirtDiskAccess(diskPath);
  }

  const xml = buildVmDomainXml({
    name,
    vcpus,
    memoryMb,
    arch,
    machine,
    firmwareLines,
    secureBoot,
    bootDevice,
    disk: diskPath ? { path: diskPath, bus: diskBus, format: diskFormat } : undefined,
    // Without a disk the CD-ROM keeps the historical SATA placement.
    cdroms: isoFile ? [isoFile] : [],
    floppy: floppyFile ? { path: floppyFile, readonly: true } : undefined,
    network: { bridge, mac, model: networkModel },
    tpm: tpmEnabled,
    videoModel,
    qemuAgent: qemuAgentEnabled,
    cpuModel,
    periodSpeed,
  });
  try {
    await defineDomainXml(name, xml, autostart);
  } catch (err) {
    // Only remove a disk this call created; never an existing one.
    if (createdDisk && !(await domainExists(name))) await fs.unlink(createdDisk).catch(() => {});
    throw err;
  }
  return { ok: true, name };
}

/**
 * Every image file referenced by a VM (current and next-boot definitions,
 * backing files included), by real path. Throws when a definition cannot be
 * read: "I don't know" must never read as "nobody uses it".
 */
async function diskFileUsers(): Promise<Map<string, Set<string>>> {
  const users = new Map<string, Set<string>>();
  const names = await listDomainNames();
  const outputs = await virshBatch(names.flatMap((name) => [["dumpxml", name], ["dumpxml", name, "--inactive"]]));
  for (const [i, name] of names.entries()) {
    const xml = `${outputs[2 * i]}\n${outputs[2 * i + 1]}`;
    if (!xml.trim()) {
      if (!(await domainExists(name))) continue;
      throw new Error(`Unable to read the definition of VM '${name}'`);
    }
    for (const m of xml.matchAll(/<source\b[^>]*\bfile=(?:'([^']+)'|"([^"]+)")/gi)) {
      const file = xmlUnescape(m[1] ?? m[2]);
      const real = await fs.realpath(file).catch(() => file);
      users.set(real, (users.get(real) ?? new Set<string>()).add(name));
    }
  }
  return users;
}

/** Two VMs writing one image destroy it, and deleting either would delete the other's disk. */
async function assertDiskNotInUse(file: string): Promise<void> {
  const real = await fs.realpath(file).catch(() => file);
  const users = (await diskFileUsers()).get(real);
  if (users?.size) throw new Error(`Disk ${file} is already used by VM ${[...users].map((n) => `'${n}'`).join(", ")}`);
}

/**
 * NVRAM path for a new VM, or undefined to let libvirt use <name>_VARS.fd.
 * That file may exist and belong to another VM (a renamed VM keeps its own):
 * sharing it mixes the boot entries, and deleting one VM removes both stores.
 */
async function unusedNvramPath(name: string): Promise<string | undefined> {
  if (!(await pathExists(path.join(NVRAM_DIR, `${name}_VARS.fd`)))) return undefined;
  return path.join(NVRAM_DIR, `${name}-${randomBytes(4).toString("hex")}_VARS.fd`);
}

async function deleteVm(name: string, deleteDisks: boolean) {
  await removeRdpGateway(name).catch(() => {});
  if (!(await domainExists(name))) {
    return { ok: true, alreadyGone: true };
  }

  // Capture disk paths from the CURRENT definition before we undefine it.
  // Only writable device="disk" sources qualify: a mounted ISO is a shared
  // library file and must never be deleted with the VM. (virsh dumpxml quotes
  // attributes with single quotes, so parseDiskBlocks — not a "…" regex.)
  let diskPaths: string[] = [];
  try {
    const xml = await virsh("dumpxml", name);
    diskPaths = parseDiskBlocks(xml)
      .filter((disk) => disk.deviceType === "disk" && !disk.readonly && disk.source)
      .map((disk) => disk.source);
  } catch { /* domain may have no inspectable XML */ }

  // A file also attached to another VM is that VM's disk too: keep it. Checked
  // first, so a doubt stops the deletion before anything is destroyed.
  const keptDisks: string[] = [];
  if (deleteDisks && diskPaths.length > 0) {
    const users = await diskFileUsers();
    for (const dp of [...diskPaths]) {
      const real = await fs.realpath(dp).catch(() => dp);
      const others = [...(users.get(real) ?? [])].filter((other) => other !== name);
      const st = await fs.stat(dp).catch(() => null);
      if (others.length === 0 && !(st && !st.isFile()) && !real.startsWith(`${BASES_DIR}/`)) continue;
      diskPaths = diskPaths.filter((entry) => entry !== dp);
      keptDisks.push(dp);
    }
  }

  // Force the domain off (no-op error if already stopped).
  try { await virsh("destroy", name); } catch { /* not running */ }
  // A managed-save image blocks undefine unless explicitly removed.
  try { await virsh("managedsave-remove", name); } catch { /* none */ }

  // Undefine with every blocker-clearing flag, degrading gracefully if a flag
  // is unsupported by this libvirt build. Each attempt's failure is recorded so
  // we can surface a real error if the domain survives all of them.
  const undefineVariants = [
    ["undefine", name, "--managed-save", "--snapshots-metadata", "--checkpoints-metadata", "--nvram"],
    ["undefine", name, "--managed-save", "--snapshots-metadata", "--nvram"],
    ["undefine", name, "--snapshots-metadata", "--nvram"],
    ["undefine", name, "--snapshots-metadata"],
    ["undefine", name, "--nvram"],
    ["undefine", name],
  ];
  let lastError: unknown;
  for (const args of undefineVariants) {
    try {
      await virsh(...args);
      break;
    } catch (err) {
      lastError = err;
    }
    if (!(await domainExists(name))) break; // already gone after a partial attempt
  }

  // CRITICAL: verify the domain is really gone. Never report success otherwise.
  if (await domainExists(name)) {
    const detail = lastError instanceof Error ? lastError.message : String(lastError ?? "unknown error");
    throw new Error(`Failed to delete VM '${name}': libvirt still reports the domain after undefine (${detail})`);
  }

  // Only now (deletion confirmed) remove the backing disk files if requested.
  const deletedDisks: string[] = [];
  const failedDisks: string[] = [];
  if (deleteDisks) {
    for (const dp of diskPaths) {
      try {
        await fs.unlink(dp);
        deletedDisks.push(dp);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") failedDisks.push(dp);
      }
    }
  }
  if (failedDisks.length > 0) {
    throw new Error(`VM '${name}' deleted, but some disk files could not be removed: ${failedDisks.join(", ")}`);
  }
  vmCpuSamples.delete(name);
  return { ok: true, deletedDisks, ...(keptDisks.length > 0 ? { keptDisks } : {}) };
}

async function vmAction(name: string, action: string) {
  switch (action) {
    case "start": {
      // A paused/suspended domain is still ACTIVE: `virsh start` fails with
      // "Domain is already active" and the user is stuck (can neither start
      // nor resume from UIs that don't expose resume). Starting a paused VM
      // means resuming it.
      const rawState = (await virsh("domstate", name).catch(() => "")).trim().toLowerCase();
      if (rawState.includes("pmsuspended")) {
        // Guest-initiated sleep (e.g. Windows idle S3): only a PM wakeup works.
        await virsh("dompmwakeup", name);
        await refreshRdpGatewayIfPrepared(name);
        break;
      }
      if (rawState.includes("paus")) {
        await virsh("resume", name);
        await refreshRdpGatewayIfPrepared(name);
        break;
      }
      // Redefining a running VM from its live XML dropped the changes waiting
      // for its next start.
      if (rawState.includes("running")) throw new Error(`VM '${name}' is already running`);
      // Not while its disks are being copied or rewritten (offline backup, clone, rollback…).
      await withGuestOp("vm", name, "start", () => startStoppedVm(name), { starting: true });
      await refreshRdpGatewayIfPrepared(name);
      break;
    }
    // "stop" sends an ACPI shutdown to the guest (`virsh shutdown`). That only
    // works if the guest has an ACPI handler running (acpid on Linux, native
    // handler on Windows) or qemu-guest-agent installed. On a freshly created
    // VM that hasn't been installed yet — or that runs a bare-metal initrd —
    // the signal is silently ignored and the button "does nothing". To match
    // user expectation, we wait up to STOP_GRACE_SECONDS and then escalate
    // to `virsh destroy` (equivalent to pulling the power cable). The user
    // can still pick "forceStop" explicitly to skip the grace period.
    case "stop": await gracefulStop(name); break;
    case "shutdown": await gracefulStop(name); break;
    case "forceStop": await virsh("destroy", name); break;
    case "reboot": await gracefulReboot(name); break;
    case "pause":
    case "suspend": await virsh("suspend", name); break;
    case "resume": {
      const raw = (await virsh("domstate", name).catch(() => "")).trim().toLowerCase();
      if (raw.includes("pmsuspended")) await virsh("dompmwakeup", name);
      else await virsh("resume", name);
      break;
    }
    case "reset": await virsh("reset", name); break;
    default: throw new Error(`Unknown VM action: ${action}`);
  }
  return { ok: true };
}

async function startStoppedVm(name: string) {
  // B19: read-modify-define under the per-VM lock (lost-update race).
  await withVmDefineLock(name, async () => {
    const xml = ensureSpiceAgentChannel(ensureGuestPmDisabled(ensureUsbTabletInput(ensurePerformanceDefaults(ensureSerialConsole(await dumpDomainXmlForDefine(name, true))))));
    await ensureVmInterfacesReady(xml);
    const tmp = runnerTmpFile(`auxinux-start-vm-${name}-${Date.now()}.xml`);
    await fs.writeFile(tmp, xml, { mode: 0o600 });
    try {
      await virsh("define", tmp);
    } finally {
      await fs.unlink(tmp).catch(() => {});
    }
    await virsh("start", name);
  });
}

const STOP_GRACE_SECONDS = 30;
const REBOOT_GRACE_SECONDS = 60;

async function waitForState(name: string, target: "running" | "stopped", timeoutSeconds: number): Promise<boolean> {
  const deadline = Date.now() + timeoutSeconds * 1000;
  while (Date.now() < deadline) {
    const state = await getDomainState(name);
    // "unknown" (libvirt did not answer) is not "stopped".
    if (target === "stopped" && state === "stopped") return true;
    if (target === "running" && state === "running") return true;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

async function gracefulStop(name: string) {
  // A paused or sleeping guest never processes ACPI: wake/resume it first so
  // the shutdown is clean. If it cannot be brought back (e.g. QEMU paused on a
  // disk error), don't make the user wait through the ACPI grace period —
  // power it off now.
  const raw = (await virsh("domstate", name).catch(() => "")).trim().toLowerCase();
  if (raw.includes("pmsuspended") || raw.includes("paus")) {
    if (raw.includes("pmsuspended")) await virsh("dompmwakeup", name).catch(() => {});
    else await virsh("resume", name).catch(() => {});
    if ((await getDomainState(name)) !== "running") {
      await virsh("destroy", name);
      return;
    }
  }
  await virsh("shutdown", name).catch(() => {});
  const stopped = await waitForState(name, "stopped", STOP_GRACE_SECONDS);
  if (!stopped) {
    // Guest never responded to ACPI within the grace period — power it off.
    await virsh("destroy", name).catch(async (error) => {
      // It finished shutting down between the last look and the destroy.
      if ((await getDomainState(name)) !== "stopped") throw error;
    });
  }
}

/**
 * ACPI reboot, then a hard reset only for a guest that ignored it.
 *
 * The domain stays "running" for libvirt while its guest reboots, so watching
 * the state never saw the reboot: every "Reboot" was followed, 60 s later, by
 * a reset — a power cut on a guest that had just come back. libvirt announces
 * the reboot itself with a `reboot` event; without that proof either way
 * (event listener unavailable), leave the guest alone.
 */
async function gracefulReboot(name: string) {
  const watcher = execFileAsync("virsh", ["event", "--domain", name, "--event", "reboot", "--timeout", String(REBOOT_GRACE_SECONDS)], { timeout: (REBOOT_GRACE_SECONDS + 15) * 1000 })
    .then(() => "rebooted" as const, (error) => (/timed out/i.test(String((error as { stdout?: string }).stdout ?? "")) ? "ignored" as const : "unknown" as const));
  // Let the listener register before the request that triggers the event.
  await sleep(500);
  await virsh("reboot", name);
  if ((await watcher) !== "ignored") return;
  if ((await getDomainState(name)) === "running") await virsh("reset", name);
}

async function getVmInfo(name: string) {
  const [info, liveXml, inactiveXml, vncDisplay] = await virshBatch([
    ["dominfo", name], ["dumpxml", name], ["dumpxml", name, "--inactive"], ["vncdisplay", name],
  ]);
  // Same error as before when the VM does not exist ("failed to get domain").
  if (!info || !liveXml) {
    await virsh("dumpxml", name);
    throw new Error(`Unable to read VM '${name}'`);
  }
  const xml = inactiveXml || liveXml;
  const state = normalizeState(parseField(info, "State") ?? "unknown");
  const vcpus = parseXmlNumberTag(xml, "vcpu") || parseInt(parseField(info, "CPU(s)") ?? "0", 10);
  const maxMem = parseMemoryKiB(xml, "memory") || parseInt(parseField(info, "Max memory") ?? "0", 10);
  const curMem = parseMemoryKiB(xml, "currentMemory") || parseInt(parseField(info, "Used memory") ?? "0", 10);
  const uuid = parseField(info, "UUID") ?? "";
  const autostart = parseField(info, "Autostart") === "enable";
  const machine = xml.match(/machine=['"]([^'"]+)['"]/)?.[1] ?? "";
  const arch = xml.match(/arch=['"]([^'"]+)['"]/)?.[1] ?? "";
  const bootOrder = [...xml.matchAll(/<boot dev=['"]([^'"]+)['"]\s*\/>/g)].map((match) => match[1]) as BootDevice[];
  const tpmEnabled = /<tpm\b/i.test(xml);
  const qemuAgentEnabled = /<channel\b[\s\S]*?<target[^>]*name=['"]org\.qemu\.guest_agent\.0['"]/i.test(xml);
  const videoModel = (xml.match(/<video\b[\s\S]*?<model[^>]*type=['"]([^'"]+)['"]/i)?.[1] ?? "vga") as "vga" | "virtio" | "qxl";

  const disks = parseDiskBlocks(xml).map((disk) => ({
    device: disk.device,
    // Kept so callers can tell a data disk from the CD drive: the list mixes
    // both, and only `disk` entries are resizable/detachable.
    deviceType: disk.deviceType,
    bus: disk.bus,
    source: disk.source,
    format: disk.format,
    sizeBytes: 0,
    readonly: disk.readonly,
  }));

  await Promise.all(disks.map(async (disk) => {
    try {
      if (disk.source) {
        const stat = await fs.stat(disk.source);
        disk.sizeBytes = stat.size;
      }
    } catch {}
  }));

  const networks = [...xml.matchAll(/<interface\b[\s\S]*?<\/interface>/g)].map((m, i) => {
    const block = m[0];
    const mac = block.match(/<mac[^>]*address=['"]([0-9a-f:]+)['"]/i)?.[1] ?? "";
    const src = block.match(/<source[^>]*bridge=['"]([^'"]+)['"]/)?.[1]
      ?? block.match(/<source[^>]*network=['"]([^'"]+)['"]/)?.[1]
      ?? "";
    const model = block.match(/<model[^>]*type=['"]([^'"]+)['"]/)?.[1] ?? "virtio";
    const type = block.match(/<interface[^>]*type=['"]([^'"]+)['"]/)?.[1] ?? "bridge";
    return { index: i, mac, model, source: src, type, ipAddresses: [] };
  });
  const usbDevices = parseUsbHostdevBlocks(xml).map(({ block: _block, ...device }) => device);

  let vncPort: number | undefined;
  const displayMatch = vncDisplay.trim().match(/(?::|\.)(\d+)$/);
  if (displayMatch) {
    vncPort = 5900 + parseInt(displayMatch[1], 10);
  } else {
    const vncM = liveXml.match(/type=['"]vnc['"][^>]*port=['"](\d+)['"]/);
    if (vncM) vncPort = parseInt(vncM[1], 10);
  }
  const spice = parseSpiceGraphics(liveXml);

  // Surface the currently-mounted ISO (cdrom with a source) for the resource API.
  const cdrom = parseDiskBlocks(xml).find((d) => d.deviceType === "cdrom" && !!d.source);
  const mountedIso = cdrom?.source ? path.basename(cdrom.source) : null;
  // Drive A: as the guest sees it right now (live XML), so a hot change shows up.
  const floppy = findFloppyDisk(liveXml) ?? findFloppyDisk(xml);
  const mountedFloppy = floppy?.source ? path.basename(floppy.source) : null;
  const floppyDrive = !!floppy;

  const uefi = /<loader\b/i.test(xml);
  const secureBoot = /<loader[^>]*\bsecure=['"]yes['"]/i.test(xml);
  const virtuaMeta = readVirtuaMetadata(xml);
  return {
    cpuModel: virtuaMeta.cpuModel ?? "auto",
    periodSpeed: !!virtuaMeta.periodSpeed && domainVirtType(xml) === "qemu",
    disposable: virtuaMeta.disposable ?? null,
    autoInstall: await readAutoInstallSummary(name),
    name, state, vcpus,
    currentMemoryKiB: curMem, maxMemoryKiB: maxMem,
    memoryMb: Math.round(maxMem / 1024), usedMemoryMb: Math.round(curMem / 1024),
    uuid, autostart, machine, arch, uefi, secureBoot, bootOrder, tpmEnabled, qemuAgentEnabled, videoModel, disks, networks, usbDevices, mountedIso, mountedFloppy, floppyDrive, floppyReadonly: floppy?.readonly ?? null, vncPort, vncHost: "127.0.0.1", spicePort: spice.port, spiceTlsPort: spice.tlsPort, spiceHost: spice.host, spiceEnabled: spice.enabled, os: "Unknown",
  };
}

/** Unattended install still running for this VM (quick create), else null. */
async function readAutoInstallSummary(name: string): Promise<{ os: string; makeBase: boolean; phase: string } | null> {
  try {
    const raw = JSON.parse(await fs.readFile(path.join(AUTOINSTALL_DIR, name, "state.json"), "utf8")) as Record<string, unknown>;
    return { os: String(raw.os ?? ""), makeBase: raw.makeBase === true, phase: String(raw.phase ?? "") };
  } catch {
    return null;
  }
}

async function ensureSpiceConsole(name: string) {
  validateVmName(name);
  const ensured = await withVmDefineLock(name, async () => {
    const beforeXml = await dumpDomainXmlForDefine(name, true);
    const result = ensureSpiceGraphics(beforeXml);
    if (result.changed) {
      const tmp = runnerTmpFile(`virtua-${process.pid}-${Date.now()}-${name}.xml`);
      await fs.writeFile(tmp, result.xml, { encoding: "utf8", mode: 0o600 });
      try {
        await virsh("define", tmp);
      } finally {
        await fs.unlink(tmp).catch(() => {});
      }
    }
    return result;
  });

  // Always enforce a SPICE password: reachability of the (loopback-only,
  // WS-proxied) port is not meant to be sufficient on its own.
  const spicePassword = await ensureSpicePassword(name);

  const [state, liveXml] = await Promise.all([
    getDomainState(name),
    virsh("dumpxml", name).catch(() => virsh("dumpxml", name, "--inactive")),
  ]);
  const spice = parseSpiceGraphics(liveXml);
  const activePort = spice.port ?? spice.tlsPort;
  return {
    ok: true,
    enabled: spice.enabled,
    active: state === "running" && !!activePort,
    requiresStart: state !== "running",
    requiresRestart: state === "running" && ensured.changed,
    spiceHost: spice.host || "127.0.0.1",
    spicePort: spice.port,
    spiceTlsPort: spice.tlsPort,
    spicePassword,
  };
}

const XRDP_INI = "/etc/xrdp/xrdp.ini";
const XRDP_PROFILE_BEGIN = "; BEGIN AUXINUX VIRTUA VM CONSOLES";
const XRDP_PROFILE_END = "; END AUXINUX VIRTUA VM CONSOLES";
const RDP_PORT_MIN = 3390;
const RDP_PORT_MAX = 3489;
const RDP_UNIT_TEMPLATE_PATH = "/etc/systemd/system/virtua-rdp@.service";

function rdpBaseDir(): string {
  return path.join(process.env.AUXINUX_DATA_DIR ?? "/var/lib/auxinuxvirtual", "rdp");
}

function rdpVmDir(name: string): string {
  return path.join(rdpBaseDir(), name);
}

function rdpUnitName(name: string): string {
  return `virtua-rdp@${name}.service`;
}

async function commandExists(command: string): Promise<boolean> {
  try {
    await execFileAsync("command", ["-v", command]);
    return true;
  } catch {
    try {
      await execFileAsync("which", [command]);
      return true;
    } catch {
      return false;
    }
  }
}

async function findXrdpVncLibrary(): Promise<string | undefined> {
  const candidates = [
    "/usr/lib/xrdp/libxrdp-vnc.so",
    "/usr/lib64/xrdp/libxrdp-vnc.so",
    "/usr/lib/x86_64-linux-gnu/xrdp/libxrdp-vnc.so",
    "/usr/lib/xrdp/libvnc.so",
    "/usr/lib64/xrdp/libvnc.so",
    "/usr/lib/x86_64-linux-gnu/xrdp/libvnc.so",
  ];
  for (const candidate of candidates) {
    if (await fileExists(candidate)) return path.basename(candidate);
  }
  try {
    const { stdout } = await execFileAsync("find", ["/usr", "-type", "f", "(", "-name", "libvnc.so", "-o", "-name", "libxrdp-vnc.so", ")", "-path", "*xrdp*"], { timeout: 5000 });
    const found = stdout.split("\n").map((line) => line.trim()).filter(Boolean);
    const preferred = found.find((line) => path.basename(line) === "libxrdp-vnc.so") ?? found[0];
    if (preferred) return path.basename(preferred);
  } catch {
    /* xrdp VNC module not present or find unavailable */
  }
  return undefined;
}

function xrdpProfileDisplayName(name: string): string {
  return `Virtua VM Console - ${name}`;
}

async function xrdpIsActive(): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync("systemctl", ["is-active", "xrdp"], { timeout: 5000 });
    return stdout.trim() === "active";
  } catch {
    return false;
  }
}

async function findXrdpBinary(): Promise<string | undefined> {
  for (const candidate of ["/usr/sbin/xrdp", "/usr/local/sbin/xrdp", "/usr/bin/xrdp"]) {
    if (await fileExists(candidate)) return candidate;
  }
  try {
    const { stdout } = await execFileAsync("which", ["xrdp"], { timeout: 5000 });
    const found = stdout.trim();
    if (found) return found;
  } catch { /* xrdp not installed */ }
  return undefined;
}

async function loadRdpPorts(): Promise<Record<string, number>> {
  try {
    const raw = await fs.readFile(path.join(rdpBaseDir(), "ports.json"), "utf8");
    const parsed = JSON.parse(raw) as Record<string, number>;
    return typeof parsed === "object" && parsed !== null ? parsed : {};
  } catch {
    return {};
  }
}

async function saveRdpPorts(ports: Record<string, number>): Promise<void> {
  await fs.mkdir(rdpBaseDir(), { recursive: true, mode: 0o700 });
  await writeFileAtomic(path.join(rdpBaseDir(), "ports.json"), JSON.stringify(ports, null, 2), { mode: 0o600 });
}

// One file for every VM: two consoles prepared together used to read the same
// list and get the same port.
function allocateRdpPort(name: string): Promise<number> {
  return withKeyedLock("rdp-ports", () => allocateRdpPortLocked(name));
}

async function allocateRdpPortLocked(name: string): Promise<number> {
  const ports = await loadRdpPorts();
  if (ports[name]) return ports[name];
  const used = new Set(Object.values(ports));
  for (let port = RDP_PORT_MIN; port <= RDP_PORT_MAX; port++) {
    if (!used.has(port)) {
      ports[name] = port;
      await saveRdpPorts(ports);
      return port;
    }
  }
  throw new Error(`No free RDP port available in range ${RDP_PORT_MIN}-${RDP_PORT_MAX}`);
}

async function ensureRdpCertificate(dir: string): Promise<{ cert: string; key: string }> {
  // Reuse the host xrdp certificate when the distro package generated one.
  if (await fileExists("/etc/xrdp/cert.pem") && await fileExists("/etc/xrdp/key.pem")) {
    return { cert: "/etc/xrdp/cert.pem", key: "/etc/xrdp/key.pem" };
  }
  const cert = path.join(dir, "cert.pem");
  const key = path.join(dir, "key.pem");
  if (!(await fileExists(cert)) || !(await fileExists(key))) {
    await execFileAsync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "3650",
      "-keyout", key, "-out", cert, "-subj", "/CN=virtua-rdp",
    ], { timeout: 30_000 });
    await fs.chmod(key, 0o600).catch(() => {});
  }
  return { cert, key };
}

function buildVmXrdpIni(args: {
  rdpPort: number;
  cert: string;
  key: string;
  lib: string;
  vncPort: number;
  vncPassword: string;
  displayName: string;
  logFile: string;
}): string {
  return [
    "[Globals]",
    "ini_version=1",
    "fork=true",
    `port=${args.rdpPort}`,
    "use_vsock=false",
    "tcp_nodelay=true",
    "tcp_keepalive=true",
    // Force TLS: the legacy RDP-standard encryption path is a known source of
    // "data encryption error" (0x407) disconnects with macOS/Windows App
    // clients on xrdp 0.10, and TLS is stronger anyway.
    "security_layer=tls",
    // Mandatory with security_layer=tls: xrdp enables NO TLS protocol when
    // ssl_protocols is missing from the ini (zero-initialized bitmask in
    // xrdp_rdp_read_config), which rejects every handshake with client error
    // 0x204.
    "ssl_protocols=TLSv1.2, TLSv1.3",
    "crypt_level=high",
    `certificate=${args.cert}`,
    `key_file=${args.key}`,
    // Prefer stability for the long-lived VNC proxy stream. macOS and some
    // Windows clients report 0x407 when compressed bitmap state desynchronizes.
    "bitmap_compression=false",
    // Bulk (MPPC) compression corrupts streams with some clients (another
    // known 0x407 trigger) and buys nothing for a loopback VNC gateway.
    "bulk_compression=false",
    "max_bpp=32",
    "allow_channels=true",
    // xrdp's VNC proxy cannot resize the QEMU server framebuffer. The client
    // scales the fixed framebuffer instead (smart sizing in the .rdp file).
    "enable_dynamic_resizing=false",
    // Auto-select the single VM session; the patched VirtuaOS xrdp skips the
    // login screen entirely when autorun is set (stock xrdp still needs the
    // client to send autologon credentials, any value works).
    "autorun=vm",
    "",
    "[Logging]",
    `LogFile=${args.logFile}`,
    "LogLevel=INFO",
    "EnableSyslog=false",
    "",
    "[vm]",
    `name=${args.displayName}`,
    `lib=${args.lib}`,
    // IPv4-mapped loopback: IPv6-enabled xrdp builds (Debian) silently rewrite
    // the literal string "127.0.0.1" to "::1", where QEMU does not listen, so
    // the VNC connect loops on ECONNREFUSED. "::ffff:127.0.0.1" escapes that
    // rewrite and the kernel routes it to 127.0.0.1 over IPv4.
    "ip=::ffff:127.0.0.1",
    `port=${args.vncPort}`,
    "username=na",
    // Feed the protected per-VM VNC secret directly to the gateway. Some RDP
    // clients do not forward their credential field unchanged to libvnc,
    // which makes a valid QEMU password fail during VNC security negotiation.
    `password=${args.vncPassword}`,
    // Keep server-side resize negotiation disabled for the VNC proxy.
    "",
  ].join("\n");
}

async function ensureRdpUnitTemplate(xrdpBin: string): Promise<void> {
  const unit = [
    "[Unit]",
    "Description=Virtua RDP console gateway for VM %i",
    "After=network.target",
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${xrdpBin} --nodaemon --config ${rdpBaseDir()}/%i/xrdp.ini`,
    "Restart=on-failure",
    "RestartSec=2",
    // Isolated /run/xrdp so per-VM instances never collide with the system
    // xrdp pid file or with each other.
    "TemporaryFileSystem=/run/xrdp",
    "",
    "[Install]",
    "WantedBy=multi-user.target",
    "",
  ].join("\n");
  const existing = await fs.readFile(RDP_UNIT_TEMPLATE_PATH, "utf8").catch(() => "");
  if (existing !== unit) {
    await fs.writeFile(RDP_UNIT_TEMPLATE_PATH, unit, "utf8");
    await execFileAsync("systemctl", ["daemon-reload"], { timeout: 15_000 });
  }
}

async function rdpUnitIsActive(name: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync("systemctl", ["is-active", rdpUnitName(name)], { timeout: 5000 });
    return stdout.trim() === "active";
  } catch {
    return false;
  }
}

/**
 * Current guest console geometry, read from a QEMU screendump header (PNG on
 * recent libvirt, PPM on older ones). The .rdp file must request exactly this
 * size: QEMU cannot resize its VNC framebuffer on request, and xrdp 0.10's
 * fallback "resize client to server" path crashes (SIGSEGV) when dynamic
 * resizing is disabled.
 */
async function getVmConsoleGeometry(name: string): Promise<{ width: number; height: number } | null> {
  const tmp = path.join(rdpBaseDir(), `.console-geom-${process.pid}-${Date.now()}`);
  try {
    await fs.mkdir(rdpBaseDir(), { recursive: true, mode: 0o700 });
    await execFileAsync("virsh", ["screenshot", name, tmp], { timeout: 15_000 });
    const buf = await fs.readFile(tmp);
    if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47) {
      const width = buf.readUInt32BE(16);
      const height = buf.readUInt32BE(20);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    const ppm = buf.subarray(0, 64).toString("latin1").match(/^P6\s+(\d+)\s+(\d+)/);
    if (ppm) return { width: parseInt(ppm[1], 10), height: parseInt(ppm[2], 10) };
    return null;
  } catch {
    return null;
  } finally {
    await fs.unlink(tmp).catch(() => {});
  }
}

async function getRdpConsoleInfo(name: string) {
  validateVmName(name);
  const info = await getVmInfo(name) as {
    state: string;
    vncHost?: string;
    vncPort?: number;
  };
  const xrdpBin = await findXrdpBinary();
  const xrdpLibVnc = await findXrdpVncLibrary();
  const ports = await loadRdpPorts();
  const rdpPort = ports[name];
  const vmIni = await fs.readFile(path.join(rdpVmDir(name), "xrdp.ini"), "utf8").catch(() => "");
  const profilePresent = vmIni.length > 0 && !!rdpPort;
  const unitActive = profilePresent ? await rdpUnitIsActive(name) : false;
  const geometry = info.state === "running" ? await getVmConsoleGeometry(name) : null;
  const iniVncPort = parseInt(vmIni.match(/^\s*port\s*=\s*(\d+)\s*$/im)?.[1] ?? "", 10);
  // The [Globals] port= comes first in the generated file; the VNC target port
  // is the second port= occurrence (inside [vm]).
  const iniPorts = [...vmIni.matchAll(/^\s*port\s*=\s*(\d+)\s*$/gim)].map((m) => parseInt(m[1], 10));
  const profileVncPort = iniPorts.length > 1 ? iniPorts[1] : iniVncPort;
  const profileStale = profilePresent && !!info.vncPort && Number.isInteger(profileVncPort) && profileVncPort !== info.vncPort;
  const warnings: string[] = [];
  if (info.state !== "running") warnings.push("La VM doit être en marche pour exposer sa console RDP.");
  if (!info.vncPort) warnings.push("La console VNC QEMU de cette VM n'est pas active.");
  if (!xrdpBin) warnings.push("xrdp n'est pas installé sur le host.");
  if (!xrdpLibVnc) warnings.push("Le module xrdp VNC est introuvable.");
  if (!profilePresent) warnings.push("La passerelle RDP de cette VM n'est pas encore préparée.");
  if (profilePresent && !unitActive) warnings.push("La passerelle RDP de cette VM n'est pas active. Relancer « Prepare RDP profile ».");
  if (profileStale) warnings.push(`La passerelle RDP pointe sur l'ancien port VNC ${profileVncPort} (actuel : ${info.vncPort}). Relancer « Prepare RDP profile ».`);
  return {
    ok: true,
    vmName: name,
    state: info.state,
    vncHost: info.vncHost ?? "127.0.0.1",
    vncPort: info.vncPort,
    xrdpInstalled: !!xrdpBin,
    xrdpActive: unitActive,
    xrdpPort: rdpPort ?? 0,
    xrdpLibVnc,
    profileName: xrdpProfileDisplayName(name),
    profileSection: "vm",
    profilePresent,
    consoleWidth: geometry?.width,
    consoleHeight: geometry?.height,
    ready: info.state === "running" && !!info.vncPort && !!xrdpBin && !!xrdpLibVnc && profilePresent && unitActive && !profileStale,
    warnings,
  };
}

/** Remove the legacy managed section block Virtua <= 0.7.6 wrote into the system xrdp.ini. */
async function cleanupLegacySharedXrdpProfiles(): Promise<void> {
  try {
    const ini = await fs.readFile(XRDP_INI, "utf8");
    const escBegin = XRDP_PROFILE_BEGIN.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const escEnd = XRDP_PROFILE_END.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const managedRe = new RegExp(`\\n?${escBegin}\\n[\\s\\S]*?\\n${escEnd}\\n?`, "m");
    if (!managedRe.test(ini)) return;
    await fs.copyFile(XRDP_INI, `${XRDP_INI}.auxinux.bak`).catch(() => {});
    await fs.writeFile(XRDP_INI, ini.replace(managedRe, "\n"), "utf8");
    if (await xrdpIsActive()) {
      await execFileAsync("systemctl", ["restart", "xrdp"], { timeout: 15_000 }).catch(() => {});
    }
  } catch { /* system xrdp.ini absent or unreadable — nothing to clean */ }
}

async function prepareRdpConsole(name: string) {
  validateVmName(name);
  const info = await getVmInfo(name) as { state: string; vncPort?: number };
  if (info.state !== "running" || !info.vncPort) {
    throw new Error("RDP console requires a running VM with an active QEMU VNC console");
  }
  const xrdpBin = await findXrdpBinary();
  if (!xrdpBin) {
    throw new Error("xrdp is not installed. Install package 'xrdp' on the host, then retry.");
  }
  const xrdpLibVnc = await findXrdpVncLibrary();
  if (!xrdpLibVnc) {
    throw new Error("xrdp VNC backend library is missing. Install an xrdp build/package with VNC forwarding support.");
  }
  // Always enforce a VNC password on the VM console: the RDP gateway forwards
  // the client-supplied password ("ask"), so possession of the .rdp file or
  // network reachability of the port is never enough on its own.
  const vncPassword = await ensureVncPassword(name);

  const dir = rdpVmDir(name);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const rdpPort = await allocateRdpPort(name);
  const { cert, key } = await ensureRdpCertificate(dir);
  const iniPath = path.join(dir, "xrdp.ini");
  const nextIni = buildVmXrdpIni({
    rdpPort,
    cert,
    key,
    lib: xrdpLibVnc,
    vncPort: info.vncPort,
    vncPassword,
    displayName: xrdpProfileDisplayName(name),
    logFile: path.join(dir, "xrdp.log"),
  });
  const currentIni = await fs.readFile(iniPath, "utf8").catch(() => "");
  if (currentIni !== nextIni) {
    await fs.writeFile(iniPath, nextIni, { mode: 0o600 });
  }
  await ensureRdpUnitTemplate(xrdpBin);
  await execFileAsync("systemctl", ["enable", "--now", rdpUnitName(name)], { timeout: 15_000 });
  if (currentIni && currentIni !== nextIni) {
    await execFileAsync("systemctl", ["restart", rdpUnitName(name)], { timeout: 15_000 });
  }
  await cleanupLegacySharedXrdpProfiles();
  const result = await getRdpConsoleInfo(name);
  // Only the prepare response carries the console password (the info endpoint
  // never does); the API exposes it solely to users with console permission.
  return { ...result, consolePassword: vncPassword };
}

/** Re-sync the per-VM RDP gateway after a VM (re)start: the QEMU VNC port may have changed. */
async function refreshRdpGatewayIfPrepared(name: string): Promise<void> {
  try {
    const iniPath = path.join(rdpVmDir(name), "xrdp.ini");
    await fs.access(iniPath);
  } catch {
    return; // RDP never prepared for this VM
  }
  try {
    await prepareRdpConsole(name);
  } catch { /* best effort — the console panel will surface a stale-profile warning */ }
}

/** Tear down the per-VM RDP gateway (VM deletion/rename). */
async function removeRdpGateway(name: string): Promise<void> {
  assertGuestName(name, "VM name"); // part of the path removed below
  await execFileAsync("systemctl", ["disable", "--now", rdpUnitName(name)], { timeout: 15_000 }).catch(() => {});
  await fs.rm(rdpVmDir(name), { recursive: true, force: true }).catch(() => {});
  await withKeyedLock("rdp-ports", async () => {
    const ports = await loadRdpPorts();
    if (!ports[name]) return;
    delete ports[name];
    await saveRdpPorts(ports).catch(() => {});
  });
}

async function updateVmConfig(p: Record<string, unknown>) {
  // B19: the whole dumpxml -> modify -> define cycle runs under the per-VM lock.
  return withVmDefineLock(p.name as string, () => updateVmConfigLocked(p));
}

async function updateVmConfigLocked(p: Record<string, unknown>) {
  const name = p.name as string;
  const currentXml = await dumpDomainXmlForDefine(name, true);
  let xml = ensureSpiceAgentChannel(ensureGuestPmDisabled(ensureUsbTabletInput(ensurePerformanceDefaults(ensureSerialConsole(currentXml)))));

  if (typeof p.vcpus === "number") {
    xml = replaceXmlTag(xml, "vcpu", String(validatePositiveInt(p.vcpus, "vcpus", 1, 512)));
    xml = ensurePerformanceDefaults(xml);
  }

  if (typeof p.memoryMb === "number") {
    validatePositiveInt(p.memoryMb, "memoryMb", 1, 4 * 1024 * 1024);
    xml = replaceXmlTag(xml, "memory", String(p.memoryMb), ` unit="MiB"`);
    xml = replaceXmlTag(xml, "currentMemory", String(p.memoryMb), ` unit="MiB"`);
  }

  if (typeof p.bootDevice === "string") {
    xml = applyBootOrder(xml, validateBootDevice(p.bootDevice));
  }

  if (typeof p.tpmEnabled === "boolean") {
    xml = ensureTpm(xml, p.tpmEnabled);
  }

  if (typeof p.qemuAgentEnabled === "boolean") {
    xml = ensureGuestAgentChannel(xml, p.qemuAgentEnabled);
  }

  if (typeof p.videoModel === "string") {
    xml = ensureVideoModel(xml, p.videoModel as "vga" | "virtio" | "qxl");
  }

  if (typeof p.cpuModel === "string" || typeof p.periodSpeed === "boolean") {
    const meta = readVirtuaMetadata(xml);
    const cpuModel = typeof p.cpuModel === "string" ? p.cpuModel : (meta.cpuModel ?? "auto");
    // A new non-period CPU silently drops period speed rather than failing.
    const periodSpeed = typeof p.periodSpeed === "boolean" ? p.periodSpeed : !!meta.periodSpeed && isVintageCpu(cpuModel);
    const { arch } = domainArchMachine(xml);
    assertHardware({ arch, cpuModel, periodSpeed });
    xml = applyCpuChoice(xml, { cpuModel, periodSpeed, vcpus: parseXmlNumberTag(xml, "vcpu") || 1 });
  }

  // q35 first (so Secure Boot can be turned on in the same request), i440FX
  // last (so Secure Boot can be turned off first).
  const machineTarget = typeof p.machine === "string" ? p.machine : undefined;
  if (machineTarget !== undefined && machineTarget !== "q35" && machineTarget !== "pc") {
    throw new Error("Invalid machine: must be q35 or pc");
  }
  if (machineTarget === "q35") xml = applyMachineType(xml, "q35");

  let staleNvramPath: string | undefined;
  if (typeof p.uefi === "boolean" || typeof p.secureBoot === "boolean") {
    const currentlyUefi = /<loader\b/i.test(xml);
    const currentlySecure = /<loader[^>]*\bsecure=['"]yes['"]/i.test(xml);
    const wantSecure = typeof p.secureBoot === "boolean" ? p.secureBoot : currentlySecure;
    // secureBoot implies UEFI: SeaBIOS has no Secure Boot at all.
    const wantUefi = (typeof p.uefi === "boolean" ? p.uefi : currentlyUefi) || wantSecure;
    if (wantUefi !== currentlyUefi || wantSecure !== currentlySecure) {
      const arch = xml.match(/arch=['"]([^'"]+)['"]/)?.[1] ?? "x86_64";
      if (wantSecure) {
        requireQ35ForSecureBoot(xml.match(/machine=['"]([^'"]+)['"]/)?.[1] ?? "");
      }
      // The existing per-VM NVRAM was initialized from the previous firmware's
      // VARS template (wrong size and/or no Microsoft keys). Drop it so libvirt
      // re-creates it from the new template on next start.
      staleNvramPath = xml.match(/<nvram[^>]*>([^<]+)<\/nvram>/i)?.[1]?.trim();
      xml = xml.replace(/<loader[^>]*>[^<]*<\/loader>\s*/gi, "");
      xml = xml.replace(/<nvram[^>]*>[^<]*<\/nvram>\s*/gi, "");
      xml = xml.replace(/<nvram[^>]*\/>\s*/gi, "");
      if (wantUefi) {
        const firmware = await resolveUefiFirmware(arch, wantSecure);
        xml = xml.replace(/(<type[^>]*>hvm<\/type>)/, `$1\n${buildUefiLoaderLines(firmware, wantSecure)}`);
      }
    }
    xml = ensureSmmFeature(xml, wantSecure);
  }

  if (machineTarget === "pc") xml = applyMachineType(xml, "pc");

  // Floppy-first must stay bootable whatever else changed (UEFI toggled on, …).
  if (xml.match(/<boot dev=['"]([^'"]+)['"]/)?.[1] === "fd") {
    if (!findFloppyDisk(xml)) throw new Error("Cannot boot from floppy: the VM has no floppy drive (attach a floppy image first)");
    assertFloppyBootable(/<loader\b/i.test(xml));
  }

  const tmp = runnerTmpFile(`auxinux-update-vm-${name}-${Date.now()}.xml`);
  await fs.writeFile(tmp, xml, { mode: 0o600 });
  try {
    await virsh("define", tmp);
  } finally {
    await fs.unlink(tmp).catch(() => {});
  }

  if (staleNvramPath && staleNvramPath.startsWith("/var/lib/libvirt/qemu/nvram/")) {
    await fs.unlink(staleNvramPath).catch(() => {});
  }

  if (typeof p.autostart === "boolean") {
    if (p.autostart) await virsh("autostart", name);
    else await virsh("autostart", "--disable", name);
  }

  return { ok: true };
}

/** virDomainState numbers of `domstats`, in the words normalizeState() gives. */
const DOMSTATS_STATES: Record<string, string> = { 1: "running", 2: "running", 3: "paused", 4: "stopped", 5: "stopped", 7: "suspended" };

async function getVmStats(name: string) {
  try {
    const [out, xml] = await virshBatch([["domstats", "--raw", name], ["dumpxml", name]]);
    if (!out) throw new Error("domstats failed");
    const kv: Record<string, string> = {};
    for (const line of out.split("\n")) {
      const m = line.match(/^\s+(.+)=(.+)$/);
      if (m) kv[m[1].trim()] = m[2].trim();
    }
    const cpuTimeNs = parseInt(kv["cpu.time"] ?? "0");
    const vcpuCurrent = Math.max(1, parseInt(kv["vcpu.current"] ?? "1"));
    const balloonCur = parseInt(kv["balloon.current"] ?? "0");
    const balloonMax = parseInt(kv["balloon.maximum"] ?? "1");
    const balloonUsable = parseInt(kv["balloon.usable"] ?? "0");
    const netRx = parseInt(kv["net.0.rx.bytes"] ?? "0");
    const netTx = parseInt(kv["net.0.tx.bytes"] ?? "0");
    const blkRd = parseInt(kv["block.0.rd.bytes"] ?? "0");
    const blkWr = parseInt(kv["block.0.wr.bytes"] ?? "0");
    const nowMs = Date.now();
    const previous = vmCpuSamples.get(name);
    vmCpuSamples.set(name, { cpuTimeNs, sampledAtMs: nowMs });

    let cpuPercent = 0;
    if (previous && nowMs > previous.sampledAtMs && cpuTimeNs >= previous.cpuTimeNs) {
      const cpuDelta = cpuTimeNs - previous.cpuTimeNs;
      const wallDeltaNs = (nowMs - previous.sampledAtMs) * 1_000_000;
      cpuPercent = Math.max(0, Math.min(100, (cpuDelta / (wallDeltaNs * vcpuCurrent)) * 100));
    }

    const memoryUsedKiB = Math.max(0, balloonCur - Math.min(balloonCur, balloonUsable || 0));
    const memPercent = balloonCur > 0
      ? Math.max(0, Math.min(100, Math.round((memoryUsedKiB / balloonCur) * 100)))
      : 0;

    const state = DOMSTATS_STATES[kv["state.state"] ?? ""] ?? "unknown";

    // Live extras for running VMs: uptime, guest-agent reachability, IPs.
    let uptimeSeconds: number | undefined;
    let guestAgentEnabled = false;
    let guestAgentConnected = false;
    let guestAgentRunning = false;
    let spiceAgentPresent = false;
    let spiceAgentConnected = false;
    let ipAddresses: string[] = [];
    if (state === "running") {
      guestAgentEnabled = xml ? hasGuestAgentChannel(xml) : false;
      // Live XML carries state="connected"/"disconnected" on virtio channel
      // targets: "connected" means the guest side has the channel OPEN — the
      // transport-level truth for "is the agent actually talking to us".
      const gaChannel = xml.match(/<channel\b[\s\S]*?org\.qemu\.guest_agent\.0[\s\S]*?<\/channel>/i)?.[0] ?? "";
      guestAgentConnected = /state=['"]connected['"]/i.test(gaChannel);
      const spiceChannel = xml.match(/<channel\b[^>]*type=['"]spicevmc['"][\s\S]*?<\/channel>/i)?.[0] ?? "";
      spiceAgentPresent = !!spiceChannel;
      spiceAgentConnected = /state=['"]connected['"]/i.test(spiceChannel);
      const agentReachable = guestAgentEnabled && !/state=['"]disconnected['"]/i.test(gaChannel);
      const [pid, guest] = await Promise.all([getVmPid(name), probeRunningGuest(name, agentReachable)]);
      guestAgentRunning = guest.agentOk;
      uptimeSeconds = pid ? await processUptimeSeconds(pid) : undefined;
      ipAddresses = guest.ipAddresses;
    }
    const guestAgentStatus: "running" | "stopped" | "not-installed" | "unknown" = !guestAgentEnabled
      ? "not-installed"
      : guestAgentRunning ? "running" : "stopped";

    return {
      state,
      cpuTimeNs,
      cpuPercent: Math.round(cpuPercent * 10) / 10,
      memoryUsedKiB,
      balloonCurrentKiB: balloonCur, balloonMaxKiB: balloonMax,
      memPercent,
      uptimeSeconds,
      guestAgentEnabled,
      guestAgentConnected,
      guestAgentRunning,
      guestAgentStatus,
      spiceAgentPresent,
      spiceAgentConnected,
      ipAddresses,
      netRxBytes: netRx, netTxBytes: netTx,
      blockRdBytes: blkRd, blockWrBytes: blkWr,
    };
  } catch {
    return {
      state: "unknown",
      cpuTimeNs: 0,
      cpuPercent: 0,
      memoryUsedKiB: 0,
      balloonCurrentKiB: 0,
      balloonMaxKiB: 0,
      memPercent: 0,
      uptimeSeconds: undefined,
      guestAgentEnabled: false,
      guestAgentRunning: false,
      guestAgentStatus: "unknown" as const,
      ipAddresses: [],
      netRxBytes: 0,
      netTxBytes: 0,
      blockRdBytes: 0,
      blockWrBytes: 0,
    };
  }
}

async function getVmLogs(name: string, tail: number) {
  const lines = Math.min(Math.max(1, Math.floor(Number(tail)) || 100), 10_000);
  try {
    return await readFileTail(`/var/log/libvirt/qemu/${name}.log`, lines);
  } catch {
    return "";
  }
}

/** Last lines of a log without loading all of it (a chatty VM log can reach gigabytes). */
async function readFileTail(file: string, lines: number, maxBytes = 2 * 1024 * 1024): Promise<string> {
  const handle = await fs.open(file, "r");
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, maxBytes);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    const all = buffer.toString("utf8").split("\n");
    if (size > length) all.shift(); // cut line
    return all.slice(-lines).join("\n");
  } finally {
    await handle.close();
  }
}

/** Attach a device; hot when the VM runs, else (or when QEMU has no free slot) at its next start. */
async function attachDeviceXml(name: string, xml: string, label: string): Promise<{ pendingRestart?: true; message?: string }> {
  const tmp = runnerTmpFile(`auxinux-${label}.xml`);
  await fs.writeFile(tmp, xml, { mode: 0o600 });
  try {
    const state = await getDomainState(name);
    if (state === "running" || state === "paused") {
      try {
        await virsh("attach-device", name, tmp, "--live", "--config");
        return {};
      } catch (error) {
        // q35 without a spare PCIe port, SATA/IDE…: hot-plug impossible, the definition can still take it.
        await virsh("attach-device", name, tmp, "--config").catch(() => { throw error; });
        return { pendingRestart: true, message: "This device cannot be hot-plugged on this VM: it appears after the next full stop/start" };
      }
    }
    await virsh("attach-device", name, tmp, "--config");
    return {};
  } finally {
    await fs.unlink(tmp).catch(() => {});
  }
}

async function attachDisk(p: Record<string, unknown>) {
  const name = p.name as string;
  const existingPathRaw = (p.existingPath as string | undefined)?.trim();
  const existingPath = existingPathRaw ? validatePath(existingPathRaw, "existingPath") : undefined;
  const bus = ((p.bus as string | undefined) ?? "virtio") as DiskBus;
  if (!Object.hasOwn(DISK_BUS_PREFIX, bus)) throw new Error("Invalid disk bus: must be virtio, sata, scsi or ide");
  const storagePool = validatePath((p.storagePool as string | undefined) ?? IMAGES_DIR, "storagePool");
  const definitions = await virshBatch([["dumpxml", name], ["dumpxml", name, "--inactive"]]);
  if (!definitions[0]) await virsh("dumpxml", name);
  // libvirt requires a target device name: without one every attach was refused.
  const device = nextDiskTarget(definitions.flatMap((xml) => parseDiskXmlBlocks(xml).map((disk) => disk.device)), bus);

  let diskPath: string;
  let format = "qcow2";
  let created = false;
  if (existingPath) {
    // H2: refuse images with a backing / external data file.
    format = await assertSafeDiskImage(existingPath, "direct");
    await assertDiskNotInUse(existingPath);
    diskPath = existingPath;
  } else if (p.sizeGb) {
    const sizeGb = validatePositiveInt(p.sizeGb, "sizeGb", 1, 65536);
    await ensureLibvirtStorageDir(storagePool);
    diskPath = path.join(storagePool, `${name}-disk-${Date.now()}.qcow2`);
    await reserveNewDiskPath(diskPath);
    created = true;
    await execFileAsync("qemu-img", ["create", "-f", "qcow2", diskPath, `${sizeGb}G`]).catch(async (err) => {
      await fs.unlink(diskPath).catch(() => {});
      throw err;
    });
  } else {
    throw new Error("Must provide sizeGb or existingPath");
  }
  try {
    await ensureLibvirtDiskAccess(diskPath);
    const xml = `<disk type="file" device="disk">\n  <driver name="qemu" type="${format}" cache="none" discard="unmap"/>\n  <source file="${xmlEscape(diskPath)}"/>\n  <target dev="${device}" bus="${bus}"/>\n</disk>`;
    return { ok: true, path: diskPath, device, ...(await attachDeviceXml(name, xml, "disk")) };
  } catch (error) {
    if (created) await fs.unlink(diskPath).catch(() => {});
    throw error;
  }
}

function validateDiskDevice(value: unknown): string {
  if (typeof value !== "string" || !/^[a-z][a-z0-9]{1,15}$/.test(value)) throw new Error("Invalid disk device (e.g. vda, sdb)");
  return value;
}

async function detachDisk(name: string, deviceRaw: string) {
  const device = validateDiskDevice(deviceRaw);
  const disk = parseDiskXmlBlocks(await virsh("dumpxml", name, "--inactive")).find((entry) => entry.device === device);
  if (!disk) throw new Error(`Disk ${device} not found`);
  await virsh("detach-disk", name, device, "--config");
  const state = await getDomainState(name);
  // A mounted disk is not pulled out of a running guest: gone at the next start.
  return { ok: true, ...(state === "running" || state === "paused" ? { pendingRestart: true, message: "The disk is removed after the next full stop/start" } : {}) };
}

async function resizeDisk(name: string, deviceRaw: string, sizeGbRaw: number) {
  const device = validateDiskDevice(deviceRaw);
  const sizeGb = validatePositiveInt(sizeGbRaw, "sizeGb", 1, 65536);
  const state = await getDomainState(name);
  const active = state === "running" || state === "paused";
  const disk = parseDiskBlocks(await virsh("dumpxml", name)).find((entry) => entry.device === device && entry.deviceType === "disk" && !entry.readonly);
  if (!disk) throw new Error(`Disk ${device} not found`);
  const target = { source: disk.source, format: disk.format };
  const currentBytes = target.source
    ? Number((await diskImageInfo(target))["virtual-size"] ?? 0)
    : Number((await virsh("domblkinfo", name, device)).match(/^Capacity:\s+(\d+)/m)?.[1] ?? 0);
  const wantedBytes = sizeGb * 1024 ** 3;
  if (!currentBytes) throw new Error(`Unable to read the current size of disk ${device}`);
  // Shrinking cuts the end of the disk off, file systems included.
  if (wantedBytes < currentBytes) {
    throw new Error(`Disk ${device} is ${(currentBytes / 1024 ** 3).toFixed(1)} GiB: shrinking it to ${sizeGb} GiB would destroy data. Choose a larger size.`);
  }
  if (wantedBytes === currentBytes) return { ok: true };
  if (active) await virsh("blockresize", name, device, `${sizeGb}G`);
  else if (target.source) await execFileAsync("qemu-img", ["resize", "-f", target.format, target.source, String(wantedBytes)]);
  else throw new Error("Start the VM to resize this disk");
  return { ok: true };
}

/** Refuse a PC-only NIC (NE2000, PCnet) on a non-x86 VM. */
async function assertNicModelFitsVm(name: string, model: string) {
  const { arch } = domainArchMachine(await dumpDomainXmlForDefine(name, true));
  assertHardware({ arch, networkModel: model });
}

async function attachNetwork(p: Record<string, unknown>) {
  const name = validateVmName(p.name as string);
  const bridge = validateBridge(p.bridge as string);
  const model = validateNetworkModel(p.model);
  const macRaw = (p.mac as string | undefined)?.trim();
  const mac = macRaw ? validateMac(macRaw) : undefined;
  await assertNicModelFitsVm(name, model);
  await ensureVmBridgeReady(bridge);
  const macAttr = mac ? `<mac address="${mac}"/>` : "";
  const xml = `<interface type="bridge"><source bridge="${bridge}"/>${macAttr}<model type="${model}"/></interface>`;
  return { ok: true, ...(await attachDeviceXml(name, xml, "nic")) };
}

async function detachNetwork(name: string, mac: string) {
  if (typeof mac !== "string") throw new Error("Invalid MAC address");
  const xml = await virsh("dumpxml", name);
  const nic = parseInterfaceBlocks(xml).find((entry) => entry.mac === mac.toLowerCase());
  if (!nic) throw new Error(`NIC with MAC ${mac} not found`);
  const tmp = runnerTmpFile(`auxinux-detach-nic-${Date.now()}.xml`);
  await fs.writeFile(tmp, nic.block, { mode: 0o600 });
  try {
    const state = await getDomainState(name);
    const args = ["detach-device", name, tmp, "--config"];
    if (state === "running" || state === "paused") args.push("--live");
    await virsh(...args);
  } finally {
    await fs.unlink(tmp).catch(() => {});
  }
  return { ok: true };
}

async function updateNetwork(p: Record<string, unknown>) {
  const name = p.name as string;
  const mac = p.mac as string;
  if (typeof mac !== "string") throw new Error("Invalid MAC address");
  const newBridge = p.bridge ? validateBridge(p.bridge as string) : undefined;
  const newModel = p.model !== undefined ? validateNetworkModel(p.model) : undefined;
  const newMac = p.newMac ? validateMac(p.newMac as string) : undefined;
  if (newModel) await assertNicModelFitsVm(name, newModel);
  const xml = await virsh("dumpxml", name);
  const nic = parseInterfaceBlocks(xml).find((entry) => entry.mac === mac.toLowerCase());
  if (!nic) throw new Error(`NIC with MAC ${mac} not found`);
  let nicXml = nic.block;
  if (newBridge) {
    await ensureVmBridgeReady(newBridge);
    if (/<source\b[^>]*bridge=['"][^'"]+['"]/i.test(nicXml)) {
      nicXml = nicXml.replace(/(<source\b[^>]*bridge=['"])[^'"]+(['"][^>]*\/?>)/i, `$1${newBridge}$2`);
    } else if (/<source\b[^>]*network=['"][^'"]+['"]/i.test(nicXml)) {
      nicXml = nicXml.replace(/<source\b[^>]*network=['"][^'"]+['"][^>]*\/?>/i, `<source bridge="${newBridge}"/>`);
    } else {
      nicXml = nicXml.replace(/<interface\b([^>]*)>/i, `<interface$1><source bridge="${newBridge}"/>`);
    }
  }
  if (newModel) {
    // vhost-net is a virtio-only backend: libvirt refuses it on other models.
    if (newModel !== "virtio") nicXml = nicXml.replace(/\s*<driver\b[^>]*\/>/i, "");
    if (/<model\b[^>]*type=['"][^'"]+['"]/i.test(nicXml)) {
      nicXml = nicXml.replace(/(<model\b[^>]*type=['"])[^'"]+(['"][^>]*\/?>)/i, `$1${newModel}$2`);
    } else {
      nicXml = nicXml.replace(/<\/interface>/i, `  <model type="${newModel}"/>\n</interface>`);
    }
  }
  if (newMac) {
    if (/<mac\b[^>]*address=['"][^'"]+['"]/i.test(nicXml)) {
      nicXml = nicXml.replace(/(<mac\b[^>]*address=['"])[^'"]+(['"][^>]*\/?>)/i, `$1${newMac}$2`);
    } else {
      nicXml = nicXml.replace(/(<source\b[^>]*\/?>)/i, `$1\n      <mac address="${newMac}"/>`);
    }
  }
  const tmp = runnerTmpFile(`auxinux-update-nic-${Date.now()}.xml`);
  await fs.writeFile(tmp, nicXml, { mode: 0o600 });
  try {
    const state = await getDomainState(name);
    const args = ["update-device", name, tmp, "--config"];
    if (state === "running" || state === "paused") args.push("--live");
    await virsh(...args);
  } finally {
    await fs.unlink(tmp).catch(() => {});
  }
  return { ok: true };
}

async function attachUsbDevice(p: Record<string, unknown>) {
  const name = validateVmName(p.name as string);
  const vendorId = normalizeUsbId(p.vendorId, "vendorId");
  const productId = normalizeUsbId(p.productId, "productId");
  const bus = normalizeUsbAddress(p.bus, "bus");
  const device = normalizeUsbAddress(p.device, "device");
  const addressXml = bus && device ? `    <address bus="${parseInt(bus, 10)}" device="${parseInt(device, 10)}"/>\n` : "";
  const xml = `<hostdev mode="subsystem" type="usb" managed="yes">\n  <source>\n    <vendor id="0x${vendorId}"/>\n    <product id="0x${productId}"/>\n${addressXml}  </source>\n</hostdev>\n`;
  const tmp = runnerTmpFile(`auxinux-usb-${Date.now()}.xml`);
  await fs.writeFile(tmp, xml, { mode: 0o600 });
  try {
    const state = await getDomainState(name);
    const args = ["attach-device", name, tmp, "--config"];
    if (state === "running" || state === "paused") args.push("--live");
    await virsh(...args);
  } finally {
    await fs.unlink(tmp).catch(() => {});
  }
  return { ok: true };
}

async function detachUsbDevice(p: Record<string, unknown>) {
  const name = validateVmName(p.name as string);
  const vendorId = normalizeUsbId(p.vendorId, "vendorId");
  const productId = normalizeUsbId(p.productId, "productId");
  const bus = normalizeUsbAddress(p.bus, "bus");
  const device = normalizeUsbAddress(p.device, "device");
  const xml = await virsh("dumpxml", name);
  const usb = parseUsbHostdevBlocks(xml).find((entry) =>
    entry.vendorId === vendorId &&
    entry.productId === productId &&
    (!bus || entry.bus === bus) &&
    (!device || entry.device === device)
  );
  if (!usb) throw new Error(`USB device ${vendorId}:${productId} not attached to VM ${name}`);
  const tmp = runnerTmpFile(`auxinux-detach-usb-${Date.now()}.xml`);
  await fs.writeFile(tmp, usb.block, { mode: 0o600 });
  try {
    const state = await getDomainState(name);
    const args = ["detach-device", name, tmp, "--config"];
    if (state === "running" || state === "paused") args.push("--live");
    await virsh(...args);
  } finally {
    await fs.unlink(tmp).catch(() => {});
  }
  return { ok: true };
}

async function attachIso(name: string, isoPath: string) {
  const safeIsoPath = validatePath(isoPath, "isoPath");
  await ensureLibvirtIsoAccess(safeIsoPath);
  const domainXml = await virsh("dumpxml", name);
  const existingCdrom = parseDiskXmlBlocks(domainXml).find((disk) => disk.readonly && disk.deviceType === "cdrom");
  const state = await getDomainState(name);
  const liveArgs = state === "running" || state === "paused" ? ["--live", "--config"] : ["--config"];
  if (existingCdrom?.device && existingCdrom.block) {
    const cdromXml = withSourceFile(existingCdrom.block, safeIsoPath);
    const tmp = runnerTmpFile(`auxinux-iso-update-${Date.now()}.xml`);
    await fs.writeFile(tmp, cdromXml, { mode: 0o600 });
    try {
      try {
        await virsh("update-device", name, tmp, ...liveArgs);
      } catch {
        await virsh("change-media", name, existingCdrom.device, "--insert", safeIsoPath, "--force", ...liveArgs);
      }
    } finally {
      await fs.unlink(tmp).catch(() => {});
    }
    await defineBootOrder(name, "cdrom");
    return { ok: true };
  }

  const usedDevices = parseDiskXmlBlocks(domainXml).map((disk) => disk.device);
  const cdDev = nextDiskTarget(usedDevices, "sata");
  const xml = `<disk type="file" device="cdrom"><driver name="qemu" type="raw"/><source file="${xmlEscape(safeIsoPath)}"/><target dev="${cdDev}" bus="sata"/><readonly/></disk>`;
  const tmp = runnerTmpFile(`auxinux-iso-${Date.now()}.xml`);
  await fs.writeFile(tmp, xml, { mode: 0o600 });
  try {
    const args = ["attach-device", name, tmp, "--config"];
    if (state === "running" || state === "paused") args.push("--live");
    await virsh(...args);
  } finally {
    await fs.unlink(tmp).catch(() => {});
  }
  await defineBootOrder(name, "cdrom");
  return { ok: true };
}

async function ejectIso(name: string) {
  const domainXml = await virsh("dumpxml", name);
  const existingCdrom = parseDiskXmlBlocks(domainXml).find((disk) => disk.readonly && disk.deviceType === "cdrom");
  if (!existingCdrom?.device || !existingCdrom.block) return { ok: true };
  const state = await getDomainState(name);
  const args = state === "running" || state === "paused" ? ["--live", "--config"] : ["--config"];
  const cdromXml = existingCdrom.block.replace(/\s*<source\b[^>]*file=['"][^'"]+['"][^>]*\/?>\n?/i, "\n");
  const tmp = runnerTmpFile(`auxinux-iso-eject-${Date.now()}.xml`);
  await fs.writeFile(tmp, cdromXml, { mode: 0o600 });
  try {
    try {
      await virsh("update-device", name, tmp, ...args);
    } catch {
      await virsh("change-media", name, existingCdrom.device, "--eject", "--force", ...args);
    }
  } finally {
    await fs.unlink(tmp).catch(() => {});
  }
  return { ok: true };
}

// ── Floppy drive A: ────────────────────────────────────────────────────────
// A running guest can swap the medium of an existing drive (change-media), but
// a floppy controller cannot be hot-plugged: when the running VM has no fda,
// the drive is added to the persistent definition and appears at next start.

const FLOPPY_EXTENSIONS_RE = /\.(img|ima|vfd|flp)$/i;
const FLOPPY_MAX_BYTES = 2880 * 1024;

async function validateFloppyImagePath(raw: string): Promise<string> {
  const floppyPath = validatePath(raw, "floppyPath");
  await assertUsableMediaFile(floppyPath, "floppy image");
  if (!FLOPPY_EXTENSIONS_RE.test(floppyPath)) {
    throw new Error("Invalid floppy image: expected a .img, .ima, .vfd or .flp file");
  }
  await assertOutsideLxcRootfs(floppyPath, "floppy image access");
  const stat = await fs.stat(floppyPath).catch(() => null);
  if (!stat?.isFile()) throw new Error(`Floppy image not found: ${floppyPath}`);
  if (stat.size === 0) throw new Error("Floppy image is empty");
  if (stat.size > FLOPPY_MAX_BYTES) {
    throw new Error(`Floppy image too large: ${stat.size} bytes (maximum ${FLOPPY_MAX_BYTES} bytes = 2.88 MB)`);
  }
  return floppyPath;
}

async function ensureLibvirtFloppyAccess(filePath: string, writable: boolean): Promise<void> {
  if (writable) return ensureLibvirtDiskAccess(filePath);
  return ensureLibvirtIsoAccess(filePath);
}

async function redefineWithFloppy(name: string, change: { path: string | null; readonly?: boolean; remove?: boolean }) {
  await withVmDefineLock(name, async () => {
    const xml = await dumpDomainXmlForDefine(name, true);
    let updated = applyFloppyToDomainXml(xml, change);
    // Removing the drive while it is the first boot device would leave an
    // unbootable order: fall back to the disk.
    if (change.remove && updated.match(/<boot dev=['"]([^'"]+)['"]/)?.[1] === "fd") {
      updated = applyBootOrder(updated, "hd");
    }
    const tmp = runnerTmpFile(`auxinux-floppy-${name}-${Date.now()}.xml`);
    await fs.writeFile(tmp, updated, { mode: 0o600 });
    try {
      await virsh("define", tmp);
    } finally {
      await fs.unlink(tmp).catch(() => {});
    }
  });
}

async function attachFloppy(name: string, floppyPathRaw: string, readonly: boolean) {
  validateVmName(name);
  const floppyPath = await validateFloppyImagePath(floppyPathRaw ?? "");
  const inactiveXml = await dumpDomainXmlForDefine(name, true);
  const { arch, machine } = domainArchMachine(inactiveXml);
  assertFloppySupported(arch, machine);
  await ensureLibvirtFloppyAccess(floppyPath, !readonly);

  const state = await getDomainState(name);
  const live = state === "running" || state === "paused";
  if (!live) {
    await redefineWithFloppy(name, { path: floppyPath, readonly });
    return { ok: true, live: false };
  }

  const liveFloppy = findFloppyDisk(await virsh("dumpxml", name));
  if (!liveFloppy) {
    await redefineWithFloppy(name, { path: floppyPath, readonly });
    return {
      ok: true,
      live: false,
      pendingRestart: true,
      message: "The VM has no floppy drive yet: drive A: was added and will appear after the next full stop/start",
    };
  }

  // Swap the medium in the existing drive (live + persistent).
  await virsh("change-media", name, liveFloppy.device, floppyPath, liveFloppy.source ? "--update" : "--insert", "--live", "--config", "--force");
  if (liveFloppy.readonly !== readonly) {
    // The write-protect tab cannot change on a live drive; persist it for next start.
    await redefineWithFloppy(name, { path: floppyPath, readonly });
    return { ok: true, live: true, pendingRestart: true, message: "Medium changed; the write-protect setting applies after the next full stop/start" };
  }
  return { ok: true, live: true };
}

async function ejectFloppy(name: string, remove: boolean) {
  validateVmName(name);
  const state = await getDomainState(name);
  const live = state === "running" || state === "paused";
  if (live) {
    const liveFloppy = findFloppyDisk(await virsh("dumpxml", name));
    if (liveFloppy?.source) {
      await virsh("change-media", name, liveFloppy.device, "--eject", "--live", "--config", "--force");
    }
  }
  const inactiveFloppy = findFloppyDisk(await dumpDomainXmlForDefine(name, true));
  if (inactiveFloppy && (remove || inactiveFloppy.source)) {
    await redefineWithFloppy(name, { path: null, remove });
  }
  return { ok: true, ...(live && remove ? { pendingRestart: true, message: "Drive A: is removed after the next full stop/start" } : {}) };
}

async function createSnapshot(name: string, snapNameRaw: string, description: string) {
  const snapName = validateSnapshotName(snapNameRaw);
  const initialState = await getDomainState(name);
  if (initialState === "unknown") throw new Error(`Unable to read the state of VM '${name}'`);
  const safeDescription = sanitizeSnapshotDescription(description);
  if (initialState === "running" || initialState === "paused") {
    const xml = await virsh("dumpxml", name);
    const writableDisks = parseDiskBlocks(xml).filter((disk) => disk.deviceType === "disk" && !disk.readonly && disk.source && disk.device);
    if (writableDisks.length === 0) {
      throw new Error("No writable disk found for live snapshot");
    }

    const timestamp = Date.now();
    // "--opt=value" form: a description starting with "-" stays a value.
    const args = [
      "snapshot-create-as",
      `--domain=${name}`,
      `--name=${snapName}`,
      "--disk-only",
      "--atomic",
    ];

    if (safeDescription) {
      args.push(`--description=${safeDescription}`);
    }

    for (const disk of writableDisks) {
      const overlayPath = path.join(
        path.dirname(disk.source),
        `${path.basename(disk.source)}.auxinux-snapshot-${snapName}-${timestamp}.qcow2`
      );
      await fs.unlink(overlayPath).catch(() => {});
      args.push("--diskspec", `${disk.device},snapshot=external,file=${overlayPath}`);
    }

    try {
      await virsh(...args);
      await resumeIfUnexpectedlyPaused(name, initialState);
    } catch (error) {
      await resumeIfUnexpectedlyPaused(name, initialState);
      throw error;
    }
    return { ok: true };
  }

  const xml = buildSnapshotXml(snapName, safeDescription);
  const tmp = runnerTmpFile(`auxinux-snap-${Date.now()}.xml`);
  await fs.writeFile(tmp, xml, { mode: 0o600 });
  try {
    await virsh("snapshot-create", name, "--xmlfile", tmp);
    await resumeIfUnexpectedlyPaused(name, initialState);
  } catch (error) {
    await resumeIfUnexpectedlyPaused(name, initialState);
    throw error;
  } finally {
    await fs.unlink(tmp).catch(() => {});
  }
  return { ok: true };
}

async function listSnapshots(name: string) {
  const out = await virsh("snapshot-list", name, "--name");
  const snapshotNames = out.split("\n").map((line) => line.trim()).filter(Boolean);
  if (snapshotNames.length === 0) return [];
  const [current, ...details] = await virshBatch([
    ["snapshot-current", "--name", name],
    ...snapshotNames.flatMap((snapshotName) => [["snapshot-info", name, snapshotName], ["snapshot-dumpxml", name, snapshotName]]),
  ]);
  return snapshotNames.map((snapshotName, i) => ({
    name: snapshotName,
    description: extractSnapshotDescription(details[2 * i + 1]),
    createdAt: parseField(details[2 * i], "Creation Time") ?? "",
    state: parseField(details[2 * i], "State") ?? "unknown",
    isCurrent: snapshotName === current.trim(),
  }));
}

async function rollbackSnapshot(name: string, snapNameRaw: string) {
  const snapName = validateSnapshotName(snapNameRaw, true);
  const initialState = await getDomainState(name);
  try {
    await virsh("snapshot-revert", name, snapName);
    await resumeIfUnexpectedlyPaused(name, initialState);
  } catch (error) {
    // libvirt < 9.9 cannot revert an external (live) snapshot: do it here.
    const snapshotXml = await virsh("snapshot-dumpxml", name, snapName).catch(() => "");
    const snapshotDisks = parseSnapshotDiskSources(snapshotXml).filter((disk) => disk.snapshot === "external" && disk.source);
    if (snapshotDisks.length === 0) {
      await resumeIfUnexpectedlyPaused(name, initialState);
      throw error;
    }

    // Verify everything before touching the VM. The file named by the snapshot
    // holds what was written AFTER it; the state to go back to is its backing
    // file (rolling back onto the overlay itself changed nothing).
    const plan: Array<{ device: string; base: string; baseFormat: string; overlay: string }> = [];
    for (const snapshotDisk of snapshotDisks) {
      const source = xmlUnescape(snapshotDisk.source);
      if (!(await pathExists(source))) throw new Error(`Snapshot source disk is missing: ${source}`);
      const info = await diskImageInfo({ source, format: "qcow2" });
      const base = backingFileOf(info, source);
      if (!base) throw new Error(`Snapshot '${snapName}' has no backing file for disk ${snapshotDisk.name}: it cannot be rolled back`);
      if (!(await pathExists(base))) throw new Error(`Snapshot backing chain is broken: ${source} requires ${base}`);
      plan.push({ device: snapshotDisk.name, base, baseFormat: info["backing-filename-format"] ?? "qcow2", overlay: `${base}.auxinux-rollback-${snapName}-${Date.now()}.qcow2` });
    }

    const wasActive = initialState === "running" || initialState === "paused";
    const createdOverlays: string[] = [];
    try {
      for (const { base, baseFormat, overlay } of plan) {
        await reserveNewDiskPath(overlay);
        createdOverlays.push(overlay);
        await execFileAsync("qemu-img", ["create", "-f", "qcow2", "-F", baseFormat, "-b", base, overlay]);
        await ensureLibvirtDiskAccess(overlay);
      }
      if (wasActive) await virsh("destroy", name).catch(() => {});
      await redefineDomain(name, (xml) => plan.reduce((next, { device, overlay }) => replaceDiskSource(next, device, overlay, "qcow2"), xml));
    } catch (fallbackError) {
      // The VM still uses its previous disks: give it back as it was.
      for (const overlay of createdOverlays) await fs.unlink(overlay).catch(() => {});
      if (wasActive && (await getDomainState(name)) === "stopped") await virsh("start", name).catch(() => {});
      throw fallbackError;
    }
    if (wasActive) await virsh("start", name);
    return { ok: true, fallback: "manual-external-rollback" };
  }
  return { ok: true };
}

async function deleteSnapshot(name: string, snapNameRaw: string) {
  const snapName = validateSnapshotName(snapNameRaw, true);
  const initialState = await getDomainState(name);
  const snapshotExists = async () => {
    try {
      await virsh("snapshot-info", name, snapName);
      return true;
    } catch {
      return false;
    }
  };

  try {
    await virsh("snapshot-delete", name, snapName);
    await resumeIfUnexpectedlyPaused(name, initialState);
  } catch (error) {
    const originalMessage = error instanceof Error ? error.message : String(error);
    try {
      const [snapshotXml, domainXml, currentName] = await Promise.all([
        virsh("snapshot-dumpxml", name, snapName).catch(() => ""),
        virsh("dumpxml", name).catch(() => ""),
        virsh("snapshot-current", "--name", name).then((value) => value.trim()).catch(() => ""),
      ]);

      const snapshotDisks = parseSnapshotDiskSources(snapshotXml).filter((disk) => disk.snapshot === "external" && disk.source);
      const domainDisks = parseDiskBlocks(domainXml);

      if (currentName === snapName || snapshotDisks.length > 0) {
        for (const snapshotDisk of snapshotDisks) {
          const currentDisk = domainDisks.find((disk) => disk.device === snapshotDisk.name);
          if (!currentDisk?.device) continue;
          if (currentDisk.source && currentDisk.source === snapshotDisk.source) {
            try {
              // --shallow: into the previous file only. Without it the whole chain
              // is flattened, and older snapshots lose the state they kept.
              await virsh("blockcommit", name, currentDisk.device, "--shallow", "--active", "--verbose", "--pivot");
              await fs.unlink(currentDisk.source).catch(() => {});
            } catch {}
          }
        }
      }

      try {
        await virsh("snapshot-delete", name, snapName, "--metadata");
      } catch (metadataError) {
        if (!(await snapshotExists())) {
          await resumeIfUnexpectedlyPaused(name, initialState);
          return { ok: true };
        }
        const metadataMessage = metadataError instanceof Error ? metadataError.message : String(metadataError);
        throw new Error(`${originalMessage}\n${metadataMessage}`);
      }
      await resumeIfUnexpectedlyPaused(name, initialState);
      return { ok: true };
    } catch (fallbackError) {
      await resumeIfUnexpectedlyPaused(name, initialState);
      throw fallbackError instanceof Error ? fallbackError : error;
    }
  }
  return { ok: true };
}

/**
 * Run `qemu-img` with `-p`, parsing its `(NN.NN/100%)` progress output and
 * streaming a REAL percentage via `emit`. Rejects on non-zero exit.
 */
async function qemuImgWithProgress(args: string[], emit?: ProgressEmitter): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn("qemu-img", args, { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    const onChunk = (chunk: Buffer) => {
      const text = chunk.toString();
      const matches = text.match(/\(\s*([\d.]+)\/100%\)/g);
      if (matches && emit) {
        const last = matches[matches.length - 1];
        const pct = parseFloat(last.replace(/[^\d.]/g, ""));
        if (Number.isFinite(pct)) emit({ percent: Math.round(pct), message: "Writing disk image" });
      }
    };
    child.stdout!.on("data", onChunk);
    child.stderr!.on("data", (c: Buffer) => { stderr += c.toString(); onChunk(c); });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`qemu-img exited with code ${code}${stderr ? `: ${stderr.trim()}` : ""}`));
    });
  });
}

type FrozenDisk = { disk: { device: string; source: string }; overlayPath: string };

/**
 * Live-backup freeze: atomically redirect writes of every listed disk to a
 * temporary external overlay, so the base images stop changing and can be read
 * consistently while the VM keeps running. Undo with thawVmDisks().
 */
async function freezeVmDisks(name: string, disks: Array<{ device: string; source: string }>, timestamp: string): Promise<FrozenDisk[]> {
  const overlays: FrozenDisk[] = [];
  const diskSpecs: string[] = [];
  for (const disk of disks) {
    const overlayPath = path.join(
      path.dirname(disk.source),
      `${path.basename(disk.source)}.auxinux-backup-${timestamp}.qcow2`,
    );
    await fs.unlink(overlayPath).catch(() => {});
    diskSpecs.push("--diskspec", `${disk.device},snapshot=external,file=${overlayPath}`);
    overlays.push({ disk, overlayPath });
  }
  await virsh(
    "snapshot-create-as",
    name,
    `auxinux-live-backup-${timestamp}`,
    "--disk-only",
    "--atomic",
    "--no-metadata",
    ...diskSpecs,
  );
  return overlays;
}

const BACKUP_OVERLAY_RE = /\.auxinux-backup-[0-9A-Za-z-]+\.qcow2$/;

/**
 * The file a backup overlay must be merged into. Normally the disk the VM had;
 * when that disk is itself an overlay left by an interrupted backup, the file
 * under it (the leftovers are merged on the way). Never further down: a user
 * snapshot's overlay keeps its own chain.
 */
async function backupMergeTarget(source: string): Promise<{ base: string; leftovers: string[] }> {
  let base = source;
  const leftovers: string[] = [];
  while (BACKUP_OVERLAY_RE.test(base)) {
    const parent = base.replace(BACKUP_OVERLAY_RE, "");
    if (!(await pathExists(parent))) break;
    leftovers.push(base);
    base = parent;
  }
  return { base, leftovers };
}

/** Merge a backup overlay of a VM that was powered off during its live backup. */
async function mergeOverlayOffline(name: string, device: string, overlayPath: string, base: string): Promise<boolean> {
  return withVmDefineLock(name, async () => {
    if ((await getDomainState(name)) !== "stopped") return false;
    const disk = parseDiskBlocks(await virsh("dumpxml", name, "--inactive")).find((entry) => entry.device === device);
    if (disk?.source !== overlayPath) return false;
    const chain = JSON.parse((await execFileAsync("qemu-img", ["info", "--backing-chain", "--output=json", "-f", "qcow2", overlayPath], { timeout: 60_000 })).stdout) as QemuImgInfoJson[];
    const baseInfo = chain.find((entry) => (entry as { filename?: string }).filename === base);
    if (!baseInfo?.format) return false;
    // -d: the overlay keeps its data until the definition points at the base again.
    await execFileAsync("qemu-img", ["commit", "-d", "-f", "qcow2", "-b", base, overlayPath]);
    const xml = replaceDiskSource(await dumpDomainXmlForDefine(name, true), device, base, String(baseInfo.format));
    const tmp = runnerTmpFile("auxinux-thaw.xml");
    await fs.writeFile(tmp, xml, { mode: 0o600 });
    try {
      await virsh("define", tmp);
    } finally {
      await fs.unlink(tmp).catch(() => {});
    }
    return true;
  });
}

async function thawVmDisks(name: string, overlays: FrozenDisk[]) {
  // Pivot ALL disks back from their overlays (live backup cleanup).
  // CRITICAL: only delete the overlay when the merge SUCCEEDED. If blockcommit
  // fails, the domain is still pointing at the overlay — deleting it would
  // leave the VM referencing a missing file and it could never start again
  // ("Cannot access storage file ... No such file or directory").
  const pivotFailures: string[] = [];
  for (const { disk, overlayPath } of overlays) {
    const { base, leftovers } = await backupMergeTarget(disk.source);
    try {
      // --base is essential: without it blockcommit flattens the whole chain
      // into the bottom file, which destroys the state kept by the user's
      // snapshots — every live backup did that.
      await virsh("blockcommit", name, disk.device, "--base", base, "--active", "--verbose", "--pivot");
    } catch (err) {
      const merged = await mergeOverlayOffline(name, disk.device, overlayPath, base).catch((offlineErr) => {
        console.error(`[backup] offline merge failed for disk ${disk.device}:`, (offlineErr as Error).message);
        return false;
      });
      if (!merged) {
        pivotFailures.push(`${disk.device}: ${(err as Error).message}`);
        console.error(`[backup] blockcommit --pivot failed for disk ${disk.device} — keeping overlay ${overlayPath} (it is still the live disk):`, (err as Error).message);
        continue;
      }
    }
    for (const file of [overlayPath, ...leftovers]) await fs.unlink(file).catch(() => {});
  }
  if (pivotFailures.length > 0) {
    // Surface the problem instead of silently leaving the VM on a temp overlay.
    throw new Error(
      `Backup file was created, but the live disk could not be pivoted back to its base for: ${pivotFailures.join("; ")}. ` +
      `The temporary overlay was kept so the VM stays bootable; the next live backup merges it back.`,
    );
  }
}

/** A file name given by the caller, never a path. */
function validateFilename(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 250 || value !== path.basename(value) || /^[.-]/.test(value) || /[\u0000-\u001f]/.test(value)) {
    throw new Error("Invalid file name");
  }
  return value;
}

async function backupVm(p: Record<string, unknown>, op: GuestOp, emit?: ProgressEmitter) {
  const name = p.name as string;
  const storagePool = validatePath(p.storagePool as string, "storagePool");
  const requestedName = p.filename ? validateFilename(p.filename) : undefined;
  const format = (p.format as string) ?? "qcow2";
  const compress = (p.compress as boolean | undefined) ?? true;
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  // For the multi-disk archive format we use the best available compressor
  // (zstd → pigz → gzip); the qcow2 single-file format compresses internally.
  // If the caller named the file, match the compressor to its extension.
  const isArchiveFormat = format !== "qcow2";
  const level = typeof p.compressionLevel === "number" ? (p.compressionLevel as number) : undefined;
  const archiveCompressor = isArchiveFormat
    ? (requestedName ? await resolveCompressorForFilename(requestedName, level) : await resolveCompressor(level))
    : null;
  const archiveExt = archiveCompressor?.ext ?? "tar.gz";
  // Reconcile a caller-supplied archive name to the actual compressor extension
  // (zstd may have fallen back to gzip), so contents and name always agree.
  const filename = requestedName
    ? (isArchiveFormat ? retargetArchiveExt(requestedName, archiveExt) : requestedName)
    : `${name}-${timestamp}.${format === "qcow2" ? "qcow2" : archiveExt}`;
  const backupsDir = path.join(storagePool, "backups");
  const destPath = path.join(backupsDir, filename);

  await fs.mkdir(backupsDir, { recursive: true });
  const state = await getDomainState(name);
  if (state === "unknown") throw new Error(`Unable to read the state of VM '${name}'`);
  const xml = await virsh("dumpxml", name);

  // Collect ALL writable disks (not just the primary)
  const writableDisks = parseDiskBlocks(xml).filter(
    (disk) => disk.deviceType === "disk" && !disk.readonly && disk.source,
  );
  if (writableDisks.length === 0) throw new Error("No writable disk found for VM");
  const primaryDisk = writableDisks[0];

  const liveBackup = state === "running" || state === "paused";

  const saved = format === "qcow2" ? [primaryDisk] : writableDisks;
  const warnings = writableDisks.length > saved.length
    ? [`The qcow2 format holds one disk: ${writableDisks.slice(1).map((d) => d.device).join(", ")} not included. Use the archive format to save them all.`]
    : [];
  // An archive member must be self-contained: a disk with a backing file
  // (snapshot overlay, disposable VM) is flattened first, or the archive could
  // never be restored.
  const chained = new Set<string>();
  let sourceBytes = 0;
  for (const disk of saved) {
    sourceBytes += await qcow2CopySize(disk);
    if (format !== "qcow2" && backingFileOf(await diskImageInfo(disk), disk.source)) chained.add(disk.source);
  }
  // A compressed copy has no known size: only refuse the hopeless case.
  await assertFreeSpace(backupsDir, format === "qcow2" && !compress ? sourceBytes : sourceBytes * 0.1, `the backup of VM '${name}'`);
  // Never write over an existing backup; a failed one is removed below.
  await reserveNewDiskPath(destPath);
  await fs.chmod(destPath, 0o644);

  let complete = false;
  let stagingDir: string | undefined;
  try {
    // For live backup: create external snapshots for ALL writable disks atomically
    const overlays = liveBackup ? await freezeVmDisks(name, writableDisks, timestamp) : [];
    // The images are frozen: the guest may be stopped and started meanwhile.
    op.allowStart = liveBackup;
    try {
      if (format === "qcow2") {
        // qcow2 is a single-file format: back up primary disk only. `-p` streams a
        // REAL progress percentage. Prefer zstd compression inside the qcow2;
        // fall back to plain `-c` (zlib) on older qemu-img that lacks zstd.
        const base = ["convert", "-p", "-f", primaryDisk.format, "-O", "qcow2"];
        const src = primaryDisk.source;
        if (compress) {
          try {
            await qemuImgWithProgress([...base, "-c", "-o", "compression_type=zstd", src, destPath], emit);
          } catch (error) {
            if (!/compression.type|zstd/i.test((error as Error).message)) throw error;
            await qemuImgWithProgress([...base, "-c", src, destPath], emit);
          }
        } else {
          await qemuImgWithProgress([...base, src, destPath], emit);
        }
      } else {
        // archive format: include ALL writable disk files + VM XML definition,
        // compressed with the best available compressor (zstd preferred), with a
        // real progress percentage via pv.
        const xmlPath = runnerTmpFile(`${name}-${timestamp}.xml`);
        await fs.writeFile(xmlPath, xml, { mode: 0o600 });
        try {
          const diskPaths: string[] = [];
          for (const [i, disk] of writableDisks.entries()) {
            if (!chained.has(disk.source)) {
              diskPaths.push(disk.source);
              continue;
            }
            stagingDir ??= await fs.mkdtemp(path.join(backupsDir, ".auxinux-vm-backup-"));
            await assertFreeSpace(backupsDir, await qcow2CopySize(disk), `a flat copy of disk ${disk.device}`);
            // Same base name: the restore finds each disk by the name in the XML.
            const flat = path.join(stagingDir, String(i), path.basename(disk.source));
            await fs.mkdir(path.dirname(flat));
            emit?.({ message: `Flattening disk ${disk.device}` });
            await qemuImgWithProgress(["convert", "-f", disk.format, "-O", "qcow2", disk.source, flat]);
            diskPaths.push(flat);
          }
          let totalBytes = 0;
          for (const dp of diskPaths) {
            totalBytes += await fs.stat(dp).then((s) => s.size).catch(() => 0);
          }
          await runTarPipeline({
            tarArgs: ["-cf", "-", "--", ...diskPaths, xmlPath],
            compressor: archiveCompressor!,
            destPath,
            totalBytes: totalBytes > 0 ? totalBytes : undefined,
            emit,
          });
        } finally {
          await fs.unlink(xmlPath).catch(() => {});
        }
      }
      complete = true;
    } finally {
      if (stagingDir) await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      // A failed merge after a good copy keeps the copy (and says so).
      if (overlays.length > 0) await thawVmDisks(name, overlays);
    }
  } finally {
    if (!complete) await fs.unlink(destPath).catch(() => {});
  }

  const stat = await fs.stat(destPath);
  return { ok: true, filename, sizeBytes: stat.size, destPath, ...(warnings.length > 0 ? { warnings } : {}) };
}

/**
 * Rename a libvirt domain (inactive only). Disks are untouched. Throws coded
 * errors the API maps to 409 (running / exists) or 400 (invalid).
 */
async function renameVm(name: string, newName: string) {
  if (!/^[a-zA-Z][a-zA-Z0-9_.-]{0,62}$/.test(newName)) {
    throw Object.assign(new Error("Invalid VM name"), { code: "INVALID_NAME" });
  }
  if (name === newName) return { ok: true, name };
  if (!(await domainExists(name))) throw Object.assign(new Error("VM not found"), { code: "NOT_FOUND" });
  if (await domainExists(newName)) throw Object.assign(new Error(`A VM named '${newName}' already exists`), { code: "EXISTS" });
  const state = await getDomainState(name);
  if (state === "running" || state === "paused") {
    throw Object.assign(new Error("VM must be stopped before rename"), { code: "RUNNING" });
  }
  try {
    await virsh("domrename", name, newName);
  } catch (err) {
    throw Object.assign(new Error(`libvirt rename failed: ${(err as Error).message}`), { code: "RENAME_FAILED" });
  }
  if (!(await domainExists(newName))) {
    throw Object.assign(new Error("Rename did not take effect"), { code: "RENAME_FAILED" });
  }
  await removeRdpGateway(name).catch(() => {});
  vmCpuSamples.delete(name);
  return { ok: true, name: newName };
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Given a path that may be a compounded auxinux overlay/backup file
 * (e.g. `disk.qcow2.auxinux-snapshot-X-<ts>.qcow2.auxinux-backup-<ts>.qcow2`),
 * return the immediate parent in the chain by stripping the LAST overlay
 * segment, or null if there is no auxinux overlay suffix left.
 */
function auxinuxChainParent(p: string): string | null {
  const idx = p.lastIndexOf(".auxinux-");
  if (idx === -1) return null;
  const tail = p.slice(idx);
  if (!/^\.auxinux-(?:snapshot|backup)-.*\.qcow2$/.test(tail)) return null;
  return p.slice(0, idx);
}

/**
 * Detects QEMU/KVM domains whose disk <source> points at a file that no longer
 * exists — typically a temporary auxinux snapshot/backup overlay that was
 * deleted after a failed pivot — and repoints the domain to the most recent
 * STILL-EXISTING and valid file in its chain so the VM can boot again.
 *
 * Safe by design: only acts on a shut-off domain, never deletes anything,
 * keeps a timestamped backup of the previous XML, and validates each candidate
 * with `qemu-img check` (which also verifies the backing chain) before using it.
 */
async function repairVmDisk(p: Record<string, unknown>) {
  const name = p.name as string;
  if (!name) throw new Error("name is required");

  const state = await getDomainState(name);
  if (state === "running" || state === "paused") {
    throw new Error("La VM est en cours d'exécution — arrête-la d'abord avant de réparer le disque.");
  }

  // With the console passwords: this XML is defined again below.
  const xml = await dumpDomainXmlForDefine(name, true);
  const disks = parseDiskBlocks(xml).filter(
    (d) => d.deviceType === "disk" && !d.readonly && d.source,
  );
  if (disks.length === 0) throw new Error("Aucun disque inscriptible trouvé pour cette VM");

  const repairs: Array<{ device: string; from: string; to: string }> = [];
  let newXml = xml;

  for (const disk of disks) {
    const source = disk.source!;
    if (await fileExists(source)) continue; // disk is fine

    // Walk up the auxinux overlay chain to the most recent existing+valid file.
    let candidate: string | null = auxinuxChainParent(source);
    let resolved: string | null = null;
    const tried: string[] = [];
    while (candidate) {
      tried.push(candidate);
      if (await fileExists(candidate)) {
        try {
          await execFileAsync("qemu-img", ["check", "-f", disk.format, candidate]); // validates backing chain too
          resolved = candidate;
          break;
        } catch {
          // file exists but its own chain is broken — keep walking up
        }
      }
      candidate = auxinuxChainParent(candidate);
    }

    if (!resolved) {
      throw new Error(
        `Impossible de réparer le disque ${disk.device} de ${name} : aucun fichier valide trouvé dans la chaîne. ` +
        `Fichier manquant : ${source}. Candidats testés : ${tried.join(", ") || "(aucun)"}.`,
      );
    }

    // Replace the missing source path with the resolved one in the XML.
    newXml = replaceDiskSource(newXml, disk.device, resolved);
    repairs.push({ device: disk.device, from: source, to: resolved });
  }

  if (repairs.length === 0) {
    return { ok: true, repaired: false, message: "Aucune réparation nécessaire — tous les disques pointent sur des fichiers existants." };
  }

  // Backup the current definition, then redefine the domain.
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const backupXmlPath = runnerTmpFile(`${name}-broken-${ts}.xml`);
  await fs.writeFile(backupXmlPath, xml, { mode: 0o600 });

  const tmpXml = runnerTmpFile(`${name}-repaired-${ts}.xml`);
  await fs.writeFile(tmpXml, newXml, { mode: 0o600 });
  try {
    await virsh("define", tmpXml);
  } finally {
    await fs.unlink(tmpXml).catch(() => {});
  }

  return {
    ok: true,
    repaired: true,
    repairs,
    backupXmlPath,
    message: `Disque(s) réparé(s) : ${repairs.map((r) => `${r.device} → ${path.basename(r.to)}`).join(", ")}. Ancienne définition sauvegardée dans ${backupXmlPath}.`,
  };
}

async function restoreVmBackup(p: Record<string, unknown>) {
  // Every value below goes into a libvirt domain XML or a file path: validate
  // it here whatever the caller (web API, VDM, CLI).
  const sourcePath = validatePath(String(p.sourcePath ?? ""), "sourcePath");
  const storagePool = validatePath(String(p.storagePool ?? ""), "storagePool");
  const name = String(p.name ?? "");
  if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,62}$/.test(name)) throw new Error("Invalid VM name");
  const bridge = validateBridge(String((p.bridge as string | undefined) ?? "virbr0").trim());
  const mac = (p.mac as string | undefined)?.trim() || undefined;
  if (mac && !/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(mac)) throw new Error("Invalid MAC address");
  const vcpus = (p.vcpus as number | undefined) ?? 2;
  const memoryMb = (p.memoryMb as number | undefined) ?? 2048;
  if (!Number.isInteger(vcpus) || vcpus < 1 || vcpus > 256) throw new Error("Invalid vcpus");
  if (!Number.isInteger(memoryMb) || memoryMb < 64 || memoryMb > 4194304) throw new Error("Invalid memoryMb");
  const arch = validateArch(String((p.arch as string | undefined) ?? "x86_64"));
  const machine = validateMachine(String((p.machine as string | undefined) ?? "q35"));
  const bootDevice = ((p.bootDevice as string | undefined) ?? "hd") as "hd" | "cdrom" | "network";
  if (!["hd", "cdrom", "network", "fd"].includes(bootDevice)) throw new Error("Invalid boot device");
  if (p.videoModel !== undefined && !["vga", "virtio", "qxl"].includes(String(p.videoModel))) throw new Error("Invalid video model");
  const qemuAgentEnabled = (p.qemuAgentEnabled as boolean | undefined) ?? true;
  const videoModel = ((p.videoModel as string | undefined) ?? "virtio") as "vga" | "virtio" | "qxl";
  const autostart = (p.autostart as boolean | undefined) ?? false;
  const uefi = (p.uefi as boolean | undefined) ?? false;
  await ensureVmBridgeReady(bridge);

  if (await domainExists(name)) throw new Error(`VM ${name} already exists`);

  await ensureLibvirtStorageDir(storagePool);
  // The archive is unpacked in the pool, then converted: at least its own size.
  await assertFreeSpace(storagePool, (await fs.stat(sourcePath)).size, `the restore of VM '${name}'`);
  const diskPath = path.join(storagePool, `${name}.qcow2`);
  // B2: never convert over an existing file (another VM's disk, a disk kept
  // when its VM was deleted...). Reserved atomically, removed on failure.
  await reserveNewDiskPath(diskPath);
  let restored = false;
  const extraDisks: string[] = [];
  const warnings: string[] = [];
  // Extract inside the destination pool (same filesystem as the final disk),
  // NOT /tmp: /tmp is commonly a small tmpfs and full VM disk images don't fit
  // there, aborting the restore with "No space left on device".
  const tempDir = await fs.mkdtemp(path.join(storagePool, ".auxinux-vm-restore-")).catch(async (err) => {
    await fs.unlink(diskPath).catch(() => {});
    throw err;
  });

  try {
    let xmlToDefine = "";
    const lowerSrc = sourcePath.toLowerCase();
    const isArchive = lowerSrc.endsWith(".tar.gz") || lowerSrc.endsWith(".tar.zst") || lowerSrc.endsWith(".tgz") || lowerSrc.endsWith(".tzst");
    if (isArchive) {
      // Decompress by extension so legacy .tar.gz and new .tar.zst both restore.
      await execFileAsync("tar", ["--use-compress-program", decompressorFor(sourcePath), "-xf", sourcePath, "-C", tempDir]);
      const xmlFiles = await findFilesRecursive(tempDir, (fullPath) => fullPath.endsWith(".xml"));
      const diskCandidates = await findFilesRecursive(tempDir, (fullPath) => /\.(qcow2|img|raw|vmdk)$/i.test(fullPath));
      if (diskCandidates.length === 0) {
        throw new Error("No disk image found in VM backup archive");
      }

      let extractedDisk = diskCandidates[0];
      if (xmlFiles[0]) {
        // Canonical form first: the edits below only know libvirt's own layout.
        const originalXml = canonicalizeXml(await fs.readFile(xmlFiles[0], "utf8"));
        const originalDisks = parseDiskBlocks(originalXml).filter((disk) => disk.deviceType === "disk" && !disk.readonly && disk.source);
        const originalPrimary = originalDisks[0];
        const unused = new Set(diskCandidates);
        /** The archive member of a disk: its original path, else the same file name. */
        const memberOf = (source: string) => {
          const exact = path.join(tempDir, source);
          const found = unused.has(exact) ? exact : [...unused].find((candidate) => path.basename(candidate) === path.basename(source));
          if (found) unused.delete(found);
          return found;
        };
        if (originalPrimary) extractedDisk = memberOf(originalPrimary.source) ?? extractedDisk;
        unused.delete(extractedDisk);
        await importExtractedImage(extractedDisk, tempDir, diskPath);

        // The other disks of the VM: dropping them silently lost their data.
        const extraSources: Array<{ device: string; to: string }> = [];
        for (const disk of originalDisks.slice(1)) {
          const member = memberOf(disk.source);
          if (!member) {
            warnings.push(`Disk ${disk.device} is not in this backup: the VM is restored without it.`);
            continue;
          }
          const target = path.join(storagePool, `${name}-${validateDiskDevice(disk.device)}.qcow2`);
          await reserveNewDiskPath(target);
          extraDisks.push(target);
          await importExtractedImage(member, tempDir, target);
          extraSources.push({ device: disk.device, to: target });
        }
        xmlToDefine = stripDomainIdentity(originalXml)
          .replace(/<name>[\s\S]*?<\/name>/i, `<name>${name}</name>`);
        if (originalPrimary) xmlToDefine = replaceDiskSource(xmlToDefine, originalPrimary.device, diskPath, "qcow2");
        for (const { device, to } of extraSources) xmlToDefine = replaceDiskSource(xmlToDefine, device, to, "qcow2");
        xmlToDefine = updateInterfaceBridge(xmlToDefine, bridge, mac);
        xmlToDefine = ensurePerformanceDefaults(ensureGuestAgentChannel(ensureVideoModel(ensureSerialConsole(xmlToDefine), videoModel), qemuAgentEnabled));
        xmlToDefine = applyBootOrder(xmlToDefine, bootDevice);
        // Optional resource overrides — only when the restore explicitly modifies
        // CPU/RAM; otherwise keep the VM's original vcpu/memory from the backup.
        if (typeof p.vcpus === "number") {
          xmlToDefine = replaceXmlTag(xmlToDefine, "vcpu", String(p.vcpus));
          xmlToDefine = ensurePerformanceDefaults(xmlToDefine);
        }
        if (typeof p.memoryMb === "number") {
          xmlToDefine = replaceXmlTag(xmlToDefine, "memory", String(p.memoryMb), ` unit="MiB"`);
          xmlToDefine = replaceXmlTag(xmlToDefine, "currentMemory", String(p.memoryMb), ` unit="MiB"`);
        }
      } else {
        await importExtractedImage(extractedDisk, tempDir, diskPath);
      }
    } else {
      const format = await assertSafeDiskImage(sourcePath, "convert");
      await execFileAsync("qemu-img", ["convert", "-f", format, "-O", "qcow2", sourcePath, diskPath]);
      await ensureLibvirtDiskAccess(diskPath);
    }

    if (!xmlToDefine) {
      xmlToDefine = buildImportedVmXml({
        name,
        arch,
        machine,
        uefi,
        loader: uefi ? await resolveUefiLoader(arch) : undefined,
        vcpus,
        memoryMb,
        diskPath,
        bridge,
        mac,
        bootDevice,
        qemuAgentEnabled,
        videoModel,
      });
    } else {
      // H2: the archive's XML is untrusted — strip host paths, passthrough,
      // scripts, custom emulator/firmware, qemu:commandline...
      xmlToDefine = ensureSerialConsole(sanitizeRestoredDomainXml(xmlToDefine, diskPath, extraDisks));
    }

    const xmlPath = path.join(tempDir, `${name}.xml`);
    await fs.writeFile(xmlPath, xmlToDefine, { mode: 0o600 });
    await virsh("define", xmlPath);
    restored = true;
    if (autostart) {
      await virsh("autostart", name);
    }
    return { ok: true, name, diskPath, ...(warnings.length > 0 ? { warnings } : {}) };
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    if (!restored) for (const file of [diskPath, ...extraDisks]) await fs.unlink(file).catch(() => {});
  }
}

/** H2: convert one archive member (no backing file, data file or symlink out of the archive) into `target`. */
async function importExtractedImage(member: string, extractDir: string, target: string): Promise<void> {
  const format = await assertSafeExtractedImage(member, extractDir);
  await execFileAsync("qemu-img", ["convert", "-f", format, "-O", "qcow2", member, target]);
  await ensureLibvirtDiskAccess(target);
}

// ── Proxmox Backup Server restore ─────────────────────────────────────────────

const LIBVIRT_NVRAM_DIR = process.env.LIBVIRT_NVRAM_DIR ?? "/var/lib/libvirt/qemu/nvram";

function validateBridgeMap(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [from, to] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof to === "string" && to.trim()) out[from] = validateBridge(to.trim());
  }
  return out;
}

/**
 * Firmware for a VM coming from Proxmox. Proxmox "4m" EFI disks are OVMF 4M
 * variable stores, so we pair them with the 4M code build — that lets the
 * restored efidisk become the VM's NVRAM and keeps its boot entries.
 */
async function resolvePveUefiFirmware(arch: string, secureBoot: boolean): Promise<UefiFirmware> {
  if (secureBoot) return resolveUefiFirmware(arch, true);
  if (arch === "x86_64") {
    const code = "/usr/share/OVMF/OVMF_CODE_4M.fd";
    const vars = "/usr/share/OVMF/OVMF_VARS_4M.fd";
    if (await fs.access(code).then(() => true, () => false) && await fs.access(vars).then(() => true, () => false)) {
      return { loader: code, nvramTemplate: vars };
    }
  }
  return resolveUefiFirmware(arch, false);
}

async function restoreVmFromPbs(p: Record<string, unknown>, emit?: ProgressEmitter) {
  const conn = validatePbsConnection(p.connection);
  const snapshot = String(p.snapshot ?? "");
  if (parseSnapshotRef(snapshot).type !== "vm") throw new Error("This PBS snapshot is not a VM backup");
  const name = validateVmName(String(p.name ?? ""));
  const storagePool = validatePath(String(p.storagePool ?? ""), "storagePool");
  const defaultBridge = validateBridge((p.bridge as string | undefined) ?? "virbr0");
  const bridgeMap = validateBridgeMap(p.bridgeMap);
  const autostart = p.autostart === true;
  const keepUuid = p.keepUuid !== false;
  const arch = "x86_64";

  if (await domainExists(name)) throw new Error(`VM ${name} already exists`);

  emit?.({ percent: 2, message: "Reading Proxmox configuration" });
  const spec = parsePveVmConfig(await readPbsBlob(conn, snapshot, "qemu-server.conf.blob"));
  if (typeof p.vcpus === "number") spec.vcpus = validatePositiveInt(p.vcpus, "vcpus", 1, 512);
  if (typeof p.memoryMb === "number") spec.memoryMb = validatePositiveInt(p.memoryMb, "memoryMb", 64, 1024 * 1024);
  const disks = spec.disks.filter((d) => d.inBackup);
  if (disks.length === 0) throw new Error("This backup holds no restorable disk");
  const warnings = [...spec.warnings];

  for (const bridge of new Set([defaultBridge, ...spec.nics.map((n) => (n.bridge && bridgeMap[n.bridge]) || defaultBridge)])) {
    await ensureVmBridgeReady(bridge);
  }
  await ensureLibvirtStorageDir(storagePool);

  // The boot disk gets the usual <name>.qcow2; the others are suffixed by their Proxmox slot.
  const primaryKey = spec.bootOrder.find((k) => disks.some((d) => d.key === k)) ?? disks[0].key;
  const diskPaths: Record<string, string> = {};
  for (const d of disks) {
    diskPaths[d.key] = path.join(storagePool, d.key === primaryKey ? `${name}.qcow2` : `${name}-${d.key}.qcow2`);
    if (await fs.access(diskPaths[d.key]).then(() => true, () => false)) {
      throw new Error(`Disk file ${diskPaths[d.key]} already exists — pick another name`);
    }
  }

  const created: string[] = [];
  // The largest disk is staged as a raw image beside its converted copy; both
  // are sparse, so only refuse when even the largest one cannot fit.
  await assertFreeSpace(storagePool, Math.max(...disks.map((d) => d.sizeBytes ?? 0)) * 0.1, `the restore of VM '${name}'`);
  // Raw images are staged inside the destination pool, never /tmp (tmpfs).
  const tempDir = await fs.mkdtemp(path.join(storagePool, ".auxinux-pbs-restore-"));
  const totalBytes = disks.reduce((sum, d) => sum + (d.sizeBytes ?? 0), 0);
  let doneBytes = 0;
  try {
    for (const d of disks) {
      const rawPath = path.join(tempDir, `${d.key}.raw`);
      emit?.({ message: `Downloading disk ${d.key} from PBS` });
      await restorePbsArchive(conn, snapshot, `${d.archive}.fidx`, rawPath, {
        onTick: async () => {
          if (!totalBytes) return;
          const st = await fs.stat(rawPath).catch(() => null);
          // Allocated blocks, not the apparent size: the image may be pre-sized/sparse.
          const current = doneBytes + (st ? Math.min(st.size, st.blocks * 512) : 0);
          emit?.({ percent: 5 + (85 * current) / totalBytes, bytesCurrent: current, bytesTotal: totalBytes });
        },
      });
      emit?.({ message: `Converting disk ${d.key} to qcow2` });
      await reserveNewDiskPath(diskPaths[d.key]);
      created.push(diskPaths[d.key]);
      await execFileAsync("qemu-img", ["convert", "-f", "raw", "-O", "qcow2", rawPath, diskPaths[d.key]]);
      await fs.rm(rawPath, { force: true });
      await ensureLibvirtDiskAccess(diskPaths[d.key]);
      doneBytes += d.sizeBytes ?? 0;
      if (totalBytes) emit?.({ percent: 5 + (85 * doneBytes) / totalBytes, bytesCurrent: doneBytes, bytesTotal: totalBytes });
    }

    let firmware: { loader: string; nvramTemplate?: string; nvramPath?: string } | undefined;
    if (spec.uefi) {
      const fw = await resolvePveUefiFirmware(arch, spec.secureBoot);
      let nvramPath: string | undefined;
      if (spec.hasEfiDisk && spec.efiType === "4m" && fw.nvramTemplate) {
        try {
          emit?.({ percent: 92, message: "Restoring UEFI variables" });
          const efiRaw = path.join(tempDir, "efidisk0.raw");
          await restorePbsArchive(conn, snapshot, "drive-efidisk0.img.fidx", efiRaw);
          // Proxmox storage rounds the efidisk up (LVM extents); pflash needs the exact size.
          const templateSize = (await fs.stat(fw.nvramTemplate)).size;
          if ((await fs.stat(efiRaw)).size < templateSize) throw new Error("EFI disk smaller than the OVMF variable store");
          await fs.truncate(efiRaw, templateSize);
          await fs.mkdir(LIBVIRT_NVRAM_DIR, { recursive: true });
          nvramPath = path.join(LIBVIRT_NVRAM_DIR, `${name}_VARS.fd`);
          // Left by a renamed VM that still uses it: not ours to overwrite.
          if (await pathExists(nvramPath)) nvramPath = path.join(LIBVIRT_NVRAM_DIR, `${name}-${randomBytes(4).toString("hex")}_VARS.fd`);
          await fs.copyFile(efiRaw, nvramPath);
          created.push(nvramPath);
        } catch (error) {
          nvramPath = undefined;
          warnings.push(`UEFI boot entries could not be restored (${(error as Error).message}); the firmware starts from a fresh variable store.`);
        }
      } else if (spec.hasEfiDisk) {
        warnings.push("The Proxmox EFI disk uses the old 2M format; the firmware starts from a fresh variable store.");
      }
      firmware = { loader: fw.loader, nvramTemplate: fw.nvramTemplate, nvramPath };
    }

    // Keep the SMBIOS UUID (Windows activation, licences) unless it is already taken here.
    let uuid: string | undefined;
    if (keepUuid && spec.smbiosUuid) {
      const taken = await virsh("domname", spec.smbiosUuid).then(() => true, () => false);
      if (taken) warnings.push("The original VM UUID is already used on this host; a new one was generated.");
      else uuid = spec.smbiosUuid;
    }

    emit?.({ percent: 96, message: "Defining the VM" });
    let xml = buildPveVmXml(spec, {
      name,
      arch,
      diskPaths,
      bridgeMap,
      defaultBridge,
      firmware,
      uuid,
      cpuXml: buildCpuBlock(spec.vcpus),
      displayXml: [
        `    <graphics type="vnc" autoport="yes" listen="127.0.0.1"><listen type="address" address="127.0.0.1"/></graphics>`,
        buildSpiceGraphicsBlock(),
        buildSpiceAudioBlocks(),
        buildVideoBlock(spec.video),
      ].join("\n"),
    });
    xml = ensurePerformanceDefaults(ensureSerialConsole(xml));
    const xmlPath = path.join(tempDir, `${name}.xml`);
    await fs.writeFile(xmlPath, xml, { mode: 0o600 });
    await virsh("define", xmlPath);
    if (autostart) await virsh("autostart", name);
    return { ok: true, name, diskPaths, warnings, onboot: spec.onboot };
  } catch (error) {
    for (const file of created) await fs.rm(file, { force: true }).catch(() => {});
    throw error;
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

interface ExposedDisk {
  path: string;
  cleanup: () => Promise<void>;
}

/**
 * Present a VM disk image as a plain raw file, which is what
 * proxmox-backup-client reads for a `.img` archive. qcow2 images are exported
 * read-only through qemu-storage-daemon's FUSE export (no copy, follows the
 * backing chain); if FUSE is unavailable we fall back to a temporary raw copy
 * next to the image.
 */
async function exposeDiskAsRaw(disk: { source: string; format: string }, workDir: string, key: string, emit?: ProgressEmitter): Promise<ExposedDisk> {
  // The declared format, never a probe (see diskImageInfo).
  const { source, format } = disk;
  if (format === "raw") return { path: source, cleanup: async () => {} };

  const target = path.join(workDir, `${key}.raw`);
  await fs.writeFile(target, "", { mode: 0o600 });
  const pidFile = path.join(workDir, `${key}.pid`);
  const blockdev = JSON.stringify({
    driver: format,
    "node-name": "src",
    "read-only": true,
    "force-share": true,
    file: { driver: "file", filename: source, "read-only": true, "force-share": true },
  });
  try {
    await execFileAsync("qemu-storage-daemon", [
      "--blockdev", blockdev,
      "--export", `type=fuse,id=exp,node-name=src,mountpoint=${target.replace(/,/g, ",,")},writable=off`,
      "--daemonize",
      "--pidfile", pidFile,
    ], { timeout: 60_000 });
    return {
      path: target,
      cleanup: async () => {
        const pid = Number((await fs.readFile(pidFile, "utf8").catch(() => "")).trim());
        if (pid > 0) {
          try { process.kill(pid, "SIGTERM"); } catch { /* already gone */ }
          for (let i = 0; i < 50; i += 1) {
            try { process.kill(pid, 0); } catch { break; }
            await new Promise((r) => setTimeout(r, 200));
          }
        }
        await execFileAsync("fusermount3", ["-u", target]).catch(() => {});
        await fs.rm(target, { force: true }).catch(() => {});
      },
    };
  } catch (error) {
    console.warn(`[pbs-backup] FUSE export unavailable for ${source} (${(error as Error).message}); using a temporary raw copy`);
    emit?.({ message: `Preparing a temporary raw copy of ${key}` });
    await execFileAsync("qemu-img", ["convert", "-U", "-f", format, "-O", "raw", source, target]);
    return { path: target, cleanup: () => fs.rm(target, { force: true }) };
  }
}

/**
 * Back a VM up to PBS in Proxmox VE's layout (vm/<name>). A running VM is
 * frozen the same way as a local live backup (temporary overlays, pivoted back
 * afterwards), so the uploaded images are consistent.
 */
async function backupVmToPbs(p: Record<string, unknown>, op: GuestOp, emit?: ProgressEmitter) {
  const conn = validatePbsConnection(p.connection);
  const name = validateVmName(String(p.name ?? ""));
  const keep = (p.keep ?? {}) as PruneKeep;

  const xml = await virsh("dumpxml", name);
  const info = parseLibvirtForPve(xml);
  if (info.disks.length === 0) throw new Error("No writable disk found for VM");
  const vmDisks = new Map(parseDiskBlocks(xml).filter((d) => d.deviceType === "disk" && !d.readonly && d.source).map((d) => [d.source, d]));
  const declaredFormat = (source: string) => vmDisks.get(source)?.format ?? "qcow2";
  for (const disk of info.disks) {
    disk.sizeBytes = Number((await diskImageInfo({ source: disk.source, format: declaredFormat(disk.source) }))["virtual-size"] ?? 0);
  }
  const nvramSize = info.nvramPath ? await fs.stat(info.nvramPath).then((st) => st.size, () => undefined) : undefined;
  const autostart = /Autostart:\s+enable/i.test(await virsh("dominfo", name).catch(() => ""));
  const plan = buildPveQemuConf(info, { autostart, nvramSize });
  const warnings: string[] = [];
  if (info.uefi && !plan.efidisk) warnings.push("UEFI variables were not included (no 4M OVMF variable store): the VM will boot with fresh UEFI settings after a restore.");
  if (info.tpm) warnings.push("TPM contents are not backed up (Proxmox format): a restored VM gets a fresh TPM.");

  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const state = await getDomainState(name);
  if (state === "unknown") throw new Error(`Unable to read the state of VM '${name}'`);
  const live = state === "running" || state === "paused";
  // Work files stay on the VM's pool (temporary raw fallback can be large).
  const workDir = await fs.mkdtemp(path.join(path.dirname(info.disks[0].source), ".auxinux-pbs-backup-"));
  const exposed: ExposedDisk[] = [];
  let overlays: FrozenDisk[] = [];
  let snapshot: string | undefined;
  try {
    if (live) {
      emit?.({ percent: 3, message: "Freezing disks (live backup)" });
      overlays = await freezeVmDisks(name, info.disks.map((d) => ({ device: vmDisks.get(d.source)?.device ?? "", source: d.source })).filter((d) => d.device), timestamp);
      op.allowStart = true;
    }
    const confPath = path.join(workDir, "qemu-server.conf");
    await fs.writeFile(confPath, plan.conf, { mode: 0o600 });
    const specs = [`qemu-server.conf:${confPath}`];
    for (const d of plan.disks) {
      const e = await exposeDiskAsRaw({ source: info.disks[d.index].source, format: declaredFormat(info.disks[d.index].source) }, workDir, d.key, emit);
      exposed.push(e);
      specs.push(`${d.archive}:${e.path}`);
    }
    if (plan.efidisk && info.nvramPath) {
      const efiCopy = path.join(workDir, "efidisk0.raw");
      await fs.copyFile(info.nvramPath, efiCopy);
      specs.push(`drive-efidisk0.img:${efiCopy}`);
    }
    emit?.({ percent: 10, message: "Uploading to Proxmox Backup Server" });
    snapshot = await backupToPbs(conn, specs, { type: "vm", id: name });
  } finally {
    // Release the image readers BEFORE pivoting: blockcommit writes into the bases.
    for (const e of exposed) await e.cleanup().catch(() => {});
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
    if (overlays.length) await thawVmDisks(name, overlays);
  }

  try {
    await prunePbsGroup(conn, `vm/${name}`, keep);
  } catch (error) {
    warnings.push(`Backup done, but pruning old backups failed: ${(error as Error).message}`);
  }
  return { ok: true, snapshot, warnings };
}

// ── Template-based VM creation ────────────────────────────────────────────────

/**
 * Lists a .tar.gz and rejects anything dangerous BEFORE extraction: absolute
 * paths, `..` traversal, and any non regular-file / non-directory member
 * (symlinks, hardlinks, devices, fifos). `tar -tzvf` prints a permissions
 * column whose first character encodes the entry type ('-' file, 'd' dir,
 * 'l' symlink, 'h' hardlink, etc.).
 */
async function assertSafeArchive(archivePath: string): Promise<void> {
  const { stdout } = await execFileAsync("tar", ["--use-compress-program", decompressorFor(archivePath), "-tvf", archivePath], { maxBuffer: 16 * 1024 * 1024 });
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const typeChar = line[0];
    if (typeChar !== "-" && typeChar !== "d") {
      throw new Error("Template archive contains a non-regular file (symlink/hardlink/device) — refused");
    }
    // The member name is everything after the "date time " column. Strip a
    // possible "name -> target" suffix defensively (only present for links,
    // which are already rejected above).
    const arrow = line.indexOf(" -> ");
    const tail = arrow >= 0 ? line.slice(0, arrow) : line;
    const name = tail.replace(/^\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+/, "").trim();
    if (name && isUnsafeArchivePath(name)) {
      throw new Error("Template archive contains an unsafe path (absolute or traversal) — refused");
    }
  }
}

async function createVmFromTemplate(p: Record<string, unknown>) {
  if (!p.archivePath || !p.storagePool || !p.name) {
    throw new Error("archivePath, storagePool and name are required");
  }
  // All of these end up in the domain XML or in a path.
  const archivePath = validatePath(p.archivePath as string, "archivePath");
  const storagePool = validatePath(p.storagePool as string, "storagePool");
  const name = validateVmName(p.name as string);
  const bridge = validateBridge(((p.bridge as string | undefined) ?? "virbr0").trim());
  const macRaw = (p.mac as string | undefined)?.trim();
  const mac = macRaw ? validateMac(macRaw) : undefined;
  const arch = validateArch((p.arch as string | undefined) ?? "x86_64");
  const machine = validateMachine((p.machine as string | undefined) ?? "q35");
  const uefi = (p.uefi as boolean | undefined) ?? false;
  const videoModel = ((p.videoModel as string | undefined) ?? "virtio") as "vga" | "virtio" | "qxl";
  if (!["vga", "virtio", "qxl"].includes(videoModel)) throw new Error("Invalid video model");
  const qemuAgentEnabled = (p.qemuAgentEnabled as boolean | undefined) ?? true;
  const autostart = (p.autostart as boolean | undefined) ?? false;
  const expectedDisk = (p.expectedDisk as string | undefined) || undefined;

  // Refuse to clobber an existing domain.
  if (await domainExists(name)) throw new Error(`VM ${name} already exists`);

  await assertSafeArchive(archivePath);

  await ensureLibvirtStorageDir(storagePool);
  await assertFreeSpace(storagePool, (await fs.stat(archivePath)).size, `the template of VM '${name}'`);
  const diskPath = path.join(storagePool, `${name}.qcow2`);
  // B2: refuse to overwrite (and, on failure, to delete) an existing file.
  await reserveNewDiskPath(diskPath);
  // In the pool, not /tmp: a whole disk image does not fit in a tmpfs.
  const tempDir = await fs.mkdtemp(path.join(storagePool, ".auxinux-vm-template-")).catch(async (err) => {
    await fs.unlink(diskPath).catch(() => {});
    throw err;
  });

  try {
    // --no-same-owner / -p kept off: extract as the runner user, no setuid bits.
    await execFileAsync("tar", ["--use-compress-program", decompressorFor(archivePath), "-xf", archivePath, "-C", tempDir, "--no-same-owner"]);

    // Validate config.virtua (best-effort: a template without it still works as
    // a raw disk import, but we surface a clear error if it's malformed).
    const configCandidates = await findFilesRecursive(tempDir, (fp) => path.basename(fp).toLowerCase() === "config.virtua");
    let vcpus = (p.vcpus as number | undefined) ?? 2;
    let memoryMb = (p.memoryMb as number | undefined) ?? 2048;
    if (configCandidates[0]) {
      const cfg = parseVirtuaConfig(await fs.readFile(configCandidates[0], "utf8"));
      if (!cfg.name) throw new Error("config.virtua is invalid: missing Name");
      // Caller-provided overrides win; otherwise fall back to template defaults.
      if (p.vcpus === undefined && cfg.cpu) vcpus = cfg.cpu;
      if (p.memoryMb === undefined && cfg.ram) memoryMb = cfg.ram;
    }
    vcpus = validatePositiveInt(vcpus, "vcpus", 1, 512);
    memoryMb = validatePositiveInt(memoryMb, "memoryMb", 64, 4 * 1024 * 1024);

    // Locate the disk image. Prefer the name declared by the template metadata.
    const diskCandidates = await findFilesRecursive(tempDir, (fp) => /\.(qcow2|img|raw|vmdk)$/i.test(fp));
    if (diskCandidates.length === 0) throw new Error("No disk image found in VM template archive");
    let sourceDisk = diskCandidates[0];
    if (expectedDisk) {
      const match = diskCandidates.find((c) => path.basename(c) === path.basename(expectedDisk));
      if (match) sourceDisk = match;
    }

    // H2: no backing file / data file / symlink out of the archive.
    const format = await assertSafeExtractedImage(sourceDisk, tempDir);
    // Validate the disk before importing (raw images have nothing to check).
    if (format !== "raw") {
      await execFileAsync("qemu-img", ["check", "-f", format, sourceDisk]).catch((err) => {
        throw new Error(`Template disk failed integrity check: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
    await execFileAsync("qemu-img", ["convert", "-f", format, "-O", "qcow2", sourceDisk, diskPath]);
    await ensureLibvirtDiskAccess(diskPath);

    await ensureVmBridgeReady(bridge);
    const xml = buildImportedVmXml({
      name,
      arch,
      machine,
      uefi,
      loader: uefi ? await resolveUefiLoader(arch) : undefined,
      vcpus,
      memoryMb,
      diskPath,
      bridge,
      mac,
      bootDevice: "hd",
      qemuAgentEnabled,
      videoModel,
    });
    const xmlPath = path.join(tempDir, `${name}.xml`);
    await fs.writeFile(xmlPath, xml, { mode: 0o600 });
    await virsh("define", xmlPath);
    if (autostart) await virsh("autostart", name);
    return { ok: true, name, diskPath, vcpus, memoryMb };
  } catch (error) {
    await fs.rm(diskPath, { force: true }).catch(() => {});
    throw error;
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function cloneVm(name: string, newName: string) {
  validateVmName(newName);
  if (await domainExists(newName)) throw new Error(`VM ${newName} already exists`);
  if (!["stopped", "paused"].includes(await getDomainState(name))) throw new Error(`Stop VM '${name}' before cloning it`);
  const sizes = new Map<string, number>();
  for (const disk of parseDiskBlocks(await virsh("dumpxml", name))) {
    if (disk.deviceType !== "disk" || disk.readonly || !disk.source) continue;
    const dir = path.dirname(disk.source);
    const used = await fs.stat(disk.source).then((st) => Math.min(st.size, st.blocks * 512), () => 0);
    sizes.set(dir, (sizes.get(dir) ?? 0) + used);
  }
  for (const [dir, bytes] of sizes) await assertFreeSpace(dir, bytes, `the clone of VM '${name}'`);
  await execFileAsync("virt-clone", ["--original", name, "--name", newName, "--auto-clone"]);
  return { ok: true, newName };
}

async function exportVmAsTemplate(
  vmName: string,
  templateName: string,
  description: string,
  outputDir: string,
  emit?: ProgressEmitter,
): Promise<{ ok: boolean; filename: string; jsonFilename: string; sizeBytes: number }> {
  validatePath(outputDir, "outputDir");
  if (typeof templateName !== "string" || !templateName.trim()) throw new Error("Invalid template name");
  if ((await getDomainState(vmName)) !== "stopped") throw new Error(`Stop VM '${vmName}' before exporting it as a template`);
  await fs.mkdir(outputDir, { recursive: true });

  const xml = await virsh("dumpxml", vmName);
  const vcpus = parseXmlNumberTag(xml, "vcpu") || 1;
  const maxMemKiB = parseMemoryKiB(xml, "memory") || 512 * 1024;
  const arch = xml.match(/arch=['"]([^'"]+)['"]/)?.[1] ?? "x86_64";

  const primaryDisk = parseDiskBlocks(xml).find((d) => d.deviceType === "disk" && !d.readonly && d.source);
  if (!primaryDisk?.source) throw new Error("No writable disk found for VM");

  const diskSizeBytes = await fs.stat(primaryDisk.source).then((s) => s.size).catch(() => 0);
  const diskGb = Math.ceil(diskSizeBytes / (1024 ** 3)) || 10;
  const ramMb = Math.round(maxMemKiB / 1024);

  const safeName = templateName.replace(/[^a-zA-Z0-9_-]/g, "_");
  const qcow2Name = `${safeName}.qcow2`;
  const jsonName = `${safeName}.json`;
  const archiveName = `${safeName}.tar.gz`;
  await assertFreeSpace(outputDir, await qcow2CopySize(primaryDisk), `the template '${safeName}'`);
  const tmpDir = path.join(outputDir, `.tmp-export-${safeName}-${Date.now()}`);
  await fs.mkdir(tmpDir, { recursive: true });

  try {
    const tmpQcow2 = path.join(tmpDir, qcow2Name);
    emit?.({ percent: 5, message: "Converting disk to flat qcow2" });
    await qemuImgWithProgress(["convert", "-p", "-f", primaryDisk.format, "-O", "qcow2", primaryDisk.source, tmpQcow2], emit);

    const sidecar = { Name: templateName, Desc: description, CPU: vcpus, RAM: ramMb, DISK: diskGb, ARCH: arch };
    await fs.writeFile(path.join(tmpDir, jsonName), JSON.stringify(sidecar, null, 2));

    emit?.({ percent: 95, message: "Creating archive" });
    const archivePath = path.join(outputDir, archiveName);
    // Built aside: a failed export must not damage a previous one of the same name.
    const tmpArchive = path.join(tmpDir, "archive.partial");
    await execFileAsync("tar", ["-czf", tmpArchive, "-C", tmpDir, "--", qcow2Name, jsonName]);
    await fs.rename(tmpArchive, archivePath);

    const stat = await fs.stat(archivePath);
    emit?.({ percent: 100, message: "Export complete" });
    return { ok: true, filename: archiveName, jsonFilename: jsonName, sizeBytes: stat.size };
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function listBridges() {
  try {
    await ensureLibvirtNetworkReady("default").catch(() => {});
    const { stdout } = await execFileAsync("ip", ["-j", "link", "show", "type", "bridge"]);
    const bridges = JSON.parse(stdout) as Array<{ ifname: string }>;
    return bridges.map((b) => b.ifname);
  } catch {
    return ["virbr0"];
  }
}

async function listMachineTypes(arch = "x86_64") {
  validateArch(arch);
  try {
    const { stdout } = await execFileAsync(`qemu-system-${arch}`, ["-machine", "help"]);
    const types = stdout.split("\n").slice(1, 20).map((l) => l.split(/\s+/)[0]).filter(Boolean);
    return types;
  } catch {
    return ["pc", "q35"];
  }
}

async function listIsos() {
  try {
    await ensureLibvirtIsoDirAccess(ISOS_DIR);
    const files = await fs.readdir(ISOS_DIR);
    const isos = await Promise.all(files.filter((f) => f.match(/\.(iso|img)$/i)).map(async (f) => {
      const isoPath = path.join(ISOS_DIR, f);
      await ensureLibvirtIsoAccess(isoPath).catch(() => {});
      const stat = await fs.stat(isoPath);
      return { filename: f, sizeBytes: stat.size, path: isoPath };
    }));
    return isos;
  } catch {
    return [];
  }
}

async function deleteIso(filename: string) {
  const fullPath = path.join(ISOS_DIR, validateFilename(filename));
  const st = await fs.lstat(fullPath).catch(() => null);
  if (!st || st.isDirectory()) throw new Error("Invalid path");
  // A VM whose CD-ROM file is missing refuses to start.
  await assertDiskNotInUse(fullPath);
  await fs.unlink(fullPath);
  return { ok: true };
}

// ── Disposable VMs (beta) ──────────────────────────────────────────────────
// Pure parts in disposable.ts. A base never changes once written: every
// disposable VM reads it as the backing file of its own overlay.

function baseDir(id: string) {
  return path.join(BASES_DIR, assertBaseId(id));
}

async function readBaseManifest(id: string): Promise<BaseManifest> {
  const raw = await fs.readFile(path.join(baseDir(id), VMTMP_MANIFEST), "utf8").catch(() => {
    throw new Error(`Base ${id} not found`);
  });
  return BaseManifestSchema.parse(JSON.parse(raw));
}

async function baseVarsFile(id: string): Promise<string | undefined> {
  const files = await fs.readdir(baseDir(id)).catch(() => [] as string[]);
  const vars = files.filter((f) => /^disk\.[A-Za-z0-9_-]{1,40}\.fd$/.test(f)).sort();
  return vars[0] ? path.join(baseDir(id), vars[0]) : undefined;
}

/** Disposable VMs per base id, from the domains' Virtua metadata. */
async function disposableUsage(): Promise<Map<string, string[]>> {
  const usage = new Map<string, string[]>();
  const names = await listDomainNames();
  const definitions = await virshBatch(names.map((name) => ["dumpxml", name, "--inactive"]));
  for (const [i, name] of names.entries()) {
    // An unreadable VM may well be a disposable one: deleting its base kills it.
    if (!definitions[i] && await domainExists(name)) throw new Error(`Unable to read the definition of VM '${name}'`);
    const baseId = readVirtuaMetadata(definitions[i]).disposable?.baseId;
    if (baseId) usage.set(baseId, [...(usage.get(baseId) ?? []), name]);
  }
  return usage;
}

async function dirSize(dir: string): Promise<number> {
  let total = 0;
  for (const entry of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (entry.isFile()) total += (await fs.stat(path.join(dir, entry.name)).catch(() => ({ size: 0 }))).size;
  }
  return total;
}

async function listBases(): Promise<BaseInfo[]> {
  await fs.mkdir(BASES_DIR, { recursive: true });
  const usage = await disposableUsage().catch(() => new Map<string, string[]>());
  const bases: BaseInfo[] = [];
  for (const entry of await fs.readdir(BASES_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    try {
      const manifest = await readBaseManifest(entry.name);
      if (manifest.id !== entry.name) continue;
      await fs.access(path.join(baseDir(entry.name), VMTMP_DISK));
      const usedBy = usage.get(manifest.id) ?? [];
      bases.push({ ...manifest, sizeBytes: await dirSize(baseDir(entry.name)), inUse: usedBy.length, usedBy });
    } catch {
      /* incomplete or foreign directory: not a base */
    }
  }
  return bases.sort((a, b) => a.label.localeCompare(b.label));
}

/** Base files are read by every disposable QEMU, never written. */
async function sealBaseDir(dir: string) {
  const identity = await getLibvirtQemuIdentity();
  for (const file of await fs.readdir(dir)) {
    const full = path.join(dir, file);
    if (identity) await fs.chown(full, identity.uid, identity.gid).catch(() => {});
    await fs.chmod(full, 0o440).catch(() => {});
  }
  if (identity) await fs.chown(dir, 0, identity.gid).catch(() => {});
  await fs.chmod(dir, 0o750).catch(() => {});
}

async function qemuImgInfo(file: string): Promise<Record<string, unknown>> {
  const { stdout } = await execFileAsync("qemu-img", ["info", "--output=json", file], { maxBuffer: 4 * 1024 * 1024 });
  return JSON.parse(stdout) as Record<string, unknown>;
}

async function createBaseFromVm(p: Record<string, unknown>, emit?: ProgressEmitter) {
  const name = validateVmName(p.name as string);
  const os = typeof p.os === "string" && /^[a-z0-9][a-z0-9_-]{0,40}$/.test(p.os) ? p.os : "other";
  if ((await getDomainState(name)) !== "stopped") throw new Error(`Stop "${name}" before making a base of it`);
  const xml = await dumpDomainXmlForDefine(name, true);
  if (readVirtuaMetadata(xml).disposable) {
    throw new Error("A disposable VM cannot become a base: convert it into an ordinary VM first");
  }
  const disk = primaryWritableDisk(xml);
  if (!disk) throw new Error("The VM has no writable system disk");
  const { arch } = domainArchMachine(xml);
  const architecture = arch === "aarch64" ? "arm64" : "amd64";
  const id = newBaseId(os, architecture);
  const label = (typeof p.label === "string" && p.label.trim() ? p.label.trim() : `${baseOsLabel(os)} (${architecture.toUpperCase()})`).slice(0, 200);
  await fs.mkdir(BASES_DIR, { recursive: true });
  const partial = path.join(BASES_DIR, `.${id}.partial`);
  await fs.rm(partial, { recursive: true, force: true });
  await fs.mkdir(partial, { recursive: true });
  try {
    emit?.({ percent: 2, message: "Copying the system disk (flattened)" });
    // convert flattens any backing chain/snapshot overlay and drops unused clusters.
    const format = parseDiskBlocks(xml).find((entry) => entry.source === disk.source)?.format ?? "qcow2";
    await assertFreeSpace(partial, await qcow2CopySize({ source: disk.source, format }), "the base disk");
    await qemuImgWithProgress(["convert", "-p", "-f", format, "-O", "qcow2", disk.source, path.join(partial, VMTMP_DISK)], emit);
    const nvram = domainNvramPath(xml) ?? (/<loader\b/i.test(xml) ? path.join(NVRAM_DIR, `${name}_VARS.fd`) : undefined);
    if (nvram && await pathExists(nvram)) await fs.copyFile(nvram, path.join(partial, "disk.vars.fd"));
    const virtualSize = Number((await qemuImgInfo(path.join(partial, VMTMP_DISK)))["virtual-size"] ?? 0);
    const manifest = manifestFromDomain(xml, {
      id,
      label,
      os,
      diskGib: Math.max(1, Math.ceil(virtualSize / 1024 ** 3)),
      createdAt: new Date().toISOString(),
    });
    await fs.writeFile(path.join(partial, VMTMP_MANIFEST), JSON.stringify(manifest, null, 2));
    await sealBaseDir(partial);
    await fs.rename(partial, baseDir(id));
  } catch (error) {
    await fs.rm(partial, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  emit?.({ percent: 100, message: "Base ready" });
  if (p.removeSource === true) await deleteVm(name, true);
  return { ok: true, id, label };
}

async function deleteBase(idRaw: string) {
  const id = assertBaseId(idRaw);
  const users = (await disposableUsage()).get(id) ?? [];
  if (users.length > 0) {
    throw new Error(`${users.length} disposable VM(s) still use this base (${users.join(", ")}): discard or convert them first`);
  }
  await fs.rm(baseDir(id), { recursive: true, force: true });
  return { ok: true };
}

async function sha256File(file: string): Promise<string> {
  const hash = createHash("sha256");
  await new Promise<void>((resolve, reject) => {
    createReadStream(file).on("data", (chunk) => hash.update(chunk)).on("end", resolve).on("error", reject);
  });
  return hash.digest("hex");
}

/** Unpack a `.vmtmp` (plain tar) into the bases: safe members only, manifest, sha256, arch, no backing file. */
async function importBaseArchive(archiveRaw: string, emit?: ProgressEmitter) {
  const archivePath = validatePath(archiveRaw, "archivePath");
  if (!archivePath.endsWith(".vmtmp")) throw new Error("Expected a .vmtmp file");
  const { stdout } = await execFileAsync("tar", ["-tvf", archivePath], { maxBuffer: 4 * 1024 * 1024 });
  const members = selectVmtmpMembers(parseTarListing(stdout));
  await fs.mkdir(BASES_DIR, { recursive: true });
  await assertFreeSpace(BASES_DIR, (await fs.stat(archivePath)).size, "the imported base");
  const staging = path.join(BASES_DIR, `.import-${Date.now()}-${randomBytes(4).toString("hex")}`);
  await fs.mkdir(staging, { recursive: true });
  try {
    emit?.({ percent: 10, message: "Unpacking the base" });
    const wanted = [members.manifest, members.disk, ...members.vars];
    await execFileAsync("tar", ["-xf", archivePath, "-C", staging, "--no-same-owner", "--no-same-permissions", "--", ...wanted], { maxBuffer: 4 * 1024 * 1024 });
    const manifest = BaseManifestSchema.parse(JSON.parse(await fs.readFile(path.join(staging, members.manifest), "utf8")));
    const host = hostBaseArch(process.arch);
    if (manifest.architecture !== host) {
      throw new Error(`This base is ${manifest.architecture}; this node is ${host ?? process.arch}`);
    }
    const disk = path.join(staging, members.disk);
    if (manifest.diskSha256) {
      emit?.({ percent: 50, message: "Checking the disk (sha256)" });
      if ((await sha256File(disk)).toLowerCase() !== manifest.diskSha256.toLowerCase()) {
        throw new Error("The .vmtmp disk is corrupted (checksum mismatch)");
      }
    }
    const info = await qemuImgInfo(disk);
    assertStandaloneQcow2(info);
    // Same rule as every imported image: also no external data file.
    const problem = diskImageProblem(info as QemuImgInfoJson, disk, "direct");
    if (problem) throw new Error(problem);
    const id = newBaseId(manifest.os, manifest.architecture);
    const finalDir = path.join(staging, ".final");
    await fs.mkdir(finalDir);
    await fs.rename(disk, path.join(finalDir, VMTMP_DISK));
    for (const vars of members.vars) {
      const stat = await fs.stat(path.join(staging, vars));
      if (stat.size <= 64 * 1024 * 1024) await fs.rename(path.join(staging, vars), path.join(finalDir, path.basename(vars)));
    }
    await fs.writeFile(path.join(finalDir, VMTMP_MANIFEST), JSON.stringify({ ...manifest, id, source: "depot" }, null, 2));
    await sealBaseDir(finalDir);
    await fs.rename(finalDir, baseDir(id));
    emit?.({ percent: 100, message: "Base imported" });
    return { ok: true, id, label: manifest.label };
  } finally {
    await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}

/** UEFI VARS template matching the firmware code file (same size), if installed. */
async function varsTemplateFor(firmware: UefiFirmware): Promise<string | undefined> {
  const candidates = [firmware.nvramTemplate, firmware.loader.replace(/CODE/, "VARS").replace(/\.(ms|secboot)\.fd$/, ".fd"), firmware.loader.replace(/CODE/, "VARS")];
  for (const candidate of candidates) {
    if (candidate && candidate !== firmware.loader && await pathExists(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Seed the VM's UEFI store from the base when it fits this node's firmware
 * (same size as its VARS template); otherwise libvirt starts from a blank
 * store and the firmware falls back to \EFI\BOOT\BOOTX64.EFI.
 */
async function seedNvramFromBase(baseId: string, vmName: string, firmware: UefiFirmware): Promise<string | undefined> {
  const vars = await baseVarsFile(baseId);
  if (!vars) return undefined;
  const template = await varsTemplateFor(firmware);
  if (!template) return undefined;
  const [baseSize, templateSize] = await Promise.all([fs.stat(vars), fs.stat(template)]).then(([a, b]) => [a.size, b.size]);
  if (baseSize !== templateSize) return undefined;
  await fs.mkdir(NVRAM_DIR, { recursive: true });
  const target = await unusedNvramPath(vmName) ?? path.join(NVRAM_DIR, `${vmName}_VARS.fd`);
  await fs.copyFile(vars, target);
  await ensureLibvirtDiskAccess(target).catch(() => {});
  return target;
}

async function newOverlay(baseId: string, overlay: string) {
  await execFileAsync("qemu-img", ["create", "-f", "qcow2", "-F", "qcow2", "-b", path.join(baseDir(baseId), VMTMP_DISK), overlay]);
  await ensureLibvirtDiskAccess(overlay);
}

async function uniqueDisposableName(os: string): Promise<string> {
  const names = new Set((await virsh("list", "--all", "--name")).trim().split("\n").filter(Boolean));
  const stem = `jetable-${os.replace(/[^a-zA-Z0-9-]/g, "")}`.slice(0, 50);
  for (let n = 1; n < 1000; n += 1) {
    if (!names.has(`${stem}-${n}`)) return `${stem}-${n}`;
  }
  throw new Error("No free disposable VM name");
}

async function launchDisposable(p: Record<string, unknown>) {
  const baseId = assertBaseId(p.baseId as string);
  const manifest = await readBaseManifest(baseId);
  const host = hostBaseArch(process.arch);
  if (manifest.architecture !== host) throw new Error(`Base ${manifest.architecture} cannot run on this ${host ?? process.arch} node`);
  const storagePool = validatePath(p.storagePool as string, "storagePool");
  const name = p.name ? validateVmName(p.name as string) : await uniqueDisposableName(manifest.os);
  if (await domainExists(name)) throw new Error(`VM ${name} already exists`);
  const strict = p.strict === true;
  const noNetwork = p.noNetwork === true;
  const bridge = noNetwork ? undefined : validateBridge((p.bridge as string) ?? "virbr0");
  const hw = baseDomainHardware(manifest, { hasUefiVars: !!(await baseVarsFile(baseId)) });

  await ensureLibvirtStorageDir(storagePool);
  const overlay = path.join(storagePool, `${name}.qcow2`);
  if (bridge) await ensureVmBridgeReady(bridge);
  await reserveNewDiskPath(overlay);
  let nvram: string | undefined;
  try {
    await newOverlay(baseId, overlay);
    let firmwareLines = "";
    if (hw.uefi) {
      const firmware = await resolveUefiFirmware(hw.arch, hw.secureBoot);
      nvram = await seedNvramFromBase(baseId, name, firmware);
      firmwareLines = buildUefiLoaderLines(firmware, hw.secureBoot, nvram ?? await unusedNvramPath(name));
    }
    const xml = buildVmDomainXml({
      name,
      vcpus: manifest.cpu,
      memoryMb: manifest.memoryMib,
      arch: hw.arch,
      machine: hw.machine,
      firmwareLines,
      secureBoot: hw.secureBoot,
      bootDevice: "hd",
      disk: { path: overlay, bus: hw.diskBus, transient: strict },
      network: bridge ? { bridge, model: hw.networkModel } : null,
      tpm: hw.tpm,
      videoModel: hw.videoModel,
      qemuAgent: true,
      cpuModel: hw.cpuModel,
      periodSpeed: hw.periodSpeed,
      metadata: { disposable: { baseId, baseLabel: manifest.label, strict } },
    });
    await defineDomainXml(name, xml);
  } catch (error) {
    await fs.rm(overlay, { force: true }).catch(() => {});
    if (nvram) await fs.rm(nvram, { force: true }).catch(() => {});
    throw error;
  }
  if (p.start !== false) await vmAction(name, "start");
  return { ok: true, name, baseId, strict, noNetwork };
}

/** discard | reset | keep | convert, once the disposable VM stopped (discard also stops it). */
async function disposableAction(nameRaw: string, action: string) {
  const name = validateVmName(nameRaw);
  if (!["discard", "reset", "keep", "convert"].includes(action)) throw new Error("Invalid disposable action");
  const xml = await dumpDomainXmlForDefine(name, true);
  const disposable = readVirtuaMetadata(xml).disposable;
  if (!disposable) throw new Error(`${name} is not a disposable VM`);
  if (action === "keep") return { ok: true, name };
  if (action === "discard") {
    await deleteVm(name, true);
    return { ok: true, name, deleted: true };
  }
  if ((await getDomainState(name)) !== "stopped") throw new Error("Stop the VM first");
  const disk = primaryWritableDisk(xml);
  if (!disk) throw new Error("The disposable VM has no overlay disk");

  if (action === "reset") {
    // Make the new disk first: if it cannot be made, the VM keeps the old one.
    const fresh = `${disk.source}.reset-${Date.now()}.qcow2`;
    try {
      await newOverlay(disposable.baseId, fresh);
      await fs.rename(fresh, disk.source);
    } catch (error) {
      await fs.rm(fresh, { force: true }).catch(() => {});
      throw error;
    }
    const nvram = domainNvramPath(xml);
    const vars = await baseVarsFile(disposable.baseId);
    if (nvram && vars && nvram.startsWith(`${NVRAM_DIR}/`)) {
      // Back to the base's boot entries; libvirt re-creates a blank store otherwise.
      const sameSize = (await fs.stat(vars)).size === (await fs.stat(nvram).catch(() => ({ size: -1 }))).size;
      if (sameSize) await fs.copyFile(vars, nvram);
      else await fs.rm(nvram, { force: true });
    }
    return { ok: true, name, reset: true };
  }

  // convert: flatten base + overlay into an ordinary disk next to the overlay.
  const flat = path.join(path.dirname(disk.source), `${name}-${Date.now()}.qcow2`);
  await assertFreeSpace(path.dirname(flat), await qcow2CopySize({ source: disk.source, format: "qcow2" }), "the converted disk");
  try {
    await execFileAsync("qemu-img", ["convert", "-f", "qcow2", "-O", "qcow2", disk.source, flat], { maxBuffer: 4 * 1024 * 1024 });
    await ensureLibvirtDiskAccess(flat);
    await withVmDefineLock(name, async () => {
      const current = await dumpDomainXmlForDefine(name, true);
      const tmp = runnerTmpFile(`auxinux-convert-${name}-${Date.now()}.xml`);
      await fs.writeFile(tmp, convertedDomainXml(current, disk.source, flat), { mode: 0o600 });
      try {
        await virsh("define", tmp);
      } finally {
        await fs.unlink(tmp).catch(() => {});
      }
    });
  } catch (error) {
    await fs.rm(flat, { force: true }).catch(() => {});
    throw error;
  }
  await fs.rm(disk.source, { force: true });
  return { ok: true, name, converted: true, disk: flat };
}

// ── Quick create (unattended Windows 11 / Debian 13) ──────────────────────
// Builders in quickCreate.ts. Each install keeps <images>/autoinstall/<vm>/
// (seeded initrd or answer-file floppy + state.json) until the tick sees it
// finished: Debian powered off, or Windows' guest agent answering.

interface AutoInstallState {
  os: "windows11" | "debian13";
  makeBase: boolean;
  phase: "installing";
  createdAt: string;
  arch: "amd64" | "arm64";
  /** Install ISOs to take out once done (Windows). */
  media?: string[];
  agentSeenAt?: number;
  shutdownRequested?: boolean;
}

function autoInstallDir(name: string) {
  return path.join(AUTOINSTALL_DIR, validateVmName(name));
}

async function writeAutoInstallState(name: string, state: AutoInstallState) {
  await writeFileAtomic(path.join(autoInstallDir(name), "state.json"), JSON.stringify(state, null, 2));
}

function validateTimezone(value: unknown): string {
  return typeof value === "string" && /^[A-Za-z0-9_+\-]+(\/[A-Za-z0-9_+\-]+){0,2}$/.test(value) ? value : "America/Toronto";
}

/**
 * Answer "Press any key to boot from CD or DVD" on the very first start of a
 * Windows install: without a key the firmware falls through to the empty
 * disk. Keys only for a few seconds, never on a later start (a later key
 * press would reinstall over the disk).
 *
 * F12, not Enter: on a fast node Setup is already copying files within these
 * 25 s, and the focused button of that screen is "Cancel" — an Enter cancelled
 * the install. F12 answers the firmware prompt and does nothing in Setup.
 */
function pressBootKeys(name: string) {
  const until = Date.now() + 25_000;
  const tick = () => {
    if (Date.now() > until) return;
    execFileAsync("virsh", ["send-key", name, "KEY_F12"], { timeout: 3000 }).catch(() => {}).finally(() => setTimeout(tick, 500));
  };
  tick();
}

async function quickCreateVm(p: Record<string, unknown>) {
  const os = p.os === "windows11" || p.os === "debian13" ? p.os : undefined;
  if (!os) throw new Error("Invalid os: windows11 or debian13");
  const profile = QUICK_CREATE_PROFILES[os];
  const name = validateVmName(p.name as string);
  if (await domainExists(name)) throw new Error(`VM ${name} already exists`);
  const storagePool = validatePath(p.storagePool as string, "storagePool");
  const bridge = validateBridge((p.bridge as string) ?? "virbr0");
  const makeBase = p.makeBase === true;
  const architecture = hostBaseArch(process.arch);
  if (!architecture) throw new Error(`Unsupported node architecture ${process.arch}`);
  const arch = architecture === "arm64" ? "aarch64" : "x86_64";
  if (os === "windows11" && arch !== "x86_64") {
    throw new Error("Windows 11 quick create needs an x86-64 node (no Windows ARM64 ISO on the depot)");
  }
  const vcpus = effectiveVcpus(profile.vcpus, hostCpus().length);
  const timezone = validateTimezone(p.timezone);

  const workDir = autoInstallDir(name);
  await fs.rm(workDir, { recursive: true, force: true });
  await ensureLibvirtIsoDirAccess(workDir);
  const diskPath = path.join(storagePool, `${name}.qcow2`);
  if (await pathExists(diskPath)) throw new Error(`A disk named ${path.basename(diskPath)} already exists in this pool`);
  await ensureVmBridgeReady(bridge);

  let state: AutoInstallState = { os, makeBase, phase: "installing", createdAt: new Date().toISOString(), arch: architecture };
  let xml: string;
  // Audit §6: a random password per guest (was a fixed virtua/virtua with SSH/RDP on).
  const guestPassword = generateGuestPassword();
  // B2: reserve the disk name atomically — the catch below deletes diskPath.
  await ensureLibvirtStorageDir(storagePool);
  await reserveNewDiskPath(diskPath);
  try {
    await execFileAsync("qemu-img", ["create", "-f", "qcow2", diskPath, `${profile.diskGb}G`]);
    await ensureLibvirtDiskAccess(diskPath);

    if (os === "debian13") {
      const kernelSrc = validatePath(p.kernelPath as string, "kernelPath");
      const initrdSrc = validatePath(p.initrdPath as string, "initrdPath");
      // A base's copies are all "debian-13"; the builder VM's name is not a host name.
      const hostname = makeBase ? "debian-13" : quickCreateHostName(name, 63).toLowerCase();
      const preseed = makeBase ? debianBasePreseed(hostname, timezone, guestPassword) : debianPreseed(hostname, timezone, guestPassword);
      const kernel = path.join(workDir, "linux");
      const initrd = path.join(workDir, "initrd-preseed.gz");
      await assertUsableMediaFile(kernelSrc, "installer kernel");
      await assertUsableMediaFile(initrdSrc, "installer initrd");
      await fs.copyFile(kernelSrc, kernel);
      // Holds the guest's password: never world-readable, not even for a moment.
      await fs.writeFile(initrd, initrdWithPreseed(await fs.readFile(initrdSrc), preseed), { mode: 0o600 });
      await ensureLibvirtIsoAccess(kernel);
      await ensureLibvirtIsoAccess(initrd);
      const uefi = arch === "aarch64";
      xml = buildVmDomainXml({
        name, vcpus, memoryMb: profile.memoryMb, arch, machine: uefi ? "virt" : "q35",
        firmwareLines: uefi ? buildUefiLoaderLines(await resolveUefiFirmware(arch, false), false) : "",
        bootDevice: "hd",
        disk: { path: diskPath, bus: "virtio" },
        network: { bridge, model: "virtio" },
        videoModel: "virtio",
        qemuAgent: true,
        directKernel: { kernel, initrd, cmdline: debianAppend(hostname, architecture) },
      });
    } else {
      const isoPath = validatePath(p.isoPath as string, "isoPath");
      const driverIsoPath = validatePath(p.driverIsoPath as string, "driverIsoPath");
      const language = ["fr-CA", "fr-FR", "en-US"].includes(p.language as string) ? (p.language as string) : "en-US";
      const floppy = path.join(workDir, "autounattend.img");
      const answer = windowsAnswerFile(architecture, language, quickCreateHostName(name, 15).toUpperCase(), guestPassword);
      await fs.writeFile(floppy, buildFat12Image([{ name: "autounattend.xml", data: Buffer.from(answer, "utf8") }]), { mode: 0o600 });
      await ensureLibvirtIsoAccess(floppy);
      await ensureLibvirtIsoAccess(isoPath);
      await ensureLibvirtIsoAccess(driverIsoPath);
      state = { ...state, media: [isoPath, driverIsoPath] };
      xml = buildVmDomainXml({
        name, vcpus, memoryMb: profile.memoryMb, arch, machine: "q35",
        firmwareLines: buildUefiLoaderLines(await resolveUefiFirmware(arch, true), true, await unusedNvramPath(name)),
        secureBoot: true,
        bootDevice: "cdrom",
        // virtio-blk/NetKVM drivers come from the virtio-win disc (answer file DriverPaths).
        disk: { path: diskPath, bus: "virtio" },
        cdroms: [isoPath, driverIsoPath],
        floppy: { path: floppy, readonly: true },
        network: { bridge, model: "virtio" },
        tpm: true,
        videoModel: "qxl",
        qemuAgent: true,
      });
    }
    await writeAutoInstallState(name, state);
    await defineDomainXml(name, xml);
  } catch (error) {
    await fs.rm(diskPath, { force: true }).catch(() => {});
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  await startStoppedVm(name);
  if (os === "windows11") pressBootKeys(name);
  // The guest account's credentials are returned once, to the caller only.
  return { ok: true, name, os, vcpus, memoryMb: profile.memoryMb, diskGb: profile.diskGb, makeBase, username: QUICK_CREATE_USER, password: guestPassword };
}

async function redefineDomain(name: string, transform: (xml: string) => string) {
  await withVmDefineLock(name, async () => {
    const xml = transform(await dumpDomainXmlForDefine(name, true));
    const tmp = runnerTmpFile(`auxinux-autoinstall-${name}-${Date.now()}.xml`);
    await fs.writeFile(tmp, xml, { mode: 0o600 });
    try {
      await virsh("define", tmp);
    } finally {
      await fs.unlink(tmp).catch(() => {});
    }
  });
}

/** Take the installer media out of a Windows VM (live where possible, and its definition). */
async function removeWindowsInstallMedia(name: string, state: AutoInstallState) {
  const workDir = autoInstallDir(name);
  const media = state.media ?? [];
  if ((await getDomainState(name)) === "running") {
    for (const disk of parseDiskXmlBlocks(await virsh("dumpxml", name))) {
      if (disk.deviceType !== "cdrom" && disk.deviceType !== "floppy") continue;
      if (!media.includes(disk.source) && !disk.source.startsWith(`${workDir}/`)) continue;
      await virsh("change-media", name, disk.device, "--eject", "--live", "--force").catch(() => {});
    }
  }
  await redefineDomain(name, (xml) => applyBootOrder(stripInstallMedia(xml, media, workDir), "hd"));
}

let autoInstallTickRunning = false;

/**
 * Advance the unattended installs (called periodically by the API). Returns
 * what happened so the API can audit it and forget a builder VM.
 */
async function autoInstallTick(): Promise<Array<{ name: string; outcome: "installed" | "base" | "gone" | "error"; baseId?: string; error?: string }>> {
  if (autoInstallTickRunning) return [];
  autoInstallTickRunning = true;
  const events: Array<{ name: string; outcome: "installed" | "base" | "gone" | "error"; baseId?: string; error?: string }> = [];
  try {
    const entries = await fs.readdir(AUTOINSTALL_DIR, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const name = entry.name;
      let state: AutoInstallState;
      try {
        validateVmName(name);
        state = JSON.parse(await fs.readFile(path.join(AUTOINSTALL_DIR, name, "state.json"), "utf8")) as AutoInstallState;
      } catch {
        continue;
      }
      const workDir = autoInstallDir(name);
      try {
        const exists = await domainExists(name).catch(() => null);
        if (exists === null) continue; // libvirt is restarting: the install is still there
        if (!exists) {
          await fs.rm(workDir, { recursive: true, force: true });
          events.push({ name, outcome: "gone" });
          continue;
        }
        const domainState = await getDomainState(name);
        const label = `${QUICK_CREATE_PROFILES[state.os].label} (${state.arch.toUpperCase()})`;

        if (state.os === "debian13") {
          // The installer powers the VM off when it is done.
          if (domainState !== "stopped") continue;
          await redefineDomain(name, stripDirectKernelBoot);
          if (state.makeBase) {
            const base = await exclusive(name, "base creation", () => createBaseFromVm({ name, os: "debian13", label, removeSource: true }));
            events.push({ name, outcome: "base", baseId: base.id });
          } else {
            await vmAction(name, "start");
            events.push({ name, outcome: "installed" });
          }
          await fs.rm(workDir, { recursive: true, force: true });
          continue;
        }

        // Windows: the guest agent answers once the guest tools were installed
        // at the first logon — Windows is done.
        if (!state.makeBase) {
          if (domainState === "running" && await pingGuestAgent(name)) {
            await removeWindowsInstallMedia(name, state);
            await fs.rm(workDir, { recursive: true, force: true });
            events.push({ name, outcome: "installed" });
          }
          continue;
        }
        // Windows base: let the first logon finish (guest tools, RDP), shut
        // down cleanly, then keep the disk as a base.
        if (domainState === "stopped" && state.shutdownRequested) {
          await removeWindowsInstallMedia(name, state);
          const base = await exclusive(name, "base creation", () => createBaseFromVm({ name, os: "windows11", label, removeSource: true }));
          await fs.rm(workDir, { recursive: true, force: true });
          events.push({ name, outcome: "base", baseId: base.id });
          continue;
        }
        if (domainState === "running" && await pingGuestAgent(name)) {
          const now = Date.now();
          if (!state.agentSeenAt) {
            await writeAutoInstallState(name, { ...state, agentSeenAt: now });
          } else if (!state.shutdownRequested && now - state.agentSeenAt >= 120_000) {
            await virsh("shutdown", name).catch(() => {});
            await writeAutoInstallState(name, { ...state, shutdownRequested: true });
          }
        }
      } catch (error) {
        events.push({ name, outcome: "error", error: error instanceof Error ? error.message : String(error) });
      }
    }
  } finally {
    autoInstallTickRunning = false;
  }
  return events;
}
