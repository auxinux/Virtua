import { invoke } from "@tauri-apps/api/core";
import { isTauri, secureStore } from "@/api/secureStore";
import { connections, connectionSecrets, hostOf } from "@/api/connections";
import { AuthRequiredError, UnreachableError, errorText, isAbort } from "@/api/errors";
import type {
  ConsoleMode,
  DesktopConsoleTicketResponse,
  DesktopCreateOptionsResponse,
  DesktopMeResponse,
  DesktopResourceResponse,
  DesktopTokenResponse,
  PowerAction,
  ResourceKind,
  VirtuaConnection,
  VirtuaResource,
  VirtuaTask,
  VirtuaUser,
  VmArchitecture,
} from "@/types";

type RequestOptions = {
  method?: "GET" | "POST" | "PATCH" | "DELETE";
  body?: unknown;
  signal?: AbortSignal;
  timeoutMs?: number;
};

type ServerTemplateResponse = {
  id: string;
  type?: "vm" | "iso" | "VM" | "ISO";
  name?: string;
  displayName?: string;
  description?: string;
  architecture?: VmArchitecture | string;
  cpu?: number;
  memory?: number;
  ram?: number;
  disk?: number | string;
  size?: number | string;
};

export type CreateResourcePayload = {
  type: ResourceKind;
  name: string;
  architecture?: VmArchitecture;
  node?: string;
  image?: string;
  templateId?: string;
  isoId?: string;
  network?: string;
  networkModel?: string;
  gpuModel?: string;
  /** Local mode only: virtio (fast), sata or nvme (seen by OS installers). */
  diskBus?: string;
  /** x86 chipset (`auto`, `q35`, `pc`) and QEMU CPU model (local, and Virtua 0.8.11+ servers). */
  machine?: string;
  cpuModel?: string;
  periodSpeed?: boolean;
  /** Cloud: floppy image of the server library (create-options `floppies`). */
  floppyId?: string;
  /** Local mode only: `windows` or `other`. */
  guestOs?: string;
  /** Local mode only: mount virtio-win.iso as a second CD-ROM (downloaded once). */
  virtioDrivers?: boolean;
  cpu?: number;
  memory?: number;
  disk?: number;
  tpm2?: boolean;
  secureBoot?: boolean;
  qemuGuestAgent?: boolean;
  autostart?: boolean;
  privileged?: boolean;
  nesting?: boolean;
  restartPolicy?: "no" | "unless-stopped" | "always" | "on-failure";
  ports?: string;
  rootPassword?: string;
};

/**
 * One session per saved connection, kept in memory when another server or
 * mode is shown: coming back needs neither a login nor even a refresh.
 * Everything a request needs hangs on its session, so a token can never be
 * sent to the server that was selected in the meantime.
 */
interface Session {
  /** Saved connection, empty while signing in. */
  id: string;
  endpoint: string;
  installationId: string;
  accessToken: string | null;
  refreshToken: string | null;
  accessExpiresAt: number;
  refreshing: Promise<void> | null;
  /** Signed out: a refresh that ends later must not bring it back. */
  closed: boolean;
  user: VirtuaUser | null;
  connection: VirtuaConnection | null;
  /** Read again (rights may change) with each new access token. */
  userStale: boolean;
  serverTasks: VirtuaTask[];
  /** Diagnosis of the current outage, so that retries do not probe again. */
  problem: string | null;
}

const sessions = new Map<string, Session>();
let currentId: string | null = null;
const taskStorageKey = "auxinux-virtua-desktop-tasks";

function newSession(id: string, endpoint: string, installationId: string): Session {
  return {
    id, endpoint, installationId,
    accessToken: null, refreshToken: null, accessExpiresAt: 0, refreshing: null, closed: false,
    user: null, connection: null, userStale: false, serverTasks: [], problem: null,
  };
}

function sessionOf(id: string): Session {
  const open = sessions.get(id);
  if (open) return open;
  const saved = connections.get(id);
  if (!saved) throw new AuthRequiredError("Cette connexion n'existe plus.");
  const session = newSession(id, saved.endpoint, saved.installationId ?? "");
  sessions.set(id, session);
  return session;
}

/** The session of the server on screen, read once at the start of each call. */
function active(): Session {
  if (!currentId) throw new AuthRequiredError("Aucun serveur Virtua sélectionné.");
  return sessionOf(currentId);
}

function normalizeEndpoint(endpoint: string) {
  const trimmed = endpoint.trim();
  if (!trimmed) return "";
  const url = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  return url.replace(/\/+$/, "");
}

function normalizeConsoleUrl(session: Session, rawUrl: string) {
  try {
    const endpointUrl = new URL(session.endpoint);
    const consoleUrl = new URL(rawUrl, endpointUrl);
    const isLocalHost = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(consoleUrl.hostname);

    if (isLocalHost || rawUrl.startsWith("/")) {
      consoleUrl.protocol = endpointUrl.protocol === "https:" ? "wss:" : "ws:";
      consoleUrl.hostname = endpointUrl.hostname;
      consoleUrl.port = endpointUrl.port;
    }

    return consoleUrl.toString();
  } catch {
    return rawUrl;
  }
}

