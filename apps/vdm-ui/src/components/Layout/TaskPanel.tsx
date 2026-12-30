import { useEffect } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { X } from "lucide-react";
import { api } from "@/api/client";
import { TaskStatusPill } from "@/components/ui/TaskStatusPill";
import { Empty, Loading } from "@/components/ui/page";
import { tr, trn } from "@/lib/i18n";
import type { VdmTask } from "@/types/vdm";
import { formatDateTime } from "@/lib/format";

export const isActiveTask = (task: Pick<VdmTask, "status">) => task.status === "running" || task.status === "pending";

export function TaskLine({ task, onOpen }: { task: VdmTask; onOpen?: () => void }) {
  const route = [task.sourceNode, task.targetNode].filter(Boolean).join(" → ");
  const note = task.error || (isActiveTask(task) ? task.message : null);
  return (
    <Link to={`/tasks?id=${encodeURIComponent(task.id)}`} onClick={onOpen} className="block px-4 py-3 hover:bg-surface-600/50">
      <div className="flex items-start gap-3">
        <span className="min-w-0 flex-1 text-sm font-medium text-text-100 [overflow-wrap:anywhere]">{task.label}</span>
        <TaskStatusPill status={task.status} />
      </div>
      {note && <div className={`mt-1 line-clamp-2 text-xs [overflow-wrap:anywhere] ${task.error ? "text-vdm-danger" : "text-text-400"}`}>{note}</div>}
      {isActiveTask(task) && (
        <div className="mt-2 flex items-center gap-2">
          <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-surface-500"><div className="h-full bg-accent-blue transition-[width]" style={{ width: `${Math.max(2, Math.min(100, task.progress ?? 0))}%` }} /></div>
          <span className="text-2xs tabular-nums text-text-400">{task.progress ?? 0}%</span>
        </div>
      )}
      <div className="mt-1.5 flex gap-2 text-2xs text-text-500">
        <span>{formatDateTime(task.updatedAt)}</span>
        {route && <span className="truncate">{route}</span>}
      </div>
    </Link>
  );
}

/** Tasks of the datacenter, in a panel over the right edge (full width on a phone). */
export function TaskPanel({ activeCount, onClose }: { activeCount: number; onClose: () => void }) {
  const { data, isLoading, error } = useQuery<VdmTask[]>({
    queryKey: ["vdm-tasks-recent", "panel"],
    queryFn: () => api.get("/api/vdm/tasks?limit=40"),
    refetchInterval: (query) => (query.state.data?.some(isActiveTask) ? 2_000 : 10_000),
  });
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  // What runs first, then the most recent.
  const tasks = [...(data ?? [])].sort((a, b) => Number(isActiveTask(b)) - Number(isActiveTask(a)));

  return createPortal(
    <div className="fixed inset-0 z-40" role="dialog" aria-modal="true" aria-label={tr("Tasks")}>
      <div className="absolute inset-0 bg-black/50" onClick={onClose} />
      <div className="drawer-panel drawer-panel-right absolute inset-y-0 right-0 flex w-full flex-col border-l border-surface-500 bg-surface-700 shadow-2xl sm:w-[26rem]">
        <div className="flex h-14 shrink-0 items-center gap-2 border-b border-surface-500 px-3">
          <div className="min-w-0 flex-1 px-1">
            <div className="font-semibold text-text-100">{tr("Tasks")}</div>
            <div className="text-2xs text-text-400">{activeCount > 0 ? trn(activeCount, "{{count}} task running", "{{count}} tasks running") : tr("Nothing running")}</div>
          </div>
          <Link to="/tasks" onClick={onClose} className="vdm-btn-ghost text-xs">{tr("See all")}</Link>
          <button type="button" onClick={onClose} className="icon-btn" aria-label={tr("Close")}><X className="h-5 w-5" /></button>
        </div>
        <div className="min-h-0 flex-1 divide-y divide-surface-600 overflow-y-auto overscroll-contain pb-[env(safe-area-inset-bottom)]">
          {isLoading ? <Loading /> : tasks.length === 0 ? <Empty title={error?.message ?? tr("No tasks yet")} /> : tasks.map((task) => <TaskLine key={task.id} task={task} onOpen={onClose} />)}
        </div>
      </div>
    </div>,
    document.body,
  );
}
