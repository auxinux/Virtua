import React from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { ArrowDown, ArrowUp, ChevronRight } from "lucide-react";
import type { ResourceCounts, SystemInfo } from "@auxinux/shared";
import { apiGet } from "../api/client";
import { MachinePowerButtons } from "../components/machines/MachineControls";
import { VirtuaOsRebootBanner, useVirtuaOsStatus } from "../components/settings/VirtuaOsSettingsCard";
import { LoadingSpinner } from "../components/ui/LoadingSpinner";
import { Sparkline, type SparklineSeries } from "../components/ui/Sparkline";
import { UsageMeter } from "../components/ui/UsageMeter";
import { formatBytes, formatUptime } from "../utils/formatBytes";
import { machineStateKind, stateDotClass, stateLabelKey } from "../utils/machineState";
import { resourceLabel } from "../utils/resourceLabel";
import { useAuth, type ResourceType } from "../utils/useAuth";
import { useGuestUsage } from "../utils/useGuestUsage";
import { useHostStats } from "../utils/useHostStats";
import { useInventory } from "../utils/useInventory";
import { useSimpleMode } from "../utils/useSimpleMode";

const BLUE = "#228be6";
const ORANGE = "#e8590c";
const LIST_LIMIT = 8;
const PAGE: Record<ResourceType, string> = { vm: "/vms", lxc: "/lxc", docker: "/docker" };

const percentText = (value: number) => `${Math.round(value)}%`;
const rateText = (value: number) => `${formatBytes(value)}/s`;
const levelText = (value: number) => (value >= 90 ? "text-red-400" : value >= 75 ? "text-amber-400" : "text-text-100");

function StatTile({ label, value, tone = "text-text-100", detail, series, times, max, format }: {
  label: string;
  value: React.ReactNode;
  tone?: string;
  detail: React.ReactNode;
  series: SparklineSeries[];
  times: number[];
  max?: number;
  format: (value: number) => string;
}) {
  return (
    <section className="card flex min-w-0 flex-col gap-2 p-3 sm:p-4">
      <h2 className="text-xs font-medium text-text-400">{label}</h2>
      <div className={`text-xl font-semibold leading-tight sm:text-2xl ${tone}`}>{value}</div>
      <div className="min-h-[2rem] text-xs text-text-400 [overflow-wrap:anywhere]">{detail}</div>
      <Sparkline series={series} times={times} max={max} format={format} className="mt-auto h-10 sm:h-12" />
    </section>
  );
}

function HostTiles() {
  const { t } = useTranslation();
  const { data: stats, isLoading, error } = useHostStats();
  if (isLoading) return <LoadingSpinner />;
  if (!stats) return error ? <div role="alert" className="card p-4 text-sm text-red-400">{(error as Error).message}</div> : null;

  const { history } = stats;
  const times = history.map((sample) => sample.at);
  const line = (key: "cpu" | "mem" | "disk" | "rx" | "tx", label: string, color = BLUE) => ({ label, color, values: history.map((sample) => sample[key]) });
  // Above 1 per core, work is waiting for the processor.
  const loadTone = stats.loadavg[0] >= stats.cpuCount ? "text-amber-400" : "";

  return (
    <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
      <StatTile
        label={t("res.cpu")} value={percentText(stats.cpuUsage)} tone={levelText(stats.cpuUsage)}
        detail={<>{t("dashboard.cores", { count: stats.cpuCount })} · <span className={loadTone} title={t("res.loadAverage")}>{t("topbar.load")} {stats.loadavg.map((v) => v.toFixed(2)).join(" / ")}</span></>}
        series={[line("cpu", t("res.cpu"))]} times={times} max={100} format={percentText}
      />
      <StatTile
        label={t("res.memory")} value={percentText(stats.memPercent)} tone={levelText(stats.memPercent)}
        detail={t("dashboard.usedOf", { used: formatBytes(stats.mem.used), total: formatBytes(stats.mem.total) })}
        series={[line("mem", t("res.memory"))]} times={times} max={100} format={percentText}
      />
      <StatTile
        label={t("res.rootDisk")} value={percentText(stats.diskPercent)} tone={levelText(stats.diskPercent)}
        detail={t("dashboard.usedOf", { used: formatBytes(stats.disk.used), total: formatBytes(stats.disk.total) })}
        series={[line("disk", t("res.disk"))]} times={times} max={100} format={percentText}
      />
      <StatTile
        label={t("res.network")}
        value={(
          <span className="flex flex-col text-base leading-snug sm:flex-row sm:flex-wrap sm:gap-x-4 sm:text-lg sm:leading-8">
            <span className="flex items-center gap-1" title={t("common.netRx")}><ArrowDown className="h-4 w-4" color={BLUE} />{rateText(stats.network.rxRate)}</span>
            <span className="flex items-center gap-1" title={t("common.netTx")}><ArrowUp className="h-4 w-4" color={ORANGE} />{rateText(stats.network.txRate)}</span>
          </span>
        )}
        detail={t("dashboard.sinceBoot", { rx: formatBytes(stats.network.rxBytes), tx: formatBytes(stats.network.txBytes) })}
        series={[line("rx", t("common.netRx")), line("tx", t("common.netTx"), ORANGE)]} times={times} format={rateText}
      />
    </div>
  );
}

