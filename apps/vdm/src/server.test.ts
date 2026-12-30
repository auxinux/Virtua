import * as fs from "fs";
import * as http from "http";
import type { AddressInfo } from "net";
import * as os from "os";
import * as path from "path";
import type Database from "better-sqlite3";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// argon2 is slow on a loaded machine.
vi.setConfig({ testTimeout: 30_000 });

// The real server on a temporary database, talking to a fake node over HTTP.
const TOKEN = "node-token";
type Answer = (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void;
let answers: Record<string, Answer | unknown>;
let calls: string[];
let nodeServer: http.Server;
let nodeUrl: string;
let app: FastifyInstance;
let db: Database.Database;
let dir: string;

const json = (res: http.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

class Browser {
  cookie = "";
  csrf = "";
  async csrfToken() {
    const res = await app.inject({ method: "GET", url: "/api/vdm/auth/csrf", headers: { cookie: this.cookie } });
    this.keep(res.headers["set-cookie"]);
    this.csrf = res.json().token;
    return this;
  }
  private keep(value: unknown) {
    const first = Array.isArray(value) ? value[0] : value;
    if (typeof first === "string") this.cookie = first.split(";")[0];
  }
  async send(method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: Record<string, unknown>) {
    const res = await app.inject({ method, url, payload, headers: { cookie: this.cookie, "csrf-token": this.csrf } });
    this.keep(res.headers["set-cookie"]);
    return res;
  }
  async login(username: string, password: string) {
    await this.csrfToken();
    return this.send("POST", "/api/vdm/auth/login", { username, password });
  }
}

let admin: Browser;
let viewer: Browser;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "vdm-server-"));
  Object.assign(process.env, {
    AUXINUX_VDM_DATA_DIR: dir, AUXINUX_VDM_DB: path.join(dir, "vdm.sqlite"), AUXINUX_VDM_PORT: "0",
    BOOTSTRAP_ADMIN_PASSWORD: "correct-horse-1", AUXINUX_VDM_SESSION_SECRET: "x".repeat(48), NODE_ENV: "production",
  });
  nodeServer = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const url = req.url ?? "";
      calls.push(`${req.method} ${url}`);
      if (req.headers["x-auxinux-node-token"] !== TOKEN) { json(res, 401, { error: "Invalid node token" }); return; }
      const answer = answers[`${req.method} ${url.split("?")[0]}`];
      if (typeof answer === "function") (answer as Answer)(req, res, body);
      else if (answer === undefined) json(res, 404, { error: "Not found" });
      else json(res, 200, answer);
    });
  });
  await new Promise<void>((resolve) => nodeServer.listen(0, "127.0.0.1", resolve));
  nodeUrl = `http://127.0.0.1:${(nodeServer.address() as AddressInfo).port}`;
  calls = [];
  answers = {};
  ({ app } = await import("./server.js") as unknown as { app: FastifyInstance });
  db = (await import("./db.js")).getDb();
  admin = new Browser();
  expect((await admin.login("admin", "correct-horse-1")).statusCode).toBe(200);
  expect((await admin.send("POST", "/api/vdm/users", { username: "watcher", password: "watch-only-12", role: "viewer" })).statusCode).toBe(201);
  viewer = new Browser();
  expect((await viewer.login("watcher", "watch-only-12")).statusCode).toBe(200);
}, 60_000);

