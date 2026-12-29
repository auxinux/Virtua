import React, { useEffect, useMemo, useState } from "react";
import { Link, NavLink, useLocation, useNavigate } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { ChevronRight, HardDrive, PanelLeftClose, PanelLeftOpen, Search, X } from "lucide-react";
import type { StoragePool } from "@auxinux/shared";
import { apiGet } from "../../api/client";
import { useAuth } from "../../utils/useAuth";
import { useInventory } from "../../utils/useInventory";
import { useSimpleMode } from "../../utils/useSimpleMode";
import { resourceLabel } from "../../utils/resourceLabel";
import { stateDotClass } from "../../utils/machineState";
import { SidebarConsoleList } from "./SidebarConsoleList";
import { buildNavigation, dockerEntries, type NavEntry } from "./navigation";

const OPEN_PREFIX = "auxinux-sidebar-open:";
const FILTER_THRESHOLD = 6;

/** Open/closed state of a group, remembered across reloads. */
function usePersistedOpen(storageKey: string, defaultOpen: boolean) {
  const [open, setOpen] = useState(() => {
    const stored = localStorage.getItem(OPEN_PREFIX + storageKey);
    return stored === null ? defaultOpen : stored === "1";
  });
  const toggle = () => setOpen((previous) => {
    localStorage.setItem(OPEN_PREFIX + storageKey, previous ? "0" : "1");
    return !previous;
  });
  return [open, toggle] as const;
}

function NavRow({ entry, trailing }: { entry: NavEntry; trailing?: React.ReactNode }) {
  return (
    <NavLink to={entry.to} end={entry.end} className={({ isActive }) => `nav-row ${isActive ? "nav-row-active" : ""}`}>
      <span className="shrink-0 opacity-70">{entry.icon}</span>
      <span className="min-w-0 flex-1 truncate">{entry.label}</span>
      {trailing}
    </NavLink>
  );
}

interface MachineRow { key: string; to: string; label: string; state: string }

/** One machine kind: a link to its page, and its machines folded underneath. */
function MachineKind({ entry, storageKey, rows, filter, extra }: {
  entry: NavEntry;
  storageKey: string;
  rows: MachineRow[];
  filter: string;
  extra?: NavEntry[];
}) {
  const { t } = useTranslation();
  const [open, toggle] = usePersistedOpen(storageKey, true);
  const needle = filter.trim().toLowerCase();
  const matches = needle ? rows.filter((row) => `${row.label} ${row.key}`.toLowerCase().includes(needle)) : rows;
  const running = rows.filter((row) => /running/i.test(row.state)).length;
  if (needle && matches.length === 0) return null;
  const unfolded = open || !!needle;

  return (
    <div>
      <div className="flex items-center">
        <div className="min-w-0 flex-1">
          <NavRow entry={entry} trailing={<span className="text-2xs tabular-nums text-text-500" title={t("nav.runningCount", { running, total: rows.length })}>{running}/{rows.length}</span>} />
        </div>
        <button type="button" onClick={toggle} aria-expanded={unfolded} aria-label={entry.label} className="icon-btn !h-9 !w-7 lg:!h-8">
          <ChevronRight className={`h-3.5 w-3.5 transition-transform ${unfolded ? "rotate-90" : ""}`} />
        </button>
      </div>
      {unfolded && (
        <div className="ml-[1.05rem] border-l border-surface-600 pl-1.5">
          {!needle && extra?.map((item) => <NavRow key={item.to} entry={item} />)}
          {matches.map((row) => (
            <NavLink key={row.key} to={row.to} title={row.label} className={({ isActive }) => `nav-row nav-row-sub ${isActive ? "nav-row-active" : ""}`}>
              <span className={`h-2 w-2 shrink-0 rounded-full ${stateDotClass(row.state)}`} title={row.state} />
              <span className="min-w-0 flex-1 truncate">{row.label}</span>
            </NavLink>
          ))}
          {rows.length === 0 && <p className="px-2 py-1 text-2xs text-text-500">{t("nav.noMachines")}</p>}
        </div>
      )}
    </div>
  );
}

