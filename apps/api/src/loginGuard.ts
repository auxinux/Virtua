/**
 * Failed-login bookkeeping for the web UI and Virtua Desktop.
 *
 * Lockouts are per (account, source address): too many wrong passwords from
 * one address lock THAT address out of THAT account for a while. A former
 * account-wide lock let anyone on the Internet lock the real admin out of a
 * remote-only server just by mistyping their username's password on purpose.
 *
 * Failures are also counted per address (any account): past the configured
 * threshold the host firewall closes the web ports to that address only
 * (evidence ban, scope "web") — SSH stays reachable for it.
 */

export interface LoginGuardOptions {
  /** Failed attempts for one (account, address) before a temporary lock. */
  pairThreshold: number;
  pairWindowMs: number;
  lockMs: number;
  /** Window for the per-address count used for firewall web bans. */
  addressWindowMs: number;
  /** Bound on tracked keys (memory). */
  maxEntries: number;
}

const DEFAULTS: LoginGuardOptions = {
  pairThreshold: 10,
  pairWindowMs: 60 * 60_000,
  lockMs: 15 * 60_000,
  addressWindowMs: 60 * 60_000,
  maxEntries: 20_000,
};

interface Counter {
  count: number;
  windowStart: number;
  lockedUntil: number;
}

export class LoginGuard {
  private readonly opts: LoginGuardOptions;
  private readonly pairs = new Map<string, Counter>();
  private readonly addresses = new Map<string, Counter>();

  constructor(opts: Partial<LoginGuardOptions> = {}) {
    this.opts = { ...DEFAULTS, ...opts };
  }

  private static pairKey(username: string, address: string) {
    return `${username}\u0000${address}`;
  }

  /** Seconds this address must wait before trying this account again (0 = allowed). */
  lockedFor(username: string, address: string, now = Date.now()): number {
    const entry = this.pairs.get(LoginGuard.pairKey(username, address));
    if (!entry || entry.lockedUntil <= now) return 0;
    return Math.ceil((entry.lockedUntil - now) / 1000);
  }

  /**
   * Record a failed attempt. `addressThreshold` is the per-address count that
   * triggers a firewall web ban (0 = never): `banAddress` is true exactly once
   * when it is reached.
   */
  recordFailure(username: string, address: string, addressThreshold: number, now = Date.now()): { locked: boolean; banAddress: boolean } {
    const pair = this.bump(this.pairs, LoginGuard.pairKey(username, address), this.opts.pairWindowMs, now);
    let locked = false;
    if (pair.count >= this.opts.pairThreshold) {
      pair.lockedUntil = now + this.opts.lockMs;
      pair.count = 0;
      pair.windowStart = now;
      locked = true;
    }
    let banAddress = false;
    const addr = this.bump(this.addresses, address, this.opts.addressWindowMs, now);
    if (addressThreshold > 0 && addr.count >= addressThreshold) {
      banAddress = true;
      this.addresses.delete(address);
    }
    return { locked, banAddress };
  }

  /** A successful login from `address` clears its counters (lock included). */
  recordSuccess(username: string, address: string): void {
    this.pairs.delete(LoginGuard.pairKey(username, address));
    this.addresses.delete(address);
  }

  /** Admin reset of an account: lift every lock on it. */
  clearAccount(username: string): void {
    const prefix = `${username}\u0000`;
    for (const key of [...this.pairs.keys()]) if (key.startsWith(prefix)) this.pairs.delete(key);
  }

  private bump(map: Map<string, Counter>, key: string, windowMs: number, now: number): Counter {
    let entry = map.get(key);
    if (!entry || now - entry.windowStart >= windowMs) {
      if (!entry && map.size >= this.opts.maxEntries) this.prune(map, now, windowMs);
      entry = { count: 0, windowStart: now, lockedUntil: entry?.lockedUntil ?? 0 };
      map.set(key, entry);
    }
    entry.count += 1;
    return entry;
  }

  private prune(map: Map<string, Counter>, now: number, windowMs: number) {
    for (const [key, entry] of map) {
      if (now - entry.windowStart >= windowMs && entry.lockedUntil <= now) map.delete(key);
    }
    // Still full (flood of distinct keys): drop the oldest entries.
    while (map.size >= this.opts.maxEntries) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }
}
