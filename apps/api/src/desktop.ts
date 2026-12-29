// =============================================================================
//  Virtua Desktop API  (/api/desktop/*)
//
//  Secure API for the Virtua Desktop client. Reuses the panel's RBAC, audit log
//  and one-time WebSocket console tickets. Auth is bearer-token based (the web
//  UI uses cookies; the desktop uses short access tokens + rotating refresh
//  tokens bound to a registered, revocable device).
//
//  Security properties:
//   - Argon2id password hashing (reuses the users table).
//   - Short-lived HMAC access tokens; rotating, hashed-at-rest refresh tokens.
//   - Instant revocation: every request re-checks the device + user are active.
//   - Server-side permission check on EVERY endpoint (ADMIN=all, USER=assigned).
//   - Opaque UUID resource handles: the client never sends a real name/node.
//   - One-time, short-lived console tickets (text + graphical), permission-gated.
//   - Rate limiting on login/pair/refresh; strict input validation (zod).
//   - Full audit trail (user, ip, device, resource, action, result, timestamp).
//   - Security headers + no permissive CORS on the desktop surface.
// =============================================================================
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import type Database from "better-sqlite3";
import * as argon2 from "argon2";
import { randomUUID } from "crypto";
import {
  DesktopLoginSchema,
  DesktopPairSchema,
  DesktopRefreshSchema,
  DesktopLogoutSchema,
  DesktopSnapshotSchema,
  DesktopResourceIdSchema,
  DesktopCreateResourceSchema,
  DesktopUpdateResourceSchema,
  DesktopQuickCreateSchema,
  DesktopLaunchDisposableSchema,
  DesktopDisposableActionSchema,
  DESKTOP_RESOURCE_TYPES,
  type DesktopResourceType,
  type DesktopResourcePermissions,
  type DesktopTaskInfo,
  type DesktopCreateResourceInput,
  type DesktopUpdateResourceInput,
  type DesktopCreateOptions,
  type DesktopQuickCreateInput,
  type DesktopLaunchDisposableInput,
  type DesktopDisposableBase,
  type DisposableAction,
  type BaseInfo,
  type CreateVmInput,
  CreateVmSchema,
  archToQemu,
} from "@auxinux/shared";
import { auditLog } from "./db.js";
import {
  signAccessToken,
  verifyAccessToken,
  generateRefreshToken,
  hashRefreshToken,
  generatePairingCode,
  hashRefreshToken as sha256, // alias: same SHA-256 used for pairing codes
} from "@auxinux/shared/dist/desktop/token.js";

type Role = "ADMIN" | "USER";

export interface DesktopConsoleTicket {
  ticketId: string;
  url: string;
  ttlMs: number;
  /** SPICE session password (spice tickets only) — required for protocol auth */
  password?: string;
}

export interface DesktopResourceRow {
  type: DesktopResourceType;
  node: string;
  /** RBAC key (vm/lxc: name; docker: container id) */
  name: string;
  displayName?: string;
  state: string;
  /** live CPU usage 0–100 */
  cpuPercent?: number;
  /** live memory usage 0–100 */
  memoryPercent?: number;
  /** allocated vCPU count (static config) — VM and LXC only */
  cpuCores?: number;
  /** allocated memory in MiB (static config) — VM and LXC only */
  memoryMib?: number;
  /** allocated disk size in GiB (static config) — LXC only today */
  diskGib?: number;
  ipAddress?: string;
  ipAddresses?: string[];
  uptimeSeconds?: number;
  image?: string;
  owner?: string;
  assignedUsers?: string[];
  /** VM qemu-guest-agent live state (VMs only) */
  qemuGuestAgentEnabled?: boolean;
  qemuGuestAgentRunning?: boolean;
  qemuGuestAgentStatus?: "running" | "stopped" | "not-installed" | "unknown";
  /** VM hardware (VMs only): chipset family (q35 / pc / virt), CPU choice, system disk bus. */
  machine?: string;
  cpuModel?: string;
  periodSpeed?: boolean;
  diskBus?: string;
  /** Image in floppy drive A: (null = empty or no drive). */
  floppy?: string | null;
  /** Disposable overlay on a base (null = ordinary VM). */
  disposable?: { baseId: string; baseLabel: string; strict: boolean } | null;
  /** Quick-create unattended installation in progress. */
  autoInstall?: boolean;
}

export type DesktopPerm = "view" | "console" | "power" | "media" | "snapshot" | "modify" | "delete";

/** The desktop caller as an actor of the shared services (same user + role as the web panel). */
export interface DesktopActor { userId: number; role: Role; username: string; ip: string }

/** What a PATCH changed that only applies later (same runner answers as the web routes). */
export interface DesktopUpdateOutcome {
  node: string;
  name: string;
  /** a change waits for the next full stop/start (floppy drive added/removed while running…) */
  pendingRestart?: boolean;
  messages?: string[];
}

export interface DesktopDeps {
  app: FastifyInstance;
  db: Database.Database;
  /** Stable secret for signing access tokens (server-managed). */
  getTokenSecret: () => string;
  getClientIp: (req: FastifyRequest) => string;
  /** Called after a successful login / pairing (host firewall: exempt the source from bans). */
  onAuthenticated?: (req: FastifyRequest, role: string) => void;
  /** Seconds this address must wait before trying `username` again (0 = allowed). */
  loginLockedFor?: (req: FastifyRequest, username: string) => number;
  /** Failed password from this address (per-address lock, firewall web ban). */
  onLoginFailed?: (req: FastifyRequest, username: string) => void;
  onLoginSucceeded?: (req: FastifyRequest, username: string) => void;
  /** Whether signing in to this account on the web asks for a second factor. */
  requiresSecondFactor?: (userId: number) => boolean;
  /** RBAC — the SAME functions the web panel uses. */
  hasResourcePermission: (userId: number, role: string, type: DesktopResourceType, name: string, perm: DesktopPerm) => boolean;
  /** Whether this user may create a resource of `type` (quota + policy aware). */
  userCanCreate: (userId: number, role: string, type: DesktopResourceType) => boolean;
  /** All resources across enabled nodes (already de-duplicated, with live metrics). */
  listResourcesForDesktop: () => Promise<DesktopResourceRow[]>;
  /** Node-aware power action. */
  runResourceAction: (type: DesktopResourceType, node: string, name: string, action: "start" | "stop" | "restart") => Promise<unknown>;
  /** Node-aware snapshot creation (VM/LXC). */
  createSnapshotForResource: (type: DesktopResourceType, node: string, name: string, input: { name: string; description?: string }) => Promise<unknown>;
  /** Create a resource. Returns the canonical identity so a handle can be minted. */
  createResource: (ctx: { userId: number; role: Role; username: string }, input: DesktopCreateResourceInput)
    => Promise<{ node: string; name: string; displayName?: string }>;
  /** Apply a partial update to a resource (fields filtered per type server-side). */
  updateResource: (res: { type: DesktopResourceType; node: string; name: string }, patch: DesktopUpdateResourceInput, ctx: { userId: number; role: Role; username: string })
    => Promise<DesktopUpdateOutcome>;
  /** Delete a resource cleanly per type. */
  deleteResource: (res: { type: DesktopResourceType; node: string; name: string }, ctx: { userId: number; role: Role }) => Promise<void>;
  /** Catalog for the desktop's "new resource" form (nodes/images/networks/defaults). */
  getCreateOptions: (type: DesktopResourceType, ctx: { userId: number; role: Role }) => Promise<DesktopCreateOptions>;
  /** Quick create (POST /api/vms/quick-create's service). Local node only. */
  quickCreate: (actor: DesktopActor, input: DesktopQuickCreateInput) => Promise<{ taskId?: string; node: string; name: string }>;
  /** Disposable bases of the node (GET /api/disposable/bases's service). */
  listDisposableBases: () => Promise<BaseInfo[]>;
  /** Launch a disposable VM (POST /api/disposable/launch's service). Local node only. */
  launchDisposable: (actor: DesktopActor, input: DesktopLaunchDisposableInput) => Promise<{ node: string; name: string }>;
  /** Stop action of a disposable VM (POST /api/vms/:name/disposable/:action's service, which checks the per-action permission). */
  disposableAction: (actor: DesktopActor, res: { type: DesktopResourceType; node: string; name: string }, action: DisposableAction)
    => Promise<{ status: number; body: unknown }>;
  /** Recent server-side operations the caller is allowed to see. */
  listRecentTasks: (userId: number, role: Role) => DesktopTaskInfo[];
  /** A single task by id (ownership-scoped); null if absent or not visible. */
  getTask: (userId: number, role: Role, taskId: string) => DesktopTaskInfo | null;
  /** Issue a one-time console ticket (kind/route resolved centrally). */
  issueConsoleTicket: (req: FastifyRequest, args: { type: DesktopResourceType; node: string; name: string; mode: "text" | "graphical" | "spice"; userId: number; deviceId: string }) => Promise<DesktopConsoleTicket>;
  /** Current web-session user (for minting pairing codes from the panel). */
  getWebSessionUser: (req: FastifyRequest) => { userId: number; role: Role; username: string } | null;
}

