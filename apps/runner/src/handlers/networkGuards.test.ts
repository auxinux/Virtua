import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { disableUplinkStanzas, restoreUplinkStanzas } from "./ifupdownUplink";

vi.setConfig({ testTimeout: 30_000 });

/** Network handler against a fake `ip`/`netplan`/`virsh` and a temporary /etc: the host network is never touched. */
const root = fs.mkdtempSync(path.join(os.tmpdir(), "virtua-net-"));
const bin = path.join(root, "bin");
const etc = path.join(root, "etc");
const log = path.join(root, "calls.log");
const savedEnv = { ...process.env };
let network: typeof import("./network.js");
let run: (action: string, params?: unknown) => Promise<any>;
const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : []);
const tool = (name: string, body: string) => fs.writeFileSync(path.join(bin, name), `#!/bin/bash\necho "${name} $*" >> ${log}\n${body}\n`, { mode: 0o755 });

const ADDR = JSON.stringify([{ ifname: "eno9", flags: ["UP"], address: "02:00:00:00:00:09", mtu: 1500, addr_info: [{ family: "inet", local: "203.0.113.5", prefixlen: 24, scope: "global" }] }]);

beforeAll(async () => {
  fs.mkdirSync(bin);
  tool("ip", `case "$*" in
  "link show dev eno9") exit 0;;
  "link show dev "*) exit 1;;
  "-j addr show"*) echo '${ADDR}';;
  "-j link show"*) echo '${ADDR}';;
  "route show default"*) echo "default via 203.0.113.1 dev eno9";;
  "-o -4 addr show"*) echo "2: eno9 inet 203.0.113.5/24 scope global eno9";;
esac
exit 0`);
  for (const name of ["arping", "resolvectl"]) tool(name, "exit 0");
  for (const name of ["systemctl", "nmcli"]) tool(name, "exit 1");
  tool("virsh", `case "$1" in
  net-list) printf 'default\\n';;
  net-start) exit 1;;
  list) printf 'vm1\\n';;
  echo*) t=$(echo "$1" | sed -n 's/^echo \\(==virtua-[0-9a-f]*-\\)0==.*/\\1/p'); echo "\${t}0=="; echo "<source network='lan' portid='x'/>"; echo "\${t}end==";;
esac
exit 0`);
  Object.assign(process.env, { PATH: `${bin}:/usr/bin:/bin`, VIRTUA_ETC_DIR: etc, AUXINUX_SKIP_BRIDGE_VERIFY: "1" });
  network = await import("./network.js");
  run = network.handleNetwork;
});
afterAll(() => {
  process.env = savedEnv;
  fs.rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  fs.rmSync(etc, { recursive: true, force: true });
  fs.rmSync(log, { force: true });
  fs.rmSync(path.join(bin, "netplan"), { force: true });
});

const INTERFACES = `auto lo
iface lo inet loopback

allow-hotplug eno9
iface eno9 inet static
    address 203.0.113.5/24
    # kept comment
    gateway 203.0.113.1

auto eno9:0
iface eno9:0 inet static
    address 198.51.100.7/32

auto eno1 eno9.100
iface eno9.100 inet manual
source /etc/network/interfaces.d/*
`;

describe("/etc/network/interfaces", () => {
  it("removes the address of the port only, and gives it back exactly", () => {
    const next = disableUplinkStanzas(INTERFACES, "eno9");
    const active = next.split("\n").filter((line) => line.trim() && !line.trim().startsWith("#"));
    expect(active).toEqual(["auto lo", "iface lo inet loopback", "allow-hotplug eno9", "auto eno1 eno9.100", "iface eno9.100 inet manual", "source /etc/network/interfaces.d/*"]);
    expect(restoreUplinkStanzas(next, "eno9")).toBe(INTERFACES);
    expect(disableUplinkStanzas(next, "eno9")).toBe(next);
  });
});

