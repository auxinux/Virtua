/**
 * AuxiNux Virtua — host firewall.
 *
 * SECURITY MODEL (0.8.16, priority security fix)
 * ──────────────────────────────────────────────
 * Before 0.8.16 the default-deny lived in an iptables chain (AUXINUX_INPUT,
 * ending with DROP) reached through a jump in INPUT. Any ACCEPT placed in INPUT
 * *before* that jump bypassed the whole policy — and the installer itself
 * inserted such ACCEPTs at the top of INPUT (8441, 80, 443, 3389) on every
 * install/update, while `ensureJump` only checked that the jump existed, never
 * where. Result: ports open to the Internet that the web UI did not show.
 *
 * The policy is now split in two layers:
 *
 *  1. DENY layer — a native nftables table `inet auxinux_virtua` with a base
 *     chain hooked on `input` and `policy drop`. It covers IPv4 AND IPv6 in one
 *     place. In netfilter a packet must be accepted by EVERY base chain of a
 *     hook: an ACCEPT elsewhere (iptables INPUT, ufw, Docker, another nft table)
 *     only ends *that* chain, it cannot override our drop. Nobody can open a
 *     host port behind Virtua's back any more, whatever the rule order.
 *     The table is replaced atomically (single `nft -f` transaction), checked
 *     beforehand with `nft -c`, verified afterwards, persisted and reloaded at
 *     boot by `auxinux-virtua-firewall.service`, and watched by a watchdog.
 *
 *  2. ACCEPT mirror — iptables/ip6tables chain AUXINUX_INPUT, first in INPUT,
 *     holding ONLY accept rules for the exact set the deny layer allows, then
 *     RETURN. It never drops. Its job is that a third-party iptables DROP policy
 *     (VirtuaOS baseline `VIRTUAOS-INPUT`, an admin's own rules) does not make
 *     Virtua's explicit rules silently ineffective. It can never widen anything:
 *     the deny layer still applies.
 *
 * FORWARD (port forwards to VMs/LXC) stays in iptables (AUXINUX_FORWARD +
 * nat AUXINUX_PREROUTING/AUXINUX_OUTPUT, IPv4): it has to pass the FORWARD DROP
 * policy that Docker installs, which only an iptables ACCEPT can do. Those rules
 * are scoped to the forwarded target only (no blanket ESTABLISHED accept).
 *
 * Rules are tagged with comments (`virtua:<kind>:<key>`) so the status reported
 * to the UI is read back from the kernel, not from the database.
 */
import { execFile } from "child_process";
import { promisify } from "util";
import * as fs from "fs/promises";
import * as path from "path";

const execFileAsync = promisify(execFile);

// ── Constants ───────────────────────────────────────────────────────────────

export const NFT_FAMILY = "inet";
export const NFT_TABLE = "auxinux_virtua";
export const NFT_INPUT_CHAIN = "input";
export const IPT_INPUT_CHAIN = "AUXINUX_INPUT";
export const IPT_FORWARD_CHAIN = "AUXINUX_FORWARD";
export const IPT_NAT_PREROUTING_CHAIN = "AUXINUX_PREROUTING";
export const IPT_NAT_OUTPUT_CHAIN = "AUXINUX_OUTPUT";
export const DEFAULT_GUEST_BRIDGES = ["virbr*", "lxcbr*", "vnet-*"];
/** Ports the pre-0.8.16 installer inserted at the top of INPUT (plus the API port). */
export const LEGACY_INSTALLER_PORTS = [3389, 80, 443];

const DATA_DIR = process.env.AUXINUX_DATA_DIR ?? "/var/lib/auxinuxvirtual";
export const FIREWALL_DIR = process.env.AUXINUX_FIREWALL_DIR ?? path.join(DATA_DIR, "firewall");
const BOOT_RULESET = path.join(FIREWALL_DIR, "virtua.nft");
const COMMITTED_STATE = path.join(FIREWALL_DIR, "state.json");
const ROLLBACK_RULESET = path.join(FIREWALL_DIR, "rollback.nft");
const MIGRATION_MARKER = path.join(FIREWALL_DIR, ".migrated-0.8.16");
const MIGRATION_LOG = path.join(FIREWALL_DIR, "migration-0.8.16.log");
const BOOT_UNIT_NAME = "auxinux-virtua-firewall.service";
const BOOT_UNIT_PATH = path.join(process.env.AUXINUX_SYSTEMD_UNIT_DIR ?? "/etc/systemd/system", BOOT_UNIT_NAME);
const ROLLBACK_UNIT = "auxinux-virtua-fw-rollback";
const WATCHDOG_INTERVAL_MS = 60_000;
const MIN_CONFIRM_SEC = 15;
const MAX_CONFIRM_SEC = 600;

// ── Types ───────────────────────────────────────────────────────────────────

export type FwProtocol = "tcp" | "udp";

export interface FwAdminPort {
  key: string;
  port: number;
  protocol: FwProtocol;
  label: string;
}

export interface FwRule {
  key: string;
  enabled: boolean;
  type: "allow" | "forward";
  protocol: FwProtocol;
  hostPort: number;
  targetIp?: string;
  targetPort?: number;
  sourceCidr?: string;
}

export interface FirewallConfig {
  enabled: boolean;
  sshPort: number;
  protectSsh: boolean;
  /** Web UI endpoints (API port, HTTPS 443, HTTP redirect/ACME 80): always allowed. */
  webPorts: FwAdminPort[];
  /** Interfaces whose traffic to the host is fully trusted (e.g. NetBird `wt0`). */
  trustedInterfaces: string[];
  /** Guest bridges: only DHCP / DNS towards the host is accepted from them. */
  guestBridges: string[];
  rules: FwRule[];
  /** Automatic banning of abusive sources (0.8.17). */
  protection: FwProtection;
}

/**
 * Per-source abuse protection. Counted on NEW connections only (an established
 * session is never counted), per IPv4 address and per IPv6 /64:
 *  - bruteforce: new connections to SSH / RDP (3389-3489) per minute;
 *  - flood: new connections to any port per minute;
 *  - scan: DISTINCT closed ports probed per minute (TCP retransmits of the
 *    same attempt do not count, so a mistyped URL never bans anyone).
 * Exceeding a threshold bans the source on every port for `banSeconds`.
 * Never counted, never banned: loopback, guest bridges, trusted interfaces,
 * `trustedSources`, and IPs that logged in successfully (login sets, filled
 * by the API with a time limit).
 */
export interface FwProtection {
  enabled: boolean;
  bruteforcePerMinute: number;
  floodPerMinute: number;
  /** 0 disables scan detection. */
  scanPortsPerMinute: number;
  banSeconds: number;
  trustedSources: string[];
}

export const DEFAULT_PROTECTION: FwProtection = {
  enabled: true,
  bruteforcePerMinute: 15,
  floodPerMinute: 300,
  scanPortsPerMinute: 15,
  banSeconds: 3600,
  trustedSources: [],
};

/** First port of the per-VM RDP gateways range, up to RDP_RANGE_END (qemu.ts). */
export const RDP_RANGE = "3389-3489";
const IPV6_BAN_MASK = "ffff:ffff:ffff:ffff::";
/** Sets whose content (bans, trusted logins) survives a re-apply of the table. */
const PRESERVED_SETS = ["banned4", "banned6", "login4", "login6"] as const;
type PreservedSet = typeof PRESERVED_SETS[number];
export type PreservedElements = Partial<Record<PreservedSet, Array<{ val: string; expires: number }>>> & {
  /** Rule counters by comment, so blocked-attack statistics survive a re-apply. */
  counters?: Record<string, { packets: number; bytes: number }>;
};

export interface EffectiveInputRule {
  comment: string;
  kind: string;
  key: string;
  expression: string;
  action: "accept" | "drop" | "other";
  packets?: number;
  bytes?: number;
}

// ── Validation ──────────────────────────────────────────────────────────────

const IFACE_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,14}\*?$/;
const KEY_PATTERN = /^[A-Za-z0-9:._/@-]{1,96}$/;
const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

export function isIpv4(value: string): boolean {
  return IPV4.test(value);
}

export function isIpv6(value: string): boolean {
  if (!/^[0-9A-Fa-f:.]+$/.test(value) || !value.includes(":")) return false;
  if ((value.match(/::/g) ?? []).length > 1) return false;
  const [head, tail] = value.includes("::") ? value.split("::") : [value, undefined];
  const groups = (part: string | undefined) => (part ? part.split(":") : []);
  const all = [...groups(head), ...groups(tail)];
  let count = 0;
  for (let i = 0; i < all.length; i++) {
    const g = all[i];
    if (i === all.length - 1 && g.includes(".")) {
      if (!isIpv4(g)) return false;
      count += 2;
      continue;
    }
    if (!/^[0-9A-Fa-f]{1,4}$/.test(g)) return false;
    count += 1;
  }
  return tail === undefined ? count === 8 : count < 8;
}

