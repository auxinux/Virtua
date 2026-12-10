import Fastify, { FastifyRequest, FastifyReply } from "fastify";
import fastifyCookie from "@fastify/cookie";
import fastifySession from "@fastify/session";
import { BoundedSessionStore } from "./sessionStore.js";
import fastifyCsrf from "@fastify/csrf-protection";
import fastifyRateLimit from "@fastify/rate-limit";
import fastifyMultipart from "@fastify/multipart";
import fastifyStatic from "@fastify/static";
import * as argon2 from "argon2";
import { validatePassword, AttachFloppySchema, isFloppyFilename, VdmPbsRestoreRequestSchema, PBS_GUEST_NAME_RE, isPbsJobDue, type PbsKeepInput } from "@auxinux/shared";
import * as path from "path";
import * as fs from "fs";
import { randomUUID } from "crypto";
import { fileURLToPath } from "url";
import { WebSocketServer, WebSocket } from "ws";
import type { IncomingMessage } from "http";
import type { Socket } from "net";
import { getDb, getSetting, setSetting, DATA_DIR } from "./db.js";
import { fetchNode, tryFetchNode, pingNode, nodeHttp, connectNodeTls, configureNodeTls, isInsecureNodeUrl, NodeRequestError, type VdmNodeRow } from "./nodeClient.js";
import { decryptSecret, encryptSecret, reencryptStoredSecrets, resolveSessionSecret } from "./secrets.js";
import {
  AnonymousAuditLimiter,
  LoginGuard,
  chooseInitialAdminPassword,
  classifyJoin,
  isJoinTokenUsable,
  parseBooleanQuery,
  removeInitialAdminPasswordFile,
  standbyAllowsRequest,
  writeInitialAdminPasswordFile,
  INITIAL_ADMIN_PASSWORD_FILENAME,
} from "./security.js";
import { selectRetainedBackups } from "./retention.js";
import { parseLogSettings, serializeLogSettings, shouldLog, recordVdmLog, purgeOldLogs, LOG_SETTINGS_KEY, type VdmLogLevel, type VdmLogCategory, type VdmLogSettings } from "./logs.js";
import { reconcileStorageMounts } from "./storageReconcile.js";
import { registerVdmDesktopApi } from "./desktop.js";
import {
  PBS_REMOTE_NAME_RE,
  extractTaskNotes,
  parsePbsJobBody,
  parsePbsJobTargets,
  pbsConnectionFromBody,
  pbsConnectionFromStored,
  readPbsKeep,
  resolvePbsJobGuests,
  scaleProgress,
  summarizePbsJobRun,
  type PbsGuestKind,
  type PbsGuestRef,
  type PbsJobValues,
  type StoredPbsRemote,
  type VdmPbsJobTargets,
} from "./pbs.js";

declare module "@fastify/session" {
  interface FastifySessionObject {
    userId?: number;
    username?: string;
    role?: string;
    mustChangePassword?: boolean;
  }
}

const PORT = parseInt(process.env.AUXINUX_VDM_PORT ?? "8440");
// Without /etc/auxinux-vdm.env the VDM used to sign sessions with a secret
// written in its source; it now generates one and keeps it in the data dir.
const SESSION_SECRET = resolveSessionSecret();
const APP_ROOT = path.resolve(fileURLToPath(new URL("../../../", import.meta.url)));
const UI_DIST_DIR = path.join(APP_ROOT, "apps", "vdm-ui", "dist");
const INITIAL_ADMIN_PASSWORD_FILE = path.join(DATA_DIR, INITIAL_ADMIN_PASSWORD_FILENAME);

// ── Types ──────────────────────────────────────────────────────────────────
interface VdmSharedStorageRow {
  id: number;
  name: string;
  display_name: string | null;
  type: string;
  source: string;
  mount_options: string | null;
  smb_domain: string | null;
  smb_username: string | null;
  smb_password: string | null;
  smb_version: string | null;
  nfs_version: string | null;
  s3_endpoint: string | null;
  s3_bucket: string | null;
  s3_region: string | null;
  s3_access_key: string | null;
  s3_secret_key: string | null;
  s3_provider: string | null;
  s3_vfs_cache_mode: string | null;
  local_mount_path: string;
  content: string;
  enabled: number;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

interface VdmTaskRow {
  id: string;
  kind: string;
  label: string;
  source_node: string | null;
  target_node: string | null;
  resource_type: string | null;
  resource_name: string | null;
  status: string;
  progress: number;
  message: string | null;
  error: string | null;
  result: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  operation_key: string | null;
  attempt: number;
  max_attempts: number;
  started_at: string | null;
  finished_at: string | null;
  heartbeat_at: string | null;
  recovery_data: string | null;
}

interface VdmJoinTokenRow {
  id: number;
  token: string;
  note: string | null;
  expires_at: string;
  created_at: string;
}

interface VdmBackupRepositoryRow {
  id: number;
  name: string;
  display_name: string | null;
  storage_name: string;
  enabled: number;
  encryption_enabled: number;
  retention_daily: number;
  retention_weekly: number;
  retention_monthly: number;
  quota_bytes: number | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

interface VdmBackupItemRow {
  id: string;
  repository_id: number;
  task_id: string | null;
  resource_type: string;
  resource_name: string;
  source_node: string;
  filename: string;
  relative_path: string;
  size_bytes: number;
  format: string;
  compression: string | null;
  checksum_sha256: string | null;
  verified_at: string | null;
  status: string;
  metadata: string | null;
  created_at: string;
}

// A stray error must not take the panel down (on a remote-only server it is
// the way in). A burst of them means a corrupted state: exit so that systemd
// (Restart=on-failure) starts a clean process.
{
  let recentErrors: number[] = [];
  const onUncaught = (kind: string) => (err: unknown) => {
    console.error(`[vdm] ${kind}:`, err);
    const now = Date.now();
    recentErrors = recentErrors.filter((t) => now - t < 60_000);
    recentErrors.push(now);
    if (recentErrors.length > 20) {
      console.error("[vdm] too many uncaught errors in a minute — exiting for a clean restart");
      process.exit(1);
    }
  };
  process.on("uncaughtException", onUncaught("uncaught exception"));
  process.on("unhandledRejection", onUncaught("unhandled rejection"));
}

const app = Fastify({ logger: { level: "info" }, trustProxy: process.env.AUXINUX_VDM_TRUST_PROXY === "1" });
const db = getDb();
const INSTANCE_ID = process.env.AUXINUX_VDM_INSTANCE_ID?.trim() || randomUUID();
const CLUSTER_ID = process.env.AUXINUX_VDM_CLUSTER_ID?.trim() || "standalone";
const INSTANCE_ROLE = process.env.AUXINUX_VDM_ROLE?.trim() || "active";
const MIN_VIRTUA_VERSION = process.env.AUXINUX_VDM_MIN_VIRTUA_VERSION?.trim() || "0.7.33";
const RESOURCE_LOCK_TTL_MS = Math.max(60_000, Number(process.env.AUXINUX_VDM_LOCK_TTL_MS ?? 24 * 60 * 60_000));
const LONG_OPERATION_TIMEOUT_MS = Math.max(60_000, Number(process.env.AUXINUX_VDM_LONG_OPERATION_TIMEOUT_MS ?? 4 * 60 * 60_000));
const TERMINAL_TASK_STATUSES = new Set(["completed", "completed-with-warning", "failed", "cancelled"]);

const IS_ACTIVE = INSTANCE_ROLE === "active";

// ── Ensure an admin account on first boot ──────────────────────────────────
// Never a well-known password: the panel of a fresh manager can be reachable
// from anywhere. A random one goes to a root-only file (read it over SSH) and
// must be changed at first login; BOOTSTRAP_ADMIN_PASSWORD (8+ chars) is used
// as given when the operator sets it explicitly.
if (IS_ACTIVE) {
  const adminCount = (db.prepare("SELECT COUNT(*) as c FROM vdm_users WHERE role = 'admin'").get() as { c: number }).c;
  if (adminCount === 0) {
    const { password, generated } = chooseInitialAdminPassword(process.env.BOOTSTRAP_ADMIN_PASSWORD);
    if (generated) writeInitialAdminPasswordFile(DATA_DIR, password);
    const hash = await argon2.hash(password);
    db.prepare("INSERT OR REPLACE INTO vdm_users (username, password_hash, role, display_name, must_change_password) VALUES (?, ?, ?, ?, ?)")
      .run("admin", hash, "admin", "Administrator", generated ? 1 : 0);
    console.log(generated
      ? `[vdm] Admin account created: user "admin", random password in ${INITIAL_ADMIN_PASSWORD_FILE} (read it as root; it must be changed at first login)`
      : "[vdm] Admin account created with the password from BOOTSTRAP_ADMIN_PASSWORD");
  }

  // Older installs created admin / admin123. While that account has never been
  // signed into (password change still pending), anyone could take it over:
  // replace the well-known password by a random one, readable as root only.
  const pendingAdmins = db.prepare("SELECT id, username, password_hash FROM vdm_users WHERE role = 'admin' AND must_change_password = 1").all() as Array<{ id: number; username: string; password_hash: string }>;
  for (const admin of pendingAdmins) {
    if (!await argon2.verify(admin.password_hash, "admin123").catch(() => false)) continue;
    const { password } = chooseInitialAdminPassword(undefined);
    writeInitialAdminPasswordFile(DATA_DIR, password);
    db.prepare("UPDATE vdm_users SET password_hash = ?, updated_at = ? WHERE id = ?").run(await argon2.hash(password), new Date().toISOString(), admin.id);
    console.warn(`[vdm] Account "${admin.username}" still had the well-known default password and was never used: replaced by a random one in ${INITIAL_ADMIN_PASSWORD_FILE}`);
    recordVdmLog(db, "warn", "vdm", "system", `Default password of the unused account "${admin.username}" replaced by a random one (read ${INITIAL_ADMIN_PASSWORD_FILE} as root)`);
  }

  // Bring stored secrets onto the current key (legacy key / clear text).
  try {
    const { reencrypted, unreadable } = reencryptStoredSecrets(db);
    if (reencrypted > 0) console.log(`[vdm] re-encrypted ${reencrypted} stored secret(s) with the current key`);
    if (unreadable > 0) console.error(`[vdm] ${unreadable} stored secret(s) cannot be decrypted with any known key — re-enter them (node tokens: edit the node)`);
  } catch (error) {
    console.error("[vdm] stored secret re-encryption failed:", error);
  }
}

// ── Node TLS: pinning policy ───────────────────────────────────────────────
configureNodeTls({
  // Unset means allowed (the historical default shown by the Settings page).
  allowSelfSigned: () => getSetting(db, "allowSelfSigned") !== "false",
  onPinned: (node, fingerprint, previous) => {
    if (!IS_ACTIVE || !node.id) return; // standby: read-only; id 0: node not saved yet
    db.prepare("UPDATE vdm_nodes SET tls_fingerprint = ? WHERE id = ?").run(fingerprint, node.id);
    recordVdmLog(db, previous ? "warn" : "info", node.name, "nodes", previous
      ? `Node TLS certificate replaced by a CA-valid one; pin updated to SHA-256 ${fingerprint} (was ${previous})`
      : `Node TLS certificate pinned on first contact: SHA-256 ${fingerprint}`);
  },
});

// ── Plugins ────────────────────────────────────────────────────────────────
await app.register(fastifyCookie);
await app.register(fastifySession, {
  secret: SESSION_SECRET,
  cookieName: "vdm_session",
  cookie: {
    secure: process.env.AUXINUX_VDM_SECURE_COOKIE === "1",
    httpOnly: true,
    sameSite: "strict",
    maxAge: 8 * 60 * 60 * 1000, // 8 hours
  },
  saveUninitialized: false,
  // Bounded, expiring store (the default MemoryStore grows without limit).
  store: new BoundedSessionStore(),
});
await app.register(fastifyCsrf, { sessionPlugin: "@fastify/session" });
await app.register(fastifyRateLimit, { global: true, max: 300, timeWindow: "1 minute" });
await app.register(fastifyMultipart, { limits: { fileSize: 8 * 1024 * 1024 * 1024 } });

// The VDM panel drives every VM/LXC/Docker action in the cluster: never let it
// be framed (clickjacking), sniffed, or leak its URLs through the referer.
app.addHook("onSend", async (req, reply, payload) => {
  reply.header("X-Frame-Options", "DENY");
  reply.header("Content-Security-Policy", "frame-ancestors 'none'");
  reply.header("X-Content-Type-Options", "nosniff");
  reply.header("Referrer-Policy", "no-referrer");
  if (req.url.startsWith("/api/")) reply.header("Cache-Control", "no-store");
  return payload;
});

// Serve VDM UI static files if dist exists
if (fs.existsSync(UI_DIST_DIR)) {
  await app.register(fastifyStatic, { root: UI_DIST_DIR, wildcard: false });
}

// ── Auth helpers ──────────────────────────────────────────────────────────
/**
 * Resolve the session back to a live account on every guarded request.
 *
 * The session cookie carries a snapshot of the user (id + role) taken at login
 * and lives for 8 hours. Trusting that snapshot meant a deleted account — or
 * one whose role was lowered — kept its access, including admin access, until
 * the cookie expired. A single indexed SQLite lookup closes that window.
 */
function currentUser(req: FastifyRequest): { id: number; username: string; role: string } {
  if (!req.session.userId) {
    throw Object.assign(new Error("Unauthorized"), { statusCode: 401 });
  }
  const row = db.prepare("SELECT id, username, role FROM vdm_users WHERE id = ?").get(req.session.userId) as
    { id: number; username: string; role: string } | undefined;
  if (!row) {
    // destroy() resolves a promise; swallow store errors so the 401 below is
    // what the caller actually sees.
    void Promise.resolve(req.session.destroy()).catch(() => { /* store error */ });
    throw Object.assign(new Error("Unauthorized"), { statusCode: 401 });
  }
  // Keep the session in sync so downstream reads of req.session.role agree
  // with the database.
  req.session.role = row.role;
  req.session.username = row.username;
  return row;
}

function requireAuth(req: FastifyRequest, _reply: FastifyReply): void {
  currentUser(req);
}

function requireAdmin(req: FastifyRequest, _reply: FastifyReply): void {
  if (currentUser(req).role !== "admin") {
    throw Object.assign(new Error("Forbidden"), { statusCode: 403 });
  }
}

/**
 * Consoles (serial, VNC, SPICE, RDP) and container shells give full control of
 * the guest — a root shell in any LXC/Docker container — so they are not a
 * "viewer" capability. The VDM role model is admin / viewer: admin only.
 */
function requireConsoleAccess(req: FastifyRequest, reply: FastifyReply): void {
  requireAdmin(req, reply);
}

// ── Task helpers ──────────────────────────────────────────────────────────
function createTask(opts: {
  kind: string;
  label: string;
  sourceNode?: string;
  targetNode?: string;
  resourceType?: string;
  resourceName?: string;
  createdBy?: string;
}): VdmTaskRow {
  const id = randomUUID();
  const now = new Date().toISOString();
  const nodeNames = [...new Set([opts.sourceNode, opts.targetNode].filter((value): value is string => !!value))];
  if (nodeNames.length === 0) nodeNames.push("cluster");
  const operationKeys = opts.resourceType && opts.resourceName ? nodeNames.map((nodeName) => `${opts.resourceType}:${nodeName}:${opts.resourceName}`) : [];
  const operationKey = operationKeys[0] ?? null;
  const expiresAt = new Date(Date.now() + RESOURCE_LOCK_TTL_MS).toISOString();
  db.transaction(() => {
    if (operationKeys.length > 0) {
      db.prepare("DELETE FROM vdm_resource_locks WHERE expires_at <= ?").run(now);
      for (const key of operationKeys) {
        const existing = db.prepare("SELECT operation, task_id FROM vdm_resource_locks WHERE resource_key = ?").get(key) as { operation: string; task_id: string } | undefined;
        if (existing) throw Object.assign(new Error(`Resource busy: ${existing.operation} (${existing.task_id})`), { statusCode: 409 });
      }
    }
    db.prepare(`
      INSERT INTO vdm_tasks (id, kind, label, source_node, target_node, resource_type, resource_name, status, progress, created_by, created_at, updated_at, operation_key, heartbeat_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?, ?)
    `).run(id, opts.kind, opts.label, opts.sourceNode ?? null, opts.targetNode ?? null, opts.resourceType ?? null, opts.resourceName ?? null, opts.createdBy ?? null, now, now, operationKey, now);
    for (const key of operationKeys) {
      db.prepare("INSERT INTO vdm_resource_locks (resource_key, task_id, operation, owner_instance, acquired_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(key, id, opts.kind, INSTANCE_ID, now, expiresAt);
    }
  })();
  return db.prepare("SELECT * FROM vdm_tasks WHERE id = ?").get(id) as VdmTaskRow;
}

function updateTask(id: string, status: string, progress: number, message?: string, error?: string, result?: unknown): void {
  const now = new Date().toISOString();
  const terminal = TERMINAL_TASK_STATUSES.has(status);
  const taskMeta = db.prepare("SELECT kind, source_node, resource_type, resource_name FROM vdm_tasks WHERE id = ?").get(id) as { kind: string; source_node: string | null; resource_type: string | null; resource_name: string | null } | undefined;
  if (terminal && error && taskMeta) {
    const kind = taskMeta.kind ?? "";
    const category: VdmLogCategory = /backup/i.test(kind) ? "backup" : /migrat/i.test(kind) ? "migration" : /storage/i.test(kind) ? "storage" : "system";
    recordVdmLog(db, "error", taskMeta.source_node || "vdm", category, `${kind} ${taskMeta.resource_type ?? ""} ${taskMeta.resource_name ?? ""} failed: ${error}`.replace(/\s+/g, " ").trim());
  }
  db.transaction(() => {
    db.prepare(`UPDATE vdm_tasks SET status = ?, progress = ?, message = ?, error = ?, result = ?, updated_at = ?, heartbeat_at = ?,
      started_at = CASE WHEN ? = 'running' THEN COALESCE(started_at, ?) ELSE started_at END,
      finished_at = CASE WHEN ? THEN ? ELSE finished_at END WHERE id = ?`)
      .run(status, Math.max(0, Math.min(100, progress)), message ?? null, error ?? null, result !== undefined ? JSON.stringify(result) : null, now, now, status, now, terminal ? 1 : 0, now, id);
    if (terminal) db.prepare("DELETE FROM vdm_resource_locks WHERE task_id = ?").run(id);
    else db.prepare("UPDATE vdm_resource_locks SET expires_at = ? WHERE task_id = ?").run(new Date(Date.now() + RESOURCE_LOCK_TTL_MS).toISOString(), id);
  })();
}

function recoverInterruptedTasks(): void {
  const now = new Date().toISOString();
  db.transaction(() => {
    db.prepare(`UPDATE vdm_tasks SET status = 'recovery-required', error = COALESCE(error, 'VDM restarted while this task was active'), updated_at = ?
      WHERE status IN ('pending', 'running')`).run(now);
    db.prepare("DELETE FROM vdm_resource_locks").run();
  })();
}

// A standby shares the database with the active instance: never touch its tasks.
if (IS_ACTIVE) recoverInterruptedTasks();

function getNode(name: string): VdmNodeRow | undefined {
  return db.prepare("SELECT * FROM vdm_nodes WHERE name = ?").get(name) as VdmNodeRow | undefined;
}

function getEnabledNode(name: string): VdmNodeRow {
  const node = getNode(name);
  if (!node) throw Object.assign(new Error(`Node ${name} not found`), { statusCode: 404 });
  if (!node.enabled) throw Object.assign(new Error(`Node ${name} is disabled`), { statusCode: 400 });
  return node;
}

function parseBoundedInt(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(parsed) ? Math.max(min, Math.min(max, parsed)) : fallback;
}

/**
 * VDM forwards node tokens and shared-storage credentials (SMB password, S3
 * secret key) to the node API. Over plain http to a remote host those cross the
 * wire in clear. Registration is not blocked — many clusters run on a trusted
 * management VLAN — but the operator gets a durable warning in the VDM log.
 */
function warnIfInsecureNodeUrl(nodeName: string, value: string): void {
  if (isInsecureNodeUrl(value)) {
    recordVdmLog(db, "warn", nodeName, "nodes", `Node registered over plain http (${new URL(value).origin}) — node tokens and storage credentials are sent unencrypted. Prefer https (the certificate is pinned on first contact).`);
  }
}

function assertNodeApiUrl(value: string): void {
  try {
    const url = new URL(value);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.hostname || url.username || url.password) throw new Error("invalid");
  } catch {
    throw Object.assign(new Error("Node API URL must be an http(s) URL without embedded credentials"), { statusCode: 400 });
  }
}

// ── Console relay: short-lived VDM tickets → upstream node WS ────────────────
interface VdmConsoleTicket { node: string; kind: "term" | "vnc" | "spice"; nodeTicket: string; expiresAt: number; uses?: number; }
const consoleTickets = new Map<string, VdmConsoleTicket>();
const CONSOLE_TICKET_TTL_MS = 30_000;

function issueConsoleTicket(node: string, kind: "term" | "vnc" | "spice", nodeTicket: string): string {
  const id = randomUUID();
  consoleTickets.set(id, { node, kind, nodeTicket, expiresAt: Date.now() + CONSOLE_TICKET_TTL_MS });
  return id;
}
function consumeConsoleTicket(id: string | null): VdmConsoleTicket | null {
  if (!id) return null;
  const t = consoleTickets.get(id);
  if (!t) return null;
  if (Date.now() > t.expiresAt) { consoleTickets.delete(id); return null; }
  // SPICE opens several protocol channels with the same URL. Keep its bounded
  // ticket reusable while terminal and VNC tickets remain strictly one-time.
  if (t.kind === "spice") {
    t.uses = (t.uses ?? 0) + 1;
    if (t.uses >= 16) consoleTickets.delete(id);
  } else {
    consoleTickets.delete(id);
  }
  return t;
}
setInterval(() => {
  const now = Date.now();
  for (const [id, t] of consoleTickets) if (now > t.expiresAt) consoleTickets.delete(id);
}, 60_000).unref();

/** Ask a node for a console/vnc ticket, then wrap it in a one-time VDM ticket. */
async function relayConsoleTicket(node: VdmNodeRow, internalPath: string, kind: "term" | "vnc" | "spice"): Promise<{ ticket: string; kind: "term" | "vnc" | "spice"; password?: string }> {
  const res = await fetchNode<{ ticket: string; password?: string }>(node, internalPath, { method: "POST", body: JSON.stringify({}) });
  if (!res?.ticket) throw new Error("Node did not return a console ticket");
  return { ticket: issueConsoleTicket(node.name, kind, res.ticket), kind, ...(res.password ? { password: res.password } : {}) };
}

function shouldReplaceNodeDisplayName(currentDisplayName: string | null, nodeName: string): boolean {
  if (!currentDisplayName) return true;
  if (currentDisplayName === nodeName) return true;
  return /^node\s+\d+$/i.test(currentDisplayName);
}

function compareVersions(left: string, right: string): number {
  const parse = (value: string) => value.split(/[.-]/).slice(0, 3).map((part) => Number.parseInt(part, 10) || 0);
  const a = parse(left);
  const b = parse(right);
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] > b[index] ? 1 : -1;
  }
  return 0;
}

async function syncNodeState(node: VdmNodeRow): Promise<boolean> {
  const now = new Date().toISOString();
  const startedAt = Date.now();
  try {
    const summary = await fetchNode<Record<string, unknown>>(node, "/api/internal/node/summary");
    const summaryNode = (summary.node ?? {}) as Record<string, unknown>;
    const remoteDisplayName = `${summaryNode.displayName ?? ""}`.trim() || `${summaryNode.name ?? ""}`.trim() || null;
    const virtuaVersion = `${summary.virtuaVersion ?? summaryNode.version ?? ""}`.trim() || null;
    const compatibility = virtuaVersion && compareVersions(virtuaVersion, MIN_VIRTUA_VERSION) >= 0 ? "compatible" : virtuaVersion ? "incompatible" : "unknown";

    const newStatus = compatibility === "incompatible" ? "degraded" : "online";
    db.prepare("UPDATE vdm_nodes SET status = ?, last_seen_at = ?, display_name = COALESCE(?, display_name), virtua_version = ?, compatibility = ?, last_error = NULL, failure_count = 0, latency_ms = ?, updated_at = ? WHERE id = ?")
      .run(
        newStatus,
        now,
        shouldReplaceNodeDisplayName(node.display_name, node.name) ? remoteDisplayName : null,
        virtuaVersion,
        compatibility,
        Date.now() - startedAt,
        now,
        node.id,
      );
    if (node.status !== "online" && newStatus === "online") {
      recordVdmLog(db, "info", node.name, "nodes", `Node back online (v${virtuaVersion ?? "?"})`);
    }
    return true;
  } catch (error) {
    const failures = (node.failure_count ?? 0) + 1;
    const status = failures >= 2 ? "offline" : "degraded";
    const message = error instanceof Error ? error.message : "Node request failed";
    db.prepare("UPDATE vdm_nodes SET status = ?, last_error = ?, failure_count = ?, latency_ms = ?, updated_at = ? WHERE id = ?")
      .run(status, message, failures, Date.now() - startedAt, now, node.id);
    // Log transitions only, so a persistently offline node doesn't flood the log.
    if (node.status !== status) {
      recordVdmLog(db, status === "offline" ? "error" : "warn", node.name, "nodes", `Node ${status}: ${message}`);
    }
    return false;
  }
}

async function syncEnabledNodes(): Promise<void> {
  if (!IS_ACTIVE) return; // standby: read-only, the active instance keeps node state
  const nodes = db.prepare("SELECT * FROM vdm_nodes WHERE enabled = 1").all() as VdmNodeRow[];
  const concurrency = Math.max(1, Math.min(10, Number(process.env.AUXINUX_VDM_HEARTBEAT_CONCURRENCY ?? 4)));
  for (let index = 0; index < nodes.length; index += concurrency) {
    await Promise.allSettled(nodes.slice(index, index + concurrency).map((node) => syncNodeState(node)));
  }
}

