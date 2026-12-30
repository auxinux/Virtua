import { useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { KeyRound, LockOpen, MoreVertical, Plus, Server } from "lucide-react";
import { api } from "@/api/client";
import { NodeModal, type NodeForm } from "@/components/NodeModal";
import { Modal } from "@/components/ui/Dialogs";
import { NodeDot } from "@/components/ui/guest";
import { MeterRow } from "@/components/ui/Meter";
import { NumberInput } from "@/components/ui/NumberInput";
import { Empty, Loading, PageHeader } from "@/components/ui/page";
import { Popover } from "@/components/ui/Popover";
import { countUp, nodeLoad, useMachines, useNodes, useStorageOverview, useSummary } from "@/hooks/useDatacenter";
import { hasCertificateProblem, useNodeActions } from "@/hooks/useNodeActions";
import { useVdmAuth } from "@/hooks/useVdmAuth";
import { formatDateTime, percentOf } from "@/lib/format";
import { tr, trn } from "@/lib/i18n";
import { nodeStatusLabel } from "@/lib/labels";
import type { VdmJoinToken } from "@/types/vdm";

function JoinTokensModal({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const [form, setForm] = useState({ note: "", expiresInMinutes: 60 });
  const refresh = () => qc.invalidateQueries({ queryKey: ["vdm-join-tokens"] });
  const tokensQuery = useQuery<VdmJoinToken[]>({ queryKey: ["vdm-join-tokens"], queryFn: () => api.get("/api/vdm/join-tokens") });
  const createMut = useMutation({
    mutationFn: () => api.post<VdmJoinToken>("/api/vdm/join-tokens", form),
    onSuccess: () => { setForm({ note: "", expiresInMinutes: 60 }); return refresh(); },
  });
  const deleteMut = useMutation({ mutationFn: (id: number) => api.delete(`/api/vdm/join-tokens/${id}`), onSuccess: refresh });
  const tokens = tokensQuery.data ?? [];
  return (
    <Modal open onClose={onClose} maxWidth="max-w-xl" label={tr("Join tokens")}>
      <div>
        <h3 className="text-base font-semibold text-text-100">{tr("Join tokens")}</h3>
        <p className="mt-1 text-sm text-text-400">{tr("Paste one of these tokens in the settings of a Virtua server: it joins this datacenter by itself.")}</p>
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1fr)_8rem_auto] sm:items-end">
        <div><label className="vdm-label" htmlFor="join-note">{tr("Note (optional)")}</label><input id="join-note" className="vdm-input" value={form.note} onChange={(e) => setForm((f) => ({ ...f, note: e.target.value }))} /></div>
        <div><span className="vdm-label">{tr("Valid for (minutes)")}</span><NumberInput aria-label={tr("Valid for (minutes)")} min={5} max={10080} value={form.expiresInMinutes} onChange={(expiresInMinutes) => setForm((f) => ({ ...f, expiresInMinutes }))} /></div>
        <button type="button" className="vdm-btn-primary h-[2.375rem] justify-center" onClick={() => createMut.mutate()} disabled={createMut.isPending}>{tr("Create")}</button>
      </div>
      <div className="space-y-2">
        {tokens.length === 0 ? <p className="text-sm text-text-500">{tokensQuery.error?.message ?? tr("No active token")}</p> : tokens.map((token) => (
          <div key={token.id} className="flex items-start justify-between gap-3 rounded-lg border border-surface-500 px-3 py-2">
            <div className="min-w-0">
              <div className="break-all font-mono text-xs text-text-100">{token.token}</div>
              <div className="mt-1 text-xs text-text-500">{token.note ? `${token.note} · ` : ""}{tr("expires {{date}}", { date: formatDateTime(token.expiresAt) })}</div>
            </div>
            <button type="button" className="vdm-btn-danger text-xs" onClick={() => deleteMut.mutate(token.id)}>{tr("Delete")}</button>
          </div>
        ))}
      </div>
      <div className="flex justify-end"><button type="button" className="vdm-btn-secondary" onClick={onClose}>{tr("Close")}</button></div>
    </Modal>
  );
}

