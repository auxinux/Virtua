import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as argon2 from "argon2";
import Database from "better-sqlite3";
import * as fs from "fs";
import * as net from "net";
import * as os from "os";
import * as path from "path";

/**
 * The real API (server.ts) against a fake runner: authorization and quota of a
 * route can only be proven through the route itself.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), "virtua-api-"));
const pool = path.join(root, "pools", "local");
const PORT = 20_000 + Math.floor(Math.random() * 20_000);
const PASSWORD = "correct horse battery";

interface FakeVm { name: string; state: string; disks: Array<{ device: string; source: string; readonly: boolean; deviceType: string }> }
const vms = new Map<string, FakeVm>();
const calls: Array<{ action: string; params: Record<string, unknown> }> = [];
/** Per-test override of one runner action. */
const handlers = new Map<string, (params: Record<string, unknown>) => unknown>();

const defaults: Record<string, (params: Record<string, unknown>) => unknown> = {
  qemu_vms: () => [...vms.values()].map(({ name, state }) => ({ name, state })),
  qemu_info: ({ name }) => {
    const vm = vms.get(String(name));
    if (!vm) throw new Error(`no domain ${name}`);
    return vm;
  },
  qemu_delete: ({ name, deleteDisks }) => {
    for (const disk of vms.get(String(name))?.disks ?? []) if (deleteDisks) fs.rmSync(disk.source, { force: true });
    vms.delete(String(name));
    return { ok: true };
  },
  qemu_detach_disk: ({ name, device }) => {
    const vm = vms.get(String(name))!;
    vm.disks = vm.disks.filter((disk) => disk.device !== device);
    return { ok: true };
  },
  lxc_containers: () => [],
  docker_containers: () => [],
};

const runner = net.createServer((socket) => {
  socket.setEncoding("utf8");
  let buffer = "";
  socket.on("error", () => {});
  socket.on("data", (chunk) => {
    buffer += chunk;
    const end = buffer.indexOf("\n");
    if (end < 0) return;
    const { id, action, params = {} } = JSON.parse(buffer.slice(0, end)) as { id: string; action: string; params?: Record<string, unknown> };
    calls.push({ action, params });
    void (async () => {
      try {
        const result = await (handlers.get(action) ?? defaults[action] ?? (() => ({ ok: true })))(params);
        socket.end(`${JSON.stringify({ id, ok: true, result })}\n`);
      } catch (error) {
        socket.end(`${JSON.stringify({ id, ok: false, error: (error as Error).message })}\n`);
      }
    })();
  });
});

let db: Database.Database;
interface Client { id: number; request: (method: string, url: string, body?: unknown) => Promise<{ status: number; body: any }>; upload: (filename: string, type: string, content: string, storagePool?: string, route?: string) => Promise<{ status: number; body: any }> }
let admin: Client;
let alice: Client;
let bob: Client;

async function login(username: string): Promise<Client> {
  const jar = new Map<string, string>();
  const send = async (method: string, url: string, headers: Record<string, string>, body?: BodyInit) => {
    const res = await fetch(`http://127.0.0.1:${PORT}${url}`, { method, headers: { cookie: [...jar].map(([key, value]) => `${key}=${value}`).join("; "), ...headers }, body, redirect: "manual" });
    for (const entry of res.headers.getSetCookie()) {
      const [pair] = entry.split(";");
      jar.set(pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1));
    }
    const text = await res.text();
    let json: any = text;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, body: json };
  };
  const csrf = async () => (await send("GET", "/api/auth/csrf", {})).body as { token?: string; csrfToken?: string };
  let token = "";
  const refreshToken = async () => { const got = await csrf(); token = got.csrfToken ?? got.token ?? ""; };
  const json = async (method: string, url: string, body?: unknown) => send(method, url, {
    "x-csrf-token": token,
    ...(body !== undefined ? { "content-type": "application/json" } : {}),
  }, body !== undefined ? JSON.stringify(body) : undefined);
  await refreshToken();
  const signedIn = await json("POST", "/api/auth/login", { username, password: PASSWORD });
  expect(signedIn.status, JSON.stringify(signedIn.body)).toBe(200);
  await refreshToken();
  return {
    id: (db.prepare("SELECT id FROM users WHERE username = ?").get(username) as { id: number }).id,
    request: json,
    upload: (filename, type, content, storagePool, route = "/api/storage/isos/upload") => {
      const form = new FormData();
      form.set("type", type);
      if (storagePool) form.set("storagePool", storagePool);
      form.set("file", new Blob([content]), filename);
      return send("POST", route, { "x-csrf-token": token }, form);
    },
  };
}

