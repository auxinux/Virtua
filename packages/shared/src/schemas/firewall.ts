import { z } from "zod";

const ipv4Regex = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const ipv4CidrRegex = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\/(?:3[0-2]|[12]?\d))?$/;
// IPv6 address or prefix (strict structure is re-checked by the runner before
// anything reaches the kernel).
const ipv6CidrRegex = /^(?=.*:)[0-9A-Fa-f:.]{2,45}(?:\/(?:12[0-8]|1[01]\d|[1-9]?\d))?$/;
const ifaceRegex = /^[A-Za-z][A-Za-z0-9_.-]{0,14}\*?$/;

export const FirewallRuleSchema = z.object({
  enabled: z.boolean().default(true),
  type: z.enum(["allow", "forward"]),
  protocol: z.enum(["tcp", "udp"]).default("tcp"),
  hostPort: z.number().int().min(1).max(65535),
  targetIp: z.string().regex(ipv4Regex, "Target IP must be a valid IPv4 address").optional(),
  targetPort: z.number().int().min(1).max(65535).optional(),
  sourceCidr: z.string().trim()
    .refine((v) => ipv4CidrRegex.test(v) || ipv6CidrRegex.test(v), "Source must be a valid IPv4 or IPv6 address/CIDR")
    .optional(),
  description: z.string().max(500).optional(),
  linkedResourceType: z.enum(["vm", "lxc", "docker", "host"]).optional(),
  linkedResourceName: z.string().max(128).optional(),
  relation: z.string().max(128).optional(),
}).superRefine((value, ctx) => {
  if (value.type === "forward") {
    if (!value.targetIp) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Forward rules require a target IP", path: ["targetIp"] });
    }
    if (!value.targetPort) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Forward rules require a target port", path: ["targetPort"] });
    }
  }
});

export const FirewallSettingsSchema = z.object({
  enabled: z.boolean(),
  protectSsh: z.boolean().optional(),
  /** Interfaces fully trusted towards the host, e.g. "wt0" for NetBird. */
  trustedInterfaces: z.array(z.string().regex(ifaceRegex, "Invalid interface name")).max(16).optional(),
});

const sourceSchema = z.string().trim()
  .refine((v) => ipv4CidrRegex.test(v) || ipv6CidrRegex.test(v), "Must be a valid IPv4 or IPv6 address/CIDR");

/**
 * Per-IP abuse protection. SSH and the web UI are never rate-limited: bans on
 * them only come from evidence (failed logins) and only close that one door.
 */
export const FirewallProtectionSchema = z.object({
  enabled: z.boolean(),
  /** New connections per minute per IP on RDP (3389-3489); the excess is dropped, nobody is banned. */
  bruteforcePerMinute: z.number().int().min(3).max(600),
  /** New connections per minute per IP on the other open ports (VM forwards…); the excess is dropped. */
  floodPerMinute: z.number().int().min(30).max(20000),
  /** Failed SSH logins (sshd journal) from one IP within 10 min before an SSH-only ban (0 = off). */
  sshFailuresBeforeBan: z.number().int().min(0).max(100).default(5),
  /** Failed web/Desktop logins from one IP within 1 h before a web-only ban (0 = off). */
  webFailuresBeforeBan: z.number().int().min(0).max(100).default(10),
  banSeconds: z.number().int().min(60).max(30 * 86400),
  /** Never counted, never banned (your office, VPN range…). */
  trustedSources: z.array(sourceSchema).max(64),
  /** A successful login exempts its address for N days (0 = off). */
  autoTrustLoginDays: z.number().int().min(0).max(90),
  /** Default for new per-VM RDP rules created by "Prepare RDP". */
  rdpAutoOpen: z.boolean().optional(),
  rdpDefaultSource: z.union([sourceSchema, z.literal("")]).optional(),
});

export const FirewallBanSchema = z.object({
  ip: z.string().trim().refine((v) => ipv4Regex.test(v) || ipv6CidrRegex.test(v), "Must be an IPv4 or IPv6 address"),
  minutes: z.number().int().min(1).max(365 * 24 * 60).default(60),
  /** Which doors the ban closes: every port (default), SSH only, or the web UI only. */
  scope: z.enum(["all", "ssh", "web"]).default("all"),
});

export const FirewallConfirmSchema = z.object({
  changeId: z.string().regex(/^[A-Za-z0-9-]{4,64}$/),
});

export type FirewallRuleInput = z.infer<typeof FirewallRuleSchema>;
export type FirewallSettingsInput = z.infer<typeof FirewallSettingsSchema>;
export type FirewallProtectionInput = z.infer<typeof FirewallProtectionSchema>;
export type FirewallBanInput = z.infer<typeof FirewallBanSchema>;
export type FirewallConfirmInput = z.infer<typeof FirewallConfirmSchema>;
