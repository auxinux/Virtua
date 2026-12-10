import { z } from "zod";

const lxcNameRegex = /^[a-zA-Z][a-zA-Z0-9_-]{0,62}$/;
const macRegex = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i;
const ipv4Re = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
// These values become lines of the LXC config file: strict formats only.
const bridgeSchema = z.string().trim().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,14}$/, "Invalid bridge name");
const lxcIpv4Schema = z.string().trim().refine((v) => {
  if (v === "" || v.toLowerCase() === "dhcp") return true;
  const [ip, prefix, extra] = v.split("/");
  return extra === undefined && ipv4Re.test(ip) && (prefix === undefined || (/^\d{1,2}$/.test(prefix) && Number(prefix) <= 32));
}, "IPv4 must be a.b.c.d/nn, or dhcp");
const lxcGatewaySchema = z.string().trim().refine((v) => v === "" || v === "auto" || ipv4Re.test(v), "Gateway must be an IPv4 address");
const dnsServerSchema = z.string().trim().refine((v) => ipv4Re.test(v) || /^[0-9a-fA-F:]+$/.test(v), "DNS server must be an IP address");

export const CreateLxcSchema = z.object({
  name: z.string().regex(lxcNameRegex),
  dist: z.string().min(1),
  release: z.string().min(1),
  arch: z.string().default("amd64"),
  variant: z.string().optional(),
  cpuCores: z.number().int().min(1).max(128),
  memoryMb: z.number().int().min(64).max(524288),
  diskGb: z.number().int().min(1).max(65536),
  bridge: bridgeSchema.default("lxcbr0"),
  macAddress: z.string().regex(macRegex, "MAC address must use aa:bb:cc:dd:ee:ff format").optional(),
  ipv4: lxcIpv4Schema.optional(),
  ipv4Gateway: lxcGatewaySchema.optional(),
  dnsServers: z.array(dnsServerSchema).max(8).default([]),
  password: z.string().min(6).max(128),
  autostart: z.boolean().default(false),
  description: z.string().max(500).optional(),
  // Storage pool (by name) that should host the container's rootfs. When set,
  // the API resolves it to a path and the runner points lxc.rootfs.path there
  // instead of the default /var/lib/lxc/<name>/rootfs. Optional for backward
  // compatibility: existing callers that omit it keep the legacy location.
  storagePool: z.string().optional(),
  // Debian only: replace the container's apt sources with the AuxiNux DEB mirror
  // and add the VIRTUA KERNEL repo. The server injects the actual repo URLs.
  overwriteSources: z.boolean().default(false),
});

export const UpdateLxcConfigSchema = z.object({
  cpuCores: z.number().int().min(1).max(128).optional(),
  memoryMb: z.number().int().min(64).max(524288).optional(),
  diskGb: z.number().int().min(1).max(65536).optional(),
  bridge: bridgeSchema.optional(),
  macAddress: z.string().regex(macRegex, "MAC address must use aa:bb:cc:dd:ee:ff format").optional(),
  ipv4: lxcIpv4Schema.optional(),
  ipv4Gateway: lxcGatewaySchema.optional(),
  dnsServers: z.array(dnsServerSchema).max(8).optional(),
  autostart: z.boolean().optional(),
  // null remet le conteneur sur le défaut global du nœud.
  restartOnCrash: z.boolean().nullable().optional(),
  description: z.string().max(500).optional(),
  portForwards: z.array(z.object({
    hostPort: z.number().int().min(1).max(65535),
    containerPort: z.number().int().min(1).max(65535),
    protocol: z.enum(["tcp", "udp"]),
  })).optional(),
});

// A single LXC network interface (multi-NIC management).
export const LxcNicSchema = z.object({
  bridge: bridgeSchema,
  macAddress: z.string().regex(macRegex, "MAC address must use aa:bb:cc:dd:ee:ff format").optional(),
  ipv4: lxcIpv4Schema.optional(),          // CIDR or "dhcp"/empty for DHCP
  ipv4Gateway: lxcGatewaySchema.optional(),
});
export type LxcNicInput = z.infer<typeof LxcNicSchema>;

export const BackupLxcSchema = z.object({
  storagePool: z.string().min(1).default("local"),
  format: z.enum(["tar.gz", "archive"]).default("tar.gz"),
  compress: z.boolean().default(true),
  // zstd compression level (1 fastest … 19 max ratio); 3 is the default: multi-threaded
  // it runs at disk speed, while 9 made large backups CPU-bound.
  compressionLevel: z.number().int().min(1).max(19).default(3),
});

export const GpuDeviceAssignmentSchema = z.object({
  id: z.enum(["dri", "nvidia"]),
});

export type CreateLxcInput = z.infer<typeof CreateLxcSchema>;
export type UpdateLxcConfigInput = z.infer<typeof UpdateLxcConfigSchema>;
export type BackupLxcInput = z.infer<typeof BackupLxcSchema>;
export type GpuDeviceAssignmentInput = z.infer<typeof GpuDeviceAssignmentSchema>;
