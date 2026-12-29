import { Suspense, lazy, useEffect, useState } from "react";
import { useParams, useNavigate, Link } from "react-router-dom";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "@/api/client";
import { buildAllResourceRows, type AllResourceRow } from "@/lib/allResources";
import type { VdmVm, VdmVmInfo, VdmVmStats, VdmLxc, VdmDocker, VdmNode, VdmSharedStorage, VdmSnapshot, VdmTask } from "@/types/vdm";
import { LogsModal } from "@/components/LogsModal";
import type { ConsoleMode } from "@/components/ConsoleModal";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { PowerButtons } from "@/components/PowerButtons";
import { StateChip } from "@/components/ui/StateChip";
import { VmConfigForm, VmHardwarePanel, LxcConfigForm, DockerConfigForm, DockerExec, LxcNetworks, DockerNetworks, LxcSnapshots } from "@/components/ResourcePanels";
import { ResourceMetaPanel } from "@/components/ResourceMetaPanel";
import { resourceLabel } from "@/lib/resourceLabel";
import { MigrateModal, CloneModal, BackupModal, DockerTransferModal } from "@/components/TransferModals";
import { PbsBackupModal } from "@/components/PbsBackupModal";
import { ResourceContextMenu, type ResourceMenuTarget } from "@/components/ResourceContextMenu";
import { ContextMenuState } from "@/components/ui/ContextMenu";
import { useConfirm, usePrompt } from "@/hooks/useDialog";
import { useVdmAuth } from "@/hooks/useVdmAuth";

// Only once a console is opened, never with the inventory.
const ConsoleModal = lazy(() => import("@/components/ConsoleModal").then((m) => ({ default: m.ConsoleModal })));

function Icon({ path, className = "w-4 h-4" }: { path: string; className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5}>
      <path strokeLinecap="round" strokeLinejoin="round" d={path} />
    </svg>
  );
}

