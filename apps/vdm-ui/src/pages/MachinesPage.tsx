import { useState } from "react";
import { Link, NavLink } from "react-router-dom";
import { Layers, List, Monitor, Plus, Search } from "lucide-react";
import { CREATIONS } from "@/components/Layout/navigation";
import { MachineTable, type MachineGroup } from "@/components/MachineTable";
import { NodeDot } from "@/components/ui/guest";
import { Empty, Loading, PageHeader } from "@/components/ui/page";
import { MenuItem, Popover } from "@/components/ui/Popover";
import { Select } from "@/components/ui/Select";
import { useCreate } from "@/hooks/useCreate";
import { countUp, useMachines, useNodes } from "@/hooks/useDatacenter";
import { useVdmAuth } from "@/hooks/useVdmAuth";
import { isUp, type AllResourceRow } from "@/lib/allResources";
import type { GuestKind } from "@/lib/guestActions";
import { tr } from "@/lib/i18n";

const TYPE_OF: Record<GuestKind, AllResourceRow["type"]> = { vm: "VM", lxc: "LXC", docker: "Docker" };
const TABS: Array<{ to: string; label: string; type?: AllResourceRow["type"] }> = [
  { to: "/inventory", label: tr("All") },
  { to: "/vms", label: "VM", type: "VM" },
  { to: "/lxc", label: "LXC", type: "LXC" },
  { to: "/docker", label: "Docker", type: "Docker" },
];
const GROUPED_KEY = "vdm-machines-grouped";

/** The machines of every node, on one page: all of them or one kind. */
export default function MachinesPage({ kind }: { kind?: GuestKind }) {
  const { isAdmin } = useVdmAuth();
  const create = useCreate();
  const { nodes } = useNodes();
  const { rows, isLoading, error } = useMachines();
  const [search, setSearch] = useState("");
  const [node, setNode] = useState("");
  const [power, setPower] = useState<"" | "up" | "down">("");
  const [grouped, setGrouped] = useState(() => localStorage.getItem(GROUPED_KEY) !== "0");

  const type = kind && TYPE_OF[kind];
  const words = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const ofKind = rows.filter((row) => !type || row.type === type);
  const shown = ofKind.filter((row) => {
    if (node && row.nodeName !== node) return false;
    if (power && isUp(row) !== (power === "up")) return false;
    const haystack = `${row.label} ${row.name} ${row.type} ${row.nodeName} ${row.nodeDisplayName} ${row.detail}`.toLowerCase();
    return words.every((word) => haystack.includes(word));
  });

  const groupBy = (byNode: boolean) => { localStorage.setItem(GROUPED_KEY, byNode ? "1" : "0"); setGrouped(byNode); };
  const groups: MachineGroup[] = !grouped ? [{ key: "all", rows: shown }] : (() => {
    const found = new Map<string, AllResourceRow[]>();
    for (const row of shown) found.set(row.nodeName, [...(found.get(row.nodeName) ?? []), row]);
    const known = nodes.filter((item) => found.has(item.name));
    // A machine whose node is not in the list yet is still shown.
    const others = [...found.keys()].filter((name) => !known.some((item) => item.name === name));
    return [...known.map((item) => ({ name: item.name, label: item.displayName, status: item.status })), ...others.map((name) => ({ name, label: found.get(name)![0].nodeDisplayName || name, status: "unknown" as const }))]
      .map((item) => {
        const list = found.get(item.name)!;
        const { up, total } = countUp(list);
        return {
          key: item.name ?? "",
          rows: list,
          header: (
            <Link to={`/nodes/${encodeURIComponent(item.name)}`} className="inline-flex items-center gap-2 hover:text-text-100">
              <NodeDot status={item.status} />
              <span className="font-semibold text-text-200">{item.label}</span>
              <span className="font-normal text-text-500">{tr("{{up}} running out of {{total}}", { up, total })}</span>
            </Link>
          ),
        };
      });
  })();
  const { up, total } = countUp(ofKind);

  return (
    <div className="space-y-4">
      <PageHeader title={tr("Machines")} detail={tr("{{up}} running out of {{total}}", { up, total })}>
        {isAdmin && (kind
          ? <button type="button" className="vdm-btn-primary" onClick={() => create(kind)}><Plus className="h-4 w-4" />{CREATIONS.find((entry) => entry.kind === kind)!.label}</button>
          : (
            <Popover label={tr("Create a machine")} width={230} triggerClassName="vdm-btn-primary" trigger={<><Plus className="h-4 w-4" />{tr("Create")}</>}>
              {(close) => <div className="p-2">{CREATIONS.map((entry) => <MenuItem key={entry.kind} icon={entry.icon} onClick={() => { close(); create(entry.kind); }}>{entry.label}</MenuItem>)}</div>}
            </Popover>
          ))}
      </PageHeader>

      <div className="flex flex-wrap items-center gap-2">
        <nav aria-label={tr("Kind of machine")} className="segmented w-full sm:w-auto">
          {TABS.map((tab) => (
            <NavLink key={tab.to} to={tab.to} end className={({ isActive }) => (isActive ? "segmented-on" : "")}>
              {tab.label}<span className="tabular-nums opacity-60">{tab.type ? rows.filter((row) => row.type === tab.type).length : rows.length}</span>
            </NavLink>
          ))}
        </nav>
        <div className="relative min-w-[10rem] flex-1 sm:max-w-xs">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-text-500" />
          <input className="vdm-input !pl-9" type="search" aria-label={tr("Search machines")} placeholder={tr("Search machines…")} value={search} onChange={(e) => setSearch(e.target.value)} />
        </div>
        {nodes.length > 1 && (
          <Select className="vdm-input !w-auto min-w-[9rem] flex-1 sm:flex-none" aria-label={tr("Node")} value={node} onChange={(e) => setNode(e.target.value)}>
            <option value="">{tr("All nodes")}</option>
            {nodes.map((item) => <option key={item.name} value={item.name}>{item.displayName}</option>)}
          </Select>
        )}
        <Select className="vdm-input !w-auto min-w-[8rem] flex-1 sm:flex-none" aria-label={tr("State")} value={power} onChange={(e) => setPower(e.target.value as typeof power)}>
          <option value="">{tr("Any state")}</option>
          <option value="up">{tr("Running")}</option>
          <option value="down">{tr("Not running")}</option>
        </Select>
        {nodes.length > 1 && (
          <div className="segmented ml-auto max-sm:hidden" role="group" aria-label={tr("Layout")}>
            <button type="button" aria-pressed={grouped} className={grouped ? "segmented-on" : ""} onClick={() => groupBy(true)}><Layers className="h-3.5 w-3.5" />{tr("By node")}</button>
            <button type="button" aria-pressed={!grouped} className={!grouped ? "segmented-on" : ""} onClick={() => groupBy(false)}><List className="h-3.5 w-3.5" />{tr("One list")}</button>
          </div>
        )}
      </div>

      {error && <p role="status" className="text-sm text-vdm-danger [overflow-wrap:anywhere]">{error.message}</p>}
      {isLoading && rows.length === 0 ? <div className="vdm-card"><Loading /></div>
        : shown.length === 0 ? <div className="vdm-card"><Empty icon={<Monitor className="h-8 w-8" />} title={ofKind.length ? tr("No machine matches these filters") : tr("No machines")} /></div>
          : <MachineTable groups={groups} showNode={!grouped} />}
    </div>
  );
}