export default function NodesPage() {
  const { isAdmin } = useVdmAuth();
  const qc = useQueryClient();
  const { nodes, query } = useNodes();
  const { byNode } = useMachines();
  const { data: summary } = useSummary();
  const { data: storage } = useStorageOverview();
  const actions = useNodeActions();
  const [adding, setAdding] = useState(false);
  const [showTokens, setShowTokens] = useState(false);
  const addMut = useMutation({
    mutationFn: (data: NodeForm) => api.post("/api/vdm/nodes", data),
    onSuccess: () => Promise.all([["vdm-nodes"], ["vdm-summary"], ["vdm-storage-overview"]].map((queryKey) => qc.invalidateQueries({ queryKey }))),
  });
  const online = nodes.filter((node) => node.status === "online").length;

  return (
    <div className="space-y-4">
      <PageHeader title={tr("Nodes")} detail={nodes.length ? tr("Nodes online: {{online}} of {{total}}", { online, total: nodes.length }) : undefined}>
        {isAdmin && <button type="button" className="vdm-btn-secondary" onClick={() => setShowTokens(true)}><KeyRound className="h-4 w-4" />{tr("Join tokens")}</button>}
        {isAdmin && <button type="button" className="vdm-btn-primary" onClick={() => setAdding(true)}><Plus className="h-4 w-4" />{tr("Add a node")}</button>}
      </PageHeader>

      {query.isLoading ? <div className="vdm-card"><Loading /></div> : nodes.length === 0 ? (
        <div className="vdm-card">
          <Empty icon={<Server className="h-8 w-8" />} title={query.error?.message ?? tr("No nodes registered yet")}>
            {isAdmin && <button type="button" className="vdm-btn-primary" onClick={() => setAdding(true)}>{tr("Add your first node")}</button>}
          </Empty>
        </div>
      ) : (
        <div className="vdm-card divide-y divide-surface-600">
          {nodes.map((node) => {
            const item = summary?.nodes?.find((candidate) => candidate.node.name === node.name);
            const load = nodeLoad(item);
            const local = storage?.nodes?.find((candidate) => candidate.name === node.name)?.local;
            const { up, total } = countUp(byNode.get(node.name));
            return (
              <div key={node.name} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-6 gap-y-3 px-4 py-4 lg:grid-cols-[minmax(0,1.3fr)_minmax(0,1.4fr)_7rem_auto]">
                <div className="min-w-0">
                  <div className="flex items-center gap-2.5">
                    <NodeDot status={node.status} />
                    <Link to={`/nodes/${encodeURIComponent(node.name)}`} className="truncate font-medium text-text-100 hover:text-accent-blue-light">{node.displayName}</Link>
                    {node.status !== "online" && <span className={node.status === "offline" ? "pill-red" : "pill-yellow"}>{nodeStatusLabel(node.status)}</span>}
                    {node.insecureTransport && <span title={tr("The token of this node and the storage passwords cross the network unencrypted. Use an https address.")}><LockOpen className="h-3.5 w-3.5 text-vdm-warning" /></span>}
                  </div>
                  <div className="mt-1 truncate pl-[1.125rem] text-xs text-text-500">
                    {[node.virtuaVersion && `Virtua ${node.virtuaVersion}`, item?.systemInfo?.cpuCores ? tr("{{count}} cores", { count: item.systemInfo.cpuCores }) : null, node.latencyMs != null && `${node.latencyMs} ms`].filter(Boolean).join(" · ") || node.apiUrl}
                  </div>
                  {node.compatibility === "incompatible" && <p className="mt-1 pl-[1.125rem] text-xs text-vdm-danger">{tr("This version of Virtua cannot be managed by this VDM: update the node.")}</p>}
                  {node.status !== "online" && node.lastError && <p className="mt-1 pl-[1.125rem] text-xs text-vdm-danger [overflow-wrap:anywhere]">{node.lastError}</p>}
                  {isAdmin && hasCertificateProblem(node) && <button type="button" className="vdm-btn-warning ml-[1.125rem] mt-2 text-xs" onClick={() => void actions.askTrust(node)}>{tr("Trust the certificate")}</button>}
                </div>
                <div className={`${item?.stale ? "opacity-50" : ""} col-span-2 space-y-1.5 lg:order-none lg:col-span-1 max-lg:order-last`}>
                  <MeterRow label={tr("CPU")} percent={load.cpu} />
                  <MeterRow label={tr("Memory")} percent={load.memory} />
                  <MeterRow label={tr("Disks")} percent={percentOf(local?.usedBytes, local?.totalBytes)} />
                </div>
                <div className="whitespace-nowrap text-sm tabular-nums text-text-400 max-lg:hidden">{trn(total, "{{up}}/{{count}} machine", "{{up}}/{{count}} machines", { up })}</div>
                <Popover label={tr("Actions for {{name}}", { name: node.displayName })} width={250} trigger={<MoreVertical className={`h-4 w-4 ${actions.pinging === node.name ? "animate-pulse" : ""}`} />}>
                  {(close) => actions.menu(node, close)}
                </Popover>
              </div>
            );
          })}
        </div>
      )}
      {query.error && nodes.length > 0 && <p role="status" className="text-xs text-vdm-warning">{query.error.message}</p>}
      {nodes.length > 0 && isAdmin && nodes.some((node) => node.insecureTransport) && (
        <p className="flex items-start gap-2 text-xs text-text-500"><LockOpen className="mt-0.5 h-3.5 w-3.5 shrink-0 text-vdm-warning" />{trn(nodes.filter((node) => node.insecureTransport).length, "{{count}} node is reached over http: its token travels unencrypted.", "{{count}} nodes are reached over http: their tokens travel unencrypted.")}</p>
      )}
      {adding && <NodeModal onClose={() => setAdding(false)} onSave={(data) => addMut.mutateAsync(data)} />}
      {showTokens && <JoinTokensModal onClose={() => setShowTokens(false)} />}
      {actions.dialogs}
    </div>
  );
}
