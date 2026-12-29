/**
 * Moving (or copying) a VM / LXC container from one node to another.
 *
 * One flow for VMs, containers, shared-storage and direct copies, with one
 * rule: the source is deleted only when nothing written by the guest can be
 * missing from the target. In particular:
 *
 *  - a guest is shut down BEFORE its data is copied. It used to keep running
 *    during the backup, the transfer and the restore; everything it wrote in
 *    the meantime disappeared with the source.
 *  - a VM with several data disks is refused: a node restores only the first
 *    one, and the others were deleted with the source.
 *  - the copied archive is compared by checksum, the restored guest must exist
 *    and (when the source was running) must start on the target first.
 *  - whatever fails before that leaves the source in place, started again if it
 *    was running.
 */
import { NodeRequestError, type VdmNodeRow } from "./nodeClient.js";

export type GuestKind = "vm" | "lxc";

export interface GuestDisk { device?: string; deviceType?: string; source?: string; readonly?: boolean; sizeBytes?: number }

export interface GuestInfo {
  name?: string;
  state?: string;
  disks?: GuestDisk[];
  networks?: Array<{ source?: string }>;
  autostart?: boolean;
  tpmEnabled?: boolean;
  videoModel?: string;
  qemuAgentEnabled?: boolean;
  bridge?: string;
  ipAddress?: string;
  gateway?: string;
  dns?: unknown;
}

/** Kept with the task: what a VDM restarted in the middle must know. */
export interface TransferRecovery {
  phase: "preparing" | "stopping" | "copying" | "restoring" | "starting" | "deleting" | "done";
  kind: GuestKind;
  name: string;
  sourceNode: string;
  targetNode: string;
  /** The VDM shut the source down and must start it again if the move does not finish. */
  restartSource: boolean;
}

export interface GuestTransferDeps {
  call: <T>(node: VdmNodeRow, path: string, init?: { method?: string; body?: string; timeoutMs?: number; retries?: number }) => Promise<T>;
  /** Copy a file of a pool to another node's pool (size checked). */
  transferFile: (source: VdmNodeRow, sourcePool: string, sourcePath: string, target: VdmNodeRow, targetPool: string, filename: string) => Promise<{ filename: string; sizeBytes: number }>;
  poolPath: (node: VdmNodeRow, pool: string) => Promise<string>;
  /** Mount a shared storage on a node; returns the pool name there. */
  mountShared: (node: VdmNodeRow, storageName: string) => Promise<string>;
  progress: (percent: number, message: string) => void;
  recovery: (data: TransferRecovery) => void;
  log: (level: "info" | "warn" | "error", message: string) => void;
  /** Called once the backup of a shared-storage transfer exists (catalogue it). */
  onSharedBackup?: (backup: { filename: string; sizeBytes: number }) => Promise<void>;
  longTimeoutMs: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface GuestTransferRequest {
  kind: GuestKind;
  name: string;
  /** Name on the target node (a clone gets another one). */
  targetName: string;
  source: VdmNodeRow;
  target: VdmNodeRow;
  /** Either a shared storage both nodes mount, or a pool of the target node. */
  shared?: { name: string; mountPath: string };
  targetPool?: string;
  /** Mount points of every shared storage: same path on two nodes = same file. */
  sharedMountPaths?: string[];
  deleteSource: boolean;
  /** Allowed to shut a running source down. */
  shutdownSource: boolean;
}

export interface GuestTransferResult {
  status: "completed" | "completed-with-warning";
  message: string;
  warning?: string;
  sourceRetained: boolean;
}

const base = (kind: GuestKind, name: string) => `/api/internal/${kind === "vm" ? "vms" : "lxc"}/${encodeURIComponent(name)}`;
const label = (kind: GuestKind) => (kind === "vm" ? "VM" : "Container");
const text = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function isStopped(state: string | undefined): boolean {
  return state === "stopped" || state === "shutoff" || state === "shut off";
}

/** Data disks of a VM (older nodes do not say which entries are CD drives). */
export function dataDisks(info: GuestInfo): GuestDisk[] {
  return (info.disks ?? []).filter((d) => {
    if (!d.source || d.readonly) return false;
    if (d.deviceType) return d.deviceType === "disk";
    return !/\.iso$/i.test(d.source) && !/^(fd|sr)/.test(d.device ?? "");
  });
}

export function multiDiskError(name: string, count: number): string {
  return `VM ${name} has ${count} data disks, and a node restores only the first one: the others would be lost. `
    + "Detach the extra disks (or move this VM with a Proxmox Backup Server backup, which keeps them all), then try again. Nothing was changed.";
}

export function runningSourceError(kind: GuestKind, name: string): string {
  return `${label(kind)} ${name} is running: what it writes during the copy would be lost with the source. Shut it down first, or let the VDM do it (shutdownSource).`;
}

function insidePath(file: string, dir: string): boolean {
  const d = dir.replace(/\/+$/, "");
  return !!d && file.startsWith(`${d}/`);
}

/** Refusals that can be decided from the source guest alone, before any work. */
export function transferRefusal(req: Pick<GuestTransferRequest, "kind" | "name" | "targetName" | "deleteSource" | "shutdownSource" | "shared">, info: GuestInfo): string | null {
  if (req.kind === "vm") {
    if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,62}$/.test(req.targetName)) {
      return `A VM named "${req.targetName}" cannot be restored on a node: the name must start with a letter and hold only letters, digits, - and _. Rename it first.`;
    }
    const disks = dataDisks(info);
    if (disks.length > 1) return multiDiskError(req.name, disks.length);
    const wanted = req.shared ? `${req.shared.mountPath.replace(/\/+$/, "")}/${req.targetName}.qcow2` : null;
    if (wanted && disks.some((d) => d.source === wanted)) {
      return `The disk of ${req.name} is already on shared storage ${req.shared!.name} (${wanted}): the copy would have to replace it. Choose another storage or a direct copy.`;
    }
  }
  if (req.deleteSource && !req.shutdownSource && !isStopped(info.state)) return runningSourceError(req.kind, req.name);
  return null;
}

