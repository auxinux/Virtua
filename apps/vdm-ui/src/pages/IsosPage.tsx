import { useEffect, useRef, useState } from "react";
import { tr, trn } from "@/lib/i18n";
import { Select } from "@/components/ui/Select";
import { useNavigate } from "react-router-dom";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "@/api/client";
import { useVdmAuth } from "@/hooks/useVdmAuth";
import { useSubmit } from "@/hooks/useSubmit";
import { Modal } from "@/components/ui/Dialogs";
import { useConfirm } from "@/hooks/useDialog";
import type { VdmNode, VdmSharedStorage, VdmNodePool } from "@/types/vdm";
import { Loading, PageHeader } from "@/components/ui/page";
import { Tabs } from "@/components/ui/Tabs";
import { Box, Container, Copy, Disc3, Download, LayoutGrid, Link2, Save, Trash2, Upload, X } from "lucide-react";
import { Bar } from "@/components/ui/Meter";
import { formatBytes } from "@/lib/format";

interface VdmIso {
  filename: string;
  displayName?: string;
  sizeBytes: number;
  createdAt?: string | null;
  storagePool?: string | null;
  type?: string;
  nodeName: string;
  nodeDisplayName: string;
}

type IsoType = "iso" | "floppy" | "lxc_template" | "docker_image";
const TYPES: Array<[IsoType, string]> = [["iso", "ISO"], ["floppy", tr("Floppy")], ["lxc_template", tr("LXC template")], ["docker_image", tr("Docker image")]];
const TYPE_ICONS = { iso: Disc3, floppy: Save, lxc_template: Box, docker_image: Container };

interface DepotItem {
  id: string;
  name: string;
  filename: string;
  type: "iso" | "vm";
  arch: string;
  sizeBytes?: number;
  alreadyImported?: boolean;
  url?: string;
}

// ── Storage picker (local node pool OR shared storage) ─────────────────────
function StoragePicker({ node, nodes, storages, value, onChange }: {
  node: string; nodes: VdmNode[]; storages: VdmSharedStorage[];
  value: { kind: "local" | "shared"; pool?: string; shared?: string };
  onChange: (v: { kind: "local" | "shared"; pool?: string; shared?: string }) => void;
}) {
  const poolsQuery = useQuery<VdmNodePool[]>({
    queryKey: ["vdm-node-pools", node],
    queryFn: () => api.get(`/api/vdm/nodes/${encodeURIComponent(node)}/storage`),
    enabled: !!node,
  });
  const pools = (poolsQuery.data ?? []).filter((p) => {
    // Local directory pools are always available; only network/FUSE pools
    // (nfs/cifs/s3/glusterfs) are filtered by their mount state.
    const networkTypes = new Set(["nfs", "nfs4", "cifs", "smbfs", "glusterfs", "s3"]);
    if (!networkTypes.has(p.type ?? "")) return true;
    return p.mounted !== false;
  });
  return (
    <div className="space-y-2">
      <div className="grid grid-cols-2 gap-2">
        <button type="button" onClick={() => onChange({ kind: "local" })}
          className={`rounded-lg border px-3 py-2 text-sm font-medium transition-colors ${value.kind === "local" ? "border-vdm-accent bg-vdm-accent/10 text-vdm-accent" : "border-vdm-border text-vdm-textMuted hover:border-vdm-accent/50"}`}>
          {tr("Local storage")}
        </button>
        <button type="button" onClick={() => onChange({ kind: "shared" })}
          className={`rounded-lg border px-3 py-2 text-sm font-medium transition-colors ${value.kind === "shared" ? "border-vdm-accent bg-vdm-accent/10 text-vdm-accent" : "border-vdm-border text-vdm-textMuted hover:border-vdm-accent/50"}`}>
          {tr("Shared storage")}
        </button>
      </div>
      {value.kind === "local" ? (
        <Select className="vdm-input" value={value.pool ?? ""} onChange={(e) => onChange({ kind: "local", pool: e.target.value })}>
          <option value="">{tr("Select local pool…")}</option>
          {pools.map((p) => <option key={p.name} value={p.name}>{p.name}</option>)}
        </Select>
      ) : (
        <Select className="vdm-input" value={value.shared ?? ""} onChange={(e) => onChange({ kind: "shared", shared: e.target.value })}>
          <option value="">{tr("Select shared storage…")}</option>
          {storages.map((s) => <option key={s.name} value={s.name}>{s.displayName} ({s.type})</option>)}
        </Select>
      )}
    </div>
  );
}

