import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ClipboardList, Gauge, LogOut, Menu, Moon, Plus, Search, Settings, Sun } from "lucide-react";
import logo from "@/assets/logo-AuxiNux.png";
import { NodeDot } from "@/components/ui/guest";
import { Bar, MeterBlock } from "@/components/ui/Meter";
import { MenuItem, Popover } from "@/components/ui/Popover";
import { useCreate } from "@/hooks/useCreate";
import { datacenterTotals, nodeLoad, useStorageOverview, useSummary } from "@/hooks/useDatacenter";
import { useVdmAuth } from "@/hooks/useVdmAuth";
import { formatBytes, percentOf } from "@/lib/format";
import { changeLang, lang, tr } from "@/lib/i18n";
import { applyTheme, getStoredTheme, onThemeChange } from "@/lib/theme";
import { CREATIONS } from "./navigation";

/** Load of the whole datacenter at a glance; node by node on click. */
function DatacenterStatus() {
  const { data: summary } = useSummary();
  const { data: storage } = useStorageOverview();
  if (!summary?.nodes?.length) return null;
  const totals = datacenterTotals(summary, storage);
  const memory = percentOf(totals.memory.usedBytes, totals.memory.totalBytes);
  const space = percentOf(totals.storage.usedBytes, totals.storage.totalBytes);
  const online = summary.nodes.filter((item) => item.node.status === "online").length;
  const meters: Array<[string, number | null]> = [[tr("CPU"), totals.cpu], [tr("RAM"), memory], [tr("Storage"), space]];

  return (
    <Popover
      label={tr("Datacenter status")}
      width={320}
      triggerClassName="hidden h-9 items-center gap-4 rounded px-2.5 text-xs hover:bg-surface-600 sm:flex"
      trigger={(
        <>
          <span className="hidden items-center gap-4 xl:flex">
            {meters.map(([label, value]) => (
              <span key={label} className="flex items-center gap-1.5">
                <span className="text-text-400">{label}</span>
                <Bar percent={value} label={label} className="w-10" />
                <span className="w-8 text-right tabular-nums text-text-200">{value === null ? "—" : `${Math.round(value)}%`}</span>
              </span>
            ))}
          </span>
          <Gauge className="h-5 w-5 text-text-300 xl:hidden" />
        </>
      )}
    >
      {(close) => (
        <div className="space-y-4 p-4">
          <div>
            <div className="font-semibold text-text-100">{tr("Datacenter")}</div>
            <div className="text-xs text-text-400">{tr("Nodes online: {{online}} of {{total}}", { online, total: summary.nodes.length })}</div>
          </div>
          <MeterBlock label={tr("CPU")} percent={totals.cpu} detail={tr("{{count}} cores", { count: totals.cores })} />
          <MeterBlock label={tr("Memory")} percent={memory} detail={`${formatBytes(totals.memory.usedBytes)} / ${formatBytes(totals.memory.totalBytes)}`} />
          <MeterBlock label={tr("Storage")} percent={space} detail={`${formatBytes(totals.storage.usedBytes)} / ${formatBytes(totals.storage.totalBytes)}`} />
          <div className="border-t border-surface-500 pt-3">
            {summary.nodes.map((item) => {
              const load = nodeLoad(item);
              return (
                <Link key={item.node.name} to={`/nodes/${encodeURIComponent(item.node.name)}`} onClick={close} className="nav-row !px-1 text-xs">
                  <NodeDot status={item.node.status} />
                  <span className="min-w-0 flex-1 truncate">{item.node.displayName}</span>
                  {item.stale
                    ? <span className="text-text-500">{tr("no answer")}</span>
                    : <span className="tabular-nums text-text-400">{tr("CPU")} {Math.round(load.cpu ?? 0)}% · {tr("RAM")} {Math.round(load.memory ?? 0)}%</span>}
                </Link>
              );
            })}
          </div>
        </div>
      )}
    </Popover>
  );
}

