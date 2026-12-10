import { describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { checkStorageQuota, storageRemainingBytes, storageUsedBytes } from "./quota.js";

const GIB = 1024 ** 3;

function makeDb(maxStorageGb: number) {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE user_limits (user_id INTEGER PRIMARY KEY, max_vms INTEGER DEFAULT -1, max_lxc INTEGER DEFAULT -1, max_docker INTEGER DEFAULT -1, max_storage_gb INTEGER DEFAULT -1);
    CREATE TABLE iso_files (filename TEXT, size_bytes INTEGER, owner_id INTEGER);
    CREATE TABLE templates (id TEXT, size_bytes INTEGER, owner_id INTEGER);
    CREATE TABLE qemu_vms (vm_name TEXT, user_id INTEGER, disk_gb INTEGER);
    CREATE TABLE lxc_containers (container_name TEXT, user_id INTEGER, disk_gb INTEGER);
  `);
  db.prepare("INSERT INTO user_limits (user_id, max_storage_gb) VALUES (2, ?)").run(maxStorageGb);
  db.exec(`
    INSERT INTO iso_files VALUES ('a.iso', ${GIB}, 2), ('b.iso', ${5 * GIB}, 3);
    INSERT INTO qemu_vms VALUES ('vm1', 2, 10), ('old', 2, NULL);
    INSERT INTO lxc_containers VALUES ('ct', 2, 4);
  `);
  return db;
}

describe("storage quota", () => {
  it("counts only the user's files and recorded disks", () => {
    expect(storageUsedBytes(makeDb(20), 2)).toBe(15 * GIB);
  });
  it("enforces max_storage_gb for users, never for admins or unlimited", () => {
    const db = makeDb(20);
    expect(storageRemainingBytes(db, 2, "USER")).toBe(5 * GIB);
    expect(checkStorageQuota(db, 2, "USER", 5 * GIB).ok).toBe(true);
    expect(checkStorageQuota(db, 2, "USER", 6 * GIB).ok).toBe(false);
    expect(checkStorageQuota(db, 2, "ADMIN", 600 * GIB).ok).toBe(true);
    expect(checkStorageQuota(makeDb(-1), 2, "USER", 600 * GIB).ok).toBe(true);
    expect(checkStorageQuota(db, 99, "USER", 600 * GIB).ok).toBe(true); // no limits row = unlimited
  });
});
