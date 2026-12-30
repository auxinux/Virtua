import { useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Select } from "@/components/ui/Select";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/api/client";
import { useConfirm } from "@/hooks/useDialog";
import { useVdmAuth } from "@/hooks/useVdmAuth";
import { TaskStatusPill } from "@/components/ui/TaskStatusPill";
import { PageHeader, Spinner } from "@/components/ui/page";
import { tr, trn } from "@/lib/i18n";
import { taskKindLabel, taskStatusLabel } from "@/lib/labels";
import { Modal } from "@/components/ui/Dialogs";
import type { VdmTask } from "@/types/vdm";
import { formatDateTime } from "@/lib/format";
import { Bar } from "@/components/ui/Meter";

// ── Task detail modal (opened on double-click) ─────────────────────────────
function TaskDetailModal({ task, onClose }: { task: VdmTask; onClose: () => void }) {
  const fields: Array<[string, string | null]> = [
    ["ID", task.id],
    [tr("Type"), taskKindLabel(task.kind)],
    [tr("Label"), task.label],
    [tr("Status"), taskStatusLabel(task.status)],
    [tr("Progress"), `${task.progress}%`],
    [tr("Source node"), task.sourceNode],
    [tr("Target node"), task.targetNode],
    [tr("Resource type"), task.resourceType],
    [tr("Resource"), task.resourceName],
    [tr("Created by"), task.createdBy],
    [tr("Created"), task.createdAt ? formatDateTime(task.createdAt) : null],
    [tr("Updated"), task.updatedAt ? formatDateTime(task.updatedAt) : null],
  ];
  return (
    <Modal open onClose={onClose} maxWidth="max-w-2xl">
        <div className="flex items-center justify-between">
          <h3 className="text-base font-semibold text-vdm-text">{tr("Task detail")}</h3>
          <button className="vdm-btn-ghost" onClick={onClose}>{tr("Close")}</button>
        </div>
        <div className="flex items-center gap-2">
          <TaskStatusPill status={task.status} />
          <span className="text-sm text-vdm-text">{taskKindLabel(task.kind)}</span>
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
            <h4 className="text-xs font-semibold text-vdm-textMuted mb-1">{tr("Message")}</h4>
            <p className="text-sm text-vdm-text whitespace-pre-wrap">{task.message}</p>
          </div>
        )}
        {task.error && (
          <div>
            <h4 className="text-xs font-semibold text-vdm-danger mb-1">{tr("Error")}</h4>
            <pre className="text-sm text-vdm-danger whitespace-pre-wrap break-all bg-vdm-bg rounded p-3 max-h-48 overflow-auto">{task.error}</pre>
          </div>
        )}
        {task.result !== undefined && task.result !== null && (
          <div>
            <h4 className="text-xs font-semibold text-vdm-textMuted mb-1">{tr("Result")}</h4>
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
  // In the address, so that a link (task panel, dashboard) opens one task.
  const [params, setParams] = useSearchParams();
  const selectedId = params.get("id");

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

  const selected = selectedId ? tasksQuery.data?.find((task) => task.id === selectedId) : undefined;
  const kinds = [...new Set((tasksQuery.data ?? []).map((t) => t.kind as string))].filter(Boolean);

  return (
    <div className="space-y-4">
      <PageHeader title={tr("Tasks")} detail={trn(tasks.length, "{{count}} task", "{{count}} tasks")} />

      <div className="flex gap-2 flex-wrap">
        <Select aria-label={tr("Status")} className="vdm-input w-full sm:w-40" value={filterStatus} onChange={(e) => setFilterStatus(e.target.value)}>
          <option value="all">{tr("All statuses")}</option>
          {["pending", "running", "completed", "completed-with-warning", "failed", "recovery-required"].map((s) => <option key={s} value={s}>{taskStatusLabel(s)}</option>)}
        </Select>
        <Select aria-label={tr("Type")} className="vdm-input w-full sm:w-44" value={filterKind} onChange={(e) => setFilterKind(e.target.value)}>
          <option value="all">{tr("All types")}</option>
          {kinds.map((k) => <option key={k} value={k}>{taskKindLabel(k)}</option>)}
        </Select>
      </div>

      <div className="vdm-card overflow-x-auto">
        <table className="vdm-table vdm-table-stack">
          <thead>
            <tr><th>{tr("Type")}</th><th>{tr("Resource")}</th><th>{tr("Status")}</th><th>{tr("Progress")}</th><th>{tr("Started")}</th><th>{tr("Message")}</th></tr>
          </thead>
          <tbody>
            {tasksQuery.isLoading ? (
              <tr><td colSpan={6} className="text-center py-8"><Spinner className="mx-auto h-6 w-6" /></td></tr>
            ) : tasks.length === 0 ? (
              <tr><td colSpan={6} className="text-center py-8 text-vdm-textMuted">{tasksQuery.isError ? <span className="text-vdm-danger">{tasksQuery.error.message}</span> : tr("No tasks found")}</td></tr>
            ) : tasks.map((task) => (
              <tr
                key={task.id}
                className="hover:bg-vdm-bg/40 transition-colors cursor-pointer"
                onClick={() => setParams({ id: task.id })}
              >
                <td data-label={tr("Type")}><span className="pill-gray">{taskKindLabel(task.kind)}</span></td>
                <td data-label={tr("Resource")} className="text-sm">
                  <div className="min-w-0 break-words"><div className="font-medium text-vdm-text">{task.resourceName}</div>
                  {task.sourceNode && <div className="text-xs text-vdm-textMuted/70">{task.sourceNode}{task.targetNode ? ` → ${task.targetNode}` : ""}</div>}</div>
                </td>
                <td data-label={tr("Status")}><TaskStatusPill status={task.status} /></td>
                <td data-label={tr("Progress")} className={task.status === "running" ? "" : "max-sm:!hidden"}>
                  {task.status === "running" ? (
                    <div className="flex items-center gap-2">
                      <Bar percent={task.progress ?? 0} label={tr("Progress")} className="w-24" />
                      <span className="text-xs tabular-nums text-text-300">{task.progress ?? 0}%</span>
                    </div>
                  ) : "—"}
                </td>
                <td data-label={tr("Started")} className="text-xs text-vdm-textMuted whitespace-nowrap">
                  {formatDateTime(task.createdAt)}
                </td>
                <td data-cell="title" className={`text-xs sm:max-w-xs ${task.error || task.message || task.status === "recovery-required" ? "" : "max-sm:!hidden"}`}>
                  <div className="min-w-0">
                    <div className={`sm:truncate max-sm:break-words ${task.error ? "text-vdm-danger" : "text-vdm-textMuted"}`} title={task.error ?? task.message ?? undefined}>{task.error ?? task.message ?? "—"}</div>
                    {isAdmin && task.status === "recovery-required" && (
                      <div className="mt-1 flex flex-wrap gap-1" onClick={(e) => e.stopPropagation()}>
                        {(["completed", "failed"] as const).map((resolution) => (
                          <button key={resolution} className={`${resolution === "failed" ? "vdm-btn-danger" : "vdm-btn-secondary"} text-xs`} disabled={resolveTask.isPending} onClick={async () => {
                            if (await confirm({ title: resolution === "failed" ? tr("Mark this task as failed?") : tr("Mark this task as completed?"), message: tr("The VDM no longer follows it. Check first, on both nodes, which copy of the guest is the good one."), confirmLabel: resolution === "failed" ? tr("Mark as failed") : tr("Mark as completed"), tone: "warning" })) resolveTask.mutate({ id: task.id, resolution });
                          }}>{resolution === "failed" ? tr("Mark as failed") : tr("Mark as completed")}</button>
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

      {selected && <TaskDetailModal task={selected} onClose={() => setParams({}, { replace: true })} />}
      {confirmDialog}
    </div>
  );
}
