/** Capacity and mount state of every storage of the datacenter, node by node. */

export interface PoolRow {
  name: string;
  type?: string;
  path?: string;
  totalBytes?: number;
  usedBytes?: number;
  freeBytes?: number;
  mounted?: boolean;
  mountIssue?: string;
}

export interface NodePools {
  name: string;
  displayName: string;
  status: string;
  stale: boolean;
  /** Null when the node never answered. */
  pools: PoolRow[] | null;
  error?: string;
}

export interface SharedRow { name: string; displayName: string; type: string; source: string; enabled: boolean }

interface Usage { totalBytes: number; usedBytes: number; freeBytes: number }

const byName = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

/** An object store has no size of its own: what the mount reports is invented. */
const hasCapacity = (type: string | undefined) => type !== "s3";

function usageOf(pool: PoolRow, type = pool.type): Usage | null {
  const total = Number(pool.totalBytes) || 0;
  if (pool.mounted === false || total <= 0 || !hasCapacity(type)) return null;
  const used = Math.min(total, Math.max(0, Number(pool.usedBytes) || 0));
  return { totalBytes: total, usedBytes: used, freeBytes: Math.max(0, Number(pool.freeBytes) || 0) };
}

/** Two folders of one disk report the same figures: counted once. */
function sumOnce(usages: Array<Usage | null>): Usage {
  const seen = new Set<string>();
  const sum: Usage = { totalBytes: 0, usedBytes: 0, freeBytes: 0 };
  for (const usage of usages) {
    if (!usage) continue;
    const key = `${usage.totalBytes}:${usage.usedBytes}:${usage.freeBytes}`;
    if (seen.has(key)) continue;
    seen.add(key);
    sum.totalBytes += usage.totalBytes;
    sum.usedBytes += usage.usedBytes;
    sum.freeBytes += usage.freeBytes;
  }
  return sum;
}

export function buildStorageOverview(nodes: NodePools[], shared: SharedRow[]) {
  const sharedNames = new Set(shared.map((storage) => storage.name));
  return {
    nodes: nodes.map((node) => {
      const pools = (node.pools ?? []).map((pool) => ({
        name: pool.name,
        type: pool.type ?? "directory",
        path: pool.path ?? "",
        // Absent when an older node does not say.
        ...(pool.mounted === undefined ? {} : { mounted: pool.mounted }),
        shared: sharedNames.has(pool.name),
        usage: usageOf(pool),
      })).sort((a, b) => byName.compare(a.name, b.name));
      return {
        name: node.name,
        displayName: node.displayName,
        status: node.status,
        stale: node.stale,
        ...(node.pools === null ? { error: node.error ?? "No answer from this node" } : {}),
        local: sumOnce(pools.filter((pool) => !pool.shared).map((pool) => pool.usage)),
        pools,
      };
    }),
    shared: shared.map((storage) => {
      const mounts = nodes.map((node) => {
        const pool = node.pools?.find((candidate) => candidate.name === storage.name);
        const base = { node: node.name, nodeDisplayName: node.displayName };
        if (node.status === "offline" || node.pools === null || node.stale) return { ...base, mounted: false, state: "unknown" as const, error: "Node offline" };
        if (!pool) return { ...base, mounted: false, state: "absent" as const, error: "Pool not registered on node" };
        return pool.mounted === false
          ? { ...base, mounted: false, state: "down" as const, error: pool.mountIssue ?? "Not mounted" }
          : { ...base, mounted: true, state: "mounted" as const, error: null };
      });
      // Every node sees the same share: the first one that has it says how full it is.
      let usage: Usage | null = null;
      for (const node of nodes) {
        const pool = node.stale ? undefined : node.pools?.find((candidate) => candidate.name === storage.name);
        usage = pool ? usageOf(pool, storage.type) : null;
        if (usage) break;
      }
      return { name: storage.name, displayName: storage.displayName, type: storage.type, source: storage.source, enabled: storage.enabled, usage, mounts };
    }),
  };
}