/** "ipv4" | "ipv6" for a valid address or CIDR, otherwise throws. */
export function cidrFamily(value: string): "ipv4" | "ipv6" {
  const [addr, prefix, extra] = value.split("/");
  if (extra !== undefined) throw new Error(`Invalid source CIDR: ${value}`);
  if (isIpv4(addr)) {
    if (prefix !== undefined && !(/^\d{1,2}$/.test(prefix) && Number(prefix) <= 32)) throw new Error(`Invalid source CIDR: ${value}`);
    return "ipv4";
  }
  if (isIpv6(addr)) {
    if (prefix !== undefined && !(/^\d{1,3}$/.test(prefix) && Number(prefix) <= 128)) throw new Error(`Invalid source CIDR: ${value}`);
    return "ipv6";
  }
  throw new Error(`Invalid source CIDR: ${value}`);
}

function toPort(value: unknown, field: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`Invalid ${field}: ${String(value)}`);
  return n;
}

function toProtocol(value: unknown): FwProtocol {
  if (value === "tcp" || value === "udp") return value;
  throw new Error(`Invalid protocol: ${String(value)}`);
}

function toKey(value: unknown, fallback: string): string {
  const key = typeof value === "string" && value.trim() ? value.trim() : fallback;
  if (!KEY_PATTERN.test(key)) throw new Error(`Invalid firewall rule key: ${key}`);
  return key;
}

function toIface(value: unknown): string {
  const iface = typeof value === "string" ? value.trim() : "";
  if (!IFACE_PATTERN.test(iface)) throw new Error(`Invalid interface name: ${String(value)}`);
  return iface;
}

/**
 * Validate and normalise what the API sends. Everything that ends up in an nft
 * or iptables script goes through here — no free text reaches the kernel.
 */
export function normalizeConfig(raw: Record<string, unknown>): FirewallConfig {
  const apiPort = raw.apiPort !== undefined ? toPort(raw.apiPort, "apiPort") : 8441;
  const rawWeb = Array.isArray(raw.webPorts) ? raw.webPorts as Array<Record<string, unknown>> : [];
  const webPorts: FwAdminPort[] = rawWeb.map((entry, i) => ({
    key: toKey(entry.key, `admin:web${i}`),
    port: toPort(entry.port, "webPorts.port"),
    protocol: toProtocol(entry.protocol ?? "tcp"),
    label: String(entry.label ?? "Web UI").replace(/["\\\n\r]/g, "").slice(0, 80),
  }));
  // The panel port is non-negotiable: without it nobody can ever fix the firewall.
  if (!webPorts.some((p) => p.port === apiPort && p.protocol === "tcp")) {
    webPorts.unshift({ key: "admin:webui", port: apiPort, protocol: "tcp", label: "Virtua web UI" });
  }

  const rawRules = Array.isArray(raw.rules) ? raw.rules as Array<Record<string, unknown>> : [];
  const rules: FwRule[] = [];
  rawRules.forEach((r, i) => {
    if (r.enabled === false) return;
    const type = r.type === "forward" ? "forward" : r.type === "allow" ? "allow" : null;
    if (!type) throw new Error(`Invalid rule type: ${String(r.type)}`);
    const rule: FwRule = {
      key: toKey(r.key, `rule:${i}`),
      enabled: true,
      type,
      protocol: toProtocol(r.protocol ?? "tcp"),
      hostPort: toPort(r.hostPort, "hostPort"),
    };
    if (typeof r.sourceCidr === "string" && r.sourceCidr.trim()) {
      const src = r.sourceCidr.trim();
      cidrFamily(src);
      rule.sourceCidr = src;
    }
    if (type === "forward") {
      if (typeof r.targetIp !== "string" || !isIpv4(r.targetIp)) return; // incomplete forward: ignored, as before
      if (rule.sourceCidr && cidrFamily(rule.sourceCidr) !== "ipv4") return; // DNAT is IPv4-only
      rule.targetIp = r.targetIp;
      rule.targetPort = toPort(r.targetPort, "targetPort");
    }
    rules.push(rule);
  });

  const guestBridges = Array.isArray(raw.guestBridges)
    ? (raw.guestBridges as unknown[]).map(toIface)
    : [...DEFAULT_GUEST_BRIDGES];
  const trustedInterfaces = Array.isArray(raw.trustedInterfaces)
    ? (raw.trustedInterfaces as unknown[]).map(toIface).filter((i) => i !== "lo")
    : [];

  return {
    enabled: raw.enabled === true,
    sshPort: raw.sshPort !== undefined ? toPort(raw.sshPort, "sshPort") : 22,
    protectSsh: raw.protectSsh !== false,
    webPorts,
    trustedInterfaces: [...new Set(trustedInterfaces)],
    guestBridges: [...new Set(guestBridges)],
    rules,
    protection: normalizeProtection(raw.protection),
  };
}

function boundedInt(value: unknown, fallback: number, min: number, max: number, field: string): number {
  if (value === undefined || value === null) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`Invalid ${field}: must be an integer between ${min} and ${max}`);
  return n;
}

export function normalizeProtection(raw: unknown): FwProtection {
  const p = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const trusted = Array.isArray(p.trustedSources) ? (p.trustedSources as unknown[]) : [];
  const trustedSources = trusted.map((v) => {
    const src = typeof v === "string" ? v.trim() : "";
    cidrFamily(src);
    return src;
  });
  return {
    enabled: p.enabled !== false,
    bruteforcePerMinute: boundedInt(p.bruteforcePerMinute, DEFAULT_PROTECTION.bruteforcePerMinute, 3, 600, "bruteforcePerMinute"),
    floodPerMinute: boundedInt(p.floodPerMinute, DEFAULT_PROTECTION.floodPerMinute, 30, 60000, "floodPerMinute"),
    scanPortsPerMinute: boundedInt(p.scanPortsPerMinute, DEFAULT_PROTECTION.scanPortsPerMinute, 0, 1000, "scanPortsPerMinute"),
    banSeconds: boundedInt(p.banSeconds, DEFAULT_PROTECTION.banSeconds, 60, 30 * 86400, "banSeconds"),
    trustedSources: [...new Set(trustedSources)],
  };
}

/** Expand an IPv6 address to 8 groups. */
function expandIpv6(addr: string): string[] {
  let a = addr;
  const v4 = a.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) {
    const o = v4[1].split(".").map(Number);
    a = a.slice(0, -v4[1].length) + `${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`;
  }
  const [head, tail] = a.includes("::") ? a.split("::") : [a, ""];
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const fill = a.includes("::") ? Array(8 - h.length - t.length).fill("0") : [];
  return [...h, ...fill, ...t].map((g) => (parseInt(g || "0", 16) || 0).toString(16));
}

/**
 * Canonical key used in the ban / login sets: the address itself for IPv4,
 * its /64 network for IPv6 (an IPv6 client rotates freely inside its /64).
 */
export function banKey(ip: string): { family: "ipv4" | "ipv6"; key: string } {
  const value = ip.trim().replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i, "$1");
  if (isIpv4(value)) return { family: "ipv4", key: value };
  if (isIpv6(value)) {
    const g = expandIpv6(value).slice(0, 4);
    return { family: "ipv6", key: `${g.join(":")}::` };
  }
  throw new Error(`Invalid IP address: ${ip}`);
}

export function isLoopbackIp(ip: string): boolean {
  const v = ip.trim().replace(/^::ffff:/i, "");
  return v === "::1" || /^127\./.test(v);
}

// ── Pure builders ───────────────────────────────────────────────────────────

/** One accepted entry of the allowed set, rendered for both backends. */
interface AllowEntry {
  comment: string;
  nft: string;
  /** iptables match (without -A / -j), or null when the entry does not apply to that family. */
  ipt4: string | null;
  ipt6: string | null;
}

