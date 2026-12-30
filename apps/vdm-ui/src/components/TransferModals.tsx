import { useEffect, useState } from "react";
import { tr } from "@/lib/i18n";
import { Select } from "@/components/ui/Select";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/api/client";
import { Modal } from "@/components/ui/Dialogs";
import { useSubmit } from "@/hooks/useSubmit";
import type { VdmNode, VdmSharedStorage } from "@/types/vdm";

// ── Icon ────────────────────────────────────────────────────────────────────
function Icon({ path, className = "w-4 h-4" }: { path: string; className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5}>
      <path strokeLinecap="round" strokeLinejoin="round" d={path} />
    </svg>
  );
}

const ICONS = {
  info: "m11.25 11.25.041-.02a.75.75 0 0 1 1.063.852l-.708 2.836a.75.75 0 0 0 1.063.853l.041-.021M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Zm-9-3.75h.008v.008H12V8.25Z",
};

interface NodePool {
  name: string;
  path?: string;
  type?: string;
  mountSource?: string;
  mounted?: boolean;
  totalBytes?: number;
  freeBytes?: number;
}

/** Local (non-network) storage pools of a node, for choosing a destination pool. */
function useNodePools(node: string | undefined, enabled: boolean) {
  return useQuery<NodePool[]>({
    queryKey: ["vdm-node-pools", node],
    queryFn: () => api.get<NodePool[]>(`/api/vdm/nodes/${encodeURIComponent(node!)}/storage`),
    enabled: enabled && !!node,
  });
}

// ── Destination pool selector (local-copy mode) ─────────────────────────────
function PoolSelect({ node, value, onChange }: { node: string; value: string; onChange: (v: string) => void }) {
  const poolsQuery = useNodePools(node, true);
  const pools = poolsQuery.data ?? [];
  const options = pools.length > 0 ? pools : [{ name: "local" as const }];
  // A pool the chosen node does not have was still sent although the list showed
  // another one: the copy then failed (or landed elsewhere).
  const valid = options.some((p) => p.name === value);
  useEffect(() => { if (!poolsQuery.isLoading && !valid) onChange(options[0].name); }, [valid, poolsQuery.isLoading, node]);

  return (
    <div>
      <label className="vdm-label">{tr("Destination storage pool")}</label>
      <Select className="vdm-input" value={value} onChange={(e) => onChange(e.target.value)}>
        {options.map((p) => (
          <option key={p.name} value={p.name}>
            {p.name}{p.type ? ` (${p.type})` : ""}
          </option>
        ))}
      </Select>
      {poolsQuery.isLoading && <p className="text-xs text-vdm-textMuted mt-1">{tr("Loading pools…")}</p>}
      {poolsQuery.isError && <p className="text-xs text-vdm-danger mt-1">{(poolsQuery.error as Error).message}</p>}
    </div>
  );
}

/** Error of the last attempt, and the two buttons of every transfer dialog. */
function SubmitRow({ label, pending, error, disabled, onCancel, onSubmit }: {
  label: string; pending: boolean; error: string | null; disabled: boolean; onCancel: () => void; onSubmit: () => void;
}) {
  return (
    <>
      {error && <p role="alert" className="text-sm text-vdm-danger break-words">{error}</p>}
      <div className="flex gap-2 justify-end">
        <button className="vdm-btn-ghost" onClick={onCancel}>{tr("Cancel")}</button>
        <button className="vdm-btn-primary" onClick={onSubmit} disabled={disabled || pending}>{pending ? tr("Starting…") : label}</button>
      </div>
    </>
  );
}

/** What moving a running guest means: its last writes must be in the copy. */
function ShutdownNotice() {
  return (
    <p className="text-xs text-vdm-warning bg-vdm-warning/10 border border-vdm-warning/30 rounded px-3 py-2">
      {tr("If the machine is running, it is shut down for the move (forced off if it does not react within 30 s) and started again on the target. The source is deleted only once the copy on the target was checked.")}
    </p>
  );
}

