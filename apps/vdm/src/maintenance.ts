import type Database from "better-sqlite3";
import { purgeDesktopRefreshTokens } from "./desktop.js";

const DAY_MS = 86_400_000;
const TASK_RETENTION_DAYS = 90;
const AUDIT_RETENTION_DAYS = 365;
/** Rows kept whatever their age, so a quiet install keeps some history. */
const TASK_KEEP_NEWEST = 500;
const AUDIT_MAX_ROWS = 200_000;

/** Tables that only ever grew: finished tasks, audit log, instances, one-time codes and tokens. */
export function purgeHistory(db: Database.Database, now = Date.now()): Record<string, number> {
  const iso = (ageMs: number) => new Date(now - ageMs).toISOString();
  // datetime('now') columns: "YYYY-MM-DD HH:MM:SS".
  const sqlite = (ageMs: number) => iso(ageMs).slice(0, 19).replace("T", " ");
  return db.transaction(() => ({
    tasks: db.prepare(`DELETE FROM vdm_tasks WHERE status IN ('completed', 'completed-with-warning', 'failed', 'cancelled') AND created_at < ?
      AND id NOT IN (SELECT id FROM vdm_tasks ORDER BY created_at DESC LIMIT ?)`).run(iso(TASK_RETENTION_DAYS * DAY_MS), TASK_KEEP_NEWEST).changes,
    audit: db.prepare("DELETE FROM vdm_audit_log WHERE created_at < ? OR id <= (SELECT MAX(id) FROM vdm_audit_log) - ?").run(sqlite(AUDIT_RETENTION_DAYS * DAY_MS), AUDIT_MAX_ROWS).changes,
    instances: db.prepare("DELETE FROM vdm_instances WHERE last_heartbeat < ?").run(iso(7 * DAY_MS)).changes,
    joinTokens: db.prepare("DELETE FROM vdm_join_tokens WHERE expires_at < ?").run(iso(DAY_MS)).changes,
    pairingCodes: db.prepare("DELETE FROM vdm_desktop_pairing_codes WHERE expires_at < ?").run(iso(0)).changes,
    refreshTokens: purgeDesktopRefreshTokens(db, now),
  }))();
}
