// Fake Virtua API for check.mjs: enough data to open every page without a server.
import fs from "fs";
const GB = 1024 ** 3;
const st = (i) => i % 4 === 3 ? "stopped" : "running";
const names = ["web01", "web02", "mail-prod", "db-primary", "db-replica", "windows-2025", "gitlab", "monitoring", "vpn", "backup-target", "staging-frontend", "a-very-long-virtual-machine-name-for-testing"];
const makeState = () => ({
  vms: names.map((name, i) => ({ name, uuid: `3f2a${i}b7c-0000-4000-8000-00000000000${i % 10}`, displayName: i === 0 ? "Site vitrine" : void 0, state: st(i), vcpus: 2 + i % 4, memoryMiB: 2048 * (1 + i % 4), maxMemoryKiB: 2097152 * (1 + i % 4), userId: i % 3 ? 1 : void 0, disks: [{ target: "vda", path: `/var/lib/pools/local/${name}.qcow2`, sizeBytes: 40 * GB, format: "qcow2", bus: "virtio" }], networks: [{ bridge: "br0", mac: "52:54:00:aa:bb:0" + i % 10, model: "virtio" }], arch: "x86_64", machine: "q35", uefi: true, autostart: true, tags: [], nodeName: "virtua01", ipAddress: `10.0.0.${10 + i}`, usbDevices: [], gpuDevices: [], isos: [], bootOrder: ["hd"], graphics: "vnc" })),
  lxc: ["dns", "proxy", "nextcloud", "wiki", "ci-runner"].map((name, i) => ({ name, state: st(i), cpus: 2, memoryMiB: 1024, diskGb: 20, ipAddress: `10.0.1.${i + 2}`, bridge: "br0", autostart: true, userId: 1, unprivileged: true })),
  docker: ["traefik", "grafana", "redis"].map((name, i) => ({ id: `${i}abcdef0123456789`.repeat(4).slice(0, 64), name, image: `${name}:latest`, state: i === 2 ? "exited" : "running", status: "Up 3 days", createdAt: "2026-12-20T10:00:00Z", ports: [{ hostPort: 8080 + i, containerPort: 80, protocol: "tcp" }], userId: 1 }))
});
const pools = [["local", "directory"], ["nvme-raid", "directory"], ["nas-backup", "nfs"]].map(([name, type], i) => ({ id: i, name, type, path: `/var/lib/pools/${name}`, content: ["iso", "vm", "backup", "container"], totalBytes: 2e3 * GB, usedBytes: (i + 1) * 500 * GB, freeBytes: (3 - i) * 500 * GB, enabled: true }));
const sections = Object.fromEntries(["datacenter", "createWizard", "host", "dashboard", "health", "hostShell", "storageOverview", "isoLibrary", "backups", "network", "firewall", "users", "audit", "crashes", "settings", "vms", "vmCreate", "lxc", "lxcCreate", "docker", "dockerCreate"].map((k) => [k, true]));
const limits = Object.fromEntries(["allowVmCreate", "allowVmDelete", "allowVmModify", "allowLxcCreate", "allowLxcDelete", "allowDockerCreate", "allowDockerDelete", "allowIsoUpload", "allowIsoDelete", "allowStorageManage", "allowNetworkManage"].map((k) => [k, true]));
const lang = (c) => ({ code: c, label: c, nativeName: c === "FR" ? "Français" : "English", translations: (() => {
  const j = JSON.parse(fs.readFileSync(new URL(`../../../lang/${c}.json`, import.meta.url), "utf8"));
  return j.translations ?? j;
})() });
const guests = (state) => {
  const m = (x, i) => ({ id: x.id, name: x.name, state: x.state, cpuPercent: x.state === "running" ? i * 17 % 95 : 0, memPercent: x.state === "running" ? (i * 23 + 20) % 98 : 0 });
  return { qemu: state.vms.map(m), lxc: state.lxc.map(m), docker: state.docker.map(m) };
};
const tasks = Array.from({ length: 8 }, (_, i) => ({ id: `task-${i}-abcdef`, kind: "action", ownerUsername: "admin", action: "vm.backup.create", label: i ? `VM web0${i}: start` : "Backup VM db-primary", resourceType: "vm", resourceName: "db-primary", status: i === 0 ? "running" : i === 3 ? "failed" : "completed", progressPercent: i === 0 ? 42 : 100, bytesCurrent: 17 * GB, bytesTotal: 40 * GB, message: i === 0 ? "Copie du disque vda (17 / 40 GB)" : i === 3 ? "Timeout waiting for guest" : "Terminé", createdAt: new Date(Date.now() - i * 6e5).toISOString(), updatedAt: (/* @__PURE__ */ new Date()).toISOString() }));
const stats = { uptime: 864e3, loadavg: [1.42, 1.1, 0.9], cpuCount: 16, cpuUsage: 37, mem: { total: 128 * GB, used: 81 * GB, free: 20 * GB, cached: 20 * GB, buffers: GB }, disk: { total: 900 * GB, used: 310 * GB, free: 590 * GB }, network: { rxBytes: 812 * GB, txBytes: 244 * GB, rxRate: 12e5, txRate: 34e5 } };
function respond(state, method, url, opts) {
  const u = new URL(url);
  const p = decodeURIComponent(u.pathname).replace(/^\/api\/nodes\/[^/]+\/(?=.)/, "/api/");
  if (method !== "GET") {
    const m2 = p.match(/^\/api\/(vms|lxc)\/([^/]+)\/(start|stop|shutdown|reboot|restart|reset|forceStop)$/);
    if (m2) {
      const g = state[m2[1]].find((x) => x.name === m2[2]);
      if (g) g.state = /stop|shutdown/i.test(m2[3]) ? "stopped" : "running";
    }
    return { ok: true };
  }
  if (p === "/api/auth/csrf") return { token: "t" };
  if (p === "/api/auth/capabilities") return opts.loggedOut ? { __status: 401, error: "Unauthorized" } : { id: 1, username: "admin", role: "ADMIN", displayName: null, email: "a@b.c", mustChangePassword: false, limits, sections, resources: { vms: [], lxc: [], docker: [] }, defaultRoute: "/dashboard" };
  if (p === "/api/i18n/languages") return [{ code: "EN", label: "English", nativeName: "English" }, { code: "FR", label: "French", nativeName: "Français" }];
  if (p.startsWith("/api/i18n/")) return lang(p.split("/").pop());
  if (p === "/api/system/stats") return stats;
  if (p === "/api/system/info") return { hostname: "virtua01", primaryIp: "203.0.113.10", publicIps: ["203.0.113.10"], allIps: ["203.0.113.10", "10.0.0.1"], os: "AuxiNux OS 13", kernel: "6.18.2-auxinux-virtua-amd64", arch: "x86_64", uptime: 864e3 };
  if (p === "/api/system/counts") return { vms: { total: 12, running: 9 }, lxc: { total: 5, running: 4 }, docker: { total: 3, running: 2 }, storagePoolsTotal: 3, storageUsedGb: 3e3, storageTotalGb: 6e3 };
  if (p === "/api/system/guests-overview") return guests(state);
  if (p === "/api/system/virtuaos") return { __status: 404, error: "n/a" };
  if (p === "/api/vms") return state.vms;
  if (p === "/api/lxc") return state.lxc;
  if (p === "/api/docker/containers") return state.docker;
  let m;
  if (m = p.match(/^\/api\/vms\/([^/]+)$/)) return state.vms.find((v) => v.name === m[1]) ?? { __status: 404, error: "nf" };
  if ((m = p.match(/^\/api\/lxc\/([^/]+)$/)) && m[1] !== "templates") return state.lxc.find((v) => v.name === m[1]) ?? { __status: 404, error: "nf" };
  if (m = p.match(/^\/api\/docker\/containers\/([^/]+)$/)) return { ...state.docker[0], env: ["A=1"], mounts: [], networks: ["bridge"], restartPolicy: "always" };
  if (p.endsWith("/stats")) return { cpuPercent: 23.4, memPercent: 61, memoryUsedKiB: 12e5, balloonCurrentKiB: 2e6, memUsedBytes: 5e8, memTotalBytes: 1e9, memLimitBytes: 1e9, netRxBytes: 1e9, netTxBytes: 2e8, diskRdBytes: 1e9, diskWrBytes: 1e9 };
  if (p === "/api/tasks") return tasks;
  if (p.startsWith("/api/tasks/")) return tasks[0];
  if (p === "/api/storage/pools") return pools;
  if (p.match(/^\/api\/storage\/pools\/[^/]+$/)) return pools[0];
  if (p === "/api/storage/isos") return Array.from({ length: 24 }, (_, i) => ({ id: i, filename: `debian-13.${i}-amd64-netinst.iso`, type: i % 6 === 5 ? "lxc_template" : "iso", sizeBytes: 7e8, isPublic: true, storagePool: "local", createdAt: "2026-12-01T00:00:00Z" }));
  if (p === "/api/storage/disks") return [{ name: "nvme0n1", path: "/dev/nvme0n1", size: 2e12, type: "nvme", model: "Samsung 990 PRO 2TB", vendor: "", rotational: false, inUse: true, partitions: [{ name: "nvme0n1p1", path: "/dev/nvme0n1p1", size: 2e12, fstype: "ext4", mountpoint: "/" }] }];
  if (p === "/api/network/bridges") return [{ name: "br0", state: "up", ipAddress: "203.0.113.10/24", uplinkInterface: "enp3s0", interfaces: ["enp3s0"] }, { name: "br1", state: "up", ipAddress: "10.0.0.1/24", interfaces: [] }, { name: "virbr0", state: "up", interfaces: [] }];
  if (p === "/api/network/interfaces") return [{ name: "enp3s0", state: "up", macAddress: "aa:bb:cc:dd:ee:ff", addresses: ["203.0.113.10/24"] }, { name: "enp4s0", state: "down", addresses: [] }];
  if (p === "/api/users") return [{ id: 1, username: "admin", role: "ADMIN", email: "a@b.c", suspended: false, createdAt: "2026-01-01T00:00:00Z" }, { id: 2, username: "marie", role: "USER", email: "marie@example.com", suspended: false, createdAt: "2026-02-01T00:00:00Z" }];
  if (p === "/api/nodes") return [{ id: 1, name: "virtua01", isLocal: true, enabled: true, status: "online", address: "127.0.0.1" }];
  if (p.startsWith("/api/nodes/")) return { name: "virtua01", isLocal: true };
  if (p === "/api/firewall/status") return { enabled: true, enforced: true, inSync: true, backend: "nftables", families: ["ipv4", "ipv6"], protectedPorts: [{ port: 22, protocol: "tcp", label: "SSH" }, { port: 8441, protocol: "tcp", label: "Web UI" }], sshPort: 22, sshPorts: [22], detectedSshPorts: [22], protectSsh: true, trustedInterfaces: ["wt0"], guestBridges: ["br1", "virbr0"], rulesCount: 1, autoRulesCount: 0, manualRulesCount: 1, effectiveInputRules: [{ comment: "virtua:ssh", kind: "protected", key: "ssh", expression: "tcp dport 22", action: "accept", packets: 10 }], defaultDenyPackets: 1234, thirdPartyInputRules: [], inputPolicy: { ipv4: "accept", ipv6: "accept" }, otherNftTables: [], pendingConfirm: null, lastRollback: null, migrationLog: null, yourIp: "203.0.113.9", yourIpTrusted: true, warnings: [], protection: { enabled: true, active: true, bruteforcePerMinute: 10, floodPerMinute: 100, sshFailuresBeforeBan: 5, webFailuresBeforeBan: 10, banSeconds: 3600, trustedSources: [], autoTrustLoginDays: 30, rdpAutoOpen: true, rdpDefaultSource: "", sensitivePorts: "", bannedCount: 1, loginTrustedCount: 0, droppedBanned: 1, droppedBruteforce: 2, droppedFlood: 0, sshGuardActive: true } };
  if (p === "/api/firewall/rules") return [{ id: "1", sourceKind: "manual", appliedState: "applied", type: "allow", protocol: "tcp", hostPort: 25565, enabled: true, description: "Minecraft", createdAt: "2026-12-01", managedBy: "manual" }];
  if (p === "/api/firewall/bans") return { active: true, banned: [{ ip: "198.51.100.7", family: "ipv4", scope: "ssh", expiresInSec: 1200 }], loginTrusted: [] };
  if (p === "/api/settings") return {};
  if (p === "/api/settings/ssh") return { mode: "key-only", dropinPath: "/etc/ssh/x", service: { unit: "ssh", loadState: "loaded", activeState: "active", unitFileState: "enabled" }, effective: { pubkeyAuthentication: "yes", passwordAuthentication: "no", kbdInteractiveAuthentication: "no", permitRootLogin: "no" }, key: { privateKeyExists: true, publicKeyExists: true, authorized: true, fingerprint: "SHA256:abc", privateKeyPath: "/root/k" } };
  if (p === "/api/settings/mfa") return { enabled: false };
  if (p === "/api/ssl/status") return { enabled: false, certExists: false };
  if (p === "/api/vdm-manager/status") return { joined: false };
  if (p === "/api/account/mfa") return { smsAvailable: true, emailAvailable: true, sms: { enabled: false }, email: { enabled: true, email: "a***@b.c" } };
  if (p === "/api/desktop/account") return { desktopEnabled: true };
  if (p.endsWith("/updates")) return { upgradableCount: 2, packages: ["libc6/stable 2.41-12", "openssl/stable 3.5"], rebootRequired: false };
  if (p.endsWith("/services")) return [{ name: "auxinuxvirtual-api", activeState: "active", subState: "running" }, { name: "libvirtd", activeState: "active", subState: "running" }];
  if (p.includes("rootfs-audit")) return null;
  if (p.startsWith("/api/audit")) return { logs: Array.from({ length: 12 }, (_, i) => ({ id: i, username: "admin", action: "vm.start", resource_type: "vm", resource_name: "web01", result: "success", created_at: "2026-12-28 10:00:00", ip: "10.0.0.5", details: "ok" })), total: 12 };
  if (p.startsWith("/api/crash-events")) return { events: [], total: 0 };
  if (p === "/api/health") return { ok: true, version: "x" };
  if (p === "/api/backups") return [{ id: 1, resourceType: "vm", resourceName: "web01", filename: "web01-2026-12-20.tar.zst", sizeBytes: 9e9, createdAt: "2026-12-20T02:00:00Z", status: "ok", storagePool: "nas-backup" }];
  if (p === "/api/host/usb-devices" || p === "/api/host/gpu-devices") return [];
  return [];
}
/** Answer every /api call of this page; each page gets its own machines. */
export async function install(page, opts = {}) {
  const state = makeState();
  await page.route((u) => u.pathname.startsWith("/api/"), async (route) => {
    const request = route.request();
    const answer = respond(state, request.method(), request.url(), opts);
    await route.fulfill({ status: answer?.__status ?? 200, contentType: "application/json", body: JSON.stringify(answer) });
  });
}
