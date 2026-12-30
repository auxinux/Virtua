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
import { fetchNode, tryFetchNode, pingNode, nodeHttp, connectNodeTls, configureNodeTls, isInsecureNodeUrl, onNodeMutation, dropNodeConnections, NodeRequestError, type VdmNodeRow } from "./nodeClient.js";
import { decryptSecret, encryptSecret, reencryptStoredSecrets, resolveSessionSecret } from "./secrets.js";
import {
  AnonymousAuditLimiter,
  LoginGuard,
  chooseInitialAdminPassword,
  classifyJoin,
  hideContainerSecrets,
  hideNotePasswords,
  hideSecretFields,
  isJoinTokenUsable,
  parseBooleanQuery,
  removeInitialAdminPasswordFile,
  standbyAllowsRequest,
  writeInitialAdminPasswordFile,
  INITIAL_ADMIN_PASSWORD_FILENAME,
} from "./security.js";
import { selectRetainedBackups } from "./retention.js";
import { parseLogSettings, serializeLogSettings, shouldLog, recordVdmLog, purgeOldLogs, LOG_SETTINGS_KEY, type VdmLogLevel, type VdmLogCategory, type VdmLogSettings } from "./logs.js";
import { existingPoolAction, reconcileStorageMounts } from "./storageReconcile.js";
import { registerVdmDesktopApi, revokeUserDesktopDevices } from "./desktop.js";
import { NodeCache, isUnreachable, tagInventory } from "./nodeCache.js";
import { buildStorageOverview, type NodePools, type PoolRow, type SharedRow } from "./storageOverview.js";
import { LeaderLease, LEASE_TTL_MS } from "./leader.js";
import { relayConsole } from "./consoleRelay.js";
import { purgeHistory } from "./maintenance.js";
import { recoverInterruptedTransfer, transferContainer, transferGuest, transferRefusal, type GuestInfo, type GuestKind, type GuestTransferDeps, type TransferRecovery } from "./migration.js";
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
    sessionVersion?: number;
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
const INSTANCE_ID = process.env.AUXINUX_VDM_INSTANCE_ID?.trim() || (process.env.AUXINUX_VDM_CLUSTER_ID?.trim() ? randomUUID() : "standalone");
const CLUSTER_ID = process.env.AUXINUX_VDM_CLUSTER_ID?.trim() || "standalone";
const INSTANCE_ROLE = process.env.AUXINUX_VDM_ROLE?.trim() || "active";
const MIN_VIRTUA_VERSION = process.env.AUXINUX_VDM_MIN_VIRTUA_VERSION?.trim() || "0.7.33";
const RESOURCE_LOCK_TTL_MS = Math.max(60_000, Number(process.env.AUXINUX_VDM_LOCK_TTL_MS ?? 24 * 60 * 60_000));
const LONG_OPERATION_TIMEOUT_MS = Math.max(60_000, Number(process.env.AUXINUX_VDM_LONG_OPERATION_TIMEOUT_MS ?? 4 * 60 * 60_000));
// How long the node itself may take (its own limits are shorter): giving up
// first reported a failure for an operation that then succeeded.
const SNAPSHOT_TIMEOUT_MS = 30 * 60_000;
const SLOW_ACTION_TIMEOUT_MS = 15 * 60_000;
const TERMINAL_TASK_STATUSES = new Set(["completed", "completed-with-warning", "failed", "cancelled"]);

const IS_ACTIVE = INSTANCE_ROLE === "active";

// ── One active VDM per cluster ─────────────────────────────────────────────
// Before anything is written: a second copy sharing the database would run the
// schedulers twice and clear the tasks and locks of the first one.
const lease = IS_ACTIVE && CLUSTER_ID !== "standalone"
  ? new LeaderLease(db, { clusterId: CLUSTER_ID, instanceId: INSTANCE_ID, version: "0.10.0" })
  : null;
if (lease) {
  const attempt = await lease.acquire();
  if (!attempt.acquired) {
    console.error(`[vdm] Refusing the active role: another VDM (${attempt.holder}, last seen ${attempt.lastHeartbeat}) is active in cluster ${CLUSTER_ID}`);
    process.exit(1);
  }
  const renewLease = () => {
    if (lease.renew() !== "lost") return;
    console.error(`[vdm] Another VDM took over cluster ${CLUSTER_ID} (or the database could not be written for ${LEASE_TTL_MS / 1000} s): stopping`);
    process.exit(1);
  };
  setInterval(renewLease, 5_000).unref();
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => { lease.release(); process.exit(0); });
  }
} else {
  const heartbeat = () => {
    try {
      db.prepare(`INSERT INTO vdm_instances (instance_id, cluster_id, role, leader_epoch, last_heartbeat, metadata)
        VALUES (?, ?, ?, 0, ?, ?) ON CONFLICT(instance_id) DO UPDATE SET role = excluded.role, last_heartbeat = excluded.last_heartbeat, metadata = excluded.metadata`)
        .run(INSTANCE_ID, CLUSTER_ID, INSTANCE_ROLE, new Date().toISOString(), JSON.stringify({ version: "0.10.0", pid: process.pid }));
    } catch (error) {
      console.error("[vdm] instance heartbeat not written:", error);
    }
  };
  heartbeat();
  setInterval(heartbeat, 10_000).unref();
}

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

const MAX_UPLOAD_BYTES = 8 * 1024 ** 3;

// ── Plugins ────────────────────────────────────────────────────────────────
await app.register(fastifyCookie);
const sessionStore = new BoundedSessionStore();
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
  store: sessionStore,
});
await app.register(fastifyCsrf, { sessionPlugin: "@fastify/session" });
await app.register(fastifyRateLimit, { global: true, max: 300, timeWindow: "1 minute" });
await app.register(fastifyMultipart, { limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 } });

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
  await app.register(fastifyStatic, {
    root: UI_DIST_DIR,
    wildcard: false,
    // The build stores a .br/.gz next to each file: the first load is 4 times
    // smaller. Asset names carry a hash, so they never change; the page that
    // names them must always be asked again.
    preCompressed: true,
    cacheControl: false,
    setHeaders: (reply, filePath) => {
      const asset = filePath.startsWith(path.join(UI_DIST_DIR, "assets") + path.sep);
      reply.header("Cache-Control", asset ? "public, max-age=31536000, immutable" : "no-cache");
    },
  });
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
function liveSessionUser(req: FastifyRequest): { id: number; username: string; role: string } | null {
  if (!req.session?.userId) return null;
  const row = db.prepare("SELECT id, username, role, session_version FROM vdm_users WHERE id = ?").get(req.session.userId) as
    { id: number; username: string; role: string; session_version: number } | undefined;
  // Sessions opened before a password change end with it: whoever had stolen
  // one used to keep it for 8 hours.
  return row && row.session_version === req.session.sessionVersion ? row : null;
}

