import { test, expect, type Page } from "@playwright/test";

type Sent = { path: string; method: string; bearer: string | null; body: any };

/** A Virtua server: rotating refresh tokens, its own access tokens, a switch to unplug it. */
class FakeServer {
  sent: Sent[] = [];
  down = false;
  /** Status answered to everything (maintenance, rate limit…). */
  failing: number | null = null;
  /** The next refresh is done but its answer never arrives. */
  loseRefreshAnswer = false;
  revoked = false;
  serial = 0;
  refresh: string;
  access = "";
  resources: unknown[];

  constructor(readonly endpoint: string, readonly user: string, readonly name: string) {
    this.refresh = `${name}-refresh-0`;
    this.resources = [{ id: `vm:${name}`, type: "vm", name: `machine-${name}`, node: name, state: "running", permissions: { console: true, power: true } }];
  }

  count(path: string) {
    return this.sent.filter((r) => r.path === path).length;
  }

  private tokens() {
    this.serial += 1;
    this.refresh = `${this.name}-refresh-${this.serial}`;
    this.access = `${this.name}-access-${this.serial}`;
    return { accessToken: this.access, refreshToken: this.refresh, expiresIn: 900 };
  }

  answer(request: any): { response?: unknown; error?: { kind: string; message: string } } {
    const body = request.body ? JSON.parse(request.body) : null;
    this.sent.push({ path: request.path, method: request.method, bearer: request.bearer, body });
    if (this.down) return { error: { kind: "connect", message: "Connexion refusée" } };
    const json = (value: unknown, status = 200) => ({ response: { status, contentType: "application/json", location: null, retryAfter: null, body: JSON.stringify(value) } });
    if (this.failing) return json({ error: "Service indisponible" }, this.failing);
    if (request.path === "/api/desktop/auth/login") {
      if (body.password !== "bon") return json({ error: "Invalid credentials" }, 401);
      this.revoked = false;
      return json({ ...this.tokens(), device: { id: "d1", name: "poste" }, user: { id: 1, username: this.user, role: "ADMIN" } });
    }
    if (request.path === "/api/desktop/auth/refresh") {
      const previous = `${this.name}-refresh-${this.serial - 1}`;
      // A token rotated a moment ago is accepted once more from this device.
      const known = body.refreshToken === this.refresh || (body.refreshToken === previous && body.installationId);
      if (this.revoked || !known) return json({ error: this.revoked ? "Device revoked" : "Invalid refresh token" }, 401);
      const next = this.tokens();
      if (this.loseRefreshAnswer) {
        this.loseRefreshAnswer = false;
        return { error: { kind: "network", message: "connection reset" } };
      }
      return json(next);
    }
    if (request.path === "/api/desktop/auth/logout") return json({ ok: true });
    if (this.revoked || request.bearer !== this.access) return json({ error: "Invalid access token" }, 401);
    if (request.path === "/api/desktop/me") {
      return json({ user: { id: 1, username: this.user, displayName: this.user, role: "ADMIN" }, device: { id: "d1", name: "poste" }, server: { name: this.name }, capabilities: { isAdmin: true, canCreate: { vm: true, lxc: true, docker: true } } });
    }
    if (request.path === "/api/desktop/resources") return json(this.resources);
    if (request.path === "/api/desktop/tasks") return json([]);
    return json({ error: "Not found" }, 404);
  }
}

/** The system around the app: it outlives the window, like the real keychain. */
class FakeSystem {
  secrets = new Map<string, { endpoint: string; secret: string }>();
  saved: string | null = null;
  legacyToken: string | null = null;
  constructor(readonly servers: FakeServer[]) {}

