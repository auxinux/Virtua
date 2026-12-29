import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

// Many small processes: slow on a loaded machine.
vi.setConfig({ testTimeout: 30_000 });

/** End-to-end tests of the LXC handler against fake lxc-* tools (test/fakes/lxc.cjs), real tar/cp/mv. */
const root = fs.mkdtempSync(path.join(os.tmpdir(), "virtua-lxc-"));
const lxc = path.join(root, "lxc");
const state = path.join(root, "state");
const pool = path.join(root, "pool");
const data = path.join(root, "data");
const bin = path.join(root, "bin");
const snapshots = path.join(data, "snapshots", "lxc");
const uid = process.getuid!();
const savedPath = process.env.PATH;
let handleLxc: (action: string, params: unknown, emit?: (p: unknown) => void) => Promise<any>;
let ls: typeof import("./lxc.js");

const calls = () => (fs.existsSync(path.join(state, "calls.log")) ? fs.readFileSync(path.join(state, "calls.log"), "utf8").trim().split("\n") : []);
const called = (needle: string) => calls().filter((line) => line.startsWith(needle));
const cfgOf = (name: string) => fs.readFileSync(path.join(lxc, name, "config"), "utf8");
const setState = (name: string, value: string) => fs.writeFileSync(path.join(state, `${name}.state`), value);
const stateOf = (name: string) => fs.readFileSync(path.join(state, `${name}.state`), "utf8");

function container(name: string, opts: { onPool?: boolean; rootfs?: string; extra?: string; state?: string } = {}) {
  const rootfs = opts.rootfs ?? (opts.onPool ? path.join(pool, name, "rootfs") : path.join(lxc, name, "rootfs"));
  fs.mkdirSync(path.join(lxc, name), { recursive: true });
  if (!opts.rootfs) {
    fs.mkdirSync(path.join(rootfs, "etc"), { recursive: true });
    fs.writeFileSync(path.join(rootfs, "etc", "data"), `original ${name}`);
  }
  fs.writeFileSync(path.join(lxc, name, "config"), [
    "lxc.include = /usr/share/lxc/config/common.conf",
    `lxc.idmap = u 0 ${uid} 65536`, `lxc.idmap = g 0 ${uid} 65536`,
    `lxc.rootfs.path = dir:${rootfs}`, `lxc.uts.name = ${name}`,
    "lxc.net.0.type = veth", "lxc.net.0.link = lxcbr0", "lxc.net.0.flags = up", "lxc.net.0.hwaddr = 02:00:00:00:00:01",
    ...(opts.extra ? [opts.extra] : []), "",
  ].join("\n"));
  if (opts.state) setState(name, opts.state);
  return rootfs;
}

beforeAll(async () => {
  for (const dir of [lxc, state, pool, data, bin]) fs.mkdirSync(dir);
  const fake = path.resolve(__dirname, "../../test/fakes/lxc.cjs");
  for (const tool of ["ls", "info", "start", "stop", "freeze", "unfreeze", "destroy", "create", "attach", "snapshot", "copy"]) fs.symlinkSync(fake, path.join(bin, `lxc-${tool}`));
  for (const name of ["systemctl", "ip", "sync"]) fs.writeFileSync(path.join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  fs.writeFileSync(path.join(root, "subid"), `root:${uid}:65536\n`);
  Object.assign(process.env, {
    PATH: `${bin}:${savedPath}`, FAKE_LXC: state, LXC_DIR: lxc, AUXINUX_DATA_DIR: data,
    LXC_SUBUID_FILE: path.join(root, "subid"), LXC_SUBGID_FILE: path.join(root, "subid"),
    LXC_DOWNLOAD_CACHE_DIR: path.join(root, "cache", "download"), LXC_LOG_DIR: path.join(root, "log"),
    CGROUP_ROOT: path.join(root, "cgroup"),
  });
  ls = await import("./lxc.js");
  handleLxc = ls.handleLxc as typeof handleLxc;
});
afterAll(() => {
  process.env.PATH = savedPath;
  fs.rmSync(root, { recursive: true, force: true });
});
beforeEach(async () => {
  await handleLxc("lxc_cache_delete", {}); // drops the reads cached by the previous test
  for (const dir of [lxc, state, pool, data]) {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir);
  }
  for (const key of ["FAKE_LXC_PID", "FAKE_LXC_LS_FAIL", "FAKE_LXC_START_FAIL", "FAKE_LXC_STOP_FAIL"]) delete process.env[key];
});

