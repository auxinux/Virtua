import { useQuery, type QueryClient, useQueryClient } from "@tanstack/react-query";
import type { SystemStats } from "@auxinux/shared";
import { apiGet } from "../api/client";

const KEEP = 60; // samples, 5 minutes

export interface HostSample { at: number; cpu: number; mem: number; disk: number; rx: number; tx: number }
export type HostStats = SystemStats & { memPercent: number; diskPercent: number; history: HostSample[] };

const percent = (used: number, total: number) => (total > 0 ? (used / total) * 100 : 0);

async function fetchHostStats(qc: QueryClient): Promise<HostStats> {
  const stats = await apiGet<SystemStats>("/api/system/stats");
  const before = qc.getQueryData<HostStats>(["system", "stats"]);
  const at = Date.now();
  // The host reports byte counters only: the rate is worked out between two samples.
  const last = before?.history.at(-1);
  const seconds = last ? (at - last.at) / 1000 : 0;
  const rate = (now: number, then: number | undefined) => (seconds > 0 && seconds < 60 && then !== undefined && now >= then ? (now - then) / seconds : 0);
  const rxRate = rate(stats.network.rxBytes, before?.network.rxBytes);
  const txRate = rate(stats.network.txBytes, before?.network.txBytes);
  const memPercent = percent(stats.mem.used, stats.mem.total);
  const diskPercent = percent(stats.disk.used, stats.disk.total);
  const sample = { at, cpu: stats.cpuUsage, mem: memPercent, disk: diskPercent, rx: rxRate, tx: txRate };
  return {
    ...stats,
    network: { ...stats.network, rxRate, txRate },
    memPercent,
    diskPercent,
    history: [...(before?.history ?? []), sample].slice(-KEEP),
  };
}

/** Host load, polled once for the top bar and the pages, with its recent history. */
export function useHostStats() {
  const qc = useQueryClient();
  return useQuery<HostStats>({ queryKey: ["system", "stats"], queryFn: () => fetchHostStats(qc), refetchInterval: 5_000 });
}