// ── Copy modal (target node + storage) ─────────────────────────────────────
function CopyIsoModal({ onClose, iso, nodes, storages, onSubmit }: {
  onClose: () => void; iso: VdmIso; nodes: VdmNode[]; storages: VdmSharedStorage[];
  onSubmit: (targetNode: string, targetStoragePool: string | undefined, sharedStorageName: string | undefined) => Promise<unknown>;
}) {
  const { submit, pending, error } = useSubmit(onClose);
  const [targetNode, setTargetNode] = useState("");
  const [storage, setStorage] = useState<{ kind: "local" | "shared"; pool?: string; shared?: string }>({ kind: "local" });
  const candidates = nodes.filter((n) => n.name !== iso.nodeName && n.status === "online");
  const ready = !!targetNode && (storage.kind === "local" ? !!storage.pool : !!storage.shared);
  return (
    <Modal open onClose={onClose} closeOnBackdrop={false}>
        <h3 className="text-base font-semibold text-vdm-text">{tr("Copy ISO: {{filename}}", { filename: iso.filename })}</h3>
        <div>
          <label className="vdm-label">{tr("Target node")}</label>
          <Select className="vdm-input" value={targetNode} onChange={(e) => { setTargetNode(e.target.value); setStorage({ kind: "local" }); }}>
            <option value="">{tr("Select node…")}</option>
            {candidates.map((n) => <option key={n.name} value={n.name}>{n.displayName}</option>)}
          </Select>
          {candidates.length === 0 && <p className="text-xs text-vdm-textMuted mt-1">{tr("No other online node available.")}</p>}
        </div>
        {targetNode && <StoragePicker node={targetNode} nodes={nodes} storages={storages} value={storage} onChange={setStorage} />}
        {error && <p role="alert" className="text-sm text-vdm-danger break-words">{error}</p>}
        <div className="flex gap-2 justify-end">
          <button className="vdm-btn-ghost" onClick={onClose}>{tr("Cancel")}</button>
          <button className="vdm-btn-primary" disabled={!ready || pending} onClick={() => void submit(() => onSubmit(targetNode, storage.kind === "local" ? storage.pool : undefined, storage.kind === "shared" ? storage.shared : undefined))}>{pending ? tr("Starting…") : tr("Copy")}</button>
        </div>
    </Modal>
  );
}

// ── Upload modal (file) ─────────────────────────────────────────────────────
function UploadModal({ onClose, nodes, storages, onSubmit }: {
  onClose: () => void; nodes: VdmNode[]; storages: VdmSharedStorage[];
  onSubmit: (node: string, file: File, type: string, storagePool: string | undefined) => void;
}) {
  const [node, setNode] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [type, setType] = useState("iso");
  const [storage, setStorage] = useState<{ kind: "local" | "shared"; pool?: string; shared?: string }>({ kind: "local" });
  const online = nodes.filter((n) => n.status === "online");
  const ready = !!node && !!file && (storage.kind === "local" ? !!storage.pool : !!storage.shared);
  return (
    <Modal open onClose={onClose} closeOnBackdrop={false}>
        <h3 className="text-base font-semibold text-vdm-text">{tr("Upload file")}</h3>
        <div>
          <label className="vdm-label">{tr("Target node")}</label>
          <Select className="vdm-input" value={node} onChange={(e) => { setNode(e.target.value); setStorage({ kind: "local" }); }}>
            <option value="">{tr("Select node…")}</option>
            {online.map((n) => <option key={n.name} value={n.name}>{n.displayName}</option>)}
          </Select>
        </div>
        <div>
          <label className="vdm-label">{tr("Type")}</label>
          <Select className="vdm-input" value={type} onChange={(e) => setType(e.target.value)}>
            <option value="iso">{tr("ISO image")}</option>
            <option value="floppy">{tr("Floppy image (.img/.ima/.vfd, ≤ 2.88 MB)")}</option>
            <option value="lxc_template">{tr("LXC template")}</option>
            <option value="vm_disk">{tr("VM disk")}</option>
          </Select>
        </div>
        <div>
          <label className="vdm-label">{tr("File")}</label>
          <input type="file" className="vdm-input" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
        </div>
        {node && <StoragePicker node={node} nodes={nodes} storages={storages} value={storage} onChange={setStorage} />}
        <div className="flex gap-2 justify-end">
          <button className="vdm-btn-ghost" onClick={onClose}>{tr("Cancel")}</button>
          <button className="vdm-btn-primary" disabled={!ready} onClick={() => { if (ready && file) { onSubmit(node, file, type, storage.kind === "local" ? storage.pool : storage.shared); onClose(); } }}>{tr("Upload")}</button>
        </div>
    </Modal>
  );
}

