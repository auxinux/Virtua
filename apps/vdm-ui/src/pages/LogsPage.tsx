import { useState } from "react";
import { tr, trn } from "@/lib/i18n";
import { Select } from "@/components/ui/Select";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/api/client";
import { useVdmAuth } from "@/hooks/useVdmAuth";
import { useConfirm } from "@/hooks/useDialog";
import { formatLogTs, localTimezoneLabel, type LogEntry, type LogsConfig } from "@/lib/time";
import { logCategoryLabel } from "@/lib/labels";
import { Loading, PageHeader } from "@/components/ui/page";
import { RefreshCw, ScrollText, Trash2 } from "lucide-react";

const LEVELS = ["", "warn", "error"] as const;
const CATEGORIES = ["", "storage", "backup", "migration", "nodes", "system"] as const;

function levelBadgeClass(level: string): string {
  if (level === "error") return "border-vdm-danger/40 bg-vdm-danger/10 text-vdm-danger";
  if (level === "warn") return "border-vdm-warning/40 bg-vdm-warning/10 text-vdm-warning";
  return "border-vdm-border bg-vdm-bg text-vdm-textMuted";
}

export default function LogsPage() {
  const { isAdmin } = useVdmAuth();
  const qc = useQueryClient();
  const { confirm, dialog: confirmDialog } = useConfirm();
  const [level, setLevel] = useState<string>("");
  const [category, setCategory] = useState<string>("");
  const [source, setSource] = useState<string>("");
  const [autoRefresh, setAutoRefresh] = useState(true);

  const logsQuery = useQuery<LogEntry[]>({
    queryKey: ["vdm-logs", level, category, source],
    queryFn: () => {
      const params = new URLSearchParams();
      if (level) params.set("level", level);
      if (category) params.set("category", category);
      if (source) params.set("source", source);
      params.set("limit", "300");
      return api.get(`/api/vdm/logs?${params.toString()}`);
    },
    refetchInterval: autoRefresh ? 15_000 : false,
  });

  const nodesQuery = useQuery<Array<{ name: string; displayName: string }>>({
    queryKey: ["vdm-nodes"],
    queryFn: () => api.get("/api/vdm/nodes"),
    staleTime: 60_000,
  });

  const entries = logsQuery.data ?? [];
  const nodeNames = Array.from(new Set(entries.map((e) => e.source)));
  const hasVdm = nodeNames.includes("vdm");

  const clearLogs = async () => {
    if (await confirm({ title: tr("Empty the whole log?"), message: tr("This cannot be undone."), confirmLabel: tr("Empty the log") })) {
      await api.delete("/api/vdm/logs").then(() => qc.invalidateQueries({ queryKey: ["vdm-logs"] })).catch(() => { /* reported in the banner */ });
    }
  };

  return (
    <div className="space-y-4">
      <PageHeader title={tr("Logs")} detail={tr("Warnings and errors of the VDM and its nodes. Times are local: {{zone}}.", { zone: localTimezoneLabel() })}>
          <label className="flex items-center gap-1.5 text-xs text-vdm-textMuted cursor-pointer">
            <input type="checkbox" className="rounded" checked={autoRefresh} onChange={(e) => setAutoRefresh(e.target.checked)} />
            {tr("Refresh every 15 s")}
          </label>
          <button className="vdm-btn-ghost text-xs" onClick={() => logsQuery.refetch()} disabled={logsQuery.isFetching}>
            <RefreshCw className="h-3.5 w-3.5" />
            {tr("Refresh")}
          </button>
          {isAdmin && (
            <button className="vdm-btn-ghost text-xs" onClick={clearLogs}><Trash2 className="h-3.5 w-3.5" />{tr("Empty the log")}</button>
          )}
      </PageHeader>

      {/* Filters */}
      <div className="flex gap-2 flex-wrap">
        <Select className="vdm-input w-auto" value={level} onChange={(e) => setLevel(e.target.value)}>
          {LEVELS.map((l) => <option key={l} value={l}>{l === "" ? tr("Any level") : l === "warn" ? tr("Warnings") : tr("Errors")}</option>)}
        </Select>
        <Select className="vdm-input w-auto" value={category} onChange={(e) => setCategory(e.target.value)}>
          {CATEGORIES.map((c) => <option key={c} value={c}>{c === "" ? tr("Any category") : logCategoryLabel(c)}</option>)}
        </Select>
        <Select className="vdm-input w-auto" value={source} onChange={(e) => setSource(e.target.value)}>
          <option value="">{tr("Any source")}</option>
          {hasVdm && <option value="vdm">VDM</option>}
          {(nodesQuery.data ?? []).map((n) => <option key={n.name} value={n.name}>{n.displayName || n.name}</option>)}
        </Select>
      </div>

      {/* Table */}
      <div className="vdm-card divide-y divide-vdm-border/50 overflow-hidden">
        {logsQuery.isLoading ? (
          <Loading />
        ) : entries.length === 0 ? (
          <div className="p-10 text-center">
            <ScrollText className="mx-auto h-8 w-8 text-text-500" />
            <p className={`mt-2 text-sm ${logsQuery.isError ? "text-vdm-danger" : "text-vdm-textMuted"}`}>{logsQuery.error?.message ?? tr("No entry: no problem was recorded for these filters.")}</p>
          </div>
        ) : (
          entries.map((e) => (
            <div key={e.id} className="px-3 sm:px-4 py-2.5 flex flex-wrap sm:flex-nowrap items-start gap-x-3 gap-y-1 hover:bg-vdm-bg/30 transition-colors">
              <span className={`mt-0.5 rounded-md border px-1.5 py-0.5 text-[10px] font-semibold flex-shrink-0 ${levelBadgeClass(e.level)}`}>
                {e.level === "error" ? tr("Error") : e.level === "warn" ? tr("Warning") : e.level}
              </span>
              <span className="font-mono text-xs text-vdm-textMuted mt-0.5 flex-shrink-0 sm:w-40">{formatLogTs(e.ts)}</span>
              <span className="rounded-md border border-vdm-border px-1.5 py-0.5 text-[10px] font-medium text-vdm-textMuted flex-shrink-0">{logCategoryLabel(e.category)}</span>
              <span className={`rounded-md border px-1.5 py-0.5 text-[10px] font-medium flex-shrink-0 ${e.source === "vdm" ? "border-vdm-accent/40 bg-vdm-accent/10 text-vdm-accent" : "border-vdm-border bg-vdm-bg text-vdm-text"}`}>
                {e.source === "vdm" ? "VDM" : e.source}
              </span>
              <span className="text-sm text-vdm-text font-mono break-words [overflow-wrap:anywhere] min-w-0 w-full sm:w-auto">{e.message}</span>
            </div>
          ))
        )}
      </div>
      {entries.length > 0 && (
        <p className="text-xs text-vdm-textMuted/70">{trn(entries.length, "{{count}} entry, most recent first", "{{count}} entries, most recent first")}</p>
      )}
      {confirmDialog}
    </div>
  );
}