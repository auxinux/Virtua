import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { withGuestOp, withKeyedLock } from "./guestOps.js";
import { ReadCache } from "./readCache.js";
import { writeFileAtomic } from "./atomicFile.js";
import { assertFreeSpace } from "./diskSpace.js";
import { quoteVirshWord } from "./virshCli.js";

const later = <T>(ms: number, value: T) => new Promise<T>((r) => setTimeout(() => r(value), ms));

describe("withGuestOp", () => {
  it("refuses a second operation with the name of the first, then frees the guest", async () => {
    const first = withGuestOp("vm", "a", "backup", () => later(80, 1));
    await expect(withGuestOp("vm", "a", "rollback", async () => 2, { waitMs: 10 })).rejects.toThrow(/busy: backup in progress/);
    await expect(withGuestOp("ct", "a", "rollback", async () => 3, { waitMs: 10 })).resolves.toBe(3);
    await expect(first).resolves.toBe(1);
    await expect(withGuestOp("vm", "a", "rollback", async () => 4, { waitMs: 0 })).resolves.toBe(4);
  });
  it("waits for a short one, and frees the guest after an error", async () => {
    const first = withGuestOp("vm", "b", "snapshot", async () => { await later(30, 0); throw new Error("boom"); });
    first.catch(() => {});
    await expect(withGuestOp("vm", "b", "delete", async () => "done")).resolves.toBe("done");
    await expect(first).rejects.toThrow("boom");
  });
  it("lets a VM start during its live backup only", async () => {
    const live = withGuestOp("vm", "c", "backup", async (op) => { op.allowStart = true; await later(60, 0); });
    await expect(withGuestOp("vm", "c", "start", async () => "up", { starting: true, waitMs: 0 })).resolves.toBe("up");
    await expect(withGuestOp("vm", "c", "delete", async () => "gone", { waitMs: 0 })).rejects.toThrow(/busy/);
    await live;
  });
  it("takes several guests together", async () => {
    const clone = withGuestOp("vm", ["d", "e"], "clone", () => later(40, 0));
    await expect(withGuestOp("vm", "e", "creation", async () => 0, { waitMs: 0 })).rejects.toThrow(/clone/);
    await clone;
  });
});

describe("withKeyedLock", () => {
  it("queues in order", async () => {
    const seen: number[] = [];
    await Promise.all([20, 5, 1].map((ms, i) => withKeyedLock("k", async () => { await later(ms, 0); seen.push(i); })));
    expect(seen).toEqual([0, 1, 2]);
  });
});

describe("ReadCache", () => {
  it("shares concurrent reads, expires, and forgets on mutation and on error", async () => {
    let now = 0;
    let reads = 0;
    const cache = new ReadCache(() => now);
    const read = async () => { reads += 1; return later(5, reads); };
    expect(await Promise.all([cache.get("k", 100, read), cache.get("k", 100, read)])).toEqual([1, 1]);
    expect(await cache.get("k", 100, read)).toBe(1);
    now = 101;
    expect(await cache.get("k", 100, read)).toBe(2);
    cache.invalidate();
    expect(await cache.get("k", 100, read)).toBe(3);
    await expect(cache.get("e", 100, async () => { throw new Error("x"); })).rejects.toThrow("x");
    expect(await cache.get("e", 100, read)).toBe(4);
  });
  it("does not serve a read started before a mutation", async () => {
    const cache = new ReadCache();
    const before = cache.get("k", 1000, () => later(20, "old"));
    cache.invalidate();
    expect(await cache.get("k", 1000, async () => "new")).toBe("new");
    expect(await before).toBe("old");
    expect(await cache.get("k", 1000, async () => "newer")).toBe("new");
  });
});

describe("files and arguments", () => {
  it("replaces a file atomically, keeping its mode, through a symlink", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "virtua-atomic-"));
    const file = path.join(dir, "conf");
    fs.writeFileSync(file, "old", { mode: 0o640 });
    fs.symlinkSync(file, path.join(dir, "link"));
    await writeFileAtomic(path.join(dir, "link"), "new");
    expect(fs.readFileSync(file, "utf8")).toBe("new");
    expect(fs.statSync(file).mode & 0o777).toBe(0o640);
    expect(fs.lstatSync(path.join(dir, "link")).isSymbolicLink()).toBe(true);
    expect(fs.readdirSync(dir).sort()).toEqual(["conf", "link"]);
    fs.rmSync(dir, { recursive: true });
  });
  it("refuses a copy that cannot fit", async () => {
    await expect(assertFreeSpace(os.tmpdir(), 1e18, "a copy")).rejects.toThrow(/Not enough free space/);
    await expect(assertFreeSpace(os.tmpdir(), 1, "a copy")).resolves.toBeUndefined();
    await expect(assertFreeSpace("/does/not/exist", 1e18, "a copy")).resolves.toBeUndefined();
  });
  it("quotes virsh words", () => {
    expect(quoteVirshWord("web-01")).toBe("web-01");
    expect(quoteVirshWord("a b; destroy c")).toBe("'a b; destroy c'");
    expect(quoteVirshWord("it's")).toBe(`'it'\\''s'`);
    expect(() => quoteVirshWord("a\nb")).toThrow();
  });
});
