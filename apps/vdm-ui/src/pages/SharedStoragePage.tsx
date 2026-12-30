import { useNavigate, useParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link2, Trash2 } from "lucide-react";
import { api } from "@/api/client";
import { mountLook } from "@/components/MountChips";
import { StorageFiles } from "@/components/StorageFiles";
import { SpaceBar } from "@/components/ui/Meter";
import { Empty, Loading, PageHeader, SectionTitle } from "@/components/ui/page";
import { useStorageOverview } from "@/hooks/useDatacenter";
import { useConfirm } from "@/hooks/useDialog";
import { useVdmAuth } from "@/hooks/useVdmAuth";
import { tr } from "@/lib/i18n";
import { mountCount, storageTypeLabel } from "@/lib/storage";
import { mountFailureMessage, type StorageMountResult } from "@/lib/storageMountResults";
import type { VdmSharedStorage, VdmStorageContentItem } from "@/types/vdm";

function SharedStorage({ name }: { name: string }) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { isAdmin } = useVdmAuth();
  const { confirm, dialog } = useConfirm();
  const overview = useStorageOverview();
  const settings = useQuery<VdmSharedStorage[]>({ queryKey: ["vdm-storage"], queryFn: () => api.get("/api/vdm/storage") });
  const path = `/api/vdm/storage/${encodeURIComponent(name)}`;
  const files = useQuery<VdmStorageContentItem[]>({ queryKey: ["vdm-storage-content", name], queryFn: () => api.get(`${path}/content`), refetchInterval: 30_000 });
  const refresh = () => Promise.all([["vdm-storage-overview"], ["vdm-storage-content", name]].map((queryKey) => qc.invalidateQueries({ queryKey })));

  /** One node, or all of them. */
  const mount = useMutation({
    mutationFn: async (node: string | null) => {
      if (node) { await api.post(`${path}/mount/${encodeURIComponent(node)}`); return null; }
      return mountFailureMessage(await api.post<StorageMountResult[]>(`${path}/mount`));
    },
    onSettled: refresh,
  });
  const remove = useMutation({
    mutationFn: () => api.delete(path),
    onSuccess: async () => {
      navigate("/storage", { replace: true });
      await Promise.all([["vdm-storage"], ["vdm-storage-overview"]].map((queryKey) => qc.invalidateQueries({ queryKey })));
    },
  });

  const share = overview.data?.shared?.find((candidate) => candidate.name === name);
  if (!share) return overview.isLoading ? <Loading /> : <Empty title={overview.error?.message ?? tr("This storage does not exist")} />;
  const config = settings.data?.find?.((candidate) => candidate.name === name);
  const { mounted, total } = mountCount(share);
  const failure = mount.error?.message ?? mount.data;
  const facts: Array<[string, string | null | undefined]> = [
    [tr("Internal name"), share.name],
    [tr("Source"), config?.type === "s3" ? config.s3Bucket : share.source],
    [tr("Endpoint"), config?.type === "s3" ? config.s3Endpoint || "AWS S3" : null],
    [tr("Region"), config?.s3Region],
    [tr("Protocol version"), config?.smbVersion ?? config?.nfsVersion],
    [tr("User"), config?.smbUsername],
    [tr("Domain"), config?.smbDomain],
    [tr("Mounted on the nodes at"), config?.localMountPath],
    [tr("Notes"), config?.notes],
  ];

  return (
    <div className="space-y-6">
      <PageHeader
        parent={{ to: "/storage", label: tr("Shared storage") }}
        title={share.displayName}
        badge={<><span className="pill-gray">{storageTypeLabel(share.type)}</span>{!share.enabled && <span className="pill-yellow">{tr("Disabled")}</span>}</>}
        detail={tr("Nodes that have it mounted: {{mounted}} of {{total}}", { mounted, total })}
      >
        {isAdmin && (
          <button type="button" className="vdm-btn-danger" disabled={remove.isPending} onClick={async () => {
            if (await confirm({
              title: tr("Remove storage {{name}}?", { name: share.displayName }),
              message: tr("It is forgotten here only: its files are kept, and the nodes that have it mounted keep it mounted."),
              confirmLabel: tr("Remove"),
            })) remove.mutate();
          }}><Trash2 className="h-4 w-4" />{tr("Remove")}</button>
        )}
      </PageHeader>

      <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
        <section>
          <SectionTitle action={isAdmin && share.mounts.length > 0 && (
            <button type="button" className="vdm-btn-ghost text-xs" disabled={mount.isPending} onClick={() => mount.mutate(null)}><Link2 className="h-3.5 w-3.5" />{mount.isPending && mount.variables === null ? tr("Mounting…") : tr("Mount on every node")}</button>
          )}>{tr("Nodes")}</SectionTitle>
          <div className="vdm-card divide-y divide-surface-600">
            {share.mounts.length === 0 && <Empty title={tr("No nodes registered yet")} />}
            {share.mounts.map((item) => {
              const { icon: Icon, tone, label } = mountLook(item.state);
              return (
                <div key={item.node} className="flex items-center gap-3 px-4 py-2.5 text-sm">
                  <Icon className={`h-4 w-4 shrink-0 ${tone}`} />
                  <span className="min-w-0 flex-1 truncate text-text-100">{item.nodeDisplayName}</span>
                  <span className="text-xs text-text-500">{label}</span>
                  {isAdmin && !item.mounted && item.state !== "unknown" && (
                    <button type="button" className="vdm-btn-secondary text-xs" disabled={mount.isPending} onClick={() => mount.mutate(item.node)}>{mount.isPending && mount.variables === item.node ? tr("Mounting…") : tr("Mount")}</button>
                  )}
                </div>
              );
            })}
          </div>
          {failure && <p role="alert" className="mt-2 whitespace-pre-wrap text-xs text-vdm-danger [overflow-wrap:anywhere]">{failure}</p>}
        </section>
        <section>
          <SectionTitle>{tr("Space and settings")}</SectionTitle>
          <div className="vdm-card space-y-4 p-4">
            {share.usage ? <SpaceBar usage={share.usage} label={share.displayName} /> : <p className="text-xs text-text-500">{share.type === "s3" ? tr("An object store has no size limit to show.") : tr("Its size is known once a node has it mounted.")}</p>}
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-6 gap-y-2 text-sm">
              {facts.filter(([, value]) => value).map(([label, value]) => (
                <div key={label} className="contents"><dt className="text-text-500">{label}</dt><dd className="text-text-200 [overflow-wrap:anywhere]">{value}</dd></div>
              ))}
            </dl>
          </div>
        </section>
      </div>

      <section>
        <SectionTitle>{tr("Files")}</SectionTitle>
        <div className="vdm-card"><StorageFiles items={files.data} isLoading={files.isLoading} error={files.error} /></div>
      </section>
      {dialog}
    </div>
  );
}

export default function SharedStoragePage() {
  const { name = "" } = useParams();
  return <SharedStorage key={name} name={name} />;
}
