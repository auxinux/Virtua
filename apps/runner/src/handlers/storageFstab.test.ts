import { describe, expect, it } from "vitest";
import { execFileSync } from "child_process";
import {
  FSTAB_MARKER_PREFIX,
  buildFstabEntry,
  escapeEre,
  rclonePkillPattern,
  removeVirtuaEntries,
  upsertVirtuaEntry,
} from "./storageFstab";

const HOST_FSTAB = `# /etc/fstab: static file system information.
UUID=1111-root / ext4 errors=remount-ro 0 1
UUID=2222-data /srv/data ext4 defaults 0 2
`;

describe("buildFstabEntry (B12)", () => {
  it("uses UUID= and nofail for a local disk", () => {
    const out = buildFstabEntry({ source: "/dev/sdb1", uuid: "3f6c-aa", mountPath: "/mnt/pool 1", type: "ext4", options: "defaults", poolName: "pool1" });
    const [marker, entry] = out.split("\n");
    expect(marker.startsWith(FSTAB_MARKER_PREFIX)).toBe(true);
    expect(entry).toBe("UUID=3f6c-aa /mnt/pool\\0401 ext4 defaults,nofail,x-systemd.device-timeout=10s 0 2");
  });
  it("falls back to the device path without UUID, and never duplicates nofail", () => {
    expect(buildFstabEntry({ source: "/dev/md0", mountPath: "/mnt/r", type: "xfs", options: "defaults,nofail" }).split("\n")[1])
      .toBe("/dev/md0 /mnt/r xfs defaults,nofail,x-systemd.device-timeout=10s 0 2");
  });
  it("network shares get nofail + _netdev and no fsck pass", () => {
    expect(buildFstabEntry({ source: "nas:/export", mountPath: "/mnt/nfs", type: "nfs4", options: "defaults,_netdev" }).split("\n")[1])
      .toBe("nas:/export /mnt/nfs nfs4 defaults,_netdev,nofail,x-systemd.mount-timeout=30s 0 0");
  });
});

describe("fstab ownership (B12)", () => {
  it("adds Virtua's entry and removes only it", () => {
    const added = upsertVirtuaEntry(HOST_FSTAB, { source: "/dev/sdc1", uuid: "abcd-1234", mountPath: "/mnt/pool", type: "ext4", options: "defaults" });
    expect(added).toContain(HOST_FSTAB.trim());
    expect(added).toContain("UUID=abcd-1234 /mnt/pool ext4");
    const removed = removeVirtuaEntries(added, "/mnt/pool");
    expect(removed.removed).toBe(1);
    expect(removed.content).toBe(HOST_FSTAB);
  });
  it("never removes the admin's own line for a folder pool path", () => {
    const res = removeVirtuaEntries(HOST_FSTAB, "/srv/data");
    expect(res.removed).toBe(0);
    expect(res.foreign).toBe(1);
    expect(res.content).toBe(HOST_FSTAB);
  });
  it("refuses to take over a mountpoint owned by a foreign entry", () => {
    expect(() => upsertVirtuaEntry(HOST_FSTAB, { source: "/dev/sdd1", mountPath: "/srv/data", type: "ext4", options: "defaults" })).toThrow(/not created by Virtua/);
  });
  it("attributes legacy unmarked lines by source or Virtua credentials", () => {
    const legacy = `${HOST_FSTAB}/dev/sdb1 /mnt/old ext4 defaults 0 2\n//nas/share /mnt/smb cifs rw,credentials=/etc/auxinuxvirtual/credentials/smb.cifs 0 2\n`;
    expect(removeVirtuaEntries(legacy, "/mnt/old").removed).toBe(0);
    expect(removeVirtuaEntries(legacy, "/mnt/old", { mountSource: "/dev/sdb1" }).removed).toBe(1);
    expect(removeVirtuaEntries(legacy, "/mnt/smb").removed).toBe(1);
    // Replacing a legacy line for the same device is allowed.
    expect(upsertVirtuaEntry(legacy, { source: "/dev/sdb1", uuid: "9999-aaaa", mountPath: "/mnt/old", type: "ext4", options: "defaults" }))
      .not.toContain("/dev/sdb1 /mnt/old");
  });
});

describe("rclonePkillPattern (B12)", () => {
  const pattern = rclonePkillPattern("/etc/auxinuxvirtual/credentials/virtua-data.conf");
  const matches = (cmdline: string) => {
    try {
      execFileSync("grep", ["-Eq", pattern], { input: cmdline });
      return true;
    } catch {
      return false;
    }
  };
  it("matches only the daemon of that exact pool", () => {
    expect(matches("rclone --config /etc/auxinuxvirtual/credentials/virtua-data.conf mount virtua-data:b /mnt/s3 --daemon")).toBe(true);
    expect(matches("/usr/bin/rclone --config /etc/auxinuxvirtual/credentials/virtua-data.conf mount virtua-data:b /mnt/s3")).toBe(true);
    expect(matches("rclone --config /etc/auxinuxvirtual/credentials/virtua-data2.conf mount virtua-data2:b /mnt/s4")).toBe(false);
    expect(matches("rclone --config /etc/auxinuxvirtual/credentials/virtua-dataXconf mount x")).toBe(false);
  });
  it("escapes ERE metacharacters", () => {
    expect(escapeEre("a.b+c(d)")).toBe("a\\.b\\+c\\(d\\)");
  });
});
