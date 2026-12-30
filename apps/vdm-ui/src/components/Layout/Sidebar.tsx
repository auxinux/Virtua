import { Fragment, useEffect, useState, type MouseEvent, type ReactNode } from "react";
import { NavLink, useLocation } from "react-router-dom";
import { AlertTriangle, ChevronRight, PanelLeftClose, PanelLeftOpen, Search, X } from "lucide-react";
import { ResourceContextMenu, type ResourceMenuTarget } from "@/components/ResourceContextMenu";
import type { ContextMenuState } from "@/components/ui/ContextMenu";
import { KIND_OF, KindIcon, menuTarget, NodeDot, StateDot } from "@/components/ui/guest";
import { countUp, useMachines, useNodes, useStorageOverview } from "@/hooks/useDatacenter";
import { NARROW_LAYOUT, useMediaQuery } from "@/hooks/useMediaQuery";
import type { AllResourceRow } from "@/lib/allResources";
import { percentOf } from "@/lib/format";
import { tr } from "@/lib/i18n";
import type { VdmNode } from "@/types/vdm";
import { NAVIGATION, VOLUME_ICON, type NavEntry } from "./navigation";

const OPEN_PREFIX = "vdm-nav-open:";
const FILTER_THRESHOLD = 6;
const BRANCH = "ml-[1.05rem] border-l border-surface-600 pl-1.5";

function NavRow({ entry, trailing }: { entry: NavEntry; trailing?: ReactNode }) {
  return (
    <NavLink to={entry.to} end={entry.end} className={({ isActive }) => `nav-row ${isActive ? "nav-row-active" : ""}`}>
      <span className="shrink-0 opacity-70">{entry.icon}</span>
      <span className="min-w-0 flex-1 truncate">{entry.label}</span>
      {trailing}
    </NavLink>
  );
}

/** One node: a link to its page, and its machines folded underneath. */
function NodeBranch({ node, rows, needle, onMenu }: {
  node: VdmNode;
  rows: AllResourceRow[];
  needle: string;
  onMenu: (event: MouseEvent, row: AllResourceRow) => void;
}) {
  const { pathname } = useLocation();
  const storageKey = OPEN_PREFIX + node.name;
  const [chosen, setChosen] = useState(() => localStorage.getItem(storageKey));
  // Folded until asked, so that ten nodes stay ten lines; the node of the
  // machine on screen shows its other machines.
  const here = pathname.startsWith("/inventory/") && decodeURIComponent(pathname.split("/")[3] ?? "") === node.name;
  const matches = needle ? rows.filter((row) => `${row.label} ${row.name}`.toLowerCase().includes(needle)) : rows;
  if (needle && matches.length === 0) return null;
  const open = !!needle || (chosen === null ? here : chosen === "1");
  const { up, total } = countUp(rows);
  const toggle = () => {
    const next = open ? "0" : "1";
    localStorage.setItem(storageKey, next);
    setChosen(next);
  };

  return (
    <div>
      <div className="flex items-center">
        <NavLink to={`/nodes/${encodeURIComponent(node.name)}`} className={({ isActive }) => `nav-row min-w-0 flex-1 ${isActive ? "nav-row-active" : ""}`} title={node.displayName}>
          <span className="flex w-4 shrink-0 justify-center"><NodeDot status={node.status} /></span>
          <span className="min-w-0 flex-1 truncate">{node.displayName}</span>
          <span className="text-2xs tabular-nums text-text-500" title={tr("{{up}} running out of {{total}}", { up, total })}>{up}/{total}</span>
        </NavLink>
        <button type="button" onClick={toggle} aria-expanded={open} aria-label={tr("Machines of {{node}}", { node: node.displayName })} className="icon-btn !h-9 !w-7 lg:!h-8">
          <ChevronRight className={`h-3.5 w-3.5 transition-transform ${open ? "rotate-90" : ""}`} />
        </button>
      </div>
      {open && (
        <div className={BRANCH}>
          {matches.map((row) => (
            <NavLink key={row.key} to={row.href} title={row.label} onContextMenu={(event) => onMenu(event, row)} className={({ isActive }) => `nav-row nav-row-sub ${isActive ? "nav-row-active" : ""}`}>
              <StateDot state={row.state} stale={row.stale} />
              <span className="min-w-0 flex-1 truncate">{row.label}</span>
              <KindIcon kind={KIND_OF[row.type]} className="h-3.5 w-3.5 shrink-0 opacity-50" />
            </NavLink>
          ))}
          {rows.length === 0 && <p className="px-2 py-1 text-2xs text-text-500">{node.status === "offline" ? tr("Node offline") : tr("No machines")}</p>}
        </div>
      )}
    </div>
  );
}

