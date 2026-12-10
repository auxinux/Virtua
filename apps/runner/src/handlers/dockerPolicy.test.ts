import { describe, expect, it } from "vitest";
import { assertDockerConfigAllowed, isDangerousBindPath, isTrustedCaller, normalizeBindHostPath } from "./dockerPolicy";

describe("normalizeBindHostPath", () => {
  it("accepts and normalizes absolute paths", () => {
    expect(normalizeBindHostPath("/srv/data/")).toBe("/srv/data");
    expect(normalizeBindHostPath("/srv//data/./x")).toBe("/srv/data/x");
  });
  it("rejects relative, traversal, control chars and colons", () => {
    expect(() => normalizeBindHostPath("srv/data")).toThrow();
    expect(() => normalizeBindHostPath("/srv/../etc")).toThrow();
    expect(() => normalizeBindHostPath("/srv/da\nta")).toThrow();
    expect(() => normalizeBindHostPath("/srv/a:/etc")).toThrow();
    expect(() => normalizeBindHostPath(42)).toThrow();
  });
});

describe("isDangerousBindPath", () => {
  it.each([
    "/", "/etc", "/etc/shadow", "/root", "/var/run/docker.sock", "/run/docker.sock", "/proc", "/sys/fs",
    "/dev", "/var", "/var/lib", "/usr/bin", "/opt/auxinux-virtua", "/var/lib/auxinuxvirtual", "/home",
  ])("flags %s", (p) => expect(isDangerousBindPath(p)).toBe(true));
  it.each(["/srv/data", "/var/lib/auxinuxvirtual/storage/pool1/docker/app", "/mnt/pool", "/data/docker.sockets"])(
    "allows %s", (p) => expect(isDangerousBindPath(p)).toBe(false),
  );
});

describe("assertDockerConfigAllowed", () => {
  const safe = { privileged: false, network: "bridge", bindHostPaths: ["/srv/app"] };
  it("lets an untrusted caller run a plain container", () => {
    expect(() => assertDockerConfigAllowed(safe, false)).not.toThrow();
  });
  it("refuses privileged / host network / sensitive binds when untrusted", () => {
    expect(() => assertDockerConfigAllowed({ ...safe, privileged: true }, false)).toThrow(/administrators/);
    expect(() => assertDockerConfigAllowed({ ...safe, network: "host" }, false)).toThrow(/administrators/);
    expect(() => assertDockerConfigAllowed({ ...safe, bindHostPaths: ["/etc"] }, false)).toThrow(/administrators/);
  });
  it("lets a trusted caller do all of it", () => {
    expect(() => assertDockerConfigAllowed({ privileged: true, network: "host", bindHostPaths: ["/"] }, true)).not.toThrow();
  });
  it("only the literal true is trusted", () => {
    expect(isTrustedCaller({ trustedCaller: true })).toBe(true);
    expect(isTrustedCaller({ trustedCaller: "true" })).toBe(false);
    expect(isTrustedCaller({})).toBe(false);
    expect(isTrustedCaller(null)).toBe(false);
  });
});
