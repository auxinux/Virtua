import { useMemo, useState } from "react";
import { tr, trn } from "@/lib/i18n";
import { Select } from "@/components/ui/Select";
import { useNavigate } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/api/client";
import { useVdmAuth } from "@/hooks/useVdmAuth";
import { useSubmit } from "@/hooks/useSubmit";
import { Modal } from "@/components/ui/Dialogs";
import { useConfirm } from "@/hooks/useDialog";
import PbsSection from "@/components/PbsSection";
import type { VdmBackupItem, VdmBackupJob, VdmBackupRepository, VdmNode } from "@/types/vdm";
import { formatBytes, formatDateTime } from "@/lib/format";
import { PageHeader, Spinner } from "@/components/ui/page";
import { Tabs } from "@/components/ui/Tabs";
import { Database, Plus, Trash2 } from "lucide-react";

const STATUS_LABELS: Record<string, string> = { available: tr("Available"), missing: tr("Missing"), deleted: tr("Deleted") };
function StatusBadge({ status }: { status: string }) {
  const cls = status === "available" ? "pill-green" : "pill-red";
  return <span className={cls}>{STATUS_LABELS[status] ?? status}</span>;
}

function RestoreModal({ item, nodes, onClose, onRestore }: {
  item: VdmBackupItem;
  nodes: VdmNode[];
  onClose: () => void;
  onRestore: (targetNode: string, name: string) => Promise<unknown>;
}) {
  const { submit, pending, error } = useSubmit(onClose);
  const online = nodes.filter((n) => n.status === "online");
  const [targetNode, setTargetNode] = useState("");
  const [name, setName] = useState(item.resourceName);
  const resolved = targetNode || (online.find((n) => n.name === item.sourceNode) ?? online[0])?.name || "";
  return (
    <Modal open onClose={onClose} maxWidth="max-w-md">
        <h3 className="text-base font-semibold text-vdm-text">{tr("Restore backup")}</h3>
        <p className="text-xs text-vdm-textMuted break-all font-mono">{item.filename}</p>
        <div>
          <label className="vdm-label">{tr("Target node")}</label>
          <Select className="vdm-input" value={resolved} onChange={(e) => setTargetNode(e.target.value)}>
            {online.length === 0 && <option value="">{tr("No online node")}</option>}
            {online.map((n) => <option key={n.name} value={n.name}>{n.displayName}</option>)}
          </Select>
        </div>
        <div>
          <label className="vdm-label">{tr("Restored resource name")}</label>
          <input className="vdm-input font-mono" value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        {error && <p role="alert" className="text-sm text-vdm-danger break-words">{error}</p>}
        <div className="flex gap-2 justify-end">
          <button className="vdm-btn-ghost" onClick={onClose}>{tr("Cancel")}</button>
          <button className="vdm-btn-primary" disabled={pending || !resolved || !name.trim()} onClick={() => void submit(() => onRestore(resolved, name.trim()))}>
            {pending ? tr("Starting…") : tr("Restore")}
          </button>
        </div>
    </Modal>
  );
}

