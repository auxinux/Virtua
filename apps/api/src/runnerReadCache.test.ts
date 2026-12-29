import { describe, expect, it, vi } from "vitest";
import { createCachedRunner, type RunnerCall } from "./runnerReadCache.js";

function setup() {
  let now = 1_000;
  const pending: Array<{ action: string; resolve: (v: unknown) => void; reject: (e: Error) => void }> = [];
  const raw = vi.fn((action: string) => new Promise((resolve, reject) => pending.push({ action, resolve, reject })));
  const runner = createCachedRunner(raw as unknown as RunnerCall, () => now);
  return { ...runner, raw, pending, tick: (ms: number) => { now += ms; } };
}

describe("runner read cache", () => {
  it("sends one listing for concurrent callers and gives each its own copy", async () => {
    const { call, raw, pending } = setup();
    const both = Promise.all([call<Array<{ name: string }>>("qemu_vms"), call<Array<{ name: string }>>("qemu_vms", {})]);
    pending[0].resolve([{ name: "a" }]);
    const [first, second] = await both;
    first[0].name = "changed";
    expect(second).toEqual([{ name: "a" }]);
    expect(await call("qemu_vms")).toEqual([{ name: "a" }]);
    expect(raw).toHaveBeenCalledTimes(1);
  });

  it("asks again once the answer is old, and per parameters", async () => {
    const { call, raw, pending, tick } = setup();
    const a = call("qemu_stats", { name: "a" });
    const b = call("qemu_stats", { name: "b" });
    pending[0].resolve(1); pending[1].resolve(2);
    expect(await Promise.all([a, b])).toEqual([1, 2]);
    tick(1_600);
    void call("qemu_stats", { name: "a" });
    expect(raw).toHaveBeenCalledTimes(3);
  });

  it("never serves a listing taken before or during a change", async () => {
    const { call, raw, pending } = setup();
    const before = call("qemu_vms");
    const create = call("qemu_create", { name: "new" }); // while the first listing runs
    const during = call("qemu_vms");
    pending[0].resolve(["old"]);
    pending[2].resolve(["old"]);
    expect(await before).toEqual(["old"]);
    expect(await during).toEqual(["old"]);
    pending[1].resolve({ ok: true });
    await create;
    const after = call("qemu_vms");
    pending[3].resolve(["old", "new"]);
    expect(await after).toEqual(["old", "new"]);
    expect(raw).toHaveBeenCalledTimes(4);
  });

  it("does not keep a failure, and `fresh` skips the shared answer", async () => {
    const { call, fresh, raw, pending } = setup();
    const failed = call("docker_containers");
    pending[0].reject(new Error("docker down"));
    await expect(failed).rejects.toThrow("docker down");
    const ok = call("docker_containers");
    pending[1].resolve([]);
    await ok;
    const again = fresh("docker_containers");
    pending[2].resolve(["x"]);
    expect(await again).toEqual(["x"]);
    expect(await call("docker_containers")).toEqual(["x"]);
    expect(raw).toHaveBeenCalledTimes(3);
  });

  it("leaves other reads alone", async () => {
    const { call, pending } = setup();
    const list = call("qemu_vms");
    pending[0].resolve([]);
    await list;
    const info = call("qemu_info", { name: "a" });
    pending[1].resolve({});
    await info;
    expect(await call("qemu_vms")).toEqual([]);
    expect(pending).toHaveLength(2);
  });
});