afterAll(async () => {
  await app?.close();
  nodeServer?.closeAllConnections();
  nodeServer?.close();
  db?.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const summary = { node: { name: "n" }, virtuaVersion: "0.8.20", systemInfo: {}, systemStats: {}, resources: {} };
const registerNode = async (name: string, authToken = TOKEN) => {
  answers["GET /api/internal/node/summary"] ??= summary;
  const res = await admin.send("POST", "/api/vdm/nodes", { name, apiUrl: nodeUrl, authToken });
  expect(res.statusCode).toBe(201);
};

beforeEach(() => {
  answers = {};
  calls = [];
  db.prepare("DELETE FROM vdm_nodes").run();
  db.prepare("DELETE FROM vdm_resource_locks").run();
});

describe("sessions", () => {
  it("gives a new session id at sign-in (a planted cookie is worthless)", async () => {
    const browser = await new Browser().csrfToken();
    const planted = browser.cookie;
    expect((await browser.send("POST", "/api/vdm/auth/login", { username: "watcher", password: "watch-only-12" })).statusCode).toBe(200);
    expect(browser.cookie).not.toBe(planted);
    expect((await browser.send("GET", "/api/vdm/auth/me")).statusCode).toBe(200);
    // The CSRF token obtained before the sign-in keeps working.
    expect((await browser.send("POST", "/api/vdm/auth/logout")).statusCode).toBe(200);
    const old = await app.inject({ method: "GET", url: "/api/vdm/auth/me", headers: { cookie: planted } });
    expect(old.statusCode).toBe(401);
  });

  it("ends the other sessions and the Desktop clients when the password changes", async () => {
    await admin.send("POST", "/api/vdm/users", { username: "changer", password: "first-pass-12", role: "admin" });
    const here = new Browser();
    const elsewhere = new Browser();
    await here.login("changer", "first-pass-12");
    await elsewhere.login("changer", "first-pass-12");
    const desktop = (await app.inject({ method: "POST", url: "/api/desktop/auth/login", payload: { username: "changer", password: "first-pass-12", deviceName: "Laptop", installationId: "inst-changer-1" } })).json();
    expect(desktop.accessToken).toBeTruthy();

    // 400, not 401: the panel signs out on a 401.
    expect((await here.send("POST", "/api/vdm/auth/change-password", { currentPassword: "nope", newPassword: "second-pass-12" })).statusCode).toBe(400);
    expect((await here.send("POST", "/api/vdm/auth/change-password", { currentPassword: "first-pass-12", newPassword: "second-pass-12" })).statusCode).toBe(200);

    expect((await here.send("GET", "/api/vdm/auth/me")).statusCode).toBe(200);
    expect((await elsewhere.send("GET", "/api/vdm/auth/me")).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/api/desktop/me", headers: { authorization: `Bearer ${desktop.accessToken}` } })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/api/desktop/auth/refresh", payload: { refreshToken: desktop.refreshToken, installationId: "inst-changer-1" } })).statusCode).toBe(401);
  });

  it("checks CSRF on the pairing route however its URL is written", async () => {
    for (const url of ["/api/desktop/pairing-codes", "/api/desktop/%70airing-codes"]) {
      const res = await app.inject({ method: "POST", url, headers: { cookie: admin.cookie } });
      expect(res.statusCode).toBe(403);
    }
    expect((await admin.send("POST", "/api/desktop/pairing-codes")).statusCode).toBe(200);
    // Unknown routes still answer 404 (clients probe for features).
    expect((await app.inject({ method: "POST", url: "/api/desktop/not-yet", payload: {} })).statusCode).toBe(404);
  });
});

describe("the web app's files", () => {
  it("answers 404 for a file of an earlier build instead of the page's HTML", async () => {
    const res = await app.inject({ method: "GET", url: "/assets/VmsPage-0ldHash0.js" });
    expect(res.statusCode).toBe(404);
    expect(res.headers["content-type"]).toMatch(/json/);
  });
});

describe("what a viewer may read", () => {
  it("hides compose files, environment values and generated passwords", async () => {
    await registerNode("n1");
    const secretNote = "Création rapide · Debian (compte virtua, mot de passe initial : s3cret-pw — à changer)";
    answers["GET /api/internal/vms"] = [{ name: "vm1", state: "running", description: secretNote }];
    answers["GET /api/internal/vms/vm1"] = { name: "vm1", description: secretNote };
    answers["GET /api/internal/vms/vm1/notes"] = { notes: secretNote };
    answers["GET /api/internal/docker/containers/c1/details"] = { id: "c1", env: ["DB_PASSWORD=s3cret-pw"] };
    answers["GET /api/internal/docker/compose/app"] = { yaml: "password: s3cret-pw" };
    answers["GET /api/internal/docker/compose/app/logs"] = { logs: "s3cret-pw" };
    db.prepare("INSERT INTO vdm_tasks (id, kind, label, status, result, created_at, updated_at) VALUES ('res-1', 'create', 'x', 'completed', ?, ?, ?)")
      .run(JSON.stringify({ vm: { password: "s3cret-pw" } }), new Date().toISOString(), new Date().toISOString());
    for (const url of ["/api/vdm/vms", "/api/vdm/vms/n1/vm1", "/api/vdm/vms/n1/vm1/notes", "/api/vdm/docker/n1/c1", "/api/vdm/tasks/res-1", "/api/vdm/tasks"]) {
      const seen = await viewer.send("GET", url);
      expect(seen.statusCode, url).toBe(200);
      expect(seen.body, url).not.toContain("s3cret-pw");
      expect((await admin.send("GET", url)).body, url).toContain("s3cret-pw");
    }
    for (const url of ["/api/vdm/docker/compose/n1/app", "/api/vdm/docker/compose/n1/app/logs"]) {
      expect((await viewer.send("GET", url)).statusCode).toBe(403);
      expect((await admin.send("GET", url)).statusCode).toBe(200);
    }
  });

  it("never returns the Desktop signing key with the settings", async () => {
    await app.inject({ method: "POST", url: "/api/desktop/auth/login", payload: { username: "admin", password: "correct-horse-1", deviceName: "d", installationId: "inst-key-0001" } });
    const res = await admin.send("GET", "/api/vdm/settings");
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toMatch(/secret/i);
    // An unknown key changes nothing at all.
    expect((await admin.send("PUT", "/api/vdm/settings", { vdmName: "changed", nope: 1 })).statusCode).toBe(400);
    expect((await admin.send("GET", "/api/vdm/settings")).json().vdmName).toBeUndefined();
  });
});