function currentUser(req: FastifyRequest): { id: number; username: string; role: string } {
  if (!req.session.userId) {
    throw Object.assign(new Error("Unauthorized"), { statusCode: 401 });
  }
  const row = liveSessionUser(req);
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
  /** Other resources the operation needs for itself: [type, node, name]. */
  alsoLock?: Array<[string, string, string]>;
  createdBy?: string;
}): VdmTaskRow {
  const id = randomUUID();
  const now = new Date().toISOString();
  const nodeNames = [...new Set([opts.sourceNode, opts.targetNode].filter((value): value is string => !!value))];
  if (nodeNames.length === 0) nodeNames.push("cluster");
  const operationKeys = [...new Set([
    ...(opts.resourceType && opts.resourceName ? nodeNames.map((nodeName) => `${opts.resourceType}:${nodeName}:${opts.resourceName}`) : []),
    ...(opts.alsoLock ?? []).map((parts) => parts.join(":")),
  ])];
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
    db.prepare("UPDATE vdm_pbs_jobs SET last_status = 'failed', last_message = 'VDM restarted during the run' WHERE last_status = 'running'").run();
  })();
}

// A standby shares the database with the active instance: never touch its tasks.
if (IS_ACTIVE) recoverInterruptedTasks();

/** 409 while a task (backup, migration…) works on the resource. */
function assertResourceFree(key: string): void {
  const lock = db.prepare("SELECT operation, task_id FROM vdm_resource_locks WHERE resource_key = ? AND expires_at > ?").get(key, new Date().toISOString()) as { operation: string; task_id: string } | undefined;
  if (lock) throw Object.assign(new Error(`Resource busy: ${lock.operation}`), { statusCode: 409, taskId: lock.task_id });
}

// Every inventory view reads the nodes through this cache: one dead or slow
// node no longer holds up the whole panel, nor makes its machines vanish.
const nodeCache = new NodeCache({ fetch: (node, pathname, timeoutMs) => fetchNode(node, pathname, { timeoutMs, retries: 0 }) });
onNodeMutation((name) => nodeCache.invalidate(name));

function forgetNode(name: string): void {
  nodeCache.drop(name);
  dropNodeConnections(name);
}

function enabledNodes(nodeFilter?: string): VdmNodeRow[] {
  return db.prepare(`SELECT * FROM vdm_nodes WHERE enabled = 1 ${nodeFilter ? "AND name = ?" : ""} ORDER BY name ASC`).all(...(nodeFilter ? [nodeFilter] : [])) as VdmNodeRow[];
}

/** The rows of every node, tagged with it; `stale` when the node did not answer. */
async function listAcrossNodes(pathname: string, opts: { node?: string; ttlMs?: number } = {}): Promise<Array<Record<string, unknown>>> {
  const lists = await Promise.all(enabledNodes(opts.node).map(async (node) => {
    try {
      return tagInventory(node, await nodeCache.read(node, pathname, { ttlMs: opts.ttlMs }));
    } catch {
      return []; // never answered since the VDM started: the node list says why
    }
  }));
  return lists.flat();
}

/** Guests as a role may see them: quick create writes the first password in the description. */
function guestsForRole<T extends Record<string, unknown>>(rows: T[], role: string | undefined): T[] {
  if (role === "admin") return rows;
  return rows.map((row) => typeof row.description === "string" ? { ...row, description: hideNotePasswords(row.description) } : row);
}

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
    if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.hostname || url.username || url.password || url.search || url.hash) throw new Error("invalid");
  } catch {
    throw Object.assign(new Error("Node API URL must be an http(s) URL without embedded credentials, query or fragment"), { statusCode: 400 });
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
    const summary = await fetchNode<Record<string, unknown>>(node, "/api/internal/node/summary", { timeoutMs: 10_000 });
    nodeCache.noteReachable(node);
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
    if (isUnreachable(error)) nodeCache.noteUnreachable(node, error as Error);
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
  const concurrency = Math.max(1, Math.min(32, Number(process.env.AUXINUX_VDM_HEARTBEAT_CONCURRENCY) || 10));
  // A pool, not batches: a dead node occupies one slot, it does not make the
  // next group of nodes wait for its timeout.
  const queue = [...nodes];
  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
    for (let node = queue.shift(); node; node = queue.shift()) {
      await syncNodeState(node).catch((error) => app.log.warn({ err: error }, "node state not saved"));
    }
  }));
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

