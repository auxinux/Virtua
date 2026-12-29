import type Database from "better-sqlite3";
import { randomUUID } from "crypto";
import * as fs from "fs";

/**
 * Guarantee that a single active VDM writes to a database shared by a cluster.
 *
 * The start-up check only compared instance ids, and every HA install uses the
 * same one ("vdm-ha"), so two copies of the VDM on two hosts never saw each
 * other: both ran the backup jobs and each start cleared the other's tasks and
 * locks. The lease belongs to a process (random token), is taken in one
 * exclusive transaction before anything else is written, and is checked at
 * every heartbeat.
 */
export const LEASE_TTL_MS = 30_000;

interface LeaseRow { instance_id: string; leader_epoch: number; last_heartbeat: string; metadata: string | null }
interface LeaseMetadata { token?: string; pid?: number; bootId?: string; version?: string }

export interface LeaderLeaseOptions {
  clusterId: string;
  instanceId: string;
  version: string;
  now?: () => number;
  /** Identifies the running kernel: the same for every container of a host. */
  bootId?: string;
  pid?: number;
  isPidAlive?: (pid: number) => boolean;
}

export type LeaseAttempt = { acquired: true } | { acquired: false; holder: string; lastHeartbeat: string };

function readBootId(): string {
  try { return fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(); } catch { return ""; }
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

function parseMetadata(raw: string | null): LeaseMetadata {
  try { return (raw ? JSON.parse(raw) : {}) as LeaseMetadata; } catch { return {}; }
}

export class LeaderLease {
  readonly token = randomUUID();
  private readonly now: () => number;
  private readonly bootId: string;
  private readonly pid: number;
  private readonly isPidAlive: (pid: number) => boolean;
  /** Last heartbeat seen from another holder, and since when it has not moved. */
  private observed: { holder: string; heartbeat: string; since: number } | null = null;
  private lastRenewed = 0;

  constructor(private readonly db: Database.Database, private readonly opts: LeaderLeaseOptions) {
    this.now = opts.now ?? (() => Date.now());
    this.bootId = opts.bootId ?? readBootId();
    this.pid = opts.pid ?? process.pid;
    this.isPidAlive = opts.isPidAlive ?? pidAlive;
  }

  tryAcquire(): LeaseAttempt {
    return this.db.transaction((): LeaseAttempt => {
      const now = this.now();
      const rows = this.db.prepare("SELECT instance_id, leader_epoch, last_heartbeat, metadata FROM vdm_instances WHERE cluster_id = ? AND role = 'active'")
        .all(this.opts.clusterId) as LeaseRow[];
      for (const row of rows) {
        if (!this.isHeldByOther(row, now)) continue;
        return { acquired: false, holder: row.instance_id, lastHeartbeat: row.last_heartbeat };
      }
      const epoch = rows.reduce((max, row) => Math.max(max, row.leader_epoch), 0) + 1;
      this.db.prepare("DELETE FROM vdm_instances WHERE cluster_id = ? AND role = 'active' AND instance_id != ?").run(this.opts.clusterId, this.opts.instanceId);
      this.db.prepare(`INSERT INTO vdm_instances (instance_id, cluster_id, role, leader_epoch, last_heartbeat, metadata)
        VALUES (?, ?, 'active', ?, ?, ?)
        ON CONFLICT(instance_id) DO UPDATE SET cluster_id = excluded.cluster_id, role = excluded.role, leader_epoch = excluded.leader_epoch, last_heartbeat = excluded.last_heartbeat, metadata = excluded.metadata`)
        .run(this.opts.instanceId, this.opts.clusterId, epoch, new Date(now).toISOString(),
          JSON.stringify({ version: this.opts.version, pid: this.pid, bootId: this.bootId, token: this.token }));
      this.lastRenewed = now;
      return { acquired: true };
    }).immediate();
  }

  private isHeldByOther(row: LeaseRow, now: number): boolean {
    const meta = parseMetadata(row.metadata);
    if (meta.token === this.token) return false;
    // Written by a version without leases: same id means our own previous run.
    if (!meta.token && row.instance_id === this.opts.instanceId) return false;
    // Our own previous process on this host, gone without releasing (crash).
    if (meta.bootId && meta.bootId === this.bootId && meta.pid && (meta.pid === this.pid || !this.isPidAlive(meta.pid))) return false;
    if (Date.parse(row.last_heartbeat) < now - LEASE_TTL_MS) return false;
    // The two hosts' clocks may differ: a heartbeat that has not moved for the
    // whole lease, as seen from here, is over whatever its timestamp says.
    const holder = meta.token ?? row.instance_id;
    if (this.observed?.holder !== holder || this.observed.heartbeat !== row.last_heartbeat) {
      this.observed = { holder, heartbeat: row.last_heartbeat, since: now };
    }
    return now - this.observed.since < LEASE_TTL_MS;
  }

  /** Wait for the lease as long as a crashed holder could need to expire, and a bit more. */
  async acquire(wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), maxWaitMs = LEASE_TTL_MS * 1.5): Promise<LeaseAttempt> {
    const start = this.now();
    for (;;) {
      const attempt = this.tryAcquire();
      if (attempt.acquired || this.now() - start >= maxWaitMs) return attempt;
      await wait(2_000);
    }
  }

  /**
   * Heartbeat. "lost" when another process took the lease, or when it could not
   * be renewed for its whole duration (another process may take it any time).
   */
  renew(): "ok" | "retry" | "lost" {
    const now = this.now();
    try {
      const result = this.db.prepare("UPDATE vdm_instances SET last_heartbeat = ? WHERE instance_id = ? AND json_extract(metadata, '$.token') = ?")
        .run(new Date(now).toISOString(), this.opts.instanceId, this.token);
      if (result.changes === 0) return "lost";
      this.lastRenewed = now;
      return "ok";
    } catch {
      return now - this.lastRenewed >= LEASE_TTL_MS ? "lost" : "retry";
    }
  }

  /** Clean stop: the next instance does not have to wait. */
  release(): void {
    try {
      this.db.prepare("UPDATE vdm_instances SET role = 'stopped' WHERE instance_id = ? AND json_extract(metadata, '$.token') = ?").run(this.opts.instanceId, this.token);
    } catch { /* expires by itself */ }
  }
}
