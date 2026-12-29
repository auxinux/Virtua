import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

// Many small processes: slow on a loaded machine.
vi.setConfig({ testTimeout: 30_000 });

/** End-to-end tests of the VM handler against fake virsh / qemu-img (test/fakes). */
const root = fs.mkdtempSync(path.join(os.tmpdir(), "virtua-qemu-"));
const libvirt = path.join(root, "libvirt");
const pool = path.join(root, "pool");
const images = path.join(root, "images");
const bin = path.join(root, "bin");
const savedPath = process.env.PATH;
let handleQemu: (action: string, params: unknown) => Promise<unknown>;

const calls = () => (fs.existsSync(path.join(libvirt, "calls.log")) ? fs.readFileSync(path.join(libvirt, "calls.log"), "utf8").trim().split("\n") : []);
const called = (needle: string) => calls().filter((line) => line.includes(needle));
const image = (file: string, extra: Record<string, unknown> = {}) => fs.writeFileSync(file, JSON.stringify({ format: "qcow2", "virtual-size": 20 * 1024 ** 3, ...extra }));

function diskXml(file: string, device = "vda", format = "qcow2") {
  return `<disk type='file' device='disk'><driver name='qemu' type='${format}'/><source file='${file}'/><target dev='${device}' bus='virtio'/></disk>`;
}
function vm(name: string, disks: string, state = "shut off", extra = "") {
  fs.writeFileSync(path.join(libvirt, `${name}.xml`), `<domain type='kvm'><name>${name}</name><memory unit='KiB'>1048576</memory><vcpu>2</vcpu><os><type arch='x86_64' machine='q35'>hvm</type><boot dev='hd'/></os><features><acpi/></features><devices>${disks}${extra}</devices></domain>`);
  fs.writeFileSync(path.join(libvirt, `${name}.state`), state);
}

beforeAll(async () => {
  for (const dir of [libvirt, pool, images, bin]) fs.mkdirSync(dir);
  const fakes = path.resolve(__dirname, "../../test/fakes");
  fs.symlinkSync(path.join(fakes, "virsh.cjs"), path.join(bin, "virsh"));
  fs.symlinkSync(path.join(fakes, "qemu-img.cjs"), path.join(bin, "qemu-img"));
  for (const name of ["systemctl", "ip"]) fs.writeFileSync(path.join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  process.env.PATH = `${bin}:${savedPath}`;
  process.env.FAKE_LIBVIRT = libvirt;
  process.env.QEMU_IMAGES_DIR = images;
  process.env.AUXINUX_DATA_DIR = path.join(root, "data");
  ({ handleQemu } = await import("./qemu.js"));
});
afterAll(() => {
  process.env.PATH = savedPath;
  fs.rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  for (const dir of [libvirt, pool]) {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir);
  }
  delete process.env.FAKE_CONVERT_FAIL;
  delete process.env.FAKE_CONVERT_DELAY;
  delete process.env.FAKE_REBOOT_EVENT;
});

describe("guest names", () => {
  it.each(["..", ".", "", "a/b", "-x", "a\nb"])("refuses %j before touching anything", async (name) => {
    fs.mkdirSync(path.join(root, "data", "rdp"), { recursive: true });
    await expect(handleQemu("qemu_delete", { name })).rejects.toThrow(/Invalid VM name/);
    expect(fs.existsSync(path.join(root, "data"))).toBe(true);
    expect(calls()).toEqual([]);
  });
  it("refuses a numeric name that libvirt reads as another VM's id", async () => {
    vm("web", diskXml(path.join(pool, "web.qcow2")), "running");
    fs.writeFileSync(path.join(libvirt, "id-3"), "web");
    await expect(handleQemu("qemu_action", { name: "3", action: "forceStop" })).rejects.toThrow(/Ambiguous/);
    expect(called("destroy")).toEqual([]);
  });
});

