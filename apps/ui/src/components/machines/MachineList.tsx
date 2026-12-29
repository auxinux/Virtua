import React, { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { ChevronRight, Search, Trash2 } from "lucide-react";
import { useAuth, type ResourceType } from "../../utils/useAuth";
import { machineStateKind } from "../../utils/machineState";
import { usePhone } from "../../utils/useMediaQuery";
import { useGuestUsage, useSingleGuestUsage, type GuestUsage } from "../../utils/useGuestUsage";
import { StatusBadge } from "../ui/Badge";
import { DataTable } from "../ui/DataTable";
import { LoadingSpinner } from "../ui/LoadingSpinner";
import { MachineTabs } from "../ui/MachineTabs";
import { UsageMeter } from "../ui/UsageMeter";
import { DeleteMachineModal, MachinePowerButtons, type DeleteTarget } from "./MachineControls";

export interface MachineRow {
  key: string;
  name: string;
  label: string;
  state: string;
  /** Second line under the name. */
  sub?: string;
  badge?: React.ReactNode;
  userId?: number | null;
  /** Words the search also looks into. */
  keywords?: string;
  /** What the machine was given, above its meters. */
  cpu?: string;
  memory?: string;
  extra?: Array<string | undefined>;
}

interface MachineListProps {
  type: ResourceType;
  title: string;
  rows: MachineRow[];
  isLoading: boolean;
  error?: Error | null;
  /** Buttons at the top right. */
  actions?: React.ReactNode;
  emptyText: string;
  emptyAction?: React.ReactNode;
  extraColumns?: string[];
  /** Set when a running machine has to be stopped before its deletion. */
  stopBeforeDelete?: string;
}

const PAGE: Record<ResourceType, string> = { vm: "/vms", lxc: "/lxc", docker: "/docker" };
type StateFilter = "all" | "up" | "down";

/** Load of one machine, from the shared overview or on its own. */
function useUsage(type: ResourceType, row: MachineRow, known: GuestUsage | undefined, pending: boolean) {
  const up = machineStateKind(row.state) === "up";
  const single = useSingleGuestUsage(type, row.key, up && !pending && !known);
  return { up, usage: known ?? single };
}

function PhoneCard({ type, row, known, pending, extra, children }: { type: ResourceType; row: MachineRow; known?: GuestUsage; pending: boolean; extra: string; children: React.ReactNode }) {
  const { t } = useTranslation();
  const { up, usage } = useUsage(type, row, known, pending);
  const given = [row.cpu, row.memory, extra].filter(Boolean).join(" · ");
  return (
    <li className="space-y-2 px-3 pb-1.5 pt-3">
      <div className="flex items-start justify-between gap-3">
        <Link to={`${PAGE[type]}/${encodeURIComponent(row.key)}`} className="min-w-0 flex-1">
          <span className="font-medium text-text-100 [overflow-wrap:anywhere]">{row.label}</span>{row.badge}
          {row.sub && <span className="block truncate font-mono text-2xs text-text-500">{row.sub}</span>}
        </Link>
        <StatusBadge state={row.state} />
      </div>
      {up && (
        <div className="grid grid-cols-2 gap-4">
          <UsageMeter percent={usage?.cpu} label={t("res.cpu")} />
          <UsageMeter percent={usage?.mem} label={t("res.ram")} />
        </div>
      )}
      <div className="flex items-center justify-between gap-2">
        <span className="min-w-0 text-xs text-text-400 [overflow-wrap:anywhere]">{given}</span>
        {children}
      </div>
    </li>
  );
}

function Usage({ type, row, known, pending }: { type: ResourceType; row: MachineRow; known?: GuestUsage; pending: boolean }) {
  const { up, usage } = useUsage(type, row, known, pending);
  const line = (given: string | undefined, percent: number | undefined) => (
    <div className="min-w-[7.5rem] space-y-1 sm:max-w-[11rem]">
      {given && <div className="text-text-300">{given}</div>}
      {up && <UsageMeter percent={percent} />}
      {!given && !up && <span className="text-text-500">—</span>}
    </div>
  );
  return (
    <>
      <td className="px-3 py-2.5 xl:px-4">{line(row.cpu, usage?.cpu)}</td>
      <td className="px-3 py-2.5 xl:px-4">{line(row.memory, usage?.mem)}</td>
    </>
  );
}

/** Page listing the machines of one kind: search, state filter, live load, actions. */
export function MachineList({ type, title, rows, isLoading, error, actions, emptyText, emptyAction, extraColumns = [], stopBeforeDelete }: MachineListProps) {
  const { t } = useTranslation();
  const { getResourcePermissions, isAdmin } = useAuth();
  const phone = usePhone();
  const usage = useGuestUsage();
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<StateFilter>("all");
  const [target, setTarget] = useState<DeleteTarget | null>(null);

  const up = rows.filter((row) => machineStateKind(row.state) !== "down").length;
  const shown = useMemo(() => {
    const words = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return rows
      .filter((row) => filter === "all" || (machineStateKind(row.state) !== "down") === (filter === "up"))
      .filter((row) => {
        const text = `${row.label} ${row.name} ${row.sub ?? ""} ${row.keywords ?? ""}`.toLowerCase();
        return words.every((word) => text.includes(word));
      })
      .sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true, sensitivity: "base" }));
  }, [rows, search, filter]);

  const buttons = (row: MachineRow) => {
    const perms = getResourcePermissions(type, row.key);
    const running = machineStateKind(row.state) !== "down";
    const blocked = running && !!stopBeforeDelete;
    return (
      <>
        {perms.canPower && <MachinePowerButtons type={type} machineKey={row.key} state={row.state} name={row.label} />}
        {perms.canDelete && (
          <button
            type="button"
            className="icon-btn hover:!text-red-400"
            disabled={blocked}
            title={blocked ? stopBeforeDelete : t("action.delete")}
            aria-label={`${t("action.delete")} ${row.label}`}
            onClick={() => setTarget({ type, key: row.key, name: row.name, running })}
          >
            <Trash2 className="h-4 w-4" />
          </button>
        )}
      </>
    );
  };

  const filters: Array<[StateFilter, string, number]> = [
    ["all", t("filter.all"), rows.length],
    ["up", t("filter.running"), up],
    ["down", t("filter.stopped"), rows.length - up],
  ];

  return (
    <div className="space-y-4">
      <MachineTabs />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-text-100">{title}</h1>
          {!isAdmin && <p className="mt-0.5 text-xs text-text-500">{t("msg.assignedCount", { count: rows.length })}</p>}
        </div>
        <div className="flex flex-wrap items-center gap-2">{actions}</div>
      </div>

      {rows.length > 0 && (
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <label className="relative sm:w-72">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-text-500" />
            <input type="search" placeholder={t("msg.search")} aria-label={t("msg.search")} value={search} onChange={(event) => setSearch(event.target.value)} className="input !pl-8" />
          </label>
          <div className="segmented">
            {filters.map(([id, label, count]) => (
              <button key={id} type="button" aria-pressed={filter === id} onClick={() => setFilter(id)} className={filter === id ? "segmented-on" : ""}>
                {label}<span className="tabular-nums opacity-60">{count}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {error && <div role="alert" className="card border-red-900/60 p-4 text-sm text-red-400">{error.message}</div>}
      {isLoading ? (
        <LoadingSpinner />
      ) : shown.length === 0 ? (
        !(error && rows.length === 0) && (
          <div className="card p-10 text-center">
            <p className="text-text-400">{rows.length ? t("msg.noSearchMatches") : emptyText}</p>
            {rows.length === 0 && emptyAction && <div className="mt-4 flex justify-center">{emptyAction}</div>}
          </div>
        )
      ) : phone ? (
        <ul className="card divide-y divide-surface-500">
          {shown.map((row) => (
            <PhoneCard key={row.key} type={type} row={row} known={usage.find(type, row.key)} pending={usage.pending} extra={row.extra?.filter(Boolean).join(" · ") ?? ""}>
              <div className="flex shrink-0">{buttons(row)}</div>
            </PhoneCard>
          ))}
        </ul>
      ) : (
        <div className="card overflow-hidden">
          <DataTable>
            <thead className="border-b border-surface-500">
              <tr className="text-left text-xs font-medium text-text-500">
                <th className="px-3 py-2.5 xl:px-4">{t("common.name")}</th>
                <th className="px-3 py-2.5 xl:px-4">{t("common.state")}</th>
                <th className="px-3 py-2.5 xl:px-4">{t("res.cpu")}</th>
                <th className="px-3 py-2.5 xl:px-4">{t("res.memory")}</th>
                {extraColumns.map((column) => <th key={column} className="px-3 py-2.5 xl:px-4">{column}</th>)}
                {isAdmin && <th className="px-3 py-2.5 xl:px-4">{t("common.owner")}</th>}
                <th className="px-3 py-2.5 xl:px-4 text-right"><span className="sr-only">{t("common.actions")}</span></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-surface-600">
              {shown.map((row) => {
                const href = `${PAGE[type]}/${encodeURIComponent(row.key)}`;
                return (
                  <tr key={row.key} className="transition-colors hover:bg-surface-600/30">
                    <td className="px-3 py-2.5 xl:px-4">
                      <Link to={href} className="font-medium text-text-100 [overflow-wrap:anywhere] hover:text-accent-blue-light hover:underline">{row.label}</Link>
                      {row.badge}
                      {row.sub && <div className="max-w-[18rem] truncate font-mono text-2xs text-text-500" title={row.sub}>{row.sub}</div>}
                    </td>
                    <td className="px-3 py-2.5 xl:px-4"><StatusBadge state={row.state} /></td>
                    <Usage type={type} row={row} known={usage.find(type, row.key)} pending={usage.pending} />
                    {extraColumns.map((column, index) => <td key={column} className="px-3 py-2.5 xl:px-4 font-mono text-xs text-text-300">{row.extra?.[index] || <span className="text-text-500">—</span>}</td>)}
                    {isAdmin && (
                      <td className="px-3 py-2.5 xl:px-4 text-xs text-text-500">
                        {row.userId != null ? <span className="rounded border border-accent-blue/30 bg-accent-blue/20 px-1.5 py-0.5 text-accent-blue-light">#{row.userId}</span> : t("msg.unassigned")}
                      </td>
                    )}
                    <td className="px-3 py-1.5 xl:px-4">
                      <div className="flex items-center justify-end">
                        {buttons(row)}
                        <Link to={href} className="icon-btn" title={t("common.details")} aria-label={`${t("common.details")} ${row.label}`}><ChevronRight className="h-4 w-4" /></Link>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </DataTable>
        </div>
      )}
      <DeleteMachineModal target={target} onClose={() => setTarget(null)} />
    </div>
  );
}
