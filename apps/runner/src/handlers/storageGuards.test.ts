import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { deviceConflict, existingContent, type BlockNode } from "./diskGuard";

vi.setConfig({ testTimeout: 30_000 });

/** Storage handler against fake disk tools: no real device is ever opened for writing. */
const root = fs.mkdtempSync(path.join(os.tmpdir(), "virtua-storage-"));
const bin = path.join(root, "bin");
const state = path.join(root, "state");
const fstab = path.join(root, "fstab");
const creds = path.join(root, "credentials");
const savedEnv = { ...process.env };
let storage: typeof import("./storage.js");
let run: (action: string, params?: unknown) => Promise<any>;

const calls = () => (fs.existsSync(path.join(state, "calls.log")) ? fs.readFileSync(path.join(state, "calls.log"), "utf8").trim().split("\n") : []);
const put = (name: string, data: unknown) => fs.writeFileSync(path.join(state, name), typeof data === "string" ? data : JSON.stringify(data));
const part = (name: string, over: Partial<BlockNode> = {}): BlockNode => ({ name, path: `/dev/${name}`, type: "part", pttype: "gpt", ...over });
const disk = (name: string, over: Partial<BlockNode> = {}): BlockNode => ({ name, path: `/dev/${name}`, type: "disk", size: 8e12, rota: true, ...over });
const pool = (name: string) => path.join(root, name);

beforeAll(async () => {
  for (const dir of [bin, state]) fs.mkdirSync(dir);
  const fake = path.resolve(__dirname, "../../test/fakes/storage.cjs");
  for (const tool of ["lsblk", "findmnt", "blkid", "mount", "umount", "fusermount", "fusermount3", "virsh", "mdadm", "wipefs", "dd", "parted", "partprobe", "udevadm", "mkfs.ext4", "mkfs.xfs", "pkill", "rclone"]) {
    fs.symlinkSync(fake, path.join(bin, tool));
  }
  Object.assign(process.env, {
    PATH: `${bin}:${process.env.PATH}`, FAKE_STORAGE: state, VIRTUA_FSTAB: fstab, VIRTUA_CREDENTIALS_DIR: creds,
    AUXINUX_DATA_DIR: path.join(root, "data"), LXC_DIR: path.join(root, "lxc"),
  });
  storage = await import("./storage.js");
  run = storage.handleStorage;
});
afterAll(() => {
  process.env = savedEnv;
  fs.rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  delete process.env.FAKE_BUSY;
  delete process.env.FAKE_MOUNT_FAIL;
  fs.rmSync(state, { recursive: true, force: true });
  fs.mkdirSync(state);
  fs.writeFileSync(fstab, "UUID=root / ext4 defaults 0 1\n");
});

describe("deviceConflict", () => {
  const free = { fstab: "", guests: new Map<string, string>() };
  it("sees mounts, swap, arrays, LVM, guests and boot mounts anywhere on the disk", () => {
    expect(deviceConflict(disk("sdq", { children: [part("sdq1"), part("sdq2", { mountpoint: "/boot" })] }), free)).toMatch(/sdq2 → \/boot/);
    expect(deviceConflict(disk("sdq", { children: [part("sdq1", { mountpoint: "[SWAP]" })] }), free)).toMatch(/SWAP/);
    expect(deviceConflict(disk("sdq", { children: [part("sdq1", { children: [{ name: "md0", path: "/dev/md0", type: "raid1" }] })] }), free)).toMatch(/RAID array \/dev\/md0/);
    expect(deviceConflict(disk("sdq", { children: [{ name: "vg-x", path: "/dev/mapper/vg-x", type: "lvm" }] }), free)).toMatch(/vg-x \(lvm\)/);
    expect(deviceConflict(part("sdq1", { pkname: "sdq" }), { ...free, guests: new Map([["/dev/sdq", "the virtual machine 'nas'"]]) })).toMatch(/'nas'/);
    expect(deviceConflict(disk("sdq", { children: [part("sdq1", { uuid: "ab-cd" })] }), { ...free, fstab: "UUID=ab-cd /mnt/pool ext4 nofail 0 2\n" })).toMatch(/\/mnt\/pool at every boot/);
  });
  it("lets a free disk, an unmounted array and leftover signatures through", () => {
    expect(deviceConflict(disk("sdq", { children: [part("sdq1", { fstype: "linux_raid_member" })] }), { ...free, fstab: "UUID=other / ext4 defaults 0 1\n# UUID=x\n" })).toBeNull();
    expect(deviceConflict({ name: "md0", path: "/dev/md0", type: "raid1" }, free)).toBeNull();
  });
  it("does not take the table of the parent disk for the content of a partition", () => {
    expect(existingContent(part("sdq1"))).toBeNull();
    expect(existingContent(disk("sdq", { pttype: "gpt" }))).toMatch(/gpt/);
  });
});