  native(cmd: string, args: any): { value?: unknown; error?: unknown } {
    switch (cmd) {
      case "runtime_platform": return { value: { os: "linux", arch: "amd64", mobile: false } };
      case "connection_secret_save": this.secrets.set(args.id, { endpoint: args.endpoint, secret: args.secret }); return { value: null };
      case "connection_secret_load": {
        const stored = this.secrets.get(args.id);
        return { value: stored && stored.endpoint === args.endpoint ? stored.secret : null };
      }
      case "connection_secret_clear": this.secrets.delete(args.id); return { value: null };
      case "connections_load": return { value: this.saved };
      case "connections_save": this.saved = args.json; return { value: null };
      case "load_refresh_token": return { value: this.legacyToken };
      case "clear_refresh_token": this.legacyToken = null; return { value: null };
      case "desktop_probe_server": return { value: { reachable: false, speaks: null, problem: "Connexion refusée" } };
      case "cloud_request": {
        const server = this.servers.find((s) => s.endpoint === args.request.endpoint);
        if (!server) return { error: { kind: "connect", message: `aucun serveur ${args.request.endpoint}` } };
        const { response, error } = server.answer(args.request);
        return error ? { error } : { value: response };
      }
      case "local_qemu_diagnostics": return { value: { os: "linux", hostArch: "amd64", accelerator: "kvm", ready: true, qemuImg: { available: true }, qemuSystemArm64: { available: true }, qemuSystemAmd64: { available: true }, homebrew: { available: false } } };
      case "local_list_vms": case "local_list_containers": return { value: [] };
      case "local_host_metrics": return { value: { totalCores: 8, totalMemoryGib: 16, virtualizationCores: 6, virtualizationMemoryGib: 8, cpuUsage: 10, memoryUsage: 20, storageUsage: 30, computerName: "Test Host" } };
      case "plugin:event|listen": return { value: 1 };
      default: return { value: null };
    }
  }
}

async function boot(page: Page, system: FakeSystem, storage: Record<string, string> = {}) {
  await page.exposeFunction("__native", (cmd: string, args: any) => system.native(cmd, args));
  await page.addInitScript((storage) => {
    // Only at the first launch: a reload is a restart of the app.
    if (!window.localStorage.getItem("test-launched")) {
      window.localStorage.setItem("test-launched", "1");
      for (const [key, value] of Object.entries(storage)) window.localStorage.setItem(key, value);
    }
    const win = window as any;
    win.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
    win.__TAURI_INTERNALS__ = {
      transformCallback: () => 1,
      invoke: async (cmd: string, args: any = {}) => {
        const { value, error } = await win.__native(cmd, JSON.parse(JSON.stringify(args)));
        if (error !== undefined) throw error;
        return value;
      },
    };
  }, storage);
}

const saved = (server: FakeServer, id: string, lastUsedAt = 1) => ({
  id, kind: "virtua", label: new URL(server.endpoint).host, endpoint: server.endpoint, username: server.user, installationId: "install-1", lastUsedAt, signedIn: true,
});

/** An app that already signed in to these servers, the first one being shown. */
async function signedIn(page: Page, servers: FakeServer[]) {
  const system = new FakeSystem(servers);
  servers.forEach((server, i) => system.secrets.set(`c${i}`, { endpoint: server.endpoint, secret: server.refresh }));
  await boot(page, system, {
    "auxinux-virtua-desktop-mode": "cloud",
    "auxinux-virtua-desktop-connections": JSON.stringify(servers.map((s, i) => saved(s, `c${i}`, servers.length - i))),
    "auxinux-virtua-desktop-active-connection": JSON.stringify({ cloud: "c0", proxmox: null }),
  });
  return system;
}

const machine = (page: Page, server: FakeServer) => page.getByText(`machine-${server.name}`).first();
const passwordField = (page: Page) => page.locator('input[type="password"]');

test("local -> cloud -> local -> cloud: no login, no logout, no new session", async ({ page }) => {
  const server = new FakeServer("https://a.lan:8441", "andre", "alpha");
  await signedIn(page, [server]);
  await page.goto("/");
  await expect(machine(page, server)).toBeVisible();
  for (let i = 0; i < 2; i += 1) {
    await page.getByRole("button", { name: "Local", exact: true }).click();
    await expect(page.getByText("Mode local", { exact: false }).first()).toBeVisible();
    await expect(machine(page, server)).toHaveCount(0);
    // The last inventory is there before the server answers anything.
    server.down = true;
    await page.getByRole("button", { name: "Cloud", exact: true }).click();
    await expect(machine(page, server)).toBeVisible({ timeout: 1000 });
    server.down = false;
    await page.getByRole("button", { name: "Réessayer" }).click();
    await expect(page.getByRole("button", { name: "Réessayer" })).toHaveCount(0);
    await expect(passwordField(page)).toHaveCount(0);
  }
  expect(server.count("/api/desktop/auth/login")).toBe(0);
  expect(server.count("/api/desktop/auth/logout")).toBe(0);
  expect(server.count("/api/desktop/auth/refresh")).toBe(1);
  expect(server.count("/api/desktop/me")).toBe(1);
});