function SharedStorageRows() {
  const { data } = useStorageOverview();
  if (!data?.shared?.length) return null;
  return (
    <div className={BRANCH}>
      {data.shared.map((share) => {
        const used = percentOf(share.usage?.usedBytes, share.usage?.totalBytes);
        const missing = share.enabled ? share.mounts.filter((mount) => mount.state === "down" || mount.state === "absent").length : 0;
        return (
          <NavLink key={share.name} to={`/storage/${encodeURIComponent(share.name)}`} title={share.displayName} className={({ isActive }) => `nav-row nav-row-sub ${isActive ? "nav-row-active" : ""}`}>
            {VOLUME_ICON}
            <span className="min-w-0 flex-1 truncate">{share.displayName}</span>
            {missing > 0 && <span title={tr("Not mounted on every node")}><AlertTriangle className="h-3.5 w-3.5 text-vdm-warning" /></span>}
            {used !== null && <span className={`text-2xs tabular-nums ${used >= 90 ? "text-vdm-danger" : used >= 75 ? "text-vdm-warning" : "text-text-500"}`}>{Math.round(used)}%</span>}
          </NavLink>
        );
      })}
    </div>
  );
}

function CollapsedRail({ onExpand }: { onExpand: () => void }) {
  return (
    <aside className="flex w-14 shrink-0 flex-col items-center border-r border-surface-500 bg-surface-900">
      <nav aria-label={tr("Navigation")} className="flex min-h-0 flex-1 flex-col items-center gap-1 overflow-y-auto py-2 [scrollbar-width:none]">
        {NAVIGATION.map((group, index) => (
          <Fragment key={group.id}>
            {index > 0 && <span className="my-1 h-px w-6 shrink-0 bg-surface-500" />}
            {group.entries.map((entry) => (
              <NavLink key={entry.to} to={entry.to} title={entry.label} aria-label={entry.label} end={entry.end}
                className={({ isActive }) => `flex h-9 w-9 shrink-0 items-center justify-center rounded ${isActive ? "bg-accent-blue/20 text-accent-blue-light" : "text-text-400 hover:bg-surface-600 hover:text-text-100"}`}>
                {entry.icon}
              </NavLink>
            ))}
          </Fragment>
        ))}
      </nav>
      <button type="button" onClick={onExpand} className="icon-btn my-2" title={tr("Expand the menu")} aria-label={tr("Expand the menu")}><PanelLeftOpen className="h-4 w-4" /></button>
    </aside>
  );
}

