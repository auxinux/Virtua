import * as fs from "fs";
import * as path from "path";
import { X509Certificate } from "crypto";
import * as acme from "acme-client";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { CERT_PATH, KEY_PATH, assertUsableCertificate, loadTlsOptions } from "./ssl.js";

const dataDir = await vi.hoisted(async () => {
  const fsMod = await import("fs");
  const osMod = await import("os");
  const pathMod = await import("path");
  const dir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), "api-ssl-"));
  process.env.AUXINUX_DATA_DIR = dir;
  return dir;
});

/** Self-signed pairs (acme-client's ALPN helper makes one offline). */
async function pair(domain: string) {
  const [key, cert] = await acme.crypto.createAlpnCertificate({ identifier: { type: "dns", value: domain } } as acme.Authorization, "x");
  return { key: key.toString(), cert: cert.toString() };
}
let a: { key: string; cert: string };
let b: { key: string; cert: string };
beforeAll(async () => {
  [a, b] = await Promise.all([pair("a.example"), pair("b.example")]);
  fs.mkdirSync(path.dirname(CERT_PATH), { recursive: true });
});
afterAll(() => fs.rmSync(dataDir, { recursive: true, force: true }));

it("refuses a private key that belongs to another certificate", () => {
  expect(() => assertUsableCertificate(a.cert, a.key)).not.toThrow();
  expect(() => assertUsableCertificate(a.cert, b.key)).toThrow(/does not match/);
  expect(() => assertUsableCertificate(a.cert, "garbage")).toThrow();
});

it("starts in HTTP instead of crashing on a mismatched pair on disk", async () => {
  // The helper's certificates are only valid at the second they are made.
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(Date.parse(new X509Certificate(a.cert).validTo) - 1_000) });
  fs.writeFileSync(CERT_PATH, a.cert);
  fs.writeFileSync(KEY_PATH, a.key);
  expect(await loadTlsOptions()).not.toBeNull();
  fs.writeFileSync(KEY_PATH, b.key);
  expect(await loadTlsOptions()).toBeNull();
  vi.useRealTimers();
});
