import { Trash2 } from "lucide-react";
import { Empty, Loading } from "@/components/ui/page";
import { formatBytes, formatDateTime } from "@/lib/format";
import { tr } from "@/lib/i18n";
import { contentTypeLabel } from "@/lib/storage";
import type { VdmStorageContentItem } from "@/types/vdm";

const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** Files of a storage, always in the order of their names. */
export function StorageFiles({ items, isLoading, error, onDelete, deleting }: {
  items: VdmStorageContentItem[] | undefined;
  isLoading: boolean;
  error: Error | null;
  /** Absent for a read-only account, or where files cannot be deleted from here. */
  onDelete?: (item: VdmStorageContentItem) => void;
  deleting?: boolean;
}) {
  if (isLoading) return <Loading />;
  if (!items?.length) return <Empty title={error?.message ?? tr("No files in this storage")} />;
  return (
    <div className="overflow-x-auto">
      <table className="vdm-table vdm-table-stack">
        <thead><tr><th>{tr("Name")}</th><th>{tr("Type")}</th><th>{tr("Size")}</th><th>{tr("Used by")}</th><th>{tr("Modified")}</th>{onDelete && <th />}</tr></thead>
        <tbody>
          {[...items].sort((a, b) => byName.compare(a.name, b.name) || byName.compare(a.path, b.path)).map((item) => (
            <tr key={item.path}>
              <td data-cell="title" className="font-mono text-xs text-text-100 max-sm:break-all sm:max-w-xs sm:truncate" title={item.path}>{item.name}</td>
              <td data-label={tr("Type")}><span className="pill-gray">{contentTypeLabel(item.type)}</span></td>
              <td data-label={tr("Size")} className="whitespace-nowrap tabular-nums text-text-300">{formatBytes(item.size)}</td>
              <td data-label={tr("Used by")} className="text-text-400">{item.linkedResourceName ?? item.relation ?? "—"}</td>
              <td data-label={tr("Modified")} className="whitespace-nowrap text-xs text-text-500">{formatDateTime(item.createdAt)}</td>
              {onDelete && (
                <td data-cell="actions" className="text-right">
                  {item.deletable !== false && <button type="button" className="icon-btn hover:!text-vdm-danger" disabled={deleting} aria-label={tr("Delete {{name}}", { name: item.name })} onClick={() => onDelete(item)}><Trash2 className="h-4 w-4" /></button>}
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