function AddJobModal({ repositories, nodes, onClose, onAdd }: {
  repositories: VdmBackupRepository[];
  nodes: VdmNode[];
  onClose: () => void;
  onAdd: (data: { name: string; repositoryId: number; resourceType: string; resourceName: string; sourceNode: string; intervalMinutes: number }) => Promise<unknown>;
}) {
  const { submit, pending, error } = useSubmit(onClose);
  const [form, setForm] = useState({ name: "", repositoryId: "", resourceType: "vm", resourceName: "", sourceNode: "", intervalMinutes: "1440" });
  // Suggests the guests of the chosen node: a mistyped name was only found out by
  // the job failing every night.
  const guestPath = form.resourceType === "vm" ? "vms" : "lxc";
  const guests = useQuery<Array<{ name: string }>>({
    queryKey: [`vdm-${guestPath}`, form.sourceNode],
    queryFn: () => api.get(`/api/vdm/${guestPath}?node=${encodeURIComponent(form.sourceNode)}`),
    enabled: !!form.sourceNode,
  });
  const names = (guests.data ?? []).map((g) => g.name);
  const unknownGuest = guests.isSuccess && !!form.resourceName && !names.includes(form.resourceName);
  const onlineNodes = nodes.filter((n) => n.status === "online");
  const set = (k: string, v: string) => setForm((f) => ({ ...f, [k]: v }));
  const canSubmit = form.name && form.repositoryId && form.resourceName && form.sourceNode;
  return (
    <Modal open onClose={onClose} maxWidth="max-w-lg" closeOnBackdrop={false}>
        <h3 className="text-base font-semibold text-vdm-text">{tr("New backup schedule")}</h3>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div className="sm:col-span-2"><label className="vdm-label">{tr("Job name")}</label>
            <input className="vdm-input" placeholder="nightly-web" value={form.name} onChange={(e) => set("name", e.target.value)} /></div>
          <div><label className="vdm-label">{tr("Repository")}</label>
            <Select className="vdm-input" value={form.repositoryId} onChange={(e) => set("repositoryId", e.target.value)}>
              <option value="">{tr("Select…")}</option>
              {repositories.map((r) => <option key={r.id} value={r.id}>{r.displayName}</option>)}
            </Select></div>
          <div><label className="vdm-label">{tr("Source node")}</label>
            <Select className="vdm-input" value={form.sourceNode} onChange={(e) => set("sourceNode", e.target.value)}>
              <option value="">{tr("Select…")}</option>
              {onlineNodes.map((n) => <option key={n.name} value={n.name}>{n.displayName}</option>)}
            </Select></div>
          <div><label className="vdm-label">{tr("Resource type")}</label>
            <Select className="vdm-input" value={form.resourceType} onChange={(e) => set("resourceType", e.target.value)}>
              <option value="vm">VM</option><option value="lxc">LXC</option>
            </Select></div>
          <div><label className="vdm-label">{tr("Resource name")}</label>
            <input className="vdm-input font-mono" placeholder="my-vm" list="vdm-job-guests" value={form.resourceName} onChange={(e) => set("resourceName", e.target.value)} />
            <datalist id="vdm-job-guests">{names.map((n) => <option key={n} value={n} />)}</datalist>
            {unknownGuest && <p className="mt-1 text-xs text-vdm-warning">{tr("Not found on this node.")}</p>}</div>
          <div className="sm:col-span-2"><label className="vdm-label">{tr("Frequency")}</label>
            <Select className="vdm-input" value={form.intervalMinutes} onChange={(e) => set("intervalMinutes", e.target.value)}>
              <option value="60">{tr("Hourly")}</option><option value="1440">{tr("Daily")}</option><option value="10080">{tr("Weekly")}</option>
            </Select></div>
        </div>
        {error && <p role="alert" className="text-sm text-vdm-danger break-words">{error}</p>}
        <div className="flex gap-2 justify-end">
          <button className="vdm-btn-ghost" onClick={onClose}>{tr("Cancel")}</button>
          <button className="vdm-btn-primary" disabled={!canSubmit || pending} onClick={() => void submit(() => onAdd({ ...form, repositoryId: Number(form.repositoryId), intervalMinutes: Number(form.intervalMinutes) }))}>
            {pending ? tr("Adding…") : tr("Add schedule")}
          </button>
        </div>
    </Modal>
  );
}

