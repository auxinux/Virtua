import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { startSshGuard } from "./sshGuard";

// Many small processes: slow on a loaded machine.
vi.setConfig({ testTimeout: 30_000 });

const root = fs.mkdtempSync(path.join(os.tmpdir(), "virtua-system-"));
const bin = path.join(root, "bin");
const log = path.join(root, "calls.log");
const dropin = path.join(root, "etc/ssh/sshd_config.d/90-auxinux-virtua.conf");
const authorized = path.join(root, "root/.ssh/authorized_keys");
const savedEnv = { ...process.env };
let system: typeof import("./system.js");
let run: (action: string, params?: unknown) => Promise<any>;
const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : []);
const tool = (name: string, body: string) => fs.writeFileSync(path.join(bin, name), `#!/bin/bash\necho "${name} $*" >> ${log}\n${body}\n`, { mode: 0o755 });
/** sshd as configured by our file, unless FAKE_SSHD_OVERRIDE (an earlier file) says otherwise. */
const SSHD = `[ "$1" = -t ] && { [ -n "$FAKE_SSHD_BROKEN" ] && grep -q "Mode password-only" ${dropin} && { echo "bad option" >&2; exit 1; }; exit 0; }
[ -n "$FAKE_SSHD_OVERRIDE" ] && echo "$FAKE_SSHD_OVERRIDE"
grep -v '^#' ${dropin} 2>/dev/null | tr A-Z a-z`;

beforeAll(async () => {
  fs.mkdirSync(bin);
  tool("sshd", SSHD);
  tool("systemctl", `for unit in "\${@:2}"; do case "$unit" in *.service) printf 'Id=%s\\nNames=%s\\nDescription=a=b\\nLoadState=loaded\\nActiveState=active\\nSubState=running\\nUnitFileState=enabled\\n\\n' "$unit" "$unit";; esac; done`);
  Object.assign(process.env, { PATH: `${bin}:${process.env.PATH}`, VIRTUA_SSH_ROOT: root, VIRTUA_SSHD: path.join(bin, "sshd") });
  system = await import("./system.js");
  run = system.handleSystem;
});
afterAll(() => {
  process.env = savedEnv;
  fs.rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  delete process.env.FAKE_SSHD_BROKEN;
  delete process.env.FAKE_SSHD_OVERRIDE;
  for (const dir of ["etc", "root"]) fs.rmSync(path.join(root, dir), { recursive: true, force: true });
  fs.mkdirSync(path.dirname(dropin), { recursive: true });
  fs.mkdirSync(path.dirname(authorized), { recursive: true });
  fs.writeFileSync(path.join(root, "etc/shadow"), "root:$y$j9T$abc:19000::::::\n");
  fs.writeFileSync(authorized, "ssh-ed25519 AAAA admin\n");
  fs.rmSync(log, { force: true });
});

describe("SSH access mode", () => {
  it("puts the previous file back when sshd refuses the new one", async () => {
    await run("system_ssh_set_mode", { mode: "key-only" });
    const before = fs.readFileSync(dropin, "utf8");
    process.env.FAKE_SSHD_BROKEN = "1";
    await expect(run("system_ssh_set_mode", { mode: "password-only" })).rejects.toThrow(/bad option/);
    expect(fs.readFileSync(dropin, "utf8")).toBe(before);
  });

  it("does not turn keys off when another file keeps passwords refused", async () => {
    process.env.FAKE_SSHD_OVERRIDE = "passwordauthentication no\nkbdinteractiveauthentication no";
    // sshd -T prints one value per option: the first one read.
    tool("sshd", SSHD.replace("| tr A-Z a-z", `| tr A-Z a-z | { [ -n "$FAKE_SSHD_OVERRIDE" ] && grep -v -e ^password -e ^kbd || cat; }`));
    await expect(run("system_ssh_set_mode", { mode: "password-only" })).rejects.toThrow(/overrides PasswordAuthentication/);
    expect(fs.existsSync(dropin)).toBe(false);
  });

  it("does not turn keys off when no account has a password", async () => {
    fs.writeFileSync(path.join(root, "etc/shadow"), "root:!:19000::::::\ndebian:!$6$x:19000::::::\n");
    await expect(run("system_ssh_set_mode", { mode: "password-only" })).rejects.toThrow(/no account .* has a password/);
  });

  it.skipIf(process.getuid!() === 0)("keeps the other keys when authorized_keys cannot be read", async () => {
    fs.chmodSync(authorized, 0);
    await expect(run("system_ssh_generate_key")).rejects.toThrow(/EACCES/);
    fs.chmodSync(authorized, 0o600);
    expect(fs.readFileSync(authorized, "utf8")).toBe("ssh-ed25519 AAAA admin\n");
  });
});

it("reads the state of every service with one process", async () => {
  const services = await run("system_services");
  expect(services).toHaveLength(9);
  expect(services[0]).toMatchObject({ name: "auxinuxvirtual-api.service", status: "running", description: "a=b" });
  expect(calls()).toHaveLength(1);
});

it("only follows journal lines written by root", () => {
  let args: string[] = [];
  const stop = startSshGuard({ threshold: () => 5, onBan: async () => {} }, ((_cmd: string, a: string[]) => { args = a; throw new Error("stop"); }) as never);
  stop();
  const groups = args.slice(args.indexOf("SYSLOG_IDENTIFIER=sshd")).join(" ").split(" + ");
  expect(groups).toHaveLength(3);
  for (const group of groups) expect(group).toMatch(/ _UID=0$/);
});