describe("parameters", () => {
  it.each(["..", "", "a/b", "-x", undefined, ["web"]])("refuses the name %j for every action", async (name) => {
    for (const action of ["lxc_delete", "lxc_snapshot_rollback", "lxc_snapshot_create", "lxc_backup", "lxc_logs", "lxc_net_delete", "lxc_stats"]) {
      await expect(handleLxc(action, { name, snapName: "s" })).rejects.toThrow(/Invalid container name/);
    }
    expect(calls()).toEqual([]);
  });

  it("refuses numbers that are not numbers (config line injection through an array)", async () => {
    container("web");
    const before = cfgOf("web");
    await expect(handleLxc("lxc_update_config", { name: "web", memoryMb: ["512\nlxc.hook.pre-start = /tmp/x\n#"] })).rejects.toThrow(/Invalid memoryMb/);
    await expect(handleLxc("lxc_update_config", { name: "web", cpuCores: 0 })).rejects.toThrow(/Invalid cpuCores/);
    expect(cfgOf("web")).toBe(before);
  });
});

describe("polled reads", () => {
  it("lists every container with one process and keeps the unreadable ones visible", async () => {
    process.env.FAKE_LXC_PID = String(process.pid);
    for (const n of ["a", "b", "c"]) container(n, { state: "RUNNING" });
    container("broken", { extra: "lxc.bogus = 1" });
    fs.mkdirSync(path.join(lxc, ".rollback-a-1"));
    fs.writeFileSync(path.join(lxc, ".rollback-a-1", "config"), "");
    const [list] = await Promise.all([handleLxc("lxc_containers", {}), handleLxc("lxc_containers", {})]);
    expect(list.map((c: any) => [c.name, c.state])).toEqual([["a", "running"], ["b", "running"], ["broken", "unknown"], ["c", "running"]]);
    expect(list[0].ipAddress).toBe("172.17.0.1");
    expect(calls()).toHaveLength(1);
    await Promise.all(["a", "b", "c"].map((name) => handleLxc("lxc_stats", { name })));
    expect(calls()).toHaveLength(1);
  });

  it("does not lose the list when lxc-ls fails", async () => {
    process.env.FAKE_LXC_LS_FAIL = "1";
    container("a");
    expect(await handleLxc("lxc_containers", {})).toMatchObject([{ name: "a", state: "unknown" }]);
  });

  it("is not blocked by a FIFO nor fooled by a symlink in place of resolv.conf / etc", async () => {
    const rootfs = container("a");
    execFileSync("mkfifo", [path.join(rootfs, "etc", "resolv.conf")]);
    const evil = container("b");
    fs.rmSync(path.join(evil, "etc"), { recursive: true });
    fs.symlinkSync("/etc", path.join(evil, "etc"));
    const list = await handleLxc("lxc_containers", {});
    expect(list.map((c: any) => [c.name, c.dns, c.os])).toEqual([["a", [], undefined], ["b", [], undefined]]);
  });

  it("reads the OS name behind the usual /etc/os-release symlink, and creates nothing", async () => {
    const rootfs = container("a");
    fs.mkdirSync(path.join(rootfs, "usr", "lib"), { recursive: true });
    fs.writeFileSync(path.join(rootfs, "usr", "lib", "os-release"), 'PRETTY_NAME="Debian GNU/Linux 13 (trixie)"\n');
    fs.symlinkSync("../usr/lib/os-release", path.join(rootfs, "etc", "os-release"));
    container("unmounted", { rootfs: path.join(root, "nowhere", "rootfs") });
    const list = await handleLxc("lxc_containers", {});
    expect(list[0].os).toBe("Debian GNU/Linux 13 (trixie)");
    expect(fs.existsSync(path.join(root, "nowhere"))).toBe(false);
  });

  it("keeps the MAC chosen in the config of a running container", async () => {
    container("a", { state: "RUNNING" });
    await handleLxc("lxc_update_config", { name: "a", macAddress: "02:00:00:00:00:99" });
    expect((await handleLxc("lxc_containers", {}))[0].macAddress).toBe("02:00:00:00:00:99");
    expect((await handleLxc("lxc_info", { name: "a" })).macAddress).toBe("02:00:00:00:00:99");
    expect(cfgOf("a")).toContain("lxc.net.0.hwaddr = 02:00:00:00:00:99");
  });

  it("parses lxc-ls --fancy", () => {
    const out = "NAME STATE   PID  IPV4                  IPV6 \nweb1 RUNNING 4242 10.0.3.5, 172.17.0.1  fd00::5 \ndb   FROZEN  17   -                     fd00::6 \nold  STOPPED -    -                     -    \n";
    expect([...ls.parseLxcLs(out)]).toEqual([
      ["web1", { state: "running", pid: 4242, ip: "10.0.3.5" }],
      ["db", { state: "frozen", pid: 17, ip: "fd00::6" }],
      ["old", { state: "stopped", pid: undefined, ip: undefined }],
    ]);
  });
});

