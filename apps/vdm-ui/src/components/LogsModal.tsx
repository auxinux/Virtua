import { useState } from "react";
import { tr } from "@/lib/i18n";
import { Select } from "@/components/ui/Select";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/api/client";
import { Modal } from "@/components/ui/Dialogs";

type ResType = "vms" | "lxc" | "docker";

/**
 * Live logs viewer for a VM / LXC / Docker resource on a given node. Proxies
 * `/api/vdm/{type}/{node}/{name}/logs` (which forwards to the node's runner).
 */
export function LogsModal({ open, onClose, type, node, name, title }: {
  open: boolean; onClose: () => void; type: ResType; node: string; name: string; title: string;
}) {
  const [tail, setTail] = useState(200);
  const path = `/api/vdm/${type}/${encodeURIComponent(node)}/${encodeURIComponent(name)}/logs?tail=${tail}`;

  const logsQuery = useQuery({
    queryKey: ["vdm-logs", type, node, name, tail],
    queryFn: () => api.get<unknown>(path),
    enabled: open,
    refetchInterval: open ? 4000 : false,
  });

  if (!open) return null;

  // Node logs endpoints return either a string or { logs: string }.
  const raw = logsQuery.data;
  const text = typeof raw === "string" ? raw : ((raw as { logs?: string })?.logs ?? "");

  return (
    <Modal open onClose={onClose} maxWidth="max-w-3xl" className="p-4 sm:p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="min-w-0 break-all text-base font-semibold text-vdm-text">{tr("Logs · {{title}}", { title })}</h3>
          <div className="flex items-center gap-2">
            <Select aria-label={tr("Number of lines")} className="vdm-input w-36 text-xs" value={tail} onChange={(e) => setTail(parseInt(e.target.value, 10))}>
              <option value={50}>{tr("{{count}} lines", { count: 50 })}</option>
              <option value={200}>{tr("{{count}} lines", { count: 200 })}</option>
              <option value={500}>{tr("{{count}} lines", { count: 500 })}</option>
              <option value={1000}>{tr("{{count}} lines", { count: 1000 })}</option>
            </Select>
            <button className="vdm-btn-ghost text-xs" onClick={onClose}>{tr("Close")}</button>
          </div>
        </div>
        <pre className="bg-black/50 border border-vdm-border rounded-lg p-3 text-xs font-mono text-vdm-textMuted overflow-auto max-h-[60vh] whitespace-pre-wrap break-all">
          {logsQuery.isLoading ? tr("Loading…") : logsQuery.isError && !text ? logsQuery.error.message : (text.trim() ? text : tr("No logs yet."))}
        </pre>
        <p className="text-xs text-vdm-textMuted/60">{tr("Auto-refresh every 4 s · {{node}}", { node })}</p>
    </Modal>
  );
}
