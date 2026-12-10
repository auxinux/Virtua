import { describe, expect, it } from "vitest";
import { selectRetainedBackups, type RetentionItem } from "./retention.js";

function daily(machine: string, days: number, node = "n1"): RetentionItem[] {
  return Array.from({ length: days }, (_, i) => ({
    id: `${machine}-${i}`,
    resource_type: "vm",
    resource_name: machine,
    source_node: node,
    // SQLite datetime('now') format, newest first.
    created_at: `2026-12-${String(30 - i).padStart(2, "0")} 02:00:00`,
  }));
}

describe("backup retention", () => {
  it("keeps N backups per machine, not N per repository", () => {
    const items = [...daily("web", 10), ...daily("db", 10), ...daily("mail", 10)];
    const keep = selectRetainedBackups(items, { daily: 7, weekly: 0, monthly: 0 });
    for (const machine of ["web", "db", "mail"]) {
      const kept = [...keep].filter((id) => id.startsWith(`${machine}-`)).sort((a, b) => Number(a.split("-")[1]) - Number(b.split("-")[1]));
      expect(kept).toEqual([0, 1, 2, 3, 4, 5, 6].map((i) => `${machine}-${i}`));
    }
  });

  it("treats same-named guests on different nodes as different machines", () => {
    const items = [...daily("web", 3, "n1"), ...daily("web", 3, "n2").map((i) => ({ ...i, id: `n2-${i.id}` }))];
    const keep = selectRetainedBackups(items, { daily: 1, weekly: 0, monthly: 0 });
    expect(keep).toEqual(new Set(["web-0", "n2-web-0"]));
  });

  it("combines daily, weekly and monthly buckets per machine", () => {
    const items = daily("web", 30);
    const keep = selectRetainedBackups(items, { daily: 2, weekly: 2, monthly: 1 });
    // 2 newest days + newest backup of 2 distinct weeks (one already kept) + month.
    expect(keep.has("web-0")).toBe(true);
    expect(keep.has("web-1")).toBe(true);
    expect(keep.size).toBeGreaterThanOrEqual(3);
    expect(keep.size).toBeLessThanOrEqual(5);
  });

  it("never prunes a machine's newest backup, nor undated items", () => {
    const items = [...daily("web", 3), { id: "odd", resource_type: "lxc", resource_name: "ct", source_node: "n1", created_at: "not a date" }];
    const keep = selectRetainedBackups(items, { daily: 0, weekly: 0, monthly: 0 });
    expect(keep).toEqual(new Set(["web-0", "odd"]));
  });
});
