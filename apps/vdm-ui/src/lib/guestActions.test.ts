import { describe, expect, it } from "vitest";
import { powerActions } from "@/lib/guestActions";
import { parsePorts } from "@/lib/ports";

const names = (kind: "vm" | "lxc" | "docker", state: string) => powerActions(kind, state, "g", "n1").map((a) => a.action);

describe("powerActions", () => {
  it("offers Resume, not Start, for a paused guest", () => {
    expect(names("vm", "paused")).toEqual(["resume", "forceStop"]);
    expect(names("docker", "paused")).toEqual(["unpause", "kill"]);
    expect(names("lxc", "FROZEN")).toEqual(["resume", "stop"]);
  });
  it("offers only what the node accepts for the kind", () => {
    expect(names("vm", "running")).toEqual(["shutdown", "reboot", "pause", "forceStop"]);
    expect(names("lxc", "running")).toEqual(["stop", "restart"]);
    expect(names("docker", "exited")).toEqual(["start"]);
  });
  it("asks before everything that interrupts a running guest", () => {
    for (const kind of ["vm", "lxc", "docker"] as const) for (const action of powerActions(kind, "running", "g", "n1")) expect(action.confirm, `${kind} ${action.action}`).toBeTruthy();
  });
});

describe("parsePorts", () => {
  it("reads the usual notations", () => {
    expect(parsePorts(" 8080:80, 53:53/UDP ,")).toEqual([{ hostPort: 8080, containerPort: 80, protocol: "tcp" }, { hostPort: 53, containerPort: 53, protocol: "udp" }]);
    expect(parsePorts("")).toEqual([]);
  });
  it.each(["8080", "8080:80/sctp", "0:80", "70000:80", "a:b"])("refuses %s instead of dropping it", (text) => {
    expect(() => parsePorts(`443:443, ${text}`)).toThrow(text);
  });
});