describe("destructive operations", () => {
  it("never touches the disk of a virtual machine", async () => {
    put("lsblk.json", [disk("sdq")]);
    put("domains.txt", "nas\n");
    put("domain.xml", "<disk type='block'><source dev='/dev/sdq' index='1'/></disk>");
    for (const [action, params] of [["storage_disk_wipe", {}], ["storage_disk_format", { fstype: "ext4", force: true }], ["storage_disk_partition", {}]] as const) {
      await expect(run(action, { device: "/dev/sdq", ...params })).rejects.toThrow(/virtual machine 'nas'/);
    }
    expect(calls()).toEqual([]);
  });

  it("formats over existing data only when forced", async () => {
    put("lsblk.json", [disk("sdq", { fstype: "ext4" })]);
    await expect(run("storage_disk_format", { device: "/dev/sdq", fstype: "ext4" })).rejects.toThrow(/already contains data \(ext4\)/);
    expect(calls()).toEqual([]);
    await run("storage_disk_format", { device: "/dev/sdq", fstype: "ext4", label: "data", force: true });
    expect(calls()).toEqual(["mkfs.ext4 -F -L data /dev/sdq"]);
  });

  it("keeps the partition table when the new plan is not possible", async () => {
    put("lsblk.json", [disk("sdq")]);
    await expect(run("storage_disk_partition", { device: "/dev/sdq", table: "msdos" })).rejects.toThrow(/2 TiB/);
    await expect(run("storage_disk_partition", { device: "/dev/sdq", partitions: [{ sizeMb: 10 }, { label: "bad label" }] })).rejects.toThrow(/Invalid label/);
    expect(calls()).toEqual([]);
  });

  it("wipes the partitions before the disk", async () => {
    put("lsblk.json", [disk("sdq", { children: [part("sdq1"), part("sdq2")] })]);
    await run("storage_disk_wipe", { device: "/dev/sdq" });
    expect(calls().slice(0, 2)).toEqual(["wipefs -a /dev/sdq1 /dev/sdq2", "wipefs -a /dev/sdq"]);
  });
});

describe("RAID", () => {
  const DETAIL = `/dev/md0:
        Raid Level : raid5
        Array Size : 1000 (1.0 MiB)
             State : clean${" "}

    Number   Major   Minor   RaidDevice State
       0       8        1        0      active sync   /dev/sda1
       1     259        3        1      active sync   /dev/nvme0n1p3
       3       8       33        -      spare   /dev/sdc1
       2       8       49        -      faulty   /dev/sdd1
`;
  it("reads every member", () => {
    const detail = storage.parseRaidDetail("/dev/md0", DETAIL);
    expect(detail.members.map((m) => `${m.device} ${m.role}`)).toEqual(["/dev/sda1 active", "/dev/nvme0n1p3 active", "/dev/sdc1 spare", "/dev/sdd1 failed"]);
    expect(detail).toMatchObject({ level: 5, state: "active", size: 1_024_000 });
    expect(storage.parseRaidDetail("/dev/md0", DETAIL.replace("clean", "clean, degraded, recovering"))).toMatchObject({ state: "rebuilding" });
  });

  it("creates an array without waiting for an answer, only from blank disks", async () => {
    put("lsblk.json", [disk("sdq"), disk("sdr"), disk("sds", { fstype: "xfs" })]);
    await expect(run("storage_raid_create", { level: 1, devices: ["/dev/sdq", "/dev/sds"] })).rejects.toThrow(/sds already contains data \(xfs\)/);
    await expect(run("storage_raid_create", { level: 1, devices: ["/dev/sdq", "--config=/x"] })).rejects.toThrow(/Invalid RAID member/);
    await expect(run("storage_raid_create", { level: 1, devices: ["/dev/sdq", "/dev/sdq"] })).rejects.toThrow(/twice/);
    expect(calls()).toEqual([]);
    await run("storage_raid_create", { level: 1, devices: ["/dev/sdq", "/dev/sdr"] });
    expect(calls().find((c) => c.includes("--create"))).toMatch(/--create \/dev\/md\d+ --run --level=1 --raid-devices=2 --force --bitmap=internal \/dev\/sdq \/dev\/sdr$/);
  });

  it("does not remove a disk the array cannot lose", async () => {
    put("lsblk.json", []);
    put("mdadm.txt", DETAIL.replace("clean", "clean, degraded"));
    await expect(run("storage_raid_remove", { device: "/dev/md0", member: "/dev/sda1" })).rejects.toThrow(/degraded/);
    await run("storage_raid_remove", { device: "/dev/md0", member: "/dev/sdd1" });
    expect(calls().filter((c) => !c.includes("--detail"))).toEqual(["mdadm /dev/md0 --remove /dev/sdd1"]);
  });
});