interface GuestRow { key: string; label: string; state: string }

function GuestPanel({ type, title, rows, usage }: { type: ResourceType; title: string; rows: GuestRow[]; usage: ReturnType<typeof useGuestUsage> }) {
  const { t } = useTranslation();
  const { getResourcePermissions } = useAuth();
  const isUp = (row: GuestRow) => machineStateKind(row.state) !== "down";
  // Running machines first: they are the ones being watched.
  const sorted = [...rows].sort((a, b) => Number(isUp(b)) - Number(isUp(a)) || a.label.localeCompare(b.label, undefined, { numeric: true }));

  return (
    <section className="card flex flex-col">
      <header className="flex items-center justify-between gap-3 border-b border-surface-500 px-4 py-2.5 flex-wrap sm:flex-nowrap">
        <h2 className="text-sm font-semibold text-text-100">{title}</h2>
        <span className="text-xs text-text-400">{t("nav.runningCount", { running: rows.filter(isUp).length, total: rows.length })}</span>
      </header>
      {rows.length === 0 && <p className="px-4 py-8 text-center text-sm text-text-500">{t("nav.noMachines")}</p>}
      <ul className="divide-y divide-surface-600">
        {sorted.slice(0, LIST_LIMIT).map((row) => {
          const load = usage.find(type, row.key);
          return (
            <li key={row.key} className="flex items-center gap-2 py-1.5 pl-4 pr-1.5 hover:bg-surface-600/40">
              <span className={`h-2 w-2 shrink-0 rounded-full ${stateDotClass(row.state)}`} title={t(stateLabelKey(row.state))} />
              <Link to={`${PAGE[type]}/${encodeURIComponent(row.key)}`} className="min-w-0 flex-1 truncate py-1.5 text-sm font-medium text-text-100 hover:underline">{row.label}</Link>
              {machineStateKind(row.state) === "up"
                ? (
                  <div className="w-28 shrink-0 space-y-0.5 sm:w-36">
                    <UsageMeter percent={load?.cpu} label={t("res.cpu")} />
                    <UsageMeter percent={load?.mem} label={t("res.ram")} />
                  </div>
                )
                : <span className="shrink-0 text-xs text-text-500">{t(stateLabelKey(row.state))}</span>}
              <div className="flex shrink-0">
                {getResourcePermissions(type, row.key).canPower && <MachinePowerButtons type={type} machineKey={row.key} state={row.state} name={row.label} />}
              </div>
            </li>
          );
        })}
      </ul>
      {rows.length > LIST_LIMIT && (
        <Link to={PAGE[type]} className="mt-auto flex items-center justify-center gap-1 border-t border-surface-600 py-2.5 text-xs text-accent-blue-light hover:underline">
          {t("dashboard.seeAll", { count: rows.length })}<ChevronRight className="h-3.5 w-3.5" />
        </Link>
      )}
    </section>
  );
}

