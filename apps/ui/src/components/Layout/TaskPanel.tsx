import React, { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { ArrowLeft, X } from "lucide-react";
import type { TaskProgress } from "@auxinux/shared";
import { apiGet, MUTATION_EVENT } from "../../api/client";
import { useAuth } from "../../utils/useAuth";
import { formatBytes } from "../../utils/formatBytes";
import { toast } from "../ui/Toaster";

const ACTIVE_POLL_MS = 2_000;
const IDLE_POLL_MS = 15_000;

const isActive = (task: TaskProgress) => task.status === "pending" || task.status === "running";
const progressOf = (task: TaskProgress) => Math.max(0, Math.min(100, Math.round(task.progressPercent)));

const STATUS_KEYS: Record<string, string> = {
  completed: "tasks.statusCompleted",
  failed: "tasks.statusFailed",
  running: "tasks.statusRunning",
  pending: "tasks.statusPending",
};

function statusTone(status: TaskProgress["status"]) {
  if (status === "running") return "bg-accent-blue/15 text-accent-blue-light border-accent-blue/30";
  if (status === "completed") return "bg-state-running/10 text-state-running border-state-running/30";
  if (status === "failed") return "bg-state-stopped/10 text-state-stopped border-state-stopped/30";
  return "bg-surface-700 text-text-300 border-surface-500";
}

function barTone(status: TaskProgress["status"]) {
  return status === "completed" ? "bg-state-running" : status === "failed" ? "bg-state-stopped" : "bg-accent-blue";
}

/** A finished task changed something: refresh what shows it. */
function refreshAfterTask(qc: QueryClient, task: TaskProgress) {
  const lists: Record<string, string> = { vm: "vms", lxc: "lxc", docker: "docker" };
  const list = lists[task.resourceType ?? ""];
  if (list) void qc.invalidateQueries({ queryKey: [list] });
  if (list && task.resourceName) void qc.invalidateQueries({ queryKey: [task.resourceType, task.resourceName] });
  if (/backup/i.test(task.action ?? "")) void qc.invalidateQueries({ queryKey: ["backups"] });
}

/**
 * Follows the tasks started since this login: fast while one is running,
 * slowly otherwise, and at once after an action was sent from this page.
 */
export function useTaskFeed(panelOpen: boolean, mineOnly: boolean) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { user } = useAuth();
  const seen = useRef<Map<string, TaskProgress["status"]> | null>(null);
  // Only tasks created after the current login.
  const since = sessionStorage.getItem("tasksSince") ?? undefined;

  const { data, refetch } = useQuery<TaskProgress[]>({
    queryKey: ["tasks", "list", mineOnly, since],
    queryFn: () => {
      const params = new URLSearchParams({ limit: "100", mine: String(mineOnly) });
      if (since) params.set("since", since);
      return apiGet<TaskProgress[]>(`/api/tasks?${params.toString()}`);
    },
    refetchInterval: (query) => (panelOpen || query.state.data?.some(isActive) ? ACTIVE_POLL_MS : IDLE_POLL_MS),
  });

  useEffect(() => {
    let timer = 0;
    const onMutation = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void refetch(), 250);
    };
    window.addEventListener(MUTATION_EVENT, onMutation);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener(MUTATION_EVENT, onMutation);
    };
  }, [refetch]);

  useEffect(() => {
    if (!data) return;
    const known = seen.current;
    const next = new Map(data.map((task) => [task.id, task.status]));
    // The first list is history: nothing in it just happened.
    if (known) {
      for (const task of data) {
        if (isActive(task) || known.get(task.id) === task.status) continue;
        if (task.status === "completed") refreshAfterTask(qc, task);
        if (task.ownerUsername && task.ownerUsername !== user?.username) continue;
        if (task.status === "completed") toast("success", task.label, t("tasks.statusCompleted"));
        else toast("error", task.label, task.error || task.message || t("tasks.statusFailed"));
      }
    }
    // Keep what was known when the "all users" filter changes the list.
    seen.current = known && data.length === 0 ? known : new Map([...(known ?? []), ...next].slice(-500));
  }, [data, qc, t, user?.username]);

  const tasks = data ?? [];
  return { tasks, activeCount: tasks.filter(isActive).length };
}

function TaskCard({ task, onOpen }: { task: TaskProgress; onOpen: () => void }) {
  const { t } = useTranslation();
  const activity = task.error || task.message || task.detail || t("task.waiting");
  return (
    <button type="button" onClick={onOpen} className="block w-full border-b border-surface-600 px-4 py-3 text-left hover:bg-surface-600/50">
      <div className="flex items-start gap-3">
        <span className="min-w-0 flex-1 text-sm font-medium text-text-100 [overflow-wrap:anywhere]">{task.label}</span>
        <span className={`shrink-0 rounded border px-1.5 py-0.5 text-2xs font-medium ${statusTone(task.status)}`}>{t(STATUS_KEYS[task.status] ?? "tasks.statusPending")}</span>
      </div>
      {activity !== t("tasks.statusCompleted") && <div className="mt-1 line-clamp-2 text-xs text-text-400 [overflow-wrap:anywhere]">{activity}</div>}
      {isActive(task) && (
        <div className="mt-2 flex items-center gap-2">
          <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-surface-500"><div className={`h-full transition-[width] ${barTone(task.status)}`} style={{ width: `${progressOf(task)}%` }} /></div>
          <span className="text-2xs tabular-nums text-text-400">{progressOf(task)}%</span>
        </div>
      )}
      <div className="mt-1.5 flex gap-2 text-2xs text-text-500">
        <span>{new Date(task.updatedAt).toLocaleTimeString()}</span>
        {task.ownerUsername && <span className="truncate">{task.ownerUsername}</span>}
      </div>
    </button>
  );
}

