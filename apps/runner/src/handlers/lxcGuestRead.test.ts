import { afterAll, describe, expect, it } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { readGuestRegularFile } from "./lxc";

describe("readGuestRegularFile (B16)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "virtua-guest-read-"));
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("reads a small regular file", async () => {
    fs.writeFileSync(path.join(dir, "os-release"), 'PRETTY_NAME="Debian GNU/Linux 13"\n');
    expect(await readGuestRegularFile(path.join(dir, "os-release"))).toContain("Debian");
  });

  it("does not block on a FIFO planted by the tenant", async () => {
    const fifo = path.join(dir, "fifo");
    execFileSync("mkfifo", [fifo]);
    const started = Date.now();
    expect(await readGuestRegularFile(fifo)).toBeNull();
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("refuses symlinks and oversized files", async () => {
    fs.symlinkSync("/etc/hostname", path.join(dir, "link"));
    expect(await readGuestRegularFile(path.join(dir, "link"))).toBeNull();
    const big = path.join(dir, "big");
    fs.writeFileSync(big, "");
    fs.truncateSync(big, 64 * 1024 * 1024);
    expect(await readGuestRegularFile(big)).toBeNull();
  });
});