function allowedSet(cfg: FirewallConfig): AllowEntry[] {
  const out: AllowEntry[] = [];
  const add = (comment: string, nft: string, ipt4: string | null, ipt6: string | null) => out.push({ comment, nft, ipt4, ipt6 });

  add("virtua:system:established", "ct state established,related", "-m conntrack --ctstate RELATED,ESTABLISHED", "-m conntrack --ctstate RELATED,ESTABLISHED");
  add("virtua:system:loopback", 'iifname "lo"', "-i lo", "-i lo");
  add("virtua:system:icmp", "meta l4proto icmp", "-p icmp", null);
  add("virtua:system:icmpv6", "meta l4proto ipv6-icmp", null, "-p ipv6-icmp");
  add("virtua:system:dhcp-client", "udp sport 67 udp dport 68", "-p udp --sport 67 --dport 68", null);
  add("virtua:system:dhcpv6-client", "ip6 saddr fe80::/10 udp sport 547 udp dport 546", null, "-s fe80::/10 -p udp --sport 547 --dport 546");

  for (const bridge of cfg.guestBridges) {
    const ipt = bridge.replace(/\*$/, "+");
    add(`virtua:guest:${bridge}:dhcp-dns`, `iifname "${bridge}" udp dport { 53, 67, 547 }`, `-i ${ipt} -p udp -m multiport --dports 53,67`, `-i ${ipt} -p udp -m multiport --dports 53,547`);
    add(`virtua:guest:${bridge}:dns-tcp`, `iifname "${bridge}" tcp dport 53`, `-i ${ipt} -p tcp --dport 53`, `-i ${ipt} -p tcp --dport 53`);
  }
  for (const iface of cfg.trustedInterfaces) {
    const ipt = iface.replace(/\*$/, "+");
    add(`virtua:trusted:${iface}`, `iifname "${iface}"`, `-i ${ipt}`, `-i ${ipt}`);
  }
  if (cfg.protectSsh) {
    add("virtua:admin:ssh", `tcp dport ${cfg.sshPort}`, `-p tcp --dport ${cfg.sshPort}`, `-p tcp --dport ${cfg.sshPort}`);
  }
  for (const web of cfg.webPorts) {
    add(`virtua:${web.key}`, `${web.protocol} dport ${web.port}`, `-p ${web.protocol} --dport ${web.port}`, `-p ${web.protocol} --dport ${web.port}`);
  }
  for (const rule of cfg.rules) {
    if (rule.type !== "allow") continue;
    const comment = `virtua:${rule.key}`;
    if (!rule.sourceCidr) {
      add(comment, `${rule.protocol} dport ${rule.hostPort}`, `-p ${rule.protocol} --dport ${rule.hostPort}`, `-p ${rule.protocol} --dport ${rule.hostPort}`);
    } else if (cidrFamily(rule.sourceCidr) === "ipv4") {
      add(comment, `ip saddr ${rule.sourceCidr} ${rule.protocol} dport ${rule.hostPort}`, `-s ${rule.sourceCidr} -p ${rule.protocol} --dport ${rule.hostPort}`, null);
    } else {
      add(comment, `ip6 saddr ${rule.sourceCidr} ${rule.protocol} dport ${rule.hostPort}`, null, `-s ${rule.sourceCidr} -p ${rule.protocol} --dport ${rule.hostPort}`);
    }
  }
  return out;
}

interface ChainLine { comment: string; line: string }

/** Rules shared by `protect` and `scan`: who is never counted nor banned. */
function exemptLines(cfg: FirewallConfig, chain: string): ChainLine[] {
  const out: ChainLine[] = [];
  for (const iface of [...cfg.guestBridges, ...cfg.trustedInterfaces]) {
    out.push({ comment: `virtua:${chain}:exempt-if:${iface}`, line: `iifname "${iface}" return` });
  }
  out.push({ comment: `virtua:${chain}:exempt:trusted4`, line: "ip saddr @trust4 return" });
  out.push({ comment: `virtua:${chain}:exempt:trusted6`, line: "ip6 saddr @trust6 return" });
  out.push({ comment: `virtua:${chain}:exempt:login4`, line: "ip saddr @login4 return" });
  out.push({ comment: `virtua:${chain}:exempt:login6`, line: `ip6 saddr & ${IPV6_BAN_MASK} @login6 return` });
  return out;
}

function protectChain(cfg: FirewallConfig): ChainLine[] {
  const p = cfg.protection;
  const m6 = `ip6 saddr & ${IPV6_BAN_MASK}`;
  const sensitive = [...new Set([String(cfg.sshPort), RDP_RANGE])].join(", ");
  const bf = `limit rate over ${p.bruteforcePerMinute}/minute burst ${p.bruteforcePerMinute * 2} packets`;
  const fl = `limit rate over ${p.floodPerMinute}/minute burst ${p.floodPerMinute} packets`;
  return [
    ...exemptLines(cfg, "protect"),
    { comment: "virtua:protect:banned4", line: "ip saddr @banned4 counter drop" },
    { comment: "virtua:protect:banned6", line: `${m6} @banned6 counter drop` },
    { comment: "virtua:protect:bruteforce4", line: `tcp dport { ${sensitive} } add @brute4 { ip saddr ${bf} } add @banned4 { ip saddr } counter drop` },
    { comment: "virtua:protect:bruteforce6", line: `tcp dport { ${sensitive} } add @brute6 { ${m6} ${bf} } add @banned6 { ${m6} } counter drop` },
    { comment: "virtua:protect:flood4", line: `add @flood4 { ip saddr ${fl} } add @banned4 { ip saddr } counter drop` },
    { comment: "virtua:protect:flood6", line: `add @flood6 { ${m6} ${fl} } add @banned6 { ${m6} } counter drop` },
  ];
}

function scanChain(cfg: FirewallConfig): ChainLine[] {
  const n = cfg.protection.scanPortsPerMinute;
  const m6 = `ip6 saddr & ${IPV6_BAN_MASK}`;
  const lim = `limit rate over ${n}/minute burst ${n} packets`;
  return [
    ...exemptLines(cfg, "scan"),
    // Only the FIRST packet of each (source, port) pair counts: retransmits and
    // repeated tries on the same closed port never add up to a ban.
    { comment: "virtua:scan:ports4", line: `meta l4proto { tcp, udp } ip saddr . th dport != @scanp4 add @scanp4 { ip saddr . th dport } add @scan4 { ip saddr ${lim} } add @banned4 { ip saddr } counter` },
    { comment: "virtua:scan:ports6", line: `meta l4proto { tcp, udp } ${m6} . th dport != @scanp6 add @scanp6 { ${m6} . th dport } add @scan6 { ${m6} ${lim} } add @banned6 { ${m6} } counter` },
  ];
}

function protectionActive(cfg: FirewallConfig): boolean {
  return cfg.enabled && cfg.protection.enabled;
}

function inputChain(cfg: FirewallConfig): ChainLine[] {
  const entries = allowedSet(cfg);
  const out: ChainLine[] = [];
  entries.forEach((entry, i) => {
    out.push({ comment: entry.comment, line: `${entry.nft} accept` });
    if (i === 0) out.push({ comment: "virtua:system:invalid", line: "ct state invalid drop" });
    // Right after loopback: every new connection from outside is checked
    // against the ban list and the per-source rate limits first.
    if (entry.comment === "virtua:system:loopback" && protectionActive(cfg)) {
      out.push({ comment: "virtua:protect:jump", line: "jump protect" });
    }
  });
  if (protectionActive(cfg) && cfg.protection.scanPortsPerMinute > 0) {
    out.push({ comment: "virtua:scan:jump", line: "ct state new jump scan" });
  }
  out.push({ comment: "virtua:system:default-deny", line: "counter drop" });
  return out;
}

/** Ordered comments each Virtua chain must carry in the kernel. */
export function expectedChainComments(cfg: FirewallConfig): Record<string, string[]> {
  if (!cfg.enabled) return {};
  const chains: Record<string, string[]> = { [NFT_INPUT_CHAIN]: inputChain(cfg).map((l) => l.comment) };
  if (protectionActive(cfg)) {
    chains.protect = protectChain(cfg).map((l) => l.comment);
    if (cfg.protection.scanPortsPerMinute > 0) chains.scan = scanChain(cfg).map((l) => l.comment);
  }
  return chains;
}

/** Ordered list of the comments the kernel input chain must carry. */
export function expectedInputComments(cfg: FirewallConfig): string[] {
  return expectedChainComments(cfg)[NFT_INPUT_CHAIN] ?? [];
}

function elementsClause(elements: Array<{ val: string; expires: number }> | undefined, timeout: number): string {
  const valid = (elements ?? []).filter((e) => Number.isFinite(e.expires) && e.expires > 0 && /^[0-9A-Fa-f:.]+$/.test(e.val));
  if (!valid.length) return "";
  const items = valid.map((e) => `${e.val} timeout ${Math.max(timeout, Math.ceil(e.expires))}s expires ${Math.ceil(e.expires)}s`);
  return ` elements = { ${items.join(", ")} };`;
}