describe("start", () => {
  it("writes nothing for a container that does not exist", async () => {
    await expect(handleLxc("lxc_action", { name: "ghost", action: "start" })).rejects.toThrow();
    expect(fs.existsSync(path.join(lxc, "ghost"))).toBe(false);
  });

  it("leaves a manual network alone until an address is set", async () => {
    const rootfs = container("pve", { extra: "# auxinux.net manual" });
    fs.mkdirSync(path.join(rootfs, "etc", "network"));
    fs.writeFileSync(path.join(rootfs, "etc", "network", "interfaces"), "iface eth0 inet static\n  address 10.9.9.9/24\n");
    await handleLxc("lxc_action", { name: "pve", action: "start" });
    expect(fs.readFileSync(path.join(rootfs, "etc", "network", "interfaces"), "utf8")).toContain("10.9.9.9/24");
    await handleLxc("lxc_update_config", { name: "pve", ipv4: "10.1.1.1/24" });
    expect(cfgOf("pve")).not.toContain("auxinux.net");
    expect(fs.readFileSync(path.join(rootfs, "etc", "network", "interfaces"), "utf8")).toContain("10.1.1.1");
  });

  it("never writes through a directory the guest replaced by a link to the host", async () => {
    const rootfs = container("a");
    const host = path.join(root, "host-etc");
    fs.mkdirSync(path.join(host, "network"), { recursive: true });
    fs.rmSync(path.join(rootfs, "etc"), { recursive: true });
    fs.symlinkSync(host, path.join(rootfs, "etc"));
    await handleLxc("lxc_action", { name: "a", action: "start" });
    expect(fs.readdirSync(host)).toEqual(["network"]);
    expect(fs.readdirSync(path.join(host, "network"))).toEqual([]);
    fs.rmSync(host, { recursive: true });
  });
});

describe("network cards", () => {
  it("keeps the settings Virtua does not manage, and does not lose a concurrent change", async () => {
    container("a", { extra: "lxc.net.0.mtu = 9000" });
    await Promise.all([
      handleLxc("lxc_net_add", { name: "a", bridge: "br1" }),
      handleLxc("lxc_net_add", { name: "a", bridge: "br2" }),
      handleLxc("lxc_update_config", { name: "a", memoryMb: 2048 }),
    ]);
    const nics = await handleLxc("lxc_net_list", { name: "a" });
    expect(nics.map((n: any) => n.link).sort()).toEqual(["br1", "br2", "lxcbr0"]);
    expect(cfgOf("a")).toContain("lxc.net.0.mtu = 9000");
    expect(cfgOf("a")).toContain("lxc.cgroup2.memory.max = 2048M");
  });
});

describe("creation", () => {
  const params = { name: "new", dist: "debian", release: "trixie", cpuCores: 1, memoryMb: 512, diskGb: 8, password: "s3cret'$x", ipv4: "10.0.3.9/24", dnsServers: ["1.1.1.1"] };

  it("moves the rootfs to the pool and never shows the password on a command line", async () => {
    await handleLxc("lxc_create", { ...params, storagePool: pool });
    expect(fs.existsSync(path.join(pool, "new", "rootfs", "etc", "hostname"))).toBe(true);
    expect(cfgOf("new")).toContain(`lxc.rootfs.path = dir:${path.join(pool, "new", "rootfs")}`);
    expect(fs.readFileSync(path.join(state, "chpasswd"), "utf8")).toBe("root:s3cret'$x\n");
    expect(calls().join("\n")).not.toContain(Buffer.from("root:s3cret").toString("base64").slice(0, 12));
  });

  it("refuses a pool directory left by another container instead of nesting into its data", async () => {
    fs.mkdirSync(path.join(pool, "new", "rootfs", "etc"), { recursive: true });
    fs.writeFileSync(path.join(pool, "new", "rootfs", "etc", "secret"), "other tenant");
    await expect(handleLxc("lxc_create", { ...params, storagePool: pool })).rejects.toThrow(/already exists on the storage pool/);
    expect(fs.existsSync(path.join(lxc, "new"))).toBe(false);
    expect(fs.existsSync(path.join(pool, "new", "rootfs", "etc", "secret"))).toBe(true);
  });
});

