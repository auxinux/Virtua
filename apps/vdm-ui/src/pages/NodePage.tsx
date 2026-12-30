import { useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { MoreHorizontal, Monitor } from "lucide-react";
import { MachineTable } from "@/components/MachineTable";
import { NodePools } from "@/components/NodePools";
import { MeterBlock } from "@/components/ui/Meter";
import { Empty, Loading, PageHeader } from "@/components/ui/page";
import { Popover } from "@/components/ui/Popover";
import { Tabs } from "@/components/ui/Tabs";
import { countUp, nodeLoad, useMachines, useNodes, useStorageOverview, useSummary } from "@/hooks/useDatacenter";
import { hasCertificateProblem, useNodeActions } from "@/hooks/useNodeActions";
import { useVdmAuth } from "@/hooks/useVdmAuth";
import { formatBytes, formatDateTime, percentOf } from "@/lib/format";
import { tr } from "@/lib/i18n";
import { nodeStatusLabel } from "@/lib/labels";

type Tab = "machines" | "storage" | "info";
const TABS: Array<[Tab, string]> = [["machines", tr("Machines")], ["storage", tr("Storage")], ["info", tr("Information")]];

function Node({ name }: { name: string }) {
  const navigate = useNavigate();
  const { isAdmin } = useVdmAuth();
  const { nodes, query } = useNodes();
  const { byNode, isLoading } = useMachines();
  const { data: summary } = useSummary();
  const storageQuery = useStorageOverview();
  const actions = useNodeActions(() => navigate("/nodes", { replace: true }));
  const [tab, setTab] = useState<Tab>("machines");

  const node = nodes.find((candidate) => candidate.name === name);
  if (!node) return query.isLoading ? <Loading /> : <Empty title={query.error?.message ?? tr("This node is not registered here")} />;

  const item = summary?.nodes?.find((candidate) => candidate.node.name === name);
  const load = nodeLoad(item);
  const info = item?.systemInfo;
  const stats = item?.systemStats;
  const storage = storageQuery.data?.nodes?.find((candidate) => candidate.name === name);
  const rows = byNode.get(name) ?? [];
  const { up, total } = countUp(rows);
  const facts: Array<[string, string | null | undefined]> = [
    [tr("Internal name"), node.name],
    [tr("Host name"), info?.hostname],
    [tr("Address"), node.apiUrl],
    [tr("Virtua version"), node.virtuaVersion],
    [tr("System"), info?.os],
    [tr("Kernel"), info?.kernel],
    [tr("Processor"), info?.cpuModel],
    [tr("Load average"), stats?.loadAvg?.length ? stats.loadAvg.map((value) => value.toFixed(2)).join(" · ") : null],
    [tr("Response time"), node.latencyMs != null ? `${node.latencyMs} ms` : null],
    [tr("Last seen"), node.lastSeenAt ? formatDateTime(node.lastSeenAt) : null],
    [tr("Pinned certificate (SHA-256)"), node.tlsFingerprint],
    [tr("Notes"), node.notes],
  ];

  return (
    <div className="space-y-5">
      <PageHeader
        parent={{ to: "/nodes", label: tr("Nodes") }}
        title={node.displayName}
        badge={<span className={node.status === "online" ? "pill-green" : node.status === "offline" ? "pill-red" : "pill-yellow"}>{nodeStatusLabel(node.status)}</span>}
        detail={tr("Machines running: {{up}} of {{total}}", { up, total })}
      >
        <Popover label={tr("Actions for {{name}}", { name: node.displayName })} width={250} triggerClassName="vdm-btn-secondary" trigger={<><MoreHorizontal className="h-4 w-4" />{tr("Actions")}</>}>
          {(close) => actions.menu(node, close)}
        </Popover>
      </PageHeader>

      {node.status !== "online" && (
        <div role="status" className="rounded-lg border border-vdm-warning/40 bg-vdm-warning/10 px-4 py-3 text-sm text-text-200">
          <p>{item?.staleSince ? tr("No answer since {{date}}: what follows is its last known state.", { date: formatDateTime(item.staleSince) }) : tr("This node does not answer.")}</p>
          {node.lastError && <p className="mt-1 text-xs text-text-400 [overflow-wrap:anywhere]">{node.lastError}</p>}
          {isAdmin && hasCertificateProblem(node) && <button type="button" className="vdm-btn-warning mt-2 text-xs" onClick={() => void actions.askTrust(node)}>{tr("Trust the certificate")}</button>}
        </div>
      )}
      {node.insecureTransport && <p className="text-xs text-vdm-warning">{tr("The token of this node and the storage passwords cross the network unencrypted. Use an https address.")}</p>}

      <div className="vdm-card grid grid-cols-1 gap-x-8 gap-y-5 p-4 sm:grid-cols-3 sm:p-5">
        <MeterBlock label={tr("CPU")} percent={load.cpu} detail={info?.cpuCores ? tr("{{count}} cores", { count: info.cpuCores }) : undefined} />
        <MeterBlock label={tr("Memory")} percent={load.memory} detail={stats && info ? `${formatBytes(stats.memoryUsedBytes)} / ${formatBytes(info.memoryTotal)}` : undefined} />
        <MeterBlock label={tr("Disks")} percent={percentOf(storage?.local.usedBytes, storage?.local.totalBytes)} detail={storage ? `${formatBytes(storage.local.usedBytes)} / ${formatBytes(storage.local.totalBytes)}` : undefined} />
      </div>

      <Tabs value={tab} onChange={setTab} tabs={TABS} />

      {tab === "machines" && (rows.length
        ? <MachineTable groups={[{ key: name, rows }]} showNode={false} />
        : <div className="vdm-card">{isLoading ? <Loading /> : <Empty icon={<Monitor className="h-8 w-8" />} title={tr("No machines on this node")} />}</div>)}
      {tab === "storage" && (storage ? <NodePools storage={storage} /> : <div className="vdm-card">{storageQuery.isLoading ? <Loading /> : <Empty title={storageQuery.error?.message ?? tr("Not available")} />}</div>)}
      {tab === "info" && (
        <dl className="vdm-card grid grid-cols-1 gap-x-6 gap-y-3 p-4 text-sm sm:grid-cols-[14rem_minmax(0,1fr)] sm:p-5">
          {facts.filter(([, value]) => value).map(([label, value]) => (
            <div key={label} className="contents">
              <dt className="text-text-500 max-sm:-mb-2">{label}</dt>
              <dd className="text-text-200 [overflow-wrap:anywhere]">{value}</dd>
            </div>
          ))}
        </dl>
      )}
      {actions.dialogs}
    </div>
  );
}

export default function NodePage() {
  const { name = "" } = useParams();
  return <Node key={name} name={name} />;
}
