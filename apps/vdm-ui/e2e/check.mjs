#!/usr/bin/env node
/**
 * Browser checks of the VDM interface against a fake API: no server, no root.
 *
 *   npm run build:vdm-ui && npm run test:vdm-ui:browser      everything (under a minute)
 *   npm run test:vdm-ui:browser -- pages-phone,order         only these scenarios
 *   SHOTS=/some/dir npm run test:vdm-ui:browser              also save screenshots
 *
 * Playwright comes from Desktop_client (cd Desktop_client && npm ci && npx
 * playwright install chromium).
 */
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import path from "node:path";
import { preview } from "vite";
import { install } from "./mock.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const { chromium } = createRequire(path.join(root, "../../Desktop_client/package.json"))("@playwright/test");
const shotsDir = process.env.SHOTS;
if (shotsDir) fs.mkdirSync(shotsDir, { recursive: true });
if (!fs.existsSync(path.join(root, "dist/index.html"))) throw new Error("Build the interface first: npm run build:vdm-ui");

const server = await preview({ root, logLevel: "error", preview: { port: 0, host: "127.0.0.1", proxy: {} } });
const base = `http://127.0.0.1:${server.httpServer.address().port}`;
const browser = await chromium.launch();

const SIZES = { desktop: [1440, 900], laptop: [1280, 720], tablet: [820, 1180], phone: [390, 844] };
const PAGES = [
  "/dashboard", "/inventory", "/vms", "/lxc", "/docker", "/docker/compose", "/docker/volumes", "/nodes", "/nodes/virtua01", "/nodes/edge-montreal",
  "/storage", "/storage/nas-main", "/storage/nas-old", "/local-storage", "/isos", "/backups", "/tasks", "/logs", "/settings",
  "/inventory/vm/virtua01/web01", "/inventory/lxc/virtua01/dns", "/inventory/docker/virtua01/0abcdef01234",
];

let failures = 0;
const check = (name, passed, details = "") => {
  if (!passed) failures++;
  if (!passed || process.env.VERBOSE) console.log(passed ? "ok  " : "FAIL", name, passed ? "" : details);
};
const shot = (page, name) => (shotsDir ? page.screenshot({ path: path.join(shotsDir, `${name}.png`) }) : undefined);

async function open(size, route, { lang = "fr", theme = "dark", storage = {}, clock = false, ...api } = {}) {
  const [width, height] = SIZES[size];
  const context = await browser.newContext({ viewport: { width, height }, isMobile: size === "phone", hasTouch: size === "phone" || size === "tablet", locale: lang === "fr" ? "fr-CA" : "en-CA" });
  await context.addInitScript((values) => { for (const [key, value] of Object.entries(values)) if (localStorage.getItem(key) === null) localStorage.setItem(key, value); }, { "vdm-lang": lang, "auxinux-theme": theme, ...storage });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  page.errors = [];
  page.sent = [];
  page.on("pageerror", (error) => page.errors.push(error.message));
  page.on("request", (request) => { if (request.method() !== "GET") page.sent.push(`${request.method()} ${new URL(request.url()).pathname}`); });
  if (clock) await page.clock.install();
  await install(page, api);
  await page.goto(base + route);
  await page.locator(api.loggedOut ? "form" : "main h1").first().waitFor();
  await page.waitForTimeout(400);
  return page;
}
const crashed = (page) => page.getByText(/Un problème est survenu|Something went wrong/).count();
const overflow = (page) => page.evaluate(() => {
  const main = document.querySelector("main");
  return Math.max(document.documentElement.scrollWidth - innerWidth, main ? main.scrollWidth - main.clientWidth : 0);
});

/** One page at one size: it displays, nothing sticks out sideways, and every button has a name. */
async function look(size, route, options, name = `${size}${route.replace(/\W+/g, "_")}`) {
  const page = await open(size, route, options);
  check(`${name}: displays`, !page.errors.length && !(await crashed(page)), page.errors.join(" | "));
  const wide = await overflow(page);
  check(`${name}: fits the width`, wide <= 0, `${wide}px too wide`);
  const nameless = await page.evaluate(() => [...document.querySelectorAll("button, a[href]")].filter((el) => !el.textContent.trim() && !el.getAttribute("aria-label") && !el.title).map((el) => el.outerHTML.slice(0, 120)));
  check(`${name}: every button has a name`, !nameless.length, nameless.join(" | "));
  await shot(page, name);
  await page.context().close();
}
const sweep = (size, options) => Object.fromEntries(PAGES.map((route) => [`pages-${size}${route}`, () => look(size, route, options)]));
const machines = (page) => page.locator("main tbody td[data-cell=title]").allInnerTexts();

