import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { copyContainerTree, isPopulatedDir, readGuestFile, withGuestDir, writeGuestFile } from "./lxcGuestFs.js";

// Many small processes: slow on a loaded machine.
vi.setConfig({ testTimeout: 30_000 });

const base = fs.mkdtempSync(path.join(os.tmpdir(), "virtua-guestfs-"));
const rootfs = path.join(base, "rootfs");
const host = path.join(base, "host");
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));
beforeEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
  fs.mkdirSync(path.join(rootfs, "etc"), { recursive: true });
  fs.mkdirSync(path.join(host, "network"), { recursive: true });
});

describe("withGuestDir", () => {
  it("keeps writing in the guest when it swaps the directory for a link to the host meanwhile", async () => {
    await withGuestDir(rootfs, "etc/network", { create: true }, async (dir) => {
      fs.renameSync(path.join(rootfs, "etc"), path.join(rootfs, "etc.old"));
      fs.symlinkSync(host, path.join(rootfs, "etc"));
      await writeGuestFile(dir, "interfaces", "pre-up evil\n");
    });
    expect(fs.readdirSync(path.join(host, "network"))).toEqual([]);
    expect(fs.readFileSync(path.join(rootfs, "etc.old", "network", "interfaces"), "utf8")).toBe("pre-up evil\n");
  });

  it("refuses a link or a file on the way, and a missing rootfs", async () => {
    fs.symlinkSync(host, path.join(rootfs, "usr"));
    fs.writeFileSync(path.join(rootfs, "lib"), "");
    const noop = async () => {};
    await expect(withGuestDir(rootfs, "usr/network", { create: true }, noop)).rejects.toThrow(/symlink/);
    await expect(withGuestDir(rootfs, "lib/x", { create: true }, noop)).rejects.toThrow(/symlink/);
    await expect(withGuestDir(rootfs, "../host", { create: true }, noop)).rejects.toThrow(/Invalid path/);
    await expect(withGuestDir(path.join(base, "gone"), "etc", { create: true }, noop)).rejects.toThrow();
    expect(fs.existsSync(path.join(base, "gone"))).toBe(false);
  });

  it("replaces a symlinked file instead of writing through it, and reads neither", async () => {
    fs.writeFileSync(path.join(host, "shadow"), "secret");
    fs.symlinkSync(path.join(host, "shadow"), path.join(rootfs, "etc", "resolv.conf"));
    expect(await readGuestFile(rootfs, "etc", "resolv.conf")).toBeNull();
    await withGuestDir(rootfs, "etc", {}, (dir) => writeGuestFile(dir, "resolv.conf", "nameserver 1.1.1.1\n"));
    expect(fs.readFileSync(path.join(host, "shadow"), "utf8")).toBe("secret");
    expect(await readGuestFile(rootfs, "etc", "resolv.conf")).toBe("nameserver 1.1.1.1\n");
  });
});

describe("copyContainerTree", () => {
  it.each([true, false])("copies links as links, modes and content (live=%s)", async (live) => {
    fs.writeFileSync(path.join(rootfs, "etc", "tool"), "x", { mode: 0o750 });
    fs.symlinkSync("/etc/shadow", path.join(rootfs, "etc", "link"));
    fs.chmodSync(rootfs, 0o711);
    const target = path.join(base, "copy");
    await copyContainerTree(rootfs, target, live);
    expect(fs.readlinkSync(path.join(target, "etc", "link"))).toBe("/etc/shadow");
    expect(fs.statSync(path.join(target, "etc", "tool")).mode & 0o777).toBe(0o750);
    expect(fs.statSync(target).mode & 0o777).toBe(0o711);
    await expect(copyContainerTree(rootfs, target, live)).rejects.toThrow(/already exists/);
  });

  it("survives files vanishing from a running container, but not a missing source", async () => {
    for (let i = 0; i < 3000; i += 1) fs.writeFileSync(path.join(rootfs, "etc", `f${i}`), "x");
    const copy = copyContainerTree(rootfs, path.join(base, "copy"), true);
    for (let i = 2999; i > 0; i -= 1) fs.rmSync(path.join(rootfs, "etc", `f${i}`), { force: true });
    await copy;
    await expect(copyContainerTree(path.join(base, "gone"), path.join(base, "copy2"), true)).rejects.toThrow(/reading/);
    expect(await isPopulatedDir(path.join(base, "gone"))).toBe(false);
  });
});
