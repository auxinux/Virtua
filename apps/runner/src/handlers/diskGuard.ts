/**
 * What a disk is used for, asked right before anything destructive (format,
 * wipe, partition, RAID). "Not mounted" is not enough: a member of an array
 * that is not mounted, a ZFS disk, a disk handed to a virtual machine or the
 * unmounted disk of a storage pool all look free to findmnt.
 */
import { execFile } from "child_process";
import { constants } from "fs";
import * as fs from "fs/promises";
import * as path from "path";
import { promisify } from "util";
import { parseFstab } from "./storageFstab";
import { listDomainNames, virshBatch } from "./virshCli";

const execFileAsync = promisify(execFile);

export interface BlockNode {
  name: string;
  path: string;
  type: string;
  size?: number | string | null;
  model?: string | null;
  vendor?: string | null;
  serial?: string | null;
  /** Boolean since util-linux 2.33, "0"/"1" before. */
  rota?: boolean | string | null;
  fstype?: string | null;
  pttype?: string | null;
  label?: string | null;
  uuid?: string | null;
  partuuid?: string | null;
  pkname?: string | null;
  mountpoint?: string | null;
  children?: BlockNode[];
}

const COLUMNS = "NAME,PATH,TYPE,SIZE,MODEL,VENDOR,SERIAL,ROTA,FSTYPE,PTTYPE,LABEL,UUID,PARTUUID,PKNAME,MOUNTPOINT";

/** The device (or every device) with its partitions and what is built on them. */
export async function blockTree(device?: string): Promise<BlockNode[]> {
  const { stdout } = await execFileAsync("lsblk", ["--json", "-b", "-o", COLUMNS, ...(device ? [device] : [])], { timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
  return (JSON.parse(stdout) as { blockdevices?: BlockNode[] }).blockdevices ?? [];
}

export function flatten(nodes: BlockNode[]): BlockNode[] {
  return nodes.flatMap((node) => [node, ...flatten(node.children ?? [])]);
}

/** Existing content a destructive command would lose, or null for a blank device. */
export function existingContent(node: BlockNode): string | null {
  if (node.fstype) return node.fstype;
  // For a partition PTTYPE describes the disk it is on.
  if (node.type !== "part" && node.pttype) return `${node.pttype} partition table`;
  if (node.children?.length) return "partitions";
  return null;
}

export interface DeviceUsers {
  fstab: string;
  /** Block devices given to virtual machines and containers, by resolved path. */
  guests: Map<string, string>;
}

/** Why the device may not be touched, or null. Pure part of assertDeviceFree(). */
export function deviceConflict(root: BlockNode, users: DeviceUsers): string | null {
  const nodes = flatten([root]);
  for (const node of nodes) {
    if (node.mountpoint) return `still in use (${node.name} → ${node.mountpoint}). Unmount it first`;
  }
  const holder = nodes.find((node) => node !== root && node.type !== "part");
  if (holder) {
    return holder.type.startsWith("raid") || holder.type === "linear"
      ? `it belongs to the RAID array ${holder.path}. Stop the array first`
      : `it is used by ${holder.path} (${holder.type})`;
  }

  // A whole disk given to a guest covers its partitions too.
  const names = [...nodes.map((node) => node.path), ...(root.pkname ? [`/dev/${root.pkname}`] : [])];
  for (const name of names) {
    const guest = users.guests.get(name);
    if (guest) return `${name} is a disk of ${guest}. Detach it first`;
  }

  for (const line of parseFstab(users.fstab)) {
    const [source, target] = line.fields ?? [];
    if (!source || !target) continue;
    const used = nodes.find((node) => (
      source === node.path || (node.uuid && source === `UUID=${node.uuid}`)
      || (node.label && source === `LABEL=${node.label}`) || (node.partuuid && source === `PARTUUID=${node.partuuid}`)
    ));
    if (used) return `${used.path} is mounted on ${target} at every boot (/etc/fstab). Delete that storage pool or the fstab entry first`;
  }
  return null;
}

/** Block devices of the virtual machines and containers, running or not. */
export async function guestBlockDevices(): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const add = async (device: string, owner: string) => {
    found.set(device, owner);
    found.set(await fs.realpath(device).catch(() => device), owner);
  };
  const names = await listDomainNames().catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return []; // no libvirt on this host
    throw new Error(`Cannot check whether a virtual machine uses this disk: ${error.message}`);
  });
  const xmls = await virshBatch(names.map((name) => ["dumpxml", name]));
  for (const [i, xml] of xmls.entries()) {
    for (const m of xml.matchAll(/<source\b[^>]*\bdev=(?:'([^']+)'|"([^"]+)")/g)) {
      const device = m[1] ?? m[2];
      if (device.startsWith("/dev/")) await add(device, `the virtual machine '${names[i]}'`);
    }
  }
  const lxcDir = process.env.LXC_DIR ?? "/var/lib/lxc";
  for (const name of await fs.readdir(lxcDir).catch(() => [] as string[])) {
    const config = await fs.readFile(path.join(lxcDir, name, "config"), "utf8").catch(() => "");
    for (const m of config.matchAll(/^\s*lxc\.(?:rootfs\.path|mount\.entry)\s*=\s*(?:\w+:)?(\/dev\/\S+)/gm)) await add(m[1], `the container '${name}'`);
  }
  return found;
}

/**
 * The kernel refuses an exclusive open of a device something holds: a mount
 * (in any namespace), RAID, LVM, swap — and ZFS, which nothing else reports.
 */
async function isClaimed(device: string): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await (await fs.open(device, constants.O_RDONLY | constants.O_EXCL)).close();
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EBUSY") return false;
    }
    // Another tool may be probing it for an instant.
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return true;
}

const BLOCK_TYPES = new Set(["disk", "part", "lvm", "crypt", "mpath", "linear"]);

/** The device, once it is certain that nothing uses it. Throws otherwise, including when it cannot tell. */
export async function assertDeviceFree(device: string): Promise<BlockNode> {
  const [node] = await blockTree(device).catch((error) => {
    throw new Error(`Cannot inspect ${device}: ${error instanceof Error ? error.message : String(error)}`);
  });
  if (!node || !(BLOCK_TYPES.has(node.type) || /^raid\d+$/.test(node.type))) {
    throw new Error(`Refusing to operate on ${device}: not a disk or partition (type=${node?.type ?? "unknown"})`);
  }
  const conflict = deviceConflict(node, {
    fstab: await fs.readFile(process.env.VIRTUA_FSTAB ?? "/etc/fstab", "utf8").catch(() => ""),
    guests: await guestBlockDevices(),
  }) ?? (await isClaimed(device) ? "the system is using it (mount, RAID, LVM, ZFS or swap)" : null);
  if (conflict) throw new Error(`Refusing to operate on ${device}: ${conflict}.`);
  return node;
}
