/**
 * In-memory session store with expiry and a size bound.
 *
 * @fastify/session's default MemoryStore never forgets a session: every
 * cookie-less GET /api/auth/csrf created one, so anyone reaching the port could
 * grow the API's memory without limit. Here anonymous sessions (CSRF secret
 * only) live 30 minutes and are evicted first; signed-in sessions live as long
 * as their cookie (8 h) and are only evicted when nothing else is left.
 */

type Callback = (err?: unknown) => void;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- matches @fastify/session CallbackSession
type GetCallback = (err: any, session?: any) => void;

interface Entry {
  session: unknown;
  expires: number;
  authenticated: boolean;
}

export interface BoundedSessionStoreOptions {
  maxSessions: number;
  anonymousTtlMs: number;
  authenticatedTtlMs: number;
  now: () => number;
}

const DEFAULTS: BoundedSessionStoreOptions = {
  maxSessions: 20_000,
  anonymousTtlMs: 30 * 60_000,
  authenticatedTtlMs: 8 * 60 * 60_000,
  now: () => Date.now(),
};

function isAuthenticated(session: unknown): boolean {
  const s = session as { userId?: unknown; pendingMfaUserId?: unknown } | null;
  return !!s && (s.userId !== undefined && s.userId !== null || s.pendingMfaUserId !== undefined && s.pendingMfaUserId !== null);
}

export class BoundedSessionStore {
  private readonly opts: BoundedSessionStoreOptions;
  /** Insertion order = least recently saved first. */
  private readonly entries = new Map<string, Entry>();
  private readonly timer: NodeJS.Timeout | null;

  constructor(opts: Partial<BoundedSessionStoreOptions> = {}) {
    this.opts = { ...DEFAULTS, ...opts };
    this.timer = opts.now ? null : setInterval(() => this.prune(), 5 * 60_000);
    this.timer?.unref?.();
  }

  get size(): number {
    return this.entries.size;
  }

  set(sessionId: string, session: unknown, callback: Callback): void {
    const authenticated = isAuthenticated(session);
    const ttl = authenticated ? this.opts.authenticatedTtlMs : this.opts.anonymousTtlMs;
    this.entries.delete(sessionId);
    this.entries.set(sessionId, { session, expires: this.opts.now() + ttl, authenticated });
    if (this.entries.size > this.opts.maxSessions) this.evict();
    callback();
  }

  get(sessionId: string, callback: GetCallback): void {
    const entry = this.entries.get(sessionId);
    if (!entry) return callback(null, null);
    if (entry.expires <= this.opts.now()) {
      this.entries.delete(sessionId);
      return callback(null, null);
    }
    callback(null, entry.session);
  }

  destroy(sessionId: string, callback: Callback): void {
    this.entries.delete(sessionId);
    callback();
  }

  prune(): void {
    const now = this.opts.now();
    for (const [id, entry] of this.entries) if (entry.expires <= now) this.entries.delete(id);
  }

  private evict(): void {
    this.prune();
    // Anonymous sessions first (oldest first), signed-in ones only as a last resort.
    for (const [id, entry] of this.entries) {
      if (this.entries.size <= this.opts.maxSessions) return;
      if (!entry.authenticated) this.entries.delete(id);
    }
    for (const id of this.entries.keys()) {
      if (this.entries.size <= this.opts.maxSessions) return;
      this.entries.delete(id);
    }
  }
}
