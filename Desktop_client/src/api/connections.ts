/**
 * Saved servers. One entry per server and account, each with its own
 * credentials in the system keychain (Rust: secrets.rs). The list itself
 * holds no secret: addresses, user names, labels.
 */
import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { isTauri, secureStore } from "@/api/secureStore";
import { UnreachableError, errorText } from "@/api/errors";

export type ConnectionKind = "virtua" | "vdm" | "proxmox";
export type ConnectionGroup = "cloud" | "proxmox";

export interface SavedConnection {
  id: string;
  kind: ConnectionKind;
  /** Shown name; the host unless the user renamed the connection. */
  label: string;
  endpoint: string;
  username: string;
  /** Installation the server bound the session to (Virtua and VDM). */
  installationId?: string;
  lastUsedAt: number;
  /** False once signed out or refused: the card asks for the password. */
  signedIn: boolean;
  /** Proxmox: the pinned certificate and how the session is reopened. */
  fingerprint?: string;
  tokenId?: string;
  /** Its token is still in the single slot of 0.7 (proxmox.rs moves it). */
  legacyToken?: boolean;
}

interface ConnectionsState {
  list: SavedConnection[];
  active: Record<ConnectionGroup, string | null>;
  ready: boolean;
}

const listKey = "auxinux-virtua-desktop-connections";
const activeKey = "auxinux-virtua-desktop-active-connection";
const webSecretKey = (id: string) => `auxinux:virtua:connection-secret:${id}`;
const legacyProxmoxKey = "auxinux-virtua-desktop-proxmox";

let state: ConnectionsState = { list: [], active: { cloud: null, proxmox: null }, ready: false };
const listeners = new Set<() => void>();

export function groupOf(kind: ConnectionKind): ConnectionGroup {
  return kind === "proxmox" ? "proxmox" : "cloud";
}

/** `https://Host:8441/` → `host:8441`. */
export function hostOf(endpoint: string) {
  try {
    return new URL(endpoint).host;
  } catch {
    return endpoint;
  }
}

/** One spelling per server, so that signing in again finds the same card. */
function endpointKey(endpoint: string) {
  try {
    const url = new URL(endpoint);
    return `${url.hostname}:${url.port || (url.protocol === "https:" ? "443" : "80")}${url.pathname.replace(/\/+$/, "")}`.toLowerCase();
  } catch {
    return endpoint.trim().toLowerCase();
  }
}

export function sameEndpoint(a: string, b: string) {
  return endpointKey(a) === endpointKey(b);
}

function isConnection(value: unknown): value is SavedConnection {
  const v = value as Partial<SavedConnection> | null;
  return Boolean(v && typeof v === "object" && typeof v.id === "string" && /^[A-Za-z0-9-]{1,64}$/.test(v.id)
    && typeof v.endpoint === "string" && typeof v.username === "string" && typeof v.label === "string"
    && (v.kind === "virtua" || v.kind === "vdm" || v.kind === "proxmox"));
}

function parseList(raw: string | null | undefined): SavedConnection[] | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter(isConnection) : null;
  } catch {
    return null;
  }
}

function readLocal(key: string) {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeLocal(key: string, value: string | null) {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    /* Storage unavailable: the copy kept by the backend still stands. */
  }
}

let lastSaved = "";

function set(next: Partial<ConnectionsState>) {
  state = { ...state, ...next };
  const raw = JSON.stringify(state.list);
  if (state.ready && raw !== lastSaved) {
    lastSaved = raw;
    writeLocal(listKey, raw);
    if (isTauri()) void invoke("connections_save", { json: raw }).catch(() => undefined);
  }
  if (state.ready) writeLocal(activeKey, JSON.stringify(state.active));
  listeners.forEach((listener) => listener());
}

