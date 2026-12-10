import { describe, expect, it } from "vitest";
import {
  assertAdminAccess,
  buildBootUnit,
  buildIptablesRestore,
  buildNftScript,
  cidrFamily,
  classifyThirdPartyInputRules,
  expectedInputComments,
  isLegacyInstallerRule,
  normalizeConfig,
  parseIptablesComments,
  parseNftInputChain,
} from "./firewall";

const base = {
  enabled: true,
  apiPort: 8441,
  sshPort: 22,
  protectSsh: true,
  webPorts: [{ key: "admin:webui", port: 8441, protocol: "tcp", label: "Virtua web UI" }],
  rules: [
    { key: "rule:1", enabled: true, type: "allow", protocol: "tcp", hostPort: 5000 },
    { key: "rule:2", enabled: true, type: "allow", protocol: "udp", hostPort: 51820, sourceCidr: "203.0.113.0/24" },
    { key: "rule:3", enabled: true, type: "allow", protocol: "tcp", hostPort: 5002, sourceCidr: "2001:db8::/32" },
    { key: "rule:4", enabled: true, type: "forward", protocol: "tcp", hostPort: 8080, targetIp: "192.168.122.10", targetPort: 80 },
    { key: "rule:5", enabled: false, type: "allow", protocol: "tcp", hostPort: 3389 },
  ],
};

/** The exact INPUT chain reported on the compromised VirtuaOS host. */
const INCIDENT_INPUT = `-P INPUT ACCEPT
-A INPUT -p tcp -m tcp --dport 3389 -j ACCEPT
-A INPUT -p tcp -m tcp --dport 443 -j ACCEPT
-A INPUT -p tcp -m tcp --dport 80 -j ACCEPT
-A INPUT -p tcp -m tcp --dport 8441 -j ACCEPT
-A INPUT -j AUXINUX_INPUT
`;

describe("host firewall — nftables deny layer", () => {
  const cfg = normalizeConfig(base);
  const script = buildNftScript(cfg);

  it("replaces the table in one atomic transaction (create, delete, recreate)", () => {
    const lines = script.split("\n").filter((l) => l && !l.startsWith("#"));
    expect(lines[0]).toBe("table inet auxinux_virtua");
    expect(lines[1]).toBe("delete table inet auxinux_virtua");
    expect(lines[2]).toBe("table inet auxinux_virtua {");
  });

  it("is default-deny for IPv4 and IPv6 (inet family, policy drop, final counted drop)", () => {
    expect(script).toContain("type filter hook input priority filter; policy drop;");
    expect(script.trimEnd().split("\n").slice(-3)[0]).toContain('counter drop comment "virtua:system:default-deny"');
  });

  it("only opens what is configured: no 3389, 80 or 443 unless a rule says so", () => {
    expect(script).not.toMatch(/dport 3389\b/);
    expect(script).not.toMatch(/dport 80\b/);
    expect(script).not.toMatch(/dport 443\b/);
    expect(script).toContain('tcp dport 5000 accept comment "virtua:rule:1"');
  });

  it("always keeps SSH and the web UI reachable", () => {
    expect(script).toContain('tcp dport 22 accept comment "virtua:admin:ssh"');
    expect(script).toContain('tcp dport 8441 accept comment "virtua:admin:webui"');
  });

  it("restricts sources per family", () => {
    expect(script).toContain('ip saddr 203.0.113.0/24 udp dport 51820 accept comment "virtua:rule:2"');
    expect(script).toContain('ip6 saddr 2001:db8::/32 tcp dport 5002 accept comment "virtua:rule:3"');
  });

  it("keeps the host side of guest networks to DHCP/DNS only", () => {
    expect(script).toContain('iifname "virbr*" udp dport { 53, 67, 547 } accept');
    expect(script).toContain('iifname "lxcbr*" tcp dport 53 accept');
    expect(script).not.toMatch(/iifname "(virbr|lxcbr|vnet-)\*" accept/);
  });

  it("does not put forward rules or disabled rules in the host input chain", () => {
    expect(script).not.toContain("virtua:rule:4");
    expect(script).not.toContain("virtua:rule:5");
  });

  it("generates exactly the comments the verifier expects (round trip)", () => {
    const parsed = parseNftInputChain(script);
    expect(parsed.policy).toBe("drop");
    expect(parsed.rules.map((r) => r.comment)).toEqual(expectedInputComments(cfg));
  });

  it("only deletes its own table when disabled", () => {
    const off = buildNftScript(normalizeConfig({ ...base, enabled: false }));
    expect(off.split("\n").filter((l) => l && !l.startsWith("#"))).toEqual([
      "table inet auxinux_virtua",
      "delete table inet auxinux_virtua",
    ]);
  });

  it("trusts an interface only when asked (e.g. NetBird wt0)", () => {
    expect(script).not.toContain("wt0");
    const nb = buildNftScript(normalizeConfig({ ...base, trustedInterfaces: ["wt0"] }));
    expect(nb).toContain('iifname "wt0" accept comment "virtua:trusted:wt0"');
  });
});