function UserMenu() {
  const { user, logout } = useVdmAuth();
  const [theme, setTheme] = useState(getStoredTheme);
  useEffect(() => onThemeChange(setTheme), []);
  const name = user?.displayName || user?.username || "?";
  return (
    <Popover
      label={tr("Account menu")}
      width={280}
      triggerClassName="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-accent-blue/30 bg-accent-blue/25 text-xs font-bold text-accent-blue-light hover:bg-accent-blue/40"
      trigger={name[0].toUpperCase()}
    >
      {(close) => (
        <div className="p-2">
          <div className="px-2.5 pb-2 pt-1">
            <div className="truncate font-semibold text-text-100">{name}</div>
            <div className="text-xs text-text-400">{user?.role === "admin" ? tr("Administrator") : tr("Read-only account")}</div>
          </div>
          <MenuItem icon={<Settings className="h-4 w-4" />} to="/settings" onClick={close}>{tr("Settings")}</MenuItem>
          <div className="my-2 space-y-3 border-y border-surface-500 px-2.5 py-3">
            <div>
              <div className="vdm-label">{tr("Theme")}</div>
              <div className="segmented">
                <button type="button" aria-pressed={theme === "dark"} className={theme === "dark" ? "segmented-on" : ""} onClick={() => applyTheme("dark")}><Moon className="h-3.5 w-3.5" />{tr("Dark")}</button>
                <button type="button" aria-pressed={theme === "light"} className={theme === "light" ? "segmented-on" : ""} onClick={() => applyTheme("light")}><Sun className="h-3.5 w-3.5" />{tr("Light")}</button>
              </div>
            </div>
            <div>
              <div className="vdm-label">{tr("Language")}</div>
              <div className="segmented">
                <button type="button" aria-pressed={lang === "fr"} className={lang === "fr" ? "segmented-on" : ""} onClick={() => changeLang("fr")}>Français</button>
                <button type="button" aria-pressed={lang === "en"} className={lang === "en" ? "segmented-on" : ""} onClick={() => changeLang("en")}>English</button>
              </div>
            </div>
          </div>
          <MenuItem danger icon={<LogOut className="h-4 w-4" />} onClick={() => { close(); logout().catch(() => { /* shown by the error notice */ }); }}>{tr("Sign out")}</MenuItem>
        </div>
      )}
    </Popover>
  );
}

const isMac = /Mac|iPhone|iPad/.test(navigator.platform);

export function TopBar({ onOpenNav, onOpenSearch, onOpenTasks, activeTasks }: {
  onOpenNav: () => void;
  onOpenSearch: () => void;
  onOpenTasks: () => void;
  activeTasks: number;
}) {
  const { isAdmin } = useVdmAuth();
  const create = useCreate();
  return (
    <header className="flex h-14 shrink-0 items-center gap-2 border-b border-surface-600 bg-surface-900 px-2 sm:px-3">
      <button type="button" onClick={onOpenNav} className="icon-btn lg:hidden" aria-label={tr("Open navigation")}><Menu className="h-5 w-5" /></button>
      <Link to="/dashboard" className="flex shrink-0 items-center gap-2.5 px-1 lg:w-[14.25rem]" aria-label="AuxiNux Virtua VDM">
        <img src={logo} alt="" className="h-10 w-auto object-contain" />
        <span className="hidden leading-tight sm:block">
          <span className="block text-sm font-semibold text-text-200">Virtua VDM</span>
          <span className="hidden text-2xs text-text-500 lg:block">Datacenter Manager</span>
        </span>
      </Link>
      <button type="button" onClick={onOpenSearch} className="flex h-9 min-w-0 flex-1 items-center gap-2 rounded border border-surface-500 bg-surface-950/50 px-3 text-left text-sm text-text-500 hover:border-surface-400 hover:text-text-300 sm:max-w-md">
        <Search className="h-4 w-4 shrink-0" />
        <span className="min-w-0 flex-1 truncate">{tr("Search a machine, a node, a page…")}</span>
        <kbd className="hidden rounded border border-surface-500 px-1.5 text-2xs text-text-500 md:inline">{isMac ? "⌘K" : "Ctrl K"}</kbd>
      </button>
      <div className="ml-auto flex shrink-0 items-center gap-1 sm:gap-2">
        <DatacenterStatus />
        <button type="button" onClick={onOpenTasks} className="icon-btn relative hidden sm:inline-flex" title={tr("Tasks")} aria-label={activeTasks ? `${tr("Tasks")} (${activeTasks})` : tr("Tasks")}>
          <ClipboardList className="h-5 w-5" />
          {activeTasks > 0 && <span className="absolute -right-0.5 -top-0.5 flex h-4 min-w-[1rem] items-center justify-center rounded-full bg-accent-blue px-1 text-[10px] font-bold text-white">{activeTasks}</span>}
        </button>
        {isAdmin && (
          <Popover label={tr("New")} width={230} triggerClassName="vdm-btn-primary hidden h-9 sm:inline-flex" trigger={<><Plus className="h-4 w-4" /><span className="hidden md:inline">{tr("New")}</span></>}>
            {(close) => <div className="p-2">{CREATIONS.map((entry) => <MenuItem key={entry.kind} icon={entry.icon} onClick={() => { close(); create(entry.kind); }}>{entry.label}</MenuItem>)}</div>}
          </Popover>
        )}
        <UserMenu />
      </div>
    </header>
  );
}
