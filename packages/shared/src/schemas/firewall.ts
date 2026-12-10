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

export const FirewallConfirmSchema = z.object({
  changeId: z.string().regex(/^[A-Za-z0-9-]{4,64}$/),
});

export type FirewallRuleInput = z.infer<typeof FirewallRuleSchema>;
export type FirewallSettingsInput = z.infer<typeof FirewallSettingsSchema>;
export type FirewallConfirmInput = z.infer<typeof FirewallConfirmSchema>;