function setLines(cfg: FirewallConfig, preserved: PreservedElements): string[] {
  const p = cfg.protection;
  const v4 = p.trustedSources.filter((s) => cidrFamily(s) === "ipv4");
  const v6 = p.trustedSources.filter((s) => cidrFamily(s) === "ipv6");
  const dyn = (name: string, type: string, timeout: string, extra = "") =>
    `\tset ${name} { type ${type}; flags dynamic, timeout; timeout ${timeout}; size 65535;${extra} }`;
  return [
    `\tset trust4 { type ipv4_addr; flags interval;${v4.length ? ` elements = { ${v4.join(", ")} };` : ""} }`,
    `\tset trust6 { type ipv6_addr; flags interval;${v6.length ? ` elements = { ${v6.join(", ")} };` : ""} }`,
    `\tset login4 { type ipv4_addr; flags timeout; size 65535;${elementsClause(preserved.login4, 60)} }`,
    `\tset login6 { type ipv6_addr; flags timeout; size 65535;${elementsClause(preserved.login6, 60)} }`,
    dyn("banned4", "ipv4_addr", `${p.banSeconds}s`, elementsClause(preserved.banned4, p.banSeconds)),
    dyn("banned6", "ipv6_addr", `${p.banSeconds}s`, elementsClause(preserved.banned6, p.banSeconds)),
    dyn("brute4", "ipv4_addr", "2m"),
    dyn("brute6", "ipv6_addr", "2m"),
    dyn("flood4", "ipv4_addr", "2m"),
    dyn("flood6", "ipv6_addr", "2m"),
    dyn("scan4", "ipv4_addr", "2m"),
    dyn("scan6", "ipv6_addr", "2m"),
    dyn("scanp4", "ipv4_addr . inet_service", "1m"),
    dyn("scanp6", "ipv6_addr . inet_service", "1m"),
  ];
}

/**
 * The complete nft transaction. Always starts by (re)creating then deleting
 * the table so it loads identically whether or not the table exists, and the
 * whole replacement is a single atomic commit (no window without the policy).
 * `preserved` carries the current bans and trusted logins over the reload.
 */
export function buildNftScript(cfg: FirewallConfig, preserved: PreservedElements = {}): string {
  const head = [
    "#!/usr/sbin/nft -f",
    "# AuxiNux Virtua host firewall — generated, do not edit (rebuilt on every apply).",
    `table ${NFT_FAMILY} ${NFT_TABLE}`,
    `delete table ${NFT_FAMILY} ${NFT_TABLE}`,
  ];
  if (!cfg.enabled) return head.join("\n") + "\n";
  const chain = (name: string, body: ChainLine[], hook?: string) => [
    `\tchain ${name} {`,
    ...(hook ? [`\t\t${hook}`] : []),
    ...body.map((l) => {
      const c = preserved.counters?.[l.comment];
      const line = c ? l.line.replace(/\bcounter\b/, `counter packets ${c.packets} bytes ${c.bytes}`) : l.line;
      return `\t\t${line} comment "${l.comment}"`;
    }),
    "\t}",
  ];
  const lines = [`table ${NFT_FAMILY} ${NFT_TABLE} {`];
  if (protectionActive(cfg)) {
    lines.push(...setLines(cfg, preserved));
    lines.push(...chain("protect", protectChain(cfg)));
    if (cfg.protection.scanPortsPerMinute > 0) lines.push(...chain("scan", scanChain(cfg)));
  }
  lines.push(...chain(NFT_INPUT_CHAIN, inputChain(cfg), "type filter hook input priority filter; policy drop;"));
  lines.push("}");
  return [...head, ...lines].join("\n") + "\n";
}

function iptComment(comment: string): string {
  return `-m comment --comment "${comment}"`;
}

/**
 * iptables-restore payload (used with --noflush: only the chains declared here
 * are flushed/rebuilt; Docker, libvirt, NetBird, ufw chains are untouched).
 * When the firewall is disabled the INPUT mirror only keeps the web UI ports
 * (what the old installer guaranteed, minus the unsolicited 80/443/3389).
 */
export function buildIptablesRestore(cfg: FirewallConfig, family: 4 | 6): string {
  const out: string[] = ["*filter", `:${IPT_INPUT_CHAIN} - [0:0]`];
  const entries = cfg.enabled
    ? allowedSet(cfg)
    : allowedSet({ ...cfg, protectSsh: false, guestBridges: [], trustedInterfaces: [], rules: [] })
      .filter((e) => e.comment.startsWith("virtua:admin:"));
  for (const entry of entries) {
    const match = family === 4 ? entry.ipt4 : entry.ipt6;
    if (match === null) continue;
    out.push(`-A ${IPT_INPUT_CHAIN} ${match} ${iptComment(entry.comment)} -j ACCEPT`);
  }
  out.push(`-A ${IPT_INPUT_CHAIN} -j RETURN`);

  if (family === 4 && cfg.enabled) {
    out.push(`:${IPT_FORWARD_CHAIN} - [0:0]`);
    const forwards = cfg.rules.filter((r) => r.type === "forward" && r.targetIp && r.targetPort);
    for (const r of forwards) {
      const src = r.sourceCidr ? `-s ${r.sourceCidr} ` : "";
      const c = iptComment(`virtua:${r.key}`);
      out.push(`-A ${IPT_FORWARD_CHAIN} ${src}-d ${r.targetIp}/32 -p ${r.protocol} --dport ${r.targetPort} -m conntrack --ctstate NEW,ESTABLISHED,RELATED ${c} -j ACCEPT`);
      out.push(`-A ${IPT_FORWARD_CHAIN} -s ${r.targetIp}/32 -p ${r.protocol} --sport ${r.targetPort} -m conntrack --ctstate ESTABLISHED,RELATED ${c} -j ACCEPT`);
    }
    out.push(`-A ${IPT_FORWARD_CHAIN} -j RETURN`);
    out.push("COMMIT", "*nat", `:${IPT_NAT_PREROUTING_CHAIN} - [0:0]`, `:${IPT_NAT_OUTPUT_CHAIN} - [0:0]`);
    for (const r of forwards) {
      const src = r.sourceCidr ? `-s ${r.sourceCidr} ` : "";
      const c = iptComment(`virtua:${r.key}`);
      out.push(`-A ${IPT_NAT_PREROUTING_CHAIN} ${src}-p ${r.protocol} --dport ${r.hostPort} ${c} -j DNAT --to-destination ${r.targetIp}:${r.targetPort}`);
      out.push(`-A ${IPT_NAT_OUTPUT_CHAIN} -m addrtype --dst-type LOCAL ${src}-p ${r.protocol} --dport ${r.hostPort} ${c} -j DNAT --to-destination ${r.targetIp}:${r.targetPort}`);
    }
  }
  out.push("COMMIT");
  return out.join("\n") + "\n";
}

/**
 * Safety invariants checked on the generated script BEFORE anything touches
 * the kernel: the web UI ports must be accepted (never lock the admin out of
 * the panel), SSH too unless the admin explicitly closed it, and the chain must
 * end in a default deny.
 */
export function assertAdminAccess(cfg: FirewallConfig, script: string): void {
  if (!cfg.enabled) return;
  for (const web of cfg.webPorts) {
    if (!script.includes(`${web.protocol} dport ${web.port} accept comment "virtua:${web.key}"`)) {
      throw new Error(`Refusing to apply: web UI port ${web.port}/${web.protocol} would not be allowed`);
    }
  }
  if (cfg.protectSsh && !script.includes(`tcp dport ${cfg.sshPort} accept comment "virtua:admin:ssh"`)) {
    throw new Error(`Refusing to apply: SSH port ${cfg.sshPort} would not be allowed`);
  }
  if (!/policy drop;/.test(script) || !script.includes('drop comment "virtua:system:default-deny"')) {
    throw new Error("Refusing to apply: generated ruleset has no default deny");
  }
}

/** Exact signature of an ACCEPT the pre-0.8.16 installer inserted in INPUT. */
export function isLegacyInstallerRule(line: string, apiPort: number): boolean {
  const m = line.trim().match(/^-A INPUT -p tcp -m tcp --dport (\d+) -j ACCEPT$/);
  if (!m) return false;
  const port = Number(m[1]);
  return port === apiPort || LEGACY_INSTALLER_PORTS.includes(port);
}

export interface ThirdPartyRule {
  family: "ipv4" | "ipv6";
  rule: string;
  /** The rule accepts new inbound traffic (would open something without Virtua's deny layer). */
  opens: boolean;
  legacyInstaller: boolean;
}

/** Rules of INPUT that Virtua does not own (`iptables -S INPUT` output). */
export function classifyThirdPartyInputRules(output: string, family: "ipv4" | "ipv6", apiPort: number): { policy: string; rules: ThirdPartyRule[] } {
  let policy = "ACCEPT";
  const rules: ThirdPartyRule[] = [];
  for (const raw of output.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const p = line.match(/^-P INPUT (\S+)/);
    if (p) { policy = p[1]; continue; }
    if (!line.startsWith("-A INPUT")) continue;
    if (line === `-A INPUT -j ${IPT_INPUT_CHAIN}`) continue;
    const opens = /-j ACCEPT\b/.test(line) && !/--ctstate (RELATED,ESTABLISHED|ESTABLISHED,RELATED|ESTABLISHED)\b/.test(line) && !/ -i lo\b/.test(line);
    rules.push({ family, rule: line, opens, legacyInstaller: family === "ipv4" && isLegacyInstallerRule(line, apiPort) });
  }
  return { policy, rules };
}

