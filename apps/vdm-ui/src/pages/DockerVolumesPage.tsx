import { useState } from "react";
import { tr, trn } from "@/lib/i18n";
import { Select } from "@/components/ui/Select";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "@/api/client";
import type { VdmDockerVolume, VdmNode } from "@/types/vdm";
import { useVdmAuth } from "@/hooks/useVdmAuth";
import { useConfirm } from "@/hooks/useDialog";
import { PageHeader, Spinner } from "@/components/ui/page";
import { Plus, Trash2 } from "lucide-react";

export default function DockerVolumesPage() {
  const qc = useQueryClient();
  const { isAdmin } = useVdmAuth();
  const { confirm, dialog: confirmDialog } = useConfirm();
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState("");
  const [formNode, setFormNode] = useState("");
  const [formName, setFormName] = useState("");
  const [formDriver, setFormDriver] = useState("local");

  const nodesQuery = useQuery<VdmNode[]>({ queryKey: ["vdm-nodes"], queryFn: () => api.get("/api/vdm/nodes") });
  const volumesQuery = useQuery<VdmDockerVolume[]>({
    queryKey: ["vdm-volumes"],
    queryFn: () => api.get("/api/vdm/docker/volumes"),
    refetchInterval: 15_000,
  });

  const createMut = useMutation({
    mutationFn: () => api.post(`/api/vdm/docker/volumes/${encodeURIComponent(nameNode())}`, { name: formName, driver: formDriver }),
    onSuccess: () => {
      setCreating(false);
      setFormName("");
      setFormDriver("local");
      qc.invalidateQueries({ queryKey: ["vdm-volumes"] });
    },
    onError: (err: Error) => setError(err.message),
  });

  const removeMut = useMutation({
    mutationFn: ({ node, name }: { node: string; name: string }) =>
      api.delete(`/api/vdm/docker/volumes/${encodeURIComponent(node)}/${encodeURIComponent(name)}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["vdm-volumes"] }),
    onError: (err: Error) => setError(err.message),
  });

  // Never a node picked silently: the list shows "Select node…" until one is chosen.
  function nameNode() {
    return formNode;
  }

  function createDisabled() {
    return createMut.isPending || !formName || !nameNode();
  }

  const volumes = volumesQuery.data ?? [];
  const nodes = nodesQuery.data ?? [];

  return (
    <div className="space-y-4">
      <PageHeader title={tr("Docker volumes")} detail={trn(volumes.length, "{{count}} volume on the nodes", "{{count}} volumes on the nodes")}>
        {isAdmin && <button className="vdm-btn-primary" onClick={() => { setError(""); setCreating(true); }}><Plus className="h-4 w-4" />{tr("New volume")}</button>}
      </PageHeader>

      {error && <div className="rounded-lg border border-vdm-danger/40 bg-vdm-danger/10 px-3 py-2 text-sm text-vdm-danger">{error}</div>}

      {creating && (
        <div className="vdm-card p-4 space-y-3">
          <h2 className="text-sm font-semibold text-vdm-text">{tr("New volume")}</h2>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <Select aria-label={tr("Node")} className="vdm-input" value={formNode} onChange={(e) => setFormNode(e.target.value)}>
              <option value="">{tr("Select node…")}</option>
              {nodes.filter((n) => n.status === "online").map((n) => <option key={n.name} value={n.name}>{n.displayName}</option>)}
            </Select>
            <input className="vdm-input font-mono" placeholder={tr("volume name")} value={formName} onChange={(e) => setFormName(e.target.value)} />
            <input className="vdm-input font-mono" placeholder={tr("driver (local)")} value={formDriver} onChange={(e) => setFormDriver(e.target.value)} />
          </div>
          <div className="flex gap-2">
            <button className="vdm-btn-primary text-xs" disabled={createDisabled()} onClick={() => { setError(""); createMut.mutate(); }}>{createMut.isPending ? tr("Creating…") : tr("Create")}</button>
            <button className="vdm-btn-ghost text-xs" onClick={() => setCreating(false)}>{tr("Cancel")}</button>
          </div>
        </div>
      )}

      <div className="vdm-card overflow-x-auto">
        <table className="vdm-table vdm-table-stack">
          <thead>
            <tr><th>{tr("Name")}</th><th>{tr("Node")}</th><th>{tr("Driver")}</th><th>{tr("Mountpoint")}</th><th /></tr>
          </thead>
          <tbody>
            {volumesQuery.isLoading ? (
              <tr><td colSpan={5} className="text-center py-8"><Spinner className="mx-auto h-6 w-6" /></td></tr>
            ) : volumes.length === 0 ? (
              <tr><td colSpan={5} className="text-center py-8 text-vdm-textMuted">{volumesQuery.isError ? <span className="text-vdm-danger">{volumesQuery.error.message}</span> : tr("No volumes found")}</td></tr>
            ) : volumes.map((v) => (
              <tr key={`${v.nodeName}:${v.name}`} className="hover:bg-vdm-bg/40 transition-colors">
                <td data-cell="title" className="font-mono text-xs text-vdm-text break-all">{v.name}</td>
                <td data-label={tr("Node")} className="text-sm text-vdm-textMuted">{v.nodeName}</td>
                <td data-label={tr("Driver")} className="text-xs">{v.driver}</td>
                <td data-label={tr("Mountpoint")} className="font-mono text-xs text-vdm-textMuted sm:truncate sm:max-w-56 max-sm:break-all" title={v.mountpoint}>{v.mountpoint || "—"}</td>
                <td data-cell="actions" className="text-right">
                  {isAdmin && <button className="icon-btn hover:!text-vdm-danger" aria-label={tr("Delete {{name}}", { name: v.name })} disabled={removeMut.isPending} onClick={async () => { if (await confirm({ title: tr("Delete volume {{name}}?", { name: v.name }), message: tr("Everything in the volume {{name}} of node {{nodeName}} is permanently lost.", { name: v.name, nodeName: v.nodeName }), confirmLabel: tr("Delete") })) { setError(""); removeMut.mutate({ node: v.nodeName, name: v.name }); } }}><Trash2 className="h-4 w-4" /></button>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {confirmDialog}
    </div>
  );
}