const SCENARIOS = {
  ...sweep("desktop"),
  ...sweep("laptop", { lang: "en", theme: "light" }),
  ...sweep("tablet", { theme: "light" }),
  ...sweep("phone"),
  "states/login": () => look("desktop", "/", { loggedOut: true }, "login"),
  "states/login-phone": () => look("phone", "/", { loggedOut: true }, "login_phone"),
  "states/empty": async () => { for (const route of ["/dashboard", "/inventory", "/storage", "/nodes"]) await look("desktop", route, { empty: true }, `empty${route.replace("/", "_")}`); },
  "states/first-password": async () => {
    const page = await open("desktop", "/dashboard", { mustChangePassword: true });
    check("temporary password: leads to the settings", page.url().endsWith("/settings"));
    await page.context().close();
  },

  // The fake API answers in another order each time: nodes and machines must stay put.
  async order() {
    const page = await open("desktop", "/inventory", { clock: true });
    for (const route of ["/inventory", "/nodes", "/dashboard"]) {
      await page.locator(`aside a[href='${route}']`).first().click();
      await page.waitForTimeout(300);
      const nodes = () => page.locator("main a[href^='/nodes/']").evaluateAll((links) => links.map((a) => a.getAttribute("href")));
      const read = async () => JSON.stringify([await page.locator("aside a").evaluateAll((links) => links.map((a) => a.getAttribute("href"))), await nodes(), await machines(page)]);
      const before = await read();
      let answers = 0;
      const count = (response) => { if (/\/api\/vdm\/(nodes|vms|lxc|docker|summary)$/.test(response.url())) answers++; };
      page.on("response", count);
      for (let i = 0; i < 3; i++) {
        await page.clock.runFor(31_000);
        await page.waitForTimeout(150);
        const now = await read();
        check(`order: ${route} stays the same`, now === before, `${before}\n     ${now}`);
      }
      page.off("response", count);
      check(`order: ${route} was refreshed meanwhile`, answers >= 9, `${answers} answers`);
      check(`order: ${route} follows the menu`, (await nodes()).slice(-4).join() === ["edge-montreal", "virtua01", "virtua02", "virtua10"].map((name) => `/nodes/${name}`).join(), (await nodes()).join());
    }
    await page.context().close();
  },

  async power() {
    const page = await open("desktop", "/inventory");
    await page.locator("tr", { hasText: "gitlab" }).getByRole("button", { name: /Démarrer/ }).click();
    await page.waitForTimeout(200);
    check("power: Start is sent to the node of the machine", page.sent.includes("POST /api/vdm/vms/virtua10/gitlab/action"), page.sent.join());
    await page.locator("tr", { hasText: "web02" }).getByRole("button", { name: /Éteindre/ }).click();
    const dialog = page.getByRole("dialog");
    await dialog.waitFor();
    await shot(page, "confirm");
    check("power: a shutdown asks first", !page.sent.some((call) => call.includes("web02")), page.sent.join());
    await dialog.getByRole("button", { name: "Éteindre" }).click();
    await page.waitForTimeout(200);
    check("power: then is sent", page.sent.some((call) => call.includes("web02/action")), page.sent.join());
  },

  async menu() {
    const page = await open("desktop", "/inventory");
    await page.locator("tr", { hasText: "Site vitrine" }).click({ button: "right" });
    await page.getByText("Migrer…").waitFor();
    await shot(page, "context_menu");
    await page.getByText("Migrer…").click();
    const dialog = page.getByRole("dialog");
    await dialog.waitFor();
    await dialog.getByText("Copie locale (directe)").click();
    await dialog.getByRole("combobox", { name: /Nœud de destination/ }).click();
    check("migrate: offers the other nodes that answer", (await page.getByRole("option").allInnerTexts()).join() === "Choisir un nœud…,Virtua 02,Virtua 10" || (await page.getByRole("option").count()) >= 2, (await page.getByRole("option").allInnerTexts()).join());
    await page.getByRole("option", { name: /Virtua 02/ }).click();
    await page.waitForTimeout(300);
    await shot(page, "migrate");
    check("migrate: the dialog is still open", await dialog.isVisible());
  },

  async create() {
    for (const [size, label] of [["desktop", "Machine virtuelle"], ["phone", "Conteneur LXC"]]) {
      const page = await open(size, "/inventory");
      await page.locator("main").getByRole("button", { name: /Créer/ }).first().click();
      await page.getByRole("button", { name: label }).or(page.getByRole("menuitem", { name: label })).last().click();
      await page.getByRole("dialog").waitFor();
      await page.waitForTimeout(400);
      await shot(page, `create_${size}`);
      const dialog = page.getByRole("dialog").last();
      const box = await dialog.boundingBox();
      check(`create ${size}: the dialog fits`, box.x >= 0 && box.x + box.width <= SIZES[size][0] && box.y >= 0 && box.y + box.height <= SIZES[size][1], JSON.stringify(box));
      if (size === "phone") {
        await dialog.getByRole("combobox", { name: /Modèle/ }).click();
        await page.waitForTimeout(300);
        await shot(page, "select_phone");
        check("select phone: the sheet shows its entries", (await page.getByRole("option").count()) > 8);
      }
      await page.context().close();
    }
  },

  async palette() {
    const page = await open("desktop", "/dashboard");
    await page.keyboard.press("Control+k");
    await page.keyboard.type("gitlab");
    await page.waitForTimeout(200);
    await shot(page, "palette");
    await page.keyboard.press("Enter");
    await page.waitForURL(/\/inventory\/vm\/virtua10\/gitlab/);
    check("palette: opens the machine", true);
  },

  async tasks() {
    const page = await open("desktop", "/dashboard");
    await page.getByRole("button", { name: /tâche en cours|Tâches/ }).first().click();
    await page.waitForTimeout(300);
    await shot(page, "task_panel");
    check("task panel: shows the running task", (await page.getByText("42").count()) > 0);
    await page.keyboard.press("Escape");
  },

  async drawer() {
    const page = await open("phone", "/dashboard");
    await page.getByRole("button", { name: /Menu|Ouvrir le menu/ }).last().click();
    await page.waitForTimeout(350);
    await shot(page, "drawer_phone");
    await page.getByRole("dialog").locator("a[href='/nodes/virtua02']").click();
    await page.waitForURL(/\/nodes\/virtua02/);
    await page.waitForTimeout(350);
    check("drawer: closes on a choice", !(await page.getByRole("dialog").count()));
  },

  async tabs() {
    for (const [size, route] of [["desktop", "/inventory/vm/virtua01/web01"], ["phone", "/inventory/vm/virtua01/web01"], ["desktop", "/inventory/lxc/virtua01/dns"], ["phone", "/inventory/docker/virtua01/0abcdef01234"], ["desktop", "/backups"], ["phone", "/backups"], ["desktop", "/settings"], ["phone", "/settings"], ["desktop", "/isos"]]) {
      const page = await open(size, route);
      const tabs = page.locator("main").getByRole("tab");
      for (let i = 0; i < (await tabs.count()); i++) {
        const name = `${size}${route} tab ${await tabs.nth(i).innerText()}`;
        await tabs.nth(i).click();
        await page.waitForTimeout(250);
        const wide = await overflow(page);
        check(name, !page.errors.length && !(await crashed(page)) && wide <= 0, `${page.errors.join()} ${wide}px too wide`);
        await shot(page, name.replace(/\W+/g, "_"));
      }
      await page.context().close();
    }
  },

  async language() {
    const page = await open("desktop", "/dashboard");
    await page.getByRole("button", { name: /Menu du compte/ }).click();
    await page.waitForTimeout(200);
    await shot(page, "account_menu");
    await page.getByRole("button", { name: "English" }).click();
    await page.getByRole("heading", { name: /Datacenter|Dashboard/ }).first().waitFor();
    await page.waitForTimeout(400);
    check("language: English after the choice", (await page.locator("aside").innerText()).includes("All machines"));
  },

  async viewer() {
    const page = await open("desktop", "/inventory", { role: "viewer" });
    check("read-only account: no creation, no power button", !(await page.locator("main").getByRole("button", { name: /^(Créer|Démarrer|Éteindre|Arrêter)/ }).count()));
  },
};

const wanted = process.argv[2]?.split(",");
const queue = Object.keys(SCENARIOS).filter((name) => !wanted || wanted.some((w) => name === w || name.startsWith(`${w}-`) || name.startsWith(`${w}/`)));
if (!queue.length) throw new Error(`Unknown scenario. Known: pages, pages-phone, ${Object.keys(SCENARIOS).filter((n) => !n.startsWith("pages")).join(", ")}`);
const total = queue.length;
await Promise.all(Array.from({ length: 12 }, async () => {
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