function deviceName() {
  return secureStore.getDeviceName().slice(0, 64);
}

function clampPercent(value: number) {
  if (!Number.isFinite(value)) return undefined;
  return Math.max(0, Math.min(100, Math.round(value * 10) / 10));
}

function percentFrom(...values: Array<number | string | null | undefined>) {
  for (const value of values) {
    if (typeof value === "number") return clampPercent(value);
    if (typeof value === "string" && value.trim()) {
      const parsed = Number(value.replace("%", "").trim());
      if (Number.isFinite(parsed)) return clampPercent(parsed);
    }
  }
  return undefined;
}

function numberFrom(...values: Array<number | string | null | undefined>) {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim()) {
      const parsed = Number(value.trim());
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

function textFrom(...values: Array<string | null | undefined>) {
  return values.find((value) => typeof value === "string" && value.trim().length > 0)?.trim();
}

function formatUptimeSeconds(seconds: number) {
  if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
  const totalMinutes = Math.floor(seconds / 60);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `${days}j ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

function uptimeFrom(resource: DesktopResourceResponse) {
  if (typeof resource.uptime === "string" && resource.uptime.trim()) return resource.uptime.trim();
  if (typeof resource.uptime === "number") return formatUptimeSeconds(resource.uptime);
  if (typeof resource.uptimeSeconds === "number") return formatUptimeSeconds(resource.uptimeSeconds);
  return undefined;
}

function imageMatchesResourceType(item: { type?: string; kind?: string }, type: ResourceKind) {
  const marker = `${item.type ?? ""} ${item.kind ?? ""}`.toLowerCase();
  if (!marker.trim()) return true;
  if (type === "vm") return !marker.includes("lxc") && !marker.includes("docker");
  if (type === "lxc") return marker.includes("lxc") || marker.includes("container-template") || marker.includes("template");
  return marker.includes("docker") || marker.includes("image");
}

function guestAgentFrom(resource: DesktopResourceResponse): VirtuaResource["guestAgent"] {
  if (resource.type !== "vm") return undefined;
  const status = textFrom(
    resource.guestAgent?.status ?? undefined,
    resource.qemuGuestAgentStatus ?? undefined,
    resource.guestAgentStatus ?? undefined,
  );
  const installed = resource.guestAgent?.installed ?? resource.qemuGuestAgentEnabled ?? resource.qemuGuestAgent ?? undefined;
  const running = resource.guestAgent?.running ?? resource.qemuGuestAgentRunning ?? (status ? ["running", "active", "connected", "ok"].includes(status.toLowerCase()) : undefined);
  return { installed, running, status };
}

function readTasks(): VirtuaTask[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(taskStorageKey) ?? "[]") as VirtuaTask[];
    return Array.isArray(parsed) ? parsed.slice(0, 100) : [];
  } catch {
    return [];
  }
}

/** This device's history for one server (entries of 0.7 name none). */
function deviceTasks(session: Session) {
  return readTasks().filter((task) => !task.connection || task.connection === session.id);
}

function writeTasks(tasks: VirtuaTask[]) {
  localStorage.setItem(taskStorageKey, JSON.stringify(tasks.slice(0, 100)));
  window.dispatchEvent(new CustomEvent("virtua-tasks-changed"));
}

function pushTask(task: Omit<VirtuaTask, "id" | "createdAt">) {
  const nextTask: VirtuaTask = {
    source: "device",
    connection: currentId ?? undefined,
    ...task,
    id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
    createdAt: new Date().toISOString(),
  };
  writeTasks([nextTask, ...readTasks()]);
  return nextTask.id;
}

function updateTask(taskId: string, patch: Partial<VirtuaTask>) {
  writeTasks(readTasks().map((task) => task.id === taskId ? { ...task, ...patch } : task));
}

function apiUnavailableMessage(error: unknown) {
  const message = error instanceof Error ? error.message : String(error || "Action impossible");
  if (message === "HTTP 404" || message === "HTTP 405" || message.toLowerCase().includes("not found")) {
    return "Action non disponible cote API Desktop";
  }
  if (message.includes("Renaming an existing resource is not supported")) {
    return "Virtua serveur ne supporte pas encore le renommage reel de cette ressource";
  }
  return message;
}

function delay(ms: number) {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function mapResource(resource: DesktopResourceResponse): VirtuaResource {
  const ipAddress = textFrom(resource.ipAddress ?? undefined, resource.ip ?? undefined, resource.ipAddresses?.[0]);

  return {
    id: resource.id,
    kind: resource.type,
    name: resource.name,
    displayName: resource.displayName ?? resource.name,
    node: resource.node,
    state: resource.state,
    cpu: percentFrom(resource.cpuPercent, resource.cpuUsage, resource.cpu),
    memory: percentFrom(resource.memoryPercent, resource.memPercent, resource.ramPercent, resource.memory),
    cpuCores: numberFrom(resource.cpuCores, resource.vcpus, resource.vcpu),
    memoryMib: numberFrom(resource.memoryMib, resource.memoryMiB, resource.ramMib),
    diskGib: numberFrom(resource.diskGib, resource.diskGiB),
    ip: ipAddress,
    uptime: uptimeFrom(resource),
    image: textFrom(resource.image ?? undefined) ?? (resource.type === "vm" ? "VM console" : resource.type === "lxc" ? "LXC shell" : "Docker shell"),
    tpm2: resource.tpm2 ?? undefined,
    secureBoot: resource.secureBoot ?? undefined,
    machine: resource.machine ?? undefined,
    cpuModel: resource.cpuModel ?? undefined,
    periodSpeed: resource.periodSpeed ?? undefined,
    diskBus: resource.diskBus ?? undefined,
    floppyImage: resource.floppy ?? undefined,
    disposable: resource.disposable ?? undefined,
    owner: textFrom(resource.owner ?? undefined),
    assignedUsers: resource.assignedUsers ?? undefined,
    guestAgent: guestAgentFrom(resource),
    consoleModes: resource.type === "vm" ? ["text", "graphical"] : ["text"],
    permissions: resource.permissions,
  };
}

type ServerProbe = { reachable: boolean; speaks?: "http" | "https" | null; problem?: string | null };

/** True for an explicit http:// address that is not on this machine (traffic in clear). */
export function isInsecureEndpoint(endpoint: string) {
  const trimmed = endpoint.trim();
  if (!/^http:\/\//i.test(trimmed)) return false;
  try {
    const host = new URL(trimmed).hostname;
    return !["localhost", "127.0.0.1", "[::1]", "::1"].includes(host);
  } catch {
    return true;
  }
}

/** Same URL with the other scheme (http ↔ https), port and path kept. */
export function withScheme(url: string, scheme: "http" | "https") {
  const next = new URL(url);
  const port = next.port;
  next.protocol = `${scheme}:`;
  next.port = port;
  return next.toString();
}

type RawResponse = { status: number; contentType: string; location: string | null; retryAfter: string | null; body: string };
type RawRequest = { method?: string; bearer?: string | null; body?: unknown; signal?: AbortSignal; timeoutMs?: number };

const READ_TIMEOUT = 30_000;
/** Creations, imports and clean shutdowns answer when they are done. */
const WRITE_TIMEOUT = 15 * 60_000;

function aborted() {
  return new DOMException("Requête annulée", "AbortError");
}

/** One HTTP exchange, no retry, no redirect. */
async function exchange(endpoint: string, path: string, init: RawRequest): Promise<RawResponse> {
  const method = init.method ?? "GET";
  const timeoutMs = init.timeoutMs ?? (method === "GET" ? READ_TIMEOUT : WRITE_TIMEOUT);
  const body = init.body === undefined ? undefined : JSON.stringify(init.body);
  if (init.signal?.aborted) throw aborted();
  if (isTauri()) {
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    const cancel = () => void invoke("cloud_cancel", { id }).catch(() => undefined);
    init.signal?.addEventListener("abort", cancel, { once: true });
    try {
      const response = await invoke<Partial<RawResponse> & { status: number }>("cloud_request", {
        request: { endpoint, path, method, bearer: init.bearer ?? null, body: body ?? null, timeoutMs, id },
      });
      return { contentType: "", location: null, retryAfter: null, body: "", ...response, status: response.status };
    } catch (error) {
      if (init.signal?.aborted) throw aborted();
      const kind = (error as { kind?: string } | null)?.kind;
      if (kind === "invalid") throw new Error(errorText(error));
      throw new UnreachableError(errorText(error), kind === "timeout" || kind === "connect" ? kind : "network");
    } finally {
      init.signal?.removeEventListener("abort", cancel);
    }
  }
  // Web preview (development and tests): the dev server relays.
  const url = `${endpoint}${path}`;
  const timeout = AbortSignal.timeout(timeoutMs);
  try {
    const response = await fetch(import.meta.env.DEV ? `/__virtua_proxy?url=${encodeURIComponent(url)}` : url, {
      method,
      headers: {
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(init.bearer ? { Authorization: `Bearer ${init.bearer}` } : {}),
      },
      body,
      redirect: "manual",
      signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
    });
    return {
      status: response.type === "opaqueredirect" ? 307 : response.status,
      contentType: response.headers.get("content-type") ?? "",
      location: response.headers.get("location"),
      retryAfter: response.headers.get("retry-after"),
      body: await response.text(),
    };
  } catch (error) {
    if (init.signal?.aborted) throw aborted();
    throw new UnreachableError(errorText(error, "Connexion impossible"), timeout.aborted ? "timeout" : "network");
  }
}

/** Why the network failed, in words; `https` when the port only speaks that. */
async function diagnose(endpoint: string, error: UnreachableError): Promise<{ message: string; speaksHttps: boolean }> {
  const { host, origin, protocol } = new URL(endpoint);
  const probe = isTauri() ? await invoke<ServerProbe>("desktop_probe_server", { endpoint: origin }).catch(() => null) : null;
  if (probe?.reachable && probe.speaks === "http" && protocol === "https:") {
    // Never downgrade on our own: replaying the request over http:// would
    // send the password or token in clear to whoever answers on the
    // network. The user has to type http:// explicitly.
    return {
      message: `Le serveur ${host} ne répond qu'en HTTP non chiffré. Pour l'accepter quand même, saisissez explicitement http://${host} (connexion non chiffrée).`,
      speaksHttps: false,
    };
  }
  if (error.reason === "timeout" && (!probe || probe.reachable)) {
    return { message: `Le serveur ${host} met trop de temps à répondre.`, speaksHttps: false };
  }
  return {
    message: `Serveur Virtua injoignable (${host}) : ${probe?.problem ?? error.message}`,
    speaksHttps: Boolean(probe?.reachable && probe.speaks === "https" && protocol === "http:"),
  };
}

