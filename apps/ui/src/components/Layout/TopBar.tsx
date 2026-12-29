import React, { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { ArrowDown, ArrowUp, ClipboardList, Gauge as GaugeIcon, Info, LogOut, Menu, Moon, Plus, Search, Sun, User } from "lucide-react";
import type { SystemInfo } from "@auxinux/shared";
import { apiGet, apiPost } from "../../api/client";
import i18n, { changeAppLanguage, getAvailableLanguages, type UiLanguage } from "../../i18n";
import auxinuxLogo from "../../assets/logo-AuxiNux.png";
import { applyTheme, getStoredTheme, type AppTheme } from "../../utils/theme";
import { formatBytes, formatUptime } from "../../utils/formatBytes";
import { useAuth } from "../../utils/useAuth";
import { useHostStats } from "../../utils/useHostStats";
import { useSimpleMode } from "../../utils/useSimpleMode";
import { MiniGauge } from "../ui/Gauge";
import { MenuItem, Popover } from "../ui/Popover";
import { Select } from "../ui/Select";
import { createEntries } from "./navigation";

const levelColor = (value: number) => (value >= 90 ? "bg-state-stopped" : value >= 75 ? "bg-state-paused" : "bg-state-running");

function Meter({ label, value }: { label: string; value: number }) {
  return (
    <span className="flex items-center gap-1.5">
      <span className="text-text-400">{label}</span>
      <span className="h-1.5 w-10 overflow-hidden rounded-full bg-surface-500">
        <span className={`block h-full rounded-full ${levelColor(value)}`} style={{ width: `${Math.min(100, Math.max(2, value))}%` }} />
      </span>
      <span className="w-8 text-right tabular-nums text-text-200">{Math.round(value)}%</span>
    </span>
  );
}

/** Host load at a glance; the details open on click. */
function HostStatus() {
  const { t } = useTranslation();
  const { data: stats } = useHostStats();
  const { data: info } = useQuery<SystemInfo>({
    queryKey: ["system", "info"],
    queryFn: () => apiGet<SystemInfo>("/api/system/info"),
    staleTime: 60_000,
  });
  if (!stats) return null;
  const { memPercent: memory, diskPercent: disk } = stats;
  const worst = Math.max(stats.cpuUsage, memory, disk);

  return (
    <Popover
      label={t("topbar.hostStatus")}
      width={300}
      triggerClassName="hidden h-9 items-center gap-4 rounded px-2.5 text-xs hover:bg-surface-600 sm:flex"
      trigger={(
        <>
          <span className="hidden items-center gap-4 xl:flex">
            <Meter label={t("res.cpu")} value={stats.cpuUsage} />
            <Meter label={t("topbar.ram")} value={memory} />
            <Meter label={t("topbar.disk")} value={disk} />
          </span>
          <span className="relative xl:hidden">
            <GaugeIcon className="h-5 w-5 text-text-300" />
            <span className={`absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full ${levelColor(worst)}`} />
          </span>
        </>
      )}
    >
      {(close) => (
        <div className="space-y-4 p-4">
          <div>
            <div className="font-semibold text-text-100">{info?.hostname ?? "…"}</div>
            <div className="text-xs text-text-400">{info?.primaryIp ?? info?.publicIps?.[0] ?? info?.allIps?.[0]}{info?.os ? ` · ${info.os}` : ""}</div>
          </div>
          <MiniGauge value={stats.cpuUsage} label={`${t("res.cpu")} (${stats.cpuCount})`} detail={`${t("topbar.load")} ${stats.loadavg.map((v) => v.toFixed(2)).join(" · ")}`} />
          <MiniGauge value={memory} label={t("res.memory")} detail={`${formatBytes(stats.mem.used)} / ${formatBytes(stats.mem.total)}`} />
          <MiniGauge value={disk} label={t("res.rootDisk")} detail={`${formatBytes(stats.disk.used)} / ${formatBytes(stats.disk.total)}`} />
          <div className="flex items-center justify-between text-xs text-text-300">
            <span className="flex items-center gap-1"><ArrowDown className="h-3.5 w-3.5 text-text-500" />{formatBytes(stats.network.rxRate)}/s</span>
            <span className="flex items-center gap-1"><ArrowUp className="h-3.5 w-3.5 text-text-500" />{formatBytes(stats.network.txRate)}/s</span>
            {stats.uptime > 0 && <span className="text-text-400">{t("dashboard.upShort")} {formatUptime(stats.uptime)}</span>}
          </div>
          <Link to="/dashboard" onClick={close} className="btn-secondary w-full justify-center">{t("nav.dashboard")}</Link>
        </div>
      )}
    </Popover>
  );
}

function UserMenu() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { user } = useAuth();
  const { isSimpleMode, toggleSimpleMode } = useSimpleMode();
  const [theme, setTheme] = useState<AppTheme>(() => getStoredTheme());

  useEffect(() => {
    const onThemeChange = (event: Event) => setTheme((event as CustomEvent<AppTheme>).detail);
    window.addEventListener("auxinux-theme-change", onThemeChange);
    return () => window.removeEventListener("auxinux-theme-change", onThemeChange);
  }, []);

  const { data: languages = [] } = useQuery<UiLanguage[]>({
    queryKey: ["ui", "languages"],
    queryFn: () => getAvailableLanguages(),
    staleTime: 5 * 60_000,
  });

  const logout = useMutation({
    mutationFn: () => apiPost("/api/auth/logout"),
    onSuccess: () => {
      sessionStorage.removeItem("tasksSince");
      qc.clear();
      navigate("/login");
    },
  });

  return (
    <Popover
      label={t("topbar.userMenu")}
      width={288}
      triggerClassName="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-accent-blue/30 bg-accent-blue/25 text-xs font-bold text-accent-blue-light hover:bg-accent-blue/40"
      trigger={(user?.username ?? "?")[0].toUpperCase()}
    >
      {(close) => (
        <div className="p-2">
          <div className="px-2.5 pb-2 pt-1">
            <div className="truncate font-semibold text-text-100">{user?.displayName || user?.username}</div>
            <div className="text-xs text-text-400">{user?.role === "ADMIN" ? t("topbar.roleAdmin") : t("topbar.roleUser")}</div>
          </div>
          <MenuItem icon={<User className="h-4 w-4" />} to="/account" onClick={close}>{t("nav.account")}</MenuItem>
          <MenuItem icon={<Info className="h-4 w-4" />} to="/about" onClick={close}>{t("nav.about")}</MenuItem>

          <div className="my-2 space-y-3 border-y border-surface-500 px-2.5 py-3">
            <div>
              <div className="label">{t("topbar.display")}</div>
              <div className="segmented">
                <button type="button" aria-pressed={!isSimpleMode} className={!isSimpleMode ? "segmented-on" : ""} onClick={() => { if (isSimpleMode) toggleSimpleMode(); }}>{t("topbar.modeExpert")}</button>
                <button type="button" aria-pressed={isSimpleMode} className={isSimpleMode ? "segmented-on" : ""} onClick={() => { if (!isSimpleMode) toggleSimpleMode(); }}>{t("topbar.modeSimple")}</button>
              </div>
            </div>
            <div>
              <div className="label">{t("topbar.theme")}</div>
              <div className="segmented">
                <button type="button" aria-pressed={theme === "dark"} className={theme === "dark" ? "segmented-on" : ""} onClick={() => applyTheme("dark")}><Moon className="h-3.5 w-3.5" />{t("topbar.dark")}</button>
                <button type="button" aria-pressed={theme === "light"} className={theme === "light" ? "segmented-on" : ""} onClick={() => applyTheme("light")}><Sun className="h-3.5 w-3.5" />{t("topbar.light")}</button>
              </div>
            </div>
            <div>
              <label className="label">{t("auth.language")}</label>
              <Select value={i18n.language.toUpperCase()} onChange={(event) => { void changeAppLanguage(event.target.value); }}>
                {languages.map((language) => <option key={language.code} value={language.code}>{language.nativeName}</option>)}
              </Select>
            </div>
          </div>
          <MenuItem danger icon={<LogOut className="h-4 w-4" />} onClick={() => logout.mutate()}>{t("auth.logout")}</MenuItem>
        </div>
      )}
    </Popover>
  );
}

