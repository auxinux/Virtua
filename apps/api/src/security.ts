/**
 * Pure security helpers used by server.ts (kept here so they can be unit
 * tested without booting the API).
 */
import * as net from "net";
import * as path from "path";

// ── SSRF: addresses a user-supplied download URL may never reach ────────────

const BLOCKED_V4: Array<[string, number]> = [
  ["0.0.0.0", 8],        // "this" network
  ["10.0.0.0", 8],       // private
  ["100.64.0.0", 10],    // carrier-grade NAT
  ["127.0.0.0", 8],      // loopback
  ["169.254.0.0", 16],   // link-local (cloud metadata)
  ["172.16.0.0", 12],    // private
  ["192.0.0.0", 24],     // IETF protocol assignments
  ["192.0.2.0", 24],     // TEST-NET-1
  ["192.88.99.0", 24],   // 6to4 relay anycast
  ["192.168.0.0", 16],   // private
  ["198.18.0.0", 15],    // benchmarking
  ["198.51.100.0", 24],  // TEST-NET-2
  ["203.0.113.0", 24],   // TEST-NET-3
  ["224.0.0.0", 4],      // multicast
  ["240.0.0.0", 4],      // reserved + broadcast
];

const BLOCKED_V6: Array<[string, number]> = [
  ["::", 128],           // unspecified
  ["::1", 128],          // loopback
  ["100::", 64],         // discard-only
  ["2001:db8::", 32],    // documentation
  ["fc00::", 7],         // unique local
  ["fe80::", 10],        // link-local
  ["fec0::", 10],        // deprecated site-local
  ["ff00::", 8],         // multicast
];

const blockList = new net.BlockList();
for (const [addr, prefix] of BLOCKED_V4) blockList.addSubnet(addr, prefix, "ipv4");
for (const [addr, prefix] of BLOCKED_V6) blockList.addSubnet(addr, prefix, "ipv6");

/** Expand an IPv6 literal to its 8 16-bit groups (null when malformed). */
function ipv6Groups(address: string): number[] | null {
  let addr = address.split("%")[0].toLowerCase();
  let tail: number[] = [];
  const dotted = addr.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    if (net.isIPv4(dotted[2]) === false) return null;
    const o = dotted[2].split(".").map(Number);
    tail = [(o[0] << 8) | o[1], (o[2] << 8) | o[3]];
    addr = dotted[1].endsWith("::") ? dotted[1] : dotted[1].slice(0, -1);
  }
  const halves = addr.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string) => (part === "" ? [] : part.split(":").map((h) => (/^[0-9a-f]{1,4}$/.test(h) ? parseInt(h, 16) : NaN)));
  const head = parse(halves[0]);
  const rest = halves.length === 2 ? parse(halves[1]) : [];
  if ([...head, ...rest].some((n) => Number.isNaN(n))) return null;
  const known = head.length + rest.length + tail.length;
  if (halves.length === 1) return known === 8 ? [...head, ...tail] : null;
  if (known > 7) return null;
  return [...head, ...new Array(8 - known).fill(0), ...rest, ...tail];
}

/** IPv4 address embedded in an IPv4-mapped / -compatible / NAT64 IPv6 address. */
export function embeddedIpv4(address: string): string | null {
  const g = ipv6Groups(address);
  if (!g) return null;
  const v4 = () => `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`;
  const zeros = (from: number, to: number) => g.slice(from, to).every((x) => x === 0);
  if (zeros(0, 5) && g[5] === 0xffff) return v4();                 // ::ffff:a.b.c.d
  if (zeros(0, 4) && g[4] === 0xffff && g[5] === 0) return v4();   // ::ffff:0:a.b.c.d (SIIT)
  if (zeros(0, 6) && (g[6] !== 0 || g[7] > 1)) return v4();        // ::a.b.c.d (deprecated)
  if (g[0] === 0x64 && g[1] === 0xff9b && zeros(2, 6)) return v4(); // 64:ff9b::/96 NAT64
  return null;
}

/** True when a download may NOT connect to this address (loopback, private, link-local…). */
export function isBlockedIpAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) return blockList.check(address, "ipv4");
  if (family === 6) {
    const v4 = embeddedIpv4(address);
    if (v4) return blockList.check(v4, "ipv4");
    return blockList.check(address.split("%")[0], "ipv6");
  }
  return true; // not an IP literal: refuse
}

export interface LookupResult { address: string; family: number }
export type HostLookup = (hostname: string) => Promise<LookupResult[]>;

export interface SafeDownloadTarget {
  /** Final URL (after redirects) to download. */
  url: string;
  hostname: string;
  port: number;
  /** Vetted address the download must connect to (pins DNS). */
  address: string;
  family: number;
  contentLength?: number;
}

export interface ProbeResult { status: number; location?: string; contentLength?: number }
/** Issue one request to `url`, connecting ONLY to `address`, without following redirects. */
export type PinnedProbe = (url: URL, address: string, family: number) => Promise<ProbeResult>;

function urlError(message: string): Error {
  return Object.assign(new Error(message), { statusCode: 400 });
}

