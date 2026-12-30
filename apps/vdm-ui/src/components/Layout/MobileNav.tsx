import { NavLink, useLocation } from "react-router-dom";
import { ClipboardList, Database, LayoutDashboard, Menu, Monitor, Plus } from "lucide-react";
import { MenuItem, Popover } from "@/components/ui/Popover";
import { useCreate } from "@/hooks/useCreate";
import { useVdmAuth } from "@/hooks/useVdmAuth";
import { tr } from "@/lib/i18n";
import { CREATIONS } from "./navigation";

const TAB = "flex min-w-0 flex-1 flex-col items-center justify-center gap-0.5 text-2xs";
const tone = (active: boolean) => (active ? "text-accent-blue-light" : "text-text-400");

/** Bottom bar on phones: what is used most, within reach of the thumb. */
export function MobileNav({ onOpenNav, onOpenTasks, activeTasks }: { onOpenNav: () => void; onOpenTasks: () => void; activeTasks: number }) {
  const { pathname } = useLocation();
  const { isAdmin } = useVdmAuth();
  const create = useCreate();
  return (
    <nav aria-label={tr("Shortcuts")} className="flex shrink-0 border-t border-surface-600 bg-surface-900 pb-[env(safe-area-inset-bottom)] sm:hidden">
      <div className="flex h-14 w-full items-stretch">
        <NavLink to="/dashboard" className={({ isActive }) => `${TAB} ${tone(isActive)}`}><LayoutDashboard className="h-5 w-5" /><span>{tr("Home")}</span></NavLink>
        <NavLink to="/inventory" className={`${TAB} ${tone(/^\/(inventory|vms|lxc|docker)(\/|$)/.test(pathname))}`}><Monitor className="h-5 w-5" /><span>{tr("Machines")}</span></NavLink>
        {isAdmin ? (
          <Popover label={tr("New")} triggerClassName={`${TAB} text-text-400`} trigger={<><span className="flex h-7 w-11 items-center justify-center rounded-full bg-accent-blue text-white"><Plus className="h-5 w-5" /></span><span>{tr("New")}</span></>}>
            {(close) => (
              <div className="p-2">
                <div className="px-2.5 py-2 text-sm font-semibold text-text-100">{tr("New")}</div>
                {CREATIONS.map((entry) => <MenuItem key={entry.kind} icon={entry.icon} onClick={() => { close(); create(entry.kind); }}>{entry.label}</MenuItem>)}
              </div>
            )}
          </Popover>
        ) : (
          <NavLink to="/storage" className={({ isActive }) => `${TAB} ${tone(isActive)}`}><Database className="h-5 w-5" /><span>{tr("Storage")}</span></NavLink>
        )}
        <button type="button" onClick={onOpenTasks} className={`${TAB} text-text-400`}>
          <span className="relative">
            <ClipboardList className="h-5 w-5" />
            {activeTasks > 0 && <span className="absolute -right-2 -top-1 h-2.5 w-2.5 rounded-full bg-accent-blue" />}
          </span>
          <span>{tr("Tasks")}</span>
        </button>
        <button type="button" onClick={onOpenNav} className={`${TAB} text-text-400`}><Menu className="h-5 w-5" /><span>{tr("Menu")}</span></button>
      </div>
    </nav>
  );
}
