import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/api/client";
import { useConfirm } from "@/hooks/useDialog";
import { useVdmAuth } from "@/hooks/useVdmAuth";
import { Modal } from "@/components/ui/Dialogs";
import type { VdmTask } from "@/types/vdm";

function StatusBadge({ status }: { status: string }) {
  const map: Record<string, string> = {
    pending: "pill-gray", running: "pill-blue", completed: "pill-green",
    failed: "pill-red", cancelled: "pill-gray", "recovery-required": "pill-yellow", "completed-with-warning": "pill-yellow",
  };
  return <span className={map[status] ?? "pill-gray"}>{status}</span>;
}

function ProgressBar({ value }: { value: number }) {
  const color = value === 100 ? "bg-vdm-success" : "bg-vdm-accent";
  return (
    <div className="progress-bar w-24">
      <div className={`h-full rounded-full transition-all ${color}`} style={{ width: `${Math.max(0, Math.min(100, value))}%` }} />
    </div>
  );
}

// ── Task detail modal (opened on double-click) ─────────────────────────────
function TaskDetailModal({ task, onClose }: { task: VdmTask; onClose: () => void }) {
  const fields: Array<[string, string | null]> = [
    ["ID", task.id],
    ["Type", task.kind],
    ["Label", task.label],
    ["Status", task.status],
    ["Progress", `${task.progress}%`],
    ["Source node", task.sourceNode],
    ["Target node", task.targetNode],
    ["Resource type", task.resourceType],
    ["Resource", task.resourceName],
    ["Created by", task.createdBy],
    ["Created", task.createdAt ? new Date(task.createdAt).toLocaleString() : null],
    ["Updated", task.updatedAt ? new Date(task.updatedAt).toLocaleString() : null],
  ];
  return (
    <Modal open onClose={onClose} maxWidth="max-w-2xl">
        <div className="flex items-center justify-between">
          <h3 className="text-base font-semibold text-vdm-text">Task detail</h3>
          <button className="vdm-btn-ghost" onClick={onClose}>Close</button>
        </div>
        <div className="flex items-center gap-2">
          <StatusBadge status={task.status} />
          <span className="text-sm text-vdm-text capitalize">{task.kind}</span>
          <span className="text-sm text-vdm-textMuted">— {task.resourceName}</span>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-2">
          {fields.map(([k, v]) => (
            <div key={k} className="flex flex-col">
              <span className="text-xs text-vdm-textMuted">{k}</span>
              <span className="text-sm text-vdm-text break-all">{v ?? "—"}</span>
            </div>
          ))}
        </div>
        {task.message && (
          <div>
            <h4 className="text-xs font-semibold uppercase tracking-wider text-vdm-textMuted mb-1">Message</h4>
            <p className="text-sm text-vdm-text whitespace-pre-wrap">{task.message}</p>
          </div>
        )}
        {task.error && (
          <div>
            <h4 className="text-xs font-semibold uppercase tracking-wider text-vdm-danger mb-1">Error</h4>
            <pre className="text-sm text-vdm-danger whitespace-pre-wrap break-all bg-vdm-bg rounded p-3 max-h-48 overflow-auto">{task.error}</pre>
          </div>
        )}
        {task.result !== undefined && task.result !== null && (
          <div>
            <h4 className="text-xs font-semibold uppercase tracking-wider text-vdm-textMuted mb-1">Result</h4>
            <pre className="text-xs text-vdm-textMuted whitespace-pre-wrap break-all bg-vdm-bg rounded p-3 max-h-48 overflow-auto">{JSON.stringify(task.result, null, 2)}</pre>
          </div>
        )}
    </Modal>
  );
}

