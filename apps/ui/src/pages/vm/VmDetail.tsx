import React, { Suspense, lazy, useEffect, useMemo, useRef, useState } from "react";
import { useParams, useNavigate, useSearchParams } from "react-router-dom";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { apiGet, apiPost, apiDelete, apiPut } from "../../api/client";
import { Tabs } from "../../components/ui/Tabs";
import { Modal, ConfirmModal } from "../../components/ui/Modal";
import { MiniGauge } from "../../components/ui/Gauge";
import { AdaptResolutionButton, useAdaptResolution } from "../../components/AdaptResolution";
import { NotesCard } from "../../components/NotesCard";
import { DisplayNameCard } from "../../components/DisplayNameCard";
import { useResourceLock } from "../../components/LockControl";
import { FirewallRulesPanel } from "../../components/firewall/FirewallRulesPanel";
import { ResourceAclPanel } from "../../components/acl/ResourceAclPanel";
import { HostUsbDevicesPanel } from "../../components/HostUsbDevicesPanel";
import { CrashLog, CrashRestartToggle } from "../../components/CrashLog";
import { formatBytes, formatDate } from "../../utils/formatBytes";
import { resourceLabel } from "../../utils/resourceLabel";
import { useAuth } from "../../utils/useAuth";
import { useSimpleMode } from "../../utils/useSimpleMode";
import {
  Activity, Copy, Database, Download, FileText, Monitor, Network, PackagePlus, Pencil, Play, Power, RotateCw, Settings2,
  Square, Trash2, Wrench, Zap,
} from "lucide-react";
import type { IsoFile, TaskProgress, VmInfo, VmRdpConsoleInfo, VmStats, VmSnapshot } from "@auxinux/shared";
import PbsBackupButton from "../storage/PbsBackupButton";
import { cpuLabel, cpuOptionGroups, isVintageCpu, machineChoice, nicModelOptions } from "./hardwareOptions";
import { BetaBadge, DisposableStopChoices } from "./DisposableActions";
import { Select } from "../../components/ui/Select";
import { DataTable } from "../../components/ui/DataTable";
import { LoadingSpinner } from "../../components/ui/LoadingSpinner";
import { toast, toastError } from "../../components/ui/Toaster";
import { confirmAction } from "../../components/ui/confirmAction";
import { MachineHeader } from "../../components/machines/MachineHeader";
import { DeleteMachineModal } from "../../components/machines/MachineControls";
import { tr } from "../../i18nText";

// Each console engine weighs hundreds of kB: load the one that is used.
const Terminal = lazy(() => import("../../components/Terminal").then((m) => ({ default: m.Terminal })));
const NoVncConsole = lazy(() => import("../../components/NoVncConsole").then((m) => ({ default: m.NoVncConsole })));
const SpiceConsole = lazy(() => import("../../components/SpiceConsole").then((m) => ({ default: m.SpiceConsole })));

type TabId = "summary" | "console" | "hardware" | "network" | "firewall" | "acl" | "snapshots" | "backup" | "logs" | "crashes";
type VmDiskLibraryEntry = IsoFile & { path: string };

