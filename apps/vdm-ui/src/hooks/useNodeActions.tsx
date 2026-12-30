import { useState, type ReactNode } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, Pencil, Radio, ShieldCheck, Trash2 } from "lucide-react";
import { api } from "@/api/client";
import { NodeModal, type NodeForm } from "@/components/NodeModal";
import { MenuItem } from "@/components/ui/Popover";
import { useConfirm } from "@/hooks/useDialog";
import { useVdmAuth } from "@/hooks/useVdmAuth";
import { tr } from "@/lib/i18n";
import type { VdmNode } from "@/types/vdm";

/** The node was reinstalled, or someone is in between: only a person can tell. */
export const hasCertificateProblem = (node: VdmNode) => node.apiUrl.toLowerCase().startsWith("https:") && /certificate/i.test(node.lastError ?? "");

/** What can be done with a node, for its line in the list and for its own page. */
export function useNodeActions(onRemoved?: () => void) {
  const { isAdmin } = useVdmAuth();
  const qc = useQueryClient();
  const { confirm, dialog } = useConfirm();
  const [editing, setEditing] = useState<VdmNode | null>(null);
  const refresh = () => Promise.all([["vdm-nodes"], ["vdm-summary"], ["vdm-storage-overview"]].map((queryKey) => qc.invalidateQueries({ queryKey })));
  const path = (name: string) => `/api/vdm/nodes/${encodeURIComponent(name)}`;

  const ping = useMutation({ mutationFn: (name: string) => api.post(`${path(name)}/ping`), onSettled: refresh });
  const trust = useMutation({ mutationFn: (name: string) => api.post(`${path(name)}/trust-certificate`), onSuccess: refresh });
  const remove = useMutation({ mutationFn: (name: string) => api.delete(path(name)), onSuccess: async () => { onRemoved?.(); await refresh(); } });
  const edit = useMutation({ mutationFn: ({ name, data }: { name: string; data: Partial<NodeForm> }) => api.put(path(name), data), onSuccess: refresh });

  const askTrust = async (node: VdmNode) => {
    if (await confirm({
      title: tr("Trust the current certificate of {{node}}?", { node: node.displayName }),
      message: tr("Do this only if you know the node certificate was replaced (reinstall, renewal). If not, someone may be intercepting the connection to this node."),
      confirmLabel: tr("Trust the certificate"),
      tone: "warning",
    })) trust.mutate(node.name);
  };
  const askRemove = async (node: VdmNode) => {
    if (await confirm({
      title: tr("Remove node {{node}}?", { node: node.displayName }),
      message: tr("The node is no longer managed from here. Its machines keep running and are not touched."),
      confirmLabel: tr("Remove"),
    })) remove.mutate(node.name);
  };

  const menu = (node: VdmNode, close: () => void): ReactNode => (
    <div className="p-2">
      <MenuItem icon={<ExternalLink className="h-4 w-4" />} onClick={() => { close(); window.open(node.apiUrl, "_blank", "noopener"); }}>{tr("Open Virtua on this node")}</MenuItem>
      <MenuItem icon={<Radio className="h-4 w-4" />} onClick={() => { close(); ping.mutate(node.name); }}>{tr("Check the connection")}</MenuItem>
      {isAdmin && hasCertificateProblem(node) && <MenuItem icon={<ShieldCheck className="h-4 w-4" />} onClick={() => { close(); void askTrust(node); }}>{tr("Trust the certificate")}</MenuItem>}
      {isAdmin && <MenuItem icon={<Pencil className="h-4 w-4" />} onClick={() => { close(); setEditing(node); }}>{tr("Edit")}</MenuItem>}
      {isAdmin && <MenuItem danger icon={<Trash2 className="h-4 w-4" />} onClick={() => { close(); void askRemove(node); }}>{tr("Remove from the datacenter")}</MenuItem>}
    </div>
  );

  const dialogs = (
    <>
      {/* Mounted while open only: the token typed for one node must not stay in the next form. */}
      {editing && (
        <NodeModal initial={{ name: editing.name, displayName: editing.displayName, apiUrl: editing.apiUrl, authToken: "" }} onClose={() => setEditing(null)}
          onSave={(data) => edit.mutateAsync({ name: editing.name, data })} />
      )}
      {dialog}
    </>
  );
  return { menu, dialogs, askTrust, pinging: ping.isPending ? ping.variables : null };
}