describe("delete", () => {
  it("removes the VM's disk but keeps one shared with another VM", async () => {
    const own = path.join(pool, "a.qcow2");
    const shared = path.join(pool, "shared.qcow2");
    image(own);
    image(shared);
    vm("a", diskXml(own) + diskXml(shared, "vdb"));
    vm("b", diskXml(shared));
    await expect(handleQemu("qemu_delete", { name: "a" })).resolves.toMatchObject({ ok: true, deletedDisks: [own], keptDisks: [shared] });
    expect(fs.existsSync(own)).toBe(false);
    expect(fs.existsSync(shared)).toBe(true);
  });
  it("does not answer 'already gone' when libvirt is unreachable", async () => {
    vm("a", diskXml(path.join(pool, "a.qcow2")));
    fs.writeFileSync(path.join(libvirt, "down"), "");
    await expect(handleQemu("qemu_delete", { name: "a" })).rejects.toThrow(/connect to the hypervisor/);
  });
});

describe("disks", () => {
  it("refuses to shrink a disk, grows a stopped one offline", async () => {
    const disk = path.join(pool, "a.qcow2");
    image(disk);
    vm("a", diskXml(disk));
    await expect(handleQemu("qemu_resize_disk", { name: "a", device: "vda", sizeGb: 10 })).rejects.toThrow(/destroy data/);
    await handleQemu("qemu_resize_disk", { name: "a", device: "vda", sizeGb: 30 });
    expect(called("resize")).toEqual([`qemu-img resize -f qcow2 ${disk} ${30 * 1024 ** 3}`]);
  });
  it("attaches a new disk on the first free target", async () => {
    vm("a", diskXml(path.join(pool, "a.qcow2")));
    const out = await handleQemu("qemu_attach_disk", { name: "a", sizeGb: 5, storagePool: pool }) as { path: string; device: string };
    expect(out.device).toBe("vdb");
    expect(fs.readFileSync(path.join(libvirt, "attached.device"), "utf8")).toContain(`<target dev="vdb" bus="virtio"/>`);
    expect(fs.existsSync(out.path)).toBe(true);
  });
  it("removes the new disk file when the attach fails", async () => {
    vm("a", diskXml(path.join(pool, "a.qcow2")));
    fs.writeFileSync(path.join(libvirt, "fail-attach-device"), "");
    await expect(handleQemu("qemu_attach_disk", { name: "a", sizeGb: 5, storagePool: pool })).rejects.toThrow();
    expect(fs.readdirSync(pool)).toEqual([]);
  });
  it("refuses a disk already used by another VM, and an unknown bus", async () => {
    const disk = path.join(pool, "b.qcow2");
    image(disk);
    vm("a", diskXml(path.join(pool, "a.qcow2")));
    vm("b", diskXml(disk));
    await expect(handleQemu("qemu_attach_disk", { name: "a", existingPath: disk })).rejects.toThrow(/already used by VM 'b'/);
    await expect(handleQemu("qemu_attach_disk", { name: "a", sizeGb: 1, bus: `virtio"/><x a="` })).rejects.toThrow(/bus/);
  });
  it("declares a raw image as raw", async () => {
    const disk = path.join(pool, "old.img");
    image(disk, { format: "raw" });
    vm("a", diskXml(path.join(pool, "a.qcow2")));
    await handleQemu("qemu_attach_disk", { name: "a", existingPath: disk });
    expect(fs.readFileSync(path.join(libvirt, "attached.device"), "utf8")).toContain(`type="raw"`);
  });
  it("detaches by target although virsh prints single quotes", async () => {
    vm("a", diskXml(path.join(pool, "a.qcow2")) + diskXml(path.join(pool, "d.qcow2"), "vdb"), "running");
    await expect(handleQemu("qemu_detach_disk", { name: "a", device: "vdb" })).resolves.toMatchObject({ ok: true, pendingRestart: true });
    expect(called("detach-disk")).toEqual(["virsh detach-disk a vdb --config"]);
  });
  it("never hands a system file to QEMU as an ISO", async () => {
    vm("a", diskXml(path.join(pool, "a.qcow2")));
    await expect(handleQemu("qemu_attach_iso", { name: "a", isoPath: "/etc/passwd" })).rejects.toThrow(/system file/);
    fs.symlinkSync("/etc/passwd", path.join(pool, "x.iso"));
    await expect(handleQemu("qemu_attach_iso", { name: "a", isoPath: path.join(pool, "x.iso") })).rejects.toThrow(/system file/);
  });
});

