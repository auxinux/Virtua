import { tr } from "@/lib/i18n";

export type GuestKind = "vm" | "lxc" | "docker";

export interface PowerAction {
  /** Name the VDM accepts for this kind of guest. */
  action: string;
  label: string;
  tone: "success" | "warning" | "danger" | "ghost";
  /** Asked first: everything that stops the guest or cuts a session in it. */
  confirm?: { title: string; message: string };
}

/** Power actions that make sense for a guest in this state, in display order. */
export function powerActions(kind: GuestKind, state: string, name: string, node: string): PowerAction[] {
  const vm = kind === "vm";
  const at = { name, node };
  const current = state.toLowerCase();
  const force: PowerAction | null = kind === "lxc" ? null : {
    action: vm ? "forceStop" : "kill", label: vm ? tr("Force off") : tr("Kill"), tone: "danger",
    confirm: { title: vm ? tr("Force off {{name}}?", at) : tr("Kill {{name}}?", at), message: vm
      ? tr("This immediately cuts power to the VM {{name}} on node {{node}}. Unsaved data may be lost.", at)
      : tr("The processes of the container {{name}} on node {{node}} are killed at once. Unsaved data may be lost.", at) },
  };
  const stop: PowerAction = kind === "vm"
    ? { action: "shutdown", label: tr("Shutdown"), tone: "warning", confirm: { title: tr("Shut down {{name}}?", at), message: tr("The guest system of the VM {{name}} on node {{node}} is asked to shut down.", at) } }
    : { action: "stop", label: tr("Stop"), tone: "warning", confirm: { title: tr("Stop {{name}}?", at), message: tr("The container {{name}} on node {{node}} is stopped.", at) } };

  if (current === "running") {
    return [
      stop,
      kind === "vm"
        ? { action: "reboot", label: tr("Reboot"), tone: "ghost", confirm: { title: tr("Reboot {{name}}?", at), message: tr("The VM {{name}} on node {{node}} restarts.", at) } }
        : { action: "restart", label: tr("Restart"), tone: "ghost", confirm: { title: tr("Restart {{name}}?", at), message: tr("The container {{name}} on node {{node}} restarts.", at) } },
      ...(vm ? [{ action: "pause", label: tr("Suspend"), tone: "ghost", confirm: { title: tr("Suspend {{name}}?", at), message: tr("The VM {{name}} on node {{node}} is frozen until it is resumed.", at) } } satisfies PowerAction] : []),
      ...(force ? [force] : []),
    ];
  }
  if (["paused", "suspended", "frozen"].includes(current)) {
    // "Start" is refused for a guest that is only paused.
    return [
      { action: kind === "docker" ? "unpause" : "resume", label: tr("Resume"), tone: "success" },
      ...(force ? [force] : [stop]),
    ];
  }
  return [{ action: "start", label: tr("Start"), tone: "success" }];
}
