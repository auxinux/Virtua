import * as http from "http";
import * as https from "https";
import * as net from "net";
import * as tls from "tls";
import { Readable, pipeline, type Duplex } from "stream";
import type { ReadableStream as NodeWebReadableStream } from "stream/web";
import { decryptSecret } from "./secrets.js";

export interface VdmNodeRow {
  id: number;
  name: string;
  display_name: string | null;
  api_url: string;
  auth_token: string;
  enabled: number;
  status: string;
  last_seen_at: string | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
  virtua_version?: string | null;
  compatibility?: string;
  last_error?: string | null;
  failure_count?: number;
  latency_ms?: number | null;
  /** SHA-256 fingerprint of the node's TLS certificate (AA:BB:…), pinned on first contact. */
  tls_fingerprint?: string | null;
}

const DEFAULT_TIMEOUT_MS = Math.max(1_000, Number(process.env.AUXINUX_VDM_NODE_TIMEOUT_MS ?? 15_000));
/**
 * An action answers when it is done: a guest gets 30 to 60 s to shut down.
 * With the 15 s of a read, a stop that was going well was reported as failed.
 * A node that is down is still noticed quickly, by the connection timeout.
 */
const DEFAULT_ACTION_TIMEOUT_MS = Math.max(120_000, DEFAULT_TIMEOUT_MS);
const CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_GET_RETRIES = Math.max(0, Math.min(5, Number(process.env.AUXINUX_VDM_NODE_RETRIES ?? 1)));

export type NodeRequestFailure = "timeout" | "network" | "unauthorized" | "http" | "invalid-response" | "tls";

export class NodeRequestError extends Error {
  constructor(
    message: string,
    readonly nodeName: string,
    readonly failure: NodeRequestFailure,
    readonly statusCode?: number,
  ) {
    super(message);
    this.name = "NodeRequestError";
  }
}

function retryable(method: string, error: unknown): boolean {
  if (method !== "GET" && method !== "HEAD") return false;
  if (!(error instanceof NodeRequestError)) return false;
  return error.failure === "timeout" || error.failure === "network" || (error.statusCode !== undefined && error.statusCode >= 500);
}

