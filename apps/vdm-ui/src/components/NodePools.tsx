import { useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, HardDrive } from "lucide-react";
import { api } from "@/api/client";
import { StorageFiles } from "@/components/StorageFiles";
import { SpaceBar } from "@/components/ui/Meter";
import { Empty } from "@/components/ui/page";
import { useConfirm } from "@/hooks/useDialog";
import { useVdmAuth } from "@/hooks/useVdmAuth";
import { tr } from "@/lib/i18n";
import { storageTypeLabel } from "@/lib/storage";
import type { VdmNodePool, VdmNodeStorage, VdmStorageContentItem } from "@/types/vdm";

function PoolFiles({ node, pool }: { node: string; pool: string }) {
  const { isAdmin } = useVdmAuth();
  const qc = useQueryClient();
  const { confirm, dialog } = useConfirm();
  const path = `/api/vdm/nodes/${encodeURIComponent(node)}/storage/${encodeURIComponent(pool)}/content`;
  const query = useQuery<VdmStorageContentItem[]>({ queryKey: ["vdm-node-pool-content", node, pool], queryFn: () => api.get(path), refetchInterval: 30_000 });
  const remove = useMutation({
    mutationFn: (itemPath: string) => api.post(`${path}/delete`, { itemPath }),
    onSuccess: () => Promise.all([["vdm-node-pool-content", node, pool], ["vdm-storage-overview"]].map((queryKey) => qc.invalidateQueries({ queryKey }))),
  });
  const onDelete = async (item: VdmStorageContentItem) => {
    if (await confirm({
      title: tr("Delete {{name}}?", { name: item.name }),
      message: tr("This file is permanently removed from storage {{pool}} of node {{node}}.", { pool, node }),
      confirmLabel: tr("Delete"),
    })) remove.mutate(item.path);
  };
  return (
    <div className="border-t border-surface-600 bg-surface-800/60">
      <StorageFiles items={query.data} isLoading={query.isLoading} error={query.error} onDelete={isAdmin ? onDelete : undefined} deleting={remove.isPending} />
      {dialog}
    </div>
  );
}

function PoolRow({ node, pool, silent }: { node: string; pool: VdmNodePool; silent: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button type="button" aria-expanded={open} disabled={silent} onClick={() => setOpen((v) => !v)} className="grid w-full grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 px-4 py-3 text-left hover:bg-surface-600/40 disabled:cursor-default disabled:hover:bg-transparent sm:grid-cols-[auto_minmax(0,1fr)_minmax(9rem,16rem)_auto]">
        <HardDrive className="h-4 w-4 text-text-500" />
        <span className="min-w-0">
          <span className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-text-100">{pool.name}</span>
            <span className="pill-gray">{storageTypeLabel(pool.type)}</span>
            {pool.shared && <span className="pill-blue">{tr("Shared")}</span>}
            {pool.mounted === false && <span className="pill-red">{tr("Not mounted")}</span>}
          </span>
          <span className="block truncate font-mono text-xs text-text-500">{pool.path}</span>
        </span>
        <span className="max-sm:order-last max-sm:col-span-3"><SpaceBar usage={pool.usage} label={pool.name} /></span>
        <ChevronRight className={`h-4 w-4 text-text-500 transition-transform ${open ? "rotate-90" : ""} ${silent ? "invisible" : ""}`} />
      </button>
      {open && <PoolFiles node={node} pool={pool.name} />}
    </div>
  );
}

/** Storages of one node, each opening on its files. */
export function NodePools({ storage, withoutShared = false }: { storage: VdmNodeStorage; withoutShared?: boolean }) {
  const pools = withoutShared ? storage.pools.filter((pool) => !pool.shared) : storage.pools;
  if (pools.length === 0) return <div className="vdm-card"><Empty title={storage.error ?? tr("No storage on this node")} /></div>;
  return (
    <div className="vdm-card divide-y divide-surface-600 overflow-hidden">
      {pools.map((pool) => <PoolRow key={pool.name} node={storage.name} pool={pool} silent={storage.stale} />)}
      {!withoutShared && pools.some((pool) => pool.shared) && (
        <p className="px-4 py-2.5 text-xs text-text-500">{tr("Shared storages are managed for all nodes at once:")} <Link to="/storage" className="text-accent-blue-light hover:underline">{tr("Shared storage")}</Link></p>
      )}
    </div>
  );
}
