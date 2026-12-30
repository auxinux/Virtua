import type { ReactNode } from "react";
import { Archive, ArrowLeftRight, ChevronDown, Copy, Monitor, MonitorUp, MoreHorizontal, ScrollText, Terminal } from "lucide-react";
import { PowerButtons } from "@/components/PowerButtons";
import { Spinner, PageHeader } from "@/components/ui/page";
import { MenuItem, Popover } from "@/components/ui/Popover";
import { StateChip } from "@/components/ui/StateChip";
import { useNodes } from "@/hooks/useDatacenter";
import { useVdmAuth } from "@/hooks/useVdmAuth";
import type { GuestKind } from "@/lib/guestActions";
import { tr } from "@/lib/i18n";

const ICONS: Record<string, ReactNode> = {
  terminal: <Terminal className="h-4 w-4" />,
  screen: <Monitor className="h-4 w-4" />,
  remote: <MonitorUp className="h-4 w-4" />,
  clone: <Copy className="h-4 w-4" />,
  backup: <Archive className="h-4 w-4" />,
};
export interface GuestAction { label: string; icon: keyof typeof ICONS; onClick: () => void }

/** Top of a machine's page: which one, on which node, in what state, and what can be done with it. */
export function GuestHeader({ kind, node, id, name, label, state, detail, refreshing, consoles, actions, onMigrate, onLogs }: {
  kind: GuestKind;
  node: string;
  id: string;
  name: string;
  label: string;
  state: string;
  detail?: string;
  refreshing: boolean;
  consoles: GuestAction[];
  actions: GuestAction[];
  onMigrate: () => void;
  onLogs: () => void;
}) {
  const { isAdmin } = useVdmAuth();
  const { nodes } = useNodes();
  const off = state.toLowerCase() !== "running";
  const nodeLabel = nodes.find((item) => item.name === node)?.displayName ?? node;
  const items = (list: GuestAction[], close: () => void) => list.map((item) => <MenuItem key={item.label} icon={ICONS[item.icon]} onClick={() => { close(); item.onClick(); }}>{item.label}</MenuItem>);
  return (
    <div className="space-y-4">
      <PageHeader
        parent={{ to: `/nodes/${encodeURIComponent(node)}`, label: nodeLabel }}
        title={label}
        badge={<><StateChip state={state} />{refreshing && <Spinner className="h-3.5 w-3.5" />}</>}
        detail={[kind === "vm" ? tr("Virtual machine") : kind === "lxc" ? "LXC" : "Docker", detail, label !== name && name].filter(Boolean).join(" · ")}
      />
      <div className="flex flex-wrap items-center gap-2">
        {isAdmin && (consoles.length === 1
          ? <button type="button" className="vdm-btn-primary" disabled={off} onClick={consoles[0].onClick}>{ICONS[consoles[0].icon]}{consoles[0].label}</button>
          : off
            ? <button type="button" className="vdm-btn-primary" disabled>{ICONS.terminal}{tr("Console")}</button>
            : (
              <Popover label={tr("Console")} width={270} triggerClassName="vdm-btn-primary" trigger={<>{ICONS.terminal}{tr("Console")}<ChevronDown className="h-3.5 w-3.5" /></>}>
                {(close) => <div className="p-2">{items(consoles, close)}</div>}
              </Popover>
            ))}
        {isAdmin && <PowerButtons kind={kind} node={node} id={id} name={name} state={state} />}
        {isAdmin && <button type="button" className="vdm-btn-secondary" onClick={onMigrate}><ArrowLeftRight className="h-4 w-4" />{tr("Migrate")}</button>}
        {isAdmin ? (
          <Popover label={tr("More actions")} width={230} triggerClassName="vdm-btn-secondary" trigger={<><MoreHorizontal className="h-4 w-4" />{tr("More")}</>}>
            {(close) => <div className="p-2">{items(actions, close)}<MenuItem icon={<ScrollText className="h-4 w-4" />} onClick={() => { close(); onLogs(); }}>{tr("Logs")}</MenuItem></div>}
          </Popover>
        ) : <button type="button" className="vdm-btn-secondary" onClick={onLogs}><ScrollText className="h-4 w-4" />{tr("Logs")}</button>}
      </div>
    </div>
  );
}