/** Parse + vet a URL and resolve its host to one public address. */
export async function vetDownloadUrl(raw: string, lookup: HostLookup): Promise<{ url: URL; address: string; family: number }> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw urlError("Invalid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw urlError("Only HTTP and HTTPS protocols are allowed for downloads");
  if (url.username || url.password) throw urlError("Credentials in download URLs are not allowed");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (!host) throw urlError("Invalid URL");
  let addresses: LookupResult[];
  if (net.isIP(host)) {
    addresses = [{ address: host, family: net.isIP(host) }];
  } else {
    if (/^localhost$|\.localhost$/i.test(host)) throw urlError("Downloads from private or loopback addresses are not allowed");
    try {
      addresses = await lookup(host);
    } catch {
      throw urlError(`Cannot resolve ${host}`);
    }
  }
  if (!addresses.length) throw urlError(`Cannot resolve ${host}`);
  // Every answer must be public: otherwise a later resolution could pick the private one.
  if (addresses.some((a) => isBlockedIpAddress(a.address))) {
    throw urlError("Downloads from private or loopback addresses are not allowed");
  }
  return { url, address: addresses[0].address, family: addresses[0].family };
}

/**
 * Resolve a user-supplied URL to a vetted final target: every hop (initial
 * URL and each redirect) is re-resolved and checked, and requests are pinned
 * to the vetted address so a DNS answer cannot change between check and use.
 */
export async function resolveSafeDownloadTarget(
  raw: string,
  lookup: HostLookup,
  probe: PinnedProbe,
  maxRedirects = 5,
): Promise<SafeDownloadTarget> {
  let current = raw;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const vetted = await vetDownloadUrl(current, lookup);
    const result = await probe(vetted.url, vetted.address, vetted.family);
    if (result.status >= 300 && result.status < 400 && result.location) {
      current = new URL(result.location, vetted.url).toString();
      continue;
    }
    if (result.status < 200 || result.status >= 300) throw urlError(`Download failed: HTTP ${result.status}`);
    const port = vetted.url.port ? parseInt(vetted.url.port, 10) : vetted.url.protocol === "https:" ? 443 : 80;
    return {
      url: vetted.url.toString(),
      hostname: vetted.url.hostname.replace(/^\[|\]$/g, ""),
      port,
      address: vetted.address,
      family: vetted.family,
      contentLength: result.contentLength,
    };
  }
  throw urlError("Too many redirects");
}

/** curl --resolve entry pinning hostname:port to the vetted address. */
export function curlResolveArg(target: Pick<SafeDownloadTarget, "hostname" | "port" | "address" | "family">): string {
  const addr = target.family === 6 ? `[${target.address}]` : target.address;
  return `${target.hostname}:${target.port}:${addr}`;
}

// ── Docker ids: exact or (long-enough hex) prefix match, never LIKE ─────────

const DOCKER_ID_PREFIX = /^[0-9a-f]{12,64}$/i;

/** Whether two Docker container references designate the same container. */
export function dockerIdsMatch(a: string, b: string): boolean {
  if (a === b) return true;
  if (!DOCKER_ID_PREFIX.test(a) || !DOCKER_ID_PREFIX.test(b)) return false;
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x.startsWith(y) || y.startsWith(x);
}

/**
 * SQL predicate matching `column` against the named parameter `@id` the same
 * way as dockerIdsMatch (exact, or both ≥12 hex chars and one prefixes the
 * other). Uses substr() — no LIKE, so `%`/`_` in an id are plain characters.
 * The caller must pass `{ id, idPrefix }` where idPrefix = isDockerIdPrefix(id) ? 1 : 0.
 */
export function dockerIdSqlMatch(column: string): string {
  return `(${column} = @id OR (@idPrefix = 1 AND length(${column}) >= 12
    AND ${column} NOT GLOB '*[^0-9a-fA-F]*'
    AND (lower(substr(${column}, 1, length(@id))) = lower(@id) OR lower(substr(@id, 1, length(${column}))) = lower(${column}))))`;
}

export function dockerIdSqlParams(id: string): { id: string; idPrefix: number } {
  return { id, idPrefix: DOCKER_ID_PREFIX.test(id) ? 1 : 0 };
}

// ── Docker spec policy for non-admin users (H1) ─────────────────────────────

/** Whether `child` is `parent` or inside it (both absolute, already normalized). */
export function isPathInside(child: string, parent: string): boolean {
  const c = path.resolve(child);
  const p = path.resolve(parent);
  if (c === p) return true;
  return c.startsWith(p.endsWith(path.sep) ? p : `${p}${path.sep}`);
}

export interface DockerSpecForPolicy {
  privileged?: boolean;
  network?: string;
  volumes?: Array<{ hostPath: string }>;
}

/**
 * Non-admin users may not run privileged containers, share the host network
 * namespace, or bind-mount host paths outside the Docker areas of the storage
 * pools they may use. `allowedRoots` are absolute, already realpath'd.
 * Returns the reason when refused, null when allowed.
 */