describe("deletion", () => {
  it("removes the container, its pool rootfs and its snapshots", async () => {
    const rootfs = container("a", { onPool: true });
    await handleLxc("lxc_snapshot_create", { name: "a", snapName: "s1" });
    await handleLxc("lxc_delete", { name: "a" });
    expect([path.join(lxc, "a"), path.dirname(rootfs), path.join(snapshots, "a")].map((p) => fs.existsSync(p))).toEqual([false, false, false]);
  });

  it("keeps the rootfs of another container (old restore pointing at its origin)", async () => {
    const rootfs = container("prod", { onPool: true });
    container("copy", { rootfs });
    await handleLxc("lxc_delete", { name: "copy" });
    expect(fs.existsSync(path.join(lxc, "copy"))).toBe(false);
    expect(fs.readFileSync(path.join(rootfs, "etc", "data"), "utf8")).toBe("original prod");
  });

  it("refuses when another container lives on its rootfs", async () => {
    const rootfs = container("base");
    container("clone", { rootfs });
    await expect(handleLxc("lxc_delete", { name: "base" })).rejects.toThrow(/also used by container 'clone'/);
    expect(fs.existsSync(rootfs)).toBe(true);
  });

  it("deletes nothing under a container that does not stop", async () => {
    const rootfs = container("a", { state: "RUNNING" });
    process.env.FAKE_LXC_STOP_FAIL = "1";
    await expect(handleLxc("lxc_delete", { name: "a" })).rejects.toThrow(/could not be stopped/);
    expect(fs.existsSync(path.join(rootfs, "etc", "data"))).toBe(true);
  });
});

describe("rename", () => {
  it("moves a pool container in place, with its snapshots", async () => {
    container("old", { onPool: true });
    await handleLxc("lxc_snapshot_create", { name: "old", snapName: "s1", description: "before" });
    await handleLxc("lxc_rename", { name: "old", newName: "new" });
    expect(fs.existsSync(path.join(pool, "old"))).toBe(false);
    expect(fs.existsSync(path.join(lxc, "new", "rootfs"))).toBe(false); // not copied to the system disk
    expect(cfgOf("new")).toContain(`dir:${path.join(pool, "new", "rootfs")}`);
    expect(cfgOf("new")).toContain("lxc.uts.name = new");
    expect(await handleLxc("lxc_snapshot_list", { name: "new" })).toMatchObject([{ name: "s1", description: "before" }]);

    // The snapshot still works under the new name.
    fs.writeFileSync(path.join(pool, "new", "rootfs", "etc", "data"), "changed");
    await handleLxc("lxc_snapshot_rollback", { name: "new", snapName: "s1" });
    expect(fs.readFileSync(path.join(pool, "new", "rootfs", "etc", "data"), "utf8")).toBe("original old");
    expect(cfgOf("new")).toContain(`dir:${path.join(pool, "new", "rootfs")}`);
  });

  it("changes nothing when the target directory is taken on the pool", async () => {
    container("old", { onPool: true });
    fs.mkdirSync(path.join(pool, "new"));
    await expect(handleLxc("lxc_rename", { name: "old", newName: "new" })).rejects.toThrow(/already exists/);
    expect(cfgOf("old")).toContain("lxc.uts.name = old");
  });
});

