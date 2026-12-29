import React from "react";
import { NavLink, useLocation } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { ClipboardList, LayoutDashboard, Menu, Monitor, Plus } from "lucide-react";
import { useAuth } from "../../utils/useAuth";
import { MenuItem, Popover } from "../ui/Popover";
import { createEntries } from "./navigation";

const TAB = "flex min-w-0 flex-1 flex-col items-center justify-center gap-0.5 text-2xs";

/** Bottom bar on phones: what is used most, within reach of the thumb. */
export function MobileNav({ onOpenMenu, onOpenTasks, activeTasks }: { onOpenMenu: () => void; onOpenTasks: () => void; activeTasks: number }) {
  const { t } = useTranslation();
  const { pathname } = useLocation();
  const { capabilities } = useAuth();
  const sections = capabilities?.sections;
  const machines = sections?.vms ? "/vms" : sections?.lxc ? "/lxc" : sections?.docker ? "/docker" : null;
  const onMachines = /^\/(vms|lxc|docker)(\/|$)/.test(pathname);
  const creations = createEntries(t, sections);
  const tone = (active: boolean) => (active ? "text-accent-blue-light" : "text-text-400");

  return (
    <nav aria-label={t("nav.main")} className="flex shrink-0 border-t border-surface-600 bg-surface-900 pb-[env(safe-area-inset-bottom)] sm:hidden">
      <div className="flex h-14 w-full items-stretch">
        {sections?.dashboard && (
          <NavLink to="/dashboard" className={({ isActive }) => `${TAB} ${tone(isActive)}`}><LayoutDashboard className="h-5 w-5" /><span>{t("nav.home")}</span></NavLink>
        )}
        {machines && (
          <NavLink to={machines} className={`${TAB} ${tone(onMachines)}`}><Monitor className="h-5 w-5" /><span>{t("nav.machines")}</span></NavLink>
        )}
        {creations.length > 0 && (
          <Popover label={t("wizard.new")} triggerClassName={`${TAB} text-text-400`} trigger={<><span className="flex h-7 w-11 items-center justify-center rounded-full bg-accent-blue text-white"><Plus className="h-5 w-5" /></span><span>{t("wizard.new")}</span></>}>
            {(close) => (
              <div className="p-2">
                <div className="px-2.5 py-2 text-sm font-semibold text-text-100">{t("wizard.new")}</div>
                {creations.map((entry) => <MenuItem key={entry.to} icon={entry.icon} to={entry.to} onClick={close}>{entry.label}</MenuItem>)}
              </div>
            )}
          </Popover>
        )}
        <button type="button" onClick={onOpenTasks} className={`${TAB} text-text-400`}>
          <span className="relative">
            <ClipboardList className="h-5 w-5" />
            {activeTasks > 0 && <span className="absolute -right-2 -top-1 h-2.5 w-2.5 rounded-full bg-accent-blue" />}
          </span>
          <span>{t("tasks.title")}</span>
        </button>
        <button type="button" onClick={onOpenMenu} className={`${TAB} text-text-400`}><Menu className="h-5 w-5" /><span>{t("nav.menu")}</span></button>
      </div>
    </nav>
  );
}