/** The https address of the same host a plain http server sends us to. */
function secureUpgrade(endpoint: string, location: string | null) {
  if (!location) return null;
  try {
    const from = new URL(endpoint);
    const to = new URL(location, endpoint);
    if (from.protocol !== "http:" || to.protocol !== "https:" || to.hostname !== from.hostname) return null;
    return `${to.origin}${from.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}

/**
 * An exchange with the session's server. The address only ever changes from
 * http to https on the same host, once https has answered with a certificate
 * the system trusts. Any other redirect is refused: following it would hand
 * the password or the token to whoever it points to.
 */
async function send(session: Session, path: string, init: RawRequest): Promise<RawResponse> {
  const upgrade = async (secure: string) => {
    let response: RawResponse;
    try {
      response = await exchange(secure, path, init);
    } catch (error) {
      if (isAbort(error)) throw error;
      throw new UnreachableError(`Le serveur ${hostOf(secure)} parle HTTPS, mais son certificat est refusé (certificat auto-signé ?) : ${errorText(error)}`);
    }
    session.endpoint = secure;
    if (session.id) connections.patch(session.id, { endpoint: secure });
    return response;
  };

  let response: RawResponse;
  try {
    response = await exchange(session.endpoint, path, init);
  } catch (error) {
    if (!(error instanceof UnreachableError)) throw error;
    if (session.problem) throw new UnreachableError(session.problem, error.reason);
    const found = await diagnose(session.endpoint, error);
    if (init.signal?.aborted) throw aborted();
    if (!found.speaksHttps) {
      if (session.id) session.problem = found.message;
      throw new UnreachableError(found.message, error.reason);
    }
    response = await upgrade(withScheme(session.endpoint, "https").replace(/\/+$/, ""));
  }
  if (response.status >= 300 && response.status < 400 && response.status !== 304) {
    const secure = secureUpgrade(session.endpoint, response.location);
    if (!secure) {
      throw new UnreachableError(
        `Le serveur ${hostOf(session.endpoint)} renvoie vers une autre adresse${response.location ? ` (${hostOf(new URL(response.location, session.endpoint).toString())})` : ""} : vos identifiants n'y sont pas envoyés. Enregistrez directement la bonne adresse.`,
        "refused",
      );
    }
    response = await upgrade(secure);
  }
  session.problem = null;
  return response;
}