function mapTaskRow(row: VdmTaskRow, role = "admin") {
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
    result: row.result ? (role === "admin" ? JSON.parse(row.result) : hideSecretFields(JSON.parse(row.result))) : undefined,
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
  const localPools = await fetchNode<Array<{ name: string; path?: string; type?: string; mountSource?: string; mounted?: boolean; mountIssue?: string }>>(node, "/api/internal/storage/pools");
  const existing = localPools.find((p) => p.name === storage.name);
  if (existing) {
    if (existing.path && existing.path !== storage.local_mount_path) throw new Error(`Storage ${storage.name} path mismatch on ${node.name}`);
    // Network/FUSE pools (NFS/SMB/GlusterFS/S3) can be registered in the node DB
    // while their mount died (rclone daemon gone, NFS timeout). If the node
    // reports the actual mount state and it is down, recreate the pool to remount.
    const action = existingPoolAction(existing);
    if (action === "wait") throw new Error(`Storage ${storage.name} does not answer on ${node.name}: its server is unreachable. It resumes by itself when the server is back.`);
    if (action === "remount") {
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
    if (res.headers.has("content-length") && uploaded.sizeBytes !== expectedSize) {
      throw new Error(`Transfer size mismatch: expected ${expectedSize} bytes, received ${uploaded.sizeBytes}`);
    }
    return uploaded;
  } catch (error) {
    // Otherwise the half-read download stays open on the source node.
    controller.abort(new Error("Transfer failed"));
    throw error;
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

function getSharedStorage(name: string): VdmSharedStorageRow {
  const storage = db.prepare("SELECT * FROM vdm_shared_storage WHERE name = ?").get(name) as VdmSharedStorageRow | undefined;
  if (!storage) throw Object.assign(new Error("Shared storage not found"), { statusCode: 404 });
  return storage;
}

type GuestTransfer = {
  kind: GuestKind; name: string; targetName: string; source: VdmNodeRow; target: VdmNodeRow;
  sharedStorageName?: string; targetPool?: string; deleteSource: boolean; shutdownSource: boolean;
};

function transferDeps(taskId: string): GuestTransferDeps {
  return {
    call: fetchNode,
    transferFile: transferFileBetweenNodes,
    poolPath: getNodePoolPath,
    mountShared: (node, storageName) => ensureStorageMountedOnNode(node, getSharedStorage(storageName)),
    progress: (percent, message) => updateTask(taskId, "running", percent, message),
    recovery: (data) => { db.prepare("UPDATE vdm_tasks SET recovery_data = ? WHERE id = ?").run(JSON.stringify(data), taskId); },
    log: (level, message) => recordVdmLog(db, level, "vdm", "migration", message),
    longTimeoutMs: LONG_OPERATION_TIMEOUT_MS,
  };
}

/** Run a guest move/copy inside an existing task; rejects when it failed. */
async function runGuestTransfer(taskId: string, request: GuestTransfer): Promise<void> {
  const storage = request.sharedStorageName ? getSharedStorage(request.sharedStorageName) : undefined;
  const deps = transferDeps(taskId);
  // A move through a shared storage leaves its backup in the central catalogue;
  // a clone's is temporary.
  if (storage && request.targetName === request.name) {
    deps.onSharedBackup = async (backup) => {
      await recordBackupItem({
        repository: getOrCreateBackupRepository(storage.name), taskId, resourceType: request.kind, resourceName: request.name,
        sourceNode: request.source, filename: backup.filename, sizeBytes: backup.sizeBytes, format: "tar.gz", compression: "none",
      });
    };
  }
  const result = await transferGuest({
    ...request,
    shared: storage ? { name: storage.name, mountPath: storage.local_mount_path } : undefined,
    sharedMountPaths: (db.prepare("SELECT local_mount_path AS p FROM vdm_shared_storage").all() as Array<{ p: string }>).map((row) => row.p),
  }, deps);
  updateTask(taskId, result.status, 100, result.message, result.warning, { targetNode: request.target.name, name: request.targetName, sourceRetained: result.sourceRetained });
}

/**
 * A VDM restart in the middle of a move leaves the source guest shut down (the
 * VDM did it): start it again unless its copy is already live.
 */
async function recoverInterruptedTransfers(): Promise<void> {
  const rows = db.prepare("SELECT id, recovery_data FROM vdm_tasks WHERE status = 'recovery-required' AND recovery_data IS NOT NULL").all() as Array<{ id: string; recovery_data: string }>;
  for (const row of rows) {
    try {
      const data = JSON.parse(row.recovery_data) as TransferRecovery;
      if (!data.restartSource) continue;
      const message = await recoverInterruptedTransfer(data, { source: getNode(data.sourceNode), target: getNode(data.targetNode) }, fetchNode);
      db.prepare("UPDATE vdm_tasks SET message = ?, recovery_data = ?, updated_at = ? WHERE id = ?")
        .run(message, JSON.stringify({ ...data, restartSource: false }), new Date().toISOString(), row.id);
      recordVdmLog(db, "warn", data.sourceNode, "migration", message);
    } catch (error) {
      // Node not reachable yet: tried again at the next tick.
      app.log.warn({ err: error, task: row.id }, "interrupted migration not recovered yet");
    }
  }
}
let transferRecoveryRunning = false;
function tickTransferRecovery(): void {
  if (transferRecoveryRunning || !IS_ACTIVE) return;
  transferRecoveryRunning = true;
  void recoverInterruptedTransfers().finally(() => { transferRecoveryRunning = false; });
}
setTimeout(tickTransferRecovery, 10_000).unref();
setInterval(tickTransferRecovery, 60_000).unref();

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
    if ((error as { statusCode?: number }).statusCode === 409) {
      // Another task holds the machine: try again soon instead of skipping
      // this backup altogether (up to a week later).
      const retry = new Date(Date.now() + 5 * 60_000).toISOString();
      const moved = db.prepare("UPDATE vdm_backup_jobs SET next_run_at = ? WHERE id = ? AND next_run_at > ?").run(retry, job.id, retry);
      if (moved.changes > 0) { app.log.info({ job: job.id }, "machine busy: scheduled backup retried in 5 minutes"); return; }
    }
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
  // A backup whose file is missing must not count as one of those kept: it
  // used to push the last good ones out.
  const items = db.prepare("SELECT * FROM vdm_backup_items WHERE repository_id = ? AND status NOT IN ('deleted', 'missing') ORDER BY created_at DESC").all(repositoryId) as VdmBackupItemRow[];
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
      assertResourceFree(`backup:cluster:${item.id}`);
    } catch { continue; } // being restored: next time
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
let heartbeatRunning = false;
function tickHeartbeat(): void {
  // Slow nodes must not make sweeps pile up on top of each other.
  if (heartbeatRunning) return;
  heartbeatRunning = true;
  syncEnabledNodes()
    .catch((error) => app.log.error({ err: error }, "node heartbeat failed"))
    .finally(() => { heartbeatRunning = false; });
}
tickHeartbeat();
setInterval(tickHeartbeat, 30_000).unref();

// ── Housekeeping ──────────────────────────────────────────────────────────
function tickPurge(): void {
  if (!IS_ACTIVE) return;
  try {
    purgeHistory(db);
  } catch (error) {
    app.log.warn({ err: error }, "history purge failed");
  }
}
setTimeout(tickPurge, 60_000).unref();
setInterval(tickPurge, 6 * 60 * 60_000).unref();

// ── Error handler ─────────────────────────────────────────────────────────
app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
  if (err instanceof NodeRequestError) {
    // 401 would sign the browser out: it is the VDM's token that is refused.
    const code = err.failure === "timeout" ? 504
      : err.failure === "network" || err.failure === "tls" || err.failure === "invalid-response" || err.statusCode === 401 ? 502
      : err.statusCode ?? 502;
    req.log.warn({ node: err.nodeName, failure: err.failure, status: err.statusCode, err: err.message }, "node request failed");
    // Which node and why, also in production: "Internal Server Error" sent
    // operators to the VDM logs for a node that was simply switched off. The
    // heartbeat already records unreachable nodes in the LOGS page.
    if (code === 500) recordVdmLog(db, "error", err.nodeName, "nodes", `${req.method} ${req.url.split("?")[0]} → ${err.message}`.slice(0, 2000));
    return reply.status(code).send({ error: err.statusCode === 401 ? `Node ${err.nodeName} refused the VDM token` : code >= 500 ? `Node ${err.nodeName}: ${err.message}` : err.message });
  }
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
  // Decisions are made on the matched route, never on the raw URL: the router
  // decodes "%70airing-codes" and still serves it, while a comparison with the
  // raw path took it for a bearer route and skipped the CSRF check.
  const route = req.routeOptions.url ?? "";
  // A standby shares the database with the active instance: it serves reads
  // and sign-in only. Checked first so no route (node join, Desktop API…)
  // slips through.
  if (!IS_ACTIVE && !standbyAllowsRequest(req.method, route)) {
    return reply.status(503).send({ error: "VDM standby instance is read-only", role: INSTANCE_ROLE });
  }
  if (!route) return; // unknown path: the 404 handler answers
  if (route === "/api/vdm/join") return;
  // The Desktop Client authenticates with a bearer token instead of the
  // browser's session cookie, so CSRF does not apply to it — and a native app
  // has no cookie jar to carry a CSRF secret in, which is why every desktop
  // login failed with "Missing csrf secret".
  // The pairing-code and device routes are the exception: they ride the panel
  // session, so they keep the CSRF check like any other session route.
  const isDesktopBearerRoute = route.startsWith("/api/desktop/")
    && route !== "/api/desktop/pairing-codes"
    && !route.startsWith("/api/desktop/my-devices");
  if (route === "/api/vdm/auth/login" || route === "/api/vdm/auth/logout") {
    await app.csrfProtection(req, reply, () => {});
    return;
  }
  if (isDesktopBearerRoute) return;
  if (req.session.mustChangePassword && !route.startsWith("/api/vdm/auth/")) return reply.status(403).send({ error: "Password change required" });
  const resourceMatch = /^\/api\/vdm\/(vms|lxc|docker)\/:node\/:(name|id)(?:\/(.*))?$/.exec(route);
  if (resourceMatch && !["console-ticket", "vnc-ticket", "spice-ticket"].includes(resourceMatch[3] ?? "")) {
    const params = req.params as Record<string, string>;
    const type = resourceMatch[1] === "vms" ? "vm" : resourceMatch[1];
    const key = `${type}:${params.node}:${params[resourceMatch[2]]}`;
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
    version: "0.10.0",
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

  const row = db.prepare("SELECT * FROM vdm_users WHERE username = ?").get(username) as { id: number; username: string; password_hash: string; role: string; display_name: string | null; must_change_password: number; session_version: number } | undefined;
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

  // A new session id: one planted in the browser before the sign-in is worthless.
  const previousId = req.session.sessionId;
  await req.session.regenerate(["_csrf"]);
  sessionStore.destroy(previousId, () => { /* in memory: cannot fail */ });
  req.session.userId = row.id;
  req.session.sessionVersion = row.session_version;
  req.session.username = row.username;
  req.session.role = row.role;
  req.session.mustChangePassword = !!row.must_change_password;
  // Saved when the answer is sent, together with its cookie.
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
app.post("/api/vdm/auth/change-password", {
  config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
}, async (req, reply) => {
  requireAuth(req, reply);
  const { currentPassword, newPassword } = (req.body ?? {}) as { currentPassword: string; newPassword: string };
  const pwCheck = validatePassword(newPassword);
  if (!pwCheck.ok) return reply.status(400).send({ error: pwCheck.error });
  const row = db.prepare("SELECT password_hash, role, must_change_password FROM vdm_users WHERE id = ?").get(req.session.userId!) as { password_hash: string; role: string; must_change_password: number } | undefined;
  if (!row) return reply.status(404).send({ error: "User not found" });
  if (typeof currentPassword !== "string" || !await argon2.verify(row.password_hash, currentPassword).catch(() => false)) return reply.status(400).send({ error: "Wrong current password" });
  const userId = req.session.userId!;
  const hash = await argon2.hash(newPassword);
  // Everything signed in with the old password goes: other browsers and
  // Desktop clients. This session continues.
  req.session.sessionVersion = db.transaction(() => {
    db.prepare("UPDATE vdm_users SET password_hash = ?, must_change_password = 0, session_version = session_version + 1, updated_at = ? WHERE id = ?").run(hash, new Date().toISOString(), userId);
    revokeUserDesktopDevices(db, userId);
    return (db.prepare("SELECT session_version FROM vdm_users WHERE id = ?").get(userId) as { session_version: number }).session_version;
  })();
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

  // The probe took time: two requests with the same one-time token, or for the
  // same name, may both be here. Only one of them may pass.
  const refused = db.transaction((): string | null => {
    const current = getNode(name);
    if (current?.id !== existingNode?.id || current?.auth_token !== existingNode?.auth_token) return "conflict";
    if (db.prepare("DELETE FROM vdm_join_tokens WHERE id = ?").run(joinToken.id).changes === 0) return "token";
    const now = new Date().toISOString();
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
    `).run(name, remoteDisplayName, apiUrl, encryptSecret(authToken), now, "Joined from Node settings", now, testNode.tls_fingerprint ?? null);
    return null;
  }).immediate();
  if (refused === "token") return reply.status(403).send({ error: "Invalid or expired join token" });
  if (refused) return reply.status(409).send({ error: `A node named "${name}" was registered meanwhile` });
  forgetNode(name);
  if (testNode.tls_fingerprint) recordVdmLog(db, "info", name, "nodes", `Node TLS certificate pinned at join: SHA-256 ${testNode.tls_fingerprint}`);

  const saved = getNode(name);
  if (saved) await syncNodeState(saved);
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
  const summaries = await Promise.all(
    enabledNodes().map(async (node) => {
      const read = await nodeCache.read<Record<string, unknown>>(node, "/api/internal/node/summary").catch(() => null);
      const summary = read?.data ?? {};
      const remoteNode = (summary.node ?? {}) as Record<string, unknown>;
      const info = (summary.systemInfo ?? {}) as Record<string, unknown>;
      const stats = (summary.systemStats ?? {}) as Record<string, unknown>;
      const memory = (stats.mem ?? {}) as Record<string, unknown>;
      const remoteResources = (summary.resources ?? {}) as Record<string, unknown>;
      const count = (value: unknown) => typeof value === "number" ? value : Number((value as { total?: number } | undefined)?.total ?? 0);
      return {
        ...summary,
        node: { ...remoteNode, name: node.name, displayName: node.display_name ?? node.name, status: node.status, lastSeenAt: node.last_seen_at },
        ...(read && !read.stale ? {} : { stale: true, ...(read ? { staleSince: new Date(read.at).toISOString() } : {}) }),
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
  forgetNode(name);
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
  const { displayName, apiUrl, authToken, enabled, notes } = (req.body ?? {}) as { displayName?: string; apiUrl?: string; authToken?: string; enabled?: boolean; notes?: string };
  const node = getNode(name);
  if (!node) return reply.status(404).send({ error: "Node not found" });
  if (apiUrl) { assertNodeApiUrl(apiUrl); warnIfInsecureNodeUrl(name, apiUrl); }
  db.prepare("UPDATE vdm_nodes SET display_name = COALESCE(?, display_name), api_url = COALESCE(?, api_url), auth_token = COALESCE(?, auth_token), enabled = COALESCE(?, enabled), notes = COALESCE(?, notes), updated_at = ? WHERE name = ?")
    .run(displayName ?? null, apiUrl ?? null, authToken ? encryptSecret(authToken) : null, enabled !== undefined ? (enabled ? 1 : 0) : null, notes ?? null, new Date().toISOString(), name);
  if (enabled === false || (apiUrl && apiUrl !== node.api_url) || authToken) forgetNode(name);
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
  const running = db.prepare("SELECT label FROM vdm_tasks WHERE status IN ('pending', 'running') AND (source_node = ? OR target_node = ?) LIMIT 1").get(name, name) as { label: string } | undefined;
  if (running) return reply.status(409).send({ error: `This node is in use by a running task: ${running.label}` });
  const result = db.prepare("DELETE FROM vdm_nodes WHERE name = ?").run(name);
  if (result.changes === 0) return reply.status(404).send({ error: "Node not found" });
  forgetNode(name);
  recordVdmLog(db, "warn", name, "nodes", `Node removed from the VDM by ${req.session.username ?? "admin"}`);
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
  return (await listAcrossNodes("/api/internal/storage/isos", { ttlMs: 5_000 })).filter((file) => LIBRARY_FILE_TYPES.has(String(file.type ?? "iso")));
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
      if (res.headers.has("content-length") && uploaded.sizeBytes !== expectedSize) {
        throw new Error(`Transfer size mismatch: expected ${expectedSize} bytes, received ${uploaded.sizeBytes}`);
      }
      updateTask(task.id, "completed", 100, `ISO ${filename} copied to ${targetNodeName} (${targetPool})`, undefined, { targetNode: targetNodeName, storagePool: targetPool });
    } catch (err) {
      controller.abort(new Error("Transfer failed")); // release the half-read download
      updateTask(task.id, "failed", 0, undefined, err instanceof Error ? err.message : "ISO copy failed");
    } finally {
      clearTimeout(timer);
    }
  })();

  return reply.status(202).send(mapTaskRow(task));
});
/** nodeHttp failures and refusals, in the shape the error handler explains. */
function nodeUnreachable(node: VdmNodeRow) {
  return (error: unknown): never => {
    throw error instanceof NodeRequestError ? error : new NodeRequestError(error instanceof Error ? error.message : "Network error", node.name, "network");
  };
}
async function nodeAnswerError(node: VdmNodeRow, res: Response): Promise<NodeRequestError> {
  const body = await res.json().catch(() => ({})) as { error?: unknown };
  const message = typeof body.error === "string" && body.error ? body.error : res.statusText || `HTTP ${res.status}`;
  return new NodeRequestError(message, node.name, res.status === 401 ? "unauthorized" : "http", res.ok ? 502 : res.status);
}

// Delete a managed ISO/template file on a node (VDM proxy).
app.delete("/api/vdm/nodes/:name/storage/isos/:filename", async (req, reply) => {
  requireAdmin(req, reply);
  const { name, filename } = req.params as { name: string; filename: string };
  const { type } = req.query as { type?: string };
  const node = getEnabledNode(name);
  const res = await nodeHttp(node, `/api/internal/storage/isos/${encodeURIComponent(filename)}${type ? `?type=${encodeURIComponent(type)}` : ""}`, { method: "DELETE", headersTimeoutMs: 60_000 }).catch(nodeUnreachable(node));
  if (!res.ok) throw await nodeAnswerError(node, res);
  return res.json();
});

// Proxy-download an ISO from a node (browser has no node token).
app.get("/api/vdm/nodes/:name/isos/:filename/download", async (req, reply) => {
  requireAuth(req, reply);
  const { name, filename } = req.params as { name: string; filename: string };
  const { type } = req.query as { type?: string };
  const node = getEnabledNode(name);
  const res = await nodeHttp(node, `/api/internal/storage/isos/${encodeURIComponent(filename)}/download${type === "floppy" ? "?type=floppy" : ""}`, { headersTimeoutMs: 30_000 }).catch(nodeUnreachable(node));
  if (!res.ok || !res.body) throw await nodeAnswerError(node, res);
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
  // A browser closed in the middle leaves a request that never ends: without
  // this the upload (and its lock) stayed "running" for ever.
  const controller = new AbortController();
  // Watched on the socket: once the 202 is sent, node no longer tells the request.
  const socket = req.raw.socket;
  const onSocketClose = () => { if (!req.raw.complete) controller.abort(new Error("Upload interrupted by the client")); };
  socket.once("close", onSocketClose);
  const timer = setTimeout(() => controller.abort(new Error("Upload timeout")), LONG_OPERATION_TIMEOUT_MS);
  void (async () => {
    try {
      updateTask(task.id, "running", 20, "Uploading file to node...");
      // The node enforces the floppy size limit (2.88 MB) while streaming.
      const uploadPath = `/api/internal/storage/isos/upload?filename=${encodeURIComponent(filename)}${storagePool ? `&storagePool=${encodeURIComponent(storagePool)}` : ""}${fileType === "floppy" ? "&type=floppy" : ""}`;
      const uploadRes = await nodeHttp(node, uploadPath, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: data.file,
        signal: controller.signal,
      });
      if (!uploadRes.ok) {
        const err = await uploadRes.json().catch(() => ({ error: uploadRes.statusText })) as { error?: string };
        throw new Error(`Upload to ${name} failed: ${err.error ?? uploadRes.statusText}`);
      }
      const uploaded = await uploadRes.json() as { filename: string; sizeBytes: number };
      if (data.file.truncated) {
        // The size limit cuts the stream short without an error.
        await fetchNode(node, `/api/internal/storage/isos/${encodeURIComponent(uploaded.filename)}?type=${encodeURIComponent(fileType)}`, { method: "DELETE" }).catch(() => { /* reported below */ });
        throw new Error(`The file is larger than ${MAX_UPLOAD_BYTES / 1024 ** 3} GB: only its beginning was received, it was removed`);
      }
      updateTask(task.id, "completed", 100, `Upload complete: ${uploaded.filename}`, undefined, uploaded);
    } catch (err) {
      updateTask(task.id, "failed", 0, undefined, err instanceof Error ? err.message : "Upload failed");
      data.file.resume(); // let the browser finish sending, so that it gets its answer
    } finally {
      clearTimeout(timer);
      socket.off("close", onSocketClose);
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
        headersTimeoutMs: 120_000,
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
        headersTimeoutMs: 120_000,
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
  return filterTemplatesForRole(await listAcrossNodes(`/api/internal/templates${templateQueryString(req)}`, { ttlMs: 5_000 }), req.session.role);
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
  const { node } = req.query as { node?: string };
  return guestsForRole(await listAcrossNodes("/api/internal/vms", { node }), req.session.role);
});

app.get("/api/vdm/vms/:node/:name", async (req, reply) => {
  requireAuth(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  const node = getEnabledNode(nodeName);
  return guestsForRole([await fetchNode<Record<string, unknown>>(node, `/api/internal/vms/${encodeURIComponent(name)}`)], req.session.role)[0];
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
    method: "POST", timeoutMs: SNAPSHOT_TIMEOUT_MS,
    body: JSON.stringify(req.body),
  });
});

app.post("/api/vdm/vms/:node/:name/snapshot/:snap/rollback", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, name, snap } = req.params as { node: string; name: string; snap: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/vms/${encodeURIComponent(name)}/snapshot/${encodeURIComponent(snap)}/rollback`, { method: "POST", timeoutMs: SNAPSHOT_TIMEOUT_MS });
});

app.delete("/api/vdm/vms/:node/:name/snapshot/:snap", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, name, snap } = req.params as { node: string; name: string; snap: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/vms/${encodeURIComponent(name)}/snapshot/${encodeURIComponent(snap)}`, { method: "DELETE", timeoutMs: SNAPSHOT_TIMEOUT_MS });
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
  const task = createTask({ kind: "clone", label: `Clone VM ${name} → ${newName}${isCrossNode ? ` on ${targetName}` : ""}`, sourceNode: nodeName, targetNode: targetName, resourceType: "vm", resourceName: name, alsoLock: [["vm", targetName, newName]], createdBy: req.session.username });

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

      // Cross-node clone: a copy that leaves the source as it is.
      await runGuestTransfer(task.id, {
        kind: "vm", name, targetName: newName, source: sourceNode, target: getEnabledNode(targetName),
        sharedStorageName, targetPool: targetStoragePool, deleteSource: false, shutdownSource: false,
      });
    } catch (err) {
      updateTask(task.id, "failed", 0, undefined, err instanceof Error ? err.message : "Clone failed");
    }
  })();

  return reply.status(202).send(mapTaskRow(task));
});

// Migrate a VM or a container (offline), via shared storage or a direct copy.
for (const [route, kind] of [["vms", "vm"], ["lxc", "lxc"]] as const) {
  app.post(`/api/vdm/${route}/:node/:name/migrate`, async (req, reply) => {
    requireAdmin(req, reply);
    const { node: sourceNodeName, name } = req.params as { node: string; name: string };
    const { targetNode: targetNodeName, sharedStorageName, targetStoragePool, deleteSource = true, shutdownSource = false } = (req.body ?? {}) as { targetNode?: string; sharedStorageName?: string; targetStoragePool?: string; deleteSource?: boolean; shutdownSource?: boolean };
    if (!targetNodeName) return reply.status(400).send({ error: "targetNode required" });
    if (!sharedStorageName && !targetStoragePool) return reply.status(400).send({ error: "sharedStorageName or targetStoragePool required" });
    if (sourceNodeName === targetNodeName) return reply.status(400).send({ error: "Source and target nodes must be different" });
    if (typeof deleteSource !== "boolean" || typeof shutdownSource !== "boolean") return reply.status(400).send({ error: "deleteSource and shutdownSource must be booleans" });

    const request: GuestTransfer = {
      kind, name, targetName: name, source: getEnabledNode(sourceNodeName), target: getEnabledNode(targetNodeName),
      sharedStorageName: targetStoragePool ? undefined : sharedStorageName, targetPool: targetStoragePool, deleteSource, shutdownSource,
    };
    // Answer refusals right away rather than through a failed task.
    const shared = request.sharedStorageName ? getSharedStorage(request.sharedStorageName) : undefined;
    const info = await fetchNode<GuestInfo>(request.source, `/api/internal/${route}/${encodeURIComponent(name)}`);
    const refusal = transferRefusal({ ...request, shared: shared ? { name: shared.name, mountPath: shared.local_mount_path } : undefined }, info);
    if (refusal) return reply.status(409).send({ error: refusal });

    const task = createTask({ kind: "migrate", label: `Migrate ${kind.toUpperCase()} ${name}: ${sourceNodeName} → ${targetNodeName}${targetStoragePool ? " (local copy)" : ""}`, sourceNode: sourceNodeName, targetNode: targetNodeName, resourceType: kind, resourceName: name, createdBy: req.session.username });
    void runGuestTransfer(task.id, request).catch((err: unknown) => {
      updateTask(task.id, "failed", 0, undefined, err instanceof Error ? err.message : "Migration failed");
    });
    return reply.status(202).send(mapTaskRow(task));
  });
}

// Delete VM
app.delete("/api/vdm/vms/:node/:name", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  // The query string carries text: "false" must mean false (it used to be truthy).
  const rawDeleteDisks = (req.query as { deleteDisks?: unknown }).deleteDisks;
  // Absent: historical default (delete). Unrecognised value: keep the disks.
  const deleteDisks = rawDeleteDisks === undefined ? true : parseBooleanQuery(rawDeleteDisks, false);
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/vms/${encodeURIComponent(name)}?deleteDisks=${deleteDisks}`, { method: "DELETE", timeoutMs: SLOW_ACTION_TIMEOUT_MS });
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
  return fetchNode(node, `/api/internal/vms/${encodeURIComponent(name)}/repair-disk`, { method: "POST", timeoutMs: LONG_OPERATION_TIMEOUT_MS });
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
  const { node } = req.query as { node?: string };
  return guestsForRole(await listAcrossNodes("/api/internal/lxc", { node }), req.session.role);
});

app.get("/api/vdm/lxc/:node/:name", async (req, reply) => {
  requireAuth(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  const node = getEnabledNode(nodeName);
  return guestsForRole([await fetchNode<Record<string, unknown>>(node, `/api/internal/lxc/${encodeURIComponent(name)}`)], req.session.role)[0];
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
    method: "POST", timeoutMs: SNAPSHOT_TIMEOUT_MS,
    body: JSON.stringify(req.body),
  });
});

app.post("/api/vdm/lxc/:node/:name/snapshot/:snap/rollback", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, name, snap } = req.params as { node: string; name: string; snap: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/lxc/${encodeURIComponent(name)}/snapshot/${encodeURIComponent(snap)}/rollback`, { method: "POST", timeoutMs: SNAPSHOT_TIMEOUT_MS });
});

app.delete("/api/vdm/lxc/:node/:name/snapshot/:snap", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, name, snap } = req.params as { node: string; name: string; snap: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/lxc/${encodeURIComponent(name)}/snapshot/${encodeURIComponent(snap)}`, { method: "DELETE", timeoutMs: SNAPSHOT_TIMEOUT_MS });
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

app.delete("/api/vdm/lxc/:node/:name", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/lxc/${encodeURIComponent(name)}`, { method: "DELETE", timeoutMs: SLOW_ACTION_TIMEOUT_MS });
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
  return fetchNode(node, `/api/internal/lxc/${encodeURIComponent(name)}/config`, { method: "PUT", timeoutMs: SLOW_ACTION_TIMEOUT_MS, body: JSON.stringify(req.body) });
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
  const { node } = req.query as { node?: string };
  return listAcrossNodes("/api/internal/docker/containers", { node });
});

app.get("/api/vdm/docker/:node/:id", async (req, reply) => {
  requireAuth(req, reply);
  const { node: nodeName, id } = req.params as { node: string; id: string };
  const node = getEnabledNode(nodeName);
  const details = await fetchNode(node, `/api/internal/docker/containers/${encodeURIComponent(id)}/details`);
  return req.session.role === "admin" ? details : hideContainerSecrets(details);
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
  const { targetNode: targetNodeName, targetName, sharedStorageName, targetStoragePool, deleteSource = false, shutdownSource = false } = (req.body ?? {}) as {
    targetNode?: string; targetName?: string; sharedStorageName?: string; targetStoragePool?: string; deleteSource?: boolean; shutdownSource?: boolean;
  };
  if (!targetNodeName || !targetName) return reply.status(400).send({ error: "targetNode and targetName are required" });
  if (!sharedStorageName && !targetStoragePool) return reply.status(400).send({ error: "sharedStorageName or targetStoragePool required" });
  if (sourceNodeName === targetNodeName) return reply.status(400).send({ error: "Source and target nodes must be different" });
  if (typeof deleteSource !== "boolean" || typeof shutdownSource !== "boolean") return reply.status(400).send({ error: "deleteSource and shutdownSource must be booleans" });

  const sourceNode = getEnabledNode(sourceNodeName);
  const targetNode = getEnabledNode(targetNodeName);
  if (deleteSource && !shutdownSource) {
    const { state } = await fetchNode<{ state?: string }>(sourceNode, `/api/internal/docker/containers/${encodeURIComponent(id)}/details`);
    if (state === "running" || state === "paused") return reply.status(409).send({ error: `Container ${targetName} is running: what it writes during the copy would be lost with the source. Stop it first, or let the VDM do it (shutdownSource).` });
  }
  const task = createTask({
    kind: deleteSource ? "migrate" : "clone",
    label: `${deleteSource ? "Migrate" : "Duplicate"} Docker ${targetName}: ${sourceNodeName} → ${targetNodeName}`,
    sourceNode: sourceNodeName, targetNode: targetNodeName, resourceType: "docker", resourceName: targetName,
    // The source is known by its id everywhere else: lock that too, or it could
    // be changed, deleted or migrated twice while it is being copied.
    alsoLock: [["docker", sourceNodeName, id]],
    createdBy: req.session.username,
  });

  void transferContainer(
    { id, targetName, source: sourceNode, target: targetNode, sharedStorageName: targetStoragePool ? undefined : sharedStorageName, targetPool: targetStoragePool, deleteSource, shutdownSource },
    transferDeps(task.id),
  ).then(
    (result) => updateTask(task.id, result.status, 100, result.message, result.warning, { targetId: result.targetId, targetNode: targetNodeName, sourceRetained: result.sourceRetained }),
    (error: unknown) => updateTask(task.id, "failed", 0, undefined, error instanceof Error ? error.message : "Docker transfer failed"),
  );

  return reply.status(202).send(mapTaskRow(task));
});

app.delete("/api/vdm/docker/:node/:id", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, id } = req.params as { node: string; id: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/docker/containers/${encodeURIComponent(id)}`, { method: "DELETE", timeoutMs: SLOW_ACTION_TIMEOUT_MS });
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
  return fetchNode(node, `/api/internal/docker/containers/${encodeURIComponent(id)}/recreate`, { method: "PUT", timeoutMs: SLOW_ACTION_TIMEOUT_MS, body: JSON.stringify(req.body) });
});