function mapStorageRow(row: VdmSharedStorageRow) {
  return {
    id: row.id,
    name: row.name,
    displayName: row.display_name ?? row.name,
    type: row.type,
    source: row.source,
    mountOptions: row.mount_options,
    smbDomain: row.smb_domain,
    smbUsername: row.smb_username,
    smbVersion: row.smb_version,
    nfsVersion: row.nfs_version,
    s3Endpoint: row.s3_endpoint,
    s3Bucket: row.s3_bucket,
    s3Region: row.s3_region,
    s3Provider: row.s3_provider,
    s3VfsCacheMode: row.s3_vfs_cache_mode,
    // Secrets are never returned to the client; only an indicator that they're set.
    s3Configured: !!(row.s3_access_key && row.s3_secret_key),
    localMountPath: row.local_mount_path,
    content: JSON.parse(row.content || "[]"),
    enabled: !!row.enabled,
    notes: row.notes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapNodeRow(row: VdmNodeRow) {
  return {
    id: row.id, name: row.name, displayName: row.display_name ?? row.name, apiUrl: row.api_url,
    enabled: !!row.enabled, status: row.status, lastSeenAt: row.last_seen_at,
    virtuaVersion: row.virtua_version ?? null, compatibility: row.compatibility ?? "unknown",
    lastError: row.last_error ?? null, failureCount: row.failure_count ?? 0, latencyMs: row.latency_ms ?? null,
    notes: row.notes, createdAt: row.created_at, updatedAt: row.updated_at,
    // http: the node token crosses the network in clear; https: certificate pinned.
    insecureTransport: isInsecureNodeUrl(row.api_url),
    tlsFingerprint: row.tls_fingerprint ?? null,
  };
}

function mapTaskRow(row: VdmTaskRow) {
  return {
    id: row.id,
    kind: row.kind,
    label: row.label,
    sourceNode: row.source_node,
    targetNode: row.target_node,
    resourceType: row.resource_type,
    resourceName: row.resource_name,
    status: row.status,
    progress: row.progress,
    message: row.message,
    error: row.error,
    result: row.result ? JSON.parse(row.result) : undefined,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    operationKey: row.operation_key,
    attempt: row.attempt,
    maxAttempts: row.max_attempts,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    recoveryData: row.recovery_data ? JSON.parse(row.recovery_data) : undefined,
  };
}

function mapJoinTokenRow(row: VdmJoinTokenRow) {
  return {
    id: row.id,
    token: row.token,
    note: row.note,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
  };
}

// ── Ensure shared storage is mounted on a node ────────────────────────────
async function ensureStorageMountedOnNode(node: VdmNodeRow, storage: VdmSharedStorageRow): Promise<string> {
  if (!storage.enabled) throw new Error(`Shared storage ${storage.name} is disabled`);
  // Check if a pool with this name already exists on the node
  const localPools = await fetchNode<Array<{ name: string; path?: string; type?: string; mountSource?: string; mounted?: boolean }>>(node, "/api/internal/storage/pools");
  const existing = localPools.find((p) => p.name === storage.name);
  if (existing) {
    if (existing.path && existing.path !== storage.local_mount_path) throw new Error(`Storage ${storage.name} path mismatch on ${node.name}`);
    // Network/FUSE pools (NFS/SMB/GlusterFS/S3) can be registered in the node DB
    // while their mount died (rclone daemon gone, NFS timeout). If the node
    // reports the actual mount state and it is down, recreate the pool to remount.
    const networkTypes = new Set(["nfs", "nfs4", "cifs", "smbfs", "glusterfs", "s3"]);
    if (networkTypes.has(existing.type ?? "") && existing.mounted === false) {
      recordVdmLog(db, "warn", node.name, "storage", `Storage ${storage.name} registered but not mounted on ${node.name} — remounting`);
      await fetchNode(node, `/api/internal/storage/pools/${encodeURIComponent(storage.name)}`, { method: "DELETE" });
    } else {
      return storage.name;
    }
  }

  // Mount it by creating a storage pool on the node
  const nodeStorageType = storage.type === "smb" ? "cifs" : storage.type;
  const isS3 = nodeStorageType === "s3";
  // S3 safety: vfs-cache-mode "off" mounts read-only (rclone forbids seek),
  // which breaks any backup write (qemu-img seeks the output file). Backup
  // pools must use at least "writes" — escalate transparently and log it.
  const contents = JSON.parse(storage.content || "[]") as string[];
  let s3VfsCacheMode = storage.s3_vfs_cache_mode ?? undefined;
  if (isS3 && contents.includes("backup") && (!s3VfsCacheMode || s3VfsCacheMode === "off")) {
    s3VfsCacheMode = "writes";
    // Persist the escalation so the warning is not re-emitted on every remount.
    db.prepare("UPDATE vdm_shared_storage SET s3_vfs_cache_mode = 'writes', updated_at = ? WHERE name = ?")
      .run(new Date().toISOString(), storage.name);
    recordVdmLog(db, "warn", "vdm", "storage", `S3 storage ${storage.name}: VFS cache "off" cannot store backups — switched to "writes" (edit the storage to change this)`);
  }
  try {
    await fetchNode(node, "/api/internal/storage/pools", {
    method: "POST",
    timeoutMs: 120_000,
    body: JSON.stringify({
      name: storage.name,
      path: storage.local_mount_path,
      type: nodeStorageType,
      content: JSON.parse(storage.content),
      // S3 pools mount via rclone: no fstab source/fstype (rejected by the node schema).
      mountSource: isS3 ? undefined : (storage.source ?? undefined),
      fstype: isS3 ? undefined : nodeStorageType,
      mountOptions: storage.mount_options ?? undefined,
      smbDomain: storage.smb_domain ?? undefined,
      smbUsername: storage.smb_username ?? undefined,
      smbPassword: storage.smb_password ? decryptSecret(storage.smb_password) : undefined,
      smbVersion: storage.smb_version ?? undefined,
      nfsVersion: storage.nfs_version ?? undefined,
      s3Endpoint: storage.s3_endpoint ?? undefined,
      s3Bucket: storage.s3_bucket ?? undefined,
      s3Region: storage.s3_region ?? undefined,
      s3AccessKey: storage.s3_access_key ? decryptSecret(storage.s3_access_key) : undefined,
      s3SecretKey: storage.s3_secret_key ? decryptSecret(storage.s3_secret_key) : undefined,
      s3Provider: storage.s3_provider ?? undefined,
      s3VfsCacheMode,
    }),
  });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Mount request failed";
    recordVdmLog(db, "error", node.name, "storage", `Mount failed for ${storage.name} (${storage.type}) on ${node.name}: ${message}`);
    throw error;
  }
  return storage.name;
}

// Resolve the storage pool for a create operation: if a shared storage is
// requested, mount it on the node and return the mounted pool name; otherwise
// return the local pool (default "local").
async function resolveCreateStoragePool(node: VdmNodeRow, storagePool?: string, sharedStorageName?: string): Promise<string> {
  if (sharedStorageName) {
    const storage = db.prepare("SELECT * FROM vdm_shared_storage WHERE name = ?").get(sharedStorageName) as VdmSharedStorageRow | undefined;
    if (!storage) throw new Error("Shared storage not found");
    return ensureStorageMountedOnNode(node, storage);
  }
  return storagePool ?? "local";
}

// ── Automatic shared-storage mount reconciliation ──────────────────────────
let storageReconcileRunning = false;
async function runStorageMountReconciliation(): Promise<void> {
  if (storageReconcileRunning || !IS_ACTIVE) return;
  storageReconcileRunning = true;
  try {
    const nodes = db.prepare("SELECT * FROM vdm_nodes WHERE enabled = 1").all() as VdmNodeRow[];
    const storages = db.prepare("SELECT * FROM vdm_shared_storage WHERE enabled = 1 ORDER BY name").all() as VdmSharedStorageRow[];
    await reconcileStorageMounts(nodes, storages, (node, storage) => ensureStorageMountedOnNode(node, storage));
  } finally {
    storageReconcileRunning = false;
  }
}

// Start shortly after VDM boots, then continuously heal missing/dead mounts.
setTimeout(() => { void runStorageMountReconciliation(); }, 5_000).unref();
setInterval(() => { void runStorageMountReconciliation(); }, 60_000).unref();

// ── Cross-node binary transfer (for migration/duplication to local storage) ─
// Streams a file from one node's pool to another node's pool without routing
// the bytes through the VDM process. Uses the node's internal token directly.
async function transferFileBetweenNodes(
  sourceNode: VdmNodeRow,
  sourcePool: string,
  sourcePath: string,
  targetNode: VdmNodeRow,
  targetPool: string,
  filename: string,
): Promise<{ filename: string; sizeBytes: number }> {
  const downloadPath = `/api/internal/storage/pools/${encodeURIComponent(sourcePool)}/content/download?itemPath=${encodeURIComponent(sourcePath)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("Cross-node transfer timeout")), LONG_OPERATION_TIMEOUT_MS);
  try {
    const res = await nodeHttp(sourceNode, downloadPath, { signal: controller.signal });
    if (!res.ok || !res.body) {
      const err = await res.json().catch(() => ({ error: res.statusText })) as { error?: string };
      throw new Error(`Download from ${sourceNode.name} failed: ${err.error ?? res.statusText}`);
    }
    const expectedSize = Number(res.headers.get("content-length") ?? 0);

    const uploadPath = `/api/internal/storage/pools/${encodeURIComponent(targetPool)}/content/upload?filename=${encodeURIComponent(filename)}`;
    const uploadRes = await nodeHttp(targetNode, uploadPath, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: res.body,
      signal: controller.signal,
    });
    if (!uploadRes.ok) {
      const err = await uploadRes.json().catch(() => ({ error: uploadRes.statusText })) as { error?: string };
      throw new Error(`Upload to ${targetNode.name} failed: ${err.error ?? uploadRes.statusText}`);
    }
    const uploaded = await uploadRes.json() as { filename: string; sizeBytes: number };
    if (expectedSize > 0 && uploaded.sizeBytes !== expectedSize) {
      throw new Error(`Transfer size mismatch: expected ${expectedSize} bytes, received ${uploaded.sizeBytes}`);
    }
    return uploaded;
  } finally {
    clearTimeout(timer);
  }
}

// Resolve a pool's filesystem path on a node (for local-storage transfers).
async function getNodePoolPath(node: VdmNodeRow, poolName: string): Promise<string> {
  const pools = await fetchNode<Array<{ name: string; path: string }>>(node, "/api/internal/storage/pools");
  const pool = pools.find((p) => p.name === poolName);
  if (!pool) throw new Error(`Pool ${poolName} not found on ${node.name}`);
  return pool.path;
}

function getOrCreateBackupRepository(storageName: string): VdmBackupRepositoryRow {
  const storage = db.prepare("SELECT name, display_name FROM vdm_shared_storage WHERE name = ? AND enabled = 1").get(storageName) as { name: string; display_name: string | null } | undefined;
  if (!storage) throw Object.assign(new Error("Enabled shared storage not found"), { statusCode: 404 });
  db.prepare(`INSERT OR IGNORE INTO vdm_backup_repositories (name, display_name, storage_name)
    VALUES (?, ?, ?)`)
    .run(storage.name, storage.display_name ?? `${storage.name} backups`, storage.name);
  const repository = db.prepare("SELECT * FROM vdm_backup_repositories WHERE storage_name = ? ORDER BY id LIMIT 1").get(storage.name) as VdmBackupRepositoryRow;
  if (!repository.enabled) throw new Error(`Backup repository ${repository.name} is disabled`);
  if (repository.quota_bytes) {
    const used = (db.prepare("SELECT COALESCE(SUM(size_bytes), 0) AS bytes FROM vdm_backup_items WHERE repository_id = ? AND status != 'deleted'").get(repository.id) as { bytes: number }).bytes;
    if (used >= repository.quota_bytes) throw new Error(`Backup repository ${repository.name} quota reached`);
  }
  return repository;
}

function mapBackupRepository(row: VdmBackupRepositoryRow) {
  return {
    id: row.id, name: row.name, displayName: row.display_name ?? row.name, storageName: row.storage_name,
    enabled: !!row.enabled, encryptionEnabled: !!row.encryption_enabled,
    retentionDaily: row.retention_daily, retentionWeekly: row.retention_weekly, retentionMonthly: row.retention_monthly,
    quotaBytes: row.quota_bytes, notes: row.notes, createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

function mapBackupItem(row: VdmBackupItemRow) {
  return {
    id: row.id, repositoryId: row.repository_id, taskId: row.task_id, resourceType: row.resource_type,
    resourceName: row.resource_name, sourceNode: row.source_node, filename: row.filename,
    relativePath: row.relative_path, sizeBytes: row.size_bytes, format: row.format,
    compression: row.compression, checksumSha256: row.checksum_sha256, verifiedAt: row.verified_at,
    status: row.status, metadata: row.metadata ? JSON.parse(row.metadata) : undefined, createdAt: row.created_at,
  };
}

async function recordBackupItem(opts: {
  repository: VdmBackupRepositoryRow;
  taskId: string;
  resourceType: "vm" | "lxc";
  resourceName: string;
  sourceNode: VdmNodeRow;
  filename: string;
  sizeBytes?: number;
  format: string;
  compression?: string;
}): Promise<VdmBackupItemRow> {
  const remote = await tryFetchNode<Array<{ id: string; filename: string; sizeBytes: number; createdAt: string }>>(
    opts.sourceNode,
    `/api/internal/backups?resourceType=${opts.resourceType}&resourceName=${encodeURIComponent(opts.resourceName)}`,
    [],
  );
  const remoteBackup = remote.find((entry) => entry.filename === opts.filename);
  const id = randomUUID();
  const metadata = JSON.stringify({ remoteBackupId: remoteBackup?.id ?? null, virtuaVersion: opts.sourceNode.virtua_version ?? null });
  db.prepare(`INSERT INTO vdm_backup_items
    (id, repository_id, task_id, resource_type, resource_name, source_node, filename, relative_path, size_bytes, format, compression, status, metadata)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'available', ?)`)
    .run(id, opts.repository.id, opts.taskId, opts.resourceType, opts.resourceName, opts.sourceNode.name, opts.filename,
      `backups/${opts.filename}`, opts.sizeBytes ?? remoteBackup?.sizeBytes ?? 0, opts.format, opts.compression ?? null, metadata);
  return db.prepare("SELECT * FROM vdm_backup_items WHERE id = ?").get(id) as VdmBackupItemRow;
}

async function validateRestoredResource(node: VdmNodeRow, resourceType: "vm" | "lxc", name: string): Promise<void> {
  await fetchNode(node, `/api/internal/${resourceType === "vm" ? "vms" : "lxc"}/${encodeURIComponent(name)}`, { timeoutMs: 30_000, retries: 2 });
}

type ScheduledBackupJob = { id: string; repository_id: number; resource_type: string; resource_name: string; source_node: string; compress: number };

/**
 * Never rejects: a job that cannot even start (machine locked by another task,
 * node disabled, repository gone) used to throw before its try block, and the
 * unhandled rejection hit the process handlers at every interval.
 */
async function runScheduledBackup(job: ScheduledBackupJob): Promise<void> {
  try {
    await runScheduledBackupUnsafe(job);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Scheduled backup failed";
    app.log.warn({ err: error, job: job.id }, "scheduled backup could not start");
    try {
      recordVdmLog(db, "error", job.source_node || "vdm", "backup", `Scheduled backup ${job.resource_type} ${job.resource_name} not started: ${message}`);
    } catch { /* logging must not throw either */ }
  }
}

async function runScheduledBackupUnsafe(job: ScheduledBackupJob): Promise<void> {
  const repository = db.prepare("SELECT * FROM vdm_backup_repositories WHERE id = ? AND enabled = 1").get(job.repository_id) as VdmBackupRepositoryRow | undefined;
  if (!repository) throw new Error("Backup repository unavailable");
  const storage = db.prepare("SELECT * FROM vdm_shared_storage WHERE name = ? AND enabled = 1").get(repository.storage_name) as VdmSharedStorageRow | undefined;
  if (!storage) throw new Error("Shared storage unavailable");
  const node = getEnabledNode(job.source_node);
  const resourceType = job.resource_type as "vm" | "lxc";
  const task = createTask({ kind: "backup", label: `Scheduled backup ${resourceType.toUpperCase()} ${job.resource_name}`, sourceNode: node.name, resourceType, resourceName: job.resource_name, createdBy: "scheduler" });
  try {
    updateTask(task.id, "running", 10, "Mounting backup repository...");
    const pool = await ensureStorageMountedOnNode(node, storage);
    updateTask(task.id, "running", 30, "Running scheduled backup...");
    const endpoint = resourceType === "vm" ? "vms" : "lxc";
    const result = await fetchNode<{ filename: string; sizeBytes: number }>(node, `/api/internal/${endpoint}/${encodeURIComponent(job.resource_name)}/backup`, {
      method: "POST", timeoutMs: 4 * 60 * 60_000,
      body: JSON.stringify({ storagePool: pool, format: "tar.gz", compress: !!job.compress }),
    });
    const item = await recordBackupItem({ repository, taskId: task.id, resourceType, resourceName: job.resource_name, sourceNode: node, filename: result.filename, sizeBytes: result.sizeBytes, format: "tar.gz", compression: job.compress ? "automatic" : "none" });
    updateTask(task.id, "completed", 100, "Scheduled backup complete", undefined, { item: mapBackupItem(item), jobId: job.id });
    await pruneBackupRepository(repository.id).catch((error) => app.log.warn({ err: error, repository: repository.name }, "backup retention prune failed"));
  } catch (error) {
    updateTask(task.id, "failed", 0, undefined, error instanceof Error ? error.message : "Scheduled backup failed");
  }
}

async function pruneBackupRepository(repositoryId: number): Promise<{ deleted: number; failed: number; kept: number }> {
  const repository = db.prepare("SELECT * FROM vdm_backup_repositories WHERE id = ?").get(repositoryId) as VdmBackupRepositoryRow | undefined;
  if (!repository) throw new Error("Repository not found");
  const items = db.prepare("SELECT * FROM vdm_backup_items WHERE repository_id = ? AND status != 'deleted' ORDER BY created_at DESC").all(repositoryId) as VdmBackupItemRow[];
  // Daily/weekly/monthly counts apply to each machine of the repository.
  const keep = selectRetainedBackups(items, {
    daily: repository.retention_daily,
    weekly: repository.retention_weekly,
    monthly: repository.retention_monthly,
  });
  let deleted = 0;
  let failed = 0;
  for (const item of items) {
    if (keep.has(item.id)) continue;
    try {
      const metadata = item.metadata ? JSON.parse(item.metadata) as { remoteBackupId?: string | null } : {};
      const remoteId = metadata.remoteBackupId?.split(":").pop();
      if (!remoteId) throw new Error("Remote backup identifier unavailable");
      await fetchNode(getEnabledNode(item.source_node), `/api/internal/backups/${encodeURIComponent(remoteId)}`, { method: "DELETE", timeoutMs: 60_000 });
      db.prepare("DELETE FROM vdm_backup_items WHERE id = ?").run(item.id);
      deleted += 1;
    } catch (error) {
      db.prepare("UPDATE vdm_backup_items SET status = 'delete-failed', metadata = ? WHERE id = ?")
        .run(JSON.stringify({ ...(item.metadata ? JSON.parse(item.metadata) : {}), retentionError: error instanceof Error ? error.message : "Delete failed" }), item.id);
      failed += 1;
    }
  }
  return { deleted, failed, kept: keep.size };
}

async function runDueBackupJobs(): Promise<void> {
  if (INSTANCE_ROLE !== "active") return;
  const now = new Date();
  const jobs = db.prepare("SELECT * FROM vdm_backup_jobs WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at LIMIT 10")
    .all(now.toISOString()) as Array<{ id: string; repository_id: number; resource_type: string; resource_name: string; source_node: string; compress: number; schedule: string | null }>;
  for (const job of jobs) {
    let intervalMinutes = 1440;
    try { intervalMinutes = Math.max(5, Math.min(10080, Number((JSON.parse(job.schedule ?? "{}") as { intervalMinutes?: number }).intervalMinutes ?? 1440))); } catch { /* default */ }
    const next = new Date(now.getTime() + intervalMinutes * 60_000).toISOString();
    const claimed = db.prepare("UPDATE vdm_backup_jobs SET last_run_at = ?, next_run_at = ?, updated_at = ? WHERE id = ? AND next_run_at <= ?")
      .run(now.toISOString(), next, now.toISOString(), job.id, now.toISOString());
    if (claimed.changes > 0) void runScheduledBackup(job);
  }
}

setInterval(() => {
  runDueBackupJobs().catch((error) => app.log.error({ err: error }, "backup scheduler tick failed"));
}, 30_000).unref();

// ── Background heartbeat ──────────────────────────────────────────────────
void syncEnabledNodes();
setInterval(() => { void syncEnabledNodes(); }, 30_000).unref();
if (CLUSTER_ID !== "standalone" && INSTANCE_ROLE === "active") {
  const cutoff = new Date(Date.now() - 30_000).toISOString();
  const otherLeader = db.prepare("SELECT instance_id FROM vdm_instances WHERE cluster_id = ? AND role = 'active' AND instance_id != ? AND last_heartbeat >= ? LIMIT 1")
    .get(CLUSTER_ID, INSTANCE_ID, cutoff) as { instance_id: string } | undefined;
  if (otherLeader) throw new Error(`Refusing active role: VDM instance ${otherLeader.instance_id} is already active in cluster ${CLUSTER_ID}`);
}
const updateInstanceHeartbeat = () => {
  db.prepare(`INSERT INTO vdm_instances (instance_id, cluster_id, role, leader_epoch, last_heartbeat, metadata)
    VALUES (?, ?, ?, 0, ?, ?) ON CONFLICT(instance_id) DO UPDATE SET role = excluded.role, last_heartbeat = excluded.last_heartbeat, metadata = excluded.metadata`)
    .run(INSTANCE_ID, CLUSTER_ID, INSTANCE_ROLE, new Date().toISOString(), JSON.stringify({ version: "0.8.20", pid: process.pid }));
};
updateInstanceHeartbeat();
setInterval(updateInstanceHeartbeat, 10_000).unref();

// ── Error handler ─────────────────────────────────────────────────────────
app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
  const code = err.statusCode ?? 500;
  if (code >= 500) app.log.error(err);
  const pathname = req.url.split("?")[0];
  // Only 5xx are operational incidents worth logging. 4xx (401 Unauthorized on
  // /auth/me before login, 403, 404, validation) are normal client states and
  // would otherwise flood the LOGS page with noise.
  if (code >= 500) {
    const category: VdmLogCategory = pathname.includes("/storage") ? "storage"
      : pathname.includes("/backup") ? "backup"
      : pathname.includes("/migrat") ? "migration"
      : pathname.includes("/node") ? "nodes"
      : "system";
    recordVdmLog(db, "error", "vdm", category, `${req.method} ${pathname} → ${code}: ${err.message}`.slice(0, 2000));
  }
  const isProduction = process.env.NODE_ENV === "production";
  const clientMessage = code >= 500 && isProduction ? "Internal Server Error" : err.message;
  return reply.status(code).send({ error: clientMessage });
});

app.addHook("preHandler", async (req, reply) => {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return;
  const pathname = req.url.split("?")[0];
  // A standby shares the database with the active instance: it serves reads
  // and sign-in only. Checked first so no route (node join, Desktop API…)
  // slips through.
  if (!IS_ACTIVE && !standbyAllowsRequest(req.method, pathname)) {
    return reply.status(503).send({ error: "VDM standby instance is read-only", role: INSTANCE_ROLE });
  }
  if (pathname === "/api/vdm/join") return;
  // The Desktop Client authenticates with a bearer token instead of the
  // browser's session cookie, so CSRF does not apply to it — and a native app
  // has no cookie jar to carry a CSRF secret in, which is why every desktop
  // login failed with "Missing csrf secret".
  // The pairing-code and device routes are the exception: they ride the panel
  // session, so they keep the CSRF check like any other session route.
  const isDesktopBearerRoute = pathname.startsWith("/api/desktop/")
    && pathname !== "/api/desktop/pairing-codes"
    && !pathname.startsWith("/api/desktop/my-devices");
  if (pathname === "/api/vdm/auth/login" || pathname === "/api/vdm/auth/logout") {
    await app.csrfProtection(req, reply, () => {});
    return;
  }
  if (isDesktopBearerRoute) return;
  if (req.session.mustChangePassword && !pathname.startsWith("/api/vdm/auth/")) return reply.status(403).send({ error: "Password change required" });
  const resourceMatch = pathname.match(/^\/api\/vdm\/(vms|lxc|docker)\/([^/]+)\/([^/]+)(?:\/(.*))?$/);
  if (resourceMatch && !["console-ticket", "vnc-ticket"].includes(resourceMatch[4] ?? "")) {
    const type = resourceMatch[1] === "vms" ? "vm" : resourceMatch[1];
    const key = `${type}:${decodeURIComponent(resourceMatch[2])}:${decodeURIComponent(resourceMatch[3])}`;
    const lock = db.prepare("SELECT operation, task_id FROM vdm_resource_locks WHERE resource_key = ? AND expires_at > ?").get(key, new Date().toISOString()) as { operation: string; task_id: string } | undefined;
    if (lock) return reply.status(409).send({ error: `Resource busy: ${lock.operation}`, taskId: lock.task_id });
  }
  await app.csrfProtection(req, reply, () => {});
});

// Anyone can send unauthenticated POSTs: bound the audit rows they produce so
// the table (and the disk) cannot be flooded without an account.
const anonymousAudit = new AnonymousAuditLimiter();
const insertAudit = db.prepare("INSERT INTO vdm_audit_log (username, method, path, status_code, remote_address) VALUES (?, ?, ?, ?, ?)");

app.addHook("onResponse", async (req, reply) => {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return;
  if (!IS_ACTIVE) return; // standby: read-only database
  const username = req.session?.username ?? null;
  try {
    if (!username) {
      const { allowed, flushSuppressed } = anonymousAudit.allow(req.ip);
      if (flushSuppressed > 0) insertAudit.run(null, "-", `(${flushSuppressed} unauthenticated requests not recorded: rate limit)`, 429, null);
      if (!allowed) return;
    }
    insertAudit.run(username, req.method, req.url.split("?")[0].slice(0, 512), reply.statusCode, req.ip);
  } catch (error) {
    req.log.warn({ err: error }, "audit log write failed");
  }
});

app.get("/api/vdm/health", async (_req, reply) => {
  const nodes = db.prepare("SELECT status, COUNT(*) AS count FROM vdm_nodes WHERE enabled = 1 GROUP BY status").all() as Array<{ status: string; count: number }>;
  const recoveryRequired = (db.prepare("SELECT COUNT(*) AS count FROM vdm_tasks WHERE status = 'recovery-required'").get() as { count: number }).count;
  const unhealthy = nodes.some((row) => row.status === "offline") || recoveryRequired > 0;
  return reply.status(unhealthy ? 503 : 200).send({
    ok: !unhealthy,
    version: "0.8.20",
    role: INSTANCE_ROLE,
    clusterId: CLUSTER_ID,
    database: "sqlite",
    nodes: Object.fromEntries(nodes.map((row) => [row.status, row.count])),
    recoveryRequired,
  });
});

app.get("/api/vdm/audit", async (req, reply) => {
  requireAdmin(req, reply);
  const limit = parseBoundedInt((req.query as { limit?: unknown }).limit, 200, 1, 1000);
  return db.prepare("SELECT id, username, method, path, status_code AS statusCode, remote_address AS remoteAddress, created_at AS createdAt FROM vdm_audit_log ORDER BY id DESC LIMIT ?").all(limit);
});

// ═══════════════════════════════════════════════════════════════════════════
// AUTH ROUTES
// ═══════════════════════════════════════════════════════════════════════════

app.get("/api/vdm/auth/csrf", async (req, reply) => {
  return { token: await reply.generateCsrf() };
});

// Failed sign-ins (web panel and Desktop Client) lock one address out of one
// account for a while — the node API's model.
const loginGuard = new LoginGuard();
function recordLoginFailure(username: string, address: string, channel: "web" | "desktop"): void {
  if (loginGuard.recordFailure(username, address)) {
    recordVdmLog(db, "warn", "vdm", "system", `Too many failed ${channel} sign-ins for "${username.slice(0, 64)}" from ${address}: that address is locked out of that account for 15 minutes`);
  }
}

// Login page hint on a fresh install: where the generated first password is
// (a path only — the password itself never leaves the server).
app.get("/api/vdm/auth/first-login", async () => {
  const pending = fs.existsSync(INITIAL_ADMIN_PASSWORD_FILE);
  return { initialPasswordFile: pending ? INITIAL_ADMIN_PASSWORD_FILE : null, username: pending ? "admin" : null };
});

app.post("/api/vdm/auth/login", {
  config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
}, async (req, reply) => {
  const { username, password } = (req.body ?? {}) as { username?: unknown; password?: unknown };
  if (typeof username !== "string" || typeof password !== "string" || !username || !password) return reply.status(400).send({ error: "Missing credentials" });

  // Per (account, address) lockout: never the account as a whole.
  const retryAfterSec = loginGuard.lockedFor(username, req.ip);
  if (retryAfterSec > 0) {
    reply.header("Retry-After", String(retryAfterSec));
    return reply.status(423).send({ error: "Too many failed attempts from your address. Try again later.", retryAfterSec });
  }

  const row = db.prepare("SELECT * FROM vdm_users WHERE username = ?").get(username) as { id: number; username: string; password_hash: string; role: string; display_name: string | null; must_change_password: number } | undefined;
  if (!row) {
    await argon2.hash("dummy"); // timing safety
    recordLoginFailure(username, req.ip, "web");
    return reply.status(401).send({ error: "Invalid credentials" });
  }
  const valid = await argon2.verify(row.password_hash, password).catch(() => false);
  if (!valid) {
    recordLoginFailure(username, req.ip, "web");
    return reply.status(401).send({ error: "Invalid credentials" });
  }
  loginGuard.recordSuccess(username, req.ip);

  req.session.userId = row.id;
  req.session.username = row.username;
  req.session.role = row.role;
  req.session.mustChangePassword = !!row.must_change_password;
  await req.session.save();
  return { ok: true, user: { id: row.id, username: row.username, role: row.role, displayName: row.display_name, mustChangePassword: !!row.must_change_password } };
});

app.post("/api/vdm/auth/logout", async (req) => {
  await req.session.destroy();
  return { ok: true };
});

app.get("/api/vdm/auth/me", async (req, reply) => {
  requireAuth(req, reply);
  const row = db.prepare("SELECT id, username, role, display_name, must_change_password FROM vdm_users WHERE id = ?").get(req.session.userId!) as { id: number; username: string; role: string; display_name: string | null; must_change_password: number } | undefined;
  if (!row) return reply.status(401).send({ error: "Session invalid" });
  req.session.mustChangePassword = !!row.must_change_password;
  return { id: row.id, username: row.username, role: row.role, displayName: row.display_name, mustChangePassword: !!row.must_change_password };
});

// Change own password
app.post("/api/vdm/auth/change-password", async (req, reply) => {
  requireAuth(req, reply);
  const { currentPassword, newPassword } = req.body as { currentPassword: string; newPassword: string };
  const pwCheck = validatePassword(newPassword);
  if (!pwCheck.ok) return reply.status(400).send({ error: pwCheck.error });
  const row = db.prepare("SELECT password_hash, role, must_change_password FROM vdm_users WHERE id = ?").get(req.session.userId!) as { password_hash: string; role: string; must_change_password: number } | undefined;
  if (!row) return reply.status(404).send({ error: "User not found" });
  if (typeof currentPassword !== "string" || !await argon2.verify(row.password_hash, currentPassword).catch(() => false)) return reply.status(401).send({ error: "Wrong current password" });
  db.prepare("UPDATE vdm_users SET password_hash = ?, must_change_password = 0, updated_at = ? WHERE id = ?").run(await argon2.hash(newPassword), new Date().toISOString(), req.session.userId!);
  req.session.mustChangePassword = false;
  // The first admin chose their own password: the generated one is useless now.
  if (row.role === "admin" && row.must_change_password) removeInitialAdminPasswordFile(DATA_DIR);
  return { ok: true };
});

// ═══════════════════════════════════════════════════════════════════════════
// MANAGER JOIN TOKENS
// ═══════════════════════════════════════════════════════════════════════════

app.get("/api/vdm/join-tokens", async (req, reply) => {
  requireAdmin(req, reply);
  const rows = db.prepare("SELECT * FROM vdm_join_tokens ORDER BY created_at DESC").all() as VdmJoinTokenRow[];
  return rows.filter((row) => isJoinTokenUsable(row.expires_at)).map(mapJoinTokenRow);
});

app.post("/api/vdm/join-tokens", async (req, reply) => {
  requireAdmin(req, reply);
  const body = (req.body ?? {}) as { note?: string; expiresInMinutes?: number };
  const note = body.note?.trim() || null;
  const expiresInMinutes = Math.min(Math.max(Math.trunc(body.expiresInMinutes ?? 60), 5), 7 * 24 * 60);
  const token = randomUUID();
  const expiresAt = new Date(Date.now() + expiresInMinutes * 60_000).toISOString();
  const result = db.prepare("INSERT INTO vdm_join_tokens (token, note, expires_at) VALUES (?, ?, ?)").run(token, note, expiresAt);
  const row = db.prepare("SELECT * FROM vdm_join_tokens WHERE id = ?").get(result.lastInsertRowid) as VdmJoinTokenRow;
  return reply.status(201).send(mapJoinTokenRow(row));
});

app.delete("/api/vdm/join-tokens/:id", async (req, reply) => {
  requireAdmin(req, reply);
  const id = Number((req.params as { id: string }).id);
  const result = db.prepare("DELETE FROM vdm_join_tokens WHERE id = ?").run(id);
  if (result.changes === 0) return reply.status(404).send({ error: "Join token not found" });
  return { ok: true };
});

app.post("/api/vdm/join", {
  // Unauthenticated by design (a node enrols itself with an admin-issued
  // token), so it gets a much tighter budget than the global 300/min.
  config: { csrfProtection: false, rateLimit: { max: 10, timeWindow: "1 minute" } },
}, async (req, reply) => {
  const body = (req.body ?? {}) as {
    token?: string;
    name?: string;
    displayName?: string;
    apiUrl?: string;
    authToken?: string;
  };
  const token = body.token?.trim() || "";
  const name = body.name?.trim() || "";
  const displayNameInput = body.displayName?.trim() || null;
  const apiUrl = body.apiUrl?.trim() || "";
  const authToken = body.authToken?.trim() || "";

  if (!token || !name || !apiUrl || !authToken) {
    return reply.status(400).send({ error: "token, name, apiUrl and authToken are required" });
  }
  assertNodeApiUrl(apiUrl);
  if (!/^[a-z0-9._-]+$/i.test(name)) {
    return reply.status(400).send({ error: "Invalid node name" });
  }

  // Expiry checked on the parsed instant (the stored ISO string used to be
  // compared, as text, with SQLite's differently formatted datetime('now')).
  const joinToken = db.prepare("SELECT * FROM vdm_join_tokens WHERE token = ?").get(token) as VdmJoinTokenRow | undefined;
  if (!joinToken || !isJoinTokenUsable(joinToken.expires_at)) {
    return reply.status(403).send({ error: "Invalid or expired join token" });
  }
  const existingNode = getNode(name);
  if (existingNode) {
    // Re-joining an already registered name is only allowed for that same
    // node, proven by the node token the VDM already holds for it — a join
    // token alone must never repoint an existing node at another machine.
    let currentToken: string;
    try { currentToken = decryptSecret(existingNode.auth_token); } catch { currentToken = ""; }
    if (classifyJoin(currentToken, authToken) !== "rejoin") {
      recordVdmLog(db, "warn", name, "nodes", `Join refused: node name "${name}" is already registered and the request did not present its current node token (from ${req.ip})`);
      return reply.status(409).send({ error: `A node named "${name}" is already registered. Remove it from the VDM first, or re-join with its current node token.` });
    }
  }

  const testNode: VdmNodeRow = {
    id: 0,
    name,
    display_name: displayNameInput,
    api_url: apiUrl,
    auth_token: authToken,
    enabled: 1,
    status: "unknown",
    last_seen_at: null,
    notes: null,
    created_at: "",
    updated_at: "",
    // Same URL: the pin we hold still applies. New URL: pinned on this probe.
    tls_fingerprint: existingNode && existingNode.api_url === apiUrl ? existingNode.tls_fingerprint ?? null : null,
  };

  let remoteDisplayName = displayNameInput;
  try {
    const summary = await fetchNode<Record<string, unknown>>(testNode, "/api/internal/node/summary");
    const summaryNode = (summary.node ?? {}) as Record<string, unknown>;
    remoteDisplayName = `${summaryNode.displayName ?? ""}`.trim() || `${summaryNode.name ?? ""}`.trim() || displayNameInput;
  } catch (error) {
    if (error instanceof NodeRequestError && error.failure === "tls") return reply.status(400).send({ error: error.message });
    return reply.status(400).send({ error: "Unable to reach node internal API with provided URL/token" });
  }

  db.prepare(`
    INSERT INTO vdm_nodes (name, display_name, api_url, auth_token, enabled, status, last_seen_at, notes, updated_at, tls_fingerprint)
    VALUES (?, ?, ?, ?, 1, 'online', ?, ?, ?, ?)
    ON CONFLICT(name) DO UPDATE SET
      display_name = excluded.display_name,
      api_url = excluded.api_url,
      auth_token = excluded.auth_token,
      enabled = 1,
      status = 'online',
      last_seen_at = excluded.last_seen_at,
      notes = excluded.notes,
      updated_at = excluded.updated_at,
      tls_fingerprint = excluded.tls_fingerprint
  `).run(
    name,
    remoteDisplayName,
    apiUrl,
    encryptSecret(authToken),
    new Date().toISOString(),
    "Joined from Node settings",
    new Date().toISOString(),
    testNode.tls_fingerprint ?? null,
  );
  if (testNode.tls_fingerprint) recordVdmLog(db, "info", name, "nodes", `Node TLS certificate pinned at join: SHA-256 ${testNode.tls_fingerprint}`);

  const saved = getNode(name);
  if (saved) await syncNodeState(saved);
  db.prepare("DELETE FROM vdm_join_tokens WHERE id = ?").run(joinToken.id);
  // Enrolment repoints a node's API URL and token, so it must be traceable.
  recordVdmLog(db, "warn", name, "nodes", `Node enrolled via join token (${apiUrl})${existingNode ? " — re-join of the registered node (same node token)" : ""}`);
  warnIfInsecureNodeUrl(name, apiUrl);
  return { ok: true, node: saved ? mapNodeRow(saved) : null };
});

// ═══════════════════════════════════════════════════════════════════════════
// SUMMARY
// ═══════════════════════════════════════════════════════════════════════════

app.get("/api/vdm/summary", async (req, reply) => {
  requireAuth(req, reply);
  const nodes = db.prepare("SELECT * FROM vdm_nodes WHERE enabled = 1").all() as VdmNodeRow[];
  const summaries = await Promise.all(
    nodes.map(async (node) => {
      const summary = await tryFetchNode<Record<string, unknown>>(node, "/api/internal/node/summary", {});
      const remoteNode = (summary.node ?? {}) as Record<string, unknown>;
      const info = (summary.systemInfo ?? {}) as Record<string, unknown>;
      const stats = (summary.systemStats ?? {}) as Record<string, unknown>;
      const memory = (stats.mem ?? {}) as Record<string, unknown>;
      const remoteResources = (summary.resources ?? {}) as Record<string, unknown>;
      const count = (value: unknown) => typeof value === "number" ? value : Number((value as { total?: number } | undefined)?.total ?? 0);
      return {
        ...summary,
        node: { ...remoteNode, name: node.name, displayName: node.display_name ?? node.name, status: node.status, lastSeenAt: node.last_seen_at },
        systemInfo: {
          ...info,
          hostname: String(info.hostname ?? node.name),
          os: String(info.os ?? ""),
          kernel: String(info.kernel ?? ""),
          cpuModel: String(info.cpuModel ?? ""),
          cpuCores: Number(stats.cpuCount ?? info.cpuCores ?? 0),
          memoryTotal: Number(memory.total ?? info.memoryTotal ?? 0),
        },
        systemStats: {
          cpuUsagePercent: Number(stats.cpuUsage ?? stats.cpuUsagePercent ?? 0),
          memoryUsedBytes: Number(memory.used ?? stats.memoryUsedBytes ?? 0),
          memoryTotalBytes: Number(memory.total ?? stats.memoryTotalBytes ?? 0),
          loadAvg: (stats.loadavg ?? stats.loadAvg ?? []) as number[],
        },
        resources: { vms: count(remoteResources.vms), lxc: count(remoteResources.lxc), docker: count(remoteResources.docker) },
      };
    }),
  );
  const totalTasks = (db.prepare("SELECT COUNT(*) as c FROM vdm_tasks WHERE status IN ('pending','running')").get() as { c: number }).c;
  return { nodes: summaries, activeTasks: totalTasks };
});

// ═══════════════════════════════════════════════════════════════════════════
// NODE MANAGEMENT
// ═══════════════════════════════════════════════════════════════════════════

app.get("/api/vdm/nodes", async (req, reply) => {
  requireAuth(req, reply);
  const rows = db.prepare("SELECT * FROM vdm_nodes ORDER BY name ASC").all() as VdmNodeRow[];
  return rows.map(mapNodeRow);
});

app.post("/api/vdm/nodes", async (req, reply) => {
  requireAdmin(req, reply);
  const { name, displayName, apiUrl, authToken, notes } = req.body as {
    name: string; displayName?: string; apiUrl: string; authToken: string; notes?: string;
  };
  if (!name || !apiUrl || !authToken) return reply.status(400).send({ error: "name, apiUrl, authToken required" });
  assertNodeApiUrl(apiUrl);
  if (!/^[a-z0-9_-]+$/.test(name)) return reply.status(400).send({ error: "Name must be lowercase alphanumeric with - or _" });
  warnIfInsecureNodeUrl(name, apiUrl);

  // Probe the node before saving
  const testNode: VdmNodeRow = { id: 0, name, display_name: null, api_url: apiUrl, auth_token: authToken, enabled: 1, status: "unknown", last_seen_at: null, notes: null, created_at: "", updated_at: "" };
  const alive = await pingNode(testNode);

  try {
    // The probe above pinned the node certificate (https) on testNode.
    db.prepare(`
      INSERT INTO vdm_nodes (name, display_name, api_url, auth_token, status, last_seen_at, notes, tls_fingerprint)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(name, displayName ?? null, apiUrl, encryptSecret(authToken), alive ? "online" : "offline", alive ? new Date().toISOString() : null, notes ?? null, testNode.tls_fingerprint ?? null);
  } catch {
    return reply.status(409).send({ error: "Node name already registered" });
  }
  if (alive) {
    const saved = getNode(name);
    if (saved) await syncNodeState(saved);
  }
  return reply.status(201).send(mapNodeRow(getNode(name)!));
});

