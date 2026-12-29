import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AuthRequiredError, SetupRequiredError, UnreachableError, errorText, isAbort } from "@/api/errors";
import { shareList, shareValue } from "@/api/share";
import type { VirtuaConnection, VirtuaNode, VirtuaResource, VirtuaTask, VirtuaUser } from "@/types";

export interface Inventory {
  user: VirtuaUser | null;
  connection: VirtuaConnection | null;
  nodes: VirtuaNode[];
  resources: VirtuaResource[];
  tasks: VirtuaTask[];
  hostArch: string | null;
}

/** Where a view (this computer, one Virtua server, one Proxmox) comes from. */
export interface InventorySource {
  /** One per saved server; the last inventory is remembered under it. */
  key: string;
  local: boolean;
  /** `first`: nothing was ever shown for this view. */
  load(options: { signal: AbortSignal; first: boolean; withTasks: boolean }): Promise<Partial<Inventory> & Pick<Inventory, "resources" | "nodes">>;
  /** Tasks known without asking (this device's own operations). */
  knownTasks(): VirtuaTask[];
}

export type InventoryPhase =
  /** Nothing to show yet, first answer awaited. */
  | "loading"
  | "ready"
  /** Nothing to show and the server does not answer: it is being retried. */
  | "offline"
  /** The credentials are no longer accepted. */
  | "login"
  | "setup";

export interface InventoryIssue {
  message: string;
  retryAt: number;
}

export interface InventoryView {
  key: string;
  phase: InventoryPhase;
  data: Inventory;
  /** Set while the server is being retried. */
  issue: InventoryIssue | null;
  /** Why the session or the setup is needed. */
  reason: string | null;
}

const empty: Inventory = { user: null, connection: null, nodes: [], resources: [], tasks: [], hostArch: null };

/** Last known inventory of each view, for an instant way back. */
const remembered = new Map<string, Inventory>();

export function forgetInventory(key: string) {
  remembered.delete(key);
}

function initialView(key: string): InventoryView {
  const known = remembered.get(key);
  return { key, phase: known ? "ready" : "loading", data: known ?? empty, issue: null, reason: null };
}

// ── Time of the last synchronisation ────────────────────────────────────────
// Apart from the inventory: it changes at every poll, and used to re-render
// the whole window for a clock in the header.

let lastSync = "";
const syncListeners = new Set<() => void>();

function setLastSync(value: string) {
  lastSync = value;
  syncListeners.forEach((listener) => listener());
}

export function useLastSync() {
  return useSyncExternalStore(
    (listener) => {
      syncListeners.add(listener);
      return () => {
        syncListeners.delete(listener);
      };
    },
    () => lastSync,
  );
}

// ── Polling ─────────────────────────────────────────────────────────────────

const seconds = (value: number) => value * 1000;
/** How long the fast pace lasts after an action. */
const BOOST = seconds(15);

/** "starting", "creating", "stopping (backup)"… */
function inTransition(resource: VirtuaResource) {
  const state = resource.state.toLowerCase();
  return state.endsWith(")") || (state.endsWith("ing") && state !== "running");
}

export function pollDelay(input: { local: boolean; focused: boolean; busy: boolean; failures: number; unchanged: number; latency: number; retryAfter?: number }) {
  if (input.failures > 0) {
    // 2 s, 4 s, 8 s… up to a minute, never sooner than the server asked.
    return Math.max(input.retryAfter ?? 0, Math.min(seconds(60), seconds(2) * 2 ** Math.min(input.failures - 1, 5)));
  }
  const base = input.busy
    ? seconds(2)
    : !input.focused
      ? seconds(input.local ? 15 : 30)
      : input.local
        ? seconds(5)
        : seconds(input.unchanged >= 5 ? 12 : 6);
  // A slow link or server is not asked again before it had time to breathe.
  return Math.max(base, Math.min(seconds(30), input.latency * 4));
}

/**
 * Keeps one view fresh: a single chain of requests, never two at a time. It
 * stops with the view (its requests are aborted), waits while the window is
 * hidden and slows down while the server does not answer.
 */
class Poller {
  private readonly controller = new AbortController();
  private view: InventoryView;
  private started = 0;
  private finished = 0;
  private failures = 0;
  private unchanged = 0;
  private latency = 0;
  private boostUntil = 0;
  private retryAfter: number | undefined;
  private lastTasks = 0;
  private wake: (() => void) | null = null;
  private waiting: Array<{ cycle: number; done: () => void }> = [];

  constructor(private readonly source: InventorySource, private readonly publish: (view: InventoryView) => void) {
    this.view = initialView(source.key);
  }

  start() {
    window.addEventListener("focus", this.onAttention);
    window.addEventListener("online", this.onAttention);
    document.addEventListener("visibilitychange", this.onAttention);
    window.addEventListener("virtua-tasks-changed", this.onTasks);
    void this.run();
  }

  stop() {
    this.controller.abort();
    window.removeEventListener("focus", this.onAttention);
    window.removeEventListener("online", this.onAttention);
    document.removeEventListener("visibilitychange", this.onAttention);
    window.removeEventListener("virtua-tasks-changed", this.onTasks);
    this.wake?.();
    this.release(Infinity);
  }

  /** Resolves once an inventory asked from now on has arrived (or failed). */
  refresh(): Promise<void> {
    if (this.stopped || this.view.phase === "login" || this.view.phase === "setup") return Promise.resolve();
    this.boostUntil = Date.now() + BOOST;
    const cycle = this.started + 1;
    return new Promise((done) => {
      this.waiting.push({ cycle, done });
      this.wake?.();
    });
  }

