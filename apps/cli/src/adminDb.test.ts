import Database from "better-sqlite3";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { resolveAdminDbPath, storeResetPassword } from "./adminDb.js";

describe("resolveAdminDbPath", () => {
  it("finds the database where the installer puts it", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cli-db-"));
    try {
      const [installed, legacy] = [path.join(root, "auxinuxvirtual"), path.join(root, "auxinux")];
      const file = (dir: string) => path.join(dir, "db", "auxinux.sqlite");
      expect(resolveAdminDbPath({}, [installed, legacy])).toBe(file(installed));
      fs.mkdirSync(path.join(legacy, "db"), { recursive: true });
      fs.writeFileSync(file(legacy), "");
      expect(resolveAdminDbPath({}, [installed, legacy])).toBe(file(legacy));
      fs.mkdirSync(path.join(installed, "db"), { recursive: true });
      fs.writeFileSync(file(installed), "");
      expect(resolveAdminDbPath({}, [installed, legacy])).toBe(file(installed));
      expect(resolveAdminDbPath({ AUXINUX_DATA_DIR: legacy }, [installed])).toBe(file(legacy));
      expect(resolveAdminDbPath({ AUXINUX_DB: "/x.sqlite" })).toBe("/x.sqlite");
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

describe("storeResetPassword", () => {
  it("ends the sessions and the Desktop devices of that account only", () => {
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE users (id INTEGER PRIMARY KEY, password_hash TEXT, must_change_password INTEGER, suspended INTEGER, failed_login_count INTEGER, failed_login_window_start TEXT, locked_until TEXT, session_version INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE desktop_devices (id TEXT, user_id INTEGER, revoked INTEGER DEFAULT 0, revoked_at TEXT);
      CREATE TABLE desktop_refresh_tokens (device_id TEXT, revoked INTEGER DEFAULT 0, rotated_at TEXT);
      INSERT INTO users (id, suspended, session_version) VALUES (1, 1, 4), (2, 0, 7);
      INSERT INTO desktop_devices (id, user_id) VALUES ('a', 1), ('b', 2);
      INSERT INTO desktop_refresh_tokens (device_id, revoked, rotated_at) VALUES ('a', 1, 'now'), ('a', 0, NULL), ('b', 0, NULL);
    `);
    storeResetPassword(db, 1, "hash");
    expect(db.prepare("SELECT password_hash h, suspended s, session_version v, must_change_password m FROM users ORDER BY id").all())
      .toEqual([{ h: "hash", s: 0, v: 5, m: 1 }, { h: null, s: 0, v: 7, m: null }]);
    expect(db.prepare("SELECT id, revoked FROM desktop_devices ORDER BY id").all()).toEqual([{ id: "a", revoked: 1 }, { id: "b", revoked: 0 }]);
    expect(db.prepare("SELECT device_id d, revoked r, rotated_at t FROM desktop_refresh_tokens ORDER BY rowid").all())
      .toEqual([{ d: "a", r: 1, t: null }, { d: "a", r: 1, t: null }, { d: "b", r: 0, t: null }]);
  });
});