export default function TasksPage() {
  const { isAdmin } = useVdmAuth();
  const queryClient = useQueryClient();
  const { confirm, dialog: confirmDialog } = useConfirm();
  const [filterStatus, setFilterStatus] = useState("all");
  const [filterKind, setFilterKind] = useState("all");
  const [selectedTask, setSelectedTask] = useState<VdmTask | null>(null);

  const tasksQuery = useQuery<VdmTask[]>({
    queryKey: ["vdm-tasks"],
    queryFn: () => api.get("/api/vdm/tasks"),
    // Fast while something runs; useTaskActivity announces the end of a task anyway.
    refetchInterval: (query) => (query.state.data?.some((t) => t.status === "running" || t.status === "pending") ? 5_000 : 15_000),
  });
  const resolveTask = useMutation({
    mutationFn: ({ id, resolution }: { id: string; resolution: "completed" | "failed" }) => api.post(`/api/vdm/tasks/${encodeURIComponent(id)}/resolve`, { resolution }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["vdm-tasks"] }),
  });

  const tasks = (tasksQuery.data ?? []).filter((t) => {
    if (filterStatus !== "all" && t.status !== filterStatus) return false;
    if (filterKind !== "all" && (t.kind as string) !== filterKind) return false;
    return true;
  });

  const kinds = [...new Set((tasksQuery.data ?? []).map((t) => t.kind as string))].filter(Boolean);

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-lg font-semibold text-vdm-text">Tasks</h1>
          <p className="text-sm text-vdm-textMuted">{tasks.length} task{tasks.length !== 1 ? "s" : ""} · select a row for full details</p>
        </div>
        {tasksQuery.isFetching && (
          <div className="w-4 h-4 border-2 border-vdm-accent border-t-transparent rounded-full animate-spin" />
        )}
      </div>

      <div className="flex gap-2 flex-wrap">
        <select aria-label="Status" className="vdm-input w-full sm:w-40" value={filterStatus} onChange={(e) => setFilterStatus(e.target.value)}>
          <option value="all">All statuses</option>
          <option value="pending">Pending</option>
          <option value="running">Running</option>
          <option value="completed">Completed</option>
          <option value="completed-with-warning">Completed with warning</option>
          <option value="failed">Failed</option>
          <option value="recovery-required">Recovery required</option>
        </select>
        <select aria-label="Type" className="vdm-input w-full sm:w-44" value={filterKind} onChange={(e) => setFilterKind(e.target.value)}>
          <option value="all">All types</option>
          {kinds.map((k) => <option key={k} value={k}>{k}</option>)}
        </select>
      </div>

      <div className="vdm-card overflow-x-auto">
        <table className="vdm-table vdm-table-stack">
          <thead>
            <tr><th>ID</th><th>Type</th><th>Resource</th><th>Status</th><th>Progress</th><th>Started</th><th>Message</th></tr>
          </thead>
          <tbody>
            {tasksQuery.isLoading ? (
              <tr><td colSpan={7} className="text-center py-8"><div className="w-6 h-6 border-2 border-vdm-accent border-t-transparent rounded-full animate-spin mx-auto" /></td></tr>
            ) : tasks.length === 0 ? (
              <tr><td colSpan={7} className="text-center py-8 text-vdm-textMuted">{tasksQuery.isError ? <span className="text-vdm-danger">{tasksQuery.error.message}</span> : "No tasks found"}</td></tr>
            ) : tasks.map((task) => (
              <tr
                key={task.id}
                className="hover:bg-vdm-bg/40 transition-colors cursor-pointer"
                onClick={() => setSelectedTask(task)}
              >
                <td data-label="ID" className="font-mono text-xs text-vdm-textMuted max-sm:hidden">{task.id.slice(0, 8)}…</td>
                <td data-label="Type"><span className="pill-gray capitalize">{task.kind}</span></td>
                <td data-label="Resource" className="text-sm">
                  <div className="min-w-0 break-words"><div className="font-medium text-vdm-text">{task.resourceName}</div>
                  {task.sourceNode && <div className="text-xs text-vdm-textMuted/70">{task.sourceNode}{task.targetNode ? ` → ${task.targetNode}` : ""}</div>}</div>
                </td>
                <td data-label="Status"><StatusBadge status={task.status} /></td>
                <td data-label="Progress" className={task.status === "running" ? "" : "max-sm:hidden"}>
                  {task.status === "running" || task.status === "completed" ? (
                    <div className="flex items-center gap-2">
                      <ProgressBar value={task.progress ?? 0} />
                      <span className="text-xs text-vdm-textMuted">{task.progress ?? 0}%</span>
                    </div>
                  ) : "—"}
                </td>
                <td data-label="Started" className="text-xs text-vdm-textMuted whitespace-nowrap">
                  {task.createdAt ? new Date(task.createdAt).toLocaleString() : "—"}
                </td>
                <td data-cell="title" className="text-xs sm:max-w-48">
                  <div className="min-w-0">
                    <div className={`sm:truncate max-sm:break-words ${task.error ? "text-vdm-danger" : "text-vdm-textMuted"}`} title={task.error ?? task.message ?? undefined}>{task.error ?? task.message ?? "—"}</div>
                    {isAdmin && task.status === "recovery-required" && (
                      <div className="mt-1 flex gap-1" onClick={(e) => e.stopPropagation()}>
                        {(["completed", "failed"] as const).map((resolution) => (
                          <button key={resolution} className={`${resolution === "failed" ? "vdm-btn-danger" : "vdm-btn-ghost"} text-[10px]`} disabled={resolveTask.isPending} onClick={async () => {
                            if (await confirm({ title: `Mark this task ${resolution}?`, message: "The VDM no longer follows it. Check first, on both nodes, which copy of the guest is the good one.", confirmLabel: `Mark ${resolution}`, tone: "warning" })) resolveTask.mutate({ id: task.id, resolution });
                          }}>Mark {resolution}</button>
                        ))}
                      </div>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {selectedTask && <TaskDetailModal task={tasksQuery.data?.find((t) => t.id === selectedTask.id) ?? selectedTask} onClose={() => setSelectedTask(null)} />}
      {confirmDialog}
    </div>
  );
}
