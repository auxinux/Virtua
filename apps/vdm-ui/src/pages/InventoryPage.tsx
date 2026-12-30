import { Suspense, lazy, useEffect, useState } from "react";
import { useParams, useNavigate, Link } from "react-router-dom";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "@/api/client";
import type { VdmVm, VdmVmInfo, VdmVmStats, VdmLxc, VdmDocker, VdmNode, VdmSharedStorage, VdmSnapshot, VdmTask } from "@/types/vdm";
import { LogsModal } from "@/components/LogsModal";
import type { ConsoleMode } from "@/components/ConsoleModal";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { GuestHeader } from "@/components/GuestHeader";
import { TaskLine } from "@/components/Layout/TaskPanel";
import { Empty, Loading } from "@/components/ui/page";
import { Tabs } from "@/components/ui/Tabs";
import { formatBytes, formatDateTime, formatMemoryMb } from "@/lib/format";
import { tr } from "@/lib/i18n";
import { VmConfigForm, VmHardwarePanel, LxcConfigForm, DockerConfigForm, DockerExec, LxcNetworks, DockerNetworks, LxcSnapshots } from "@/components/ResourcePanels";
import { ResourceMetaPanel } from "@/components/ResourceMetaPanel";
import { resourceLabel } from "@/lib/resourceLabel";
import { MigrateModal, CloneModal, BackupModal, DockerTransferModal } from "@/components/TransferModals";
import { PbsBackupModal } from "@/components/PbsBackupModal";
import { useConfirm, usePrompt } from "@/hooks/useDialog";
import { useVdmAuth } from "@/hooks/useVdmAuth";

// Only once a console is opened, never with the inventory.
const ConsoleModal = lazy(() => import("@/components/ConsoleModal").then((m) => ({ default: m.ConsoleModal })));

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
  const state = !present ? tr("Not configured") : responding === false ? tr("Not responding") : connected ? tr("Connected") : tr("Disconnected");
  const cls = !present ? "pill-gray" : (responding === false || !connected) ? "pill-yellow" : "pill-green";
  return <div className="flex items-center justify-between rounded border border-vdm-border px-3 py-2 text-xs"><span className="text-vdm-textMuted">{label}</span><span className={cls}>{state}</span></div>;
}