const isMac = /Mac|iPhone|iPad/.test(navigator.platform);

export function TopBar({ onOpenMenu, onOpenSearch, onOpenTasks, activeTasks }: {
  onOpenMenu: () => void;
  onOpenSearch: () => void;
  onOpenTasks: () => void;
  activeTasks: number;
}) {
  const { t } = useTranslation();
  const { capabilities } = useAuth();
  const { isSimpleMode } = useSimpleMode();
  const creations = createEntries(t, capabilities?.sections);

  return (
    <header className="flex h-14 shrink-0 items-center gap-2 border-b border-surface-600 bg-surface-900 px-2 sm:px-3">
      <button type="button" onClick={onOpenMenu} className="icon-btn lg:hidden" aria-label={t("nav.openMenu")}><Menu className="h-5 w-5" /></button>
      <Link to="/" className="flex shrink-0 items-center gap-2.5 px-1 lg:w-[13.25rem]" aria-label="AuxiNux Virtua">
        <img src={auxinuxLogo} alt="" className="h-10 w-auto object-contain" />
        <span className="hidden text-sm font-semibold text-text-200 sm:inline">Virtua</span>
      </Link>

      <button
        type="button"
        onClick={onOpenSearch}
        className="flex h-9 min-w-0 flex-1 items-center gap-2 rounded border border-surface-500 bg-surface-950/50 px-3 text-left text-sm text-text-500 hover:border-surface-400 hover:text-text-300 sm:max-w-md"
      >
        <Search className="h-4 w-4 shrink-0" />
        <span className="min-w-0 flex-1 truncate">{t("search.placeholder")}</span>
        <kbd className="hidden rounded border border-surface-500 px-1.5 text-2xs text-text-500 md:inline">{isMac ? "⌘K" : "Ctrl K"}</kbd>
      </button>

      <div className="ml-auto flex shrink-0 items-center gap-1 sm:gap-2">
        {capabilities?.sections.dashboard && !isSimpleMode && <HostStatus />}
        <button type="button" onClick={onOpenTasks} className="icon-btn relative hidden sm:inline-flex" title={t("tasks.title")} aria-label={activeTasks ? `${t("tasks.title")} (${activeTasks})` : t("tasks.title")}>
          <ClipboardList className="h-5 w-5" />
          {activeTasks > 0 && <span className="absolute -right-0.5 -top-0.5 flex h-4 min-w-[1rem] items-center justify-center rounded-full bg-accent-blue px-1 text-[10px] font-bold text-white">{activeTasks}</span>}
        </button>
        {creations.length > 0 && (
          <Popover label={t("wizard.new")} width={250} triggerClassName="btn-primary hidden h-9 sm:inline-flex" trigger={<><Plus className="h-4 w-4" /><span className="hidden md:inline">{t("wizard.new")}</span></>}>
            {(close) => <div className="p-2">{creations.map((entry) => <MenuItem key={entry.to} icon={entry.icon} to={entry.to} onClick={close}>{entry.label}</MenuItem>)}</div>}
          </Popover>
        )}
        <UserMenu />
      </div>
    </header>
  );
}
