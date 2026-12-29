import * as fs from "fs";
import Fastify, { type FastifyInstance } from "fastify";
import * as argon2 from "argon2";
import Database from "better-sqlite3";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { REFRESH_ROTATION_GRACE_MS, registerDesktopApi, revokeDesktopDevicesOfUser, type DesktopDeps } from "./desktop.js";
import { getDb } from "./db.js";

// db.ts reads its path at import time: point it at a temp directory first.
const dataDir = await vi.hoisted(async () => {
  const fsMod = await import("fs");
  const osMod = await import("os");
  const pathMod = await import("path");
  const dir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), "api-desktop-auth-"));
  process.env.AUXINUX_DATA_DIR = dir;
  process.env.AUXINUX_DB = pathMod.join(dir, "auxinux.sqlite");
  // A database created before the grace existed: the migration must add the column.
  const { default: Sqlite } = await import("better-sqlite3");
  const old = new Sqlite(process.env.AUXINUX_DB);
  old.exec(`CREATE TABLE desktop_refresh_tokens (
    id TEXT PRIMARY KEY, device_id TEXT NOT NULL REFERENCES desktop_devices(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE, expires_at TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')))`);
  old.close();
  return dir;
});

const INSTALL = "11111111-2222-4333-8444-555555555555";
const OTHER_INSTALL = "99999999-2222-4333-8444-555555555555";

