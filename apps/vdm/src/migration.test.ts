import { beforeEach, describe, expect, it } from "vitest";
import {
  dataDisks, recoverInterruptedTransfer, transferContainer, transferGuest, transferRefusal,
  type GuestInfo, type GuestTransferDeps, type GuestTransferRequest, type TransferRecovery,
} from "./migration.js";
import { NodeRequestError, type VdmNodeRow } from "./nodeClient.js";

const A = { id: 1, name: "a", api_url: "http://a" } as VdmNodeRow;
const B = { id: 2, name: "b", api_url: "http://b" } as VdmNodeRow;

/** Two in-memory nodes good enough to check who holds what at the end. */
class Cluster {
  guests: Record<string, Map<string, GuestInfo>> = { a: new Map(), b: new Map() };
  files: Record<string, Set<string>> = { a: new Set(), b: new Set() };
  calls: string[] = [];
  bodies: Record<string, Record<string, unknown>> = {};
  recoveries: TransferRecovery[] = [];
  /** "METHOD node path-suffix" → error thrown by that call. */
  failures = new Map<string, Error>();
  checksums: Record<string, string> = { a: "same", b: "same" };
  startLeaves = "running";

  deps(): GuestTransferDeps {
    return {
      longTimeoutMs: 1000,
      sleep: async () => {},
      progress: () => {},
      log: () => {},
      recovery: (r) => { this.recoveries.push(r); },
      poolPath: async (_n, pool) => `/pool/${pool}`,
      mountShared: async (_n, storage) => storage,
      transferFile: async (_s, _p, _path, target, pool, filename) => {
        this.calls.push("TRANSFER");
        this.fail("TRANSFER");
        this.files[target.name].add(`/pool/${pool}/backups/${filename}`);
        return { filename, sizeBytes: 10 };
      },
      call: async <T>(node: VdmNodeRow, path: string, init?: { method?: string; body?: string }) => {
        const method = init?.method ?? "GET";
        const key = `${method} ${node.name} ${path.replace(/^\/api\/internal\//, "")}`;
        if (method !== "GET") this.calls.push(key);
        const body = init?.body ? JSON.parse(init.body) as Record<string, unknown> : {};
        this.bodies[key] = body;
        this.fail(key);
        return this.answer(node.name, method, path.replace(/^\/api\/internal\//, ""), body) as T;
      },
    };
  }

  private fail(key: string) {
    for (const [pattern, error] of this.failures) if (key.includes(pattern)) throw error;
  }

  private answer(node: string, method: string, path: string, body: Record<string, unknown>): unknown {
    const guests = this.guests[node];
    if (path === "network/bridges") return [{ name: "virbr0" }, { name: "br-lan" }];
    if (path === "storage/pools") return [{ name: "local", freeBytes: 1_000_000 }];
    if (path.startsWith("backups?")) return [...this.files[node]].map((f, i) => ({ id: `${node}:${i + 1}`, filename: f.split("/").pop() }));
    if (method === "DELETE" && path.startsWith("backups/")) { this.files[node].clear(); return { ok: true }; }
    if (path.endsWith("/content/checksum")) return { checksum: this.checksums[node] };
    if (path.endsWith("/content/delete")) { this.files[node].delete(String(body.itemPath)); return { ok: true }; }
    const [, name, action] = /^(?:vms|lxc)(?:\/([^/?]+))?(?:\/([\w-]+))?/.exec(path) ?? [];
    if (!name) return [...guests.values()];
    if (method === "DELETE") { guests.delete(name); return { ok: true }; }
    if (action === "restore-backup") {
      const origin = this.guests.a.get("web")!;
      guests.set(name, { ...origin, name, state: "stopped", disks: [{ device: "vda", deviceType: "disk", source: `/pool/local/${name}.qcow2` }] });
      return { ok: true };
    }
    const guest = guests.get(name);
    if (!guest) throw new NodeRequestError("not found", node, "http", 500);
    if (!action) return { ...guest };
    if (action === "backup") { this.files[node].add("/pool/local/backups/web.tar.zst"); return { filename: "web.tar.zst", sizeBytes: 10 }; }
    if (action === "start") guest.state = node === "b" ? this.startLeaves : "running";
    if (["shutdown", "stop", "forceStop"].includes(action)) guest.state = "stopped";
    return { ok: true };
  }
}

const vm = (over: Partial<GuestInfo> = {}): GuestInfo => ({
  name: "web", state: "running", autostart: true, videoModel: "qxl", networks: [{ source: "br-lan" }],
  disks: [{ device: "vda", deviceType: "disk", source: "/pool/local/web.qcow2", sizeBytes: 1000 }, { device: "sda", deviceType: "cdrom", source: "/isos/debian.iso", readonly: true }],
  ...over,
});
const request = (over: Partial<GuestTransferRequest> = {}): GuestTransferRequest => ({
  kind: "vm", name: "web", targetName: "web", source: A, target: B, targetPool: "local", deleteSource: true, shutdownSource: true, ...over,
});

let cluster: Cluster;
beforeEach(() => { cluster = new Cluster(); cluster.guests.a.set("web", vm()); });

describe("transferGuest — a move", () => {
  it("shuts down, copies, starts on the target, and only then deletes the source", async () => {
    const result = await transferGuest(request(), cluster.deps());
    expect(result).toMatchObject({ status: "completed", sourceRetained: false });
    const order = ["POST a vms/web/shutdown", "POST a vms/web/backup", "TRANSFER", "POST b vms/web/restore-backup", "POST b vms/web/start", "DELETE a vms/web?deleteDisks=true"];
    expect(cluster.calls.filter((c) => order.includes(c))).toEqual(order);
    expect(cluster.guests.a.has("web")).toBe(false);
    expect(cluster.guests.b.get("web")?.state).toBe("running");
    expect(cluster.files.b.size).toBe(0); // transit copy removed
    expect(cluster.files.a.size).toBe(1); // last copy of the source: kept, and said so
    expect(result.message).toContain("web.tar.zst");
    expect(cluster.recoveries.at(-1)).toMatchObject({ phase: "done", restartSource: false });
  });

  it("keeps the network, autostart and video settings of the guest", async () => {
    await transferGuest(request(), cluster.deps());
    expect(cluster.bodies["POST b vms/web/restore-backup"]).toMatchObject({ bridge: "br-lan", autostart: true, videoModel: "qxl" });
  });

  it("keeps the fixed address of a container", async () => {
    cluster.guests.a.set("web", { name: "web", state: "stopped", bridge: "br-lan", ipAddress: "10.0.0.5/24", gateway: "10.0.0.1", dns: ["1.1.1.1"] });
    await transferGuest(request({ kind: "lxc" }), cluster.deps());
    expect(cluster.bodies["POST b lxc/web/restore-backup"]).toMatchObject({ bridge: "br-lan", ipv4: "10.0.0.5/24", ipv4Gateway: "10.0.0.1", dnsServers: ["1.1.1.1"] });
  });

  it("does not start a guest that was stopped", async () => {
    cluster.guests.a.set("web", vm({ state: "stopped" }));
    await transferGuest(request({ shutdownSource: false }), cluster.deps());
    expect(cluster.calls.some((c) => c.endsWith("/start") || c.endsWith("/shutdown"))).toBe(false);
    expect(cluster.guests.a.has("web")).toBe(false);
  });

  it("refuses a running guest it may not shut down, before touching anything", async () => {
    await expect(transferGuest(request({ shutdownSource: false }), cluster.deps())).rejects.toThrow(/is running/);
    expect(cluster.calls).toEqual([]);
  });

  it("refuses a VM with several data disks: only the first one would survive", async () => {
    cluster.guests.a.set("web", vm({ disks: [...vm().disks!, { device: "vdb", deviceType: "disk", source: "/pool/local/data.qcow2" }] }));
    await expect(transferGuest(request(), cluster.deps())).rejects.toThrow(/2 data disks/);
    expect(cluster.calls).toEqual([]);
  });

  it("refuses an occupied target name before the backup", async () => {
    cluster.guests.b.set("web", vm());
    await expect(transferGuest(request(), cluster.deps())).rejects.toThrow(/already exists on b/);
    expect(cluster.calls).toEqual([]);
  });

  it("refuses when the target pool is too small", async () => {
    cluster.guests.a.set("web", vm({ disks: [{ deviceType: "disk", source: "/x.qcow2", sizeBytes: 5_000_000 }] }));
    await expect(transferGuest(request(), cluster.deps())).rejects.toThrow(/Not enough space/);
  });

  for (const [what, pattern] of [["transfer", "TRANSFER"], ["restore", "restore-backup"], ["backup", "web/backup"]] as const) {
    it(`a failed ${what} keeps the source and starts it again`, async () => {
      cluster.failures.set(pattern, new Error("boom"));
      await expect(transferGuest(request(), cluster.deps())).rejects.toThrow(/boom.*started again on a/s);
      expect(cluster.guests.a.get("web")?.state).toBe("running");
      expect(cluster.calls.some((c) => c.startsWith("DELETE a vms"))).toBe(false);
      expect(cluster.files.a.size + cluster.files.b.size).toBe(0); // nothing left behind
    });
  }

  it("a copy whose checksum differs is not restored", async () => {
    cluster.checksums.b = "other";
    await expect(transferGuest(request(), cluster.deps())).rejects.toThrow(/checksum/);
    expect(cluster.guests.b.size).toBe(0);
    expect(cluster.guests.a.get("web")?.state).toBe("running");
  });

  it("accepts nodes older than the checksum route", async () => {
    cluster.failures.set("content/checksum", new NodeRequestError("Not found", "b", "http", 404));
    await expect(transferGuest(request(), cluster.deps())).resolves.toMatchObject({ status: "completed" });
  });

  it("a guest that does not stay up on the target goes back to its source", async () => {
    cluster.startLeaves = "crashed";
    await expect(transferGuest(request(), cluster.deps())).rejects.toThrow(/does not stay up on b.*started again on a/s);
    expect(cluster.guests.a.get("web")?.state).toBe("running");
    expect(cluster.guests.b.get("web")?.state).toBe("stopped");
  });

  it("keeps a source that was started again meanwhile", async () => {
    const deps = cluster.deps();
    const call = deps.call;
    deps.call = async (node, path, init) => {
      const result = await call(node, path, init);
      if (node.name === "b" && path.endsWith("/start")) cluster.guests.a.get("web")!.state = "running";
      return result as never;
    };
    const result = await transferGuest(request(), deps);
    expect(result).toMatchObject({ status: "completed-with-warning", sourceRetained: true });
    expect(cluster.guests.a.has("web")).toBe(true);
  });

  it("keeps a source with a TPM: its content cannot be moved", async () => {
    cluster.guests.a.set("web", vm({ tpmEnabled: true }));
    const result = await transferGuest(request(), cluster.deps());
    expect(result).toMatchObject({ status: "completed-with-warning", sourceRetained: true });
    expect(result.warning).toMatch(/TPM/);
    expect(cluster.guests.a.get("web")?.state).toBe("stopped");
  });

  it("never deletes a disk both nodes see at the same place", async () => {
    // The copy ends up on the very file of the source (shared mount).
    const result = await transferGuest(request({ sharedMountPaths: ["/pool/local"] }), cluster.deps());
    expect(result).toMatchObject({ status: "completed-with-warning", sourceRetained: true });
    expect(result.warning).toMatch(/same file/);
  });
});

describe("transferGuest — a copy", () => {
  it("leaves the running source alone and cleans its temporary files", async () => {
    const result = await transferGuest(request({ targetName: "web-clone", deleteSource: false, shutdownSource: false }), cluster.deps());
    expect(result).toMatchObject({ status: "completed", sourceRetained: true });
    expect(cluster.guests.a.get("web")?.state).toBe("running");
    expect(cluster.guests.b.get("web-clone")?.state).toBe("stopped");
    expect(cluster.files.a.size + cluster.files.b.size).toBe(0);
    expect(cluster.bodies["POST b vms/web-clone/restore-backup"].autostart).toBeUndefined();
  });
});

describe("transferRefusal", () => {
  it("sees that the disk already sits where a shared-storage copy would go", () => {
    const shared = { name: "nas", mountPath: "/mnt/nas/" };
    const info = vm({ disks: [{ deviceType: "disk", source: "/mnt/nas/web.qcow2" }] });
    expect(transferRefusal({ ...request(), shared }, info)).toMatch(/already on shared storage nas/);
    expect(transferRefusal({ ...request({ targetName: "web2" }), shared }, info)).toBeNull();
  });
  it("tells names a node cannot restore before copying hundreds of GB", () => {
    expect(transferRefusal(request({ targetName: "100.web" }), vm())).toMatch(/must start with a letter/);
  });
  it("reads the disk list of older nodes (no deviceType)", () => {
    expect(dataDisks({ disks: [{ device: "vda", source: "/a.qcow2" }, { device: "sda", source: "/x/Debian.ISO" }, { device: "fda", source: "/x/drivers.img" }] })).toHaveLength(1);
  });
});

describe("recoverInterruptedTransfer", () => {
  const data: TransferRecovery = { phase: "copying", kind: "vm", name: "web", sourceNode: "a", targetNode: "b", restartSource: true };
  it("starts the source the VDM had shut down", async () => {
    cluster.guests.a.get("web")!.state = "stopped";
    await expect(recoverInterruptedTransfer(data, { source: A, target: B }, cluster.deps().call)).resolves.toMatch(/started again on a/);
    expect(cluster.guests.a.get("web")?.state).toBe("running");
  });
  it("does not when the copy is already live, or when the target cannot be asked", async () => {
    cluster.guests.a.get("web")!.state = "stopped";
    cluster.guests.b.set("web", vm());
    await expect(recoverInterruptedTransfer(data, { source: A, target: B }, cluster.deps().call)).resolves.toMatch(/already runs on b/);
    cluster.failures.set("GET b", new Error("unreachable"));
    await expect(recoverInterruptedTransfer(data, { source: A, target: B }, cluster.deps().call)).rejects.toThrow("unreachable");
    expect(cluster.guests.a.get("web")?.state).toBe("stopped");
  });
});

describe("transferContainer", () => {
  const states: Record<string, Record<string, string>> = { a: {}, b: {} };
  let calls: string[];
  let failOn: string | null;
  const deps = () => ({
    longTimeoutMs: 1000, sleep: async () => {}, progress: () => {}, log: () => {},
    mountShared: async (_n: VdmNodeRow, s: string) => s,
    transferFile: async () => ({ filename: "x.tar", sizeBytes: 1 }),
    call: async <T>(node: VdmNodeRow, path: string, init?: { method?: string }) => {
      const key = `${init?.method ?? "GET"} ${node.name} ${path.replace("/api/internal/", "")}`;
      calls.push(key);
      if (failOn && key.includes(failOn)) throw new Error("boom");
      const s = states[node.name];
      if (path.endsWith("/containers")) return Object.keys(s).map((name) => ({ name })) as T;
      if (path.endsWith("/details")) return { state: s[path.split("/").at(-2)!] } as T;
      if (path.endsWith("/stop")) s[path.split("/").at(-2)!] = "stopped";
      if (path.endsWith("/start")) s[path.split("/").at(-2)!] = "running";
      if (path.endsWith("/migration-export")) return { filename: "x.tar", imageRef: "i", manifest: {}, archivePath: "/pool/local/backups/x.tar" } as T;
      if (path.endsWith("/migration-import")) { s.new = "stopped"; return { id: "new" } as T; }
      if (path.endsWith("/storage/pools")) return [{ name: "local", path: "/pool/local" }] as T;
      if (init?.method === "DELETE") delete s[path.split("/").at(-1)!];
      return { ok: true } as T;
    },
  });
  const req = { id: "c1", targetName: "app", source: A, target: B, targetPool: "local", deleteSource: true, shutdownSource: true };
  beforeEach(() => { calls = []; failOn = null; states.a = { c1: "running" }; states.b = {}; });

  it("stops the source before the export and deletes it once the copy runs", async () => {
    await expect(transferContainer(req, deps())).resolves.toMatchObject({ status: "completed", targetId: "new" });
    expect(states).toEqual({ a: {}, b: { new: "running" } });
    expect(calls.indexOf("POST a docker/containers/c1/stop")).toBeLessThan(calls.indexOf("POST a docker/containers/c1/migration-export"));
    expect(calls.filter((c) => c.includes("content/delete"))).toHaveLength(2);
  });
  it("starts the source again when the import fails", async () => {
    failOn = "migration-import";
    await expect(transferContainer(req, deps())).rejects.toThrow(/boom.*started again on a/s);
    expect(states.a).toEqual({ c1: "running" });
  });
  it("refuses a running source it may not stop", async () => {
    await expect(transferContainer({ ...req, shutdownSource: false }, deps())).rejects.toThrow(/is running/);
    expect(states.a).toEqual({ c1: "running" });
  });
});