app.post("/api/vdm/docker/:node/:id/exec", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, id } = req.params as { node: string; id: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/docker/containers/${encodeURIComponent(id)}/exec`, { method: "POST", timeoutMs: SLOW_ACTION_TIMEOUT_MS, body: JSON.stringify(req.body) });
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
    const notes = await fetchNode(node, `${internalBase(key)}/notes`);
    return req.session.role === "admin" ? notes : hideNotePasswords(notes);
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
  return listAcrossNodes("/api/internal/docker/compose", { ttlMs: 5_000 });
});

// A compose file holds the passwords of its services (and its logs often print
// them): administrators only, as on the nodes.
app.get("/api/vdm/docker/compose/:node/:name", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/docker/compose/${encodeURIComponent(name)}`);
});

app.post("/api/vdm/docker/compose/:node", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName } = req.params as { node: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, "/api/internal/docker/compose", { method: "POST", timeoutMs: SLOW_ACTION_TIMEOUT_MS, body: JSON.stringify(req.body) });
});

app.put("/api/vdm/docker/compose/:node/:name", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/docker/compose/${encodeURIComponent(name)}`, { method: "PUT", timeoutMs: SLOW_ACTION_TIMEOUT_MS, body: JSON.stringify(req.body) });
});

app.delete("/api/vdm/docker/compose/:node/:name", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/docker/compose/${encodeURIComponent(name)}`, { method: "DELETE", timeoutMs: SLOW_ACTION_TIMEOUT_MS });
});