// ── Migrate Modal (VM/LXC) ─────────────────────────────────────────────────
export function MigrateModal({ open, onClose, resourceType, resourceName, sourceNode, nodes, storages, onSubmit }: {
  open: boolean; onClose: () => void; resourceType: string; resourceName: string;
  sourceNode: string; nodes: VdmNode[]; storages: VdmSharedStorage[];
  onSubmit: (targetNode: string, sharedStorageName: string | undefined, targetStoragePool: string | undefined, deleteSource: boolean) => unknown;
}) {
  const { submit, pending, error, setError } = useSubmit(onClose);
  const [targetNode, setTargetNode] = useState("");
  const [mode, setMode] = useState<"shared" | "local">("shared");
  const [storName, setStorName] = useState("");
  const [poolName, setPoolName] = useState("local");
  const [deleteSource, setDeleteSource] = useState(true);

  useEffect(() => { if (open) { setTargetNode(""); setStorName(""); setMode("shared"); setPoolName("local"); setDeleteSource(true); setError(null); } }, [open]);

  if (!open) return null;
  const canSubmit = targetNode && (mode === "local" ? !!poolName : !!storName);
  return (
    <Modal open onClose={onClose} maxWidth="max-w-md">
        <h3 className="text-base font-semibold text-vdm-text">{tr("Migrate {{resourceType}}: {{resourceName}}", { resourceType, resourceName })}</h3>
        <div>
          <label className="vdm-label">{tr("Target node")}</label>
          <Select className="vdm-input" value={targetNode} onChange={(e) => setTargetNode(e.target.value)}>
            <option value="">{tr("Select node…")}</option>
            {nodes.filter((n) => n.name !== sourceNode && n.status === "online").map((n) => (
              <option key={n.name} value={n.name}>{n.displayName}</option>
            ))}
          </Select>
        </div>

        <div>
          <label className="vdm-label">{tr("Transfer method")}</label>
          <div className="grid grid-cols-2 gap-2">
            <button type="button" onClick={() => setMode("shared")}
              className={`rounded-lg border px-3 py-2 text-sm font-medium transition-colors ${mode === "shared" ? "border-vdm-accent bg-vdm-accent/10 text-vdm-accent" : "border-vdm-border text-vdm-textMuted hover:border-vdm-accent/50"}`}>
              {tr("Shared storage")}
            </button>
            <button type="button" onClick={() => setMode("local")}
              className={`rounded-lg border px-3 py-2 text-sm font-medium transition-colors ${mode === "local" ? "border-vdm-accent bg-vdm-accent/10 text-vdm-accent" : "border-vdm-border text-vdm-textMuted hover:border-vdm-accent/50"}`}>
              {tr("Local copy (direct)")}
            </button>
          </div>
        </div>

        {mode === "shared" ? (
          <div>
            <label className="vdm-label">{tr("Shared storage (for migration data)")}</label>
            <Select className="vdm-input" value={storName} onChange={(e) => setStorName(e.target.value)}>
              <option value="">{tr("Select shared storage…")}</option>
              {storages.map((s) => <option key={s.name} value={s.name}>{s.displayName} ({s.type}: {s.source})</option>)}
            </Select>
            {storages.length === 0 && <p className="text-xs text-vdm-danger mt-1">{tr("⚠ No shared storage configured. Use \"Local copy\" instead.")}</p>}
          </div>
        ) : (
          <div className="space-y-3">
            {targetNode && <PoolSelect node={targetNode} value={poolName} onChange={setPoolName} />}
            <p className="text-xs text-vdm-textMuted bg-vdm-accent/8 border border-vdm-accent/25 rounded px-3 py-2">
              {tr("Copies the {{resourceType}} data directly to the target node's selected storage pool (streamed node-to-node, no shared storage required).", { resourceType })}
            </p>
          </div>
        )}

        <label className="flex items-center gap-2 text-sm text-vdm-text cursor-pointer">
          <input type="checkbox" checked={deleteSource} onChange={(e) => setDeleteSource(e.target.checked)} className="rounded" />
          {tr("Delete from source after migration")}
        </label>
        {deleteSource
          ? <ShutdownNotice />
          : <p className="text-xs text-vdm-textMuted">{tr("Both copies are kept, with the same name and MAC address: do not run them at the same time on one network.")}</p>}
        <SubmitRow label={tr("Start the migration")} pending={pending} error={error} disabled={!canSubmit} onCancel={onClose}
          onSubmit={() => void submit(() => onSubmit(targetNode, mode === "shared" ? storName : undefined, mode === "local" ? poolName : undefined, deleteSource))} />
    </Modal>
  );
}

