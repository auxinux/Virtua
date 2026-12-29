import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import {
  AnonymousAuditLimiter,
  LoginGuard,
  chooseInitialAdminPassword,
  classifyJoin,
  generateInitialPassword,
  isJoinTokenUsable,
  parseBooleanQuery,
  parseDbTimestamp,
  removeInitialAdminPasswordFile,
  hideContainerSecrets,
  hideNotePasswords,
  standbyAllowsRequest,
  writeInitialAdminPasswordFile,
} from "./security.js";

describe("join token expiry", () => {
  const now = Date.parse("2026-12-10T12:00:00.000Z");

  it("refuses a token that expired earlier the same day", () => {
    // The old SQL check compared this string with "2026-12-10 12:00:00" and
    // kept the token valid until midnight.
    expect(isJoinTokenUsable("2026-12-10T09:00:00.000Z", now)).toBe(false);
  });

  it("accepts a token that has not expired yet", () => {
    expect(isJoinTokenUsable("2026-12-10T12:05:00.000Z", now)).toBe(true);
  });

  it("reads SQLite datetime() values as UTC", () => {
    expect(parseDbTimestamp("2026-12-10 12:00:00")).toBe(now);
    expect(isJoinTokenUsable("2026-12-10 11:59:59", now)).toBe(false);
    expect(isJoinTokenUsable("2026-12-10 12:00:01", now)).toBe(true);
  });

  it("refuses unreadable or missing expiries", () => {
    expect(isJoinTokenUsable("garbage", now)).toBe(false);
    expect(isJoinTokenUsable(null, now)).toBe(false);
  });
});

describe("join over an existing node", () => {
  it("is a new node when the name is free", () => {
    expect(classifyJoin(null, "tok")).toBe("new");
  });

  it("is a re-join only with the node's current token", () => {
    expect(classifyJoin("node-token-1", "node-token-1")).toBe("rejoin");
  });

  it("is a conflict with any other token (a join token cannot repoint a node)", () => {
    expect(classifyJoin("node-token-1", "attacker-token")).toBe("conflict");
    expect(classifyJoin("", "")).toBe("conflict");
  });
});

describe("parseBooleanQuery", () => {
  it("treats the string \"false\" as false", () => {
    expect(parseBooleanQuery("false", true)).toBe(false);
    expect(parseBooleanQuery("0", true)).toBe(false);
    expect(parseBooleanQuery("true", false)).toBe(true);
    expect(parseBooleanQuery(true, false)).toBe(true);
  });

  it("falls back for absent or unknown values", () => {
    expect(parseBooleanQuery(undefined, true)).toBe(true);
    expect(parseBooleanQuery("maybe", false)).toBe(false);
  });
});

describe("LoginGuard", () => {
  it("locks one (account, address) pair after 10 failures in an hour, for 15 minutes", () => {
    const guard = new LoginGuard();
    const t0 = 1_000_000;
    for (let i = 0; i < 9; i += 1) expect(guard.recordFailure("admin", "203.0.113.5", t0 + i)).toBe(false);
    expect(guard.lockedFor("admin", "203.0.113.5", t0 + 10)).toBe(0);
    expect(guard.recordFailure("admin", "203.0.113.5", t0 + 10)).toBe(true);
    expect(guard.lockedFor("admin", "203.0.113.5", t0 + 11)).toBe(15 * 60);
    expect(guard.lockedFor("admin", "203.0.113.5", t0 + 10 + 15 * 60_000)).toBe(0);
  });

  it("never locks the account for other addresses, nor other accounts", () => {
    const guard = new LoginGuard();
    for (let i = 0; i < 10; i += 1) guard.recordFailure("admin", "203.0.113.5", 1_000 + i);
    expect(guard.lockedFor("admin", "198.51.100.7", 2_000)).toBe(0);
    expect(guard.lockedFor("bob", "203.0.113.5", 2_000)).toBe(0);
  });

  it("forgets failures older than the window and resets on success", () => {
    const guard = new LoginGuard();
    for (let i = 0; i < 9; i += 1) guard.recordFailure("admin", "a", i);
    expect(guard.recordFailure("admin", "a", 60 * 60_000 + 1)).toBe(false);
    for (let i = 0; i < 9; i += 1) guard.recordFailure("admin", "b", i);
    guard.recordSuccess("admin", "b");
    expect(guard.recordFailure("admin", "b", 20)).toBe(false);
  });
});

describe("AnonymousAuditLimiter", () => {
  it("bounds rows per address and reports what was dropped once", () => {
    const limiter = new AnonymousAuditLimiter(2, 100, 60_000);
    expect(limiter.allow("x", 0).allowed).toBe(true);
    expect(limiter.allow("x", 1).allowed).toBe(true);
    expect(limiter.allow("x", 2).allowed).toBe(false);
    expect(limiter.allow("x", 3).allowed).toBe(false);
    expect(limiter.allow("y", 4).allowed).toBe(true);
    const next = limiter.allow("x", 60_001);
    expect(next).toEqual({ allowed: true, flushSuppressed: 2 });
  });

  it("has a global ceiling", () => {
    const limiter = new AnonymousAuditLimiter(10, 3, 60_000);
    expect(["a", "b", "c", "d"].map((ip) => limiter.allow(ip, 0).allowed)).toEqual([true, true, true, false]);
  });
});

describe("standby instance", () => {
  it("only lets reads and sign-in through", () => {
    expect(standbyAllowsRequest("GET", "/api/vdm/nodes")).toBe(true);
    expect(standbyAllowsRequest("POST", "/api/vdm/auth/login")).toBe(true);
    expect(standbyAllowsRequest("POST", "/api/vdm/join")).toBe(false);
    expect(standbyAllowsRequest("POST", "/api/desktop/auth/login")).toBe(false);
    expect(standbyAllowsRequest("DELETE", "/api/vdm/vms/n1/vm1")).toBe(false);
  });
});

describe("initial admin password", () => {
  it("is random and long unless an explicit 8+ character password is given", () => {
    const a = generateInitialPassword();
    expect(a).toMatch(/^[A-HJ-NP-Za-km-z2-9]{20}$/);
    expect(generateInitialPassword()).not.toBe(a);
    expect(chooseInitialAdminPassword(undefined).generated).toBe(true);
    expect(chooseInitialAdminPassword("short").generated).toBe(true);
    expect(chooseInitialAdminPassword("admin123")).toEqual({ password: "admin123", generated: false });
  });

  it("is written 0600 and removed once changed", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vdm-initial-"));
    try {
      const file = writeInitialAdminPasswordFile(dir, "Secret-Password-1");
      expect(fs.readFileSync(file, "utf8")).toBe("Secret-Password-1\n");
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      removeInitialAdminPasswordFile(dir);
      expect(fs.existsSync(file)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("what a viewer sees", () => {
  it("hides container environment values, not their names", () => {
    expect(hideContainerSecrets({ id: "a", env: ["DB_PASSWORD=x=y", "PATH=/bin", "FLAG"] })).toEqual({ id: "a", env: ["DB_PASSWORD=••••••", "PATH=••••••", "FLAG"] });
    expect(hideContainerSecrets({ id: "a" })).toEqual({ id: "a" });
  });

  it("hides the passwords written in notes", () => {
    const notes = "Créée le 1er — compte debian, mot de passe initial : aB3xY — à changer\nIP : 10.0.0.2";
    expect(hideNotePasswords({ notes })).toEqual({ notes: "Créée le 1er — compte debian, mot de passe initial : •••••• — à changer\nIP : 10.0.0.2" });
  });
});
