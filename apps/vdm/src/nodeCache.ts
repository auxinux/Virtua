import { NodeRequestError, type VdmNodeRow } from "./nodeClient.js";

/**
 * Shared, bounded cache of node reads used by every inventory view (web panel
 * and Desktop API).
 *
 * - Concurrent readers of the same path share one request.
 * - A result is reused for a couple of seconds, until something is changed on
 *   the node through the VDM.
 * - When a node does not answer, the last known data is served, marked stale,
 *   instead of making its machines vanish from the panel.
 * - A node that is down is not asked again before a growing delay, and a node
 *   that is merely slow does not hold up the others: one dead node used to
 *   delay the whole inventory by 30 seconds on every refresh.
 */
export interface NodeRead<T> {
  data: T;
  /** True when the data is the last known one, not a current answer. */
  stale: boolean;
  /** When the data was read (epoch ms). */
  at: number;
  error?: string;
}

export interface NodeCacheOptions {
  fetch: (node: VdmNodeRow, path: string, timeoutMs: number) => Promise<unknown>;
  now: () => number;
  ttlMs: number;
  /** How long a reader waits for a slow node before it gets the last known data. */
  slowMs: number;
  timeoutMs: number;
  /** Last known data older than this is not served any more. */
  maxStaleMs: number;
  maxEntriesPerNode: number;
}

interface Entry { data: unknown; at: number; fresh: boolean }
interface NodeState {
  url: string;
  entries: Map<string, Entry>;
  inFlight: Map<string, { promise: Promise<unknown>; generation: number }>;
  /** Bumped by every change: a read started before it is not a fresh answer. */
  generation: number;
  failures: number;
  downUntil: number;
  lastError: Error | null;
}

const DEFAULTS = {
  now: () => Date.now(),
  ttlMs: 2_000,
  slowMs: 2_500,
  timeoutMs: 10_000,
  maxStaleMs: 24 * 60 * 60_000,
  maxEntriesPerNode: 2_000,
};

const BACKOFF_BASE_MS = 5_000;
const BACKOFF_MAX_MS = 60_000;
/** Data of a slow (but answering) node is marked stale past this age. */
const SLOW_STALE_AFTER_MS = 30_000;

/** The node itself could not be reached (as opposed to an error it answered). */
export function isUnreachable(error: unknown): boolean {
  return error instanceof NodeRequestError && (error.failure === "timeout" || error.failure === "network" || error.failure === "tls");
}

export class NodeCache {
  private readonly opts: NodeCacheOptions;
  private readonly nodes = new Map<string, NodeState>();

  constructor(opts: Pick<NodeCacheOptions, "fetch"> & Partial<NodeCacheOptions>) {
    this.opts = { ...DEFAULTS, ...opts };
  }

  private state(node: Pick<VdmNodeRow, "name" | "api_url">): NodeState {
    let state = this.nodes.get(node.name);
    if (!state || state.url !== node.api_url) {
      state = { url: node.api_url, entries: new Map(), inFlight: new Map(), generation: 0, failures: 0, downUntil: 0, lastError: null };
      this.nodes.set(node.name, state);
    }
    return state;
  }

