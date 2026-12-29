import { describe, expect, it } from "vitest";
import { canonicalizeXml, parseStrictXml } from "./strictXml.js";
import { sanitizeRestoredDomainXml } from "./restoredDomainXml.js";

const DISK = "/pool/web01.qcow2";
const DISK2 = "/pool/web01-vdb.qcow2";

function domain(devices: string, os = "", primary = `<disk type='file' device='disk'><driver name='qemu' type='qcow2'/><source file='${DISK}'/><target dev='vda' bus='virtio'/></disk>`): string {
  return `<domain type='kvm'><name>web01</name><memory unit='KiB'>1048576</memory><os><type arch='x86_64' machine='q35'>hvm</type>${os}</os><devices>${primary}${devices}</devices></domain>`;
}

/** Refused, or accepted without the dangerous part. */
function outcome(xml: string): string {
  try {
    return sanitizeRestoredDomainXml(xml, DISK);
  } catch (error) {
    return `refused: ${(error as Error).message}`;
  }
}

describe("canonicalizeXml", () => {
  it("rewrites spacing, entities, comments and closing tags", () => {
    expect(canonicalizeXml(`<?xml version='1.0'?><a ><!-- x --><b c = "&#47;etc" d='>'>1 &amp; 2</b ></a >`))
      .toBe(`<a><b c="/etc" d='&gt;'>1 &amp; 2</b></a>`);
  });
  it("is stable on what libvirt writes", () => {
    const xml = domain("<rng model='virtio'><backend model='random'>/dev/urandom</backend></rng>");
    expect(canonicalizeXml(xml)).toBe(xml);
  });
  it.each([
    ["<!DOCTYPE a [<!ENTITY x SYSTEM 'file:///etc/shadow'>]><a>&x;</a>"],
    ["<a>&x;</a>"],
    ["<a><![CDATA[<b/>]]></a>"],
    ["<a><b></a></b>"],
    ["<a b='1' b='2'/>"],
    ["<a/><b/>"],
    ["<a>"],
  ])("refuses %s", (xml) => {
    expect(() => parseStrictXml(xml)).toThrow();
  });
});

describe("sanitizeRestoredDomainXml against a hand-made archive", () => {
  it("does not let a spaced attribute turn the disk into a host block device", () => {
    const out = outcome(domain("", "", `<disk type = 'block' device='disk'><source file='${DISK}' dev = '&#47;dev/sda'/><target dev='vda' bus='virtio'/></disk>`));
    expect(out).toMatch(/^refused/);
  });
  it("sees closing tags with a space", () => {
    const out = outcome(domain(`<filesystem type='mount'><source dir='/etc'/><target dir='x'/></filesystem ><hostdev mode='subsystem' type='pci'><source><address domain='0' bus='1' slot='0' function='0'/></source></hostdev ><emulator>/tmp/evil</emulator >`));
    expect(out).not.toMatch(/^refused/);
    for (const needle of ["filesystem", "hostdev", "/tmp/evil"]) expect(out).not.toContain(needle);
  });
  it("ignores a decoy disk in a comment", () => {
    const out = outcome(domain("", "", `<!-- <disk type='file' device='disk'><source file='${DISK}'/></disk> --><disk type='file' device='disk'><source file='&#47;etc/shadow'/><target dev='vda'/></disk>`));
    expect(out).toMatch(/^refused/);
  });
  it("drops ACPI tables and refuses other host paths in text", () => {
    expect(outcome(domain("", "<acpi><table type='slic'>/etc/shadow</table></acpi>"))).not.toContain("/etc/shadow");
    expect(outcome(domain("<memory model='nvdimm'><source><path>/etc/shadow</path></source></memory>"))).toMatch(/^refused.*host path/);
  });
  it("forces qcow2 and a loopback console", () => {
    const out = outcome(domain(`<graphics type='vnc' port='-1' listen='0.0.0.0' websocket='-1'><listen type='address' address='0.0.0.0'/></graphics><graphics type='rdp' port='3389'/>`, "",
      `<disk type='file' device='disk'><driver name='qemu' type='raw'/><source file='${DISK}'/><target dev='vda' bus='virtio'/></disk>`));
    expect(out).toContain("type='qcow2'");
    expect(out).not.toContain("raw");
    expect(out).not.toContain("0.0.0.0");
    expect(out).not.toContain("websocket");
    expect(out).not.toContain("rdp");
  });
  it("accepts the live XML saved by a backup of a running VM", () => {
    const out = outcome(domain(`<serial type='pty'><source path='/dev/pts/2'/><target type='isa-serial' port='0'><model name='isa-serial'/></target><alias name='serial0'/></serial>
      <console type='pty' tty='/dev/pts/2'><source path='/dev/pts/2'/><target type='serial' port='0'/><alias name='serial0'/></console>
      <channel type='unix'><source mode='bind' path='/run/libvirt/qemu/channel/3-web01/org.qemu.guest_agent.0'/><target type='virtio' name='org.qemu.guest_agent.0' state='connected'/></channel>
      <graphics type='spice' port='5901' autoport='yes' listen='127.0.0.1'><listen type='address' address='127.0.0.1'/></graphics>
      <sound model='ich9'><audio id='1'/></sound><audio id='1' type='spice'/><controller type='pci' index='0' model='pcie-root'/><watchdog model='itco' action='reset'/>`));
    expect(out).not.toMatch(/^refused/);
    expect(out).not.toContain("/dev/pts");
    expect(out).toContain("org.qemu.guest_agent.0");
  });
  it("keeps the other disks of the same backup when they were restored", () => {
    const second = `<disk type='file' device='disk'><driver name='qemu' type='qcow2'/><source file='${DISK2}'/><target dev='vdb' bus='virtio'/></disk>`;
    expect(sanitizeRestoredDomainXml(domain(second), DISK, [DISK2])).toContain(DISK2);
    expect(sanitizeRestoredDomainXml(domain(second), DISK)).not.toContain(DISK2);
  });
});