app.get("/api/vdm/nodes/:name", async (req, reply) => {
  requireAuth(req, reply);
  const { name } = req.params as { name: string };
  const node = getNode(name);
  if (!node) return reply.status(404).send({ error: "Node not found" });
  return { name: node.name, displayName: node.display_name ?? node.name, apiUrl: node.api_url, status: node.status, lastSeenAt: node.last_seen_at, notes: node.notes, enabled: !!node.enabled };
});

app.put("/api/vdm/nodes/:name", async (req, reply) => {
  requireAdmin(req, reply);
  const { name } = req.params as { name: string };
  const { displayName, apiUrl, authToken, enabled, notes } = req.body as { displayName?: string; apiUrl?: string; authToken?: string; enabled?: boolean; notes?: string };
  const node = getNode(name);
  if (!node) return reply.status(404).send({ error: "Node not found" });
  if (apiUrl) { assertNodeApiUrl(apiUrl); warnIfInsecureNodeUrl(name, apiUrl); }
  db.prepare("UPDATE vdm_nodes SET display_name = COALESCE(?, display_name), api_url = COALESCE(?, api_url), auth_token = COALESCE(?, auth_token), enabled = COALESCE(?, enabled), notes = COALESCE(?, notes), updated_at = ? WHERE name = ?")
    .run(displayName ?? null, apiUrl ?? null, authToken ? encryptSecret(authToken) : null, enabled !== undefined ? (enabled ? 1 : 0) : null, notes ?? null, new Date().toISOString(), name);
  if (apiUrl && apiUrl !== node.api_url && node.tls_fingerprint) {
    // Another address is another certificate: pinned again on next contact.
    db.prepare("UPDATE vdm_nodes SET tls_fingerprint = NULL WHERE name = ?").run(name);
    recordVdmLog(db, "warn", name, "nodes", `Node API URL changed by ${req.session.username ?? "admin"}: TLS pin cleared, the certificate is pinned again on next contact`);
  }
  return { ok: true };
});

// Trust the certificate a node presents now (after a legitimate certificate
// change): drop the pin and pin again on an immediate contact.
app.post("/api/vdm/nodes/:name/trust-certificate", async (req, reply) => {
  requireAdmin(req, reply);
  const { name } = req.params as { name: string };
  const node = getNode(name);
  if (!node) return reply.status(404).send({ error: "Node not found" });
  if (!node.api_url.toLowerCase().startsWith("https:")) return reply.status(400).send({ error: "This node is reached over http: there is no certificate to trust" });
  const previous = node.tls_fingerprint ?? null;
  const probe: VdmNodeRow = { ...node, id: 0, tls_fingerprint: null }; // id 0: saved below, not by the TLS hook
  try {
    await fetchNode(probe, "/api/internal/node/summary", { retries: 0 });
  } catch (error) {
    if (!probe.tls_fingerprint) return reply.status(502).send({ error: error instanceof Error ? error.message : "Node unreachable" });
  }
  db.prepare("UPDATE vdm_nodes SET tls_fingerprint = ?, updated_at = ? WHERE id = ?").run(probe.tls_fingerprint, new Date().toISOString(), node.id);
  recordVdmLog(db, "warn", name, "nodes", `Node TLS certificate trusted by ${req.session.username ?? "admin"}: SHA-256 ${probe.tls_fingerprint}${previous ? ` (replaces ${previous})` : ""}`);
  const saved = getNode(name);
  if (saved) await syncNodeState(saved);
  return mapNodeRow(getNode(name)!);
});

app.delete("/api/vdm/nodes/:name", async (req, reply) => {
  requireAdmin(req, reply);
  const { name } = req.params as { name: string };
  const result = db.prepare("DELETE FROM vdm_nodes WHERE name = ?").run(name);
  if (result.changes === 0) return reply.status(404).send({ error: "Node not found" });
  return { ok: true };
});

app.post("/api/vdm/nodes/:name/ping", async (req, reply) => {
  requireAuth(req, reply);
  const node = getEnabledNode((req.params as { name: string }).name);
  const alive = await syncNodeState(node);
  return { online: alive };
});

app.get("/api/vdm/nodes/:name/summary", async (req, reply) => {
  requireAuth(req, reply);
  const node = getEnabledNode((req.params as { name: string }).name);
  return fetchNode(node, "/api/internal/node/summary");
});

app.get("/api/vdm/nodes/:name/system", async (req, reply) => {
  requireAuth(req, reply);
  const node = getEnabledNode((req.params as { name: string }).name);
  return fetchNode(node, "/api/internal/system/info");
});

app.get("/api/vdm/nodes/:name/storage", async (req, reply) => {
  requireAuth(req, reply);
  const node = getEnabledNode((req.params as { name: string }).name);
  return fetchNode(node, "/api/internal/storage/pools");
});

// List files in a node's local storage pool
app.get("/api/vdm/nodes/:name/storage/:pool/content", async (req, reply) => {
  requireAuth(req, reply);
  const { name, pool } = req.params as { name: string; pool: string };
  const node = getEnabledNode(name);
  const content = await fetchNode<Array<{ name: string; type: string; size: number; path: string; createdAt?: string | null; linkedResourceType?: string; linkedResourceName?: string; relation?: string; synthetic?: boolean; isLinked?: boolean; deletable?: boolean }>>(node, `/api/internal/storage/pools/${encodeURIComponent(pool)}/content`);
  return Array.isArray(content) ? content : [];
});

// Delete a file from a node's local storage pool
app.post("/api/vdm/nodes/:name/storage/:pool/content/delete", async (req, reply) => {
  requireAdmin(req, reply);
  const { name, pool } = req.params as { name: string; pool: string };
  const node = getEnabledNode(name);
  const { itemPath } = (req.body as { itemPath?: string }) ?? {};
  if (!itemPath) return reply.status(400).send({ error: "itemPath required" });
  return fetchNode(node, `/api/internal/storage/pools/${encodeURIComponent(pool)}/content/delete`, { method: "POST", body: JSON.stringify({ itemPath }) });
});

// ── Per-node catalogs (used by the create wizards) ──────────────────────────
app.get("/api/vdm/nodes/:name/isos", async (req, reply) => {
  requireAuth(req, reply);
  const node = getEnabledNode((req.params as { name: string }).name);
  const files = await tryFetchNode<Array<{ type?: string }>>(node, "/api/internal/storage/isos", []);
  return files.filter((f) => LIBRARY_FILE_TYPES.has(f.type ?? "iso"));
});

// Aggregate ISOs/templates/Docker images across all enabled nodes (tagged with
// nodeName). Only ISO, LXC template and Docker image types are returned — VM
// disks live in the storage content view, not this library, mirroring Virtua's
// "ISO, templates et images" view.
const LIBRARY_FILE_TYPES = new Set(["iso", "floppy", "lxc_template", "docker_image"]);
app.get("/api/vdm/isos", async (req, reply) => {
  requireAuth(req, reply);
  const nodes = db.prepare("SELECT * FROM vdm_nodes WHERE enabled = 1 ORDER BY name ASC").all() as VdmNodeRow[];
  const results = await Promise.all(nodes.map(async (node) => {
    if (node.status !== "online") return [];
    try {
      const isos = await tryFetchNode<Array<{ filename: string; displayName?: string; sizeBytes: number; createdAt?: string | null; storagePool?: string | null; type?: string }>>(node, "/api/internal/storage/isos", []);
      return isos
        .filter((iso) => LIBRARY_FILE_TYPES.has(iso.type ?? "iso"))
        .map((iso) => ({ ...iso, nodeName: node.name, nodeDisplayName: node.display_name ?? node.name }));
    } catch {
      return [];
    }
  }));
  return results.flat();
});

// Copy an ISO from one node to another (task-tracked, streamed node-to-node).
app.post("/api/vdm/isos/copy", async (req, reply) => {
  requireAdmin(req, reply);
  const { sourceNode: sourceNodeName, filename, targetNode: targetNodeName, targetStoragePool, sharedStorageName, type } = req.body as { sourceNode: string; filename: string; targetNode: string; targetStoragePool?: string; sharedStorageName?: string; type?: string };
  // ISO (default) or floppy image: the node resolves each in its own directory.
  const mediaTypeQuery = type === "floppy" ? "type=floppy" : "";
  if (!sourceNodeName || !filename || !targetNodeName) return reply.status(400).send({ error: "sourceNode, filename and targetNode are required" });
  if (sourceNodeName === targetNodeName) return reply.status(400).send({ error: "Source and target nodes must be different" });

  const sourceNode = getEnabledNode(sourceNodeName);
  const targetNode = getEnabledNode(targetNodeName);
  const task = createTask({ kind: "clone", label: `Copy ISO ${filename}: ${sourceNodeName} → ${targetNodeName}`, sourceNode: sourceNodeName, targetNode: targetNodeName, resourceType: "iso", resourceName: filename, createdBy: req.session.username });

  void (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("ISO copy timeout")), LONG_OPERATION_TIMEOUT_MS);
    try {
      // Resolve the target pool: either a shared storage (mounted on the target
      // node) or a local pool on the target node.
      let targetPool: string | undefined;
      if (sharedStorageName) {
        const storage = db.prepare("SELECT * FROM vdm_shared_storage WHERE name = ?").get(sharedStorageName) as VdmSharedStorageRow | undefined;
        if (!storage) throw new Error("Shared storage not found");
        updateTask(task.id, "running", 10, `Mounting shared storage ${sharedStorageName} on ${targetNodeName}...`);
        targetPool = await ensureStorageMountedOnNode(targetNode, storage);
      } else {
        targetPool = targetStoragePool ?? "local";
      }

      updateTask(task.id, "running", 30, "Downloading ISO from source node...");
      const res = await nodeHttp(sourceNode, `/api/internal/storage/isos/${encodeURIComponent(filename)}/download${mediaTypeQuery ? `?${mediaTypeQuery}` : ""}`, {
        signal: controller.signal,
      });
      if (!res.ok || !res.body) {
        const err = await res.json().catch(() => ({ error: res.statusText })) as { error?: string };
        throw new Error(`Download from ${sourceNodeName} failed: ${err.error ?? res.statusText}`);
      }
      const expectedSize = Number(res.headers.get("content-length") ?? 0);

      updateTask(task.id, "running", 60, `Uploading ISO to ${targetPool} on ${targetNodeName}...`);
      const uploadPath = `/api/internal/storage/isos/upload?filename=${encodeURIComponent(filename)}&storagePool=${encodeURIComponent(targetPool)}${mediaTypeQuery ? `&${mediaTypeQuery}` : ""}`;
      const uploadRes = await nodeHttp(targetNode, uploadPath, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: res.body,
        signal: controller.signal,
      });
      if (!uploadRes.ok) {
        const err = await uploadRes.json().catch(() => ({ error: uploadRes.statusText })) as { error?: string };
        throw new Error(`Upload to ${targetNodeName} failed: ${err.error ?? uploadRes.statusText}`);
      }
      const uploaded = await uploadRes.json() as { filename: string; sizeBytes: number };
      if (expectedSize > 0 && uploaded.sizeBytes !== expectedSize) {
        throw new Error(`Transfer size mismatch: expected ${expectedSize} bytes, received ${uploaded.sizeBytes}`);
      }
      updateTask(task.id, "completed", 100, `ISO ${filename} copied to ${targetNodeName} (${targetPool})`, undefined, { targetNode: targetNodeName, storagePool: targetPool });
    } catch (err) {
      updateTask(task.id, "failed", 0, undefined, err instanceof Error ? err.message : "ISO copy failed");
    } finally {
      clearTimeout(timer);
    }
  })();

  return reply.status(202).send(mapTaskRow(task));
});
// Delete a managed ISO/template file on a node (VDM proxy).
app.delete("/api/vdm/nodes/:name/storage/isos/:filename", async (req, reply) => {
  requireAdmin(req, reply);
  const { name, filename } = req.params as { name: string; filename: string };
  const { type } = req.query as { type?: string };
  const node = getEnabledNode(name);
  const res = await nodeHttp(node, `/api/internal/storage/isos/${encodeURIComponent(filename)}${type ? `?type=${encodeURIComponent(type)}` : ""}`, { method: "DELETE" });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText })) as { error?: string };
    return reply.status(res.status).send({ error: err.error ?? res.statusText });
  }
  return res.json();
});

// Proxy-download an ISO from a node (browser has no node token).
app.get("/api/vdm/nodes/:name/isos/:filename/download", async (req, reply) => {
  requireAuth(req, reply);
  const { name, filename } = req.params as { name: string; filename: string };
  const { type } = req.query as { type?: string };
  const node = getEnabledNode(name);
  const res = await nodeHttp(node, `/api/internal/storage/isos/${encodeURIComponent(filename)}/download${type === "floppy" ? "?type=floppy" : ""}`);
  if (!res.ok || !res.body) {
    const err = await res.json().catch(() => ({ error: res.statusText })) as { error?: string };
    return reply.status(res.status).send({ error: err.error ?? res.statusText });
  }
  reply.header("Content-Type", res.headers.get("content-type") ?? "application/octet-stream");
  reply.header("Content-Length", res.headers.get("content-length") ?? undefined);
  reply.header("Content-Disposition", `attachment; filename="${encodeURIComponent(filename)}"`);
  return reply.send(res.body as unknown as NodeJS.ReadableStream);
});

