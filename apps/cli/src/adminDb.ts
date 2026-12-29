import * as fs from "fs";
import * as path from "path";
import type Database from "better-sqlite3";

/** The installer keeps the data in auxinuxvirtual; "auxinux" is the API's own default. */
const DATA_DIRS = ["/var/lib/auxinuxvirtual", "/var/lib/auxinux"];

export function resolveAdminDbPath(env: NodeJS.ProcessEnv = process.env, dataDirs = DATA_DIRS): string {
  if (env.AUXINUX_DB) return env.AUXINUX_DB;
  const candidates = (env.AUXINUX_DATA_DIR ? [env.AUXINUX_DATA_DIR] : dataDirs).map((dir) => path.join(dir, "db", "auxinux.sqlite"));
  return candidates.find((file) => fs.existsSync(file)) ?? candidates[0];
}

/**
 * New password for an account, from the host. This is what an administrator runs
 * after a compromise too: like a reset from the web panel, it ends every web
 * session and signs every Virtua Desktop out.
 */
export function storeResetPassword(db: Database.Database, userId: number, passwordHash: string): void {
  db.transaction(() => {
    db.prepare(`
      UPDATE users SET password_hash = ?, must_change_password = 1, suspended = 0,
        failed_login_count = 0, failed_login_window_start = NULL, locked_until = NULL,
        session_version = session_version + 1
      WHERE id = ?
    `).run(passwordHash, userId);
    // rotated_at is what lets a just-rotated token be used once more.
    db.prepare("UPDATE desktop_refresh_tokens SET revoked = 1, rotated_at = NULL WHERE device_id IN (SELECT id FROM desktop_devices WHERE user_id = ?)").run(userId);
    db.prepare("UPDATE desktop_devices SET revoked = 1, revoked_at = datetime('now') WHERE user_id = ? AND revoked = 0").run(userId);
  })();
}
