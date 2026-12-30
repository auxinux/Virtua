import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, ChevronRight, Server } from "lucide-react";
import { api } from "@/api/client";
import { TaskLine } from "@/components/Layout/TaskPanel";
import { MountChips } from "@/components/MountChips";
import { NodeDot } from "@/components/ui/guest";
import { MeterBlock, MeterRow, SpaceBar } from "@/components/ui/Meter";
import { Empty, Loading, PageHeader, SectionTitle } from "@/components/ui/page";
import { countUp, datacenterTotals, nodeLoad, useMachines, useStorageOverview, useSummary } from "@/hooks/useDatacenter";
import { useVdmAuth } from "@/hooks/useVdmAuth";
import { formatBytes, formatDateTime, percentOf } from "@/lib/format";
import { tr, trn } from "@/lib/i18n";
import { nodeStatusLabel } from "@/lib/labels";
import { storageTypeLabel } from "@/lib/storage";
import type { VdmStorageOverview, VdmSummary, VdmTask } from "@/types/vdm";

const FULL = 90;
const more = (to: string, label = tr("See all")): ReactNode => <Link to={to} className="text-xs text-text-500 hover:text-accent-blue-light">{label}</Link>;

/** What someone has to look at, and where. */
function attention(summary: VdmSummary | undefined, storage: VdmStorageOverview | undefined, tasks: VdmTask[]): Array<{ key: string; to: string; text: string }> {
  const found: Array<{ key: string; to: string; text: string }> = [];
  for (const { node } of summary?.nodes ?? []) {
    if (node.status !== "online") found.push({ key: `node:${node.name}`, to: `/nodes/${encodeURIComponent(node.name)}`, text: node.status === "offline" ? tr("{{node}} does not answer", { node: node.displayName }) : tr("{{node}} answers irregularly", { node: node.displayName }) });
  }
  for (const node of storage?.nodes ?? []) {
    const full = node.stale ? [] : node.pools.filter((pool) => !pool.shared && (percentOf(pool.usage?.usedBytes, pool.usage?.totalBytes) ?? 0) >= FULL);
    if (full.length) found.push({ key: `disk:${node.name}`, to: "/local-storage", text: tr("{{node}}: disk almost full ({{pools}})", { node: node.displayName, pools: full.map((pool) => pool.name).join(", ") }) });
  }
  for (const share of storage?.shared ?? []) {
    const to = `/storage/${encodeURIComponent(share.name)}`;
    if ((percentOf(share.usage?.usedBytes, share.usage?.totalBytes) ?? 0) >= FULL) found.push({ key: `full:${share.name}`, to, text: tr("{{name}} is almost full", { name: share.displayName }) });
    const missing = share.enabled ? share.mounts.filter((mount) => mount.state === "down" || mount.state === "absent") : [];
    if (missing.length) found.push({ key: `mount:${share.name}`, to, text: tr("{{name}} is not mounted on {{nodes}}", { name: share.displayName, nodes: missing.map((mount) => mount.nodeDisplayName).join(", ") }) });
  }
  const stuck = tasks.filter((task) => task.status === "recovery-required").length;
  if (stuck) found.push({ key: "tasks", to: "/tasks", text: trn(stuck, "{{count}} interrupted task needs a check", "{{count}} interrupted tasks need a check") });
  return found;
}

