import Database from "better-sqlite3";
import { beforeEach, describe, expect, it } from "vitest";
import { LeaderLease, LEASE_TTL_MS } from "./leader.js";

describe("active VDM lease", () => {
  let db: Database.Database;
  let now: number;
  const lease = (host: string, pid: number, alive: number[] = [], id = "vdm-ha") => new LeaderLease(db, {
    clusterId: "c1", instanceId: id, version: "t", now: () => now, bootId: host, pid, isPidAlive: (p) => alive.includes(p),
  });

  beforeEach(() => {
    now = Date.parse("2026-12-29T10:00:00Z");
    db = new Database(":memory:");
    db.exec("CREATE TABLE vdm_instances (instance_id TEXT PRIMARY KEY, cluster_id TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'active', leader_epoch INTEGER NOT NULL DEFAULT 0, last_heartbeat TEXT NOT NULL, metadata TEXT)");
  });

  it("refuses a second copy with the same instance id on another host", () => {
    const a = lease("host-a", 100);
    const b = lease("host-b", 100);
    expect(a.tryAcquire()).toEqual({ acquired: true });
    expect(b.tryAcquire()).toMatchObject({ acquired: false, holder: "vdm-ha" });
    // As long as A beats, B never gets it.
    for (let i = 0; i < 10; i += 1) {
      now += 10_000;
      expect(a.renew()).toBe("ok");
      expect(b.tryAcquire().acquired).toBe(false);
    }
  });

  it("takes over after the holder's lease expires, and the old holder learns it", () => {
    const a = lease("host-a", 100);
    const b = lease("host-b", 100);
    a.tryAcquire();
    now += LEASE_TTL_MS + 1;
    expect(b.tryAcquire().acquired).toBe(true);
    expect(a.renew()).toBe("lost");
    expect(b.renew()).toBe("ok");
  });

  it("does not make a crashed process wait for itself, nor a clean restart", () => {
    lease("host-a", 100).tryAcquire();
    expect(lease("host-a", 200, []).tryAcquire().acquired).toBe(true);
    // Another live process on the same host is another copy.
    expect(lease("host-a", 300, [200]).tryAcquire().acquired).toBe(false);

    const c = lease("host-a", 400, []);
    c.tryAcquire();
    c.release();
    expect(lease("host-b", 1, [], "other").tryAcquire().acquired).toBe(true);
  });

  it("takes over a dead holder whose clock was ahead", () => {
    now += 60 * 60_000;
    lease("host-a", 100).tryAcquire();
    now -= 60 * 60_000;
    const b = lease("host-b", 100);
    expect(b.tryAcquire().acquired).toBe(false);
    now += LEASE_TTL_MS + 1;
    expect(b.tryAcquire().acquired).toBe(true);
  });

  it("continues from the row a previous version left under the same id", () => {
    db.prepare("INSERT INTO vdm_instances VALUES ('vdm-ha', 'c1', 'active', 0, ?, '{\"version\":\"0.8.20\",\"pid\":7}')").run(new Date(now).toISOString());
    expect(lease("host-a", 100).tryAcquire().acquired).toBe(true);
  });

  it("is lost when it cannot be renewed for its whole duration", () => {
    const a = lease("host-a", 100);
    a.tryAcquire();
    db.close();
    expect(a.renew()).toBe("retry");
    now += LEASE_TTL_MS;
    expect(a.renew()).toBe("lost");
  });

  it("waits for a crashed holder on another host, then gives up on a live one", async () => {
    const a = lease("host-a", 100);
    a.tryAcquire();
    const b = lease("host-b", 100);
    expect((await b.acquire(async (ms) => { now += ms; })).acquired).toBe(true);
    const c = lease("host-c", 100);
    expect((await c.acquire(async (ms) => { now += ms; b.renew(); })).acquired).toBe(false);
  });
});
