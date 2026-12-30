import { Box, Container, Monitor } from "lucide-react";
import type { AllResourceRow } from "@/lib/allResources";
import type { GuestKind } from "@/lib/guestActions";
import type { ResourceMenuTarget } from "@/components/ResourceContextMenu";
import type { NodeStatus } from "@/types/vdm";

export const KIND_OF: Record<AllResourceRow["type"], GuestKind> = { VM: "vm", LXC: "lxc", Docker: "docker" };
const ICONS = { vm: Monitor, lxc: Container, docker: Box };

export function KindIcon({ kind, className = "h-4 w-4" }: { kind: GuestKind; className?: string }) {
  const Icon = ICONS[kind];
  return <Icon className={className} />;
}

/** A stopped machine is a normal state, not an alarm: neutral dot, no red. */
export function StateDot({ state, stale }: { state: string; stale?: boolean }) {
  const s = state.toLowerCase();
  const color = stale ? "bg-surface-400 opacity-50" : s === "running" ? "bg-state-running" : ["paused", "suspended", "frozen"].includes(s) ? "bg-state-paused" : s === "crashed" ? "bg-state-stopped" : "bg-surface-400";
  return <span className={`h-2 w-2 shrink-0 rounded-full ${color}`} title={state} />;
}

export function NodeDot({ status }: { status: NodeStatus }) {
  const color = { online: "bg-state-running", degraded: "bg-state-paused", offline: "bg-state-stopped", unknown: "bg-surface-400" }[status] ?? "bg-surface-400";
  return <span className={`h-2 w-2 shrink-0 rounded-full ${color}`} title={status} />;
}

export function menuTarget(row: AllResourceRow): ResourceMenuTarget {
  return { kind: KIND_OF[row.type], node: row.nodeName, name: row.id, realName: row.name, displayName: row.label, state: row.state, stale: row.stale };
}
