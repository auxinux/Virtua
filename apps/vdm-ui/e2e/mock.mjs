// Fake VDM API for check.mjs: a datacenter of four nodes, one of them silent.
const GB = 1024 ** 3;
const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
const NODES = [
  { name: "virtua01", displayName: "Virtua 01", status: "online" },
  { name: "virtua02", displayName: "Virtua 02", status: "online" },
  { name: "virtua10", displayName: "Virtua 10", status: "degraded" },
  { name: "edge-montreal", displayName: "Edge Montréal", status: "offline" },
].map((node, i) => ({
  id: i + 1, ...node, apiUrl: i === 2 ? "http://10.0.0.13:8441" : `https://10.0.0.${11 + i}:8441`, enabled: true, lastSeenAt: ago(node.status === "offline" ? 190 : 0), notes: null,
  createdAt: ago(90_000), updatedAt: ago(1), virtuaVersion: "0.10.0", compatibility: "compatible", latencyMs: 8 + i * 14, insecureTransport: i === 2,
  tlsFingerprint: i === 2 ? null : "AB:12:".repeat(10) + "FF", lastError: node.status === "offline" ? "connect ETIMEDOUT 10.0.0.14:8441" : null,
}));
const on = (i) => { const node = NODES[i]; return { nodeName: node.name, nodeDisplayName: node.displayName, ...(node.status === "offline" ? { stale: true, staleSince: node.lastSeenAt } : {}) }; };
const VMS = ["web01", "web02", "web10", "db-primary", "windows-2025", "gitlab", "vpn", "a-very-long-virtual-machine-name-for-testing-the-width", "camera"]
  .map((name, i) => ({ name, displayName: i === 0 ? "Site vitrine" : undefined, state: i === 5 ? "stopped" : i === 6 ? "paused" : "running", vcpus: 2 + (i % 4), memoryMb: 2048 * (1 + (i % 4)), autostart: true, ...on(i === 8 ? 3 : i % 3) }));