// ── Clone Modal (VM) — node + storage target ──────────────────────────────
export function CloneModal({ open, onClose, resourceType, resourceName, sourceNode, nodes, storages, onSubmit }: {
  open: boolean; onClose: () => void; resourceType: string; resourceName: string; sourceNode: string;
  nodes: VdmNode[]; storages: VdmSharedStorage[];
  onSubmit: (newName: string, targetNode: string, targetStoragePool: string | undefined, sharedStorageName: string | undefined) => unknown;
}) {
  const { submit, pending, error, setError } = useSubmit(onClose);
  const [newName, setNewName] = useState(`${resourceName}-clone`);
  const [targetNode, setTargetNode] = useState(sourceNode);
  const [mode, setMode] = useState<"local" | "shared">("local");
  const [storName, setStorName] = useState("");
  const [poolName, setPoolName] = useState("local");

  useEffect(() => { if (open) { setNewName(`${resourceName}-clone`); setTargetNode(sourceNode); setMode("local"); setStorName(""); setPoolName("local"); setError(null); } }, [open, resourceName, sourceNode]);

  if (!open) return null;
  const onlineNodes = nodes.filter((n) => n.status === "online");
  const canSubmit = newName.trim() && targetNode && (mode === "local" ? !!poolName : !!storName);
  return (
    <Modal open onClose={onClose} maxWidth="max-w-md">
        <h3 className="text-base font-semibold text-vdm-text">{tr("Clone {{resourceType}}: {{resourceName}}", { resourceType, resourceName })}</h3>
        <div>
          <label className="vdm-label">{tr("New name")}</label>
          <input className="vdm-input" value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="clone-name" />
        </div>
        <div>
          <label className="vdm-label">{tr("Target node")}</label>
          <Select className="vdm-input" value={targetNode} onChange={(e) => setTargetNode(e.target.value)}>
            {onlineNodes.map((n) => <option key={n.name} value={n.name}>{n.displayName}</option>)}
          </Select>
        </div>
        <div>
          <label className="vdm-label">{tr("Storage")}</label>
          <div className="grid grid-cols-2 gap-2">
            <button type="button" onClick={() => setMode("local")}
              className={`rounded-lg border px-3 py-2 text-sm font-medium transition-colors ${mode === "local" ? "border-vdm-accent bg-vdm-accent/10 text-vdm-accent" : "border-vdm-border text-vdm-textMuted hover:border-vdm-accent/50"}`}>
              {tr("Local storage")}
            </button>
            <button type="button" onClick={() => setMode("shared")}
              className={`rounded-lg border px-3 py-2 text-sm font-medium transition-colors ${mode === "shared" ? "border-vdm-accent bg-vdm-accent/10 text-vdm-accent" : "border-vdm-border text-vdm-textMuted hover:border-vdm-accent/50"}`}>
              {tr("Shared storage")}
            </button>
          </div>
        </div>
        {mode === "shared" ? (
          <div>
            <label className="vdm-label">{tr("Shared storage")}</label>
            <Select className="vdm-input" value={storName} onChange={(e) => setStorName(e.target.value)}>
              <option value="">{tr("Select shared storage…")}</option>
              {storages.map((s) => <option key={s.name} value={s.name}>{s.displayName} ({s.type})</option>)}
            </Select>
            {storages.length === 0 && <p className="text-xs text-vdm-danger mt-1">{tr("⚠ No shared storage configured.")}</p>}
          </div>
        ) : (
          <PoolSelect node={targetNode} value={poolName} onChange={setPoolName} />
        )}
        {mode === "local" && targetNode !== sourceNode && (
          <p className="text-xs text-vdm-textMuted bg-vdm-accent/8 border border-vdm-accent/25 rounded px-3 py-2 flex gap-2 items-start">
            <Icon path={ICONS.info} className="w-3.5 h-3.5 flex-shrink-0 mt-0.5 text-vdm-accent" />
            {tr("Cross-node clone via local storage streams the disk node-to-node; a shared storage is only needed if you prefer that path.")}
          </p>
        )}
        <SubmitRow label={tr("Clone")} pending={pending} error={error} disabled={!canSubmit} onCancel={onClose}
          onSubmit={() => void submit(() => onSubmit(newName.trim(), targetNode, mode === "local" ? poolName : undefined, mode === "shared" ? storName : undefined))} />
    </Modal>
  );
}

// ── Backup Modal ───────────────────────────────────────────────────────────
export function BackupModal({ open, onClose, resourceName, storages, onSubmit }: {
  open: boolean; onClose: () => void; resourceName: string; storages: VdmSharedStorage[];
  onSubmit: (sharedStorageName: string) => unknown;
}) {
  const { submit, pending, error, setError } = useSubmit(onClose);
  const [storName, setStorName] = useState("");
  useEffect(() => { if (open) { setStorName(""); setError(null); } }, [open]);
  if (!open) return null;
  return (
    <Modal open onClose={onClose} maxWidth="max-w-sm">
        <h3 className="text-base font-semibold text-vdm-text">{tr("Backup: {{resourceName}}", { resourceName })}</h3>
        <div>
          <label className="vdm-label">{tr("Destination (shared storage)")}</label>
          <Select className="vdm-input" value={storName} onChange={(e) => setStorName(e.target.value)}>
            <option value="">{tr("Select shared storage…")}</option>
            {storages.map((s) => <option key={s.name} value={s.name}>{s.displayName} ({s.source})</option>)}
          </Select>
          {storages.length === 0 && <p className="text-xs text-vdm-danger mt-1">{tr("⚠ No shared storage configured.")}</p>}
        </div>
        <SubmitRow label={tr("Start the backup")} pending={pending} error={error} disabled={!storName} onCancel={onClose}
          onSubmit={() => void submit(() => onSubmit(storName))} />
    </Modal>
  );
}