function HostLine({ info }: { info: SystemInfo }) {
  const { t } = useTranslation();
  return (
    <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-text-400">
      <span>{info.os}</span>
      <span>
        {t("dashboard.kernel")} <span className="font-mono [overflow-wrap:anywhere]">{info.kernel}</span>
        {/* DEV/PROD only means something on an AuxiNux kernel. */}
        {/auxinux/i.test(info.kernel) && (
          <span className={`ml-1.5 rounded px-1 text-2xs font-semibold ${info.kernel.includes("-dev-") ? "bg-amber-900/40 text-amber-300" : "bg-emerald-900/30 text-emerald-300"}`}>
            {info.kernel.includes("-dev-") ? "DEV" : "PROD"}
          </span>
        )}
      </span>
      <span>{t("dashboard.uptime")} {formatUptime(info.uptime)}</span>
    </p>
  );
}

function SimpleCounts() {
  const { t } = useTranslation();
  const { data: counts } = useQuery<ResourceCounts>({
    queryKey: ["system", "counts"],
    queryFn: () => apiGet<ResourceCounts>("/api/system/counts"),
    refetchInterval: 15_000,
  });
  if (!counts) return null;
  const tiles: Array<[string, React.ReactNode, string, string]> = [
    [t("nav.vms"), counts.vms.total, t("dashboard.runningCount", { count: counts.vms.running }), "/vms"],
    [t("nav.lxc"), counts.lxc.total, t("dashboard.runningCount", { count: counts.lxc.running }), "/lxc"],
    [t("nav.docker"), counts.docker.total, t("dashboard.runningCount", { count: counts.docker.running }), "/docker"],
    [t("nav.storage"), counts.storageTotalGb ? percentText((counts.storageUsedGb / counts.storageTotalGb) * 100) : "—", t("dashboard.storageUsed", { used: counts.storageUsedGb, total: counts.storageTotalGb }), "/storage"],
  ];
  return (
    <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
      {tiles.map(([label, value, detail, to]) => (
        <Link key={to} to={to} className="card p-4 transition-colors hover:border-surface-400">
          <div className="text-xs font-medium text-text-400">{label}</div>
          <div className="mt-1 text-2xl font-semibold text-text-100">{value}</div>
          <div className="mt-1 text-xs text-text-400">{detail}</div>
        </Link>
      ))}
    </div>
  );
}

/** Host load, then every machine with its own load and power buttons. The
 *  simple mode swaps the host graphs for plain counts. */
export default function Dashboard() {
  const { t } = useTranslation();
  const { isSimpleMode } = useSimpleMode();
  const { isAdmin, capabilities } = useAuth();
  const { data: virtuaOs } = useVirtuaOsStatus(isAdmin);
  const { vms, lxc, docker } = useInventory();
  const usage = useGuestUsage();
  const { data: info } = useQuery<SystemInfo>({
    queryKey: ["system", "info"],
    queryFn: () => apiGet<SystemInfo>("/api/system/info"),
    staleTime: 60_000,
  });
  const sections = capabilities?.sections;

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-xl font-bold text-text-100 [overflow-wrap:anywhere]">{info?.hostname ?? t("nav.dashboard")}</h1>
        {info && !isSimpleMode && <HostLine info={info} />}
      </div>
      <VirtuaOsRebootBanner status={virtuaOs} />
      {isSimpleMode ? <SimpleCounts /> : <HostTiles />}
      <div className="grid grid-cols-1 items-start gap-3 lg:grid-cols-2 2xl:grid-cols-3">
        {sections?.vms && <GuestPanel type="vm" title={t("nav.vms")} usage={usage} rows={vms.map((vm) => ({ key: vm.name, label: resourceLabel(vm), state: vm.state }))} />}
        {sections?.lxc && <GuestPanel type="lxc" title={t("nav.lxc")} usage={usage} rows={lxc.map((ct) => ({ key: ct.name, label: resourceLabel(ct), state: ct.state }))} />}
        {sections?.docker && <GuestPanel type="docker" title={t("nav.docker")} usage={usage} rows={docker.map((ct) => ({ key: ct.id, label: resourceLabel(ct, ct.id.slice(0, 12)), state: ct.state }))} />}
      </div>
    </div>
  );
}
