import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { failInterruptedTasks, MAX_ACTIVITY_LOG, mergeTask, pruneTaskHistory, type TaskState } from "./taskHistory.js";

const running: TaskState = { status: "running", activityLog: [], updatedAt: "" };
const now = new Date("2026-12-29T12:00:00Z");

describe("mergeTask", () => {
  it("ignores an update that arrives after the end", () => {
    expect(mergeTask<TaskState>({ ...running, status: "completed" }, { status: "running" }, now)).toBeNull();
    expect(mergeTask({ ...running, status: "failed" }, { detail: "late" }, now)).toBeNull();
  });
  it("moves a counter line instead of adding one per second", () => {
    let task = mergeTask(running, { detail: "Downloading debian.iso" }, now)!;
    for (let mb = 1; mb <= 50; mb += 1) task = mergeTask(task, { detail: `${mb}.5 MB / 700 MB` }, now)!;
    task = mergeTask(task, { detail: "Verifying" }, now)!;
    expect(task.activityLog!.map((entry) => entry.split(" · ")[1])).toEqual(["Downloading debian.iso", "50.5 MB / 700 MB", "Verifying"]);
  });
  it("caps the log", () => {
    let task = running;
    for (let i = 0; i < MAX_ACTIVITY_LOG + 50; i += 1) task = mergeTask(task, { detail: i % 2 ? `file a${"x".repeat(i)}` : `file b${"y".repeat(i)}` }, now)!;
    expect(task.activityLog).toHaveLength(MAX_ACTIVITY_LOG);
  });
});

describe("task history", () => {
  const setup = () => {
    const db = new Database(":memory:");
    db.exec("CREATE TABLE task_history (id TEXT PRIMARY KEY, status TEXT, error TEXT, updated_at TEXT)");
    const add = (id: string, status: string, daysAgo: number) => db.prepare("INSERT INTO task_history VALUES (?, ?, NULL, ?)").run(id, status, new Date(Date.now() - daysAgo * 86_400_000).toISOString());
    const ids = () => (db.prepare("SELECT id FROM task_history ORDER BY id").all() as Array<{ id: string }>).map((row) => row.id);
    return { db, add, ids };
  };
  it("fails what a restart interrupted", () => {
    const { db, add } = setup();
    add("a", "running", 1); add("b", "pending", 1); add("c", "completed", 1);
    expect(failInterruptedTasks(db)).toBe(2);
    expect(db.prepare("SELECT status FROM task_history WHERE id = 'a'").get()).toEqual({ status: "failed" });
    expect(db.prepare("SELECT status FROM task_history WHERE id = 'c'").get()).toEqual({ status: "completed" });
  });
  it("prunes by age and count, never a running task", () => {
    const { db, add, ids } = setup();
    add("old", "completed", 100); add("old-running", "running", 100);
    add("n1", "completed", 3); add("n2", "failed", 2); add("n3", "completed", 1);
    expect(pruneTaskHistory(db, { days: 90, maxRows: 2 })).toBe(2);
    expect(ids()).toEqual(["n2", "n3", "old-running"]);
  });
});