test("changing mode from the menu keeps the session too", async ({ page }) => {
  const server = new FakeServer("https://a.lan:8441", "andre", "alpha");
  await signedIn(page, [server]);
  await page.goto("/");
  await expect(machine(page, server)).toBeVisible();
  await page.getByTitle("Changer de serveur").click();
  await page.screenshot({ path: "test-results/server-switcher.png" });
  await page.getByRole("menuitem", { name: /Changer de mode/ }).click();
  await expect(page.getByRole("button", { name: "Ouvrir a.lan:8441" })).toBeVisible();
  await page.screenshot({ path: "test-results/mode-page-cards.png" });
  await page.getByRole("button", { name: "Ouvrir a.lan:8441" }).click();
  await expect(machine(page, server)).toBeVisible();
  expect(server.count("/api/desktop/auth/logout")).toBe(0);
  expect(server.count("/api/desktop/auth/refresh")).toBe(1);
});

for (const [what, unplug] of [
  ["unreachable", (s: FakeServer, off: boolean) => { s.down = off; }],
  ["answering 503", (s: FakeServer, off: boolean) => { s.failing = off ? 503 : null; }],
  ["answering 429", (s: FakeServer, off: boolean) => { s.failing = off ? 429 : null; }],
] as const) {
  test(`restart with the server ${what}: the session waits and comes back`, async ({ page }) => {
    const server = new FakeServer("https://a.lan:8441", "andre", "alpha");
    const system = await signedIn(page, [server]);
    await page.goto("/");
    await expect(machine(page, server)).toBeVisible();
    unplug(server, true);
    await page.reload();
    await expect(page.getByRole("alert")).toContainText("Serveur injoignable");
    await expect(passwordField(page)).toHaveCount(0);
    expect(system.secrets.get("c0")?.secret).toBe(server.refresh);
    if (what === "unreachable") await page.screenshot({ path: "test-results/server-unreachable.png" });
    unplug(server, false);
    // By itself, with the back-off (15 s after a 429 that names no delay).
    await expect(machine(page, server)).toBeVisible({ timeout: 25_000 });
    expect(server.count("/api/desktop/auth/login")).toBe(0);
  });
}

test("an outage while the window is open keeps the inventory and recovers", async ({ page }) => {
  const server = new FakeServer("https://a.lan:8441", "andre", "alpha");
  await signedIn(page, [server]);
  await page.goto("/#/vms");
  await expect(machine(page, server)).toBeVisible();
  server.down = true;
  await expect(page.getByText("Affichage du dernier état connu.")).toBeVisible({ timeout: 20_000 });
  await expect(machine(page, server)).toBeVisible();
  await page.screenshot({ path: "test-results/server-stale.png" });
  server.down = false;
  await expect(page.getByText("Affichage du dernier état connu.")).toHaveCount(0, { timeout: 20_000 });
});

test("a refresh whose answer is lost is repeated with the same token", async ({ page }) => {
  const server = new FakeServer("https://a.lan:8441", "andre", "alpha");
  const system = await signedIn(page, [server]);
  server.loseRefreshAnswer = true;
  await page.goto("/");
  await expect(machine(page, server)).toBeVisible();
  const refreshes = server.sent.filter((r) => r.path === "/api/desktop/auth/refresh");
  expect(refreshes.map((r) => r.body.refreshToken)).toEqual(["alpha-refresh-0", "alpha-refresh-0"]);
  expect(refreshes.every((r) => r.body.installationId === "install-1")).toBe(true);
  expect(system.secrets.get("c0")?.secret).toBe(server.refresh);
});

test("a revoked device is asked to sign in again, address and account filled in", async ({ page }) => {
  const server = new FakeServer("https://a.lan:8441", "andre", "alpha");
  const system = await signedIn(page, [server]);
  server.revoked = true;
  await page.goto("/");
  await expect(passwordField(page)).toBeVisible();
  expect(system.secrets.size).toBe(0);
  await expect(page.locator('input[value="andre"]')).toBeVisible();
  await page.screenshot({ path: "test-results/server-login-again.png" });
  await passwordField(page).fill("bon");
  await page.getByRole("button", { name: "Connecter", exact: true }).click();
  await expect(machine(page, server)).toBeVisible();
  // Same card, not a second one.
  expect(JSON.parse(system.saved ?? "[]")).toHaveLength(1);
  expect(system.secrets.get("c0")).toEqual({ endpoint: server.endpoint, secret: server.refresh });
  expect(JSON.stringify([...system.secrets.values()]) + system.saved + await page.evaluate(() => JSON.stringify(localStorage))).not.toContain("bon\"");
});

