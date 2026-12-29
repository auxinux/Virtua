import type Database from "better-sqlite3";

/** The part of a background task these rules need (see BackgroundTask in server.ts). */
export interface TaskState {
  status: "pending" | "running" | "completed" | "failed";
  message?: string;
  detail?: string;
  error?: string;
  activityLog?: string[];
  updatedAt: string;
}

/** Longest activity log kept: a task can last for hours. */
export const MAX_ACTIVITY_LOG = 200;

/** Progress-only updates are written to the database at most this often. */
export const PROGRESS_PERSIST_MS = 1000;

const entryText = (entry: string | undefined) => entry?.split(" · ").slice(1).join(" · ") ?? "";
/** "12.3 MB / 700 MB" and "12.9 MB / 700 MB" are the same line, moving. */
const shape = (text: string) => text.replace(/\d+([.,]\d+)?/g, "#");

/**
 * Apply an update, or return null when it must be ignored. A task that ended
 * stays ended: a progress event still in flight used to put it back to
 * "running" for ever.
 */
export function mergeTask<T extends TaskState>(current: T, patch: Partial<T>, now: Date): T | null {
  if (current.status === "completed" || current.status === "failed") return null;
  const log = [...(current.activityLog ?? [])];
  const text = patch.error ?? patch.detail ?? patch.message;
  const last = entryText(log[log.length - 1]);
  if (text && text !== last) {
    const entry = `${now.toLocaleTimeString("en-CA", { hour12: false })} · ${text}`;
    if (last && /\d/.test(text) && shape(text) === shape(last)) log[log.length - 1] = entry;
    else log.push(entry);
  }
  return { ...current, ...patch, activityLog: log.slice(-MAX_ACTIVITY_LOG), updatedAt: now.toISOString() };
}

/**
 * Tasks live in this process: whatever is unfinished in the database at boot
 * was cut by the restart. Left as it was, it showed as running for good.
 */
export function failInterruptedTasks(db: Database.Database): number {
  return db.prepare(`
    UPDATE task_history SET status = 'failed', error = 'Interrupted: the Virtua API restarted. Check the resource before retrying.', updated_at = ?
    WHERE status IN ('pending', 'running')
  `).run(new Date().toISOString()).changes;
}

/** The audit log keeps the actions; this table is only the task panel's history. */
export function pruneTaskHistory(db: Database.Database, options: { days?: number; maxRows?: number } = {}): number {
  const { days = 90, maxRows = 10_000 } = options;
  const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
  const old = db.prepare("DELETE FROM task_history WHERE updated_at < ? AND status NOT IN ('pending', 'running')").run(cutoff).changes;
  const extra = db.prepare(`
    DELETE FROM task_history WHERE status NOT IN ('pending', 'running')
      AND id IN (SELECT id FROM task_history ORDER BY updated_at DESC LIMIT -1 OFFSET ?)
  `).run(maxRows).changes;
  return old + extra;
}