/** Greys out every field and button inside for a read-only account (the server refuses them anyway). */
function AdminOnly({ children }: { children: React.ReactNode }) {
  const { isAdmin } = useVdmAuth();
  return (
    <fieldset disabled={!isAdmin} className="min-w-0">
      {!isAdmin && <p className="mb-3 text-xs text-vdm-textMuted">{tr("Read-only account: these settings can only be changed by an administrator.")}</p>}
      {children}
    </fieldset>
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
function DetailPlaceholder({ query }: { query: { isLoading: boolean; error: Error | null; refetch: () => unknown } }) {
  if (query.isLoading) return <Loading />;
  return (
    <div className="p-4 sm:p-6 space-y-3">
      <p className="text-sm text-vdm-danger break-words">{query.error?.message ?? tr("This machine was not found on its node")}</p>
      <button className="vdm-btn-ghost" onClick={() => void query.refetch()}>{tr("Try again")}</button>
    </div>
  );
}

/** The last refresh failed: what is shown is older than it looks. */
function StaleNotice({ error }: { error: Error | null }) {
  if (!error) return null;
  return <p role="status" className="rounded border border-vdm-warning/40 bg-vdm-warning/10 px-3 py-2 text-xs text-vdm-warning break-words">{tr("Not refreshed, this is the last known state: {{message}}", { message: error.message })}</p>;
}

/** What was done to one machine, wherever it was then: a migration is listed on both nodes. */
function GuestTasks({ node, name }: { node: string; name: string }) {
  const query = useQuery<VdmTask[]>({ queryKey: ["vdm-tasks"], queryFn: () => api.get("/api/vdm/tasks"), refetchInterval: 10_000 });
  const tasks = (query.data ?? []).filter((task) => task.resourceName === name && (task.sourceNode === node || task.targetNode === node));
  return (
    <div className="vdm-card divide-y divide-surface-600 overflow-hidden">
      {query.isLoading ? <Loading /> : tasks.length === 0 ? <Empty title={query.error?.message ?? tr("No recent task for this machine")} /> : tasks.map((task) => <TaskLine key={task.id} task={task} />)}
    </div>
  );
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

  if (!vm) return <DetailPlaceholder query={vmQuery} />;

  return (
    <div className="space-y-4">
      <GuestHeader
        kind="vm" node={nodeName} id={vm.name} name={vm.name} label={resourceLabel(vm)} state={vm.state} refreshing={vmQuery.isFetching}
        detail={[vm.vcpus && `${vm.vcpus} vCPU`, vm.memoryMb && formatMemoryMb(vm.memoryMb)].filter(Boolean).join(" · ")}
        consoles={[
          { label: tr("Text console"), icon: "terminal", onClick: () => openConsole("term") },
          { label: tr("Graphical console (VNC)"), icon: "screen", onClick: () => openConsole("vnc") },
          { label: tr("Graphical console (SPICE)"), icon: "screen", onClick: () => openConsole("spice") },
          { label: tr("Remote desktop (RDP)"), icon: "remote", onClick: () => openConsole("rdp") },
        ]}
        onMigrate={() => setShowMigrate(true)}
        actions={[
          { label: tr("Clone"), icon: "clone", onClick: () => setShowClone(true) },
          { label: tr("Back up"), icon: "backup", onClick: () => setShowBackup(true) },
          { label: tr("Back up to PBS"), icon: "backup", onClick: () => setShowPbsBackup(true) },
        ]}
        onLogs={() => setShowLogs(true)}
      />
      <StaleNotice error={vmQuery.error} />
      <Tabs value={tab} onChange={setTab} tabs={[["summary", tr("Summary")], ["config", tr("Config")], ["hardware", tr("Hardware")], ["snapshots", tr("Snapshots")], ["tasks", tr("Tasks")]]} />

      {/* Tab: Summary */}
      {tab === "summary" && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {stats && (
            <div className="vdm-card p-4 space-y-3">
              <h3 className="text-xs font-semibold text-vdm-textMuted">{tr("Live usage")}</h3>
              <StatBar label="CPU" used={stats.cpuUsagePercent} total={100} bytes={false} />
              <StatBar label={tr("Memory")} used={stats.memoryUsedMb * 1024 * 1024} total={stats.memoryTotalMb * 1024 * 1024} />
              <div className="grid grid-cols-2 gap-2 text-xs text-vdm-textMuted pt-1" title={tr("Totals since the machine was started")}>
                <div><span className="text-vdm-textMuted/70">{tr("Disk read")}</span> <span className="text-vdm-text">{formatBytes(stats.diskReadBytes)}</span></div>
                <div><span className="text-vdm-textMuted/70">{tr("Disk written")}</span> <span className="text-vdm-text">{formatBytes(stats.diskWriteBytes)}</span></div>
                <div><span className="text-vdm-textMuted/70">{tr("Received")}</span> <span className="text-vdm-text">{formatBytes(stats.netRxBytes)}</span></div>
                <div><span className="text-vdm-textMuted/70">{tr("Sent")}</span> <span className="text-vdm-text">{formatBytes(stats.netTxBytes)}</span></div>
              </div>
            </div>
          )}
          <div className="vdm-card p-4 space-y-2">
            <h3 className="text-xs font-semibold text-vdm-textMuted">{tr("Configuration")}</h3>
            {[
              [tr("Architecture"), vm.arch ?? "—"], [tr("Machine"), vm.machine ?? "—"],
              [tr("Boot"), vm.bootDevice ?? "—"], ["vCPUs", vm.vcpus ?? "—"],
              [tr("Memory"), vm.memoryMb ? `${vm.memoryMb} MB` : "—"],
              ["UEFI", vm.uefi ? tr("Yes") : tr("No")], ["TPM", vm.tpmEnabled ? tr("Yes") : tr("No")],
              [tr("QEMU agent"), vm.qemuAgentEnabled ? tr("Yes") : tr("No")],
            ].map(([k, v]) => (
              <div key={k as string} className="flex justify-between text-xs">
                <span className="text-vdm-textMuted">{k}</span>
                <span className="text-vdm-text font-mono">{v as string}</span>
              </div>
            ))}
          </div>
          {stats && <div className="vdm-card md:col-span-2 p-4 space-y-2">
            <h3 className="text-xs font-semibold text-vdm-textMuted">{tr("Guest agents")}</h3>
            <div className="grid gap-2 sm:grid-cols-2">
              <AgentStatus label={tr("QEMU guest agent")} present={stats.guestAgentEnabled} connected={stats.guestAgentConnected} responding={stats.guestAgentRunning} />
              <AgentStatus label={tr("SPICE agent")} present={stats.spiceAgentPresent} connected={stats.spiceAgentConnected} />
            </div>
            {stats.ipAddresses && stats.ipAddresses.length > 0 && <div className="flex justify-between gap-3 rounded border border-vdm-border px-3 py-2 text-xs"><span className="text-vdm-textMuted flex-shrink-0">{tr("Guest IP")}</span><span className="font-mono text-vdm-text text-right break-all">{stats.ipAddresses.join(", ")}</span></div>}
          </div>}
          <ResourceMetaPanel type="vms" node={nodeName} resourceKey={vm.name} realName={vm.name} className="md:col-span-2" />
          {vm.disks && vm.disks.length > 0 && (
            <div className="vdm-card p-4 space-y-2 md:col-span-2 min-w-0 overflow-x-auto">
              <h3 className="text-xs font-semibold text-vdm-textMuted">{tr("Disks")}</h3>
              <table className="vdm-table"><thead><tr><th>{tr("Device")}</th><th>{tr("Path")}</th><th>{tr("Size")}</th><th>{tr("Format")}</th></tr></thead>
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
              const n = await prompt({ title: tr("New snapshot"), label: tr("Snapshot name"), placeholder: "snapshot-name" });
              if (n) snapMut.mutate(n);
            }}>{snapMut.isPending ? tr("Creating…") : tr("+ New snapshot")}</button>
          </div>
          <div className="vdm-card divide-y divide-vdm-border/50">
            {(snapsQuery.data ?? []).length === 0 ? (
              <p className="px-4 py-6 text-sm text-vdm-textMuted text-center">{snapsQuery.isLoading ? tr("Loading…") : snapsQuery.error?.message ?? tr("No snapshots")}</p>
            ) : (snapsQuery.data ?? []).map((snap) => (
              <div key={snap.name} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
                <span className="font-mono text-sm text-vdm-text flex-1 basis-full sm:basis-0 break-all">{snap.name}</span>
                <span className="text-xs text-vdm-textMuted basis-full sm:basis-auto">{formatDateTime(snap.createdAt)}</span>
                <button className="vdm-btn-warning text-xs" disabled={snapBusy} onClick={async () => { if (await confirm({ title: tr("Rollback to {{name}}?", { name: snap.name }), message: tr("Everything {{name}} wrote to its disks since this snapshot is lost.", { name: vm.name }), confirmLabel: tr("Rollback"), tone: "warning" })) rollbackMut.mutate(snap.name); }}>{rollbackMut.isPending && rollbackMut.variables === snap.name ? tr("Rolling back…") : tr("Rollback")}</button>
                <button className="vdm-btn-danger text-xs" disabled={snapBusy} onClick={async () => { if (await confirm({ title: tr("Delete snapshot {{name}}?", { name: snap.name }), message: tr("This snapshot will be permanently removed."), confirmLabel: tr("Delete") })) delSnapMut.mutate(snap.name); }}>{tr("Delete")}</button>
              </div>
            ))}
          </div>
        </div></AdminOnly>
      )}

      {tab === "tasks" && <GuestTasks node={nodeName} name={vm.name} />}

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
  if (!ct) return <DetailPlaceholder query={ctQuery} />;

  const isRunning = ct.state === "running";
  return (
    <div className="space-y-4">
      <GuestHeader
        kind="lxc" node={nodeName} id={ct.name} name={ct.name} label={resourceLabel(ct)} state={ct.state} refreshing={ctQuery.isFetching} detail={ct.os}
        consoles={[{ label: tr("Console"), icon: "terminal", onClick: () => openConsole("term") }]}
        onMigrate={() => setShowMigrate(true)}
        actions={[
          { label: tr("Back up"), icon: "backup", onClick: () => setShowBackup(true) },
          { label: tr("Back up to PBS"), icon: "backup", onClick: () => setShowPbsBackup(true) },
        ]}
        onLogs={() => setShowLogs(true)}
      />
      <StaleNotice error={ctQuery.error} />
      <Tabs value={tab} onChange={setTab} tabs={[["summary", tr("Summary")], ["config", tr("Config")], ["network", tr("Network")], ["snapshots", tr("Snapshots")]]} />

      {tab === "summary" && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {[["OS", ct.os ?? "—"], [tr("Arch"), ct.arch ?? "—"], ["CPUs", ct.cpus ?? "—"], [tr("Memory"), ct.memoryMb ? `${ct.memoryMb} MB` : "—"], [tr("Disk"), ct.rootfsSizeGb ? `${ct.rootfsSizeGb} GB` : "—"]].map(([k, v]) => (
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
  if (!ct) return <DetailPlaceholder query={ctQuery} />;

  const isRunning = (ct.state as string) === "running";
  return (
    <div className="space-y-4">
      <GuestHeader
        kind="docker" node={nodeName} id={containerId} name={String(ct.name ?? containerId)} state={String(ct.state ?? "unknown")} refreshing={ctQuery.isFetching}
        label={resourceLabel({ name: ct.name as string, displayName: ct.displayName as string | undefined })} detail={ct.image as string | undefined}
        consoles={[{ label: tr("Console"), icon: "terminal", onClick: () => openConsole("term") }]}
        onMigrate={() => setTransferMode("migrate")}
        actions={[{ label: tr("Duplicate"), icon: "clone", onClick: () => setTransferMode("duplicate") }]}
        onLogs={() => setShowLogs(true)}
      />
      <StaleNotice error={ctQuery.error} />
      <LogsModal open={showLogs} onClose={() => setShowLogs(false)} type="docker" node={nodeName} name={containerId} title={ct.name as string} />
      {consoleView}
      {transferMode && <DockerTransferModal key={transferMode} open onClose={() => setTransferMode(null)} mode={transferMode}
        currentName={String(ct.name ?? containerId)} sourceNode={nodeName} nodes={nodesQuery.data ?? []} storages={storagesQuery.data ?? []}
        onSubmit={(payload) => transferMut.mutateAsync(payload)} />}

      <Tabs value={tab} onChange={setTab} tabs={[["summary", tr("Summary")], ["config", tr("Config")], ["network", tr("Network")], ...(isAdmin ? [["exec", tr("Run a command")] as ["exec", string]] : [])]} />

      {tab === "summary" && (
        <div className="space-y-4">
        <div className="vdm-card p-4 space-y-2">
          <h3 className="text-xs font-semibold uppercase text-vdm-textMuted">{tr("Container")}</h3>
          {([
            [tr("Image"), String(ct.image ?? "—")],
            [tr("Status"), String(ct.status ?? ct.state ?? "—")],
            [tr("Created"), String(ct.createdAt ?? ct.created ?? "—")],
            [tr("Ports"), formatDockerPorts(ct.ports as VdmDocker["ports"])],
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

// ── Main InventoryPage ─────────────────────────────────────────────────────
const DETAILS = { vm: VmDetail, lxc: LxcDetail, docker: DockerDetail };

export default function InventoryPage() {
  // Already decoded by the router: decoding twice threw on a name holding "%".
  const { type, node, name, "*": rest } = useParams();
  const Detail = DETAILS[type as keyof typeof DETAILS];
  if (!Detail || !node || !name) return <Empty title={tr("Unknown kind of machine")} />;
  return (
    <div className="min-w-0">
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