function serverMessage(response: RawResponse): string | null {
  try {
    const parsed = JSON.parse(response.body) as { error?: unknown; message?: unknown } | null;
    const message = parsed?.error ?? parsed?.message;
    return typeof message === "string" && message ? message : null;
  } catch {
    return null;
  }
}

function retryAfterMs(response: RawResponse) {
  const seconds = Number(response.retryAfter);
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 300) * 1000 : undefined;
}

/** The server is there but busy, restarting or behind a proxy that is not. */
function unavailable(session: Session, response: RawResponse) {
  if (response.status === 429) {
    return new UnreachableError("Le serveur demande de ralentir (trop de requêtes).", "busy", retryAfterMs(response) ?? 15_000);
  }
  return new UnreachableError(`Le serveur ${hostOf(session.endpoint)} est momentanément indisponible (HTTP ${response.status}).`, "server", retryAfterMs(response));
}

const accountDisabled = (message: string | null) => /disabled for this account|account unavailable|device (revoked|expired)/i.test(message ?? "");

/** Forget a session the server no longer accepts. */
async function endSession(session: Session, reason: string): Promise<never> {
  // Signed out or signed in again meanwhile: the credentials are not ours.
  if (session.closed || sessions.get(session.id) !== session) throw new AuthRequiredError(reason);
  session.closed = true;
  sessions.delete(session.id);
  await connectionSecrets.clear(session.id);
  connections.patch(session.id, { signedIn: false });
  throw new AuthRequiredError(reason);
}

function parseTokens(response: RawResponse): DesktopTokenResponse | null {
  try {
    const tokens = JSON.parse(response.body) as Partial<DesktopTokenResponse>;
    return tokens.accessToken && tokens.refreshToken ? (tokens as DesktopTokenResponse) : null;
  } catch {
    return null;
  }
}

/**
 * The rotated token is stored before the new pair is used: if the app dies in
 * between, the stored one is still valid (or was replaced less than a minute
 * ago, which the server accepts from the same installation).
 */
