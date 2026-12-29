import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "@/api/client";
import type { VdmDockerVolume, VdmNode } from "@/types/vdm";
import { useVdmAuth } from "@/hooks/useVdmAuth";
import { useConfirm } from "@/hooks/useDialog";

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
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div>
          <h1 className="text-lg font-semibold text-vdm-text">Docker Volumes</h1>
          <p className="text-sm text-vdm-textMuted">{volumes.length} volume{volumes.length !== 1 ? "s" : ""} across nodes</p>
        </div>
        {isAdmin && <button className="vdm-btn-primary" onClick={() => { setError(""); setCreating(true); }}>+ Create Volume</button>}
      </div>

      {error && <div className="rounded-lg border border-vdm-danger/40 bg-vdm-danger/10 px-3 py-2 text-sm text-vdm-danger">{error}</div>}

      {creating && (
        <div className="vdm-card p-4 space-y-3">
          <h2 className="font-medium text-vdm-text">Create Volume</h2>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <select aria-label="Node" className="vdm-input" value={formNode} onChange={(e) => setFormNode(e.target.value)}>
              <option value="">Select node…</option>
              {nodes.filter((n) => n.status === "online").map((n) => <option key={n.name} value={n.name}>{n.displayName}</option>)}
            </select>
            <input className="vdm-input font-mono" placeholder="volume name" value={formName} onChange={(e) => setFormName(e.target.value)} />
            <input className="vdm-input font-mono" placeholder="driver (local)" value={formDriver} onChange={(e) => setFormDriver(e.target.value)} />
          </div>
          <div className="flex gap-2">
            <button className="vdm-btn-primary text-xs" disabled={createDisabled()} onClick={() => { setError(""); createMut.mutate(); }}>{createMut.isPending ? "Creating…" : "Create"}</button>
            <button className="vdm-btn-ghost text-xs" onClick={() => setCreating(false)}>Cancel</button>
          </div>
        </div>
      )}

      <div className="vdm-card overflow-x-auto">
        <table className="vdm-table vdm-table-stack">
          <thead>
            <tr><th>Name</th><th>Node</th><th>Driver</th><th>Mountpoint</th><th>Actions</th></tr>
          </thead>
          <tbody>
            {volumesQuery.isLoading ? (
              <tr><td colSpan={5} className="text-center py-8"><div className="w-6 h-6 border-2 border-vdm-accent border-t-transparent rounded-full animate-spin mx-auto" /></td></tr>
            ) : volumes.length === 0 ? (
              <tr><td colSpan={5} className="text-center py-8 text-vdm-textMuted">{volumesQuery.isError ? <span className="text-vdm-danger">{volumesQuery.error.message}</span> : "No volumes found"}</td></tr>
            ) : volumes.map((v) => (
              <tr key={`${v.nodeName}:${v.name}`} className="hover:bg-vdm-bg/40 transition-colors">
                <td data-cell="title" className="font-mono text-xs text-vdm-text break-all">{v.name}</td>
                <td data-label="Node" className="text-sm text-vdm-textMuted">{v.nodeName}</td>
                <td data-label="Driver" className="text-xs">{v.driver}</td>
                <td data-label="Mountpoint" className="font-mono text-xs text-vdm-textMuted sm:truncate sm:max-w-56 max-sm:break-all" title={v.mountpoint}>{v.mountpoint || "—"}</td>
                <td data-cell="actions">
                  {isAdmin && <button className="vdm-btn-danger text-xs" disabled={removeMut.isPending} onClick={async () => { if (await confirm({ title: `Delete volume ${v.name}?`, message: `Everything in the volume ${v.name} of node ${v.nodeName} is permanently lost.`, confirmLabel: "Delete" })) { setError(""); removeMut.mutate({ node: v.nodeName, name: v.name }); } }}>Delete</button>}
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
