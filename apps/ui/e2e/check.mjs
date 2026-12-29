#!/usr/bin/env node
/**
 * Browser checks of the web interface against a fake API: no server, no root.
 *
 *   npm run build:ui && npm run test:ui            everything (about a minute)
 *   npm run test:ui -- pages                       only the page/size sweep
 *   npm run test:ui -- select,detail               only these scenarios
 *   SHOTS=/some/dir npm run test:ui                also save screenshots
 *
 * Playwright comes from Desktop_client (cd Desktop_client && npm ci && npx
 * playwright install chromium).
 */
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import path from "node:path";
import { preview } from "vite";
import { WebSocketServer } from "ws";
import { install } from "./mock.mjs";

const uiRoot = fileURLToPath(new URL("..", import.meta.url));
const { chromium } = createRequire(path.join(uiRoot, "../../Desktop_client/package.json"))("@playwright/test");
const shotsDir = process.env.SHOTS;
if (shotsDir) fs.mkdirSync(shotsDir, { recursive: true });
if (!fs.existsSync(path.join(uiRoot, "dist/index.html"))) throw new Error("Build the interface first: npm run build:ui");

const server = await preview({ root: uiRoot, logLevel: "error", preview: { port: 0, host: "127.0.0.1", proxy: {} } });
const base = `http://127.0.0.1:${server.httpServer.address().port}`;
const browser = await chromium.launch();

const SIZES = { desktop: [1440, 900], laptop: [1280, 720], tablet: [820, 1180], phone: [390, 844] };
const PAGES = [
  "/dashboard", "/host", "/host/shell", "/health", "/console", "/create", "/vms", "/vms/create", "/vms/quick-create", "/vms/disposable", "/vms/web01",
  "/lxc", "/lxc/create", "/lxc/dns", "/docker", "/docker/create", "/docker/compose", "/docker/volumes", "/docker/0abcdef01234",
  "/storage", "/storage/pools/local", "/storage/isos", "/storage/backups", "/templates", "/network", "/network/firewall",
  "/users", "/users/2", "/audit", "/crashes", "/settings", "/account", "/desktop", "/about",
];

let failures = 0;
const check = (name, passed, details = "") => {
  if (!passed) failures++;
  if (!passed || process.env.VERBOSE) console.log(passed ? "ok  " : "FAIL", name, passed ? "" : details);
};
const shot = (page, name) => (shotsDir ? page.screenshot({ path: path.join(shotsDir, `${name}.png`) }) : undefined);