describe("nodes", () => {
  it("keeps the inventory of a node that went silent, marked stale, without waiting for it", async () => {
    await registerNode("n1");
    answers["GET /api/internal/vms"] = [{ name: "vm1", state: "running" }];
    expect((await admin.send("GET", "/api/vdm/vms")).json()).toEqual([{ name: "vm1", state: "running", nodeName: "n1", nodeDisplayName: "n" }]);
    answers["GET /api/internal/vms"] = () => { /* never answers */ };
    await new Promise((resolve) => setTimeout(resolve, 2_100));
    // Recent data of a slow node is shown at once…
    const started = Date.now();
    expect((await admin.send("GET", "/api/vdm/vms")).json()).toHaveLength(1);
    expect(Date.now() - started).toBeLessThan(5_000);
    nodeServer.closeAllConnections();
    await vi.waitFor(async () => {
      // …and data of a node that dropped the connection is marked stale.
      answers["GET /api/internal/vms"] = (req: http.IncomingMessage) => req.socket.destroy();
      expect((await admin.send("GET", "/api/vdm/vms")).json()[0]).toMatchObject({ name: "vm1", stale: true });
    }, 5_000);
  });

  it("reports a refused node token as a gateway error naming the node, not a 401", async () => {
    await registerNode("n1", "wrong");
    const res = await admin.send("GET", "/api/vdm/vms/n1/vm1");
    expect(res.statusCode).toBe(502);
    expect(res.json().error).toContain("n1");
  });

  it("lets a join token enrol one node only, even when two ask at once", async () => {
    answers["GET /api/internal/node/summary"] = (_req: unknown, res: http.ServerResponse) => { setTimeout(() => json(res, 200, summary), 50); };
    const { token } = (await admin.send("POST", "/api/vdm/join-tokens", {})).json();
    const join = (name: string) => app.inject({ method: "POST", url: "/api/vdm/join", payload: { token, name, apiUrl: nodeUrl, authToken: TOKEN } });
    const codes = (await Promise.all([join("a"), join("b")])).map((res) => res.statusCode).sort();
    expect(codes).toEqual([200, 403]);
    expect((db.prepare("SELECT COUNT(*) AS n FROM vdm_nodes").get() as { n: number }).n).toBe(1);
  });

  it("refuses to remove a node a task is working on, and a storage that holds backups", async () => {
    await registerNode("n1");
    db.prepare("INSERT INTO vdm_tasks (id, kind, label, source_node, status, created_at, updated_at) VALUES ('busy-1', 'migrate', 'Migrate vm1', 'n1', 'running', ?, ?)").run(new Date().toISOString(), new Date().toISOString());
    expect((await admin.send("DELETE", "/api/vdm/nodes/n1")).statusCode).toBe(409);
    db.prepare("DELETE FROM vdm_tasks WHERE id = 'busy-1'").run();
    expect((await admin.send("DELETE", "/api/vdm/nodes/n1")).statusCode).toBe(200);

    db.prepare("INSERT INTO vdm_shared_storage (name, type, source, local_mount_path) VALUES ('nas', 'nfs', 'x:/y', '/mnt/nas')").run();
    db.prepare("INSERT INTO vdm_backup_repositories (name, storage_name) VALUES ('repo', 'nas')").run();
    const refused = await admin.send("DELETE", "/api/vdm/storage/nas");
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error).toContain("repo");
  });

  it("refuses node URLs that would hide where requests go", async () => {
    for (const apiUrl of ["http://h/?x=", "http://h/#", "http://u:p@h/", "file:///etc/passwd"].slice(0, 1).concat("http://u:p@h/", "file:///etc/passwd", "http://h/#frag")) {
      expect((await admin.send("POST", "/api/vdm/nodes", { name: "bad", apiUrl, authToken: "t" })).statusCode, apiUrl).toBe(400);
    }
  });
});

