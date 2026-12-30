import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "@/api/client";
import { useConfirm } from "@/hooks/useDialog";
import { powerActions, type GuestKind, type PowerAction } from "@/lib/guestActions";

const PATHS: Record<GuestKind, string> = { vm: "vms", lxc: "lxc", docker: "docker" };
const LISTS: Record<GuestKind, string[]> = {
  vm: ["vdm-vms", "vdm-vms-all", "vdm-vm"],
  lxc: ["vdm-lxc", "vdm-lxc-all"],
  docker: ["vdm-docker", "vdm-docker-all"],
};

// Spelled out: Tailwind only keeps the classes it can read.
const TONES: Record<PowerAction["tone"], string> = { success: "vdm-btn-success", warning: "vdm-btn-secondary", ghost: "vdm-btn-secondary", danger: "vdm-btn-danger" };

/** Power buttons of one guest: only what its state allows, one request at a time. */
export function PowerButtons({ kind, node, id, name, state, only, className = "" }: {
  kind: GuestKind;
  node: string;
  /** Key in the API: the name, or the container id for Docker. */
  id: string;
  name: string;
  state: string;
  /** Limit to the first actions where there is little room. */
  only?: number;
  className?: string;
}) {
  const qc = useQueryClient();
  const { confirm, dialog } = useConfirm();
  const run = useMutation({
    mutationFn: (action: string) => api.post(`/api/vdm/${PATHS[kind]}/${encodeURIComponent(node)}/${encodeURIComponent(id)}/action`, { action }),
    // Awaited: the buttons stay off until the lists show the new state.
    onSuccess: () => Promise.all(LISTS[kind].map((key) => qc.invalidateQueries({ queryKey: [key] }))),
  });
  return (
    <>
      {powerActions(kind, state, name, node).slice(0, only).map((item) => (
        <button
          key={item.action}
          className={`${TONES[item.tone]} ${className}`}
          disabled={run.isPending}
          onClick={async () => {
            if (item.confirm && !(await confirm({ ...item.confirm, confirmLabel: item.label, tone: item.tone === "danger" ? "danger" : "warning" }))) return;
            run.mutate(item.action);
          }}
        >
          {run.isPending && run.variables === item.action ? `${item.label}…` : item.label}
        </button>
      ))}
      {dialog}
    </>
  );
}
