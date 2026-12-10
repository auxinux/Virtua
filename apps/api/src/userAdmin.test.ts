import { describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { activeAdminCount, deleteUserReassigning, wouldRemoveLastAdmin } from "./userAdmin.js";

function makeDb() {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, role TEXT NOT NULL DEFAULT 'USER', suspended INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE qemu_vms (vm_name TEXT PRIMARY KEY, user_id INTEGER REFERENCES users(id));
    CREATE TABLE iso_files (filename TEXT PRIMARY KEY, owner_id INTEGER REFERENCES users(id));
    CREATE TABLE snapshots (id INTEGER PRIMARY KEY, created_by INTEGER REFERENCES users(id));
    CREATE TABLE acl (user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, r TEXT);
  `);
  db.exec(`INSERT INTO users (id, username, role) VALUES (1, 'admin', 'ADMIN'), (2, 'bob', 'USER'), (3, 'eve', 'ADMIN')`);
  return db;
}

describe("last admin guard", () => {
  it("detects the last active admin", () => {
    const db = makeDb();
    expect(activeAdminCount(db)).toBe(2);
    expect(wouldRemoveLastAdmin(db, 1)).toBe(false);
    db.prepare("UPDATE users SET suspended = 1 WHERE id = 3").run();
    expect(wouldRemoveLastAdmin(db, 1)).toBe(true);
    expect(wouldRemoveLastAdmin(db, 2)).toBe(false); // not an admin
    expect(wouldRemoveLastAdmin(db, 3)).toBe(false); // already suspended
  });
});

describe("deleteUserReassigning", () => {
  it("hands owned rows to the heir, clears other references, cascades the rest", () => {
    const db = makeDb();
    db.exec(`INSERT INTO qemu_vms VALUES ('vm1', 2); INSERT INTO iso_files VALUES ('a.iso', 2); INSERT INTO snapshots VALUES (1, 2); INSERT INTO acl VALUES (2, 'x');`);
    // Plain DELETE fails on the foreign keys (the old HTTP 500).
    expect(() => db.prepare("DELETE FROM users WHERE id = 2").run()).toThrow(/FOREIGN KEY/);
    const { reassigned } = deleteUserReassigning(db, 2, 1);
    expect(reassigned).toBe(2);
    expect(db.prepare("SELECT user_id FROM qemu_vms").get()).toEqual({ user_id: 1 });
    expect(db.prepare("SELECT owner_id FROM iso_files").get()).toEqual({ owner_id: 1 });
    expect(db.prepare("SELECT created_by FROM snapshots").get()).toEqual({ created_by: null });
    expect(db.prepare("SELECT COUNT(*) AS c FROM acl").get()).toEqual({ c: 0 });
    expect(db.prepare("SELECT COUNT(*) AS c FROM users WHERE id = 2").get()).toEqual({ c: 0 });
  });
});