it("describes disks: SSD, array members, LVM on top", () => {
  const [ssd, member, lvm, zfs] = storage.describeDisks([
    disk("sda", { rota: false }),
    disk("sdb", { children: [part("sdb1", { children: [{ name: "md2", path: "/dev/md2", type: "raid1", mountpoint: "/" }] })] }),
    disk("sdc", { rota: "0", children: [part("sdc1", { children: [{ name: "vg-root", path: "/dev/mapper/vg-root", type: "lvm", mountpoint: "/srv" }] })] }),
    disk("sdd", { children: [part("sdd1", { fstype: "zfs_member", label: "tank" })] }),
  ], new Set(["tank"]));
  expect(ssd).toMatchObject({ type: "ssd", rotational: false, inUse: false });
  expect(member).toMatchObject({ type: "hdd", inUse: true, inRaid: "/dev/md2", partitions: [{ name: "sdb1" }] });
  expect(lvm).toMatchObject({ type: "ssd", inUse: true, inRaid: undefined });
  expect(zfs.inUse).toBe(true);
});

describe("pools", () => {
  const nfs = (name: string) => ({ name, path: pool(name), type: "nfs", mountSource: `10.0.0.1:/${name}` });

  it("keeps every fstab entry when pools are mounted together", async () => {
    await Promise.all(["a", "b", "c"].map((name) => run("storage_pool_mount", nfs(name))));
    const content = fs.readFileSync(fstab, "utf8");
    expect(content).toMatch(/^UUID=root \/ /);
    for (const name of ["a", "b", "c"]) expect(content).toContain(`10.0.0.1:/${name} ${pool(name)} nfs`);
  });

  it("never stacks a mount, never replaces another one", async () => {
    await run("storage_pool_mount", nfs("a"));
    await run("storage_pool_mount", { ...nfs("a"), mountSource: "10.0.0.1:/a/" }).catch(() => {});
    expect(calls().filter((c) => c.startsWith("mount "))).toHaveLength(1);
    put("mounts.json", [{ target: pool("b"), source: "/dev/sdz1", fstype: "ext4" }]);
    await expect(run("storage_pool_mount", nfs("b"))).rejects.toThrow(/already holds another mount/);
  });

  it("refuses options that would break fstab and paths that would hide the system", async () => {
    await expect(run("storage_pool_mount", { ...nfs("a"), mountOptions: "rw 0 0" })).rejects.toThrow(/spaces/);
    await expect(run("storage_pool_mount", { ...nfs("a"), path: "/etc/systemd" })).rejects.toThrow(/cannot live in \/etc/);
    await expect(run("storage_pool_mount", { ...nfs("a"), path: root })).rejects.toThrow(/would hide/);
    expect(calls().filter((c) => c.startsWith("mount "))).toEqual([]);
  });

  it("does not keep the password of a share that could not be mounted", async () => {
    process.env.FAKE_MOUNT_FAIL = "1";
    await expect(run("storage_pool_mount", { name: "smb", path: pool("smb"), type: "cifs", mountSource: "//h/s", smbUsername: "u", smbPassword: "p" })).rejects.toThrow(/wrong fs type/);
    expect(fs.readdirSync(creds)).toEqual([]);
    expect(fs.readFileSync(fstab, "utf8")).toBe("UUID=root / ext4 defaults 0 1\n");
  });

  const s3 = { name: "s3", path: pool("s3"), type: "s3", s3Bucket: "bk", s3AccessKey: "k", s3SecretKey: "s" };
  it("refuses line breaks in the S3 settings", async () => {
    await expect(run("storage_pool_mount", { ...s3, s3SecretKey: "x\ntype = local" })).rejects.toThrow(/control characters/);
  });

  it("leaves a working bucket mounted, and refuses to cut one that is being used", async () => {
    fs.mkdirSync(pool("s3"));
    put("mounts.json", [{ target: pool("s3"), source: "virtua-s3:bk", fstype: "fuse.rclone" }]);
    fs.writeFileSync(path.join(creds, "virtua-s3.conf"), "[virtua-s3]\ntype = s3\nprovider = Other\naccess_key_id = k\nsecret_access_key = s\n");
    await run("storage_pool_mount", s3);
    expect(calls()).toEqual([]);
    process.env.FAKE_BUSY = "1";
    await expect(run("storage_pool_umount", { ...s3 })).rejects.toThrow(/still in use/);
    expect(calls().some((c) => c.includes("-uz"))).toBe(false);
    expect(fs.existsSync(path.join(creds, "virtua-s3.conf"))).toBe(true);
    delete process.env.FAKE_BUSY;
    await run("storage_pool_umount", { ...s3 });
    expect(fs.existsSync(path.join(creds, "virtua-s3.conf"))).toBe(false);
  });
});