// ── Managed-file helpers (mirror of the node's api helpers) ────────────────
type VdmManagedFileType = "iso" | "floppy" | "lxc_template" | "docker_image" | "vm_disk";
function vdmSanitizeManagedFilename(input: string) {
  return path.basename(input).replace(/[^\w.+-]/g, "_");
}
function vdmResolveManagedFileType(raw?: string): VdmManagedFileType {
  if (raw === "lxc_template" || raw === "docker_image" || raw === "iso" || raw === "vm_disk" || raw === "floppy") return raw;
  return "iso";
}
function vdmIsAllowedManagedFile(filename: string, type: VdmManagedFileType) {
  const lower = filename.toLowerCase();
  if (type === "iso") return lower.endsWith(".iso") || lower.endsWith(".img");
  if (type === "floppy") return isFloppyFilename(lower);
  if (type === "lxc_template") return lower.endsWith(".tar.gz") || lower.endsWith(".tar.xz") || lower.endsWith(".tar.zst") || lower.endsWith(".tar");
  if (type === "vm_disk") return lower.endsWith(".qcow2") || lower.endsWith(".img") || lower.endsWith(".raw") || lower.endsWith(".vmdk") || lower.endsWith(".vhd") || lower.endsWith(".vhdx");
  return lower.endsWith(".tar");
}

// Upload a managed file (ISO/template) to a node's pool (multipart proxy).
app.post("/api/vdm/nodes/:name/storage/isos/upload", async (req, reply) => {
  requireAdmin(req, reply);
  const { name } = req.params as { name: string };
  const node = getEnabledNode(name);
  const data = await req.file();
  if (!data) return reply.status(400).send({ error: "No file" });
  const fileType = vdmResolveManagedFileType((data.fields.type as { value?: string } | undefined)?.value);
  const storagePool = (data.fields.storagePool as { value?: string } | undefined)?.value?.trim() || undefined;
  const filename = vdmSanitizeManagedFilename(data.filename);
  if (!vdmIsAllowedManagedFile(filename, fileType)) {
    await data.file.resume();
    return reply.status(400).send({ error: `Unsupported file type for ${fileType}` });
  }
  const task = createTask({ kind: "upload", label: `Upload ${filename} to ${name}`, targetNode: name, resourceType: fileType, resourceName: filename, createdBy: req.session.username });
  void (async () => {
    try {
      updateTask(task.id, "running", 20, "Uploading file to node...");
      // The node enforces the floppy size limit (2.88 MB) while streaming.
      const uploadPath = `/api/internal/storage/isos/upload?filename=${encodeURIComponent(filename)}${storagePool ? `&storagePool=${encodeURIComponent(storagePool)}` : ""}${fileType === "floppy" ? "&type=floppy" : ""}`;
      const uploadRes = await nodeHttp(node, uploadPath, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: data.file,
      });
      if (!uploadRes.ok) {
        const err = await uploadRes.json().catch(() => ({ error: uploadRes.statusText })) as { error?: string };
        throw new Error(`Upload to ${name} failed: ${err.error ?? uploadRes.statusText}`);
      }
      const uploaded = await uploadRes.json() as { filename: string; sizeBytes: number };
      updateTask(task.id, "completed", 100, `Upload complete: ${uploaded.filename}`, undefined, uploaded);
    } catch (err) {
      updateTask(task.id, "failed", 0, undefined, err instanceof Error ? err.message : "Upload failed");
    }
  })();
  return reply.status(202).send(mapTaskRow(task));
});

// Download a managed file from a URL into a node's pool (VDM proxy).
app.post("/api/vdm/nodes/:name/storage/isos/from-url", async (req, reply) => {
  requireAdmin(req, reply);
  const { name } = req.params as { name: string };
  const node = getEnabledNode(name);
  const body = req.body as { url?: string; displayName?: string; type?: string; storagePool?: string };
  if (!body.url) return reply.status(400).send({ error: "url is required" });
  const task = createTask({ kind: "url-download", label: `Download ${body.displayName || body.url} to ${name}`, targetNode: name, resourceType: vdmResolveManagedFileType(body.type), resourceName: body.displayName || body.url, createdBy: req.session.username });
  void (async () => {
    try {
      updateTask(task.id, "running", 20, "Downloading from URL on node...");
      const res = await nodeHttp(node, "/api/internal/storage/isos/from-url", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: res.statusText })) as { error?: string };
        throw new Error(`Download on ${name} failed: ${err.error ?? res.statusText}`);
      }
      const nodeTask = await res.json() as { id: string };
      updateTask(task.id, "running", 50, "Downloading file on node...");
      // Poll the node task until it completes.
      const deadline = Date.now() + LONG_OPERATION_TIMEOUT_MS;
      while (Date.now() < deadline) {
        const status = await tryFetchNode<{ status: string; error?: string; result?: unknown }>(node, `/api/internal/tasks/${nodeTask.id}`, { status: "running" });
        if (status?.status === "completed") { updateTask(task.id, "completed", 100, "Download complete", undefined, status.result); return; }
        if (status?.status === "failed") throw new Error(status.error || "Download failed on node");
        await new Promise((r) => setTimeout(r, 2000));
      }
      throw new Error("Download timed out on node");
    } catch (err) {
      updateTask(task.id, "failed", 0, undefined, err instanceof Error ? err.message : "Download failed");
    }
  })();
  return reply.status(202).send(mapTaskRow(task));
});

// Remote depot catalog (aggregated via first online node).
app.get("/api/vdm/templates/depot", async (req, reply) => {
  requireAuth(req, reply);
  const nodes = db.prepare("SELECT * FROM vdm_nodes WHERE enabled = 1 AND status = 'online' ORDER BY name ASC LIMIT 1").all() as VdmNodeRow[];
  if (nodes.length === 0) return { base: "", items: [] };
  return tryFetchNode(nodes[0], "/api/internal/templates/depot", { base: "", items: [] });
});

// Import a depot item into a node's pool (VDM proxy).
app.post("/api/vdm/templates/depot/import", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, id, storagePool, visibility } = req.body as { node: string; id: string; storagePool?: string; visibility?: string };
  if (!nodeName || !id) return reply.status(400).send({ error: "node and id are required" });
  const node = getEnabledNode(nodeName);
  const task = createTask({ kind: "url-download", label: `Import ${id} from depot to ${nodeName}`, targetNode: nodeName, resourceType: "template", resourceName: id, createdBy: req.session.username });
  void (async () => {
    try {
      updateTask(task.id, "running", 20, "Importing from depot on node...");
      const res = await nodeHttp(node, "/api/internal/templates/depot/import", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id, storagePool, visibility }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: res.statusText })) as { error?: string };
        throw new Error(`Import on ${nodeName} failed: ${err.error ?? res.statusText}`);
      }
      const nodeTask = await res.json() as { id: string };
      updateTask(task.id, "running", 50, "Importing file on node...");
      const deadline = Date.now() + LONG_OPERATION_TIMEOUT_MS;
      while (Date.now() < deadline) {
        const status = await tryFetchNode<{ status: string; error?: string; result?: unknown }>(node, `/api/internal/tasks/${nodeTask.id}`, { status: "running" });
        if (status?.status === "completed") { updateTask(task.id, "completed", 100, "Import complete", undefined, status.result); return; }
        if (status?.status === "failed") throw new Error(status.error || "Import failed on node");
        await new Promise((r) => setTimeout(r, 2000));
      }
      throw new Error("Import timed out on node");
    } catch (err) {
      updateTask(task.id, "failed", 0, undefined, err instanceof Error ? err.message : "Import failed");
    }
  })();
  return reply.status(202).send(mapTaskRow(task));
});

app.get("/api/vdm/nodes/:name/lxc-templates", async (req, reply) => {
  requireAuth(req, reply);
  const node = getEnabledNode((req.params as { name: string }).name);
  return tryFetchNode(node, "/api/internal/lxc/templates", []);
});
app.get("/api/vdm/nodes/:name/docker-images", async (req, reply) => {
  requireAuth(req, reply);
  const node = getEnabledNode((req.params as { name: string }).name);
  return tryFetchNode(node, "/api/internal/docker/images", []);
});
app.get("/api/vdm/nodes/:name/bridges", async (req, reply) => {
  requireAuth(req, reply);
  const node = getEnabledNode((req.params as { name: string }).name);
  return tryFetchNode(node, "/api/internal/network/bridges", []);
});
app.get("/api/vdm/nodes/:name/docker-networks", async (req, reply) => {
  requireAuth(req, reply);
  const node = getEnabledNode((req.params as { name: string }).name);
  return tryFetchNode(node, "/api/internal/docker/networks", []);
});

// ═══════════════════════════════════════════════════════════════════════════
// TEMPLATES (Cloud) — the node is the source of truth. VDM only lists & uses
// them; it NEVER uploads, edits or deletes templates (admin does that per-node).
// ═══════════════════════════════════════════════════════════════════════════

function templateQueryString(req: FastifyRequest): string {
  const { type, arch } = req.query as { type?: string; arch?: string };
  const params = new URLSearchParams();
  if (type === "iso" || type === "vm") params.set("type", type);
  if (arch === "amd64" || arch === "arm64") params.set("arch", arch);
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

/** Restricted templates are admin-only in Cloud mode; public ones list for all. */
function filterTemplatesForRole(list: Array<Record<string, unknown>>, role: string | undefined) {
  if (role === "admin") return list;
  return list.filter((t) => t.visibility === "public");
}

// Aggregate templates across all enabled nodes (tagged with nodeName).
app.get("/api/vdm/templates", async (req, reply) => {
  requireAuth(req, reply);
  const qs = templateQueryString(req);
  const nodes = db.prepare("SELECT * FROM vdm_nodes WHERE enabled = 1 ORDER BY name ASC").all() as VdmNodeRow[];
  const results = await Promise.allSettled(
    nodes.map(async (node) => {
      const templates = await fetchNode<Array<Record<string, unknown>>>(node, `/api/internal/templates${qs}`);
      return templates.map((t) => ({ ...t, nodeName: node.name, nodeDisplayName: node.display_name ?? node.name }));
    }),
  );
  const flat = results.flatMap((r) => (r.status === "fulfilled" ? r.value : []));
  return filterTemplatesForRole(flat, req.session.role);
});

app.get("/api/vdm/nodes/:name/templates", async (req, reply) => {
  requireAuth(req, reply);
  const node = getEnabledNode((req.params as { name: string }).name);
  const list = await tryFetchNode<Array<Record<string, unknown>>>(node, `/api/internal/templates${templateQueryString(req)}`, []);
  return filterTemplatesForRole(list, req.session.role);
});

// Create a VM from a template/ISO on a specific node (task-tracked on the node).
app.post("/api/vdm/resources/:node", async (req, reply) => {
  requireAdmin(req, reply);
  const node = getEnabledNode((req.params as { node: string }).node);
  return fetchNode(node, "/api/internal/resources", {
    method: "POST",
    headers: { "x-auxinux-actor": req.session.username ?? "vdm" },
    body: JSON.stringify(req.body ?? {}),
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// VMs — list all nodes + per-node detail
// ═══════════════════════════════════════════════════════════════════════════

app.get("/api/vdm/vms", async (req, reply) => {
  requireAuth(req, reply);
  const { node: nodeFilter } = req.query as { node?: string };
  const nodes = db.prepare(`SELECT * FROM vdm_nodes WHERE enabled = 1 ${nodeFilter ? "AND name = ?" : ""} ORDER BY name ASC`).all(...(nodeFilter ? [nodeFilter] : [])) as VdmNodeRow[];
  const results = await Promise.allSettled(
    nodes.map(async (node) => {
      const vms = await fetchNode<unknown[]>(node, "/api/internal/vms");
      return (vms as Record<string, unknown>[]).map((vm) => ({ ...vm, nodeName: node.name, nodeDisplayName: node.display_name ?? node.name }));
    }),
  );
  return results.flatMap((r) => r.status === "fulfilled" ? r.value : []);
});

app.get("/api/vdm/vms/:node/:name", async (req, reply) => {
  requireAuth(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/vms/${encodeURIComponent(name)}`);
});

app.get("/api/vdm/vms/:node/:name/stats", async (req, reply) => {
  requireAuth(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  const node = getEnabledNode(nodeName);
  const raw = await fetchNode<Record<string, unknown>>(node, `/api/internal/vms/${encodeURIComponent(name)}/stats`);
  return {
    ...raw,
    cpuUsagePercent: Number(raw.cpuPercent ?? 0),
    memoryUsedMb: Number(raw.memoryUsedKiB ?? 0) / 1024,
    memoryTotalMb: Number(raw.balloonCurrentKiB ?? raw.balloonMaxKiB ?? 0) / 1024,
    diskReadBytes: Number(raw.blockRdBytes ?? 0),
    diskWriteBytes: Number(raw.blockWrBytes ?? 0),
    netRxBytes: Number(raw.netRxBytes ?? 0),
    netTxBytes: Number(raw.netTxBytes ?? 0),
  };
});

app.get("/api/vdm/vms/:node/:name/snapshots", async (req, reply) => {
  requireAuth(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/vms/${encodeURIComponent(name)}/snapshots`);
});

const VM_ALLOWED_ACTIONS = new Set(["start", "stop", "reboot", "pause", "resume", "shutdown", "reset", "suspend", "forceStop"]);

app.post("/api/vdm/vms/:node/:name/action", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  const { action } = req.body as { action: string };
  if (!action) return reply.status(400).send({ error: "action required" });
  if (!VM_ALLOWED_ACTIONS.has(action)) return reply.status(400).send({ error: `Invalid action. Allowed: ${[...VM_ALLOWED_ACTIONS].join(", ")}` });
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/vms/${encodeURIComponent(name)}/${encodeURIComponent(action)}`, { method: "POST" });
});

app.post("/api/vdm/vms/:node/:name/snapshot", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/vms/${encodeURIComponent(name)}/snapshot/create`, {
    method: "POST",
    body: JSON.stringify(req.body),
  });
});

app.post("/api/vdm/vms/:node/:name/snapshot/:snap/rollback", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, name, snap } = req.params as { node: string; name: string; snap: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/vms/${encodeURIComponent(name)}/snapshot/${encodeURIComponent(snap)}/rollback`, { method: "POST" });
});

app.delete("/api/vdm/vms/:node/:name/snapshot/:snap", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, name, snap } = req.params as { node: string; name: string; snap: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/vms/${encodeURIComponent(name)}/snapshot/${encodeURIComponent(snap)}`, { method: "DELETE" });
});

// Backup to shared storage
app.post("/api/vdm/vms/:node/:name/backup", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  const { sharedStorageName, format = "tar.gz", compress = true } = req.body as { sharedStorageName: string; format?: string; compress?: boolean };
  if (!sharedStorageName) return reply.status(400).send({ error: "sharedStorageName required" });

  const storage = db.prepare("SELECT * FROM vdm_shared_storage WHERE name = ?").get(sharedStorageName) as VdmSharedStorageRow | undefined;
  if (!storage) return reply.status(404).send({ error: "Shared storage not found" });

  const node = getEnabledNode(nodeName);
  const task = createTask({ kind: "backup", label: `Backup VM ${name} → ${sharedStorageName}`, sourceNode: nodeName, resourceType: "vm", resourceName: name, createdBy: req.session.username });

  // Run async
  void (async () => {
    try {
      updateTask(task.id, "running", 10, "Mounting shared storage on source node...");
      const poolName = await ensureStorageMountedOnNode(node, storage);
      updateTask(task.id, "running", 30, "Backing up VM disk...");
      const result = await fetchNode<{ filename: string; sizeBytes: number }>(node, `/api/internal/vms/${encodeURIComponent(name)}/backup`, {
        method: "POST",
        timeoutMs: LONG_OPERATION_TIMEOUT_MS,
        body: JSON.stringify({ storagePool: poolName, format, compress }),
      });
      const repository = getOrCreateBackupRepository(sharedStorageName);
      const item = await recordBackupItem({ repository, taskId: task.id, resourceType: "vm", resourceName: name, sourceNode: node, filename: result.filename, sizeBytes: result.sizeBytes, format, compression: compress ? "automatic" : "none" });
      updateTask(task.id, "completed", 100, "Backup complete and catalogued", undefined, { backup: result, item: mapBackupItem(item) });
    } catch (err) {
      updateTask(task.id, "failed", 0, undefined, err instanceof Error ? err.message : "Backup failed");
    }
  })();

  return reply.status(202).send(mapTaskRow(task));
});

// Clone VM (same or different node)
app.post("/api/vdm/vms/:node/:name/clone", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  const { newName, targetNode: targetNodeName, targetStoragePool, sharedStorageName } = req.body as { newName: string; targetNode?: string; targetStoragePool?: string; sharedStorageName?: string };
  if (!newName) return reply.status(400).send({ error: "newName required" });

  const sourceNode = getEnabledNode(nodeName);
  const targetName = targetNodeName && targetNodeName !== nodeName ? targetNodeName : nodeName;
  const isCrossNode = targetName !== nodeName;
  const task = createTask({ kind: "clone", label: `Clone VM ${name} → ${newName}${isCrossNode ? ` on ${targetName}` : ""}`, sourceNode: nodeName, targetNode: targetName, resourceType: "vm", resourceName: name, createdBy: req.session.username });

  void (async () => {
    try {
      if (!isCrossNode) {
        // Same-node clone (targetNode omitted or equal to source).
        updateTask(task.id, "running", 20, "Cloning VM on same node...");
        const result = await fetchNode(sourceNode, `/api/internal/vms/${encodeURIComponent(name)}/clone`, {
          method: "POST",
          timeoutMs: LONG_OPERATION_TIMEOUT_MS,
          body: JSON.stringify({ newName, ...(targetStoragePool && targetStoragePool !== "local" ? { storagePool: targetStoragePool } : {}) }),
        });
        updateTask(task.id, "completed", 100, "Clone complete", undefined, result);
        return;
      }

      // Cross-node clone. Same mechanics as migrate, but the source is kept and
      // the copy is restored under a NEW name.
      const targetNode = getEnabledNode(targetName);
      const useLocalCopy = !sharedStorageName;
      if (!useLocalCopy) {
        const storage = db.prepare("SELECT * FROM vdm_shared_storage WHERE name = ?").get(sharedStorageName) as VdmSharedStorageRow | undefined;
        if (!storage) throw new Error("Shared storage not found");
        updateTask(task.id, "running", 5, "Mounting shared storage on source node...");
        const sourcePoolName = await ensureStorageMountedOnNode(sourceNode, storage);
        updateTask(task.id, "running", 15, "Mounting shared storage on target node...");
        const targetPoolName = await ensureStorageMountedOnNode(targetNode, storage);
        updateTask(task.id, "running", 20, "Creating backup on source node...");
        const backupResult = await fetchNode<{ filename: string; sizeBytes: number }>(sourceNode, `/api/internal/vms/${encodeURIComponent(name)}/backup`, {
          method: "POST", timeoutMs: LONG_OPERATION_TIMEOUT_MS,
          body: JSON.stringify({ storagePool: sourcePoolName, format: "tar.gz", compress: false }),
        });
        updateTask(task.id, "running", 55, "Restoring clone on target node...");
        await fetchNode(targetNode, `/api/internal/vms/${encodeURIComponent(newName)}/restore-backup`, {
          method: "POST", timeoutMs: LONG_OPERATION_TIMEOUT_MS,
          body: JSON.stringify({ sourcePath: `${storage.local_mount_path}/backups/${backupResult.filename}`, storagePool: targetPoolName, name: newName }),
        });
        updateTask(task.id, "running", 85, "Validating clone on target node...");
        await validateRestoredResource(targetNode, "vm", newName);
        updateTask(task.id, "completed", 100, `Clone complete. VM ${newName} created on ${targetName}`, undefined, { targetNode: targetName });
        return;
      }

      // Local-copy cross-node clone: backup on source's local pool, stream to
      // target's local pool, restore under the new name.
      updateTask(task.id, "running", 10, "Backing up VM on source node (local pool)...");
      const sourcePoolPath = await getNodePoolPath(sourceNode, "local");
      const targetPoolPath = await getNodePoolPath(targetNode, targetStoragePool ?? "local");
      const backupResult = await fetchNode<{ filename: string; sizeBytes: number }>(sourceNode, `/api/internal/vms/${encodeURIComponent(name)}/backup`, {
        method: "POST", timeoutMs: LONG_OPERATION_TIMEOUT_MS,
        body: JSON.stringify({ storagePool: "local", format: "tar.gz", compress: false }),
      });
      updateTask(task.id, "running", 40, "Transferring backup to target node...");
      const transferred = await transferFileBetweenNodes(
        sourceNode, "local", `${sourcePoolPath}/backups/${backupResult.filename}`,
        targetNode, targetStoragePool ?? "local", backupResult.filename,
      );
      updateTask(task.id, "running", 70, "Restoring clone on target node...");
      await fetchNode(targetNode, `/api/internal/vms/${encodeURIComponent(newName)}/restore-backup`, {
        method: "POST", timeoutMs: LONG_OPERATION_TIMEOUT_MS,
        body: JSON.stringify({ sourcePath: `${targetPoolPath}/backups/${transferred.filename}`, storagePool: targetStoragePool ?? "local", name: newName }),
      });
      updateTask(task.id, "running", 85, "Validating clone on target node...");
      await validateRestoredResource(targetNode, "vm", newName);
      updateTask(task.id, "completed", 100, `Clone complete. VM ${newName} created on ${targetName} (local copy)`, undefined, { targetNode: targetName });
    } catch (err) {
      updateTask(task.id, "failed", 0, undefined, err instanceof Error ? err.message : "Clone failed");
    }
  })();

  return reply.status(202).send(mapTaskRow(task));
});

// Migrate VM (offline, via shared storage OR direct copy to target's local storage)
app.post("/api/vdm/vms/:node/:name/migrate", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: sourceNodeName, name } = req.params as { node: string; name: string };
  const { targetNode: targetNodeName, sharedStorageName, targetStoragePool, deleteSource = true } = req.body as { targetNode: string; sharedStorageName?: string; targetStoragePool?: string; deleteSource?: boolean };
  if (!targetNodeName) return reply.status(400).send({ error: "targetNode required" });
  if (!sharedStorageName && !targetStoragePool) return reply.status(400).send({ error: "sharedStorageName or targetStoragePool required" });
  if (sourceNodeName === targetNodeName) return reply.status(400).send({ error: "Source and target nodes must be different" });

  const sourceNode = getEnabledNode(sourceNodeName);
  const targetNode = getEnabledNode(targetNodeName);
  const useLocalCopy = !!targetStoragePool;
  const task = createTask({ kind: "migrate", label: `Migrate VM ${name}: ${sourceNodeName} → ${targetNodeName}${useLocalCopy ? " (local copy)" : ""}`, sourceNode: sourceNodeName, targetNode: targetNodeName, resourceType: "vm", resourceName: name, createdBy: req.session.username });

  void (async () => {
    try {
      if (useLocalCopy) {
        // Direct copy: backup on source's local pool, stream to target's local pool, restore.
        updateTask(task.id, "running", 10, "Backing up VM on source node (local pool)...");
        const sourcePoolPath = await getNodePoolPath(sourceNode, "local");
        const targetPoolPath = await getNodePoolPath(targetNode, targetStoragePool);
        const backupResult = await fetchNode<{ filename: string; sizeBytes: number }>(sourceNode, `/api/internal/vms/${encodeURIComponent(name)}/backup`, {
          method: "POST",
          timeoutMs: LONG_OPERATION_TIMEOUT_MS,
          body: JSON.stringify({ storagePool: "local", format: "tar.gz", compress: false }),
        });

        updateTask(task.id, "running", 40, "Transferring backup to target node...");
        const transferred = await transferFileBetweenNodes(
          sourceNode, "local", `${sourcePoolPath}/backups/${backupResult.filename}`,
          targetNode, targetStoragePool, backupResult.filename,
        );

        updateTask(task.id, "running", 70, "Restoring VM on target node...");
        await fetchNode(targetNode, `/api/internal/vms/${encodeURIComponent(name)}/restore-backup`, {
          method: "POST",
          timeoutMs: LONG_OPERATION_TIMEOUT_MS,
          body: JSON.stringify({
            sourcePath: `${targetPoolPath}/backups/${transferred.filename}`,
            storagePool: targetStoragePool,
            name,
          }),
        });

        updateTask(task.id, "running", 85, "Validating restored VM on target node...");
        await validateRestoredResource(targetNode, "vm", name);

        if (deleteSource) {
          updateTask(task.id, "running", 95, "Removing VM from source node...");
          try {
            await fetchNode(sourceNode, `/api/internal/vms/${encodeURIComponent(name)}?deleteDisks=true`, { method: "DELETE" });
          } catch (error) {
            updateTask(task.id, "completed-with-warning", 100, `VM restored on ${targetNodeName}, but source cleanup failed`, error instanceof Error ? error.message : "Source cleanup failed", { targetNode: targetNodeName, sourceRetained: true });
            return;
          }
        }

        updateTask(task.id, "completed", 100, `Migration complete. VM ${name} is now on ${targetNodeName} (local copy)`);
        return;
      }

      // Shared-storage migration (existing path)
      const storage = db.prepare("SELECT * FROM vdm_shared_storage WHERE name = ?").get(sharedStorageName) as VdmSharedStorageRow | undefined;
      if (!storage) throw new Error("Shared storage not found");

      updateTask(task.id, "running", 5, "Mounting shared storage on source node...");
      const sourcePoolName = await ensureStorageMountedOnNode(sourceNode, storage);

      updateTask(task.id, "running", 15, "Mounting shared storage on target node...");
      const targetPoolName = await ensureStorageMountedOnNode(targetNode, storage);

      updateTask(task.id, "running", 20, "Creating backup on source node...");
      const backupResult = await fetchNode<{ filename: string; sizeBytes: number }>(sourceNode, `/api/internal/vms/${encodeURIComponent(name)}/backup`, {
        method: "POST",
        timeoutMs: LONG_OPERATION_TIMEOUT_MS,
        body: JSON.stringify({ storagePool: sourcePoolName, format: "tar.gz", compress: false }),
      });
      const repository = getOrCreateBackupRepository(sharedStorageName!);
      await recordBackupItem({ repository, taskId: task.id, resourceType: "vm", resourceName: name, sourceNode, filename: backupResult.filename, sizeBytes: backupResult.sizeBytes, format: "tar.gz", compression: "none" });

      updateTask(task.id, "running", 55, "Restoring VM on target node...");
      await fetchNode(targetNode, `/api/internal/vms/${encodeURIComponent(name)}/restore-backup`, {
        method: "POST",
        timeoutMs: LONG_OPERATION_TIMEOUT_MS,
        body: JSON.stringify({
          sourcePath: `${storage.local_mount_path}/backups/${backupResult.filename}`,
          storagePool: targetPoolName,
          name,
        }),
      });

      updateTask(task.id, "running", 80, "Validating restored VM on target node...");
      await validateRestoredResource(targetNode, "vm", name);

      if (deleteSource) {
        updateTask(task.id, "running", 90, "Removing VM from source node...");
        try {
          await fetchNode(sourceNode, `/api/internal/vms/${encodeURIComponent(name)}?deleteDisks=true`, { method: "DELETE" });
        } catch (error) {
          updateTask(task.id, "completed-with-warning", 100, `VM restored on ${targetNodeName}, but source cleanup failed`, error instanceof Error ? error.message : "Source cleanup failed", { targetNode: targetNodeName, sourceRetained: true });
          return;
        }
      }

      updateTask(task.id, "completed", 100, `Migration complete. VM ${name} is now on ${targetNodeName}`);
    } catch (err) {
      updateTask(task.id, "failed", 0, undefined, err instanceof Error ? err.message : "Migration failed");
    }
  })();

  return reply.status(202).send(mapTaskRow(task));
});

