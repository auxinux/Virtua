import { useState } from "react";
import { trNodes } from "@/lib/trNodes";
import { tr } from "@/lib/i18n";
import { Modal } from "@/components/ui/Dialogs";
import { useSubmit } from "@/hooks/useSubmit";

/** http:// to anything but loopback: the node token travels in clear. */
function isPlainHttpRemote(value: string): boolean {
  try {
    const url = new URL(value.trim());
    return url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]", "::1"].includes(url.hostname);
  } catch {
    return false;
  }
}

// ── Add/Edit Node Modal ────────────────────────────────────────────────────
export interface NodeForm { name: string; displayName: string; apiUrl: string; authToken: string; }

export function NodeModal({ onClose, initial, onSave }: {
  onClose: () => void; initial?: NodeForm; onSave: (data: NodeForm) => Promise<unknown>;
}) {
  const isEdit = !!initial;
  const { submit, pending, error } = useSubmit(onClose);
  const [form, setForm] = useState<NodeForm>(initial ?? { name: "", displayName: "", apiUrl: "", authToken: "" });

  function field(label: string, key: keyof NodeForm, type = "text", placeholder = "", disabled = false) {
    return (
      <div>
        <label className="vdm-label">{label}</label>
        <input className="vdm-input" aria-label={label} type={type} placeholder={placeholder} value={form[key]} disabled={disabled}
          onChange={(e) => setForm((f) => ({ ...f, [key]: e.target.value }))} />
      </div>
    );
  }

  return (
    <Modal open onClose={onClose} closeOnBackdrop={false}>
        <h3 className="text-base font-semibold text-vdm-text">{isEdit ? tr("Edit the node") : tr("Add a node")}</h3>
        {field(tr("Internal name (unique, no spaces)"), "name", "text", "node-paris-01", isEdit)}
        {field(tr("Display name"), "displayName", "text", "Paris Node 1")}
        {field(tr("Node address"), "apiUrl", "url", "https://192.168.1.10:8441")}
        {isPlainHttpRemote(form.apiUrl) && (
          <p className="text-xs text-vdm-warning -mt-2">
            {tr("Plain http: the node token (root-equivalent on that node) and storage credentials cross the network unencrypted. Prefer https — the node certificate is then pinned on first contact.")}
          </p>
        )}
        <div>
          <label className="vdm-label">{tr("Node token")}</label>
          <input className="vdm-input font-mono text-xs" type="password" autoComplete="new-password" placeholder={isEdit ? tr("Leave blank to keep the current token") : tr("Paste the node's AUXINUX_NODE_TOKEN value")}
            value={form.authToken} onChange={(e) => setForm((f) => ({ ...f, authToken: e.target.value }))} />
          <p className="text-xs text-vdm-textMuted mt-1">{trNodes("Found in the node's environment: {{name}}", { name: <code className="text-vdm-accent">AUXINUX_NODE_TOKEN</code> })}</p>
        </div>
        {error && <p role="alert" className="text-sm text-vdm-danger break-words">{error}</p>}
        <div className="flex gap-2 justify-end">
          <button className="vdm-btn-ghost" onClick={onClose}>{tr("Cancel")}</button>
          <button className="vdm-btn-primary" disabled={pending || !form.name.trim() || !form.apiUrl.trim() || (!isEdit && !form.authToken.trim())} onClick={() => void submit(() => onSave(form))}>
            {pending ? tr("Contacting the node…") : isEdit ? tr("Save") : tr("Add a node")}
          </button>
        </div>
    </Modal>
  );
}
