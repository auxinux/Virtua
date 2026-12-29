export interface ReconcileNode {
  name: string;
  status: string;
}

export interface ReconcileStorage {
  name: string;
  enabled: number | boolean;
}

export interface StorageMountFailure {
  node: string;
  storage: string;
  error: string;
}

/**
 * Reconcile storages sequentially per node (avoids concurrent mount operations
 * on the same host), while processing independent nodes in parallel.
 */
export async function reconcileStorageMounts<N extends ReconcileNode, S extends ReconcileStorage>(
  nodes: N[],
  storages: S[],
  mount: (node: N, storage: S) => Promise<unknown>,
): Promise<{ failures: StorageMountFailure[] }> {
  const eligibleNodes = nodes.filter((node) => node.status !== "offline");
  const enabledStorages = storages.filter((storage) => Boolean(storage.enabled));
  const failures: StorageMountFailure[] = [];

  await Promise.all(eligibleNodes.map(async (node) => {
    for (const storage of enabledStorages) {
      try {
        await mount(node, storage);
      } catch (error) {
        failures.push({
          node: node.name,
          storage: storage.name,
          error: error instanceof Error ? error.message : "Mount failed",
        });
      }
    }
  }));

  return { failures };
}

export interface NodePoolState {
  type?: string;
  mounted?: boolean;
  /** Reported by nodes from 0.9.0. */
  mountIssue?: string;
}

const NETWORK_TYPES = new Set(["nfs", "nfs4", "cifs", "smbfs", "glusterfs", "s3"]);

/**
 * What to do with a pool a node already knows.
 *
 * "wait": the share is mounted and its server does not answer. It resumes by
 * itself when the server is back; removing the pool would force the unmount
 * under the guests whose disks are on it.
 */
export function existingPoolAction(pool: NodePoolState): "use" | "wait" | "remount" {
  if (!NETWORK_TYPES.has(pool.type ?? "") || pool.mounted !== false) return "use";
  const unreachable = pool.mountIssue === "access-timeout" || pool.mountIssue === "access-error";
  return pool.type !== "s3" && unreachable ? "wait" : "remount";
}