describe("live backup", () => {
  it("merges the overlay into the VM's own disk only, and names the declared format", async () => {
    const base = path.join(pool, "a.qcow2");
    const snap = `${base}.auxinux-snapshot-s1-1.qcow2`;
    image(base);
    image(snap, { "backing-filename": base });
    vm("a", diskXml(snap), "running");
    await handleQemu("qemu_backup", { name: "a", storagePool: pool, format: "qcow2", filename: "a.qcow2" });
    expect(called("blockcommit")).toHaveLength(1);
    expect(called("blockcommit")[0]).toContain(`--base ${snap} `);
    expect(called("qemu-img convert")[0]).toContain("-f qcow2 -O qcow2");
    expect(fs.existsSync(snap)).toBe(true);
  });
  it("also merges back an overlay left by an interrupted backup", async () => {
    const base = path.join(pool, "a.qcow2");
    const left = `${base}.auxinux-backup-2026-01-01T00-00-00-000Z.qcow2`;
    image(base);
    image(left, { "backing-filename": base });
    vm("a", diskXml(left), "running");
    await handleQemu("qemu_backup", { name: "a", storagePool: pool, format: "qcow2", filename: "a.qcow2" });
    expect(called("blockcommit")[0]).toContain(`--base ${base} `);
    expect(fs.existsSync(left)).toBe(false);
  });
  it("removes a partial file on failure and never overwrites a backup", async () => {
    const disk = path.join(pool, "a.qcow2");
    image(disk);
    vm("a", diskXml(disk));
    process.env.FAKE_CONVERT_FAIL = "1";
    await expect(handleQemu("qemu_backup", { name: "a", storagePool: pool, format: "qcow2", filename: "b.qcow2" })).rejects.toThrow(/No space/);
    expect(fs.readdirSync(path.join(pool, "backups"))).toEqual([]);
    delete process.env.FAKE_CONVERT_FAIL;
    fs.writeFileSync(path.join(pool, "backups", "b.qcow2"), "precious");
    await expect(handleQemu("qemu_backup", { name: "a", storagePool: pool, format: "qcow2", filename: "b.qcow2" })).rejects.toThrow(/already exists/);
    expect(fs.readFileSync(path.join(pool, "backups", "b.qcow2"), "utf8")).toBe("precious");
    await expect(handleQemu("qemu_backup", { name: "a", storagePool: pool, format: "qcow2", filename: "../b" })).rejects.toThrow(/file name/);
  });
  it("says which disks a qcow2 backup leaves out", async () => {
    const [one, two] = [path.join(pool, "a.qcow2"), path.join(pool, "b.qcow2")];
    image(one);
    image(two);
    vm("a", diskXml(one) + diskXml(two, "vdb"));
    const out = await handleQemu("qemu_backup", { name: "a", storagePool: pool, format: "qcow2" }) as { warnings: string[] };
    expect(out.warnings[0]).toContain("vdb");
  });
});

describe("archive backup and restore", () => {
  it("brings back every disk, flattening a snapshot chain", async () => {
    const base = path.join(pool, "a.qcow2");
    const snap = `${base}.auxinux-snapshot-s1-1.qcow2`;
    const data = path.join(pool, "data.qcow2");
    image(base);
    image(snap, { "backing-filename": base, origin: "system" });
    image(data, { origin: "data" });
    vm("a", diskXml(snap) + diskXml(data, "vdb"));
    const made = await handleQemu("qemu_backup", { name: "a", storagePool: pool, format: "tar.gz" }) as { destPath: string };
    const members = execFileSync("tar", ["-tf", made.destPath], { encoding: "utf8" });
    expect(members).toContain("data.qcow2");
    const out = await handleQemu("qemu_restore_backup", { name: "b", sourcePath: made.destPath, storagePool: pool, bridge: "br0" }) as { diskPath: string };
    expect(JSON.parse(fs.readFileSync(out.diskPath, "utf8"))).toMatchObject({ origin: "system" });
    expect(JSON.parse(fs.readFileSync(path.join(pool, "b-vdb.qcow2"), "utf8"))).toMatchObject({ origin: "data" });
    const xml = fs.readFileSync(path.join(libvirt, "b.xml"), "utf8");
    expect(xml).toContain("b.qcow2");
    expect(xml).toContain("b-vdb.qcow2");
    expect(xml).not.toContain("data.qcow2");
    expect(fs.readdirSync(pool).filter((f) => f.startsWith("."))).toEqual([]);
  });
});