app.post("/api/vdm/docker/compose/:node/:name/up", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/docker/compose/${encodeURIComponent(name)}/up`, { method: "POST", timeoutMs: SLOW_ACTION_TIMEOUT_MS });
});

app.post("/api/vdm/docker/compose/:node/:name/down", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/docker/compose/${encodeURIComponent(name)}/down`, { method: "POST", timeoutMs: SLOW_ACTION_TIMEOUT_MS, body: JSON.stringify(req.body ?? {}) });
});

app.post("/api/vdm/docker/compose/:node/:name/restart", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/docker/compose/${encodeURIComponent(name)}/restart`, { method: "POST", timeoutMs: SLOW_ACTION_TIMEOUT_MS, body: JSON.stringify(req.body ?? {}) });
});

app.get("/api/vdm/docker/compose/:node/:name/ps", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/docker/compose/${encodeURIComponent(name)}/ps`);
});

app.get("/api/vdm/docker/compose/:node/:name/logs", async (req, reply) => {
  requireAdmin(req, reply);
  const { node: nodeName, name } = req.params as { node: string; name: string };
  const node = getEnabledNode(nodeName);
  return fetchNode(node, `/api/internal/docker/compose/${encodeURIComponent(name)}/logs?tail=200`);
});

// ── VDM Docker volumes ──
app.get("/api/vdm/docker/volumes", async (req, reply) => {
  requireAuth(req, reply);
  return listAcrossNodes("/api/internal/docker/volumes", { ttlMs: 5_000 });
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
  return fetchNode(node, "/api/internal/docker/prune", { method: "POST", timeoutMs: SLOW_ACTION_TIMEOUT_MS, body: JSON.stringify(req.body ?? {}) });
});