describe("host firewall — safety invariants", () => {
  it("adds the web UI port even when the caller forgot it", () => {
    const cfg = normalizeConfig({ ...base, webPorts: [] });
    expect(cfg.webPorts.map((p) => p.port)).toContain(8441);
    expect(buildNftScript(cfg)).toContain("tcp dport 8441 accept");
  });

  it("refuses a script that would lock the admin out", () => {
    const cfg = normalizeConfig(base);
    const script = buildNftScript(cfg);
    expect(() => assertAdminAccess(cfg, script)).not.toThrow();
    expect(() => assertAdminAccess(cfg, script.replace('tcp dport 8441 accept comment "virtua:admin:webui"', ""))).toThrow(/web UI/);
    expect(() => assertAdminAccess(cfg, script.replace('tcp dport 22 accept comment "virtua:admin:ssh"', ""))).toThrow(/SSH/);
    expect(() => assertAdminAccess(cfg, script.replace("policy drop;", "policy accept;"))).toThrow(/default deny/);
  });

  it("honours an explicit SSH closure", () => {
    const cfg = normalizeConfig({ ...base, protectSsh: false });
    expect(buildNftScript(cfg)).not.toContain("virtua:admin:ssh");
  });

  it.each([
    ["source with injected nft syntax", { sourceCidr: "0.0.0.0/0 tcp dport 3389 accept" }],
    ["source with quote", { sourceCidr: '1.2.3.4" accept' }],
    ["out of range port", { hostPort: 70000 }],
    ["key with quote", { key: 'x" accept; tcp dport 3389 accept comment "' }],
    ["bad protocol", { protocol: "icmp" }],
  ])("rejects %s", (_label, patch) => {
    expect(() => normalizeConfig({ ...base, rules: [{ ...base.rules[0], ...patch }] })).toThrow();
  });

  it("rejects bad interface names", () => {
    expect(() => normalizeConfig({ ...base, trustedInterfaces: ['wt0" accept'] })).toThrow();
    expect(() => normalizeConfig({ ...base, guestBridges: ["*"] })).toThrow();
  });

  it("classifies CIDRs", () => {
    expect(cidrFamily("10.0.0.0/8")).toBe("ipv4");
    expect(cidrFamily("192.168.1.10")).toBe("ipv4");
    expect(cidrFamily("2001:db8::/32")).toBe("ipv6");
    expect(cidrFamily("::1")).toBe("ipv6");
    expect(() => cidrFamily("10.0.0.0/33")).toThrow();
    expect(() => cidrFamily("2001:db8::/129")).toThrow();
    expect(() => cidrFamily("300.1.1.1")).toThrow();
    expect(() => cidrFamily("1:2:3")).toThrow();
  });
});

describe("host firewall — iptables accept mirror and forwards", () => {
  const cfg = normalizeConfig(base);

  it("never drops in the mirror (the deny lives in nftables)", () => {
    for (const fam of [4, 6] as const) {
      const payload = buildIptablesRestore(cfg, fam);
      expect(payload).not.toMatch(/-j DROP/);
      expect(payload).toMatch(/-A AUXINUX_INPUT -j RETURN/);
    }
  });

  it("mirrors the same allowed set, per family", () => {
    const v4 = buildIptablesRestore(cfg, 4);
    const v6 = buildIptablesRestore(cfg, 6);
    expect(v4).toContain('-A AUXINUX_INPUT -s 203.0.113.0/24 -p udp --dport 51820 -m comment --comment "virtua:rule:2" -j ACCEPT');
    expect(v4).not.toContain("2001:db8::/32");
    expect(v6).toContain('-A AUXINUX_INPUT -s 2001:db8::/32 -p tcp --dport 5002 -m comment --comment "virtua:rule:3" -j ACCEPT');
    expect(v6).not.toContain("203.0.113.0/24");
    expect(v6).not.toContain("AUXINUX_FORWARD");
  });

  it("scopes forwards to the target (no blanket ESTABLISHED accept)", () => {
    const v4 = buildIptablesRestore(cfg, 4);
    expect(v4).toContain("-A AUXINUX_FORWARD -d 192.168.122.10/32 -p tcp --dport 80 -m conntrack --ctstate NEW,ESTABLISHED,RELATED");
    expect(v4).toContain("-A AUXINUX_FORWARD -s 192.168.122.10/32 -p tcp --sport 80 -m conntrack --ctstate ESTABLISHED,RELATED");
    expect(v4).not.toMatch(/-A AUXINUX_FORWARD -m conntrack/);
    expect(v4).toContain("-A AUXINUX_PREROUTING -p tcp --dport 8080 -m comment --comment \"virtua:rule:4\" -j DNAT --to-destination 192.168.122.10:80");
  });

  it("keeps only the web UI in the mirror when the firewall is disabled", () => {
    const off = buildIptablesRestore(normalizeConfig({ ...base, enabled: false }), 4);
    const accepts = off.split("\n").filter((l) => l.includes("-j ACCEPT"));
    expect(accepts).toEqual(['-A AUXINUX_INPUT -p tcp --dport 8441 -m comment --comment "virtua:admin:webui" -j ACCEPT']);
    expect(off).not.toContain("AUXINUX_FORWARD");
  });

  it("reads rule tags back from iptables -S", () => {
    expect(parseIptablesComments('-A AUXINUX_FORWARD -d 1.2.3.4/32 -m comment --comment virtua:rule:4 -j ACCEPT\n-A X -m comment --comment "virtua:rule:7" -j ACCEPT'))
      .toEqual(["virtua:rule:4", "virtua:rule:7"]);
  });
});

