/**
 * Real-kernel integration test of the host firewall (see firewall-netns.sh).
 * Runs as fake root inside `unshare -rn`: everything happens in throw-away
 * network namespaces, the machine's own firewall is never touched.
 *
 *   B "Internet" 10.99.0.2 / fd99::2 ──veth── A "host" 10.99.0.1 / fd99::1
 *                                             A 10.99.1.1 ──veth── C "guest VM" 10.99.1.2
 */
import { execSync, spawn, type ChildProcess } from "child_process";
import * as fs from "fs";
import * as path from "path";
import * as fwNs from "../src/handlers/firewall.ts";
// The runner is CommonJS: from this ESM script its exports sit under `default`.
const fw: typeof fwNs = (fwNs as unknown as { default?: typeof fwNs }).default ?? fwNs;

import * as apiStateNs from "../../api/src/firewallState.ts";
const apiState: typeof apiStateNs = (apiStateNs as unknown as { default?: typeof apiStateNs }).default ?? apiStateNs;

const results: Array<{ id: string; name: string; ok: boolean; detail?: string }> = [];
const children: ChildProcess[] = [];

function sh(cmd: string): string {
  return execSync(cmd, { shell: "/bin/bash", stdio: ["ignore", "pipe", "pipe"] }).toString();
}
function shOk(cmd: string): boolean {
  try { sh(cmd); return true; } catch { return false; }
}
function check(id: string, name: string, ok: boolean, detail?: string) {
  results.push({ id, name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${id} ${name}${detail && !ok ? ` — ${detail}` : ""}`);
}
function netns(): number {
  const child = spawn("unshare", ["-n", "sleep", "3600"], { stdio: "ignore" });
  children.push(child);
  return child.pid!;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── Topology ────────────────────────────────────────────────────────────────
const B = netns();
const C = netns();
await sleep(300);
sh(`ip link set lo up
ip link add vh type veth peer name vp && ip link set vp netns ${B}
ip addr add 10.99.0.1/24 dev vh && ip -6 addr add fd99::1/64 dev vh nodad && ip link set vh up
nsenter -t ${B} -n sh -c 'ip link set lo up; ip addr add 10.99.0.2/24 dev vp; ip -6 addr add fd99::2/64 dev vp nodad; ip link set vp up'
ip link add gh type veth peer name gp && ip link set gp netns ${C}
ip addr add 10.99.1.1/24 dev gh && ip link set gh up
nsenter -t ${C} -n sh -c 'ip link set lo up; ip addr add 10.99.1.2/24 dev gp; ip link set gp up; ip route add default via 10.99.1.1'
echo 1 > /proc/sys/net/ipv4/ip_forward`);

const LISTENER = `
import socket, sys, threading, time
fam6 = sys.argv[1] == "6"
for p in sys.argv[2:]:
    s = socket.socket(socket.AF_INET6 if fam6 else socket.AF_INET)
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    if fam6: s.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
    s.bind(("::" if fam6 else "0.0.0.0", int(p))); s.listen(64)
    def loop(s=s):
        while True:
            c, _ = s.accept(); c.close()
    threading.Thread(target=loop, daemon=True).start()
time.sleep(3600)
`;
const HOST_PORTS = [22, 80, 443, 3389, 5000, 5001, 5002, 5003, 8081, 8441];
children.push(spawn("python3", ["-c", LISTENER, "6", ...HOST_PORTS.map(String)], { stdio: "ignore" }));
children.push(spawn("nsenter", ["-t", String(C), "-n", "python3", "-c", LISTENER, "4", "80", "81"], { stdio: "ignore" }));
await sleep(700);

/** Real TCP connect from the "Internet" namespace. */
function reach(host: string, port: number): boolean {
  const fam = host.includes(":") ? "AF_INET6" : "AF_INET";
  return shOk(`nsenter -t ${B} -n python3 -c "import socket,sys; s=socket.socket(socket.${fam}); s.settimeout(0.7); sys.exit(0 if s.connect_ex(('${host}',${port}))==0 else 1)"`);
}
const V4 = "10.99.0.1";
const V6 = "fd99::1";
function expectPorts(id: string, label: string, open: number[], closed: number[], families: string[] = [V4, V6]) {
  const bad: string[] = [];
  for (const h of families) {
    for (const p of open) if (!reach(h, p)) bad.push(`${h}:${p} should be OPEN`);
    for (const p of closed) if (reach(h, p)) bad.push(`${h}:${p} should be CLOSED`);
  }
  check(id, label, bad.length === 0, bad.join(", "));
}

// ── Third-party state: Docker, libvirt, NetBird ─────────────────────────────
const setupThirdParty = () => sh(`iptables -N DOCKER-USER && iptables -A DOCKER-USER -j RETURN && iptables -I FORWARD 1 -j DOCKER-USER
iptables -N DOCKER-FORWARD && iptables -A DOCKER-FORWARD -o docker0 -j DROP && iptables -A FORWARD -j DOCKER-FORWARD
iptables -P FORWARD DROP
iptables -t nat -N DOCKER && iptables -t nat -A PREROUTING -m addrtype --dst-type LOCAL -j DOCKER
iptables -N LIBVIRT_INP && iptables -A LIBVIRT_INP -i virbr0 -p udp --dport 67 -j ACCEPT && iptables -I INPUT 1 -j LIBVIRT_INP
nft -f - <<'EOF'
table ip netbird {
	chain netbird-acl-input-rules {
		iifname "wt0" tcp dport 3389 accept
	}
	chain netbird-input {
		type filter hook input priority filter; policy accept;
		iifname "wt0" jump netbird-acl-input-rules
	}
}
EOF`);
setupThirdParty();
const thirdPartySnapshot = () => [
  sh("iptables -S DOCKER-USER"), sh("iptables -S DOCKER-FORWARD"), sh("iptables -S LIBVIRT_INP"),
  sh("iptables -t nat -S DOCKER"), sh("iptables -S FORWARD | head -1"), sh("nft list table ip netbird"),
].join("\n");
const thirdPartyBefore = thirdPartySnapshot();

// ── T0: reproduce the reported state (pre-0.8.16 firewall + installer) ─────
sh(`iptables -N AUXINUX_INPUT
iptables -A AUXINUX_INPUT -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT
iptables -A AUXINUX_INPUT -i lo -j ACCEPT
iptables -A AUXINUX_INPUT -p tcp --dport 22 -j ACCEPT
iptables -A AUXINUX_INPUT -p tcp --dport 8441 -j ACCEPT
iptables -A AUXINUX_INPUT -j DROP
iptables -A INPUT -j AUXINUX_INPUT`);
// Installer run of a later apt upgrade (old configure_firewall, iptables branch):
for (const port of [8441, 80, 443, 3389]) sh(`iptables -C INPUT -p tcp --dport ${port} -j ACCEPT 2>/dev/null || iptables -I INPUT -p tcp --dport ${port} -j ACCEPT`);
expectPorts("T0", "reported bug reproduced: 3389/80/443 reachable despite AUXINUX_INPUT DROP (IPv4), everything open in IPv6", [3389, 80, 443, 22, 8441], [], [V4]);
expectPorts("T0b", "pre-0.8.16: IPv6 had no protection at all", [3389, 5000, 22], [], [V6]);

// ── T1: apply the new firewall ──────────────────────────────────────────────
const baseConfig = {
  enabled: true,
  apiPort: 8441,
  sshPort: 22,
  protectSsh: true,
  webPorts: [{ key: "admin:webui", port: 8441, protocol: "tcp", label: "Virtua web UI" }],
  trustedInterfaces: [],
  rules: [
    { key: "rule:1", enabled: true, type: "allow", protocol: "tcp", hostPort: 5000 },
    { key: "rule:2", enabled: true, type: "allow", protocol: "tcp", hostPort: 5001, sourceCidr: "10.99.0.200/32" },
    { key: "rule:3", enabled: true, type: "allow", protocol: "tcp", hostPort: 5002, sourceCidr: "fd99::2/128" },
    { key: "rule:4", enabled: true, type: "forward", protocol: "tcp", hostPort: 8080, targetIp: "10.99.1.2", targetPort: 80 },
    { key: "rule:5", enabled: false, type: "allow", protocol: "tcp", hostPort: 5003 },
  ],
};
const apply = (cfg: Record<string, unknown>) => fw.handleFirewall("network_firewall_apply", cfg) as Promise<fwNs.ApplyResult>;
const status = () => fw.handleFirewall("network_firewall_status", {}) as Promise<Record<string, any>>;

const r1 = await apply(baseConfig);
check("T1", "apply succeeds (validated with nft -c / iptables-restore --test, then atomic load)", r1.ok === true && r1.enabled === true);
expectPorts("T1a", "only allowed ports reachable (IPv4 + IPv6): 22, 8441, 5000 open; 80/443/3389/8081 + disabled rule 5003 closed", [22, 8441, 5000], [80, 443, 3389, 8081, 5003]);
expectPorts("T1b", "source-restricted rules: 5001 (other IPv4 source) closed; 5002 open in IPv6 only", [5002], [5001], [V6]);
expectPorts("T1c", "IPv4 rule for 5002 not created (IPv6-only source)", [], [5001, 5002], [V4]);
check("T1d", "VM port forward works through Docker's FORWARD DROP policy (B → host:8080 → guest:80)", reach(V4, 8080));
check("T1e", "legacy installer ACCEPT rules removed (one-shot migration, logged)",
  !/--dport (3389|80|443|8441) -j ACCEPT/.test(sh("iptables -S INPUT")) && /removed .*3389/.test(fs.readFileSync(path.join(process.env.AUXINUX_FIREWALL_DIR!, "migration-0.8.16.log"), "utf8")));
check("T1f", "AUXINUX_INPUT mirror is first in INPUT (IPv4 + IPv6) and never drops",
  sh("iptables -S INPUT").split("\n")[1] === "-A INPUT -j AUXINUX_INPUT" && sh("ip6tables -S INPUT").split("\n")[1] === "-A INPUT -j AUXINUX_INPUT"
  && !/-j DROP/.test(sh("iptables -S AUXINUX_INPUT") + sh("ip6tables -S AUXINUX_INPUT")));
check("T1g", "third-party chains untouched (DOCKER-USER, DOCKER-FORWARD, LIBVIRT_INP, nat DOCKER, FORWARD policy, nft table netbird)", thirdPartySnapshot() === thirdPartyBefore);

// ── T2: bypass attempts ─────────────────────────────────────────────────────
sh(`iptables -I INPUT 1 -p tcp --dport 3389 -j ACCEPT
ip6tables -I INPUT 1 -p tcp --dport 3389 -j ACCEPT
iptables -I INPUT 1 -p tcp --dport 443 -j ACCEPT
iptables -P INPUT ACCEPT; ip6tables -P INPUT ACCEPT
nft add table inet rogue && nft add chain inet rogue in '{ type filter hook input priority -300; policy accept; }' && nft add rule inet rogue in tcp dport 3389 accept`);
expectPorts("T2", "ACCEPTs inserted before every chain (iptables, ip6tables, other nft table at priority -300) cannot open 3389/443", [22, 8441], [3389, 443]);

// ── T3: web UI shows what the kernel enforces ──────────────────────────────
const st = await status();
const comments: string[] = st.effectiveInputRules.map((r: { comment: string }) => r.comment);
check("T3a", "status reads the kernel: enforced, in sync, IPv4+IPv6", st.enabled === true && st.inSync === true && st.desiredEnabled === true);
check("T3b", "every reachable port has an effective rule; disabled rule absent",
  ["virtua:admin:ssh", "virtua:admin:webui", "virtua:rule:1", "virtua:rule:2", "virtua:rule:3"].every((c) => comments.includes(c)) && !comments.includes("virtua:rule:5"));
check("T3c", "forward rule reported as applied", st.appliedForwardKeys.includes("virtua:rule:4"));
check("T3d", "third-party ACCEPT 3389 listed and flagged", st.thirdPartyInputRules.some((r: { rule: string; opens: boolean }) => r.rule.includes("--dport 3389") && r.opens));
check("T3e", "default-deny counter counts the dropped probes", st.defaultDenyPackets > 0);
{
  // What the web UI displays (DB rules + protected ports) vs what is really open.
  const dbRules = baseConfig.rules.map((r) => ({ id: r.key.split(":")[1], sourceKind: "manual" as const, enabled: r.enabled, protocol: r.protocol as "tcp", hostPort: r.hostPort }));
  const shown = apiState.withAppliedState(dbRules, st as never);
  const displayedPorts = new Set([
    ...st.protectedPorts.map((p: { port: number; protocol: string }) => `${p.port}/${p.protocol}`),
    ...shown.filter((r) => r.appliedState === "applied").map((r) => `${r.hostPort}/${r.protocol}`),
  ]);
  const hidden = apiState.openPortsFromKernel(st as never).filter((p) => !displayedPorts.has(p));
  const reallyOpen = [22, 80, 443, 3389, 5000, 5001, 5002, 5003, 8081, 8441].filter((p) => reach(V4, p) || reach(V6, p)).map((p) => `${p}/tcp`);
  const unexplained = reallyOpen.filter((p) => !displayedPorts.has(p));
  check("T3f", "UI ↔ kernel: no open port is hidden from the UI; every enabled rule shown as applied",
    hidden.length === 0 && unexplained.length === 0 && shown.filter((r) => r.enabled).every((r) => r.appliedState === "applied"),
    `hidden=${hidden.join(",")} unexplained=${unexplained.join(",")} states=${shown.map((r) => r.id + ":" + r.appliedState).join(",")}`);
}
sh("iptables -D INPUT -p tcp --dport 3389 -j ACCEPT; ip6tables -D INPUT -p tcp --dport 3389 -j ACCEPT; iptables -D INPUT -p tcp --dport 443 -j ACCEPT; nft delete table inet rogue");

// ── T4: Resync is idempotent and never re-opens anything ───────────────────
const norm = (s: string) => s.replace(/counter packets \d+ bytes \d+/g, "counter").replace(/\[\d+:\d+\]/g, "");
const tableBefore = norm(sh("nft -t list table inet auxinux_virtua"));
const iptBefore = norm(sh("iptables -S; iptables -t nat -S; ip6tables -S"));
await apply(baseConfig);
await apply(baseConfig);
check("T4a", "Resync x2: identical kernel ruleset (nft + iptables + ip6tables)",
  norm(sh("nft -t list table inet auxinux_virtua")) === tableBefore && norm(sh("iptables -S; iptables -t nat -S; ip6tables -S")) === iptBefore);
// A rule looking like the legacy ones, added by an admin after migration, is not removed by Resync.
sh("iptables -A INPUT -p tcp -m tcp --dport 80 -j ACCEPT");
await apply(baseConfig);
check("T4b", "Resync does not delete third-party rules after the one-shot migration", /--dport 80 -j ACCEPT/.test(sh("iptables -S INPUT")));
expectPorts("T4c", "…and that third-party ACCEPT still does not open the port", [], [80]);
sh("iptables -D INPUT -p tcp -m tcp --dport 80 -j ACCEPT");

// ── T5: persistence — reboot, nftables restart, watchdog ───────────────────
const bootFile = path.join(process.env.AUXINUX_FIREWALL_DIR!, "virtua.nft");
const unitFile = path.join(process.env.AUXINUX_SYSTEMD_UNIT_DIR!, "auxinux-virtua-firewall.service");
check("T5a", "boot ruleset + systemd unit written", fs.existsSync(bootFile) && fs.readFileSync(unitFile, "utf8").includes(`ExecStart=/usr/sbin/nft -f ${bootFile}`));
sh("nft flush ruleset"); // == fresh kernel after a reboot (iptables-nft rules live in nft too)
check("T5b", "simulated reboot: no rule at all before the boot unit runs (3389 open)", reach(V4, 3389));
sh(`nft -f ${bootFile}`); // what auxinux-virtua-firewall.service does at boot
expectPorts("T5c", "boot unit alone restores default-deny before the API starts", [22, 8441, 5000], [3389, 80, 443]);
setupThirdParty(); // Docker / libvirt / NetBird start after the boot unit and rebuild their chains
await apply(baseConfig); // API startup sync
check("T5d", "API startup sync restores mirror + forwards", reach(V4, 8080) && sh("iptables -S INPUT").split("\n")[1] === "-A INPUT -j AUXINUX_INPUT");
sh("nft delete table inet auxinux_virtua"); // nftables.service restart / manual flush
check("T5e", "table removed behind Virtua's back → port exposed", reach(V4, 3389));
await fw.runFirewallWatchdogOnce();
expectPorts("T5f", "watchdog reloads the persisted ruleset", [22, 8441], [3389]);

// ── T6: admin access protection — automatic rollback ───────────────────────
const t6 = await apply({ ...baseConfig, protectSsh: false, changeId: "t6-change", confirmTimeoutSec: 15 });
check("T6a", "risky change applied with a confirmation deadline", !!t6.pendingConfirm && !reach(V4, 22));
check("T6b", "backup rollback armed through systemd-run", fs.readFileSync(path.join(process.env.AUXINUX_SYSTEMD_UNIT_DIR!, "calls"), "utf8").includes("systemd-run"));
await sleep(16_500);
const st6 = await status();
check("T6c", "not confirmed → previous rules restored automatically (SSH reachable again)", reach(V4, 22) && reach(V6, 22) && st6.lastRollback?.changeId === "t6-change");
const conf6 = await fw.handleFirewall("network_firewall_confirm", { changeId: "t6-change" }) as { rolledBack?: boolean };
check("T6d", "late confirmation is refused and reports the rollback", conf6.rolledBack === true);
check("T6e", "the unconfirmed change never reached the boot ruleset", fs.readFileSync(bootFile, "utf8").includes('tcp dport 22 accept comment "virtua:admin:ssh"'));

const withRule = { ...baseConfig, rules: [...baseConfig.rules, { key: "rule:6", enabled: true, type: "allow", protocol: "tcp", hostPort: 5003 }] };
const t7 = await apply({ ...withRule, changeId: "t7-change", confirmTimeoutSec: 30 });
const conf7 = await fw.handleFirewall("network_firewall_confirm", { changeId: t7.pendingConfirm!.changeId }) as { confirmed?: boolean };
check("T6f", "confirmed change is kept and persisted", conf7.confirmed === true && reach(V4, 5003) && fs.readFileSync(bootFile, "utf8").includes("virtua:rule:6"));

// ── T7: invalid input never reaches the kernel ─────────────────────────────
const snap = norm(sh("nft -t list table inet auxinux_virtua"));
let rejected = false;
try {
  await apply({ ...baseConfig, rules: [{ key: "rule:9", enabled: true, type: "allow", protocol: "tcp", hostPort: 5000, sourceCidr: "0.0.0.0/0 tcp dport 3389 accept" }] });
} catch { rejected = true; }
let rejectedKey = false;
try {
  await apply({ ...baseConfig, rules: [{ key: 'x" accept; tcp dport 3389 accept comment "', enabled: true, type: "allow", protocol: "tcp", hostPort: 5000 }] });
} catch { rejectedKey = true; }
check("T7", "injection attempts rejected, kernel unchanged", rejected && rejectedKey && norm(sh("nft -t list table inet auxinux_virtua")) === snap);

// ── T8: web UI port can never be dropped ────────────────────────────────────
await apply({ ...withRule, webPorts: [] });
expectPorts("T8", "config without web ports: 8441 still allowed (invariant)", [8441], [3389]);

// ── T9: update — the new installer opens nothing ───────────────────────────
const before9 = sh("iptables -S INPUT; ip6tables -S INPUT");
const repo = process.env.VIRTUA_REPO!;
sh(`step(){ :; }; info(){ :; }; warn(){ :; }; success(){ :; }; AUXINUX_PORT=8441
source <(sed -n '/^configure_firewall()/,/^}/p' '${repo}/INSTALL/install.sh')
PATH=/nonexistent-ufw:$PATH configure_firewall`);
check("T9", "install.sh configure_firewall (run on every apt upgrade) adds no INPUT rule", sh("iptables -S INPUT; ip6tables -S INPUT") === before9);
expectPorts("T9b", "after update: still closed", [22, 8441], [3389, 80, 443]);

// ── T11: automatic bans (abuse protection) ─────────────────────────────────
sh(`for i in 20 21 22 23 24 25; do nsenter -t ${B} -n ip addr add 10.99.0.$i/24 dev vp; done
ip -6 addr add fd98::1/64 dev vh nodad
nsenter -t ${B} -n sh -c 'ip -6 addr add fd98::2/64 dev vp nodad; ip -6 addr add fd98::77/64 dev vp nodad'`);
await sleep(300);
function reachFrom(src: string, host: string, port: number): boolean {
  const fam = host.includes(":") ? "AF_INET6" : "AF_INET";
  return shOk(`nsenter -t ${B} -n python3 -c "import socket,sys; s=socket.socket(socket.${fam}); s.bind(('${src}',0)); s.settimeout(0.7); sys.exit(0 if s.connect_ex(('${host}',${port}))==0 else 1)"`);
}
/** n rapid connection attempts from src; returns how many succeeded. */
function burst(src: string, host: string, ports: number[], n: number): number {
  const fam = host.includes(":") ? "AF_INET6" : "AF_INET";
  return Number(sh(`nsenter -t ${B} -n python3 -c "
import socket
ok=0
ports=${JSON.stringify(ports)}
for i in range(${n}):
    s=socket.socket(socket.${fam}); s.bind(('${src}',0)); s.settimeout(0.3)
    if s.connect_ex(('${host}',ports[i % len(ports)]))==0: ok+=1
    s.close()
print(ok)"`).trim());
}
const bans = () => fw.handleFirewall("network_firewall_bans", {}) as Promise<{ banned: Array<{ ip: string }>; loginTrusted: Array<{ ip: string }> }>;
const protCfg = { ...withRule, protection: { trustedSources: ["10.99.0.21"] } };
await apply(protCfg);

const bf = burst("10.99.0.20", V4, [22], 45);
check("T11a", "SSH brute force (45 attempts) from one IPv4: cut after the burst, source banned on EVERY port",
  bf >= 25 && bf < 45 && !reachFrom("10.99.0.20", V4, 8441) && (await bans()).banned.some((b) => b.ip === "10.99.0.20"), `succeeded=${bf}`);
const rdp = burst("10.99.0.20", V4, [3390], 5);
check("T11b", "banned source cannot reach RDP either", rdp === 0);
check("T11c", "other clients unaffected by someone else's ban", reachFrom("10.99.0.2", V4, 8441) && reachFrom("10.99.0.2", V4, 22));
const trusted = burst("10.99.0.21", V4, [22], 45);
check("T11d", "trusted source (whitelist) is never rate-limited nor banned", trusted === 45 && reachFrom("10.99.0.21", V4, 8441), `succeeded=${trusted}`);
await fw.handleFirewall("network_firewall_trust_login", { ip: "10.99.0.22", seconds: 3600 });
const admin = burst("10.99.0.22", V4, [22, 8441], 60);
check("T11e", "IP of a successful login is exempt (admin never banned)", admin === 60 && reachFrom("10.99.0.22", V4, 22), `succeeded=${admin}`);
await fw.handleFirewall("network_firewall_ban", { ip: "10.99.0.23", seconds: 600 });
const manualBan = !reachFrom("10.99.0.23", V4, 8441);
await fw.handleFirewall("network_firewall_trust_login", { ip: "10.99.0.23", seconds: 3600 });
check("T11f", "manual ban works, and logging in from that IP lifts it", manualBan && reachFrom("10.99.0.23", V4, 8441));
const scanOk = burst("10.99.0.24", V4, Array.from({ length: 25 }, (_, i) => 9000 + i), 25);
check("T11g", "port scan (25 distinct closed ports) → banned", scanOk === 0 && !reachFrom("10.99.0.24", V4, 8441) && (await bans()).banned.some((b) => b.ip === "10.99.0.24"));
burst("10.99.0.25", V4, [80], 40);
check("T11h", "mistyped URL (40 tries on the same closed port) does NOT ban", reachFrom("10.99.0.25", V4, 8441) && !(await bans()).banned.some((b) => b.ip === "10.99.0.25"));
const bf6 = burst("fd98::2", "fd98::1", [22], 45);
check("T11i", "IPv6 brute force bans the whole /64 (fd98::77 blocked too), other prefixes fine",
  bf6 < 45 && !reachFrom("fd98::77", "fd98::1", 8441) && reachFrom("fd99::2", V6, 8441) && (await bans()).banned.some((b) => b.ip === "fd98::/64"), `succeeded=${bf6} bans=${JSON.stringify((await bans()).banned)}`);
await apply(protCfg);
check("T11j", "bans and trusted logins survive Resync", !reachFrom("10.99.0.20", V4, 8441) && !reachFrom("10.99.0.24", V4, 8441) && burst("10.99.0.22", V4, [22], 40) === 40);
const st11 = await status();
check("T11k", "status reports the protection (active, bans, counters)",
  st11.protection.active === true && st11.protection.bannedCount >= 3 && st11.protection.droppedBruteforce > 0 && st11.inSync === true,
  JSON.stringify({ p: st11.protection, inSync: st11.inSync, w: st11.warnings }));
await apply({ ...protCfg, protectSsh: false, changeId: "t11-change", confirmTimeoutSec: 15 });
await sleep(16_500);
check("T11l", "automatic rollback keeps the bans (snapshot with live sets reloads)", reachFrom("10.99.0.2", V4, 22) && !reachFrom("10.99.0.20", V4, 8441));
await fw.handleFirewall("network_firewall_unban", { ip: "10.99.0.20" });
await fw.handleFirewall("network_firewall_unban", { ip: "fd98::2" });
check("T11m", "unban restores access (IPv4 and IPv6 /64)", reachFrom("10.99.0.20", V4, 8441) && reachFrom("fd98::77", "fd98::1", 8441));
let loopRefused = false;
try { await fw.handleFirewall("network_firewall_ban", { ip: "127.0.0.1" }); } catch { loopRefused = true; }
check("T11n", "banning loopback is refused", loopRefused);
await fw.handleFirewall("network_firewall_unban", { ip: "10.99.0.24" });

// ── T10: disabling ──────────────────────────────────────────────────────────
await apply({ ...withRule, enabled: false });
const st10 = await status();
check("T10", "disabled: deny table and forward chains removed, mirror keeps only the web UI, boot file removed",
  st10.enabled === false && !shOk("nft list table inet auxinux_virtua") && !shOk("iptables -S AUXINUX_FORWARD")
  && sh("iptables -S AUXINUX_INPUT").split("\n").filter((l) => l.includes("-j ACCEPT")).every((l) => l.includes("--dport 8441"))
  && !fs.existsSync(bootFile) && !/--dport 3389/.test(sh("iptables -S INPUT")));
check("T10b", "third-party chains still untouched at the end", thirdPartySnapshot() === thirdPartyBefore);

// ── Report ──────────────────────────────────────────────────────────────────
for (const c of children) c.kill("SIGKILL");
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