export default function Dashboard() {
  const { isAdmin } = useVdmAuth();
  const summaryQuery = useSummary();
  const storageQuery = useStorageOverview();
  const machines = useMachines();
  const tasksQuery = useQuery<VdmTask[]>({ queryKey: ["vdm-tasks-recent"], queryFn: () => api.get("/api/vdm/tasks?limit=5"), refetchInterval: 10_000 });

  const summary = summaryQuery.data;
  const storage = storageQuery.data;
  if (summaryQuery.isLoading) return <Loading />;
  if (!summary?.nodes) {
    return (
      <div className="vdm-card"><Empty title={summaryQuery.error?.message ?? tr("Not available")}>
        <button type="button" className="vdm-btn-secondary" onClick={() => void summaryQuery.refetch()}>{tr("Try again")}</button>
      </Empty></div>
    );
  }
  if (summary.nodes.length === 0) {
    return (
      <div className="space-y-4">
        <PageHeader title={tr("Dashboard")} />
        <div className="vdm-card"><Empty icon={<Server className="h-8 w-8" />} title={tr("No nodes registered yet")}>
          {isAdmin && <Link to="/nodes" className="vdm-btn-primary">{tr("Add your first node")}</Link>}
        </Empty></div>
      </div>
    );
  }

  const tasks = tasksQuery.data ?? [];
  const totals = datacenterTotals(summary, storage);
  const online = summary.nodes.filter((item) => item.node.status === "online").length;
  const all = countUp(machines.rows);
  const issues = attention(summary, storage, tasks);
  const shares = storage?.shared ?? [];

  return (
    <div className="space-y-6">
      <PageHeader title={tr("Dashboard")} detail={[
        tr("Nodes online: {{online}} of {{total}}", { online, total: summary.nodes.length }),
        tr("Machines running: {{up}} of {{total}}", all),
      ].join(" · ")} />

      {issues.length > 0 ? (
        <section aria-label={tr("To look at")} className="overflow-hidden rounded-lg border border-vdm-warning/40 bg-vdm-warning/5">
          {issues.map((issue) => (
            <Link key={issue.key} to={issue.to} className="flex items-center gap-3 px-4 py-2.5 text-sm text-text-200 hover:bg-vdm-warning/10">
              <AlertTriangle className="h-4 w-4 shrink-0 text-vdm-warning" />
              <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{issue.text}</span>
              <ChevronRight className="h-4 w-4 shrink-0 text-text-500" />
            </Link>
          ))}
        </section>
      ) : storage && <p className="flex items-center gap-2 text-sm text-text-400"><CheckCircle2 className="h-4 w-4 text-vdm-success" />{tr("Every node answers, and every storage is mounted.")}</p>}

      <section className="vdm-card grid grid-cols-1 gap-x-10 gap-y-5 p-4 sm:grid-cols-3 sm:p-5">
        <MeterBlock label={tr("CPU")} percent={totals.cpu} detail={tr("{{count}} cores", { count: totals.cores })} />
        <MeterBlock label={tr("Memory")} percent={percentOf(totals.memory.usedBytes, totals.memory.totalBytes)} detail={`${formatBytes(totals.memory.usedBytes)} / ${formatBytes(totals.memory.totalBytes)}`} />
        <MeterBlock label={tr("Storage")} percent={percentOf(totals.storage.usedBytes, totals.storage.totalBytes)} detail={`${formatBytes(totals.storage.usedBytes)} / ${formatBytes(totals.storage.totalBytes)}`} />
      </section>

      <section>
        <SectionTitle action={more("/nodes")}>{tr("Nodes")}</SectionTitle>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 2xl:grid-cols-3">
          {summary.nodes.map((item) => {
            const load = nodeLoad(item);
            const local = storage?.nodes?.find((node) => node.name === item.node.name)?.local;
            const { up, total } = countUp(machines.byNode.get(item.node.name));
            return (
              <Link key={item.node.name} to={`/nodes/${encodeURIComponent(item.node.name)}`} className="vdm-card block min-w-0 p-4 transition-colors hover:border-surface-400">
                <div className="flex items-center gap-2.5">
                  <NodeDot status={item.node.status} />
                  <span className="min-w-0 flex-1 truncate font-medium text-text-100">{item.node.displayName}</span>
                  {item.node.status === "online"
                    ? <span className="shrink-0 text-xs tabular-nums text-text-500">{trn(total, "{{up}}/{{count}} machine", "{{up}}/{{count}} machines", { up })}</span>
                    : <span className={item.node.status === "offline" ? "pill-red" : "pill-yellow"}>{nodeStatusLabel(item.node.status)}</span>}
                </div>
                <div className={`mt-4 space-y-2 ${item.stale ? "opacity-50" : ""}`}>
                  <MeterRow label={tr("CPU")} percent={load.cpu} />
                  <MeterRow label={tr("Memory")} percent={load.memory} />
                  <MeterRow label={tr("Disks")} percent={percentOf(local?.usedBytes, local?.totalBytes)} />
                </div>
                {item.stale && <p className="mt-3 text-xs text-text-500">{item.staleSince ? tr("Last figures from {{date}}", { date: formatDateTime(item.staleSince) }) : tr("No answer from this node")}</p>}
              </Link>
            );
          })}
        </div>
      </section>

      <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
        <section className="min-w-0">
          <SectionTitle action={more("/storage")}>{tr("Shared storage")}</SectionTitle>
          <div className="vdm-card divide-y divide-surface-600">
            {storageQuery.isLoading ? <Loading /> : shares.length === 0 ? <Empty title={storageQuery.error?.message ?? tr("No shared storage")} /> : shares.map((share) => (
              <Link key={share.name} to={`/storage/${encodeURIComponent(share.name)}`} className="block space-y-2.5 px-4 py-3.5 hover:bg-surface-600/40">
                <div className="flex items-center gap-2">
                  <span className="min-w-0 truncate text-sm font-medium text-text-100">{share.displayName}</span>
                  <span className="pill-gray">{storageTypeLabel(share.type)}</span>
                </div>
                {share.usage && <SpaceBar usage={share.usage} label={share.displayName} />}
                <MountChips mounts={share.mounts} />
              </Link>
            ))}
          </div>
        </section>
        <section className="min-w-0">
          <SectionTitle action={more("/tasks")}>{tr("Recent tasks")}</SectionTitle>
          <div className="vdm-card divide-y divide-surface-600 overflow-hidden">
            {tasksQuery.isLoading ? <Loading /> : tasks.length === 0 ? <Empty title={tasksQuery.error?.message ?? tr("No tasks yet")} /> : tasks.map((task) => <TaskLine key={task.id} task={task} />)}
          </div>
        </section>
      </div>
    </div>
  );
}
