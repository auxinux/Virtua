import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { diskImageProblem, isSystemPath, reserveNewDiskPath } from "./diskImageSafety";
import { sanitizeRestoredDomainXml } from "./restoredDomainXml";
import { assertNotOptionLike, buildSnapshotXml, escapeXmlText, sanitizeSnapshotDescription, validateSnapshotName } from "./snapshotXml";
import { runnerTmpFile, sanitizeTmpLabel } from "./privateTmp";

describe("diskImageProblem (H2)", () => {
  it("accepts a standalone qcow2 / raw", () => {
    expect(diskImageProblem({ format: "qcow2" }, "/pool/a.qcow2", "direct")).toBeNull();
    expect(diskImageProblem({ format: "raw" }, "/pool/a.img", "direct")).toBeNull();
  });
  it("refuses a backing file or an external data file", () => {
    expect(diskImageProblem({ format: "qcow2", "backing-filename": "/etc/shadow" }, "/pool/a.qcow2", "direct")).toMatch(/backing/);
    expect(diskImageProblem({ format: "qcow2", "full-backing-filename": "/x" }, "/pool/a.qcow2", "convert")).toMatch(/backing/);
    expect(diskImageProblem({ format: "qcow2", "format-specific": { type: "qcow2", data: { "data-file": "/dev/sda" } } }, "/pool/a.qcow2", "convert")).toMatch(/data file/);
  });
  it("refuses formats not meant for direct use", () => {
    expect(diskImageProblem({ format: "vmdk" }, "/pool/a.vmdk", "direct")).toMatch(/not accepted/);
    expect(diskImageProblem({ format: "luks" }, "/pool/a", "convert")).toMatch(/not accepted/);
  });
  it("refuses VMDK extents outside the image directory", () => {
    const info = { format: "vmdk", "format-specific": { type: "vmdk", data: { extents: [{ filename: "/etc/shadow" }] } } };
    expect(diskImageProblem(info, "/tmp/x/a.vmdk", "convert")).toMatch(/extent/);
    const ok = { format: "vmdk", "format-specific": { type: "vmdk", data: { extents: [{ filename: "/tmp/x/a-flat.vmdk" }] } } };
    expect(diskImageProblem(ok, "/tmp/x/a.vmdk", "convert")).toBeNull();
  });
  it("flags system paths", () => {
    expect(isSystemPath("/etc/shadow")).toBe(true);
    expect(isSystemPath("/var/lib/auxinuxvirtual/db/virtua.db")).toBe(true);
    expect(isSystemPath("/var/lib/libvirt/images/a.qcow2")).toBe(false);
    expect(isSystemPath("/var/lib/auxinuxvirtual/storage/a.qcow2")).toBe(false);
  });
});

