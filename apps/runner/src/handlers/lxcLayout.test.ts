import { describe, expect, it } from "vitest";
import { isExternalRootfs, buildBackupTarArgs, retargetContainerConfig, XATTR_ARGS, checkSnapshotRestorable } from "./lxcLayout";

describe("isExternalRootfs", () => {
  it("treats the classic layout as internal", () => {
    expect(isExternalRootfs("/var/lib/lxc/web", "/var/lib/lxc/web/rootfs")).toBe(false);
  });

  it("detects a rootfs relocated onto a storage pool", () => {
    expect(isExternalRootfs("/var/lib/lxc/web", "/srv/pool/web/rootfs")).toBe(true);
  });

  it("is not fooled by a sibling directory sharing the prefix", () => {
    expect(isExternalRootfs("/var/lib/lxc/web", "/var/lib/lxc/web-old/rootfs")).toBe(true);
  });
});

describe("buildBackupTarArgs", () => {
  it("archives only the container directory in the classic layout", () => {
    const args = buildBackupTarArgs("/var/lib/lxc/web");
    expect(args).toEqual([
      "--warning=no-file-changed", "--warning=no-file-removed", "--numeric-owner", ...XATTR_ARGS, "-cf", "-",
      "-C", "/var/lib/lxc", "web",
    ]);
  });

  // The regression: a pool-backed container produced an archive holding only
  // the config, so restoring it gave an empty container.
  it("also archives a relocated rootfs as a sibling member", () => {
    const args = buildBackupTarArgs("/var/lib/lxc/web", "/srv/pool/web/rootfs");
    expect(args).toEqual([
      "--warning=no-file-changed", "--warning=no-file-removed", "--numeric-owner", ...XATTR_ARGS, "-cf", "-",
      "-C", "/var/lib/lxc", "web",
      "-C", "/srv/pool/web", "rootfs",
    ]);
  });

  // Stored as host user names, container uids would be remapped on restore
  // (container uid 105 archived as the host's "systemd-timesync", say).
  it("stores numeric owners so a restore never remaps container uids", () => {
    expect(buildBackupTarArgs("/var/lib/lxc/web")).toContain("--numeric-owner");
  });

  it("never emits absolute members, so the archive stays self-describing", () => {
    const args = buildBackupTarArgs("/var/lib/lxc/web", "/srv/pool/web/rootfs");
    const members = args.filter((a, i) => i > 3 && args[i - 2] === "-C" && a !== "-C");
    expect(members.every((m) => !m.startsWith("/"))).toBe(true);
  });
});

describe("checkSnapshotRestorable", () => {
  it("accepts a snapshot of a container whose rootfs was never relocated", () => {
    expect(checkSnapshotRestorable("before-install", undefined, false)).toEqual({ ok: true });
  });

  it("accepts a v2 snapshot that captured the relocated rootfs", () => {
    expect(checkSnapshotRestorable("before-install", "/srv/pool/web/rootfs", true)).toEqual({ ok: true });
  });

  // A v1 snapshot of a pool-backed container reported success while restoring
  // nothing — the user rolled back and kept every change.
  it("refuses a snapshot that captured no filesystem data", () => {
    const result = checkSnapshotRestorable("before-install", "/srv/pool/web/rootfs", false);
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("contains no filesystem data");
    expect(result.reason).toContain("/srv/pool/web/rootfs");
  });
});

describe("retargetContainerConfig", () => {
  const cfg = "lxc.include = /usr/share/lxc/config/common.conf\nlxc.uts.name = web\nlxc.rootfs.path = dir:/srv/pool/web/rootfs\nlxc.mount.fstab = /var/lib/lxc/web/fstab\nlxc.mount.entry = /var/lib/lxc/web2/x x none bind 0 0\n";
  it("repoints the container's own paths only", () => {
    const out = retargetContainerConfig(cfg, { from: "/var/lib/lxc/web", to: "/var/lib/lxc/a$&b", name: "shop", rootfsFrom: "/srv/pool/web/rootfs", rootfsTo: "/srv/pool/shop/rootfs" });
    expect(out).toContain("lxc.uts.name = shop\n");
    expect(out).toContain("dir:/srv/pool/shop/rootfs\n");
    expect(out).toContain("lxc.mount.fstab = /var/lib/lxc/a$&b/fstab");
    expect(out).toContain("/var/lib/lxc/web2/x");
  });
});