function addVm(name: string, userId: number | null, diskFiles: string[] = [`${name}.qcow2`], extra: { node?: string; diskGb?: number } = {}) {
  db.prepare("INSERT OR REPLACE INTO qemu_vms (vm_name, user_id, node_name, disk_gb) VALUES (?, ?, ?, ?)").run(name, userId, extra.node ?? "test-node", extra.diskGb ?? null);
  if (extra.node) return;
  const disks = diskFiles.map((file, i) => {
    const source = path.join(pool, file);
    fs.writeFileSync(source, `disk of ${name}`);
    return { device: `vd${String.fromCharCode(97 + i)}`, source, readonly: false, deviceType: "disk" };
  });
  vms.set(name, { name, state: "running", disks });
}

function limits(userId: number, patch: Record<string, number>) {
  db.prepare("INSERT OR IGNORE INTO user_limits (user_id) VALUES (?)").run(userId);
  for (const [key, value] of Object.entries(patch)) db.prepare(`UPDATE user_limits SET ${key} = ? WHERE user_id = ?`).run(value, userId);
}

beforeAll(async () => {
  const sock = path.join(root, "runner.sock");
  await new Promise<void>((resolve) => runner.listen(sock, resolve));
  Object.assign(process.env, {
    AUXINUX_MAX_UPLOAD_GB: String(1 / 1024), // 1 MiB
    AUXINUX_DATA_DIR: root,
    AUXINUX_DB: path.join(root, "db", "auxinux.sqlite"),
    AUXINUX_RUNNER_SOCK: sock,
    AUXINUX_PORT: String(PORT),
    AUXINUX_HTTPS_443: "0",
    AUXINUX_NODE_NAME: "test-node",
    AUXINUX_SESSION_SECRET: "test-session-secret-0123456789abcdef-0123",
    AUXINUX_DESKTOP_TOKEN_SECRET: "test-desktop-secret-0123456789abcdef-0123",
    AUXINUX_INITIAL_ADMIN_PASSWORD: PASSWORD,
    QEMU_ISOS_DIR: path.join(root, "isos"),
    HOME: root,
  });
  await import("./server.js");
  db = new Database(process.env.AUXINUX_DB!);
  const hash = await argon2.hash(PASSWORD);
  for (const name of ["alice", "bob"]) {
    db.prepare("INSERT INTO users (username, password_hash, role, must_change_password) VALUES (?, ?, 'USER', 0)").run(name, hash);
  }
  for (let i = 0; i < 100 && !db.prepare("SELECT 1 FROM users WHERE username = 'admin'").get(); i += 1) await new Promise((r) => setTimeout(r, 50));
  admin = await login("admin");
  alice = await login("alice");
  bob = await login("bob");
}, 60_000);

afterAll(() => {
  runner.close();
  db?.close();
  fs.rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  vms.clear();
  handlers.clear();
  calls.length = 0;
  for (const table of ["qemu_vms", "lxc_containers", "docker_containers", "iso_files", "user_limits", "user_resource_acl", "templates", "backups"]) db.prepare(`DELETE FROM ${table}`).run();
  fs.rmSync(path.join(root, "isos"), { recursive: true, force: true });
  for (const file of fs.readdirSync(pool)) fs.rmSync(path.join(pool, file), { recursive: true, force: true });
});