const LXC = ["dns", "proxy", "wiki", "ci-runner"].map((name, i) => ({ name, state: i === 2 ? "stopped" : "running", os: "Debian 13", cpus: 2, memoryMb: 1024, rootfsSizeGb: 20, ...on(i % 3) }));
const DOCKER = ["traefik", "grafana", "redis"].map((name, i) => ({ id: `${i}abcdef01234`, name, image: `${name}:latest`, state: i === 2 ? "exited" : "running", status: "Up 3 days", ports: [{ hostPort: 8080 + i, containerPort: 80, protocol: "tcp" }], ...on(i % 2) }));
const usage = (total, used) => ({ totalBytes: total * GB, usedBytes: used * GB, freeBytes: (total - used) * GB });
const storage = (id, name, displayName, type, source) => ({ id, name, displayName, type, source, mountOptions: null, smbDomain: null, smbUsername: type === "smb" ? "backup" : null, smbVersion: null, nfsVersion: type === "nfs" ? "4.2" : null, s3Endpoint: null, s3Bucket: type === "s3" ? "virtua-archives" : null, s3Region: type === "s3" ? "ca-central-1" : null, s3Provider: type === "s3" ? "AWS" : null, s3VfsCacheMode: null, s3Configured: type === "s3", localMountPath: `/mnt/vdm/${name}`, content: ["backup"], enabled: true, notes: null, createdAt: ago(80_000), updatedAt: ago(100) });
const SHARED = [storage(1, "nas-main", "NAS principal", "nfs", "10.0.0.50:/exports/virtua"), storage(2, "nas-old", "Ancien NAS", "smb", "//10.0.0.51/backups"), storage(3, "archives", "Archives S3", "s3", "s3://virtua-archives")];
const MOUNTED = { "nas-main": [0, 1, 2], "nas-old": [0], archives: [0, 1, 2] };
const overview = () => ({
  nodes: NODES.map((node, i) => ({
    name: node.name, displayName: node.displayName, status: node.status, stale: node.status === "offline", error: node.lastError ?? undefined, local: usage(2000, 500 + i * 450),
    pools: [
      { name: "local", type: "directory", path: "/var/lib/auxinux/pools/local", mounted: true, shared: false, usage: usage(1000, [250, 480, 930, 700][i]) },
      { name: "nvme", type: "directory", path: "/mnt/nvme", mounted: i !== 1, shared: false, usage: i === 1 ? null : usage(1000, 250 + i * 20) },
      ...SHARED.filter((s) => MOUNTED[s.name].includes(i)).map((s) => ({ name: s.name, type: s.type, path: s.localMountPath, mounted: true, shared: true, usage: s.type === "s3" ? null : usage(8000, 5200) })),
    ],
  })),
  shared: SHARED.map((s, i) => ({
    name: s.name, displayName: s.displayName, type: s.type, source: s.source, enabled: true, usage: s.type === "s3" ? null : usage(8000, i ? 7600 : 5200),
    mounts: NODES.map((node, n) => ({ node: node.name, nodeDisplayName: node.displayName, mounted: MOUNTED[s.name].includes(n), state: n === 3 ? "unknown" : MOUNTED[s.name].includes(n) ? "mounted" : i === 1 && n === 1 ? "down" : "absent", error: i === 1 && n === 1 ? "mount error(112): Host is down" : null })),
  })),
});
const TASKS = [
  ["migrate", "running", 42, "web02", "Copying vda (17 / 40 GB)", null], ["backup", "completed", 100, "db-primary", null, null], ["action", "failed", 0, "gitlab", null, "Timeout waiting for the guest to stop"],
  ["migrate", "recovery-required", 80, "vpn", "The VDM restarted during the move", null], ["pbs-backup", "completed-with-warning", 100, "dns", "1 file skipped", null], ["clone", "completed", 100, "web10", null, null],
].map(([kind, status, progress, resourceName, message, error], i) => ({ id: `task-${i}-0123456789`, kind, label: `${kind} ${resourceName}`, sourceNode: "virtua01", targetNode: kind === "migrate" ? "virtua02" : null, resourceType: "vm", resourceName, status, progress, message, error, createdBy: "admin", createdAt: ago(i * 47 + 2), updatedAt: ago(i * 47) }));
const REMOTE = { id: 1, name: "PBS bureau", server: "pbs.example.com", port: 8007, datastore: "main", namespace: "", authId: "root@pam!virtua", fingerprint: "aa:bb", createdAt: ago(9000), updatedAt: ago(9000) };
const BACKUPS = ["db-primary", "web01", "dns"].map((resourceName, i) => ({ id: `b${i}`, repositoryId: 1, taskId: null, resourceType: i === 2 ? "lxc" : "vm", resourceName, sourceNode: "virtua01", filename: `${resourceName}-20261229-020000.tar.zst`, relativePath: "", sizeBytes: (i + 1) * 7 * GB, format: "tar", compression: "zstd", checksumSha256: null, verifiedAt: i ? null : ago(300), status: i === 2 ? "missing" : "available", createdAt: ago(1400 * (i + 1)) }));
const ISOS = [["debian-13.2.0-amd64-netinst.iso", "iso"], ["Win11_25H2_French_x64.iso", "iso"], ["driver-f6.img", "floppy"], ["debian-13-amd64.tar.xz", "lxc_template"]].flatMap(([filename, type], i) => [0, 1].slice(0, i === 0 ? 2 : 1).map((n) => ({ filename, type, sizeBytes: (i + 1) * GB, storagePool: "local", createdAt: ago(9000), nodeName: NODES[n].name, nodeDisplayName: NODES[n].displayName })));

/** The order of the answers changes at every request, as it does with real nodes: the pages must not follow it. */
let calls = 0;
const shuffled = (list) => { calls += 1; return calls % 2 ? [...list].reverse() : [...list.slice(2), ...list.slice(0, 2)]; };

