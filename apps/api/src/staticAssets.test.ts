import Fastify from "fastify";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as zlib from "zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { registerStaticAssets } from "./staticAssets.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "assets-"));
const app = Fastify();
const source = "export const text = 'hello';\n".repeat(200);

beforeAll(async () => {
  fs.mkdirSync(path.join(dir, "assets"));
  fs.writeFileSync(path.join(dir, "secret.js"), "no");
  fs.writeFileSync(path.join(dir, "assets", "index-DvZsNZit.js"), source);
  registerStaticAssets(app, path.join(dir, "assets"));
  await app.ready();
});
afterAll(async () => { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const get = (url: string, headers: Record<string, string> = {}) => app.inject({ method: "GET", url, headers });

describe("static assets", () => {
  it("serves hashed files compressed and for good", async () => {
    const res = await get("/assets/index-DvZsNZit.js", { "accept-encoding": "gzip, deflate, br" });
    expect(res.headers).toMatchObject({ "content-encoding": "br", "cache-control": "public, max-age=31536000, immutable", vary: "Accept-Encoding" });
    expect(zlib.brotliDecompressSync(res.rawPayload).toString()).toBe(source);
    expect(zlib.gunzipSync((await get("/assets/index-DvZsNZit.js", { "accept-encoding": "gzip" })).rawPayload).toString()).toBe(source);
    expect((await get("/assets/index-DvZsNZit.js")).body).toBe(source);
    expect((await get("/assets/index-DvZsNZit.js", { "if-none-match": String(res.headers.etag) })).statusCode).toBe(304);
  });
  it("answers 404 for a missing file and never leaves the directory", async () => {
    expect((await get("/assets/index-OldHash1.js")).statusCode).toBe(404);
    expect((await get("/assets/..%2fsecret.js")).statusCode).toBe(404);
    expect((await get("/assets/%2e%2e/secret.js")).statusCode).toBe(404);
  });
});