const sent = (action: string) => calls.filter((call) => call.action === action);
const libraryRow = (filename: string) => db.prepare("SELECT * FROM iso_files WHERE filename = ?").get(filename) as Record<string, unknown> | undefined;

describe("existing VM disks", () => {
  const newVm = { name: "stolen", vcpus: 1, memoryMb: 512, os: "linux" };

  it("refuses the disk of a deleted machine to a user, not to an administrator", async () => {
    limits(alice.id, { allow_vm_create: 1, allow_vm_modify: 1 });
    addVm("mine", alice.id);
    const orphan = path.join(pool, "bob-old.qcow2");
    fs.writeFileSync(orphan, "secret");

    expect((await alice.request("POST", "/api/vms", { ...newVm, existingPath: orphan })).status).toBe(403);
    expect((await alice.request("POST", "/api/vms/mine/disk/attach", { existingPath: orphan, storagePool: "local" })).status).toBe(403);
    expect((await alice.request("GET", "/api/storage/vm-disks/available")).body).toEqual([]);
    expect(sent("qemu_create").length + sent("qemu_attach_disk").length).toBe(0);

    expect((await admin.request("GET", "/api/storage/vm-disks/available")).body).toHaveLength(1);
    expect((await admin.request("POST", "/api/vms", { ...newVm, existingPath: orphan })).status).toBe(200);
  });

  it("lets a user attach again the disk they detached or kept", async () => {
    limits(alice.id, { allow_vm_create: 1, allow_vm_modify: 1, allow_vm_delete: 1 });
    addVm("web", alice.id, ["web.qcow2", "web-data.qcow2"]);
    expect((await alice.request("POST", "/api/vms/web/disk/detach", { device: "vdb" })).status).toBe(200);
    expect(libraryRow("web-data.qcow2")).toMatchObject({ owner_id: alice.id, type: "vm_disk", storage_pool: "local" });
    expect((await alice.request("POST", "/api/vms/web/disk/attach", { existingPath: path.join(pool, "web-data.qcow2"), storagePool: "local" })).status).toBe(200);

    expect((await alice.request("DELETE", "/api/vms/web?deleteDisks=false")).status).toBe(200);
    expect(libraryRow("web.qcow2")).toMatchObject({ owner_id: alice.id });
    addVm("bobs", bob.id);
    limits(bob.id, { allow_vm_create: 1, allow_vm_modify: 1 });
    expect((await bob.request("POST", "/api/vms/bobs/disk/attach", { existingPath: path.join(pool, "web.qcow2"), storagePool: "local" })).status).toBe(403);
  });

  it("does not treat a silent runner as 'no disk attached'", async () => {
    addVm("web", bob.id);
    handlers.set("qemu_info", () => { throw new Error("libvirt is restarting"); });
    const res = await admin.request("POST", "/api/vms", { ...newVm, existingPath: path.join(pool, "web.qcow2") });
    expect(res.status).toBe(500);
    expect(sent("qemu_create")).toHaveLength(0);
  });
});