function TaskDetail({ initial }: { initial: TaskProgress }) {
  const { t } = useTranslation();
  const { data: task = initial } = useQuery<TaskProgress>({
    queryKey: ["tasks", initial.id],
    queryFn: () => apiGet<TaskProgress>(`/api/tasks/${encodeURIComponent(initial.id)}`),
    refetchInterval: (query) => (isActive(query.state.data ?? initial) ? 1_000 : false),
  });
  const log = task.activityLog?.length ? task.activityLog : [task.error || task.detail || task.message || t("task.waiting")];
  const facts: Array<[string, string]> = [
    [t("tasks.status"), t(STATUS_KEYS[task.status] ?? "tasks.statusPending")],
    [t("tasks.initiatedBy"), task.ownerUsername ?? "-"],
    [t("tasks.action"), task.action ?? task.label],
    [t("tasks.createdAt"), new Date(task.createdAt).toLocaleString()],
    [t("tasks.updatedAt"), new Date(task.updatedAt).toLocaleString()],
    [t("tasks.id"), task.id],
  ];
  return (
    <div className="space-y-4 p-4 text-sm">
      <h3 className="font-semibold text-text-100 [overflow-wrap:anywhere]">{task.label}</h3>
      {(task.bytesTotal || task.progressPercent > 0) ? (
        <div>
          <div className="mb-1 flex justify-between text-xs text-text-400">
            <span>{t("tasks.progress")}</span>
            <span className="tabular-nums">{task.bytesTotal ? `${formatBytes(task.bytesCurrent ?? 0)} / ${formatBytes(task.bytesTotal)} · ` : ""}{progressOf(task)}%</span>
          </div>
          <div className="h-2 overflow-hidden rounded-full bg-surface-500"><div className={`h-full transition-[width] ${barTone(task.status)}`} style={{ width: `${progressOf(task)}%` }} /></div>
        </div>
      ) : null}
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5">
        {facts.map(([name, value]) => (
          <React.Fragment key={name}>
            <dt className="text-text-500">{name}</dt>
            <dd className="text-text-200 [overflow-wrap:anywhere]">{value}</dd>
          </React.Fragment>
        ))}
      </dl>
      <div>
        <div className="mb-1 text-text-500">{t("tasks.activity")}</div>
        <div className="space-y-2 rounded border border-surface-500 bg-surface-800 px-3 py-2 text-xs text-text-200">
          {log.map((entry, index) => <div key={`${index}-${entry}`} className="whitespace-pre-wrap [overflow-wrap:anywhere]">{entry}</div>)}
        </div>
      </div>
    </div>
  );
}

/** Tasks, in a panel over the right edge (full width on a phone). */
export function TaskPanel({ tasks, activeCount, mineOnly, onMineOnlyChange, onClose }: {
  tasks: TaskProgress[];
  activeCount: number;
  mineOnly: boolean;
  onMineOnlyChange: (mineOnly: boolean) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { isAdmin } = useAuth();
  const [selected, setSelected] = useState<TaskProgress | null>(null);
  const back = useCallback(() => setSelected(null), []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (selected) back();
      else onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selected, back, onClose]);

  return createPortal(
    <div className="fixed inset-0 z-40" role="dialog" aria-modal="true" aria-label={t("tasks.title")}>
      <div className="absolute inset-0 bg-black/50" onClick={onClose} />
      <div className="drawer-panel drawer-panel-right absolute inset-y-0 right-0 flex w-full flex-col border-l border-surface-500 bg-surface-700 shadow-2xl sm:w-[26rem]">
        <div className="flex h-14 shrink-0 items-center gap-2 border-b border-surface-500 px-3">
          {selected && <button type="button" onClick={back} className="icon-btn" aria-label={t("tasks.back")}><ArrowLeft className="h-5 w-5" /></button>}
          <div className="min-w-0 flex-1 px-1">
            <div className="font-semibold text-text-100">{t("tasks.title")}</div>
            <div className="text-2xs text-text-400">{activeCount > 0 ? t("tasks.runningCount", { count: activeCount }) : t("tasks.idle")}</div>
          </div>
          <button type="button" onClick={onClose} className="icon-btn" aria-label={t("tasks.close")}><X className="h-5 w-5" /></button>
        </div>
        {isAdmin && !selected && (
          <div className="border-b border-surface-500 p-2">
            <div className="segmented">
              <button type="button" aria-pressed={mineOnly} className={mineOnly ? "segmented-on" : ""} onClick={() => onMineOnlyChange(true)}>{t("tasks.filterMine")}</button>
              <button type="button" aria-pressed={!mineOnly} className={!mineOnly ? "segmented-on" : ""} onClick={() => onMineOnlyChange(false)}>{t("tasks.filterAll")}</button>
            </div>
          </div>
        )}
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-[env(safe-area-inset-bottom)]">
          {selected
            ? <TaskDetail key={selected.id} initial={selected} />
            : tasks.length === 0
              ? <div className="px-4 py-10 text-center text-sm text-text-500">{t("tasks.empty")}</div>
              : tasks.map((task) => <TaskCard key={task.id} task={task} onOpen={() => setSelected(task)} />)}
        </div>
      </div>
    </div>,
    document.body,
  );
}
