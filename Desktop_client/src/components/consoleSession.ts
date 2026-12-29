import { AuthRequiredError } from "@/api/errors";
import { localVirtua } from "@/api/localVirtua";
import { proxmoxClient } from "@/api/proxmoxClient";
import { virtuaClient } from "@/api/virtuaClient";
import type { ConsoleMode, DesktopConsoleTicketResponse, VirtuaResource } from "@/types";

export function fetchConsoleTicket(resource: VirtuaResource, mode: ConsoleMode): Promise<DesktopConsoleTicketResponse> {
  if (resource.source === "proxmox") return proxmoxClient.getConsoleTicket(resource, mode);
  return resource.source === "local"
    ? localVirtua.getConsoleTicket(resource.id, mode)
    : virtuaClient.getConsoleTicket(resource.id, mode);
}

/** No console to open: asking for one only fails, over and over. */
export function isStoppedState(state: string) {
  return ["stopped", "stop", "inactive", "shutoff", "shut off", "down", "exited"].includes(state.toLowerCase());
}

/** A session that lasted this long was a good one: the next loss starts over. */
const SETTLED = 10_000;

/**
 * When to reopen a console that was lost: 1 s, 2 s, 4 s… then the user's
 * call. Counted per loss, so a session that keeps dying right after it
 * opened (two clients evicting each other) does not go on for ever.
 */
export class Reconnection {
  private attempts = 0;
  private openedAt = 0;
  private timer = 0;

  constructor(private readonly reopen: () => void, private readonly limit = 7) {}

  opened() {
    this.openedAt = Date.now();
  }

  /** The delay before the next try, or null when it is no longer worth it. */
  lost(error?: unknown): number | null {
    window.clearTimeout(this.timer);
    if (this.openedAt && Date.now() - this.openedAt > SETTLED) this.attempts = 0;
    this.openedAt = 0;
    if (error instanceof AuthRequiredError || this.attempts >= this.limit) return null;
    const delay = Math.min(15_000, 1000 * 2 ** this.attempts);
    this.attempts += 1;
    this.timer = window.setTimeout(this.reopen, delay);
    return delay;
  }

  cancel() {
    window.clearTimeout(this.timer);
  }
}