describe("library uploads", () => {
  it("never writes over a VM disk or another user's file", async () => {
    limits(alice.id, { allow_iso_upload: 1 });
    addVm("web", bob.id);
    const disk = path.join(pool, "web.qcow2");
    expect((await alice.upload("web.qcow2", "vm_disk", "zeros", "local")).status).toBe(409);
    // Even an administrator, while a machine uses it.
    expect((await admin.upload("web.qcow2", "vm_disk", "zeros", "local")).status).toBe(409);
    expect(fs.readFileSync(disk, "utf8")).toBe("disk of web");

    limits(bob.id, { allow_iso_upload: 1 });
    expect((await bob.upload("tools.iso", "iso", "bob's", "local")).status).toBe(200);
    expect((await alice.upload("tools.iso", "iso", "alice's", "local")).status).toBe(409);
    expect((await alice.upload("tools.iso", "iso", "alice's")).status).toBe(409);
    expect(fs.readFileSync(path.join(pool, "tools.iso"), "utf8")).toBe("bob's");
    expect(libraryRow("tools.iso")).toMatchObject({ owner_id: bob.id });
    expect((await bob.upload("tools.iso", "iso", "second", "local")).status).toBe(200);
    expect(fs.readdirSync(pool).filter((name) => name.includes(".part"))).toEqual([]);
  });

  it("refuses a file cut at the size limit instead of storing it", async () => {
    const tooLarge = "x".repeat(1024 * 1024 + 1);
    expect((await admin.upload("large.iso", "iso", tooLarge, "local")).status).toBe(413);
    expect(libraryRow("large.iso")).toBeUndefined();
    expect((await admin.upload("large.tar.gz", "", tooLarge, "local", "/api/backups/upload")).status).toBe(413);
    expect(fs.readdirSync(pool, { recursive: true }).filter((name) => String(name).includes("large"))).toEqual([]);
    expect((await admin.upload("large.iso", "iso", tooLarge.slice(1), "local")).status).toBe(200);
  });

  it("allow_iso_delete does not reach other users' files", async () => {
    limits(alice.id, { allow_iso_delete: 1 });
    limits(bob.id, { allow_iso_upload: 1, allow_iso_delete: 1 });
    await bob.upload("bob.iso", "iso", "x");
    expect((await alice.request("DELETE", "/api/storage/isos/bob.iso?type=iso")).status).toBe(403);
    expect((await bob.request("DELETE", "/api/storage/isos/bob.iso?type=iso")).status).toBe(200);
  });
});

describe("creating a machine", () => {
  const resource = { type: "vm", name: "fresh", cpu: 1, memory: 512, disk: 10, isoId: "debian.iso" };

  it("POST /api/resources applies the library and storage rules of POST /api/vms", async () => {
    limits(alice.id, { allow_vm_create: 1, max_storage_gb: 20 });
    limits(bob.id, { allow_iso_upload: 1 });
    await bob.upload("bob.iso", "iso", "x");
    await admin.upload("debian.iso", "iso", "x");
    expect((await alice.request("POST", "/api/resources", { ...resource, isoId: "bob.iso" })).status).toBe(403);
    expect((await alice.request("POST", "/api/resources", { ...resource, disk: 21 })).status).toBe(403);
    const ok = await alice.request("POST", "/api/resources", resource);
    expect(ok.status, JSON.stringify(ok.body)).toBe(202);
    await vi.waitFor(() => expect(db.prepare("SELECT user_id, disk_gb FROM qemu_vms WHERE vm_name = 'fresh'").get()).toEqual({ user_id: alice.id, disk_gb: 10 }));
  });

  it("does not take over the name of a machine on another node", async () => {
    db.prepare("INSERT INTO datacenter_nodes (name, api_url, auth_token, enabled) VALUES ('node-b', 'http://127.0.0.1:9', 'token', 1)").run();
    try {
      limits(alice.id, { allow_vm_create: 1, allow_lxc_create: 1 });
      addVm("prod", bob.id, [], { node: "node-b" });
      expect((await alice.request("POST", "/api/vms", { name: "prod", vcpus: 1, memoryMb: 512, os: "linux" })).status).toBe(409);
      expect((await alice.request("POST", "/api/resources", { ...resource, name: "prod" })).status).toBe(409);
      expect(db.prepare("SELECT user_id, node_name FROM qemu_vms WHERE vm_name = 'prod'").get()).toEqual({ user_id: bob.id, node_name: "node-b" });
    } finally {
      db.prepare("DELETE FROM datacenter_nodes WHERE name = 'node-b'").run();
    }
  });
});