function SidebarPanel({ onClose, onCollapse }: { onClose?: () => void; onCollapse?: () => void }) {
  const { nodes, query } = useNodes();
  const { rows, byNode } = useMachines();
  const [filter, setFilter] = useState("");
  const [menu, setMenu] = useState<(ContextMenuState & { resource: ResourceMenuTarget }) | null>(null);
  const needle = filter.trim().toLowerCase();

  const onMenu = (event: MouseEvent, row: AllResourceRow) => {
    event.preventDefault();
    event.stopPropagation();
    setMenu({ x: event.clientX, y: event.clientY, entries: [], resource: menuTarget(row) });
  };

  return (
    <aside className={`flex min-h-0 flex-col bg-surface-900 ${onClose ? "h-full w-full" : "w-64 shrink-0 border-r border-surface-500"}`}>
      {(onClose || rows.length > FILTER_THRESHOLD) && (
        <div className="flex items-center gap-1 p-2">
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-text-500" />
            <input value={filter} onChange={(event) => setFilter(event.target.value)} className="vdm-input !py-1.5 !pl-8 !pr-8 sm:!text-xs" placeholder={tr("Filter machines…")} aria-label={tr("Filter machines…")} />
            {filter && <button type="button" onClick={() => setFilter("")} className="absolute right-1 top-1/2 -translate-y-1/2 p-1.5 text-text-500 hover:text-text-200" aria-label={tr("Clear")}><X className="h-3.5 w-3.5" /></button>}
          </div>
          {onClose && <button type="button" onClick={onClose} className="icon-btn" aria-label={tr("Close navigation")}><X className="h-5 w-5" /></button>}
        </div>
      )}
      <nav
        aria-label={tr("Navigation")}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pb-3"
        // Also when the link leads to the page already shown.
        onClick={(event) => { if ((event.target as Element).closest("a")) onClose?.(); }}
      >
        {NAVIGATION.filter((group) => !needle || group.id === "nodes").map((group) => (
          <section key={group.id} className="pt-3">
            <h2 className="px-2 pb-1 text-2xs font-semibold text-text-500">{group.label}</h2>
            {!needle && group.entries.map((entry) => (
              <Fragment key={entry.to}>
                <NavRow entry={entry} />
                {entry.to === "/storage" && <SharedStorageRows />}
              </Fragment>
            ))}
            {group.id === "nodes" && nodes.map((node) => <NodeBranch key={node.name} node={node} rows={byNode.get(node.name) ?? []} needle={needle} onMenu={onMenu} />)}
            {group.id === "nodes" && nodes.length === 0 && query.isSuccess && <p className="px-2 py-1 text-2xs text-text-500">{tr("No nodes registered")}</p>}
          </section>
        ))}
        {needle && !nodes.some((node) => byNode.get(node.name)?.some((row) => `${row.label} ${row.name}`.toLowerCase().includes(needle))) && (
          <p className="px-2 py-3 text-xs text-text-500">{tr("Nothing matches")}</p>
        )}
      </nav>
      <div className="flex items-center gap-2 border-t border-surface-600 px-3 py-1.5">
        <span className="min-w-0 flex-1 truncate text-2xs text-text-500">Virtua VDM {__APP_VERSION__}</span>
        {onCollapse && <button type="button" onClick={onCollapse} className="icon-btn !h-8 !w-8" title={tr("Collapse the menu")} aria-label={tr("Collapse the menu")}><PanelLeftClose className="h-4 w-4" /></button>}
      </div>
      <ResourceContextMenu menu={menu} onClose={() => setMenu(null)} />
    </aside>
  );
}

const COLLAPSED_KEY = "vdm-sidebar-collapsed";

/** A column on wide screens, a drawer below 1024px. The closed drawer is not mounted, so it catches no key. */
export function Sidebar({ open = false, onClose }: { open?: boolean; onClose?: () => void }) {
  const narrow = useMediaQuery(NARROW_LAYOUT);
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem(COLLAPSED_KEY) === "1");
  useEffect(() => {
    if (!narrow || !open) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") onClose?.(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [narrow, open, onClose]);

  const collapse = (next: boolean) => {
    localStorage.setItem(COLLAPSED_KEY, next ? "1" : "0");
    setCollapsed(next);
  };
  if (!narrow) return collapsed ? <CollapsedRail onExpand={() => collapse(false)} /> : <SidebarPanel onCollapse={() => collapse(true)} />;
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-40" role="dialog" aria-modal="true" aria-label={tr("Navigation")}>
      <div className="absolute inset-0 bg-black/60" onClick={onClose} />
      <div className="drawer-panel absolute inset-y-0 left-0 w-[min(20rem,86vw)] border-r border-surface-500 shadow-2xl">
        <SidebarPanel onClose={onClose} />
      </div>
    </div>
  );
}