test("two servers: each keeps its own tokens, never sent to the other", async ({ page }) => {
  const a = new FakeServer("https://a.lan:8441", "andre", "alpha");
  const b = new FakeServer("http://b.lan:8440", "admin", "beta");
  const system = await signedIn(page, [a, b]);
  await page.goto("/");
  const open = async (host: string) => {
    await page.getByTitle("Changer de serveur").click();
    await page.getByRole("menuitem", { name: new RegExp(host) }).click();
  };
  await expect(machine(page, a)).toBeVisible();
  for (let i = 0; i < 3; i += 1) {
    await open("b.lan:8440");
    await expect(machine(page, b)).toBeVisible();
    await expect(machine(page, a)).toHaveCount(0);
    await open("a.lan:8441");
    await expect(machine(page, a)).toBeVisible();
    await expect(machine(page, b)).toHaveCount(0);
  }
  const tokens = (s: FakeServer) => JSON.stringify(s.sent.map((r) => [r.bearer, r.body?.refreshToken]));
  expect(tokens(a)).not.toContain("beta-");
  expect(tokens(b)).not.toContain("alpha-");
  expect(a.count("/api/desktop/auth/refresh")).toBe(1);
  expect(b.count("/api/desktop/auth/refresh")).toBe(1);
  expect(system.secrets.get("c0")?.secret).toBe(a.refresh);
  expect(system.secrets.get("c1")?.secret).toBe(b.refresh);
});

test("adding a second server keeps the first one open", async ({ page }) => {
  const a = new FakeServer("https://a.lan:8441", "andre", "alpha");
  const b = new FakeServer("https://b.lan:8441", "admin", "beta");
  const system = await signedIn(page, [a]);
  system.servers.push(b);
  await page.goto("/");
  await expect(machine(page, a)).toBeVisible();
  await page.getByTitle("Changer de serveur").click();
  await page.getByRole("menuitem", { name: /Ajouter un serveur/ }).click();
  await page.getByPlaceholder("https://virtua.example.com").fill("b.lan:8441");
  await passwordField(page).fill("bon");
  await page.screenshot({ path: "test-results/server-add.png" });
  await page.getByRole("button", { name: "Connecter", exact: true }).click();
  await expect(machine(page, b)).toBeVisible();
  await page.reload();
  await expect(machine(page, b)).toBeVisible();
  await page.getByTitle("Changer de serveur").click();
  await page.getByRole("menuitem", { name: /a\.lan/ }).click();
  await expect(machine(page, a)).toBeVisible();
  expect(a.count("/api/desktop/auth/login")).toBe(0);
});

