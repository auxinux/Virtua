import { execFile } from "child_process";
import { promisify } from "util";
import * as fs from "fs/promises";
import { runnerTmpFile } from "./privateTmp.js";
import { bridgeDeletionBlocker, defaultRouteDevsFromIpJson, globalAddressesFromIpJson } from "./bridgeGuard.js";
import * as path from "path";
import { createHash } from "crypto";
import { writeFileAtomic } from "./atomicFile";
import { handleFirewall } from "./firewall";
import { withKeyedLock } from "./guestOps";
import { disableUplinkStanzas, restoreUplinkStanzas } from "./ifupdownUplink";
import { ReadCache } from "./readCache";
import { listDomainNames, virsh, virshBatch } from "./virshCli";

const execFileAsync = promisify(execFile);
const ETC = process.env.VIRTUA_ETC_DIR ?? "/etc";
const INTERFACES_FILE = `${ETC}/network/interfaces`;
const INTERFACES_DIR = `${ETC}/network/interfaces.d`;
const BRIDGE_CONFIG_PREFIX = "auxinuxvirtual-bridge-";

function validateIfName(value: unknown, field: string): string {
  if (typeof value !== "string") throw new Error(`Invalid ${field}: must be a string`);
  const trimmed = value.trim();
  // Linux interface names: 1-15 chars, alphanumeric + _ -, must not start with dot/number
  if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,14}$/.test(trimmed)) {
    throw new Error(`Invalid ${field}: must be 1-15 alphanumeric/underscore/hyphen chars starting with a letter`);
  }
  return trimmed;
}

function validateOptionalIfName(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  return validateIfName(value, field);
}

function validateMtu(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  const num = Number(value);
  if (!Number.isInteger(num) || num < 68 || num > 65535) {
    throw new Error("Invalid MTU: must be an integer between 68 and 65535");
  }
  return num;
}