async function open(size, route, { lang = "FR", theme = "dark", prepare } = {}) {
  const [width, height] = SIZES[size];
  const touch = size === "phone" || size === "tablet";
  const context = await browser.newContext({ viewport: { width, height }, isMobile: size === "phone", hasTouch: touch });
  await context.addInitScript(([l, t]) => {
    localStorage.setItem("auxinux-lang", l);
    localStorage.setItem("auxinux-theme", t);
  }, [lang, theme]);
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  page.errors = [];
  page.sent = [];
  page.on("pageerror", (error) => page.errors.push(error.message));
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (request.method() !== "GET") page.sent.push(`${request.method()} ${url.pathname}${url.search}`);
  });
  await install(page);
  await prepare?.(page);
  await page.goto(base + route);
  await page.locator("main").waitFor();
  await page.waitForTimeout(500);
  return page;
}
const crashed = (page) => page.getByText(/pu s'afficher|failed to display/).count();
const dialog = (page) => page.locator("[data-modal]");

/** One page at one size: it displays, and nothing sticks out sideways. */
async function look(size, route, options) {
  const page = await open(size, route, options);
  const overflow = await page.evaluate(() => {
    const main = document.querySelector("main");
    return Math.max(document.documentElement.scrollWidth - innerWidth, main.scrollWidth - main.clientWidth);
  });
  check(`${size} ${route}: displays`, !page.errors.length && !(await crashed(page)), page.errors.join(" | "));
  check(`${size} ${route}: fits the width`, overflow <= 0, `${overflow}px too wide`);
  await shot(page, `${size}${route.replace(/\W+/g, "_")}`);
  await page.context().close();
}
const sweep = (size, options) => Object.fromEntries(PAGES.map((route) => [`pages-${size}${route}`, () => look(size, route, options)]));

const SCENARIOS = {
  ...sweep("desktop", { lang: "EN", theme: "light" }),
  ...sweep("laptop"),
  ...sweep("tablet"),
  ...sweep("phone"),

  async power() {
    const page = await open("desktop", "/dashboard");
    await page.getByRole("button", { name: /Arrêter gitlab/ }).click();
    await page.waitForTimeout(300);
    check("dashboard: Stop asks for a clean shutdown", page.sent.includes("POST /api/vms/gitlab/shutdown"), page.sent.join());
    await page.getByRole("button", { name: /Démarrer wiki/ }).click();
    await page.waitForTimeout(300);
    check("dashboard: Start a container", page.sent.includes("POST /api/lxc/wiki/start"), page.sent.join());
  },

  async delete() {
    const page = await open("desktop", "/vms");
    await page.getByRole("button", { name: /Supprimer gitlab/ }).click();
    const button = dialog(page).locator("button.btn-danger");
    const input = dialog(page).locator("input.input");
    check("delete: locked until the name is typed", await button.isDisabled());
    await input.fill("gitla");
    check("delete: still locked on a partial name", await button.isDisabled());
    await input.fill("gitlab");
    await dialog(page).locator("input[type=checkbox]").uncheck();
    await button.click();
    await page.waitForTimeout(400);
    check("delete: disks kept when unticked", page.sent.includes("DELETE /api/vms/gitlab?deleteDisks=false"), page.sent.join());
    check("delete: dialog closed", !(await dialog(page).count()));
  },

  async select() {
    const page = await open("desktop", "/vms/create");
    const select = page.getByRole("combobox").nth(1);
    const lists = () => page.getByRole("listbox").count();
    await select.click();
    check("select: opens", (await lists()) === 1);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await page.waitForTimeout(100);
    check("select: Enter chooses and closes", !(await lists()) && !(await select.innerText()).includes("Linux"));
    await select.click();
    await page.keyboard.press("Escape");
    check("select: Escape closes", !(await lists()));
  },

  async longSelect() {
    const page = await open("desktop", "/vms/create");
    const count = await page.getByRole("combobox").count();
    let long = 0;
    for (let i = 0; i < count && long <= 12; i++) {
      const field = page.getByRole("combobox").nth(i);
      if (await field.isDisabled()) continue;
      await field.click();
      long = await page.getByRole("option").count();
      if (long <= 12) await page.keyboard.press("Escape");
    }
    check("long select: found one", long > 12);
    const list = page.getByRole("listbox");
    await list.hover();
    for (let i = 0; i < 4; i++) {
      await page.mouse.wheel(0, 120);
      await page.waitForTimeout(120);
    }
    const top = await list.evaluate((element) => element.scrollTop);
    check("long select: the wheel scrolls it", top > 150, `scrollTop ${top}`);
    await page.keyboard.press("Tab");
    const at = await page.evaluate(() => !!document.activeElement?.closest("main"));
    check("long select: Tab stays in the form", at);
  },

  async selectInDialog() {
    const page = await open("phone", "/network");
    await page.getByRole("button", { name: /Créer un pont/ }).tap();
    await dialog(page).getByRole("combobox").first().tap();
    await page.waitForTimeout(250);
    await shot(page, "phone-select");
    check("phone select: opens over the dialog", (await page.getByRole("listbox").count()) === 1);
    await page.getByRole("option").nth(1).tap();
    await page.waitForTimeout(200);
    check("phone select: the dialog stays", !(await page.getByRole("listbox").count()) && (await dialog(page).count()) === 1);
  },

  async escape() {
    const page = await open("desktop", "/network");
    await page.getByRole("button", { name: /Créer un pont/ }).click();
    await dialog(page).getByRole("combobox").first().click();
    await page.mouse.click(20, 450);
    await page.waitForTimeout(150);
    check("click beside a list: the dialog stays", (await dialog(page).count()) === 1 && !(await page.getByRole("listbox").count()));
    await page.keyboard.press("Control+k");
    await page.waitForTimeout(150);
    await page.keyboard.press("Escape");
    await page.waitForTimeout(150);
    check("Escape: closes the palette only", (await dialog(page).count()) === 1);
    await dialog(page).getByRole("combobox").first().click();
    await page.keyboard.press("Escape");
    await page.waitForTimeout(150);
    check("Escape: closes the list only", (await dialog(page).count()) === 1 && !(await page.getByRole("listbox").count()));
    await page.keyboard.press("Escape");
    await page.waitForTimeout(150);
    check("Escape: then the dialog", !(await dialog(page).count()));
  },

  async palette() {
    const page = await open("desktop", "/dashboard");
    await page.keyboard.press("Control+k");
    await page.waitForTimeout(200);
    await page.keyboard.type("gitl");
    await page.waitForTimeout(150);
    await page.keyboard.press("Enter");
    await page.waitForTimeout(500);
    check("palette: opens the machine", page.url().endsWith("/vms/gitlab"), page.url());
  },

  async drawer() {
    const page = await open("phone", "/dashboard");
    await page.getByRole("button", { name: "Menu", exact: true }).last().tap();
    await page.waitForTimeout(350);
    await page.getByRole("link", { name: "Pare-feu" }).tap();
    await page.waitForTimeout(500);
    check("phone menu: opens the page", page.url().endsWith("/network/firewall"), page.url());
    await page.getByRole("button", { name: /Tâches/ }).last().tap();
    await page.waitForTimeout(350);
    await shot(page, "phone-tasks");
    check("phone menu: no error", !page.errors.length, page.errors.join());
  },

  /** A tiny VNC server: the session must come back after a cut. */
  async vnc() {
    const sockets = [];
    const asked = []; // resolutions the console asked the VM to take
    const vncServer = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    vncServer.on("connection", (socket) => {
      sockets.push(socket);
      let step = 0;
      socket.send(Buffer.from("RFB 003.008\n"));
      socket.on("message", (data) => {
        if (step > 3 && data[0] === 251) asked.push(`${data.readUInt16BE(2)}x${data.readUInt16BE(4)}`);
        step++;
        if (step === 1) socket.send(Buffer.from([1, 1])); // one security type: none
        else if (step === 2) socket.send(Buffer.from([0, 0, 0, 0]));
        else if (step === 3) {
          const init = Buffer.alloc(24 + 4);
          init.writeUInt16BE(1280, 0);
          init.writeUInt16BE(800, 2);
          Buffer.from([32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 16, 8, 0]).copy(init, 4);
          init.writeUInt32BE(4, 20);
          init.write("test", 24);
          socket.send(init);
          // "This screen can be resized" (ExtendedDesktopSize), as QEMU says.
          const screen = Buffer.alloc(4 + 12 + 4 + 16);
          screen.writeUInt16BE(1, 2);
          for (const at of [8, 28]) { screen.writeUInt16BE(1280, at); screen.writeUInt16BE(800, at + 2); }
          screen.writeInt32BE(-308, 12);
          screen[16] = 1;
          setTimeout(() => socket.send(screen), 100);
        }
      });
    });
    const prepare = (page) => page.route("**/vnc-ticket", (route) => route.fulfill({ json: { url: `ws://127.0.0.1:${vncServer.address().port}` } }));
    const page = await open("desktop", "/vms/gitlab", { prepare });
    const main = page.locator("main");
    await main.getByRole("tab", { name: "Console", exact: true }).click();
    await main.locator("canvas").first().waitFor();
    await page.waitForTimeout(1_800);
    const before = sockets.length;
    sockets.at(-1).close();
    await main.getByText("Connexion perdue, reconnexion…").waitFor({ timeout: 3_000 });
    await page.waitForTimeout(2_500);
    check("VNC: reconnects by itself after a cut", sockets.length === before + 1, `${before} then ${sockets.length} connections`);
    check("VNC: no message left once back", !(await main.getByText(/Connexion perdue/).count()));
    // A Linux text console does not follow a smaller resolution: its last lines are cut.
    const canvas = await main.locator("canvas").first().boundingBox();
    const box = await main.locator("canvas").first().evaluate((el) => { const r = el.parentElement.parentElement.getBoundingClientRect(); return { bottom: r.bottom, right: r.right }; });
    check("VNC: the VM keeps its resolution", asked.length === 0, asked.join());
    check("VNC: the whole screen is visible", canvas.y + canvas.height <= box.bottom + 1 && canvas.x + canvas.width <= box.right + 1, JSON.stringify({ canvas, box }));
    await shot(page, "vnc");
    const adapt = main.getByRole("button", { name: "Adapter la résolution" });
    await adapt.click();
    await page.waitForTimeout(400);
    check("VNC: adapts when asked to", asked.length === 1 && asked[0] !== "1280x800", asked.join());
    await adapt.click();
    await page.waitForTimeout(400);
    check("VNC: gives the resolution back", asked.at(-1) === "1280x800", asked.join());
    vncServer.close();
  },

  async detail() {
    const page = await open("desktop", "/vms/gitlab");
    await page.getByRole("button", { name: "Plus d'actions" }).click();
    await page.getByText("Forcer l'arrêt").click();
    await page.waitForTimeout(200);
    check("force stop: asks first", !page.sent.some((call) => call.endsWith("/forceStop")));
    await dialog(page).locator(".btn-danger").click();
    await page.waitForTimeout(300);
    check("force stop: sent once confirmed", page.sent.filter((call) => call.endsWith("/forceStop")).length === 1, page.sent.join());
    for (const name of await page.locator("main").getByRole("tab").allInnerTexts()) {
      await page.locator("main").getByRole("tab", { name, exact: true }).click();
      await page.waitForTimeout(350);
      check(`VM tab ${name}`, !page.errors.length && !(await crashed(page)), page.errors.join());
    }
  },
};

const wanted = process.argv[2]?.split(",");
const queue = Object.keys(SCENARIOS).filter((name) => !wanted || wanted.some((w) => name === w || name.startsWith(`${w}-`) || name.startsWith(`${w}/`)));
if (!queue.length) throw new Error(`Unknown scenario. Known: pages, pages-phone, ${Object.keys(SCENARIOS).filter((n) => !n.startsWith("pages")).join(", ")}`);
const total = queue.length;
await Promise.all(Array.from({ length: 8 }, async () => {
  for (let name; (name = queue.shift()); ) {
    try {
      await SCENARIOS[name]();
    } catch (error) {
      check(name, false, error.message.split("\n").slice(0, 3).join(" "));
    }
  }
}));
await browser.close();
await server.close();
console.log(failures ? `${failures} check(s) failed` : `All good (${total} pages and scenarios)`);
process.exit(failures ? 1 : 0);
