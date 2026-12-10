import * as https from "https";
import * as net from "net";
import * as tls from "tls";
import { Readable, pipeline } from "stream";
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
}

function isWebStream(body: unknown): body is ReadableStream {
  return !!body && typeof (body as ReadableStream).getReader === "function";
}

async function pinnedHttpsRequest(node: VdmNodeRow, url: URL, method: string, headers: Headers, body: NodeRequestBody, signal?: AbortSignal): Promise<Response> {
  const socket = await connectNodeTls(node, url, signal);
  return new Promise<Response>((resolve, reject) => {
    const outgoing: Record<string, string> = {};
    headers.forEach((value, key) => { outgoing[key] = value; });
    const req = https.request({
      protocol: "https:",
      host: url.hostname.replace(/^\[|\]$/g, ""),
      port: url.port || 443,
      method,
      path: `${url.pathname}${url.search}`,
      headers: outgoing,
      // The socket verified above: no agent, no second handshake.
      createConnection: () => socket,
    });
    const onAbort = () => {
      const reason: unknown = signal?.reason;
      req.destroy(reason instanceof Error ? reason : new Error("aborted"));
    };
    if (signal?.aborted) onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });
    req.on("error", (error) => {
      signal?.removeEventListener("abort", onAbort);
      reject(error);
    });
    req.on("response", (res) => {
      res.on("close", () => signal?.removeEventListener("abort", onAbort));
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

/**
 * Raw HTTP request to a node API path with the node token attached. https
 * nodes go through the pinned TLS connection; plain http nodes use fetch (the
 * panel warns that their token crosses the network in clear).
 */
export async function nodeHttp(node: VdmNodeRow, pathname: string, init: NodeHttpInit = {}): Promise<Response> {
  const base = node.api_url.replace(/\/+$/, "");
  const url = new URL(`${base}${pathname}`);
  const method = (init.method ?? "GET").toUpperCase();
  const headers = new Headers(init.headers ?? {});
  headers.set("x-auxinux-node-token", decryptSecret(node.auth_token));
  if (url.protocol === "https:") return pinnedHttpsRequest(node, url, method, headers, init.body, init.signal);
  const streaming = init.body !== undefined && init.body !== null && typeof init.body !== "string" && !(init.body instanceof Uint8Array);
  return fetch(url.toString(), {
    method,
    headers,
    body: init.body as BodyInit | null | undefined,
    signal: init.signal,
    ...(streaming ? { duplex: "half" } : {}),
  } as RequestInit);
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
  const timeoutMs = init?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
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
      if (attempt >= retries || !retryable(method, lastError)) throw lastError;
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
