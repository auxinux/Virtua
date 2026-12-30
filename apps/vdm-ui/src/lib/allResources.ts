import { tr } from "@/lib/i18n";

export interface AllResourceRow {
  key: string;
  type: "VM" | "LXC" | "Docker";
  name: string;
  /** What to show: the operator's display-name override, else `name`. */
  label: string;
  id: string; // resource identifier: VM/LXC name, Docker container id
  state: string;
  nodeName: string;
  nodeDisplayName: string;
  detail: string;
  href: string;
  cpus?: number;
  memoryMb?: number;
  /** Last known state of a node that does not answer. */
  stale?: boolean;
  staleSince?: string;
}

interface VmLike { name: string; displayName?: string; state: string; nodeName: string; nodeDisplayName: string; stale?: boolean; staleSince?: string; vcpus?: number; memoryMb?: number; }
interface LxcLike { name: string; displayName?: string; state: string; nodeName: string; nodeDisplayName: string; stale?: boolean; staleSince?: string; cpus?: number; memoryMb?: number; os?: string; }
interface DockerLike { id: string; name: string; displayName?: string; state: string; nodeName: string; nodeDisplayName: string; image?: string; status?: string; stale?: boolean; staleSince?: string; }

/** Keep `name` the real identifier; only the label reflects the override. */
function labelOf(resource: { name: string; displayName?: string }): string {
  return resource.displayName?.trim() || resource.name;
}

export function buildAllResourceRows(vms: VmLike[], lxc: LxcLike[], docker: DockerLike[]): AllResourceRow[] {
  return [
    ...vms.map((vm): AllResourceRow => ({
      key: `vm:${vm.nodeName}:${vm.name}`,
      type: "VM",
      name: vm.name,
      label: labelOf(vm),
      id: vm.name,
      state: vm.state,
      ...(vm.stale ? { stale: true, staleSince: vm.staleSince } : {}),
      nodeName: vm.nodeName,
      nodeDisplayName: vm.nodeDisplayName,
      detail: tr("Virtual machine"),
      ...(vm.vcpus ? { cpus: vm.vcpus } : {}),
      ...(vm.memoryMb ? { memoryMb: vm.memoryMb } : {}),
      href: `/inventory/vm/${encodeURIComponent(vm.nodeName)}/${encodeURIComponent(vm.name)}`,
    })),
    ...lxc.map((ct): AllResourceRow => ({
      key: `lxc:${ct.nodeName}:${ct.name}`,
      type: "LXC",
      name: ct.name,
      label: labelOf(ct),
      id: ct.name,
      state: ct.state,
      ...(ct.stale ? { stale: true, staleSince: ct.staleSince } : {}),
      nodeName: ct.nodeName,
      nodeDisplayName: ct.nodeDisplayName,
      detail: ct.os || tr("LXC container"),
      ...(ct.cpus ? { cpus: ct.cpus } : {}),
      ...(ct.memoryMb ? { memoryMb: ct.memoryMb } : {}),
      href: `/inventory/lxc/${encodeURIComponent(ct.nodeName)}/${encodeURIComponent(ct.name)}`,
    })),
    ...docker.map((ct): AllResourceRow => ({
      key: `docker:${ct.nodeName}:${ct.id}`,
      type: "Docker",
      name: ct.name,
      label: labelOf(ct),
      id: ct.id,
      state: ct.state,
      ...(ct.stale ? { stale: true, staleSince: ct.staleSince } : {}),
      nodeName: ct.nodeName,
      nodeDisplayName: ct.nodeDisplayName,
      detail: ct.image || tr("Docker container"),
      href: `/inventory/docker/${encodeURIComponent(ct.nodeName)}/${encodeURIComponent(ct.id)}`,
    })),
  ];
}

const byLabel = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** By label, whatever the order the nodes answered in: a row never moves at a refresh. */
export function inFixedOrder(a: AllResourceRow, b: AllResourceRow): number {
  return byLabel.compare(a.label, b.label) || byLabel.compare(a.nodeDisplayName ?? "", b.nodeDisplayName ?? "") || (a.key < b.key ? -1 : 1);
}

export const isUp = (row: Pick<AllResourceRow, "state">) => row.state.toLowerCase() === "running";
