import { describe, expect, it, vi } from "vitest";
import { NodeCache, tagInventory } from "./nodeCache.js";
import { NodeRequestError, type VdmNodeRow } from "./nodeClient.js";

const node = { id: 1, name: "a", display_name: "Node A", api_url: "http://10.0.0.1:8441" } as VdmNodeRow;
const down = () => new NodeRequestError("Timeout after 10000 ms", "a", "timeout");

function setup(over: Partial<ConstructorParameters<typeof NodeCache>[0]> = {}) {
  let now = 1_000_000;
  const fetch = vi.fn<(n: VdmNodeRow, path: string, timeoutMs: number) => Promise<unknown>>(async () => [{ name: "vm1" }]);
  const cache = new NodeCache({ fetch, now: () => now, ...over });
  return { cache, fetch, tick: (ms: number) => { now += ms; } };
}

describe("NodeCache", () => {
  it("shares one request between concurrent readers and reuses it briefly", async () => {
    const { cache, fetch, tick } = setup();
    const [a, b] = await Promise.all([cache.read(node, "/vms"), cache.read(node, "/vms")]);
    expect(a.data).toEqual(b.data);
    await cache.read(node, "/vms");
    expect(fetch).toHaveBeenCalledTimes(1);
    tick(2_001);
    await cache.read(node, "/vms");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("asks the node again after a change, even while an older read is running", async () => {
    const { cache, fetch } = setup();
    let finishOld!: (v: unknown) => void;
    fetch.mockImplementationOnce(() => new Promise((resolve) => { finishOld = resolve; }));
    const old = cache.read(node, "/vms");
    cache.invalidate("a");
    fetch.mockResolvedValueOnce([]);
    expect((await cache.read(node, "/vms")).data).toEqual([]);
    finishOld([{ name: "deleted-vm" }]);
    await old;
    fetch.mockResolvedValueOnce([]);
    // The late, pre-change answer must not be served as a fresh one.
    expect((await cache.read(node, "/vms")).data).toEqual([]);
  });

  it("serves the last known data, marked stale, and stops asking a dead node for a while", async () => {
    const { cache, fetch, tick } = setup();
    await cache.read(node, "/vms");
    tick(5_000);
    fetch.mockRejectedValue(down());
    const read = await cache.read(node, "/vms");
    expect(read).toMatchObject({ stale: true, at: 1_000_000, data: [{ name: "vm1" }] });
    await cache.read(node, "/vms");
    expect(fetch).toHaveBeenCalledTimes(2); // back-off: not asked a third time
    // A path never read before fails at once instead of waiting for a timeout.
    await expect(cache.read(node, "/lxc")).rejects.toMatchObject({ failure: "timeout" });
    expect(fetch).toHaveBeenCalledTimes(2);
    // Heartbeat reached it: back to normal immediately.
    cache.noteReachable(node);
    fetch.mockResolvedValue([{ name: "vm2" }]);
    expect(await cache.read(node, "/vms")).toMatchObject({ stale: false, data: [{ name: "vm2" }] });
  });

  it("grows the back-off, counting one refresh as one failure", async () => {
    const { cache, fetch, tick } = setup();
    fetch.mockRejectedValue(down());
    await Promise.allSettled([cache.read(node, "/vms"), cache.read(node, "/lxc"), cache.read(node, "/docker")]);
    expect(fetch).toHaveBeenCalledTimes(3);
    tick(5_001);
    await expect(cache.read(node, "/vms")).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(4);
    tick(5_001);
    await expect(cache.read(node, "/vms")).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(4); // second failure: 10 s
  });

  it("does not let a slow node hold a reader that already has data", async () => {
    const { cache, fetch, tick } = setup({ slowMs: 20 });
    await cache.read(node, "/vms");
    tick(10_000);
    fetch.mockImplementation(() => new Promise(() => { /* hangs */ }));
    expect(await cache.read(node, "/vms")).toMatchObject({ stale: false, data: [{ name: "vm1" }] });
    tick(30_000);
    expect(await cache.read(node, "/vms")).toMatchObject({ stale: true });
  });

  it("bounds its entries and forgets a removed node", async () => {
    const { cache, fetch, tick } = setup({ maxEntriesPerNode: 2 });
    for (const p of ["/1", "/2", "/3"]) await cache.read(node, p);
    fetch.mockRejectedValue(down());
    tick(5_000);
    await expect(cache.read(node, "/1")).rejects.toThrow(); // evicted
    expect(await cache.read(node, "/3")).toMatchObject({ stale: true });
    cache.drop("a");
    await expect(cache.read(node, "/3")).rejects.toThrow();
  });

  it("tags rows with their node and their age", () => {
    expect(tagInventory(node, { data: [{ name: "x" }], stale: true, at: 0 })).toEqual([
      { name: "x", nodeName: "a", nodeDisplayName: "Node A", stale: true, staleSince: "1970-01-01T00:00:00.000Z" },
    ]);
    expect(tagInventory(node, { data: { error: "?" }, stale: false, at: 0 })).toEqual([]);
  });
});