function formatNodeError(raw: unknown, status: number): string {
  if (typeof raw === "string" && raw) return raw;
  if (Array.isArray(raw)) {
    return raw.map((i) => {
      if (i && typeof i === "object" && "message" in i) {
        const issue = i as { path?: unknown[]; message?: unknown };
        const path = Array.isArray(issue.path) ? issue.path.join(".") : "";
        const msg = typeof issue.message === "string" ? issue.message : JSON.stringify(i);
        return path ? `${path}: ${msg}` : msg;
      }
      return typeof i === "string" ? i : JSON.stringify(i);
    }).join("; ") || `HTTP ${status}`;
  }
  if (raw && typeof raw === "object") return JSON.stringify(raw);
  return `HTTP ${status}`;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ── TLS: certificate pinning for https nodes ────────────────────────────────
//
// Nodes usually run a self-signed certificate, so plain CA verification cannot
// authenticate them. The VDM pins the SHA-256 fingerprint of the certificate it
// sees on first contact (trust on first use) and refuses any other certificate
// afterwards — on API calls and console WebSockets alike — so the node token is
// never handed to an impostor. The handshake and the check complete before a
// single byte of the request (token included) is written to the socket.

export interface NodeTlsPolicy {
  /** The "allow self-signed node certificates" setting. */
  allowSelfSigned(): boolean;
  /** A certificate was pinned (first contact) or re-pinned (CA-valid renewal). */
  onPinned(node: VdmNodeRow, fingerprint: string, previous: string | null): void;
}

let tlsPolicy: NodeTlsPolicy = { allowSelfSigned: () => true, onPinned: () => { /* not persisted */ } };

export function configureNodeTls(policy: NodeTlsPolicy): void {
  tlsPolicy = policy;
}

/** "aa:bb…" or "AABB…" → "AA:BB:…" (the format of Node's fingerprint256). */
export function normalizeFingerprint(value: string | null | undefined): string {
  const hex = (value ?? "").replace(/[^0-9a-f]/gi, "").toUpperCase();
  return hex.match(/.{1,2}/g)?.join(":") ?? "";
}

export type NodeCertificateDecision =
  | { ok: true; pin: boolean; renewed: boolean }
  | { ok: false; reason: string };

/**
 * Decide whether a node's TLS certificate may be used.
 *
 * - `authorized`: the chain verifies against the system CAs and matches the
 *   host name (a "real" certificate).
 * - With a pin, the certificate must match it. A different certificate is
 *   accepted only when it is CA-valid (a legitimate renewal such as Let's
 *   Encrypt) and is then re-pinned.
 * - Without a pin (first contact, or a node joined before pinning existed),
 *   the certificate is pinned.
 * - With "allow self-signed" off, only CA-valid certificates are accepted —
 *   pinned or not.
 */
export function evaluateNodeCertificate(opts: {
  pinned: string | null | undefined;
  presented: string | null | undefined;
  authorized: boolean;
  authorizationError?: string | null;
  allowSelfSigned: boolean;
}): NodeCertificateDecision {
  const presented = normalizeFingerprint(opts.presented);
  if (!presented) return { ok: false, reason: "Node presented no TLS certificate" };
  const pinned = normalizeFingerprint(opts.pinned);
  if (!opts.authorized && !opts.allowSelfSigned) {
    return { ok: false, reason: `Untrusted node TLS certificate (${opts.authorizationError || "not CA-signed"}); self-signed node certificates are disabled in Settings` };
  }
  if (pinned) {
    if (pinned === presented) return { ok: true, pin: false, renewed: false };
    if (opts.authorized) return { ok: true, pin: true, renewed: true };
    return { ok: false, reason: `Node TLS certificate changed (pinned ${pinned}, presented ${presented}) — possible interception. If the node certificate was legitimately replaced, trust it again from the Nodes page.` };
  }
  return { ok: true, pin: true, renewed: false };
}

/**
 * Open a TLS connection to a node and check its certificate before anything is
 * sent. A new pin is recorded through the configured policy.
 */
export async function connectNodeTls(node: VdmNodeRow, target: URL, signal?: AbortSignal): Promise<tls.TLSSocket> {
  const host = target.hostname.replace(/^\[|\]$/g, "");
  const port = Number(target.port || 443);
  const socket = tls.connect({
    host,
    port,
    servername: net.isIP(host) ? undefined : host,
    // Checked below against the pin / CA result: self-signed node
    // certificates are the norm, so OpenSSL alone cannot decide.
    rejectUnauthorized: false,
    ALPNProtocols: ["http/1.1"],
  });
  socket.on("error", () => { /* surfaced through the promise or the request */ });
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      socket.destroy();
      const reason: unknown = signal?.reason;
      reject(reason instanceof Error ? reason : new Error("aborted"));
    };
    const connectTimer = setTimeout(() => socket.destroy(new Error(`No connection after ${CONNECT_TIMEOUT_MS / 1000} s`)), CONNECT_TIMEOUT_MS);
    socket.once("secureConnect", () => clearTimeout(connectTimer));
    socket.once("close", () => clearTimeout(connectTimer));
    if (signal?.aborted) { onAbort(); return; }
    signal?.addEventListener("abort", onAbort, { once: true });
    socket.once("secureConnect", () => { signal?.removeEventListener("abort", onAbort); resolve(); });
    socket.once("error", (error) => { signal?.removeEventListener("abort", onAbort); reject(error); });
  });
  const cert = socket.getPeerCertificate();
  const presented = cert && typeof cert.fingerprint256 === "string" ? cert.fingerprint256 : "";
  const authError = socket.authorizationError;
  const decision = evaluateNodeCertificate({
    pinned: node.tls_fingerprint,
    presented,
    authorized: socket.authorized,
    authorizationError: authError ? String(authError) : null,
    allowSelfSigned: tlsPolicy.allowSelfSigned(),
  });
  if (!decision.ok) {
    socket.destroy();
    throw new NodeRequestError(decision.reason, node.name, "tls");
  }
  if (decision.pin) {
    const previous = node.tls_fingerprint ? normalizeFingerprint(node.tls_fingerprint) : null;
    const fingerprint = normalizeFingerprint(presented);
    node.tls_fingerprint = fingerprint;
    try { tlsPolicy.onPinned(node, fingerprint, previous); } catch { /* persistence is best effort */ }
  }
  return socket;
}