test("signing out asks first, then revokes only that server", async ({ page }) => {
  const a = new FakeServer("https://a.lan:8441", "andre", "alpha");
  const b = new FakeServer("https://b.lan:8441", "admin", "beta");
  const system = await signedIn(page, [a, b]);
  await page.goto("/");
  await expect(machine(page, a)).toBeVisible();
  await page.getByRole("button", { name: "Se déconnecter de ce serveur" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("la session reste ouverte");
  await page.screenshot({ path: "test-results/server-sign-out.png" });
  await dialog.getByRole("button", { name: "Annuler" }).click();
  expect(a.count("/api/desktop/auth/logout")).toBe(0);
  await page.getByRole("button", { name: "Se déconnecter de ce serveur" }).click();
  await dialog.getByRole("button", { name: "Se déconnecter", exact: true }).click();
  await expect(passwordField(page)).toBeVisible();
  expect(a.count("/api/desktop/auth/logout")).toBe(1);
  expect(b.count("/api/desktop/auth/logout")).toBe(0);
  expect([...system.secrets.keys()]).toEqual(["c1"]);
  // The other one still opens in one click; this one asks for the password.
  await page.getByRole("button", { name: "Ouvrir b.lan:8441" }).click();
  await expect(machine(page, b)).toBeVisible();
});

test("forgetting a server removes its card and its credentials", async ({ page }) => {
  const a = new FakeServer("https://a.lan:8441", "andre", "alpha");
  const system = await signedIn(page, [a]);
  await page.goto("/#/settings");
  await page.getByRole("button", { name: /^Oublier ce serveur/ }).click();
  await page.getByRole("button", { name: "Oublier ce serveur", exact: true }).last().click();
  await expect(passwordField(page)).toBeVisible();
  await expect(page.getByText("a.lan:8441")).toHaveCount(0);
  expect(system.secrets.size).toBe(0);
  await expect.poll(() => system.saved).toBe("[]");
});

test("the single session of 0.7 is taken over without a login", async ({ page }) => {
  const server = new FakeServer("https://a.lan:8441", "andre", "alpha");
  const system = new FakeSystem([server]);
  system.legacyToken = server.refresh;
  await boot(page, system, {
    "auxinux-virtua-desktop-mode": "cloud",
    "auxinux:virtua:endpoint": server.endpoint,
    "auxinux:virtua:installation-id": "install-old",
  });
  await page.goto("/");
  await expect(machine(page, server)).toBeVisible();
  expect(server.count("/api/desktop/auth/login")).toBe(0);
  expect(server.sent[0].body).toMatchObject({ refreshToken: "alpha-refresh-0", installationId: "install-old" });
  expect(system.legacyToken).toBeNull();
  expect([...system.secrets.values()]).toEqual([{ endpoint: server.endpoint, secret: server.refresh }]);
  // The account name was unknown to 0.7.
  await expect.poll(() => JSON.parse(system.saved ?? "[]")[0]?.username).toBe("andre");
  await page.reload();
  await expect(machine(page, server)).toBeVisible();
  expect(server.count("/api/desktop/auth/login")).toBe(0);
});

test("the polling settles down when nothing happens and stops when hidden", async ({ page }) => {
  const server = new FakeServer("https://a.lan:8441", "andre", "alpha");
  await signedIn(page, [server]);
  await page.clock.install();
  await page.goto("/");
  await expect(machine(page, server)).toBeVisible();
  server.sent = [];
  for (let i = 0; i < 60; i += 1) {
    await page.clock.runFor(1000);
    await page.waitForTimeout(5);
  }
  const visible = server.sent.length;
  expect(visible).toBeGreaterThan(2);
  expect(visible).toBeLessThanOrEqual(14);
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.clock.runFor(15_000);
  server.sent = [];
  await page.clock.runFor(120_000);
  expect(server.sent).toHaveLength(0);
});

test("the buttons act on the row that was clicked, not on the first one", async ({ page }) => {
  const server = new FakeServer("https://a.lan:8441", "andre", "alpha");
  const rights = { canView: true, canPower: true, canConsole: true, canSnapshot: true, canCreate: true };
  server.resources = ["un", "deux", "trois"].map((name) => ({ id: `vm:${name}`, type: "vm", name, node: "alpha", state: "stopped", permissions: rights }));
  await signedIn(page, [server]);
  await page.goto("/#/vms");
  await page.getByRole("row", { name: /deux/ }).getByText("alpha").click();
  await page.getByRole("button", { name: "Demarrer", exact: true }).click();
  await expect.poll(() => server.sent.filter((r) => r.method === "POST" && !r.path.includes("/auth/")).map((r) => decodeURIComponent(r.path))).toEqual([expect.stringContaining("vm:deux")]);
  await page.locator("main").getByRole("link", { name: "trois" }).click();
  await expect(page).toHaveURL(/resources\/vm:trois/);
});

test("polls that bring nothing new do not redraw the page", async ({ page }) => {
  const server = new FakeServer("https://a.lan:8441", "andre", "alpha");
  server.resources = Array.from({ length: 200 }, (_, i) => ({ id: `vm:m${i}`, type: "vm", name: `m${i}`, node: "alpha", state: "running", cpuPercent: 1, permissions: { canView: true } }));
  await signedIn(page, [server]);
  await page.goto("/#/vms");
  await expect(page.getByRole("link", { name: "m199" })).toBeVisible();
  await page.waitForTimeout(1000);
  await page.evaluate(() => {
    (window as any).mutations = [];
    new MutationObserver((records) => records.forEach((r) => (window as any).mutations.push((r.target as any).parentElement?.closest("tr") ? "row" : "other")))
      .observe(document.querySelector("main")!, { subtree: true, childList: true, characterData: true, attributes: true });
  });
  const polls = () => server.count("/api/desktop/resources");
  const before = polls();
  await expect.poll(polls, { timeout: 30_000 }).toBeGreaterThanOrEqual(before + 2);
  expect(await page.evaluate(() => (window as any).mutations)).toEqual([]);
  // One machine changed: one cell of one row.
  (server.resources[42] as any).cpuPercent = 55;
  await expect(page.getByRole("row", { name: /m42 / })).toContainText("55%", { timeout: 20_000 });
  expect(await page.evaluate(() => (window as any).mutations.length)).toBeLessThanOrEqual(2);
});