describe("desktop sign-in and refresh rotation", () => {
  let app: FastifyInstance;
  let db: Database.Database;
  let userId = 0;
  let secondFactor = false;

  const post = (url: string, payload: unknown) => app.inject({ method: "POST", url, payload: payload as object });
  const refresh = (refreshToken: string, installationId?: string) => post("/api/desktop/auth/refresh", { refreshToken, ...(installationId ? { installationId } : {}) });
  async function login(installationId: string | undefined = INSTALL) {
    const res = await post("/api/desktop/auth/login", { username: "anna", password: "anna-pass", deviceName: "laptop", ...(installationId ? { installationId } : {}) });
    expect(res.statusCode).toBe(200);
    return res.json() as { accessToken: string; refreshToken: string; device: { id: string } };
  }
  const reuses = () => (db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'desktop.device.refresh' AND result = 'error' AND details LIKE '%rotated-token-reuse%'").get() as { n: number }).n;

  beforeAll(async () => {
    db = getDb();
    userId = Number(db.prepare("INSERT INTO users (username, password_hash, role) VALUES ('anna', ?, 'USER')").run(await argon2.hash("anna-pass")).lastInsertRowid);
    app = Fastify();
    // Only the auth routes are exercised: the resource services are not needed.
    registerDesktopApi({
      app, db,
      getTokenSecret: () => "s".repeat(64),
      getClientIp: () => "10.0.0.9",
      requiresSecondFactor: () => secondFactor,
      getWebSessionUser: () => ({ userId, role: "USER", username: "anna" }),
      hasResourcePermission: () => false,
      userCanCreate: () => false,
    } as Partial<DesktopDeps> as DesktopDeps);
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    db.prepare("DELETE FROM desktop_devices").run();
    db.prepare("DELETE FROM audit_logs").run();
  });
  afterEach(() => { vi.useRealTimers(); secondFactor = false; });
  afterAll(async () => {
    await app?.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const wait = (ms: number) => vi.setSystemTime(Date.now() + ms);

  it("gives a fresh pair to a client that never received the rotation answer", async () => {
    const first = await login();
    const lost = await refresh(first.refreshToken, INSTALL); // this answer never arrives
    expect(lost.statusCode).toBe(200);
    wait(REFRESH_ROTATION_GRACE_MS - 1_000);
    const retry = await refresh(first.refreshToken, INSTALL);
    expect(retry.statusCode).toBe(200);
    expect(retry.json().refreshToken).not.toBe(lost.json().refreshToken);
    expect((await refresh(retry.json().refreshToken, INSTALL)).statusCode).toBe(200);
    expect(reuses()).toBe(0);
  });

  it("does not extend the window by replaying the rotated token", async () => {
    const first = await login();
    await refresh(first.refreshToken, INSTALL);
    wait(40_000);
    expect((await refresh(first.refreshToken, INSTALL)).statusCode).toBe(200);
    wait(40_000);
    expect((await refresh(first.refreshToken, INSTALL)).statusCode).toBe(401);
  });

  it("refuses and audits a rotated token after the grace, without cutting the device off", async () => {
    const first = await login();
    const next = await refresh(first.refreshToken, INSTALL);
    wait(REFRESH_ROTATION_GRACE_MS + 1);
    const reuse = await refresh(first.refreshToken, INSTALL);
    expect(reuse.statusCode).toBe(401);
    expect(reuse.json()).toEqual({ error: "Invalid refresh token" });
    expect(reuses()).toBe(1);
    expect((await refresh(next.json().refreshToken, INSTALL)).statusCode).toBe(200);
  });

  it("needs the matching installationId for the grace", async () => {
    const first = await login();
    await refresh(first.refreshToken, INSTALL);
    expect((await refresh(first.refreshToken)).statusCode).toBe(401);
    expect((await refresh(first.refreshToken, OTHER_INSTALL)).statusCode).toBe(401);
    expect(reuses()).toBe(2);
    // A device registered without an installationId never gets the grace…
    const legacy = await login("");
    expect((await refresh(legacy.refreshToken)).statusCode).toBe(200); // …but still rotates normally.
    expect((await refresh(legacy.refreshToken, INSTALL)).statusCode).toBe(401);
  });

  it("never graces a token killed by logout, revocation, a password change or a new sign-in on a revoked device", async () => {
    const byLogout = await login();
    const afterLogout = (await refresh(byLogout.refreshToken, INSTALL)).json();
    await post("/api/desktop/auth/logout", { refreshToken: afterLogout.refreshToken, installationId: INSTALL });
    expect((await refresh(byLogout.refreshToken, INSTALL)).statusCode).toBe(401);
    expect((await refresh(afterLogout.refreshToken, INSTALL)).statusCode).toBe(401);
    // The same installation signs in again: the device is active, the old lineage stays dead.
    const again = await login();
    expect(again.device.id).toBe(byLogout.device.id);
    expect((await refresh(byLogout.refreshToken, INSTALL)).statusCode).toBe(401);

    const afterRevoke = (await refresh(again.refreshToken, INSTALL)).json();
    await app.inject({ method: "DELETE", url: `/api/desktop/my-devices/${again.device.id}` });
    expect((await refresh(again.refreshToken, INSTALL)).statusCode).toBe(401);
    expect((await refresh(afterRevoke.refreshToken, INSTALL)).statusCode).toBe(401);

    const beforeChange = await login();
    const afterChange = (await refresh(beforeChange.refreshToken, INSTALL)).json();
    expect(revokeDesktopDevicesOfUser(db, userId)).toBe(1);
    expect((await refresh(beforeChange.refreshToken, INSTALL)).statusCode).toBe(401);
    expect((await refresh(afterChange.refreshToken, INSTALL)).statusCode).toBe(401);
    const me = await app.inject({ method: "GET", url: "/api/desktop/me", headers: { authorization: `Bearer ${afterChange.accessToken}` } });
    expect(me.statusCode).toBe(401);
  });

  it("answers a database failure with a 5xx and leaves the token usable", async () => {
    const first = await login();
    db.exec("CREATE TRIGGER refresh_fail BEFORE INSERT ON desktop_refresh_tokens BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    const failed = await refresh(first.refreshToken, INSTALL);
    db.exec("DROP TRIGGER refresh_fail");
    expect(failed.statusCode).toBe(500);
    expect(db.prepare("SELECT revoked, rotated_at FROM desktop_refresh_tokens").all()).toEqual([{ revoked: 0, rotated_at: null }]);
    expect((await refresh(first.refreshToken)).statusCode).toBe(200);
  });

  it("commits the revocation of an idle device and drops expired tokens", async () => {
    const first = await login();
    const second = (await refresh(first.refreshToken, INSTALL)).json();
    db.prepare("UPDATE desktop_refresh_tokens SET expires_at = ? WHERE revoked = 1").run(new Date(Date.now() - 1_000).toISOString());
    const third = (await refresh(second.refreshToken, INSTALL)).json();
    expect((db.prepare("SELECT COUNT(*) AS n FROM desktop_refresh_tokens").get() as { n: number }).n).toBe(2);
    db.prepare("UPDATE desktop_devices SET last_seen_at = '2000-01-01 00:00:00'").run();
    const active = db.prepare("SELECT COUNT(*) AS n FROM desktop_refresh_tokens WHERE revoked = 0");
    expect((active.get() as { n: number }).n).toBe(1);
    expect((await refresh(third.refreshToken, INSTALL)).statusCode).toBe(401);
    expect(db.prepare("SELECT revoked FROM desktop_devices").get()).toEqual({ revoked: 1 });
    expect((active.get() as { n: number }).n).toBe(0);
  });

  it("does not let a password bypass the web panel's second factor or forced change", async () => {
    const body = { username: "anna", password: "anna-pass", deviceName: "laptop", installationId: INSTALL };
    secondFactor = true;
    const mfa = await post("/api/desktop/auth/login", body);
    expect(mfa.statusCode).toBe(403);
    expect(mfa.json().error).toMatch(/pairing code/);
    expect(db.prepare("SELECT COUNT(*) AS n FROM desktop_devices").get()).toEqual({ n: 0 });
    const { code } = (await post("/api/desktop/pairing-codes", {})).json() as { code: string };
    expect((await post("/api/desktop/devices/pair", { pairingCode: code, deviceName: "laptop", installationId: INSTALL })).statusCode).toBe(200);
    secondFactor = false;

    db.prepare("UPDATE users SET must_change_password = 1 WHERE id = ?").run(userId);
    expect((await post("/api/desktop/auth/login", body)).statusCode).toBe(403);
    db.prepare("UPDATE users SET must_change_password = 0 WHERE id = ?").run(userId);
    expect((await post("/api/desktop/auth/login", body)).statusCode).toBe(200);
  });
});
