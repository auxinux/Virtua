import { AlertTriangle, Check, Minus } from "lucide-react";
import { tr } from "@/lib/i18n";
import type { VdmStorageMount } from "@/types/vdm";

const LOOK = {
  mounted: { icon: Check, tone: "text-vdm-success", label: tr("mounted") },
  down: { icon: AlertTriangle, tone: "text-vdm-danger", label: tr("not mounted") },
  absent: { icon: AlertTriangle, tone: "text-vdm-warning", label: tr("never mounted") },
  unknown: { icon: Minus, tone: "text-text-500", label: tr("no answer") },
} as const;

export const mountLook = (state: VdmStorageMount["state"]) => LOOK[state];

/** Where a share is mounted, one mark per node. */
export function MountChips({ mounts }: { mounts: VdmStorageMount[] }) {
  return (
    <ul className="flex flex-wrap gap-1.5">
      {mounts.map((mount) => {
        const { icon: Icon, tone, label } = LOOK[mount.state];
        return (
          <li key={mount.node} title={`${mount.nodeDisplayName} : ${label}`} className="inline-flex items-center gap-1.5 rounded border border-surface-500 px-2 py-0.5 text-xs text-text-300">
            <Icon className={`h-3 w-3 ${tone}`} aria-label={label} />{mount.nodeDisplayName}
          </li>
        );
      })}
    </ul>
  );
}