describe("what a freed or locked name gives access to", () => {
  it("not the backups of the former machine", async () => {
    limits(alice.id, { allow_vm_create: 1 });
    addVm("web", bob.id);
    const id = db.prepare("INSERT INTO backups (resource_type, resource_name, filename, storage_pool) VALUES ('vm', 'web', 'web.tar.gz', 'local')").run().lastInsertRowid;
    const list = async (client: Client) => (await client.request("GET", "/api/backups?resourceType=vm&resourceName=web")).body as unknown[];
    expect(await list(bob)).toHaveLength(1);
    db.prepare("DELETE FROM qemu_vms WHERE vm_name = 'web'").run();
    addVm("web", alice.id);
    expect(await list(alice)).toEqual([]);
    expect((await alice.request("DELETE", `/api/backups/test-node:${id}`)).status).toBe(403);
    expect(await list(admin)).toHaveLength(1);
  });

  it("a locked disposable machine is not discarded", async () => {
    addVm("sandbox", alice.id);
    limits(alice.id, { allow_vm_delete: 1, allow_vm_modify: 1 });
    expect((await alice.request("POST", "/api/locks/vm/sandbox", {})).status).toBe(200);
    expect((await alice.request("POST", "/api/vms/sandbox/disposable/discard", {})).status).toBe(423);
    expect((await alice.request("GET", "/api/locks")).body).toHaveLength(1);
    expect((await bob.request("GET", "/api/locks")).body).toEqual([]);
    db.prepare("DELETE FROM resource_locks").run();
  });

  it("renames a machine over leftover rows without half-applying it", async () => {
    addVm("old", alice.id);
    limits(alice.id, { allow_vm_modify: 1 });
    db.prepare("INSERT INTO qemu_vms (vm_name, user_id) VALUES ('new', ?)").run(bob.id);
    db.prepare("INSERT INTO user_resource_acl (user_id, resource_type, resource_name, can_view) VALUES (?, 'vm', 'new', 1), (?, 'vm', 'old', 1)").run(bob.id, bob.id);
    const renamed = await alice.request("POST", "/api/vms/old/rename", { newName: "new" });
    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
    expect(db.prepare("SELECT vm_name, user_id FROM qemu_vms").all()).toEqual([{ vm_name: "new", user_id: alice.id }]);
    expect(db.prepare("SELECT resource_name FROM user_resource_acl").all()).toEqual([{ resource_name: "new" }]);
  });
});

describe("media and storage of a node", () => {
  it("shows a user neither private files nor how shares are mounted", async () => {
    limits(alice.id, { allow_vm_create: 1 });
    limits(bob.id, { allow_iso_upload: 1 });
    await bob.upload("bob.iso", "iso", "x");
    const names = async (client: Client) => ((await client.request("GET", "/api/nodes/test-node/storage/isos")).body as Array<{ filename: string }>).map((entry) => entry.filename);
    expect(await names(alice)).toEqual([]);
    expect(await names(bob)).toEqual(["bob.iso"]);
    const pools = (await alice.request("GET", "/api/nodes/test-node/storage/pools")).body as Array<Record<string, unknown>>;
    expect(pools[0]).toMatchObject({ name: "local" });
    expect(pools[0]).not.toHaveProperty("mount_source");
    expect((await alice.request("GET", "/api/nodes/test-node/system/services")).status).toBe(403);
  });
});

describe("backup upload", () => {
  it("keeps an existing backup of the same name", async () => {
    fs.mkdirSync(path.join(pool, "backups"));
    fs.writeFileSync(path.join(pool, "backups", "web.tar.gz"), "first");
    const res = await admin.upload("web.tar.gz", "", "second", "local", "/api/backups/upload");
    expect(res.status).toBe(409);
    expect(fs.readFileSync(path.join(pool, "backups", "web.tar.gz"), "utf8")).toBe("first");
    expect((await admin.upload("db.tar.gz", "", "backup", "local", "/api/backups/upload")).status).toBe(200);
    expect(fs.readdirSync(path.join(pool, "backups")).sort()).toEqual(["db.tar.gz", "web.tar.gz"]);
  });
});