// ── Download-from-URL modal ─────────────────────────────────────────────────
function UrlModal({ onClose, nodes, storages, onSubmit }: {
  onClose: () => void; nodes: VdmNode[]; storages: VdmSharedStorage[];
  onSubmit: (node: string, url: string, displayName: string, type: string, storagePool: string | undefined) => Promise<unknown>;
}) {
  const { submit, pending, error } = useSubmit(onClose);
  const [node, setNode] = useState("");
  const [url, setUrl] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [type, setType] = useState("iso");
  const [storage, setStorage] = useState<{ kind: "local" | "shared"; pool?: string; shared?: string }>({ kind: "local" });
  const online = nodes.filter((n) => n.status === "online");
  const ready = !!node && !!url.trim() && (storage.kind === "local" ? !!storage.pool : !!storage.shared);
  return (
    <Modal open onClose={onClose} closeOnBackdrop={false}>
        <h3 className="text-base font-semibold text-vdm-text">{tr("Download from URL")}</h3>
        <div>
          <label className="vdm-label">{tr("Target node")}</label>
          <Select className="vdm-input" value={node} onChange={(e) => { setNode(e.target.value); setStorage({ kind: "local" }); }}>
            <option value="">{tr("Select node…")}</option>
            {online.map((n) => <option key={n.name} value={n.name}>{n.displayName}</option>)}
          </Select>
        </div>
        <div>
          <label className="vdm-label">{tr("Type")}</label>
          <Select className="vdm-input" value={type} onChange={(e) => setType(e.target.value)}>
            <option value="iso">{tr("ISO image")}</option>
            <option value="floppy">{tr("Floppy image (.img/.ima/.vfd, ≤ 2.88 MB)")}</option>
            <option value="lxc_template">{tr("LXC template")}</option>
            <option value="vm_disk">{tr("VM disk")}</option>
          </Select>
        </div>
        <div>
          <label className="vdm-label">URL</label>
          <input className="vdm-input font-mono" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://…" />
        </div>
        <div>
          <label className="vdm-label">{tr("Display name (optional)")}</label>
          <input className="vdm-input" value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder="my-image.iso" />
        </div>
        {node && <StoragePicker node={node} nodes={nodes} storages={storages} value={storage} onChange={setStorage} />}
        {error && <p role="alert" className="text-sm text-vdm-danger break-words">{error}</p>}
        <div className="flex gap-2 justify-end">
          <button className="vdm-btn-ghost" onClick={onClose}>{tr("Cancel")}</button>
          <button className="vdm-btn-primary" disabled={!ready || pending} onClick={() => void submit(() => onSubmit(node, url.trim(), displayName.trim(), type, storage.kind === "local" ? storage.pool : storage.shared))}>{pending ? tr("Starting…") : tr("Download")}</button>
        </div>
    </Modal>
  );
}

