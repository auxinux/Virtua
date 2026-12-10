import { describe, expect, it } from "vitest";
import { assertLxcParams } from "./lxc";

describe("assertLxcParams — values written into the LXC config", () => {
  it("accepts the formats the UI sends", () => {
    expect(() => assertLxcParams({ name: "web-01", bridge: "lxcbr0", macAddress: "aa:bb:cc:dd:ee:ff", ipv4: "192.168.1.10/24", ipv4Gateway: "192.168.1.1", dnsServers: ["1.1.1.1", "2606:4700::1111"] })).not.toThrow();
    expect(() => assertLxcParams({ name: "a", ipv4: "dhcp", ipv4Gateway: "" })).not.toThrow();
    expect(() => assertLxcParams({ name: "legacy.ct", ipv4: "10.0.0.5", ipv4Gateway: "auto" })).not.toThrow();
  });

  it("rejects a newline that would add a config line (lxc.hook.pre-start…)", () => {
    expect(() => assertLxcParams({ name: "a", ipv4: "10.0.0.5/24\nlxc.hook.pre-start = /tmp/x" })).toThrow(/IPv4/);
    expect(() => assertLxcParams({ name: "a", ipv4Gateway: "10.0.0.1\nlxc.hook.pre-start = /tmp/x" })).toThrow(/gateway/);
    expect(() => assertLxcParams({ name: "a", bridge: "br0\nlxc.mount.entry = / x" })).toThrow(/bridge/);
    expect(() => assertLxcParams({ name: "a", macAddress: "aa:bb:cc:dd:ee:ff\n" })).toThrow(/mac/i);
    expect(() => assertLxcParams({ name: "a", dnsServers: ["1.1.1.1\nx"] })).toThrow(/DNS/);
    expect(() => assertLxcParams({ name: "a", whatever: "x\ny" })).toThrow();
  });

  it("rejects path traversal in names", () => {
    expect(() => assertLxcParams({ name: ".." })).toThrow();
    expect(() => assertLxcParams({ name: "a/../../etc" })).toThrow();
    expect(() => assertLxcParams({ name: "ok", newName: "x..y" })).toThrow();
  });
});
