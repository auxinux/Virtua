import { randomBytes, timingSafeEqual } from "crypto";
import * as fs from "fs";
import * as path from "path";

// ── Initial admin password ─────────────────────────────────────────────────

export const INITIAL_ADMIN_PASSWORD_FILENAME = "initial-admin-password";

/** 20 characters from an unambiguous alphabet (no 0/O, 1/l/I): ~115 bits. */
export function generateInitialPassword(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
  let out = "";
  while (out.length < 20) {
    for (const b of randomBytes(40)) {
      if (b >= 224) continue; // 224 = 4 × 56: keep the draw uniform
      out += alphabet[b % alphabet.length];
      if (out.length === 20) break;
    }
  }
  return out;
}

/**
 * Password of the first admin account. An explicit BOOTSTRAP_ADMIN_PASSWORD
 * (8+ characters) is used as given; anything else gets a random password that
 * must be changed at first login.
 */
export function chooseInitialAdminPassword(explicit: string | undefined): { password: string; generated: boolean } {
  if (explicit && explicit.length >= 8) return { password: explicit, generated: false };
  return { password: generateInitialPassword(), generated: true };
}

/** Write the generated password where only root (and the service) can read it. */
export function writeInitialAdminPasswordFile(dir: string, password: string): string {
  const file = path.join(dir, INITIAL_ADMIN_PASSWORD_FILENAME);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, `${password}\n`, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return file;
}

export function removeInitialAdminPasswordFile(dir: string): void {
  try { fs.rmSync(path.join(dir, INITIAL_ADMIN_PASSWORD_FILENAME), { force: true }); } catch { /* ignore */ }
}

// ── Join tokens ────────────────────────────────────────────────────────────

/** Parse an ISO-8601 or SQLite "YYYY-MM-DD HH:MM:SS" (UTC) timestamp. */
export function parseDbTimestamp(value: string | null | undefined): number {
  if (!value) return Number.NaN;
  const sqlite = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(value);
  return Date.parse(sqlite ? `${value.replace(" ", "T")}Z` : value);
}

/**
 * A join token is usable until its expiry instant. Tokens are stored as ISO
 * strings while the old check compared them, as strings, with SQLite's
 * datetime('now') ("2026-12-10 10:00:00" < "2026-12-10T09:00:00.000Z" all day
 * long), so an expired token kept working until midnight UTC.
 */
export function isJoinTokenUsable(expiresAt: string | null | undefined, now = Date.now()): boolean {
  const expires = parseDbTimestamp(expiresAt);
  return Number.isFinite(expires) && expires > now;
}

