import { Link } from "react-router-dom";
import { NodePools } from "@/components/NodePools";
import { NodeDot } from "@/components/ui/guest";
import { SpaceBar } from "@/components/ui/Meter";
import { Empty, Loading, PageHeader } from "@/components/ui/page";
import { useStorageOverview } from "@/hooks/useDatacenter";
import { formatBytes } from "@/lib/format";
import { tr } from "@/lib/i18n";

/** The disks each node keeps for itself. */
export default function LocalStoragePage() {
  const { data, isLoading, error } = useStorageOverview();
  const nodes = data?.nodes ?? [];
  const free = nodes.filter((node) => !node.stale).reduce((sum, node) => sum + node.local.freeBytes, 0);
  return (
    <div className="space-y-6">
      <PageHeader title={tr("Node disks")} detail={nodes.length ? tr("{{space}} free over the nodes that answer", { space: formatBytes(free) }) : undefined} />
      {isLoading ? <div className="vdm-card"><Loading /></div> : nodes.length === 0 ? <div className="vdm-card"><Empty title={error?.message ?? tr("No nodes registered yet")} /></div> : nodes.map((node) => (
        <section key={node.name}>
          <div className="mb-2.5 flex flex-wrap items-center gap-x-4 gap-y-2">
            <Link to={`/nodes/${encodeURIComponent(node.name)}`} className="flex items-center gap-2 text-sm font-semibold text-text-200 hover:text-text-100"><NodeDot status={node.status} />{node.displayName}</Link>
            {node.stale && <span className="pill-yellow">{tr("last known state")}</span>}
            {node.local.totalBytes > 0 && <div className="ml-auto w-full sm:w-64"><SpaceBar usage={node.local} label={node.displayName} /></div>}
          </div>
          <NodePools storage={node} withoutShared />
        </section>
      ))}
    </div>
  );
}