describe("one operation at a time", () => {
  it("does not start a VM while its offline backup reads the disk", async () => {
    const disk = path.join(pool, "a.qcow2");
    image(disk);
    vm("a", diskXml(disk));
    process.env.FAKE_CONVERT_DELAY = "700";
    const backup = handleQemu("qemu_backup", { name: "a", storagePool: pool, format: "qcow2", compress: false });
    await new Promise((r) => setTimeout(r, 400));
    await handleQemu("qemu_action", { name: "a", action: "start" });
    await backup;
    const log = calls();
    expect(log.findIndex((l) => l === "virsh start a")).toBeGreaterThan(log.findIndex((l) => l.startsWith("qemu-img convert")));
    expect(fs.readFileSync(path.join(libvirt, "a.state"), "utf8")).toBe("running");
  });
});

describe("power actions", () => {
  it("does not redefine a VM that already runs", async () => {
    vm("a", diskXml(path.join(pool, "a.qcow2")), "running");
    await expect(handleQemu("qemu_action", { name: "a", action: "start" })).rejects.toThrow(/already running/);
    expect(called("define")).toEqual([]);
  });
  it("resets after a reboot request only when the guest ignored it", async () => {
    vm("a", diskXml(path.join(pool, "a.qcow2")), "running");
    process.env.FAKE_REBOOT_EVENT = "1";
    await handleQemu("qemu_action", { name: "a", action: "reboot" });
    expect(called("virsh reset")).toEqual([]);
    delete process.env.FAKE_REBOOT_EVENT;
    await handleQemu("qemu_action", { name: "a", action: "reboot" });
    expect(called("virsh reset")).toHaveLength(1);
  });
});

describe("polled reads", () => {
  it("lists any number of VMs with two processes and shares concurrent reads", async () => {
    for (let i = 0; i < 30; i += 1) vm(`vm${i}`, diskXml(path.join(pool, `vm${i}.qcow2`)));
    const [first, second] = await Promise.all([handleQemu("qemu_vms", {}), handleQemu("qemu_vms", {})]) as Array<Array<{ name: string; state: string; vcpus: number }>>;
    expect(first).toHaveLength(30);
    expect(second).toEqual(first);
    expect(first[3]).toMatchObject({ state: "stopped", vcpus: 2, uuid: `u-${first[3].name}` });
    expect(calls()).toHaveLength(2);
  });
  it("reads the stats of a running VM with two processes at most", async () => {
    vm("a", "", "running", `<channel type='unix'><target type='virtio' name='org.qemu.guest_agent.0' state='connected'/></channel>`);
    await expect(handleQemu("qemu_stats", { name: "a" })).resolves.toMatchObject({ state: "running", guestAgentRunning: true, ipAddresses: ["10.0.0.9"], memPercent: 60 });
    expect(calls().length).toBeLessThanOrEqual(2);
  });
  it("answers qemu_info with one process", async () => {
    vm("a", diskXml(path.join(pool, "a.qcow2")), "running");
    await expect(handleQemu("qemu_info", { name: "a" })).resolves.toMatchObject({ name: "a", state: "running", vncPort: 5902 });
    expect(calls()).toHaveLength(1);
    await expect(handleQemu("qemu_info", { name: "nope" })).rejects.toThrow(/failed to get domain/);
  });
});