const ACCESS_TTL_SEC = Math.max(60, parseInt(process.env.AUXINUX_DESKTOP_ACCESS_TTL ?? "900", 10) || 900);
// Refresh tokens live 14 days and are rolled forward on every successful refresh.
const REFRESH_TTL_DAYS = Math.max(1, parseInt(process.env.AUXINUX_DESKTOP_REFRESH_TTL_DAYS ?? "14", 10) || 14);
// An active device with no activity for this long is auto-revoked.
const DEVICE_IDLE_DAYS = Math.max(1, parseInt(process.env.AUXINUX_DESKTOP_DEVICE_IDLE_DAYS ?? "14", 10) || 14);
/**
 * A refresh rotates the token; if the answer never reaches the client (network
 * cut, app closed) the client only holds the rotated one. It stays usable this
 * long for the same installation, so a lost response does not sign it out.
 */
export const REFRESH_ROTATION_GRACE_MS = 60_000;
const PAIRING_TTL_MS = Math.max(60_000, parseInt(process.env.AUXINUX_DESKTOP_PAIRING_TTL_MS ?? "600000", 10) || 600_000);

interface UserRow { id: number; username: string; password_hash: string; role: Role; display_name: string | null; suspended: number; must_change_password: number; }
interface DeviceRow { id: string; user_id: number; name: string; installation_id: string | null; revoked: number; revoked_at: string | null; created_at: string; last_seen_at: string | null; }
interface RefreshRow { id: string; device_id: string; token_hash: string; expires_at: string; revoked: number; rotated_at: string | null; }

interface DesktopTokens {
  accessToken: string;
  expiresIn: number;
  refreshToken: string;
  refreshExpiresIn: number;
  device: { id: string; name: string; createdAt: string; lastSeenAt: string | null };
}

/** Result of a refresh attempt, decided inside one transaction. */
type RefreshOutcome =
  | { ok: true; tokens: DesktopTokens; user: UserRow; deviceId: string; graced: boolean }
  | { ok: false; status: 401 | 403; message: string; userId?: number; audit?: { action: string; result: "success" | "error"; details: string } };

interface DesktopAuthContext { userId: number; role: Role; username: string; displayName: string | null; deviceId: string; }

/**
 * The POST /api/vms body for a desktop "new VM" request, validated by the very
 * schema the web route uses (hardware rules included: IDE needs pc, period
 * speed needs a period CPU, x86-only choices refused on ARM64…).
 * `auto` chipset = q35, or i440FX when the IDE bus needs it (as the web wizard
 * switches it); ARM64 is always `virt`.
 */