// Delete VM
app.delete("/api/vdm/vms/:node/:name", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  // The query string carries text: "false" must mean false (it used to be truthy).
  const rawDeleteDisks = (req.query as { deleteDisks?: unknown }).deleteDisks;
  // Absent: historical default (delete). Unrecognised value: keep the disks.
  const deleteDisks = rawDeleteDisks === undefined ? true : parseBooleanQuery(rawDeleteDisks, false);
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/vms/${encodeURIComponent(name)}?deleteDisks=${deleteDisks}`, { method: "DELETE" });
});

// Create a VM on a node (task-tracked — template/disk provisioning is slow).
app.post("/api/vdm/vms/:node", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName } = req.params as { node: string };
  const node = getEnabledNode(nodeName);
  const body = req.body as { name?: string; storagePool?: string; sharedStorageName?: string };
  const task = createTask({ kind: "create", label: `Create VM ${body?.name ?? ""} on ${nodeName}`, targetNode: nodeName, resourceType: "vm", resourceName: body?.name, createdBy: req.session.username });
  void (async () => {
    try {
      updateTask(task.id, "running", 20, "Creating virtual machine...");
      const storagePool = await resolveCreateStoragePool(node, body.storagePool, body.sharedStorageName);
      const payload: Record<string, unknown> = { ...(req.body as Record<string, unknown>), storagePool };
      delete payload.sharedStorageName;
      const result = await fetchNode(node, "/api/internal/vms", { method: "POST", timeoutMs: LONG_OPERATION_TIMEOUT_MS, body: JSON.stringify(payload) });
      updateTask(task.id, "completed", 100, "VM created", undefined, result);
    } catch (err) {
      updateTask(task.id, "failed", 0, undefined, err instanceof Error ? err.message : "Create failed");
    }
  })();
  return reply.status(202).send(mapTaskRow(task));
});

app.get("/api/vdm/vms/:node/:name/logs", async (req, reply) => {
  requireAuth(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  const { tail: rawTail = 200 } = req.query as { tail?: number | string };
  const tail = parseBoundedInt(rawTail, 200, 1, 5000);
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/vms/${encodeURIComponent(name)}/logs?tail=${encodeURIComponent(String(tail))}`);
});

app.put("/api/vdm/vms/:node/:name/config", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/vms/${encodeURIComponent(name)}/config`, { method: "PUT", body: JSON.stringify(req.body) });
});

app.post("/api/vdm/vms/:node/:name/iso/:op", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, name, op } = req.params as { node: string; name: string; op: string };
  if (op !== "attach" && op !== "eject") return reply.status(400).send({ error: "op must be attach or eject" });
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/vms/${encodeURIComponent(name)}/iso/${op}`, { method: "POST", body: JSON.stringify(req.body ?? {}) });
});

// Floppy drive A: (insert/eject/remove), relayed like the CD-ROM. The node
// validates the image (library, ≤ 2.88 MB) and refuses non-x86 VMs.
app.post("/api/vdm/vms/:node/:name/floppy/:op", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, name, op } = req.params as { node: string; name: string; op: string };
  if (op !== "attach" && op !== "eject") return reply.status(400).send({ error: "op must be attach or eject" });
  if (op === "attach") {
    const parsed = AttachFloppySchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.status(400).send({ error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") });
  }
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/vms/${encodeURIComponent(name)}/floppy/${op}`, { method: "POST", body: JSON.stringify(req.body ?? {}) });
});

// ── VM hardware: disks, NICs, USB — relayed to the owning node ─────────────
// Mirrors the single-node panel: without these, a VM's hardware could only be
// edited by connecting to its node directly, never from VDM.

app.post("/api/vdm/vms/:node/:name/disk/:op", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, name, op } = req.params as { node: string; name: string; op: string };
  if (!["attach", "detach", "resize"].includes(op)) return reply.status(400).send({ error: "op must be attach, detach or resize" });
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/vms/${encodeURIComponent(name)}/disk/${op}`, {
    method: "POST", timeoutMs: LONG_OPERATION_TIMEOUT_MS, body: JSON.stringify(req.body ?? {}),
  });
});

app.post("/api/vdm/vms/:node/:name/network/attach", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/vms/${encodeURIComponent(name)}/network/attach`, { method: "POST", body: JSON.stringify(req.body ?? {}) });
});

app.put("/api/vdm/vms/:node/:name/network/:mac", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, name, mac } = req.params as { node: string; name: string; mac: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/vms/${encodeURIComponent(name)}/network/${encodeURIComponent(mac)}`, { method: "PUT", body: JSON.stringify(req.body ?? {}) });
});

app.delete("/api/vdm/vms/:node/:name/network/:mac", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, name, mac } = req.params as { node: string; name: string; mac: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/vms/${encodeURIComponent(name)}/network/${encodeURIComponent(mac)}`, { method: "DELETE" });
});

app.post("/api/vdm/vms/:node/:name/usb/:op", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, name, op } = req.params as { node: string; name: string; op: string };
  if (op !== "attach" && op !== "detach") return reply.status(400).send({ error: "op must be attach or detach" });
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/vms/${encodeURIComponent(name)}/usb/${op}`, { method: "POST", body: JSON.stringify(req.body ?? {}) });
});

app.post("/api/vdm/vms/:node/:name/repair-disk", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/vms/${encodeURIComponent(name)}/repair-disk`, { method: "POST" });
});

// Console relay tickets (text serial + graphical VNC for VMs)
app.post("/api/vdm/vms/:node/:name/console-ticket", async (req, reply) => {
  requireConsoleAccess(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  const node = getEnabledNode(nodeName);
  return relayConsoleTicket(node, `/api/internal/vms/${encodeURIComponent(name)}/console-ticket`, "term");
});
app.post("/api/vdm/vms/:node/:name/vnc-ticket", async (req, reply) => {
  requireConsoleAccess(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  const node = getEnabledNode(nodeName);
  return relayConsoleTicket(node, `/api/internal/vms/${encodeURIComponent(name)}/vnc-ticket`, "vnc");
});
app.post("/api/vdm/vms/:node/:name/spice-ticket", async (req, reply) => {
  requireConsoleAccess(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  const node = getEnabledNode(nodeName);
  return relayConsoleTicket(node, `/api/internal/vms/${encodeURIComponent(name)}/spice-ticket`, "spice");
});

app.get("/api/vdm/vms/:node/:name/rdp-info", async (req, reply) => {
  requireConsoleAccess(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  return fetchNode(getEnabledNode(nodeName), `/api/internal/vms/${encodeURIComponent(name)}/rdp-info`);
});
app.post("/api/vdm/vms/:node/:name/rdp-prepare", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  return fetchNode(getEnabledNode(nodeName), `/api/internal/vms/${encodeURIComponent(name)}/rdp-prepare`, { method: "POST", body: JSON.stringify({}) });
});
app.get("/api/vdm/vms/:node/:name/rdp-file", async (req, reply) => {
  requireConsoleAccess(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  const node = getEnabledNode(nodeName);
  const info = await fetchNode<{ ready?: boolean; xrdpPort?: number; consoleWidth?: number; consoleHeight?: number; warnings?: string[] }>(node, `/api/internal/vms/${encodeURIComponent(name)}/rdp-info`);
  if (!info.ready || !info.xrdpPort) return reply.status(409).send({ error: "RDP console is not ready", warnings: info.warnings ?? [] });
  const host = new URL(node.api_url).hostname;
  const address = `${host}:${info.xrdpPort}`;
  const body = [
    `full address:s:${address}`, "screen mode id:i:1", "use multimon:i:0",
    `desktopwidth:i:${info.consoleWidth ?? 1440}`, `desktopheight:i:${info.consoleHeight ?? 900}`,
    "dynamic resolution:i:0", "smart sizing:i:1", "session bpp:i:32", "compression:i:0",
    "keyboardhook:i:2", "audiomode:i:2", "redirectclipboard:i:1", "redirectprinters:i:0",
    "redirectsmartcards:i:0", "authentication level:i:2", "enablecredsspsupport:i:1",
    "prompt for credentials:i:1", "username:s:na", "",
  ].join("\r\n");
  return reply.header("Content-Type", "application/x-rdp")
    .header("Content-Disposition", `attachment; filename="virtua-${name.replace(/[^a-zA-Z0-9_.-]/g, "_")}.rdp"`)
    .send(body);
});

// ═══════════════════════════════════════════════════════════════════════════
// LXC — list all nodes + per-node detail
// ═══════════════════════════════════════════════════════════════════════════

app.get("/api/vdm/lxc", async (req, reply) => {
  requireAuth(req, reply);
  const { node: nodeFilter } = req.query as { node?: string };
  const nodes = db.prepare(`SELECT * FROM vdm_nodes WHERE enabled = 1 ${nodeFilter ? "AND name = ?" : ""} ORDER BY name ASC`).all(...(nodeFilter ? [nodeFilter] : [])) as VdmNodeRow[];
  const results = await Promise.allSettled(
    nodes.map(async (node) => {
      const containers = await fetchNode<unknown[]>(node, "/api/internal/lxc");
      return (containers as Record<string, unknown>[]).map((ct) => ({ ...ct, nodeName: node.name, nodeDisplayName: node.display_name ?? node.name }));
    }),
  );
  return results.flatMap((r) => r.status === "fulfilled" ? r.value : []);
});

app.get("/api/vdm/lxc/:node/:name", async (req, reply) => {
  requireAuth(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/lxc/${encodeURIComponent(name)}`);
});

app.get("/api/vdm/lxc/:node/:name/stats", async (req, reply) => {
  requireAuth(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/lxc/${encodeURIComponent(name)}/stats`);
});

app.get("/api/vdm/lxc/:node/:name/snapshots", async (req, reply) => {
  requireAuth(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/lxc/${encodeURIComponent(name)}/snapshots`);
});

const LXC_ALLOWED_ACTIONS = new Set(["start", "stop", "restart", "reboot", "pause", "resume", "freeze", "unfreeze"]);

app.post("/api/vdm/lxc/:node/:name/action", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  const { action } = req.body as { action: string };
  if (!action) return reply.status(400).send({ error: "action required" });
  if (!LXC_ALLOWED_ACTIONS.has(action)) return reply.status(400).send({ error: `Invalid action. Allowed: ${[...LXC_ALLOWED_ACTIONS].join(", ")}` });
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/lxc/${encodeURIComponent(name)}/${encodeURIComponent(action)}`, { method: "POST" });
});

app.post("/api/vdm/lxc/:node/:name/snapshot", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/lxc/${encodeURIComponent(name)}/snapshot/create`, {
    method: "POST",
    body: JSON.stringify(req.body),
  });
});

app.post("/api/vdm/lxc/:node/:name/snapshot/:snap/rollback", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, name, snap } = req.params as { node: string; name: string; snap: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/lxc/${encodeURIComponent(name)}/snapshot/${encodeURIComponent(snap)}/rollback`, { method: "POST" });
});

app.delete("/api/vdm/lxc/:node/:name/snapshot/:snap", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, name, snap } = req.params as { node: string; name: string; snap: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/lxc/${encodeURIComponent(name)}/snapshot/${encodeURIComponent(snap)}`, { method: "DELETE" });
});

app.post("/api/vdm/lxc/:node/:name/backup", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  const { sharedStorageName, compress = true } = req.body as { sharedStorageName: string; compress?: boolean };
  if (!sharedStorageName) return reply.status(400).send({ error: "sharedStorageName required" });

  const storage = db.prepare("SELECT * FROM vdm_shared_storage WHERE name = ?").get(sharedStorageName) as VdmSharedStorageRow | undefined;
  if (!storage) return reply.status(404).send({ error: "Shared storage not found" });

  const node = getEnabledNode(nodeName);
  const task = createTask({ kind: "backup", label: `Backup LXC ${name} → ${sharedStorageName}`, sourceNode: nodeName, resourceType: "lxc", resourceName: name, createdBy: req.session.username });

  void (async () => {
    try {
      updateTask(task.id, "running", 10, "Mounting shared storage...");
      const poolName = await ensureStorageMountedOnNode(node, storage);
      updateTask(task.id, "running", 30, "Backing up container rootfs...");
      const result = await fetchNode<{ filename: string; sizeBytes: number }>(node, `/api/internal/lxc/${encodeURIComponent(name)}/backup`, {
        method: "POST",
        timeoutMs: LONG_OPERATION_TIMEOUT_MS,
        body: JSON.stringify({ storagePool: poolName, compress }),
      });
      const repository = getOrCreateBackupRepository(sharedStorageName);
      const item = await recordBackupItem({ repository, taskId: task.id, resourceType: "lxc", resourceName: name, sourceNode: node, filename: result.filename, sizeBytes: result.sizeBytes, format: "tar.gz", compression: compress ? "automatic" : "none" });
      updateTask(task.id, "completed", 100, "Backup complete and catalogued", undefined, { backup: result, item: mapBackupItem(item) });
    } catch (err) {
      updateTask(task.id, "failed", 0, undefined, err instanceof Error ? err.message : "Backup failed");
    }
  })();

  return reply.status(202).send(mapTaskRow(task));
});

app.post("/api/vdm/lxc/:node/:name/migrate", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: sourceNodeName, name } = req.params as { node: string; name: string };
  const { targetNode: targetNodeName, sharedStorageName, targetStoragePool, deleteSource = true } = req.body as { targetNode: string; sharedStorageName?: string; targetStoragePool?: string; deleteSource?: boolean };
  if (!targetNodeName) return reply.status(400).send({ error: "targetNode required" });
  if (!sharedStorageName && !targetStoragePool) return reply.status(400).send({ error: "sharedStorageName or targetStoragePool required" });
  if (sourceNodeName === targetNodeName) return reply.status(400).send({ error: "Source and target nodes must be different" });

  const sourceNode = getEnabledNode(sourceNodeName);
  const targetNode = getEnabledNode(targetNodeName);
  const useLocalCopy = !!targetStoragePool;
  const task = createTask({ kind: "migrate", label: `Migrate LXC ${name}: ${sourceNodeName} → ${targetNodeName}${useLocalCopy ? " (local copy)" : ""}`, sourceNode: sourceNodeName, targetNode: targetNodeName, resourceType: "lxc", resourceName: name, createdBy: req.session.username });

  void (async () => {
    try {
      if (useLocalCopy) {
        updateTask(task.id, "running", 10, "Backing up LXC on source node (local pool)...");
        const sourcePoolPath = await getNodePoolPath(sourceNode, "local");
        const targetPoolPath = await getNodePoolPath(targetNode, targetStoragePool);
        const backupResult = await fetchNode<{ filename: string; sizeBytes: number }>(sourceNode, `/api/internal/lxc/${encodeURIComponent(name)}/backup`, {
          method: "POST",
          timeoutMs: LONG_OPERATION_TIMEOUT_MS,
          body: JSON.stringify({ storagePool: "local", compress: false }),
        });

        updateTask(task.id, "running", 40, "Transferring backup to target node...");
        const transferred = await transferFileBetweenNodes(
          sourceNode, "local", `${sourcePoolPath}/backups/${backupResult.filename}`,
          targetNode, targetStoragePool, backupResult.filename,
        );

        updateTask(task.id, "running", 70, "Restoring LXC on target node...");
        await fetchNode(targetNode, `/api/internal/lxc/${encodeURIComponent(name)}/restore-backup`, {
          method: "POST",
          timeoutMs: LONG_OPERATION_TIMEOUT_MS,
          body: JSON.stringify({
            sourcePath: `${targetPoolPath}/backups/${transferred.filename}`,
            storagePool: targetStoragePool,
            name,
          }),
        });

        updateTask(task.id, "running", 85, "Validating restored LXC on target node...");
        await validateRestoredResource(targetNode, "lxc", name);

        if (deleteSource) {
          updateTask(task.id, "running", 95, "Removing from source...");
          try {
            await fetchNode(sourceNode, `/api/internal/lxc/${encodeURIComponent(name)}`, { method: "DELETE" });
          } catch (error) {
            updateTask(task.id, "completed-with-warning", 100, `LXC restored on ${targetNodeName}, but source cleanup failed`, error instanceof Error ? error.message : "Source cleanup failed", { targetNode: targetNodeName, sourceRetained: true });
            return;
          }
        }

        updateTask(task.id, "completed", 100, `LXC ${name} migrated to ${targetNodeName} (local copy)`);
        return;
      }

      const storage = db.prepare("SELECT * FROM vdm_shared_storage WHERE name = ?").get(sharedStorageName) as VdmSharedStorageRow | undefined;
      if (!storage) throw new Error("Shared storage not found");

      updateTask(task.id, "running", 5, "Mounting shared storage on source...");
      const sourcePool = await ensureStorageMountedOnNode(sourceNode, storage);
      updateTask(task.id, "running", 15, "Mounting shared storage on target...");
      const targetPool = await ensureStorageMountedOnNode(targetNode, storage);

      updateTask(task.id, "running", 20, "Creating backup on source...");
      const backupResult = await fetchNode<{ filename: string; sizeBytes: number }>(sourceNode, `/api/internal/lxc/${encodeURIComponent(name)}/backup`, {
        method: "POST",
        timeoutMs: LONG_OPERATION_TIMEOUT_MS,
        body: JSON.stringify({ storagePool: sourcePool, compress: false }),
      });
      const repository = getOrCreateBackupRepository(sharedStorageName!);
      await recordBackupItem({ repository, taskId: task.id, resourceType: "lxc", resourceName: name, sourceNode, filename: backupResult.filename, sizeBytes: backupResult.sizeBytes, format: "tar.gz", compression: "none" });

      updateTask(task.id, "running", 60, "Restoring on target...");
      await fetchNode(targetNode, `/api/internal/lxc/${encodeURIComponent(name)}/restore-backup`, {
        method: "POST",
        timeoutMs: LONG_OPERATION_TIMEOUT_MS,
        body: JSON.stringify({
          sourcePath: `${storage.local_mount_path}/backups/${backupResult.filename}`,
          storagePool: targetPool,
          name,
        }),
      });

      updateTask(task.id, "running", 80, "Validating restored LXC on target node...");
      await validateRestoredResource(targetNode, "lxc", name);

      if (deleteSource) {
        updateTask(task.id, "running", 90, "Removing from source...");
        try {
          await fetchNode(sourceNode, `/api/internal/lxc/${encodeURIComponent(name)}`, { method: "DELETE" });
        } catch (error) {
          updateTask(task.id, "completed-with-warning", 100, `LXC restored on ${targetNodeName}, but source cleanup failed`, error instanceof Error ? error.message : "Source cleanup failed", { targetNode: targetNodeName, sourceRetained: true });
          return;
        }
      }

      updateTask(task.id, "completed", 100, `LXC ${name} migrated to ${targetNodeName}`);
    } catch (err) {
      updateTask(task.id, "failed", 0, undefined, err instanceof Error ? err.message : "Migration failed");
    }
  })();

  return reply.status(202).send(mapTaskRow(task));
});

app.delete("/api/vdm/lxc/:node/:name", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/lxc/${encodeURIComponent(name)}`, { method: "DELETE" });
});

// Create an LXC on a node (task-tracked — template download is slow).
app.post("/api/vdm/lxc/:node", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName } = req.params as { node: string };
  const node = getEnabledNode(nodeName);
  const body = req.body as { name?: string; storagePool?: string; sharedStorageName?: string };
  const task = createTask({ kind: "create", label: `Create LXC ${body?.name ?? ""} on ${nodeName}`, targetNode: nodeName, resourceType: "lxc", resourceName: body?.name, createdBy: req.session.username });
  void (async () => {
    try {
      updateTask(task.id, "running", 20, "Creating container...");
      const storagePool = await resolveCreateStoragePool(node, body.storagePool, body.sharedStorageName);
      const payload: Record<string, unknown> = { ...(req.body as Record<string, unknown>), storagePool };
      delete payload.sharedStorageName;
      const result = await fetchNode(node, "/api/internal/lxc", { method: "POST", timeoutMs: LONG_OPERATION_TIMEOUT_MS, body: JSON.stringify(payload) });
      updateTask(task.id, "completed", 100, "Container created", undefined, result);
    } catch (err) {
      updateTask(task.id, "failed", 0, undefined, err instanceof Error ? err.message : "Create failed");
    }
  })();
  return reply.status(202).send(mapTaskRow(task));
});

app.get("/api/vdm/lxc/:node/:name/logs", async (req, reply) => {
  requireAuth(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  const { tail: rawTail = 200 } = req.query as { tail?: number | string };
  const tail = parseBoundedInt(rawTail, 200, 1, 5000);
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/lxc/${encodeURIComponent(name)}/logs?tail=${encodeURIComponent(String(tail))}`);
});

app.put("/api/vdm/lxc/:node/:name/config", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/lxc/${encodeURIComponent(name)}/config`, { method: "PUT", body: JSON.stringify(req.body) });
});

// LXC multi-NIC
app.get("/api/vdm/lxc/:node/:name/networks", async (req, reply) => {
  requireAuth(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/lxc/${encodeURIComponent(name)}/networks`);
});
app.post("/api/vdm/lxc/:node/:name/networks", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/lxc/${encodeURIComponent(name)}/networks`, { method: "POST", body: JSON.stringify(req.body) });
});
app.put("/api/vdm/lxc/:node/:name/networks/:index", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, name, index } = req.params as { node: string; name: string; index: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/lxc/${encodeURIComponent(name)}/networks/${encodeURIComponent(index)}`, { method: "PUT", body: JSON.stringify(req.body) });
});
app.delete("/api/vdm/lxc/:node/:name/networks/:index", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, name, index } = req.params as { node: string; name: string; index: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/lxc/${encodeURIComponent(name)}/networks/${encodeURIComponent(index)}`, { method: "DELETE" });
});

app.post("/api/vdm/lxc/:node/:name/console-ticket", async (req, reply) => {
  requireConsoleAccess(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  const node = getEnabledNode(nodeName);
  return relayConsoleTicket(node, `/api/internal/lxc/${encodeURIComponent(name)}/console-ticket`, "term");
});

// ═══════════════════════════════════════════════════════════════════════════
// DOCKER — list all nodes + per-node detail
// ═══════════════════════════════════════════════════════════════════════════

app.get("/api/vdm/docker", async (req, reply) => {
  requireAuth(req, reply);
  const { node: nodeFilter } = req.query as { node?: string };
  const nodes = db.prepare(`SELECT * FROM vdm_nodes WHERE enabled = 1 ${nodeFilter ? "AND name = ?" : ""} ORDER BY name ASC`).all(...(nodeFilter ? [nodeFilter] : [])) as VdmNodeRow[];
  const results = await Promise.allSettled(
    nodes.map(async (node) => {
      const containers = await fetchNode<unknown[]>(node, "/api/internal/docker/containers");
      return (containers as Record<string, unknown>[]).map((ct) => ({ ...ct, nodeName: node.name, nodeDisplayName: node.display_name ?? node.name }));
    }),
  );
  return results.flatMap((r) => r.status === "fulfilled" ? r.value : []);
});

app.get("/api/vdm/docker/:node/:id", async (req, reply) => {
  requireAuth(req, reply);
  const { node: nodeName, id } = req.params as { node: string; id: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/docker/containers/${encodeURIComponent(id)}/details`);
});

app.get("/api/vdm/docker/:node/:id/stats", async (req, reply) => {
  requireAuth(req, reply);
  const { node: nodeName, id } = req.params as { node: string; id: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/docker/containers/${encodeURIComponent(id)}/stats`);
});

const DOCKER_ALLOWED_ACTIONS = new Set(["start", "stop", "restart", "pause", "unpause", "kill"]);

app.post("/api/vdm/docker/:node/:id/action", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, id } = req.params as { node: string; id: string };
  const { action } = req.body as { action: string };
  if (!action) return reply.status(400).send({ error: "action required" });
  if (!DOCKER_ALLOWED_ACTIONS.has(action)) return reply.status(400).send({ error: `Invalid action. Allowed: ${[...DOCKER_ALLOWED_ACTIONS].join(", ")}` });
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/docker/containers/${encodeURIComponent(id)}/${encodeURIComponent(action)}`, { method: "POST" });
});

app.post("/api/vdm/docker/:node/:id/transfer", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: sourceNodeName, id } = req.params as { node: string; id: string };
  const { targetNode: targetNodeName, targetName, sharedStorageName, targetStoragePool, deleteSource = false } = req.body as {
    targetNode?: string; targetName?: string; sharedStorageName?: string; targetStoragePool?: string; deleteSource?: boolean;
  };
  if (!targetNodeName || !targetName) return reply.status(400).send({ error: "targetNode and targetName are required" });
  if (!sharedStorageName && !targetStoragePool) return reply.status(400).send({ error: "sharedStorageName or targetStoragePool required" });
  if (sourceNodeName === targetNodeName) return reply.status(400).send({ error: "Source and target nodes must be different" });

  const sourceNode = getEnabledNode(sourceNodeName);
  const targetNode = getEnabledNode(targetNodeName);
  const task = createTask({
    kind: deleteSource ? "migrate" : "clone",
    label: `${deleteSource ? "Migrate" : "Duplicate"} Docker ${id}: ${sourceNodeName} → ${targetNodeName}`,
    sourceNode: sourceNodeName, targetNode: targetNodeName, resourceType: "docker", resourceName: targetName,
    createdBy: req.session.username,
  });

  void (async () => {
    try {
      let sourcePool: string;
      let targetPool: string;
      let sharedStorage: VdmSharedStorageRow | undefined;
      if (targetStoragePool) {
        sourcePool = "local";
        targetPool = targetStoragePool;
      } else {
        sharedStorage = db.prepare("SELECT * FROM vdm_shared_storage WHERE name = ?").get(sharedStorageName) as VdmSharedStorageRow | undefined;
        if (!sharedStorage) throw new Error("Shared storage not found");
        updateTask(task.id, "running", 5, "Mounting shared storage on both nodes...");
        sourcePool = await ensureStorageMountedOnNode(sourceNode, sharedStorage);
        targetPool = await ensureStorageMountedOnNode(targetNode, sharedStorage);
      }

      updateTask(task.id, "running", 15, "Capturing Docker writable layer and configuration...");
      const exported = await fetchNode<{ filename: string; sizeBytes: number; imageRef: string; manifest: Record<string, unknown>; archivePath: string }>(
        sourceNode,
        `/api/internal/docker/containers/${encodeURIComponent(id)}/migration-export`,
        { method: "POST", timeoutMs: LONG_OPERATION_TIMEOUT_MS, body: JSON.stringify({ storagePool: sourcePool, targetName }) },
      );

      if (targetStoragePool) {
        updateTask(task.id, "running", 45, "Streaming Docker image bundle to target node...");
        await transferFileBetweenNodes(sourceNode, sourcePool, exported.archivePath, targetNode, targetPool, exported.filename);
      }

      updateTask(task.id, "running", 70, "Importing and recreating Docker container on target node...");
      const imported = await fetchNode<{ id: string; name: string }>(targetNode, "/api/internal/docker/migration-import", {
        method: "POST",
        timeoutMs: LONG_OPERATION_TIMEOUT_MS,
        body: JSON.stringify({ storagePool: targetPool, filename: exported.filename, imageRef: exported.imageRef, manifest: exported.manifest }),
      });
      await fetchNode(targetNode, `/api/internal/docker/containers/${encodeURIComponent(imported.id)}/details`);

      if (deleteSource) {
        updateTask(task.id, "running", 90, "Removing source Docker container...");
        try {
          await fetchNode(sourceNode, `/api/internal/docker/containers/${encodeURIComponent(id)}`, { method: "DELETE" });
        } catch (error) {
          updateTask(task.id, "completed-with-warning", 100, `Docker restored on ${targetNodeName}, but source cleanup failed`, error instanceof Error ? error.message : "Source cleanup failed", { targetNode: targetNodeName, sourceRetained: true, targetId: imported.id });
          return;
        }
      }
      updateTask(task.id, "completed", 100, `${deleteSource ? "Migration" : "Duplication"} complete: ${targetName} on ${targetNodeName}`, undefined, { targetId: imported.id, targetNode: targetNodeName });
    } catch (error) {
      updateTask(task.id, "failed", 0, undefined, error instanceof Error ? error.message : "Docker transfer failed");
    }
  })();

  return reply.status(202).send(mapTaskRow(task));
});

