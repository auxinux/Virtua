import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configure, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { api, ApiError, SESSION_EXPIRED_EVENT } from "@/api/client";
import App from "@/App";

// The pages are loaded on demand, which takes a while on a busy machine.
configure({ asyncUtilTimeout: 10_000 });
vi.setConfig({ testTimeout: 30_000 });

let me: () => unknown;
const vm = (name: string, vcpus: number) => ({ name, state: "stopped", vcpus, memoryMb: 1024, nodeName: "n1", nodeDisplayName: "Node 1", disks: [], networks: [] });

beforeEach(() => {
  me = () => ({ id: 1, username: "admin", role: "admin" });
  vi.spyOn(api, "get").mockImplementation(async (path: string) => {
    if (path === "/api/vdm/auth/me") return me() as never;
    if (path.split("?")[0] === "/api/vdm/vms") return (path.includes("node=n2") ? [] : [vm("alpha", 2), vm("beta", 8)]) as never;
    if (path === "/api/vdm/vms/n1/alpha") return vm("alpha", 2) as never;
    if (path === "/api/vdm/vms/n1/beta") return vm("beta", 8) as never;
    if (path === "/api/vdm/nodes") return [{ name: "n1", displayName: "Node 1", status: "online" }, { name: "n2", displayName: "Node 2", status: "online" }] as never;
    if (path.endsWith("/storage") && path.includes("/nodes/")) return [{ name: "fast" }] as never;
    if (path.includes("/notes") || path.includes("/display-name") || path.includes("/settings") || path.includes("/count")) return {} as never;
    return [] as never;
  });
});
afterEach(() => { vi.restoreAllMocks(); Reflect.deleteProperty(window, "matchMedia"); });

function open(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[path]}><App /></MemoryRouter></QueryClientProvider>);
}

describe("session", () => {
  it("does not send a signed-in user to the login page when the VDM restarts", async () => {
    me = () => { throw new ApiError("Service unavailable", 503); };
    open("/vms");
    expect(await screen.findByText("Service unavailable")).toBeTruthy();
    expect(document.querySelector('input[type="password"]')).toBeNull();
    me = () => ({ id: 1, username: "admin", role: "admin" });
    fireEvent.click(screen.getByText("Try again"));
    expect((await screen.findAllByText("alpha")).length).toBeGreaterThan(0);
  });

  it("leads to the login page once the session is over", async () => {
    open("/vms");
    await screen.findAllByText("alpha");
    window.dispatchEvent(new CustomEvent(SESSION_EXPIRED_EVENT));
    await waitFor(() => expect(document.querySelector('input[type="password"]')).toBeTruthy());
    expect(screen.queryByText("alpha")).toBeNull();
  });
});

describe("guest page", () => {
  // The panel kept alpha's numbers for beta: Save resized the wrong VM.
  it("does not carry the form of one VM over to the next one", async () => {
    open("/inventory/vm/n1/alpha");
    fireEvent.click(await screen.findByRole("button", { name: /^config$/i }));
    const cpus = await screen.findByDisplayValue("2");
    fireEvent.change(cpus, { target: { value: "3" } });
    fireEvent.click(await screen.findByRole("button", { name: /beta/ }));
    await screen.findByRole("heading", { name: "beta" });
    fireEvent.click(await screen.findByRole("button", { name: /^config$/i }));
    expect(await screen.findByDisplayValue("8")).toBeTruthy();
    expect(screen.queryByDisplayValue("3")).toBeNull();
  });

  it("migrates to a pool the target has, and says the guest may be shut down", async () => {
    const post = vi.spyOn(api, "post").mockResolvedValue({} as never);
    open("/inventory/vm/n1/alpha");
    fireEvent.click(await screen.findByRole("button", { name: /migrate/i }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(screen.getByText("Local copy (direct)"));
    await waitFor(() => expect(dialog.querySelectorAll("select option").length).toBeGreaterThan(1));
    fireEvent.change(dialog.querySelector("select")!, { target: { value: "n2" } });
    await waitFor(() => expect(screen.getByRole("option", { name: "fast" })).toBeTruthy());
    fireEvent.click(screen.getByText("Start Migration"));
    await waitFor(() => expect(post).toHaveBeenCalledWith("/api/vdm/vms/n1/alpha/migrate",
      expect.objectContaining({ targetNode: "n2", targetStoragePool: "fast", deleteSource: true, shutdownSource: true })));
  });
});

describe("navigation on a narrow screen", () => {
  it("is a drawer that opens from the top bar and closes with Escape or a link", async () => {
    window.matchMedia = ((query: string) => ({ matches: query.includes("max-width: 1023"), addEventListener() {}, removeEventListener() {} })) as never;
    open("/vms");
    await screen.findAllByText("alpha");
    expect(screen.queryByRole("dialog", { name: "Navigation" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /open navigation/i }));
    const drawer = screen.getByRole("dialog", { name: "Navigation" });
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(drawer.isConnected).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: /open navigation/i }));
    fireEvent.click(screen.getByRole("link", { name: /tasks/i }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Navigation" })).toBeNull());
  });
});
