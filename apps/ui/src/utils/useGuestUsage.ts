import { useQuery } from "@tanstack/react-query";
import { apiGet } from "../api/client";
import { machineApiPath } from "./machineActions";
import { useAuth, type ResourceType } from "./useAuth";

export interface GuestUsage { cpu: number; mem: number }
interface OverviewRow { id?: string; name: string; cpuPercent: number; memPercent: number }
interface Overview { qemu: OverviewRow[]; lxc: OverviewRow[]; docker: OverviewRow[] }

const REFRESH_MS = 10_000;

/** CPU and memory of every guest of this node, in one request. */
export function useGuestUsage() {
  const { capabilities } = useAuth();
  const allowed = !!capabilities?.sections.dashboard;
  const { data, isPending } = useQuery({
    queryKey: ["system", "guests-overview"],
    queryFn: () => apiGet<Overview>("/api/system/guests-overview"),
    refetchInterval: REFRESH_MS,
    enabled: allowed,
  });
  return {
    pending: allowed && isPending,
    find(type: ResourceType, key: string): GuestUsage | undefined {
      const rows = type === "vm" ? data?.qemu : data?.[type];
      const row = rows?.find((entry) => (type === "docker" ? entry.id : entry.name) === key);
      return row && { cpu: row.cpuPercent, mem: row.memPercent };
    },
  };
}

/** Same figures for one guest: the overview knows neither the guests of other
 *  nodes nor accounts without the dashboard. */
export function useSingleGuestUsage(type: ResourceType, key: string, enabled: boolean): GuestUsage | undefined {
  const { data } = useQuery({
    queryKey: [type, key, "stats", "list"],
    queryFn: () => apiGet<Record<string, number | undefined>>(`${machineApiPath(type, key)}/stats`),
    refetchInterval: REFRESH_MS,
    enabled,
  });
  if (!data) return undefined;
  const mem = data.memPercent ?? (data.memTotalBytes ? ((data.memUsedBytes ?? 0) / data.memTotalBytes) * 100 : 0);
  return { cpu: data.cpuPercent ?? 0, mem };
}
