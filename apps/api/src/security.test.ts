import { describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import {
  curlResolveArg,
  dockerIdSqlMatch,
  dockerIdSqlParams,
  dockerIdsMatch,
  dockerSpecViolation,
  embeddedIpv4,
  isBlockedIpAddress,
  isSafeSnapshotRef,
  lockTargetFromRoute,
  LogThrottle,
  nonAdminForwardPortViolation,
  resolveSafeDownloadTarget,
  storageQuotaRemainingBytes,
  type HostLookup,
  type PinnedProbe,
} from "./security.js";

describe("isBlockedIpAddress", () => {
  it.each([
    "127.0.0.1", "127.8.9.10", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1",
    "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255",
    "::1", "::", "fe80::1", "fd00::1", "fc00::5", "ff02::1",
    "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:10.0.0.1", "::ffff:169.254.169.254",
    "64:ff9b::a9fe:a9fe", "::127.0.0.1", "fe80::1%eth0",
  ])("blocks %s", (ip) => {
    expect(isBlockedIpAddress(ip)).toBe(true);
  });

  it.each(["1.1.1.1", "8.8.8.8", "172.32.0.1", "2606:4700:4700::1111", "::ffff:8.8.8.8", "2a00:1450:4007:80e::200e"])("allows %s", (ip) => {
    expect(isBlockedIpAddress(ip)).toBe(false);
  });

  it("refuses non-IP input", () => {
    expect(isBlockedIpAddress("localhost")).toBe(true);
  });

  it("extracts embedded IPv4", () => {
    expect(embeddedIpv4("::ffff:7f00:1")).toBe("127.0.0.1");
    expect(embeddedIpv4("2606:4700::1")).toBeNull();
  });
});

describe("resolveSafeDownloadTarget", () => {
  const dns: Record<string, string[]> = {
    "public.example": ["93.184.216.34"],
    "evil.example": ["127.0.0.1"],
    "mixed.example": ["93.184.216.34", "10.0.0.5"],
    "v6.example": ["2606:4700::1"],
  };
  const lookup: HostLookup = async (host) => {
    const list = dns[host];
    if (!list) throw new Error("ENOTFOUND");
    return list.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
  };
  const okProbe: PinnedProbe = async () => ({ status: 200, contentLength: 42 });

  it("accepts a public host and pins its address", async () => {
    const t = await resolveSafeDownloadTarget("https://public.example/file.iso", lookup, okProbe);
    expect(t).toMatchObject({ url: "https://public.example/file.iso", hostname: "public.example", port: 443, address: "93.184.216.34", contentLength: 42 });
    expect(curlResolveArg(t)).toBe("public.example:443:93.184.216.34");
  });

  it("brackets IPv6 in the curl pin", async () => {
    const t = await resolveSafeDownloadTarget("http://v6.example:8080/a.iso", lookup, okProbe);
    expect(curlResolveArg(t)).toBe("v6.example:8080:[2606:4700::1]");
  });

  it.each([
    "http://127.0.0.1/x.iso", "http://[::1]/x.iso", "http://[::ffff:127.0.0.1]/x.iso", "http://169.254.169.254/latest",
    "http://evil.example/x.iso", "http://mixed.example/x.iso", "http://localhost/x.iso", "http://foo.localhost/x.iso",
    "file:///etc/passwd", "ftp://public.example/x", "http://user:pw@public.example/x.iso", "http://2130706433/x.iso",
  ])("refuses %s", async (url) => {
    await expect(resolveSafeDownloadTarget(url, lookup, okProbe)).rejects.toThrow();
  });

  it("re-checks every redirect hop", async () => {
    const probe: PinnedProbe = async (url) => url.hostname === "public.example"
      ? { status: 302, location: "http://evil.example/secret" }
      : { status: 200 };
    await expect(resolveSafeDownloadTarget("http://public.example/a.iso", lookup, probe)).rejects.toThrow(/private or loopback/);
  });

  it("follows a redirect to another public host", async () => {
    const probe: PinnedProbe = async (url) => url.pathname === "/a.iso"
      ? { status: 301, location: "/b.iso" }
      : { status: 200 };
    const t = await resolveSafeDownloadTarget("http://public.example/a.iso", lookup, probe);
    expect(t.url).toBe("http://public.example/b.iso");
  });

  it("stops redirect loops", async () => {
    const probe: PinnedProbe = async () => ({ status: 302, location: "/again" });
    await expect(resolveSafeDownloadTarget("http://public.example/a", lookup, probe)).rejects.toThrow(/Too many redirects/);
  });
});

describe("docker id matching", () => {
  const full = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  it("matches exact and long-enough hex prefixes only", () => {
    expect(dockerIdsMatch(full, full)).toBe(true);
    expect(dockerIdsMatch(full.slice(0, 12), full)).toBe(true);
    expect(dockerIdsMatch(full, full.slice(0, 12))).toBe(true);
    expect(dockerIdsMatch(full.slice(0, 4), full)).toBe(false);
    expect(dockerIdsMatch("%", full)).toBe(false);
    expect(dockerIdsMatch("web", "web")).toBe(true);
  });

  it("SQL predicate never treats % or _ as wildcards", () => {
    const db = new Database(":memory:");
    db.exec("CREATE TABLE t (cid TEXT)");
    db.prepare("INSERT INTO t VALUES (?)").run(full);
    db.prepare("INSERT INTO t VALUES (?)").run("fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210");
    const q = db.prepare(`SELECT cid FROM t WHERE ${dockerIdSqlMatch("cid")}`);
    expect(q.all(dockerIdSqlParams("%"))).toHaveLength(0);
    expect(q.all(dockerIdSqlParams("0123%"))).toHaveLength(0);
    expect(q.all(dockerIdSqlParams("____________"))).toHaveLength(0);
    expect(q.all(dockerIdSqlParams("0123"))).toHaveLength(0);
    expect(q.all(dockerIdSqlParams(full.slice(0, 12)))).toEqual([{ cid: full }]);
    expect(q.all(dockerIdSqlParams(full.slice(0, 12).toUpperCase()))).toEqual([{ cid: full }]);
    expect(q.all(dockerIdSqlParams(full))).toEqual([{ cid: full }]);
    db.prepare("INSERT INTO t VALUES (?)").run(full.slice(0, 12));
    expect(q.all(dockerIdSqlParams(full))).toHaveLength(2);
  });
});

describe("dockerSpecViolation", () => {
  const roots = ["/srv/pool1/docker"];
  it("allows a plain container", () => {
    expect(dockerSpecViolation({ network: "bridge", volumes: [{ hostPath: "/srv/pool1/docker/web/data" }] }, roots)).toBeNull();
  });
  it("refuses privileged, host network and outside binds", () => {
    expect(dockerSpecViolation({ privileged: true }, roots)).toMatch(/privileged/);
    expect(dockerSpecViolation({ network: "host" }, roots)).toMatch(/host network/);
    expect(dockerSpecViolation({ network: "HOST" }, roots)).toMatch(/host network/);
    expect(dockerSpecViolation({ volumes: [{ hostPath: "/" }] }, roots)).toMatch(/outside/);
    expect(dockerSpecViolation({ volumes: [{ hostPath: "/etc" }] }, roots)).toMatch(/outside/);
    expect(dockerSpecViolation({ volumes: [{ hostPath: "/srv/pool1/docker/../../../etc" }] }, roots)).toMatch(/outside/);
    expect(dockerSpecViolation({ volumes: [{ hostPath: "/srv/pool1/dockerx" }] }, roots)).toMatch(/outside/);
    expect(dockerSpecViolation({ volumes: [{ hostPath: "/var/run/docker.sock" }] }, roots)).toMatch(/outside/);
  });
});

describe("LogThrottle", () => {
  it("caps entries per key and reports suppressed count at rollover", () => {
    let now = 0;
    const t = new LogThrottle({ max: 2, windowMs: 1000, now: () => now });
    expect(t.allow("a").allowed).toBe(true);
    expect(t.allow("a").allowed).toBe(true);
    expect(t.allow("a").allowed).toBe(false);
    expect(t.allow("a").allowed).toBe(false);
    expect(t.allow("b").allowed).toBe(true);
    now = 1000;
    expect(t.allow("a")).toEqual({ allowed: true, suppressed: 2 });
  });
  it("bounds memory", () => {
    const t = new LogThrottle({ max: 1, maxKeys: 3 });
    for (let i = 0; i < 100; i++) t.allow(`k${i}`);
    expect((t as unknown as { entries: Map<string, unknown> }).entries.size).toBeLessThanOrEqual(3);
  });
});

describe("lockTargetFromRoute", () => {
  it("uses decoded params from the routed template", () => {
    expect(lockTargetFromRoute("/api/vms/:name/config", { name: "vm1" })).toEqual({ type: "vm", id: "vm1", rest: ["config"] });
    expect(lockTargetFromRoute("/api/vms/:name/snapshot/:snap/rollback", { name: "a b", snap: "s1" })).toEqual({ type: "vm", id: "a b", rest: ["snapshot", "s1", "rollback"] });
    expect(lockTargetFromRoute("/api/internal/lxc/:name", { name: "ct" })).toEqual({ type: "lxc", id: "ct", rest: [] });
    expect(lockTargetFromRoute("/api/docker/containers/:id/recreate", { id: "abc" })).toEqual({ type: "docker", id: "abc", rest: ["recreate"] });
    expect(lockTargetFromRoute("/api/docker/images/:id", { id: "x" })).toBeNull();
    expect(lockTargetFromRoute("/api/lxc/templates/cache", {})).toBeNull();
    expect(lockTargetFromRoute(undefined, {})).toBeNull();
  });
});

describe("misc validators", () => {
  it("reserved forward ports", () => {
    expect(nonAdminForwardPortViolation(22, [22, 8441])).toMatch(/below 1024/);
    expect(nonAdminForwardPortViolation(8441, [22, 8441])).toMatch(/reserved/);
    expect(nonAdminForwardPortViolation(2222, [22, 8441])).toBeNull();
  });
  it("snapshot refs", () => {
    expect(isSafeSnapshotRef("snap-1")).toBe(true);
    expect(isSafeSnapshotRef("-rf")).toBe(false);
    expect(isSafeSnapshotRef("--help")).toBe(false);
    expect(isSafeSnapshotRef("a/b")).toBe(false);
    expect(isSafeSnapshotRef("")).toBe(false);
  });
  it("storage quota", () => {
    expect(storageQuotaRemainingBytes(-1, 1e12)).toBe(Infinity);
    expect(storageQuotaRemainingBytes(1, 0)).toBe(1024 ** 3);
    expect(storageQuotaRemainingBytes(1, 2 * 1024 ** 3)).toBe(0);
  });
});