export async function transferGuest(req: GuestTransferRequest, deps: GuestTransferDeps): Promise<GuestTransferResult> {
  const { kind, name, targetName, source, target } = req;
  const { call } = deps;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
  const long = { timeoutMs: deps.longTimeoutMs };
  const read = (node: VdmNodeRow, guest: string) => call<GuestInfo>(node, base(kind, guest), { timeoutMs: 30_000, retries: 2 });
  const recovery: TransferRecovery = { phase: "preparing", kind, name, sourceNode: source.name, targetNode: target.name, restartSource: false };
  const phase = (next: TransferRecovery["phase"], patch: Partial<TransferRecovery> = {}) => {
    Object.assign(recovery, patch, { phase: next });
    deps.recovery({ ...recovery });
  };

  // ── 1. Checks, while everything is still untouched ─────────────────────────
  deps.progress(2, "Checking source and target...");
  let info = await read(source, name);
  const refusal = transferRefusal(req, info);
  if (refusal) throw new Error(refusal);
  const existing = await call<Array<{ name?: string }>>(target, `/api/internal/${kind === "vm" ? "vms" : "lxc"}`, { timeoutMs: 30_000, retries: 2 });
  if (existing.some((guest) => guest.name === targetName)) {
    throw new Error(`${label(kind)} ${targetName} already exists on ${target.name}: rename or remove it there first. Nothing was changed.`);
  }
  if (!req.shared) await checkTargetSpace(req, info, deps);

  const wasRunning = !isStopped(info.state);
  let stoppedByUs = false;
  let restored = false;
  let sourceBackup: { pool: string; filename: string } | null = null;
  let transit: { pool: string; path: string } | null = null;

  const startSource = async (): Promise<string> => {
    try {
      const now = await read(source, name).catch(() => null);
      if (now && !isStopped(now.state)) return ` ${label(kind)} ${name} is still running on ${source.name}.`;
      await call(source, `${base(kind, name)}/start`, { method: "POST", timeoutMs: 120_000 });
      return ` ${label(kind)} ${name} was started again on ${source.name}.`;
    } catch (error) {
      deps.log("error", `${label(kind)} ${name} could not be started again on ${source.name} after an interrupted migration: ${text(error)}`);
      return ` WARNING: ${name} is still shut down on ${source.name} (start failed: ${text(error)}).`;
    }
  };

  try {
    // ── 2. Freeze the source: nothing may be written after the copy starts ───
    if (req.deleteSource && wasRunning) {
      deps.progress(5, `Shutting ${name} down on ${source.name}...`);
      stoppedByUs = true;
      phase("stopping", { restartSource: true });
      await call(source, `${base(kind, name)}/${kind === "vm" ? "shutdown" : "stop"}`, { method: "POST", timeoutMs: 180_000 });
      for (let attempt = 0; ; attempt += 1) {
        info = await read(source, name);
        if (isStopped(info.state)) break;
        if (attempt >= 30) throw new Error(`${name} did not shut down`);
        await sleep(2_000);
      }
    }

    // ── 3. Copy ───────────────────────────────────────────────────────────────
    phase("copying");
    let sourcePath: string;
    let targetPoolName: string;
    if (req.shared) {
      deps.progress(10, `Mounting ${req.shared.name} on both nodes...`);
      const sourcePool = await deps.mountShared(source, req.shared.name);
      targetPoolName = await deps.mountShared(target, req.shared.name);
      deps.progress(20, "Creating backup on source node...");
      const backup = await runBackup(sourcePool);
      if (deps.onSharedBackup) await deps.onSharedBackup(backup);
      else sourceBackup = { pool: sourcePool, filename: backup.filename };
      sourcePath = `${req.shared.mountPath.replace(/\/+$/, "")}/backups/${backup.filename}`;
    } else {
      targetPoolName = req.targetPool ?? "local";
      const sourcePoolPath = await deps.poolPath(source, "local");
      const targetPoolPath = await deps.poolPath(target, targetPoolName);
      deps.progress(10, "Creating backup on source node (local pool)...");
      const backup = await runBackup("local");
      sourceBackup = { pool: "local", filename: backup.filename };
      const sourceFile = `${sourcePoolPath}/backups/${backup.filename}`;
      deps.progress(40, `Copying ${formatBytes(backup.sizeBytes)} to ${target.name}...`);
      const copied = await deps.transferFile(source, "local", sourceFile, target, targetPoolName, backup.filename);
      sourcePath = `${targetPoolPath}/backups/${copied.filename}`;
      transit = { pool: targetPoolName, path: sourcePath };
      if (req.deleteSource) {
        deps.progress(60, "Verifying the copy (checksum)...");
        await verifyChecksum(sourceFile, targetPoolName, sourcePath);
      }
    }

    // ── 4. Restore ────────────────────────────────────────────────────────────
    phase("restoring");
    deps.progress(65, `Restoring on ${target.name}...`);
    await call(target, `${base(kind, targetName)}/restore-backup`, {
      method: "POST", ...long,
      body: JSON.stringify({ sourcePath, storagePool: targetPoolName, name: targetName, ...await carriedSettings(info) }),
    });
    restored = true;
    deps.progress(85, "Checking the restored guest...");
    const copy = await read(target, targetName);
    if (kind === "vm") {
      const before = dataDisks(info).length;
      const after = dataDisks(copy);
      if (after.length < before) throw new Error(`The restored VM has ${after.length} data disk(s) instead of ${before}`);
    }

    if (!req.deleteSource) {
      phase("done");
      return { status: "completed", message: `${label(kind)} ${targetName} is ready on ${target.name}; the source on ${source.name} is unchanged`, sourceRetained: true };
    }

    // ── 5. Bring it up on the target, then — only then — remove the source ────
    if (stoppedByUs) {
      deps.progress(90, `Starting ${targetName} on ${target.name}...`);
      phase("starting");
      await call(target, `${base(kind, targetName)}/start`, { method: "POST", timeoutMs: 180_000 });
      await sleep(5_000);
      const state = (await read(target, targetName)).state;
      if (state !== "running") throw new Error(`${targetName} does not stay up on ${target.name} (state: ${state ?? "unknown"})`);
    }
    // From here the target is the live copy: the source must not come back.
    phase("deleting", { restartSource: false });
    const keepReason = await reasonToKeepSource(copy);
    if (keepReason) {
      return {
        status: "completed-with-warning", sourceRetained: true,
        message: `${label(kind)} ${name} is on ${target.name}; the source was kept (shut down) on ${source.name}`,
        warning: keepReason,
      };
    }
    deps.progress(95, `Removing ${name} from ${source.name}...`);
    try {
      await call(source, `${base(kind, name)}${kind === "vm" ? "?deleteDisks=true" : ""}`, { method: "DELETE", timeoutMs: 10 * 60_000 });
    } catch (error) {
      return {
        status: "completed-with-warning", sourceRetained: true,
        message: `${label(kind)} ${name} is on ${target.name}, but the source could not be removed from ${source.name}`,
        warning: text(error),
      };
    }
    phase("done");
    const kept = sourceBackup ? ` The backup used for the move is kept on ${source.name} (${sourceBackup.filename}); delete it once you have checked the guest.` : "";
    sourceBackup = null; // the last copy of the source: not ours to delete
    return { status: "completed", message: `Migration complete: ${name} is now on ${target.name}.${kept}`, sourceRetained: false };
  } catch (error) {
    let message = text(error);
    if (restored) message += ` — a restored copy named ${targetName} exists on ${target.name}: remove it before trying again.`;
    if (recovery.restartSource) {
      if (recovery.phase === "starting") {
        // Never two live copies of the same machine.
        await call(target, `${base(kind, targetName)}/${kind === "vm" ? "forceStop" : "stop"}`, { method: "POST", timeoutMs: 120_000 }).catch(() => { /* not running */ });
        const state = await read(target, targetName).then((guest) => guest.state, () => "unknown");
        if (!isStopped(state)) {
          throw new Error(`${message} WARNING: ${targetName} may be running on ${target.name}, so ${name} was left shut down on ${source.name}: check both nodes.`);
        }
      }
      message += await startSource();
    } else if (recovery.phase !== "deleting") {
      message += ` The source on ${source.name} is unchanged.`;
    }
    throw new Error(message);
  } finally {
    await cleanup();
  }

  async function runBackup(storagePool: string): Promise<{ filename: string; sizeBytes: number }> {
    return call(source, `${base(kind, name)}/backup`, {
      method: "POST", ...long,
      body: JSON.stringify({ storagePool, ...(kind === "vm" ? { format: "tar.gz" } : {}), compress: false }),
    });
  }

  async function verifyChecksum(sourceFile: string, targetPoolName: string, targetFile: string): Promise<void> {
    const checksum = (node: VdmNodeRow, pool: string, itemPath: string) => call<{ checksum: string }>(
      node, `/api/internal/storage/pools/${encodeURIComponent(pool)}/content/checksum`,
      { method: "POST", ...long, body: JSON.stringify({ itemPath }) },
    );
    let sums: Array<{ checksum: string }>;
    try {
      sums = await Promise.all([checksum(source, "local", sourceFile), checksum(target, targetPoolName, targetFile)]);
    } catch (error) {
      // Nodes older than the checksum route: the size was already compared.
      if (error instanceof NodeRequestError && error.statusCode === 404) return;
      throw error;
    }
    if (!sums[0].checksum || sums[0].checksum !== sums[1].checksum) throw new Error("The copy differs from the original (checksum mismatch)");
  }

  /**
   * Settings a node's restore does not take from the archive. Without them a
   * moved guest came back on the default NAT bridge, without its fixed address
   * and with autostart off.
   */
  async function carriedSettings(guest: GuestInfo): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    const bridge = kind === "vm" ? guest.networks?.[0]?.source : guest.bridge;
    if (bridge) {
      const bridges = await call<Array<{ name?: string }>>(target, "/api/internal/network/bridges").catch(() => []);
      if (Array.isArray(bridges) && bridges.some((b) => b.name === bridge)) out.bridge = bridge;
      else deps.log("warn", `${targetName}: bridge ${bridge} does not exist on ${target.name}, the default one is used — check its network`);
    }
    if (kind === "vm") {
      if (["vga", "virtio", "qxl"].includes(guest.videoModel ?? "")) out.videoModel = guest.videoModel;
      if (typeof guest.qemuAgentEnabled === "boolean") out.qemuAgentEnabled = guest.qemuAgentEnabled;
    }
    if (!req.deleteSource) return out; // a copy next to its source: no autostart, no duplicate address
    if (guest.autostart === true) out.autostart = true;
    // A stopped container reports its configured (fixed) address, with its prefix.
    if (kind === "lxc" && guest.ipAddress?.includes("/")) {
      out.ipv4 = guest.ipAddress;
      if (guest.gateway) out.ipv4Gateway = guest.gateway;
    }
    if (kind === "lxc" && Array.isArray(guest.dns)) out.dnsServers = guest.dns.filter((d) => typeof d === "string");
    return out;
  }

  /** Last look before the only irreversible step. */
  async function reasonToKeepSource(copy: GuestInfo): Promise<string | null> {
    const now = await read(source, name).catch((error: unknown) => ({ state: undefined, error: text(error) }) as GuestInfo & { error?: string });
    if (!isStopped(now.state)) {
      return `${name} is not shut down any more on ${source.name} (state: ${now.state ?? "unknown"}): it may hold newer data than the copy. Compare them, then delete the one you do not need.`;
    }
    if (kind !== "vm") return null;
    if (info.tpmEnabled) {
      return `${name} has a TPM, whose content cannot be moved: a guest that seals keys in it (BitLocker…) will ask for its recovery key. Check that it starts on ${target.name} before deleting the source.`;
    }
    const targetFiles = new Set(dataDisks(copy).map((d) => d.source));
    const same = dataDisks(info).find((d) => targetFiles.has(d.source) && (req.sharedMountPaths ?? []).some((mount) => insidePath(d.source!, mount)));
    if (same) return `The source and the copy use the same file on a shared storage (${same.source}): deleting the source would destroy both.`;
    return null;
  }

  async function cleanup(): Promise<void> {
    if (transit) {
      await call(target, `/api/internal/storage/pools/${encodeURIComponent(transit.pool)}/content/delete`, { method: "POST", timeoutMs: 120_000, body: JSON.stringify({ itemPath: transit.path }) })
        .catch((error: unknown) => deps.log("warn", `Temporary file ${transit!.path} left on ${target.name}: ${text(error)}`));
    }
    if (sourceBackup) {
      try {
        const rows = await call<Array<{ id: string; filename: string }>>(source, `/api/internal/backups?resourceType=${kind}&resourceName=${encodeURIComponent(name)}`);
        const row = rows.find((r) => r.filename === sourceBackup!.filename);
        const id = String(row?.id ?? "").split(":").pop();
        if (id) await call(source, `/api/internal/backups/${encodeURIComponent(id)}`, { method: "DELETE", timeoutMs: 120_000 });
      } catch (error) {
        deps.log("warn", `Temporary backup ${sourceBackup.filename} left on ${source.name}: ${text(error)}`);
      }
    }
  }
}