describe("snapshots", () => {
  it("rolls back a frozen container only once it is stopped, and starts it again", async () => {
    const rootfs = container("a", { state: "FROZEN" });
    await handleLxc("lxc_snapshot_create", { name: "a", snapName: "s1" });
    fs.writeFileSync(path.join(rootfs, "etc", "data"), "changed");
    await handleLxc("lxc_snapshot_rollback", { name: "a", snapName: "s1" });
    expect(fs.readFileSync(path.join(rootfs, "etc", "data"), "utf8")).toBe("original a");
    expect(called("lxc-stop")).toHaveLength(1);
    expect(stateOf("a")).toBe("RUNNING");
    expect(fs.readdirSync(lxc)).toEqual(["a"]);
  });

  it("does not touch the container when the rollback cannot be prepared", async () => {
    container("a", { onPool: true, state: "RUNNING" });
    await handleLxc("lxc_snapshot_create", { name: "a", snapName: "s1" });
    fs.renameSync(path.join(pool, "a"), path.join(pool, "gone")); // storage unmounted
    await expect(handleLxc("lxc_snapshot_rollback", { name: "a", snapName: "s1" })).rejects.toThrow(/not available/);
    expect(called("lxc-stop")).toEqual([]);
    expect(fs.existsSync(path.join(pool, "a"))).toBe(false);
  });

  it("starts the container again only after the copy (freeze)", async () => {
    container("a", { state: "RUNNING" });
    const seen: string[] = [];
    fs.writeFileSync(path.join(bin, "cp"), `#!/bin/sh\necho "cp $(cat ${state}/a.state)" >> ${state}/calls.log\nexec /bin/cp "$@"\n`, { mode: 0o755 });
    try {
      await handleLxc("lxc_snapshot_create", { name: "a", snapName: "s1", freeze: true });
    } finally {
      fs.rmSync(path.join(bin, "cp"));
    }
    seen.push(...calls().filter((c) => c.startsWith("cp") || c.startsWith("lxc-start")));
    expect(seen).toEqual(["cp STOPPED", "lxc-start -n a -d"]);
  });

  it("reports a container that did not come back", async () => {
    container("a", { state: "RUNNING" });
    process.env.FAKE_LXC_START_FAIL = "1";
    const result = await handleLxc("lxc_snapshot_create", { name: "a", snapName: "s1", freeze: true });
    expect(result.warnings[0]).toMatch(/could not be started again/);
  });

  it("refuses a snapshot or a backup of an unmounted rootfs", async () => {
    const rootfs = container("a", { onPool: true });
    fs.rmSync(path.join(rootfs, "etc"), { recursive: true });
    await expect(handleLxc("lxc_snapshot_create", { name: "a", snapName: "s1" })).rejects.toThrow(/missing or empty/);
    await expect(handleLxc("lxc_backup", { name: "a", storagePool: pool })).rejects.toThrow(/missing or empty/);
  });

  it("deletes a snapshot whose metadata is damaged", async () => {
    container("a");
    await handleLxc("lxc_snapshot_create", { name: "a", snapName: "s1" });
    fs.writeFileSync(path.join(snapshots, "a", "s1", "metadata.json"), "{");
    await handleLxc("lxc_snapshot_delete", { name: "a", snapName: "s1" });
    expect(await handleLxc("lxc_snapshot_list", { name: "a" })).toEqual([]);
  });
});

describe("backup and restore", () => {
  it("round-trips a pool container next to its origin", async () => {
    container("a", { onPool: true, extra: "lxc.net.1.type = veth\nlxc.net.1.link = br1\nlxc.net.1.flags = up\nlxc.net.1.hwaddr = 02:00:00:00:00:11" });
    const backup = await handleLxc("lxc_backup", { name: "a", storagePool: pool, filename: "a.tar.gz" });
    await expect(handleLxc("lxc_backup", { name: "a", storagePool: pool, filename: "a.tar.gz" })).rejects.toThrow(/already exists/);
    expect(fs.existsSync(backup.destPath)).toBe(true);
    await handleLxc("lxc_restore_backup", { name: "b", sourcePath: backup.destPath });
    expect(fs.readFileSync(path.join(lxc, "b", "rootfs", "etc", "data"), "utf8")).toBe("original a");
    const cfg = cfgOf("b");
    expect(cfg).toContain(`dir:${path.join(lxc, "b", "rootfs")}`);
    expect(cfg).toMatch(/^lxc\.net\.0\.hwaddr = 02|^lxc\.net\.0\.hwaddr = [0-9a-f:]{17}$/m);
    expect(cfg).not.toContain("02:00:00:00:00:01"); // the origin keeps running with these
    expect(cfg).not.toContain("02:00:00:00:00:11");
    expect(fs.readdirSync(lxc).sort()).toEqual(["a", "b"]);
  });

  it("refuses a file name that leaves the backup directory", async () => {
    container("a");
    await expect(handleLxc("lxc_backup", { name: "a", storagePool: pool, filename: "../../x.tar.gz" })).rejects.toThrow(/Invalid file name/);
  });

  it("allows a start and a config change during a backup, not a deletion", async () => {
    container("a");
    fs.writeFileSync(path.join(bin, "tar"), "#!/bin/sh\nsleep 1\nexec /usr/bin/tar \"$@\"\n", { mode: 0o755 });
    try {
      let done = false;
      const backup = handleLxc("lxc_backup", { name: "a", storagePool: pool, filename: "a.tar.gz" }).then(() => { done = true; });
      await new Promise((r) => setTimeout(r, 200));
      await handleLxc("lxc_action", { name: "a", action: "start" });
      await handleLxc("lxc_update_config", { name: "a", autostart: true });
      expect(done).toBe(false);
      await handleLxc("lxc_delete", { name: "a" });
      expect(done).toBe(true);
      await backup;
    } finally {
      fs.rmSync(path.join(bin, "tar"));
    }
  });
});
