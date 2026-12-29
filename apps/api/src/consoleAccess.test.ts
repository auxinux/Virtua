import { describe, expect, it } from "vitest";
import { consoleStillAllowed, shellEnv, type ConsoleAccessLookups } from "./consoleAccess.js";

const lookups = (patch: Partial<ConsoleAccessLookups> = {}): ConsoleAccessLookups => ({
  user: () => ({ role: "USER", suspended: 0 }),
  hasConsole: (_id, _role, type, target) => type === "vm" && target === "web",
  deviceRevoked: () => false,
  ...patch,
});

describe("consoleStillAllowed", () => {
  it("follows the user's rights on the machine", () => {
    expect(consoleStillAllowed({ kind: "vm-vnc", userId: 7, target: "web" }, lookups())).toBe(true);
    expect(consoleStillAllowed({ kind: "remote-vm-spice", userId: 7, target: "web" }, lookups())).toBe(true);
    expect(consoleStillAllowed({ kind: "vm-vnc", userId: 7, target: "db" }, lookups())).toBe(false);
    expect(consoleStillAllowed({ kind: "lxc-console", userId: 7, target: "web" }, lookups())).toBe(false);
  });
  it("ends with the account, the device or the admin role", () => {
    const vnc = { kind: "vm-vnc", userId: 7, target: "web", deviceId: "d1" };
    expect(consoleStillAllowed(vnc, lookups({ user: () => undefined }))).toBe(false);
    expect(consoleStillAllowed(vnc, lookups({ user: () => ({ role: "ADMIN", suspended: 1 }) }))).toBe(false);
    expect(consoleStillAllowed(vnc, lookups({ deviceRevoked: () => true }))).toBe(false);
    expect(consoleStillAllowed({ kind: "host", userId: 7 }, lookups())).toBe(false);
    expect(consoleStillAllowed({ kind: "remote-host", userId: 7, target: "node-b" }, lookups({ user: () => ({ role: "ADMIN", suspended: 0 }) }))).toBe(true);
    expect(consoleStillAllowed({ kind: "host", userId: 0 }, lookups({ user: () => undefined }))).toBe(true);
  });
});

describe("shellEnv", () => {
  it("keeps the API's secrets out of the shell", () => {
    expect(shellEnv({ PATH: "/bin", LANG: "fr_CA.UTF-8", LC_ALL: "C", AUXINUX_SESSION_SECRET: "s", NODE_ENV: "production", TERM: "dumb" }))
      .toEqual({ PATH: "/bin", LANG: "fr_CA.UTF-8", LC_ALL: "C", TERM: "xterm-256color" });
  });
});