export default function BackupsPage() {
  const { isAdmin } = useVdmAuth();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { confirm, dialog: confirmDialog } = useConfirm();
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [typeFilter, setTypeFilter] = useState("all");
  const [restoreTarget, setRestoreTarget] = useState<VdmBackupItem | null>(null);
  const [view, setView] = useState<"backups" | "schedules" | "pbs">("backups");
  const [showAddJob, setShowAddJob] = useState(false);

  const backups = useQuery<VdmBackupItem[]>({ queryKey: ["vdm-backups"], queryFn: () => api.get("/api/vdm/backups"), refetchInterval: 10_000 });
  const repositories = useQuery<VdmBackupRepository[]>({ queryKey: ["vdm-backup-repositories"], queryFn: () => api.get("/api/vdm/backup-repositories") });
  const nodes = useQuery<VdmNode[]>({ queryKey: ["vdm-nodes"], queryFn: () => api.get("/api/vdm/nodes") });
  const jobs = useQuery<VdmBackupJob[]>({ queryKey: ["vdm-backup-jobs"], queryFn: () => api.get("/api/vdm/backup-jobs"), refetchInterval: 15_000 });

  const verify = useMutation({
    mutationFn: (id: string) => api.post(`/api/vdm/backups/${encodeURIComponent(id)}/verify`),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["vdm-backups"] }),
  });
  const restore = useMutation({
    mutationFn: ({ id, targetNode, name }: { id: string; targetNode: string; name: string }) =>
      api.post(`/api/vdm/backups/${encodeURIComponent(id)}/restore`, { targetNode, name }),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: ["vdm-tasks"] }); navigate("/tasks"); },
  });
  const createJob = useMutation({
    mutationFn: (data: { name: string; repositoryId: number; resourceType: string; resourceName: string; sourceNode: string; intervalMinutes: number }) => api.post("/api/vdm/backup-jobs", data),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["vdm-backup-jobs"] }),
  });
  const deleteJob = useMutation({ mutationFn: (id: string) => api.delete(`/api/vdm/backup-jobs/${encodeURIComponent(id)}`), onSuccess: () => queryClient.invalidateQueries({ queryKey: ["vdm-backup-jobs"] }) });
  const deleteBackup = useMutation({ mutationFn: (id: string) => api.delete(`/api/vdm/backups/${encodeURIComponent(id)}`), onSuccess: () => queryClient.invalidateQueries({ queryKey: ["vdm-backups"] }) });

  const repositoryById = useMemo(() => new Map((repositories.data ?? []).map((r) => [r.id, r])), [repositories.data]);

  const all = backups.data ?? [];
  const filtered = all.filter((item) => {
    if (search && !item.resourceName.toLowerCase().includes(search.toLowerCase()) && !item.filename.toLowerCase().includes(search.toLowerCase())) return false;
    if (statusFilter !== "all" && item.status !== statusFilter) return false;
    if (typeFilter !== "all" && item.resourceType !== typeFilter) return false;
    return true;
  });

  return (
    <div className="space-y-5">
      <PageHeader title={tr("Backups")} detail={[
        trn(all.length, "{{count}} backup", "{{count}} backups"),
        formatBytes(all.reduce((sum, item) => sum + item.sizeBytes, 0)),
        trn(all.filter((item) => item.verifiedAt).length, "{{count}} verified copy", "{{count}} verified copies"),
      ].join(" · ")}>
        {isAdmin && view !== "pbs" && <button className="vdm-btn-primary" onClick={() => setShowAddJob(true)}><Plus className="h-4 w-4" />{tr("New schedule")}</button>}
      </PageHeader>

      {isAdmin && (
        <Tabs value={view} onChange={setView} tabs={[["backups", tr("Backups")], ["schedules", tr("Schedules ({{count}})", { count: jobs.data?.length ?? 0 })], ["pbs", tr("Proxmox Backup Server")]]} />
      )}

      {view === "backups" && <>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {(repositories.data ?? []).map((r) => {
          const items = all.filter((b) => b.repositoryId === r.id);
          const used = items.reduce((s, i) => s + i.sizeBytes, 0);
          return (
            <div key={r.id} className="vdm-card p-3">
              <div className="flex items-center gap-2">
                <Database className="h-4 w-4 text-text-500" />
                <span className="font-medium text-vdm-text flex-1 truncate">{r.displayName}</span>
              </div>
              <p className="text-xs text-vdm-textMuted mt-1">{tr("Storage: {{storageName}}", { storageName: r.storageName })}</p>
              <p className="text-xs text-vdm-textMuted">{tr("Kept: {{retentionDaily}} daily, {{retentionWeekly}} weekly, {{retentionMonthly}} monthly", { retentionDaily: r.retentionDaily, retentionWeekly: r.retentionWeekly, retentionMonthly: r.retentionMonthly })}</p>
              <p className="text-xs text-vdm-textMuted mt-1">{trn(items.length, "{{count}} backup", "{{count}} backups")} · {formatBytes(used)}{r.quotaBytes ? ` / ${formatBytes(r.quotaBytes)}` : ""}</p>
            </div>
          );
        })}
      </div>

      <div className="flex gap-2 flex-wrap">
        <input type="search" aria-label={tr("Search")} className="vdm-input w-full sm:w-72" placeholder={tr("Search resource or file…")} value={search} onChange={(e) => setSearch(e.target.value)} />
        <Select aria-label={tr("Status")} className="vdm-input w-44 flex-1 sm:flex-none" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
          <option value="all">{tr("All statuses")}</option><option value="available">{tr("Available")}</option><option value="missing">{tr("Missing")}</option><option value="deleted">{tr("Deleted")}</option>
        </Select>
        <Select aria-label={tr("Type")} className="vdm-input w-44 flex-1 sm:flex-none" value={typeFilter} onChange={(e) => setTypeFilter(e.target.value)}>
          <option value="all">{tr("All types")}</option><option value="vm">VM</option><option value="lxc">LXC</option>
        </Select>
      </div>

      <div className="vdm-card overflow-x-auto">
        <table className="vdm-table vdm-table-stack">
          <thead><tr><th>{tr("Resource")}</th><th>{tr("Node")}</th><th>{tr("Repository")}</th><th>{tr("File")}</th><th>{tr("Size")}</th><th>{tr("Status")}</th><th>{tr("Created")}</th><th /></tr></thead>
          <tbody>
            {backups.isLoading ? (
              <tr><td colSpan={8} className="text-center py-8"><Spinner className="mx-auto h-6 w-6" /></td></tr>
            ) : filtered.length === 0 ? (
              <tr><td colSpan={8} className="py-8 text-center text-vdm-textMuted">{backups.error?.message ?? tr("No backups match the current filters")}</td></tr>
            ) : filtered.map((item) => (
              <tr key={item.id}>
                <td data-cell="title"><span className="pill-gray uppercase mr-2">{item.resourceType}</span>{item.resourceName}</td>
                <td data-label={tr("Node")}>{item.sourceNode}</td>
                <td data-label={tr("Repository")}>{repositoryById.get(item.repositoryId)?.displayName ?? item.repositoryId}</td>
                <td data-label={tr("File")} className="font-mono text-xs sm:max-w-56 sm:truncate max-sm:break-all" title={item.filename}>{item.filename}</td>
                <td data-label={tr("Size")} className="whitespace-nowrap">{formatBytes(item.sizeBytes)}</td>
                <td data-label={tr("Status")}><StatusBadge status={item.status} />{item.verifiedAt && <div className="text-[10px] text-vdm-success">{tr("✓ verified")}</div>}</td>
                <td data-label={tr("Created")} className="text-xs whitespace-nowrap">{formatDateTime(item.createdAt)}</td>
                <td data-cell="actions" className="whitespace-nowrap">
                  <div className="flex items-center gap-1 sm:justify-end">
                  {isAdmin && <button className="vdm-btn-ghost text-xs" disabled={verify.isPending && verify.variables === item.id} onClick={() => verify.mutate(item.id)}>{verify.isPending && verify.variables === item.id ? tr("Verifying…") : tr("Verify")}</button>}
                  {isAdmin && item.status === "available" && <button className="vdm-btn-secondary text-xs" onClick={() => setRestoreTarget(item)}>{tr("Restore")}</button>}
                  {isAdmin && <button className="icon-btn hover:!text-vdm-danger" aria-label={tr("Delete {{name}}", { name: item.filename })} onClick={async () => { if (await confirm({ title: tr("Delete backup {{filename}}?", { filename: item.filename }), message: tr("The backup of {{resourceName}} from {{date}} is permanently removed.", { resourceName: item.resourceName, date: formatDateTime(item.createdAt) }), confirmLabel: tr("Delete") })) deleteBackup.mutate(item.id); }}><Trash2 className="h-4 w-4" /></button>}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {verify.error && <p className="text-sm text-vdm-danger">{verify.error.message}</p>}
      </>}

      {isAdmin && view === "schedules" && (
        <div className="vdm-card divide-y divide-vdm-border/50">
          {(jobs.data ?? []).length === 0 ? (
            <div className="px-4 py-4 text-sm text-vdm-textMuted">{tr("No backup schedules yet. Create one to automate backups.")}</div>
          ) : (jobs.data ?? []).map((job) => (
            <div key={job.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 text-sm">
              <span className="font-medium flex-1">{job.name}</span>
              <span className="pill-gray uppercase">{job.resourceType}</span>
              <span className="text-vdm-textMuted">{job.resourceName} · {job.sourceNode}</span>
              <span className="text-xs text-vdm-textMuted">{tr("Next: {{date}}", { date: formatDateTime(job.nextRunAt) })}</span>
              {isAdmin && <button className="icon-btn hover:!text-vdm-danger" aria-label={tr("Delete {{name}}", { name: job.name })} disabled={deleteJob.isPending} onClick={async () => {
                if (await confirm({ title: tr("Delete schedule {{name}}?", { name: job.name }), message: tr("{{resourceName}} on {{sourceNode}} is no longer backed up by it. Existing backups are kept.", { resourceName: job.resourceName, sourceNode: job.sourceNode }), confirmLabel: tr("Delete") })) deleteJob.mutate(job.id);
              }}><Trash2 className="h-4 w-4" /></button>}
            </div>
          ))}
        </div>
      )}

      {isAdmin && view === "pbs" && <PbsSection nodes={nodes.data ?? []} />}

      {/* One form per backup: a name typed for one was kept and used for the next. */}
      {restoreTarget && (
        <RestoreModal
          key={restoreTarget.id}
          item={restoreTarget}
          nodes={nodes.data ?? []}
          onClose={() => setRestoreTarget(null)}
          onRestore={(targetNode, name) => restore.mutateAsync({ id: restoreTarget.id, targetNode, name })}
        />
      )}
      {showAddJob && (
        <AddJobModal
          repositories={repositories.data ?? []}
          nodes={nodes.data ?? []}
          onClose={() => setShowAddJob(false)}
          onAdd={(data) => createJob.mutateAsync(data)}
        />
      )}
      {confirmDialog}
    </div>
  );
}
