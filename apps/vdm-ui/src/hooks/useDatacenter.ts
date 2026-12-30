import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/api/client";
import { buildAllResourceRows, inFixedOrder, isUp, type AllResourceRow } from "@/lib/allResources";
import { percentOf } from "@/lib/format";
import type { VdmDocker, VdmLxc, VdmNode, VdmNodeSummary, VdmStorageOverview, VdmSummary, VdmUsage, VdmVm } from "@/types/vdm";

const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const list = <T,>(value: T[] | undefined): T[] => (Array.isArray(value) ? value : []);

const inNodeOrder = (a: VdmNodeSummary, b: VdmNodeSummary) => byName.compare(a.node.displayName, b.node.displayName) || byName.compare(a.node.name, b.node.name);

/** Every node, always in the order of its displayed name. */
export function useNodes() {
  const query = useQuery<VdmNode[]>({ queryKey: ["vdm-nodes"], queryFn: () => api.get("/api/vdm/nodes"), refetchInterval: 30_000 });
  const nodes = useMemo(() => [...list(query.data)].sort((a, b) => byName.compare(a.displayName, b.displayName) || byName.compare(a.name, b.name)), [query.data]);
  return { query, nodes };
}

/** Every machine of every node, in one list that keeps its order from one refresh to the next. */
export function useMachines() {
  const vms = useQuery<VdmVm[]>({ queryKey: ["vdm-vms-all"], queryFn: () => api.get("/api/vdm/vms"), refetchInterval: 15_000 });
  const lxc = useQuery<VdmLxc[]>({ queryKey: ["vdm-lxc-all"], queryFn: () => api.get("/api/vdm/lxc"), refetchInterval: 15_000 });
  const docker = useQuery<VdmDocker[]>({ queryKey: ["vdm-docker-all"], queryFn: () => api.get("/api/vdm/docker"), refetchInterval: 15_000 });
  const rows = useMemo(() => buildAllResourceRows(list(vms.data), list(lxc.data), list(docker.data)).sort(inFixedOrder), [vms.data, lxc.data, docker.data]);
  const byNode = useMemo(() => {
    const map = new Map<string, AllResourceRow[]>();
    for (const row of rows) map.set(row.nodeName, [...(map.get(row.nodeName) ?? []), row]);
    return map;
  }, [rows]);
  const all = [vms, lxc, docker];
  return {
    rows,
    byNode,
    isLoading: all.some((query) => query.isLoading),
    /** Why a kind of machine is missing altogether. */
    error: all.find((query) => query.isError && !query.data)?.error ?? null,
  };
}

export function countUp(rows: AllResourceRow[] | undefined): { up: number; total: number } {
  return { up: rows?.filter(isUp).length ?? 0, total: rows?.length ?? 0 };
}

const sorted = (summary: VdmSummary): VdmSummary => ({ ...summary, nodes: [...list(summary.nodes)].sort(inNodeOrder) });

/** Figures of the nodes, in the same order as the nodes themselves. */
export function useSummary() {
  return useQuery<VdmSummary>({ queryKey: ["vdm-summary"], queryFn: () => api.get("/api/vdm/summary"), refetchInterval: 15_000, select: sorted });
}

const inOrder = (storage: VdmStorageOverview): VdmStorageOverview => ({
  nodes: [...list(storage.nodes)].sort((a, b) => byName.compare(a.displayName, b.displayName) || byName.compare(a.name, b.name)),
  shared: list(storage.shared).map((share) => ({ ...share, mounts: [...share.mounts].sort((a, b) => byName.compare(a.nodeDisplayName, b.nodeDisplayName) || byName.compare(a.node, b.node)) })),
});

export function useStorageOverview() {
  return useQuery<VdmStorageOverview>({
    queryKey: ["vdm-storage-overview"],
    queryFn: () => api.get("/api/vdm/storage-overview"),
    select: inOrder,
    refetchInterval: 30_000,
  });
}

/** What a node reports as its load; nothing when it only has old figures. */
export function nodeLoad(summary: VdmNodeSummary | undefined): { cpu: number | null; memory: number | null } {
  if (!summary?.systemStats || !summary.systemInfo?.memoryTotal) return { cpu: null, memory: null };
  return { cpu: summary.systemStats.cpuUsagePercent, memory: percentOf(summary.systemStats.memoryUsedBytes, summary.systemInfo.memoryTotal) };
}

export interface DatacenterTotals {
  cores: number;
  /** Load of the answering nodes, each weighing as many cores as it has. */
  cpu: number | null;
  memory: VdmUsage;
  storage: VdmUsage;
}

/** Nodes that do not answer are left out: old figures would pass for the present ones. */
export function datacenterTotals(summary: VdmSummary | undefined, storage: VdmStorageOverview | undefined): DatacenterTotals {
  const live = list(summary?.nodes).filter((node) => !node.stale && node.systemInfo && node.systemStats);
  const cores = live.reduce((sum, node) => sum + node.systemInfo!.cpuCores, 0);
  const memoryTotal = live.reduce((sum, node) => sum + node.systemInfo!.memoryTotal, 0);
  const memoryUsed = live.reduce((sum, node) => sum + node.systemStats!.memoryUsedBytes, 0);
  const spaces = [
    ...list(storage?.nodes).filter((node) => !node.stale).map((node) => node.local),
    ...list(storage?.shared).map((share) => share.usage),
  ].filter((usage): usage is VdmUsage => !!usage);
  const sum = (key: keyof VdmUsage) => spaces.reduce((total, usage) => total + usage[key], 0);
  return {
    cores,
    cpu: cores ? live.reduce((total, node) => total + node.systemStats!.cpuUsagePercent * node.systemInfo!.cpuCores, 0) / cores : null,
    memory: { totalBytes: memoryTotal, usedBytes: memoryUsed, freeBytes: Math.max(0, memoryTotal - memoryUsed) },
    storage: { totalBytes: sum("totalBytes"), usedBytes: sum("usedBytes"), freeBytes: sum("freeBytes") },
  };
}