/** Parse `nft list chain inet auxinux_virtua input` (text) into tagged rules. */
export function parseNftInputChain(text: string): { policy: string | null; rules: EffectiveInputRule[] } {
  const policy = text.match(/policy (accept|drop);/)?.[1] ?? null;
  const rules: EffectiveInputRule[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim().replace(/\s+# handle \d+$/, "");
    const m = line.match(/^(.*?)\s+comment "([^"]+)"$/);
    if (!m) continue;
    const [, body, comment] = m;
    const packets = body.match(/counter packets (\d+) bytes (\d+)/);
    const expression = body.replace(/\s*counter packets \d+ bytes \d+/, "").trim();
    const action = /\baccept$/.test(expression) ? "accept" : /\bdrop$/.test(expression) ? "drop" : "other";
    const parts = comment.split(":");
    rules.push({
      comment,
      kind: parts[1] ?? "unknown",
      key: parts.slice(1).join(":"),
      expression,
      action,
      packets: packets ? Number(packets[1]) : undefined,
      bytes: packets ? Number(packets[2]) : undefined,
    });
  }
  return { policy, rules };
}

/** Split `nft list table` output into chains (policy + tagged rules). */
export function parseNftTable(text: string): Record<string, { policy: string | null; rules: EffectiveInputRule[] }> {
  const chains: Record<string, { policy: string | null; rules: EffectiveInputRule[] }> = {};
  const re = /chain (\S+) \{([\s\S]*?)\n\t\}/g;
  for (const m of text.matchAll(re)) chains[m[1]] = parseNftInputChain(m[2]);
  return chains;
}

/** Elements of `nft -j list set` → [{ val, expires }]. */
export function parseNftSetElements(json: string): Array<{ val: string; expires: number }> {
  try {
    const data = JSON.parse(json) as { nftables?: Array<{ set?: { elem?: unknown[] } }> };
    const set = data.nftables?.find((e) => e.set)?.set;
    const out: Array<{ val: string; expires: number }> = [];
    for (const raw of set?.elem ?? []) {
      const e = raw as { elem?: { val?: unknown; expires?: number } } | string;
      if (typeof e === "string") continue; // no timeout → not ours
      const val = e.elem?.val;
      if (typeof val === "string" && typeof e.elem?.expires === "number") out.push({ val, expires: e.elem.expires });
    }
    return out;
  } catch {
    return [];
  }
}

/** Which tagged keys appear in `iptables -S <chain>` output. */
export function parseIptablesComments(output: string): string[] {
  const keys: string[] = [];
  for (const m of output.matchAll(/--comment "?(virtua:[^"\s]+)"?/g)) keys.push(m[1]);
  return keys;
}

export function buildBootUnit(): string {
  return [
    "# Managed by AuxiNux Virtua — reloads the host firewall (default-deny INPUT,",
    "# IPv4 + IPv6) at boot, before the network comes up.",
    "[Unit]",
    "Description=AuxiNux Virtua host firewall (default-deny INPUT, IPv4+IPv6)",
    "DefaultDependencies=no",
    "After=local-fs.target nftables.service",
    "Before=network-pre.target shutdown.target",
    "Wants=network-pre.target",
    "Conflicts=shutdown.target",
    // nftables.service stop/restart/reload runs `flush ruleset`: come back right after.
    "PartOf=nftables.service",
    "ReloadPropagatedFrom=nftables.service",
    `ConditionPathExists=${BOOT_RULESET}`,
    "",
    "[Service]",
    "Type=oneshot",
    "RemainAfterExit=yes",
    `ExecStart=/usr/sbin/nft -f ${BOOT_RULESET}`,
    `ExecReload=/usr/sbin/nft -f ${BOOT_RULESET}`,
    "",
    "[Install]",
    "WantedBy=sysinit.target",
    "",
  ].join("\n");
}

// ── Kernel I/O ──────────────────────────────────────────────────────────────

