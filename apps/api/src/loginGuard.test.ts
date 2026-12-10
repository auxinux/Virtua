import { describe, expect, it } from "vitest";
import { LoginGuard } from "./loginGuard.js";

describe("LoginGuard", () => {
  it("locks only the (account, address) pair that failed — the admin elsewhere is never locked out", () => {
    const g = new LoginGuard({ pairThreshold: 3 });
    const t = 1_000_000;
    for (let i = 0; i < 2; i++) expect(g.recordFailure("admin", "203.0.113.9", 0, t).locked).toBe(false);
    expect(g.recordFailure("admin", "203.0.113.9", 0, t).locked).toBe(true);
    expect(g.lockedFor("admin", "203.0.113.9", t)).toBe(15 * 60);
    expect(g.lockedFor("admin", "198.51.100.7", t)).toBe(0);
    expect(g.lockedFor("other", "203.0.113.9", t)).toBe(0);
    expect(g.lockedFor("admin", "203.0.113.9", t + 15 * 60_000)).toBe(0);
  });

  it("a success clears the address counters; the window expires", () => {
    const g = new LoginGuard({ pairThreshold: 3 });
    g.recordFailure("admin", "a", 0, 0);
    g.recordFailure("admin", "a", 0, 0);
    g.recordSuccess("admin", "a");
    expect(g.recordFailure("admin", "a", 0, 0).locked).toBe(false);
    expect(g.recordFailure("admin", "a", 0, 60 * 60_000).locked).toBe(false);
    expect(g.recordFailure("admin", "a", 0, 60 * 60_000).locked).toBe(false);
  });

  it("per-address threshold triggers exactly one web ban, across usernames; 0 disables it", () => {
    const g = new LoginGuard();
    const results = ["a", "b", "c", "d"].map((u) => g.recordFailure(u, "203.0.113.9", 4, 0).banAddress);
    expect(results).toEqual([false, false, false, true]);
    expect(g.recordFailure("e", "203.0.113.9", 4, 0).banAddress).toBe(false);
    const off = new LoginGuard();
    for (let i = 0; i < 50; i++) expect(off.recordFailure(`u${i}`, "x", 0, 0).banAddress).toBe(false);
  });

  it("clearAccount lifts every lock on the account", () => {
    const g = new LoginGuard({ pairThreshold: 1 });
    g.recordFailure("admin", "a", 0, 0);
    g.recordFailure("admin", "b", 0, 0);
    g.clearAccount("admin");
    expect(g.lockedFor("admin", "a", 0)).toBe(0);
    expect(g.lockedFor("admin", "b", 0)).toBe(0);
  });

  it("memory stays bounded under a flood of distinct addresses", () => {
    const g = new LoginGuard({ maxEntries: 100 });
    for (let i = 0; i < 1000; i++) g.recordFailure("admin", `10.0.${i >> 8}.${i & 255}`, 0, 0);
    expect((g as unknown as { pairs: Map<string, unknown> }).pairs.size).toBeLessThanOrEqual(100);
  });
});
