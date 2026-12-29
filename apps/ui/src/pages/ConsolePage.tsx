import React, { Suspense, lazy, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Camera, Maximize, Play, Power, RotateCw, Settings, Square, Zap } from "lucide-react";
import { apiGet } from "../api/client";
import { StatusBadge } from "../components/ui/Badge";
import { LoadingSpinner } from "../components/ui/LoadingSpinner";
import { ConfirmModal } from "../components/ui/Modal";
import { Select } from "../components/ui/Select";
import { AdaptResolutionButton, useAdaptResolution } from "../components/AdaptResolution";
import { SnapshotModal } from "../components/SnapshotModal";
import { useAuth, type ResourceType } from "../utils/useAuth";
import { useInventory } from "../utils/useInventory";
import { machineApiPath, usePowerAction, type PowerVerb } from "../utils/machineActions";
import { formatBytes } from "../utils/formatBytes";
import { resourceLabel } from "../utils/resourceLabel";

// Each console engine weighs hundreds of kB: load the one that is used.
const Terminal = lazy(() => import("../components/Terminal").then((m) => ({ default: m.Terminal })));
const NoVncConsole = lazy(() => import("../components/NoVncConsole").then((m) => ({ default: m.NoVncConsole })));
const SpiceConsole = lazy(() => import("../components/SpiceConsole").then((m) => ({ default: m.SpiceConsole })));

interface Machine { type: ResourceType; key: string; label: string; state: string; ip?: string; node?: string }

const PAGE: Record<ResourceType, string> = { vm: "/vms", lxc: "/lxc", docker: "/docker" };

/** Live CPU and memory, whatever the machine kind calls them. */
function useLiveUsage(machine: Machine | null) {
  const { data: s } = useQuery<Record<string, number>>({
    queryKey: ["console", "stats", machine?.type, machine?.key],
    queryFn: () => apiGet(`${machineApiPath(machine!.type, machine!.key)}/stats`),
    enabled: machine?.state === "running",
    refetchInterval: 5_000,
  });
  if (!s || !machine || machine.state !== "running") return null;
  const [used, total] = machine.type === "vm"
    ? [(s.memoryUsedKiB ?? 0) * 1024, (s.balloonCurrentKiB ?? 0) * 1024]
    : [s.memUsedBytes ?? 0, (machine.type === "lxc" ? s.memTotalBytes : s.memLimitBytes) ?? 0];
  return { cpu: s.cpuPercent ?? 0, used, total, rx: s.netRxBytes ?? 0, tx: s.netTxBytes ?? 0 };
}

