import { describe, expect, it } from "vitest";
import { BoundedSessionStore } from "./sessionStore.js";

const get = (store: BoundedSessionStore, id: string) =>
  new Promise<unknown>((resolve) => store.get(id, (_err, session) => resolve(session)));
const set = (store: BoundedSessionStore, id: string, session: unknown) =>
  new Promise<void>((resolve) => store.set(id, session, () => resolve()));

describe("BoundedSessionStore", () => {
  it("expires anonymous sessions after 30 min, signed-in ones after 8 h", async () => {
    let now = 0;
    const store = new BoundedSessionStore({ now: () => now });
    await set(store, "anon", { _csrf: "x" });
    await set(store, "user", { userId: 1 });
    now = 31 * 60_000;
    expect(await get(store, "anon")).toBeNull();
    expect(await get(store, "user")).toEqual({ userId: 1 });
    now = 9 * 60 * 60_000;
    expect(await get(store, "user")).toBeNull();
  });

  it("a flood of anonymous sessions never evicts a signed-in admin", async () => {
    const store = new BoundedSessionStore({ now: () => 0, maxSessions: 100 });
    await set(store, "admin", { userId: 1 });
    for (let i = 0; i < 1000; i++) await set(store, `anon-${i}`, { _csrf: String(i) });
    expect(store.size).toBeLessThanOrEqual(100);
    expect(await get(store, "admin")).toEqual({ userId: 1 });
  });

  it("destroy removes a session", async () => {
    const store = new BoundedSessionStore({ now: () => 0 });
    await set(store, "a", { userId: 2 });
    await new Promise<void>((resolve) => store.destroy("a", () => resolve()));
    expect(await get(store, "a")).toBeNull();
  });
});
