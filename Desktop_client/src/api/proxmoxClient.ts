/**
 * Proxmox VE mode: Virtua Desktop connected straight to a Proxmox VE 9.x
 * server. Every call goes through the Rust side (src-tauri/src/proxmox.rs),
 * which pins the server's self-signed certificate and keeps the credentials.
 */
import { invoke } from "@tauri-apps/api/core";
import { connections } from "@/api/connections";
import { AuthRequiredError, UnreachableError, errorText } from "@/api/errors";
import type {
  ConsoleMode,
  DesktopConsoleTicketResponse,
  PowerAction,
  VirtuaConnection,
  VirtuaNode,
  VirtuaResource,
  VirtuaTask,
  VirtuaUser,
} from "@/types";

export type PveKind = "qemu" | "lxc";

export interface PveProbe {
  base: string;
  fingerprint: string;
}

export interface PveSessionInfo {
  base: string;
  fingerprint: string;
  username: string;
  auth: "ticket" | "token";
  version: string;
  release: string;
  /** The keyring holds what reopens this session after a restart. */
  kept?: boolean;
}

export interface PveLoginInput {
  url: string;
  fingerprint: string;
  username: string;
  password?: string;
  tokenId?: string;
  tokenSecret?: string;
  remember?: boolean;
}

/** Raised by Rust when the certificate is not the pinned one. */
export const CERT_CHANGED = "PVE_CERT_CHANGED:";

/** Raised by Rust when the stored credentials no longer open a session. */
const AUTH_REQUIRED = "PVE_AUTH_REQUIRED:";

/** The reason of a refused call, without the prefix meant for the app. */
export function proxmoxErrorText(error: unknown) {
  return errorText(error).replace(AUTH_REQUIRED, "").trim();
}

/** Rust rejects with plain strings: give each its meaning for the session. */
function classify(error: unknown): Error {
  const text = errorText(error);
  if (text.includes(AUTH_REQUIRED) || text.includes(CERT_CHANGED)) return new AuthRequiredError(text.replace(AUTH_REQUIRED, "").trim());
  if (/ne répond pas|Connexion impossible|Trousseau du système|error (sending|decoding)|Proxmox \((429|5\d\d)\)/i.test(text)) return new UnreachableError(text);
  return new Error(text);
}

export function changedFingerprint(error: unknown): string | null {
  const text = error instanceof Error ? error.message : String(error ?? "");
  const at = text.indexOf(CERT_CHANGED);
  return at >= 0 ? text.slice(at + CERT_CHANGED.length).trim() : null;
}

/** `pve-100` ↔ vmid 100 (ids are unique in a Proxmox cluster). */
export function resourceId(vmid: number) {
  return `pve-${vmid}`;
}

export function vmidOf(id: string): number {
  const vmid = Number(id.replace(/^pve-/, ""));
  if (!Number.isInteger(vmid) || vmid < 100) throw new Error(`Machine Proxmox inconnue : ${id}`);
  return vmid;
}

function percent(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? Math.round(value * 1000) / 10 : 0;
}

function ratio(used: unknown, total: unknown) {
  return typeof used === "number" && typeof total === "number" && total > 0 ? Math.round((used / total) * 1000) / 10 : 0;
}