async function applyTokens(session: Session, tokens: DesktopTokenResponse) {
  if (session.closed) return;
  await connectionSecrets.save(session.id, session.endpoint, tokens.refreshToken).catch((error) => {
    // Nowhere to write: the session still works until the app is closed.
    console.error("Session non enregistrée", errorText(error));
  });
  session.refreshToken = tokens.refreshToken;
  session.accessToken = tokens.accessToken;
  session.accessExpiresAt = Date.now() + Math.max(5, (tokens.expiresIn || 0) - 10) * 1000;
  session.userStale = true;
}

/**
 * One refresh at a time per connection. The server revokes a refresh token as
 * soon as it is used: two requests that found the access token expired
 * together refreshed twice with the same token and the second got a 401.
 * Never aborted with the screen that asked for it: the answer carries the
 * only valid token.
 */
function refreshAccessToken(session: Session) {
  session.refreshing ??= performRefresh(session).finally(() => {
    session.refreshing = null;
  });
  return session.refreshing;
}

async function performRefresh(session: Session) {
  session.refreshToken ??= await connectionSecrets.load(session.id, session.endpoint);
  if (!session.refreshToken) return endSession(session, "Entrez votre mot de passe pour rouvrir la session.");
  session.installationId ||= await secureStore.getInstallationIdAsync();

  let networkRetries = 1;
  for (;;) {
    const sent: string = session.refreshToken;
    let response: RawResponse;
    try {
      response = await send(session, "/api/desktop/auth/refresh", {
        method: "POST",
        body: { refreshToken: sent, installationId: session.installationId },
        timeoutMs: 20_000,
      });
    } catch (error) {
      // The answer may have been lost after the server rotated the token: it
      // takes the same one again for a minute. Ask again right away — unless
      // the request never left this computer.
      if (error instanceof UnreachableError && (error.reason === "network" || error.reason === "timeout") && networkRetries-- > 0) {
        await delay(700);
        continue;
      }
      throw error;
    }

    if (response.status >= 200 && response.status < 300) {
      const tokens = parseTokens(response);
      if (tokens) return applyTokens(session, tokens);
      throw unavailable(session, response);
    }
    const message = serverMessage(response);
    if (response.status === 401 && (message || !/html/i.test(response.contentType))) {
      // Another window of the app may have rotated it: take the stored one.
      const stored = await connectionSecrets.load(session.id, session.endpoint).catch(() => null);
      if (stored && stored !== sent) {
        session.refreshToken = stored;
        continue;
      }
      return endSession(session, "Votre session sur ce serveur a pris fin : entrez votre mot de passe pour la rouvrir.");
    }
    if (response.status === 403 && accountDisabled(message)) {
      return endSession(session, "L'accès de Virtua Desktop est désactivé pour ce compte sur le serveur.");
    }
    // The server refuses for now (password to change first…): its words say why.
    if (response.status === 403 && message) throw new UnreachableError(message, "refused");
    throw unavailable(session, response);
  }
}

async function request<T>(path: string, options: RequestOptions = {}, session: Session = active(), retry = true): Promise<T> {
  if (!session.accessToken || Date.now() >= session.accessExpiresAt) await refreshAccessToken(session);
  if (options.signal?.aborted) throw aborted();
  const sentToken = session.accessToken;

  const response = await send(session, path, {
    method: options.method,
    bearer: sentToken,
    body: options.body,
    signal: options.signal,
    timeoutMs: options.timeoutMs,
  });

  if (response.status === 401 && retry && session.id) {
    // Another request may already have rotated the token meanwhile.
    if (sentToken === session.accessToken) await refreshAccessToken(session);
    return request<T>(path, options, session, false);
  }
  return readResponse<T>(session, response);
}

async function readResponse<T>(session: Session, response: RawResponse): Promise<T> {
  if (response.status >= 200 && response.status < 300) {
    if (response.status === 204 || !response.body) return undefined as T;
    try {
      return JSON.parse(response.body) as T;
    } catch {
      throw new UnreachableError(`La réponse de ${hostOf(session.endpoint)} n'est pas celle de l'API Virtua (mauvais port, ou portail devant le serveur ?).`, "server");
    }
  }
  const message = serverMessage(response);
  if (session.id && response.status === 403 && accountDisabled(message)) {
    return endSession(session, "L'accès de Virtua Desktop est désactivé pour ce compte sur le serveur.");
  }
  if (message === "Invalid credentials") throw new Error("Utilisateur ou mot de passe invalide");
  if (message === "Invalid or expired pairing code") throw new Error("Code d'apparage invalide ou expire");
  if (response.status === 429 || [502, 503, 504].includes(response.status)) throw unavailable(session, response);
  throw new Error(message ?? `HTTP ${response.status}`);
}