app.delete("/api/vdm/docker/:node/:id", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, id } = req.params as { node: string; id: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/docker/containers/${encodeURIComponent(id)}`, { method: "DELETE" });
});

// Create (run) a Docker container on a node (task-tracked — image pull is slow).
app.post("/api/vdm/docker/:node", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName } = req.params as { node: string };
  const node = getEnabledNode(nodeName);
  const body = req.body as { name?: string; storagePool?: string; sharedStorageName?: string };
  const task = createTask({ kind: "create", label: `Create container ${body?.name ?? ""} on ${nodeName}`, targetNode: nodeName, resourceType: "docker", resourceName: body?.name, createdBy: req.session.username });
  void (async () => {
    try {
      updateTask(task.id, "running", 20, "Pulling image and creating container...");
      const storagePool = await resolveCreateStoragePool(node, body.storagePool, body.sharedStorageName);
      const payload: Record<string, unknown> = { ...(req.body as Record<string, unknown>), storagePool };
      delete payload.sharedStorageName;
      const result = await fetchNode(node, "/api/internal/docker/containers", { method: "POST", timeoutMs: LONG_OPERATION_TIMEOUT_MS, body: JSON.stringify(payload) });
      updateTask(task.id, "completed", 100, "Container created", undefined, result);
    } catch (err) {
      updateTask(task.id, "failed", 0, undefined, err instanceof Error ? err.message : "Create failed");
    }
  })();
  return reply.status(202).send(mapTaskRow(task));
});

app.get("/api/vdm/docker/:node/:id/logs", async (req, reply) => {
  requireAuth(req, reply);
  const { node: nodeName, id } = req.params as { node: string; id: string };
  const { tail: rawTail = 200 } = req.query as { tail?: number | string };
  const tail = parseBoundedInt(rawTail, 200, 1, 5000);
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/docker/containers/${encodeURIComponent(id)}/logs?tail=${encodeURIComponent(String(tail))}`);
});

app.put("/api/vdm/docker/:node/:id/config", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, id } = req.params as { node: string; id: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/docker/containers/${encodeURIComponent(id)}/config`, { method: "PUT", body: JSON.stringify(req.body) });
});

// Docker multi-NIC
app.get("/api/vdm/docker/:node/:id/networks", async (req, reply) => {
  requireAuth(req, reply);
  const { node: nodeName, id } = req.params as { node: string; id: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/docker/containers/${encodeURIComponent(id)}/networks`);
});
app.post("/api/vdm/docker/:node/:id/networks", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, id } = req.params as { node: string; id: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/docker/containers/${encodeURIComponent(id)}/networks`, { method: "POST", body: JSON.stringify(req.body) });
});
app.delete("/api/vdm/docker/:node/:id/networks/:network", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, id, network } = req.params as { node: string; id: string; network: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/docker/containers/${encodeURIComponent(id)}/networks/${encodeURIComponent(network)}`, { method: "DELETE" });
});

app.post("/api/vdm/docker/:node/:id/console-ticket", async (req, reply) => {
  requireConsoleAccess(req, reply);
  const { node: nodeName, id } = req.params as { node: string; id: string };
  const node = getEnabledNode(nodeName);
  return relayConsoleTicket(node, `/api/internal/docker/containers/${encodeURIComponent(id)}/console-ticket`, "term");
});

// ── VDM Docker: advanced actions (edit/recreate, exec) relayed to remote nodes ──
app.put("/api/vdm/docker/:node/:id/recreate", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, id } = req.params as { node: string; id: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/docker/containers/${encodeURIComponent(id)}/recreate`, { method: "PUT", body: JSON.stringify(req.body) });
});

app.post("/api/vdm/docker/:node/:id/exec", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, id } = req.params as { node: string; id: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/docker/containers/${encodeURIComponent(id)}/exec`, { method: "POST", body: JSON.stringify(req.body) });
});

// ── VDM: notes, display name and rename, relayed to the owning node ──────────
// Same three capabilities the per-node web UI exposes, so a datacenter operator
// isn't forced to open each node's own interface to annotate or relabel a
// machine. Reads stay open to any authenticated user; writes are admin-only.
function registerRelayedResourceMeta(
  vdmBase: string,
  paramName: "name" | "id",
  internalBase: (key: string) => string,
) {
  const target = (req: { params: unknown }) => {
    const params = req.params as Record<string, string>;
    return { node: getEnabledNode(params.node), key: params[paramName] };
  };

  app.get(`${vdmBase}/notes`, async (req, reply) => {
    requireAuth(req, reply);
    const { node, key } = target(req);
    return fetchNode(node, `${internalBase(key)}/notes`);
  });
  app.put(`${vdmBase}/notes`, async (req, reply) => {
    requireAdmin(req, reply);
    const { node, key } = target(req);
    return fetchNode(node, `${internalBase(key)}/notes`, { method: "PUT", body: JSON.stringify(req.body) });
  });
  app.get(`${vdmBase}/display-name`, async (req, reply) => {
    requireAuth(req, reply);
    const { node, key } = target(req);
    return fetchNode(node, `${internalBase(key)}/display-name`);
  });
  app.put(`${vdmBase}/display-name`, async (req, reply) => {
    requireAdmin(req, reply);
    const { node, key } = target(req);
    return fetchNode(node, `${internalBase(key)}/display-name`, { method: "PUT", body: JSON.stringify(req.body) });
  });
  app.post(`${vdmBase}/rename`, async (req, reply) => {
    requireAdmin(req, reply);
    const { node, key } = target(req);
    return fetchNode(node, `${internalBase(key)}/rename`, { method: "POST", body: JSON.stringify(req.body) });
  });
}

registerRelayedResourceMeta("/api/vdm/vms/:node/:name", "name", (key) => `/api/internal/vms/${encodeURIComponent(key)}`);
registerRelayedResourceMeta("/api/vdm/lxc/:node/:name", "name", (key) => `/api/internal/lxc/${encodeURIComponent(key)}`);
registerRelayedResourceMeta("/api/vdm/docker/:node/:id", "id", (key) => `/api/internal/docker/containers/${encodeURIComponent(key)}`);

// ── VDM Docker Compose (relayed to each node's persistent .yml store) ──
app.get("/api/vdm/docker/compose", async (req, reply) => {
  requireAuth(req, reply);
  const nodes = db.prepare("SELECT * FROM vdm_nodes WHERE enabled = 1 ORDER BY name ASC").all() as VdmNodeRow[];
  const results = await Promise.allSettled(
    nodes.map(async (node) => {
      const projects = await fetchNode<unknown[]>(node, "/api/internal/docker/compose");
      return (projects as Record<string, unknown>[]).map((p) => ({ ...p, nodeName: node.name, nodeDisplayName: node.display_name ?? node.name }));
    }),
  );
  return results.flatMap((r) => r.status === "fulfilled" ? r.value : []);
});

app.get("/api/vdm/docker/compose/:node/:name", async (req, reply) => {
  requireAuth(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/docker/compose/${encodeURIComponent(name)}`);
});

app.post("/api/vdm/docker/compose/:node", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName } = req.params as { node: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, "/api/internal/docker/compose", { method: "POST", body: JSON.stringify(req.body) });
});

app.put("/api/vdm/docker/compose/:node/:name", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/docker/compose/${encodeURIComponent(name)}`, { method: "PUT", body: JSON.stringify(req.body) });
});

app.delete("/api/vdm/docker/compose/:node/:name", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/docker/compose/${encodeURIComponent(name)}`, { method: "DELETE" });
});

app.post("/api/vdm/docker/compose/:node/:name/up", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/docker/compose/${encodeURIComponent(name)}/up`, { method: "POST" });
});

app.post("/api/vdm/docker/compose/:node/:name/down", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/docker/compose/${encodeURIComponent(name)}/down`, { method: "POST", body: JSON.stringify(req.body ?? {}) });
});

app.post("/api/vdm/docker/compose/:node/:name/restart", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/docker/compose/${encodeURIComponent(name)}/restart`, { method: "POST", body: JSON.stringify(req.body ?? {}) });
});

app.get("/api/vdm/docker/compose/:node/:name/ps", async (req, reply) => {
  requireAuth(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/docker/compose/${encodeURIComponent(name)}/ps`);
});

app.get("/api/vdm/docker/compose/:node/:name/logs", async (req, reply) => {
  requireAuth(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/docker/compose/${encodeURIComponent(name)}/logs?tail=200`);
});

// ── VDM Docker volumes ──
app.get("/api/vdm/docker/volumes", async (req, reply) => {
  requireAuth(req, reply);
  const nodes = db.prepare("SELECT * FROM vdm_nodes WHERE enabled = 1 ORDER BY name ASC").all() as VdmNodeRow[];
  const results = await Promise.allSettled(
    nodes.map(async (node) => {
      const volumes = await fetchNode<unknown[]>(node, "/api/internal/docker/volumes");
      return (volumes as Record<string, unknown>[]).map((v) => ({ ...v, nodeName: node.name, nodeDisplayName: node.display_name ?? node.name }));
    }),
  );
  return results.flatMap((r) => r.status === "fulfilled" ? r.value : []);
});

app.post("/api/vdm/docker/volumes/:node", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName } = req.params as { node: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, "/api/internal/docker/volumes", { method: "POST", body: JSON.stringify(req.body) });
});

app.delete("/api/vdm/docker/volumes/:node/:name", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/docker/volumes/${encodeURIComponent(name)}`, { method: "DELETE" });
});

// ── VDM Docker prune ──
app.post("/api/vdm/docker/:node/prune", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName } = req.params as { node: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, "/api/internal/docker/prune", { method: "POST", body: JSON.stringify(req.body ?? {}) });
});

// ═══════════════════════════════════════════════════════════════════════════
// SHARED STORAGE MANAGEMENT
// ═══════════════════════════════════════════════════════════════════════════

app.get("/api/vdm/storage", async (req, reply) => {
  requireAuth(req, reply);
  const rows = db.prepare("SELECT * FROM vdm_shared_storage ORDER BY name ASC").all() as VdmSharedStorageRow[];
  return rows.map(mapStorageRow);
});

const SMB_VALID_VERSIONS = new Set(["default", "1.0", "2.0", "2.1", "3", "3.0", "3.02", "3.11", "3.1.1"]);
const NFS_VALID_VERSIONS = new Set(["3", "4", "4.0", "4.1", "4.2"]);

app.post("/api/vdm/storage", async (req, reply) => {
  requireAdmin(req, reply);
  const { name, displayName, type, source, mountOptions, smbDomain, smbUsername, smbPassword, smbVersion, nfsVersion, localMountPath, content, notes,
    s3Endpoint, s3Bucket, s3Region, s3AccessKey, s3SecretKey, s3Provider, s3VfsCacheMode } = req.body as {
    name: string; displayName?: string; type: string; source: string;
    mountOptions?: string; smbDomain?: string; smbUsername?: string; smbPassword?: string;
    smbVersion?: string; nfsVersion?: string;
    localMountPath: string; content?: string[]; notes?: string;
    s3Endpoint?: string; s3Bucket?: string; s3Region?: string; s3AccessKey?: string; s3SecretKey?: string;
    s3Provider?: string; s3VfsCacheMode?: string;
  };
  if (!name || !type || !localMountPath) return reply.status(400).send({ error: "name, type, localMountPath required" });
  if (type !== "s3" && !source) return reply.status(400).send({ error: "source required for this storage type" });
  if (!/^[a-z0-9_-]+$/.test(name)) return reply.status(400).send({ error: "Name must be lowercase alphanumeric with - or _" });
  if (!["nfs", "smb", "cifs", "glusterfs", "s3"].includes(type)) return reply.status(400).send({ error: "type must be nfs, smb, cifs, glusterfs, or s3" });
  if (smbVersion && !SMB_VALID_VERSIONS.has(smbVersion)) return reply.status(400).send({ error: `smbVersion must be one of: ${[...SMB_VALID_VERSIONS].join(", ")}` });
  if (nfsVersion && !NFS_VALID_VERSIONS.has(nfsVersion)) return reply.status(400).send({ error: `nfsVersion must be one of: ${[...NFS_VALID_VERSIONS].join(", ")}` });
  if (type === "s3") {
    if (!s3Bucket) return reply.status(400).send({ error: "s3Bucket required for S3 storage" });
    if (!s3AccessKey || !s3SecretKey) return reply.status(400).send({ error: "s3AccessKey and s3SecretKey required for S3 storage" });
  }

  try {
    db.prepare(`
      INSERT INTO vdm_shared_storage (name, display_name, type, source, mount_options, smb_domain, smb_username, smb_password, smb_version, nfs_version, local_mount_path, content, notes, s3_endpoint, s3_bucket, s3_region, s3_access_key, s3_secret_key, s3_provider, s3_vfs_cache_mode)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(name, displayName ?? null, type, source ?? "", mountOptions ?? null, smbDomain ?? null, smbUsername ?? null, smbPassword ? encryptSecret(smbPassword) : null, smbVersion ?? null, nfsVersion ?? null, localMountPath, JSON.stringify(content ?? ["iso", "backup", "disk"]), notes ?? null,
      s3Endpoint ?? null, s3Bucket ?? null, s3Region ?? null, s3AccessKey ? encryptSecret(s3AccessKey) : null, s3SecretKey ? encryptSecret(s3SecretKey) : null, s3Provider ?? null, s3VfsCacheMode ?? null);
  } catch {
    return reply.status(409).send({ error: "Storage name already exists" });
  }
  const row = db.prepare("SELECT * FROM vdm_shared_storage WHERE name = ?").get(name) as VdmSharedStorageRow;
  return reply.status(201).send(mapStorageRow(row));
});

app.put("/api/vdm/storage/:name", async (req, reply) => {
  requireAdmin(req, reply);
  const { name } = req.params as { name: string };
  const { displayName, mountOptions, smbDomain, smbUsername, smbPassword, smbVersion, nfsVersion, enabled, notes,
    s3Endpoint, s3Bucket, s3Region, s3AccessKey, s3SecretKey, s3Provider, s3VfsCacheMode } = req.body as { displayName?: string; mountOptions?: string; smbDomain?: string; smbUsername?: string; smbPassword?: string; smbVersion?: string; nfsVersion?: string; enabled?: boolean; notes?: string; s3Endpoint?: string; s3Bucket?: string; s3Region?: string; s3AccessKey?: string; s3SecretKey?: string; s3Provider?: string; s3VfsCacheMode?: string };
  const existing = db.prepare("SELECT id FROM vdm_shared_storage WHERE name = ?").get(name);
  if (!existing) return reply.status(404).send({ error: "Storage not found" });
  if (smbVersion && !SMB_VALID_VERSIONS.has(smbVersion)) return reply.status(400).send({ error: `smbVersion must be one of: ${[...SMB_VALID_VERSIONS].join(", ")}` });
  if (nfsVersion && !NFS_VALID_VERSIONS.has(nfsVersion)) return reply.status(400).send({ error: `nfsVersion must be one of: ${[...NFS_VALID_VERSIONS].join(", ")}` });
  db.prepare("UPDATE vdm_shared_storage SET display_name = COALESCE(?, display_name), mount_options = COALESCE(?, mount_options), smb_domain = COALESCE(?, smb_domain), smb_username = COALESCE(?, smb_username), smb_password = COALESCE(?, smb_password), smb_version = COALESCE(?, smb_version), nfs_version = COALESCE(?, nfs_version), s3_endpoint = COALESCE(?, s3_endpoint), s3_bucket = COALESCE(?, s3_bucket), s3_region = COALESCE(?, s3_region), s3_access_key = COALESCE(?, s3_access_key), s3_secret_key = COALESCE(?, s3_secret_key), s3_provider = COALESCE(?, s3_provider), s3_vfs_cache_mode = COALESCE(?, s3_vfs_cache_mode), enabled = COALESCE(?, enabled), notes = COALESCE(?, notes), updated_at = ? WHERE name = ?")
    .run(displayName ?? null, mountOptions ?? null, smbDomain ?? null, smbUsername ?? null, smbPassword ? encryptSecret(smbPassword) : null, smbVersion ?? null, nfsVersion ?? null, s3Endpoint ?? null, s3Bucket ?? null, s3Region ?? null, s3AccessKey ? encryptSecret(s3AccessKey) : null, s3SecretKey ? encryptSecret(s3SecretKey) : null, s3Provider ?? null, s3VfsCacheMode ?? null, enabled !== undefined ? (enabled ? 1 : 0) : null, notes ?? null, new Date().toISOString(), name);
  return { ok: true };
});

app.delete("/api/vdm/storage/:name", async (req, reply) => {
  requireAdmin(req, reply);
  const { name } = req.params as { name: string };
  const result = db.prepare("DELETE FROM vdm_shared_storage WHERE name = ?").run(name);
  if (result.changes === 0) return reply.status(404).send({ error: "Storage not found" });
  return { ok: true };
});

// Mount shared storage on all enabled nodes
app.post("/api/vdm/storage/:name/mount", async (req, reply) => {
  requireAdmin(req, reply);
  const { name } = req.params as { name: string };
  const storage = db.prepare("SELECT * FROM vdm_shared_storage WHERE name = ?").get(name) as VdmSharedStorageRow | undefined;
  if (!storage) return reply.status(404).send({ error: "Storage not found" });

  const nodes = db.prepare("SELECT * FROM vdm_nodes WHERE enabled = 1").all() as VdmNodeRow[];
  return Promise.all(nodes.map(async (node) => {
    try {
      await ensureStorageMountedOnNode(node, storage);
      return { node: node.name, ok: true as const };
    } catch (error) {
      return { node: node.name, ok: false as const, error: error instanceof Error ? error.message : "Mount failed" };
    }
  }));
});

// Mount shared storage on one specific node
app.post("/api/vdm/storage/:name/mount/:nodeName", async (req, reply) => {
  requireAdmin(req, reply);
  const { name, nodeName } = req.params as { name: string; nodeName: string };
  const storage = db.prepare("SELECT * FROM vdm_shared_storage WHERE name = ?").get(name) as VdmSharedStorageRow | undefined;
  if (!storage) return reply.status(404).send({ error: "Storage not found" });
  const node = getEnabledNode(nodeName);
  await ensureStorageMountedOnNode(node, storage);
  return { ok: true };
});

// Cluster mount status — returns per-node mount status for a storage
app.get("/api/vdm/storage/:name/cluster-status", async (req, reply) => {
  requireAuth(req, reply);
  const { name } = req.params as { name: string };
  const storage = db.prepare("SELECT * FROM vdm_shared_storage WHERE name = ?").get(name) as VdmSharedStorageRow | undefined;
  if (!storage) return reply.status(404).send({ error: "Storage not found" });

  const nodes = db.prepare("SELECT * FROM vdm_nodes WHERE enabled = 1 ORDER BY name ASC").all() as VdmNodeRow[];
  const results = await Promise.allSettled(
    nodes.map(async (node) => {
      if (node.status === "offline") return { node: node.name, nodeDisplayName: node.display_name ?? node.name, mounted: false, error: "Node offline" };
      try {
        const pools = await fetchNode<Array<{ name: string; mounted?: boolean }>>(node, "/api/internal/storage/pools");
        const pool = pools.find((p) => p.name === storage.name);
        // New nodes report the actual mount state; old nodes only list pools.
        const mounted = pool ? (pool.mounted !== undefined ? pool.mounted : true) : false;
        return { node: node.name, nodeDisplayName: node.display_name ?? node.name, mounted, error: pool ? null : "Pool not registered on node" };
      } catch (err) {
        return { node: node.name, nodeDisplayName: node.display_name ?? node.name, mounted: false, error: err instanceof Error ? err.message : "Unknown error" };
      }
    }),
  );
  return results.map((r) => r.status === "fulfilled" ? r.value : { node: "unknown", nodeDisplayName: "unknown", mounted: false, error: (r.reason as Error).message });
});

