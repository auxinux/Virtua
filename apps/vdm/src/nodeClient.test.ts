import { execFileSync } from "child_process";
import { X509Certificate } from "crypto";
import * as fs from "fs";
import * as http from "http";
import * as https from "https";
import type { AddressInfo } from "net";
import * as os from "os";
import * as path from "path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { configureNodeTls, dropNodeConnections, evaluateNodeCertificate, fetchNode, nodeHttp, normalizeFingerprint, onNodeMutation, NodeRequestError, type VdmNodeRow } from "./nodeClient.js";

const node: VdmNodeRow = {
  id: 1,
  name: "node-a",
  display_name: "Node A",
  api_url: "http://10.0.0.10:8441",
  auth_token: "secret-token",
  enabled: 1,
  status: "online",
  last_seen_at: null,
  notes: null,
  created_at: "",
  updated_at: "",
};

describe("fetchNode", () => {
  type Seen = { method: string; url: string; headers: http.IncomingHttpHeaders; body: string; socket: unknown };
  const seen: Seen[] = [];
  let answer: (req: Seen, res: http.ServerResponse) => void;
  let server: http.Server;
  let target: VdmNodeRow;
  const json = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const entry = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks).toString(), socket: req.socket };
        seen.push(entry);
        answer(entry, res);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    target = { ...node, api_url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  beforeEach(() => { seen.length = 0; answer = (_req, res) => json(res, 200, { ok: true }); });

  it("adds the node token and decodes JSON", async () => {
    await expect(fetchNode(target, "/api/internal/node/summary", { retries: 0 })).resolves.toEqual({ ok: true });
    expect(seen[0].headers["x-auxinux-node-token"]).toBe("secret-token");
  });

  it("retries a GET after a server error", async () => {
    answer = (_req, res) => (seen.length === 1 ? json(res, 503, { error: "temporary" }) : json(res, 200, { ok: true }));
    await expect(fetchNode(target, "/api/internal/node/summary", { retries: 1 })).resolves.toEqual({ ok: true });
    expect(seen).toHaveLength(2);
  });

  it("does not retry mutating requests", async () => {
    answer = (_req, res) => json(res, 503, { error: "failed" });
    await expect(fetchNode(target, "/api/internal/vms", { method: "POST", body: "{}", retries: 3 })).rejects.toBeInstanceOf(NodeRequestError);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ body: "{}", headers: { "content-type": "application/json", "content-length": "2" } });
  });

  it("aborts requests that exceed their timeout", async () => {
    answer = () => { /* never answers */ };
    await expect(fetchNode(target, "/slow", { timeoutMs: 30, retries: 0 })).rejects.toMatchObject({ failure: "timeout" });
  });

  it("does not follow redirects: the token must not travel to another address", async () => {
    let leaked = false;
    const other = http.createServer((_req, res) => { leaked = true; json(res, 200, { secret: 1 }); });
    await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
    try {
      answer = (_req, res) => { res.writeHead(302, { location: `http://127.0.0.1:${(other.address() as AddressInfo).port}/internal` }); res.end(); };
      await expect(fetchNode(target, "/api/internal/node/summary", { retries: 0 })).rejects.toMatchObject({ failure: "http", statusCode: 302 });
      expect(leaked).toBe(false);
    } finally {
      other.close();
    }
  });

  it("reuses the connection of reads, never for a mutating request", async () => {
    await fetchNode(target, "/a", { retries: 0 });
    await fetchNode(target, "/b", { retries: 0 });
    await fetchNode(target, "/c", { method: "POST", body: "{}" });
    expect(seen[1].socket).toBe(seen[0].socket);
    expect(seen[2].socket).not.toBe(seen[0].socket);
  });

  it("asks again when the node closed the idle connection it was about to reuse", async () => {
    await fetchNode(target, "/a", { retries: 0 });
    answer = (req, res) => {
      if (req.socket === seen[0].socket) { (req.socket as import("net").Socket).destroy(); return; }
      json(res, 200, { ok: "second" });
    };
    await expect(fetchNode(target, "/b", { retries: 0 })).resolves.toEqual({ ok: "second" });
  });

  it("reports changes made on a node, so cached reads can be dropped", async () => {
    const changed: string[] = [];
    onNodeMutation((name) => changed.push(name));
    try {
      await fetchNode(target, "/a", { retries: 0 });
      expect(changed).toEqual([]);
      await fetchNode(target, "/b", { method: "DELETE" });
      expect(changed).toEqual(["node-a"]);
    } finally {
      onNodeMutation(() => {});
    }
  });

  it("bounds the wait for response headers without bounding the body", async () => {
    answer = () => { /* never answers */ };
    await expect(nodeHttp(target, "/dead", { headersTimeoutMs: 30 })).rejects.toThrow(/No answer from node-a/);
    answer = (_req, res) => { res.writeHead(200); res.write("a"); setTimeout(() => res.end("b"), 700); };
    const res = await nodeHttp(target, "/slow-body", { headersTimeoutMs: 500 });
    await expect(res.text()).resolves.toBe("ab");
  });
});

