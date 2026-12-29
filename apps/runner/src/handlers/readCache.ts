/**
 * Shares the result of polled reads: concurrent identical reads run once, and
 * a result is reused for a very short time. The dashboard, the lists, the
 * crash watcher and every open browser ask for the same thing within a second.
 *
 * invalidate() must be called around every mutation: a read started before it
 * is never handed to a caller that asks afterwards.
 */
export class ReadCache {
  private entries = new Map<string, { promise: Promise<unknown>; expiresAt: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  get<T>(key: string, ttlMs: number, read: () => Promise<T>): Promise<T> {
    const hit = this.entries.get(key);
    if (hit && hit.expiresAt > this.now()) return hit.promise as Promise<T>;
    if (this.entries.size > 2000) this.prune();
    const entry = { promise: read() as Promise<unknown>, expiresAt: Infinity };
    this.entries.set(key, entry);
    entry.promise.then(
      () => { entry.expiresAt = this.now() + ttlMs; },
      () => { if (this.entries.get(key) === entry) this.entries.delete(key); },
    );
    return entry.promise as Promise<T>;
  }

  invalidate(): void {
    this.entries.clear();
  }

  private prune(): void {
    const t = this.now();
    for (const [key, entry] of this.entries) if (entry.expiresAt <= t) this.entries.delete(key);
  }
}
