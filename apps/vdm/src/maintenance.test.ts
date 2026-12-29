import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type Database from "better-sqlite3";
import { afterAll, beforeAll, expect, it } from "vitest";
import { purgeHistory } from "./maintenance.js";
import { parseLogSettings, recordVdmLog } from "./logs.js";

let db: Database.Database;
let dir: string;
beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "vdm-maint-"));
  process.env.AUXINUX_VDM_DATA_DIR = dir;
  process.env.AUXINUX_VDM_DB = path.join(dir, "vdm.sqlite");
  db = (await import("./db.js")).getDb();
});
afterAll(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

it("drops old finished tasks and audit rows, never one that still needs attention", () => {
  const old = new Date(Date.now() - 100 * 86_400_000).toISOString();
  const insert = db.prepare("INSERT INTO vdm_tasks (id, kind, label, status, created_at, updated_at) VALUES (?, 'x', 'x', ?, ?, ?)");
  insert.run("old-done", "completed", old, old);
  insert.run("old-stuck", "recovery-required", old, old);
  expect(purgeHistory(db).tasks).toBe(0); // among the newest 500
  const recent = new Date().toISOString();
  for (let i = 0; i < 500; i += 1) insert.run(`t${i}`, "completed", recent, recent);
  db.prepare("INSERT INTO vdm_audit_log (method, path, status_code, created_at) VALUES ('GET', '/', 200, datetime('now', '-400 days')), ('GET', '/', 200, datetime('now'))").run();
  const result = purgeHistory(db);
  expect(result.tasks).toBe(1);
  expect(result.audit).toBe(1);
  expect(db.prepare("SELECT id FROM vdm_tasks WHERE id LIKE 'old-%'").all()).toEqual([{ id: "old-stuck" }]);
});

it("records a polled node log once, at its own time", () => {
  const ts = "2026-12-29T08:00:00.000Z";
  recordVdmLog(db, "warn", "node-a", "storage", "disk slow", undefined, ts);
  recordVdmLog(db, "warn", "node-a", "storage", "disk slow", undefined, ts);
  expect(db.prepare("SELECT ts FROM vdm_logs WHERE source = 'node-a'").all()).toEqual([{ ts }]);
  expect(parseLogSettings(null).enabled).toBe(true);
});