describe("node certificate decision", () => {
  const A = "AA:BB:CC";
  const B = "11:22:33";

  it("pins on first contact (self-signed allowed)", () => {
    expect(evaluateNodeCertificate({ pinned: null, presented: A, authorized: false, allowSelfSigned: true })).toEqual({ ok: true, pin: true, renewed: false });
  });

  it("accepts the pinned certificate, in any spelling", () => {
    expect(evaluateNodeCertificate({ pinned: "aabbcc", presented: A, authorized: false, allowSelfSigned: true })).toEqual({ ok: true, pin: false, renewed: false });
  });

  it("refuses a different self-signed certificate", () => {
    expect(evaluateNodeCertificate({ pinned: A, presented: B, authorized: false, allowSelfSigned: true }).ok).toBe(false);
  });

  it("re-pins a different but CA-valid certificate (renewal)", () => {
    expect(evaluateNodeCertificate({ pinned: A, presented: B, authorized: true, allowSelfSigned: true })).toEqual({ ok: true, pin: true, renewed: true });
  });

  it("refuses self-signed certificates when the setting is off, pinned or not", () => {
    expect(evaluateNodeCertificate({ pinned: null, presented: A, authorized: false, allowSelfSigned: false }).ok).toBe(false);
    expect(evaluateNodeCertificate({ pinned: A, presented: A, authorized: false, allowSelfSigned: false }).ok).toBe(false);
    expect(evaluateNodeCertificate({ pinned: null, presented: A, authorized: true, allowSelfSigned: false }).ok).toBe(true);
  });

  it("normalizes fingerprints", () => {
    expect(normalizeFingerprint("aa:bb cc")).toBe("AA:BB:CC");
    expect(normalizeFingerprint(null)).toBe("");
  });
});

const hasOpenssl = (() => {
  try { execFileSync("openssl", ["version"], { stdio: "ignore" }); return true; } catch { return false; }
})();

describe.skipIf(!hasOpenssl)("https node with a pinned certificate", () => {
  let server: https.Server;
  let port = 0;
  let fingerprint = "";
  const seen: Array<{ url: string; token: string | undefined; body: string }> = [];
  const pinned: string[] = [];
  let allowSelfSigned = true;

  beforeAll(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vdm-tls-"));
    const key = path.join(dir, "key.pem");
    const cert = path.join(dir, "cert.pem");
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "2", "-subj", "/CN=node-a"], { stdio: "ignore" });
    fingerprint = new X509Certificate(fs.readFileSync(cert)).fingerprint256;
    server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        seen.push({ url: req.url ?? "", token: req.headers["x-auxinux-node-token"] as string | undefined, body: Buffer.concat(chunks).toString() });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, path: req.url }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
    configureNodeTls({ allowSelfSigned: () => allowSelfSigned, onPinned: (_node, fp) => { pinned.push(fp); } });
  });

  afterAll(async () => {
    configureNodeTls({ allowSelfSigned: () => true, onPinned: () => {} });
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const tlsNode = (pin: string | null): VdmNodeRow => ({ ...node, api_url: `https://127.0.0.1:${port}`, tls_fingerprint: pin });

  it("pins the certificate on first contact (TOFU) and sends the token", async () => {
    seen.length = 0; pinned.length = 0; allowSelfSigned = true;
    const target = tlsNode(null);
    await expect(fetchNode(target, "/api/internal/node/summary", { retries: 0 })).resolves.toEqual({ ok: true, path: "/api/internal/node/summary" });
    expect(pinned).toEqual([fingerprint]);
    expect(target.tls_fingerprint).toBe(fingerprint);
    expect(seen[0].token).toBe("secret-token");
  });

  it("accepts the pinned certificate and streams request bodies", async () => {
    seen.length = 0; pinned.length = 0;
    const encoder = new TextEncoder();
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode("chunk-1,"));
        controller.enqueue(encoder.encode("chunk-2"));
        controller.close();
      },
    });
    const res = await nodeHttp(tlsNode(fingerprint), "/upload?x=1", { method: "POST", body });
    expect(res.status).toBe(200);
    await res.json();
    expect(seen[0]).toMatchObject({ url: "/upload?x=1", body: "chunk-1,chunk-2" });
    expect(pinned).toEqual([]);
  });

  it("reuses a verified connection for reads, and re-checks when the pin changes", async () => {
    seen.length = 0;
    let handshakes = 0;
    const count = () => { handshakes += 1; };
    server.on("secureConnection", count);
    try {
      await fetchNode(tlsNode(fingerprint), "/one", { retries: 0 });
      await fetchNode(tlsNode(fingerprint), "/two", { retries: 0 });
      expect(handshakes).toBe(1);
      await expect(fetchNode(tlsNode("00:11:22:33"), "/three", { retries: 0 })).rejects.toMatchObject({ failure: "tls" });
      expect(seen.map((s) => s.url)).toEqual(["/one", "/two"]);
    } finally {
      server.off("secureConnection", count);
      dropNodeConnections(node.name);
    }
  });

  it("refuses another certificate before sending anything (no token leak)", async () => {
    seen.length = 0;
    await expect(fetchNode(tlsNode("00:11:22:33"), "/api/internal/node/summary", { retries: 0 })).rejects.toMatchObject({ failure: "tls" });
    expect(seen).toEqual([]);
  });

  it("refuses a self-signed certificate when the setting is off", async () => {
    seen.length = 0; allowSelfSigned = false;
    try {
      await expect(fetchNode(tlsNode(null), "/api/internal/node/summary", { retries: 0 })).rejects.toMatchObject({ failure: "tls" });
      expect(seen).toEqual([]);
    } finally {
      allowSelfSigned = true;
    }
  });
});