export function formatUptime(seconds: unknown) {
  if (typeof seconds !== "number" || seconds <= 0) return undefined;
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}j ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${Math.max(1, minutes)}m`;
}

/** One row of GET /cluster/resources. */
export interface PveClusterRow {
  id: string;
  type: "qemu" | "lxc" | "node" | "storage" | string;
  node?: string;
  vmid?: number;
  name?: string;
  status?: string;
  template?: number;
  cpu?: number;
  maxcpu?: number;
  mem?: number;
  maxmem?: number;
  disk?: number;
  maxdisk?: number;
  uptime?: number;
  tags?: string;
  lock?: string;
  storage?: string;
  content?: string;
}

export function mapGuest(row: PveClusterRow): VirtuaResource {
  const kind = row.type === "lxc" ? "lxc" : "vm";
  const vmid = row.vmid ?? 0;
  const name = row.name || `${kind === "vm" ? "VM" : "CT"} ${vmid}`;
  return {
    id: resourceId(vmid),
    kind,
    source: "proxmox",
    name,
    displayName: `${vmid} · ${name}`,
    node: row.node ?? "",
    state: row.lock ? `${row.status ?? "unknown"} (${row.lock})` : row.status ?? "unknown",
    cpu: percent(row.cpu),
    memory: ratio(row.mem, row.maxmem),
    cpuCores: row.maxcpu,
    memoryMib: row.maxmem ? Math.round(row.maxmem / 1024 / 1024) : undefined,
    diskGib: row.maxdisk ? Math.round((row.maxdisk / 1024 ** 3) * 10) / 10 : undefined,
    uptime: formatUptime(row.uptime),
    // A container's shell is its natural console; VMs get the screen.
    consoleModes: kind === "lxc" ? ["text", "graphical"] : ["graphical"],
    // Proxmox enforces its own ACLs: a refused action comes back as an error.
    permissions: { canView: true, canConsole: true, canPower: true, canSnapshot: true, canModify: true, canDelete: true, canCreate: true },
    proxmox: { vmid, type: kind === "lxc" ? "lxc" : "qemu", template: Boolean(row.template), tags: row.tags },
  };
}

export function mapNode(row: PveClusterRow, guests: VirtuaResource[]): VirtuaNode {
  const name = row.node ?? row.id;
  return {
    id: row.id,
    name,
    host: name,
    role: "worker",
    status: row.status === "online" ? "online" : "offline",
    cpuUsage: percent(row.cpu),
    memoryUsage: ratio(row.mem, row.maxmem),
    storageUsage: ratio(row.disk, row.maxdisk),
    uptime: formatUptime(row.uptime),
    vmCount: guests.filter((g) => g.node === name && g.kind === "vm").length,
    lxcCount: guests.filter((g) => g.node === name && g.kind === "lxc").length,
    dockerCount: 0,
    totalCores: row.maxcpu,
    totalMemoryGib: row.maxmem ? Math.round((row.maxmem / 1024 ** 3) * 10) / 10 : undefined,
  };
}

/** GET /cluster/tasks row → Virtua task. */
export function mapTask(row: { upid: string; type?: string; id?: string; node?: string; status?: string; starttime?: number; endtime?: number; user?: string }): VirtuaTask {
  const running = !row.endtime;
  const failed = !running && row.status !== undefined && row.status !== "OK" && !/^WARNINGS/.test(row.status);
  return {
    id: row.upid,
    label: [row.type, row.id].filter(Boolean).join(" ") || row.upid,
    target: `${row.node ?? ""}${row.user ? ` · ${row.user}` : ""}${failed && row.status ? ` · ${row.status}` : ""}`,
    status: running ? "running" : failed ? "failed" : "completed",
    progress: running ? 50 : 100,
    createdAt: new Date((row.starttime ?? 0) * 1000).toISOString(),
    source: "server",
  };
}

const powerPath: Record<PowerAction, string> = {
  start: "start",
  stop: "stop",
  shutdown: "shutdown",
  restart: "reboot",
};

/** Sessions opened in Rust, and the last inventory of each server. */
interface OpenServer {
  info: PveSessionInfo;
  rows: PveClusterRow[];
  tasks: VirtuaTask[];
}

const servers = new Map<string, OpenServer>();
let currentId: string | null = null;

function rows() {
  return (currentId && servers.get(currentId)?.rows) || [];
}

function api<T = unknown>(method: "GET" | "POST" | "PUT" | "DELETE", path: string, params?: Record<string, unknown>, connection = currentId) {
  return invoke<T>("pve_api", { connection, method, path, params: params ?? null }).catch((error) => {
    throw classify(error);
  });
}

function guestRow(id: string): PveClusterRow {
  const vmid = vmidOf(id);
  const row = rows().find((r) => r.vmid === vmid && (r.type === "qemu" || r.type === "lxc"));
  if (!row?.node) throw new Error(`Machine ${vmid} introuvable sur le serveur Proxmox (actualisez).`);
  return row;
}

function guestPath(id: string) {
  const row = guestRow(id);
  return { node: row.node!, type: row.type as PveKind, vmid: row.vmid!, base: `/nodes/${row.node}/${row.type}/${row.vmid}` };
}

export const proxmoxClient = {
  use(connectionId: string | null) {
    currentId = connectionId;
  },

  probe(url: string) {
    return invoke<PveProbe>("pve_probe", { url });
  },

  /** Returns the saved connection's id. Secrets stay in Rust. */
  async login(input: PveLoginInput) {
    const username = input.username.trim();
    const known = connections.find("proxmox", input.url, username);
    const id = known?.id ?? crypto.randomUUID();
    const info = await invoke<PveSessionInfo>("pve_login", { input: { ...input, connection: id } });
    const tokenId = input.tokenId?.trim() || undefined;
    const saved = connections.upsert({
      id,
      kind: "proxmox",
      endpoint: info.base,
      username,
      fingerprint: info.fingerprint,
      tokenId,
      signedIn: true,
    });
    servers.set(saved.id, { info, rows: [], tasks: [] });
    return { id: saved.id, kept: info.kept !== false };
  },

  /** Reopen a saved server without asking anything; instant once open. */
  async open(connectionId: string) {
    const known = servers.get(connectionId);
    if (known) return known;
    const saved = connections.get(connectionId);
    if (!saved) throw new AuthRequiredError("Cette connexion n'existe plus.");
    const info = await invoke<PveSessionInfo | null>("pve_restore", {
      input: {
        connection: saved.id,
        url: saved.endpoint,
        fingerprint: saved.fingerprint ?? "",
        username: saved.username,
        tokenId: saved.tokenId ?? null,
        legacy: Boolean(saved.legacyToken),
      },
    }).catch((error) => {
      throw classify(error);
    });
    if (!info) throw new AuthRequiredError("Entrez vos identifiants Proxmox pour rouvrir la session.");
    const opened: OpenServer = { info, rows: [], tasks: [] };
    servers.set(connectionId, opened);
    connections.patch(connectionId, { signedIn: true, legacyToken: undefined });
    return opened;
  },

  /** The credentials no longer work: the card asks for them again. */
  async close(connectionId: string) {
    servers.delete(connectionId);
    connections.patch(connectionId, { signedIn: false });
    await invoke("pve_logout", { connection: connectionId, forget: false }).catch(() => undefined);
  },

  /** Sign out and drop the keyring secret; address and certificate stay. */
  async signOut(connectionId: string) {
    servers.delete(connectionId);
    connections.patch(connectionId, { signedIn: false });
    await invoke("pve_logout", { connection: connectionId, forget: true });
  },

  /** Inventory, tasks and session of the server on screen. */
  async load({ withTasks = true }: { withTasks?: boolean } = {}) {
    const id = currentId;
    if (!id) throw new AuthRequiredError("Aucun serveur Proxmox sélectionné.");
    const server = await this.open(id);
    const [nextRows, tasks] = await Promise.all([
      api<PveClusterRow[]>("GET", "/cluster/resources", undefined, id),
      withTasks ? api<Array<Parameters<typeof mapTask>[0]>>("GET", "/cluster/tasks", undefined, id).then((found) => found.slice(0, 50).map(mapTask), () => null) : null,
    ]);
    server.rows = nextRows;
    if (tasks) server.tasks = tasks;
    const resources = nextRows
      .filter((r) => (r.type === "qemu" || r.type === "lxc") && typeof r.vmid === "number")
      .map(mapGuest)
      .sort((a, b) => (a.proxmox!.vmid - b.proxmox!.vmid));
    const { info } = server;
    const user: VirtuaUser = { username: info.username, displayName: info.username, role: "ADMIN", canCreate: { vm: true, lxc: true, docker: false } };
    const connection: VirtuaConnection = {
      id: "proxmox",
      name: `Proxmox VE ${info.version}`,
      endpoint: info.base,
      status: "connected",
      username: info.username,
    };
    return { user, connection, resources, nodes: nextRows.filter((r) => r.type === "node").map((r) => mapNode(r, resources)).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })), tasks: server.tasks };
  },

  knownTasks() {
    return (currentId && servers.get(currentId)?.tasks) || [];
  },

  runAction(id: string, action: PowerAction) {
    const guest = guestPath(id);
    return api<string>("POST", `${guest.base}/status/${powerPath[action]}`);
  },

  async getConsoleTicket(resource: VirtuaResource, mode: ConsoleMode): Promise<DesktopConsoleTicketResponse> {
    if (mode === "spice") throw new Error("SPICE passe par le proxy de Proxmox : console VNC utilisée.");
    const guest = guestPath(resource.id);
    const console = await invoke<{ url: string; password?: string | null }>("pve_console", {
      connection: currentId,
      node: guest.node,
      kind: guest.type,
      vmid: guest.vmid,
      mode: mode === "text" ? "text" : "vnc",
    }).catch((error) => {
      throw classify(error);
    });
    return { ticket: "", url: console.url, expiresInMs: 45_000, kind: mode, password: console.password ?? undefined };
  },

  // ── Details / modification ────────────────────────────────────────────────

  guest(id: string) {
    return guestPath(id);
  },

  config(id: string) {
    const guest = guestPath(id);
    return api<Record<string, unknown>>("GET", `${guest.base}/config`);
  },

  /** qemu: POST (async), lxc: PUT. `delete` lists keys to remove. */
  updateConfig(id: string, changes: Record<string, unknown>) {
    const guest = guestPath(id);
    return api("PUT", `${guest.base}/config`, changes);
  },

  resizeDisk(id: string, disk: string, size: string) {
    const guest = guestPath(id);
    return api("PUT", `${guest.base}/resize`, { disk, size });
  },

  async listSnapshots(id: string) {
    const guest = guestPath(id);
    const rows = await api<Array<{ name: string; description?: string; snaptime?: number; parent?: string; vmstate?: number }>>("GET", `${guest.base}/snapshot`);
    return rows
      .filter((r) => r.name !== "current")
      .map((r) => ({ id: r.name, name: r.name, description: r.description ?? "", createdAt: r.snaptime ? new Date(r.snaptime * 1000).toISOString() : "", parent: r.parent }));
  },

  createSnapshot(id: string, name: string, description?: string) {
    const guest = guestPath(id);
    return api("POST", `${guest.base}/snapshot`, { snapname: name, description });
  },

  rollbackSnapshot(id: string, name: string) {
    const guest = guestPath(id);
    return api("POST", `${guest.base}/snapshot/${name}/rollback`);
  },

  deleteSnapshot(id: string, name: string) {
    const guest = guestPath(id);
    return api("DELETE", `${guest.base}/snapshot/${name}`);
  },

  deleteGuest(id: string) {
    const guest = guestPath(id);
    return api("DELETE", guest.base, { purge: true, "destroy-unreferenced-disks": true });
  },

  // ── Creation ──────────────────────────────────────────────────────────────

  nodes() {
    return rows().filter((r) => r.type === "node" && r.status === "online").map((r) => r.node!).filter(Boolean);
  },

  nextId() {
    return api<string | number>("GET", "/cluster/nextid").then((v) => Number(v));
  },

  /** Storages of a node able to hold `content` (images, rootdir, iso, vztmpl). */
  async storages(node: string, content: "images" | "rootdir" | "iso" | "vztmpl") {
    const rows = await api<Array<{ storage: string; type: string; avail?: number; total?: number; active?: number; enabled?: number }>>("GET", `/nodes/${node}/storage`, { content, enabled: 1 });
    return rows.filter((r) => r.active !== 0).map((r) => ({ storage: r.storage, type: r.type, availGib: r.avail ? Math.round((r.avail / 1024 ** 3) * 10) / 10 : undefined }));
  },

  async content(node: string, storage: string, content: "iso" | "vztmpl") {
    const rows = await api<Array<{ volid: string; size?: number }>>("GET", `/nodes/${node}/storage/${storage}/content`, { content });
    return rows.map((r) => ({ volid: r.volid, label: r.volid.replace(/^[^/]*\//, ""), sizeGib: r.size ? Math.round((r.size / 1024 ** 3) * 10) / 10 : undefined }));
  },

  async bridges(node: string) {
    const rows = await api<Array<{ iface: string; type: string; active?: number }>>("GET", `/nodes/${node}/network`, { type: "any_bridge" });
    return rows.map((r) => r.iface).sort();
  },

  createVm(node: string, params: Record<string, unknown>) {
    return api<string>("POST", `/nodes/${node}/qemu`, params);
  },

  createContainer(node: string, params: Record<string, unknown>) {
    return api<string>("POST", `/nodes/${node}/lxc`, params);
  },
};
