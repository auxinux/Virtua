import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Client = typeof import("@/api/client");
let client: Client;
const fetchMock = vi.fn();
const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

beforeEach(async () => {
  vi.resetModules();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  client = await import("@/api/client");
});
afterEach(() => vi.unstubAllGlobals());

function events(name: string) {
  const seen: unknown[] = [];
  window.addEventListener(name, (e) => seen.push((e as CustomEvent).detail));
  return seen;
}

describe("API client", () => {
  // The VDM restarted: the token of the open tab belongs to a session secret that is gone.
  it("fetches a new CSRF token and replays once when the server refuses the old one", async () => {
    fetchMock
      .mockResolvedValueOnce(answer(200, { token: "old" }))
      .mockResolvedValueOnce(answer(403, { error: "Invalid csrf token" }))
      .mockResolvedValueOnce(answer(200, { token: "new" }))
      .mockResolvedValueOnce(answer(200, { ok: true }));
    await expect(client.api.post("/api/vdm/x", {})).resolves.toEqual({ ok: true });
    expect(fetchMock.mock.calls[3][1].headers["X-CSRF-Token"]).toBe("new");
  });

  it("does not replay for ever, nor replay another refusal", async () => {
    fetchMock.mockImplementation(async (path: string) => (path.endsWith("/csrf") ? answer(200, { token: "t" }) : answer(403, { error: "Invalid csrf token" })));
    await expect(client.api.post("/api/vdm/x")).rejects.toMatchObject({ status: 403 });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (path: string) => (path.endsWith("/csrf") ? answer(200, { token: "t" }) : answer(403, { error: "Admin only" })));
    await expect(client.api.delete("/api/vdm/x")).rejects.toThrow("Admin only");
    expect(fetchMock.mock.calls.filter(([path]) => path === "/api/vdm/x")).toHaveLength(1);
  });

  it("announces an ended session, but not a wrong password", async () => {
    const expired = events(client.SESSION_EXPIRED_EVENT);
    fetchMock.mockImplementation(async (path: string) => (path.endsWith("/csrf") ? answer(200, { token: "t" }) : answer(401, { error: "Unauthorized" })));
    await expect(client.api.post("/api/vdm/auth/login", {})).rejects.toMatchObject({ status: 401 });
    expect(expired).toHaveLength(0);
    await expect(client.api.get("/api/vdm/vms")).rejects.toMatchObject({ status: 401 });
    expect(expired).toHaveLength(1);
  });

  it("reports a change lost to the network", async () => {
    const shown = events("vdm-api-error");
    fetchMock.mockResolvedValueOnce(answer(200, { token: "t" })).mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await expect(client.api.post("/api/vdm/x")).rejects.toMatchObject({ status: 0 });
    expect(shown).toEqual([expect.stringMatching(/cannot be reached/)]);
  });
});