/** Sign in: nothing saved is touched until the server has accepted. */
async function openSession(endpoint: string, path: string, credentials: Record<string, string>, username: string, name: string) {
  const address = normalizeEndpoint(endpoint);
  if (!address) throw new Error("Adresse du serveur manquante.");
  try {
    if (!new URL(address).hostname) throw new Error();
  } catch {
    throw new Error(`Adresse invalide : ${endpoint.trim()}`);
  }
  const device = name.trim().slice(0, 64) || deviceName();
  const installationId = await secureStore.getInstallationIdAsync();
  const session = newSession("", address, installationId);
  const response = await send(session, path, { method: "POST", body: { ...credentials, deviceName: device, installationId }, timeoutMs: 45_000 });
  if (response.status === 429) throw new Error("Trop de tentatives. Reessaie dans une minute.");
  const tokens = await readResponse<DesktopTokenResponse>(session, response);
  if (!tokens?.accessToken || !tokens.refreshToken) throw new Error("Réponse de connexion inattendue du serveur.");
  secureStore.setDeviceName(device);

  // Who is it, and is it a node or a VDM? One /me serves the whole start.
  session.accessToken = tokens.accessToken;
  session.accessExpiresAt = Date.now() + 60_000;
  await loadUser(session).catch(() => undefined);

  const saved = connections.upsert({
    kind: session.connection?.manager === "vdm" ? "vdm" : "virtua",
    endpoint: session.endpoint,
    username: session.user?.username ?? username.trim(),
    installationId,
    signedIn: true,
  });
  // A session already open for this server and account is replaced.
  const previous = sessions.get(saved.id);
  if (previous) previous.closed = true;
  session.id = saved.id;
  sessions.set(saved.id, session);
  await applyTokens(session, tokens);
  session.userStale = !session.user;
  return saved.id;
}

/** User, rights and device, from a single `/me`. */
async function loadUser(session: Session, signal?: AbortSignal) {
  const me = await request<DesktopMeResponse>("/api/desktop/me", { signal }, session);
  session.user = {
    username: me.user.username,
    displayName: me.user.displayName ?? me.user.username,
    role: me.user.role,
    // The server is the authority on who may create what; without this the
    // client offered "New VM" to users the API would refuse.
    canCreate: me.capabilities?.canCreate,
  };
  session.connection = {
    id: me.device.id,
    name: me.device.name,
    endpoint: session.endpoint,
    status: "connected",
    username: me.user.username,
    // A VDM answers for a whole datacenter; a node answers for itself.
    manager: me.capabilities?.manager === "vdm" ? "vdm" : "virtua",
    role: me.user.role,
    deviceName: me.device.name,
  };
  session.userStale = false;
  if (session.id) connections.patch(session.id, { username: me.user.username, kind: session.connection.manager });
}

async function loadServerTasks(session: Session, signal?: AbortSignal) {
  try {
    const tasks = await request<VirtuaTask[]>("/api/desktop/tasks", { signal }, session);
    if (Array.isArray(tasks)) session.serverTasks = tasks.map((task) => ({ ...task, source: "server" as const }));
  } catch (error) {
    // An older server has no /tasks route; the device history still stands.
    if (isAbort(error) || error instanceof AuthRequiredError) throw error;
  }
}

/**
 * Server-side operations first (Virtua runs creations, migrations and
 * snapshots asynchronously), then this device's own history.
 */
function mergeTasks(session: Session) {
  return [...session.serverTasks, ...deviceTasks(session)]
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))
    .slice(0, 100);
}

