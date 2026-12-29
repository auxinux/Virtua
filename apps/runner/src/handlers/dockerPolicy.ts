import * as path from "path";

/**
 * Runner-side guard rails for Docker container creation/recreation (audit H1,
 * defense in depth — the API is the primary gate).
 *
 * Caller contract: the API passes `trustedCaller: true` in the docker_run /
 * docker_recreate / docker_migration_import params ONLY when the request comes
 * from an administrator (or from a node-token internal route, which is already
 * root-equivalent). Any other value — including the field being absent — is
 * treated as an UNTRUSTED caller, for which the runner refuses:
 *   - `--privileged`,
 *   - the `host` network mode,
 *   - bind mounts of sensitive host paths (/, /etc, /root, /proc, /sys, /dev,
 *     the Docker socket, system binaries, Virtua's own install...),
 *   - (cap_add / devices are not exposed by the runner at all).
 *
 * For a trusted caller only the structural checks (absolute path, no "..",
 * no control characters) apply.
 */

/** Paths a non-admin must never bind into a container (nor any child of them). */
export const DANGEROUS_BIND_ROOTS: readonly string[] = [
  "/etc",
  "/root",
  "/proc",
  "/sys",
  "/dev",
  "/boot",
  "/run",
  "/var/run",
  "/var/lib/docker",
  "/var/lib/containerd",
  "/var/lib/lxc",
  "/var/lib/libvirt",
  "/var/lib/auxinuxvirtual/db",
  "/var/lib/auxinux/db",
  "/var/lib/auxinux-vdm",
  "/usr",
  "/bin",
  "/sbin",
  "/lib",
  "/lib32",
  "/lib64",
  "/libx32",
  "/opt/auxinux-virtua",
  "/opt/auxinux-vdm",
  "/opt/auxinuxvirtual",
  "/home",
  // Writing there is running code as root on the host (cron and at jobs,
  // packages, units, cloud-init), reading there is the secrets of other guests.
  "/var/spool",
  "/var/backups",
  "/var/log",
  "/var/cache/apt",
  "/var/cache/lxc",
  "/var/cache/debconf",
  "/var/lib/apt",
  "/var/lib/dpkg",
  "/var/lib/systemd",
  "/var/lib/cloud",
  "/var/lib/sudo",
  "/var/lib/polkit-1",
  "/var/lib/containers",
  "/var/lib/lxcsnaps",
  "/var/lib/NetworkManager",
  "/var/lib/auxinux-virtua-setup",
  ...["/var/lib/auxinuxvirtual", "/var/lib/auxinux"].flatMap((base) => (
    ["ssl", "rdp", "firewall", "compose", "snapshots", "usb", "initial-admin-password"].map((name) => `${base}/${name}`)
  )),
];

/** Structural validation: absolute, no traversal, no control chars. Returns the normalized path. */
export function normalizeBindHostPath(value: unknown, field = "volume hostPath"): string {
  if (typeof value !== "string") throw new Error(`Invalid ${field}: must be a string`);
  const trimmed = value.trim();
  if (!trimmed.startsWith("/") || /[\n\r\0\t]/.test(trimmed) || trimmed.split("/").includes("..") || trimmed.includes("..")) {
    throw new Error(`Invalid ${field}: must be an absolute path without traversal`);
  }
  if (trimmed.includes(":")) {
    // `-v src:dst:mode` — a ':' in the source would shift the fields.
    throw new Error(`Invalid ${field}: ':' is not allowed in a bind mount path`);
  }
  let normalized = path.posix.normalize(trimmed);
  if (normalized.length > 1 && normalized.endsWith("/")) normalized = normalized.slice(0, -1);
  return normalized;
}

/**
 * True when binding `hostPath` would expose a sensitive host location: the path
 * is one of DANGEROUS_BIND_ROOTS, lives under one of them, or is an ancestor of
 * one (binding "/" or "/var" exposes /etc or the Docker socket too).
 */
export function isDangerousBindPath(hostPath: string): boolean {
  const p = normalizeBindHostPath(hostPath);
  if (p === "/") return true;
  for (const root of DANGEROUS_BIND_ROOTS) {
    if (p === root || p.startsWith(`${root}/`) || root.startsWith(`${p}/`)) return true;
  }
  // The Docker socket may also be reached through odd paths.
  if (/(^|\/)docker\.sock$/.test(p) || /(^|\/)containerd\.sock$/.test(p)) return true;
  return false;
}

export interface DockerSecurityRequest {
  privileged: boolean;
  network?: string;
  /** Host paths of bind mounts, each already resolved (realpath) when possible. */
  bindHostPaths: string[];
}

/** Throws when an untrusted caller asks for a host-escalating container config. */
export function assertDockerConfigAllowed(req: DockerSecurityRequest, trustedCaller: boolean): void {
  if (trustedCaller) return;
  if (req.privileged) {
    throw Object.assign(new Error("Privileged Docker containers are reserved to administrators"), { code: "FORBIDDEN_PRIVILEGED" });
  }
  if (req.network === "host") {
    throw Object.assign(new Error("The host network mode is reserved to administrators"), { code: "FORBIDDEN_HOST_NETWORK" });
  }
  for (const hostPath of req.bindHostPaths) {
    if (isDangerousBindPath(hostPath)) {
      throw Object.assign(new Error(`Bind mount of host path '${hostPath}' is reserved to administrators`), { code: "FORBIDDEN_BIND" });
    }
  }
}

/** Only the literal boolean `true` marks a trusted caller. */
export function isTrustedCaller(params: Record<string, unknown> | undefined | null): boolean {
  return Boolean(params) && (params as Record<string, unknown>).trustedCaller === true;
}
