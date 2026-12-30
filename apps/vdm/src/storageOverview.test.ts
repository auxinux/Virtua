import { describe, expect, it } from "vitest";
import { buildStorageOverview, type NodePools } from "./storageOverview.js";

const GB = 1024 ** 3;
const disk = { totalBytes: 100 * GB, usedBytes: 40 * GB, freeBytes: 60 * GB };
const node = (name: string, extra: Partial<NodePools> = {}): NodePools => ({ name, displayName: name.toUpperCase(), status: "online", stale: false, pools: [], ...extra });
const nas = { name: "nas", displayName: "NAS", type: "nfs", source: "nas:/x", enabled: true };

describe("storage overview", () => {
  it("counts two folders of one disk once, and leaves the shares out of the node's own space", () => {
    const { nodes } = buildStorageOverview([node("n1", { pools: [
      { name: "vms", ...disk }, { name: "iso", ...disk }, { name: "fast", totalBytes: 10 * GB, usedBytes: GB, freeBytes: 9 * GB },
      { name: "nas", type: "nfs", mounted: true, totalBytes: 900 * GB, usedBytes: 1, freeBytes: 2 },
    ] })], [nas]);
    expect(nodes[0].local).toEqual({ totalBytes: 110 * GB, usedBytes: 41 * GB, freeBytes: 69 * GB });
    expect(nodes[0].pools.map((pool) => [pool.name, pool.shared])).toEqual([["fast", false], ["iso", false], ["nas", true], ["vms", false]]);
  });

  it("says for each node whether a share is mounted, down, absent or unknown", () => {
    const { shared } = buildStorageOverview([
      node("n1", { pools: [{ name: "nas", mounted: false, mountIssue: "timeout", totalBytes: 5, usedBytes: 5 }] }),
      node("n2", { pools: [{ name: "nas", mounted: true, ...disk }] }),
      node("n3"),
      node("n4", { status: "offline", pools: null }),
      node("n5", { stale: true, pools: [{ name: "nas", mounted: true, ...disk }] }),
    ], [nas]);
    expect(shared[0].mounts.map((mount) => mount.state)).toEqual(["down", "mounted", "absent", "unknown", "unknown"]);
    expect(shared[0].mounts[0].error).toBe("timeout");
    // The folder left behind by a lost mount must not pass for the share.
    expect(shared[0].usage).toEqual(disk);
  });

  it("gives no size to an object store", () => {
    const { shared } = buildStorageOverview([node("n1", { pools: [{ name: "nas", mounted: true, totalBytes: 2 ** 50, usedBytes: 3 }] })], [{ ...nas, type: "s3" }]);
    expect(shared[0].usage).toBeNull();
  });
});