// ═══════════════════════════════════════════════════════════════════════════
// SHARED STORAGE MANAGEMENT
// ═══════════════════════════════════════════════════════════════════════════

app.get("/api/vdm/storage", async (req, reply) => {
  requireAuth(req, reply);
  const rows = db.prepare("SELECT * FROM vdm_shared_storage ORDER BY name ASC").all() as VdmSharedStorageRow[];
  return rows.map(mapStorageRow);
});

// Capacity and mounts of the whole datacenter, for the dashboard and the storage page.
app.get("/api/vdm/storage-overview", async (req, reply) => {
  requireAuth(req, reply);
  const shared = (db.prepare("SELECT * FROM vdm_shared_storage ORDER BY name ASC").all() as VdmSharedStorageRow[]).map(mapStorageRow);
  const nodes = await Promise.all(enabledNodes().map(async (node): Promise<NodePools> => {
    const base = { name: node.name, displayName: node.display_name ?? node.name, status: node.status };
    try {
      const read = await nodeCache.read<PoolRow[]>(node, "/api/internal/storage/pools", { ttlMs: 15_000 });
      return { ...base, stale: read.stale, pools: Array.isArray(read.data) ? read.data : [] };
    } catch (error) {
      return { ...base, stale: true, pools: null, error: error instanceof Error ? error.message : undefined };
    }
  }));
  return buildStorageOverview(nodes, shared as SharedRow[]);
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
  const repositories = db.prepare("SELECT name FROM vdm_backup_repositories WHERE storage_name = ?").all(name) as Array<{ name: string }>;
  if (repositories.length > 0) {
    return reply.status(409).send({ error: `This storage holds the backup repository ${repositories.map((r) => r.name).join(", ")}: its catalogued backups would be lost` });
  }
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
  const task = createTask({ kind: "restore", label: `Restore ${item.resource_type.toUpperCase()} ${restoredName} on ${targetNodeName}`, targetNode: targetNodeName, resourceType: item.resource_type, resourceName: restoredName, alsoLock: [["backup", "cluster", item.id]], createdBy: req.session.username });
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
  assertResourceFree(`backup:cluster:${item.id}`);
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
  return rows.map((row) => mapTaskRow(row, req.session.role));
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
  return mapTaskRow(row, req.session.role);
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
      recordVdmLog(db, entry.level, node.name, entry.category as VdmLogCategory, entry.message, entry, entry.ts);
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
  // Only what the page edits: the table also holds the key that signs the
  // Desktop access tokens.
  const rows = db.prepare("SELECT key, value FROM vdm_settings WHERE key IN ('vdmName', 'allowSelfSigned')").all() as Array<{ key: string; value: string }>;
  return Object.fromEntries(rows.map((r) => [r.key, r.key === "allowSelfSigned" ? r.value === "true" : r.value]));
});