export function constantTimeEquals(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * A join request for a name that is already registered may only update that
 * node when it proves it is the same node: it presents the node token the VDM
 * already holds for it. Otherwise a leaked join token would let anyone repoint
 * an existing node (API URL + token) at a machine they control.
 */
export function classifyJoin(existingToken: string | null, presentedToken: string): "new" | "rejoin" | "conflict" {
  if (existingToken === null) return "new";
  return existingToken && constantTimeEquals(existingToken, presentedToken) ? "rejoin" : "conflict";
}

// ── Query parsing ──────────────────────────────────────────────────────────

/** "true"/"1"/"yes"/"on" → true, "false"/"0"/"no"/"off" → false, else the fallback. */
export function parseBooleanQuery(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (Array.isArray(value)) return parseBooleanQuery(value[value.length - 1], fallback);
  if (typeof value !== "string") return fallback;
  const v = value.trim().toLowerCase();
  if (["true", "1", "yes", "on"].includes(v)) return true;
  if (["false", "0", "no", "off"].includes(v)) return false;
  return fallback;
}

// ── Login lockout ──────────────────────────────────────────────────────────

export interface LoginGuardOptions {
  /** Failed attempts for one (account, address) before a temporary lock. */
  pairThreshold: number;
  pairWindowMs: number;
  lockMs: number;
  /** Bound on tracked keys (memory). */
  maxEntries: number;
}

interface Counter { count: number; windowStart: number; lockedUntil: number }

/**
 * Failed-login bookkeeping, per (account, source address) — the same model as
 * the node API. Too many wrong passwords from one address lock THAT address out
 * of THAT account for a while; the account itself is never locked, so nobody
 * can lock the real admin out of a remote-only manager by failing on purpose.
 */
export class LoginGuard {
  private readonly opts: LoginGuardOptions;
  private readonly pairs = new Map<string, Counter>();

  constructor(opts: Partial<LoginGuardOptions> = {}) {
    this.opts = { pairThreshold: 10, pairWindowMs: 60 * 60_000, lockMs: 15 * 60_000, maxEntries: 20_000, ...opts };
  }

  private static key(username: string, address: string) {
    return `${username.toLowerCase()}\u0000${address}`;
  }

  /** Seconds this address must wait before trying this account again (0 = allowed). */
  lockedFor(username: string, address: string, now = Date.now()): number {
    const entry = this.pairs.get(LoginGuard.key(username, address));
    if (!entry || entry.lockedUntil <= now) return 0;
    return Math.ceil((entry.lockedUntil - now) / 1000);
  }

  /** Record a failed attempt; true when it just locked the pair. */
  recordFailure(username: string, address: string, now = Date.now()): boolean {
    const key = LoginGuard.key(username, address);
    let entry = this.pairs.get(key);
    if (!entry || now - entry.windowStart >= this.opts.pairWindowMs) {
      if (!entry && this.pairs.size >= this.opts.maxEntries) this.prune(now);
      entry = { count: 0, windowStart: now, lockedUntil: entry?.lockedUntil ?? 0 };
      this.pairs.set(key, entry);
    }
    entry.count += 1;
    if (entry.count >= this.opts.pairThreshold) {
      entry.lockedUntil = now + this.opts.lockMs;
      entry.count = 0;
      entry.windowStart = now;
      return true;
    }
    return false;
  }

  /** A successful login from `address` clears its counter (lock included). */
  recordSuccess(username: string, address: string): void {
    this.pairs.delete(LoginGuard.key(username, address));
  }

  private prune(now: number) {
    for (const [key, entry] of this.pairs) {
      if (now - entry.windowStart >= this.opts.pairWindowMs && entry.lockedUntil <= now) this.pairs.delete(key);
    }
    while (this.pairs.size >= this.opts.maxEntries) {
      const oldest = this.pairs.keys().next().value;
      if (oldest === undefined) break;
      this.pairs.delete(oldest);
    }
  }
}

// ── Audit log flood control ────────────────────────────────────────────────

/**
 * Bounds the audit rows written for requests made without an account (anyone
 * can send them): a few per address per minute and a global ceiling. What is
 * dropped is counted so a single summary row can say so.
 */
export class AnonymousAuditLimiter {
  private windowStart = 0;
  private total = 0;
  private readonly perAddress = new Map<string, number>();
  private suppressed = 0;

  constructor(private readonly perAddressMax = 20, private readonly totalMax = 200, private readonly windowMs = 60_000) {}

  /**
   * Whether this anonymous request may be written. `flushSuppressed` is the
   * number dropped in the previous window (to log once), else 0.
   */
  allow(address: string, now = Date.now()): { allowed: boolean; flushSuppressed: number } {
    let flushSuppressed = 0;
    if (now - this.windowStart >= this.windowMs) {
      flushSuppressed = this.suppressed;
      this.suppressed = 0;
      this.windowStart = now;
      this.total = 0;
      this.perAddress.clear();
    }
    const count = this.perAddress.get(address) ?? 0;
    if (count >= this.perAddressMax || this.total >= this.totalMax) {
      this.suppressed += 1;
      return { allowed: false, flushSuppressed };
    }
    if (this.perAddress.size < 10_000 || this.perAddress.has(address)) this.perAddress.set(address, count + 1);
    this.total += 1;
    return { allowed: true, flushSuppressed };
  }
}

// ── Standby instance ───────────────────────────────────────────────────────

/** A standby VDM is read-only: only the safe methods and login/logout pass. */
export function standbyAllowsRequest(method: string, pathname: string): boolean {
  if (["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase())) return true;
  return pathname === "/api/vdm/auth/login" || pathname === "/api/vdm/auth/logout";
}

// ── What a read-only account may see ───────────────────────────────────────

const HIDDEN = "••••••";

/** Environment values of a container (database passwords, API keys): names only. */
export function hideContainerSecrets<T>(details: T): T {
  if (!details || typeof details !== "object") return details;
  const env = (details as { env?: unknown }).env;
  if (!Array.isArray(env)) return details;
  return { ...details, env: env.map((entry) => typeof entry === "string" && entry.includes("=") ? `${entry.slice(0, entry.indexOf("="))}=${HIDDEN}` : entry) };
}

/** Quick create writes the guest's first password in the notes. */
export function hideNotePasswords<T>(value: T): T {
  if (typeof value === "string") {
    return value.replace(/((?:pass(?:word|wd|phrase)?|mot de passe|mdp|secret|token)[^:=\n]{0,30}[:=]\s*)(\S+)/gi, `$1${HIDDEN}`) as T;
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, typeof entry === "string" ? hideNotePasswords(entry) : entry])) as T;
  }
  return value;
}

/** Fields that carry a secret in the result of a task (first password of a new guest). */
export function hideSecretFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(hideSecretFields);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) =>
    [key, /pass|secret|token/i.test(key) && (typeof entry === "string" || typeof entry === "number") ? HIDDEN : hideSecretFields(entry)]));
}