async function run(bin: string, args: string[], input?: string): Promise<string> {
  if (input === undefined) {
    const { stdout } = await execFileAsync(bin, args, { timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
    return stdout;
  }
  return new Promise((resolve, reject) => {
    const child = execFile(bin, args, { timeout: 30_000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${bin} ${args.join(" ")}: ${String(stderr || err.message).trim()}`));
      else resolve(stdout);
    });
    child.stdin?.end(input);
  });
}

async function tryRun(bin: string, args: string[]): Promise<string | null> {
  try { return await run(bin, args); } catch { return null; }
}

async function commandExists(bin: string): Promise<boolean> {
  return (await tryRun("sh", ["-c", `command -v ${bin}`])) !== null;
}

async function writeFileAtomic(file: string, content: string, mode = 0o600) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}`;
  await fs.writeFile(tmp, content, { mode });
  await fs.rename(tmp, file);
}

async function nftLoad(script: string, checkOnly = false) {
  const tmp = path.join(FIREWALL_DIR, `.apply-${process.pid}-${Date.now()}.nft`);
  await writeFileAtomic(tmp, script);
  try {
    await run("nft", checkOnly ? ["-c", "-f", tmp] : ["-f", tmp]);
  } finally {
    await fs.rm(tmp, { force: true });
  }
}

async function nftCurrentTable(): Promise<string | null> {
  return tryRun("nft", ["list", "table", NFT_FAMILY, NFT_TABLE]);
}

/** Rollback script restoring exactly what the table looks like right now. */
async function snapshotNft(): Promise<string> {
  const current = await nftCurrentTable();
  const head = `table ${NFT_FAMILY} ${NFT_TABLE}\ndelete table ${NFT_FAMILY} ${NFT_TABLE}\n`;
  return current ? head + current : head;
}

function iptBins(family: 4 | 6) {
  return family === 4
    ? { ipt: "iptables", restore: "iptables-restore" }
    : { ipt: "ip6tables", restore: "ip6tables-restore" };
}

/** Make `parent` jump to `chain` exactly once, as its FIRST rule. */
async function ensureJumpFirst(ipt: string, table: "filter" | "nat", parent: string, chain: string) {
  const t = table === "nat" ? ["-t", "nat"] : [];
  const listing = await run(ipt, ["-w", ...t, "-S", parent]);
  const rules = listing.split("\n").filter((l) => l.startsWith(`-A ${parent} `));
  const jump = `-A ${parent} -j ${chain}`;
  const count = rules.filter((l) => l.trim() === jump).length;
  if (count === 1 && rules[0]?.trim() === jump) return;
  // Insert first, then drop the stale copies: never a moment without the jump.
  await run(ipt, ["-w", ...t, "-I", parent, "1", "-j", chain]);
  for (let i = 0; i < count; i++) {
    // -D removes the first match, which is now our new rule #1: delete from the end instead.
    const now = (await run(ipt, ["-w", ...t, "-S", parent])).split("\n").filter((l) => l.startsWith(`-A ${parent} `));
    const idx = now.map((l) => l.trim()).lastIndexOf(jump);
    if (idx > 0) await run(ipt, ["-w", ...t, "-D", parent, String(idx + 1)]);
  }
}

async function removeJumpAndChain(ipt: string, table: "filter" | "nat", parent: string, chain: string) {
  const t = table === "nat" ? ["-t", "nat"] : [];
  while ((await tryRun(ipt, ["-w", ...t, "-C", parent, "-j", chain])) !== null) {
    if ((await tryRun(ipt, ["-w", ...t, "-D", parent, "-j", chain])) === null) break;
  }
  if ((await tryRun(ipt, ["-w", ...t, "-S", chain])) !== null) {
    await tryRun(ipt, ["-w", ...t, "-F", chain]);
    await tryRun(ipt, ["-w", ...t, "-X", chain]);
  }
}

async function applyIptables(cfg: FirewallConfig, family: 4 | 6, testOnly: boolean) {
  const { ipt, restore } = iptBins(family);
  if (!(await commandExists(restore))) {
    if (family === 4 && cfg.rules.some((r) => r.type === "forward")) {
      throw new Error("iptables-restore not found: port forwards cannot be applied");
    }
    return;
  }
  const payload = buildIptablesRestore(cfg, family);
  await run(restore, testOnly ? ["-w", "--test", "--noflush"] : ["-w", "--noflush"], payload);
  if (testOnly) return;
  await ensureJumpFirst(ipt, "filter", "INPUT", IPT_INPUT_CHAIN);
  if (family === 4) {
    if (cfg.enabled) {
      await ensureJumpFirst(ipt, "filter", "FORWARD", IPT_FORWARD_CHAIN);
      await ensureJumpFirst(ipt, "nat", "PREROUTING", IPT_NAT_PREROUTING_CHAIN);
      await ensureJumpFirst(ipt, "nat", "OUTPUT", IPT_NAT_OUTPUT_CHAIN);
    } else {
      await removeJumpAndChain(ipt, "filter", "FORWARD", IPT_FORWARD_CHAIN);
      await removeJumpAndChain(ipt, "nat", "PREROUTING", IPT_NAT_PREROUTING_CHAIN);
      await removeJumpAndChain(ipt, "nat", "OUTPUT", IPT_NAT_OUTPUT_CHAIN);
    }
  }
}

/** Kernel check after apply: the input chain must be exactly what we generated. */
async function verifyKernel(cfg: FirewallConfig): Promise<string | null> {
  const listing = await tryRun("nft", ["-t", "list", "table", NFT_FAMILY, NFT_TABLE]);
  if (!cfg.enabled) return listing === null ? null : "nft table still present after disabling";
  if (listing === null) return "nft table missing after apply";
  const chains = parseNftTable(listing);
  if (chains[NFT_INPUT_CHAIN]?.policy !== "drop") return "nft input chain policy is not drop";
  for (const [name, want] of Object.entries(expectedChainComments(cfg))) {
    const got = (chains[name]?.rules ?? []).map((r) => r.comment);
    if (got.length !== want.length || got.some((c, i) => c !== want[i])) {
      return `nft chain ${name} differs from the generated ruleset (${got.length} rules, expected ${want.length})`;
    }
  }
  return null;
}

/** Current bans / trusted logins with their remaining lifetime (seconds). */
async function readPreservedElements(): Promise<PreservedElements> {
  const out: PreservedElements = {};
  for (const name of PRESERVED_SETS) {
    const json = await tryRun("nft", ["-j", "list", "set", NFT_FAMILY, NFT_TABLE, name]);
    if (!json) continue;
    out[name] = parseNftSetElements(json);
  }
  const terse = await tryRun("nft", ["-t", "list", "table", NFT_FAMILY, NFT_TABLE]);
  if (terse) {
    out.counters = {};
    for (const chain of Object.values(parseNftTable(terse))) {
      for (const r of chain.rules) {
        if (r.packets !== undefined && Number.isFinite(r.packets) && Number.isFinite(r.bytes)) out.counters[r.comment] = { packets: r.packets, bytes: r.bytes ?? 0 };
      }
    }
  }
  return out;
}

/**
 * One-shot migration (0.8.16): remove the exact ACCEPTs the old installer put
 * at the top of INPUT. Rules that merely look alike but were added later by an
 * admin are not touched on later applies (marker file). Every removal is logged.
 */
async function migrateLegacyInstallerRules(apiPort: number): Promise<string[]> {
  if (await fs.stat(MIGRATION_MARKER).then(() => true).catch(() => false)) return [];
  const removed: string[] = [];
  const listing = await tryRun("iptables", ["-w", "-S", "INPUT"]);
  if (listing !== null) {
    for (const line of listing.split("\n")) {
      if (!isLegacyInstallerRule(line, apiPort)) continue;
      const spec = line.trim().replace(/^-A INPUT /, "").split(/\s+/);
      if ((await tryRun("iptables", ["-w", "-D", "INPUT", ...spec])) !== null) removed.push(line.trim());
    }
  }
  const stamp = new Date().toISOString();
  await writeFileAtomic(
    MIGRATION_LOG,
    `${stamp} — AuxiNux Virtua 0.8.16 firewall migration\n` +
      (removed.length ? removed.map((r) => `removed (legacy installer ACCEPT, bypassed the firewall): ${r}`).join("\n") : "no legacy installer rule found") + "\n",
    0o644,
  );
  await writeFileAtomic(MIGRATION_MARKER, stamp + "\n", 0o644);
  if (removed.length) console.warn(`[firewall] migration removed ${removed.length} legacy INPUT ACCEPT rule(s): ${removed.join(" | ")}`);
  return removed;
}

async function ensureBootUnit(): Promise<void> {
  if (!(await commandExists("systemctl"))) return;
  const want = buildBootUnit();
  const have = await fs.readFile(BOOT_UNIT_PATH, "utf8").catch(() => "");
  if (have !== want) {
    await fs.writeFile(BOOT_UNIT_PATH, want, { mode: 0o644 });
    await tryRun("systemctl", ["daemon-reload"]);
  }
  if ((await tryRun("systemctl", ["is-enabled", BOOT_UNIT_NAME]))?.trim() !== "enabled") {
    await tryRun("systemctl", ["enable", BOOT_UNIT_NAME]);
  }
}

// ── State, persistence, confirm / rollback ─────────────────────────────────

interface PendingChange {
  changeId: string;
  expiresAt: number;
  timer: NodeJS.Timeout;
  rollbackScript: string;
  rollbackConfig: FirewallConfig | null;
}

let pending: PendingChange | null = null;
let lastApplied: FirewallConfig | null = null;
let lastRollback: { changeId: string; at: string; reason: string } | null = null;
let applyChain: Promise<unknown> = Promise.resolve();
let watchdogTimer: NodeJS.Timeout | null = null;

function serialize<T>(fn: () => Promise<T>): Promise<T> {
  const next = applyChain.then(fn, fn);
  applyChain = next.catch(() => undefined);
  return next;
}

async function readCommitted(): Promise<FirewallConfig | null> {
  try {
    return JSON.parse(await fs.readFile(COMMITTED_STATE, "utf8")) as FirewallConfig;
  } catch {
    return null;
  }
}

/** Persist the config that must survive reboots, runner restarts and updates. */
async function commit(cfg: FirewallConfig) {
  await writeFileAtomic(COMMITTED_STATE, JSON.stringify(cfg, null, 2) + "\n");
  if (cfg.enabled) {
    await writeFileAtomic(BOOT_RULESET, buildNftScript(cfg), 0o600);
  } else {
    await fs.rm(BOOT_RULESET, { force: true });
  }
  await ensureBootUnit().catch((err) => console.warn("[firewall] boot unit:", err instanceof Error ? err.message : err));
}

async function disarmSystemdRollback() {
  await tryRun("systemctl", ["stop", `${ROLLBACK_UNIT}.timer`, `${ROLLBACK_UNIT}.service`]);
  await tryRun("systemctl", ["reset-failed", `${ROLLBACK_UNIT}.timer`, `${ROLLBACK_UNIT}.service`]);
}

async function rollbackNow(reason: string) {
  const p = pending;
  if (!p) return;
  pending = null;
  clearTimeout(p.timer);
  try {
    await nftLoad(p.rollbackScript);
    if (p.rollbackConfig) {
      await applyIptables(p.rollbackConfig, 4, false).catch(() => {});
      await applyIptables(p.rollbackConfig, 6, false).catch(() => {});
      lastApplied = p.rollbackConfig;
    }
  } catch (err) {
    console.error("[firewall] ROLLBACK FAILED:", err instanceof Error ? err.message : err);
  }
  await disarmSystemdRollback();
  lastRollback = { changeId: p.changeId, at: new Date().toISOString(), reason };
  console.warn(`[firewall] change ${p.changeId} rolled back: ${reason}`);
}

async function armRollback(changeId: string, timeoutSec: number, rollbackScript: string, rollbackConfig: FirewallConfig | null) {
  if (pending) {
    // A newer unconfirmed change: keep rolling back to the last CONFIRMED state.
    clearTimeout(pending.timer);
    rollbackScript = pending.rollbackScript;
    rollbackConfig = pending.rollbackConfig;
  }
  await writeFileAtomic(ROLLBACK_RULESET, rollbackScript);
  // Backup timer outside this process: restores the deny layer even if the
  // runner and the API both die before the change is confirmed.
  await disarmSystemdRollback();
  await tryRun("systemd-run", [
    `--unit=${ROLLBACK_UNIT}`,
    `--on-active=${timeoutSec + 20}s`,
    "--timer-property=AccuracySec=1s",
    "--description=AuxiNux Virtua firewall automatic rollback (unconfirmed change)",
    "/usr/sbin/nft", "-f", ROLLBACK_RULESET,
  ]);
  const timer = setTimeout(() => {
    void serialize(() => rollbackNow("not confirmed in time"));
  }, timeoutSec * 1000);
  timer.unref?.();
  pending = { changeId, expiresAt: Date.now() + timeoutSec * 1000, timer, rollbackScript, rollbackConfig };
}

export interface ApplyResult {
  ok: true;
  enabled: boolean;
  appliedRules: number;
  pendingConfirm?: { changeId: string; expiresAt: string };
  migratedLegacyRules?: string[];
}

async function applyConfig(cfg: FirewallConfig, opts: { changeId?: string; confirmTimeoutSec?: number }): Promise<ApplyResult> {
  if (!(await commandExists("nft"))) {
    if (cfg.enabled) throw new Error("nft (nftables) is not installed: the firewall cannot be enforced. Install the 'nftables' package.");
  }
  const hasNft = await commandExists("nft");
  // Bans and trusted logins live in kernel sets: carry them over the reload.
  const preserved = hasNft ? await readPreservedElements() : {};
  const script = buildNftScript(cfg, preserved);
  assertAdminAccess(cfg, script);
  await fs.mkdir(FIREWALL_DIR, { recursive: true, mode: 0o700 });

  // 1. Validate everything first — nothing is touched if any part is rejected.
  if (hasNft) await nftLoad(script, true);
  await applyIptables(cfg, 4, true);
  await applyIptables(cfg, 6, true).catch((err) => {
    console.warn("[firewall] ip6tables validation skipped:", err instanceof Error ? err.message : err);
  });

  const rollbackScript = hasNft ? await snapshotNft() : "";
  const previous = lastApplied ?? (await readCommitted());

  // 2. Apply: accept mirror + forwards first, then the deny layer (atomic).
  try {
    await applyIptables(cfg, 4, false);
    await applyIptables(cfg, 6, false).catch((err) => {
      console.warn("[firewall] ip6tables mirror not applied:", err instanceof Error ? err.message : err);
    });
    if (hasNft) await nftLoad(script);
  } catch (err) {
    if (hasNft) await nftLoad(rollbackScript).catch(() => {});
    if (previous) await applyIptables(previous, 4, false).catch(() => {});
    throw err;
  }

  // 3. Verify what the kernel really holds; restore the previous state otherwise.
  if (hasNft) {
    const problem = await verifyKernel(cfg);
    if (problem) {
      await nftLoad(rollbackScript).catch(() => {});
      if (previous) await applyIptables(previous, 4, false).catch(() => {});
      throw new Error(`Firewall verification failed, previous rules restored: ${problem}`);
    }
  }
  lastApplied = cfg;

  const migrated = await migrateLegacyInstallerRules(cfg.webPorts.find((p) => p.key === "admin:webui")?.port ?? 8441)
    .catch((err) => {
      console.warn("[firewall] legacy migration failed:", err instanceof Error ? err.message : err);
      return [] as string[];
    });

  // 4. Persist now, or wait for the admin's confirmation (auto-rollback otherwise).
  let pendingConfirm: ApplyResult["pendingConfirm"];
  if (opts.changeId && opts.confirmTimeoutSec) {
    const timeout = Math.max(MIN_CONFIRM_SEC, Math.min(MAX_CONFIRM_SEC, Math.round(opts.confirmTimeoutSec)));
    await armRollback(opts.changeId, timeout, rollbackScript, previous);
    pendingConfirm = { changeId: opts.changeId, expiresAt: new Date(pending!.expiresAt).toISOString() };
  } else if (!pending) {
    await commit(cfg);
  }
  // While a change awaits confirmation, automatic applies are not persisted:
  // a reboot in that window comes back on the last confirmed rules.

  return {
    ok: true,
    enabled: cfg.enabled,
    appliedRules: cfg.rules.length,
    pendingConfirm,
    migratedLegacyRules: migrated.length ? migrated : undefined,
  };
}

async function confirmChange(changeId: string) {
  if (pending && pending.changeId === changeId) {
    clearTimeout(pending.timer);
    pending = null;
    await disarmSystemdRollback();
    await fs.rm(ROLLBACK_RULESET, { force: true });
    if (lastApplied) await commit(lastApplied);
    return { ok: true, confirmed: true };
  }
  if (lastRollback?.changeId === changeId) {
    return { ok: false, confirmed: false, rolledBack: true, at: lastRollback.at, reason: lastRollback.reason };
  }
  return { ok: false, confirmed: false, rolledBack: false, reason: "unknown or already confirmed change" };
}

// ── Status (read back from the kernel) ──────────────────────────────────────

async function readSshPort() {
  const sshdT = await tryRun("sshd", ["-T"]);
  const fromT = sshdT?.match(/^port (\d+)$/m)?.[1];
  if (fromT) return parseInt(fromT, 10);
  const sshdConfig = await fs.readFile("/etc/ssh/sshd_config", "utf8").catch(() => "");
  const match = sshdConfig.match(/^\s*Port\s+(\d+)\s*$/m);
  return match ? parseInt(match[1], 10) : 22;
}

async function getStatus() {
  const sshPort = await readSshPort();
  const committed = await readCommitted();
  const desired = lastApplied ?? committed;
  const apiPort = desired?.webPorts.find((p) => p.key === "admin:webui")?.port ?? 8441;
  const hasNft = await commandExists("nft");
  // -t (terse): chains and counters without the (possibly large) set contents.
  const listing = hasNft ? await tryRun("nft", ["-t", "list", "table", NFT_FAMILY, NFT_TABLE]) : null;
  const chains = listing ? parseNftTable(listing) : {};
  const parsed = chains[NFT_INPUT_CHAIN] ?? { policy: null, rules: [] as EffectiveInputRule[] };
  const enforced = parsed.policy === "drop";
  const protectionRules = [...(chains.protect?.rules ?? []), ...(chains.scan?.rules ?? [])];
  const counter = (comment: string) => protectionRules.find((r) => r.comment === comment)?.packets ?? 0;
  const setSize = async (name: string) => {
    const json = await tryRun("nft", ["-j", "list", "set", NFT_FAMILY, NFT_TABLE, name]);
    return json ? parseNftSetElements(json).length : 0;
  };
  const protectionActiveNow = Boolean(chains.protect);

  const v4 = await tryRun("iptables", ["-w", "-S", "INPUT"]);
  const v6 = await tryRun("ip6tables", ["-w", "-S", "INPUT"]);
  const third4 = v4 !== null ? classifyThirdPartyInputRules(v4, "ipv4", apiPort) : null;
  const third6 = v6 !== null ? classifyThirdPartyInputRules(v6, "ipv6", apiPort) : null;
  const firstRule = (out: string | null) => out?.split("\n").find((l) => l.startsWith("-A INPUT "))?.trim() ?? null;

  const fwd = await tryRun("iptables", ["-w", "-S", IPT_FORWARD_CHAIN]);
  const nat = await tryRun("iptables", ["-w", "-t", "nat", "-S", IPT_NAT_PREROUTING_CHAIN]);
  const forwardKeys = [...new Set([...parseIptablesComments(fwd ?? ""), ...parseIptablesComments(nat ?? "")])];

  const chainsMatch = (cfg: FirewallConfig) => Object.entries(expectedChainComments(cfg)).every(([name, want]) => {
    const got = (chains[name]?.rules ?? []).map((r) => r.comment);
    return want.length === got.length && want.every((c, i) => c === got[i]);
  });
  const inSync = desired
    ? (desired.enabled ? enforced && chainsMatch(desired) : listing === null)
    : listing === null;

  const tables = hasNft ? (await tryRun("nft", ["list", "tables"]))?.split("\n").map((l) => l.trim()).filter(Boolean) ?? [] : [];
  const migrationLog = await fs.readFile(MIGRATION_LOG, "utf8").catch(() => "");

  const warnings: string[] = [];
  if (!hasNft) warnings.push("nftables (nft) is not installed: the default-deny policy cannot be enforced.");
  if (desired?.enabled && !enforced) warnings.push("The firewall is enabled in Virtua but the default-deny chain is NOT loaded in the kernel.");
  if (desired && !inSync) warnings.push("Kernel rules differ from the Virtua configuration — run Resync.");
  const exposed = [...(third4?.rules ?? []), ...(third6?.rules ?? [])].filter((r) => r.opens);
  if (!enforced && exposed.length) warnings.push(`${exposed.length} third-party INPUT ACCEPT rule(s) are active and not filtered by Virtua.`);

  return {
    backend: "nftables",
    enabled: enforced,
    desiredEnabled: desired?.enabled ?? false,
    inSync,
    sshPort,
    protectSsh: desired?.protectSsh ?? true,
    protectedPorts: [
      ...(desired?.webPorts ?? [{ key: "admin:webui", port: apiPort, protocol: "tcp" as const, label: "Virtua web UI" }]),
      ...((desired?.protectSsh ?? true) ? [{ key: "admin:ssh", port: sshPort, protocol: "tcp" as const, label: "SSH" }] : []),
    ],
    families: ["ipv4", "ipv6"],
    inputPolicy: { ipv4: third4?.policy ?? null, ipv6: third6?.policy ?? null },
    effectiveInputRules: parsed.rules,
    defaultDenyPackets: parsed.rules.find((r) => r.comment === "virtua:system:default-deny")?.packets ?? 0,
    appliedForwardKeys: forwardKeys,
    mirror: {
      ipv4First: firstRule(v4) === `-A INPUT -j ${IPT_INPUT_CHAIN}`,
      ipv6First: v6 === null ? null : firstRule(v6) === `-A INPUT -j ${IPT_INPUT_CHAIN}`,
    },
    thirdPartyInputRules: [...(third4?.rules ?? []), ...(third6?.rules ?? [])],
    otherNftTables: tables.filter((t) => t !== `table ${NFT_FAMILY} ${NFT_TABLE}`),
    trustedInterfaces: desired?.trustedInterfaces ?? [],
    guestBridges: desired?.guestBridges ?? DEFAULT_GUEST_BRIDGES,
    pendingConfirm: pending ? { changeId: pending.changeId, expiresAt: new Date(pending.expiresAt).toISOString() } : null,
    lastRollback,
    migrationLog: migrationLog || null,
    protection: {
      ...(desired?.protection ?? DEFAULT_PROTECTION),
      active: protectionActiveNow,
      sensitivePorts: `${desired?.sshPort ?? sshPort}, ${RDP_RANGE}`,
      bannedCount: protectionActiveNow ? (await setSize("banned4")) + (await setSize("banned6")) : 0,
      loginTrustedCount: protectionActiveNow ? (await setSize("login4")) + (await setSize("login6")) : 0,
      droppedBanned: counter("virtua:protect:banned4") + counter("virtua:protect:banned6"),
      droppedBruteforce: counter("virtua:protect:bruteforce4") + counter("virtua:protect:bruteforce6"),
      droppedFlood: counter("virtua:protect:flood4") + counter("virtua:protect:flood6"),
      scanBans: counter("virtua:scan:ports4") + counter("virtua:scan:ports6"),
    },
    warnings,
  };
}

// ── Bans and trusted logins (kernel sets) ───────────────────────────────────

async function tableHasProtection(): Promise<boolean> {
  return (await tryRun("nft", ["list", "set", NFT_FAMILY, NFT_TABLE, "banned4"])) !== null;
}

async function listBans() {
  const read = async (name: PreservedSet) => {
    const json = await tryRun("nft", ["-j", "list", "set", NFT_FAMILY, NFT_TABLE, name]);
    return json ? parseNftSetElements(json) : [];
  };
  const fmt = (family: "ipv4" | "ipv6") => (e: { val: string; expires: number }) => ({
    ip: family === "ipv6" ? `${e.val}/64` : e.val,
    family,
    expiresInSec: e.expires,
  });
  return {
    active: await tableHasProtection(),
    banned: [...(await read("banned4")).map(fmt("ipv4")), ...(await read("banned6")).map(fmt("ipv6"))]
      .sort((a, b) => b.expiresInSec - a.expiresInSec),
    loginTrusted: [...(await read("login4")).map(fmt("ipv4")), ...(await read("login6")).map(fmt("ipv6"))]
      .sort((a, b) => b.expiresInSec - a.expiresInSec),
  };
}

async function setElement(op: "add" | "delete", set: string, element: string) {
  return run("nft", [op, "element", NFT_FAMILY, NFT_TABLE, set, `{ ${element} }`]);
}

async function unbanIp(ip: string) {
  const { family, key } = banKey(ip);
  const set = family === "ipv4" ? "banned4" : "banned6";
  const removed = (await tryRun("nft", ["delete", "element", NFT_FAMILY, NFT_TABLE, set, `{ ${key} }`])) !== null;
  return { ok: true, ip: key, removed };
}

async function banIp(ip: string, seconds: number) {
  if (isLoopbackIp(ip)) throw new Error("Refusing to ban a loopback address");
  if (!(await tableHasProtection())) throw new Error("Abuse protection is not active (enable the firewall and the protection first)");
  const { family, key } = banKey(ip);
  const secs = boundedInt(seconds, 3600, 60, 365 * 86400, "seconds");
  const set = family === "ipv4" ? "banned4" : "banned6";
  await tryRun("nft", ["delete", "element", NFT_FAMILY, NFT_TABLE, set, `{ ${key} }`]);
  await setElement("add", set, `${key} timeout ${secs}s`);
  return { ok: true, ip: key, seconds: secs };
}

/**
 * A successful login proves who the client is: its address is exempted from
 * counting and banning for `seconds`, and an existing ban on it is lifted.
 */
async function trustLoginIp(ip: string, seconds: number) {
  if (isLoopbackIp(ip)) return { ok: true, skipped: "loopback" };
  if (!(await tableHasProtection())) return { ok: true, skipped: "protection inactive" };
  const { family, key } = banKey(ip);
  const secs = boundedInt(seconds, 7 * 86400, 60, 90 * 86400, "seconds");
  const login = family === "ipv4" ? "login4" : "login6";
  await tryRun("nft", ["delete", "element", NFT_FAMILY, NFT_TABLE, login, `{ ${key} }`]);
  await setElement("add", login, `${key} timeout ${secs}s`);
  await tryRun("nft", ["delete", "element", NFT_FAMILY, NFT_TABLE, family === "ipv4" ? "banned4" : "banned6", `{ ${key} }`]);
  return { ok: true, ip: key, seconds: secs };
}

async function untrustLoginIp(ip: string) {
  const { family, key } = banKey(ip);
  await tryRun("nft", ["delete", "element", NFT_FAMILY, NFT_TABLE, family === "ipv4" ? "login4" : "login6", `{ ${key} }`]);
  return { ok: true, ip: key };
}

// ── Watchdog ────────────────────────────────────────────────────────────────

/**
 * Every minute: if the committed policy is "enabled" but the deny table is gone
 * (`nft flush ruleset`, nftables.service restart, manual tampering…), reload it
 * from the persisted ruleset; keep the accept mirror first in INPUT.
 */
async function watchdogTick() {
  if (pending) return;
  const committed = await readCommitted();
  if (!committed?.enabled) return;
  if (!(await commandExists("nft"))) return;
  const listing = await tryRun("nft", ["list", "chain", NFT_FAMILY, NFT_TABLE, NFT_INPUT_CHAIN]);
  const parsed = listing ? parseNftInputChain(listing) : null;
  if (!parsed || parsed.policy !== "drop") {
    console.warn("[firewall] watchdog: default-deny table missing — reloading the persisted ruleset");
    await nftLoad(buildNftScript(committed)).catch((err) => console.error("[firewall] watchdog reload failed:", err instanceof Error ? err.message : err));
  }
  for (const family of [4, 6] as const) {
    const { ipt } = iptBins(family);
    if ((await tryRun(ipt, ["-w", "-S", IPT_INPUT_CHAIN])) === null) {
      await applyIptables(committed, family, false).catch(() => {});
    } else {
      await ensureJumpFirst(ipt, "filter", "INPUT", IPT_INPUT_CHAIN).catch(() => {});
    }
  }
}

/** One watchdog pass (exported for the integration tests). */
export function runFirewallWatchdogOnce(): Promise<void> {
  return serialize(() => watchdogTick());
}

export function startFirewallWatchdog() {
  if (watchdogTimer) return;
  const tick = () => { void serialize(() => watchdogTick()).catch((err) => console.warn("[firewall] watchdog:", err instanceof Error ? err.message : err)); };
  setTimeout(tick, 5_000).unref?.();
  watchdogTimer = setInterval(tick, WATCHDOG_INTERVAL_MS);
  watchdogTimer.unref?.();
}

// ── Runner entry points ─────────────────────────────────────────────────────

export async function handleFirewall(action: string, params: Record<string, unknown>): Promise<unknown> {
  switch (action) {
    case "network_firewall_status":
      return getStatus();
    case "network_firewall_apply": {
      const cfg = normalizeConfig(params);
      const changeId = typeof params.changeId === "string" && /^[A-Za-z0-9-]{4,64}$/.test(params.changeId) ? params.changeId : undefined;
      const confirmTimeoutSec = typeof params.confirmTimeoutSec === "number" ? params.confirmTimeoutSec : undefined;
      return serialize(() => applyConfig(cfg, { changeId, confirmTimeoutSec }));
    }
    case "network_firewall_confirm":
      return serialize(() => confirmChange(String(params.changeId ?? "")));
    case "network_firewall_bans":
      return listBans();
    case "network_firewall_ban":
      return serialize(() => banIp(String(params.ip ?? ""), Number(params.seconds ?? 3600)));
    case "network_firewall_unban":
      return serialize(() => unbanIp(String(params.ip ?? "")));
    case "network_firewall_trust_login":
      return serialize(() => trustLoginIp(String(params.ip ?? ""), Number(params.seconds ?? 7 * 86400)));
    case "network_firewall_untrust_login":
      return serialize(() => untrustLoginIp(String(params.ip ?? "")));
    case "network_firewall_preview": {
      const cfg = normalizeConfig(params);
      return { nft: buildNftScript(cfg), iptables4: buildIptablesRestore(cfg, 4), iptables6: buildIptablesRestore(cfg, 6) };
    }
    default:
      throw new Error(`Unknown firewall action: ${action}`);
  }
}
