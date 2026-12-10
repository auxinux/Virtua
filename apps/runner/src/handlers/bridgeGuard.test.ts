import { describe, expect, it } from "vitest";
import { bridgeDeletionBlocker, defaultRouteDevsFromIpJson, globalAddressesFromIpJson } from "./bridgeGuard";

const base = { name: "vmbr0", addresses: [], defaultRouteDevs: [], protectedAddresses: [], members: [], uplinkMembers: [] };

describe("bridgeDeletionBlocker (B11, remote access rule)", () => {
  it("refuses the bridge carrying the default route", () => {
    expect(bridgeDeletionBlocker({ ...base, addresses: ["203.0.113.5/24"], defaultRouteDevs: ["vmbr0"] })).toMatch(/default route/);
  });
  it("refuses the bridge carrying the address the panel is reached on", () => {
    expect(bridgeDeletionBlocker({ ...base, addresses: ["10.0.0.2/24"], protectedAddresses: ["::ffff:10.0.0.2"] })).toMatch(/reached on/);
  });
  it("refuses a bridge holding a host address on a physical uplink", () => {
    expect(bridgeDeletionBlocker({ ...base, name: "vmbr1", addresses: ["192.168.50.2/24"], defaultRouteDevs: ["vmbr0"], members: ["eno2"], uplinkMembers: ["eno2"] })).toMatch(/uplink/);
  });
  it("allows an internal guest bridge or an address-less uplink bridge", () => {
    expect(bridgeDeletionBlocker({ ...base, name: "vmbr9", addresses: ["10.9.0.1/24"], defaultRouteDevs: ["vmbr0"], members: ["vnet3"] })).toBeNull();
    expect(bridgeDeletionBlocker({ ...base, name: "vmbr2", defaultRouteDevs: ["vmbr0"], members: ["eno3"], uplinkMembers: ["eno3"] })).toBeNull();
  });
});

describe("ip -j parsers", () => {
  it("keeps global addresses only", () => {
    const json = JSON.stringify([{ addr_info: [
      { family: "inet", local: "203.0.113.5", prefixlen: 24, scope: "global" },
      { family: "inet6", local: "fe80::1", prefixlen: 64, scope: "link" },
      { family: "inet6", local: "2001:db8::5", prefixlen: 64, scope: "global" },
    ] }]);
    expect(globalAddressesFromIpJson(json)).toEqual(["203.0.113.5/24", "2001:db8::5/64"]);
    expect(globalAddressesFromIpJson("garbage")).toEqual([]);
  });
  it("reads default-route devices including multipath", () => {
    const json = JSON.stringify([{ dst: "default", dev: "vmbr0" }, { dst: "default", nexthops: [{ dev: "eno1" }, { dev: "eno2" }] }]);
    expect(defaultRouteDevsFromIpJson(json)).toEqual(["vmbr0", "eno1", "eno2"]);
  });
});
