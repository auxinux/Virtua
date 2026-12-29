import * as http from "http";
import type { AddressInfo } from "net";
import { afterEach, describe, expect, it } from "vitest";
import { nodeTimeoutMs, requestNode } from "./nodeRequest.js";

let server: http.Server | undefined;
afterEach(() => { server?.closeAllConnections(); server?.close(); });

async function serve(handler: http.RequestListener): Promise<string> {
  server = http.createServer(handler);
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("requestNode", () => {
  it("sends the body and returns status and text", async () => {
    const url = await serve((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => { res.statusCode = 409; res.end(JSON.stringify({ method: req.method, token: req.headers["x-token"], body })); });
    });
    const res = await requestNode(`${url}/x`, { method: "POST", headers: { "x-token": "t" }, body: "é", timeoutMs: 5000 });
    expect(res.status).toBe(409);
    expect(JSON.parse(res.text)).toEqual({ method: "POST", token: "t", body: "é" });
  });
  it("does not take the token to another host", async () => {
    const url = await serve((_req, res) => { res.writeHead(301, { location: "https://elsewhere.example/" }); res.end(); });
    expect((await requestNode(url, { timeoutMs: 5000 })).status).toBe(301);
  });
  it("gives up on a silent node, and on an answer cut short", async () => {
    const silent = await serve(() => {});
    await expect(requestNode(silent, { timeoutMs: 50 })).rejects.toThrow(/did not answer/);
    server!.closeAllConnections();
    server!.close();
    const cut = await serve((_req, res) => { res.writeHead(200, { "content-length": "100" }); res.write("{"); setTimeout(() => res.destroy(), 20); });
    await expect(requestNode(cut, { timeoutMs: 5000 })).rejects.toThrow();
  });
  it("waits longer for work than for a polled list", () => {
    expect(nodeTimeoutMs("GET", "/api/internal/vms", 1e6)).toBe(10_000);
    expect(nodeTimeoutMs("GET", "/api/internal/vms/web/snapshots?x=1", 1e6)).toBe(60_000);
    expect(nodeTimeoutMs("POST", "/api/internal/vms", 1e6)).toBe(1e6);
  });
});
