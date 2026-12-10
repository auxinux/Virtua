/**
 * Pure helpers linking the firewall rules stored by Virtua to what the kernel
 * really enforces (0.8.16). The web UI only ever shows a rule as "applied" when
 * its tag (`virtua:<key>`) was read back from the live ruleset.
 */

export interface FirewallRuleIdentity {
  id: string;
  sourceKind: "manual" | "auto";
  enabled: boolean;
  protocol: "tcp" | "udp";
  hostPort: number;
}

export interface KernelFirewallView {
  /** Default-deny table loaded. */
  enabled: boolean;
  effectiveInputRules: Array<{ comment: string }>;
  appliedForwardKeys: string[];
}

export type AppliedState = "applied" | "missing" | "inactive";

/** Stable tag of a rule in the kernel ruleset (`virtua:<key>`). */
export function firewallRuleKey(rule: FirewallRuleIdentity): string {
  if (rule.sourceKind === "auto") return `auto:${rule.protocol}:${rule.hostPort}`;
  return `rule:${rule.id}`;
}

export function withAppliedState<T extends FirewallRuleIdentity>(rules: T[], kernel: KernelFirewallView | null): Array<T & { appliedState: AppliedState }> {
  const applied = new Set([
    ...(kernel?.effectiveInputRules ?? []).map((r) => r.comment),
    ...(kernel?.appliedForwardKeys ?? []),
  ]);
  return rules.map((rule) => {
    let appliedState: AppliedState;
    if (!rule.enabled || !kernel?.enabled) appliedState = "inactive";
    else appliedState = applied.has(`virtua:${firewallRuleKey(rule)}`) ? "applied" : "missing";
    return { ...rule, appliedState };
  });
}

/**
 * Host ports really reachable from outside according to the kernel listing:
 * every accepted `tcp|udp dport N` that is not restricted to an interface,
 * nor a reply-only rule pinned to a server source port (DHCP client: sport 67
 * → dport 68, DHCPv6: sport 547 → dport 546). Those are listed with the other
 * system rules in the kernel view of the UI.
 */
export function openPortsFromKernel(kernel: { effectiveInputRules: Array<{ expression: string; action: string }> }): string[] {
  const ports = new Set<string>();
  for (const rule of kernel.effectiveInputRules) {
    if (rule.action !== "accept" || /\biifname\b/.test(rule.expression)) continue;
    if (/\b(tcp|udp) sport \d+\b/.test(rule.expression)) continue;
    const m = rule.expression.match(/\b(tcp|udp) dport (\d+)\b/);
    if (m) ports.add(`${m[2]}/${m[1]}`);
  }
  return [...ports].sort();
}