export type NodeRequestBody = string | Uint8Array | ReadableStream | NodeJS.ReadableStream | null | undefined;

export interface NodeHttpInit {
  method?: string;
  headers?: HeadersInit;
  body?: NodeRequestBody;
  signal?: AbortSignal;
  /** Give up when the response headers have not arrived after this delay (the body may then take its time). */
  headersTimeoutMs?: number;
}

function isWebStream(body: unknown): body is ReadableStream {
  return !!body && typeof (body as ReadableStream).getReader === "function";
}

// ── Transport ───────────────────────────────────────────────────────────────

/**
 * Idle connections to a node kept for its next read. The panel and the Desktop
 * Client poll every few seconds with several calls per node: without reuse each
 * one paid a TCP + TLS handshake (3 round trips). Only GET/HEAD requests reuse
 * a connection: a mutating request must never hit a socket the node is closing.
 */
const TCP_KEEPALIVE_DELAY_MS = 30_000;
const KEEP_ALIVE = { keepAlive: true, maxSockets: 16, maxFreeSockets: 4 } as const;
const plainAgent = new http.Agent(KEEP_ALIVE);

/** https connections are only reusable under the pin they were verified with. */
class PinnedAgent extends https.Agent {
  constructor(private node: VdmNodeRow) {
    super(KEEP_ALIVE);
  }

  use(node: VdmNodeRow): this {
    this.node = node;
    return this;
  }

  override createConnection(options: https.RequestOptions, callback?: (err: Error | null, stream: Duplex) => void): undefined {
    const host = net.isIPv6(options.host ?? "") ? `[${options.host}]` : options.host;
    connectNodeTls(this.node, new URL(`https://${host}:${options.port ?? 443}`), AbortSignal.timeout(DEFAULT_TIMEOUT_MS))
      .then((socket) => callback?.(null, socket), (error: Error) => callback?.(error, undefined as unknown as Duplex));
    return undefined;
  }
}

const pinnedAgents = new Map<string, { key: string; agent: PinnedAgent }>();

/** Agent for a pinned node; replaced (idle sockets closed) when its URL, pin or the policy changes. */
function pinnedAgentFor(node: VdmNodeRow): PinnedAgent | null {
  if (!node.id || !node.tls_fingerprint) return null; // first contact / probe: one-shot connection
  const key = [node.api_url, normalizeFingerprint(node.tls_fingerprint), tlsPolicy.allowSelfSigned()].join("|");
  const current = pinnedAgents.get(node.name);
  if (current?.key === key) return current.agent.use(node);
  current?.agent.destroy();
  const agent = new PinnedAgent(node);
  pinnedAgents.set(node.name, { key, agent });
  return agent;
}

/** Close the idle connections kept for a node (removed or disabled). */
export function dropNodeConnections(nodeName: string): void {
  pinnedAgents.get(nodeName)?.agent.destroy();
  pinnedAgents.delete(nodeName);
}

/**
 * One HTTP(S) request to a node. Written on http/https.request rather than
 * fetch: fetch gives up after 5 minutes without response headers whatever the
 * caller's timeout (a backup answers when it is finished, hours later), and
 * follows redirects with the node token attached.
 */
