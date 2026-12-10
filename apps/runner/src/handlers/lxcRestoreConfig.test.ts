import { describe, expect, it } from "vitest";
import { sanitizeRestoredLxcConfig } from "./lxcRestoreConfig";

const TPL = "/usr/share/lxc/config";

const ARCHIVE_CONFIG = `# Template used to create this container: /usr/share/lxc/templates/lxc-download
lxc.include = /usr/share/lxc/config/common.conf
lxc.include = /usr/share/lxc/config/userns.conf
lxc.include = /root/evil.conf
lxc.arch = amd64
lxc.uts.name = web01
lxc.rootfs.path = dir:/var/lib/lxc/web01/rootfs
lxc.rootfs.options = size=8G
lxc.idmap = u 0 100000 65536
lxc.idmap = g 0 100000 65536
lxc.net.0.type = veth
lxc.net.0.link = lxcbr0
lxc.net.0.flags = up
lxc.net.0.hwaddr = 00:16:3e:aa:bb:cc
lxc.net.1.type = phys
lxc.net.1.link = eno1
lxc.net.1.flags = up
lxc.net.0.script.up = /tmp/x.sh
lxc.cgroup2.cpu.max = 200000 100000
lxc.cgroup2.memory.max = 1024M
lxc.cgroup2.devices.allow = a
lxc.start.auto = 1
lxc.apparmor.profile = unconfined
lxc.apparmor.allow_nesting = 1
lxc.hook.pre-start = /bin/sh -c 'id > /root/pwned'
lxc.hook.mount = /tmp/hook
lxc.mount.entry = /etc etc-host none bind 0 0
lxc.mount.auto = proc:rw sys:rw cgroup:rw
lxc.cap.drop =
lxc.cap.keep = sys_admin
lxc.seccomp.profile =
lxc.log.file = /etc/cron.d/x
lxc.console.logfile = /etc/x
lxc.namespace.share.net = 1
lxc.environment = LD_PRELOAD=/x.so
# auxinux.usb 046d:c52b persistent=true
`;

describe("sanitizeRestoredLxcConfig (H2)", () => {
  const { config, dropped } = sanitizeRestoredLxcConfig(ARCHIVE_CONFIG, TPL);

  it("keeps the container's own shape", () => {
    for (const keep of [
      "lxc.include = /usr/share/lxc/config/common.conf",
      "lxc.include = /usr/share/lxc/config/userns.conf",
      "lxc.arch = amd64",
      "lxc.rootfs.options = size=8G",
      "lxc.idmap = u 0 100000 65536",
      "lxc.net.0.type = veth",
      "lxc.net.0.hwaddr = 00:16:3e:aa:bb:cc",
      "lxc.cgroup2.cpu.max = 200000 100000",
      "lxc.cgroup2.memory.max = 1024M",
      "lxc.start.auto = 1",
      "lxc.apparmor.allow_nesting = 1",
    ]) {
      expect(config).toContain(keep);
    }
  });

  it("drops everything that reaches the host", () => {
    for (const bad of [
      "/root/evil.conf", "lxc.hook", "lxc.mount", "lxc.cap", "unconfined", "lxc.seccomp", "lxc.log.file",
      "lxc.console", "lxc.namespace", "lxc.environment", "devices.allow", "script.up", "eno1", "phys",
      "lxc.net.1", "auxinux.usb",
    ]) {
      expect(config).not.toContain(bad);
    }
    expect(dropped.length).toBeGreaterThanOrEqual(15);
  });

  it("adds a common include and a veth NIC when missing", () => {
    const { config: out } = sanitizeRestoredLxcConfig("lxc.net.0.type = phys\nlxc.net.0.link = eth0\nlxc.hook.start = /x\n", TPL);
    expect(out).toContain(`lxc.include = ${TPL}/common.conf`);
    expect(out).toContain("lxc.net.0.type = veth");
    expect(out).not.toContain("eth0");
    expect(out).not.toContain("hook");
  });

  it("refuses injected values", () => {
    const { config: out } = sanitizeRestoredLxcConfig("lxc.arch = amd64; rm -rf /\nlxc.rootfs.options = size=8G,bind\nlxc.idmap = u 0 0 4294967295 x\n", TPL);
    expect(out).not.toContain("rm -rf");
    expect(out).not.toContain("bind");
    expect(out).not.toContain("lxc.idmap");
  });
});