// List files in shared storage
app.get("/api/vdm/storage/:name/content", async (req, reply) => {
  requireAuth(req, reply);
  const { name } = req.params as { name: string };
  const storage = db.prepare("SELECT * FROM vdm_shared_storage WHERE name = ?").get(name) as VdmSharedStorageRow | undefined;
  if (!storage) return reply.status(404).send({ error: "Storage not found" });

  // Ask any online node for content (they all see the same share)
  const nodes = db.prepare("SELECT * FROM vdm_nodes WHERE enabled = 1 AND status = 'online' ORDER BY name ASC LIMIT 1").all() as VdmNodeRow[];
  if (nodes.length === 0) return [];
  const node = nodes[0];
  try {
    const content = await fetchNode<Array<{ name: string; type: string; size: number; path: string; createdAt?: string | null; linkedResourceType?: string; linkedResourceName?: string; relation?: string; synthetic?: boolean; isLinked?: boolean; deletable?: boolean }>>(node, `/api/internal/storage/pools/${encodeURIComponent(name)}/content`);
    return Array.isArray(content) ? content : [];
  } catch {
    return [];
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// CENTRAL BACKUP CATALOG
// ═══════════════════════════════════════════════════════════════════════════

app.get("/api/vdm/backup-repositories", async (req, reply) => {
  requireAuth(req, reply);
  const rows = db.prepare("SELECT * FROM vdm_backup_repositories ORDER BY name").all() as VdmBackupRepositoryRow[];
  return rows.map(mapBackupRepository);
});

app.post("/api/vdm/backup-repositories", async (req, reply) => {
  requireAdmin(req, reply);
  const body = (req.body ?? {}) as { name?: string; displayName?: string; storageName?: string; retentionDaily?: number; retentionWeekly?: number; retentionMonthly?: number; quotaBytes?: number; notes?: string };
  const name = body.name?.trim() ?? "";
  const storageName = body.storageName?.trim() ?? "";
  if (!/^[a-z][a-z0-9_-]{0,62}$/.test(name)) return reply.status(400).send({ error: "Invalid repository name" });
  if (!db.prepare("SELECT id FROM vdm_shared_storage WHERE name = ? AND enabled = 1").get(storageName)) return reply.status(404).send({ error: "Enabled shared storage not found" });
  try {
    const result = db.prepare(`INSERT INTO vdm_backup_repositories
      (name, display_name, storage_name, retention_daily, retention_weekly, retention_monthly, quota_bytes, notes)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(name, body.displayName?.trim() || null, storageName,
        Math.max(0, Math.min(365, Math.trunc(body.retentionDaily ?? 7))),
        Math.max(0, Math.min(104, Math.trunc(body.retentionWeekly ?? 4))),
        Math.max(0, Math.min(120, Math.trunc(body.retentionMonthly ?? 6))),
        body.quotaBytes && body.quotaBytes > 0 ? Math.trunc(body.quotaBytes) : null, body.notes?.trim() || null);
    return reply.status(201).send(mapBackupRepository(db.prepare("SELECT * FROM vdm_backup_repositories WHERE id = ?").get(result.lastInsertRowid) as VdmBackupRepositoryRow));
  } catch {
    return reply.status(409).send({ error: "Repository name or storage is already in use" });
  }
});

app.post("/api/vdm/backup-repositories/:id/prune", async (req, reply) => {
  requireAdmin(req, reply);
  const id = Number.parseInt((req.params as { id: string }).id, 10);
  if (!Number.isInteger(id)) return reply.status(400).send({ error: "Invalid repository id" });
  return pruneBackupRepository(id);
});

app.get("/api/vdm/backups", async (req, reply) => {
  requireAuth(req, reply);
  const query = req.query as { resourceType?: string; resourceName?: string; node?: string; repositoryId?: string };
  const clauses: string[] = [];
  const args: unknown[] = [];
  if (query.resourceType) { clauses.push("resource_type = ?"); args.push(query.resourceType); }
  if (query.resourceName) { clauses.push("resource_name = ?"); args.push(query.resourceName); }
  if (query.node) { clauses.push("source_node = ?"); args.push(query.node); }
  if (query.repositoryId) { clauses.push("repository_id = ?"); args.push(Number.parseInt(query.repositoryId, 10)); }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = db.prepare(`SELECT * FROM vdm_backup_items ${where} ORDER BY created_at DESC LIMIT 1000`).all(...args) as VdmBackupItemRow[];
  return rows.map(mapBackupItem);
});

app.post("/api/vdm/backups/:id/verify", async (req, reply) => {
  requireAdmin(req, reply);
  const item = db.prepare("SELECT * FROM vdm_backup_items WHERE id = ?").get((req.params as { id: string }).id) as VdmBackupItemRow | undefined;
  if (!item) return reply.status(404).send({ error: "Backup not found" });
  const repository = db.prepare("SELECT * FROM vdm_backup_repositories WHERE id = ?").get(item.repository_id) as VdmBackupRepositoryRow;
  const node = getEnabledNode(item.source_node);
  const content = await fetchNode<Array<{ name: string; path: string; size: number }>>(node, `/api/internal/storage/pools/${encodeURIComponent(repository.storage_name)}/content`, { timeoutMs: 60_000 });
  const found = content.find((entry) => entry.name === item.filename || entry.path.endsWith(`/${item.relative_path}`) || entry.path.endsWith(`/${item.filename}`));
  if (!found || (item.size_bytes > 0 && found.size !== item.size_bytes)) {
    db.prepare("UPDATE vdm_backup_items SET status = 'missing', verified_at = NULL WHERE id = ?").run(item.id);
    return reply.status(409).send({ error: found ? "Backup size mismatch" : "Backup file missing", found });
  }
  const checksum = await fetchNode<{ algorithm: string; checksum: string; sizeBytes: number }>(node, `/api/internal/storage/pools/${encodeURIComponent(repository.storage_name)}/content/checksum`, {
    method: "POST", timeoutMs: LONG_OPERATION_TIMEOUT_MS, body: JSON.stringify({ itemPath: found.path }),
  });
  const now = new Date().toISOString();
  db.prepare("UPDATE vdm_backup_items SET status = 'available', verified_at = ?, size_bytes = ?, checksum_sha256 = ? WHERE id = ?").run(now, found.size, checksum.checksum, item.id);
  return { ok: true, verifiedAt: now, sizeBytes: found.size, checksumSha256: checksum.checksum };
});

app.post("/api/vdm/backups/:id/restore", async (req, reply) => {
  requireAdmin(req, reply);
  const item = db.prepare("SELECT * FROM vdm_backup_items WHERE id = ?").get((req.params as { id: string }).id) as VdmBackupItemRow | undefined;
  if (!item) return reply.status(404).send({ error: "Backup not found" });
  if (item.status !== "available") return reply.status(409).send({ error: `Backup is ${item.status}; verify it before restore` });
  const body = (req.body ?? {}) as { targetNode?: string; name?: string; storagePool?: string };
  const targetNodeName = body.targetNode?.trim() ?? item.source_node;
  const restoredName = body.name?.trim() ?? item.resource_name;
  if (!/^[a-zA-Z][a-zA-Z0-9_.-]{0,62}$/.test(restoredName)) return reply.status(400).send({ error: "Invalid restore name" });
  const repository = db.prepare("SELECT * FROM vdm_backup_repositories WHERE id = ?").get(item.repository_id) as VdmBackupRepositoryRow;
  const storage = db.prepare("SELECT * FROM vdm_shared_storage WHERE name = ?").get(repository.storage_name) as VdmSharedStorageRow;
  const targetNode = getEnabledNode(targetNodeName);
  const task = createTask({ kind: "restore", label: `Restore ${item.resource_type.toUpperCase()} ${restoredName} on ${targetNodeName}`, targetNode: targetNodeName, resourceType: item.resource_type, resourceName: restoredName, createdBy: req.session.username });
  void (async () => {
    try {
      updateTask(task.id, "running", 10, "Mounting backup repository on target node...");
      const poolName = await ensureStorageMountedOnNode(targetNode, storage);
      updateTask(task.id, "running", 30, "Restoring backup...");
      const endpoint = item.resource_type === "vm" ? "vms" : "lxc";
      await fetchNode(targetNode, `/api/internal/${endpoint}/${encodeURIComponent(restoredName)}/restore-backup`, {
        method: "POST", timeoutMs: 4 * 60 * 60_000,
        body: JSON.stringify({ sourcePath: `${storage.local_mount_path}/${item.relative_path}`, storagePool: body.storagePool ?? poolName, name: restoredName }),
      });
      updateTask(task.id, "running", 90, "Validating restored resource...");
      await validateRestoredResource(targetNode, item.resource_type as "vm" | "lxc", restoredName);
      updateTask(task.id, "completed", 100, "Restore completed", undefined, { backupId: item.id, targetNode: targetNodeName, name: restoredName });
    } catch (error) {
      updateTask(task.id, "failed", 0, undefined, error instanceof Error ? error.message : "Restore failed");
    }
  })();
  return reply.status(202).send(mapTaskRow(task));
});

app.delete("/api/vdm/backups/:id", async (req, reply) => {
  requireAdmin(req, reply);
  const item = db.prepare("SELECT * FROM vdm_backup_items WHERE id = ?").get((req.params as { id: string }).id) as VdmBackupItemRow | undefined;
  if (!item) return reply.status(404).send({ error: "Backup not found" });
  const metadata = item.metadata ? JSON.parse(item.metadata) as { remoteBackupId?: string | null } : {};
  const remoteId = metadata.remoteBackupId?.split(":").pop();
  if (remoteId) {
    const node = getEnabledNode(item.source_node);
    await fetchNode(node, `/api/internal/backups/${encodeURIComponent(remoteId)}`, { method: "DELETE", timeoutMs: 60_000 });
  }
  db.prepare("DELETE FROM vdm_backup_items WHERE id = ?").run(item.id);
  return { ok: true };
});

app.get("/api/vdm/backup-jobs", async (req, reply) => {
  requireAuth(req, reply);
  return (db.prepare("SELECT * FROM vdm_backup_jobs ORDER BY name").all() as Array<Record<string, unknown>>).map((row) => ({
    id: row.id, name: row.name, repositoryId: row.repository_id, resourceType: row.resource_type, resourceName: row.resource_name,
    sourceNode: row.source_node, schedule: row.schedule ? JSON.parse(String(row.schedule)) : null, enabled: !!row.enabled,
    compress: !!row.compress, nextRunAt: row.next_run_at, lastRunAt: row.last_run_at,
  }));
});

app.post("/api/vdm/backup-jobs", async (req, reply) => {
  requireAdmin(req, reply);
  const body = (req.body ?? {}) as { name?: string; repositoryId?: number; resourceType?: string; resourceName?: string; sourceNode?: string; intervalMinutes?: number; compress?: boolean };
  const name = body.name?.trim() ?? "";
  const intervalMinutes = Math.max(5, Math.min(10080, Math.trunc(body.intervalMinutes ?? 1440)));
  if (!/^[a-zA-Z][a-zA-Z0-9 _.-]{0,62}$/.test(name)) return reply.status(400).send({ error: "Invalid job name" });
  if (body.resourceType !== "vm" && body.resourceType !== "lxc") return reply.status(400).send({ error: "resourceType must be vm or lxc" });
  if (!body.resourceName || !body.sourceNode || !body.repositoryId) return reply.status(400).send({ error: "repositoryId, sourceNode and resourceName are required" });
  getEnabledNode(body.sourceNode);
  if (!db.prepare("SELECT id FROM vdm_backup_repositories WHERE id = ? AND enabled = 1").get(body.repositoryId)) return reply.status(404).send({ error: "Repository not found" });
  const id = randomUUID();
  try {
    db.prepare(`INSERT INTO vdm_backup_jobs
      (id, name, repository_id, resource_type, resource_name, source_node, schedule, compress, next_run_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, name, body.repositoryId, body.resourceType, body.resourceName, body.sourceNode, JSON.stringify({ intervalMinutes }), body.compress === false ? 0 : 1, new Date(Date.now() + intervalMinutes * 60_000).toISOString());
    return reply.status(201).send({ id, name, intervalMinutes });
  } catch {
    return reply.status(409).send({ error: "Backup job name already exists" });
  }
});

app.delete("/api/vdm/backup-jobs/:id", async (req, reply) => {
  requireAdmin(req, reply);
  const result = db.prepare("DELETE FROM vdm_backup_jobs WHERE id = ?").run((req.params as { id: string }).id);
  if (!result.changes) return reply.status(404).send({ error: "Backup job not found" });
  return { ok: true };
});

// ═══════════════════════════════════════════════════════════════════════════
// PROXMOX BACKUP SERVER (datacenter-wide, beta)
// VDM owns the PBS remotes; each node call carries the connection in its body.
// Listing / inspection go through any online node with proxmox-backup-client;
// backups run on the guest's node, restores on the chosen target node.
// ═══════════════════════════════════════════════════════════════════════════

interface VdmPbsRemoteRow {
  id: number;
  name: string;
  server: string;
  port: number;
  datastore: string;
  namespace: string | null;
  auth_id: string;
  secret: string;
  fingerprint: string | null;
  created_at: string;
  updated_at: string;
}

interface VdmPbsJobRow {
  id: number;
  name: string;
  remote_id: number;
  targets: string;
  days: string;
  time: string;
  keep_last: number | null;
  keep_daily: number | null;
  keep_weekly: number | null;
  keep_monthly: number | null;
  enabled: number;
  last_run_at: string | null;
  last_status: string | null;
  last_message: string | null;
  created_by: string | null;
  created_at: string;
}

interface NodeTaskStatus {
  status: string;
  progressPercent?: number;
  message?: string;
  detail?: string;
  error?: string;
  activityLog?: string[];
}

interface PbsClientStatus {
  node: string;
  displayName: string;
  online: boolean;
  /** false when the node's Virtua predates the internal PBS routes */
  supported: boolean;
  installed: boolean;
  version: string | null;
  error?: string;
}

// The node runner gives a listing 3 minutes; backups/restores get the node's
// own 12 h backup budget.
const PBS_LIST_TIMEOUT_MS = 4 * 60_000;
const PBS_TASK_TIMEOUT_MS = Math.max(LONG_OPERATION_TIMEOUT_MS, 12 * 60 * 60_000);
const PBS_INSTALL_TIMEOUT_MS = 16 * 60_000;
const PBS_CLIENT_STATUS_TTL_MS = 60_000;
const PBS_POLL_MS = 3_000;
/** How long a node may stay unreachable while VDM follows one of its tasks. */
const PBS_POLL_GRACE_MS = 10 * 60_000;

function pbsFail(statusCode: number, message: string): Error {
  return Object.assign(new Error(message), { statusCode });
}

function mapPbsRemote(row: VdmPbsRemoteRow) {
  return {
    id: row.id,
    name: row.name,
    server: row.server,
    port: row.port,
    datastore: row.datastore,
    namespace: row.namespace ?? "",
    authId: row.auth_id,
    fingerprint: row.fingerprint ?? "",
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function getPbsRemoteRow(id: unknown): VdmPbsRemoteRow {
  const row = db.prepare("SELECT * FROM vdm_pbs_remotes WHERE id = ?").get(Number(id)) as VdmPbsRemoteRow | undefined;
  if (!row) throw pbsFail(404, "PBS remote not found");
  return row;
}

function storedPbsRemote(row: VdmPbsRemoteRow): StoredPbsRemote {
  return { ...row, secret: decryptSecret(row.secret) };
}

function pbsConnectionOf(row: VdmPbsRemoteRow) {
  return pbsConnectionFromStored(storedPbsRemote(row));
}

function pbsActorHeaders(username: string | undefined): Record<string, string> {
  return { "x-auxinux-actor": username ?? "vdm" };
}

const pbsClientStatusCache = new Map<string, { at: number; status: PbsClientStatus }>();

async function getPbsClientStatus(node: VdmNodeRow, fresh = false): Promise<PbsClientStatus> {
  const base = { node: node.name, displayName: node.display_name ?? node.name };
  if (node.status !== "online") return { ...base, online: false, supported: false, installed: false, version: null, error: "Node offline" };
  const cached = pbsClientStatusCache.get(node.name);
  if (!fresh && cached && Date.now() - cached.at < PBS_CLIENT_STATUS_TTL_MS) return cached.status;
  let status: PbsClientStatus;
  try {
    const r = await fetchNode<{ installed: boolean; version: string | null }>(node, "/api/internal/pbs/status", { timeoutMs: 15_000 });
    status = { ...base, online: true, supported: true, installed: !!r.installed, version: r.version ?? null };
  } catch (error) {
    const tooOld = error instanceof NodeRequestError && error.statusCode === 404;
    status = {
      ...base, online: true, supported: !tooOld, installed: false, version: null,
      error: tooOld ? "Virtua on this node is too old for PBS from VDM: update it" : error instanceof Error ? error.message : "Status unavailable",
    };
  }
  pbsClientStatusCache.set(node.name, { at: Date.now(), status });
  return status;
}

/** A node able to talk to PBS: the requested one, else the first online node with the client. */
async function pickPbsClientNode(preferred?: string): Promise<VdmNodeRow> {
  if (preferred) {
    const node = getEnabledNode(preferred);
    const status = await getPbsClientStatus(node);
    if (!status.installed) throw pbsFail(409, `proxmox-backup-client is not available on ${node.name}${status.error ? ` (${status.error})` : ""}`);
    return node;
  }
  const nodes = db.prepare("SELECT * FROM vdm_nodes WHERE enabled = 1 AND status = 'online' ORDER BY name").all() as VdmNodeRow[];
  for (const node of nodes) {
    if ((await getPbsClientStatus(node)).installed) return node;
  }
  throw pbsFail(409, "No online node has proxmox-backup-client installed. Install it on a node in Backups → Proxmox Backup Server.");
}

async function ensurePbsClientOn(node: VdmNodeRow): Promise<void> {
  const status = await getPbsClientStatus(node, true);
  if (!status.installed) throw new Error(`proxmox-backup-client is not available on ${node.name}${status.error ? ` (${status.error})` : ""}`);
}

/**
 * Mirror a node task into a VDM task until it ends. Progress is mapped into
 * [from, to]; a node that stays unreachable past the grace period fails the
 * VDM task (the node-side task may still finish on its own).
 */
async function followNodePbsTask(node: VdmNodeRow, nodeTaskId: string, vdmTaskId: string, from: number, to: number): Promise<{ detail?: string; notes: string[] }> {
  const deadline = Date.now() + PBS_TASK_TIMEOUT_MS;
  let unreachableSince: number | null = null;
  while (Date.now() < deadline) {
    let status: NodeTaskStatus;
    try {
      status = await fetchNode<NodeTaskStatus>(node, `/api/internal/tasks/${encodeURIComponent(nodeTaskId)}`, { timeoutMs: 15_000 });
      unreachableSince = null;
    } catch (error) {
      if (error instanceof NodeRequestError && error.statusCode === 404) throw new Error(`Node ${node.name} no longer knows task ${nodeTaskId} (node restarted?)`);
      unreachableSince ??= Date.now();
      if (Date.now() - unreachableSince > PBS_POLL_GRACE_MS) throw new Error(`Node ${node.name} unreachable for ${PBS_POLL_GRACE_MS / 60_000} min: ${error instanceof Error ? error.message : "network error"}`);
      await new Promise((r) => setTimeout(r, PBS_POLL_MS));
      continue;
    }
    if (status.status === "completed") return { detail: status.detail, notes: extractTaskNotes(status.activityLog) };
    if (status.status === "failed") throw new Error(status.error || status.message || `Task failed on ${node.name}`);
    updateTask(vdmTaskId, "running", scaleProgress(status.progressPercent, from, to), status.message ?? `Running on ${node.name}`);
    await new Promise((r) => setTimeout(r, PBS_POLL_MS));
  }
  throw new Error(`Timed out following task ${nodeTaskId} on ${node.name}`);
}

/** Run a PBS backup inside an existing VDM task; never throws (the task records failures). */
async function runVdmPbsBackup(
  taskId: string,
  remote: VdmPbsRemoteRow,
  node: VdmNodeRow,
  kind: PbsGuestKind,
  name: string,
  keep: PbsKeepInput,
  actor: string | undefined,
): Promise<{ ok: boolean; error?: string }> {
  try {
    updateTask(taskId, "running", 3, `Checking proxmox-backup-client on ${node.name}...`);
    await ensurePbsClientOn(node);
    updateTask(taskId, "running", 5, "Starting backup on node...");
    const nodeTask = await fetchNode<{ id: string }>(node, "/api/internal/pbs/backup", {
      method: "POST",
      timeoutMs: 60_000,
      headers: pbsActorHeaders(actor),
      body: JSON.stringify({ connection: pbsConnectionOf(remote), remoteName: remote.name, resourceType: kind, name, keep }),
    });
    const result = await followNodePbsTask(node, nodeTask.id, taskId, 5, 99);
    updateTask(taskId, "completed", 100, "Backed up to PBS", undefined, {
      remote: remote.name, node: node.name, snapshot: result.detail, warnings: result.notes, nodeTaskId: nodeTask.id,
    });
    return { ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : "PBS backup failed";
    updateTask(taskId, "failed", 0, undefined, message);
    return { ok: false, error: message };
  }
}

function createPbsBackupTask(remote: VdmPbsRemoteRow, node: VdmNodeRow, kind: PbsGuestKind, name: string, createdBy: string | undefined) {
  return createTask({
    kind: "pbs-backup",
    label: `Back up ${kind === "vm" ? "VM" : "LXC"} ${name} to PBS ${remote.name}`,
    sourceNode: node.name,
    resourceType: kind,
    resourceName: name,
    createdBy,
  });
}

// ── Client status / install ────────────────────────────────────────────────

app.get("/api/vdm/pbs/nodes", async (req, reply) => {
  requireAdmin(req, reply);
  const nodes = db.prepare("SELECT * FROM vdm_nodes WHERE enabled = 1 ORDER BY name").all() as VdmNodeRow[];
  const fresh = (req.query as { refresh?: string }).refresh === "1";
  return Promise.all(nodes.map((node) => getPbsClientStatus(node, fresh)));
});

app.post("/api/vdm/pbs/nodes/:node/install-client", async (req, reply) => {
  requireAdmin(req, reply);
  const node = getEnabledNode((req.params as { node: string }).node);
  const task = createTask({ kind: "pbs-client-install", label: `Install proxmox-backup-client on ${node.name}`, targetNode: node.name, createdBy: req.session.username });
  const actor = req.session.username;
  void (async () => {
    try {
      updateTask(task.id, "running", 10, "Installing proxmox-backup-client (apt)...");
      const result = await fetchNode<{ installed: boolean; version: string }>(node, "/api/internal/pbs/install-client", {
        method: "POST", timeoutMs: PBS_INSTALL_TIMEOUT_MS, headers: pbsActorHeaders(actor), body: JSON.stringify({}),
      });
      updateTask(task.id, "completed", 100, `proxmox-backup-client ${result.version} installed`, undefined, result);
    } catch (error) {
      updateTask(task.id, "failed", 0, undefined, error instanceof Error ? error.message : "Installation failed");
    } finally {
      pbsClientStatusCache.delete(node.name);
    }
  })();
  return reply.status(202).send(mapTaskRow(task));
});

// ── Remotes ────────────────────────────────────────────────────────────────

app.get("/api/vdm/pbs/remotes", async (req, reply) => {
  requireAdmin(req, reply);
  return (db.prepare("SELECT * FROM vdm_pbs_remotes ORDER BY name").all() as VdmPbsRemoteRow[]).map(mapPbsRemote);
});

app.post("/api/vdm/pbs/test", async (req, reply) => {
  requireAdmin(req, reply);
  const body = (req.body as Record<string, unknown> | undefined) ?? {};
  const existing = body.id !== undefined && body.id !== null && body.id !== "" ? storedPbsRemote(getPbsRemoteRow(body.id)) : undefined;
  const connection = pbsConnectionFromBody(body, existing);
  const node = await pickPbsClientNode(typeof body.node === "string" && body.node ? body.node : undefined);
  const result = await fetchNode<{ ok: boolean; error?: string; fingerprint?: string; snapshotCount?: number }>(node, "/api/internal/pbs/test", {
    method: "POST", timeoutMs: PBS_LIST_TIMEOUT_MS, body: JSON.stringify({ connection }),
  });
  return { ...result, node: node.name };
});

app.post("/api/vdm/pbs/remotes", async (req, reply) => {
  requireAdmin(req, reply);
  const body = (req.body as Record<string, unknown> | undefined) ?? {};
  const name = String(body.name ?? "").trim();
  if (!PBS_REMOTE_NAME_RE.test(name)) return reply.status(400).send({ error: "Invalid remote name" });
  const conn = pbsConnectionFromBody(body);
  if (db.prepare("SELECT 1 FROM vdm_pbs_remotes WHERE name = ?").get(name)) return reply.status(409).send({ error: "A PBS remote with this name already exists" });
  const result = db.prepare(`
    INSERT INTO vdm_pbs_remotes (name, server, port, datastore, namespace, auth_id, secret, fingerprint)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(name, conn.server, conn.port, conn.datastore, conn.namespace ?? null, conn.authId, encryptSecret(conn.secret), conn.fingerprint ?? null);
  recordVdmLog(db, "info", "vdm", "backup", `PBS remote ${name} added (${conn.authId}@${conn.server}:${conn.datastore}) by ${req.session.username ?? "?"}`);
  return reply.status(201).send(mapPbsRemote(getPbsRemoteRow(result.lastInsertRowid)));
});

app.put("/api/vdm/pbs/remotes/:id", async (req, reply) => {
  requireAdmin(req, reply);
  const row = getPbsRemoteRow((req.params as { id: string }).id);
  const conn = pbsConnectionFromBody((req.body as Record<string, unknown> | undefined) ?? {}, storedPbsRemote(row));
  db.prepare(`
    UPDATE vdm_pbs_remotes SET server = ?, port = ?, datastore = ?, namespace = ?, auth_id = ?, secret = ?, fingerprint = ?, updated_at = datetime('now') WHERE id = ?
  `).run(conn.server, conn.port, conn.datastore, conn.namespace ?? null, conn.authId, encryptSecret(conn.secret), conn.fingerprint ?? null, row.id);
  recordVdmLog(db, "info", "vdm", "backup", `PBS remote ${row.name} updated by ${req.session.username ?? "?"}`);
  return mapPbsRemote(getPbsRemoteRow(row.id));
});

// Pin the certificate fingerprint a failed test/listing reported (self-signed PBS).
app.post("/api/vdm/pbs/remotes/:id/trust-fingerprint", async (req, reply) => {
  requireAdmin(req, reply);
  const row = getPbsRemoteRow((req.params as { id: string }).id);
  const fingerprint = String(((req.body ?? {}) as { fingerprint?: unknown }).fingerprint ?? "").trim();
  if (!fingerprint) return reply.status(400).send({ error: "fingerprint is required" });
  const conn = pbsConnectionFromBody({ fingerprint }, storedPbsRemote(row));
  db.prepare("UPDATE vdm_pbs_remotes SET fingerprint = ?, updated_at = datetime('now') WHERE id = ?").run(conn.fingerprint ?? null, row.id);
  recordVdmLog(db, "info", "vdm", "backup", `PBS remote ${row.name}: certificate ${conn.fingerprint} trusted by ${req.session.username ?? "?"}`);
  return mapPbsRemote(getPbsRemoteRow(row.id));
});

app.delete("/api/vdm/pbs/remotes/:id", async (req, reply) => {
  requireAdmin(req, reply);
  const row = getPbsRemoteRow((req.params as { id: string }).id);
  db.prepare("DELETE FROM vdm_pbs_remotes WHERE id = ?").run(row.id);
  recordVdmLog(db, "info", "vdm", "backup", `PBS remote ${row.name} removed by ${req.session.username ?? "?"}`);
  return { ok: true };
});

// ── Snapshots / inspect ────────────────────────────────────────────────────

app.get("/api/vdm/pbs/remotes/:id/snapshots", async (req, reply) => {
  requireAdmin(req, reply);
  const row = getPbsRemoteRow((req.params as { id: string }).id);
  const node = await pickPbsClientNode((req.query as { node?: string }).node || undefined);
  const result = await fetchNode<{ ok: boolean; error?: string; code?: string; fingerprint?: string; snapshots: unknown[] }>(node, "/api/internal/pbs/snapshots", {
    method: "POST", timeoutMs: PBS_LIST_TIMEOUT_MS, body: JSON.stringify({ connection: pbsConnectionOf(row) }),
  });
  if (!result.ok) return reply.status(502).send({ error: result.error, code: result.code, fingerprint: result.fingerprint, node: node.name });
  return { node: node.name, snapshots: result.snapshots };
});

app.get("/api/vdm/pbs/remotes/:id/inspect", async (req, reply) => {
  requireAdmin(req, reply);
  const row = getPbsRemoteRow((req.params as { id: string }).id);
  const { snapshot, node: preferred } = req.query as { snapshot?: string; node?: string };
  if (!snapshot) return reply.status(400).send({ error: "snapshot is required" });
  const node = await pickPbsClientNode(preferred || undefined);
  return fetchNode(node, "/api/internal/pbs/inspect", {
    method: "POST", timeoutMs: PBS_LIST_TIMEOUT_MS, body: JSON.stringify({ connection: pbsConnectionOf(row), snapshot }),
  });
});

// ── Backup / restore ───────────────────────────────────────────────────────

app.post("/api/vdm/pbs/remotes/:id/backup", async (req, reply) => {
  requireAdmin(req, reply);
  const remote = getPbsRemoteRow((req.params as { id: string }).id);
  const body = (req.body as Record<string, unknown> | undefined) ?? {};
  const kind = body.resourceType === "vm" || body.resourceType === "lxc" ? body.resourceType : null;
  const name = String(body.name ?? "").trim();
  if (!kind || !PBS_GUEST_NAME_RE.test(name)) return reply.status(400).send({ error: "resourceType (vm|lxc) and a valid name are required" });
  const node = getEnabledNode(String(body.node ?? ""));
  const keep = readPbsKeep(body);
  const task = createPbsBackupTask(remote, node, kind, name, req.session.username);
  void runVdmPbsBackup(task.id, remote, node, kind, name, keep, req.session.username);
  return reply.status(202).send(mapTaskRow(task));
});

app.post("/api/vdm/pbs/remotes/:id/restore", async (req, reply) => {
  requireAdmin(req, reply);
  const remote = getPbsRemoteRow((req.params as { id: string }).id);
  const parsed = VdmPbsRestoreRequestSchema.safeParse(req.body ?? {});
  if (!parsed.success) return reply.status(400).send({ error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") });
  const { targetNode: targetName, ...restore } = parsed.data;
  const kind: PbsGuestKind | null = restore.snapshot.startsWith("vm/") ? "vm" : restore.snapshot.startsWith("ct/") ? "lxc" : null;
  if (!kind) return reply.status(400).send({ error: "Invalid PBS snapshot" });
  if (!PBS_GUEST_NAME_RE.test(restore.name)) return reply.status(400).send({ error: "Invalid restore name" });
  if (kind === "vm" && !restore.storagePool) return reply.status(400).send({ error: "Storage pool is required" });
  const node = getEnabledNode(targetName);
  const task = createTask({
    kind: "pbs-restore",
    label: `Restore ${restore.snapshot} from PBS ${remote.name} on ${node.name}`,
    targetNode: node.name,
    resourceType: kind,
    resourceName: restore.name,
    createdBy: req.session.username,
  });
  const actor = req.session.username;
  void (async () => {
    try {
      updateTask(task.id, "running", 3, `Checking proxmox-backup-client on ${node.name}...`);
      await ensurePbsClientOn(node);
      updateTask(task.id, "running", 5, "Starting restore on node...");
      const nodeTask = await fetchNode<{ id: string }>(node, "/api/internal/pbs/restore", {
        method: "POST",
        timeoutMs: 60_000,
        headers: pbsActorHeaders(actor),
        body: JSON.stringify({ ...restore, connection: pbsConnectionOf(remote), remoteName: remote.name }),
      });
      const result = await followNodePbsTask(node, nodeTask.id, task.id, 5, 95);
      updateTask(task.id, "running", 97, "Validating restored resource...");
      await validateRestoredResource(node, kind, restore.name);
      updateTask(task.id, "completed", 100, kind === "vm" ? "VM restored from PBS" : "Container restored from PBS", undefined, {
        remote: remote.name, snapshot: restore.snapshot, node: node.name, name: restore.name, warnings: result.notes, nodeTaskId: nodeTask.id,
      });
    } catch (error) {
      updateTask(task.id, "failed", 0, undefined, error instanceof Error ? error.message : "PBS restore failed");
    }
  })();
  return reply.status(202).send(mapTaskRow(task));
});

// ── Scheduled jobs ─────────────────────────────────────────────────────────

function mapPbsJob(row: VdmPbsJobRow) {
  let targets: VdmPbsJobTargets = { all: [], guests: [] };
  try { targets = JSON.parse(row.targets) as VdmPbsJobTargets; } catch { /* corrupt row: show empty */ }
  return {
    id: row.id,
    name: row.name,
    remoteId: row.remote_id,
    targets,
    days: row.days,
    time: row.time,
    keepLast: row.keep_last ?? undefined,
    keepDaily: row.keep_daily ?? undefined,
    keepWeekly: row.keep_weekly ?? undefined,
    keepMonthly: row.keep_monthly ?? undefined,
    enabled: !!row.enabled,
    running: vdmPbsJobsRunning.has(row.id),
    lastRunAt: row.last_run_at,
    lastStatus: row.last_status,
    lastMessage: row.last_message,
    createdBy: row.created_by,
  };
}

function getPbsJobRow(id: unknown): VdmPbsJobRow {
  const row = db.prepare("SELECT * FROM vdm_pbs_jobs WHERE id = ?").get(Number(id)) as VdmPbsJobRow | undefined;
  if (!row) throw pbsFail(404, "Job not found");
  return row;
}

function pbsJobValues(body: unknown): PbsJobValues {
  const v = parsePbsJobBody((body ?? {}) as Record<string, unknown>);
  getPbsRemoteRow(v.remoteId);
  return v;
}

const vdmPbsJobsRunning = new Set<number>();

/** Guests a job covers right now; enabled nodes that cannot be listed are reported as skipped. */
async function resolveVdmPbsJobGuests(targets: VdmPbsJobTargets): Promise<{ guests: PbsGuestRef[]; skippedNodes: string[] }> {
  const inventory: PbsGuestRef[] = [];
  const skippedNodes: string[] = [];
  if (targets.all.length > 0) {
    const nodes = db.prepare("SELECT * FROM vdm_nodes WHERE enabled = 1 ORDER BY name").all() as VdmNodeRow[];
    for (const node of nodes) {
      if (node.status !== "online") { skippedNodes.push(node.name); continue; }
      try {
        for (const kind of targets.all) {
          const list = await fetchNode<Array<{ name?: unknown }>>(node, kind === "vm" ? "/api/internal/vms" : "/api/internal/lxc", { timeoutMs: 30_000 });
          for (const g of list) if (typeof g.name === "string" && PBS_GUEST_NAME_RE.test(g.name)) inventory.push({ node: node.name, kind, name: g.name });
        }
      } catch {
        skippedNodes.push(node.name);
      }
    }
  }
  return { guests: resolvePbsJobGuests(targets, inventory), skippedNodes };
}

async function runVdmPbsJob(job: VdmPbsJobRow, actor: string): Promise<void> {
  if (vdmPbsJobsRunning.has(job.id)) return;
  vdmPbsJobsRunning.add(job.id);
  db.prepare("UPDATE vdm_pbs_jobs SET last_run_at = ?, last_status = 'running', last_message = NULL WHERE id = ?").run(new Date().toISOString(), job.id);
  try {
    const remote = getPbsRemoteRow(job.remote_id);
    const targets = parsePbsJobTargets(JSON.parse(job.targets));
    const keep: PbsKeepInput = {
      keepLast: job.keep_last ?? undefined,
      keepDaily: job.keep_daily ?? undefined,
      keepWeekly: job.keep_weekly ?? undefined,
      keepMonthly: job.keep_monthly ?? undefined,
    };
    const { guests, skippedNodes } = await resolveVdmPbsJobGuests(targets);
    const failed: string[] = [];
    // One guest at a time across the whole datacenter: parallel full-image
    // reads would saturate disks and the PBS ingest.
    for (const g of guests) {
      const label = `${g.node}/${g.name}`;
      const node = getNode(g.node);
      if (!node || !node.enabled) { failed.push(`${label}: node not found or disabled`); continue; }
      let task: VdmTaskRow;
      try {
        task = createPbsBackupTask(remote, node, g.kind, g.name, actor);
      } catch (error) {
        failed.push(`${label}: ${error instanceof Error ? error.message : "could not start"}`);
        continue;
      }
      const r = await runVdmPbsBackup(task.id, remote, node, g.kind, g.name, keep, actor);
      if (!r.ok) failed.push(`${label}: ${r.error ?? "failed"}`);
    }
    const summary = summarizePbsJobRun(guests.length, failed, skippedNodes);
    db.prepare("UPDATE vdm_pbs_jobs SET last_status = ?, last_message = ? WHERE id = ?").run(summary.status, summary.message, job.id);
    recordVdmLog(db, summary.status === "ok" ? "info" : summary.status === "partial" ? "warn" : "error", "vdm", "backup", `PBS job ${job.name}: ${summary.message}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Job failed";
    db.prepare("UPDATE vdm_pbs_jobs SET last_status = 'failed', last_message = ? WHERE id = ?").run(message.slice(0, 2000), job.id);
    recordVdmLog(db, "error", "vdm", "backup", `PBS job ${job.name}: ${message}`);
  } finally {
    vdmPbsJobsRunning.delete(job.id);
  }
}

app.get("/api/vdm/pbs/jobs", async (req, reply) => {
  requireAdmin(req, reply);
  return (db.prepare("SELECT * FROM vdm_pbs_jobs ORDER BY name").all() as VdmPbsJobRow[]).map(mapPbsJob);
});

app.post("/api/vdm/pbs/jobs", async (req, reply) => {
  requireAdmin(req, reply);
  const v = pbsJobValues(req.body);
  const result = db.prepare(`
    INSERT INTO vdm_pbs_jobs (name, remote_id, targets, days, time, keep_last, keep_daily, keep_weekly, keep_monthly, enabled, created_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(v.name, v.remoteId, JSON.stringify(v.targets), v.days, v.time, v.keep.keepLast ?? null, v.keep.keepDaily ?? null, v.keep.keepWeekly ?? null, v.keep.keepMonthly ?? null, v.enabled ? 1 : 0, req.session.username ?? null);
  return reply.status(201).send(mapPbsJob(getPbsJobRow(result.lastInsertRowid)));
});

app.put("/api/vdm/pbs/jobs/:id", async (req, reply) => {
  requireAdmin(req, reply);
  const row = getPbsJobRow((req.params as { id: string }).id);
  const v = pbsJobValues(req.body);
  db.prepare(`
    UPDATE vdm_pbs_jobs SET name = ?, remote_id = ?, targets = ?, days = ?, time = ?, keep_last = ?, keep_daily = ?, keep_weekly = ?, keep_monthly = ?, enabled = ?
    WHERE id = ?
  `).run(v.name, v.remoteId, JSON.stringify(v.targets), v.days, v.time, v.keep.keepLast ?? null, v.keep.keepDaily ?? null, v.keep.keepWeekly ?? null, v.keep.keepMonthly ?? null, v.enabled ? 1 : 0, row.id);
  return mapPbsJob(getPbsJobRow(row.id));
});

app.delete("/api/vdm/pbs/jobs/:id", async (req, reply) => {
  requireAdmin(req, reply);
  const row = getPbsJobRow((req.params as { id: string }).id);
  db.prepare("DELETE FROM vdm_pbs_jobs WHERE id = ?").run(row.id);
  return { ok: true };
});

app.post("/api/vdm/pbs/jobs/:id/run", async (req, reply) => {
  requireAdmin(req, reply);
  const row = getPbsJobRow((req.params as { id: string }).id);
  if (vdmPbsJobsRunning.has(row.id)) return reply.status(409).send({ error: "This job is already running" });
  void runVdmPbsJob(row, req.session.username ?? "admin");
  return reply.status(202).send({ ok: true });
});

// A job cut short by a VDM restart must not stay "running" forever.
if (IS_ACTIVE) db.prepare("UPDATE vdm_pbs_jobs SET last_status = 'failed', last_message = 'Interrupted (VDM restarted)' WHERE last_status = 'running'").run();

// Scheduler tick (VDM-local time). A slot missed while VDM was down runs once
// when it comes back the same day.
setInterval(() => {
  if (INSTANCE_ROLE !== "active") return;
  try {
    const now = new Date();
    for (const job of db.prepare("SELECT * FROM vdm_pbs_jobs WHERE enabled = 1").all() as VdmPbsJobRow[]) {
      if (isPbsJobDue(job, now) && !vdmPbsJobsRunning.has(job.id)) void runVdmPbsJob(job, "scheduler");
    }
  } catch (error) {
    app.log.error({ err: error }, "[pbs-jobs] scheduler tick failed");
  }
}, 30_000).unref();

// ═══════════════════════════════════════════════════════════════════════════
// TASKS
// ═══════════════════════════════════════════════════════════════════════════

const TASK_VALID_STATUSES = new Set(["pending", "running", "completed", "completed-with-warning", "failed", "cancelled", "recovery-required"]);

app.get("/api/vdm/tasks", async (req, reply) => {
  requireAuth(req, reply);
  const { limit: rawLimit = 50, status } = req.query as { limit?: number | string; status?: string };
  const limit = Math.max(1, Math.min(500, Number.parseInt(String(rawLimit), 10) || 50));
  if (status && !TASK_VALID_STATUSES.has(status)) return reply.status(400).send({ error: `Invalid status. Allowed: ${[...TASK_VALID_STATUSES].join(", ")}` });
  const rows = db.prepare(`
    SELECT * FROM vdm_tasks ${status ? "WHERE status = ?" : ""} ORDER BY created_at DESC LIMIT ?
  `).all(...(status ? [status, limit] : [limit])) as VdmTaskRow[];
  return rows.map(mapTaskRow);
});

// Cheap badge counter: the list endpoint is capped by `limit`, so counting its
// rows client-side can never report more than that cap.
//
// `lastFinishedAt` is the UI's completion signal. Resource creation/deletion is
// asynchronous (202 + task), so the client cannot refresh its lists at submit
// time — the resource does not exist yet. Polling this single timestamp lets it
// refresh exactly when some task actually reached a terminal state.
app.get("/api/vdm/tasks/active-count", async (req, reply) => {
  requireAuth(req, reply);
  const row = db.prepare("SELECT COUNT(*) AS count FROM vdm_tasks WHERE status IN ('pending', 'running')").get() as { count: number };
  const finished = db.prepare("SELECT MAX(finished_at) AS last FROM vdm_tasks WHERE finished_at IS NOT NULL").get() as { last: string | null };
  return { count: row.count, lastFinishedAt: finished.last ?? null };
});

app.get("/api/vdm/tasks/:id", async (req, reply) => {
  requireAuth(req, reply);
  const { id } = req.params as { id: string };
  const row = db.prepare("SELECT * FROM vdm_tasks WHERE id = ?").get(id) as VdmTaskRow | undefined;
  if (!row) return reply.status(404).send({ error: "Task not found" });
  return mapTaskRow(row);
});

app.post("/api/vdm/tasks/:id/resolve", async (req, reply) => {
  requireAdmin(req, reply);
  const { id } = req.params as { id: string };
  const row = db.prepare("SELECT * FROM vdm_tasks WHERE id = ?").get(id) as VdmTaskRow | undefined;
  if (!row) return reply.status(404).send({ error: "Task not found" });
  if (row.status !== "recovery-required") return reply.status(409).send({ error: "Task does not require recovery" });
  const { resolution, message } = (req.body ?? {}) as { resolution?: string; message?: string };
  if (resolution !== "completed" && resolution !== "failed") return reply.status(400).send({ error: "resolution must be completed or failed" });
  updateTask(id, resolution, resolution === "completed" ? 100 : 0, message ?? `Manually resolved as ${resolution}`, resolution === "failed" ? (message ?? "Interrupted task failed") : undefined);
  return mapTaskRow(db.prepare("SELECT * FROM vdm_tasks WHERE id = ?").get(id) as VdmTaskRow);
});

// ═══════════════════════════════════════════════════════════════════════════
// LOGS (operational log, LOGS page)
// ═══════════════════════════════════════════════════════════════════════════

const LOG_LEVELS = new Set(["warn", "error", "info"]);
const LOG_CATEGORIES = new Set(["storage", "backup", "migration", "nodes", "system"]);

function getLogSettings(): VdmLogSettings {
  return parseLogSettings(getSetting(db, LOG_SETTINGS_KEY));
}

// GET /api/vdm/logs?level=&category=&source=&since=&limit=
app.get("/api/vdm/logs", async (req, reply) => {
  requireAuth(req, reply);
  const query = req.query as { level?: string; category?: string; source?: string; since?: string; limit?: string };
  const clauses: string[] = [];
  const args: unknown[] = [];
  if (query.level && LOG_LEVELS.has(query.level)) { clauses.push("level = ?"); args.push(query.level); }
  if (query.category && LOG_CATEGORIES.has(query.category)) { clauses.push("category = ?"); args.push(query.category); }
  if (query.source) { clauses.push("source = ?"); args.push(query.source); }
  if (query.since && /^\d{4}-\d{2}-\d{2}T/.test(query.since)) { clauses.push("ts >= ?"); args.push(query.since); }
  const limit = Math.max(1, Math.min(1000, Number.parseInt(query.limit ?? "200", 10) || 200));
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = db.prepare(`SELECT id, ts, level, source, category, message, meta FROM vdm_logs ${where} ORDER BY ts DESC, id DESC LIMIT ?`).all(...args, limit) as Array<{ id: number; ts: string; level: string; source: string; category: string; message: string; meta: string | null }>;
  return rows.map((r) => ({ ...r, meta: r.meta ? JSON.parse(r.meta) : undefined }));
});

// GET/PUT config LOGS (admin) — persistée dans vdm_settings
app.get("/api/vdm/logs/config", async (req, reply) => {
  requireAdmin(req, reply);
  return parseLogSettings(getSetting(db, LOG_SETTINGS_KEY));
});

app.put("/api/vdm/logs/config", async (req, reply) => {
  requireAdmin(req, reply);
  const body = (req.body ?? {}) as { enabled?: unknown; minLevel?: unknown; retentionDays?: unknown; categories?: unknown };
  const current = parseLogSettings(getSetting(db, LOG_SETTINGS_KEY));
  const minLevel = typeof body.minLevel === "string" && LOG_LEVELS.has(body.minLevel) ? body.minLevel as VdmLogLevel : current.minLevel;
  const retentionDays = Number.isFinite(body.retentionDays) ? Math.max(1, Math.min(365, Math.trunc(body.retentionDays as number))) : current.retentionDays;
  const categories = Array.isArray(body.categories)
    ? (body.categories as string[]).filter((c) => LOG_CATEGORIES.has(c)) as VdmLogCategory[]
    : current.categories;
  const next: VdmLogSettings = {
    enabled: typeof body.enabled === "boolean" ? body.enabled : current.enabled,
    minLevel,
    retentionDays,
    categories: categories.length ? categories : current.categories,
  };
  setSetting(db, LOG_SETTINGS_KEY, serializeLogSettings(next));
  return next;
});

// DELETE /api/vdm/logs — vide le journal (admin)
app.delete("/api/vdm/logs", async (req, reply) => {
  requireAdmin(req, reply);
  db.prepare("DELETE FROM vdm_logs").run();
  return { ok: true };
});

// Poll node local logs (warn/error) and merge them into the central log.
// Dedupe via unique index (source, ts, message) so re-polls are idempotent.
const NODE_LOG_POLL_MS = 60_000;
async function pollNodeLogs(): Promise<void> {
  const settings = parseLogSettings(getSetting(db, LOG_SETTINGS_KEY));
  if (!settings.enabled) return;
  const nodes = db.prepare("SELECT * FROM vdm_nodes WHERE enabled = 1 AND status = 'online'").all() as VdmNodeRow[];
  const since = new Date(Date.now() - 5 * 60_000).toISOString();
  await Promise.allSettled(nodes.map(async (node) => {
    const entries = await fetchNode<Array<{ ts: string; level: string; category: string; message: string }>>(node, `/api/internal/logs/recent?since=${encodeURIComponent(since)}`, { timeoutMs: 15_000 });
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      if (!entry || typeof entry.ts !== "string" || typeof entry.message !== "string") continue;
      if (entry.level !== "warn" && entry.level !== "error") continue;
      if (!LOG_CATEGORIES.has(entry.category)) continue;
      recordVdmLog(db, entry.level, node.name, entry.category as VdmLogCategory, entry.message, entry);
    }
  }));
}
let nodeLogPollRunning = false;
setInterval(() => {
  if (nodeLogPollRunning || !IS_ACTIVE) return;
  nodeLogPollRunning = true;
  pollNodeLogs().catch(() => {}).finally(() => { nodeLogPollRunning = false; });
}, NODE_LOG_POLL_MS).unref();

// Retention purge (hourly) — uses the configured retentionDays.
setInterval(() => {
  const settings = parseLogSettings(getSetting(db, LOG_SETTINGS_KEY));
  if (IS_ACTIVE) purgeOldLogs(db, settings.retentionDays);
}, 60 * 60_000).unref();

// ═══════════════════════════════════════════════════════════════════════════
// SETTINGS
// ═══════════════════════════════════════════════════════════════════════════

app.get("/api/vdm/settings", async (req, reply) => {
  requireAdmin(req, reply);
  const rows = db.prepare("SELECT key, value FROM vdm_settings").all() as Array<{ key: string; value: string }>;
  return Object.fromEntries(rows.map((r) => [r.key, r.key === "allowSelfSigned" ? r.value === "true" : r.value]));
});

app.put("/api/vdm/settings", async (req, reply) => {
  requireAdmin(req, reply);
  const settings = req.body as Record<string, unknown>;
  const allowed = new Set(["vdmName", "allowSelfSigned"]);
  const stmt = db.prepare("INSERT OR REPLACE INTO vdm_settings (key, value) VALUES (?, ?)");
  for (const [key, value] of Object.entries(settings)) {
    if (!allowed.has(key)) return reply.status(400).send({ error: `Unknown setting: ${key}` });
    stmt.run(key, String(value));
  }
  return { ok: true };
});

// LOGS config via le canal settings générique (UI Settings → section LOGS)
app.put("/api/vdm/logs-config", async (req, reply) => {
  requireAdmin(req, reply);
  const body = (req.body ?? {}) as Record<string, unknown>;
  for (const [key, value] of Object.entries(body)) {
    if (!key.startsWith("logs")) return reply.status(400).send({ error: `Unknown setting: ${key}` });
    setSetting(db, key, typeof value === "boolean" ? (value ? "true" : "false") : String(value));
  }
  return { ok: true };
});

app.get("/api/vdm/ha", async (req, reply) => {
  requireAdmin(req, reply);
  const configuredNode = getSetting(db, "haControlNode");
  const node = configuredNode ? getNode(configuredNode) : db.prepare("SELECT * FROM vdm_nodes WHERE enabled = 1 ORDER BY id LIMIT 1").get() as VdmNodeRow | undefined;
  if (!node) return { enabled: false, available: false, controlNode: null, sharedPath: getSetting(db, "haSharedPath"), error: "No enabled control node" };
  try {
    const status = await fetchNode<{ enabled: boolean; output: string }>(node, "/api/internal/vdm-ha");
    return { ...status, available: true, controlNode: node.name, sharedPath: getSetting(db, "haSharedPath") };
  } catch (error) {
    return { enabled: false, available: false, controlNode: node.name, sharedPath: getSetting(db, "haSharedPath"), error: error instanceof Error ? error.message : "HA status unavailable" };
  }
});

app.put("/api/vdm/ha", async (req, reply) => {
  requireAdmin(req, reply);
  const body = (req.body ?? {}) as { enabled?: unknown; controlNode?: unknown; sharedPath?: unknown };
  if (typeof body.enabled !== "boolean") return reply.status(400).send({ error: "enabled must be boolean" });
  const controlNode = typeof body.controlNode === "string" ? body.controlNode.trim() : (getSetting(db, "haControlNode") || "");
  const sharedPath = typeof body.sharedPath === "string" ? body.sharedPath.trim() : (getSetting(db, "haSharedPath") || "");
  const node = getNode(controlNode);
  if (!node || !node.enabled) return reply.status(400).send({ error: "An enabled control node is required" });
  if (body.enabled && (!sharedPath.startsWith("/") || sharedPath.includes("..") || /\s/.test(sharedPath))) {
    return reply.status(400).send({ error: "A safe absolute cluster storage path is required" });
  }
  try {
    const result = await fetchNode<{ ok: boolean; enabled: boolean; output: string }>(node, "/api/internal/vdm-ha", {
      method: "PUT",
      timeoutMs: 15 * 60_000,
      body: JSON.stringify({ enabled: body.enabled, sharedPath }),
    });
    setSetting(db, "haControlNode", node.name);
    if (sharedPath) setSetting(db, "haSharedPath", sharedPath);
    return { ...result, controlNode: node.name, sharedPath };
  } catch (error) {
    return reply.status(409).send({ error: error instanceof Error ? error.message : "HA operation failed" });
  }
});

// User management (admin only)
app.get("/api/vdm/users", async (req, reply) => {
  requireAdmin(req, reply);
  return db.prepare("SELECT id, username, role, display_name AS displayName, created_at AS createdAt FROM vdm_users ORDER BY username ASC").all();
});

app.post("/api/vdm/users", async (req, reply) => {
  requireAdmin(req, reply);
  const { username, password, role = "viewer", displayName } = req.body as { username: string; password: string; role?: string; displayName?: string };
  if (!username) return reply.status(400).send({ error: "username required" });
  const pwCheck = validatePassword(password);
  if (!pwCheck.ok) return reply.status(400).send({ error: pwCheck.error });
  if (!["admin", "viewer"].includes(role)) return reply.status(400).send({ error: "role must be admin or viewer" });
  try {
    const hash = await argon2.hash(password);
    db.prepare("INSERT INTO vdm_users (username, password_hash, role, display_name) VALUES (?, ?, ?, ?)").run(username, hash, role, displayName ?? null);
    return reply.status(201).send({ ok: true });
  } catch {
    return reply.status(409).send({ error: "Username already exists" });
  }
});

app.delete("/api/vdm/users/:id", async (req, reply) => {
  requireAdmin(req, reply);
  const id = Number.parseInt((req.params as { id: string }).id, 10);
  if (!Number.isInteger(id)) return reply.status(400).send({ error: "Invalid user id" });
  if (id === req.session.userId) return reply.status(400).send({ error: "Cannot delete your own account" });
  const victim = db.prepare("SELECT role FROM vdm_users WHERE id = ?").get(id) as { role: string } | undefined;
  if (!victim) return reply.status(404).send({ error: "User not found" });
  // Deleting the last admin would lock every operator out of the cluster with
  // no recovery path short of editing the database by hand.
  if (victim.role === "admin") {
    const admins = (db.prepare("SELECT COUNT(*) AS c FROM vdm_users WHERE role = 'admin'").get() as { c: number }).c;
    if (admins <= 1) return reply.status(400).send({ error: "Cannot delete the last administrator" });
  }
  db.prepare("DELETE FROM vdm_users WHERE id = ?").run(id);
  return { ok: true };
});

// ═══════════════════════════════════════════════════════════════════════════
// VIRTUA DESKTOP CLIENT (/api/desktop/*)
// ═══════════════════════════════════════════════════════════════════════════
registerVdmDesktopApi({
  app,
  db,
  getClientIp: (req) => req.ip,
  enabledNodes: () => db.prepare("SELECT * FROM vdm_nodes WHERE enabled = 1 ORDER BY name ASC").all() as VdmNodeRow[],
  getEnabledNode,
  fetchNode,
  tryFetchNode,
  relayConsoleTicket,
  getWebSessionUser: (req) => req.session?.userId
    ? {
      userId: req.session.userId,
      role: req.session.role === "admin" ? "ADMIN" : "USER",
      username: req.session.username ?? "",
    }
    : null,
  getSetting: (key) => getSetting(db, key),
  setSetting: (key, value) => setSetting(db, key, value),
  log: (level, message) => recordVdmLog(db, level, "vdm", "system", message),
  loginLockedFor: (username, address) => loginGuard.lockedFor(username, address),
  onLoginFailed: (username, address) => recordLoginFailure(username, address, "desktop"),
  onLoginSucceeded: (username, address) => loginGuard.recordSuccess(username, address),
});

// ── SPA Fallback ──────────────────────────────────────────────────────────
app.setNotFoundHandler(async (req, reply) => {
  if (req.url.startsWith("/api/")) return reply.status(404).send({ error: "Not found" });
  if (fs.existsSync(path.join(UI_DIST_DIR, "index.html"))) {
    return reply.sendFile("index.html");
  }
  return reply.status(404).send("VDM UI not built yet. Run: npm run build --workspace=apps/vdm-ui");
});

// ── Console WebSocket relay (browser ↔ VDM ↔ node) ─────────────────────────
const consoleWss = new WebSocketServer({ noServer: true, perMessageDeflate: false });

/**
 * Upstream console socket. wss:// goes through the same pinned TLS connection
 * as the API calls (the certificate is checked before the ticket is sent);
 * it used to be opened with certificate verification disabled.
 */
async function openUpstreamConsole(node: VdmNodeRow, upstreamUrl: string): Promise<WebSocket> {
  const target = new URL(upstreamUrl);
  if (target.protocol !== "wss:") return new WebSocket(upstreamUrl, { perMessageDeflate: false });
  const socket = await connectNodeTls(node, target, AbortSignal.timeout(15_000));
  return new WebSocket(upstreamUrl, {
    perMessageDeflate: false,
    createConnection: (() => socket) as unknown as typeof import("net").createConnection,
  });
}

function bridgeConsole(clientWs: WebSocket, node: VdmNodeRow, ticket: VdmConsoleTicket) {
  const base = node.api_url.replace(/^http/i, "ws").replace(/\/+$/, "");
  const wsPath = ticket.kind === "vnc" ? "/api/ws/vnc" : ticket.kind === "spice" ? "/api/ws/spice" : "/api/ws/term";
  const upstreamUrl = `${base}${wsPath}?ticket=${encodeURIComponent(ticket.nodeTicket)}`;
  let upstream: WebSocket | null = null;
  let closed = false;

  // A client can start sending before the upstream socket is ready. Buffer a
  // bounded amount and drop the connection past it, so a peer that floods a
  // never-connecting relay cannot grow VDM's heap without limit.
  const MAX_PENDING_FRAMES = 64;
  const MAX_PENDING_BYTES = 4 * 1024 * 1024;
  const pending: Array<{ data: WebSocket.RawData; binary: boolean }> = [];
  let pendingBytes = 0;
  let upstreamOpen = false;
  const closeBoth = () => {
    closed = true;
    try { clientWs.close(); } catch { /* */ }
    try { upstream?.close(); } catch { /* */ }
  };

  clientWs.on("message", (data, isBinary) => {
    if (upstreamOpen && upstream?.readyState === WebSocket.OPEN) { upstream.send(data, { binary: isBinary }); return; }
    const size = Buffer.isBuffer(data) ? data.length : Array.isArray(data) ? data.reduce((n, c) => n + c.length, 0) : (data as ArrayBuffer).byteLength;
    pendingBytes += size;
    if (pending.length >= MAX_PENDING_FRAMES || pendingBytes > MAX_PENDING_BYTES) {
      app.log.warn({ node: node.name }, "console relay buffer exceeded before upstream opened");
      closeBoth();
      return;
    }
    pending.push({ data, binary: isBinary });
  });
  clientWs.on("close", closeBoth);
  clientWs.on("error", closeBoth);

  openUpstreamConsole(node, upstreamUrl).then((ws) => {
    upstream = ws;
    if (closed) { try { ws.close(); } catch { /* */ } return; }
    ws.on("open", () => {
      upstreamOpen = true;
      for (const m of pending) { try { ws.send(m.data, { binary: m.binary }); } catch { /* */ } }
      pending.length = 0;
      pendingBytes = 0;
    });
    ws.on("message", (data, isBinary) => { if (clientWs.readyState === WebSocket.OPEN) clientWs.send(data, { binary: isBinary }); });
    ws.on("close", closeBoth);
    ws.on("error", (err) => { app.log.warn({ err: err.message, node: node.name }, "console upstream error"); closeBoth(); });
  }).catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    app.log.warn({ err: message, node: node.name }, "console upstream refused");
    if (err instanceof NodeRequestError && err.failure === "tls") recordVdmLog(db, "error", node.name, "nodes", `Console refused: ${message}`);
    closeBoth();
  });
}

app.server.on("upgrade", (req: IncomingMessage, socket: Socket, head: Buffer) => {
  // Unauthenticated input: a bad URL or a socket error must never crash the VDM.
  socket.on("error", () => { /* client went away */ });
  try {
    routeConsoleUpgrade(req, socket, head);
  } catch (err) {
    app.log.warn({ err }, "rejected websocket upgrade");
    socket.destroy();
  }
});

function routeConsoleUpgrade(req: IncomingMessage, socket: Socket, head: Buffer) {
  const parsed = new URL(req.url ?? "/", "http://localhost");
  if (parsed.pathname !== "/api/vdm/ws/console") { socket.destroy(); return; }
  const ticket = consumeConsoleTicket(parsed.searchParams.get("ticket"));
  if (!ticket) { socket.destroy(); return; }
  const node = getNode(ticket.node);
  if (!node || !node.enabled) { socket.destroy(); return; }
  consoleWss.handleUpgrade(req, socket, head, (clientWs) => bridgeConsole(clientWs, node, ticket));
}

// ── Start ─────────────────────────────────────────────────────────────────
await app.listen({ port: PORT, host: "0.0.0.0" });
console.log(`[vdm] Virtua Datacenter Manager running on port ${PORT}`);
