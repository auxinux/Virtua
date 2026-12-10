import { parseDbTimestamp } from "./security.js";

export interface RetentionItem {
  id: string;
  resource_type: string;
  resource_name: string;
  source_node: string;
  created_at: string;
}

export interface RetentionPolicy {
  daily: number;
  weekly: number;
  monthly: number;
}

export function retentionBucket(date: Date, kind: "daily" | "weekly" | "monthly"): string {
  if (kind === "daily") return date.toISOString().slice(0, 10);
  if (kind === "monthly") return date.toISOString().slice(0, 7);
  const firstDay = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  const week = Math.ceil((((date.getTime() - firstDay.getTime()) / 86_400_000) + firstDay.getUTCDay() + 1) / 7);
  return `${date.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

/** The machine a backup belongs to: VM and container names are unique per node. */
export function retentionMachineKey(item: Pick<RetentionItem, "resource_type" | "resource_name" | "source_node">): string {
  return `${item.resource_type}\u0000${item.source_node}\u0000${item.resource_name}`;
}

/**
 * Ids of the backups a repository keeps. The daily/weekly/monthly counts apply
 * to each machine separately: computed over the whole repository, three VMs in
 * a "7 days" repository left only the most recent VM's backups alive.
 * Items whose date cannot be read, and each machine's newest backup, are
 * always kept.
 */
export function selectRetainedBackups(items: RetentionItem[], policy: RetentionPolicy): Set<string> {
  const keep = new Set<string>();
  const byMachine = new Map<string, Array<{ id: string; at: number }>>();
  for (const item of items) {
    const at = parseDbTimestamp(item.created_at);
    if (!Number.isFinite(at)) { keep.add(item.id); continue; }
    const key = retentionMachineKey(item);
    const list = byMachine.get(key) ?? [];
    list.push({ id: item.id, at });
    byMachine.set(key, list);
  }
  for (const list of byMachine.values()) {
    list.sort((a, b) => b.at - a.at);
    // A machine's newest backup is never pruned, whatever the counts say.
    if (list[0]) keep.add(list[0].id);
    for (const [kind, limit] of [["daily", policy.daily], ["weekly", policy.weekly], ["monthly", policy.monthly]] as const) {
      const buckets = new Set<string>();
      for (const entry of list) {
        if (buckets.size >= limit) break;
        const bucket = retentionBucket(new Date(entry.at), kind);
        if (buckets.has(bucket)) continue;
        buckets.add(bucket);
        keep.add(entry.id);
      }
    }
  }
  return keep;
}