export function dockerSpecViolation(spec: DockerSpecForPolicy, allowedRoots: string[]): string | null {
  if (spec.privileged) return "Only an administrator can run a privileged container.";
  const network = spec.network?.trim().toLowerCase();
  if (network === "host" || network?.startsWith("container:")) return "Only an administrator can attach a container to the host network.";
  for (const volume of spec.volumes ?? []) {
    const hostPath = volume.hostPath.trim();
    if (!path.isAbsolute(hostPath) || hostPath.includes("\0")) return `Invalid volume path: ${hostPath}`;
    if (!allowedRoots.some((root) => isPathInside(hostPath, root))) {
      return `Volume ${hostPath} is outside the Docker storage area: only an administrator can mount other host paths.`;
    }
  }
  return null;
}

// ── Throttle for unauthenticated security log entries ───────────────────────

export interface LogThrottleOptions { max: number; windowMs: number; maxKeys: number; now: () => number }

/**
 * Lets at most `max` entries per key (client address) through per window, so
 * anonymous clients cannot flood the (never-cleared) security log. When the
 * window rolls over, `allow` reports how many were suppressed so the caller
 * can write one summary line.
 */
export class LogThrottle {
  private readonly opts: LogThrottleOptions;
  private readonly entries = new Map<string, { start: number; count: number }>();

  constructor(opts: Partial<LogThrottleOptions> = {}) {
    this.opts = { max: 20, windowMs: 10 * 60_000, maxKeys: 10_000, now: () => Date.now(), ...opts };
  }

  allow(key: string): { allowed: boolean; suppressed: number } {
    const now = this.opts.now();
    let entry = this.entries.get(key);
    let suppressed = 0;
    if (entry && now - entry.start >= this.opts.windowMs) {
      suppressed = Math.max(0, entry.count - this.opts.max);
      this.entries.delete(key);
      entry = undefined;
    }
    if (!entry) {
      if (this.entries.size >= this.opts.maxKeys) {
        const oldest = this.entries.keys().next().value;
        if (oldest !== undefined) this.entries.delete(oldest);
      }
      entry = { start: now, count: 0 };
      this.entries.set(key, entry);
    }
    entry.count += 1;
    return { allowed: entry.count <= this.opts.max, suppressed };
  }
}

// ── Resource locks: derive the target from the ROUTED url ──────────────────

export type LockResourceType = "vm" | "lxc" | "docker";

/**
 * Lock target from the matched route template (e.g. "/api/vms/:name/config")
 * and Fastify's decoded params, so percent-encoding or case tricks in the raw
 * URL cannot dodge the check.
 */
export function lockTargetFromRoute(
  routeUrl: string | undefined,
  params: Record<string, unknown> | undefined,
): { type: LockResourceType; id: string; rest: string[] } | null {
  if (!routeUrl) return null;
  const seg = routeUrl.split("?")[0].split("/").filter(Boolean).map((part) => {
    if (!part.startsWith(":")) return part;
    const name = part.slice(1).replace(/\(.*$/, "");
    const value = params?.[name];
    return typeof value === "string" ? value : String(value ?? "");
  });
  if (seg[0] !== "api") return null;
  const i = seg[1] === "internal" ? 2 : 1;
  const kind = seg[i];
  if (kind === "vms") {
    if (!seg[i + 1]) return null;
    return { type: "vm", id: seg[i + 1], rest: seg.slice(i + 2) };
  }
  if (kind === "lxc") {
    if (!seg[i + 1] || seg[i + 1] === "templates") return null;
    return { type: "lxc", id: seg[i + 1], rest: seg.slice(i + 2) };
  }
  if (kind === "docker") {
    if (seg[i + 1] !== "containers" || !seg[i + 2]) return null;
    return { type: "docker", id: seg[i + 2], rest: seg.slice(i + 3) };
  }
  return null;
}

// ── LXC port forwards by non-admins ─────────────────────────────────────────

/** Host ports a non-admin may never forward to a guest (web UI, SSH, privileged ports). */
export function nonAdminForwardPortViolation(hostPort: number, reserved: number[]): string | null {
  if (hostPort < 1024) return `Port ${hostPort}: ports below 1024 can only be forwarded by an administrator.`;
  if (reserved.includes(hostPort)) return `Port ${hostPort} is reserved for the host (web interface or SSH).`;
  return null;
}

// ── Snapshot names ──────────────────────────────────────────────────────────

/** Snapshot names reach virsh/lxc-snapshot argv: never accept one that looks like an option. */
export function isSafeSnapshotRef(name: unknown): name is string {
  return typeof name === "string" && name.length > 0 && name.length <= 128 && !name.startsWith("-") && !/[\0-\x1f/\\]/.test(name);
}

// ── Storage quota ───────────────────────────────────────────────────────────

const GIB = 1024 ** 3;

/** Bytes still allowed under a per-user quota (`maxGb` −1 = unlimited → Infinity). */
export function storageQuotaRemainingBytes(maxGb: number, usedBytes: number): number {
  if (maxGb < 0) return Infinity;
  return Math.max(0, maxGb * GIB - usedBytes);
}