app.put("/api/vdm/settings", async (req, reply) => {
  requireAdmin(req, reply);
  const settings = (req.body ?? {}) as Record<string, unknown>;
  const allowed = new Set(["vdmName", "allowSelfSigned"]);
  const unknown = Object.keys(settings).find((key) => !allowed.has(key));
  if (unknown) return reply.status(400).send({ error: `Unknown setting: ${unknown}` });
  for (const [key, value] of Object.entries(settings)) setSetting(db, key, String(value));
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
  getWebSessionUser: (req) => {
    const user = liveSessionUser(req);
    return user ? { userId: user.id, role: user.role === "admin" ? "ADMIN" : "USER", username: user.username } : null;
  },
  nodeCache,
  assertNotBusy: (type, node, name) => assertResourceFree(`${type}:${node}:${name}`),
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
  // A tab opened before an update asks for files that are gone: the page's HTML
  // in their place reached the browser as a broken script.
  if (req.url.startsWith("/assets/")) return reply.status(404).send({ error: "Not found" });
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
  if (target.protocol !== "wss:") return new WebSocket(upstreamUrl, { perMessageDeflate: false, handshakeTimeout: 15_000 });
  const socket = await connectNodeTls(node, target, AbortSignal.timeout(15_000));
  return new WebSocket(upstreamUrl, {
    perMessageDeflate: false,
    handshakeTimeout: 15_000,
    createConnection: (() => socket) as unknown as typeof import("net").createConnection,
  });
}

function bridgeConsole(clientWs: WebSocket, node: VdmNodeRow, ticket: VdmConsoleTicket) {
  const base = node.api_url.replace(/^http/i, "ws").replace(/\/+$/, "");
  const wsPath = ticket.kind === "vnc" ? "/api/ws/vnc" : ticket.kind === "spice" ? "/api/ws/spice" : "/api/ws/term";
  const upstreamUrl = `${base}${wsPath}?ticket=${encodeURIComponent(ticket.nodeTicket)}`;
  relayConsole(clientWs, {
    openUpstream: () => openUpstreamConsole(node, upstreamUrl),
    onUpstreamError: (err) => {
      const message = err instanceof Error ? err.message : String(err);
      app.log.warn({ err: message, node: node.name }, "console upstream failed");
      if (err instanceof NodeRequestError && err.failure === "tls") recordVdmLog(db, "error", node.name, "nodes", `Console refused: ${message}`);
    },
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

export { app };