function validateIpv4Cidr(value: string | undefined, field: string): string | undefined {
  if (!value) return undefined;
  if (!/^(?:(?:25[0-5]|2[0-4]\d|[01]?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d?\d)(?:\/(?:[0-9]|[12]\d|3[0-2]))?$/.test(value)) {
    throw new Error(`Invalid ${field}: must be a valid IPv4 address (optionally with /CIDR)`);
  }
  return value;
}

function validateIpv4(value: string | undefined, field: string): string | undefined {
  if (!value) return undefined;
  if (!/^(?:(?:25[0-5]|2[0-4]\d|[01]?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d?\d)$/.test(value)) {
    throw new Error(`Invalid ${field}: must be a valid IPv4 address`);
  }
  return value;
}

const reads = new ReadCache();
const READ_TTL_MS = 1500;

export async function handleNetwork(action: string, params: unknown): Promise<unknown> {
  const p = (params ?? {}) as Record<string, unknown>;
  // Every firewall action: a list here once left out the automatic bans of
  // failed logins, which were all refused as unknown.
  if (action.startsWith("network_firewall_")) return handleFirewall(action, p);
  switch (action) {
    case "network_bridges_list": return reads.get("bridges", READ_TTL_MS, () => listBridges().catch(() => []));
    case "network_nat_list": return reads.get("nat", READ_TTL_MS, () => listVirtualNetworks().catch(() => []));
    case "network_interfaces_list": return reads.get("interfaces", READ_TTL_MS, listInterfaces);
  }
  reads.invalidate();
  try {
    // One change at a time: two migrations of the same card would each restore
    // what the other one half did.
    return await withKeyedLock("network", async () => {
      switch (action) {
        case "network_bridge_create": return createBridge(p);
        // `protectedAddresses` (optional): addresses the API is reached on (e.g.
        // the request socket's local address) — a bridge carrying one is never deleted.
        case "network_bridge_delete": return deleteBridge(p.name as string, p.protectedAddresses);
        case "network_nat_create": return createVirtualNetwork(p);
        case "network_nat_delete": return deleteVirtualNetwork(p.name);
        default: throw new Error(`Unknown network action: ${action}`);
      }
    });
  } finally {
    reads.invalidate();
  }
}

interface IpAddrEntry {
  ifname: string;
  flags: string[];
  address: string;
  mtu: number;
  master?: string;
  addr_info?: Array<{ family: string; local: string; prefixlen: number }>;
}

async function ipJson<T>(...args: string[]): Promise<T> {
  const { stdout } = await execFileAsync("ip", ["-j", ...args], { timeout: 15_000, maxBuffer: 32 * 1024 * 1024 });
  return JSON.parse(stdout.trim() || "[]") as T;
}

async function listBridges() {
  const [links, routes] = await Promise.all([
    ipJson<IpAddrEntry[]>("addr", "show"),
    ipJson<Array<{ gateway?: string; dev?: string }>>("route", "show", "default").catch(() => []),
  ]);
  const isBridge = await Promise.all(links.map((link) => fs.access(`/sys/class/net/${link.ifname}/bridge`).then(() => true, () => false)));
  return Promise.all(links.filter((_, i) => isBridge[i]).map(async (bridge) => {
    const firstIpv4 = (bridge.addr_info ?? []).find((entry) => entry.family === "inet");
    const members = links.filter((link) => link.master === bridge.ifname).map((link) => link.ifname);
    const stpEnabled = await fs.readFile(`/sys/class/net/${bridge.ifname}/bridge/stp_state`, "utf8")
      .then((value) => value.trim() === "1")
      .catch(() => false);
    const persisted = await readBridgeConfig(bridge.ifname);
    const uplinkInterface = persisted?.uplinkInterface ?? members.find((member) => !isGuestPort(member));

    return {
      name: bridge.ifname,
      state: bridge.flags.includes("UP") ? "up" : "down",
      ipAddress: firstIpv4 ? `${firstIpv4.local}/${firstIpv4.prefixlen}` : undefined,
      gateway: routes.find((route) => route.dev === bridge.ifname)?.gateway,
      macAddress: bridge.address,
      interfaces: members,
      uplinkInterface,
      hostIpMode: persisted?.hostIpMode ?? inferHostIpMode(Boolean(firstIpv4), uplinkInterface),
      stpEnabled,
      mtu: bridge.mtu,
      persistent: Boolean(persisted) || await isPersistedNatively(bridge.ifname),
    };
  }));
}

/** Host side of the network card of a virtual machine or container. */
function isGuestPort(name: string): boolean {
  return /^(vnet|tap|veth|macvtap|fwpr)/.test(name);
}

async function isPersistedNatively(name: string): Promise<boolean> {
  for (const file of [`${NETWORKD_DIR}/10-${name}.netdev`, `${NETPLAN_DIR}/90-auxinux-${name}.yaml`]) {
    if (await fs.access(file).then(() => true, () => false)) return true;
  }
  return false;
}

type HostIpMode = "none" | "dhcp" | "static" | "copy";

function bridgeConfigPath(name: string) {
  return path.join(INTERFACES_DIR, `${BRIDGE_CONFIG_PREFIX}${name}.cfg`);
}

function inferHostIpMode(hasIp: boolean, uplinkInterface?: string) {
  if (!uplinkInterface) return hasIp ? "static" : "none";
  return hasIp ? "unknown" : "none";
}

async function readBridgeConfig(name: string) {
  const file = bridgeConfigPath(name);
  const raw = await fs.readFile(file, "utf8").catch(() => null);
  if (!raw) return null;
  return {
    uplinkInterface: raw.match(/^\s*bridge_ports\s+(?!none\b)(\S+)/m)?.[1],
    hostIpMode: (raw.match(/^\s*#\s*AUXINUX_HOST_IP_MODE=(.+)$/m)?.[1]?.trim() as HostIpMode | undefined) ?? undefined,
  };
}

async function getInterfaceIPv4(name: string) {
  const { stdout } = await execFileAsync("ip", ["-j", "addr", "show", "dev", name]);
  const data = JSON.parse(stdout) as Array<{ addr_info?: Array<{ family: string; local: string; prefixlen: number }> }>;
  return (data[0]?.addr_info ?? [])
    .filter((entry) => entry.family === "inet")
    .map((entry) => `${entry.local}/${entry.prefixlen}`);
}

async function getDefaultGateway(dev: string) {
  const { stdout } = await execFileAsync("ip", ["route", "show", "default", "dev", dev]).catch(() => ({ stdout: "" }));
  return stdout.match(/default via (\S+)/)?.[1];
}

function ipv4ToInt(ip: string): number {
  const parts = ip.split(".").map((n) => parseInt(n, 10));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return NaN;
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

/** True when the gateway lives inside the CIDR's subnet (i.e. it is the address's "primary" network). */
function cidrContainsGateway(cidr: string, gateway: string): boolean {
  const [ip, prefixStr] = cidr.split("/");
  const prefix = parseInt(prefixStr ?? "32", 10);
  if (!Number.isFinite(prefix) || prefix < 0 || prefix > 32) return false;
  if (prefix === 0) return true;
  if (prefix >= 31) return false; // /31, /32 can't contain a distinct gateway
  const a = ipv4ToInt(ip);
  const g = ipv4ToInt(gateway);
  if (Number.isNaN(a) || Number.isNaN(g)) return false;
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  return (a & mask) === (g & mask);
}

/**
 * Pick the host's PRIMARY address to migrate onto the bridge. On OVH/cloud the
 * primary IP is the one whose subnet contains the default gateway (e.g. a /24);
 * additional "failover" IPs are /32s meant to be assigned to guests, so they
 * must NOT be re-pinned on the host bridge — we leave them free. Returns the
 * primary address(es) to keep on the bridge and the ones we intentionally drop.
 */
function selectPrimaryAddresses(addresses: string[], gateway?: string): { primary: string[]; freed: string[] } {
  if (addresses.length <= 1 || !gateway) return { primary: addresses, freed: [] };
  const primary = addresses.filter((a) => cidrContainsGateway(a, gateway));
  if (primary.length === 0) return { primary: addresses, freed: [] }; // can't tell → keep all (safe)
  const freed = addresses.filter((a) => !primary.includes(a));
  return { primary, freed };
}

/** Returns an interface's current MAC (link/ether) address, or undefined. */
async function getInterfaceMac(name: string): Promise<string | undefined> {
  const { stdout } = await execFileAsync("ip", ["-j", "link", "show", "dev", name]).catch(() => ({ stdout: "" }));
  try {
    const data = JSON.parse(stdout) as Array<{ address?: string }>;
    const mac = data[0]?.address;
    // Ignore all-zero / empty MACs.
    return mac && mac !== "00:00:00:00:00:00" ? mac : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Announce the given IP on the wire so the upstream switch/gateway updates its
 * MAC↔port mapping immediately. This is essential on OVH/cloud hosts: after the
 * host IP moves onto the bridge, the gateway keeps the stale ARP entry pointing
 * at the old port until it ages out (often 30-60s) — during which the host is
 * unreachable and our connectivity check would wrongly roll the bridge back.
 * Sending a gratuitous ARP fixes the mapping in well under a second.
 */
async function announceGratuitousArp(dev: string, ...ipCidrs: Array<string | undefined>) {
  // Clear any stale local neighbour entries first.
  await execFileAsync("ip", ["neigh", "flush", "dev", dev]).catch(() => {});
  for (const cidr of ipCidrs) {
    if (!cidr) continue;
    const ip = cidr.split("/")[0];
    if (!ip) continue;
    // -U = unsolicited/gratuitous ARP, -c 3 = three announcements, -I = interface.
    // arping (iputils) — best-effort; absence of the tool must not break bridging.
    await execFileAsync("arping", ["-U", "-c", "3", "-w", "2", "-I", dev, ip]).catch(() => {});
  }
}

async function assertInterfaceExists(name: string) {
  try {
    await execFileAsync("ip", ["link", "show", "dev", name]);
  } catch {
    throw new Error(`Interface ${name} does not exist`);
  }
}

/** Returns the interface that currently carries the system default route, if any. */
async function getDefaultRouteInterface(): Promise<string | undefined> {
  const { stdout } = await execFileAsync("ip", ["route", "show", "default"]).catch(() => ({ stdout: "" }));
  return stdout.match(/\bdev\s+(\S+)/)?.[1];
}

const NETWORKD_DIR = `${ETC}/systemd/network`;
const NETPLAN_DIR = `${ETC}/netplan`;

type NetworkManager = "ifupdown" | "systemd-networkd" | "netplan" | "networkmanager" | "cloud-init" | "unknown";

/**
 * Detect which subsystem actually manages the host networking. Persisting an
 * ifupdown bridge config on a systemd-networkd/cloud-init host means the config
 * is ignored on reboot (bridge vanishes) or both stacks fight over the NIC and
 * the public IP goes unreachable. We must write the NATIVE format instead.
 */
async function detectNetworkManager(): Promise<NetworkManager> {
  const isActive = async (unit: string) =>
    execFileAsync("systemctl", ["is-active", unit]).then(() => true).catch(() => false);
  const isEnabled = async (unit: string) =>
    execFileAsync("systemctl", ["is-enabled", unit]).then(() => true).catch(() => false);
  const hasFiles = async (extension: RegExp, ...dirs: string[]) => {
    for (const dir of dirs) if ((await fs.readdir(dir).catch(() => [] as string[])).some((name) => extension.test(name))) return true;
    return false;
  };

  // Netplan FIRST: on cloud/OVH hosts (and Ubuntu Server) netplan is the source of
  // truth and REGENERATES the systemd-networkd / NetworkManager backend config on
  // EVERY boot. Writing raw networkd or ifupdown there is silently overwritten on
  // reboot (the classic "bridge had no uplink after reboot, server offline" bug).
  // So if netplan owns the box, we must write netplan — even though networkd renders it.
  if ((await commandExists("netplan")) && (await hasFiles(/\.ya?ml$/, NETPLAN_DIR))) {
    return "netplan";
  }
  // Pure systemd-networkd (no netplan layer above it).
  if ((await isEnabled("systemd-networkd.service")) || (await isActive("systemd-networkd.service"))) {
    if (await hasFiles(/\.network$/, NETWORKD_DIR, "/run/systemd/network")) return "systemd-networkd";
  }
  // NetworkManager (typical home/desktop Linux: Ubuntu desktop, Fedora, …).
  if ((await isActive("NetworkManager.service")) || (await isEnabled("NetworkManager.service"))) {
    return "networkmanager";
  }
  // Classic Debian ifupdown.
  const contents = await Promise.all((await ifupdownFiles()).map((file) => fs.readFile(file, "utf8").catch(() => "")));
  const hasIfupdown = contents.some((content) => /^\s*(auto|iface|allow-hotplug)\s/m.test(content));
  if (hasIfupdown) return "ifupdown";
  return "unknown";
}

async function commandExists(name: string): Promise<boolean> {
  for (const dir of (process.env.PATH ?? "").split(":").filter(Boolean)) {
    if (await fs.access(path.join(dir, name), fs.constants.X_OK).then(() => true, () => false)) return true;
  }
  return false;
}

/** Whether cloud-init is present on the host (so we know to neutralize its network regen). */
async function cloudInitPresent(): Promise<boolean> {
  return (await fs.access(`${ETC}/cloud/cloud.cfg`).then(() => true, () => false)) && commandExists("cloud-init");
}

/** True when the interface's primary IPv4 is a DHCP lease (kernel "dynamic" flag). */
async function interfaceIsDhcp(name: string): Promise<boolean> {
  const { stdout } = await execFileAsync("ip", ["-o", "-4", "addr", "show", "dev", name, "scope", "global"]).catch(() => ({ stdout: "" }));
  return /\bdynamic\b/.test(stdout);
}

/**
 * Capture the host's CURRENT DNS servers BEFORE we migrate the IP. On a DHCP
 * host the resolvers came with the lease on the uplink; once we move the IP onto
 * the bridge that lease is gone and the host loses DNS ("can't ping domains").
 * We grab them here so we can re-apply them on the bridge.
 */
async function captureDnsServers(): Promise<string[]> {
  const servers = new Set<string>();
  // systemd-resolved (most Debian 13 / cloud hosts).
  const status = await execFileAsync("resolvectl", ["status"]).then((r) => r.stdout).catch(() => "");
  for (const m of status.matchAll(/Current DNS Server:\s*([0-9.]+)/g)) servers.add(m[1]);
  for (const m of status.matchAll(/DNS Servers:\s*([0-9.\s]+)/g)) {
    for (const ip of m[1].trim().split(/\s+/)) if (/^[0-9.]+$/.test(ip)) servers.add(ip);
  }
  // Fallback: /etc/resolv.conf (skip the resolved stub 127.0.0.53).
  if (servers.size === 0) {
    const resolv = await fs.readFile("/etc/resolv.conf", "utf8").catch(() => "");
    for (const m of resolv.matchAll(/^\s*nameserver\s+([0-9.]+)/gm)) {
      if (m[1] !== "127.0.0.53") servers.add(m[1]);
    }
  }
  return [...servers];
}

/**
 * Keep DNS working on the freshly-bridged host. Uses systemd-resolved per-link
 * DNS when available (doesn't clobber a resolv.conf symlink); always falls back
 * to public resolvers so the host is NEVER left unable to resolve names.
 */
async function applyLiveDns(dev: string, servers: string[]): Promise<void> {
  const list = servers.length ? servers : ["1.1.1.1", "9.9.9.9"];
  const hasResolvectl = await commandExists("resolvectl");
  if (hasResolvectl) {
    await execFileAsync("resolvectl", ["dns", dev, ...list]).catch(() => {});
    await execFileAsync("resolvectl", ["domain", dev, "~."]).catch(() => {});
  }
  // If resolv.conf is a regular file (not the resolved stub symlink) and has no
  // usable nameserver, write a fallback so resolution works immediately.
  try {
    const st = await fs.lstat("/etc/resolv.conf");
    if (!st.isSymbolicLink()) {
      const current = await fs.readFile("/etc/resolv.conf", "utf8").catch(() => "");
      const hasUsable = /^\s*nameserver\s+(?!127\.0\.0\.53)[0-9.]+/m.test(current);
      if (!hasUsable) {
        await writeFileAtomic("/etc/resolv.conf", list.map((s) => `nameserver ${s}`).join("\n") + "\n");
      }
    }
  } catch {}
}

/**
 * Stop cloud-init from regenerating network config on boot once AuxiNux manages
 * the bridge — otherwise it can overwrite our config and strand the host.
 */
async function disableCloudInitNetwork(): Promise<void> {
  await fs.mkdir(`${ETC}/cloud/cloud.cfg.d`, { recursive: true }).catch(() => {});
  await writeFileAtomic(
    `${ETC}/cloud/cloud.cfg.d/99-auxinux-disable-network.cfg`,
    "# Managed by AuxiNux Virtua — bridge is managed by the host network stack\nnetwork: {config: disabled}\n",
  ).catch(() => {});
}

/**
 * Anti-lockout guard. Enslaving the interface that carries the host's default
 * route into a bridge WITHOUT migrating its IP (hostIpMode "none") removes the
 * host's connectivity — this is the classic "created a bridge and the server
 * went offline" footgun (typical on OVH/cloud hosts). Refuse it loudly.
 */
async function assertBridgeWontLockOutHost(uplinkInterface: string | undefined, hostIpMode: HostIpMode, newAddress?: string) {
  if (!uplinkInterface) return; // internal/routed bridge: never touches the uplink
  // Taking a card away from another bridge or bond cuts everything behind that one.
  const master = await fs.readlink(`/sys/class/net/${uplinkInterface}/master`).then((link) => path.basename(link), () => null);
  if (master) throw new Error(`${uplinkInterface} already belongs to ${master}: remove it from there first`);

  if (process.env.AUXINUX_ALLOW_UNSAFE_BRIDGE === "1") return; // explicit opt-out
  const defaultDevs = [
    await getDefaultRouteInterface(),
    ...defaultRouteDevsFromIpJson(await execFileAsync("ip", ["-6", "-j", "route", "show", "default"]).then((r) => r.stdout, () => "[]")),
  ];
  if (defaultDevs.includes(uplinkInterface) && (hostIpMode === "none" || hostIpMode === "dhcp")) {
    throw new Error(
      `Refusing to bridge ${uplinkInterface}: it carries the host's default route and Host IP mode is "${hostIpMode}", ` +
      `which would cut off the server. Use Host IP mode "copy" (migrate the host IP to the bridge) or "static" with the ` +
      `host IP+gateway, or pick a routed bridge with no uplink. (Override with AUXINUX_ALLOW_UNSAFE_BRIDGE=1 if you know what you are doing.)`,
    );
  }
  if (hostIpMode === "copy") return;
  // Not the default route, but someone is connected through it right now
  // (administration network, VPN): losing its address is losing the server too.
  const kept = newAddress?.split("/")[0];
  const inUse = await establishedLocalAddresses();
  const lost = (await getInterfaceIPv4(uplinkInterface)).map((cidr) => cidr.split("/")[0]).find((ip) => ip !== kept && inUse.has(ip));
  if (lost) {
    throw new Error(
      `Refusing to bridge ${uplinkInterface}: ${lost} has open connections (SSH or web interface) and Host IP mode "${hostIpMode}" would drop it. ` +
      `Use Host IP mode "copy". (Override with AUXINUX_ALLOW_UNSAFE_BRIDGE=1 if you know what you are doing.)`,
    );
  }
}

/** Local IPv4 addresses of the established TCP connections, from /proc/net/tcp and tcp6 (mapped addresses). */
export function parseEstablished(tcp: string): string[] {
  const found = new Set<string>();
  for (const line of tcp.split("\n")) {
    const m = line.match(/^\s*\d+:\s+(?:0000000000000000FFFF0000)?([0-9A-F]{8}):[0-9A-F]{4}\s+\S+\s+01\s/);
    if (m) found.add((m[1].match(/../g) ?? []).reverse().map((hex) => parseInt(hex, 16)).join("."));
  }
  return [...found];
}

async function establishedLocalAddresses(): Promise<Set<string>> {
  const tables = await Promise.all(["tcp", "tcp6"].map((name) => fs.readFile(`/proc/net/${name}`, "utf8").catch(() => "")));
  return new Set(tables.flatMap(parseEstablished));
}

interface BridgePersistParams {
  name: string;
  uplinkInterface?: string;
  hostIpMode: HostIpMode;
  ipAddress?: string;
  /** Other host addresses moved to the bridge with the main one. */
  extraAddresses?: string[];
  gateway?: string;
  stp: boolean;
  mtu?: number;
  hwaddress?: string;
  /** The migrated uplink IP came from DHCP → persist DHCP, never freeze it static. */
  dhcpLease?: boolean;
  /** DNS servers to persist so the bridged host keeps resolving names. */
  dns?: string[];
  /** Static global IPv6 address(es) captured from the uplink, to keep on the bridge. */
  ipv6Addresses?: string[];
  /** IPv6 default gateway captured from the uplink. */
  ipv6Gateway?: string;
  /** The IPv6 gateway is off-link (OVH-style) and needs an on-link route. */
  ipv6OnLink?: boolean;
  /** No static IPv6 captured but the uplink used SLAAC → let the bridge accept RA. */
  ipv6AcceptRa?: boolean;
}

interface CapturedIpv6 {
  /** Static (non-SLAAC, non-temporary) global addresses, as addr/prefix. */
  addresses: string[];
  gateway?: string;
  onLink: boolean;
  /** The uplink had a dynamic/SLAAC global address (so the bridge should accept RA). */
  slaac: boolean;
}

/**
 * Capture the uplink's IPv6 so migrating it into a bridge doesn't silently drop
 * IPv6 connectivity. STATIC addresses (e.g. OVH's /128 with an off-link gateway)
 * are carried onto the bridge verbatim; a SLAAC/dynamic address instead means the
 * bridge should simply accept Router Advertisements.
 */
async function captureUplinkIpv6(uplink: string): Promise<CapturedIpv6> {
  const result: CapturedIpv6 = { addresses: [], onLink: false, slaac: false };
  const { stdout } = await execFileAsync("ip", ["-o", "-6", "addr", "show", "dev", uplink, "scope", "global"]).catch(() => ({ stdout: "" }));
  for (const line of stdout.split("\n")) {
    const m = line.match(/inet6\s+([0-9a-fA-F:]+\/\d+)/);
    if (!m) continue;
    if (/\b(dynamic|temporary|mngtmpaddr)\b/.test(line)) { result.slaac = true; continue; }
    result.addresses.push(m[1]);
  }
  const { stdout: routes } = await execFileAsync("ip", ["-6", "route", "show", "default"]).catch(() => ({ stdout: "" }));
  const line = routes.split("\n").find((l) => l.includes(`dev ${uplink}`) && l.includes("via"));
  if (line) {
    const gm = line.match(/via\s+([0-9a-fA-F:]+)/);
    if (gm) { result.gateway = gm[1]; result.onLink = /\bonlink\b/.test(line); }
  }
  return result;
}

/** ifupdown persistence (/etc/network/interfaces.d/). */
async function writeBridgeConfigIfupdown(params: BridgePersistParams) {
  await fs.mkdir(INTERFACES_DIR, { recursive: true });
  const configPath = bridgeConfigPath(params.name);
  // For "copy" of a DHCP lease, keep DHCP (the upstream reservation tied to the
  // pinned MAC re-delivers the same IP) instead of freezing a now-stale address.
  const useDhcp = params.hostIpMode === "dhcp" || (params.hostIpMode === "copy" && params.dhcpLease === true);
  const inetMode = useDhcp ? "dhcp" : (params.hostIpMode === "static" || params.hostIpMode === "copy") ? "static" : "manual";
  const lines = [
    `# Managed by AuxiNux Virtua`,
    `# AUXINUX_HOST_IP_MODE=${useDhcp ? "dhcp" : params.hostIpMode}`,
    `auto ${params.name}`,
    `iface ${params.name} inet ${inetMode}`,
    `    bridge_ports ${params.uplinkInterface ?? "none"}`,
    `    bridge_stp ${params.stp ? "on" : "off"}`,
    `    bridge_fd 0`,
  ];
  if (params.hwaddress) lines.push(`    hwaddress ether ${params.hwaddress}`);
  if (params.mtu) lines.push(`    mtu ${params.mtu}`);
  if (!useDhcp && (params.hostIpMode === "static" || params.hostIpMode === "copy") && params.ipAddress) {
    lines.push(`    address ${params.ipAddress}`);
    for (const extra of params.extraAddresses ?? []) lines.push(`    post-up ip addr add ${extra} dev ${params.name} || true`);
  }
  if (!useDhcp && (params.hostIpMode === "static" || params.hostIpMode === "copy") && params.gateway) {
    lines.push(`    gateway ${params.gateway}`);
  }
  // Persist DNS for static bridges (needs the `resolvconf` package to take
  // effect via ifupdown; harmless otherwise). DHCP bridges get DNS from the lease.
  if (!useDhcp && params.dns && params.dns.length > 0) {
    lines.push(`    dns-nameservers ${params.dns.join(" ")}`);
  }
  // The IPv6 stanza of the card is disabled below with the rest: without this
  // the host loses IPv6 at the next boot.
  if (params.ipv6Addresses?.length) {
    lines.push("", `iface ${params.name} inet6 static`, `    address ${params.ipv6Addresses[0]}`);
    for (const extra of params.ipv6Addresses.slice(1)) lines.push(`    post-up ip -6 addr add ${extra} dev ${params.name} || true`);
    if (params.ipv6Gateway && params.ipv6OnLink) {
      lines.push(`    post-up ip -6 route replace ${params.ipv6Gateway} dev ${params.name} || true`);
      lines.push(`    post-up ip -6 route replace default via ${params.ipv6Gateway} dev ${params.name} onlink || true`);
    } else if (params.ipv6Gateway) {
      lines.push(`    gateway ${params.ipv6Gateway}`);
    }
  } else if (params.ipv6AcceptRa) {
    lines.push("", `iface ${params.name} inet6 auto`);
  }
  lines.push("");
  await writeFileAtomic(configPath, `${lines.join("\n")}\n`);
  if (params.uplinkInterface) await releaseIfupdownUplink(params.uplinkInterface);
}

function uplinkConfigPath(uplink: string) {
  return path.join(INTERFACES_DIR, `auxinuxvirtual-uplink-${uplink}.cfg`);
}

async function ifupdownFiles(): Promise<string[]> {
  const extra = await fs.readdir(INTERFACES_DIR).catch(() => [] as string[]);
  return [INTERFACES_FILE, ...extra.map((name) => path.join(INTERFACES_DIR, name))];
}

/** The card becomes a plain port: its own address stanza would compete with the bridge at the next boot. */
async function releaseIfupdownUplink(uplink: string) {
  for (const file of await ifupdownFiles()) {
    const content = await fs.readFile(file, "utf8").catch(() => null);
    if (content === null || file === uplinkConfigPath(uplink)) continue;
    const next = disableUplinkStanzas(content, uplink);
    if (next !== content) await writeFileAtomic(file, next);
  }
  await writeFileAtomic(uplinkConfigPath(uplink), `# Managed by AuxiNux Virtua\nallow-hotplug ${uplink}\niface ${uplink} inet manual\n`);
}

async function restoreIfupdownUplink(uplink: string) {
  let restored = false;
  for (const file of await ifupdownFiles()) {
    const content = await fs.readFile(file, "utf8").catch(() => null);
    if (content === null) continue;
    const next = restoreUplinkStanzas(content, uplink);
    if (next !== content) { await writeFileAtomic(file, next); restored = true; }
  }
  // Two definitions of the same card are an error; without another one, keep ours.
  if (restored) await fs.rm(uplinkConfigPath(uplink), { force: true });
}

/**
 * Neutralize any EXISTING (cloud-init / vendor) systemd-networkd config that
 * matches the uplink, so it doesn't fight our bridge-bind file on reboot (which
 * would re-grab the NIC with DHCP and strand the bridge). Foreign files matching
 * the uplink are renamed to *.auxinux-disabled (kept as a backup, never deleted).
 */
async function neutralizeForeignUplinkNetworkdConfig(uplink: string) {
  for (const dir of [NETWORKD_DIR, "/run/systemd/network"]) {
    const files = await fs.readdir(dir).catch(() => [] as string[]);
    for (const f of files) {
      if (!f.endsWith(".network")) continue;
      const full = `${dir}/${f}`;
      const content = await fs.readFile(full, "utf8").catch(() => "");
      if (!content) continue;
      // Skip our own files.
      if (content.includes("Managed by AuxiNux Virtua")) continue;
      // Does it match the uplink by Name= (exact or glob like en*)?
      const nameMatch = content.match(/^\s*Name=(.+)$/m)?.[1]?.trim();
      if (!nameMatch) continue;
      const matchesUplink = nameMatch.split(/\s+/).some((pat) => {
        if (pat === uplink) return true;
        // simple glob: en* matches enp3s0
        if (pat.endsWith("*") && uplink.startsWith(pat.slice(0, -1))) return true;
        return false;
      });
      if (matchesUplink) {
        await fs.rename(full, `${full}.auxinux-disabled`).catch(() => {});
      }
    }
  }
}

/** systemd-networkd persistence (.netdev + .network) so the bridge survives reboot. */
async function writeBridgeConfigNetworkd(params: BridgePersistParams) {
  await fs.mkdir(NETWORKD_DIR, { recursive: true });
  if (params.uplinkInterface) await neutralizeForeignUplinkNetworkdConfig(params.uplinkInterface);
  const useDhcp = params.hostIpMode === "dhcp" || (params.hostIpMode === "copy" && params.dhcpLease === true);

  // 1) The bridge netdev (pin MAC so cloud switch port-security keeps matching).
  const netdev = [
    `# Managed by AuxiNux Virtua`,
    `[NetDev]`,
    `Name=${params.name}`,
    `Kind=bridge`,
    ...(params.hwaddress ? [`MACAddress=${params.hwaddress}`] : []),
    ``,
    `[Bridge]`,
    `STP=${params.stp ? "true" : "false"}`,
    `ForwardDelaySec=0`,
    ``,
  ];
  await writeFileAtomic(`${NETWORKD_DIR}/10-${params.name}.netdev`, netdev.join("\n"));

  // 2) Bind the uplink into the bridge (no IP on the port itself).
  if (params.uplinkInterface) {
    const uplinkNet = [
      `# Managed by AuxiNux Virtua`,
      `[Match]`,
      `Name=${params.uplinkInterface}`,
      ``,
      `[Network]`,
      `Bridge=${params.name}`,
      ``,
    ];
    await writeFileAtomic(`${NETWORKD_DIR}/10-${params.uplinkInterface}-bind.network`, uplinkNet.join("\n"));
  }

  // 3) The bridge's own L3 config (DHCP or static).
  const bridgeNet = [
    `# Managed by AuxiNux Virtua`,
    `[Match]`,
    `Name=${params.name}`,
    ``,
    `[Network]`,
  ];
  if (useDhcp) {
    bridgeNet.push(`DHCP=ipv4`);
    // Keep a DNS fallback even on DHCP so resolution survives a slow/again lease.
    for (const d of params.dns ?? []) bridgeNet.push(`DNS=${d}`);
  } else {
    if (params.ipAddress) bridgeNet.push(`Address=${params.ipAddress}`);
    for (const extra of params.extraAddresses ?? []) bridgeNet.push(`Address=${extra}`);
    if (params.gateway) bridgeNet.push(`Gateway=${params.gateway}`);
    // Static bridge MUST carry DNS explicitly or the host loses name resolution.
    const dnsList = (params.dns && params.dns.length > 0) ? params.dns : ["1.1.1.1", "9.9.9.9"];
    for (const d of dnsList) bridgeNet.push(`DNS=${d}`);
  }
  // IPv6: carry the captured static addresses (OVH /128 etc.) or accept RA (SLAAC).
  for (const a of params.ipv6Addresses ?? []) bridgeNet.push(`Address=${a}`);
  bridgeNet.push(`IPv6AcceptRA=${(!params.ipv6Addresses?.length && params.ipv6AcceptRa) ? "yes" : "no"}`);
  // An off-link IPv6 gateway (OVH-style) needs an explicit on-link route.
  if (params.ipv6Gateway) {
    bridgeNet.push(``, `[Route]`, `Destination=::/0`, `Gateway=${params.ipv6Gateway}`);
    if (params.ipv6OnLink) bridgeNet.push(`GatewayOnLink=true`);
  }
  if (params.mtu) { bridgeNet.push(``, `[Link]`, `MTUBytes=${params.mtu}`); }
  bridgeNet.push(``);
  await writeFileAtomic(`${NETWORKD_DIR}/20-${params.name}.network`, bridgeNet.join("\n"));
}

/**
 * Neutralize any EXISTING netplan yaml that configures the uplink (e.g. the OVH/
 * cloud `50-cloud-init.yaml` putting the NIC on standalone DHCP). Netplan MERGES
 * every yaml on `netplan generate`, so a leftover file claiming the uplink would
 * fight our bridge on reboot. Matching files are renamed *.auxinux-disabled
 * (kept as a reversible backup, never deleted). Our own file is left untouched.
 */
async function neutralizeForeignUplinkNetplan(uplink: string, ourFileBase: string) {
  const files = await fs.readdir(NETPLAN_DIR).catch(() => [] as string[]);
  for (const f of files) {
    if (!(f.endsWith(".yaml") || f.endsWith(".yml"))) continue;
    if (f === ourFileBase) continue;
    const full = `${NETPLAN_DIR}/${f}`;
    const content = await fs.readFile(full, "utf8").catch(() => "");
    if (!content) continue;
    if (content.includes("Managed by AuxiNux Virtua")) continue;
    // Reference to the uplink by interface name (key, set-name, or interfaces list).
    if (new RegExp(`(^|[\\s\\[:'"])${uplink}([\\s\\]:'"]|$)`, "m").test(content)) {
      await fs.rename(full, `${full}.auxinux-disabled`).catch(() => {});
    }
  }
}

/** netplan persistence (/etc/netplan/*.yaml) — the source of truth on cloud/OVH/Ubuntu hosts. */
async function writeBridgeConfigNetplan(params: BridgePersistParams) {
  await fs.mkdir(NETPLAN_DIR, { recursive: true });
  const generate = () => execFileAsync("netplan", ["generate"], { timeout: 60_000 });
  const wasValid = await generate().then(() => true, () => false);
  const base = `90-auxinux-${params.name}.yaml`;
  if (params.uplinkInterface) await neutralizeForeignUplinkNetplan(params.uplinkInterface, base);
  const useDhcp = params.hostIpMode === "dhcp" || (params.hostIpMode === "copy" && params.dhcpLease === true);

  const lines: string[] = [];
  lines.push(`# Managed by AuxiNux Virtua`);
  lines.push(`network:`);
  lines.push(`  version: 2`);
  lines.push(`  renderer: networkd`);
  if (params.uplinkInterface) {
    lines.push(`  ethernets:`);
    lines.push(`    ${params.uplinkInterface}:`);
    lines.push(`      dhcp4: false`);
    lines.push(`      dhcp6: false`);
    lines.push(`      accept-ra: false`);
  }
  lines.push(`  bridges:`);
  lines.push(`    ${params.name}:`);
  if (params.uplinkInterface) lines.push(`      interfaces: [${params.uplinkInterface}]`);
  if (params.hwaddress) lines.push(`      macaddress: "${params.hwaddress}"`);
  if (params.mtu) lines.push(`      mtu: ${params.mtu}`);
  lines.push(`      dhcp4: ${useDhcp ? "true" : "false"}`);
  lines.push(`      dhcp6: false`);
  // Static addresses: IPv4 (when not DHCP) + captured static IPv6.
  const addresses: string[] = [];
  if (!useDhcp && params.ipAddress) addresses.push(params.ipAddress, ...(params.extraAddresses ?? []));
  for (const a of params.ipv6Addresses ?? []) addresses.push(a);
  if (addresses.length) {
    lines.push(`      addresses:`);
    for (const a of addresses) lines.push(`        - "${a}"`);
  }
  // SLAAC only when no static IPv6 was captured.
  if (!(params.ipv6Addresses && params.ipv6Addresses.length)) {
    lines.push(`      accept-ra: ${params.ipv6AcceptRa ? "true" : "false"}`);
  }
  // Routes: static IPv4 default + IPv6 default (with on-link for OVH off-link gw).
  const routes: string[] = [];
  if (!useDhcp && params.gateway) routes.push(`        - to: default\n          via: "${params.gateway}"`);
  if (params.ipv6Gateway) {
    routes.push(`        - to: default\n          via: "${params.ipv6Gateway}"${params.ipv6OnLink ? "\n          on-link: true" : ""}`);
  }
  if (routes.length) {
    lines.push(`      routes:`);
    for (const r of routes) lines.push(r);
  }
  // DNS: keep the host resolving names after the migration.
  const dnsList = useDhcp ? (params.dns ?? []) : ((params.dns && params.dns.length > 0) ? params.dns : ["1.1.1.1", "9.9.9.9"]);
  if (dnsList.length) {
    lines.push(`      nameservers:`);
    lines.push(`        addresses: [${dnsList.join(", ")}]`);
  }
  lines.push(`      parameters:`);
  lines.push(`        stp: ${params.stp ? "true" : "false"}`);
  lines.push(`        forward-delay: 0`);
  lines.push(``);

  const file = `${NETPLAN_DIR}/${base}`;
  await writeFileAtomic(file, lines.join("\n"), { mode: 0o600 });
  // Stop cloud-init from regenerating a conflicting netplan on the next boot.
  if (await cloudInitPresent()) await disableCloudInitNetwork();
  // A configuration netplan refuses means no network at all at the next boot:
  // the caller then undoes everything (unless it was already refused before).
  await generate().catch((error) => {
    if (wasValid) throw new Error(`netplan refuses the new configuration: ${error instanceof Error ? error.message : String(error)}`);
  });
}

/**
 * A competing autoconnect profile bound to the uplink (e.g. the distro's default
 * "Wired connection 1") races our bridge-port profile at boot. When it wins, the
 * NIC comes up standalone and the bridge is left WITHOUT its port — guests keep
 * a dead bridge. Turn autoconnect off on every non-AuxiNux profile of the uplink
 * (profiles are kept, never deleted, so this stays reversible with nmcli).
 */
async function neutralizeForeignUplinkNmProfiles(uplink: string) {
  await setUplinkNmAutoconnect(uplink, "no");
}

async function setUplinkNmAutoconnect(uplink: string, value: "yes" | "no") {
  const { stdout } = await execFileAsync("nmcli", ["-t", "-f", "UUID,NAME", "connection", "show"]).catch(() => ({ stdout: "" }));
  for (const line of stdout.split("\n")) {
    const sep = line.indexOf(":");
    if (sep <= 0) continue;
    const uuid = line.slice(0, sep);
    const name = line.slice(sep + 1);
    if (name.startsWith("auxinux-")) continue;
    const { stdout: ifname } = await execFileAsync("nmcli", ["-g", "connection.interface-name", "connection", "show", "uuid", uuid]).catch(() => ({ stdout: "" }));
    if (ifname.trim() === uplink) {
      await execFileAsync("nmcli", ["connection", "modify", "uuid", uuid, "connection.autoconnect", value]).catch(() => {});
    }
  }
}

/** NetworkManager persistence (nmcli connection profiles) — typical home/desktop hosts. */
async function writeBridgeConfigNetworkManager(params: BridgePersistParams) {
  const con = `auxinux-${params.name}`;
  const useDhcp = params.hostIpMode === "dhcp" || (params.hostIpMode === "copy" && params.dhcpLease === true);
  if (params.uplinkInterface) await neutralizeForeignUplinkNmProfiles(params.uplinkInterface);
  // Recreate idempotently. autoconnect-priority beats any leftover default
  // profile of the uplink at boot (priority defaults to 0 everywhere else).
  await execFileAsync("nmcli", ["-t", "connection", "delete", con]).catch(() => {});
  await execFileAsync("nmcli", [
    "connection", "add", "type", "bridge", "con-name", con, "ifname", params.name,
    "bridge.stp", params.stp ? "yes" : "no",
    "connection.autoconnect", "yes",
    "connection.autoconnect-priority", "100",
  ]);
  if (params.hwaddress) {
    await execFileAsync("nmcli", ["connection", "modify", con, "bridge.mac-address", params.hwaddress]).catch(() => {});
  }
  if (params.mtu) {
    await execFileAsync("nmcli", ["connection", "modify", con, "802-3-ethernet.mtu", String(params.mtu)]).catch(() => {});
  }
  // IPv4
  if (useDhcp) {
    await execFileAsync("nmcli", ["connection", "modify", con, "ipv4.method", "auto"]).catch(() => {});
  } else if (params.ipAddress) {
    const args = ["connection", "modify", con, "ipv4.method", "manual", "ipv4.addresses", [params.ipAddress, ...(params.extraAddresses ?? [])].join(",")];
    if (params.gateway) args.push("ipv4.gateway", params.gateway);
    const dnsList = (params.dns && params.dns.length > 0) ? params.dns : ["1.1.1.1", "9.9.9.9"];
    args.push("ipv4.dns", dnsList.join(" "));
    // Not optional: without it the host has no address at the next boot.
    await execFileAsync("nmcli", args);
  }
  // IPv6: static captured addresses, else accept RA.
  if (params.ipv6Addresses && params.ipv6Addresses.length) {
    const args = ["connection", "modify", con, "ipv6.method", "manual", "ipv6.addresses", params.ipv6Addresses.join(",")];
    if (params.ipv6Gateway) args.push("ipv6.gateway", params.ipv6Gateway);
    await execFileAsync("nmcli", args).catch(() => {});
  } else {
    await execFileAsync("nmcli", ["connection", "modify", con, "ipv6.method", params.ipv6AcceptRa ? "auto" : "ignore"]).catch(() => {});
  }
  // Enslave the uplink as a bridge port.
  if (params.uplinkInterface) {
    const port = `auxinux-${params.name}-port-${params.uplinkInterface}`;
    await execFileAsync("nmcli", ["-t", "connection", "delete", port]).catch(() => {});
    await execFileAsync("nmcli", [
      "connection", "add", "type", "ethernet", "con-name", port, "ifname", params.uplinkInterface,
      "master", params.name, "connection.autoconnect", "yes",
      "connection.autoconnect-priority", "100",
    ]);
  }
}

/**
 * Persist the bridge in the host's NATIVE network manager format so it survives
 * reboot without conflicts. Returns the manager used (for reporting).
 */
async function writeBridgeConfig(params: BridgePersistParams): Promise<NetworkManager> {
  const manager = await detectNetworkManager();
  switch (manager) {
    case "netplan":
      // Netplan is the source of truth on cloud/OVH/Ubuntu — write netplan so the
      // bridge survives reboot (writing raw networkd here gets overwritten on boot).
      await writeBridgeConfigNetplan(params);
      break;
    case "systemd-networkd":
    case "cloud-init":
      // Pure networkd (or cloud-init rendering networkd directly without netplan).
      await writeBridgeConfigNetworkd(params);
      if (await cloudInitPresent()) await disableCloudInitNetwork();
      break;
    case "networkmanager":
      await writeBridgeConfigNetworkManager(params);
      break;
    case "ifupdown":
      await writeBridgeConfigIfupdown(params);
      break;
    default:
      // Truly unknown stack: write ifupdown as a best effort; the caller warns that
      // the bridge may be live-only until configured natively.
      await writeBridgeConfigIfupdown(params);
      break;
  }
  return manager;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Connectivity check used by the bridge auto-rollback, tuned for OVH/cloud hosts.
 *
 * Why this is more than "ping the gateway": OVH (and many cloud) gateways DO NOT
 * answer ICMP echo, so a naive `ping gateway` fails even when the network is
 * perfectly healthy — causing a false rollback (the exact "ça chie" symptom).
 *
 * We instead consider the host reachable if ANY of these succeed, after giving
 * the freshly-bridged link a moment to settle:
 *   1. arping the gateway over the bridge — works at L2 even when ICMP is filtered.
 *   2. ping the gateway — the common case on normal datacenters.
 *   3. ping a public anycast resolver (1.1.1.1 / 9.9.9.9) — proves real egress.
 * Each probe is retried a few times over several seconds before giving up.
 */
async function hostHasConnectivity(gateway: string | undefined, bridgeDev?: string): Promise<boolean> {
  // Give the bridge/port time to reach forwarding state and the gratuitous ARP
  // to propagate before we judge connectivity.
  await sleep(2500);

  const arpingGateway = async (): Promise<boolean> => {
    if (!gateway || !bridgeDev) return false;
    // -f finish on first reply, -c count, -w deadline, -I interface.
    return execFileAsync("arping", ["-f", "-c", "2", "-w", "3", "-I", bridgeDev, gateway])
      .then(() => true)
      .catch(() => false);
  };
  const pingHost = async (host: string): Promise<boolean> =>
    execFileAsync("ping", ["-c", "1", "-W", "2", host])
      .then(() => true)
      .catch(() => false);

  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (await arpingGateway()) return true;
    if (gateway && (await pingHost(gateway))) return true;
    if (await pingHost("1.1.1.1")) return true;
    if (await pingHost("9.9.9.9")) return true;
    await sleep(1500);
  }

  // Last resort: if we cannot actively prove egress (some OVH/cloud setups filter
  // BOTH ICMP and ARP replies from exotic gateways) we only refrain from rolling
  // back when the default route is actually installed ON THE BRIDGE — i.e. the
  // migration structurally succeeded. If the route is missing or on another
  // device, treat it as a failure so the rollback restores the host.
  if (bridgeDev) {
    const defaultDev = await getDefaultRouteInterface();
    return defaultDev === bridgeDev;
  }
  return (await getDefaultRouteInterface()) !== undefined;
}

interface UplinkSnapshot {
  mtu?: number;
  ipv4: string[];
  gateway?: string;
  ipv6: CapturedIpv6;
  wasDhcp: boolean;
}

/**
 * Put an uplink back as it was before createBridge touched it: detach it,
 * delete the bridge, re-add every original IPv4/IPv6 address and the default
 * routes, renew a DHCP lease if it had one, and re-announce the addresses.
 */
async function restoreUplink(bridgeName: string, uplink: string, original: UplinkSnapshot) {
  await execFileAsync("ip", ["link", "set", "dev", uplink, "nomaster"]).catch(() => {});
  await execFileAsync("ip", ["link", "delete", bridgeName, "type", "bridge"]).catch(() => {});
  if (original.mtu) await execFileAsync("ip", ["link", "set", "dev", uplink, "mtu", String(original.mtu)]).catch(() => {});
  await execFileAsync("ip", ["link", "set", "dev", uplink, "up"]).catch(() => {});
  // Addresses first (immediate reachability), the DHCP renewal last.
  for (const address of original.ipv4) {
    await execFileAsync("ip", ["addr", "add", address, "dev", uplink]).catch(() => {});
  }
  if (original.gateway) {
    await execFileAsync("ip", ["route", "replace", "default", "via", original.gateway, "dev", uplink]).catch(() => {});
  }
  for (const a of original.ipv6.addresses) {
    await execFileAsync("ip", ["-6", "addr", "add", a, "dev", uplink]).catch(() => {});
  }
  if (original.ipv6.gateway) {
    if (original.ipv6.onLink) {
      await execFileAsync("ip", ["-6", "route", "replace", original.ipv6.gateway, "dev", uplink]).catch(() => {});
    }
    await execFileAsync("ip", ["-6", "route", "replace", "default", "via", original.ipv6.gateway, "dev", uplink,
      ...(original.ipv6.onLink ? ["onlink"] : [])]).catch(() => {});
  }
  await announceGratuitousArp(uplink, ...original.ipv4);
  if (original.wasDhcp) {
    await execFileAsync("dhclient", ["-4", uplink], { timeout: 30_000 }).catch(() => {});
  }
}

async function createBridge(p: Record<string, unknown>) {
  const name = validateIfName(p.name, "bridge name");
  const uplinkInterface = validateOptionalIfName((p.uplinkInterface as string | undefined)?.trim(), "uplink interface");
  const rawHostIpMode = ((p.hostIpMode as HostIpMode | undefined) ?? "none");
  if (!["none", "dhcp", "static", "copy"].includes(rawHostIpMode)) {
    throw new Error("Invalid hostIpMode: must be none, dhcp, static, or copy");
  }
  const hostIpMode: HostIpMode = rawHostIpMode;
  const ipAddress = validateIpv4Cidr((p.ipAddress as string | undefined)?.trim() || undefined, "ipAddress");
  const gateway = validateIpv4((p.gateway as string | undefined)?.trim() || undefined, "gateway");
  const stp = Boolean(p.stp);
  const mtu = validateMtu(p.mtu);
  const persist = p.persist !== false;

  try {
    await execFileAsync("ip", ["link", "show", "dev", name]);
    throw new Error(`Interface ${name} already exists`);
  } catch (error) {
    if (error instanceof Error && error.message === `Interface ${name} already exists`) {
      throw error;
    }
  }
  if (uplinkInterface) await assertInterfaceExists(uplinkInterface);
  if ((hostIpMode === "static") && !ipAddress) throw new Error("Static bridge mode requires an IP address");
  // Prevent the "bridge bricked my server" footgun (esp. on OVH/cloud hosts).
  await assertBridgeWontLockOutHost(uplinkInterface, hostIpMode, ipAddress);

  let runtimeIpAddresses: string[] = [];
  let runtimeGateway = gateway;
  let freedAddresses: string[] = [];
  let persistedVia: NetworkManager | undefined;
  if (uplinkInterface && hostIpMode === "copy") {
    const allAddresses = await getInterfaceIPv4(uplinkInterface);
    runtimeGateway = gateway ?? await getDefaultGateway(uplinkInterface);
    if (allAddresses.length === 0) {
      throw new Error(`No IPv4 address found on ${uplinkInterface} to migrate`);
    }
    // Migrate ONLY the primary IP (the gateway's subnet). OVH failover /32s are
    // left unbound so they can be assigned to a VM/LXC/Docker guest instead.
    const selection = selectPrimaryAddresses(allAddresses, runtimeGateway);
    runtimeIpAddresses = selection.primary;
    freedAddresses = selection.freed;
  } else if (hostIpMode === "static" && ipAddress) {
    runtimeIpAddresses = [ipAddress];
    if (uplinkInterface && !runtimeGateway) {
      runtimeGateway = await getDefaultGateway(uplinkInterface);
    }
  }
  if (uplinkInterface && hostIpMode === "static" && !runtimeGateway) {
    throw new Error(`Static bridge mode with uplink ${uplinkInterface} requires a default gateway, or an existing default route on that uplink to auto-detect it`);
  }

  // Capture the uplink's MAC so we can PIN it on the bridge. This is THE fix for
  // OVH/cloud "bridge kills the host" failures: the upstream switch enforces port
  // security on the NIC's MAC, so the bridge must present the SAME MAC once the
  // host IP migrates onto it (this is exactly what Proxmox does on OVH).
  const uplinkMac = uplinkInterface ? await getInterfaceMac(uplinkInterface) : undefined;

  // Capture DHCP status BEFORE flushing the uplink (the flush clears the lease
  // and its "dynamic" flag). If the migrated IP was DHCP, we must persist the
  // bridge as DHCP — never freeze a lease as a static address (stale-IP footgun).
  const uplinkWasDhcp = uplinkInterface && hostIpMode === "copy" ? await interfaceIsDhcp(uplinkInterface) : false;

  // Capture DNS servers BEFORE migrating — on a DHCP host they came with the
  // uplink lease and would otherwise be lost (host can no longer resolve names).
  const dnsServers = uplinkInterface && (hostIpMode === "copy" || hostIpMode === "static")
    ? await captureDnsServers()
    : [];

  // Capture the uplink's IPv6 BEFORE the flush so migrating IPv4 onto the bridge
  // doesn't silently kill IPv6 (e.g. OVH's static /128 with an off-link gateway).
  const capturedIpv6: CapturedIpv6 = uplinkInterface && hostIpMode === "copy"
    ? await captureUplinkIpv6(uplinkInterface)
    : { addresses: [], onLink: false, slaac: false };

  // B11: snapshot the uplink's ORIGINAL addressing before anything touches it,
  // so any failure below puts the host back exactly as it was (all IPv4
  // addresses incl. failover /32s, default route, IPv6, DHCP lease).
  const originalUplink = uplinkInterface
    ? {
        ipv4: await getInterfaceIPv4(uplinkInterface).catch(() => [] as string[]),
        gateway: await getDefaultGateway(uplinkInterface),
        ipv6: hostIpMode === "copy" ? capturedIpv6 : await captureUplinkIpv6(uplinkInterface),
        wasDhcp: await interfaceIsDhcp(uplinkInterface).catch(() => false),
        mtu: await fs.readFile(`/sys/class/net/${uplinkInterface}/mtu`, "utf8").then((value) => parseInt(value, 10) || undefined, () => undefined),
      }
    : undefined;
  let uplinkTouched = false;
  let persistStarted = false;
  let rolledBack = false;
  const rollbackUplink = async () => {
    if (!uplinkInterface || !originalUplink || !uplinkTouched || rolledBack) return;
    rolledBack = true;
    await restoreUplink(name, uplinkInterface, originalUplink);
  };

  await execFileAsync("ip", ["link", "add", name, "type", "bridge", "stp_state", stp ? "1" : "0"]);
  try {
    // Pin the bridge MAC to the uplink MAC BEFORE bringing it up, so the bridge
    // never advertises a random MAC on the wire (which OVH would filter/blackhole).
    if (uplinkMac) {
      await execFileAsync("ip", ["link", "set", "dev", name, "address", uplinkMac]).catch(() => {});
    }

    if (mtu) {
      await execFileAsync("ip", ["link", "set", "dev", name, "mtu", String(mtu)]);
      if (uplinkInterface) {
        uplinkTouched = true;
        await execFileAsync("ip", ["link", "set", "dev", uplinkInterface, "mtu", String(mtu)]).catch(() => {});
      }
    }

    await execFileAsync("ip", ["link", "set", "dev", name, "up"]);

    if (uplinkInterface) {
      uplinkTouched = true;
      if (hostIpMode === "dhcp") {
        await execFileAsync("dhclient", ["-r", uplinkInterface]).catch(() => {});
      }
      if (hostIpMode === "copy" || hostIpMode === "static" || hostIpMode === "dhcp") {
        await execFileAsync("ip", ["addr", "flush", "dev", uplinkInterface]).catch(() => {});
      }
      await execFileAsync("ip", ["link", "set", "dev", uplinkInterface, "master", name]);
      await execFileAsync("ip", ["link", "set", "dev", uplinkInterface, "up"]);
      // Re-assert the pinned MAC after enslaving (the kernel may have recomputed
      // the bridge MAC from its ports — we want it deterministic).
      if (uplinkMac) {
        await execFileAsync("ip", ["link", "set", "dev", name, "address", uplinkMac]).catch(() => {});
      }
    }

    for (const address of runtimeIpAddresses) {
      await execFileAsync("ip", ["addr", "add", address, "dev", name]);
    }

    if ((hostIpMode === "copy" || hostIpMode === "static") && runtimeGateway) {
      await execFileAsync("ip", ["route", "replace", "default", "via", runtimeGateway, "dev", name]);
    }

    // Carry the captured static IPv6 onto the bridge — the uplink flush dropped it.
    for (const a of capturedIpv6.addresses) {
      await execFileAsync("ip", ["-6", "addr", "add", a, "dev", name]).catch(() => {});
    }
    if (capturedIpv6.gateway) {
      if (capturedIpv6.onLink) {
        await execFileAsync("ip", ["-6", "route", "replace", capturedIpv6.gateway, "dev", name]).catch(() => {});
      }
      await execFileAsync("ip", ["-6", "route", "replace", "default", "via", capturedIpv6.gateway, "dev", name,
        ...(capturedIpv6.onLink ? ["onlink"] : [])]).catch(() => {});
    }

    if (hostIpMode === "dhcp") {
      await execFileAsync("dhclient", ["-4", "-v", name], { timeout: 75_000 });
    }

    // Tell the upstream switch/gateway about the move RIGHT NOW (gratuitous ARP),
    // instead of waiting up to a minute for its ARP cache to age out. Without this
    // the host appears offline during the gap and we'd roll back a healthy bridge.
    if (uplinkInterface && (hostIpMode === "copy" || hostIpMode === "static")) {
      await announceGratuitousArp(name, ...runtimeIpAddresses);
      // Re-apply DNS on the bridge so the host keeps resolving names (the DHCP
      // lease that provided them on the uplink is gone after the migration).
      await applyLiveDns(name, dnsServers);
    }

    // Auto-rollback safety net: when we just enslaved a live uplink and migrated
    // the host IP onto the bridge, verify the host still has a usable path out.
    // If not (mis-detected gateway, wrong IP mode, …) we undo everything so the
    // box stays reachable instead of going dark until reboot.
    if (uplinkInterface && (hostIpMode === "copy" || hostIpMode === "static") && process.env.AUXINUX_SKIP_BRIDGE_VERIFY !== "1") {
      const reachable = await hostHasConnectivity(runtimeGateway, name);
      if (!reachable) {
        await rollbackUplink();
        throw new Error(
          `Bridge ${name} was rolled back automatically: the host lost connectivity after migrating ${uplinkInterface} ` +
          `onto the bridge. The previous network configuration has been restored. On OVH/cloud, verify the gateway is the block's ` +
          `.254 address and that the NIC MAC is allowed; the bridge now pins the NIC MAC automatically. ` +
          `(Override the check with AUXINUX_SKIP_BRIDGE_VERIFY=1.)`,
        );
      }
    }

    if (persist) {
      persistStarted = true;
      persistedVia = await writeBridgeConfig({
        name,
        uplinkInterface,
        hostIpMode,
        ipAddress: hostIpMode === "copy" ? runtimeIpAddresses[0] : ipAddress,
        extraAddresses: hostIpMode === "copy" ? runtimeIpAddresses.slice(1) : [],
        gateway: runtimeGateway,
        stp,
        mtu,
        hwaddress: uplinkMac,
        dhcpLease: uplinkWasDhcp,
        dns: dnsServers,
        ipv6Addresses: capturedIpv6.addresses.length ? capturedIpv6.addresses : undefined,
        ipv6Gateway: capturedIpv6.gateway,
        ipv6OnLink: capturedIpv6.onLink,
        ipv6AcceptRa: capturedIpv6.slaac,
      });
    }
  } catch (error) {
    // B11: any failure after the uplink was flushed/enslaved used to leave the
    // host without its address (= no SSH, no web UI). Restore it first.
    await rollbackUplink().catch(() => {});
    await execFileAsync("ip", ["link", "delete", name, "type", "bridge"]).catch(() => {});
    // The card's own configuration was already set aside: without this the
    // host works until its next boot, then comes up without any network.
    if (persistStarted) await removeBridgePersistence(name, uplinkInterface).catch(() => {});
    throw error;
  }

  // Warn when persistence may not survive reboot in this host's network manager.
  const persistWarning =
    persist && uplinkInterface && persistedVia === "unknown"
      ? `Bridge is live now, but AuxiNux could not detect this host's network manager, so persistence was written ` +
        `as ifupdown (best effort). It may not survive a reboot — verify ${name} in your network config.`
      : undefined;

  return {
    ok: true,
    name,
    uplinkInterface,
    hostIpMode,
    ipAddress: (hostIpMode === "copy" ? runtimeIpAddresses[0] : ipAddress) ?? undefined,
    gateway: runtimeGateway,
    hwaddress: uplinkMac,
    persistedVia,
    persistWarning,
    // IPs intentionally NOT moved onto the bridge (OVH failover /32s) — now free
    // to assign to a VM/LXC/Docker guest with its OVH vMAC.
    freedAddresses: freedAddresses.length ? freedAddresses : undefined,
  };
}

async function isUplinkInterface(dev: string): Promise<boolean> {
  if (!/^[a-zA-Z0-9._:-]{1,64}$/.test(dev)) return false;
  const exists = (p: string) => fs.access(p).then(() => true, () => false);
  return (await exists(`/sys/class/net/${dev}/device`))
    || (await exists(`/sys/class/net/${dev}/bonding`))
    || (await exists(`/proc/net/vlan/${dev}`));
}

/** B11 / remote access rule: never delete the bridge the host is reached through. */
async function assertBridgeDeletionKeepsRemoteAccess(name: string, members: string[], protectedRaw: unknown) {
  const protectedAddresses = Array.isArray(protectedRaw)
    ? protectedRaw.filter((a): a is string => typeof a === "string" && /^[0-9a-fA-F:.]{2,45}$/.test(a.trim())).map((a) => a.trim())
    : [];
  // Not knowing is not a yes: these two must answer.
  const addrJson = (await execFileAsync("ip", ["-j", "addr", "show", "dev", name])).stdout;
  const v4 = (await execFileAsync("ip", ["-j", "route", "show", "default"])).stdout;
  const v6 = await execFileAsync("ip", ["-6", "-j", "route", "show", "default"]).then((r) => r.stdout, () => "[]");
  const uplinkMembers: string[] = [];
  for (const m of members) if (await isUplinkInterface(m)) uplinkMembers.push(m);
  const blocker = bridgeDeletionBlocker({
    name,
    addresses: globalAddressesFromIpJson(addrJson),
    defaultRouteDevs: [...defaultRouteDevsFromIpJson(v4), ...defaultRouteDevsFromIpJson(v6)],
    protectedAddresses,
    members,
    uplinkMembers,
  });
  if (blocker) throw Object.assign(new Error(blocker), { code: "REMOTE_ACCESS_PROTECTED" });
}

async function deleteBridge(rawName: string, protectedAddresses?: unknown) {
  const name = validateIfName(rawName, "bridge name");
  if (/^(docker0|br-[0-9a-f]{12}|virbr\d+|lxcbr\d+)$/.test(name)) {
    throw new Error(`${name} belongs to Docker, libvirt or LXC: delete its network there`);
  }
  const bridge = (await listBridges()).find((entry) => entry.name === name);
  if (!bridge) throw new Error(`Bridge ${name} does not exist`);
  await assertBridgeDeletionKeepsRemoteAccess(name, bridge.interfaces, protectedAddresses);
  const guests = bridge.interfaces.filter(isGuestPort);
  if (guests.length > 0) {
    throw new Error(`Bridge ${name} is used by ${guests.length} running virtual machine(s) or container(s) (${guests.join(", ")}): stop them or move them to another network first`);
  }
  for (const member of bridge.interfaces) {
    await execFileAsync("ip", ["link", "set", "dev", member, "nomaster"]).catch(() => {});
  }
  await execFileAsync("ip", ["link", "set", name, "down"]).catch(() => {});
  await execFileAsync("ip", ["link", "delete", name, "type", "bridge"]);
  await removeBridgePersistence(name, bridge.uplinkInterface);
  return { ok: true };
}

/** Forget a bridge in every network stack and give the card its own configuration back. */
async function removeBridgePersistence(name: string, uplink?: string) {
  // Remove persistence in ALL supported formats so the bridge does not come back
  // on reboot (ifupdown drop-in AND systemd-networkd .netdev/.network).
  await fs.rm(bridgeConfigPath(name), { force: true }).catch(() => {});
  if (uplink) await restoreIfupdownUplink(uplink).catch(() => {});
  await fs.rm(`${NETWORKD_DIR}/10-${name}.netdev`, { force: true }).catch(() => {});
  await fs.rm(`${NETWORKD_DIR}/20-${name}.network`, { force: true }).catch(() => {});
  // Remove any uplink-bind .network files that reference this bridge.
  const files = await fs.readdir(NETWORKD_DIR).catch(() => [] as string[]);
  for (const f of files) {
    if (!f.endsWith("-bind.network")) continue;
    const content = await fs.readFile(`${NETWORKD_DIR}/${f}`, "utf8").catch(() => "");
    if (content.includes("Managed by AuxiNux Virtua") && content.includes(`Bridge=${name}`)) {
      await fs.rm(`${NETWORKD_DIR}/${f}`, { force: true }).catch(() => {});
    }
  }
  // netplan persistence + restore any vendor file we neutralized (so the host's
  // ORIGINAL network config comes back — otherwise it would boot with no config).
  await fs.rm(`${NETPLAN_DIR}/90-auxinux-${name}.yaml`, { force: true }).catch(() => {});
  await restoreNeutralizedBackups(NETPLAN_DIR);
  await restoreNeutralizedBackups(NETWORKD_DIR);
  await restoreNeutralizedBackups("/run/systemd/network");
  if (await commandExists("netplan")) {
    await execFileAsync("netplan", ["generate"]).catch(() => {});
  }
  // NetworkManager persistence (bridge + its port connections).
  await execFileAsync("nmcli", ["-t", "connection", "delete", `auxinux-${name}`]).catch(() => {});
  const nmList = await execFileAsync("nmcli", ["-t", "-f", "NAME", "connection", "show"]).then((r) => r.stdout).catch(() => "");
  for (const con of nmList.split("\n")) {
    if (con.startsWith(`auxinux-${name}-port-`)) {
      await execFileAsync("nmcli", ["-t", "connection", "delete", con]).catch(() => {});
      await setUplinkNmAutoconnect(con.slice(`auxinux-${name}-port-`.length), "yes");
    }
  }
}

/** Restore *.auxinux-disabled vendor backups in a directory back to their original names. */
async function restoreNeutralizedBackups(dir: string) {
  const files = await fs.readdir(dir).catch(() => [] as string[]);
  for (const f of files) {
    if (!f.endsWith(".auxinux-disabled")) continue;
    const original = `${dir}/${f.slice(0, -".auxinux-disabled".length)}`;
    // Don't clobber an existing file with the restored backup.
    if (await fs.access(original).then(() => true).catch(() => false)) continue;
    await fs.rename(`${dir}/${f}`, original).catch(() => {});
  }
}

function netmaskToCidr(netmask: string): number {
  return netmask.split(".").map(Number).reduce((acc, octet) => acc + (octet >>> 0).toString(2).replace(/0/g, "").length, 0);
}

/** libvirt writes its XML with single quotes: only double ones were expected, and every network was shown as isolated, without a subnet. */
export function describeNetworkXml(xml: string) {
  const attr = (tag: string, name: string) => {
    const element = xml.match(new RegExp(`<${tag}\\b[^>]*>`))?.[0] ?? "";
    const m = element.match(new RegExp(`\\b${name}=(?:'([^']*)'|"([^"]*)")`));
    return m ? m[1] ?? m[2] : undefined;
  };
  const mode = /<forward\b/.test(xml) ? attr("forward", "mode") ?? "nat" : "isolated";
  const address = attr("ip", "address");
  const cidr = attr("ip", "prefix") ?? netmaskToCidr(attr("ip", "netmask") ?? "255.255.255.0");
  return {
    bridge: attr("bridge", "name"),
    mode: mode === "nat" || mode === "route" || mode === "bridge" ? mode : "isolated",
    subnet: address ? `${address}/${cidr}` : undefined,
    gateway: address,
    dhcpStart: attr("range", "start"),
    dhcpEnd: attr("range", "end"),
  };
}

async function listVirtualNetworks() {
  const rows = (await virsh("net-list", "--all")).split("\n").slice(2).map((line) => line.trim().split(/\s{2,}/)).filter((parts) => parts[0]);
  const xmls = await virshBatch(rows.map(([name]) => ["net-dumpxml", name]));
  return rows.map(([name, active, autostart], i) => ({
    name,
    active: active === "active",
    autostart: autostart === "yes",
    persistent: true,
    ...(xmls[i] ? describeNetworkXml(xmls[i]) : { mode: "isolated" }),
  }));
}

function validateNetworkName(value: unknown, field: string): string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/.test(value)) {
    throw new Error(`Invalid ${field}: only alphanumeric characters, hyphens, and underscores are allowed`);
  }
  return value;
}

/** First address for the host, and the DHCP range (.100 to .200 in a /24, the whole rest of a smaller one). */
export function planSubnet(subnet: unknown) {
  const m = typeof subnet === "string" ? subnet.trim().match(/^(\d{1,3}(?:\.\d{1,3}){3})(?:\/(\d{1,2}))?$/) : null;
  const ip = m ? ipv4ToInt(m[1]) : NaN;
  const cidr = parseInt(m?.[2] ?? "24", 10);
  if (Number.isNaN(ip) || cidr < 8 || cidr > 29) throw new Error("Invalid subnet: must be an IPv4 network such as 192.168.100.0/24 (/8 to /29)");
  const size = 2 ** (32 - cidr);
  const base = Math.floor(ip / size) * size;
  const text = (value: number) => [24, 16, 8, 0].map((shift) => Math.floor(value / 2 ** shift) % 256).join(".");
  return {
    gateway: text(base + 1),
    netmask: text(2 ** 32 - size),
    dhcpStart: text(size >= 256 ? base + 100 : base + 2),
    dhcpEnd: text(size >= 256 ? base + 200 : base + size - 2),
  };
}

async function createVirtualNetwork(p: Record<string, unknown>) {
  const name = validateNetworkName(p.name, "network name");
  const mode = p.mode ?? "nat";
  if (typeof mode !== "string" || !["nat", "route", "bridge", "isolated"].includes(mode)) {
    throw new Error("Invalid network mode: must be nat, route, bridge, or isolated");
  }
  const { gateway, netmask, dhcpStart, dhcpEnd } = planSubnet(p.subnet ?? "192.168.100.0/24");
  const dhcp = p.dhcp !== false;
  // 15 characters is the kernel's limit for an interface name.
  const defaultBridge = `vnet-${name}`.length <= 15 && !name.includes(".") ? `vnet-${name}` : `vnet-${createHash("sha256").update(name).digest("hex").slice(0, 10)}`;
  const bridgeName = p.bridgeName ? validateIfName(p.bridgeName, "bridge name") : defaultBridge;

  // `net-define` silently replaces a network of the same name, under the
  // machines that use it.
  if ((await virsh("net-list", "--all", "--name")).split("\n").some((line) => line.trim() === name)) throw new Error(`Network ${name} already exists`);
  const bridgeExists = await fs.access(`/sys/class/net/${bridgeName}`).then(() => true, () => false);
  if (mode === "bridge" && !bridgeExists) throw new Error(`Bridge ${bridgeName} does not exist`);
  if (mode !== "bridge" && bridgeExists) throw new Error(`Interface ${bridgeName} already exists`);

  // In bridge mode the network only points at an existing bridge: libvirt
  // refuses an address there.
  const xml = mode === "bridge"
    ? `<network>
  <name>${name}</name>
  <forward mode="bridge"/>
  <bridge name="${bridgeName}"/>
</network>`
    : `<network>
  <name>${name}</name>
  ${mode === "isolated" ? "" : `<forward mode="${mode}"/>`}
  <bridge name="${bridgeName}" stp="on" delay="0"/>
  <ip address="${gateway}" netmask="${netmask}">
    ${dhcp ? `<dhcp><range start="${dhcpStart}" end="${dhcpEnd}"/></dhcp>` : ""}
  </ip>
</network>`;

  const tmp = runnerTmpFile(`auxinux-net-${Date.now()}.xml`);
  await fs.writeFile(tmp, xml, { mode: 0o600 });
  try {
    await virsh("net-define", tmp);
    try {
      await virsh("net-start", name);
      await virsh("net-autostart", name);
    } catch (error) {
      // libvirt refuses a subnet the host already uses, for instance.
      await virsh("net-destroy", name).catch(() => {});
      await virsh("net-undefine", name).catch(() => {});
      throw error;
    }
  } finally {
    await fs.unlink(tmp).catch(() => {});
  }
  return { ok: true };
}

async function deleteVirtualNetwork(rawName: unknown) {
  const name = validateNetworkName(rawName, "network name");
  const domains = await listDomainNames();
  const xmls = await virshBatch(domains.map((domain) => ["dumpxml", domain]));
  const users = domains.filter((_, i) => new RegExp(`<source\\b[^>]*\\bnetwork=['"]${name.replace(/\./g, "\\.")}['"]`).test(xmls[i]));
  if (users.length > 0) throw new Error(`Network ${name} is used by ${users.join(", ")}: they could not start any more. Move them to another network first`);
  await virsh("net-destroy", name).catch(() => {});
  await virsh("net-undefine", name);
  return { ok: true };
}

async function listInterfaces() {
  try {
    const ifaces = await ipJson<IpAddrEntry[]>("addr", "show");
    return ifaces.map((iface) => ({
      name: iface.ifname,
      state: iface.flags.includes("UP") ? "UP" : "DOWN",
      macAddress: iface.address,
      addresses: (iface.addr_info ?? []).filter((entry) => entry.family === "inet").map((entry) => `${entry.local}/${entry.prefixlen}`),
      mtu: iface.mtu,
      type: detectIfaceType(iface.ifname),
    }));
  } catch {
    return [];
  }
}

function detectIfaceType(name: string): "physical" | "bridge" | "vlan" | "loopback" | "virtual" {
  if (name === "lo") return "loopback";
  if (name.startsWith("br") || name.startsWith("vmbr")) return "bridge";
  if (name.startsWith("veth") || name.startsWith("vir") || name.startsWith("docker")) return "virtual";
  if (name.match(/\.\d+$/)) return "vlan";
  return "physical";
}
