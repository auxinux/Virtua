import { useState } from "react";
import { Link } from "react-router-dom";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "@/api/client";
import type { VdmVm, VdmNode } from "@/types/vdm";
import { CreateResourceModal } from "@/components/CreateResourceModal";
import { useConfirm } from "@/hooks/useDialog";
import { useVdmAuth } from "@/hooks/useVdmAuth";
import { StateChip } from "@/components/ui/StateChip";
import { PowerButtons } from "@/components/PowerButtons";
import { resourceLabel } from "@/lib/resourceLabel";

export default function VmsPage() {
  const qc = useQueryClient();
  const { isAdmin } = useVdmAuth();
  const { confirm, dialog: confirmDialog } = useConfirm();
  const [filterNode, setFilterNode] = useState<string>("all");
  const [search, setSearch] = useState("");
  const [showCreate, setShowCreate] = useState(false);

  const nodesQuery = useQuery<VdmNode[]>({ queryKey: ["vdm-nodes"], queryFn: () => api.get("/api/vdm/nodes") });
  const vmsQuery = useQuery<VdmVm[]>({
    queryKey: ["vdm-vms"],
    queryFn: () => api.get("/api/vdm/vms"),
    refetchInterval: 15_000,
  });

  const deleteMut = useMutation({
    mutationFn: ({ node, name }: { node: string; name: string }) =>
      api.delete(`/api/vdm/vms/${encodeURIComponent(node)}/${encodeURIComponent(name)}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["vdm-vms"] }),
  });

  const vms = (vmsQuery.data ?? []).filter((vm) => {
    if (filterNode !== "all" && vm.nodeName !== filterNode) return false;
    const haystack = `${vm.name} ${vm.displayName ?? ""}`.toLowerCase();
    if (search && !haystack.includes(search.toLowerCase())) return false;
    return true;
  });

  const nodes = nodesQuery.data ?? [];

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div>
          <h1 className="text-lg font-semibold text-vdm-text">Virtual Machines</h1>
          <p className="text-sm text-vdm-textMuted">{vms.length} VM{vms.length !== 1 ? "s" : ""} across all nodes</p>
        </div>
        {isAdmin && <button className="vdm-btn-primary" onClick={() => setShowCreate(true)}>+ Create VM</button>}
      </div>
      {showCreate && <CreateResourceModal open onClose={() => setShowCreate(false)} type="vm" />}

      {/* Filters */}
      <div className="flex gap-2 flex-wrap">
        <input className="vdm-input w-full sm:w-48" type="search" aria-label="Search by name" placeholder="Search by name…" value={search} onChange={(e) => setSearch(e.target.value)} />
        <select className="vdm-input w-full sm:w-48" aria-label="Node" value={filterNode} onChange={(e) => setFilterNode(e.target.value)}>
          <option value="all">All nodes</option>
          {nodes.map((n) => <option key={n.name} value={n.name}>{n.displayName}</option>)}
        </select>
      </div>

      <div className="vdm-card overflow-x-auto">
        <table className="vdm-table vdm-table-stack">
          <thead>
            <tr>
              <th>Name</th><th>Node</th><th>State</th><th>vCPUs</th><th>Memory</th><th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {vmsQuery.isLoading ? (
              <tr><td colSpan={6} className="text-center py-8"><div className="w-6 h-6 border-2 border-vdm-accent border-t-transparent rounded-full animate-spin mx-auto" /></td></tr>
            ) : vms.length === 0 ? (
              <tr><td colSpan={6} className="text-center py-8 text-vdm-textMuted">{vmsQuery.isError ? <span className="text-vdm-danger">{vmsQuery.error.message}</span> : "No VMs found"}</td></tr>
            ) : (
              vms.map((vm) => (
                <tr key={`${vm.nodeName}:${vm.name}`} className="hover:bg-vdm-bg/40 transition-colors">
                  <td data-cell="title">
                    <Link to={`/inventory/vm/${encodeURIComponent(vm.nodeName)}/${encodeURIComponent(vm.name)}`} className="text-vdm-accent hover:underline font-medium">
                      {resourceLabel(vm)}
                    </Link>
                  </td>
                  <td data-label="Node" className="text-vdm-textMuted text-sm">{vm.nodeName}</td>
                  <td data-label="State"><StateChip state={vm.state} stale={vm.stale} staleSince={vm.staleSince} /></td>
                  <td data-label="vCPUs">{vm.vcpus ?? "—"}</td>
                  <td data-label="Memory">{vm.memoryMb ? `${vm.memoryMb} MB` : "—"}</td>
                  <td data-cell="actions">
                    <div className="flex gap-1">
                      {isAdmin && !vm.stale && <PowerButtons kind="vm" node={vm.nodeName} id={vm.name} name={vm.name} state={vm.state} only={2} className="text-xs" />}
                      <Link to={`/inventory/vm/${encodeURIComponent(vm.nodeName)}/${encodeURIComponent(vm.name)}`} className="vdm-btn-ghost text-xs">Details</Link>
                      {isAdmin && !vm.stale && <button className="vdm-btn-danger text-xs" disabled={deleteMut.isPending} onClick={async () => {
                        if (await confirm({ title: `Delete VM ${vm.name}?`, message: `The VM ${vm.name} and its disks are permanently removed from node ${vm.nodeName}. This cannot be undone.`, confirmLabel: "Delete" })) deleteMut.mutate({ node: vm.nodeName, name: vm.name });
                      }}>Delete</button>}
                    </div>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      {confirmDialog}
    </div>
  );
}