// ── Docker Transfer Modal (migrate / duplicate) ───────────────────────────
export function DockerTransferModal({ open, onClose, mode, currentName, sourceNode, nodes, storages, onSubmit }: {
  open: boolean; onClose: () => void; mode: "migrate" | "duplicate"; currentName: string; sourceNode: string;
  nodes: VdmNode[]; storages: VdmSharedStorage[];
  onSubmit: (payload: { targetNode: string; targetName: string; sharedStorageName?: string; targetStoragePool?: string; deleteSource: boolean; shutdownSource: boolean }) => unknown;
}) {
  const { submit, pending, error, setError } = useSubmit(onClose);
  const [targetNode, setTargetNode] = useState("");
  const [targetName, setTargetName] = useState(mode === "migrate" ? currentName : `${currentName}-copy`);
  const [transferMode, setTransferMode] = useState<"shared" | "local">("local");
  const [storageName, setStorageName] = useState("");
  const [poolName, setPoolName] = useState("local");

  useEffect(() => { if (open) { setTargetNode(""); setTargetName(mode === "migrate" ? currentName : `${currentName}-copy`); setTransferMode("local"); setStorageName(""); setPoolName("local"); setError(null); } }, [open, mode, currentName]);

  if (!open) return null;
  const ready = !!targetNode && !!targetName && (transferMode === "local" ? !!poolName : !!storageName);
  return (
    <Modal open onClose={onClose} maxWidth="max-w-md">
        <h3 className="text-base font-semibold text-vdm-text">{mode === "migrate" ? tr("Migrate") : tr("Duplicate")} {" "}{tr("Docker:")}{" "} {currentName}</h3>
        <div><label className="vdm-label">{tr("Target node")}</label><Select className="vdm-input" value={targetNode} onChange={(e) => setTargetNode(e.target.value)}>
          <option value="">{tr("Select node…")}</option>
          {nodes.filter((n) => n.name !== sourceNode && n.status === "online").map((n) => <option key={n.name} value={n.name}>{n.displayName}</option>)}
        </Select></div>
        <div><label className="vdm-label">{tr("Target container name")}</label><input className="vdm-input font-mono" value={targetName} disabled={mode === "migrate"} onChange={(e) => setTargetName(e.target.value)} /></div>
        <div><label className="vdm-label">{tr("Transfer method")}</label><div className="grid grid-cols-2 gap-2">
          <button type="button" onClick={() => setTransferMode("local")} className={`rounded-lg border px-3 py-2 text-sm ${transferMode === "local" ? "border-vdm-accent bg-vdm-accent/10 text-vdm-accent" : "border-vdm-border text-vdm-textMuted"}`}>{tr("Local copy")}</button>
          <button type="button" onClick={() => setTransferMode("shared")} className={`rounded-lg border px-3 py-2 text-sm ${transferMode === "shared" ? "border-vdm-accent bg-vdm-accent/10 text-vdm-accent" : "border-vdm-border text-vdm-textMuted"}`}>{tr("Shared storage")}</button>
        </div></div>
        {transferMode === "shared" ? <div><label className="vdm-label">{tr("Shared storage")}</label><Select className="vdm-input" value={storageName} onChange={(e) => setStorageName(e.target.value)}>
          <option value="">{tr("Select storage…")}</option>{storages.map((s) => <option key={s.name} value={s.name}>{s.displayName}</option>)}
        </Select></div> : (
          targetNode && <PoolSelect node={targetNode} value={poolName} onChange={setPoolName} />
        )}
        <p className="text-xs text-vdm-warning bg-vdm-warning/10 border border-vdm-warning/30 rounded px-3 py-2">
          {tr("The writable container layer and configuration are preserved. Containers with volumes or bind mounts are refused to prevent silent data loss.")}
        </p>
        {mode === "migrate" && <ShutdownNotice />}
        <SubmitRow label={mode === "migrate" ? tr("Start the migration") : tr("Start the copy")} pending={pending} error={error} disabled={!ready} onCancel={onClose}
          onSubmit={() => void submit(() => onSubmit({
            targetNode, targetName,
            sharedStorageName: transferMode === "shared" ? storageName : undefined,
            targetStoragePool: transferMode === "local" ? poolName : undefined,
            deleteSource: mode === "migrate", shutdownSource: mode === "migrate",
          }))} />
    </Modal>
  );
}