function newId() {
  return globalThis.crypto?.randomUUID?.() ?? `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

/** Credentials of a connection, only ever given back for its own server. */
export const connectionSecrets = {
  async save(id: string, endpoint: string, secret: string) {
    if (isTauri()) {
      await invoke("connection_secret_save", { id, endpoint, secret });
      return;
    }
    writeLocal(webSecretKey(id), JSON.stringify({ endpoint, secret }));
  },

  /** Throws when the keychain cannot be read: that is not a sign-out. */
  async load(id: string, endpoint: string): Promise<string | null> {
    if (isTauri()) {
      try {
        return await invoke<string | null>("connection_secret_load", { id, endpoint });
      } catch (error) {
        throw new UnreachableError(`Trousseau du système inaccessible : ${errorText(error)}`, "refused");
      }
    }
    try {
      const stored = JSON.parse(readLocal(webSecretKey(id)) ?? "null") as { endpoint: string; secret: string } | null;
      return stored && sameEndpoint(stored.endpoint, endpoint) ? stored.secret : null;
    } catch {
      return null;
    }
  },

  async clear(id: string) {
    if (isTauri()) await invoke("connection_secret_clear", { id }).catch(() => undefined);
    else writeLocal(webSecretKey(id), null);
  },
};

export const connections = {
  get: (id: string | null | undefined) => (id ? state.list.find((c) => c.id === id) ?? null : null),
  /** Most recently used first. */
  all: (group?: ConnectionGroup) => state.list.filter((c) => !group || groupOf(c.kind) === group),
  active: (group: ConnectionGroup) => connections.get(state.active[group]),

  setActive(group: ConnectionGroup, id: string | null) {
    const list = id ? state.list.map((c) => (c.id === id ? { ...c, lastUsedAt: Date.now() } : c)) : state.list;
    set({ active: { ...state.active, [group]: id }, list: [...list].sort((a, b) => b.lastUsedAt - a.lastUsedAt) });
  },

  find(group: ConnectionGroup, endpoint: string, username: string) {
    const user = username.trim().toLowerCase();
    return state.list.find((c) => groupOf(c.kind) === group && sameEndpoint(c.endpoint, endpoint) && c.username.toLowerCase() === user) ?? null;
  },

  /** The entry of this server and account, created when it is new. */
  upsert(values: Omit<SavedConnection, "id" | "label" | "lastUsedAt"> & { id?: string; label?: string }): SavedConnection {
    const known = connections.find(groupOf(values.kind), values.endpoint, values.username)
      // Migrated from 0.7: the account name is learnt at the first sign-in.
      ?? state.list.find((c) => !c.username && groupOf(c.kind) === groupOf(values.kind) && sameEndpoint(c.endpoint, values.endpoint));
    const next: SavedConnection = {
      ...known,
      ...values,
      id: known?.id ?? values.id ?? newId(),
      label: known?.label ?? values.label ?? hostOf(values.endpoint),
      lastUsedAt: Date.now(),
      legacyToken: undefined,
    };
    set({ list: [next, ...state.list.filter((c) => c.id !== next.id)] });
    return next;
  },

  patch(id: string, values: Partial<Omit<SavedConnection, "id">>) {
    const current = connections.get(id);
    if (!current || Object.entries(values).every(([key, value]) => current[key as keyof SavedConnection] === value)) return;
    set({ list: state.list.map((c) => (c.id === id ? { ...c, ...values } : c)) });
  },

  rename(id: string, label: string) {
    const current = connections.get(id);
    if (current) connections.patch(id, { label: label.trim().slice(0, 60) || hostOf(current.endpoint) });
  },

  /** Drop the entry and its credentials (signing out first is the caller's job). */
  async remove(id: string) {
    const current = connections.get(id);
    if (!current) return;
    const group = groupOf(current.kind);
    set({
      list: state.list.filter((c) => c.id !== id),
      active: state.active[group] === id ? { ...state.active, [group]: null } : state.active,
    });
    await connectionSecrets.clear(id);
  },
};

/** 0.7 kept one endpoint, one token and one Proxmox profile. */
async function migrateLegacy(list: SavedConnection[]) {
  const legacy = await secureStore.legacySession();
  const known = legacy ? list.find((c) => c.kind !== "proxmox" && sameEndpoint(c.endpoint, legacy.endpoint)) : undefined;
  if (legacy && known) {
    // 0.7 was used again after this version: only a missing session is taken.
    if (!known.signedIn) {
      await connectionSecrets.save(known.id, known.endpoint, legacy.token);
      list = list.map((c) => (c === known ? { ...c, signedIn: true } : c));
    }
  } else if (legacy) {
    const connection: SavedConnection = {
      id: newId(),
      kind: "virtua",
      label: hostOf(legacy.endpoint),
      endpoint: legacy.endpoint,
      username: "",
      installationId: await secureStore.getInstallationIdAsync(),
      lastUsedAt: Date.now(),
      signedIn: true,
    };
    // The old slot is only emptied once the token is safe in the new one.
    await connectionSecrets.save(connection.id, connection.endpoint, legacy.token);
    list = [connection, ...list];
  }
  const proxmox = readLocal(legacyProxmoxKey);
  if (proxmox) {
    try {
      const profile = JSON.parse(proxmox) as { base?: string; fingerprint?: string; username?: string; tokenId?: string };
      const base = profile.base ?? "";
      if (base && profile.fingerprint && profile.username && !list.some((c) => c.kind === "proxmox" && sameEndpoint(c.endpoint, base))) {
        list = [...list, {
          id: newId(),
          kind: "proxmox",
          label: hostOf(base),
          endpoint: base,
          username: profile.username,
          fingerprint: profile.fingerprint,
          tokenId: profile.tokenId,
          legacyToken: Boolean(profile.tokenId),
          lastUsedAt: Date.now() - 1,
          signedIn: Boolean(profile.tokenId),
        }];
      }
    } catch {
      /* Unreadable profile: nothing to keep. */
    }
  }
  return { list, done: async () => {
    if (legacy) await secureStore.clearLegacySession();
    if (proxmox) writeLocal(legacyProxmoxKey, null);
  } };
}

let loading: Promise<void> | null = null;

/** Read (once) the saved servers, migrating those of earlier versions. */
export function loadConnections() {
  loading ??= (async () => {
    let list = parseList(readLocal(listKey));
    // The webview's storage was reset: the backend kept a copy.
    if (!list && isTauri()) list = parseList(await invoke<string | null>("connections_load").catch(() => null));
    const migrated = await migrateLegacy(list ?? []).catch(() => null);
    list = migrated?.list ?? list ?? [];

    const active: ConnectionsState["active"] = { cloud: null, proxmox: null };
    try {
      Object.assign(active, JSON.parse(readLocal(activeKey) ?? "{}"));
    } catch {
      /* Fall back to the last used one. */
    }
    for (const group of ["cloud", "proxmox"] as const) {
      const mine = list.filter((c) => groupOf(c.kind) === group);
      if (!mine.some((c) => c.id === active[group])) active[group] = mine.find((c) => c.signedIn)?.id ?? null;
    }
    set({ list, active, ready: true });
    await migrated?.done();
  })();
  return loading;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useConnections() {
  return useSyncExternalStore(subscribe, () => state);
}