  /** Read a path on a node. Throws only when there is nothing at all to show. */
  async read<T>(node: VdmNodeRow, path: string, opts: { ttlMs?: number; timeoutMs?: number } = {}): Promise<NodeRead<T>> {
    const state = this.state(node);
    const entry = state.entries.get(path);
    const now = this.opts.now();
    if (entry?.fresh && now - entry.at < (opts.ttlMs ?? this.opts.ttlMs)) return { data: entry.data as T, stale: false, at: entry.at };

    const lastKnown = (error?: unknown): NodeRead<T> | null => {
      const known = state.entries.get(path);
      if (!known || this.opts.now() - known.at > this.opts.maxStaleMs) return null;
      return { data: known.data as T, stale: true, at: known.at, ...(error instanceof Error ? { error: error.message } : {}) };
    };

    if (now < state.downUntil) {
      const known = lastKnown(state.lastError);
      if (known) return known;
      throw state.lastError ?? new NodeRequestError("Node unreachable", node.name, "network");
    }

    const request = this.request(node, state, path, opts.timeoutMs ?? this.opts.timeoutMs);
    try {
      if (!lastKnown()) {
        const data = await request;
        return { data: data as T, stale: false, at: this.opts.now() };
      }
      // Something to show already: do not let a slow node hold the page.
      let timer: NodeJS.Timeout | undefined;
      const slow = new Promise<"slow">((resolve) => { timer = setTimeout(() => resolve("slow"), this.opts.slowMs); });
      const outcome = await Promise.race([request.then((data) => ({ data })), slow]).finally(() => clearTimeout(timer));
      if (outcome !== "slow") return { data: outcome.data as T, stale: false, at: this.opts.now() };
      request.catch(() => { /* recorded in the node state */ });
      // Slow is not down: recent data is shown as it is, older data as stale.
      const known = lastKnown(new Error("Node is slow to answer"))!;
      return this.opts.now() - known.at < SLOW_STALE_AFTER_MS ? { data: known.data, stale: false, at: known.at } : known;
    } catch (error) {
      // An error the node answered (401, 404, 500) says nothing about its last
      // known machines either; both cases show them as stale.
      const known = lastKnown(error);
      if (known) return known;
      throw error;
    }
  }

  private request(node: VdmNodeRow, state: NodeState, path: string, timeoutMs: number): Promise<unknown> {
    const running = state.inFlight.get(path);
    if (running && running.generation === state.generation) return running.promise;
    const generation = state.generation;
    const promise = this.opts.fetch(node, path, timeoutMs).then(
      (data) => {
        this.noteReachable(node);
        // Re-inserted last: the map stays ordered by age for the eviction below.
        state.entries.delete(path);
        state.entries.set(path, { data, at: this.opts.now(), fresh: generation === state.generation });
        if (state.entries.size > this.opts.maxEntriesPerNode) state.entries.delete(state.entries.keys().next().value!);
        return data;
      },
      (error: unknown) => {
        if (isUnreachable(error)) this.noteUnreachable(node, error as Error);
        throw error;
      },
    ).finally(() => { if (state.inFlight.get(path)?.promise === promise) state.inFlight.delete(path); });
    state.inFlight.set(path, { promise, generation });
    return promise;
  }

  /** The node answered something: stop skipping it. */
  noteReachable(node: Pick<VdmNodeRow, "name" | "api_url">): void {
    const state = this.state(node);
    state.failures = 0;
    state.downUntil = 0;
    state.lastError = null;
  }

  /** The node did not answer: serve last known data for 5 s, 10 s, 20 s… up to a minute. */
  noteUnreachable(node: Pick<VdmNodeRow, "name" | "api_url">, error: Error): void {
    const state = this.state(node);
    const now = this.opts.now();
    // Parallel requests of one refresh fail together: that is one failure.
    if (now >= state.downUntil) {
      state.failures += 1;
      state.downUntil = now + Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (state.failures - 1));
    }
    state.lastError = error;
  }

  /** Something changed on the node: next reads must ask it again, even if it was silent before. */
  invalidate(nodeName: string): void {
    const state = this.nodes.get(nodeName);
    if (!state) return;
    state.generation += 1;
    state.downUntil = 0;
    for (const entry of state.entries.values()) entry.fresh = false;
  }

  /** Forget a node entirely (removed or disabled). */
  drop(nodeName: string): void {
    this.nodes.delete(nodeName);
  }
}

/** Tag inventory rows with their node, and with their age when the node did not answer. */
export function tagInventory(node: Pick<VdmNodeRow, "name" | "display_name">, read: NodeRead<unknown>): Array<Record<string, unknown>> {
  if (!Array.isArray(read.data)) return [];
  const tags = {
    nodeName: node.name,
    nodeDisplayName: node.display_name ?? node.name,
    ...(read.stale ? { stale: true, staleSince: new Date(read.at).toISOString() } : {}),
  };
  return (read.data as Array<Record<string, unknown>>).map((row) => ({ ...row, ...tags }));
}
