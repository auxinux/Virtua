import { describe, expect, it } from "vitest";
import { parseRunnerRequestLine } from "./runnerProtocol";

describe("parseRunnerRequestLine (B19)", () => {
  it("accepts a normal request and defaults params", () => {
    expect(parseRunnerRequestLine(JSON.stringify({ id: "abc", action: "qemu_vms" }))).toEqual({
      ok: true,
      request: { id: "abc", action: "qemu_vms", params: {} },
    });
    expect(parseRunnerRequestLine(JSON.stringify({ id: 7, action: "lxc_containers", params: { a: 1 } }))).toEqual({
      ok: true,
      request: { id: 7, action: "lxc_containers", params: { a: 1 } },
    });
  });

  it.each(["null", "42", "\"x\"", "[]", "{}", "true", "not json"])("rejects %s without throwing", (line) => {
    const res = parseRunnerRequestLine(line);
    expect(res.ok).toBe(false);
  });

  it("returns the id when only the action or params are bad, so the caller gets an error", () => {
    expect(parseRunnerRequestLine(JSON.stringify({ id: "x", action: null }))).toMatchObject({ ok: false, id: "x" });
    expect(parseRunnerRequestLine(JSON.stringify({ id: "x", action: "qemu_vms", params: [1] }))).toMatchObject({ ok: false, id: "x" });
    expect(parseRunnerRequestLine(JSON.stringify({ id: "x", action: "../etc" }))).toMatchObject({ ok: false, id: "x" });
  });
});
