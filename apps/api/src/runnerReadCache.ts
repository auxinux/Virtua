import type { RunnerProgress } from "./runnerClient.js";

export type RunnerCall = <T = unknown>(action: string, params?: unknown, timeoutMs?: number, onProgress?: (p: RunnerProgress) => void) => Promise<T>;

/**
 * Polled reads worth sharing, with how long an answer may be reused. Every open
 * tab, Desktop client and VDM poll asks for the same listings; each one costs
 * the runner a virsh/lxc/docker round trip.
 *
 * Only the runner's raw answer is shared. It carries no user context: callers
 * apply the RBAC filter themselves, on every request.
 */
const CACHED_READS: Record<string, number> = {
  qemu_vms: 2_000,
  lxc_containers: 2_000,
  docker_containers: 2_000,
  qemu_stats: 1_500,
  lxc_stats: 1_500,
  docker_stats: 1_500,
  system_stats: 1_500,
  system_info: 5_000,
  storage_pool_df: 5_000,
};

/** Reads that change nothing: they leave the shared answers valid. Anything else drops them. */
const PLAIN_READS = new Set([
  "qemu_info", "qemu_logs", "qemu_snapshot_list", "qemu_stop_reason", "qemu_rdp_console_info", "qemu_bases_list",
  "lxc_info", "lxc_logs", "lxc_templates", "lxc_snapshot_list", "lxc_net_list", "lxc_rootfs_permission_audit",
  "docker_inspect", "docker_images", "docker_volumes", "docker_networks", "docker_container_networks", "docker_logs",
  "docker_search", "docker_hub_detail", "docker_compose_list", "docker_compose_ps", "docker_compose_logs", "docker_compose_config",
  "system_services", "system_updates", "system_usb_devices", "system_gpu_devices", "system_reboot_safety", "system_ping", "system_ssh_status",
  "storage_pool_alive", "storage_mounts_list", "storage_disks_list", "storage_raid_list", "storage_raid_detail",
  "network_bridges_list", "network_nat_list", "network_interfaces_list", "network_firewall_status", "network_firewall_bans",
  "virtuaos_status", "pbs_status", "pbs_validate", "pbs_list_snapshots", "pbs_inspect",
]);

const MAX_ENTRIES = 1_000;

interface Entry {
  promise: Promise<unknown>;
  /** 0 while the call is in flight. */
  expires: number;
}

/**
 * Coalesce concurrent identical reads and reuse their answer for a moment.
 * Any other action (start, create, delete…) drops everything both when it is
 * sent and when it ends: a listing taken before or during a change is never
 * served after it.
 */
export function createCachedRunner(raw: RunnerCall, now: () => number = () => Date.now()): { call: RunnerCall; fresh: RunnerCall } {
  const entries = new Map<string, Entry>();

  function store(action: string, params: unknown, timeoutMs?: number): Promise<unknown> {
    const key = `${action}\0${JSON.stringify(params ?? {})}`;
    if (entries.size >= MAX_ENTRIES) {
      const t = now();
      for (const [k, e] of entries) if (e.expires && e.expires <= t) entries.delete(k);
      if (entries.size >= MAX_ENTRIES) entries.clear();
    }
    const entry: Entry = { promise: raw(action, params, timeoutMs), expires: 0 };
    entries.set(key, entry);
    entry.promise.then(
      () => { entry.expires = now() + CACHED_READS[action]; },
      // A failure is reported to the callers already waiting, never kept.
      () => { if (entries.get(key) === entry) entries.delete(key); },
    );
    return entry.promise;
  }

  const call = (async (action, params, timeoutMs, onProgress) => {
    if (action in CACHED_READS) {
      const entry = entries.get(`${action}\0${JSON.stringify(params ?? {})}`);
      const shared = entry && (entry.expires === 0 || entry.expires > now()) ? entry.promise : store(action, params, timeoutMs);
      // Each caller gets its own copy: several decorate the rows in place.
      return structuredClone(await shared);
    }
    if (PLAIN_READS.has(action)) return raw(action, params, timeoutMs, onProgress);
    entries.clear();
    try {
      return await raw(action, params, timeoutMs, onProgress);
    } finally {
      entries.clear();
    }
  }) as RunnerCall;

  /** Ask the runner now (the answer is then shared like any other). */
  const fresh = (async (action, params, timeoutMs, onProgress) =>
    action in CACHED_READS ? structuredClone(await store(action, params, timeoutMs)) : call(action, params, timeoutMs, onProgress)) as RunnerCall;

  return { call, fresh };
}