export default function VmDetail() {
  const { name } = useParams<{ name: string }>();
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const qc = useQueryClient();
  const { getResourcePermissions, isAdmin } = useAuth();
  const { isSimpleMode } = useSimpleMode();
  const [tab, setTab] = useState<TabId>("summary");
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [cloneOpen, setCloneOpen] = useState(false);
  const [cloneName, setCloneName] = useState("");
  const [exportTplOpen, setExportTplOpen] = useState(false);
  const [exportTplName, setExportTplName] = useState("");
  const [exportTplDesc, setExportTplDesc] = useState("");
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameName, setRenameName] = useState("");

  const { data: vm, isLoading } = useQuery<VmInfo>({
    queryKey: ["vm", name],
    queryFn: () => apiGet<VmInfo>(`/api/vms/${name}`),
    refetchInterval: tab === "summary" ? 10_000 : false,
    enabled: !!name,
  });

  const { data: stats } = useQuery<VmStats>({
    queryKey: ["vm", name, "stats"],
    queryFn: () => apiGet<VmStats>(`/api/vms/${name}/stats`),
    refetchInterval: tab === "summary" ? 5_000 : false,
    enabled: !!name && tab === "summary",
  });

  const { data: snapshots = [] } = useQuery<VmSnapshot[]>({
    queryKey: ["vm", name, "snapshots"],
    queryFn: () => apiGet<VmSnapshot[]>(`/api/vms/${name}/snapshots`),
    enabled: !!name && tab === "snapshots",
  });

  const { data: logsData } = useQuery<{ logs: string }>({
    queryKey: ["vm", name, "logs"],
    queryFn: () => apiGet<{ logs: string }>(`/api/vms/${name}/logs?tail=200`),
    enabled: !!name && tab === "logs",
    refetchInterval: tab === "logs" ? 5_000 : false,
  });

  const vmAction = useMutation({
    mutationFn: (action: string) => apiPost(`/api/vms/${name}/${action}`),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ["vm", name] });
      void qc.invalidateQueries({ queryKey: ["vms"] });
      void qc.invalidateQueries({ queryKey: ["tasks"] });
    },
  });
  const repairDisk = useMutation({
    mutationFn: () => apiPost<{ message?: string }>(`/api/vms/${name}/repair-disk`, {}),
    onSuccess: (result) => { toast("success", result.message ?? t("vm.repairDone")); void qc.invalidateQueries({ queryKey: ["vm", name] }); },
    onError: toastError,
  });
  const askRepair = async () => {
    if (await confirmAction({ title: t("vm.repairDisk"), message: t("vm.repairDiskHelp"), confirmLabel: t("vm.repairDisk"), dangerous: false })) repairDisk.mutate();
  };
  // Both cut the power under a running system: never on a stray click.
  const hardPower = async (action: "reset" | "forceStop") => {
    if (await confirmAction({ title: t(`action.${action}`), message: t("msg.hardPowerWarning"), confirmLabel: t(`action.${action}`) })) vmAction.mutate(action);
  };

  const createSnapshot = useMutation({
    mutationFn: ({ snapName, desc }: { snapName: string; desc: string }) =>
      apiPost(`/api/vms/${name}/snapshot/create`, { name: snapName, description: desc }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["vm", name, "snapshots"] }),
  });

  const rollbackSnap = useMutation({
    mutationFn: (snapName: string) => apiPost(`/api/vms/${name}/snapshot/${snapName}/rollback`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["vm", name, "snapshots"] }),
  });

  const deleteSnap = useMutation({
    mutationFn: (snapName: string) => apiDelete(`/api/vms/${name}/snapshot/${snapName}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["vm", name, "snapshots"] }),
  });

  const cloneVm = useMutation({
    mutationFn: (newName: string) => apiPost(`/api/vms/${name}/clone`, { newName }),
    onSuccess: () => { setCloneOpen(false); setCloneName(""); qc.invalidateQueries({ queryKey: ["vms"] }); },
  });

  const exportTemplate = useMutation({
    mutationFn: ({ templateName, description }: { templateName: string; description: string }) =>
      apiPost(`/api/vms/${name}/export-template`, { templateName, description }),
    onSuccess: () => { setExportTplOpen(false); setExportTplName(""); setExportTplDesc(""); qc.invalidateQueries({ queryKey: ["templates"] }); },
  });

  const renameVm = useMutation({
    mutationFn: (newName: string) => apiPost<{ ok: boolean; name: string }>(`/api/vms/${name}/rename`, { newName }),
    onSuccess: (result) => {
      setRenameOpen(false);
      qc.invalidateQueries({ queryKey: ["vms"] });
      navigate(`/vms/${encodeURIComponent(result.name)}`);
    },
  });

  const perms = name ? getResourcePermissions("vm", name) : null;
  const { locked } = useResourceLock("vm", name);

  const tabs = [
    { id: "summary", label: t("tab.summary") },
    perms?.canConsole ? { id: "console", label: t("tab.console") } : null,
    !isSimpleMode && (perms?.canModify || perms?.canMedia) ? { id: "hardware", label: t("tab.hardware") } : null,
    !isSimpleMode && perms?.canModify ? { id: "network", label: t("tab.network") } : null,
    !isSimpleMode && perms?.canModify ? { id: "firewall", label: t("nav.firewall") } : null,
    !isSimpleMode && perms?.canAdmin ? { id: "acl", label: t("tab.acl") } : null,
    !isSimpleMode && perms?.canSnapshot ? { id: "snapshots", label: t("tab.snapshots") } : null,
    !isSimpleMode && perms?.canBackup ? { id: "backup", label: t("tab.backup") } : null,
    { id: "logs", label: t("tab.logs") },
    { id: "crashes", label: t("tab.crashes") },
  ].filter(Boolean) as Array<{ id: TabId; label: string }>;

  const detached = searchParams.get("detached");
  const fullscreen = searchParams.get("fullscreen") === "1";

  useEffect(() => {
    if (detached === "serial" || detached === "vnc" || detached === "spice") {
      setTab("console");
    }
  }, [detached]);

  useEffect(() => {
    const requestedTab = searchParams.get("tab");
    if (requestedTab && tabs.some((entry) => entry.id === requestedTab)) {
      setTab(requestedTab as TabId);
      return;
    }
    if (!tabs.some((entry) => entry.id === tab)) {
      setTab("summary");
    }
  }, [searchParams, tab, tabs]);

  // Disposable VM: ask what to do with it as soon as it stops on this page.
  const [stopPromptOpen, setStopPromptOpen] = useState(false);
  const previousState = useRef<string | undefined>(undefined);
  useEffect(() => {
    const state = vm?.state;
    if (vm?.disposable && state === "stopped" && (previousState.current === "running" || previousState.current === "paused")) {
      setStopPromptOpen(true);
    }
    previousState.current = state;
  }, [vm?.state, vm?.disposable]);

  if (isLoading || !vm) {
    return <div className="flex items-center justify-center h-40"><div className="w-6 h-6 border-2 border-accent-blue border-t-transparent rounded-full animate-spin" /></div>;
  }

  const isRunning = vm.state === "running";
  const isPaused = vm.state === "paused";
  const stopped = !isRunning && !isPaused;

  if (detached === "serial" || detached === "vnc" || detached === "spice") {
    return (
        <DetachedVmConsole
          vm={vm}
          mode={detached}
          isRunning={isRunning}
          fullscreen={fullscreen}
          onBack={() => navigate(`/vms/${name}`)}
        />
    );
  }

  return (
    <div className="space-y-6">
      <MachineHeader
        type="vm"
        machineKey={vm.name}
        back={{ to: "/vms", label: t("nav.vms") }}
        label={resourceLabel(vm)}
        state={vm.state}
        sub={isSimpleMode ? undefined : vm.uuid}
        canLock={perms?.canAdmin}
        menu={[
          perms?.canPower && isRunning && { label: t("action.reset"), icon: <Zap className="h-4 w-4" />, onSelect: () => void hardPower("reset") },
          perms?.canPower && !stopped && { label: t("action.forceStop"), icon: <Power className="h-4 w-4" />, onSelect: () => void hardPower("forceStop") },
          perms?.canModify && !locked && { label: t("action.rename"), icon: <Pencil className="h-4 w-4" />, onSelect: () => { setRenameName(vm.name); setRenameOpen(true); } },
          perms?.canModify && { label: t("action.clone"), icon: <Copy className="h-4 w-4" />, onSelect: () => { setCloneName(`${vm.name}-clone`); setCloneOpen(true); } },
          isAdmin && { label: t("action.exportTemplate"), icon: <PackagePlus className="h-4 w-4" />, onSelect: () => { setExportTplName(vm.name); setExportTplOpen(true); } },
          perms?.canModify && stopped && { label: t("vm.repairDisk"), icon: <Wrench className="h-4 w-4" />, onSelect: () => void askRepair() },
          perms?.canDelete && !locked && { label: t("modal.deleteVm"), icon: <Trash2 className="h-4 w-4" />, danger: true, onSelect: () => setDeleteOpen(true) },
        ]}
      >
        {perms?.canPower && !isRunning && (
          <button onClick={() => vmAction.mutate(isPaused ? "resume" : "start")} disabled={vmAction.isPending} className="btn-primary">
            <Play className="h-4 w-4" />{t(isPaused ? "action.resume" : "action.start")}
          </button>
        )}
        {perms?.canPower && !stopped && <button onClick={() => vmAction.mutate("stop")} disabled={vmAction.isPending} className="btn-secondary"><Square className="h-4 w-4" />{t("action.stop")}</button>}
        {perms?.canPower && isRunning && <button onClick={() => vmAction.mutate("reboot")} disabled={vmAction.isPending} className="btn-secondary"><RotateCw className="h-4 w-4" />{t("action.reboot")}</button>}
      </MachineHeader>

      {vm.autoInstall && (
        <div className="card p-4 border border-accent-blue/40 text-sm text-text-300">
          ⚡ {t("quickCreate.installing", "Installation automatique de {{os}} en cours (compte virtua, mot de passe dans les notes de la VM).", { os: vm.autoInstall.os === "windows11" ? "Windows 11" : "Debian 13" })}{" "}
          <span className="text-text-500 text-xs">
            {vm.autoInstall.makeBase
              ? t("quickCreate.installingBase", "Une fois terminée, le système deviendra une base jetable et cette VM sera supprimée.")
              : vm.autoInstall.os === "debian13"
                ? t("quickCreate.installingDebian", "L'installateur éteint la VM à la fin ; Virtua la redémarre alors sur son disque.")
                : t("quickCreate.installingWindows", "Les supports d'installation seront retirés dès que l'agent invité répondra.")}
          </span>
        </div>
      )}
      {vm.disposable && (
        <div className="card p-4 border border-amber-700/40 space-y-2">
          <div className="text-sm text-text-200 flex items-center">
            {t("disposable.thisIs", "VM jetable")}<BetaBadge />
            <span className="ml-2 text-text-500 text-xs">{t("disposable.base", "Base")} : {vm.disposable.baseLabel}{vm.disposable.strict ? ` · ${t("disposable.strict", "bac à sable strict")}` : ""}</span>
          </div>
          {vm.state === "stopped" ? (
            <DisposableStopChoices vmName={vm.name} disposable={vm.disposable} />
          ) : (
            <p className="text-xs text-text-500">{t("disposable.stopToChoose", "Arrêtez-la pour la jeter, la réinitialiser ou la convertir.")}</p>
          )}
        </div>
      )}
      <Modal open={stopPromptOpen && !!vm.disposable && vm.state === "stopped"} onClose={() => setStopPromptOpen(false)} title={t("disposable.stopped", "VM jetable arrêtée")}>
        {vm.disposable && <DisposableStopChoices vmName={vm.name} disposable={vm.disposable} onDone={() => setStopPromptOpen(false)} />}
      </Modal>

      <Tabs tabs={tabs} active={tab} onChange={(id) => setTab(id as TabId)} />

      {/* Tab content */}
      <div className="py-2">
        {tab === "summary" && <VmSummaryTab vm={vm} stats={stats} isSimple={isSimpleMode} />}
        {tab === "console" && perms?.canConsole && <VmConsoleTab vmName={name!} isRunning={isRunning} />}
        {tab === "hardware" && (perms?.canModify || perms?.canMedia) && <VmHardwareTab vm={vm} vmName={name!} permissions={perms} />}
        {tab === "network" && perms?.canModify && <VmNetworkTab vm={vm} vmName={name!} />}
        {tab === "firewall" && perms?.canModify && (
          <FirewallRulesPanel
            title={`VM Firewall · ${name}`}
            linkedResourceType="vm"
            linkedResourceName={name!}
            defaultTargetIp={vm.networks.flatMap((net) => net.ipAddresses ?? []).find((entry) => /^\d+\.\d+\.\d+\.\d+/.test(entry))?.split("/")[0]}
          />
        )}
        {tab === "acl" && perms?.canAdmin && <ResourceAclPanel resourceType="vm" resourceName={name!} title={`VM ACL · ${name}`} />}
        {tab === "snapshots" && perms?.canSnapshot && (
          <VmSnapshotsTab
            snapshots={snapshots}
            vmName={name!}
            onCreate={createSnapshot.mutate}
            onRollback={rollbackSnap.mutate}
            onDelete={deleteSnap.mutate}
            isCreating={createSnapshot.isPending}
          />
        )}
        {tab === "backup" && perms?.canBackup && <VmBackupTab vmName={name!} nodeName={vm.nodeName} />}
        {tab === "crashes" && (
          <div className="space-y-4">
            <CrashRestartToggle
              resourceType="vm"
              resourceName={name!}
              value={vm.restartOnCrash}
              canModify={!!perms?.canModify}
            />
            <CrashLog resource={{ type: "vm", name: name! }} limit={50} />
          </div>
        )}
        {tab === "logs" && (
          <div className="card p-6 bg-black/30">
            <div className="flex items-center gap-2 mb-4 text-text-400 text-sm">
               <FileText className="w-4 h-4" />
               {t("vm.logsTitle")}
            </div>
            <pre className="text-xs font-mono text-text-300 whitespace-pre-wrap max-h-[500px] overflow-y-auto custom-scrollbar">
              {logsData?.logs || t("vm.logsEmpty")}
            </pre>
          </div>
        )}
      </div>

      <DeleteMachineModal
        target={deleteOpen ? { type: "vm", key: vm.name, name: vm.name, running: !stopped } : null}
        onClose={() => setDeleteOpen(false)}
        onDeleted={() => navigate("/vms")}
      />

      <Modal open={renameOpen} onClose={() => setRenameOpen(false)} title={t("action.rename", "Renommer")}>
        <div className="space-y-4 p-4">
          <p className="text-sm text-text-400">
            {t("modal.renameVmDesc", "La VM doit être arrêtée pour être renommée. Les ACL, snapshots, backups et règles firewall seront repointés vers le nouveau nom.")}
          </p>
          <div>
            <label className="block text-xs font-medium text-text-300 mb-1">{t("form.newName", "Nouveau nom")}</label>
            <input
              className="input w-full"
              value={renameName}
              onChange={(e) => setRenameName(e.target.value)}
              placeholder={vm.name}
              autoFocus
            />
            <p className="text-xs text-text-500 mt-1">{t("vm.renameRule")}</p>
          </div>
          {renameVm.isError && <p className="text-xs text-red-400">{String((renameVm.error as Error)?.message ?? "Erreur")}</p>}
          <div className="flex justify-end gap-2 pt-2">
            <button className="btn-secondary" onClick={() => setRenameOpen(false)}>{t("action.cancel", "Annuler")}</button>
            <button
              className="btn-primary"
              disabled={!/^[a-zA-Z][a-zA-Z0-9_.-]{0,62}$/.test(renameName.trim()) || renameName.trim() === vm.name || renameVm.isPending}
              onClick={() => renameVm.mutate(renameName.trim())}
            >
              {renameVm.isPending ? t("action.renaming", "Renommage…") : t("action.rename", "Renommer")}
            </button>
          </div>
        </div>
      </Modal>

      {/* Clone VM Modal */}
      <Modal open={cloneOpen} onClose={() => setCloneOpen(false)} title={t("modal.cloneVm", "Cloner la VM")}>
        <div className="space-y-4 p-4">
          <p className="text-sm text-text-400">
            {t("modal.cloneVmDesc", { name: vm.name })}
          </p>
          <div>
            <label className="block text-xs font-medium text-text-300 mb-1">{t("form.newName", "Nom de la nouvelle VM")}</label>
            <input
              className="input w-full"
              value={cloneName}
              onChange={(e) => setCloneName(e.target.value)}
              placeholder={`${vm.name}-clone`}
              autoFocus
            />
          </div>
          {cloneVm.isError && <p className="text-xs text-red-400">{String((cloneVm.error as Error)?.message ?? "Erreur")}</p>}
          <div className="flex justify-end gap-2 pt-2">
            <button className="btn-secondary" onClick={() => setCloneOpen(false)}>{t("action.cancel", "Annuler")}</button>
            <button
              className="btn-primary"
              disabled={!cloneName.trim() || cloneVm.isPending}
              onClick={() => cloneVm.mutate(cloneName.trim())}
            >
              {cloneVm.isPending ? t("action.cloning", "Clonage…") : t("action.clone", "Cloner")}
            </button>
          </div>
        </div>
      </Modal>

      {/* Export as Template Modal (admin only) */}
      <Modal open={exportTplOpen} onClose={() => setExportTplOpen(false)} title={t("modal.exportTemplate", "Exporter comme template")}>
        <div className="space-y-4 p-4">
          <p className="text-sm text-text-400">
            {t("modal.exportTemplateDesc", "Le disque sera converti en .tar.gz + JSON sidecar et ajouté à la bibliothèque de templates.")}
          </p>
          <div>
            <label className="block text-xs font-medium text-text-300 mb-1">{t("form.templateName", "Nom du template")}</label>
            <input
              className="input w-full"
              value={exportTplName}
              onChange={(e) => setExportTplName(e.target.value)}
              placeholder={vm.name}
              autoFocus
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-text-300 mb-1">{t("form.description", "Description")}</label>
            <textarea
              className="input w-full resize-none"
              rows={3}
              value={exportTplDesc}
              onChange={(e) => setExportTplDesc(e.target.value)}
              placeholder={t("form.descriptionPlaceholder", "Description optionnelle…")}
            />
          </div>
          {exportTemplate.isError && <p className="text-xs text-red-400">{String((exportTemplate.error as Error)?.message ?? "Erreur")}</p>}
          {exportTemplate.isSuccess && <p className="text-xs text-green-400">{t("msg.exportStarted", "Export démarré — voir les Tâches pour le suivi.")}</p>}
          <div className="flex justify-end gap-2 pt-2">
            <button className="btn-secondary" onClick={() => setExportTplOpen(false)}>{t("action.cancel", "Annuler")}</button>
            <button
              className="btn-primary"
              disabled={!exportTplName.trim() || exportTemplate.isPending}
              onClick={() => exportTemplate.mutate({ templateName: exportTplName.trim(), description: exportTplDesc })}
            >
              {exportTemplate.isPending ? t("action.exporting", "Export…") : t("action.export", "Exporter")}
            </button>
          </div>
        </div>
      </Modal>
    </div>
  );
}

function AgentStatusRow({ label, tone, text }: { label: string; tone: "ok" | "warn" | "bad" | "off"; text: string }) {
  const dot = tone === "ok" ? "bg-green-400" : tone === "warn" ? "bg-amber-400" : tone === "bad" ? "bg-red-400" : "bg-surface-500";
  const color = tone === "ok" ? "text-green-400" : tone === "warn" ? "text-amber-400" : tone === "bad" ? "text-red-400" : "text-text-500";
  return (
    <div className="flex items-center justify-between p-2 rounded-lg bg-surface-700/50">
      <span className="text-xs text-text-400">{label}</span>
      <span className={`flex items-center gap-1.5 text-xs font-medium ${color}`}>
        <span className={`w-1.5 h-1.5 rounded-full ${dot}`} />
        {text}
      </span>
    </div>
  );
}

function VmSummaryTab({ vm, stats, isSimple }: { vm: VmInfo; stats?: VmStats; isSimple?: boolean }) {
  const { t } = useTranslation();
  const qemuAgent: { tone: "ok" | "warn" | "bad" | "off"; text: string } = !stats?.guestAgentEnabled
    ? { tone: "off", text: t("vm.agentAbsent") }
    : stats.guestAgentRunning
      ? { tone: "ok", text: t("vm.agentOk") }
      : stats.guestAgentConnected
        ? { tone: "warn", text: t("vm.agentSilent") }
        : { tone: "bad", text: t("vm.agentMissing") };
  const spiceAgent: { tone: "ok" | "warn" | "bad" | "off"; text: string } = !stats?.spiceAgentPresent
    ? { tone: "off", text: t("vm.agentNeedsRestart") }
    : stats.spiceAgentConnected
      ? { tone: "ok", text: t("vm.agentConnected") }
      : { tone: "bad", text: t("vm.agentMissing") };
  return (
    <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
      <div className="lg:col-span-2 space-y-6">
        {/* Simple Health / Status Card */}
        {isSimple && (
          <div className="card p-6 border-l-4 border-l-accent-blue bg-accent-blue/5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-4">
                 <div className={`p-3 rounded-2xl ${vm.state === "running" ? "bg-green-500/20 text-green-400" : "bg-surface-600 text-text-500"}`}>
                    <Monitor className="w-8 h-8" />
                 </div>
                 <div>
                    <h3 className="text-lg font-bold text-text-100">{vm.name}</h3>
                    <p className="text-text-400">{vm.state === "running" ? t("status.running") : t("status.stopped")}</p>
                 </div>
              </div>
              <div className="text-right">
                 <div className="text-xs uppercase tracking-widest text-text-500 mb-1">Performance</div>
                 <div className="text-xl font-mono font-bold text-accent-blue">{stats?.cpuPercent.toFixed(0) ?? 0}% CPU</div>
              </div>
            </div>
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
           <div className="card p-6">
             <h3 className="text-sm font-bold text-text-300 mb-4 flex items-center gap-2">
                <Settings2 className="w-4 h-4" /> {t("vm.config")}
             </h3>
             <div className="space-y-4">
                <div className="flex justify-between items-center py-2 border-b border-surface-700/50">
                   <span className="text-text-500 text-sm">{t("vm.cpuModel")}</span>
                   <span className="text-text-200 font-semibold">{t("dashboard.cores", { count: vm.vcpus })}</span>
                </div>
                <div className="flex justify-between items-center py-2 border-b border-surface-700/50">
                   <span className="text-text-500 text-sm">{t("vm.memory")}</span>
                   <span className="text-text-200 font-semibold">{formatBytes(vm.maxMemoryKiB * 1024)}</span>
                </div>
                <div className="flex justify-between items-center py-2 border-b border-surface-700/50">
                   <span className="text-text-500 text-sm">{t("common.autostart")}</span>
                   <span className={`text-xs px-2 py-0.5 rounded-full ${vm.autostart ? "bg-accent-blue/10 text-accent-blue" : "bg-surface-600 text-text-400"}`}>
                      {t(vm.autostart ? "common.yes" : "common.no")}
                   </span>
                </div>
                {!isSimple && (
                  <>
                    <div className="flex justify-between items-center py-2 border-b border-surface-700/50">
                      <span className="text-text-500 text-sm">{t("vm.arch")}</span>
                      <span className="text-text-200">{vm.arch}</span>
                    </div>
                    <div className="flex justify-between items-center py-2">
                      <span className="text-text-500 text-sm">{t("vm.machineType")}</span>
                      <span className="text-text-200">{vm.machine}</span>
                    </div>
                  </>
                )}
             </div>
           </div>

           {stats && (
             <div className="card p-6">
               <h3 className="text-sm font-bold text-text-300 mb-4 flex items-center gap-2">
                  <Activity className="w-4 h-4" /> {t("vm.liveStats")}
               </h3>
               <div className="space-y-6">
                  <MiniGauge value={stats.cpuPercent} label={t("res.cpu")} />
                  <MiniGauge
                    value={stats.memPercent}
                    label={t("res.memory")}
                    detail={t("dashboard.usedOf", { used: formatBytes(stats.memoryUsedKiB * 1024), total: formatBytes(vm.maxMemoryKiB * 1024) })}
                  />

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 mt-4">
                     <div className="p-3 bg-surface-700/50 rounded-xl">
                        <div className="text-xs text-text-500 mb-1">{t("common.netRx")}</div>
                        <div className="text-sm font-mono font-bold text-text-200">{formatBytes(stats.netRxBytes)}</div>
                     </div>
                     <div className="p-3 bg-surface-700/50 rounded-xl">
                        <div className="text-xs text-text-500 mb-1">{t("common.netTx")}</div>
                        <div className="text-sm font-mono font-bold text-text-200">{formatBytes(stats.netTxBytes)}</div>
                     </div>
                  </div>

                  {vm.state === "running" && (
                    <div className="space-y-2 mt-4">
                      <div className="text-xs text-text-500">{t("vm.guestAgents")}</div>
                      <AgentStatusRow label={tr("QEMU agent")} tone={qemuAgent.tone} text={qemuAgent.text} />
                      <AgentStatusRow label={tr("SPICE agent")} tone={spiceAgent.tone} text={spiceAgent.text} />
                    </div>
                  )}
               </div>
             </div>
           )}
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          <DisplayNameCard type="vm" id={vm.name} realName={vm.name} />
          <NotesCard type="vm" id={vm.name} />
        </div>
      </div>

      <div className="space-y-6">
         {/* Network summary card */}
         <div className="card p-6">
            <h3 className="text-sm font-bold text-text-300 mb-4 flex items-center gap-2">
               <Network className="w-4 h-4" /> {t("vm.addresses")}
            </h3>
            <div className="space-y-3">
               {vm.networks.map((net, i) => (
                  <div key={i} className="p-3 rounded-xl bg-surface-700/30 border border-surface-600">
                     <div className="text-xs text-text-500 mb-1">{net.source || "virtua-bridge"}</div>
                     <div className="font-mono text-sm text-accent-blue-light break-all">
                        {(net.ipAddresses?.length ? net.ipAddresses : (i === 0 ? stats?.ipAddresses ?? [] : []))
                          .join(", ") || t("vm.noAddress")}
                     </div>
                  </div>
               ))}
               {vm.networks.length === 0 && <p className="text-sm text-text-500 italic">{t("vm.noNetwork")}</p>}
            </div>
         </div>

         {/* Storage summary card */}
         <div className="card p-6">
            <h3 className="text-sm font-bold text-text-300 mb-4 flex items-center gap-2">
               <Database className="w-4 h-4" /> {t("nav.storage")}
            </h3>
            <div className="space-y-3">
               {vm.disks.map((disk, i) => (
                  <div key={i} className="flex items-center justify-between p-3 rounded-xl bg-surface-700/30">
                     <div className="flex items-center gap-3">
                        <div className="w-8 h-8 rounded-lg bg-surface-600 flex items-center justify-center text-text-400">
                           <Database className="w-4 h-4" />
                        </div>
                        <div>
                           <div className="text-sm font-bold text-text-200">{disk.device}</div>
                           <div className="text-xs text-text-500">{disk.format || "raw"}</div>
                        </div>
                     </div>
                     <div className="text-right">
                        <div className="text-sm font-mono text-text-300">{formatBytes(disk.sizeBytes)}</div>
                     </div>
                  </div>
               ))}
            </div>
         </div>
      </div>
    </div>
  );
}

function ConsolePanel({
  title,
  onDetach,
  onFullscreen,
  headerExtra,
  children,
}: {
  title: string;
  onDetach: () => void;
  onFullscreen: () => void;
  headerExtra?: React.ReactNode;
  children: React.ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <div className="card flex h-[max(24rem,calc(100dvh-15rem))] max-h-[78rem] flex-col gap-2 p-2">
      <div className="flex flex-wrap items-center justify-between gap-2 px-1 pt-1">
        <div className="flex flex-wrap items-center gap-2">
          <div className="text-sm font-semibold text-text-200">{title}</div>
          {headerExtra}
        </div>
        <div className="flex items-center gap-2">
          <button onClick={onFullscreen} className="btn-secondary btn-sm">{t("console.fullscreen")}</button>
          <button onClick={onDetach} className="btn-secondary btn-sm">{t("vm.detach")}</button>
        </div>
      </div>
      <div className="flex-1 min-h-0 overflow-hidden">
        <Suspense fallback={<LoadingSpinner />}>{children}</Suspense>
      </div>
    </div>
  );
}

function VmRdpRemotePanel({ vmName, isRunning }: { vmName: string; isRunning: boolean }) {
  const qc = useQueryClient();
  const [actionError, setActionError] = useState<string | null>(null);
  const { data: info, isLoading, error } = useQuery<VmRdpConsoleInfo>({
    queryKey: ["vm", vmName, "rdp-info"],
    queryFn: () => apiGet<VmRdpConsoleInfo>(`/api/vms/${encodeURIComponent(vmName)}/rdp-info`),
    enabled: isRunning,
    refetchInterval: isRunning ? 10_000 : false,
  });
  const prepare = useMutation({
    mutationFn: () => apiPost<VmRdpConsoleInfo>(`/api/vms/${encodeURIComponent(vmName)}/rdp-prepare`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["vm", vmName, "rdp-info"] }),
  });

  const downloadRdp = async () => {
    setActionError(null);
    try {
      await prepare.mutateAsync();
      window.location.href = `/api/vms/${encodeURIComponent(vmName)}/rdp-file`;
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "RDP preparation failed");
    }
  };

  if (!isRunning) {
    return <div className="flex items-center justify-center h-full text-text-500">{tr("VM must be running to prepare an RDP remote console")}</div>;
  }

  return (
    <div className="h-full overflow-auto p-4">
      <div className="card p-4 space-y-4 max-w-3xl">
        <div>
          <h3 className="text-base font-semibold text-text-100">{tr("RDP Remote Console")}</h3>
          <p className="mt-1 text-sm text-text-400">
            {tr("Starts a dedicated RDP gateway on the host for this VM (its own port, direct connection to the VM screen). Nothing needs to be installed inside the VM.")}
          </p>
        </div>

        {isLoading && <div className="text-sm text-text-500">{tr("Checking xrdp and VM console status...")}</div>}
        {error && <div className="rounded border border-red-500/40 bg-red-500/10 p-3 text-sm text-red-200">{error instanceof Error ? error.message : tr("RDP status failed")}</div>}
        {(prepare.error || actionError) && (
          <div className="rounded border border-red-500/40 bg-red-500/10 p-3 text-sm text-red-200">
            {actionError ?? (prepare.error instanceof Error ? prepare.error.message : tr("RDP preparation failed"))}
          </div>
        )}

        {info && (
          <div className="space-y-3">
            <div className="grid gap-2 text-sm sm:grid-cols-2">
              <div className="rounded border border-surface-500 bg-surface-800 px-3 py-2">
                <div className="text-2xs uppercase text-text-500">{tr("Profile")}</div>
                <div className="font-mono text-text-100">{info.profileName}</div>
              </div>
              <div className="rounded border border-surface-500 bg-surface-800 px-3 py-2">
                <div className="text-2xs uppercase text-text-500">{tr("Host RDP")}</div>
                <div className="font-mono text-text-100">RDPS/RDP :{info.xrdpPort}</div>
              </div>
              <div className="rounded border border-surface-500 bg-surface-800 px-3 py-2">
                <div className="text-2xs uppercase text-text-500">QEMU VNC</div>
                <div className="font-mono text-text-100">{info.vncHost}:{info.vncPort ?? tr("not active")}</div>
              </div>
              <div className="rounded border border-surface-500 bg-surface-800 px-3 py-2">
                <div className="text-2xs uppercase text-text-500">{tr("RDP gateway")}</div>
                <div className="font-mono text-text-100">{info.xrdpInstalled ? (info.xrdpActive ? "active" : tr("not started")) : tr("xrdp not installed")}</div>
              </div>
            </div>

            {info.warnings.length > 0 && (
              <div className="rounded border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-amber-100">
                <div className="font-medium">{tr("Before RDP can connect:")}</div>
                <ul className="mt-1 list-disc space-y-1 pl-5">
                  {info.warnings.map((warning) => <li key={warning}>{warning}</li>)}
                </ul>
              </div>
            )}

            {prepare.data?.consolePassword && (
              <div className="rounded border border-emerald-500/40 bg-emerald-500/10 p-3 text-sm text-emerald-100">
                <div className="font-medium">{tr("Console password (requested by the RDP client):")}</div>
                <div className="mt-1 flex items-center gap-2">
                  <span className="font-mono text-base text-emerald-50">{prepare.data.consolePassword}</span>
                  <button
                    onClick={() => void navigator.clipboard?.writeText(prepare.data.consolePassword ?? "")}
                    className="btn-secondary btn-sm"
                  >
                    {tr("Copy")}
                  </button>
                </div>
                <div className="mt-1 text-xs text-emerald-200/80">{tr("The gateway now supplies this console password directly to QEMU; RDP client credentials are used only to open the gateway session.")}</div>
              </div>
            )}

            <div className="rounded border border-surface-500 bg-surface-800 p-3 text-xs text-text-400">
              {tr("The .rdp connects straight to")} <span className="font-mono text-text-200">{info.profileName}</span> {tr("on its dedicated port. The gateway injects the QEMU console secret itself, avoiding password conversion differences between RDP clients. This is a console bridge, not a native Windows/Linux RDP session.")}
            </div>

            <div className="flex flex-wrap gap-2">
              <button
                onClick={() => {
                  setActionError(null);
                  prepare.mutate();
                }}
                disabled={prepare.isPending || !info.xrdpInstalled || !info.xrdpLibVnc || !info.vncPort}
                className="btn-secondary btn-sm"
              >
                {prepare.isPending ? tr("Preparing...") : tr("Prepare RDP profile")}
              </button>
              <button
                onClick={() => void downloadRdp()}
                disabled={prepare.isPending || (!info.ready && (!info.xrdpInstalled || !info.xrdpLibVnc || !info.vncPort))}
                className="btn-primary btn-sm inline-flex items-center gap-2"
              >
                <Download className="w-4 h-4" />
                {tr("Download .rdp")}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function VmConsoleTab({ vmName, isRunning }: { vmName: string; isRunning: boolean }) {
  const { t } = useTranslation();
  const [mode, setMode] = useState<"vnc" | "spice" | "rdp" | "serial">("vnc");
  const [adapt, toggleAdapt] = useAdaptResolution(vmName);
  const navigate = useNavigate();

  const openDetached = (mode: "serial" | "vnc" | "spice", fullscreen = false) => {
    const params = new URLSearchParams({ detached: mode });
    if (fullscreen) params.set("fullscreen", "1");
    const url = `${window.location.origin}/vms/${encodeURIComponent(vmName)}?${params.toString()}`;
    window.open(url, `_blank`, "noopener,noreferrer,width=1440,height=900");
  };

  const openFullscreen = async (mode: "serial" | "vnc" | "spice") => {
    try {
      await document.documentElement.requestFullscreen?.();
    } catch {
      // Ignore browser fullscreen denials; we still switch to the chrome-free console route.
    }
    const params = new URLSearchParams({ detached: mode, fullscreen: "1" });
    navigate(`/vms/${encodeURIComponent(vmName)}?${params.toString()}`);
  };

  const modeTabs = (
    <div className="flex flex-wrap items-center gap-2">
    <div className="inline-flex items-center rounded-md border border-surface-500 bg-surface-700/70 p-0.5 text-2xs">
      <button
        onClick={() => setMode("vnc")}
        className={`rounded px-2.5 py-1 transition-colors ${mode === "vnc" ? "bg-surface-500 text-text-100" : "text-text-400 hover:text-text-200"}`}
      >
        {tr("Graphical")}
      </button>
      <button
        onClick={() => setMode("spice")}
        className={`rounded px-2.5 py-1 transition-colors ${mode === "spice" ? "bg-surface-500 text-text-100" : "text-text-400 hover:text-text-200"}`}
      >
        SPICE
      </button>
      <button
        onClick={() => setMode("rdp")}
        className={`rounded px-2.5 py-1 transition-colors ${mode === "rdp" ? "bg-surface-500 text-text-100" : "text-text-400 hover:text-text-200"}`}
      >
        {tr("RDP Remote")}
      </button>
      <button
        onClick={() => setMode("serial")}
        className={`rounded px-2.5 py-1 transition-colors ${mode === "serial" ? "bg-surface-500 text-text-100" : "text-text-400 hover:text-text-200"}`}
      >
        {tr("Serial")}
      </button>
    </div>
    {(mode === "vnc" || mode === "spice") && <AdaptResolutionButton on={adapt} onToggle={toggleAdapt} />}
    <div id="vm-detail-spice-toolbar" className="flex items-center gap-2" />
    </div>
  );

  return (
    <div>
      <ConsolePanel
        title={mode === "vnc" ? tr("Graphical Console") : mode === "spice" ? tr("SPICE Console") : mode === "rdp" ? tr("RDP Remote Console") : tr("Serial Console")}
        headerExtra={modeTabs}
        onFullscreen={() => mode === "rdp" ? undefined : openFullscreen(mode)}
        onDetach={() => mode === "rdp" ? undefined : openDetached(mode)}
      >
        {isRunning ? (
          mode === "vnc"
            ? <NoVncConsole ticketPath={`/api/vms/${vmName}/vnc-ticket`} className="h-full" adapt={adapt} />
            : mode === "spice"
              ? <SpiceConsole ticketPath={`/api/vms/${vmName}/spice-ticket`} className="h-full" toolbarId="vm-detail-spice-toolbar" adapt={adapt} />
              : mode === "rdp"
                ? <VmRdpRemotePanel vmName={vmName} isRunning={isRunning} />
                : <Terminal ticketPath={`/api/vms/${vmName}/console-ticket`} className="h-full" />
        ) : (
          <div className="flex items-center justify-center h-full text-text-500">
            {t("vm.consoleStopped")}
          </div>
        )}
      </ConsolePanel>
    </div>
  );
}

function DetachedVmConsole({
  vm,
  mode,
  isRunning,
  fullscreen,
  onBack,
}: {
  vm: VmInfo;
  mode: "serial" | "vnc" | "spice";
  isRunning: boolean;
  fullscreen: boolean;
  onBack: () => void;
}) {
  const { t } = useTranslation();
  const title = mode === "serial" ? "Serial Console" : mode === "spice" ? "SPICE Console" : "Graphical Console";
  const wrapperRef = useRef<HTMLDivElement>(null);
  const showOverlay = !fullscreen;
  const [adapt, toggleAdapt] = useAdaptResolution(vm.name);
  const adaptButton = mode !== "serial" && <AdaptResolutionButton on={adapt} onToggle={toggleAdapt} />;
  const [controlsOpen, setControlsOpen] = useState(!fullscreen);

  useEffect(() => {
    setControlsOpen(!fullscreen);
  }, [fullscreen]);

  useEffect(() => {
    if (!fullscreen || !wrapperRef.current) return;
    const node = wrapperRef.current;
    if (!document.fullscreenElement) {
      void node.requestFullscreen?.().catch(() => undefined);
    }

    return () => {
      if (document.fullscreenElement) {
        void document.exitFullscreen().catch(() => undefined);
      }
    };
  }, [fullscreen]);

  return (
    <div
      ref={wrapperRef}
      className={fullscreen ? "fixed inset-0 z-50 flex flex-col bg-black" : "h-full flex flex-col bg-surface-800"}
    >
      {showOverlay && (
        <div className="flex items-center justify-between px-4 py-3 border-b border-surface-500">
          <div>
            <div className="text-lg font-semibold text-text-100">{vm.name} · {title}</div>
            <div className="text-xs text-text-500 font-mono">{vm.uuid}</div>
          </div>
          <div className="flex items-center gap-2">
            {adaptButton}
            <div id="detached-spice-toolbar" className="flex items-center gap-2" />
            <button onClick={onBack} className="btn-secondary btn-sm">{tr("Back to VM")}</button>
          </div>
        </div>
      )}
      <div className={`relative flex-1 min-h-0 ${fullscreen ? "" : "p-4"}`}>
        {fullscreen && (
          <>
            {controlsOpen ? (
              <div className="absolute right-4 top-4 z-20 flex items-center gap-2 rounded-lg bg-black/55 p-2 backdrop-blur-sm">
                <button onClick={() => setControlsOpen(false)} className="btn-secondary btn-sm">
                  {tr("Hide Bar")}
                </button>
                {adaptButton}
                <div id="detached-spice-toolbar" className="flex items-center gap-2" />
                <button onClick={() => void document.exitFullscreen?.().catch(() => undefined)} className="btn-secondary btn-sm">
                  {tr("Exit Fullscreen")}
                </button>
                <button
                  onClick={() => {
                    void document.exitFullscreen?.().catch(() => undefined);
                    onBack();
                  }}
                  className="btn-secondary btn-sm"
                >
                  {tr("Back to VM")}
                </button>
              </div>
            ) : (
              <button
                onClick={() => setControlsOpen(true)}
                className="absolute right-4 top-4 z-20 rounded-full bg-black/60 px-3 py-2 text-xs font-medium text-white backdrop-blur-sm transition hover:bg-black/75"
              >
                {tr("Open Bar")}
              </button>
            )}
          </>
        )}
        <div className={fullscreen ? "h-full w-full min-h-0" : "card p-2 h-full"}>
          {isRunning ? (
            mode === "serial"
              ? <Terminal ticketPath={`/api/vms/${vm.name}/console-ticket`} className="h-full w-full" />
              : mode === "spice"
                ? <SpiceConsole ticketPath={`/api/vms/${vm.name}/spice-ticket`} className="h-full w-full min-h-0" bare={fullscreen} toolbarId="detached-spice-toolbar" adapt={adapt} />
                : (
                <NoVncConsole
                  ticketPath={`/api/vms/${vm.name}/vnc-ticket`}
                  className="h-full w-full min-h-0"
                  bare={fullscreen}
                  adapt={adapt}
                />
              )
          ) : (
            <div className="flex items-center justify-center h-full text-text-500">
              {t("vm.consoleStopped")}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function VmHardwareTab({
  vm,
  vmName,
  permissions,
}: {
  vm: VmInfo;
  vmName: string;
  permissions: {
    canModify: boolean;
    canMedia: boolean;
  };
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [addDiskOpen, setAddDiskOpen] = useState(false);
  const [editResourcesOpen, setEditResourcesOpen] = useState(false);
  const [isoOpen, setIsoOpen] = useState(false);
  const [newDiskSize, setNewDiskSize] = useState(20);
  const [newDiskBus, setNewDiskBus] = useState("virtio");
  const [diskAttachMode, setDiskAttachMode] = useState<"new" | "existing">("new");
  const [existingDiskPath, setExistingDiskPath] = useState("");
  const [existingDiskPool, setExistingDiskPool] = useState("");
  const [editVcpus, setEditVcpus] = useState(vm.vcpus);
  const [editMemoryMb, setEditMemoryMb] = useState(Math.max(128, Math.round(vm.maxMemoryKiB / 1024)));
  const [editBootDevice, setEditBootDevice] = useState<"hd" | "cdrom" | "network" | "fd">(vm.bootOrder?.[0] ?? "hd");
  const [editTpmEnabled, setEditTpmEnabled] = useState(Boolean(vm.tpmEnabled));
  const [editQemuAgentEnabled, setEditQemuAgentEnabled] = useState(vm.qemuAgentEnabled !== false);
  const [editVideoModel, setEditVideoModel] = useState<"vga" | "virtio" | "qxl">(vm.videoModel ?? "vga");
  const [editUefi, setEditUefi] = useState<boolean>(vm.uefi ?? false);
  const [editSecureBoot, setEditSecureBoot] = useState<boolean>(vm.secureBoot ?? false);
  const [editAutostart, setEditAutostart] = useState<boolean>(vm.autostart);
  const [editMachine, setEditMachine] = useState<string>(machineChoice(vm.machine));
  const [editCpuModel, setEditCpuModel] = useState<string>(vm.cpuModel ?? "auto");
  const [editPeriodSpeed, setEditPeriodSpeed] = useState<boolean>(Boolean(vm.periodSpeed));
  const [selectedIso, setSelectedIso] = useState("");
  const [floppyOpen, setFloppyOpen] = useState(false);
  const [selectedFloppy, setSelectedFloppy] = useState("");
  const [floppyWritable, setFloppyWritable] = useState(false);
  const [floppyNote, setFloppyNote] = useState("");
  const floppyCapable = !vm.arch || vm.arch === "x86_64" || vm.arch === "i686";

  const { data: pools = [] } = useQuery<Array<{ name: string }>>({
    queryKey: ["storage", "pools"],
    queryFn: () => apiGet<Array<{ name: string }>>("/api/storage/pools"),
  });

  const { data: isos = [] } = useQuery<IsoFile[]>({
    queryKey: ["storage", "isos"],
    queryFn: () => apiGet<IsoFile[]>("/api/storage/isos"),
  });

  const { data: availableVmDisks = [] } = useQuery<VmDiskLibraryEntry[]>({
    queryKey: ["storage", "vm-disks", "available"],
    queryFn: () => apiGet<VmDiskLibraryEntry[]>("/api/storage/vm-disks/available"),
    enabled: permissions.canModify && addDiskOpen && diskAttachMode === "existing",
  });

  const [diskPool, setDiskPool] = useState("");

  useEffect(() => {
    setEditVcpus(vm.vcpus);
    setEditMemoryMb(Math.max(128, Math.round(vm.maxMemoryKiB / 1024)));
    setEditBootDevice(vm.bootOrder?.[0] ?? "hd");
    setEditTpmEnabled(Boolean(vm.tpmEnabled));
    setEditQemuAgentEnabled(vm.qemuAgentEnabled !== false);
    setEditVideoModel(vm.videoModel ?? "vga");
    setEditUefi(vm.uefi ?? false);
    setEditSecureBoot(vm.secureBoot ?? false);
    setEditAutostart(vm.autostart);
    setEditMachine(machineChoice(vm.machine));
    setEditCpuModel(vm.cpuModel ?? "auto");
    setEditPeriodSpeed(Boolean(vm.periodSpeed));
  }, [vm.autostart, vm.bootOrder, vm.maxMemoryKiB, vm.qemuAgentEnabled, vm.tpmEnabled, vm.vcpus, vm.videoModel, vm.uefi, vm.secureBoot, vm.machine, vm.cpuModel, vm.periodSpeed]);

  const attachDisk = useMutation({
    mutationFn: () => diskAttachMode === "existing"
      ? apiPost(`/api/vms/${vmName}/disk/attach`, { existingPath: existingDiskPath.trim(), storagePool: existingDiskPool || undefined, bus: newDiskBus })
      : apiPost(`/api/vms/${vmName}/disk/attach`, { sizeGb: newDiskSize, bus: newDiskBus, storagePool: diskPool }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["vm", vmName] });
      qc.invalidateQueries({ queryKey: ["storage", "vm-disks", "available"] });
      setAddDiskOpen(false);
      setExistingDiskPath("");
      setExistingDiskPool("");
      setDiskAttachMode("new");
    },
  });

  const detachDisk = useMutation({
    mutationFn: (device: string) => apiPost(`/api/vms/${vmName}/disk/detach`, { device }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["vm", vmName] }),
  });

  const updateResources = useMutation({
    mutationFn: () => apiPut(`/api/vms/${vmName}/config`, {
      vcpus: editVcpus,
      memoryMb: editMemoryMb,
      bootDevice: editBootDevice,
      tpmEnabled: editTpmEnabled,
      qemuAgentEnabled: editQemuAgentEnabled,
      videoModel: editVideoModel,
      uefi: editUefi,
      secureBoot: editSecureBoot && editUefi,
      autostart: editAutostart,
      // Hardware changes are sent only when they change something: a chipset
      // switch re-addresses every PCI device.
      ...(floppyCapable && (editMachine === "q35" || editMachine === "pc") && editMachine !== machineChoice(vm.machine) ? { machine: editMachine } : {}),
      ...(editCpuModel !== (vm.cpuModel ?? "auto") ? { cpuModel: editCpuModel } : {}),
      ...(editPeriodSpeed !== Boolean(vm.periodSpeed) ? { periodSpeed: editPeriodSpeed } : {}),
    }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["vm", vmName] });
      setEditResourcesOpen(false);
    },
  });

  const attachIso = useMutation({
    mutationFn: () => apiPost(`/api/vms/${vmName}/iso/attach`, { isoFile: selectedIso }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["vm", vmName] });
      setIsoOpen(false);
      setSelectedIso("");
    },
  });

  const ejectIso = useMutation({
    mutationFn: () => apiPost(`/api/vms/${vmName}/iso/eject`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["vm", vmName] }),
  });

  // Floppy drive A:. A running VM without a drive cannot get one hot-plugged:
  // the server then answers pendingRestart with a message, shown below.
  type FloppyResult = { pendingRestart?: boolean; message?: string };
  const attachFloppy = useMutation({
    mutationFn: () => apiPost<FloppyResult>(`/api/vms/${vmName}/floppy/attach`, { floppyFile: selectedFloppy, readonly: !floppyWritable }),
    onSuccess: (result) => {
      qc.invalidateQueries({ queryKey: ["vm", vmName] });
      setFloppyOpen(false);
      setSelectedFloppy("");
      setFloppyNote(result?.pendingRestart ? (result.message ?? "Applies after the next full stop/start.") : "");
    },
  });

  const ejectFloppy = useMutation({
    mutationFn: (remove: boolean) => apiPost<FloppyResult>(`/api/vms/${vmName}/floppy/eject`, { remove }),
    onSuccess: (result) => {
      qc.invalidateQueries({ queryKey: ["vm", vmName] });
      setFloppyNote(result?.pendingRestart ? (result.message ?? "Applies after the next full stop/start.") : "");
    },
  });
  const floppyImages = isos.filter((iso) => iso.type === "floppy");

  // Insert the virtio-win guest tools ISO; the server downloads it first when
  // the ISO library doesn't have it yet (long task with progress in Journaux).
  const [guestToolsNote, setGuestToolsNote] = useState("");
  const guestTools = useMutation({
    mutationFn: () => apiPost<{ kind?: string }>(`/api/vms/${vmName}/guest-tools`),
    onSuccess: (task) => {
      qc.invalidateQueries({ queryKey: ["vm", vmName] });
      qc.invalidateQueries({ queryKey: ["tasks"] });
      setGuestToolsNote(task?.kind === "url-download"
        ? "virtio-win.iso absent du stockage : téléchargement lancé — l'ISO sera insérée automatiquement à la fin (progression dans Journaux → Tâches)."
        : "");
    },
  });

  const currentIso = vm.disks.find((disk) => disk.readonly);
  const availableIsos = useMemo(() => {
    const managedIsos = isos.filter((iso) => iso.type === "iso");
    if (!currentIso?.source) return managedIsos;

    const currentFilename = currentIso.source.split("/").pop() ?? currentIso.source;
    if (managedIsos.some((iso) => iso.filename === currentFilename)) {
      return managedIsos;
    }

    return [
      ...managedIsos,
      {
        filename: currentFilename,
        displayName: `${currentFilename} (attached)`,
        type: "iso" as const,
        sizeBytes: 0,
        isPublic: false,
      },
    ];
  }, [currentIso?.source, isos]);
  const existingDiskSelection = existingDiskPath ? `${existingDiskPool}::${existingDiskPath}` : "";

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-end gap-2">
        {permissions.canModify && <button onClick={() => setEditResourcesOpen(true)} className="btn-secondary btn-sm">{tr("Edit Resources")}</button>}
        {permissions.canMedia && <button onClick={() => setIsoOpen(true)} className="btn-secondary btn-sm">{tr("Insert ISO")}</button>}
        {permissions.canMedia && (
          <button onClick={() => { setGuestToolsNote(""); guestTools.mutate(); }} disabled={guestTools.isPending} className="btn-secondary btn-sm" title={tr("Inserts virtio-win.iso (VirtIO drivers + Windows agents); downloads it first if it is missing from the storage")}>
            {guestTools.isPending ? tr("Guest Tools...") : tr("Guest Tools (VirtIO)")}
          </button>
        )}
        {permissions.canMedia && currentIso && (
          <button onClick={() => ejectIso.mutate()} disabled={ejectIso.isPending} className="btn-secondary btn-sm">
            {ejectIso.isPending ? tr("Ejecting...") : tr("Eject ISO")}
          </button>
        )}
        {permissions.canMedia && floppyCapable && (
          <button onClick={() => { setFloppyWritable(vm.floppyReadonly === false); setFloppyOpen(true); }} className="btn-secondary btn-sm" title={tr("Drive A: — .img / .ima / .vfd floppy images")}>
            {tr("Insert Floppy")}
          </button>
        )}
        {permissions.canMedia && vm.mountedFloppy && (
          <button onClick={() => ejectFloppy.mutate(false)} disabled={ejectFloppy.isPending} className="btn-secondary btn-sm">
            {ejectFloppy.isPending ? tr("Ejecting...") : tr("Eject Floppy")}
          </button>
        )}
      </div>
      {floppyNote && (
        <p className="text-xs text-amber-400 bg-amber-900/20 border border-amber-800/40 rounded px-2 py-1.5 text-right">{floppyNote}</p>
      )}
      {(attachFloppy.isError || ejectFloppy.isError) && (
        <p className="text-xs text-red-400 bg-red-900/20 border border-red-800/40 rounded px-2 py-1.5 text-right">
          {tr("Floppy:")} {((attachFloppy.error ?? ejectFloppy.error) as Error)?.message ?? tr("operation failed")}
        </p>
      )}
      {guestToolsNote && (
        <p className="text-xs text-cyan-300 bg-cyan-900/20 border border-cyan-800/40 rounded px-2 py-1.5 text-right">{guestToolsNote}</p>
      )}
      {guestTools.isError && (
        <p className="text-xs text-red-400 bg-red-900/20 border border-red-800/40 rounded px-2 py-1.5 text-right">
          {tr("Guest tools:")} {(guestTools.error as Error)?.message ?? tr("insertion failed")}
        </p>
      )}

      {permissions.canModify && (
        <HostUsbDevicesPanel
          resourceType="vm"
          resourceName={vmName}
          nodeName={vm.nodeName}
          attachedDevices={vm.usbDevices ?? []}
          invalidateKey={["vm", vmName]}
        />
      )}

      {/* Disks */}
      <div className="card overflow-hidden">
        <div className="flex items-center justify-between px-4 py-3 border-b border-surface-500">
          <h3 className="text-sm font-semibold text-text-300">{tr("Disks")}</h3>
          {permissions.canModify && (
            <button
              onClick={() => {
                setDiskAttachMode("new");
                setExistingDiskPath("");
                setExistingDiskPool("");
                setAddDiskOpen(true);
              }}
              className="btn-secondary btn-sm"
            >
              {tr("+ Add Disk")}
            </button>
          )}
        </div>
        <DataTable className="w-full text-sm">
          <thead className="bg-surface-600/50">
            <tr className="text-left text-xs text-text-500 uppercase tracking-wider">
              <th className="px-4 py-2">{tr("Device")}</th>
              <th className="px-4 py-2">Bus</th>
              <th className="px-4 py-2">Source</th>
              <th className="px-4 py-2">Format</th>
              <th className="px-4 py-2">{tr("Size")}</th>
              <th className="px-4 py-2 text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-surface-600">
            {vm.disks.map((disk) => (
              <tr key={disk.device} className="hover:bg-surface-600/20">
                <td className="px-4 py-2 font-mono text-text-200">{disk.device}</td>
                <td className="px-4 py-2 text-text-400">{disk.bus}</td>
                <td className="px-4 py-2 text-text-400 max-w-xs truncate text-xs">{disk.source || tr("Empty removable drive")}</td>
                <td className="px-4 py-2 text-text-400">{disk.format}</td>
                <td className="px-4 py-2 text-text-400">{disk.sizeBytes > 0 ? formatBytes(disk.sizeBytes) : "—"}</td>
                <td className="px-4 py-2 text-right">
                  {disk.readonly ? (
                    <span className="text-xs text-text-500">CD-ROM</span>
                  ) : permissions.canModify && !disk.readonly ? (
                    <button onClick={() => void confirmAction({ title: t("vm.detachDisk"), message: t("vm.detachDiskConfirm", { name: disk.device }), confirmLabel: t("action.remove") }).then((ok) => ok && detachDisk.mutate(disk.device))} className="btn-ghost btn-sm text-red-400">{tr("Remove")}</button>
                  ) : null}
                </td>
              </tr>
            ))}
            {vm.disks.length === 0 && (
              <tr><td colSpan={6} className="px-4 py-6 text-center text-text-500">{tr("No disks attached")}</td></tr>
            )}
          </tbody>
        </DataTable>
      </div>

      <div className="card p-4">
        <h3 className="text-sm font-semibold text-text-300 mb-3">ISO / CD-ROM</h3>
        <div className="flex items-center justify-between text-sm">
          <span className="text-text-500">{tr("Current media")}</span>
          <span className="text-text-200 font-mono">{currentIso?.source || tr("No ISO inserted")}</span>
        </div>
      </div>

      {floppyCapable && (
        <div className="card p-4">
          <h3 className="text-sm font-semibold text-text-300 mb-3">{tr("💾 Floppy (A:)")}</h3>
          <div className="space-y-2 text-sm">
            <div className="flex items-center justify-between">
              <span className="text-text-500">{tr("Current media")}</span>
              <span className="text-text-200 font-mono">
                {vm.mountedFloppy || (vm.floppyDrive ? tr("Empty drive") : tr("No floppy drive"))}
                {vm.mountedFloppy && " "}{vm.mountedFloppy && (vm.floppyReadonly === false ? tr("(writable)") : tr("(write-protected)"))}
              </span>
            </div>
            {permissions.canMedia && vm.floppyDrive && (
              <div className="flex justify-end">
                <button
                  onClick={() => ejectFloppy.mutate(true)}
                  disabled={ejectFloppy.isPending}
                  className="btn-ghost btn-sm text-red-400"
                  title={tr("Removes drive A: from the VM definition")}
                >
                  {tr("Remove drive")}
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      <div className="card p-4">
        <h3 className="text-sm font-semibold text-text-300 mb-3">{tr("Boot & Security")}</h3>
        <div className="space-y-2 text-sm">
          <div className="flex justify-between"><span className="text-text-500">{tr("Firmware")}</span><span className="text-text-200">{vm.uefi ? "UEFI" : "BIOS"}</span></div>
          <div className="flex justify-between"><span className="text-text-500">Secure Boot</span><span className="text-text-200">{vm.secureBoot ? tr("Enabled") : tr("Disabled")}</span></div>
          <div className="flex justify-between"><span className="text-text-500">{tr("Primary Boot")}</span><span className="text-text-200">{vm.bootOrder?.[0] ?? "hd"}</span></div>
          <div className="flex justify-between"><span className="text-text-500">{tr("Video Model")}</span><span className="text-text-200">{vm.videoModel ?? "vga"}</span></div>
          <div className="flex justify-between"><span className="text-text-500">{t("vm.machineType")}</span><span className="text-text-200">{vm.machine || "—"}</span></div>
          <div className="flex justify-between"><span className="text-text-500">{t("vm.cpuModel", "Processeur")}</span><span className="text-text-200">{cpuLabel(vm.cpuModel)}{vm.periodSpeed ? ` · ${t("vm.periodSpeed", "Vitesse d'époque")}` : ""}</span></div>
          <div className="flex justify-between"><span className="text-text-500">TPM 2.0</span><span className="text-text-200">{vm.tpmEnabled ? tr("Enabled") : tr("Disabled")}</span></div>
          <div className="flex justify-between"><span className="text-text-500">{tr("QEMU Guest Agent")}</span><span className="text-text-200">{vm.qemuAgentEnabled !== false ? tr("Enabled") : tr("Disabled")}</span></div>
        </div>
      </div>

      {/* CPU/Memory quick info */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div className="card p-4">
          <h3 className="text-sm font-semibold text-text-300 mb-3">{tr("Processor")}</h3>
          <div className="space-y-2 text-sm">
            <div className="flex justify-between"><span className="text-text-500">vCPUs</span><span className="text-text-200">{vm.vcpus}</span></div>
            <div className="flex justify-between"><span className="text-text-500">{tr("CPU Type")}</span><span className="text-text-200">host</span></div>
          </div>
        </div>
        <div className="card p-4">
          <h3 className="text-sm font-semibold text-text-300 mb-3">{tr("Memory")}</h3>
          <div className="space-y-2 text-sm">
            <div className="flex justify-between"><span className="text-text-500">Max</span><span className="text-text-200">{formatBytes(vm.maxMemoryKiB * 1024)}</span></div>
            <div className="flex justify-between"><span className="text-text-500">{tr("Current")}</span><span className="text-text-200">{formatBytes(vm.currentMemoryKiB * 1024)}</span></div>
          </div>
        </div>
      </div>

      {/* Add Disk Modal */}
      <Modal open={addDiskOpen && permissions.canModify} onClose={() => setAddDiskOpen(false)} title={t("modal.addDisk")}
        footer={
          <>
            <button onClick={() => setAddDiskOpen(false)} className="btn-secondary">{tr("Cancel")}</button>
            <button
              onClick={() => attachDisk.mutate()}
              disabled={attachDisk.isPending || (diskAttachMode === "existing" ? !existingDiskPath.trim() : !diskPool)}
              className="btn-primary"
            >
              {attachDisk.isPending ? tr("Adding...") : tr("Add Disk")}
            </button>
          </>
        }
      >
        <div className="space-y-3">
          <div>
            <label className="label">Source</label>
            <Select
              value={diskAttachMode}
              onChange={(e) => {
                setDiskAttachMode(e.target.value as "new" | "existing");
                setExistingDiskPath("");
                setExistingDiskPool("");
              }}
              className="select"
            >
              <option value="new">{tr("Create a new disk")}</option>
              <option value="existing">{tr("Attach an existing disk")}</option>
            </Select>
          </div>
          {diskAttachMode === "existing" ? (
            <div>
              <label className="label">{tr("Available disk")}</label>
              <Select
                value={existingDiskSelection}
                onChange={(e) => {
                  const selected = availableVmDisks.find((disk) => `${disk.storagePool ?? ""}::${disk.filename}` === e.target.value);
                  setExistingDiskPath(selected?.filename ?? "");
                  setExistingDiskPool(selected?.storagePool ?? "");
                }}
                className="select"
              >
                <option value="">{tr("Select unattached disk...")}</option>
                {availableVmDisks.map((disk) => (
                  <option key={`${disk.storagePool ?? "local"}:${disk.filename}`} value={`${disk.storagePool ?? ""}::${disk.filename}`}>
                    {disk.displayName || disk.filename} · {disk.storagePool || "local"} · {formatBytes(disk.sizeBytes)}
                  </option>
                ))}
              </Select>
              {availableVmDisks.length === 0 && (
                <p className="mt-1 text-xs text-text-500">{tr("No unattached VM disk is available in the library.")}</p>
              )}
            </div>
          ) : (
          <div>
            <label className="label">{tr("Size (GB)")}</label>
            <input type="number" value={newDiskSize} onChange={(e) => setNewDiskSize(parseInt(e.target.value))} className="input" min={1} max={65536} />
          </div>
          )}
          <div>
            <label className="label">Bus</label>
            <Select value={newDiskBus} onChange={(e) => setNewDiskBus(e.target.value)} className="select">
              <option value="virtio">{tr("VirtIO (recommended)")}</option>
              <option value="sata">SATA</option>
              <option value="ide">IDE</option>
              <option value="scsi">SCSI</option>
            </Select>
          </div>
          {diskAttachMode === "new" && (
            <div>
            <label className="label">{tr("Storage Pool")}</label>
            <Select value={diskPool} onChange={(e) => setDiskPool(e.target.value)} className="select">
              <option value="">{tr("Select pool...")}</option>
              {pools.map((p) => <option key={p.name} value={p.name}>{p.name}</option>)}
            </Select>
          </div>
          )}
        </div>
      </Modal>

      <Modal
        open={editResourcesOpen && permissions.canModify}
        onClose={() => setEditResourcesOpen(false)}
        title={t("modal.editResources")}
        footer={
          <>
            <button onClick={() => setEditResourcesOpen(false)} className="btn-secondary">{tr("Cancel")}</button>
            <button onClick={() => updateResources.mutate()} disabled={updateResources.isPending} className="btn-primary">
              {updateResources.isPending ? tr("Saving...") : tr("Save")}
            </button>
          </>
        }
      >
        <div className="space-y-3">
          <div>
            <label className="label">vCPUs</label>
            <input type="number" value={editVcpus} onChange={(e) => setEditVcpus(parseInt(e.target.value, 10) || 1)} className="input" min={1} max={256} />
          </div>
          <div>
            <label className="label">{tr("Memory (MiB)")}</label>
            <input type="number" value={editMemoryMb} onChange={(e) => setEditMemoryMb(parseInt(e.target.value, 10) || 128)} className="input" min={128} step={128} />
          </div>
          <div>
            <label className="label">{tr("Primary Boot Device")}</label>
            <Select value={editBootDevice} onChange={(e) => setEditBootDevice(e.target.value as "hd" | "cdrom" | "network" | "fd")} className="select">
              <option value="hd">{tr("Disk")}</option>
              <option value="cdrom">CD-ROM / ISO</option>
              <option value="network">{tr("Network (PXE)")}</option>
              {floppyCapable && (
                <option value="fd" disabled={!vm.floppyDrive || editUefi}>{tr("Floppy (A:)")}</option>
              )}
            </Select>
            {floppyCapable && editBootDevice === "fd" && editUefi && (
              <p className="mt-1.5 text-xs text-amber-400 bg-amber-900/20 border border-amber-800/40 rounded px-2 py-1.5">
                {tr("⚠ UEFI firmware cannot boot from a floppy: switch the firmware to BIOS.")}
              </p>
            )}
            {floppyCapable && !vm.floppyDrive && (
              <p className="text-xs text-text-500 mt-1">{tr("Floppy boot needs a floppy drive: insert a floppy image first.")}</p>
            )}
            {editBootDevice === "network" && editUefi && vm.networks.some((n) => n.model === "virtio") && (
              <p className="mt-1.5 text-xs text-amber-400 bg-amber-900/20 border border-amber-800/40 rounded px-2 py-1.5">
                {tr("⚠ UEFI PXE + VirtIO NIC: OVMF has no PXE ROM for VirtIO. Network boot will fail (SCCM/WDS included). Switch the NIC model to")} <strong>e1000</strong> {tr("in the Network tab.")}
              </p>
            )}
          </div>
          <div>
            <label className="label">{tr("Display Model")}</label>
            <Select value={editVideoModel} onChange={(e) => setEditVideoModel(e.target.value as "vga" | "virtio" | "qxl")} className="select">
              <option value="vga">VGA</option>
              <option value="virtio">VirtIO GPU</option>
              <option value="qxl">QXL</option>
            </Select>
          </div>
          {floppyCapable && (
            <div>
              <label className="label">{t("vm.machineType")}</label>
              <Select
                value={editMachine}
                onChange={(e) => { const m = e.target.value; setEditMachine(m); if (m === "pc") setEditSecureBoot(false); }}
                className="select"
              >
                {editMachine !== "q35" && editMachine !== "pc" && <option value={editMachine}>{editMachine}</option>}
                <option value="q35">{tr("q35 (PCIe, modern)")}</option>
                <option value="pc">pc — i440FX (PCI + ISA, IDE)</option>
              </Select>
              {editMachine !== machineChoice(vm.machine) && (
                <p className="mt-1.5 text-xs text-amber-400 bg-amber-900/20 border border-amber-800/40 rounded px-2 py-1.5">
                  ⚠ {t("vm.machineChangeWarn", "Changer de chipset réattribue toutes les adresses PCI : le système invité redétecte son matériel au prochain démarrage. q35 n'a pas d'IDE ; Secure Boot exige q35.")}
                </p>
              )}
            </div>
          )}
          <div>
            <label className="label">{t("vm.cpuModel", "Processeur")}</label>
            <Select
              value={editCpuModel}
              onChange={(e) => { const cpu = e.target.value; setEditCpuModel(cpu); if (!isVintageCpu(cpu)) setEditPeriodSpeed(false); }}
              className="select"
            >
              {cpuOptionGroups(vm.arch || "x86_64").map((group) => (
                <optgroup key={group.label} label={group.label}>
                  {group.options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                </optgroup>
              ))}
            </Select>
          </div>
          {floppyCapable && (
            <label className={`flex items-center gap-2 ${isVintageCpu(editCpuModel) ? "cursor-pointer" : "opacity-50"}`}>
              <input type="checkbox" className="w-4 h-4 rounded border-surface-500 bg-surface-700 accent-accent-blue" checked={editPeriodSpeed} disabled={!isVintageCpu(editCpuModel)} onChange={(e) => setEditPeriodSpeed(e.target.checked)} />
              <span className="text-sm text-text-300">{t("vm.periodSpeedToggle", "Vitesse d'époque : ralentir à la vitesse du processeur d'origine (émulé, sans KVM)")}</span>
            </label>
          )}
          <div>
            <label className="label">{tr("Firmware")}</label>
            <Select value={editUefi ? "uefi" : "bios"} onChange={(e) => { const uefi = e.target.value === "uefi"; setEditUefi(uefi); if (!uefi) setEditSecureBoot(false); if (uefi && editBootDevice === "fd") setEditBootDevice("hd"); }} className="select" disabled={vm.arch === "aarch64"}>
              <option value="bios">BIOS (SeaBIOS)</option>
              <option value="uefi">UEFI (OVMF)</option>
            </Select>
            <p className="text-xs text-text-500 mt-1">{tr("Requires VM to be stopped. Switching UEFI→BIOS removes NVRAM variables.")}</p>
          </div>
          <label className={`flex items-center gap-2 ${editUefi ? "cursor-pointer" : "opacity-50"}`}>
            <input type="checkbox" className="w-4 h-4 rounded border-surface-500 bg-surface-700 accent-accent-blue" checked={editSecureBoot && editUefi} disabled={!editUefi || vm.arch === "aarch64" || editMachine === "pc"} onChange={(e) => setEditSecureBoot(e.target.checked)} />
            <span className="text-sm text-text-300">{tr("Secure Boot (required by Windows 11)")}</span>
          </label>
          {editSecureBoot && editUefi && !vm.secureBoot && (
            <p className="text-xs text-amber-400 bg-amber-900/20 border border-amber-800/40 rounded px-2 py-1.5">
              {tr("⚠ Enabling Secure Boot resets the VM's UEFI variables (NVRAM) so the Microsoft keys get enrolled. Boot entries will be rebuilt on next start. Requires VM to be stopped.")}
            </p>
          )}
          <label className="flex items-center gap-2 cursor-pointer">
            <input type="checkbox" className="w-4 h-4 rounded border-surface-500 bg-surface-700 accent-accent-blue" checked={editTpmEnabled} onChange={(e) => setEditTpmEnabled(e.target.checked)} />
            <span className="text-sm text-text-300">{tr("Emulate TPM 2.0")}</span>
          </label>
          <label className="flex items-center gap-2 cursor-pointer">
            <input type="checkbox" className="w-4 h-4 rounded border-surface-500 bg-surface-700 accent-accent-blue" checked={editQemuAgentEnabled} onChange={(e) => setEditQemuAgentEnabled(e.target.checked)} />
            <span className="text-sm text-text-300">{tr("Enable QEMU Guest Agent")}</span>
          </label>
          <label className="flex items-center gap-2 cursor-pointer">
            <input type="checkbox" className="w-4 h-4 rounded border-surface-500 bg-surface-700 accent-accent-blue" checked={editAutostart} onChange={(e) => setEditAutostart(e.target.checked)} />
            <span className="text-sm text-text-300">{tr("Start VM automatically with host")}</span>
          </label>
          <p className="text-xs text-text-500">
            {tr("The guest OS still needs the")} <code>qemu-guest-agent</code> {tr("package installed to use the agent inside the VM.")}
          </p>
        </div>
      </Modal>

      <Modal
        open={isoOpen && permissions.canMedia}
        onClose={() => setIsoOpen(false)}
        title={tr("Insert ISO")}
        footer={
          <>
            <button onClick={() => setIsoOpen(false)} className="btn-secondary">{tr("Cancel")}</button>
            <button onClick={() => attachIso.mutate()} disabled={attachIso.isPending || !selectedIso} className="btn-primary">
              {attachIso.isPending ? tr("Inserting...") : tr("Insert")}
            </button>
          </>
        }
      >
        <div className="space-y-3">
          <div>
            <label className="label">{tr("ISO image")}</label>
            <Select value={selectedIso} onChange={(e) => setSelectedIso(e.target.value)} className="select">
              <option value="">{tr("Select ISO...")}</option>
              {availableIsos.map((iso) => (
                <option key={iso.filename} value={iso.filename}>{iso.displayName || iso.filename}</option>
              ))}
            </Select>
          </div>
        </div>
      </Modal>

      <Modal
        open={floppyOpen && permissions.canMedia}
        onClose={() => setFloppyOpen(false)}
        title={tr("Insert Floppy (A:)")}
        footer={
          <>
            <button onClick={() => setFloppyOpen(false)} className="btn-secondary">{tr("Cancel")}</button>
            <button onClick={() => attachFloppy.mutate()} disabled={attachFloppy.isPending || !selectedFloppy} className="btn-primary">
              {attachFloppy.isPending ? tr("Inserting...") : tr("Insert")}
            </button>
          </>
        }
      >
        <div className="space-y-3">
          <div>
            <label className="label">{tr("Floppy image")}</label>
            <Select value={selectedFloppy} onChange={(e) => setSelectedFloppy(e.target.value)} className="select">
              <option value="">{tr("Select floppy image...")}</option>
              {floppyImages.map((img) => (
                <option key={img.filename} value={img.filename}>{img.displayName || img.filename} · {formatBytes(img.sizeBytes)}</option>
              ))}
            </Select>
            {floppyImages.length === 0 && (
              <p className="mt-1 text-xs text-text-500">{tr("No floppy image in the library. Upload one from Storage → ISO / Templates (type \"Floppy\").")}</p>
            )}
          </div>
          <label className="flex items-center gap-2 cursor-pointer">
            <input type="checkbox" className="w-4 h-4 rounded border-surface-500 bg-surface-700 accent-accent-blue" checked={floppyWritable} onChange={(e) => setFloppyWritable(e.target.checked)} />
            <span className="text-sm text-text-300">{tr("Writable (remove write protection)")}</span>
          </label>
          <p className="text-xs text-text-500">
            {vm.state === "running" && !vm.floppyDrive
              ? tr("This VM has no floppy drive yet: a floppy controller cannot be hot-plugged, so drive A: appears after the next full stop/start.")
              : tr("On a running VM with a floppy drive, the medium is swapped live. Library images are shared: keep them write-protected unless the guest must write to it.")}
          </p>
        </div>
      </Modal>
    </div>
  );
}

function VmNetworkTab({ vm, vmName }: { vm: VmInfo; vmName: string }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [addOpen, setAddOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [editTargetMac, setEditTargetMac] = useState<string | null>(null);
  const [bridge, setBridge] = useState("virbr0");
  const [model, setModel] = useState("virtio");
  const [customMac, setCustomMac] = useState("");
  const [networkError, setNetworkError] = useState("");

  const { data: bridges = [] } = useQuery<string[]>({
    queryKey: ["network", "bridges", "list"],
    queryFn: () => apiGet<Array<{ name: string }>>("/api/network/bridges").then((b) => b.map((br) => br.name)),
  });

  /** Pick the best default bridge: prefer virbr0/br0, else first in list */
  const defaultBridge = (list: string[]) =>
    ["br0", "virbr0"].find((b) => list.includes(b)) ?? list[0] ?? "virbr0";

  const resetForm = () => {
    setBridge(defaultBridge(bridges));
    setModel("virtio");
    setCustomMac("");
    setNetworkError("");
  };

  const openEdit = (nic: VmInfo["networks"][number]) => {
    setEditTargetMac(nic.mac);
    setBridge(nic.source || defaultBridge(bridges));
    setModel(nic.model || "virtio");
    setCustomMac(nic.mac);
    setNetworkError("");
    setEditOpen(true);
  };

  const attachNetwork = useMutation({
    mutationFn: () => apiPost(`/api/vms/${vmName}/network/attach`, { bridge, model, mac: customMac || undefined }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["vm", vmName] });
      setAddOpen(false);
      resetForm();
    },
    onError: (error: Error) => setNetworkError(error.message),
  });

  const updateNetwork = useMutation({
    mutationFn: () => {
      if (!editTargetMac) throw new Error("No NIC selected");
      return apiPut(`/api/vms/${vmName}/network/${editTargetMac}`, { bridge, model, mac: customMac || undefined });
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["vm", vmName] });
      setEditOpen(false);
      setEditTargetMac(null);
      resetForm();
    },
    onError: (error: Error) => setNetworkError(error.message),
  });

  const detachNetwork = useMutation({
    mutationFn: (mac: string) => apiDelete(`/api/vms/${vmName}/network/${mac}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["vm", vmName] }),
  });

  const submitAdd = () => {
    setNetworkError("");
    if (customMac && !customMac.match(/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i)) {
      setNetworkError("MAC address must use aa:bb:cc:dd:ee:ff format");
      return;
    }
    attachNetwork.mutate();
  };

  const submitEdit = () => {
    setNetworkError("");
    if (customMac && !customMac.match(/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i)) {
      setNetworkError("MAC address must use aa:bb:cc:dd:ee:ff format");
      return;
    }
    updateNetwork.mutate();
  };

  return (
    <div className="card overflow-hidden">
      <div className="flex items-center justify-between px-4 py-3 border-b border-surface-500">
        <h3 className="text-sm font-semibold text-text-300">{tr("Network Interfaces")}</h3>
        <button onClick={() => { resetForm(); setAddOpen(true); }} className="btn-secondary btn-sm">{tr("+ Add NIC")}</button>
      </div>
      <DataTable className="w-full text-sm">
        <thead className="bg-surface-600/50">
          <tr className="text-left text-xs text-text-500 uppercase tracking-wider">
            <th className="px-4 py-2">{tr("MAC Address")}</th>
            <th className="px-4 py-2">{tr("Model")}</th>
            <th className="px-4 py-2">{tr("Bridge")}</th>
            <th className="px-4 py-2">{tr("IP Addresses")}</th>
            <th className="px-4 py-2 text-right">Actions</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-surface-600">
          {vm.networks.map((nic) => (
            <tr key={nic.mac} className="hover:bg-surface-600/20">
              <td className="px-4 py-2 font-mono text-text-200">{nic.mac}</td>
              <td className="px-4 py-2 text-text-400">{nic.model}</td>
              <td className="px-4 py-2 text-text-400">{nic.source}</td>
              <td className="px-4 py-2 text-text-400">{(nic.ipAddresses ?? []).join(", ") || "—"}</td>
              <td className="px-4 py-2 text-right">
                <button onClick={() => openEdit(nic)} className="btn-ghost btn-sm text-text-300">{tr("Edit")}</button>
                <button onClick={() => void confirmAction({ title: t("vm.detachNic"), message: t("vm.detachNicConfirm", { name: nic.mac }), confirmLabel: t("action.remove") }).then((ok) => ok && detachNetwork.mutate(nic.mac))} className="btn-ghost btn-sm text-red-400">{tr("Remove")}</button>
              </td>
            </tr>
          ))}
          {vm.networks.length === 0 && (
            <tr><td colSpan={5} className="px-4 py-6 text-center text-text-500">{tr("No network interfaces")}</td></tr>
          )}
        </tbody>
      </DataTable>

      <Modal open={addOpen} onClose={() => setAddOpen(false)} title={t("modal.addNetworkInterface")}
        footer={
          <>
            <button onClick={() => { setAddOpen(false); resetForm(); }} className="btn-secondary">{tr("Cancel")}</button>
            <button onClick={submitAdd} disabled={attachNetwork.isPending} className="btn-primary">
              {attachNetwork.isPending ? tr("Adding...") : tr("Add NIC")}
            </button>
          </>
        }
      >
        <div className="space-y-3">
          <div>
            <label className="label">{tr("Bridge")}</label>
            <Select value={bridge} onChange={(e) => setBridge(e.target.value)} className="select">
              {bridges.map((b) => <option key={b} value={b}>{b}</option>)}
              {bridges.length === 0 && <option value={bridge}>{bridge || "—"}</option>}
            </Select>
          </div>
          <div>
            <label className="label">{tr("Model")}</label>
            <Select value={model} onChange={(e) => setModel(e.target.value)} className="select">
              {nicModelOptions(vm.arch).map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
            </Select>
          </div>
          <div>
            <label className="label">{tr("Manual MAC (optional)")}</label>
            <input value={customMac} onChange={(e) => setCustomMac(e.target.value.toLowerCase())} className="input font-mono" placeholder="aa:bb:cc:dd:ee:ff" />
            <p className="text-xs text-text-500 mt-1">{tr("Useful for provider-assigned virtual MAC (vMAC) and static MAC requirements")}</p>
          </div>
          {networkError && <div className="rounded border border-red-800 bg-red-900/30 px-3 py-2 text-sm text-red-400">{networkError}</div>}
        </div>
      </Modal>

      <Modal open={editOpen} onClose={() => { setEditOpen(false); setEditTargetMac(null); resetForm(); }} title={t("modal.editNetworkInterface")}
        footer={
          <>
            <button onClick={() => { setEditOpen(false); setEditTargetMac(null); resetForm(); }} className="btn-secondary">{tr("Cancel")}</button>
            <button onClick={submitEdit} disabled={updateNetwork.isPending || !editTargetMac} className="btn-primary">
              {updateNetwork.isPending ? tr("Saving...") : tr("Save Changes")}
            </button>
          </>
        }
      >
        <div className="space-y-3">
          <div>
            <label className="label">{tr("Bridge")}</label>
            <Select value={bridge} onChange={(e) => setBridge(e.target.value)} className="select">
              {bridges.map((b) => <option key={b} value={b}>{b}</option>)}
              {bridges.length === 0 && <option value={bridge}>{bridge || "—"}</option>}
            </Select>
          </div>
          <div>
            <label className="label">{tr("Model")}</label>
            <Select value={model} onChange={(e) => setModel(e.target.value)} className="select">
              {nicModelOptions(vm.arch).map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
            </Select>
          </div>
          <div>
            <label className="label">{tr("MAC Address")}</label>
            <input value={customMac} onChange={(e) => setCustomMac(e.target.value.toLowerCase())} className="input font-mono" placeholder="aa:bb:cc:dd:ee:ff" />
          </div>
          {networkError && <div className="rounded border border-red-800 bg-red-900/30 px-3 py-2 text-sm text-red-400">{networkError}</div>}
        </div>
      </Modal>
    </div>
  );
}

function VmSnapshotsTab({ snapshots, vmName, onCreate, onRollback, onDelete, isCreating }: {
  snapshots: VmSnapshot[];
  vmName: string;
  onCreate: (p: { snapName: string; desc: string }) => void;
  onRollback: (n: string) => void;
  onDelete: (n: string) => void;
  isCreating: boolean;
}) {
  const { t } = useTranslation();
  const [createOpen, setCreateOpen] = useState(false);
  const [snapName, setSnapName] = useState("");
  const [snapDesc, setSnapDesc] = useState("");
  const { data: tasks = [] } = useQuery<TaskProgress[]>({
    queryKey: ["tasks", "vm-snapshots", vmName],
    queryFn: () => apiGet<TaskProgress[]>("/api/tasks?limit=50"),
    refetchInterval: 2_000,
  });

  const taskForSnapshot = (name: string) => tasks.find((task) =>
    task.resourceName === vmName &&
    task.detail === name &&
    (task.status === "pending" || task.status === "running") &&
    (task.action === "vm.snapshot.create" || task.action === "vm.snapshot.delete" || task.action === "vm.snapshot.rollback")
  );

  const formatSnapshotStatus = (snap: VmSnapshot) => {
    const task = taskForSnapshot(snap.name);
    if (task?.action === "vm.snapshot.create") return "Creating";
    if (task?.action === "vm.snapshot.delete") return "Deleting";
    if (task?.action === "vm.snapshot.rollback") return "Restoring";
    if (snap.isCurrent) return "Current";
    return "Ready";
  };

  const canActOnSnapshot = (snap: VmSnapshot) => !taskForSnapshot(snap.name);

  return (
    <div className="space-y-4">
      <div className="flex justify-end">
        <button onClick={() => setCreateOpen(true)} className="btn-primary">{tr("+ Create Snapshot")}</button>
      </div>

      <div className="card overflow-hidden">
        <DataTable className="w-full text-sm">
          <thead className="bg-surface-600/50">
            <tr className="text-left text-xs text-text-500 uppercase tracking-wider">
              <th className="px-4 py-2">{tr("Name")}</th>
              <th className="px-4 py-2">Date</th>
              <th className="px-4 py-2">{tr("Status")}</th>
              <th className="px-4 py-2 text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-surface-600">
            {snapshots.map((snap) => (
              <tr key={snap.name} className={`hover:bg-surface-600/20 ${snap.isCurrent ? "bg-accent-blue/5" : ""}`}>
                <td className="px-4 py-2 font-mono text-text-200">
                  {snap.name}
                </td>
                <td className="px-4 py-2 text-text-400">{snap.createdAt ? formatDate(snap.createdAt) : "—"}</td>
                <td className="px-4 py-2 text-text-400">{formatSnapshotStatus(snap)}</td>
                <td className="px-4 py-2 text-right flex gap-1 justify-end">
                  <button onClick={() => void confirmAction({ title: t("modal.rollbackSnapshot"), message: `${snap.name} — ${t("snapshot.rollbackWarning")}`, confirmLabel: t("snapshot.rollback") }).then((ok) => ok && onRollback(snap.name))} disabled={!canActOnSnapshot(snap)} className="btn-secondary btn-sm">{tr("Rollback")}</button>
                  <button onClick={() => void confirmAction({ title: t("snapshot.delete"), message: t("msg.confirmDeleteNamed", { name: snap.name }), confirmLabel: t("action.delete") }).then((ok) => ok && onDelete(snap.name))} disabled={!canActOnSnapshot(snap)} className="btn-danger btn-sm">{tr("Delete")}</button>
                </td>
              </tr>
            ))}
            {snapshots.length === 0 && (
              <tr><td colSpan={4} className="px-4 py-6 text-center text-text-500">{tr("No snapshots")}</td></tr>
            )}
          </tbody>
        </DataTable>
      </div>

      <Modal open={createOpen} onClose={() => setCreateOpen(false)} title={tr("Create Snapshot")}
        footer={
          <>
            <button onClick={() => setCreateOpen(false)} className="btn-secondary">{tr("Cancel")}</button>
            <button onClick={() => { onCreate({ snapName, desc: snapDesc }); setCreateOpen(false); setSnapName(""); setSnapDesc(""); }} disabled={isCreating || !snapName} className="btn-primary">
              {isCreating ? tr("Creating...") : tr("Create")}
            </button>
          </>
        }
      >
        <div className="space-y-3">
          <div>
            <label className="label">{tr("Snapshot Name")}</label>
            <input value={snapName} onChange={(e) => setSnapName(e.target.value)} className="input" placeholder="snap1" pattern="[a-zA-Z0-9_-]+" />
          </div>
          <div>
            <label className="label">{tr("Description (optional)")}</label>
            <input value={snapDesc} onChange={(e) => setSnapDesc(e.target.value)} className="input" placeholder={tr("Before update...")} />
          </div>
        </div>
      </Modal>
    </div>
  );
}

function VmBackupTab({ vmName, nodeName }: { vmName: string; nodeName?: string }) {
  const qc = useQueryClient();
  const [backupOpen, setBackupOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; filename: string } | null>(null);
  const [restoreTarget, setRestoreTarget] = useState<{ id: string; filename: string; storagePool: string; format: string } | null>(null);
  const [format, setFormat] = useState<"tar.gz" | "qcow2">("qcow2");
  const [compress, setCompress] = useState(true);
  const [compressionLevel, setCompressionLevel] = useState(3);
  const [pool, setPool] = useState("");
  const [restoreName, setRestoreName] = useState("");
  const [restorePool, setRestorePool] = useState("");
  const [restoreBridge, setRestoreBridge] = useState("virbr0");
  const [restoreMac, setRestoreMac] = useState("");
  const [restoreVcpus, setRestoreVcpus] = useState(2);
  const [restoreMemoryMb, setRestoreMemoryMb] = useState(2048);
  // "asIs" keeps the VM's original CPU/RAM from the backup; "modify" overrides.
  // qcow2 backups carry no stored config, so they always go through "modify".
  const [restoreMode, setRestoreMode] = useState<"asIs" | "modify">("asIs");
  const restoreForcesModify = restoreTarget?.format === "qcow2";
  const restoreEffectiveMode = restoreForcesModify ? "modify" : restoreMode;

  const { data: pools = [] } = useQuery<Array<{ name: string }>>({
    queryKey: ["storage", "pools", nodeName ?? "local"],
    queryFn: () => apiGet<Array<{ name: string }>>(nodeName ? `/api/nodes/${encodeURIComponent(nodeName)}/storage/pools` : "/api/storage/pools"),
  });

  useEffect(() => {
    if (!pool && pools.length > 0) {
      setPool(pools[0].name);
    }
  }, [pool, pools]);

  const { data: backups = [] } = useQuery<Array<{ id: string; filename: string; sizeBytes: number; createdAt: string; format: string; storagePool: string }>>({
    queryKey: ["vm", vmName, "backups"],
    queryFn: () => apiGet(`/api/backups?resourceType=vm&resourceName=${encodeURIComponent(vmName)}`),
    refetchInterval: 5_000,
  });

  const createBackup = useMutation({
    mutationFn: () => apiPost(`/api/vms/${vmName}/backup`, { storagePool: pool, format, compress, compressionLevel }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["vm", vmName, "backups"] }); setBackupOpen(false); },
  });

  const deleteBackup = useMutation({
    mutationFn: (id: string) => apiDelete(`/api/backups/${id}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["vm", vmName, "backups"] });
      qc.invalidateQueries({ queryKey: ["backups"] });
      setDeleteTarget(null);
    },
  });

  const restoreBackup = useMutation({
    mutationFn: (id: string) => apiPost(`/api/backups/${id}/restore`, {
      name: restoreName,
      storagePool: restorePool || pool,
      bridge: restoreBridge,
      mac: restoreMac || undefined,
      // Only override CPU/RAM when modifying; otherwise keep the originals.
      ...(restoreEffectiveMode === "modify" ? { vcpus: restoreVcpus, memoryMb: restoreMemoryMb } : {}),
      autostart: false,
    }),
    onSuccess: () => {
      setRestoreTarget(null);
      qc.invalidateQueries({ queryKey: ["backups"] });
    },
  });

  useEffect(() => {
    if (!restoreTarget) return;
    setRestoreMode("asIs");
    setRestoreName(`${vmName}-restore`);
    setRestorePool(restoreTarget.storagePool || pool);
    setRestoreBridge("virbr0");
    setRestoreMac("");
    setRestoreVcpus(2);
    setRestoreMemoryMb(2048);
  }, [restoreTarget, vmName, pool]);

  return (
    <div className="space-y-4">
      <div className="flex justify-end gap-2">
        <PbsBackupButton kind="vm" name={vmName} />
        <button onClick={() => setBackupOpen(true)} className="btn-primary">{tr("+ Create Backup")}</button>
      </div>

      <div className="card overflow-hidden">
        <DataTable className="w-full text-sm">
          <thead className="bg-surface-600/50">
            <tr className="text-left text-xs text-text-500 uppercase tracking-wider">
              <th className="px-4 py-2">{tr("Filename")}</th>
              <th className="px-4 py-2">Format</th>
              <th className="px-4 py-2">{tr("Size")}</th>
              <th className="px-4 py-2">Date</th>
              <th className="px-4 py-2">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-surface-600">
            {backups.map((bk) => (
              <tr key={bk.id} className="hover:bg-surface-600/20">
                <td className="px-4 py-2 font-mono text-xs text-text-200">{bk.filename}</td>
                <td className="px-4 py-2 text-text-400">{bk.format}</td>
                <td className="px-4 py-2 text-text-400">{formatBytes(bk.sizeBytes)}</td>
                <td className="px-4 py-2 text-text-400">{formatDate(bk.createdAt)}</td>
                <td className="px-4 py-2">
                  <div className="flex gap-2">
                    <button onClick={() => setRestoreTarget(bk)} className="btn-secondary btn-sm">{tr("Restore")}</button>
                    <button onClick={() => setDeleteTarget(bk)} className="btn-danger btn-sm">{tr("Delete")}</button>
                  </div>
                </td>
              </tr>
            ))}
            {backups.length === 0 && (
              <tr><td colSpan={5} className="px-4 py-6 text-center text-text-500">{tr("No backups")}</td></tr>
            )}
          </tbody>
        </DataTable>
      </div>

      <Modal open={backupOpen} onClose={() => setBackupOpen(false)} title={tr("Create Backup")}
        footer={
          <>
            <button onClick={() => setBackupOpen(false)} className="btn-secondary">{tr("Cancel")}</button>
            <button onClick={() => createBackup.mutate()} disabled={createBackup.isPending || !pool} className="btn-primary">
              {createBackup.isPending ? tr("Backing up...") : tr("Backup")}
            </button>
          </>
        }
      >
        <div className="space-y-3">
          <div>
            <label className="label">{tr("Storage Pool")}</label>
            <Select value={pool} onChange={(e) => setPool(e.target.value)} className="select">
              <option value="">{tr("Select pool...")}</option>
              {pools.map((p) => <option key={p.name} value={p.name}>{p.name}</option>)}
            </Select>
          </div>
          <div>
            <label className="label">Format</label>
            <Select value={format} onChange={(e) => setFormat(e.target.value as "tar.gz" | "qcow2")} className="select">
              <option value="qcow2">{tr("qcow2 (native image)")}</option>
              <option value="tar.gz">{tr(".tar.zst (portable archive)")}</option>
            </Select>
          </div>
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              className="w-4 h-4 rounded border-surface-500 bg-surface-700 accent-accent-blue"
              checked={compress}
              onChange={(e) => setCompress(e.target.checked)}
              disabled={format === "tar.gz"}
            />
            <span className="text-sm text-text-300">
              {tr("Compress qcow2 backup (zstd)")}
            </span>
          </label>
          {format === "tar.gz" && (
            <div>
              <label className="label">{tr("Compression level (zstd)")}</label>
              <Select className="select" value={compressionLevel} onChange={(e) => setCompressionLevel(parseInt(e.target.value, 10))}>
                <option value={3}>{tr("3 — Fast (recommended)")}</option>
                <option value={9}>{tr("9 — Compact (2-4× slower)")}</option>
                <option value={19}>{tr("19 — Maximum (slowest)")}</option>
              </Select>
            </div>
          )}
          <p className="text-xs text-text-500">
            {tr("The")} <span className="font-mono">.tar.zst</span> {tr("archive (zstd) compresses the disks + the XML definition. The")} <span className="font-mono">qcow2</span> {tr("format compresses internally (zstd) at the cost of a longer backup.")}
          </p>
        </div>
      </Modal>

      <Modal
        open={!!restoreTarget}
        onClose={() => setRestoreTarget(null)}
        title={tr("Restore VM Backup")}
        footer={
          <>
            <button onClick={() => setRestoreTarget(null)} className="btn-secondary">{tr("Cancel")}</button>
            <button onClick={() => restoreTarget && restoreBackup.mutate(restoreTarget.id)} disabled={restoreBackup.isPending || !restoreName} className="btn-primary">
              {restoreBackup.isPending ? tr("Starting...") : tr("Restore")}
            </button>
          </>
        }
      >
        <div className="space-y-3">
          <div className="text-xs text-text-500 font-mono">{restoreTarget?.filename}</div>
          {!restoreForcesModify && (
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setRestoreMode("asIs")}
                className={`flex-1 rounded-md border px-3 py-2 text-sm transition-colors ${
                  restoreEffectiveMode === "asIs"
                    ? "border-accent-blue bg-accent-blue/10 text-text-100"
                    : "border-surface-600 text-text-400 hover:text-text-200"
                }`}
              >
                {tr("Restore as is")}
              </button>
              <button
                type="button"
                onClick={() => setRestoreMode("modify")}
                className={`flex-1 rounded-md border px-3 py-2 text-sm transition-colors ${
                  restoreEffectiveMode === "modify"
                    ? "border-accent-blue bg-accent-blue/10 text-text-100"
                    : "border-surface-600 text-text-400 hover:text-text-200"
                }`}
              >
                {tr("Change (name + CPU/RAM)")}
              </button>
            </div>
          )}
          <div>
            <label className="label">{tr("New VM Name")}</label>
            <input value={restoreName} onChange={(e) => setRestoreName(e.target.value)} className="input" />
          </div>
          <div>
            <label className="label">{tr("Storage Pool")}</label>
            <Select value={restorePool} onChange={(e) => setRestorePool(e.target.value)} className="select">
              <option value="">{tr("Select pool...")}</option>
              {pools.map((p) => <option key={p.name} value={p.name}>{p.name}</option>)}
            </Select>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="label">{tr("Bridge")}</label>
              <input value={restoreBridge} onChange={(e) => setRestoreBridge(e.target.value)} className="input" />
            </div>
            <div>
              <label className="label">{tr("MAC (optional)")}</label>
              <input value={restoreMac} onChange={(e) => setRestoreMac(e.target.value)} className="input" placeholder="aa:bb:cc:dd:ee:ff" />
            </div>
          </div>
          {restoreEffectiveMode === "modify" && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="label">vCPUs</label>
                <input type="number" min={1} value={restoreVcpus} onChange={(e) => setRestoreVcpus(parseInt(e.target.value, 10) || 2)} className="input" />
              </div>
              <div>
                <label className="label">{tr("Memory (MiB)")}</label>
                <input type="number" min={512} step={256} value={restoreMemoryMb} onChange={(e) => setRestoreMemoryMb(parseInt(e.target.value, 10) || 2048)} className="input" />
              </div>
            </div>
          )}
        </div>
      </Modal>

      <ConfirmModal
        open={!!deleteTarget}
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => deleteTarget && deleteBackup.mutate(deleteTarget.id)}
        loading={deleteBackup.isPending}
        errorMessage={deleteBackup.isError ? (deleteBackup.error as Error).message : undefined}
        dangerous
        title={tr("Delete Backup")}
        message={deleteTarget ? tr("Delete backup {{name}}?", { name: deleteTarget.filename }) : ""}
        confirmLabel={tr("Delete")}
      />
    </div>
  );
}
