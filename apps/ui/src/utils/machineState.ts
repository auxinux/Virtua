/** Machine states as reported by libvirt, LXC and Docker, in three kinds. */
export function machineStateKind(state: string): "up" | "paused" | "down" {
  const s = (state || "").toLowerCase();
  if (s === "running" || s === "up") return "up";
  if (s === "paused" || s === "frozen" || s === "suspended") return "paused";
  return "down"; // stopped, shut off, exited, created, dead…
}

/** A stopped machine is a normal state, not an alarm: neutral dot, no red. */
export function stateDotClass(state: string): string {
  const kind = machineStateKind(state);
  return kind === "up" ? "bg-state-running" : kind === "paused" ? "bg-state-paused" : "bg-surface-400";
}

export function stateLabelKey(state: string): string {
  const kind = machineStateKind(state);
  return kind === "up" ? "status.running" : kind === "paused" ? "status.paused" : "status.stopped";
}
