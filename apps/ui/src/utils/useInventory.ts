import { useEffect, useMemo } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { DockerContainer, LxcContainer, QemuVm } from "@auxinux/shared";
import { apiGet } from "../api/client";
import { useAuth, type AuthCapabilities } from "./useAuth";

const REFRESH_MS = 10_000;

/** Same container, whether ids are given in full or cut to 12 characters. */
export function sameDockerId(a: string, b: string) {
  return a === b || a.startsWith(b.slice(0, 12)) || b.startsWith(a.slice(0, 12));
}

const byLabel = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
/** By name: the host lists running machines first, and rows moved at every start or stop. */
const sorted = <T extends { name: string; displayName?: string }>(rows: T[]) =>
  [...rows].sort((a, b) => byLabel.compare(a.displayName || a.name, b.displayName || b.name) || byLabel.compare(a.name, b.name));

/**
 * Machine lists, shared by the sidebar, the search palette, the list pages and
 * the console: one query key per kind, so one poll whatever is on screen.
 */
export const machineQueries = {
  vms: { queryKey: ["vms", "list"], queryFn: () => apiGet<QemuVm[]>("/api/vms").then(sorted), refetchInterval: REFRESH_MS },
  lxc: { queryKey: ["lxc", "list"], queryFn: () => apiGet<LxcContainer[]>("/api/lxc").then(sorted), refetchInterval: REFRESH_MS },
  docker: { queryKey: ["docker", "list"], queryFn: () => apiGet<DockerContainer[]>("/api/docker/containers").then(sorted), refetchInterval: REFRESH_MS },
} as const;

function assigned(capabilities: AuthCapabilities | undefined) {
  return {
    all: capabilities?.role === "ADMIN",
    vms: new Set(capabilities?.resources.vms.map((r) => r.name)),
    lxc: new Set(capabilities?.resources.lxc.map((r) => r.name)),
    docker: capabilities?.resources.docker.map((r) => r.id) ?? [],
  };
}

/** Machines the account may see. The API filters too; this keeps lists tight. */
export function useInventory() {
  const { capabilities } = useAuth();
  const sections = capabilities?.sections;
  const vms = useQuery({ ...machineQueries.vms, enabled: !!sections?.vms });
  const lxc = useQuery({ ...machineQueries.lxc, enabled: !!sections?.lxc });
  const docker = useQuery({ ...machineQueries.docker, enabled: !!sections?.docker });

  // The API lists a machine the rights read earlier do not have: it was just
  // created, renamed or shared. Read them again, once per change.
  const qc = useQueryClient();
  const unknown = useMemo(() => {
    const mine = assigned(capabilities);
    if (!capabilities || mine.all) return "";
    return [
      ...(vms.data ?? []).filter((vm) => !mine.vms.has(vm.name)).map((vm) => vm.name),
      ...(lxc.data ?? []).filter((ct) => !mine.lxc.has(ct.name)).map((ct) => ct.name),
      ...(docker.data ?? []).filter((ct) => !mine.docker.some((id) => sameDockerId(id, ct.id))).map((ct) => ct.id),
    ].join(" ");
  }, [capabilities, vms.data, lxc.data, docker.data]);
  useEffect(() => {
    if (unknown) void qc.invalidateQueries({ queryKey: ["auth", "capabilities"] });
  }, [qc, unknown]);

  return useMemo(() => {
    const mine = assigned(capabilities);
    return {
      vms: (vms.data ?? []).filter((vm) => mine.all || mine.vms.has(vm.name)),
      lxc: (lxc.data ?? []).filter((ct) => mine.all || mine.lxc.has(ct.name)),
      docker: (docker.data ?? []).filter((ct) => mine.all || mine.docker.some((id) => sameDockerId(id, ct.id))),
    };
  }, [capabilities, vms.data, lxc.data, docker.data]);
}