export function desktopVmCreateInput(input: DesktopCreateResourceInput, storagePool: string):
  { ok: true; data: CreateVmInput } | { ok: false; error: string } {
  // secureBoot requires UEFI firmware — enabling it implies uefi=true.
  // arm64 always boots UEFI (mirrors the web wizard's setArch()).
  const arch = input.architecture ? archToQemu(input.architecture) : undefined;
  if (arch === "aarch64" && input.machine && input.machine !== "auto") {
    return { ok: false, error: "machine: ARM64 VMs use the virt machine (q35 / pc are x86 chipsets)" };
  }
  const machine = arch === "aarch64" ? "virt"
    : input.machine && input.machine !== "auto" ? input.machine
    : input.diskBus === "ide" && !input.secureBoot ? "pc"
    : "q35";
  const parsed = CreateVmSchema.safeParse({
    name: input.name,
    vcpus: input.cpu ?? 2,
    memoryMb: input.memory ?? 2048,
    diskGb: input.disk ?? 20,
    storagePool,
    os: "linux",
    isoFile: input.image,
    ...(input.network ? { bridge: input.network } : {}),
    ...(arch ? { arch } : {}),
    machine,
    ...(input.secureBoot !== undefined ? { secureBoot: input.secureBoot } : {}),
    ...(input.secureBoot || arch === "aarch64" ? { uefi: true } : {}),
    ...(input.tpm2 !== undefined ? { tpmEnabled: input.tpm2 } : {}),
    ...(input.qemuGuestAgent !== undefined ? { qemuAgentEnabled: input.qemuGuestAgent } : {}),
    ...(input.autostart !== undefined ? { autostart: input.autostart } : {}),
    ...(input.gpuModel ? { videoModel: input.gpuModel } : {}),
    ...(input.cpuModel ? { cpuModel: input.cpuModel } : {}),
    ...(input.periodSpeed !== undefined ? { periodSpeed: input.periodSpeed } : {}),
    ...(input.diskBus ? { diskBus: input.diskBus } : {}),
    ...(input.networkModel ? { networkModel: input.networkModel } : {}),
    ...(input.floppyId ? { floppyFile: input.floppyId } : {}),
  });
  if (!parsed.success) return { ok: false, error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") };
  return { ok: true, data: parsed.data };
}

/**
 * Kill refresh tokens for good. `rotated_at` is what makes a token eligible for
 * the rotation grace, so every revocation that is not a rotation clears it.
 */
const KILL_DEVICE_TOKENS_SQL = "UPDATE desktop_refresh_tokens SET revoked = 1, rotated_at = NULL WHERE device_id = ?";

/**
 * Sign every Virtua Desktop of an account out (password change/reset,
 * suspension): devices revoked, refresh tokens dead, access tokens refused.
 * Signing in again reactivates the device.
 */
export function revokeDesktopDevicesOfUser(db: Database.Database, userId: number): number {
  return db.transaction(() => {
    db.prepare("UPDATE desktop_refresh_tokens SET revoked = 1, rotated_at = NULL WHERE device_id IN (SELECT id FROM desktop_devices WHERE user_id = ?)").run(userId);
    return db.prepare("UPDATE desktop_devices SET revoked = 1, revoked_at = datetime('now') WHERE user_id = ? AND revoked = 0").run(userId).changes;
  })();
}

/** Map a forbidden/unauthorized error without leaking internals. */
function fail(status: number, message: string): never {
  throw Object.assign(new Error(message), { statusCode: status, desktopError: true });
}

export function registerDesktopApi(deps: DesktopDeps): void {
  const { app, db } = deps;

  const DEVICE_COLS = "id, user_id, name, installation_id, revoked, revoked_at, created_at, last_seen_at";
  const getUserById = db.prepare("SELECT id, username, password_hash, role, display_name, suspended, must_change_password FROM users WHERE id = ?");
  const getUserByName = db.prepare("SELECT id, username, password_hash, role, display_name, suspended, must_change_password FROM users WHERE username = ?");
  const getDevice = db.prepare(`SELECT ${DEVICE_COLS} FROM desktop_devices WHERE id = ?`);
  const getDeviceByInstallation = db.prepare(`SELECT ${DEVICE_COLS} FROM desktop_devices WHERE user_id = ? AND installation_id = ?`);
  const touchDevice = db.prepare("UPDATE desktop_devices SET last_seen_at = datetime('now'), last_ip = ? WHERE id = ?");

  // ── Per-account "Allow Virtua Desktop" switch ──────────────────────────────
  // Stored as a per-user setting. Default = enabled (absent key ⇒ allowed).
  function isDesktopEnabledForUser(userId: number): boolean {
    const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(`desktop.enabled.${userId}`) as { value?: string } | undefined;
    return row?.value !== "0";
  }
  function setDesktopEnabledForUser(userId: number, enabled: boolean) {
    db.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
      .run(`desktop.enabled.${userId}`, enabled ? "1" : "0");
  }

  /** Mark a device revoked (idempotent) and kill all its refresh tokens. */
  function revokeDevice(deviceId: string) {
    db.prepare("UPDATE desktop_devices SET revoked = 1, revoked_at = COALESCE(revoked_at, datetime('now')) WHERE id = ?").run(deviceId);
    db.prepare(KILL_DEVICE_TOKENS_SQL).run(deviceId);
  }

  /**
   * Auto-revoke an active device that has been idle for > DEVICE_IDLE_DAYS.
   * Returns true if the device is (now) revoked.
   */
  function isDeviceExpired(device: DeviceRow): boolean {
    if (device.revoked) return true;
    if (!device.last_seen_at) return false; // brand-new device, never seen yet
    const lastSeenMs = Date.parse(device.last_seen_at.replace(" ", "T") + "Z");
    if (!Number.isFinite(lastSeenMs)) return false;
    return Date.now() - lastSeenMs > DEVICE_IDLE_DAYS * 86_400_000;
  }

  /**
   * Resolve the device to (re)use for a login/pair with an installationId.
   * Reuses the existing per-installation device (never creates a duplicate),
   * reactivating it if it was revoked. Returns the device id + whether it is new.
   */
  function resolveDeviceForAuth(userId: number, installationId: string | undefined, deviceName: string, fingerprint: string | undefined, ip: string): { deviceId: string; created: boolean } {
    if (installationId) {
      const existing = getDeviceByInstallation.get(userId, installationId) as DeviceRow | undefined;
      if (existing) {
        // Same installation → reuse the SAME authorization. Reactivate if revoked
        // or idle-expired (a fresh credential/pairing check just succeeded).
        const wasInactive = !!existing.revoked || isDeviceExpired(existing);
        db.prepare("UPDATE desktop_devices SET name = ?, fingerprint = COALESCE(?, fingerprint), revoked = 0, revoked_at = NULL, last_seen_at = datetime('now'), last_ip = ? WHERE id = ?")
          .run(deviceName, fingerprint ?? null, ip, existing.id);
        // A reactivated device starts a clean token lineage.
        if (wasInactive) db.prepare(KILL_DEVICE_TOKENS_SQL).run(existing.id);
        return { deviceId: existing.id, created: wasInactive };
      }
    }
    const deviceId = randomUUID();
    db.prepare("INSERT INTO desktop_devices (id, user_id, name, installation_id, fingerprint, last_ip) VALUES (?, ?, ?, ?, ?, ?)")
      .run(deviceId, userId, deviceName, installationId ?? null, fingerprint ?? null, ip);
    return { deviceId, created: true };
  }

  // ── Security headers on the whole desktop surface (no permissive CORS) ──────
  app.addHook("onSend", async (req, reply, payload) => {
    if (req.url.startsWith("/api/desktop/")) {
      reply.header("X-Content-Type-Options", "nosniff");
      reply.header("X-Frame-Options", "DENY");
      reply.header("Referrer-Policy", "no-referrer");
      reply.header("Cache-Control", "no-store");
      // No Access-Control-Allow-Origin → browsers can't call this cross-origin;
      // the native desktop client is unaffected.
    }
    return payload;
  });

  // ── Token + device helpers ──────────────────────────────────────────────────
  function issueTokensForDevice(deviceId: string, user: UserRow, ip: string): DesktopTokens {
    const nowSec = Math.floor(Date.now() / 1000);
    const accessToken = signAccessToken(
      { v: 1, did: deviceId, uid: user.id, role: user.role, iat: nowSec, exp: nowSec + ACCESS_TTL_SEC },
      deps.getTokenSecret(),
    );
    const refreshRaw = generateRefreshToken();
    const refreshId = randomUUID();
    const refreshExpires = new Date(Date.now() + REFRESH_TTL_DAYS * 86_400_000).toISOString();
    db.prepare("INSERT INTO desktop_refresh_tokens (id, device_id, token_hash, expires_at) VALUES (?, ?, ?, ?)")
      .run(refreshId, deviceId, hashRefreshToken(refreshRaw), refreshExpires);
    touchDevice.run(ip, deviceId);
    const device = getDevice.get(deviceId) as DeviceRow;
    return {
      accessToken,
      expiresIn: ACCESS_TTL_SEC,
      refreshToken: refreshRaw,
      refreshExpiresIn: REFRESH_TTL_DAYS * 86_400,
      device: { id: device.id, name: device.name, createdAt: device.created_at, lastSeenAt: device.last_seen_at },
    };
  }

  /** Device + first token pair of a sign-in, all or nothing. */
  const authorizeDevice = db.transaction((user: UserRow, installationId: string | undefined, deviceName: string, fingerprint: string | undefined, ip: string) => {
    const { deviceId, created } = resolveDeviceForAuth(user.id, installationId, deviceName, fingerprint, ip);
    return { deviceId, created, tokens: issueTokensForDevice(deviceId, user, ip) };
  });

  /**
   * Check the presented refresh token, rotate it and mint its successor in one
   * transaction: a failure leaves the presented token valid, and two concurrent
   * refreshes cannot both take the normal path. Refusals are returned (not
   * thrown) so the idle-device revocation below is committed; a database error
   * is thrown and answered as a 5xx, never as a 401 (which signs clients out).
   */
  const refreshDevice = db.transaction((presented: string, installationId: string | undefined, ip: string): RefreshOutcome => {
    const now = Date.now();
    const deny = (message: string, extra: Partial<Extract<RefreshOutcome, { ok: false }>> = {}): RefreshOutcome =>
      ({ ok: false, status: 401, message, ...extra });
    const row = db.prepare("SELECT id, device_id, token_hash, expires_at, revoked, rotated_at FROM desktop_refresh_tokens WHERE token_hash = ?")
      .get(hashRefreshToken(presented)) as RefreshRow | undefined;
    if (!row || new Date(row.expires_at).getTime() < now) return deny("Invalid refresh token");
    const device = getDevice.get(row.device_id) as DeviceRow | undefined;
    if (row.revoked) {
      // Killed by a logout, a device revocation or a password change.
      if (!row.rotated_at) return deny("Invalid refresh token");
      const age = Math.abs(now - Date.parse(row.rotated_at));
      const sameInstallation = !!installationId && !!device?.installation_id && installationId === device.installation_id;
      if (!(age < REFRESH_ROTATION_GRACE_MS) || !sameInstallation) {
        return deny("Invalid refresh token", {
          userId: device?.user_id,
          audit: { action: "desktop.device.refresh", result: "error", details: `device=${row.device_id} reason=rotated-token-reuse` },
        });
      }
    }
    if (!device || device.revoked) return deny("Device revoked");
    // If the client supplies an installationId, it must match the bound device.
    if (installationId && device.installation_id && installationId !== device.installation_id) return deny("Installation mismatch");
    // Idle beyond the window → auto-revoke and refuse.
    if (isDeviceExpired(device)) {
      revokeDevice(device.id);
      return deny("Device expired", {
        userId: device.user_id,
        audit: { action: "desktop.device.revoked", result: "success", details: `device=${device.id} reason=idle-expired` },
      });
    }
    const user = getUserById.get(device.user_id) as UserRow | undefined;
    if (!user || user.suspended) return deny("Account unavailable");
    if (!isDesktopEnabledForUser(user.id)) return { ok: false, status: 403, message: "Virtua Desktop is disabled for this account" };
    // Rotate once: a graced token keeps its original rotation time, so replaying
    // it never extends the window.
    if (!row.revoked) {
      db.prepare("UPDATE desktop_refresh_tokens SET revoked = 1, rotated_at = ? WHERE id = ?").run(new Date(now).toISOString(), row.id);
    }
    // One row per refresh: drop this device's expired ones on the way.
    db.prepare("DELETE FROM desktop_refresh_tokens WHERE device_id = ? AND expires_at < ?").run(device.id, new Date(now).toISOString());
    return { ok: true, tokens: issueTokensForDevice(device.id, user, ip), user, deviceId: device.id, graced: !!row.revoked };
  });

  /** Authenticate a request via the Bearer access token; enforce revocation. */
  function authDesktop(req: FastifyRequest): DesktopAuthContext {
    const header = req.headers.authorization ?? "";
    const m = /^Bearer\s+(.+)$/i.exec(header);
    if (!m) fail(401, "Missing bearer token");
    const payload = verifyAccessToken(m[1].trim(), deps.getTokenSecret());
    if (!payload) fail(401, "Invalid or expired token");
    const device = getDevice.get(payload.did) as DeviceRow | undefined;
    if (!device || device.revoked) fail(401, "Device revoked");
    // Auto-revoke a device that has gone idle beyond the allowed window.
    if (isDeviceExpired(device)) {
      revokeDevice(device.id);
      fail(401, "Device expired");
    }
    const user = getUserById.get(payload.uid) as UserRow | undefined;
    if (!user || user.suspended) fail(401, "Account unavailable");
    // Account-level kill switch: blocks all desktop activity for this user.
    if (!isDesktopEnabledForUser(user.id)) fail(403, "Virtua Desktop is disabled for this account");
    return { userId: user.id, role: user.role, username: user.username, displayName: user.display_name, deviceId: device.id };
  }

  // ── Resource handle (opaque UUID) helpers ──────────────────────────────────
  // Prepared once: the polled inventory resolves one handle per resource.
  const getHandle = db.prepare("SELECT id FROM desktop_resource_handles WHERE resource_type = ? AND node_name = ? AND resource_name = ?");
  function handleFor(type: DesktopResourceType, node: string, name: string): string {
    const existing = getHandle.get(type, node, name) as { id: string } | undefined;
    if (existing) return existing.id;
    const id = randomUUID();
    db.prepare("INSERT OR IGNORE INTO desktop_resource_handles (id, resource_type, node_name, resource_name) VALUES (?, ?, ?, ?)").run(id, type, node, name);
    const row = getHandle.get(type, node, name) as { id: string };
    return row.id;
  }
  function resolveHandle(id: string): { type: DesktopResourceType; node: string; name: string } | null {
    const row = db.prepare("SELECT resource_type, node_name, resource_name FROM desktop_resource_handles WHERE id = ?").get(id) as { resource_type: DesktopResourceType; node_name: string; resource_name: string } | undefined;
    return row ? { type: row.resource_type, node: row.node_name, name: row.resource_name } : null;
  }

  /** Build the full permission set for a resource for the calling user. */
  function permsFor(ctx: DesktopAuthContext, type: DesktopResourceType, name: string): DesktopResourcePermissions {
    const can = (perm: DesktopPerm) => deps.hasResourcePermission(ctx.userId, ctx.role, type, name, perm);
    return {
      canView: true,
      canConsole: can("console"),
      canPower: can("power"),
      canSnapshot: can("snapshot"),
      canModify: can("modify"),
      canDelete: can("delete"),
      canCreate: deps.userCanCreate(ctx.userId, ctx.role, type),
    };
  }

  function formatUptime(seconds?: number): string | undefined {
    if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return undefined;
    const d = Math.floor(seconds / 86400);
    const h = Math.floor((seconds % 86400) / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    if (d > 0) return `${d}j ${h}h`;
    if (h > 0) return `${h}h ${m}m`;
    return `${m}m`;
  }

  /** Resolve an opaque :id to a resource the caller may use at `perm`, else fail. */
  function requireResourceByHandle(ctx: DesktopAuthContext, rawId: unknown, perm: DesktopPerm) {
    const parsed = DesktopResourceIdSchema.safeParse(rawId);
    if (!parsed.success) fail(400, "Invalid resource id");
    const resolved = resolveHandle(parsed.data);
    // 404-as-403 obfuscation: don't reveal whether the handle exists.
    if (!resolved) fail(404, "Resource not found");
    if (!deps.hasResourcePermission(ctx.userId, ctx.role, resolved.type, resolved.name, perm)) {
      fail(403, "Forbidden");
    }
    return resolved;
  }

  const audit = (ctx: { userId?: number; username?: string } | null, req: FastifyRequest, action: string, opts: { resourceType?: string; resourceName?: string; result?: "success" | "error"; details?: string } = {}) => {
    auditLog(db, {
      userId: ctx?.userId ?? null,
      username: ctx?.username ?? null,
      ip: deps.getClientIp(req),
      action,
      resourceType: opts.resourceType,
      resourceName: opts.resourceName,
      result: opts.result ?? "success",
      details: opts.details,
    });
  };

  // Wrap a handler so thrown {statusCode} errors become clean JSON without leaks.
  const handle = (fn: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>) =>
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        return await fn(req, reply);
      } catch (err) {
        const status = (err as { statusCode?: number }).statusCode ?? 500;
        const message = (err as { desktopError?: boolean }).desktopError ? (err as Error).message : "Internal error";
        if (status >= 500) req.log.error({ err }, "desktop api error");
        return reply.status(status).send({ error: message });
      }
    };

  const sensitiveRateLimit = { config: { rateLimit: { max: 10, timeWindow: 60_000 } } };

  // ── AUTH ────────────────────────────────────────────────────────────────────
  app.post("/api/desktop/auth/login", sensitiveRateLimit, handle(async (req, reply) => {
    const parsed = DesktopLoginSchema.safeParse(req.body);
    if (!parsed.success) fail(400, "Invalid request");
    const { username, password, deviceName, deviceFingerprint, installationId } = parsed.data;
    if ((deps.loginLockedFor?.(req, username) ?? 0) > 0) fail(429, "Too many failed attempts from your address. Try again later.");
    const user = getUserByName.get(username) as UserRow | undefined;
    // Constant-ish path: always run a verify to reduce username enumeration timing.
    const ok = user && !user.suspended ? await argon2.verify(user.password_hash, password).catch(() => false) : await argon2.hash("dummy").then(() => false);
    if (!user || user.suspended || !ok) {
      if (!ok) deps.onLoginFailed?.(req, username);
      audit(user ? { userId: user.id, username } : { username }, req, "desktop.login", { result: "error", details: "bad credentials" });
      fail(401, "Invalid credentials");
    }
    if (!isDesktopEnabledForUser(user.id)) {
      audit({ userId: user.id, username }, req, "desktop.login", { result: "error", details: "desktop disabled" });
      fail(403, "Virtua Desktop is disabled for this account");
    }
    // A password alone must not open what the web panel guards with a second
    // factor or a forced password change. A pairing code (minted from a fully
    // signed-in web session) does.
    if (user.must_change_password) {
      audit({ userId: user.id, username }, req, "desktop.login", { result: "error", details: "password change required" });
      fail(403, "Change this account's password in the web panel first");
    }
    if (deps.requiresSecondFactor?.(user.id)) {
      audit({ userId: user.id, username }, req, "desktop.login", { result: "error", details: "second factor required" });
      fail(403, "Two-factor sign-in is active on this account: use a pairing code from the web panel (Account > Virtua Desktop)");
    }
    const ip = deps.getClientIp(req);
    const { deviceId, created, tokens } = authorizeDevice(user, installationId, deviceName, deviceFingerprint, ip);
    audit({ userId: user.id, username }, req, created ? "desktop.device.created" : "desktop.device.reused", { details: `device=${deviceId}${installationId ? " install=" + installationId : ""}` });
    deps.onLoginSucceeded?.(req, username);
    deps.onAuthenticated?.(req, user.role);
    return reply.send(tokens);
  }));

  app.post("/api/desktop/devices/pair", sensitiveRateLimit, handle(async (req, reply) => {
    const parsed = DesktopPairSchema.safeParse(req.body);
    if (!parsed.success) fail(400, "Invalid request");
    const { pairingCode, deviceName, deviceFingerprint, installationId } = parsed.data;
    const codeHash = sha256(pairingCode.trim().toUpperCase());
    const row = db.prepare("SELECT id, user_id, expires_at, used_at FROM desktop_pairing_codes WHERE code_hash = ?").get(codeHash) as { id: string; user_id: number; expires_at: string; used_at: string | null } | undefined;
    if (!row || row.used_at || new Date(row.expires_at).getTime() < Date.now()) {
      audit(null, req, "desktop.pair", { result: "error", details: "invalid or expired code" });
      fail(401, "Invalid or expired pairing code");
    }
    const user = getUserById.get(row.user_id) as UserRow | undefined;
    if (!user || user.suspended) fail(401, "Account unavailable");
    if (!isDesktopEnabledForUser(user.id)) fail(403, "Virtua Desktop is disabled for this account");
    db.prepare("UPDATE desktop_pairing_codes SET used_at = datetime('now') WHERE id = ?").run(row.id);
    const ip = deps.getClientIp(req);
    const { deviceId, created, tokens } = authorizeDevice(user, installationId, deviceName, deviceFingerprint, ip);
    audit({ userId: user.id, username: user.username }, req, created ? "desktop.device.created" : "desktop.device.reused", { details: `device=${deviceId} via=pair${installationId ? " install=" + installationId : ""}` });
    deps.onAuthenticated?.(req, user.role);
    return reply.send(tokens);
  }));

  app.post("/api/desktop/auth/refresh", { config: { rateLimit: { max: 60, timeWindow: 60_000 } } }, handle(async (req, reply) => {
    const parsed = DesktopRefreshSchema.safeParse(req.body);
    if (!parsed.success) fail(400, "Invalid request");
    // Refresh TTL rolls to 14 days from now; last_seen_at is renewed.
    const outcome = refreshDevice.immediate(parsed.data.refreshToken, parsed.data.installationId, deps.getClientIp(req));
    if (!outcome.ok) {
      if (outcome.audit) audit({ userId: outcome.userId }, req, outcome.audit.action, { result: outcome.audit.result, details: outcome.audit.details });
      fail(outcome.status, outcome.message);
    }
    audit({ userId: outcome.user.id, username: outcome.user.username }, req, "desktop.device.refreshed", { details: `device=${outcome.deviceId}${outcome.graced ? " rotation-grace" : ""}` });
    return reply.send(outcome.tokens);
  }));

  app.post("/api/desktop/auth/logout", handle(async (req, reply) => {
    const parsed = DesktopLogoutSchema.safeParse(req.body);
    if (!parsed.success) fail(400, "Invalid request");
    const tokenHash = hashRefreshToken(parsed.data.refreshToken);
    const row = db.prepare("SELECT id, device_id FROM desktop_refresh_tokens WHERE token_hash = ?").get(tokenHash) as { id: string; device_id: string } | undefined;
    // Resolve the device from the token, or (fallback) from installationId if the
    // token is already gone but the client still wants to disconnect this device.
    let deviceId = row?.device_id;
    if (!deviceId && parsed.data.installationId) {
      // We don't know the user here (no bearer required for logout), so only act
      // when the refresh token resolves a device; an installationId alone is not
      // enough to revoke someone else's device.
      deviceId = undefined;
    }
    if (deviceId) {
      const device = getDevice.get(deviceId) as DeviceRow | undefined;
      // Logout = disconnect THIS device: revoke the device + all its refresh tokens.
      if (device && parsed.data.installationId && device.installation_id && parsed.data.installationId !== device.installation_id) {
        // Token/installation mismatch → don't revoke; just drop the presented token.
        if (row) db.prepare("UPDATE desktop_refresh_tokens SET revoked = 1, rotated_at = NULL WHERE id = ?").run(row.id);
      } else {
        revokeDevice(deviceId);
        audit(device ? { userId: device.user_id } : null, req, "desktop.device.revoked", { details: `device=${deviceId} reason=logout` });
      }
    }
    return reply.send({ ok: true });
  }));

  // Mint a pairing code FROM THE WEB PANEL (uses the existing browser session).
  app.post("/api/desktop/pairing-codes", { config: { rateLimit: { max: 20, timeWindow: 60_000 } } }, handle(async (req, reply) => {
    const sessionUser = deps.getWebSessionUser(req);
    if (!sessionUser) fail(401, "Authentication required");
    db.prepare("DELETE FROM desktop_pairing_codes WHERE expires_at < ? OR used_at IS NOT NULL").run(new Date().toISOString());
    const code = generatePairingCode();
    const id = randomUUID();
    const expiresAt = new Date(Date.now() + PAIRING_TTL_MS).toISOString();
    db.prepare("INSERT INTO desktop_pairing_codes (id, code_hash, user_id, expires_at) VALUES (?, ?, ?, ?)")
      .run(id, sha256(code), sessionUser.userId, expiresAt);
    audit({ userId: sessionUser.userId, username: sessionUser.username }, req, "desktop.pairing-code.create");
    return reply.send({ code, expiresInMs: PAIRING_TTL_MS });
  }));

  // List the web-session user's paired desktop devices (for the panel UI).
  app.get("/api/desktop/my-devices", handle(async (req, reply) => {
    const sessionUser = deps.getWebSessionUser(req);
    if (!sessionUser) fail(401, "Authentication required");
    const rows = db.prepare(
      "SELECT id, name, installation_id, revoked, revoked_at, created_at, last_seen_at, last_ip FROM desktop_devices WHERE user_id = ? ORDER BY created_at DESC",
    ).all(sessionUser.userId) as Array<{ id: string; name: string; installation_id: string | null; revoked: number; revoked_at: string | null; created_at: string; last_seen_at: string | null; last_ip: string | null }>;
    return reply.send(rows.map((r) => ({
      id: r.id, name: r.name, installationId: r.installation_id, revoked: !!r.revoked,
      status: r.revoked ? "revoked" : "active",
      createdAt: r.created_at, revokedAt: r.revoked_at, lastSeenAt: r.last_seen_at, lastIp: r.last_ip,
    })));
  }));

  // ── Account settings (per-user "Allow Virtua Desktop") ─────────────────────
  app.get("/api/desktop/account", handle(async (req, reply) => {
    const sessionUser = deps.getWebSessionUser(req);
    if (!sessionUser) fail(401, "Authentication required");
    return reply.send({ desktopEnabled: isDesktopEnabledForUser(sessionUser.userId) });
  }));

  app.put("/api/desktop/account", handle(async (req, reply) => {
    const sessionUser = deps.getWebSessionUser(req);
    if (!sessionUser) fail(401, "Authentication required");
    const body = req.body as { enabled?: unknown } | undefined;
    if (typeof body?.enabled !== "boolean") fail(400, "Body must include { enabled: boolean }");
    setDesktopEnabledForUser(sessionUser.userId, body.enabled);
    audit({ userId: sessionUser.userId, username: sessionUser.username }, req, body.enabled ? "desktop.account.enabled" : "desktop.account.disabled");
    return reply.send({ desktopEnabled: body.enabled });
  }));

  // Revoke ALL of the session user's desktop devices in one click (+ their tokens).
  app.post("/api/desktop/my-devices/revoke-all", handle(async (req, reply) => {
    const sessionUser = deps.getWebSessionUser(req);
    if (!sessionUser) fail(401, "Authentication required");
    const devices = db.prepare("SELECT id FROM desktop_devices WHERE user_id = ? AND revoked = 0").all(sessionUser.userId) as Array<{ id: string }>;
    for (const d of devices) revokeDevice(d.id);
    audit({ userId: sessionUser.userId, username: sessionUser.username }, req, "desktop.device.revoked", { details: `revoke-all count=${devices.length}` });
    return reply.send({ ok: true, revoked: devices.length });
  }));

  // Hard-delete all REVOKED devices of the session user (clean up the list).
  app.post("/api/desktop/my-devices/purge-revoked", handle(async (req, reply) => {
    const sessionUser = deps.getWebSessionUser(req);
    if (!sessionUser) fail(401, "Authentication required");
    const info = db.prepare("DELETE FROM desktop_devices WHERE user_id = ? AND revoked = 1").run(sessionUser.userId);
    audit({ userId: sessionUser.userId, username: sessionUser.username }, req, "desktop.device.purge", { details: `removed=${info.changes}` });
    return reply.send({ ok: true, removed: info.changes });
  }));

  // Revoke one of the session user's devices (instant cut-off + token revocation).
  app.delete("/api/desktop/my-devices/:id", handle(async (req, reply) => {
    const sessionUser = deps.getWebSessionUser(req);
    if (!sessionUser) fail(401, "Authentication required");
    const id = (req.params as { id: string }).id;
    const owned = db.prepare("SELECT id, revoked FROM desktop_devices WHERE id = ? AND user_id = ?").get(id, sessionUser.userId) as { id: string; revoked: number } | undefined;
    if (!owned) fail(404, "Device not found");
    if (owned.revoked) {
      // Already revoked → hard-delete it (removes it from the list + its tokens via cascade).
      db.prepare("DELETE FROM desktop_devices WHERE id = ?").run(id);
      audit({ userId: sessionUser.userId, username: sessionUser.username }, req, "desktop.device.delete", { details: `device=${id}` });
    } else {
      revokeDevice(id);
      audit({ userId: sessionUser.userId, username: sessionUser.username }, req, "desktop.device.revoked", { details: `device=${id}` });
    }
    return reply.send({ ok: true });
  }));

  // ── ME ────────────────────────────────────────────────────────────────────
  app.get("/api/desktop/me", handle(async (req, reply) => {
    const ctx = authDesktop(req);
    touchDevice.run(deps.getClientIp(req), ctx.deviceId);
    const device = getDevice.get(ctx.deviceId) as DeviceRow;
    return reply.send({
      user: { id: ctx.userId, username: ctx.username, displayName: ctx.displayName, role: ctx.role },
      device: { id: device.id, name: device.name, createdAt: device.created_at, lastSeenAt: device.last_seen_at },
      capabilities: {
        isAdmin: ctx.role === "ADMIN",
        canCreate: {
          vm: deps.userCanCreate(ctx.userId, ctx.role, "vm"),
          lxc: deps.userCanCreate(ctx.userId, ctx.role, "lxc"),
          docker: deps.userCanCreate(ctx.userId, ctx.role, "docker"),
        },
      },
    });
  }));

  // ── RESOURCES ───────────────────────────────────────────────────────────────
  const serializeResource = (ctx: DesktopAuthContext, r: DesktopResourceRow) => {
    // qemu-guest-agent block — VMs only (recomputed live in listResourcesForDesktop).
    const guestAgent = r.type === "vm"
      ? {
          guestAgent: {
            installed: (r.qemuGuestAgentStatus ?? "unknown") !== "not-installed",
            running: r.qemuGuestAgentRunning ?? false,
            status: r.qemuGuestAgentStatus ?? "unknown",
          },
          qemuGuestAgentEnabled: r.qemuGuestAgentEnabled ?? false,
          qemuGuestAgentRunning: r.qemuGuestAgentRunning ?? false,
          qemuGuestAgentStatus: r.qemuGuestAgentStatus ?? "unknown",
          machine: r.machine,
          cpuModel: r.cpuModel,
          periodSpeed: r.periodSpeed,
          diskBus: r.diskBus,
          floppy: r.floppy ?? null,
          disposable: r.disposable ?? null,
          autoInstall: r.autoInstall ?? false,
        }
      : {};
    return {
      id: handleFor(r.type, r.node, r.name),
      type: r.type,
      name: r.name,
      displayName: r.displayName ?? r.name,
      state: r.state,
      node: r.node,
      cpuPercent: r.cpuPercent,
      memoryPercent: r.memoryPercent,
      cpuCores: r.cpuCores,
      memoryMib: r.memoryMib,
      diskGib: r.diskGib,
      ipAddress: r.ipAddress,
      ipAddresses: r.ipAddresses,
      uptimeSeconds: r.uptimeSeconds,
      uptime: formatUptime(r.uptimeSeconds),
      image: r.image,
      owner: r.owner,
      assignedUsers: r.assignedUsers,
      ...guestAgent,
      permissions: permsFor(ctx, r.type, r.name),
    };
  };

  app.get("/api/desktop/resources", handle(async (req, reply) => {
    const ctx = authDesktop(req);
    const all = await deps.listResourcesForDesktop();
    // Never expose a resource the caller can't view.
    const visible = all.filter((r) => deps.hasResourcePermission(ctx.userId, ctx.role, r.type, r.name, "view"));
    return reply.send(visible.map((r) => serializeResource(ctx, r)));
  }));

  // Catalog for the "new resource" form. Static route → matched before /:id.
  app.get("/api/desktop/resources/create-options", handle(async (req, reply) => {
    const ctx = authDesktop(req);
    const rawType = (req.query as { type?: string }).type;
    if (!rawType || !(DESKTOP_RESOURCE_TYPES as readonly string[]).includes(rawType)) {
      fail(400, "Query param 'type' must be one of: vm, lxc, docker");
    }
    const type = rawType as DesktopResourceType;
    // Only users who may create this type get a (useful) catalog.
    if (!deps.userCanCreate(ctx.userId, ctx.role, type)) fail(403, "Forbidden");
    const options = await deps.getCreateOptions(type, { userId: ctx.userId, role: ctx.role });
    return reply.send(options);
  }));

  app.get("/api/desktop/resources/:id", handle(async (req, reply) => {
    const ctx = authDesktop(req);
    const res = requireResourceByHandle(ctx, (req.params as { id: string }).id, "view");
    const all = await deps.listResourcesForDesktop();
    const live = all.find((r) => r.type === res.type && r.node === res.node && r.name === res.name);
    const row: DesktopResourceRow = live ?? { type: res.type, node: res.node, name: res.name, state: "unknown" };
    return reply.send({ ...serializeResource(ctx, row), id: (req.params as { id: string }).id });
  }));

  // ── RESOURCE LIFECYCLE (create / update / delete) ───────────────────────────
  const lifecycleRateLimit = { config: { rateLimit: { max: 20, timeWindow: 60_000 } } };

  app.post("/api/desktop/resources", lifecycleRateLimit, handle(async (req, reply) => {
    const ctx = authDesktop(req);
    const parsed = DesktopCreateResourceSchema.safeParse(req.body);
    if (!parsed.success) fail(400, "Invalid request");
    const input = parsed.data;
    if (!deps.userCanCreate(ctx.userId, ctx.role, input.type)) {
      audit(ctx, req, `desktop.${input.type}.create`, { resourceType: input.type, resourceName: input.name, result: "error", details: "forbidden" });
      fail(403, "Forbidden");
    }
    try {
      const created = await deps.createResource(
        { userId: ctx.userId, role: ctx.role, username: ctx.username },
        input,
      );
      const id = handleFor(input.type, created.node, created.name);
      audit(ctx, req, `desktop.${input.type}.create`, { resourceType: input.type, resourceName: created.name });
      return reply.send({
        ok: true,
        resource: {
          id, type: input.type, name: created.name, displayName: created.displayName ?? created.name,
          node: created.node, state: "unknown", permissions: permsFor(ctx, input.type, created.name),
        },
      });
    } catch (err) {
      audit(ctx, req, `desktop.${input.type}.create`, { resourceType: input.type, resourceName: input.name, result: "error" });
      const desktopError = (err as { desktopError?: boolean }).desktopError;
      fail(desktopError ? (err as { statusCode?: number }).statusCode ?? 502 : 502, desktopError ? (err as Error).message : "Create failed");
    }
  }));

  app.patch("/api/desktop/resources/:id", lifecycleRateLimit, handle(async (req, reply) => {
    const ctx = authDesktop(req);
    const res = requireResourceByHandle(ctx, (req.params as { id: string }).id, "modify");
    const parsed = DesktopUpdateResourceSchema.safeParse(req.body);
    if (!parsed.success) fail(400, "Invalid request");
    const hardwareFields = (["machine", "cpuModel", "periodSpeed", "floppyId"] as const).filter((key) => parsed.data[key] !== undefined);
    if (res.type !== "vm" && hardwareFields.length > 0) fail(400, `${hardwareFields.join(", ")}: VM only`);
    // Drive A: is removable media: same `media` right as the web floppy routes.
    if (parsed.data.floppyId !== undefined && !deps.hasResourcePermission(ctx.userId, ctx.role, res.type, res.name, "media")) fail(403, "Forbidden");
    try {
      const updated = await deps.updateResource(res, parsed.data, { userId: ctx.userId, role: ctx.role, username: ctx.username });
      // Keep the SAME opaque id stable across a rename: re-point the handle row
      // (renameDesktopResource already repointed it) and reuse the caller's id.
      const id = handleFor(res.type, updated.node, updated.name);
      audit(ctx, req, `desktop.${res.type}.update`, { resourceType: res.type, resourceName: updated.name, details: Object.keys(parsed.data).join(",") });
      const all = await deps.listResourcesForDesktop();
      const live = all.find((r) => r.type === res.type && r.node === updated.node && r.name === updated.name);
      const row: DesktopResourceRow = live ?? { type: res.type, node: updated.node, name: updated.name, state: "unknown" };
      // Chipset / CPU / period speed are written to the definition: a running
      // VM picks them up at its next full stop/start (as in the web panel).
      const messages = [...(updated.messages ?? [])];
      const running = row.state === "running" || row.state === "paused";
      const hardwareChanged = parsed.data.cpuModel !== undefined || parsed.data.periodSpeed !== undefined || (parsed.data.machine !== undefined && parsed.data.machine !== "auto");
      if (hardwareChanged && running) messages.push("Hardware changes apply at the next full stop/start");
      const pendingRestart = !!updated.pendingRestart || (hardwareChanged && running);
      return reply.send({ ok: true, resource: { ...serializeResource(ctx, row), id }, pendingRestart, ...(messages.length > 0 ? { messages } : {}) });
    } catch (err) {
      audit(ctx, req, `desktop.${res.type}.update`, { resourceType: res.type, resourceName: res.name, result: "error" });
      const status = (err as { statusCode?: number }).statusCode ?? 502;
      fail(status, (err as { desktopError?: boolean }).desktopError ? (err as Error).message : "Update failed");
    }
  }));

  app.delete("/api/desktop/resources/:id", lifecycleRateLimit, handle(async (req, reply) => {
    const ctx = authDesktop(req);
    const res = requireResourceByHandle(ctx, (req.params as { id: string }).id, "delete");
    try {
      await deps.deleteResource(res, { userId: ctx.userId, role: ctx.role });
      audit(ctx, req, `desktop.${res.type}.delete`, { resourceType: res.type, resourceName: res.name });
      return reply.send({ ok: true });
    } catch (err) {
      audit(ctx, req, `desktop.${res.type}.delete`, { resourceType: res.type, resourceName: res.name, result: "error" });
      fail(502, (err as { desktopError?: boolean }).desktopError ? (err as Error).message : "Delete failed");
    }
  }));

  // ── QUICK CREATE / DISPOSABLE VMs ───────────────────────────────────────────
  // Thin wrappers over the web panel's services (same validation, RBAC, quota,
  // tasks and audit); only the opaque handles and defaults are desktop-side.
  const actorOf = (ctx: DesktopAuthContext, req: FastifyRequest): DesktopActor =>
    ({ userId: ctx.userId, role: ctx.role, username: ctx.username, ip: deps.getClientIp(req) });

  /** Turn a service/runner failure into a clean desktop error (message kept when it is one of ours). */
  const failFrom = (err: unknown, fallback: string): never => {
    const desktopError = (err as { desktopError?: boolean }).desktopError;
    fail(desktopError ? (err as { statusCode?: number }).statusCode ?? 502 : 502, desktopError ? (err as Error).message : fallback);
  };

  /** A resource just created on `node`: its live entry, else a minimal one. */
  const freshResource = async (ctx: DesktopAuthContext, node: string, name: string) => {
    const all = await deps.listResourcesForDesktop();
    const live = all.find((r) => r.type === "vm" && r.node === node && r.name === name);
    return serializeResource(ctx, live ?? { type: "vm", node, name, state: "unknown" });
  };

  app.post("/api/desktop/quick-create", lifecycleRateLimit, handle(async (req, reply) => {
    const ctx = authDesktop(req);
    const parsed = DesktopQuickCreateSchema.safeParse(req.body);
    if (!parsed.success) fail(400, "Invalid request");
    if (!deps.userCanCreate(ctx.userId, ctx.role, "vm")) {
      audit(ctx, req, "desktop.vm.quick-create", { resourceType: "vm", resourceName: parsed.data.name, result: "error", details: "forbidden" });
      fail(403, "Forbidden");
    }
    try {
      const created = await deps.quickCreate(actorOf(ctx, req), parsed.data);
      audit(ctx, req, "desktop.vm.quick-create", { resourceType: "vm", resourceName: created.name, details: parsed.data.os });
      return reply.status(202).send({ taskId: created.taskId, resourceId: handleFor("vm", created.node, created.name), name: created.name });
    } catch (err) {
      audit(ctx, req, "desktop.vm.quick-create", { resourceType: "vm", resourceName: parsed.data.name, result: "error" });
      failFrom(err, "Quick create failed");
    }
  }));

  app.get("/api/desktop/disposable/bases", handle(async (req, reply) => {
    authDesktop(req);
    const bases = await deps.listDisposableBases();
    const out: DesktopDisposableBase[] = bases.map((b) => ({
      id: b.id, label: b.label, os: b.os, architecture: b.architecture,
      cpu: b.cpu, memoryMib: b.memoryMib, diskGib: b.diskGib, size: b.sizeBytes, inUse: b.inUse,
    }));
    return reply.send(out);
  }));

  app.post("/api/desktop/disposable/launch", lifecycleRateLimit, handle(async (req, reply) => {
    const ctx = authDesktop(req);
    const parsed = DesktopLaunchDisposableSchema.safeParse(req.body);
    if (!parsed.success) fail(400, "Invalid request");
    if (!deps.userCanCreate(ctx.userId, ctx.role, "vm")) {
      audit(ctx, req, "desktop.vm.disposable.launch", { resourceType: "vm", result: "error", details: `base=${parsed.data.baseId} forbidden` });
      fail(403, "Forbidden");
    }
    try {
      const launched = await deps.launchDisposable(actorOf(ctx, req), parsed.data);
      audit(ctx, req, "desktop.vm.disposable.launch", { resourceType: "vm", resourceName: launched.name, details: `base=${parsed.data.baseId}${parsed.data.strict ? " strict" : ""}` });
      return reply.send(await freshResource(ctx, launched.node, launched.name));
    } catch (err) {
      audit(ctx, req, "desktop.vm.disposable.launch", { resourceType: "vm", result: "error", details: `base=${parsed.data.baseId}` });
      failFrom(err, "Launch failed");
    }
  }));

  app.post("/api/desktop/resources/:id/disposable/:action", lifecycleRateLimit, handle(async (req, reply) => {
    const ctx = authDesktop(req);
    const params = req.params as { id: string; action: string };
    // `view` here; the service then requires delete / modify per action (as on the web).
    const res = requireResourceByHandle(ctx, params.id, "view");
    if (res.type !== "vm") fail(400, "Only VMs can be disposable");
    const action = DesktopDisposableActionSchema.safeParse(params.action);
    if (!action.success) fail(400, `Invalid action. Allowed: ${DesktopDisposableActionSchema.options.join(", ")}`);
    try {
      const result = await deps.disposableAction(actorOf(ctx, req), res, action.data);
      audit(ctx, req, `desktop.vm.disposable.${action.data}`, { resourceType: "vm", resourceName: res.name });
      if (result.status === 202) {
        // convert: long copy, tracked as a task.
        return reply.status(202).send({ ok: true, taskId: (result.body as { id?: string } | null)?.id, task: result.body });
      }
      return reply.send({ ok: true, result: result.body });
    } catch (err) {
      audit(ctx, req, `desktop.vm.disposable.${action.data}`, { resourceType: "vm", resourceName: res.name, result: "error" });
      failFrom(err, "Disposable action failed");
    }
  }));

  // ── TASKS (recent server-side operations) ───────────────────────────────────
  app.get("/api/desktop/tasks", handle(async (req, reply) => {
    const ctx = authDesktop(req);
    return reply.send(deps.listRecentTasks(ctx.userId, ctx.role));
  }));

  // Single task by id (for clients that poll an async operation to completion).
  app.get("/api/desktop/tasks/:taskId", handle(async (req, reply) => {
    const ctx = authDesktop(req);
    const task = deps.getTask(ctx.userId, ctx.role, (req.params as { taskId: string }).taskId);
    if (!task) fail(404, "Task not found");
    return reply.send(task);
  }));

  // ── ACTIONS ───────────────────────────────────────────────────────────────
  const powerAction = (action: "start" | "stop" | "restart") => handle(async (req, reply) => {
    const ctx = authDesktop(req);
    const res = requireResourceByHandle(ctx, (req.params as { id: string }).id, "power");
    try {
      const result = await deps.runResourceAction(res.type, res.node, res.name, action);
      audit(ctx, req, `desktop.${res.type}.${action}`, { resourceType: res.type, resourceName: res.name });
      return reply.send({ ok: true, result });
    } catch (err) {
      audit(ctx, req, `desktop.${res.type}.${action}`, { resourceType: res.type, resourceName: res.name, result: "error" });
      fail(502, "Action failed");
    }
  });
  app.post("/api/desktop/resources/:id/actions/start", powerAction("start"));
  app.post("/api/desktop/resources/:id/actions/stop", powerAction("stop"));
  app.post("/api/desktop/resources/:id/actions/restart", powerAction("restart"));

  app.post("/api/desktop/resources/:id/actions/snapshot", handle(async (req, reply) => {
    const ctx = authDesktop(req);
    const res = requireResourceByHandle(ctx, (req.params as { id: string }).id, "snapshot");
    if (res.type === "docker") fail(400, "Snapshots are not supported for Docker containers");
    const parsed = DesktopSnapshotSchema.safeParse(req.body);
    if (!parsed.success) fail(400, "Invalid snapshot request");
    try {
      const result = await deps.createSnapshotForResource(res.type, res.node, res.name, parsed.data);
      audit(ctx, req, `desktop.${res.type}.snapshot`, { resourceType: res.type, resourceName: res.name, details: parsed.data.name });
      return reply.send({ ok: true, result });
    } catch (err) {
      audit(ctx, req, `desktop.${res.type}.snapshot`, { resourceType: res.type, resourceName: res.name, result: "error" });
      fail(502, "Snapshot failed");
    }
  }));

  // ── CONSOLE TICKETS (one-time, short-lived) ─────────────────────────────────
  app.post("/api/desktop/resources/:id/console/text-ticket", { config: { rateLimit: { max: 30, timeWindow: 60_000 } } }, handle(async (req, reply) => {
    const ctx = authDesktop(req);
    const res = requireResourceByHandle(ctx, (req.params as { id: string }).id, "console");
    const ticket = await deps.issueConsoleTicket(req, { type: res.type, node: res.node, name: res.name, mode: "text", userId: ctx.userId, deviceId: ctx.deviceId });
    audit(ctx, req, `desktop.${res.type}.console.text`, { resourceType: res.type, resourceName: res.name });
    return reply.send({ ticket: ticket.ticketId, url: ticket.url, expiresInMs: ticket.ttlMs, kind: "text" });
  }));

  app.post("/api/desktop/resources/:id/console/graphical-ticket", { config: { rateLimit: { max: 30, timeWindow: 60_000 } } }, handle(async (req, reply) => {
    const ctx = authDesktop(req);
    const res = requireResourceByHandle(ctx, (req.params as { id: string }).id, "console");
    if (res.type !== "vm") fail(400, "Graphical console is only available for VMs");
    const ticket = await deps.issueConsoleTicket(req, { type: res.type, node: res.node, name: res.name, mode: "graphical", userId: ctx.userId, deviceId: ctx.deviceId });
    audit(ctx, req, `desktop.${res.type}.console.graphical`, { resourceType: res.type, resourceName: res.name });
    return reply.send({ ticket: ticket.ticketId, url: ticket.url, expiresInMs: ticket.ttlMs, kind: "graphical" });
  }));

  app.post("/api/desktop/resources/:id/console/spice-ticket", { config: { rateLimit: { max: 30, timeWindow: 60_000 } } }, handle(async (req, reply) => {
    const ctx = authDesktop(req);
    const res = requireResourceByHandle(ctx, (req.params as { id: string }).id, "console");
    if (res.type !== "vm") fail(400, "SPICE console is only available for VMs");
    const ticket = await deps.issueConsoleTicket(req, { type: res.type, node: res.node, name: res.name, mode: "spice", userId: ctx.userId, deviceId: ctx.deviceId });
    audit(ctx, req, `desktop.${res.type}.console.spice`, { resourceType: res.type, resourceName: res.name });
    return reply.send({ ticket: ticket.ticketId, url: ticket.url, expiresInMs: ticket.ttlMs, kind: "spice", password: ticket.password });
  }));
}