async function nodeRequest(node: VdmNodeRow, url: URL, method: string, headers: Headers, body: NodeRequestBody, signal?: AbortSignal, freshConnection = false): Promise<Response> {
  const secure = url.protocol === "https:";
  const reusable = !freshConnection && (method === "GET" || method === "HEAD");
  const agent = !reusable ? null : secure ? pinnedAgentFor(node) : plainAgent;
  // Without an agent, the socket is opened and verified first: nothing (token
  // included) is written before the certificate check.
  const socket = secure && !agent ? await connectNodeTls(node, url, signal) : null;
  return new Promise<Response>((resolve, reject) => {
    const outgoing: Record<string, string> = {};
    headers.forEach((value, key) => { outgoing[key] = value; });
    if (!agent) outgoing.connection = "close";
    // A string body gets an explicit length instead of chunked encoding.
    if (typeof body === "string" || body instanceof Uint8Array) outgoing["content-length"] = String(Buffer.byteLength(body));
    const req = (secure ? https : http).request({
      protocol: url.protocol,
      host: url.hostname.replace(/^\[|\]$/g, ""),
      port: url.port || (secure ? 443 : 80),
      method,
      path: `${url.pathname}${url.search}`,
      headers: outgoing,
      ...(agent ? { agent } : socket ? { createConnection: () => socket } : { agent: false }),
    });
    const onAbort = () => {
      const reason: unknown = signal?.reason;
      req.destroy(reason instanceof Error ? reason : new Error("aborted"));
    };
    const settle = () => signal?.removeEventListener("abort", onAbort);
    if (signal?.aborted) onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });
    // A node that loses power answers nothing, not even a reset. TCP keep-alive
    // ends the wait in about a minute; without it a backup or a transfer (and
    // the lock on its guest) stayed "running" until the 4-hour timeout.
    req.on("socket", (s) => {
      s.setKeepAlive(true, TCP_KEEPALIVE_DELAY_MS);
      if (!s.connecting) return;
      const timer = setTimeout(() => req.destroy(new Error(`No connection after ${CONNECT_TIMEOUT_MS / 1000} s`)), CONNECT_TIMEOUT_MS);
      const stop = () => clearTimeout(timer);
      s.once("connect", stop);
      s.once("close", stop);
    });
    req.on("error", (error) => {
      settle();
      reject(req.reusedSocket && !signal?.aborted ? Object.assign(error, { staleConnection: true }) : error);
    });
    req.on("close", settle);
    req.on("response", (res) => {
      const status = res.statusCode ?? 0;
      if (status < 200 || status > 599) {
        res.destroy();
        reject(new Error(`Unexpected HTTP status ${status}`));
        return;
      }
      const responseHeaders = new Headers();
      for (const [key, value] of Object.entries(res.headers)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) for (const item of value) responseHeaders.append(key, item);
        else responseHeaders.set(key, String(value));
      }
      const nullBody = method === "HEAD" || [204, 205, 304].includes(status);
      if (nullBody) res.resume();
      resolve(new Response(nullBody ? null : Readable.toWeb(res) as unknown as ReadableStream, {
        status,
        statusText: res.statusMessage ?? "",
        headers: responseHeaders,
      }));
    });
    if (body === undefined || body === null) {
      req.end();
    } else if (typeof body === "string" || body instanceof Uint8Array) {
      req.end(body);
    } else {
      const source = isWebStream(body) ? Readable.fromWeb(body as unknown as NodeWebReadableStream) : body;
      pipeline(source, req, (error) => { if (error) req.destroy(error); });
    }
  });
}

let onNodeMutated: (nodeName: string) => void = () => { /* no cache configured */ };

/** Called after every mutating request to a node, so cached reads can be dropped. */
export function onNodeMutation(listener: (nodeName: string) => void): void {
  onNodeMutated = listener;
}

/**
 * Raw HTTP request to a node API path with the node token attached. https
 * nodes go through the pinned TLS connection (the panel warns that the token of
 * a plain http node crosses the network in clear). Redirects are never
 * followed: a node API has none, and following one would send the token, and
 * let a compromised node aim the VDM at any internal address.
 */