describe("bridge creation", () => {
  const copy = { name: "vmbr9", uplinkInterface: "eno9", hostIpMode: "copy" };

  it("does not leave the card and the bridge fighting for the address after a reboot (ifupdown)", async () => {
    fs.mkdirSync(path.join(etc, "network", "interfaces.d"), { recursive: true });
    fs.writeFileSync(path.join(etc, "network", "interfaces"), INTERFACES);
    expect(await run("network_bridge_create", copy)).toMatchObject({ ok: true, persistedVia: "ifupdown" });
    const main = fs.readFileSync(path.join(etc, "network", "interfaces"), "utf8");
    expect(main).not.toMatch(/^iface eno9 inet static/m);
    expect(fs.readFileSync(path.join(etc, "network/interfaces.d/auxinuxvirtual-uplink-eno9.cfg"), "utf8")).toContain("iface eno9 inet manual");
    const bridge = fs.readFileSync(path.join(etc, "network/interfaces.d/auxinuxvirtual-bridge-vmbr9.cfg"), "utf8");
    expect(bridge).toContain("bridge_ports eno9");
    expect(bridge).toContain("address 203.0.113.5/24");
  });

  it("puts the original configuration back when the new one is refused (netplan)", async () => {
    const vendor = "network:\n  ethernets:\n    eno9:\n      dhcp4: true\n";
    fs.mkdirSync(path.join(etc, "netplan"), { recursive: true });
    fs.writeFileSync(path.join(etc, "netplan", "50-cloud-init.yaml"), vendor);
    tool("netplan", `ls ${etc}/netplan/90-* >/dev/null 2>&1 && { echo "bad yaml" >&2; exit 1; }; exit 0`);
    await expect(run("network_bridge_create", copy)).rejects.toThrow(/netplan refuses/);
    expect(fs.readdirSync(path.join(etc, "netplan"))).toEqual(["50-cloud-init.yaml"]);
    expect(calls()).toEqual(expect.arrayContaining(["ip addr add 203.0.113.5/24 dev eno9", "ip route replace default via 203.0.113.1 dev eno9"]));
  });

  it("refuses to take the address away from the card the host is reached on", async () => {
    await expect(run("network_bridge_create", { ...copy, hostIpMode: "none" })).rejects.toThrow(/default route/);
    expect(calls().some((c) => c.startsWith("ip link add"))).toBe(false);
  });

  it("reads the addresses that have open connections", () => {
    const tcp = `  sl  local_address rem_address   st tx_queue
   0: 057100CB:0016 0100007F:D431 01 00000000:00000000
   1: 00000000:0016 00000000:0000 0A 00000000:00000000
   2: 0000000000000000FFFF0000067100CB:01BB 0000000000000000FFFF00000100007F:D431 01 00000000`;
    expect(network.parseEstablished(tcp)).toEqual(["203.0.113.5", "203.0.113.6"]);
  });
});

describe("virtual networks", () => {
  it("reads what libvirt really writes", () => {
    expect(network.describeNetworkXml(`<network connections='1'>
  <forward mode='nat'><nat><port start='1024' end='65535'/></nat></forward>
  <bridge name='virbr0' stp='on' delay='0'/>
  <ip address='192.168.122.1' netmask='255.255.255.0'><dhcp><range start='192.168.122.2' end='192.168.122.254'/></dhcp></ip>
</network>`)).toEqual({ bridge: "virbr0", mode: "nat", subnet: "192.168.122.1/24", gateway: "192.168.122.1", dhcpStart: "192.168.122.2", dhcpEnd: "192.168.122.254" });
  });

  it("computes the range of any subnet and refuses anything else", () => {
    expect(network.planSubnet("192.168.100.0/24")).toEqual({ gateway: "192.168.100.1", netmask: "255.255.255.0", dhcpStart: "192.168.100.100", dhcpEnd: "192.168.100.200" });
    expect(network.planSubnet("10.0.0.70/28")).toEqual({ gateway: "10.0.0.65", netmask: "255.255.255.240", dhcpStart: "10.0.0.66", dhcpEnd: "10.0.0.78" });
    expect(network.planSubnet("172.16.0.0/20").netmask).toBe("255.255.240.0");
    for (const bad of [`10.0.0.1"/><x`, "10.0.0.0/33", "300.0.0.0/24", ["10.0.0.0/24"], ""]) expect(() => network.planSubnet(bad)).toThrow(/Invalid subnet/);
  });

  it("never replaces a network, removes the one that does not start, keeps the one in use", async () => {
    await expect(run("network_nat_create", { name: "default" })).rejects.toThrow(/already exists/);
    await expect(run("network_nat_create", { name: "lab" })).rejects.toThrow();
    expect(calls()).toContain("virsh net-undefine lab");
    await expect(run("network_nat_delete", { name: "lan" })).rejects.toThrow(/used by vm1/);
    await expect(run("network_nat_delete", { name: "--help" })).rejects.toThrow(/Invalid/);
  });
});

it("passes every firewall action on, the automatic bans included", async () => {
  await expect(run("network_firewall_evidence_ban", { ip: "not-an-ip" })).rejects.not.toThrow(/Unknown network action/);
});