  private get stopped() {
    return this.controller.signal.aborted;
  }

  private set(next: Partial<InventoryView>) {
    if (this.stopped) return;
    this.view = { ...this.view, ...next };
    this.publish(this.view);
  }

  private release(cycle: number) {
    const due = this.waiting.filter((waiter) => waiter.cycle <= cycle);
    this.waiting = this.waiting.filter((waiter) => waiter.cycle > cycle);
    due.forEach((waiter) => waiter.done());
  }

  private onAttention = (event: Event) => {
    if (document.hidden) return;
    if (event.type === "visibilitychange" || Date.now() - this.finished > 1500) this.wake?.();
  };

  /** An operation started or ended on this device: show it, look closely. */
  private onTasks = () => {
    this.boostUntil = Date.now() + BOOST;
    this.keep({ ...this.view.data, tasks: this.source.knownTasks() });
    this.wake?.();
  };

  /** Publish what changed, keeping the identity of what did not. */
  private keep(next: Inventory) {
    const before = this.view.data;
    const data: Inventory = {
      user: shareValue(before.user, next.user),
      connection: shareValue(before.connection, next.connection),
      nodes: shareList(before.nodes, next.nodes),
      resources: shareList(before.resources, next.resources),
      tasks: shareList(before.tasks, next.tasks),
      hostArch: next.hostArch,
    };
    const changed = (Object.keys(data) as Array<keyof Inventory>).some((key) => data[key] !== before[key]);
    if (!changed) return false;
    if (this.view.phase === "ready") {
      remembered.set(this.source.key, data);
      this.set({ data });
    } else {
      this.view = { ...this.view, data };
    }
    return true;
  }

  private sleep(ms: number) {
    return new Promise<void>((resolve) => {
      let timer = 0;
      const done = () => {
        window.clearTimeout(timer);
        this.wake = null;
        resolve();
      };
      this.wake = done;
      // Hidden: no timer at all, `visibilitychange` wakes the chain up.
      if (Number.isFinite(ms)) timer = window.setTimeout(done, ms);
    });
  }

  private busy() {
    const { tasks, resources } = this.view.data;
    return Date.now() < this.boostUntil || tasks.some((task) => task.status === "running" || task.status === "queued") || resources.some(inTransition);
  }

  private async run() {
    const { signal } = this.controller;
    while (!this.stopped) {
      const cycle = ++this.started;
      const begun = Date.now();
      const busy = this.busy();
      const withTasks = busy || begun - this.lastTasks > seconds(20);
      try {
        const next = await this.source.load({ signal, first: this.view.phase !== "ready", withTasks });
        if (this.stopped) return;
        if (withTasks) this.lastTasks = begun;
        const ready = this.view.phase === "ready" && !this.view.issue;
        const changed = this.keep({ ...this.view.data, ...next });
        this.unchanged = changed ? 0 : this.unchanged + 1;
        this.failures = 0;
        this.retryAfter = undefined;
        this.latency = Date.now() - begun;
        if (!ready) {
          remembered.set(this.source.key, this.view.data);
          this.set({ phase: "ready", issue: null, reason: null });
        }
        setLastSync(new Date().toISOString());
      } catch (error) {
        if (this.stopped || isAbort(error)) return;
        if (error instanceof AuthRequiredError || error instanceof SetupRequiredError) {
          remembered.delete(this.source.key);
          this.set({ phase: error instanceof AuthRequiredError ? "login" : "setup", reason: error.message, issue: null, data: empty });
          this.release(Infinity);
          return;
        }
        this.failures += 1;
        this.retryAfter = error instanceof UnreachableError ? error.retryAfterMs : undefined;
        const issue = { message: errorText(error, "Inventaire impossible à charger"), retryAt: Date.now() + this.delay() };
        this.set({ phase: this.view.phase === "ready" ? "ready" : "offline", issue });
      }
      this.finished = Date.now();
      this.release(cycle);
      // Asked again while this one was running: its answer may predate the action.
      if (this.waiting.length === 0) await this.sleep(document.hidden ? Infinity : this.delay());
      while (document.hidden && this.waiting.length === 0 && !this.stopped) await this.sleep(Infinity);
    }
  }

  private delay() {
    return pollDelay({
      local: this.source.local,
      focused: document.hasFocus(),
      busy: this.busy(),
      failures: this.failures,
      unchanged: this.unchanged,
      latency: this.latency,
      retryAfter: this.retryAfter,
    });
  }
}

/** The view of `source`, kept fresh as long as it is the one shown. */
export function useInventory(source: InventorySource | null) {
  const [state, setState] = useState<InventoryView | null>(null);
  const poller = useRef<Poller | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!source) return;
    const next = new Poller(source, setState);
    poller.current = next;
    next.start();
    return () => {
      next.stop();
      if (poller.current === next) poller.current = null;
    };
  }, [source, attempt]);

  const key = source?.key ?? null;
  const fallback = useMemo(() => (key ? initialView(key) : null), [key, attempt]);
  // Never one frame of the previous server under the new one's name.
  const view = state && state.key === key ? state : fallback;

  const refresh = useCallback(() => poller.current?.refresh() ?? Promise.resolve(), []);
  /** Start over: after the setup, or a new sign-in to the same server. */
  const restart = useCallback(() => {
    setState(null);
    setAttempt((n) => n + 1);
  }, []);
  return { view, refresh, restart };
}