export async function nodeHttp(node: VdmNodeRow, pathname: string, init: NodeHttpInit = {}): Promise<Response> {
  const base = node.api_url.replace(/\/+$/, "");
  const url = new URL(`${base}${pathname}`);
  const method = (init.method ?? "GET").toUpperCase();
  const headers = new Headers(init.headers ?? {});
  headers.set("x-auxinux-node-token", decryptSecret(node.auth_token));
  let signal = init.signal;
  let headersTimer: NodeJS.Timeout | undefined;
  if (init.headersTimeoutMs) {
    const controller = new AbortController();
    headersTimer = setTimeout(() => controller.abort(new Error(`No answer from ${node.name} after ${init.headersTimeoutMs} ms`)), init.headersTimeoutMs);
    signal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  }
  try {
    return await nodeRequest(node, url, method, headers, init.body, signal).catch((error: unknown) => {
      // The node closed an idle connection just as it was picked: ask again on a new one.
      if ((error as { staleConnection?: boolean }).staleConnection) return nodeRequest(node, url, method, headers, init.body, signal, true);
      throw error;
    });
  } finally {
    clearTimeout(headersTimer);
    if (method !== "GET" && method !== "HEAD") onNodeMutated(node.name);
  }
}

/** True when a node is reached over plain http to a non-loopback host. */
export function isInsecureNodeUrl(value: string): boolean {
  try {
    const url = new URL(value);
    const loopback = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname);
    return url.protocol === "http:" && !loopback;
  } catch {
    return false;
  }
}

export async function fetchNode<T>(node: VdmNodeRow, pathname: string, init?: RequestInit & { timeoutMs?: number; retries?: number }): Promise<T> {
  const method = (init?.method ?? "GET").toUpperCase();
  const retries = init?.retries ?? (method === "GET" || method === "HEAD" ? DEFAULT_GET_RETRIES : 0);
  const timeoutMs = init?.timeoutMs ?? (method === "GET" || method === "HEAD" ? DEFAULT_TIMEOUT_MS : DEFAULT_ACTION_TIMEOUT_MS);
  const startedAt = Date.now();
  let lastError: unknown;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new Error("timeout")), timeoutMs);
    const abortFromCaller = () => controller.abort(init?.signal?.reason);
    init?.signal?.addEventListener("abort", abortFromCaller, { once: true });
    try {
      const headers = new Headers(init?.headers ?? {});
      if (init?.body !== undefined && !headers.has("content-type")) headers.set("content-type", "application/json");
      const res = await nodeHttp(node, pathname, { method, headers, body: init?.body as NodeRequestBody, signal: controller.signal });
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel().catch(() => { /* already closed */ });
        throw new NodeRequestError(`Unexpected redirect (HTTP ${res.status}) — check the node API URL (http/https, port)`, node.name, "http", res.status);
      }
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: res.statusText })) as { error?: unknown };
        const failure = res.status === 401 || res.status === 403 ? "unauthorized" : "http";
        throw new NodeRequestError(formatNodeError(err.error, res.status), node.name, failure, res.status);
      }
      try {
        return await res.json() as T;
      } catch {
        throw new NodeRequestError("Invalid JSON response", node.name, "invalid-response", res.status);
      }
    } catch (error) {
      if (error instanceof NodeRequestError) lastError = error;
      else if (controller.signal.aborted) lastError = new NodeRequestError(`Timeout after ${timeoutMs} ms`, node.name, "timeout");
      else lastError = new NodeRequestError(error instanceof Error ? error.message : "Network error", node.name, "network");
      // Asking again helps with a blip, not with a node that has just used up
      // a whole timeout: that only doubled the wait on a dead node.
      const quick = Date.now() - startedAt < 3_000 || init?.retries !== undefined;
      if (attempt >= retries || !quick || !retryable(method, lastError)) throw lastError;
      await wait(Math.min(1_000, 150 * 2 ** attempt));
    } finally {
      clearTimeout(timeout);
      init?.signal?.removeEventListener("abort", abortFromCaller);
    }
  }
  throw lastError;
}

export async function tryFetchNode<T>(node: VdmNodeRow, pathname: string, fallback: T): Promise<T> {
  try {
    return await fetchNode<T>(node, pathname);
  } catch {
    return fallback;
  }
}

export async function pingNode(node: VdmNodeRow): Promise<boolean> {
  try {
    await fetchNode(node, "/api/internal/node/summary");
    return true;
  } catch {
    return false;
  }
}