describe("Docker volumes of a user", () => {
  const run = (client: Client, name: string, hostPath: string, storagePool = "local") =>
    client.request("POST", "/api/docker/containers", { name, image: "nginx", storagePool, volumes: [{ hostPath, containerPath: "/data", mode: "rw" }] });

  it("stay in directories nobody else owns", async () => {
    let next = 0;
    handlers.set("docker_run", () => ({ ok: true, id: `${"0123456789ab".repeat(5)}${String(next += 1).padStart(4, "0")}` }));
    limits(alice.id, { allow_docker_create: 1, allow_docker_delete: 1 });
    limits(bob.id, { allow_docker_create: 1 });

    const created = await run(alice, "web", "data");
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    expect(sent("docker_run")[0].params).toMatchObject({ volumes: [{ hostPath: path.join(pool, "docker/web/data") }] });

    expect((await run(bob, "spy", "docker/web/data")).status).toBe(403);
    expect((await run(bob, "spy", path.join(pool, "docker/web"))).status).toBe(403);
    expect((await run(bob, "spy", path.join(pool, "docker"))).status).toBe(403);
    expect((await run(bob, "web-", "data")).status).toBe(403);
    expect(sent("docker_run")).toHaveLength(1);

    // The data outlives the container: the freed name does not give it away.
    const { container_id } = db.prepare("SELECT container_id FROM docker_containers WHERE container_name = 'web'").get() as { container_id: string };
    expect((await alice.request("DELETE", `/api/docker/containers/${container_id}`)).status).toBe(200);
    expect((await run(bob, "web", "data")).status).toBe(403);
    expect((await run(alice, "web", "data")).status).toBe(200);
  });
});

describe("editing a container", () => {
  it("keeps its owner and rights under the new id", async () => {
    const oldId = "a".repeat(64);
    const newId = "b".repeat(64);
    db.prepare("INSERT INTO docker_containers (container_id, container_name, image, user_id, node_name) VALUES (?, 'web', 'nginx:1', ?, 'test-node')").run(oldId, alice.id);
    db.prepare("INSERT INTO user_resource_acl (user_id, resource_type, resource_name, can_view) VALUES (?, 'docker', ?, 1)").run(bob.id, oldId);
    let listed = oldId;
    handlers.set("docker_containers", () => [{ id: listed, name: "web", state: "running", ports: [] }]);
    handlers.set("docker_inspect", () => ({ name: "web", mounts: [], networks: ["bridge"] }));
    handlers.set("docker_recreate", async () => {
      listed = newId;
      // A page polling meanwhile must not drop the row of the old id.
      await admin.request("GET", "/api/docker/containers");
      return { ok: true, id: newId, name: "web" };
    });
    expect((await alice.request("PUT", `/api/docker/containers/${oldId}/recreate`, { image: "nginx:2" })).status).toBe(200);
    expect(db.prepare("SELECT container_id, image, user_id FROM docker_containers").all()).toEqual([{ container_id: newId, image: "nginx:2", user_id: alice.id }]);
    expect((await bob.request("GET", "/api/docker/containers")).body).toHaveLength(1);
  });
});

describe("storage quota on disks", () => {
  it("counts attached and enlarged disks", async () => {
    limits(alice.id, { allow_vm_modify: 1, max_storage_gb: 20 });
    addVm("web", alice.id, undefined, { diskGb: 10 });
    expect((await alice.request("POST", "/api/vms/web/disk/attach", { sizeGb: 11, storagePool: "local" })).status).toBe(403);
    expect((await alice.request("POST", "/api/vms/web/disk/attach", { sizeGb: 5, storagePool: "local" })).status).toBe(200);
    expect(db.prepare("SELECT disk_gb FROM qemu_vms WHERE vm_name = 'web'").get()).toEqual({ disk_gb: 15 });
    expect((await alice.request("POST", "/api/vms/web/disk/resize", { device: "vda", sizeGb: 21 })).status).toBe(403);
    expect((await alice.request("POST", "/api/vms/web/disk/resize", { device: "vda", sizeGb: 5 })).status).toBe(400);
  });
});
