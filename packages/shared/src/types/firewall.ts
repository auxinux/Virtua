export type FirewallRuleType = "allow" | "forward";
export type FirewallProtocol = "tcp" | "udp";
export type FirewallRuleSourceKind = "manual" | "auto";
export type FirewallRuleState = "ready" | "creating" | "deleting" | "restoring" | "active";

export interface FirewallRule {
  id: string;
  sourceKind: FirewallRuleSourceKind;
  enabled: boolean;
  type: FirewallRuleType;
  protocol: FirewallProtocol;
  hostPort: number;
  targetIp?: string;
  targetPort?: number;
  sourceCidr?: string;
  description?: string;
  linkedResourceType?: "vm" | "lxc" | "docker" | "host";
  linkedResourceName?: string;
  relation?: string;
  status?: FirewallRuleState;
  /**
   * Read back from the kernel (0.8.16): "applied" = the rule is in the live
   * ruleset, "missing" = enabled but NOT in the kernel, "inactive" = the rule
   * or the whole firewall is disabled.
   */
  appliedState?: "applied" | "missing" | "inactive";
  createdAt?: string;
  updatedAt?: string;
}

export interface FirewallPort {
  key: string;
  port: number;
  protocol: FirewallProtocol;
  label: string;
}

export interface FirewallEffectiveRule {
  comment: string;
  kind: string;
  key: string;
  expression: string;
  action: "accept" | "drop" | "other";
  packets?: number;
}

export interface FirewallThirdPartyRule {
  family: "ipv4" | "ipv6";
  rule: string;
  opens: boolean;
  legacyInstaller: boolean;
}

export interface FirewallStatus {
  /** Setting stored in Virtua. */
  enabled: boolean;
  /** What the kernel really enforces (default-deny table loaded). */
  enforced: boolean;
  /** Kernel rules match the Virtua configuration exactly. */
  inSync: boolean;
  backend: "nftables";
  families: Array<"ipv4" | "ipv6">;
  protectedPorts: FirewallPort[];
  sshPort: number;
  /** Every SSH port kept open (configured + detected from sshd). */
  sshPorts: number[];
  /** Ports sshd really listens on right now. */
  detectedSshPorts: number[];
  protectSsh: boolean;
  trustedInterfaces: string[];
  guestBridges: string[];
  rulesCount: number;
  autoRulesCount: number;
  manualRulesCount: number;
  lastAppliedAt?: string;
  effectiveInputRules: FirewallEffectiveRule[];
  defaultDenyPackets: number;
  thirdPartyInputRules: FirewallThirdPartyRule[];
  inputPolicy: { ipv4: string | null; ipv6: string | null };
  otherNftTables: string[];
  pendingConfirm: { changeId: string; expiresAt: string } | null;
  lastRollback: { changeId: string; at: string; reason: string } | null;
  migrationLog: string | null;
  protection: FirewallProtectionStatus;
  /** Address of the browser as the host firewall sees it. */
  yourIp: string | null;
  /** Whether yourIp is currently exempted from bans (trusted source or recent login). */
  yourIpTrusted: boolean;
  warnings: string[];
}

export interface FirewallProtectionStatus {
  enabled: boolean;
  /** Protection chains loaded in the kernel right now. */
  active: boolean;
  bruteforcePerMinute: number;
  floodPerMinute: number;
  sshFailuresBeforeBan: number;
  webFailuresBeforeBan: number;
  banSeconds: number;
  trustedSources: string[];
  autoTrustLoginDays: number;
  rdpAutoOpen: boolean;
  rdpDefaultSource: string;
  sensitivePorts: string;
  bannedCount: number;
  loginTrustedCount: number;
  droppedBanned: number;
  droppedBruteforce: number;
  droppedFlood: number;
  /** The sshd journal is being followed (failed SSH logins → SSH-only bans). */
  sshGuardActive: boolean;
}

export interface FirewallBanEntry {
  /** IPv4 address, or IPv6 /64 prefix. */
  ip: string;
  family: "ipv4" | "ipv6";
  /** Bans only: every port, SSH only, or the web UI only. */
  scope?: "all" | "ssh" | "web";
  expiresInSec: number;
}

export interface FirewallBans {
  active: boolean;
  banned: FirewallBanEntry[];
  loginTrusted: FirewallBanEntry[];
}

export interface FirewallChangeResult {
  ok: boolean;
  /** Present when the change must be confirmed (auto-rollback otherwise). */
  changeId?: string;
  confirmBy?: string;
}