describe("operations on guests", () => {
  const waitTask = async (id: string) => vi.waitFor(async () => {
    const task = (await admin.send("GET", `/api/vdm/tasks/${id}`)).json();
    if (["pending", "running"].includes(task.status)) throw new Error("not finished");
    return task as { status: string; error?: string };
  }, 5_000);

  it("refuses to migrate a running machine unless it may be shut down", async () => {
    await registerNode("n1");
    await registerNode("n2");
    answers["GET /api/internal/vms/vm1"] = { name: "vm1", state: "running", disks: [{ device: "disk", path: "/a.qcow2" }] };
    const res = await admin.send("POST", "/api/vdm/vms/n1/vm1/migrate", { targetNode: "n2", targetStoragePool: "local" });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatch(/running/i);
    expect(calls.filter((c) => !c.startsWith("GET"))).toEqual([]);
  });

  it("locks the source container and the clone's name for the time of the operation", async () => {
    await registerNode("n1");
    await registerNode("n2");
    let open: () => void = () => {};
    const gate = new Promise<void>((resolve) => { open = resolve; });
    answers["GET /api/internal/docker/containers/abc/details"] = { id: "abc", name: "web", state: "exited", mounts: [] };
    answers["GET /api/internal/docker/containers"] = (_r: unknown, res: http.ServerResponse) => { void gate.then(() => json(res, 200, [])); };
    const started = await admin.send("POST", "/api/vdm/docker/n1/abc/transfer", { targetNode: "n2", targetName: "web", targetStoragePool: "local", deleteSource: true });
    expect(started.statusCode).toBe(202);
    expect((await admin.send("DELETE", "/api/vdm/docker/n1/abc")).statusCode).toBe(409);
    expect((await admin.send("DELETE", "/api/vdm/docker/n1/%61bc")).statusCode).toBe(409);
    open();
    expect((await waitTask(started.json().id)).status).toBe("failed"); // the node knows no export route
    answers["DELETE /api/internal/docker/containers/abc"] = { ok: true };
    expect((await admin.send("DELETE", "/api/vdm/docker/n1/abc")).statusCode).toBe(200);
  });

  it("waits for a guest that takes its time to stop", async () => {
    await registerNode("n1");
    answers["POST /api/internal/vms/vm1/shutdown"] = (_r: unknown, res: http.ServerResponse) => { setTimeout(() => json(res, 200, { ok: true }), 1_000); };
    expect((await admin.send("POST", "/api/vdm/vms/n1/vm1/action", { action: "shutdown" })).statusCode).toBe(200);
  });

  it("reports an upload cut by the client as failed and frees the file name", async () => {
    await registerNode("n1");
    const address = app.server.address() as AddressInfo;
    const boundary = "b0undary";
    const req = http.request({ host: "127.0.0.1", port: address.port, method: "POST", path: "/api/vdm/nodes/n1/storage/isos/upload", headers: { cookie: admin.cookie, "csrf-token": admin.csrf, "content-type": `multipart/form-data; boundary=${boundary}`, "transfer-encoding": "chunked" } });
    req.on("error", () => {});
    const taskId = new Promise<string>((resolve) => req.on("response", (res) => { let b = ""; res.on("data", (c) => { b += c; }); res.on("error", () => {}); res.on("end", () => resolve(JSON.parse(b).id)); }));
    req.write(`--${boundary}\r\ncontent-disposition: form-data; name="file"; filename="x.iso"\r\ncontent-type: application/octet-stream\r\n\r\n`);
    req.write(Buffer.alloc(1024));
    const id = await taskId;
    req.destroy();
    const task = await waitTask(id);
    expect(task).toMatchObject({ status: "failed", error: expect.stringMatching(/interrupted/i) });
    expect(db.prepare("SELECT * FROM vdm_resource_locks").all()).toEqual([]);
  });
});

describe("storage overview", () => {
  it("gives a viewer the capacity and the mounts, and nothing without a session", async () => {
    await registerNode("n1");
    db.prepare("INSERT OR IGNORE INTO vdm_shared_storage (name, type, source, local_mount_path) VALUES ('overview-nas', 'nfs', 'nas:/x', '/mnt/nas')").run();
    answers["GET /api/internal/storage/pools"] = [{ name: "overview-nas", type: "nfs", mounted: true, totalBytes: 1000, usedBytes: 250, freeBytes: 750 }];
    const res = await viewer.send("GET", "/api/vdm/storage-overview");
    expect(res.statusCode).toBe(200);
    const share = res.json().shared.find((s: { name: string }) => s.name === "overview-nas");
    expect(share).toMatchObject({ usage: { totalBytes: 1000, usedBytes: 250 }, mounts: [{ node: "n1", state: "mounted" }] });
    expect((await app.inject({ method: "GET", url: "/api/vdm/storage-overview" })).statusCode).toBe(401);
    db.prepare("DELETE FROM vdm_shared_storage WHERE name = 'overview-nas'").run();
  });
});