export interface ContainerTransferRequest {
  id: string;
  targetName: string;
  source: VdmNodeRow;
  target: VdmNodeRow;
  sharedStorageName?: string;
  targetPool?: string;
  deleteSource: boolean;
  shutdownSource: boolean;
}

const dockerPath = (id: string) => `/api/internal/docker/containers/${encodeURIComponent(id)}`;

/**
 * Docker counterpart of transferGuest. The node refuses containers with
 * volumes or bind mounts, so the writable layer is all there is to copy: it
 * must not change after the export when the source is going to be deleted.
 */
export async function transferContainer(
  req: ContainerTransferRequest,
  deps: Pick<GuestTransferDeps, "call" | "transferFile" | "mountShared" | "progress" | "log" | "longTimeoutMs" | "sleep">,
): Promise<GuestTransferResult & { targetId: string }> {
  const { source, target, id, targetName } = req;
  const { call } = deps;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
  const inspect = (node: VdmNodeRow, ref: string) => call<{ state?: string; name?: string }>(node, `${dockerPath(ref)}/details`, { timeoutMs: 30_000, retries: 2 });
  const isUp = (state: string | undefined) => state === "running" || state === "paused" || state === "restarting";

  deps.progress(2, "Checking source and target...");
  const wasUp = isUp((await inspect(source, id)).state);
  if (req.deleteSource && wasUp && !req.shutdownSource) throw new Error(`Container ${targetName} is running: what it writes during the copy would be lost with the source. Stop it first, or let the VDM do it (shutdownSource).`);
  const existing = await call<Array<{ name?: string }>>(target, "/api/internal/docker/containers", { timeoutMs: 30_000, retries: 2 });
  if (existing.some((c) => (c.name ?? "").replace(/^\//, "") === targetName)) throw new Error(`A container named ${targetName} already exists on ${target.name}. Nothing was changed.`);

  const archives: Array<{ node: VdmNodeRow; pool: string; path: string }> = [];
  let stoppedByUs = false;
  let importedId: string | null = null;
  try {
    const sourcePool = req.sharedStorageName ? await deps.mountShared(source, req.sharedStorageName) : "local";
    const targetPool = req.sharedStorageName ? await deps.mountShared(target, req.sharedStorageName) : req.targetPool ?? "local";
    if (req.deleteSource && wasUp) {
      deps.progress(8, `Stopping the container on ${source.name}...`);
      stoppedByUs = true;
      await call(source, `${dockerPath(id)}/stop`, { method: "POST", timeoutMs: 120_000 });
    }
    deps.progress(15, "Capturing Docker writable layer and configuration...");
    const exported = await call<{ filename: string; imageRef: string; manifest: Record<string, unknown>; archivePath: string }>(source, `${dockerPath(id)}/migration-export`, {
      method: "POST", timeoutMs: deps.longTimeoutMs, body: JSON.stringify({ storagePool: sourcePool, targetName }),
    });
    archives.push({ node: source, pool: sourcePool, path: exported.archivePath });
    if (!req.sharedStorageName) {
      deps.progress(45, "Streaming Docker image bundle to target node...");
      await deps.transferFile(source, sourcePool, exported.archivePath, target, targetPool, exported.filename);
      const targetDir = (await call<Array<{ name: string; path?: string }>>(target, "/api/internal/storage/pools")).find((p) => p.name === targetPool)?.path;
      if (targetDir) archives.push({ node: target, pool: targetPool, path: `${targetDir}/backups/${exported.filename}` });
    }
    deps.progress(70, "Importing and recreating Docker container on target node...");
    const imported = await call<{ id: string }>(target, "/api/internal/docker/migration-import", {
      method: "POST", timeoutMs: deps.longTimeoutMs,
      body: JSON.stringify({ storagePool: targetPool, filename: exported.filename, imageRef: exported.imageRef, manifest: exported.manifest }),
    });
    importedId = imported.id;
    if (stoppedByUs) {
      deps.progress(85, `Starting ${targetName} on ${target.name}...`);
      await call(target, `${dockerPath(imported.id)}/start`, { method: "POST", timeoutMs: 120_000 });
      await sleep(3_000);
    }
    const copy = await inspect(target, imported.id);
    if (stoppedByUs && copy.state !== "running") throw new Error(`${targetName} does not stay up on ${target.name} (state: ${copy.state ?? "unknown"})`);
    if (!req.deleteSource) return { status: "completed", message: `Duplication complete: ${targetName} on ${target.name}`, sourceRetained: true, targetId: imported.id };

    // The copy is live: whatever happens now, the source must not be started again.
    stoppedByUs = false;
    const retained = (warning: string) => ({ status: "completed-with-warning" as const, message: `${targetName} is on ${target.name}; the source was kept on ${source.name}`, warning, sourceRetained: true, targetId: imported.id });
    try {
      if (isUp((await inspect(source, id)).state)) return retained(`The source runs again on ${source.name}: it may hold newer data than the copy. Compare them before deleting one.`);
      deps.progress(92, "Removing source Docker container...");
      await call(source, dockerPath(id), { method: "DELETE", timeoutMs: 120_000 });
    } catch (error) {
      return retained(text(error));
    }
    return { status: "completed", message: `Migration complete: ${targetName} on ${target.name}`, sourceRetained: false, targetId: imported.id };
  } catch (error) {
    let message = text(error);
    if (stoppedByUs) {
      if (importedId) await call(target, `${dockerPath(importedId)}/stop`, { method: "POST", timeoutMs: 120_000 }).catch(() => { /* not running */ });
      message += await call(source, `${dockerPath(id)}/start`, { method: "POST", timeoutMs: 120_000 }).then(
        () => ` The container was started again on ${source.name}.`,
        (e: unknown) => ` WARNING: the container is still stopped on ${source.name} (start failed: ${text(e)}).`,
      );
    }
    if (importedId) message += ` A copy named ${targetName} exists on ${target.name}: remove it before trying again.`;
    throw new Error(message);
  } finally {
    for (const file of archives) {
      await call(file.node, `/api/internal/storage/pools/${encodeURIComponent(file.pool)}/content/delete`, { method: "POST", timeoutMs: 120_000, body: JSON.stringify({ itemPath: file.path }) })
        .catch((error: unknown) => deps.log("warn", `Temporary archive ${file.path} left on ${file.node.name}: ${text(error)}`));
    }
  }
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "the backup";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const power = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / 1024 ** power).toFixed(power > 1 ? 1 : 0)} ${units[power]}`;
}

async function checkTargetSpace(req: GuestTransferRequest, info: GuestInfo, deps: GuestTransferDeps): Promise<void> {
  const needed = dataDisks(info).reduce((sum, d) => sum + (d.sizeBytes ?? 0), 0);
  if (needed <= 0) return;
  const poolName = req.targetPool ?? "local";
  const pools = await deps.call<Array<{ name: string; freeBytes?: number }>>(req.target, "/api/internal/storage/pools");
  const free = pools.find((p) => p.name === poolName)?.freeBytes ?? 0;
  if (free > 0 && free < needed) {
    throw new Error(`Not enough space in pool ${poolName} on ${req.target.name}: ${formatBytes(needed)} needed, ${formatBytes(free)} free. Nothing was changed.`);
  }
}

/**
 * After a VDM restart in the middle of a move: start the source again when the
 * VDM had shut it down and the target copy is not the live one.
 * Returns what was done, for the task and the log.
 */
export async function recoverInterruptedTransfer(
  data: TransferRecovery,
  nodes: { source?: VdmNodeRow; target?: VdmNodeRow },
  call: GuestTransferDeps["call"],
): Promise<string> {
  if (!data.restartSource) return "Interrupted by a VDM restart: check the guest on both nodes before deleting anything.";
  if (!nodes.source) return `Interrupted by a VDM restart: ${data.name} was shut down on ${data.sourceNode}, which is not registered any more.`;
  if (nodes.target) {
    // Unknown is not "stopped": two live copies would be worse than none.
    const guests = await call<Array<{ name?: string; state?: string }>>(nodes.target, `/api/internal/${data.kind === "vm" ? "vms" : "lxc"}`, { timeoutMs: 30_000, retries: 1 });
    const copy = guests.find((guest) => guest.name === data.name);
    if (copy && !isStopped(copy.state)) {
      return `Interrupted by a VDM restart: ${data.name} already runs on ${data.targetNode}; the source is shut down on ${data.sourceNode}. Check the copy, then delete the source.`;
    }
  }
  await call(nodes.source, `${base(data.kind, data.name)}/start`, { method: "POST", timeoutMs: 120_000 });
  return `Interrupted by a VDM restart: nothing was deleted, ${data.name} was started again on ${data.sourceNode}. A partial copy may be left on ${data.targetNode}.`;
}
