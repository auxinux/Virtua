import { useState } from "react";
import { Link } from "react-router-dom";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "@/api/client";
import type { VdmLxc, VdmNode } from "@/types/vdm";
import { CreateResourceModal } from "@/components/CreateResourceModal";
import { useConfirm } from "@/hooks/useDialog";
import { useVdmAuth } from "@/hooks/useVdmAuth";
import { StateChip } from "@/components/ui/StateChip";
import { PowerButtons } from "@/components/PowerButtons";
import { resourceLabel } from "@/lib/resourceLabel";

export default function LxcPage() {
  const qc = useQueryClient();
  const { isAdmin } = useVdmAuth();
  const { confirm, dialog: confirmDialog } = useConfirm();
  const [filterNode, setFilterNode] = useState("all");
  const [search, setSearch] = useState("");
  const [showCreate, setShowCreate] = useState(false);

  const nodesQuery = useQuery<VdmNode[]>({ queryKey: ["vdm-nodes"], queryFn: () => api.get("/api/vdm/nodes") });
  const lxcQuery = useQuery<VdmLxc[]>({
    queryKey: ["vdm-lxc-all"],
    queryFn: () => api.get("/api/vdm/lxc"),
    refetchInterval: 15_000,
  });

  const deleteMut = useMutation({
    mutationFn: ({ node, name }: { node: string; name: string }) =>
      api.delete(`/api/vdm/lxc/${encodeURIComponent(node)}/${encodeURIComponent(name)}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["vdm-lxc-all"] }),
  });

  const containers = (lxcQuery.data ?? []).filter((ct) => {
    if (filterNode !== "all" && ct.nodeName !== filterNode) return false;
    const haystack = `${ct.name} ${ct.displayName ?? ""}`.toLowerCase();
    if (search && !haystack.includes(search.toLowerCase())) return false;
    return true;
  });

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div>
          <h1 className="text-lg font-semibold text-vdm-text">LXC Containers</h1>
          <p className="text-sm text-vdm-textMuted">{containers.length} container{containers.length !== 1 ? "s" : ""}</p>
        </div>
        {isAdmin && <button className="vdm-btn-primary" onClick={() => setShowCreate(true)}>+ Create LXC</button>}
      </div>
      {showCreate && <CreateResourceModal open onClose={() => setShowCreate(false)} type="lxc" />}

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
            <tr><th>Name</th><th>Node</th><th>State</th><th>OS</th><th>CPUs</th><th>Memory</th><th>Actions</th></tr>
          </thead>
          <tbody>
            {lxcQuery.isLoading ? (
              <tr><td colSpan={7} className="text-center py-8"><div className="w-6 h-6 border-2 border-vdm-accent border-t-transparent rounded-full animate-spin mx-auto" /></td></tr>
            ) : containers.length === 0 ? (
              <tr><td colSpan={7} className="text-center py-8 text-vdm-textMuted">{lxcQuery.isError ? <span className="text-vdm-danger">{lxcQuery.error.message}</span> : "No containers found"}</td></tr>
            ) : containers.map((ct) => (
              <tr key={`${ct.nodeName}:${ct.name}`} className="hover:bg-vdm-bg/40 transition-colors">
                <td data-cell="title">
                  <Link to={`/inventory/lxc/${encodeURIComponent(ct.nodeName)}/${encodeURIComponent(ct.name)}`} className="text-vdm-accent hover:underline font-medium">{resourceLabel(ct)}</Link>
                </td>
                <td data-label="Node" className="text-vdm-textMuted text-sm">{ct.nodeName}</td>
                <td data-label="State"><StateChip state={ct.state} stale={ct.stale} staleSince={ct.staleSince} /></td>
                <td data-label="OS" className="text-sm">{ct.os ?? "—"}</td>
                <td data-label="CPUs">{ct.cpus ?? "—"}</td>
                <td data-label="Memory">{ct.memoryMb ? `${ct.memoryMb} MB` : "—"}</td>
                <td data-cell="actions">
                  <div className="flex gap-1">
                    {isAdmin && !ct.stale && <PowerButtons kind="lxc" node={ct.nodeName} id={ct.name} name={ct.name} state={ct.state} className="text-xs" />}
                    <Link to={`/inventory/lxc/${encodeURIComponent(ct.nodeName)}/${encodeURIComponent(ct.name)}`} className="vdm-btn-ghost text-xs">Details</Link>
                    {isAdmin && !ct.stale && <button className="vdm-btn-danger text-xs" disabled={deleteMut.isPending} onClick={async () => { if (await confirm({ title: `Delete container ${ct.name}?`, message: `The container ${ct.name} and its data are permanently removed from node ${ct.nodeName}. This cannot be undone.`, confirmLabel: "Delete" })) deleteMut.mutate({ node: ct.nodeName, name: ct.name }); }}>Delete</button>}
                  </div>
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
