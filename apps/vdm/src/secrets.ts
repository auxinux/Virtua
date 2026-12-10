import { createCipheriv, createDecipheriv, createHash, randomBytes } from "crypto";
import * as fs from "fs";
import * as path from "path";
import type Database from "better-sqlite3";
// Not imported from db.ts: importing it would freeze its paths before callers
// (tests) set AUXINUX_VDM_DATA_DIR.
const dataDir = () => process.env.AUXINUX_VDM_DATA_DIR ?? "/var/lib/auxinux-vdm";

const PREFIX = "enc:v1:";
/** Key material used by versions that started without any configured secret. */
const DEV_FALLBACK = "auxinux-vdm-development-encryption-key";

export const SESSION_SECRET_FILE = "session-secret";
export const ENCRYPTION_KEY_FILE = "encryption-key";

function readPersistedSecret(dir: string, fileName: string): string | null {
  try {
    const value = fs.readFileSync(path.join(dir, fileName), "utf8").trim();
    return value.length >= 32 ? value : null;
  } catch {
    return null;
  }
}

/**
 * A random secret kept in the VDM data directory (0600), created on first use.
 * Used when /etc/auxinux-vdm.env is missing or incomplete, so the VDM never
 * falls back to a secret written in its source code.
 */
export function loadOrCreatePersistedSecret(fileName: string, dir = dataDir()): string {
  const existing = readPersistedSecret(dir, fileName);
  if (existing) return existing;
  const value = randomBytes(48).toString("base64");
  const file = path.join(dir, fileName);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${value}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  return value;
}

/** Session cookie signing secret: the environment, else a persisted random one. */
export function resolveSessionSecret(env: NodeJS.ProcessEnv = process.env, dir = dataDir()): string {
  const configured = env.AUXINUX_VDM_SESSION_SECRET?.trim();
  if (configured) return configured;
  try {
    const secret = loadOrCreatePersistedSecret(SESSION_SECRET_FILE, dir);
    console.warn(`[vdm] AUXINUX_VDM_SESSION_SECRET is not set — using the random secret persisted in ${path.join(dir, SESSION_SECRET_FILE)}`);
    return secret;
  } catch (error) {
    // Unwritable data directory: a per-process random secret only costs the
    // open sessions at the next restart.
    console.error("[vdm] could not persist a session secret, using an ephemeral one:", error);
    return randomBytes(48).toString("base64");
  }
}

export interface KeyRing {
  primary: Buffer;
  /** Older key materials still accepted for decryption (then re-encrypted). */
  legacy: Buffer[];
}

const deriveKey = (material: string) => createHash("sha256").update(material).digest();

/**
 * Encryption key ring.
 *
 * Primary key material, in order: AUXINUX_VDM_ENCRYPTION_KEY, the session
 * secret from the environment (how versions before the dedicated key worked),
 * or a random key persisted in the data directory.
 *
 * Every material an older setup could have used stays readable: adding a
 * dedicated AUXINUX_VDM_ENCRYPTION_KEY to an existing installation used to make
 * every stored secret (node tokens, SMB/S3 credentials) undecryptable.
 */
export function buildKeyRing(env: NodeJS.ProcessEnv = process.env, dir = dataDir()): KeyRing {
  const dedicated = env.AUXINUX_VDM_ENCRYPTION_KEY?.trim() || null;
  const session = env.AUXINUX_VDM_SESSION_SECRET?.trim() || null;
  let primaryMaterial = dedicated ?? session;
  if (!primaryMaterial) {
    try {
      primaryMaterial = loadOrCreatePersistedSecret(ENCRYPTION_KEY_FILE, dir);
      console.warn(`[vdm] AUXINUX_VDM_ENCRYPTION_KEY is not set — stored secrets use the random key persisted in ${path.join(dir, ENCRYPTION_KEY_FILE)}`);
    } catch (error) {
      console.error("[vdm] could not persist an encryption key; stored secrets use the legacy built-in key:", error);
      primaryMaterial = DEV_FALLBACK;
    }
  }
  const legacyMaterials = [session, readPersistedSecret(dir, ENCRYPTION_KEY_FILE), DEV_FALLBACK]
    .filter((m): m is string => !!m && m !== primaryMaterial);
  return {
    primary: deriveKey(primaryMaterial),
    legacy: [...new Set(legacyMaterials)].map(deriveKey),
  };
}

let ring: KeyRing | null = null;
function keyRing(): KeyRing {
  ring ??= buildKeyRing();
  return ring;
}

/** Tests only: use an explicit key ring. */
export function setKeyRingForTests(next: KeyRing | null): void {
  ring = next;
}

export function encryptWith(key: Buffer, value: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${PREFIX}${Buffer.concat([iv, tag, encrypted]).toString("base64url")}`;
}

function decryptWith(key: Buffer, payload: Buffer): string {
  const iv = payload.subarray(0, 12);
  const tag = payload.subarray(12, 28);
  const encrypted = payload.subarray(28);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
}

export function encryptSecret(value: string | null | undefined): string | null {
  if (!value) return value ?? null;
  if (value.startsWith(PREFIX)) return value;
  return encryptWith(keyRing().primary, value);
}

/** Decrypt, telling whether the value needs re-encryption with the primary key. */
export function decryptSecretDetailed(value: string, ringOverride?: KeyRing): { plain: string; stale: boolean } {
  if (!value.startsWith(PREFIX)) return { plain: value, stale: true };
  const payload = Buffer.from(value.slice(PREFIX.length), "base64url");
  if (payload.length < 29) throw new Error("Invalid encrypted secret");
  const keys = ringOverride ?? keyRing();
  try {
    return { plain: decryptWith(keys.primary, payload), stale: false };
  } catch {
    for (const key of keys.legacy) {
      try { return { plain: decryptWith(key, payload), stale: true }; } catch { /* next */ }
    }
  }
  throw new Error("Stored secret cannot be decrypted with the configured key");
}

export function decryptSecret(value: string | null | undefined): string {
  if (!value) return "";
  return decryptSecretDetailed(value).plain;
}

/** Columns holding secrets written through encryptSecret(). */
const SECRET_COLUMNS: Array<{ table: string; column: string }> = [
  { table: "vdm_nodes", column: "auth_token" },
  { table: "vdm_shared_storage", column: "smb_password" },
  { table: "vdm_shared_storage", column: "s3_access_key" },
  { table: "vdm_shared_storage", column: "s3_secret_key" },
  { table: "vdm_pbs_remotes", column: "secret" },
];

/**
 * Bring every stored secret onto the primary key: values readable only with a
 * legacy key, and clear-text values (the installer seeds the first node token
 * in clear), are re-encrypted. Undecryptable values are left untouched.
 */
export function reencryptStoredSecrets(db: Database.Database): { reencrypted: number; unreadable: number } {
  let reencrypted = 0;
  let unreadable = 0;
  db.transaction(() => {
    for (const { table, column } of SECRET_COLUMNS) {
      const rows = db.prepare(`SELECT rowid AS rid, ${column} AS value FROM ${table} WHERE ${column} IS NOT NULL AND ${column} != ''`).all() as Array<{ rid: number; value: string }>;
      for (const row of rows) {
        try {
          const { plain, stale } = decryptSecretDetailed(row.value);
          if (!stale) continue;
          db.prepare(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`).run(encryptWith(keyRing().primary, plain), row.rid);
          reencrypted += 1;
        } catch {
          unreadable += 1;
        }
      }
    }
  })();
  return { reencrypted, unreadable };
}
