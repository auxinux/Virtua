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
  const what = kind === "vm" ? "VM" : "container";
  const where = `${what} ${name} on node ${node}`;
  const current = state.toLowerCase();
  const force: PowerAction | null = kind === "lxc" ? null : {
    action: kind === "vm" ? "forceStop" : "kill", label: kind === "vm" ? "Force Off" : "Kill", tone: "danger",
    confirm: { title: `${kind === "vm" ? "Force off" : "Kill"} ${name}?`, message: `This immediately cuts power to the ${where}. Unsaved data may be lost.` },
  };
  const stop: PowerAction = kind === "vm"
    ? { action: "shutdown", label: "Shutdown", tone: "warning", confirm: { title: `Shut down ${name}?`, message: `The guest system of the ${where} is asked to shut down.` } }
    : { action: "stop", label: "Stop", tone: "warning", confirm: { title: `Stop ${name}?`, message: `The ${where} is stopped.` } };

  if (current === "running") {
    return [
      stop,
      kind === "vm"
        ? { action: "reboot", label: "Reboot", tone: "ghost", confirm: { title: `Reboot ${name}?`, message: `The ${where} restarts.` } }
        : { action: "restart", label: "Restart", tone: "ghost", confirm: { title: `Restart ${name}?`, message: `The ${where} restarts.` } },
      ...(kind === "vm" ? [{ action: "pause", label: "Suspend", tone: "ghost", confirm: { title: `Suspend ${name}?`, message: `The ${where} is frozen until it is resumed.` } } satisfies PowerAction] : []),
      ...(force ? [force] : []),
    ];
  }
  if (["paused", "suspended", "frozen"].includes(current)) {
    // "Start" is refused for a guest that is only paused.
    return [
      { action: kind === "docker" ? "unpause" : "resume", label: "Resume", tone: "success" },
      ...(force ? [force] : [stop]),
    ];
  }
  return [{ action: "start", label: "Start", tone: "success" }];
}