describe("host firewall — incident analysis and migration", () => {
  it("recognises the four ACCEPTs of the reported host as legacy installer rules", () => {
    const { policy, rules } = classifyThirdPartyInputRules(INCIDENT_INPUT, "ipv4", 8441);
    expect(policy).toBe("ACCEPT");
    expect(rules).toHaveLength(4);
    expect(rules.every((r) => r.opens && r.legacyInstaller)).toBe(true);
  });

  it("matches only the exact legacy signature", () => {
    expect(isLegacyInstallerRule("-A INPUT -p tcp -m tcp --dport 3389 -j ACCEPT", 8441)).toBe(true);
    expect(isLegacyInstallerRule("-A INPUT -p tcp -m tcp --dport 9443 -j ACCEPT", 9443)).toBe(true);
    expect(isLegacyInstallerRule("-A INPUT -s 10.0.0.0/8 -p tcp -m tcp --dport 3389 -j ACCEPT", 8441)).toBe(false);
    expect(isLegacyInstallerRule("-A INPUT -i wt0 -p tcp -m tcp --dport 443 -j ACCEPT", 8441)).toBe(false);
    expect(isLegacyInstallerRule("-A INPUT -p tcp -m tcp --dport 5000 -j ACCEPT", 8441)).toBe(false);
  });

  it("does not flag established/loopback accepts or our own jump", () => {
    const { rules } = classifyThirdPartyInputRules(
      "-P INPUT DROP\n-A INPUT -j AUXINUX_INPUT\n-A INPUT -i lo -j ACCEPT\n-A INPUT -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT\n-A INPUT -j VIRTUAOS-INPUT\n",
      "ipv4",
      8441,
    );
    expect(rules.map((r) => r.opens)).toEqual([false, false, false]);
  });

  it("parses a live nft listing (handles and counters)", () => {
    const listing = `table inet auxinux_virtua {
	chain input { # handle 1
		type filter hook input priority filter; policy drop;
		ct state established,related accept comment "virtua:system:established" # handle 2
		tcp dport 22 accept comment "virtua:admin:ssh" # handle 9
		counter packets 1234 bytes 74040 drop comment "virtua:system:default-deny" # handle 12
	}
}`;
    const parsed = parseNftInputChain(listing);
    expect(parsed.policy).toBe("drop");
    expect(parsed.rules.map((r) => [r.comment, r.action])).toEqual([
      ["virtua:system:established", "accept"],
      ["virtua:admin:ssh", "accept"],
      ["virtua:system:default-deny", "drop"],
    ]);
    expect(parsed.rules[2].packets).toBe(1234);
    expect(parsed.rules[1].expression).toBe("tcp dport 22 accept");
  });
});

describe("host firewall — persistence unit", () => {
  const unit = buildBootUnit();
  it("loads before the network and follows nftables.service restarts/reloads", () => {
    expect(unit).toContain("Before=network-pre.target");
    expect(unit).toContain("After=local-fs.target nftables.service");
    expect(unit).toContain("PartOf=nftables.service");
    expect(unit).toContain("ReloadPropagatedFrom=nftables.service");
    expect(unit).toMatch(/ExecStart=\/usr\/sbin\/nft -f \S+virtua\.nft/);
    expect(unit).toContain("WantedBy=sysinit.target");
  });
});