export const virtuaClient = {
  /** The server the pages talk to; its session stays open when it changes. */
  use(connectionId: string | null) {
    currentId = connectionId;
  },

  getDeviceName() {
    return deviceName();
  },

  async getDeviceNameAsync() {
    return (await secureStore.getDeviceNameAsync()).slice(0, 64);
  },

  setDeviceName(name: string) {
    secureStore.setDeviceName(name);
  },

  /** Returns the saved connection's id. */
  login(endpoint: string, username: string, password: string, name = deviceName()) {
    return openSession(endpoint, "/api/desktop/auth/login", { username: username.trim(), password }, username, name);
  },

  pair(endpoint: string, pairingCode: string, name = deviceName()) {
    return openSession(endpoint, "/api/desktop/devices/pair", { pairingCode: pairingCode.trim().toUpperCase() }, "", name);
  },

  /**
   * Sign this device out of one server: its token is revoked there and
   * forgotten here. Resolves to false when the server could not be told.
   */
  async signOut(connectionId: string) {
    const session = sessionOf(connectionId);
    // A rotation in flight holds the only valid token.
    await session.refreshing?.catch(() => undefined);
    session.closed = true;
    const token = session.refreshToken ?? await connectionSecrets.load(connectionId, session.endpoint).catch(() => null);
    let revoked = !token;
    if (token) {
      const body = { refreshToken: token, ...(session.installationId ? { installationId: session.installationId } : {}) };
      revoked = await send(session, "/api/desktop/auth/logout", { method: "POST", body, timeoutMs: 8_000 })
        .then((response) => response.status < 300, () => false);
    }
    sessions.delete(connectionId);
    await connectionSecrets.clear(connectionId);
    connections.patch(connectionId, { signedIn: false });
    return revoked;
  },

  /**
   * Everything the main window shows, in one go and in parallel; the token is
   * renewed first when it has to be. The tasks may be skipped (`undefined`).
   */
  async load({ signal, withTasks = true }: { signal?: AbortSignal; withTasks?: boolean } = {}) {
    const session = active();
    const [, resources] = await Promise.all([
      session.user && !session.userStale ? undefined : loadUser(session, signal),
      request<DesktopResourceResponse[]>("/api/desktop/resources", { signal }, session),
      withTasks ? loadServerTasks(session, signal) : undefined,
    ]);
    return {
      user: session.user,
      connection: session.connection,
      resources: resources.map(mapResource),
      tasks: mergeTasks(session),
    };
  },

  /** Tasks known right now (this device's included), without asking the server. */
  knownTasks() {
    return currentId ? mergeTasks(sessionOf(currentId)) : [];
  },

  async listAccessibleResources() {
    const resources = await request<DesktopResourceResponse[]>("/api/desktop/resources");
    return resources.map(mapResource);
  },

  /** Fresh view of one resource, straight from the hypervisor. */
  async getResource(resourceId: string): Promise<VirtuaResource> {
    const resource = await request<DesktopResourceResponse>(
      `/api/desktop/resources/${encodeURIComponent(resourceId)}`,
    );
    return mapResource(resource);
  },

  async listCreateOptions(type: ResourceKind): Promise<DesktopCreateOptionsResponse> {
    try {
      const options = await request<DesktopCreateOptionsResponse>(`/api/desktop/resources/create-options?type=${encodeURIComponent(type)}`);
      const typedOptions = {
        ...options,
        images: (options.images ?? []).filter((item) => imageMatchesResourceType(item, type)),
      };
      if (type !== "vm") return typedOptions;
      const templates = await this.listUsableTemplates().catch(() => []);
      if (templates.length === 0) return typedOptions;
      const existingIds = new Set((typedOptions.images ?? []).map((item) => item.id));
      const templateOptions = templates
        .filter((template) => {
          const marker = template.type?.toString().toLowerCase() ?? "";
          return marker === "vm" || marker === "iso" || marker === "";
        })
        .map((template) => ({
          id: template.id,
          name: template.displayName ?? template.name ?? template.id,
          label: `${template.type?.toString().toLowerCase() === "iso" ? "ISO" : "Template"} - ${template.displayName ?? template.name ?? template.id}`,
          kind: template.type?.toString().toLowerCase() === "iso" ? "iso" : "template",
          type: template.type?.toString().toLowerCase() === "iso" ? "iso" : "vm",
          description: template.description,
          architecture: template.architecture,
          cpu: template.cpu,
          memory: template.memory ?? template.ram,
          ram: template.ram,
          disk: template.disk,
          size: template.size,
        }))
        .filter((item) => !existingIds.has(item.id));
      return { ...typedOptions, images: [...(typedOptions.images ?? []), ...templateOptions] };
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (message === "HTTP 404" || message === "HTTP 405" || message.toLowerCase().includes("not found")) {
        return {};
      }
      throw error;
    }
  },

  async listUsableTemplates(): Promise<ServerTemplateResponse[]> {
    try {
      const result = await request<ServerTemplateResponse[] | { templates?: ServerTemplateResponse[]; items?: ServerTemplateResponse[] }>("/api/templates");
      if (Array.isArray(result)) return result;
      return result.templates ?? result.items ?? [];
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (message === "HTTP 404" || message === "HTTP 405" || message.toLowerCase().includes("not found")) return [];
      throw error;
    }
  },

  async getTask(taskId: string): Promise<VirtuaTask | null> {
    try {
      return await request<VirtuaTask>(`/api/desktop/tasks/${encodeURIComponent(taskId)}`);
    } catch {
      return null;
    }
  },

  /** Only this device's history is ours to clear; server tasks belong to Virtua. */
  clearTasks() {
    writeTasks(readTasks().filter((task) => task.connection && task.connection !== currentId));
  },

  async runAction(resourceId: string, action: PowerAction) {
    const serverAction = action === "shutdown" ? "stop" : action;
    const labels = { start: "Demarrage", stop: "Arret force", restart: "Redemarrage", shutdown: "Arret propre" };
    const taskId = pushTask({ label: labels[action], target: resourceId, status: "running", progress: 25 });
    try {
      const result = await request<{ ok: boolean; result?: unknown }>(`/api/desktop/resources/${encodeURIComponent(resourceId)}/actions/${serverAction}`, {
        method: "POST",
      });
      updateTask(taskId, { status: "completed", progress: 100 });
      return result;
    } catch (error) {
      updateTask(taskId, { status: "failed", progress: 100 });
      throw new Error(apiUnavailableMessage(error));
    }
  },

  async snapshot(resourceId: string, name: string, description?: string) {
    const taskId = pushTask({ label: "Snapshot", target: resourceId, status: "running", progress: 25 });
    try {
      const result = await request<{ ok: boolean; result?: unknown }>(`/api/desktop/resources/${encodeURIComponent(resourceId)}/actions/snapshot`, {
        method: "POST",
        body: { name, description },
      });
      updateTask(taskId, { status: "completed", progress: 100 });
      return result;
    } catch (error) {
      updateTask(taskId, { status: "failed", progress: 100 });
      throw new Error(apiUnavailableMessage(error));
    }
  },

  async createResource(payload: CreateResourcePayload) {
    const taskId = pushTask({ label: "Creation machine", target: payload.name, status: "running", progress: 20 });
    try {
      const result = await request<{ ok: boolean; resource?: DesktopResourceResponse }>("/api/desktop/resources", {
        method: "POST",
        body: payload,
      });
      updateTask(taskId, { status: "completed", progress: 100 });
      return result;
    } catch (error) {
      updateTask(taskId, { status: "failed", progress: 100 });
      throw new Error(apiUnavailableMessage(error));
    }
  },

  async updateResource(resourceId: string, payload: { name?: string; displayName?: string; image?: string; cpu?: number; memory?: number; disk?: number; network?: string; networkModel?: string; gpuModel?: string; tpm2?: boolean; secureBoot?: boolean; machine?: string; cpuModel?: string; periodSpeed?: boolean; floppyId?: string }) {
    const taskId = pushTask({ label: "Modification machine", target: resourceId, status: "running", progress: 20 });
    try {
      const result = await request<{ ok: boolean; resource?: DesktopResourceResponse }>(`/api/desktop/resources/${encodeURIComponent(resourceId)}`, {
        method: "PATCH",
        body: payload,
      });
      updateTask(taskId, { status: "completed", progress: 100 });
      return result;
    } catch (error) {
      updateTask(taskId, { status: "failed", progress: 100 });
      throw new Error(apiUnavailableMessage(error));
    }
  },

  /** Quick create on the server (Virtua 0.8.11+): Windows 11 or Debian 13, unattended. */
  async quickCreate(os: "windows11" | "debian13", name?: string, node?: string) {
    const label = os === "windows11" ? "Windows 11" : "Debian 13";
    const taskId = pushTask({ label: `Création rapide ${label}`, target: name || label, status: "running", progress: 10 });
    try {
      const result = await request<{ taskId?: string; resourceId?: string; name: string }>("/api/desktop/quick-create", {
        method: "POST",
        body: { os, name: name || undefined, node: node || undefined },
      });
      updateTask(taskId, { status: "completed", progress: 100 });
      // The server first downloads the installer: the VM appears only then.
      // With a task to follow, the UI shows Tâches rather than an empty console.
      return { id: result.taskId ? "" : result.resourceId ?? "", taskId: result.taskId, name: result.name };
    } catch (error) {
      updateTask(taskId, { status: "failed", progress: 100 });
      throw new Error(apiUnavailableMessage(error));
    }
  },

  disposable: {
    bases: () => request<Array<{ id: string; label: string; os: string; architecture: string; cpu: number; memoryMib: number; diskGib: number; size: number; inUse: number }>>("/api/desktop/disposable/bases"),
    async launch(baseId: string, strict: boolean, network: "user" | "isolated") {
      const result = await request<DesktopResourceResponse & { resourceId?: string }>("/api/desktop/disposable/launch", {
        method: "POST",
        body: { baseId, strict, network },
      });
      return { id: result.id ?? result.resourceId ?? "" };
    },
    act: (resourceId: string, action: "discard" | "reset" | "keep" | "convert") =>
      request<unknown>(`/api/desktop/resources/${encodeURIComponent(resourceId)}/disposable/${action}`, { method: "POST" }),
  },

  async deleteResource(resourceId: string) {
    const session = active();
    const taskId = pushTask({ label: "Suppression machine", target: resourceId, status: "running", progress: 20 });
    try {
      const result = await request<{ ok: boolean }>(`/api/desktop/resources/${encodeURIComponent(resourceId)}`, {
        method: "DELETE",
      }, session);
      for (const [index, waitMs] of [700, 1200, 1800, 2500].entries()) {
        await delay(waitMs);
        updateTask(taskId, { progress: 35 + index * 15 });
        const resources = await request<DesktopResourceResponse[]>("/api/desktop/resources", {}, session);
        if (!resources.some((resource) => resource.id === resourceId)) {
          updateTask(taskId, { status: "completed", progress: 100 });
          return result;
        }
      }
      throw new Error("Suppression envoyee, mais Virtua retourne encore cette ressource");
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("Suppression envoyee")) {
        updateTask(taskId, { status: "failed", progress: 100 });
        throw error;
      }
      updateTask(taskId, { status: "failed", progress: 100 });
      throw new Error(apiUnavailableMessage(error));
    }
  },

  async getConsoleTicket(resourceId: string, mode: ConsoleMode) {
    const session = active();
    const taskId = pushTask({ label: mode === "graphical" ? "Console graphique" : "Terminal texte", target: resourceId, status: "running", progress: 30 });
    try {
      const ticket = await request<DesktopConsoleTicketResponse>(`/api/desktop/resources/${encodeURIComponent(resourceId)}/console/${mode}-ticket`, {
        method: "POST",
        timeoutMs: 30_000,
      }, session);
      updateTask(taskId, { status: "completed", progress: 100 });
      return { ...ticket, url: normalizeConsoleUrl(session, ticket.url) };
    } catch (error) {
      updateTask(taskId, { status: "failed", progress: 100 });
      throw error;
    }
  },
};
