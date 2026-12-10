import Database from "better-sqlite3";
import type { FastifyReply } from "fastify";
import { storageQuotaRemainingBytes } from "./security.js";

interface UserLimitsRow {
  max_vms: number;
  max_lxc: number;
  max_docker: number;
  max_storage_gb: number;
  allow_vm_create: number;
  allow_vm_delete: number;
  allow_vm_modify: number;
  allow_lxc_create: number;
  allow_lxc_delete: number;
  allow_docker_create: number;
  allow_docker_delete: number;
  allow_iso_upload: number;
  allow_iso_delete: number;
  allow_storage_manage: number;
  allow_network_manage: number;
}

const DEFAULT_LIMITS: UserLimitsRow = {
  max_vms: -1, max_lxc: -1, max_docker: -1, max_storage_gb: -1,
  allow_vm_create: 0, allow_vm_delete: 0, allow_vm_modify: 0,
  allow_lxc_create: 0, allow_lxc_delete: 0,
  allow_docker_create: 0, allow_docker_delete: 0,
  allow_iso_upload: 0, allow_iso_delete: 0,
  allow_storage_manage: 0, allow_network_manage: 0,
};

function getLimits(db: Database.Database, userId: number): UserLimitsRow {
  const row = db.prepare("SELECT * FROM user_limits WHERE user_id = ?").get(userId) as UserLimitsRow | undefined;
  return row ?? DEFAULT_LIMITS;
}

type ResourceType = "vms" | "lxc" | "docker";

export function checkQuota(db: Database.Database, userId: number, role: string, type: ResourceType): { ok: boolean; reason?: string } {
  if (role === "ADMIN") return { ok: true };
  const limits = getLimits(db, userId);
  const maxKey = type === "vms" ? "max_vms" : type === "lxc" ? "max_lxc" : "max_docker";
  const max = limits[maxKey];
  if (max === 0) return { ok: false, reason: `You are not allowed to create ${type}` };
  if (max === -1) return { ok: true };

  const tableMap: Record<string, string> = { vms: "qemu_vms", lxc: "lxc_containers", docker: "docker_containers" };
  const count = (db.prepare(`SELECT COUNT(*) as c FROM ${tableMap[type]} WHERE user_id = ?`).get(userId) as { c: number }).c;
  if (count >= max) return { ok: false, reason: `Quota exceeded: max ${max} ${type} per user` };
  return { ok: true };
}

export function checkPermission(db: Database.Database, userId: number, role: string, action: keyof UserLimitsRow): { ok: boolean; reason?: string } {
  if (role === "ADMIN") return { ok: true };
  const limits = getLimits(db, userId);
  if (!limits[action]) return { ok: false, reason: `You do not have permission to perform this action` };
  return { ok: true };
}

const GIB = 1024 ** 3;

/**
 * Storage a user is charged for: files they uploaded/downloaded (library and
 * templates) plus the disk size requested when their VMs/containers were
 * created through the panel (machines created before 0.8.20 count as 0).
 */
export function storageUsedBytes(db: Database.Database, userId: number): number {
  const files = (db.prepare("SELECT COALESCE(SUM(size_bytes), 0) AS b FROM iso_files WHERE owner_id = ?").get(userId) as { b: number }).b;
  const templates = (db.prepare("SELECT COALESCE(SUM(size_bytes), 0) AS b FROM templates WHERE owner_id = ?").get(userId) as { b: number }).b;
  const vms = (db.prepare("SELECT COALESCE(SUM(disk_gb), 0) AS g FROM qemu_vms WHERE user_id = ?").get(userId) as { g: number }).g;
  const lxc = (db.prepare("SELECT COALESCE(SUM(disk_gb), 0) AS g FROM lxc_containers WHERE user_id = ?").get(userId) as { g: number }).g;
  return files + templates + (vms + lxc) * GIB;
}

/** Bytes a user may still add under max_storage_gb (Infinity for admins / unlimited). */
export function storageRemainingBytes(db: Database.Database, userId: number, role: string): number {
  if (role === "ADMIN") return Infinity;
  const max = getLimits(db, userId).max_storage_gb;
  if (max < 0) return Infinity;
  return storageQuotaRemainingBytes(max, storageUsedBytes(db, userId));
}

/** Refuse adding `addBytes` when it would exceed the user's storage quota. */
export function checkStorageQuota(db: Database.Database, userId: number, role: string, addBytes: number): { ok: boolean; reason?: string } {
  const remaining = storageRemainingBytes(db, userId, role);
  if (remaining === Infinity) return { ok: true };
  if (addBytes > remaining || remaining <= 0) {
    const max = getLimits(db, userId).max_storage_gb;
    return { ok: false, reason: `Storage quota exceeded: ${max} GB per user (${(remaining / GIB).toFixed(1)} GB left)` };
  }
  return { ok: true };
}

export function replyQuotaError(reply: FastifyReply, result: { ok: boolean; reason?: string }) {
  return reply.status(403).send({ error: result.reason ?? "Forbidden" });
}
