import { Fragment, useState, type MouseEvent, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { MoreVertical } from "lucide-react";
import { PowerButtons } from "@/components/PowerButtons";
import { ResourceContextMenu, type ResourceMenuTarget } from "@/components/ResourceContextMenu";
import type { ContextMenuState } from "@/components/ui/ContextMenu";
import { KIND_OF, KindIcon, menuTarget } from "@/components/ui/guest";
import { StateChip } from "@/components/ui/StateChip";
import { useVdmAuth } from "@/hooks/useVdmAuth";
import type { AllResourceRow } from "@/lib/allResources";
import { formatMemoryMb } from "@/lib/format";
import { tr } from "@/lib/i18n";
import { usePhone } from "@/hooks/useMediaQuery";

export interface MachineGroup { key: string; header?: ReactNode; rows: AllResourceRow[] }

/** Machines, one per line: its state, one power button, and everything else in the menu (or a right click). */
export function MachineTable({ groups, showNode }: { groups: MachineGroup[]; showNode: boolean }) {
  const { isAdmin } = useVdmAuth();
  const phone = usePhone();
  const [menu, setMenu] = useState<(ContextMenuState & { resource: ResourceMenuTarget }) | null>(null);
  const columns = showNode ? 6 : 5;
  const open = (x: number, y: number, row: AllResourceRow) => setMenu({ x, y, entries: [], resource: menuTarget(row) });
  const onContextMenu = (event: MouseEvent, row: AllResourceRow) => {
    event.preventDefault();
    event.stopPropagation();
    open(event.clientX, event.clientY, row);
  };

  return (
    <div className="vdm-card overflow-x-auto">
      <table className="vdm-table vdm-table-stack vdm-table-short">
        <thead>
          <tr>
            <th>{tr("Name")}</th>
            {showNode && <th>{tr("Node")}</th>}
            <th>{tr("State")}</th>
            <th>{tr("CPU")}</th>
            <th>{tr("Memory")}</th>
            <th><span className="sr-only">{tr("Actions")}</span></th>
          </tr>
        </thead>
        <tbody>
          {groups.map((group) => (
            <Fragment key={group.key}>
              {group.header && <tr><td data-cell="group" colSpan={columns}>{group.header}</td></tr>}
              {group.rows.map((row) => (
                <tr key={row.key} onContextMenu={(event) => onContextMenu(event, row)}>
                  <td data-cell="title">
                    <Link to={row.href} className="group flex min-w-0 items-center gap-3">
                      <span className="shrink-0 text-text-500"><KindIcon kind={KIND_OF[row.type]} /></span>
                      <span className="min-w-0">
                        <span className="block font-medium text-text-100 [overflow-wrap:anywhere] group-hover:text-accent-blue-light">{row.label}</span>
                        <span className="block text-xs text-text-500 [overflow-wrap:anywhere] sm:max-w-xs sm:truncate">{row.type === "VM" ? tr("Virtual machine") : row.type === "LXC" ? `LXC · ${row.detail}` : `Docker · ${row.detail}`}{showNode && phone ? ` · ${row.nodeDisplayName}` : ""}</span>
                      </span>
                    </Link>
                  </td>
                  {showNode && <td className="max-sm:!hidden" data-label={tr("Node")}><Link to={`/nodes/${encodeURIComponent(row.nodeName)}`} className="text-text-400 hover:text-text-100">{row.nodeDisplayName}</Link></td>}
                  <td><StateChip state={row.state} stale={row.stale} staleSince={row.staleSince} /></td>
                  <td className="tabular-nums text-text-300 max-sm:!hidden">{row.cpus ?? "—"}</td>
                  <td className="whitespace-nowrap tabular-nums text-text-300 max-sm:!hidden">{formatMemoryMb(row.memoryMb)}</td>
                  <td data-cell="actions">
                    <div className="flex items-center gap-1 sm:justify-end">
                      {isAdmin && !row.stale && !phone && <PowerButtons kind={KIND_OF[row.type]} node={row.nodeName} id={row.id} name={row.name} state={row.state} only={1} className="text-xs" />}
                      <button type="button" className="icon-btn" aria-haspopup="menu" aria-label={tr("Actions for {{name}}", { name: row.label })}
                        onClick={(event) => { const box = event.currentTarget.getBoundingClientRect(); open(box.left, box.bottom + 4, row); }}>
                        <MoreVertical className="h-4 w-4" />
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </Fragment>
          ))}
        </tbody>
      </table>
      <ResourceContextMenu menu={menu} onClose={() => setMenu(null)} />
    </div>
  );
}