function formatBytes(bytes: number) {
  if (!bytes) return "—";
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

function StatBar({ label, used, total, bytes = true }: { label: string; used: number; total: number; bytes?: boolean }) {
  const pct = total === 0 ? 0 : Math.min(100, Math.round(used / total * 100));
  const color = pct > 90 ? "progress-fill-danger" : pct > 70 ? "progress-fill-warning" : "progress-fill";
  return (
    <div className="space-y-1">
      <div className="flex justify-between text-xs text-vdm-textMuted">
        <span>{label}</span>
        <span>{pct}%</span>
      </div>
      <div className="progress-bar"><div className={color} style={{ width: `${pct}%` }} /></div>
      <div className="flex justify-between text-xs text-vdm-textMuted/70">
        <span>{bytes ? formatBytes(used) : `${used.toFixed(1)}%`}</span><span>{bytes ? formatBytes(total) : `${total}%`}</span>
      </div>
    </div>
  );
}

function AgentStatus({ label, present, connected, responding }: { label: string; present?: boolean; connected?: boolean; responding?: boolean }) {
  const state = !present ? "Not configured" : responding === false ? "Not responding" : connected ? "Connected" : "Disconnected";
  const cls = !present ? "pill-gray" : (responding === false || !connected) ? "pill-yellow" : "pill-green";
  return <div className="flex items-center justify-between rounded border border-vdm-border px-3 py-2 text-xs"><span className="text-vdm-textMuted">{label}</span><span className={cls}>{state}</span></div>;
}

/** Greys out every field and button inside for a read-only account (the server refuses them anyway). */
function AdminOnly({ children }: { children: React.ReactNode }) {
  const { isAdmin } = useVdmAuth();
  return (
    <fieldset disabled={!isAdmin} className="min-w-0">
      {!isAdmin && <p className="mb-3 text-xs text-vdm-textMuted">Read-only account: these settings can only be changed by an administrator.</p>}
      {children}
    </fieldset>
  );
}

// ── Action Modal (power actions, migrate, clone, backup) ──────────────────
function ActionButton({ label, icon, onClick, variant = "ghost", disabled }: { label: string; icon: string; onClick: () => void; variant?: "ghost" | "primary" | "danger" | "success" | "warning"; disabled?: boolean }) {
  const cls = {
    ghost: "vdm-btn-ghost", primary: "vdm-btn-primary",
    danger: "vdm-btn-danger", success: "vdm-btn-success", warning: "vdm-btn-warning",
  }[variant];
  return (
    <button className={cls} onClick={onClick} disabled={disabled}>
      <Icon path={icon} className="w-3.5 h-3.5" />{label}
    </button>
  );
}

/**
 * Console of a detail page. `openInitially`: the page was reached through
 * ".../console" (menu entry "Console"); closing goes back to the plain address.
 */
function useConsole(openInitially: boolean, target: { type: "vms" | "lxc" | "docker"; node: string; name: string; title: string; href: string }) {
  const navigate = useNavigate();
  const [mode, setMode] = useState<ConsoleMode | null>(openInitially ? "term" : null);
  useEffect(() => { if (openInitially) setMode("term"); }, [openInitially]);
  const close = () => {
    setMode(null);
    if (openInitially) navigate(target.href, { replace: true });
  };
  const view = mode && (
    <ErrorBoundary>
      <Suspense fallback={null}>
        <ConsoleModal open onClose={close} type={target.type} node={target.node} name={target.name} title={target.title} mode={mode} />
      </Suspense>
    </ErrorBoundary>
  );
  return { openConsole: setMode, view };
}

/** Loading, or why the guest cannot be shown (it is not always "not found"). */
function DetailPlaceholder({ query, what }: { query: { isLoading: boolean; error: Error | null; refetch: () => unknown }; what: string }) {
  if (query.isLoading) return <div className="flex items-center justify-center h-40"><div className="w-6 h-6 border-2 border-vdm-accent border-t-transparent rounded-full animate-spin" /></div>;
  return (
    <div className="p-4 sm:p-6 space-y-3">
      <p className="text-sm text-vdm-danger break-words">{query.error?.message ?? `${what} not found`}</p>
      <button className="vdm-btn-ghost" onClick={() => void query.refetch()}>Try again</button>
    </div>
  );
}

/** The last refresh failed: what is shown is older than it looks. */
function StaleNotice({ error }: { error: Error | null }) {
  if (!error) return null;
  return <p role="status" className="rounded border border-vdm-warning/40 bg-vdm-warning/10 px-3 py-2 text-xs text-vdm-warning break-words">Not refreshed, this is the last known state: {error.message}</p>;
}

interface DetailProps { nodeName: string; name: string; openConsole: boolean; href: string }

// ── VM Detail Panel ────────────────────────────────────────────────────────
function VmDetail({ nodeName, name: vmName, openConsole: consoleRequested, href }: DetailProps) {
  const qc = useQueryClient();
  const { isAdmin } = useVdmAuth();
  const { openConsole, view: consoleView } = useConsole(consoleRequested && isAdmin, { type: "vms", node: nodeName, name: vmName, title: vmName, href });
  const [tab, setTab] = useState<"summary" | "config" | "hardware" | "snapshots" | "tasks">("summary");
  const [showMigrate, setShowMigrate] = useState(false);
  const [showClone, setShowClone] = useState(false);
  const [showBackup, setShowBackup] = useState(false);
  const [showPbsBackup, setShowPbsBackup] = useState(false);
  const [showLogs, setShowLogs] = useState(false);
  const navigate = useNavigate();
  const { confirm, dialog: confirmDialog } = useConfirm();
  const { prompt, dialog: promptDialog } = usePrompt();

  const vmQuery = useQuery<VdmVmInfo>({
    queryKey: ["vdm-vm", nodeName, vmName],
    queryFn: () => api.get(`/api/vdm/vms/${encodeURIComponent(nodeName)}/${encodeURIComponent(vmName)}`),
    refetchInterval: 10_000,
  });
  const statsQuery = useQuery<VdmVmStats>({
    queryKey: ["vdm-vm-stats", nodeName, vmName],
    queryFn: () => api.get(`/api/vdm/vms/${encodeURIComponent(nodeName)}/${encodeURIComponent(vmName)}/stats`),
    refetchInterval: 5_000,
    enabled: vmQuery.data?.state === "running",
  });
  const snapsQuery = useQuery<VdmSnapshot[]>({
    queryKey: ["vdm-vm-snaps", nodeName, vmName],
    queryFn: () => api.get(`/api/vdm/vms/${encodeURIComponent(nodeName)}/${encodeURIComponent(vmName)}/snapshots`),
    enabled: tab === "snapshots",
  });
  const nodesQuery = useQuery<VdmNode[]>({ queryKey: ["vdm-nodes"], queryFn: () => api.get("/api/vdm/nodes") });
  const storagesQuery = useQuery<VdmSharedStorage[]>({ queryKey: ["vdm-storage"], queryFn: () => api.get("/api/vdm/storage") });

  const snapMut = useMutation({
    mutationFn: (snapName: string) => api.post(`/api/vdm/vms/${encodeURIComponent(nodeName)}/${encodeURIComponent(vmName)}/snapshot`, { snapName }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["vdm-vm-snaps", nodeName, vmName] }),
  });
  const rollbackMut = useMutation({
    mutationFn: (snap: string) => api.post(`/api/vdm/vms/${encodeURIComponent(nodeName)}/${encodeURIComponent(vmName)}/snapshot/${encodeURIComponent(snap)}/rollback`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["vdm-vm", nodeName, vmName] }),
  });

  const delSnapMut = useMutation({
    mutationFn: (snap: string) => api.delete(`/api/vdm/vms/${encodeURIComponent(nodeName)}/${encodeURIComponent(vmName)}/snapshot/${encodeURIComponent(snap)}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["vdm-vm-snaps", nodeName, vmName] }),
  });
  // A rollback and a deletion at the same time would be refused, or worse.
  const snapBusy = snapMut.isPending || rollbackMut.isPending || delSnapMut.isPending;
  const migrateMut = useMutation({
    mutationFn: (p: { targetNode: string; sharedStorageName?: string; targetStoragePool?: string; deleteSource: boolean; shutdownSource: boolean }) =>
      api.post<VdmTask>(`/api/vdm/vms/${encodeURIComponent(nodeName)}/${encodeURIComponent(vmName)}/migrate`, p),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["vdm-tasks-recent"] }); navigate("/tasks"); },
  });
  const cloneMut = useMutation({
    mutationFn: (p: { newName: string; targetNode: string; targetStoragePool?: string; sharedStorageName?: string }) =>
      api.post(`/api/vdm/vms/${encodeURIComponent(nodeName)}/${encodeURIComponent(vmName)}/clone`, p),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["vdm-tasks-recent"] }); navigate("/tasks"); },
  });
  const backupMut = useMutation({
    mutationFn: (sharedStorageName: string) => api.post(`/api/vdm/vms/${encodeURIComponent(nodeName)}/${encodeURIComponent(vmName)}/backup`, { sharedStorageName }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["vdm-tasks-recent"] }); navigate("/tasks"); },
  });

  const vm = vmQuery.data;
  const stats = statsQuery.data;
  const isRunning = vm?.state === "running";

  if (!vm) return <DetailPlaceholder query={vmQuery} what="VM" />;

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex items-start gap-3">
        <div className="flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-lg font-semibold text-vdm-text break-all">{resourceLabel(vm)}</h2>
            <StateChip state={vm.state} />
          </div>
          <p className="text-sm text-vdm-textMuted mt-0.5">{nodeName} · {vm.vcpus} vCPU · {vm.memoryMb} MB RAM</p>
        </div>
        {vmQuery.isFetching && <div className="w-4 h-4 border border-vdm-accent border-t-transparent rounded-full animate-spin mt-1" />}
      </div>

      <StaleNotice error={vmQuery.error} />

      {/* Action toolbar */}
      <div className="flex flex-wrap gap-2 p-3 bg-vdm-bg rounded-lg border border-vdm-border">
        {isAdmin && <PowerButtons kind="vm" node={nodeName} id={vm.name} name={vm.name} state={vm.state} />}
        {isAdmin && <>
          <div className="hidden sm:block h-6 w-px bg-vdm-border self-center" />
          <ActionButton label="Migrate" icon="M7.5 21 3 16.5m0 0L7.5 12M3 16.5h13.5m0-13.5L21 7.5m0 0L16.5 12M21 7.5H7.5" onClick={() => setShowMigrate(true)} />
          <ActionButton label="Clone" icon="M15.75 17.25v3.375c0 .621-.504 1.125-1.125 1.125h-9.75a1.125 1.125 0 0 1-1.125-1.125V7.875c0-.621.504-1.125 1.125-1.125H6.75a9.06 9.06 0 0 1 1.5.124m7.5 10.376h3.375c.621 0 1.125-.504 1.125-1.125V11.25c0-4.46-3.243-8.161-7.5-8.876a9.06 9.06 0 0 0-1.5-.124H9.375c-.621 0-1.125.504-1.125 1.125v3.5m7.5 10.375H9.375a1.125 1.125 0 0 1-1.125-1.125v-9.25m12 6.625v-1.875a3.375 3.375 0 0 0-3.375-3.375h-1.5a1.125 1.125 0 0 1-1.125-1.125v-1.5a3.375 3.375 0 0 0-3.375-3.375H9.75" onClick={() => setShowClone(true)} />
          <ActionButton label="Backup" icon="M20.25 6.375c0 2.278-3.694 4.125-8.25 4.125S3.75 8.653 3.75 6.375m16.5 0c0-2.278-3.694-4.125-8.25-4.125S3.75 4.097 3.75 6.375m16.5 0v11.25c0 2.278-3.694 4.125-8.25 4.125s-8.25-1.847-8.25-4.125V6.375m16.5 2.625c0 2.278-3.694 4.125-8.25 4.125S3.75 11.278 3.75 9m16.5 2.625c0 2.278-3.694 4.125-8.25 4.125S3.75 13.903 3.75 11.625" onClick={() => setShowBackup(true)} />
          <ActionButton label="Back up to PBS" icon="M20.25 6.375c0 2.278-3.694 4.125-8.25 4.125S3.75 8.653 3.75 6.375m16.5 0c0-2.278-3.694-4.125-8.25-4.125S3.75 4.097 3.75 6.375m16.5 0v11.25c0 2.278-3.694 4.125-8.25 4.125s-8.25-1.847-8.25-4.125V6.375m16.5 2.625c0 2.278-3.694 4.125-8.25 4.125S3.75 11.278 3.75 9m16.5 2.625c0 2.278-3.694 4.125-8.25 4.125S3.75 13.903 3.75 11.625" onClick={() => setShowPbsBackup(true)} />
        </>}
        <ActionButton label="Logs" icon="M3.75 6.75h16.5M3.75 12h16.5m-16.5 5.25h16.5" onClick={() => setShowLogs(true)} />
        {isAdmin && <>
          <div className="hidden sm:block h-6 w-px bg-vdm-border self-center" />
          <ActionButton label="Console" icon="M6.75 7.5l3 2.25-3 2.25m4.5 0h3m-9 8.25h13.5A2.25 2.25 0 0 0 21 18V6a2.25 2.25 0 0 0-2.25-2.25H5.25A2.25 2.25 0 0 0 3 6v12a2.25 2.25 0 0 0 2.25 2.25Z" variant="primary" disabled={!isRunning} onClick={() => openConsole("term")} />
          <ActionButton label="Graphical" icon="M2.25 12.75V12a2.25 2.25 0 0 1 2.25-2.25h15A2.25 2.25 0 0 1 21.75 12v.75m-8.69-6.44-2.12-2.12a1.5 1.5 0 0 0-1.061-.44H4.5A2.25 2.25 0 0 0 2.25 6v12a2.25 2.25 0 0 0 2.25 2.25h15A2.25 2.25 0 0 0 21.75 18V9a2.25 2.25 0 0 0-2.25-2.25h-5.379a1.5 1.5 0 0 1-1.06-.44Z" disabled={!isRunning} onClick={() => openConsole("vnc")} />
          <ActionButton label="SPICE" icon="M9.75 17 9 20l-1 1h8l-1-1-.75-3M3 13h18M5 17h14a2 2 0 0 0 2-2V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2Z" disabled={!isRunning} onClick={() => openConsole("spice")} />
          <ActionButton label="RDP" icon="M12 16.5V21m0 0H7.5m4.5 0h4.5M3.75 4.5h16.5v12H3.75v-12Z" disabled={!isRunning} onClick={() => openConsole("rdp")} />
        </>}
      </div>

      {/* Tabs */}
      <div className="vdm-tabs">
        {(["summary", "config", "hardware", "snapshots", "tasks"] as const).map((t) => (
          <button key={t} onClick={() => setTab(t)} className={`px-3 py-2 text-sm capitalize transition-colors border-b-2 ${tab === t ? "border-vdm-accent text-vdm-accent" : "border-transparent text-vdm-textMuted hover:text-vdm-text"}`}>
            {t}
          </button>
        ))}
      </div>

      {/* Tab: Summary */}
      {tab === "summary" && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {stats && (
            <div className="vdm-card p-4 space-y-3">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-vdm-textMuted">Live Stats</h3>
              <StatBar label="CPU" used={stats.cpuUsagePercent} total={100} bytes={false} />
              <StatBar label="Memory" used={stats.memoryUsedMb * 1024 * 1024} total={stats.memoryTotalMb * 1024 * 1024} />
              <div className="grid grid-cols-2 gap-2 text-xs text-vdm-textMuted pt-1">
                <div><span className="text-vdm-textMuted/70">Disk R</span> <span className="text-vdm-text">{formatBytes(stats.diskReadBytes)}/s</span></div>
                <div><span className="text-vdm-textMuted/70">Disk W</span> <span className="text-vdm-text">{formatBytes(stats.diskWriteBytes)}/s</span></div>
                <div><span className="text-vdm-textMuted/70">Net ↓</span> <span className="text-vdm-text">{formatBytes(stats.netRxBytes)}/s</span></div>
                <div><span className="text-vdm-textMuted/70">Net ↑</span> <span className="text-vdm-text">{formatBytes(stats.netTxBytes)}/s</span></div>
              </div>
            </div>
          )}
          <div className="vdm-card p-4 space-y-2">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-vdm-textMuted">Configuration</h3>
            {[
              ["Architecture", vm.arch ?? "—"], ["Machine", vm.machine ?? "—"],
              ["Boot", vm.bootDevice ?? "—"], ["vCPUs", vm.vcpus ?? "—"],
              ["Memory", vm.memoryMb ? `${vm.memoryMb} MB` : "—"],
              ["UEFI", vm.uefi ? "Yes" : "No"], ["TPM", vm.tpmEnabled ? "Yes" : "No"],
              ["QEMU Agent", vm.qemuAgentEnabled ? "Yes" : "No"],
            ].map(([k, v]) => (
              <div key={k as string} className="flex justify-between text-xs">
                <span className="text-vdm-textMuted">{k}</span>
                <span className="text-vdm-text font-mono">{v as string}</span>
              </div>
            ))}
          </div>
          {stats && <div className="vdm-card md:col-span-2 p-4 space-y-2">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-vdm-textMuted">Guest Agents</h3>
            <div className="grid gap-2 sm:grid-cols-2">
              <AgentStatus label="QEMU Guest Agent" present={stats.guestAgentEnabled} connected={stats.guestAgentConnected} responding={stats.guestAgentRunning} />
              <AgentStatus label="SPICE Agent" present={stats.spiceAgentPresent} connected={stats.spiceAgentConnected} />
            </div>
            {stats.ipAddresses && stats.ipAddresses.length > 0 && <div className="flex justify-between gap-3 rounded border border-vdm-border px-3 py-2 text-xs"><span className="text-vdm-textMuted flex-shrink-0">Guest IP</span><span className="font-mono text-vdm-text text-right break-all">{stats.ipAddresses.join(", ")}</span></div>}
          </div>}
          <ResourceMetaPanel type="vms" node={nodeName} resourceKey={vm.name} realName={vm.name} className="md:col-span-2" />
          {vm.disks && vm.disks.length > 0 && (
            <div className="vdm-card p-4 space-y-2 md:col-span-2 min-w-0 overflow-x-auto">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-vdm-textMuted">Disks</h3>
              <table className="vdm-table"><thead><tr><th>Device</th><th>Path</th><th>Size</th><th>Format</th></tr></thead>
                <tbody>{vm.disks.map((d) => (
                  <tr key={d.device}><td className="font-mono">{d.device}</td><td className="text-vdm-textMuted text-xs truncate max-w-48">{d.source}</td><td>{formatBytes(d.sizeBytes)}</td><td>{d.format}</td></tr>
                ))}</tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Tab: Config */}
      {tab === "config" && <AdminOnly><VmConfigForm node={nodeName} name={vm.name} vm={vm as unknown as Record<string, unknown>} /></AdminOnly>}
      {tab === "hardware" && <AdminOnly><VmHardwarePanel node={nodeName} name={vm.name} vm={vm} /></AdminOnly>}

      {/* Tab: Snapshots */}
      {tab === "snapshots" && (
        <AdminOnly><div className="space-y-3">
          <div className="flex justify-end">
            <button className="vdm-btn-primary" disabled={snapBusy} onClick={async () => {
              const n = await prompt({ title: "New snapshot", label: "Snapshot name", placeholder: "snapshot-name" });
              if (n) snapMut.mutate(n);
            }}>{snapMut.isPending ? "Creating…" : "+ New Snapshot"}</button>
          </div>
          <div className="vdm-card divide-y divide-vdm-border/50">
            {(snapsQuery.data ?? []).length === 0 ? (
              <p className="px-4 py-6 text-sm text-vdm-textMuted text-center">{snapsQuery.isLoading ? "Loading…" : snapsQuery.error?.message ?? "No snapshots"}</p>
            ) : (snapsQuery.data ?? []).map((snap) => (
              <div key={snap.name} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
                <span className="font-mono text-sm text-vdm-text flex-1 basis-full sm:basis-0 break-all">{snap.name}</span>
                <span className="text-xs text-vdm-textMuted basis-full sm:basis-auto">{snap.createdAt ? new Date(snap.createdAt).toLocaleString() : "—"}</span>
                <button className="vdm-btn-warning text-xs" disabled={snapBusy} onClick={async () => { if (await confirm({ title: `Rollback to ${snap.name}?`, message: `Everything ${vm.name} wrote to its disks since this snapshot is lost.`, confirmLabel: "Rollback", tone: "warning" })) rollbackMut.mutate(snap.name); }}>{rollbackMut.isPending && rollbackMut.variables === snap.name ? "Rolling back…" : "Rollback"}</button>
                <button className="vdm-btn-danger text-xs" disabled={snapBusy} onClick={async () => { if (await confirm({ title: `Delete snapshot ${snap.name}?`, message: "This snapshot will be permanently removed.", confirmLabel: "Delete" })) delSnapMut.mutate(snap.name); }}>Delete</button>
              </div>
            ))}
          </div>
        </div></AdminOnly>
      )}

      {/* Modals */}
      <MigrateModal open={showMigrate} onClose={() => setShowMigrate(false)} resourceType="VM" resourceName={vm.name} sourceNode={nodeName}
        nodes={nodesQuery.data ?? []} storages={storagesQuery.data ?? []}
        onSubmit={(t, s, p, d) => migrateMut.mutateAsync({ targetNode: t, sharedStorageName: s, targetStoragePool: p, deleteSource: d, shutdownSource: d })} />
      <CloneModal open={showClone} onClose={() => setShowClone(false)} resourceType="VM" resourceName={vm.name} sourceNode={nodeName}
        nodes={nodesQuery.data ?? []} storages={storagesQuery.data ?? []}
        onSubmit={(n, t, p, s) => cloneMut.mutateAsync({ newName: n, targetNode: t, targetStoragePool: p, sharedStorageName: s })} />
      <BackupModal open={showBackup} onClose={() => setShowBackup(false)} resourceName={vm.name} storages={storagesQuery.data ?? []} onSubmit={(s) => backupMut.mutateAsync(s)} />
      <PbsBackupModal open={showPbsBackup} onClose={() => setShowPbsBackup(false)} kind="vm" node={nodeName} name={vm.name} onStarted={() => navigate("/tasks")} />
      <LogsModal open={showLogs} onClose={() => setShowLogs(false)} type="vms" node={nodeName} name={vm.name} title={vm.name} />
      {consoleView}
      {confirmDialog}
      {promptDialog}
    </div>
  );
}

// ── LXC Detail Panel ───────────────────────────────────────────────────────
function LxcDetail({ nodeName, name: ctName, openConsole: consoleRequested, href }: DetailProps) {
  const { isAdmin } = useVdmAuth();
  const { openConsole, view: consoleView } = useConsole(consoleRequested && isAdmin, { type: "lxc", node: nodeName, name: ctName, title: ctName, href });
  const navigate = useNavigate();
  const [showMigrate, setShowMigrate] = useState(false);
  const [showBackup, setShowBackup] = useState(false);
  const [showPbsBackup, setShowPbsBackup] = useState(false);
  const [showLogs, setShowLogs] = useState(false);
  const [tab, setTab] = useState<"summary" | "config" | "network" | "snapshots">("summary");

  const ctQuery = useQuery({
    queryKey: ["vdm-lxc", nodeName, ctName],
    queryFn: () => api.get<VdmLxc>(`/api/vdm/lxc/${encodeURIComponent(nodeName)}/${encodeURIComponent(ctName)}`),
    refetchInterval: 10_000,
  });
  const nodesQuery = useQuery<VdmNode[]>({ queryKey: ["vdm-nodes"], queryFn: () => api.get("/api/vdm/nodes") });
  const storagesQuery = useQuery<VdmSharedStorage[]>({ queryKey: ["vdm-storage"], queryFn: () => api.get("/api/vdm/storage") });

  const migrateMut = useMutation({
    mutationFn: (p: { targetNode: string; sharedStorageName?: string; targetStoragePool?: string; deleteSource: boolean; shutdownSource: boolean }) =>
      api.post(`/api/vdm/lxc/${encodeURIComponent(nodeName)}/${encodeURIComponent(ctName)}/migrate`, p),
    onSuccess: () => navigate("/tasks"),
  });
  const backupMut = useMutation({
    mutationFn: (sharedStorageName: string) => api.post(`/api/vdm/lxc/${encodeURIComponent(nodeName)}/${encodeURIComponent(ctName)}/backup`, { sharedStorageName }),
    onSuccess: () => navigate("/tasks"),
  });

  const ct = ctQuery.data;
  if (!ct) return <DetailPlaceholder query={ctQuery} what="Container" />;

  const isRunning = ct.state === "running";
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-lg font-semibold text-vdm-text break-all">{resourceLabel(ct)}</h2>
        <StateChip state={ct.state} />
        <span className="text-sm text-vdm-textMuted">{nodeName}</span>
      </div>
      <StaleNotice error={ctQuery.error} />
      <div className="flex flex-wrap gap-2 p-3 bg-vdm-bg rounded-lg border border-vdm-border">
        {isAdmin && <PowerButtons kind="lxc" node={nodeName} id={ct.name} name={ct.name} state={ct.state} />}
        {isAdmin && <>
          <div className="hidden sm:block h-6 w-px bg-vdm-border self-center" />
          <ActionButton label="Migrate" icon="M7.5 21 3 16.5m0 0L7.5 12M3 16.5h13.5m0-13.5L21 7.5m0 0L16.5 12M21 7.5H7.5" onClick={() => setShowMigrate(true)} />
          <ActionButton label="Backup" icon="M20.25 6.375c0 2.278-3.694 4.125-8.25 4.125S3.75 8.653 3.75 6.375m16.5 0c0-2.278-3.694-4.125-8.25-4.125S3.75 4.097 3.75 6.375m16.5 0v11.25c0 2.278-3.694 4.125-8.25 4.125s-8.25-1.847-8.25-4.125V6.375m16.5 2.625c0 2.278-3.694 4.125-8.25 4.125S3.75 11.278 3.75 9m16.5 2.625c0 2.278-3.694 4.125-8.25 4.125S3.75 13.903 3.75 11.625" onClick={() => setShowBackup(true)} />
          <ActionButton label="Back up to PBS" icon="M20.25 6.375c0 2.278-3.694 4.125-8.25 4.125S3.75 8.653 3.75 6.375m16.5 0c0-2.278-3.694-4.125-8.25-4.125S3.75 4.097 3.75 6.375m16.5 0v11.25c0 2.278-3.694 4.125-8.25 4.125s-8.25-1.847-8.25-4.125V6.375m16.5 2.625c0 2.278-3.694 4.125-8.25 4.125S3.75 11.278 3.75 9m16.5 2.625c0 2.278-3.694 4.125-8.25 4.125S3.75 13.903 3.75 11.625" onClick={() => setShowPbsBackup(true)} />
        </>}
        <ActionButton label="Logs" icon="M3.75 6.75h16.5M3.75 12h16.5m-16.5 5.25h16.5" onClick={() => setShowLogs(true)} />
        {isAdmin && <ActionButton label="Console" icon="M6.75 7.5l3 2.25-3 2.25m4.5 0h3m-9 8.25h13.5A2.25 2.25 0 0 0 21 18V6a2.25 2.25 0 0 0-2.25-2.25H5.25A2.25 2.25 0 0 0 3 6v12a2.25 2.25 0 0 0 2.25 2.25Z" variant="primary" disabled={!isRunning} onClick={() => openConsole("term")} />}
      </div>

      {/* Tabs */}
      <div className="vdm-tabs">
        {(["summary", "config", "network", "snapshots"] as const).map((t) => (
          <button key={t} onClick={() => setTab(t)} className={`px-3 py-2 text-sm capitalize transition-colors border-b-2 ${tab === t ? "border-vdm-accent text-vdm-accent" : "border-transparent text-vdm-textMuted hover:text-vdm-text"}`}>{t}</button>
        ))}
      </div>

      {tab === "summary" && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {[["OS", ct.os ?? "—"], ["Arch", ct.arch ?? "—"], ["CPUs", ct.cpus ?? "—"], ["Memory", ct.memoryMb ? `${ct.memoryMb} MB` : "—"], ["Disk", ct.rootfsSizeGb ? `${ct.rootfsSizeGb} GB` : "—"]].map(([k, v]) => (
            <div key={k as string} className="vdm-card px-3 py-2 flex justify-between text-sm">
              <span className="text-vdm-textMuted">{k}</span><span className="text-vdm-text font-mono">{v as string}</span>
            </div>
          ))}
          <ResourceMetaPanel type="lxc" node={nodeName} resourceKey={ct.name} realName={ct.name} className="sm:col-span-2" />
        </div>
      )}
      {tab === "config" && <AdminOnly><LxcConfigForm node={nodeName} name={ct.name} ct={ct as unknown as Record<string, unknown>} /></AdminOnly>}
      {tab === "network" && <AdminOnly><LxcNetworks node={nodeName} name={ct.name} /></AdminOnly>}
      {tab === "snapshots" && <AdminOnly><LxcSnapshots node={nodeName} name={ct.name} /></AdminOnly>}

      <MigrateModal open={showMigrate} onClose={() => setShowMigrate(false)} resourceType="LXC" resourceName={ct.name} sourceNode={nodeName}
        nodes={nodesQuery.data ?? []} storages={storagesQuery.data ?? []}
        onSubmit={(t, s, p, d) => migrateMut.mutateAsync({ targetNode: t, sharedStorageName: s, targetStoragePool: p, deleteSource: d, shutdownSource: d })} />
      <BackupModal open={showBackup} onClose={() => setShowBackup(false)} resourceName={ct.name} storages={storagesQuery.data ?? []} onSubmit={(s) => backupMut.mutateAsync(s)} />
      <PbsBackupModal open={showPbsBackup} onClose={() => setShowPbsBackup(false)} kind="lxc" node={nodeName} name={ct.name} onStarted={() => navigate("/tasks")} />
      <LogsModal open={showLogs} onClose={() => setShowLogs(false)} type="lxc" node={nodeName} name={ct.name} title={ct.name} />
      {consoleView}
    </div>
  );
}

// ── Docker Detail Panel ────────────────────────────────────────────────────
function formatDockerPorts(ports: VdmDocker["ports"]): string {
  if (!ports) return "—";
  if (typeof ports === "string") return ports;
  if (!Array.isArray(ports) || ports.length === 0) return "—";
  return ports.map((p) => `${p.hostIp ? `${p.hostIp}:` : ""}${p.hostPort}->${p.containerPort}/${p.protocol}`).join(", ");
}

function DockerDetail({ nodeName, name: containerId, openConsole: consoleRequested, href }: DetailProps) {
  const { isAdmin } = useVdmAuth();
  const navigate = useNavigate();
  const [showLogs, setShowLogs] = useState(false);
  const [transferMode, setTransferMode] = useState<"migrate" | "duplicate" | null>(null);
  const [tab, setTab] = useState<"summary" | "config" | "network" | "exec">("summary");
  const ctQuery = useQuery({
    queryKey: ["vdm-docker", nodeName, containerId],
    queryFn: () => api.get<VdmDocker>(`/api/vdm/docker/${encodeURIComponent(nodeName)}/${encodeURIComponent(containerId)}`),
    refetchInterval: 10_000,
  });
  const nodesQuery = useQuery<VdmNode[]>({ queryKey: ["vdm-nodes"], queryFn: () => api.get("/api/vdm/nodes") });
  const storagesQuery = useQuery<VdmSharedStorage[]>({ queryKey: ["vdm-storage"], queryFn: () => api.get("/api/vdm/storage") });
  const transferMut = useMutation({
    mutationFn: (payload: { targetNode: string; targetName: string; sharedStorageName?: string; targetStoragePool?: string; deleteSource: boolean; shutdownSource: boolean }) =>
      api.post<VdmTask>(`/api/vdm/docker/${encodeURIComponent(nodeName)}/${encodeURIComponent(containerId)}/transfer`, payload),
    onSuccess: () => navigate("/tasks"),
  });

  const ct = ctQuery.data as Record<string, unknown> | undefined;
  const { openConsole, view: consoleView } = useConsole(consoleRequested && isAdmin, { type: "docker", node: nodeName, name: containerId, title: String(ct?.name ?? containerId), href });
  if (!ct) return <DetailPlaceholder query={ctQuery} what="Container" />;

  const isRunning = (ct.state as string) === "running";
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-lg font-semibold text-vdm-text break-all">{resourceLabel({ name: ct.name as string, displayName: ct.displayName as string | undefined })}</h2>
        <StateChip state={ct.state as string ?? "unknown"} />
        <span className="text-sm text-vdm-textMuted">{nodeName}</span>
      </div>
      <StaleNotice error={ctQuery.error} />
      <div className="flex flex-wrap gap-2 p-3 bg-vdm-bg rounded-lg border border-vdm-border">
        {isAdmin && <PowerButtons kind="docker" node={nodeName} id={containerId} name={String(ct.name ?? containerId)} state={String(ct.state ?? "unknown")} />}
        {isAdmin && <>
          <div className="hidden sm:block h-6 w-px bg-vdm-border self-center" />
          <ActionButton label="Migrate" icon="M7.5 21 3 16.5m0 0L7.5 12M3 16.5h13.5m0-13.5L21 7.5m0 0L16.5 12M21 7.5H7.5" onClick={() => setTransferMode("migrate")} />
          <ActionButton label="Duplicate" icon="M15.75 17.25v3.375c0 .621-.504 1.125-1.125 1.125h-9.75a1.125 1.125 0 0 1-1.125-1.125V7.875c0-.621.504-1.125 1.125-1.125H6.75m9 10.5h3.375c.621 0 1.125-.504 1.125-1.125V4.875c0-.621-.504-1.125-1.125-1.125h-9.75A1.125 1.125 0 0 0 8.25 4.875V7.5" onClick={() => setTransferMode("duplicate")} />
        </>}
        <ActionButton label="Logs" icon="M3.75 6.75h16.5M3.75 12h16.5m-16.5 5.25h16.5" onClick={() => setShowLogs(true)} />
        {isAdmin && <ActionButton label="Console" icon="M6.75 7.5l3 2.25-3 2.25m4.5 0h3m-9 8.25h13.5A2.25 2.25 0 0 0 21 18V6a2.25 2.25 0 0 0-2.25-2.25H5.25A2.25 2.25 0 0 0 3 6v12a2.25 2.25 0 0 0 2.25 2.25Z" variant="primary" disabled={!isRunning} onClick={() => openConsole("term")} />}
      </div>
      <LogsModal open={showLogs} onClose={() => setShowLogs(false)} type="docker" node={nodeName} name={containerId} title={ct.name as string} />
      {consoleView}
      {transferMode && <DockerTransferModal key={transferMode} open onClose={() => setTransferMode(null)} mode={transferMode}
        currentName={String(ct.name ?? containerId)} sourceNode={nodeName} nodes={nodesQuery.data ?? []} storages={storagesQuery.data ?? []}
        onSubmit={(payload) => transferMut.mutateAsync(payload)} />}

      {/* Tabs */}
      <div className="vdm-tabs">
        {(["summary", "config", "network", "exec"] as const).filter((t) => t !== "exec" || isAdmin).map((t) => (
          <button key={t} onClick={() => setTab(t)} className={`px-3 py-2 text-sm capitalize transition-colors border-b-2 ${tab === t ? "border-vdm-accent text-vdm-accent" : "border-transparent text-vdm-textMuted hover:text-vdm-text"}`}>{t}</button>
        ))}
      </div>

      {tab === "summary" && (
        <div className="space-y-4">
        <div className="vdm-card p-4 space-y-2">
          <h3 className="text-xs font-semibold uppercase text-vdm-textMuted">Container Info</h3>
          {([
            ["Image", String(ct.image ?? "—")],
            ["Status", String(ct.status ?? ct.state ?? "—")],
            ["Created", String(ct.createdAt ?? ct.created ?? "—")],
            ["Ports", formatDockerPorts(ct.ports as VdmDocker["ports"])],
          ] as [string, string][]).map(([k, v]) => (
            <div key={k} className="flex justify-between text-xs">
              <span className="text-vdm-textMuted">{k}</span>
              <span className="ml-4 min-w-0 text-right break-all text-vdm-text font-mono">{v}</span>
            </div>
          ))}
        </div>
        <ResourceMetaPanel type="docker" node={nodeName} resourceKey={containerId} realName={String(ct.name ?? containerId)} />
        </div>
      )}
      {tab === "config" && <AdminOnly><DockerConfigForm node={nodeName} id={containerId} ct={ct} /></AdminOnly>}
      {tab === "network" && <AdminOnly><DockerNetworks node={nodeName} id={containerId} /></AdminOnly>}
      {tab === "exec" && <DockerExec node={nodeName} id={containerId} />}
    </div>
  );
}

// ── All Resources overview ──────────────────────────────────────────────────
function AllResourcesView() {
  const [search, setSearch] = useState("");
  const [ctxMenu, setCtxMenu] = useState<(ContextMenuState & { resource: ResourceMenuTarget }) | null>(null);
  const vmQuery = useQuery<VdmVm[]>({ queryKey: ["vdm-vms-all"], queryFn: () => api.get("/api/vdm/vms"), refetchInterval: 15_000 });
  const lxcQuery = useQuery<VdmLxc[]>({ queryKey: ["vdm-lxc-all"], queryFn: () => api.get("/api/vdm/lxc"), refetchInterval: 15_000 });
  const dockerQuery = useQuery<VdmDocker[]>({ queryKey: ["vdm-docker-all"], queryFn: () => api.get("/api/vdm/docker"), refetchInterval: 15_000 });
  const failed = [vmQuery, lxcQuery, dockerQuery].find((q) => q.isError && !q.data)?.error;
  const loading = vmQuery.isLoading || lxcQuery.isLoading || dockerQuery.isLoading;
  const rows = buildAllResourceRows(vmQuery.data ?? [], lxcQuery.data ?? [], dockerQuery.data ?? []);
  const needle = search.trim().toLowerCase();
  const filtered = needle
    ? rows.filter((row) => `${row.type} ${row.name} ${row.label} ${row.nodeName} ${row.nodeDisplayName} ${row.detail}`.toLowerCase().includes(needle))
    : rows;

  const openMenu = (x: number, y: number, row: AllResourceRow) => setCtxMenu({
    x, y, entries: [],
    resource: {
      kind: row.type === "VM" ? "vm" : row.type === "LXC" ? "lxc" : "docker",
      node: row.nodeName, name: row.id, realName: row.name, displayName: row.label, state: row.state, stale: row.stale,
    },
  });
  const onContextMenu = (e: React.MouseEvent, row: AllResourceRow) => {
    e.preventDefault();
    e.stopPropagation();
    openMenu(e.clientX, e.clientY, row);
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div>
          <h1 className="text-lg font-semibold text-vdm-text">All Resources</h1>
          <p className="text-sm text-vdm-textMuted">{rows.length} resources across all nodes</p>
        </div>
        <input className="vdm-input w-full sm:w-56" type="search" aria-label="Search resources" placeholder="Search resources…" value={search} onChange={(e) => setSearch(e.target.value)} />
      </div>
      <div className="grid grid-cols-3 gap-3">
        {(["VM", "LXC", "Docker"] as const).map((type) => (
          <div key={type} className="vdm-card px-3 sm:px-4 py-3">
            <div className="text-xs uppercase tracking-wider text-vdm-textMuted">{type}</div>
            <div className="text-xl font-semibold text-vdm-text mt-1">{rows.filter((row) => row.type === type).length}</div>
          </div>
        ))}
      </div>
      <div className="vdm-card overflow-x-auto">
        {loading ? (
          <div className="p-10 flex justify-center"><div className="w-6 h-6 border-2 border-vdm-accent border-t-transparent rounded-full animate-spin" /></div>
        ) : filtered.length === 0 ? (
          <div className="p-10 text-center text-sm text-vdm-textMuted">{failed ? <span className="text-vdm-danger">{failed.message}</span> : "No resources found."}</div>
        ) : (
          <table className="vdm-table vdm-table-stack">
            <thead><tr><th>Name</th><th>Type</th><th>Node</th><th>State</th><th>Details</th><th className="sr-only">Menu</th></tr></thead>
            <tbody>{filtered.map((row) => (
              <tr key={row.key} className="hover:bg-vdm-bg/40 cursor-context-menu" onContextMenu={(e) => onContextMenu(e, row)}>
                <td data-cell="title"><Link className="font-medium text-vdm-accent hover:underline" to={row.href}>{row.label}</Link></td>
                <td data-label="Type"><span className="pill-gray">{row.type}</span></td>
                <td data-label="Node" className="text-sm text-vdm-textMuted">{row.nodeDisplayName}</td>
                <td data-label="State"><StateChip state={row.state} stale={row.stale} staleSince={row.staleSince} /></td>
                <td data-label="Details" className="text-xs text-vdm-textMuted font-mono sm:truncate sm:max-w-64">{row.detail}</td>
                {/* The same menu for screens without a right click. */}
                <td data-cell="actions" className="sm:text-right">
                  <button type="button" className="vdm-btn-ghost text-xs" aria-haspopup="menu" aria-label={`Actions for ${row.label}`}
                    onClick={(e) => { const box = e.currentTarget.getBoundingClientRect(); openMenu(box.left, box.bottom + 4, row); }}>
                    <Icon path="M12 6.75a.75.75 0 1 1 0-1.5.75.75 0 0 1 0 1.5ZM12 12.75a.75.75 0 1 1 0-1.5.75.75 0 0 1 0 1.5ZM12 18.75a.75.75 0 1 1 0-1.5.75.75 0 0 1 0 1.5Z" />
                    <span className="sm:hidden">Actions</span>
                  </button>
                </td>
              </tr>
            ))}</tbody>
          </table>
        )}
      </div>
      <ResourceContextMenu menu={ctxMenu} onClose={() => setCtxMenu(null)} />
    </div>
  );
}

// ── Main InventoryPage ─────────────────────────────────────────────────────
const DETAILS = { vm: VmDetail, lxc: LxcDetail, docker: DockerDetail };

export default function InventoryPage() {
  // Already decoded by the router: decoding twice threw on a name holding "%".
  const { type, node, name, "*": rest } = useParams();
  if (!type || !node || !name) return <AllResourcesView />;
  const Detail = DETAILS[type as keyof typeof DETAILS];
  if (!Detail) return <div className="p-4 text-vdm-textMuted">Unknown resource type</div>;
  return (
    <div className="vdm-card p-3 sm:p-4 min-w-0">
      {/* Keyed: the forms of one guest kept their values for the next one chosen in
          the sidebar, and Save wrote them there. */}
      <Detail
        key={`${type}/${node}/${name}`}
        nodeName={node}
        name={name}
        openConsole={rest === "console"}
        href={`/inventory/${type}/${encodeURIComponent(node)}/${encodeURIComponent(name)}`}
      />
    </div>
  );
}
