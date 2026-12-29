import type { FastifyInstance } from "fastify";
import * as fs from "fs";
import * as path from "path";
import { promisify } from "util";
import * as zlib from "zlib";

const brotli = promisify(zlib.brotliCompress);
const gzip = promisify(zlib.gzip);

const TYPES: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".wasm": "application/wasm",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
};
const COMPRESSIBLE = new Set([".js", ".css", ".json", ".map", ".svg", ".wasm", ".ttf"]);
/** Vite puts a hash of the content in the name: such a file never changes. */
const HASHED = /-[A-Za-z0-9_-]{8}\.[a-z0-9]+$/;

/**
 * The built files of the web UI (dist/assets). A page load is about 2 MB of
 * scripts: they are compressed once and kept in memory, and browsers keep them
 * for good. A missing file is a 404: answering index.html, as for a page, made
 * an open tab fail on a "text/html" module after an upgrade.
 */
export function registerStaticAssets(app: FastifyInstance, assetsDir: string) {
  const compressed = new Map<string, Promise<Buffer>>();

  app.get("/assets/*", async (req, reply) => {
    const name = (req.params as { "*": string })["*"];
    const ext = path.extname(name).toLowerCase();
    const file = path.join(assetsDir, name);
    const stat = /^[A-Za-z0-9._-]+$/.test(name) && TYPES[ext] ? await fs.promises.stat(file).catch(() => null) : null;
    if (!stat?.isFile()) return reply.status(404).header("Cache-Control", "no-store").send({ error: "Not found" });

    const etag = `"${stat.size.toString(16)}-${Math.trunc(stat.mtimeMs).toString(16)}"`;
    reply.header("Cache-Control", HASHED.test(name) ? "public, max-age=31536000, immutable" : "public, max-age=0");
    reply.header("ETag", etag);
    if (COMPRESSIBLE.has(ext)) reply.header("Vary", "Accept-Encoding");
    if (req.headers["if-none-match"] === etag) return reply.status(304).send();
    reply.type(TYPES[ext]);

    const accepted = `${req.headers["accept-encoding"] ?? ""}`;
    const encoding = !COMPRESSIBLE.has(ext) || stat.size < 1024 ? null : /\bbr\b/.test(accepted) ? "br" : /\bgzip\b/.test(accepted) ? "gzip" : null;
    if (!encoding) return reply.header("Content-Length", stat.size).send(fs.createReadStream(file));

    const key = `${encoding}:${name}:${etag}`;
    let body = compressed.get(key);
    if (!body) {
      body = fs.promises.readFile(file).then((data) => (encoding === "br"
        ? brotli(data, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 6, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: data.length } })
        : gzip(data)));
      compressed.set(key, body);
      body.catch(() => compressed.delete(key));
    }
    return reply.header("Content-Encoding", encoding).send(await body);
  });
}
