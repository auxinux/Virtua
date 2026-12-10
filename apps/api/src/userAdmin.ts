import type Database from "better-sqlite3";

/** Active (not suspended) administrators, optionally not counting one account. */
export function activeAdminCount(db: Database.Database, excludingUserId?: number): number {
  const row = db.prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'ADMIN' AND suspended = 0 AND id != ?")
    .get(excludingUserId ?? -1) as { c: number };
  return row.c;
}

/**
 * Whether changing `userId` (demote / suspend / delete) would leave no active
 * administrator — on a remote-only server that is a lock-out.
 */
export function wouldRemoveLastAdmin(db: Database.Database, userId: number): boolean {
  const target = db.prepare("SELECT role, suspended FROM users WHERE id = ?").get(userId) as { role: string; suspended: number } | undefined;
  if (!target || target.role !== "ADMIN" || target.suspended) return false;
  return activeAdminCount(db, userId) === 0;
}

/** Ownership columns: the heir inherits these rows. Other references are cleared. */
const OWNERSHIP_COLUMNS = new Set(["user_id", "owner_id"]);

/**
 * Delete a user, handing what they own (VMs, containers, files, templates…) to
 * `heirId` and clearing "created by / locked by" references, in one
 * transaction. Every foreign key to users(id) without ON DELETE CASCADE/SET
 * NULL is found from the schema, so a table added later cannot bring back the
 * FOREIGN KEY failure (HTTP 500) this replaces.
 */
export function deleteUserReassigning(db: Database.Database, userId: number, heirId: number): { reassigned: number } {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>;
  const quote = (identifier: string) => `"${identifier.replace(/"/g, '""')}"`;
  let reassigned = 0;
  db.transaction(() => {
    for (const { name } of tables) {
      if (name === "users") continue;
      const fks = db.prepare(`PRAGMA foreign_key_list(${quote(name)})`).all() as Array<{ table: string; from: string; on_delete: string }>;
      const columns = db.prepare(`PRAGMA table_info(${quote(name)})`).all() as Array<{ name: string; notnull: number }>;
      for (const fk of fks) {
        if (fk.table !== "users") continue;
        const action = fk.on_delete.toUpperCase();
        if (action === "CASCADE" || action === "SET NULL" || action === "SET DEFAULT") continue;
        const notNull = columns.find((c) => c.name === fk.from)?.notnull === 1;
        const toHeir = OWNERSHIP_COLUMNS.has(fk.from) || notNull;
        const info = db.prepare(`UPDATE ${quote(name)} SET ${quote(fk.from)} = ? WHERE ${quote(fk.from)} = ?`)
          .run(toHeir ? heirId : null, userId);
        if (toHeir) reassigned += info.changes;
      }
    }
    db.prepare("DELETE FROM users WHERE id = ?").run(userId);
  })();
  return { reassigned };
}