export default function ConsolePage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { getResourcePermissions } = useAuth();
  const inventory = useInventory();
  const power = usePowerAction();
  const [mode, setMode] = useState<"vnc" | "spice">("vnc");
  const [snapshotOpen, setSnapshotOpen] = useState(false);
  const [confirm, setConfirm] = useState<PowerVerb | null>(null);
  const consoleRef = useRef<HTMLDivElement>(null);
  const selected = searchParams.get("m") ?? "";

  const machines = useMemo<Machine[]>(() => [
    ...inventory.vms.map((vm): Machine => ({ type: "vm", key: vm.name, label: resourceLabel(vm), state: vm.state, node: (vm as { nodeName?: string }).nodeName })),
    ...inventory.lxc.map((ct): Machine => ({ type: "lxc", key: ct.name, label: resourceLabel(ct), state: ct.state, ip: ct.ipAddress, node: ct.nodeName })),
    ...inventory.docker.map((ct): Machine => ({ type: "docker", key: ct.id, label: resourceLabel(ct, ct.id.slice(0, 12)), state: ct.state, node: ct.nodeName })),
  ], [inventory]);
  const current = machines.find((machine) => `${machine.type}:${machine.key}` === selected) ?? null;
  const usage = useLiveUsage(current);
  const [adapt, toggleAdapt] = useAdaptResolution(current?.type === "vm" ? current.key : "");
  const open = (value: string) => {
    const at = value.indexOf(":");
    navigate(`/console?m=${value.slice(0, at)}:${encodeURIComponent(value.slice(at + 1))}`);
  };

  const picker = (
    <Select value={current ? selected : ""} onChange={(event) => open(event.target.value)} aria-label={t("console.pick")} className="select !w-full sm:!w-64">
      <option value="" disabled>{t("console.pick")}</option>
      {(["vm", "lxc", "docker"] as const).map((type) => {
        const rows = machines.filter((machine) => machine.type === type);
        return rows.length > 0 && (
          <optgroup key={type} label={t(type === "vm" ? "nav.vms" : `nav.${type}`)}>
            {rows.map((machine) => <option key={machine.key} value={`${type}:${machine.key}`}>{machine.label}</option>)}
          </optgroup>
        );
      })}
    </Select>
  );

  if (!current) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-4 p-6 text-center">
        <p className="text-sm text-text-400">{t("console.selectHintSidebar")}</p>
        {picker}
      </div>
    );
  }

  const perms = getResourcePermissions(current.type, current.key);
  const running = current.state === "running";
  const locked = !perms.canPower || power.isPending;
  const act = (verb: PowerVerb) => power.mutate({ type: current.type, key: current.key, verb });
  const base = machineApiPath(current.type, current.key);
  const consoleKey = `${current.type}:${current.key}:${current.state}`;

  return (
    <div className="flex h-full flex-col">
      <div className="space-y-2 border-b border-surface-600 bg-surface-700 p-2 sm:px-3">
        <div className="flex flex-wrap items-center gap-2">
          {picker}
          <StatusBadge state={current.state} />
          <div className="ml-auto flex items-center">
            <ActionButton title={t("action.start")} disabled={locked || running} onClick={() => act("start")} tone="text-green-400"><Play className="h-4 w-4" /></ActionButton>
            <ActionButton title={t("action.stop")} disabled={locked || !running} onClick={() => act("stop")} tone="text-red-400"><Square className="h-4 w-4" /></ActionButton>
            <ActionButton title={t("action.restart")} disabled={locked || !running} onClick={() => act("restart")} tone="text-amber-400"><RotateCw className="h-4 w-4" /></ActionButton>
            {current.type === "vm" && (
              <>
                <ActionButton title={t("action.reset")} disabled={locked || !running} onClick={() => setConfirm("reset")} tone="text-orange-400"><Zap className="h-4 w-4" /></ActionButton>
                <ActionButton title={t("action.forceStop")} disabled={locked || !running} onClick={() => setConfirm("forceStop")} tone="text-red-500"><Power className="h-4 w-4" /></ActionButton>
              </>
            )}
            {current.type !== "docker" && <ActionButton title={t("action.snapshot")} disabled={!perms.canSnapshot} onClick={() => setSnapshotOpen(true)}><Camera className="h-4 w-4" /></ActionButton>}
            <Link to={`${PAGE[current.type]}/${encodeURIComponent(current.key)}`} className="icon-btn" title={t("console.configuration")} aria-label={t("console.configuration")}><Settings className="h-4 w-4" /></Link>
            <ActionButton title={t("console.fullscreen")} onClick={() => { void consoleRef.current?.requestFullscreen?.().catch(() => undefined); }}><Maximize className="h-4 w-4" /></ActionButton>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-text-400">
          {current.type === "vm" && (
            <div className="segmented">
              <button type="button" aria-pressed={mode === "vnc"} className={mode === "vnc" ? "segmented-on" : ""} onClick={() => setMode("vnc")}>{t("console.graphical")}</button>
              <button type="button" aria-pressed={mode === "spice"} className={mode === "spice" ? "segmented-on" : ""} onClick={() => setMode("spice")}>SPICE</button>
            </div>
          )}
          {current.type === "vm" && <AdaptResolutionButton on={adapt} onToggle={toggleAdapt} />}
          <div id="console-page-spice-toolbar" className="flex items-center gap-2 empty:hidden" />
          <span>{[current.type.toUpperCase(), current.node, current.ip].filter(Boolean).join(" · ")}</span>
          {usage && (
            <span className="flex flex-wrap gap-x-4 tabular-nums">
              <span>CPU <span className="text-text-200">{usage.cpu.toFixed(1)}%</span></span>
              <span>RAM <span className="text-text-200">{formatBytes(usage.used)} / {formatBytes(usage.total)}</span></span>
              <span className="hidden md:inline">↓ {formatBytes(usage.rx)} · ↑ {formatBytes(usage.tx)}</span>
            </span>
          )}
        </div>
        {power.error && <div className="rounded border border-red-800 bg-red-900/30 px-3 py-2 text-sm text-red-300">{(power.error as Error).message}</div>}
      </div>

      {/* Keyed by state: starting or stopping the machine reopens the console. */}
      <div ref={consoleRef} className="min-h-0 flex-1 overflow-hidden bg-black">
        {!perms.canConsole ? (
          <Notice>{t("console.noConsolePerm")}</Notice>
        ) : !running ? (
          <Notice>{t("console.notRunning")}</Notice>
        ) : (
          <Suspense fallback={<LoadingSpinner />}>
            {current.type !== "vm" ? <Terminal key={consoleKey} ticketPath={`${base}/console-ticket`} className="h-full" />
              : mode === "spice" ? <SpiceConsole key={`spice:${consoleKey}`} ticketPath={`${base}/spice-ticket`} className="h-full" bare toolbarId="console-page-spice-toolbar" adapt={adapt} />
                : <NoVncConsole key={`vnc:${consoleKey}`} ticketPath={`${base}/vnc-ticket`} className="h-full" bare adapt={adapt} />}
          </Suspense>
        )}
      </div>

      {snapshotOpen && current.type !== "docker" && <SnapshotModal open onClose={() => setSnapshotOpen(false)} type={current.type} name={current.key} />}
      <ConfirmModal
        open={confirm !== null}
        onClose={() => setConfirm(null)}
        onConfirm={() => { if (confirm) act(confirm); setConfirm(null); }}
        title={`${t(confirm === "reset" ? "action.reset" : "action.forceStop")} — ${current.label}`}
        message={t("msg.hardPowerWarning")}
        confirmLabel={t(confirm === "reset" ? "action.reset" : "action.forceStop")}
        dangerous
      />
    </div>
  );
}

function Notice({ children }: { children: React.ReactNode }) {
  return <div className="flex h-full items-center justify-center px-6 text-center text-sm text-[#96a3b3]">{children}</div>;
}

function ActionButton({ children, title, onClick, disabled, tone = "" }: { children: React.ReactNode; title: string; onClick: () => void; disabled?: boolean; tone?: string }) {
  return (
    <button type="button" title={title} aria-label={title} onClick={onClick} disabled={disabled} className={`icon-btn disabled:cursor-not-allowed disabled:opacity-30 ${tone}`}>
      {children}
    </button>
  );
}