function PoolRows() {
  const { data: pools = [] } = useQuery<StoragePool[]>({
    queryKey: ["storage", "pools", "local"],
    queryFn: () => apiGet<StoragePool[]>("/api/storage/pools"),
    refetchInterval: 60_000,
  });
  return (
    <div className="ml-[1.05rem] border-l border-surface-600 pl-1.5">
      {pools.map((pool) => {
        const used = pool.totalBytes > 0 ? Math.round((pool.usedBytes / pool.totalBytes) * 100) : 0;
        return (
          <NavLink key={pool.name} to={`/storage/pools/${encodeURIComponent(pool.name)}`} className={({ isActive }) => `nav-row nav-row-sub ${isActive ? "nav-row-active" : ""}`}>
            <HardDrive className="h-3.5 w-3.5 shrink-0 opacity-60" />
            <span className="min-w-0 flex-1 truncate">{pool.name}</span>
            <span className={`text-2xs tabular-nums ${used >= 90 ? "text-red-400" : used >= 75 ? "text-yellow-400" : "text-text-500"}`}>{used}%</span>
          </NavLink>
        );
      })}
    </div>
  );
}

export function Sidebar({ mode, collapsed = false, onToggleCollapsed, onClose }: {
  mode: "column" | "drawer";
  collapsed?: boolean;
  onToggleCollapsed?: () => void;
  onClose?: () => void;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const { capabilities, isAdmin } = useAuth();
  const { isSimpleMode } = useSimpleMode();
  const inventory = useInventory();
  const [filter, setFilter] = useState("");
  const sections = capabilities?.sections;
  const groups = useMemo(
    () => buildNavigation(t, sections, { isAdmin, isSimpleMode }),
    [t, sections, isAdmin, isSimpleMode],
  );
  const showConsoles = pathname === "/console";
  const hasMachines = !!(sections?.vms || sections?.lxc || sections?.docker);
  const machineCount = inventory.vms.length + inventory.lxc.length + inventory.docker.length;

  const machines: Record<string, { storageKey: string; rows: MachineRow[]; extra?: NavEntry[] }> = useMemo(() => ({
    "/vms": { storageKey: "vms", rows: inventory.vms.map((vm) => ({ key: vm.name, to: `/vms/${encodeURIComponent(vm.name)}`, label: resourceLabel(vm), state: vm.state })) },
    "/lxc": { storageKey: "lxc", rows: inventory.lxc.map((ct) => ({ key: ct.name, to: `/lxc/${encodeURIComponent(ct.name)}`, label: resourceLabel(ct), state: ct.state })) },
    "/docker": { storageKey: "docker", rows: inventory.docker.map((ct) => ({ key: ct.id, to: `/docker/${ct.id}`, label: resourceLabel(ct, ct.id.slice(0, 12)), state: ct.state })), extra: isSimpleMode ? undefined : dockerEntries(t) },
  }), [inventory, isSimpleMode, t]);

  // Collapsed rail: one icon per page, the machines stay one click away.
  if (mode === "column" && collapsed) {
    return (
      <aside className="flex w-14 shrink-0 flex-col items-center border-r border-surface-500 bg-surface-900">
        <nav aria-label={t("nav.main")} className="flex min-h-0 flex-1 flex-col items-center gap-1 overflow-y-auto py-2 scrollbar-hide">
          {groups.map((group, index) => (
            <React.Fragment key={group.id}>
              {index > 0 && <span className="my-1 h-px w-6 shrink-0 bg-surface-500" />}
              {group.entries.map((entry) => (
                <NavLink key={entry.to} to={entry.to} end={entry.end} title={entry.label} aria-label={entry.label}
                  className={({ isActive }) => `flex h-9 w-9 shrink-0 items-center justify-center rounded ${isActive ? "bg-accent-blue/20 text-accent-blue-light" : "text-text-400 hover:bg-surface-600 hover:text-text-100"}`}>
                  {entry.icon}
                </NavLink>
              ))}
            </React.Fragment>
          ))}
        </nav>
        <button type="button" onClick={onToggleCollapsed} className="icon-btn my-2" title={t("nav.expand")} aria-label={t("nav.expand")}><PanelLeftOpen className="h-4 w-4" /></button>
      </aside>
    );
  }

  return (
    <aside className={`flex min-h-0 flex-col bg-surface-900 ${mode === "column" ? "w-60 shrink-0 border-r border-surface-500" : "h-full w-full"}`}>
      {(hasMachines || mode === "drawer") && (
        <div className="flex items-center gap-2 border-b border-surface-600 p-2">
          {hasMachines && (
            <div className="segmented flex-1" role="tablist" aria-label={t("sidebar.view")}>
              <button type="button" role="tab" aria-selected={!showConsoles} className={!showConsoles ? "segmented-on" : ""} onClick={() => { if (showConsoles) navigate(capabilities?.defaultRoute ?? "/"); }}>{t("sidebar.navigation")}</button>
              <button type="button" role="tab" aria-selected={showConsoles} className={showConsoles ? "segmented-on" : ""} onClick={() => navigate("/console")}>{t("nav.console")}</button>
            </div>
          )}
          {mode === "drawer" && (
            <button type="button" onClick={onClose} className="icon-btn ml-auto" aria-label={t("tasks.close")}><X className="h-5 w-5" /></button>
          )}
        </div>
      )}

      {hasMachines && (machineCount > FILTER_THRESHOLD || filter) && (
        <div className="relative px-2 pt-2">
          <Search className="pointer-events-none absolute left-4 top-1/2 mt-1 h-3.5 w-3.5 -translate-y-1/2 text-text-500" />
          <input value={filter} onChange={(event) => setFilter(event.target.value)} className="input !py-1.5 !pl-8 !text-xs" placeholder={t("nav.filterMachines")} aria-label={t("nav.filterMachines")} />
          {filter && <button type="button" onClick={() => setFilter("")} className="absolute right-3 top-1/2 mt-1 -translate-y-1/2 p-1 text-text-500 hover:text-text-200" aria-label={t("action.reset")}><X className="h-3.5 w-3.5" /></button>}
        </div>
      )}

      <nav aria-label={t("nav.main")} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pb-3">
        {showConsoles ? <div className="pt-2"><SidebarConsoleList filter={filter} /></div> : groups.map((group) => (
          <section key={group.id} className="pt-3">
            <h2 className="px-2 pb-1 text-2xs font-semibold text-text-500">{group.label}</h2>
            {group.entries.map((entry) => {
              const kind = group.id === "machines" ? machines[entry.to] : undefined;
              if (kind) return <MachineKind key={entry.to} entry={entry} filter={filter} {...kind} />;
              return (
                <React.Fragment key={entry.to}>
                  <NavRow entry={entry} />
                  {entry.to === "/storage" && <PoolRows />}
                </React.Fragment>
              );
            })}
          </section>
        ))}
      </nav>

      <div className="flex items-center gap-2 border-t border-surface-600 px-3 py-1.5">
        <Link to="/about" className="min-w-0 flex-1 truncate text-2xs text-text-500 hover:text-text-200" title={t("nav.about")}>Virtua {__APP_VERSION__}</Link>
        {mode === "column" && (
          <button type="button" onClick={onToggleCollapsed} className="icon-btn !h-8 !w-8" title={t("nav.collapse")} aria-label={t("nav.collapse")}><PanelLeftClose className="h-4 w-4" /></button>
        )}
      </div>
    </aside>
  );
}

/** Drawer used below `lg`: slides over the page, closes on navigation. */
export function SidebarDrawer({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { pathname, search } = useLocation();
  // Close when a page is chosen, but not when switching to the console list:
  // that is where the machine is picked.
  useEffect(() => {
    if (pathname !== "/console" || search) onClose();
  }, [pathname, search, onClose]);
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-40 lg:hidden" role="dialog" aria-modal="true">
      <div className="absolute inset-0 bg-black/60" onClick={onClose} />
      <div className="drawer-panel absolute inset-y-0 left-0 w-[min(20rem,86vw)] border-r border-surface-500 shadow-2xl">
        <Sidebar mode="drawer" onClose={onClose} />
      </div>
    </div>
  );
}
