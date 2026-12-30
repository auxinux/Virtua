import { useState } from "react";
import { Link } from "react-router-dom";
import { ChevronRight, Database, Plus } from "lucide-react";
import { AddStorageModal } from "@/components/AddStorageModal";
import { MountChips } from "@/components/MountChips";
import { SpaceBar } from "@/components/ui/Meter";
import { Empty, Loading, PageHeader } from "@/components/ui/page";
import { useStorageOverview } from "@/hooks/useDatacenter";
import { useVdmAuth } from "@/hooks/useVdmAuth";
import { tr } from "@/lib/i18n";
import { storageTypeLabel } from "@/lib/storage";

/** The network storages every node shares: how full, and mounted where. */
export default function StoragePage() {
  const { isAdmin } = useVdmAuth();
  const { data, isLoading, error } = useStorageOverview();
  const [adding, setAdding] = useState(false);
  const shares = data?.shared ?? [];
  return (
    <div className="space-y-4">
      <PageHeader title={tr("Shared storage")} detail={tr("Network storage common to the nodes: migrations and backups go through it.")}>
        {isAdmin && <button type="button" className="vdm-btn-primary" onClick={() => setAdding(true)}><Plus className="h-4 w-4" />{tr("Add a storage")}</button>}
      </PageHeader>
      <div className="vdm-card divide-y divide-surface-600">
        {isLoading ? <Loading /> : shares.length === 0 ? (
          <Empty icon={<Database className="h-8 w-8" />} title={error?.message ?? tr("No shared storage yet. An NFS, SMB, GlusterFS or S3 storage lets machines move between nodes and be backed up.")}>
            {isAdmin && !error && <button type="button" className="vdm-btn-primary" onClick={() => setAdding(true)}>{tr("Add your first storage")}</button>}
          </Empty>
        ) : shares.map((share) => (
          <Link key={share.name} to={`/storage/${encodeURIComponent(share.name)}`} className="group grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-6 gap-y-3 px-4 py-4 hover:bg-surface-600/40 lg:grid-cols-[minmax(0,1fr)_16rem_minmax(0,1fr)_auto]">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium text-text-100 group-hover:text-accent-blue-light">{share.displayName}</span>
                <span className="pill-gray">{storageTypeLabel(share.type)}</span>
                {!share.enabled && <span className="pill-yellow">{tr("Disabled")}</span>}
              </div>
              <div className="mt-1 truncate font-mono text-xs text-text-500">{share.source || share.name}</div>
            </div>
            <div className="max-lg:order-1 max-lg:col-span-2"><SpaceBar usage={share.usage} label={share.displayName} /></div>
            <div className="max-lg:order-2 max-lg:col-span-2"><MountChips mounts={share.mounts} /></div>
            <ChevronRight className="h-4 w-4 text-text-500" />
          </Link>
        ))}
      </div>
      {error && shares.length > 0 && <p role="status" className="text-xs text-vdm-warning">{error.message}</p>}
      {adding && <AddStorageModal onClose={() => setAdding(false)} />}
    </div>
  );
}