describe("reserveNewDiskPath (B2)", () => {
  it("never overwrites an existing file", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "virtua-test-"));
    const disk = path.join(dir, "vm.qcow2");
    await reserveNewDiskPath(disk);
    expect(fs.existsSync(disk)).toBe(true);
    fs.writeFileSync(disk, "precious");
    await expect(reserveNewDiskPath(disk)).rejects.toThrow(/already exists/);
    expect(fs.readFileSync(disk, "utf8")).toBe("precious");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

const DISK = "/var/lib/libvirt/images/restored.qcow2";
const BASE_XML = `<domain type='kvm'>
  <name>restored</name>
  <memory unit='KiB'>1048576</memory>
  <os>
    <type arch='x86_64' machine='q35'>hvm</type>
    <loader readonly='yes' type='pflash'>/usr/share/OVMF/OVMF_CODE.fd</loader>
    <nvram>/etc/evil_VARS.fd</nvram>
    <kernel>/boot/vmlinuz</kernel>
  </os>
  <metadata><virtua:x xmlns:virtua="https://auxinux.ca" path="/kept/in/metadata"/></metadata>
  <devices>
    <emulator>/tmp/evil-qemu</emulator>
    <disk type='file' device='disk'>
      <driver name='qemu' type='qcow2'/>
      <source file='${DISK}'/>
      <backingStore type='file'><source file='/etc/shadow'/></backingStore>
      <target dev='vda' bus='virtio'/>
    </disk>
    <disk type='file' device='disk'>
      <source file='/var/lib/libvirt/images/other-tenant.qcow2'/>
      <target dev='vdb' bus='virtio'/>
    </disk>
    <disk type='file' device='cdrom'>
      <source file='/root/secret.iso'/>
      <target dev='sda' bus='sata'/>
      <readonly/>
    </disk>
    <interface type='bridge'>
      <source bridge='virbr0'/>
      <script path='/tmp/x.sh'/>
      <target dev='eth0'/>
      <model type='virtio'/>
    </interface>
    <interface type='direct'><source dev='eno1' mode='bridge'/></interface>
    <serial type='file'><source path='/etc/passwd'/><target port='0'/></serial>
    <serial type='pty'><target port='1'/><log file='/etc/cron.d/x'/></serial>
    <channel type='unix'><source mode='bind' path='/etc/x.sock'/><target type='virtio' name='org.qemu.guest_agent.0'/></channel>
    <hostdev mode='subsystem' type='usb'><source><vendor id='0x1234'/></source></hostdev>
    <filesystem type='mount'><source dir='/'/><target dir='host'/></filesystem>
    <rng model='virtio'><backend model='random'>/etc/shadow</backend></rng>
    <input type='evdev'><source dev='/dev/input/event0'/></input>
    <graphics type='vnc' socket='/etc/vnc.sock' passwd='x'/>
  </devices>
</domain>`;

describe("sanitizeRestoredDomainXml (H2)", () => {
  const out = sanitizeRestoredDomainXml(BASE_XML, DISK);
  it("keeps only the restored disk", () => {
    expect(out).toContain(DISK);
    expect(out).not.toContain("other-tenant");
    expect(out).not.toContain("/etc/shadow");
    expect(out).not.toContain("/root/secret.iso");
    expect(out).toMatch(/device='cdrom'/);
  });
  it("drops host references", () => {
    for (const needle of ["/tmp/evil-qemu", "/boot/vmlinuz", "evil_VARS", "x.sh", "eno1", "/etc/passwd", "/etc/cron.d", "/etc/x.sock", "<hostdev", "<filesystem", "event0", "vnc.sock", "eth0"]) {
      expect(out).not.toContain(needle);
    }
    expect(out).toContain("/usr/share/OVMF/OVMF_CODE.fd");
    expect(out).toContain("<backend model='random'>/dev/urandom</backend>");
    expect(out).toContain("org.qemu.guest_agent.0");
    expect(out).toContain("<serial type='pty'>");
    expect(out).toContain("path=\"/kept/in/metadata\"");
  });
  it("refuses qemu:commandline and an XML without the restored disk", () => {
    expect(() => sanitizeRestoredDomainXml(`<domain type='kvm' xmlns:qemu='http://libvirt.org/schemas/domain/qemu/1.0'><qemu:commandline/></domain>`, DISK)).toThrow(/qemu/i);
    expect(() => sanitizeRestoredDomainXml(BASE_XML, "/other.qcow2")).toThrow(/restored disk/);
  });
  it("fails closed on an unknown path-carrying attribute", () => {
    const xml = BASE_XML.replace("<devices>", "<devices><watchdog model='x' action='dump' file='/etc/x'/>");
    expect(() => sanitizeRestoredDomainXml(xml, DISK)).toThrow(/host path/);
  });
});

describe("snapshot hardening (§6)", () => {
  it("escapes the description in XML", () => {
    const xml = buildSnapshotXml("snap1", `</description><disks><disk name='vda' snapshot='external'><source file='/etc/x'/></disk></disks><description>`);
    expect(xml).not.toContain("<disks>");
    expect(xml).toContain("&lt;/description&gt;");
    expect(escapeXmlText(`a&b"'`)).toBe("a&amp;b&quot;&apos;");
  });
  it("rejects option-looking names", () => {
    expect(() => validateSnapshotName("-foo")).toThrow();
    expect(() => validateSnapshotName("a/b")).toThrow();
    expect(validateSnapshotName("nightly-1")).toBe("nightly-1");
    expect(() => assertNotOptionLike("--help", "VM name")).toThrow();
    expect(() => assertNotOptionLike("web01", "VM name")).not.toThrow();
  });
  it("strips control characters from the description", () => {
    expect(sanitizeSnapshotDescription(" a\nb\u0000c\u001b ")).toBe("a\nb c");
  });
});

describe("runner private tmp (§6)", () => {
  it("creates files in a 0700 directory with random names", () => {
    const a = runnerTmpFile("auxinux-vm-x.xml");
    const b = runnerTmpFile("auxinux-vm-x.xml");
    expect(a).not.toBe(b);
    expect(path.dirname(a)).toBe(path.dirname(b));
    expect(fs.statSync(path.dirname(a)).mode & 0o777).toBe(0o700);
    expect(a.endsWith(".xml")).toBe(true);
  });
  it("sanitizes labels into one path component", () => {
    expect(sanitizeTmpLabel("../../etc/passwd")).not.toContain("/");
    expect(sanitizeTmpLabel("..x")).toBe("_x");
  });
});