// ── Depot modal (catalogue) ─────────────────────────────────────────────────
function DepotModal({ onClose, nodes, storages, onSubmit }: {
  onClose: () => void; nodes: VdmNode[]; storages: VdmSharedStorage[];
  onSubmit: (node: string, id: string, storagePool: string | undefined) => Promise<unknown>;
}) {
  const { submit, pending, error } = useSubmit(onClose);
  const [node, setNode] = useState("");
  const [storage, setStorage] = useState<{ kind: "local" | "shared"; pool?: string; shared?: string }>({ kind: "local" });
  const depotQuery = useQuery<{ base: string; items: DepotItem[] }>({ queryKey: ["vdm-depot"], queryFn: () => api.get("/api/vdm/templates/depot") });
  const online = nodes.filter((n) => n.status === "online");
  const items = depotQuery.data?.items ?? [];
  return (
    <Modal open onClose={onClose} maxWidth="max-w-2xl">
        <div className="flex items-center justify-between">
          <h3 className="text-base font-semibold text-vdm-text">{tr("Catalogue (depot)")}</h3>
          <button className="vdm-btn-ghost text-xs" onClick={onClose}><X className="h-4 w-4" /></button>
        </div>
        <div>
          <label className="vdm-label">{tr("Target node")}</label>
          <Select className="vdm-input" value={node} onChange={(e) => { setNode(e.target.value); setStorage({ kind: "local" }); }}>
            <option value="">{tr("Select node…")}</option>
            {online.map((n) => <option key={n.name} value={n.name}>{n.displayName}</option>)}
          </Select>
        </div>
        {node && <StoragePicker node={node} nodes={nodes} storages={storages} value={storage} onChange={setStorage} />}
        {error && <p role="alert" className="text-sm text-vdm-danger break-words">{error}</p>}
        <div className="vdm-card divide-y divide-vdm-border/50 max-h-80 overflow-y-auto">
          {depotQuery.isLoading ? (
            <div className="p-6 flex justify-center"><div className="h-5 w-5 animate-spin rounded-full border-2 border-accent-blue border-t-transparent" /></div>
          ) : items.length === 0 ? (
            <p className="p-6 text-center text-sm text-vdm-textMuted">{depotQuery.error?.message ?? tr("No depot items available.")}</p>
          ) : items.map((item) => (
            <div key={item.id} className="flex items-center gap-3 px-3 py-2">
              <Disc3 className="h-4 w-4 shrink-0 text-text-500" />
              <div className="flex-1 min-w-0">
                <p className="text-sm text-vdm-text truncate">{item.name}</p>
                <p className="text-xs text-vdm-textMuted">{item.type} · {item.arch}{item.sizeBytes ? ` · ${formatBytes(item.sizeBytes)}` : ""}</p>
              </div>
              <button className="vdm-btn-primary text-xs" disabled={pending || !node || item.alreadyImported || (storage.kind === "local" ? !storage.pool : !storage.shared)}
                onClick={() => void submit(() => onSubmit(node, item.id, storage.kind === "local" ? storage.pool : storage.shared))}>
                {item.alreadyImported ? tr("Imported") : tr("Import")}
              </button>
            </div>
          ))}
        </div>
    </Modal>
  );
}

/**
 * The fields go before the file: the VDM reads them when the file starts, and
 * what followed it was ignored (any upload became an ISO in the default pool).
 */
export function uploadForm(p: { file: File; type: string; storagePool?: string }): FormData {
  const form = new FormData();
  form.append("type", p.type);
  if (p.storagePool) form.append("storagePool", p.storagePool);
  form.append("file", p.file);
  return form;
}

