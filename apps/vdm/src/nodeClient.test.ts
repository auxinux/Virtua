import { execFileSync } from "child_process";
import { X509Certificate } from "crypto";
import * as fs from "fs";
import * as https from "https";
import type { AddressInfo } from "net";
import * as os from "os";
import * as path from "path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { configureNodeTls, evaluateNodeCertificate, fetchNode, nodeHttp, normalizeFingerprint, NodeRequestError, type VdmNodeRow } from "./nodeClient.js";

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

afterEach(() => vi.unstubAllGlobals());

describe("fetchNode", () => {
  it("adds the node token and decodes JSON", async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(new Headers(init?.headers).get("x-auxinux-node-token")).toBe("secret-token");
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);
    await expect(fetchNode(node, "/api/internal/node/summary", { retries: 0 })).resolves.toEqual({ ok: true });
  });

  it("retries a GET after a server error", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: "temporary" }), { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(fetchNode(node, "/api/internal/node/summary", { retries: 1 })).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not retry mutating requests", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: "failed" }), { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(fetchNode(node, "/api/internal/vms", { method: "POST", body: "{}", retries: 3 })).rejects.toBeInstanceOf(NodeRequestError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("aborts requests that exceed their timeout", async () => {
    vi.stubGlobal("fetch", vi.fn((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    })));
    await expect(fetchNode(node, "/slow", { timeoutMs: 10, retries: 0 })).rejects.toMatchObject({ failure: "timeout" });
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