function respond(method, url, opts) {
  const path = decodeURIComponent(url.pathname).replace("/api/vdm", "");
  if (path === "/auth/csrf") return { token: "t" };
  if (path === "/auth/first-login") return { initialPasswordFile: "/var/lib/auxinux-vdm/initial-password" };
  if (method !== "GET") return path === "/api/desktop/pairing-codes" ? { code: "482913", expiresInMs: 290_000 } : { id: "task-new", ok: true };
  if (path === "/auth/me") return opts.loggedOut ? { __status: 401, error: "Unauthorized" } : { id: 1, username: "admin", role: opts.role ?? "admin", displayName: null, mustChangePassword: opts.mustChangePassword ?? false };
  if (opts.empty) return path === "/summary" ? { nodes: [], activeTasks: 0 } : path === "/storage-overview" ? { nodes: [], shared: [] } : path === "/tasks/active-count" ? { count: 0 } : /settings|config|ha$/.test(path) ? {} : [];
  if (path === "/nodes") return shuffled(NODES);
  if (path === "/summary") return { activeTasks: 1, nodes: shuffled(NODES.map((node, i) => ({ ...(node.status === "offline" ? { stale: true, staleSince: node.lastSeenAt } : {}), node, systemInfo: { hostname: node.name, os: "AuxiNux OS 13", kernel: "6.18.2-auxinux-virtua-amd64", cpuModel: "AMD EPYC 7313P 16-Core Processor", cpuCores: 32, memoryTotal: 128 * GB }, systemStats: { cpuUsagePercent: 18 + i * 25, memoryUsedBytes: (40 + i * 24) * GB, memoryTotalBytes: 128 * GB, loadAvg: [1.42, 1.1, 0.9] }, resources: { vms: 3, lxc: 2, docker: 1 } }))) };
  if (path === "/storage-overview") return overview();
  if (path === "/vms") return shuffled(VMS);
  if (path === "/lxc") return shuffled(LXC);
  if (path === "/docker") return shuffled(DOCKER);
  if (path === "/docker/compose") return NODES.slice(0, 2).map((node, i) => ({ name: i ? "monitoring" : "site", modifiedAt: ago(900), nodeName: node.name, nodeDisplayName: node.displayName }));
  if (/^\/docker\/compose\/.*\/ps$/.test(path)) return [{ service: "web", name: "site-web-1", state: "running", ports: "0.0.0.0:8080->80/tcp" }, { service: "db", name: "site-db-1", state: "exited", ports: "" }];
  if (/^\/docker\/compose\/.*\/logs$/.test(path)) return { logs: "web-1  | ready\n" };
  if (/^\/docker\/compose\/[^/]+\/[^/]+$/.test(path)) return "services:\n  web:\n    image: nginx\n";
  if (path === "/docker/volumes") return [0, 1, 2].map((i) => ({ name: `data-${i}`, driver: "local", mountpoint: `/var/lib/docker/volumes/data-${i}/_data`, nodeName: NODES[i].name, nodeDisplayName: NODES[i].displayName }));
  if (path === "/storage") return SHARED;
  if (path === "/tasks/active-count") return { count: 1 };
  if (path === "/tasks") return TASKS;
  if (path === "/backups") return BACKUPS;
  if (path === "/backup-repositories") return [{ id: 1, name: "nas-main", displayName: "NAS principal", storageName: "nas-main", enabled: true, encryptionEnabled: false, retentionDaily: 7, retentionWeekly: 4, retentionMonthly: 3, quotaBytes: 500 * GB }];
  if (path === "/backup-jobs") return [{ id: "j1", name: "Nuit", repositoryId: 1, resourceType: "vm", resourceName: "db-primary", sourceNode: "virtua01", schedule: { intervalMinutes: 1440 }, enabled: true, compress: true, nextRunAt: ago(-600), lastRunAt: ago(840) }];
  if (path === "/isos") return ISOS;
  if (path === "/logs/config") return { enabled: true, minLevel: "warn", retentionDays: 30, categories: ["storage", "backup", "nodes"] };
  if (path === "/logs") return [["error", "nodes", "edge-montreal", "Node edge-montreal is unreachable: connect ETIMEDOUT 10.0.0.14:8441"], ["warn", "storage", "vdm", "nas-old is not mounted on virtua02"]].map(([level, category, source, message], id) => ({ id, ts: ago(id * 60 + 3), level, category, source, message }));
  if (path === "/users") return [{ id: 1, username: "admin", role: "admin", createdAt: ago(90_000) }, { id: 2, username: "support", role: "viewer", createdAt: ago(20_000) }];
  if (path === "/join-tokens") return [{ id: 1, token: "vjt_0123456789abcdef", note: "virtua11", expiresAt: ago(-30), createdAt: ago(5) }];
  if (path === "/settings") return { vdmName: "AuxiNux VDM", allowSelfSigned: true };
  if (path === "/ha") return { enabled: false, available: false, controlNode: null };
  if (path === "/api/desktop/my-devices") return [{ id: "d1", name: "Portable", lastSeenAt: ago(4), lastIp: "10.0.0.90", revoked: false }];
  if (path === "/pbs/remotes") return [REMOTE];
  if (path === "/pbs/nodes") return NODES.map((node, i) => ({ node: node.name, displayName: node.displayName, online: i < 3, supported: true, installed: i < 2, version: i < 2 ? "3.4.1" : null }));
  if (path === "/pbs/jobs") return [{ id: 1, name: "Nuit PBS", remoteId: 1, targets: { all: ["vm"], guests: [] }, days: "12345", time: "02:00", keepDaily: 7, enabled: true, running: false, lastRunAt: ago(700), lastStatus: "ok", lastMessage: null, createdBy: "admin" }];
  if (/^\/pbs\/remotes\/\d+\/snapshots$/.test(path)) return { node: "virtua01", snapshots: [{ ref: "vm/100/x", type: "vm", id: "100", time: ago(700), sizeBytes: 30 * GB, comment: "web01", protected: false, encrypted: false, files: [] }] };
  if (path === "/templates/depot") return [{ id: "deb", name: "Debian 13", filename: "debian-13.iso", type: "iso", arch: "x86_64", sizeBytes: GB }];
  if (/^\/nodes\/[^/]+\/storage\/[^/]+\/content$/.test(path)) return ["web10.qcow2", "web2.qcow2", "debian-13.iso"].map((name, i) => ({ name, type: i === 2 ? "iso" : "vm-disk", size: (i + 1) * 9 * GB, path: `/var/lib/auxinux/pools/local/${name}`, createdAt: ago(5000), linkedResourceName: i === 2 ? undefined : name.split(".")[0], deletable: i === 2 }));
  if (/^\/nodes\/[^/]+\/storage$/.test(path)) return [{ name: "local", type: "directory", path: "/x", totalBytes: 1000 * GB, usedBytes: 400 * GB }, { name: "nvme", type: "directory", path: "/y" }];
  if (/^\/nodes\/[^/]+\/isos$/.test(path)) return ISOS;
  if (/^\/nodes\/[^/]+\/bridges$/.test(path)) return [{ name: "virbr0" }, { name: "br0" }];
  if (/^\/nodes\/[^/]+\/lxc-templates$/.test(path)) return Array.from({ length: 24 }, (_, i) => ({ name: `t${i}`, dist: ["debian", "ubuntu", "alpine"][i % 3], release: String(i), arch: "amd64", variant: "default" }));
  if (/\/logs$/.test(path)) return { logs: "line 1\nline 2\n" };
  if (/\/notes$/.test(path)) return { notes: "Serveur du site." };
  if (/\/display-name$/.test(path)) return { displayName: "" };
  if (/\/stats$/.test(path)) return { cpuUsagePercent: 12.4, memoryUsedMb: 1400, memoryTotalMb: 2048, diskReadBytes: 3 * GB, diskWriteBytes: GB, netRxBytes: 2 * GB, netTxBytes: GB, ipAddresses: ["10.0.0.71"] };
  if (/\/snapshots$/.test(path)) return [{ name: "avant-maj", createdAt: ago(4000), state: "shutoff" }];
  if (/\/networks$/.test(path)) return path.startsWith("/docker") ? [{ network: "bridge", primary: true, ipAddress: "172.17.0.2", ipPrefixLen: 16, gateway: "172.17.0.1" }] : [{ index: 0, link: "br0", hwaddr: "00:16:3e:00:00:01", ipv4: "10.0.0.90/24", primary: true }];
  const guest = path.match(/^\/(vms|lxc|docker)\/([^/]+)\/([^/]+)$/);
  if (guest) {
    const found = { vms: VMS, lxc: LXC, docker: DOCKER }[guest[1]].find((row) => row.nodeName === guest[2] && (row.name === guest[3] || row.id === guest[3]));
    if (!found) return { __status: 404, error: "Not found" };
    return guest[1] !== "vms" ? found : { ...found, arch: "x86_64", machine: "pc-q35-10.0", uefi: true, tpmEnabled: false, qemuAgentEnabled: true, bootDevice: "hd", mountedIso: null, disks: [{ device: "vda", deviceType: "disk", bus: "virtio", source: `/var/lib/auxinux/pools/local/${found.name}.qcow2`, sizeBytes: 40 * GB, format: "qcow2", readonly: false }], networks: [{ index: 0, mac: "52:54:00:aa:bb:01", model: "virtio", source: "br0", type: "bridge" }] };
  }
  return [];
}

export async function install(page, opts = {}) {
  await page.route((url) => url.pathname.startsWith("/api/"), async (route) => {
    const request = route.request();
    const answer = respond(request.method(), new URL(request.url()), opts);
    await route.fulfill({ status: answer.__status ?? 200, contentType: "application/json", body: JSON.stringify(answer) });
  });
}