export default function IsosPage() {
  const { isAdmin } = useVdmAuth();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { confirm, dialog: confirmDialog } = useConfirm();
  const [copyTarget, setCopyTarget] = useState<VdmIso | null>(null);
  const [showUpload, setShowUpload] = useState(false);
  const [showUrl, setShowUrl] = useState(false);
  const [showDepot, setShowDepot] = useState(false);
  const [search, setSearch] = useState("");
  const [typeFilter, setTypeFilter] = useState<IsoType>("iso");
  const TypeIcon = TYPE_ICONS[typeFilter];

  const isosQuery = useQuery<VdmIso[]>({ queryKey: ["vdm-isos"], queryFn: () => api.get("/api/vdm/isos"), refetchInterval: 30_000 });
  const nodesQuery = useQuery<VdmNode[]>({ queryKey: ["vdm-nodes"], queryFn: () => api.get("/api/vdm/nodes") });
  const storagesQuery = useQuery<VdmSharedStorage[]>({ queryKey: ["vdm-storage"], queryFn: () => api.get("/api/vdm/storage") });

  const copyMut = useMutation({
    mutationFn: (p: { sourceNode: string; filename: string; targetNode: string; targetStoragePool?: string; sharedStorageName?: string; type?: string }) => api.post("/api/vdm/isos/copy", p),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["vdm-tasks-recent"] }); navigate("/tasks"); },
  });
  const [uploadPercent, setUploadPercent] = useState(0);
  const uploadAbort = useRef<AbortController | null>(null);
  const uploadMut = useMutation({
    mutationFn: (p: { node: string; file: File; type: string; storagePool: string | undefined }) => {
      setUploadPercent(0);
      uploadAbort.current = new AbortController();
      return api.upload(`/api/vdm/nodes/${encodeURIComponent(p.node)}/storage/isos/upload`, uploadForm(p), { onProgress: setUploadPercent, signal: uploadAbort.current.signal });
    },
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ["vdm-tasks-recent"] }); void qc.invalidateQueries({ queryKey: ["vdm-isos"] }); },
  });
  // Closing the tab cuts the upload; leaving the page through the menu does not.
  useEffect(() => {
    if (!uploadMut.isPending) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [uploadMut.isPending]);
  const urlMut = useMutation({
    mutationFn: (p: { node: string; url: string; displayName: string; type: string; storagePool: string | undefined }) =>
      api.post(`/api/vdm/nodes/${encodeURIComponent(p.node)}/storage/isos/from-url`, p),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["vdm-tasks-recent"] }); navigate("/tasks"); },
  });
  const depotMut = useMutation({
    mutationFn: (p: { node: string; id: string; storagePool: string | undefined }) => api.post("/api/vdm/templates/depot/import", p),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["vdm-tasks-recent"] }); navigate("/tasks"); },
  });
  const deleteMut = useMutation({
    mutationFn: (p: { node: string; filename: string; type: string }) =>
      api.delete(`/api/vdm/nodes/${encodeURIComponent(p.node)}/storage/isos/${encodeURIComponent(p.filename)}?type=${encodeURIComponent(p.type)}`),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["vdm-isos"] }); },
  });

  const isos = isosQuery.data ?? [];
  const needle = search.trim().toLowerCase();
  const filtered = isos.filter((iso) => {
    if ((iso.type ?? "iso") !== typeFilter) return false;
    if (!needle) return true;
    return `${iso.filename} ${iso.nodeDisplayName} ${iso.nodeName}`.toLowerCase().includes(needle);
  });
  const downloadUrl = (iso: VdmIso) => `/api/vdm/nodes/${encodeURIComponent(iso.nodeName)}/isos/${encodeURIComponent(iso.filename)}/download${iso.type === "floppy" ? "?type=floppy" : ""}`;

  return (
    <div className="space-y-4">
      <PageHeader title={tr("ISO and templates")} detail={trn(isos.length, "{{count}} file on the nodes", "{{count}} files on the nodes")}>
          {isAdmin && (
            <>
              <button className="vdm-btn-primary" disabled={uploadMut.isPending} onClick={() => setShowUpload(true)}>
                <Upload className="h-4 w-4" />{tr("Upload")}
              </button>
              <button className="vdm-btn-secondary" onClick={() => setShowUrl(true)}>
                <Link2 className="h-4 w-4" />{tr("From URL")}
              </button>
              <button className="vdm-btn-secondary" onClick={() => setShowDepot(true)}>
                <LayoutGrid className="h-4 w-4" />{tr("Catalogue")}
              </button>
            </>
          )}
      </PageHeader>

      {(uploadMut.isPending || uploadMut.isError || uploadMut.isSuccess) && uploadMut.variables && (
        <div className="vdm-card p-3 space-y-2" role="status">
          <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
            <span className="min-w-0 break-all text-vdm-text">
              {uploadMut.isPending ? tr("Uploading") : uploadMut.isError ? tr("Not uploaded:") : tr("Sent:")} <span className="font-mono text-xs">{uploadMut.variables.file.name}</span> → {uploadMut.variables.node}
            </span>
            {uploadMut.isPending
              ? <button className="vdm-btn-ghost text-xs" onClick={() => uploadAbort.current?.abort()}>{tr("Cancel")}</button>
              : <button className="vdm-btn-ghost text-xs" onClick={() => uploadMut.reset()}>{tr("Dismiss")}</button>}
          </div>
          {uploadMut.isPending && (
            <div className="flex items-center gap-3 text-xs text-vdm-textMuted">
              <div className="progress-bar" role="progressbar" aria-valuenow={uploadPercent} aria-valuemin={0} aria-valuemax={100}><div className="progress-fill" style={{ width: `${uploadPercent}%` }} /></div>
              <span className="tabular-nums">{uploadPercent}%</span>
            </div>
          )}
          {uploadMut.isPending && <p className="text-xs text-vdm-textMuted">{tr("Keep this tab open until the end.")}</p>}
          {uploadMut.isError && <p className="text-xs text-vdm-danger">{uploadMut.error.message}</p>}
          {uploadMut.isSuccess && <p className="text-xs text-vdm-textMuted">{tr("The VDM hands it to the node; follow it in Tasks.")}</p>}
        </div>
      )}

      <Tabs tabs={TYPES} value={typeFilter} onChange={setTypeFilter} />
      <input type="search" aria-label={tr("Search")} className="vdm-input sm:max-w-xs" placeholder={tr("Search a file or a node…")} value={search} onChange={(e) => setSearch(e.target.value)} />

      <div className="vdm-card overflow-x-auto">
        {isosQuery.isLoading ? (
          <Loading />
        ) : filtered.length === 0 ? (
          <div className="p-10 text-center text-sm text-vdm-textMuted">{isosQuery.error?.message ?? tr("No files found.")}</div>
        ) : (
          <table className="vdm-table vdm-table-stack">
            <thead><tr><th>{tr("Name")}</th><th>{tr("Node")}</th><th>{tr("Size")}</th><th>{tr("Storage")}</th><th></th></tr></thead>
            <tbody>
              {filtered.map((iso) => (
                <tr key={`${iso.nodeName}:${iso.storagePool ?? ""}:${iso.filename}`} className="hover:bg-vdm-bg/40">
                  <td data-cell="title">
                    <div className="flex items-center gap-2 min-w-0">
                      <TypeIcon className="h-4 w-4 shrink-0 text-text-500" />
                      <span className="font-mono text-xs text-vdm-text sm:truncate sm:max-w-md max-sm:break-all" title={iso.filename}>{iso.filename}</span>
                    </div>
                  </td>
                  <td data-label={tr("Node")} className="text-sm text-vdm-textMuted">{iso.nodeDisplayName}</td>
                  <td data-label={tr("Size")} className="text-xs text-vdm-textMuted">{formatBytes(iso.sizeBytes)}</td>
                  <td data-label={tr("Storage")} className="text-xs text-vdm-textMuted">{iso.storagePool ?? "local"}</td>
                  <td data-cell="actions" className="sm:text-right whitespace-nowrap max-sm:flex-wrap">
                    <a className="icon-btn" href={downloadUrl(iso)} aria-label={tr("Download {{name}}", { name: iso.filename })} title={tr("Download")}>
                      <Download className="h-4 w-4" />
                    </a>
                    {isAdmin && (
                      <>
                        <button className="icon-btn" onClick={() => setCopyTarget(iso)} aria-label={tr("Copy {{name}} to another node", { name: iso.filename })} title={tr("Copy to another node")}>
                          <Copy className="h-4 w-4" />
                        </button>
                        <button className="icon-btn hover:!text-vdm-danger" aria-label={tr("Delete {{name}}", { name: iso.filename })} title={tr("Delete")} onClick={async () => {
                          if (await confirm({ title: tr("Delete {{filename}}?", { filename: iso.filename }), message: tr("This file is permanently removed from node {{nodeDisplayName}}.", { nodeDisplayName: iso.nodeDisplayName }), confirmLabel: tr("Delete") })) {
                            deleteMut.mutate({ node: iso.nodeName, filename: iso.filename, type: iso.type ?? "iso" });
                          }
                        }}>
                          <Trash2 className="h-4 w-4" />
                        </button>
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {/* Mounted while open only: each one starts empty, and the catalogue is only fetched when asked for. */}
      {copyTarget && <CopyIsoModal key={`${copyTarget.nodeName}:${copyTarget.filename}`} iso={copyTarget} nodes={nodesQuery.data ?? []} storages={storagesQuery.data ?? []}
        onClose={() => setCopyTarget(null)}
        onSubmit={(t, p, s) => copyMut.mutateAsync({ sourceNode: copyTarget.nodeName, filename: copyTarget.filename, targetNode: t, targetStoragePool: p, sharedStorageName: s, type: copyTarget.type ?? "iso" })} />}
      {showUpload && <UploadModal nodes={nodesQuery.data ?? []} storages={storagesQuery.data ?? []}
        onClose={() => setShowUpload(false)}
        onSubmit={(n, f, t, s) => uploadMut.mutate({ node: n, file: f, type: t, storagePool: s })} />}
      {showUrl && <UrlModal nodes={nodesQuery.data ?? []} storages={storagesQuery.data ?? []}
        onClose={() => setShowUrl(false)}
        onSubmit={(n, u, d, t, s) => urlMut.mutateAsync({ node: n, url: u, displayName: d, type: t, storagePool: s })} />}
      {showDepot && <DepotModal nodes={nodesQuery.data ?? []} storages={storagesQuery.data ?? []}
        onClose={() => setShowDepot(false)}
        onSubmit={(n, id, s) => depotMut.mutateAsync({ node: n, id, storagePool: s })} />}
      {confirmDialog}
    </div>
  );
}
