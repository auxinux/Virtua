import { describe, expect, it } from "vitest";
import { firewallRuleKey, openPortsFromKernel, withAppliedState } from "./firewallState.js";

const rules = [
  { id: "1", sourceKind: "manual" as const, enabled: true, protocol: "tcp" as const, hostPort: 5000 },
  { id: "2", sourceKind: "manual" as const, enabled: false, protocol: "tcp" as const, hostPort: 5001 },
  { id: "3", sourceKind: "manual" as const, enabled: true, protocol: "tcp" as const, hostPort: 8080 },
  { id: "docker:abc:tcp:9000:80", sourceKind: "auto" as const, enabled: true, protocol: "tcp" as const, hostPort: 9000 },
  { id: "4", sourceKind: "manual" as const, enabled: true, protocol: "udp" as const, hostPort: 51820 },
];

const kernel = {
  enabled: true,
  effectiveInputRules: [
    { comment: "virtua:system:established", expression: "ct state established,related accept", action: "accept" },
    { comment: "virtua:guest:virbr*:dns-tcp", expression: 'iifname "virbr*" tcp dport 53 accept', action: "accept" },
    { comment: "virtua:system:dhcp-client", expression: "udp sport 67 udp dport 68 accept", action: "accept" },
    { comment: "virtua:admin:ssh", expression: "tcp dport 22 accept", action: "accept" },
    { comment: "virtua:admin:webui", expression: "tcp dport 8441 accept", action: "accept" },
    { comment: "virtua:rule:1", expression: "tcp dport 5000 accept", action: "accept" },
    { comment: "virtua:auto:tcp:9000", expression: "tcp dport 9000 accept", action: "accept" },
    { comment: "virtua:system:default-deny", expression: "drop", action: "drop" },
  ],
  appliedForwardKeys: ["virtua:rule:3"],
};

describe("firewall UI ↔ kernel consistency", () => {
  it("keys rules the way the runner tags them", () => {
    expect(firewallRuleKey(rules[0])).toBe("rule:1");
    expect(firewallRuleKey(rules[3])).toBe("auto:tcp:9000");
  });

  it("marks a rule applied only when the kernel holds it", () => {
    const states = withAppliedState(rules, kernel).map((r) => [r.id, r.appliedState]);
    expect(states).toEqual([
      ["1", "applied"],
      ["2", "inactive"],
      ["3", "applied"],
      ["docker:abc:tcp:9000:80", "applied"],
      ["4", "missing"], // enabled in Virtua but absent from the kernel: shown as such, never as "Ready"
    ]);
  });

  it("never shows rules as applied while the firewall is not enforced", () => {
    expect(withAppliedState(rules, { ...kernel, enabled: false }).every((r) => r.appliedState === "inactive")).toBe(true);
    expect(withAppliedState(rules, null).every((r) => r.appliedState === "inactive")).toBe(true);
  });

  it("lists every port the kernel opens to the outside (interface-scoped rules excluded)", () => {
    expect(openPortsFromKernel(kernel)).toEqual(["22/tcp", "5000/tcp", "8441/tcp", "9000/tcp"]);
  });
});
