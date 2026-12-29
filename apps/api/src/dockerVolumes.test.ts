import { describe, expect, it } from "vitest";
import { dockerVolumeViolation, type DockerVolumeCheck } from "./dockerVolumes.js";

const owners: Record<string, number | null> = { web: 7, db: 8, system: null };
const check = (hostPaths: string[], patch: Partial<DockerVolumeCheck> = {}) => dockerVolumeViolation({
  userId: 7,
  hostPaths,
  roots: ["/srv/pool/docker"],
  ownerOf: (segment) => owners[segment],
  hasData: (_root, segment) => segment === "leftover",
  mounted: [],
  ...patch,
});

describe("dockerVolumeViolation", () => {
  it("allows the user's own and brand-new directories", () => {
    expect(check(["/srv/pool/docker/web/data", "/srv/pool/docker/web/conf"])).toBeNull();
    expect(check(["/srv/pool/docker/new/volume-1"])).toBeNull();
  });
  it("refuses the shared root and other users' directories", () => {
    expect(check(["/srv/pool/docker"])).toMatch(/every container/);
    expect(check(["/srv/pool/docker/db/data"])).toMatch(/another container/);
    expect(check(["/srv/pool/docker/system"])).toMatch(/another container/);
    expect(check(["/srv/pool/docker/leftover/data"])).toMatch(/another container/);
  });
  it("refuses nested mounts in both directions", () => {
    expect(check(["/srv/pool/docker/web/data/sub"], { mounted: ["/srv/pool/docker/web/data"] })).toMatch(/nested/);
    expect(check(["/srv/pool/docker/web"], { mounted: ["/srv/pool/docker/web/data"] })).toMatch(/nested/);
    expect(check(["/srv/pool/docker/web/a", "/srv/pool/docker/web/a/b"])).toMatch(/nested/);
    expect(check(["/srv/pool/docker/web/data"], { mounted: ["/srv/pool/docker/web/data", "/srv/pool/docker/web/data2"] })).toBeNull();
  });
});
