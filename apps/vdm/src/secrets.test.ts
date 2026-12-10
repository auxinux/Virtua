import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildKeyRing,
  decryptSecret,
  encryptSecret,
  encryptWith,
  reencryptStoredSecrets,
  resolveSessionSecret,
  setKeyRingForTests,
} from "./secrets.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "vdm-secrets-"));

afterEach(() => setKeyRingForTests(null));

describe("runtime secrets without an env file", () => {
  it("generates a session secret once, persists it 0600 and reuses it", () => {
    const dir = tmp();
    const first = resolveSessionSecret({}, dir);
    expect(first.length).toBeGreaterThanOrEqual(32);
    expect(first).not.toContain("auxinux-vdm-dev-secret");
    expect(resolveSessionSecret({}, dir)).toBe(first);
    expect(fs.statSync(path.join(dir, "session-secret")).mode & 0o777).toBe(0o600);
    expect(resolveSessionSecret({ AUXINUX_VDM_SESSION_SECRET: "from-env-xxxxxxxxxxxxxxxxxxxxxxxxxxxx" }, dir)).toBe("from-env-xxxxxxxxxxxxxxxxxxxxxxxxxxxx");
  });

  it("generates a persisted encryption key instead of the built-in one", () => {
    const dir = tmp();
    const ring = buildKeyRing({}, dir);
    expect(fs.existsSync(path.join(dir, "encryption-key"))).toBe(true);
    expect(buildKeyRing({}, dir).primary.equals(ring.primary)).toBe(true);
  });
});

describe("adding a dedicated encryption key", () => {
  it("keeps secrets encrypted with the session secret readable, then re-encrypts them", () => {
    const dir = tmp();
    const session = "session-secret-used-as-key-before-0.8.20-xxxx";
    const before = buildKeyRing({ AUXINUX_VDM_SESSION_SECRET: session }, dir);
    const stored = encryptWith(before.primary, "node-token-123");

    // The installer later adds AUXINUX_VDM_ENCRYPTION_KEY next to the session secret.
    const after = buildKeyRing({ AUXINUX_VDM_SESSION_SECRET: session, AUXINUX_VDM_ENCRYPTION_KEY: "dedicated-key-yyyyyyyyyyyyyyyyyyyyyyyyyyyy" }, dir);
    setKeyRingForTests(after);
    expect(decryptSecret(stored)).toBe("node-token-123");

    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE vdm_nodes (id INTEGER PRIMARY KEY, auth_token TEXT);
      CREATE TABLE vdm_shared_storage (id INTEGER PRIMARY KEY, smb_password TEXT, s3_access_key TEXT, s3_secret_key TEXT);
      CREATE TABLE vdm_pbs_remotes (id INTEGER PRIMARY KEY, secret TEXT);
    `);
    db.prepare("INSERT INTO vdm_nodes (auth_token) VALUES (?), (?), (?)").run(stored, "plain-token", encryptSecret("current"));
    db.prepare("INSERT INTO vdm_shared_storage (smb_password) VALUES (?)").run(encryptWith(before.primary, "smb-pass"));
    expect(reencryptStoredSecrets(db)).toEqual({ reencrypted: 3, unreadable: 0 });

    // Now readable with the dedicated key alone.
    setKeyRingForTests({ primary: after.primary, legacy: [] });
    const tokens = (db.prepare("SELECT auth_token FROM vdm_nodes ORDER BY id").all() as Array<{ auth_token: string }>).map((r) => r.auth_token);
    expect(tokens.every((t) => t.startsWith("enc:v1:"))).toBe(true);
    expect(tokens.map((t) => decryptSecret(t))).toEqual(["node-token-123", "plain-token", "current"]);
    expect(decryptSecret((db.prepare("SELECT smb_password FROM vdm_shared_storage").get() as { smb_password: string }).smb_password)).toBe("smb-pass");
    expect(reencryptStoredSecrets(db)).toEqual({ reencrypted: 0, unreadable: 0 });
  });

  it("reads secrets written with the old built-in development key", () => {
    const dir = tmp();
    const legacy = buildKeyRing({ AUXINUX_VDM_SESSION_SECRET: "" }, dir); // persisted key now; dev key is legacy
    const devKeyRing = buildKeyRing({ AUXINUX_VDM_ENCRYPTION_KEY: "auxinux-vdm-development-encryption-key" }, dir);
    const stored = encryptWith(devKeyRing.primary, "s3-secret");
    setKeyRingForTests(legacy);
    expect(decryptSecret(stored)).toBe("s3-secret");
  });

  it("throws on a value no known key can read", () => {
    const dir = tmp();
    const other = buildKeyRing({ AUXINUX_VDM_ENCRYPTION_KEY: "some-other-key-zzzzzzzzzzzzzzzzzzzzzzzzzzzz" }, dir);
    const stored = encryptWith(other.primary, "x");
    setKeyRingForTests(buildKeyRing({ AUXINUX_VDM_ENCRYPTION_KEY: "the-current-key-wwwwwwwwwwwwwwwwwwwwwwwwww" }, tmp()));
    expect(() => decryptSecret(stored)).toThrow(/cannot be decrypted/);
  });
});
