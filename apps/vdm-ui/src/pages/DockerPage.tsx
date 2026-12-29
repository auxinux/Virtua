import { useState } from "react";
import { Link } from "react-router-dom";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "@/api/client";
import type { VdmDocker, VdmNode } from "@/types/vdm";
import { CreateResourceModal } from "@/components/CreateResourceModal";
import { useConfirm } from "@/hooks/useDialog";
import { useVdmAuth } from "@/hooks/useVdmAuth";
import { StateChip } from "@/components/ui/StateChip";
import { PowerButtons } from "@/components/PowerButtons";
import { resourceLabel } from "@/lib/resourceLabel";

export default function DockerPage() {
  const qc = useQueryClient();
  const { isAdmin } = useVdmAuth();
  const { confirm, dialog: confirmDialog } = useConfirm();
  const [filterNode, setFilterNode] = useState("all");
  const [search, setSearch] = useState("");
  const [showCreate, setShowCreate] = useState(false);

  const nodesQuery = useQuery<VdmNode[]>({ queryKey: ["vdm-nodes"], queryFn: () => api.get("/api/vdm/nodes") });
  const dockerQuery = useQuery<VdmDocker[]>({
    queryKey: ["vdm-docker-all"],
    queryFn: () => api.get("/api/vdm/docker"),
    refetchInterval: 15_000,
  });

  const deleteMut = useMutation({
    mutationFn: ({ node, id }: { node: string; id: string }) =>
      api.delete(`/api/vdm/docker/${encodeURIComponent(node)}/${encodeURIComponent(id)}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["vdm-docker-all"] }),
  });

  const containers = (dockerQuery.data ?? []).filter((ct) => {
    if (filterNode !== "all" && ct.nodeName !== filterNode) return false;
    const haystack = `${ct.name} ${ct.displayName ?? ""}`.toLowerCase();
    if (search && !haystack.includes(search.toLowerCase())) return false;
    return true;
  });

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div>
          <h1 className="text-lg font-semibold text-vdm-text">Docker Containers</h1>
          <p className="text-sm text-vdm-textMuted">{containers.length} container{containers.length !== 1 ? "s" : ""}</p>
        </div>
        {isAdmin && <button className="vdm-btn-primary" onClick={() => setShowCreate(true)}>+ Create Container</button>}
      </div>
      {showCreate && <CreateResourceModal open onClose={() => setShowCreate(false)} type="docker" />}

      <div className="flex gap-2 flex-wrap">
        <input className="vdm-input w-full sm:w-48" type="search" aria-label="Search by name" placeholder="Search by name…" value={search} onChange={(e) => setSearch(e.target.value)} />
        <select className="vdm-input w-full sm:w-48" aria-label="Node" value={filterNode} onChange={(e) => setFilterNode(e.target.value)}>
          <option value="all">All nodes</option>
          {(nodesQuery.data ?? []).map((n) => <option key={n.name} value={n.name}>{n.displayName}</option>)}
        </select>
      </div>

      <div className="vdm-card overflow-x-auto">
        <table className="vdm-table vdm-table-stack">
          <thead>
            <tr><th>Name</th><th>Node</th><th>Image</th><th>State</th><th>Status</th><th>Actions</th></tr>
          </thead>
          <tbody>
            {dockerQuery.isLoading ? (
              <tr><td colSpan={6} className="text-center py-8"><div className="w-6 h-6 border-2 border-vdm-accent border-t-transparent rounded-full animate-spin mx-auto" /></td></tr>
            ) : containers.length === 0 ? (
              <tr><td colSpan={6} className="text-center py-8 text-vdm-textMuted">{dockerQuery.isError ? <span className="text-vdm-danger">{dockerQuery.error.message}</span> : "No containers found"}</td></tr>
            ) : containers.map((ct) => (
              <tr key={`${ct.nodeName}:${ct.id}`} className="hover:bg-vdm-bg/40 transition-colors">
                <td data-cell="title">
                  <Link to={`/inventory/docker/${encodeURIComponent(ct.nodeName)}/${encodeURIComponent(ct.id)}`} className="text-vdm-accent hover:underline font-medium">{resourceLabel(ct)}</Link>
                </td>
                <td data-label="Node" className="text-vdm-textMuted text-sm">{ct.nodeName}</td>
                <td data-label="Image" className="text-xs text-vdm-textMuted font-mono sm:truncate sm:max-w-40 max-sm:break-all" title={ct.image}>{ct.image}</td>
                <td data-label="State"><StateChip state={ct.state} stale={ct.stale} staleSince={ct.staleSince} /></td>
                <td data-label="Status" className="text-xs text-vdm-textMuted">{ct.status}</td>
                <td data-cell="actions">
                  {isAdmin && !ct.stale && <div className="flex gap-1">
                    <PowerButtons kind="docker" node={ct.nodeName} id={ct.id} name={ct.name} state={ct.state} only={2} className="text-xs" />
                    <button className="vdm-btn-danger text-xs" disabled={deleteMut.isPending} onClick={async () => { if (await confirm({ title: `Delete ${ct.name}?`, message: `The container ${ct.name} is permanently removed from node ${ct.nodeName}, with everything it wrote outside its volumes.`, confirmLabel: "Delete" })) deleteMut.mutate({ node: ct.nodeName, id: ct.id }); }}>Delete</button>
                  </div>}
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
