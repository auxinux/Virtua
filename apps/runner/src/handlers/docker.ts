import { execFile } from "child_process";
import { randomUUID } from "crypto";
import { promisify } from "util";
import * as fs from "fs/promises";
import * as path from "path";
import { writeFileAtomic } from "./atomicFile";
import { assertFreeSpace } from "./diskSpace";
import { DockerApiError, dockerGet, dropIpv6Duplicates, publishedPorts, statsFromSamples, type ApiContainer, type ApiStats, type PublishedPort } from "./dockerApi";
import { joinCommandArgs, preservedConfig, splitCommandArgs } from "./dockerRecreate";
import { withKeyedLock } from "./guestOps";
import { physicalPath } from "./lxcRootfsGuard";
import { clampTail } from "./procFs";
import { ReadCache } from "./readCache";
import { buildDockerMigrationManifest, type DockerMigrationManifest } from "./dockerMigration";
import { assertDockerConfigAllowed, isTrustedCaller, normalizeBindHostPath } from "./dockerPolicy";

const execFileAsync = promisify(execFile);

// ── Input validation helpers ────────────────────────────────────────────────

function validateDockerName(value: unknown, field = "container name"): string {
  if (typeof value !== "string") throw new Error(`Invalid ${field}: must be a string`);
  const trimmed = value.trim();
  // Docker container names: alphanumeric + _ - ., must start with alphanumeric or _
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,127}$/.test(trimmed)) {
    throw new Error(`Invalid ${field}: 1-128 alphanumeric/underscore/dot/hyphen chars`);
  }
  return trimmed;
}

function validateDockerImage(value: unknown): string {
  if (typeof value !== "string") throw new Error("Invalid image: must be a string");
  const trimmed = value.trim();
  // Registry/name:tag — permit ., /, :, @, alphanumeric, -, _
  if (!/^[a-zA-Z0-9]([a-zA-Z0-9./_:@-]{0,255})?$/.test(trimmed)) {
    throw new Error("Invalid image: invalid Docker image reference format");
  }
  return trimmed;
}

function validateDockerNetworkName(value: unknown): string {
  if (typeof value !== "string") throw new Error("Invalid network name");
  const trimmed = value.trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(trimmed)) {
    throw new Error("Invalid network name: 1-64 alphanumeric/dot/hyphen/underscore");
  }
  return trimmed;
}

function validateComposeProject(value: unknown): string {
  if (typeof value !== "string") throw new Error("Invalid compose project name");
  const trimmed = value.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(trimmed)) {
    throw new Error("Invalid compose project name: 1-63 lowercase alphanumeric/underscore/hyphen");
  }
  return trimmed;
}

const ALLOWED_RESTART_POLICIES = new Set(["no", "always", "on-failure", "unless-stopped"]);
function validateRestartPolicy(value: unknown): string {
  const v = typeof value === "string" ? value : "unless-stopped";
  if (!ALLOWED_RESTART_POLICIES.has(v)) {
    throw new Error(`Invalid restartPolicy: must be one of ${[...ALLOWED_RESTART_POLICIES].join(", ")}`);
  }
  return v;
}

function validateDockerTag(value: unknown): string {
  if (typeof value !== "string") throw new Error("Invalid tag");
  const trimmed = value.trim();
  if (!/^[a-zA-Z0-9]([a-zA-Z0-9./_:@-]{0,127})?$/.test(trimmed)) {
    throw new Error("Invalid Docker tag: must be a valid image reference");
  }
  return trimmed;
}

function validateHostPath(value: unknown, field: string): string {
  if (typeof value !== "string") throw new Error(`Invalid ${field}: must be a string`);
  const trimmed = value.trim();
  if (!trimmed.startsWith("/") || /[\n\r\0\t]/.test(trimmed) || trimmed.includes("..")) {
    throw new Error(`Invalid ${field}: must be an absolute path without traversal`);
  }
  return trimmed;
}

function validateContainerPath(value: unknown, field: string): string {
  if (typeof value !== "string") throw new Error(`Invalid ${field}: must be a string`);
  const trimmed = value.trim();
  if (!trimmed.startsWith("/") || /[\n\r\0\t]/.test(trimmed)) {
    throw new Error(`Invalid ${field}: must be an absolute path`);
  }
  return trimmed;
}

function validateVolumeMode(value: unknown): string {
  const v = typeof value === "string" ? value : "rw";
  if (!["rw", "ro", "z", "Z", "shared", "slave", "private", "delegated", "cached", "consistent"].includes(v)) {
    return "rw";
  }
  return v;
}

function validatePortNumber(value: number, field: string): number {
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error(`Invalid ${field}: port must be 1-65535`);
  }
  return value;
}

function validateProtocol(value: unknown): "tcp" | "udp" {
  return value === "udp" ? "udp" : "tcp";
}

function validateEnvVar(entry: string): string {
  // Allow KEY=VALUE or KEY (no value) — reject newlines and null bytes
  if (/[\n\r\0]/.test(entry)) {
    throw new Error(`Invalid env entry: control characters not allowed`);
  }
  // Dots and hyphens are common (discovery.type=single-node for Elasticsearch).
  if (!/^[A-Za-z_][A-Za-z0-9_.-]*(?:=.*)?$/.test(entry)) {
    throw new Error(`Invalid env entry: "${entry}" — must be KEY or KEY=VALUE`);
  }
  // A bare KEY tells docker to copy the variable of its own environment, which
  // here is the one of the root service.
  return entry.includes("=") ? entry : `${entry}=`;
}

const ALLOWED_NETWORK_DRIVERS = new Set(["bridge", "host", "overlay", "macvlan", "ipvlan", "none"]);
function validateNetworkDriver(value: unknown): string {
  const v = typeof value === "string" ? value : "bridge";
  if (!ALLOWED_NETWORK_DRIVERS.has(v)) {
    throw new Error(`Invalid driver: must be one of ${[...ALLOWED_NETWORK_DRIVERS].join(", ")}`);
  }
  return v;
}

function validateSubnet(value: string | undefined): string | undefined {
  if (!value) return undefined;
  if (!/^(?:(?:25[0-5]|2[0-4]\d|[01]?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d?\d)\/(?:[0-9]|[12]\d|3[0-2])$/.test(value)) {
    throw new Error("Invalid subnet: must be CIDR notation (e.g. 172.20.0.0/16)");
  }
  return value;
}

function validateIpv4Address(value: unknown, field = "IPv4 address"): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new Error(`Invalid ${field}: must be a string`);
  const trimmed = value.trim();
  if (!/^(?:(?:25[0-5]|2[0-4]\d|[01]?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d?\d)$/.test(trimmed)) {
    throw new Error(`Invalid ${field}: must be a valid IPv4 address`);
  }
  return trimmed;
}

function validateMacAddress(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new Error("Invalid MAC address: must be a string");
  const trimmed = value.trim().toLowerCase();
  if (!/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(trimmed)) {
    throw new Error("Invalid MAC address: must use aa:bb:cc:dd:ee:ff format");
  }
  return trimmed;
}

function validateParentInterface(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new Error("Invalid parent interface: must be a string");
  const trimmed = value.trim();
  if (!/^[a-zA-Z0-9._:-]{1,64}$/.test(trimmed)) {
    throw new Error("Invalid parent interface: expected an interface name such as eth0, eno1, vmbr0, or eth0.400");
  }
  return trimmed;
}

/** Reference to an existing object (id, name, image:tag): never an option of the docker command. */
function validateRef(value: unknown, field: string): string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9_][a-zA-Z0-9_./:@-]{0,511}$/.test(value)) throw new Error(`Invalid ${field}`);
  return value;
}

const reads = new ReadCache();
/** Long enough to absorb several browsers and the watchers, short enough to go unnoticed. */
const READ_TTL_MS = 1000;
const READ_ACTIONS = new Set([
  "docker_containers", "docker_stats", "docker_logs", "docker_inspect", "docker_compose_ps", "docker_compose_logs",
  "docker_compose_config", "docker_compose_list", "docker_volumes", "docker_images", "docker_search", "docker_hub_detail",
  "docker_networks", "docker_container_networks",
]);

export async function handleDocker(action: string, params: unknown): Promise<unknown> {
  const p = (params ?? {}) as Record<string, unknown>;
  if (READ_ACTIONS.has(action)) return runDockerAction(action, p);
  reads.invalidate();
  try {
    return await runDockerAction(action, p);
  } finally {
    reads.invalidate();
  }
}

async function runDockerAction(action: string, p: Record<string, unknown>): Promise<unknown> {
  const containerId = () => validateDockerName(p.id, "container id");
  switch (action) {
    case "docker_containers": return reads.get("list", READ_TTL_MS, listContainers);
    case "docker_run": return runContainer(p);
    case "docker_delete": return replacing(() => deleteContainer(containerId()));
    case "docker_action": return containerAction(containerId(), p.action as string);
    case "docker_stats": { const id = containerId(); return reads.get(`stats:${id}`, READ_TTL_MS, () => getStats(id)); }
    case "docker_logs": return getLogs(containerId(), clampTail(p.tail));
    case "docker_inspect": return inspectContainer(containerId());
    case "docker_update_config": return updateConfig(p);
    case "docker_recreate": return recreateContainer(p);
    case "docker_pull": return pullImage(p.image as string);
    case "docker_build": return buildImage(p);
    case "docker_compose_up": return composeLocked(p, composeUp);
    case "docker_compose_down": return composeLocked(p, composeDown);
    case "docker_compose_ps": return composePs(p);
    case "docker_compose_logs": return composeLogs(p);
    case "docker_compose_config": return composeConfig(p);
    case "docker_compose_restart": return composeLocked(p, composeRestart);
    case "docker_compose_list": return composeList();
    case "docker_compose_save": return composeLocked(p, composeSave);
    case "docker_compose_delete": return composeLocked(p, composeDelete);
    case "docker_volumes": return listVolumes();
    case "docker_volume_create": return createVolume(p);
    case "docker_volume_delete": return deleteVolume(validateVolumeName(p.id));
    case "docker_exec": return execInContainer(p);
    case "docker_prune": return replacing(() => prune(p));
    case "docker_images": return listImages();
    case "docker_image_delete": return deleteImage(validateRef(p.id, "image id"));
    case "docker_search": return searchHub(String(p.query ?? ""), Math.min(100, clampTail(p.limit, 25)));
    case "docker_hub_detail": return fetchHubDetail(validateDockerImage(p.image));
    case "docker_networks": return reads.get("networks", READ_TTL_MS, listNetworks);
    case "docker_network_create": return createNetwork(p);
    case "docker_network_delete": return deleteNetwork(validateRef(p.id, "network id"));
    case "docker_container_networks": return listContainerNetworks(p.id as string);
    case "docker_network_connect": return connectContainerNetwork(p);
    case "docker_network_disconnect": return disconnectContainerNetwork(p.id as string, p.network as string);
    case "docker_rename": return renameContainer(p.id as string, p.newName as string);
    case "docker_migration_export": return exportContainerMigration(p);
    case "docker_migration_import": return importContainerMigration(p);
    default: throw new Error(`Unknown docker action: ${action}`);
  }
}

/**
 * While a container is being replaced, the old one is stopped and renamed: a
 * prune or a second edit at that moment would remove what a failure restores.
 */
function replacing<T>(fn: () => Promise<T>): Promise<T> {
  return withKeyedLock("docker-replace", fn);
}

function composeLocked<T>(p: Record<string, unknown>, fn: (p: Record<string, unknown>) => Promise<T>): Promise<T> {
  return withKeyedLock(`compose:${validateComposeProject(p.name)}`, () => fn(p));
}

/** Transfers can be long; anything else that takes minutes is a stuck daemon. */
const SLOW_COMMANDS = new Set(["pull", "build", "save", "load", "commit", "compose", "image", "container", "volume", "system"]);

async function dockerExec(args: string[], timeoutMs?: number): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync("docker", args, {
    // `compose up` and `pull` print their progress: 1 MB (the default) killed them halfway.
    maxBuffer: 64 * 1024 * 1024,
    timeout: timeoutMs ?? (SLOW_COMMANDS.has(args[0]) ? 2 * 60 * 60_000 : 5 * 60_000),
    killSignal: "SIGKILL",
  });
}

const daemonUnreachable = (error: unknown) => /cannot connect to the docker daemon|is the docker daemon running|error during connect/i.test(error instanceof Error ? error.message : String(error));

async function docker(...args: string[]): Promise<string> {
  try {
    return (await dockerExec(args)).stdout;
  } catch (error) {
    // Nothing was done: bring the daemon back and try once more.
    if (!daemonUnreachable(error)) throw error;
    await ensureDockerDaemonReady();
    return (await dockerExec(args)).stdout;
  }
}

async function dockerRaw(...args: string[]): Promise<string> {
  return (await dockerExec(args)).stdout;
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function interfaceExists(name: string) {
  try {
    await execFileAsync("ip", ["link", "show", "dev", name]);
    return true;
  } catch {
    return false;
  }
}

async function waitForInterface(name: string, timeoutMs = 15_000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (await interfaceExists(name)) {
      return true;
    }
    await sleep(500);
  }
  return false;
}

async function ensureInterfaceUp(name: string) {
  await execFileAsync("ip", ["link", "set", "dev", name, "up"]).catch(() => {});
}

async function daemonAnswers(): Promise<boolean> {
  if (await dockerGet("/_ping", 5_000).then(() => true, () => false)) return true;
  // Another endpoint than the local socket (docker context, DOCKER_HOST).
  return dockerRaw("info").then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") throw new Error("Docker is not installed on this node");
    return false;
  });
}

let lastFailedRecovery = 0;

function ensureDockerDaemonReady(): Promise<void> {
  // One recovery at a time, whoever asks for it.
  return withKeyedLock("docker-daemon", async () => {
    if (await daemonAnswers()) return;
    const unavailable = new Error("Docker daemon is unavailable. Ensure docker.service is running.");
    // The lists are polled: do not restart services and wait 15 s on every poll.
    if (Date.now() - lastFailedRecovery < 60_000) throw unavailable;

    // Try to recover the daemon on minimal hosts or after a bad reboot.
    await execFileAsync("systemctl", ["enable", "containerd.service"]).catch(() => {});
    await execFileAsync("systemctl", ["enable", "docker.service"]).catch(() => {});
    await execFileAsync("systemctl", ["start", "containerd.service"], { timeout: 90_000 }).catch(() => {});
    await execFileAsync("systemctl", ["start", "docker.service"], { timeout: 90_000 }).catch(() => {});

    const startedAt = Date.now();
    while (Date.now() - startedAt < Number(process.env.DOCKER_RECOVERY_WAIT_MS ?? 15_000)) {
      if (await daemonAnswers()) return;
      await sleep(500);
    }
    lastFailedRecovery = Date.now();
    throw unavailable;
  });
}

/** Interface behind the default network: docker0, unless daemon.json names another one. */
async function defaultBridgeInterface(): Promise<string | null> {
  const name = await dockerRaw("network", "inspect", "-f", '{{index .Options "com.docker.network.bridge.name"}}', "bridge").catch(() => null);
  return name === null ? null : /^[\w.-]{1,15}$/.test(name.trim()) ? name.trim() : "docker0";
}

async function ensureDockerDefaultBridgeReady() {
  await ensureDockerDaemonReady();
  const bridge = await defaultBridgeInterface();
  if (bridge && await interfaceExists(bridge)) {
    await ensureInterfaceUp(bridge);
    return;
  }

  // Last resort: this interrupts every running container.
  await execFileAsync("systemctl", ["restart", "docker.service"], { timeout: 120_000 }).catch(() => {});
  await ensureDockerDaemonReady();
  const afterRestart = await defaultBridgeInterface();
  if (afterRestart && await waitForInterface(afterRestart)) {
    await ensureInterfaceUp(afterRestart);
    return;
  }

  throw new Error("Docker default bridge is unavailable. Ensure docker.service networking initialized docker0.");
}

async function ensureDockerNetworkReady(network?: string) {
  const normalized = network?.trim();
  if (!normalized || normalized === "bridge") {
    await ensureDockerDefaultBridgeReady();
    return;
  }
  if (normalized === "host" || normalized === "none") {
    await ensureDockerDaemonReady();
    return;
  }

  await ensureDockerDaemonReady();
  const exists = await dockerRaw("network", "inspect", normalized).then(() => true).catch(() => false);
  if (!exists) {
    throw new Error(`Docker network ${normalized} does not exist`);
  }
}

async function ensureImageAvailable(image: string) {
  await ensureDockerDaemonReady();
  const exists = await dockerRaw("image", "inspect", image).then(() => true).catch(() => false);
  if (exists) return;

  try {
    await dockerRaw("pull", "--quiet", image);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Unable to pull Docker image ${image}: ${detail}`);
  }
}

async function ensureContainerNetworksReady(id: string) {
  await ensureDockerDaemonReady();
  const inspectOut = await dockerRaw("inspect", id);
  const inspect = JSON.parse(inspectOut)[0] as Record<string, unknown>;
  const networks = Object.keys((((inspect.NetworkSettings as Record<string, unknown>)?.Networks as Record<string, unknown>) ?? {}));
  if (networks.length === 0) {
    await ensureDockerDefaultBridgeReady();
    return;
  }
  for (const network of networks) {
    await ensureDockerNetworkReady(network);
  }
}

function normalizeState(s: string): "running" | "stopped" | "paused" | "exited" | "created" | "restarting" | "unknown" {
  const state = s.toLowerCase();
  if (state === "running") return "running";
  if (state === "paused") return "paused";
  if (state === "exited") return "exited";
  if (state === "created") return "created";
  if (state === "restarting") return "restarting";
  if (state === "stopped") return "stopped";
  return "unknown";
}

function parseBytes(s: string): number {
  const m = s.trim().match(/^([\d.]+)\s*([kMGT]?i?B)?$/i);
  if (!m) return 0;
  const unit = (m[2] ?? "B").toUpperCase();
  const power = "BKMGT".indexOf(unit[0]);
  return Math.round(parseFloat(m[1]) * (unit.includes("I") ? 1024 : 1000) ** power);
}

/**
 * Creation date as printed by the docker command, in the host's time zone:
 * "2026-07-01 10:00:00 +0200 CEST". JavaScript rejects most zone names, which
 * made every container vanish from the list on a host set to Europe/Paris.
 */
export function parseDockerDate(value: string | undefined): string {
  const ms = Date.parse((value ?? "").replace(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)(?:\.\d+)? ([+-]\d\d)(\d\d).*$/, "$1T$2$3:$4"));
  return new Date(Number.isFinite(ms) ? ms : Date.now()).toISOString();
}

/** `docker ps` ports: "0.0.0.0:8080->80/tcp, [::]:8080->80/tcp, 127.0.0.1:9000-9001->9000-9001/tcp". */
export function parsePorts(portsStr: string): PublishedPort[] {
  const ports: PublishedPort[] = [];
  for (const entry of (portsStr ?? "").split(",")) {
    const m = entry.trim().match(/^(?:(.+):)?(\d+)(?:-(\d+))?->(\d+)(?:-\d+)?\/(\w+)$/);
    if (!m) continue;
    const first = parseInt(m[2], 10);
    const last = m[3] ? parseInt(m[3], 10) : first;
    for (let port = first; port <= last && port - first < 1000; port += 1) {
      ports.push({
        hostIp: m[1]?.replace(/^\[|\]$/g, ""),
        hostPort: port,
        containerPort: parseInt(m[4], 10) + port - first,
        protocol: (m[5].toLowerCase() as "tcp" | "udp") || "tcp",
      });
    }
  }
  return dropIpv6Duplicates(ports);
}

async function listContainers() {
  const fromApi = await dockerGet<ApiContainer[]>("/containers/json?all=1").catch(() => null);
  if (fromApi) {
    return fromApi.map((c) => ({
      id: c.Id,
      // Links add "/other/alias" names: the container's own has a single slash.
      name: ((c.Names ?? []).find((n) => n.lastIndexOf("/") <= 0) ?? c.Names?.[0] ?? "").replace(/^\//, ""),
      image: c.Image,
      state: normalizeState(c.State ?? ""),
      status: c.Status,
      ports: publishedPorts(c.Ports),
      createdAt: new Date((c.Created ?? 0) * 1000).toISOString(),
    }));
  }
  const out = await docker("ps", "-a", "--no-trunc", "--format", "{{json .}}");
  return out.trim().split("\n").filter(Boolean).map((line) => {
    try {
      const c = JSON.parse(line) as Record<string, string>;
      return {
        id: c.ID,
        name: (c.Names ?? "").replace(/^\//, ""),
        image: c.Image,
        state: normalizeState(c.State ?? ""),
        status: c.Status,
        ports: parsePorts(c.Ports ?? ""),
        createdAt: parseDockerDate(c.CreatedAt),
      };
    } catch {
      return null;
    }
  }).filter(Boolean);
}

interface ContainerRunSpec {
  name: string;
  image: string;
  restartPolicy: string;
  privileged: boolean;
  ports: Array<{ hostPort: number; containerPort: number; protocol: string; hostIp?: string }>;
  /** Bind mounts (absolute host path). */
  volumes: Array<{ hostPath: string; containerPath: string; mode: string }>;
  /** Named Docker volumes (kept across a recreate — B8). */
  namedVolumes?: Array<{ name: string; containerPath: string; mode: string }>;
  env: string[];
  cpuLimit?: number;
  memoryMb?: number;
  network?: string;
  ipAddress?: string;
  macAddress?: string;
  command?: string[];
  /** Settings carried over from the container being replaced (dockerRecreate.ts). */
  preserved?: string[];
}

/** argv for `docker create`. */
function buildContainerArgs(spec: ContainerRunSpec): string[] {
  const args = ["create", "--name", spec.name, `--restart=${spec.restartPolicy}`, ...(spec.preserved ?? [])];
  if (spec.privileged) args.push("--privileged");
  for (const port of spec.ports) {
    const bind = port.hostIp ? `${port.hostIp}:${port.hostPort}:${port.containerPort}/${port.protocol}` : `${port.hostPort}:${port.containerPort}/${port.protocol}`;
    args.push("-p", bind);
  }
  for (const vol of spec.volumes) args.push("-v", `${vol.hostPath}:${vol.containerPath}:${vol.mode}`);
  for (const vol of spec.namedVolumes ?? []) args.push("-v", `${vol.name}:${vol.containerPath}:${vol.mode}`);
  for (const value of spec.env) args.push("-e", value);
  if (spec.cpuLimit) args.push("--cpus", String(spec.cpuLimit));
  if (spec.memoryMb) args.push("-m", `${spec.memoryMb}m`);
  if (spec.network) args.push("--network", spec.network);
  if (spec.ipAddress) args.push("--ip", spec.ipAddress);
  if (spec.macAddress) args.push("--mac-address", spec.macAddress);
  args.push(spec.image);
  args.push(...(spec.command ?? []));
  return args;
}

/**
 * Where each bind source really is: Docker follows symlinks, so one planted in
 * a user-writable directory must not smuggle /etc in. The part that does not
 * exist yet counts too — Docker creates it, and <link to /etc>/systemd/system/
 * x.service.d is a root shell on the host.
 */
async function resolveBindSources(paths: string[]): Promise<string[]> {
  return (await Promise.all(paths.map(async (hostPath) => [hostPath, await physicalPath(hostPath)]))).flat();
}

/** H1: refuse privileged / host network / sensitive binds for an untrusted caller. */
async function enforceDockerPolicy(spec: ContainerRunSpec, trustedCaller: boolean) {
  assertDockerConfigAllowed({
    privileged: spec.privileged,
    network: spec.network,
    bindHostPaths: trustedCaller ? [] : await resolveBindSources(spec.volumes.map((v) => v.hostPath)),
  }, trustedCaller);
  // What was checked is what gets mounted: a link changed since is not followed.
  if (!trustedCaller) for (const volume of spec.volumes) volume.hostPath = await physicalPath(volume.hostPath);
}

function validateVolumeName(value: unknown): string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}$/.test(value)) {
    throw new Error("Invalid Docker volume name");
  }
  return value;
}

async function runContainer(p: Record<string, unknown>, start = true) {
  const name = validateDockerName(p.name);
  const image = validateDockerImage(p.image);
  const rawPorts = (p.ports as Array<{ hostPort: number; containerPort: number; protocol: string; hostIp?: string }>) ?? [];
  const rawVolumes = (p.volumes as Array<{ hostPath: string; containerPath: string; mode: string }>) ?? [];
  const rawEnv = (p.env as string[]) ?? [];
  const cpuLimit = p.cpuLimit !== undefined ? Number(p.cpuLimit) : undefined;
  const memoryMb = p.memoryMb !== undefined ? Number(p.memoryMb) : undefined;
  const restartPolicy = validateRestartPolicy(p.restartPolicy);
  if (p.command !== undefined && p.command !== null && typeof p.command !== "string") throw new Error("Invalid command: must be a string");
  const command = p.command ? splitCommandArgs(p.command as string) : undefined;
  const network = p.network ? validateDockerNetworkName(p.network) : undefined;
  const ipAddress = validateIpv4Address(p.ipAddress, "Docker static IP");
  const macAddress = validateMacAddress(p.macAddress);
  const privileged = p.privileged === true;

  if (cpuLimit !== undefined) validateCpuLimit(cpuLimit);
  if (memoryMb !== undefined) validateMemoryMb(memoryMb);

  const ports = rawPorts.map((port) => ({
    hostPort: validatePortNumber(port.hostPort, "hostPort"),
    containerPort: validatePortNumber(port.containerPort, "containerPort"),
    protocol: validateProtocol(port.protocol),
    hostIp: port.hostIp ? validateIpv4Address(port.hostIp, "port hostIp") : undefined,
  }));
  const volumes = rawVolumes.map((vol) => ({
    hostPath: normalizeBindHostPath(vol.hostPath, "volume hostPath"),
    containerPath: validateContainerPath(vol.containerPath, "volume containerPath"),
    mode: validateVolumeMode(vol.mode),
  }));
  const env = rawEnv.map((entry) => validateEnvVar(entry));
  if (ipAddress && (!network || network === "bridge" || network === "host" || network === "none")) {
    throw new Error("Docker static IP requires a user-defined Docker network");
  }

  const spec: ContainerRunSpec = { name, image, restartPolicy, privileged, ports, volumes, env, cpuLimit, memoryMb, network, ipAddress, macAddress, command };
  await enforceDockerPolicy(spec, isTrustedCaller(p));

  await ensureDockerNetworkReady(network);
  await ensureImageAvailable(image);

  // Created, then started: when the start fails (port already taken…) `docker
  // run` leaves a dead container behind that keeps the name.
  const id = (await docker(...buildContainerArgs(spec))).trim();
  if (start) {
    try {
      await enforceDockerPolicy(spec, isTrustedCaller(p));
      await docker("start", id);
    } catch (error) {
      await docker("rm", "-f", "-v", id).catch(() => {});
      throw error;
    }
  }
  return { ok: true, id };
}

/** Rename a Docker container (works whether running or stopped). 400/404/409 coded. */
async function renameContainer(id: string, newName: string) {
  const cid = validateDockerName(id, "container id");
  if (typeof newName !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(newName)) {
    throw Object.assign(new Error("Invalid container name"), { code: "INVALID_NAME" });
  }
  // Collision: a different container already using this name?
  const existing = await docker("ps", "-a", "--filter", `name=^/${newName.replace(/\./g, "\\.")}$`, "--format", "{{.ID}}").catch(() => "");
  const ids = existing.trim().split("\n").filter(Boolean);
  if (ids.some((other) => !cid.startsWith(other) && !other.startsWith(cid.slice(0, 12)))) {
    throw Object.assign(new Error(`A container named '${newName}' already exists`), { code: "EXISTS" });
  }
  try {
    await docker("rename", cid, newName);
  } catch (err) {
    const msg = (err as Error).message;
    if (/already in use|conflict/i.test(msg)) throw Object.assign(new Error(`A container named '${newName}' already exists`), { code: "EXISTS" });
    throw Object.assign(new Error(`docker rename failed: ${msg}`), { code: "RENAME_FAILED" });
  }
  return { ok: true, name: newName };
}

async function deleteContainer(id: string) {
  try { await docker("stop", id); } catch { /* already stopped */ }
  try { await docker("rm", "-f", id); } catch { /* may already be gone */ }
  // CRITICAL: verify removal — `docker inspect` must fail once it is deleted.
  // Only "No such…" means gone: an unreachable daemon also fails, and the
  // caller would then forget a container that is still there.
  const stillExists = await docker("inspect", "--type", "container", id).then(() => true).catch((error) => {
    if (/no such/i.test(error instanceof Error ? error.message : String(error))) return false;
    throw error;
  });
  if (stillExists) {
    throw new Error(`Failed to delete Docker container '${id}': it still exists after docker rm`);
  }
  return { ok: true };
}

async function containerAction(id: string, action: string) {
  switch (action) {
    case "start":
      await ensureContainerNetworksReady(id);
      await docker("start", id);
      break;
    case "stop": await docker("stop", id); break;
    case "restart":
      await ensureContainerNetworksReady(id);
      await docker("restart", id);
      break;
    case "kill": await docker("kill", id); break;
    case "pause": await docker("pause", id); break;
    case "unpause": await docker("unpause", id); break;
    default: throw new Error(`Unknown Docker action: ${action}`);
  }
  return { ok: true };
}

const EMPTY_STATS = { cpuPercent: 0, memUsedBytes: 0, memLimitBytes: 0, memPercent: 0, netRxBytes: 0, netTxBytes: 0, blockRdBytes: 0, blockWrBytes: 0, pids: 0 };

/** Last sample per container: the next poll measures since then instead of waiting. */
const statSamples = new Map<string, { sample: ApiStats; atMs: number }>();

async function getStats(id: string) {
  try {
    return await statsFromDaemon(id);
  } catch (error) {
    if (error instanceof DockerApiError && error.status !== undefined) {
      statSamples.delete(id);
      // Same contract as before: an unknown container is an error, not zeros.
      if (error.status === 404) throw error;
    }
    return statsFromCommand(id);
  }
}

async function statsFromDaemon(id: string) {
  const inspect = await dockerGet<{ Id: string; State?: { Running?: boolean; StartedAt?: string } }>(`/containers/${id}/json`);
  if (!inspect.State?.Running) {
    statSamples.delete(inspect.Id);
    return { ...EMPTY_STATS };
  }
  const read = () => dockerGet<ApiStats>(`/containers/${inspect.Id}/stats?stream=false&one-shot=true`);
  let last = await read();
  const known = statSamples.get(inspect.Id);
  const age = known ? Date.now() - known.atMs : Infinity;
  let previous = known?.sample;
  if (!previous || age < 500 || age > 60_000 || (previous.cpu_stats?.cpu_usage?.total_usage ?? 0) > (last.cpu_stats?.cpu_usage?.total_usage ?? 0)) {
    previous = last;
    await sleep(500);
    last = await read();
  }
  if (statSamples.size > 1000) statSamples.clear();
  statSamples.set(inspect.Id, { sample: last, atMs: Date.now() });
  const startedMs = Date.parse(inspect.State.StartedAt ?? "");
  return {
    ...statsFromSamples(previous, last),
    uptimeSeconds: startedMs > 0 ? Math.max(0, Math.round((Date.now() - startedMs) / 1000)) : undefined,
  };
}

async function statsFromCommand(id: string) {
  const out = await docker("stats", "--no-stream", "--format", "{{json .}}", id);
  try {
    const s = JSON.parse(out.trim()) as Record<string, string>;
    const memParts = (s.MemUsage ?? "0B / 0B").split(" / ");
    const netParts = (s.NetIO ?? "0B / 0B").split(" / ");
    const blockParts = (s.BlockIO ?? "0B / 0B").split(" / ");
    const memUsedBytes = parseBytes(memParts[0]);
    const memLimitBytes = parseBytes(memParts[1] ?? "0");
    // Accurate uptime from State.StartedAt (preferred over parsing "Up 3 hours").
    const startedMs = Date.parse((await docker("inspect", "-f", "{{.State.StartedAt}}", id).catch(() => "")).trim());
    return {
      cpuPercent: parseFloat(s.CPUPerc) || 0,
      memUsedBytes,
      memLimitBytes,
      memPercent: memLimitBytes > 0 ? Math.round((memUsedBytes / memLimitBytes) * 100) : 0,
      uptimeSeconds: startedMs > 0 ? Math.max(0, Math.round((Date.now() - startedMs) / 1000)) : undefined,
      netRxBytes: parseBytes(netParts[0]),
      netTxBytes: parseBytes(netParts[1] ?? "0"),
      blockRdBytes: parseBytes(blockParts[0]),
      blockWrBytes: parseBytes(blockParts[1] ?? "0"),
      pids: parseInt(s.PIDs ?? "0", 10) || 0,
    };
  } catch {
    return { ...EMPTY_STATS };
  }
}

/** Both streams: databases and web servers log to stderr, which used to be dropped. */
async function getLogs(id: string, tail: number) {
  const { stdout, stderr } = await dockerExec(["logs", "--tail", String(tail), "--timestamps", id]);
  return mergeLogStreams(stdout, stderr);
}

/** Every line starts with an RFC 3339 timestamp: interleave the two streams by date. */
export function mergeLogStreams(stdout: string, stderr: string): string {
  if (!stderr) return stdout;
  if (!stdout) return stderr;
  const out = stdout.replace(/\n$/, "").split("\n");
  const err = stderr.replace(/\n$/, "").split("\n");
  const merged: string[] = [];
  // RFC3339Nano drops trailing zeros: compare a fixed-width form.
  const stamp = (line: string) => /^(\S+?)(?:\.(\d+))?Z /.exec(line);
  const key = (line: string) => { const m = stamp(line); return m ? `${m[1]}.${(m[2] ?? "").padEnd(9, "0")}` : ""; };
  let i = 0;
  let j = 0;
  while (i < out.length && j < err.length) merged.push(key(out[i]) <= key(err[j]) ? out[i++] : err[j++]);
  return `${[...merged, ...out.slice(i), ...err.slice(j)].join("\n")}\n`;
}

/**
 * Published ports. The live table (NetworkSettings) is empty while the
 * container is stopped: the configured bindings are used then, otherwise
 * editing or migrating a stopped container silently lost its ports.
 */
export function parseInspectPorts(networkSettings: Record<string, unknown>, hostConfig: Record<string, unknown>): PublishedPort[] {
  type Bindings = Record<string, Array<{ HostIp?: string; HostPort?: string }> | null>;
  const collect = (ports: Bindings | undefined) => {
    const result: PublishedPort[] = [];
    for (const [key, bindings] of Object.entries(ports ?? {})) {
      const [containerPort, protocol] = key.split("/");
      for (const binding of bindings ?? []) {
        const hostPort = parseInt(binding.HostPort ?? "", 10);
        if (!hostPort) continue; // random port, chosen at start
        result.push({
          hostIp: binding.HostIp || undefined,
          hostPort,
          containerPort: parseInt(containerPort, 10),
          protocol: protocol === "udp" ? "udp" : "tcp",
        });
      }
    }
    return dropIpv6Duplicates(result);
  };
  const live = collect(networkSettings.Ports as Bindings | undefined);
  return live.length > 0 ? live : collect(hostConfig.PortBindings as Bindings | undefined);
}

async function inspectRaw(id: string): Promise<Record<string, unknown>> {
  return dockerGet<Record<string, unknown>>(`/containers/${id}/json`).catch(async (error) => {
    if (error instanceof DockerApiError && error.status === 404) throw error;
    return JSON.parse(await docker("inspect", "--type", "container", id))[0] as Record<string, unknown>;
  });
}

async function inspectContainer(id: string) {
  return describeInspect(await inspectRaw(id));
}

function describeInspect(data: Record<string, unknown>) {
  const cfg = data.Config as Record<string, unknown>;
  const hostCfg = data.HostConfig as Record<string, unknown>;
  const netCfg = data.NetworkSettings as Record<string, unknown>;
  const mounts = ((data.Mounts as Array<Record<string, unknown>>) ?? []).map((mount) => ({
    source: String(mount.Source ?? ""),
    destination: String(mount.Destination ?? ""),
    mode: mount.RW === false ? "ro" : (String(mount.Mode ?? "") || "rw"),
    type: (mount.Type as "bind" | "volume" | "tmpfs") ?? "bind",
    ...(mount.Type === "volume" && typeof mount.Name === "string" ? { name: mount.Name } : {}),
  }));
  const networkEntries = (netCfg.Networks as Record<string, Record<string, unknown>> | undefined) ?? {};
  const networkMode = String(hostCfg.NetworkMode ?? "");
  const networkDetails = Object.entries(networkEntries).map(([netName, ep]) => {
    const ipam = (ep?.IPAMConfig as Record<string, unknown> | null | undefined) ?? null;
    const staticIp = ipam && typeof ipam.IPv4Address === "string" && ipam.IPv4Address ? ipam.IPv4Address : undefined;
    return { name: netName, staticIp, primary: netName === networkMode };
  });

  return {
    id: String(data.Id ?? ""),
    name: String(data.Name ?? "").replace(/^\//, ""),
    image: String(cfg.Image ?? ""),
    state: normalizeState(String((data.State as Record<string, unknown>)?.Status ?? "")),
    status: String((data.State as Record<string, unknown>)?.Status ?? ""),
    ports: parseInspectPorts(netCfg, hostCfg),
    createdAt: String(data.Created ?? new Date().toISOString()),
    env: ((cfg.Env as string[]) ?? []),
    mounts,
    networks: Object.keys((netCfg.Networks as Record<string, unknown>) ?? {}),
    networkDetails,
    privileged: Boolean(hostCfg.Privileged),
    restartPolicy: String((hostCfg.RestartPolicy as Record<string, unknown>)?.Name ?? "no"),
    command: joinCommandArgs((cfg.Cmd as string[]) ?? []),
    entrypoint: Array.isArray(cfg.Entrypoint) ? (cfg.Entrypoint as string[]).join(" ") : String(cfg.Entrypoint ?? ""),
    cpuLimit: Number(hostCfg.NanoCpus ?? 0) > 0 ? Number(hostCfg.NanoCpus) / 1_000_000_000 : undefined,
    memoryMb: Number(hostCfg.Memory ?? 0) > 0 ? Math.round(Number(hostCfg.Memory) / 1024 / 1024) : undefined,
  };
}

async function exportContainerMigration(p: Record<string, unknown>) {
  const id = validateDockerName(p.id, "container id");
  const targetName = validateDockerName(p.targetName, "target container name");
  const archivePath = validateHostPath(p.archivePath, "migration archive path");
  const current = await inspectContainer(id);
  const manifest = buildDockerMigrationManifest(current, targetName);
  const imageRef = `auxinux-migrate/${targetName.toLowerCase()}:${randomUUID()}`;

  await fs.mkdir(path.dirname(archivePath), { recursive: true });
  if (await fs.lstat(archivePath).then(() => true, () => false)) throw new Error("The migration archive already exists");
  const { SizeRootFs } = await dockerGet<{ SizeRootFs?: number }>(`/containers/${id}/json?size=1`, 120_000).catch(() => ({ SizeRootFs: undefined }));
  await assertFreeSpace(path.dirname(archivePath), SizeRootFs ?? 0, `the export of container '${current.name}'`);
  let done = false;
  try {
    // docker commit pauses a running container by default, giving a consistent
    // writable-layer snapshot without deleting or stopping the source.
    await docker("commit", id, imageRef);
    await docker("save", "--output", archivePath, imageRef);
    const stat = await fs.stat(archivePath);
    done = true;
    return { archivePath, filename: archivePath.split("/").pop()!, sizeBytes: stat.size, imageRef, manifest };
  } finally {
    if (!done) await fs.rm(archivePath, { force: true }).catch(() => {});
    await docker("image", "rm", imageRef).catch(() => {});
  }
}

async function importContainerMigration(p: Record<string, unknown>) {
  const archivePath = validateHostPath(p.archivePath, "migration archive path");
  const imageRef = validateDockerImage(p.imageRef);
  const rawManifest = p.manifest as DockerMigrationManifest;
  if (!rawManifest || typeof rawManifest !== "object") throw new Error("Migration manifest is required");
  const manifest = buildDockerMigrationManifest({
    ...rawManifest,
    state: rawManifest.wasRunning ? "running" : "stopped",
    networks: rawManifest.network ? [rawManifest.network] : [],
    mounts: [],
  }, validateDockerName(rawManifest.name));

  await docker("load", "--input", archivePath);
  // A stopped source is restored with `docker create` (created but NOT started),
  // so its state is faithfully preserved and no race can leave the target running.
  const result = await runContainer({ ...manifest, image: imageRef, trustedCaller: isTrustedCaller(p) }, rawManifest.wasRunning).catch(async (error) => {
    // Only the image this import brought, never one that was already there.
    if (imageRef.startsWith("auxinux-migrate/")) await docker("image", "rm", imageRef).catch(() => {});
    throw error;
  });
  return { ...result, name: manifest.name };
}

async function updateConfig(p: Record<string, unknown>) {
  const id = validateDockerName(p.id, "container id");
  const args = ["update"];
  if (p.cpuLimit !== undefined) args.push("--cpus", String(validateCpuLimit(p.cpuLimit)));
  if (p.memoryMb !== undefined) {
    const memoryMb = validateMemoryMb(p.memoryMb);
    // `run -m` also capped memory+swap at twice the value: raising the memory
    // alone above that is refused by Docker.
    args.push("--memory", `${memoryMb}m`, "--memory-swap", `${memoryMb * 2}m`);
  }
  if (p.restartPolicy !== undefined) args.push(`--restart=${validateRestartPolicy(p.restartPolicy)}`);
  if (args.length > 1) await docker(...args, id);
  return { ok: true };
}

function validateCpuLimit(value: unknown): number {
  const cpuLimit = Number(value);
  if (!Number.isFinite(cpuLimit) || cpuLimit < 0 || cpuLimit > 1024) throw new Error("Invalid cpuLimit: must be 0–1024");
  return cpuLimit;
}

function validateMemoryMb(value: unknown): number {
  const memoryMb = Number(value);
  if (!Number.isFinite(memoryMb) || memoryMb < 4 || memoryMb > 1_048_576) throw new Error("Invalid memoryMb: must be 4–1048576");
  return memoryMb;
}

// ── Full container editing (recreate) ────────────────────────────────────────
// Docker cannot mutate ports/volumes/env/image/command on a live container, so
// "editing" means: capture the current config, merge the requested changes, then
// re-create the container. The old container is NOT deleted first (B8): it is
// stopped and renamed aside, the new one is created + started, and only then is
// the old one removed. On any failure the new one is removed and the old one is
// renamed back and restarted. Named volumes, bind mounts, CPU/RAM limits and
// secondary networks are preserved (we never `rm -v`).

interface RecreateInput {
  id: string;
  name?: string;
  image?: string;
  command?: string;
  ports?: Array<{ hostPort: number; containerPort: number; protocol: string; hostIp?: string }>;
  volumes?: Array<{ hostPath: string; containerPath: string; mode: string }>;
  env?: string[];
  network?: string;
  ipAddress?: string;
  macAddress?: string;
  cpuLimit?: number;
  memoryMb?: number;
  restartPolicy?: string;
  privileged?: boolean;
  /** See dockerPolicy.ts — only `true` marks an admin/internal caller. */
  trustedCaller?: boolean;
}

async function recreateContainer(p: Record<string, unknown>) {
  const id = validateDockerName(p.id as string, "container id");
  const input = p as unknown as RecreateInput;

  // 1. Capture the current container config so unspecified fields are preserved.
  const raw = await inspectRaw(id);
  const current = describeInspect(raw);
  const imageConfig = await docker("image", "inspect", String(raw.Image)).then((out) => (JSON.parse(out)[0] as { Config?: Record<string, unknown> }).Config ?? null, () => null);
  const preserved = preservedConfig(raw, imageConfig);
  if (preserved.elevated.length > 0 && !isTrustedCaller(p)) {
    throw Object.assign(new Error(`This container was created with settings reserved to administrators (${preserved.elevated.join(", ")}): only an administrator can edit it`), { code: "FORBIDDEN_PRIVILEGED" });
  }
  if ((raw.HostConfig as Record<string, unknown>)?.AutoRemove === true) {
    throw new Error("This container was started with --rm: stopping it deletes it, so it cannot be edited safely");
  }
  const wasRunning = current.state === "running" || current.state === "restarting" || current.state === "paused";

  // 2. Merge: requested value wins, otherwise keep the current one.
  const name = input.name !== undefined ? validateDockerName(input.name) : current.name;
  const image = input.image !== undefined ? validateDockerImage(input.image) : current.image;
  // The editor sends every field back: what is only the image's default is left
  // to the image, so that a new version brings its own command and variables.
  const wantedCommand = splitCommandArgs(input.command !== undefined ? String(input.command) : current.command);
  const isImageDefault = !preserved.explicitEntrypoint && JSON.stringify(wantedCommand) === JSON.stringify((imageConfig?.Cmd as string[] | null) ?? []);
  const command = isImageDefault ? [] : [...preserved.entrypointRest, ...wantedCommand];
  const restartPolicy = input.restartPolicy !== undefined
    ? validateRestartPolicy(input.restartPolicy)
    : validateRestartPolicy(ALLOWED_RESTART_POLICIES.has(current.restartPolicy) ? current.restartPolicy : "unless-stopped");
  const privileged = input.privileged !== undefined ? input.privileged === true : Boolean(current.privileged);
  // CPU/RAM: keep the current limits unless new ones are given (B8).
  const cpuLimit = input.cpuLimit !== undefined ? Number(input.cpuLimit) : current.cpuLimit;
  const memoryMb = input.memoryMb !== undefined ? Number(input.memoryMb) : current.memoryMb;

  // Ports: if provided, replace the whole set; otherwise keep current.
  const ports = input.ports !== undefined
    ? dedupePorts(input.ports.map((port) => ({
        hostPort: validatePortNumber(port.hostPort, "hostPort"),
        containerPort: validatePortNumber(port.containerPort, "containerPort"),
        protocol: validateProtocol(port.protocol),
        // The editor does not show the address: a port published on 127.0.0.1
        // only must not end up open to the world after an unrelated change.
        hostIp: port.hostIp ? validateIpv4Address(port.hostIp, "port hostIp") : currentHostIp(current.ports, port),
      })))
    : dedupePorts((current.ports ?? []).map((port) => ({
        hostPort: port.hostPort,
        containerPort: port.containerPort,
        protocol: port.protocol,
        hostIp: currentHostIp(current.ports, port),
      })));

  // Bind mounts: if provided, replace; otherwise keep the current ones.
  const volumes = input.volumes !== undefined
    ? input.volumes.map((vol) => ({
        hostPath: normalizeBindHostPath(vol.hostPath, "volume hostPath"),
        containerPath: validateContainerPath(vol.containerPath, "volume containerPath"),
        mode: validateVolumeMode(vol.mode),
      }))
    : (current.mounts ?? [])
        .filter((m) => m.type === "bind")
        .map((m) => ({
          hostPath: normalizeBindHostPath(m.source, "volume hostPath"),
          containerPath: m.destination,
          mode: m.mode === "ro" ? "ro" : "rw",
        }));
  // Named volumes are not editable from the UI: always keep them, unless a bind
  // mount now targets the same container path.
  const boundDestinations = new Set(volumes.map((v) => v.containerPath));
  const namedVolumes = (current.mounts ?? [])
    .filter((m): m is typeof m & { name: string } => m.type === "volume" && typeof (m as { name?: unknown }).name === "string")
    .filter((m) => !boundDestinations.has(m.destination))
    .map((m) => ({ name: validateVolumeName(m.name), containerPath: m.destination, mode: m.mode === "ro" ? "ro" : "rw" }));

  // Env: if provided, replace; otherwise keep current.
  const imageEnv = new Set((imageConfig?.Env as string[] | null) ?? []);
  const env = (input.env !== undefined
    ? input.env.map((entry) => (current.env.includes(entry) ? entry : validateEnvVar(entry)))
    : current.env).filter((entry) => !imageEnv.has(entry));

  // Network: if provided, use it; otherwise keep the primary one.
  const details = current.networkDetails ?? [];
  const currentPrimary = details.find((n) => n.primary)?.name ?? current.networks?.[0];
  const network = input.network !== undefined
    ? (input.network ? validateDockerNetworkName(input.network) : undefined)
    : (currentPrimary ? validateDockerNetworkName(currentPrimary) : undefined);
  const samePrimary = network === currentPrimary;
  // Shares the network of another container (VPN sidecar…): no network of its own.
  const networkMode = String((raw.HostConfig as Record<string, unknown>)?.NetworkMode ?? "");
  const sharedNetwork = network === undefined && networkMode.startsWith("container:") ? networkMode : undefined;
  if (sharedNetwork && !isTrustedCaller(p)) throw new Error("This container shares the network of another one: only an administrator can edit it");

  // Keep the static IP of an unchanged primary network unless a new one is given.
  const ipAddress = input.ipAddress !== undefined
    ? validateIpv4Address(input.ipAddress, "Docker static IP")
    : (samePrimary ? validateIpv4Address(details.find((n) => n.name === network)?.staticIp, "Docker static IP") : undefined);
  const macAddress = validateMacAddress(input.macAddress);

  // Secondary networks (multi-NIC) are re-attached after creation (B8).
  const secondaryNetworks = network === "host" || network === "none"
    ? []
    : details
        .filter((n) => n.name !== network && n.name !== currentPrimary && n.name !== "host" && n.name !== "none")
        .map((n) => ({ name: validateDockerNetworkName(n.name), staticIp: validateIpv4Address(n.staticIp, "secondary network IP") }));

  if (cpuLimit !== undefined) validateCpuLimit(cpuLimit);
  if (memoryMb !== undefined) validateMemoryMb(memoryMb);
  if (ipAddress && (!network || network === "bridge" || network === "host" || network === "none")) {
    throw new Error("Docker static IP requires a user-defined Docker network");
  }

  const spec: ContainerRunSpec = {
    name, image, restartPolicy, privileged, ports: sharedNetwork ? [] : ports, volumes, namedVolumes, env,
    cpuLimit, memoryMb, network: network ?? sharedNetwork, ipAddress, macAddress, command,
    preserved: preserved.args,
  };
  // H1: the RESULTING config is checked, inherited values included — a
  // non-admin must not be able to change the image/command of a privileged
  // container either.
  await enforceDockerPolicy(spec, isTrustedCaller(p));

  if (!sharedNetwork) await ensureDockerNetworkReady(network);
  for (const extra of secondaryNetworks) await ensureDockerNetworkReady(extra.name);
  await ensureImageAvailable(image);

  return replacing(() => replaceContainer(id, current, wasRunning, spec, secondaryNetworks));
}

/** Address of the port as published today, when it is not "every address". */
function currentHostIp(ports: PublishedPort[], port: { hostPort: number; containerPort: number; protocol: string }): string | undefined {
  const hostIp = ports.find((p) => p.hostPort === port.hostPort && p.containerPort === port.containerPort && p.protocol === (port.protocol === "udp" ? "udp" : "tcp"))?.hostIp;
  return hostIp && /^(?:\d{1,3}\.){3}\d{1,3}$/.test(hostIp) && hostIp !== "0.0.0.0" ? hostIp : undefined;
}

async function replaceContainer(
  id: string,
  current: ReturnType<typeof describeInspect>,
  wasRunning: boolean,
  spec: ContainerRunSpec,
  secondaryNetworks: Array<{ name: string; staticIp?: string }>,
) {
  // 3. Stop the old container and move it aside (never delete it first).
  const oldId = String(current.id || id);
  const asideName = `${current.name || "container"}-virtua-old-${randomUUID().slice(0, 8)}`.slice(0, 128);
  const oldRestart = ALLOWED_RESTART_POLICIES.has(current.restartPolicy) ? current.restartPolicy : "no";
  await docker("stop", oldId).catch(() => {});
  // Keep the daemon from restarting the old one behind our back meanwhile.
  await docker("update", "--restart=no", oldId).catch(() => {});
  await docker("rename", oldId, asideName);

  let newId = "";
  try {
    // 4. Create (not start) with the merged config, re-attach secondary
    //    networks, then start.
    newId = (await docker(...buildContainerArgs(spec))).trim();
    for (const extra of secondaryNetworks) {
      const args = ["network", "connect"];
      if (extra.staticIp) args.push("--ip", extra.staticIp);
      args.push(extra.name, newId);
      await docker(...args);
    }
    await docker("start", newId);
    // A container that dies at once (bad command, missing variable) is a
    // failed edit: the one that worked must not be thrown away for it.
    if (wasRunning) await assertStaysUp(newId);
  } catch (err) {
    // 5. Roll back: drop the half-made container, put the old one back.
    // (if `docker create` itself failed nothing was created — never remove by
    // name here: the name may belong to an unrelated container.)
    if (newId) await docker("rm", "-f", newId).catch(() => {});
    await docker("rename", oldId, current.name).catch(() => {});
    await docker("update", `--restart=${oldRestart}`, oldId).catch(() => {});
    if (wasRunning) await docker("start", oldId).catch(() => {});
    throw new Error(`Container recreate failed, previous container restored: ${(err as Error).message}`);
  }

  // 6. Success: remove the old container (volumes kept: no `-v`).
  await docker("rm", "-f", oldId).catch(() => {});
  return { ok: true, id: newId, name: spec.name };
}

async function assertStaysUp(id: string): Promise<void> {
  await sleep(2000);
  const state = (await inspectRaw(id)).State as { Running?: boolean; Restarting?: boolean; ExitCode?: number } | undefined;
  if (!state || (state.Running && !state.Restarting) || (!state.Restarting && state.ExitCode === 0)) return;
  const logs = await getLogs(id, 5).catch(() => "");
  throw new Error(`the new container stops right after its start (exit code ${state.ExitCode ?? "?"})${logs ? `: ${logs.trim().slice(-600)}` : ""}`);
}

function dedupePorts<T extends { hostPort: number; containerPort: number; protocol: string; hostIp?: string }>(ports: T[]): T[] {
  const seen = new Set<string>();
  return ports.filter((port) => {
    const key = `${port.hostIp ?? ""}:${port.hostPort}:${port.containerPort}/${port.protocol}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function pullImage(image: string) {
  const normalized = validateDockerImage(image);
  await docker("pull", "--quiet", normalized);
  return { ok: true };
}

async function buildImage(p: Record<string, unknown>) {
  const tag = validateDockerTag(p.tag);
  const dockerfile = p.dockerfile;
  if (typeof dockerfile !== "string" || !dockerfile.trim()) throw new Error("dockerfile is required");
  // Use mkdtemp to avoid predictable path + TOCTOU race
  const tmpDir = await fs.mkdtemp("/tmp/auxinux-build-");
  await fs.writeFile(`${tmpDir}/Dockerfile`, dockerfile);
  try {
    await docker("build", "-t", tag, tmpDir);
  } finally {
    await execFileAsync("rm", ["-rf", tmpDir]).catch(() => {});
  }
  return { ok: true };
}

// ── Docker Compose (persistent .yml projects) ────────────────────────────────
// Compose files are stored under a stable directory so they can be edited and
// re-deployed later, instead of being written to a throwaway tmpdir and deleted.

const COMPOSE_DIR = process.env.AUXINUX_COMPOSE_DIR ?? "/var/lib/auxinuxvirtual/compose";

async function ensureComposeDir() {
  await fs.mkdir(COMPOSE_DIR, { recursive: true });
}

function composeProjectPath(name: string): string {
  return `${COMPOSE_DIR}/${name}`;
}

function composeFilePath(name: string): string {
  return `${composeProjectPath(name)}/docker-compose.yml`;
}

async function composeProjectExists(name: string): Promise<boolean> {
  try {
    await fs.access(composeFilePath(name));
    return true;
  } catch {
    return false;
  }
}

/** Write (or overwrite) a project's docker-compose.yml, creating its directory. */
async function composeSave(p: Record<string, unknown>) {
  const name = validateComposeProject(p.name);
  const composeYaml = p.composeYaml as string;
  if (!composeYaml || typeof composeYaml !== "string") throw new Error("composeYaml is required");
  await ensureComposeDir();
  await fs.mkdir(composeProjectPath(name), { recursive: true });
  // Compose files hold database passwords.
  await writeFileAtomic(composeFilePath(name), composeYaml, { mode: 0o600 });
  return { ok: true, name, path: composeFilePath(name) };
}

/** `docker compose` for a project, with its file (or, without one, from the labels of its containers). */
function compose(name: string, args: string[], file: string | null = composeFilePath(name)) {
  return dockerExec(["compose", "-p", name, ...(file ? ["-f", file] : []), ...args]);
}

/** An invalid file must not replace the one the running stack was started from. */
async function assertValidCompose(name: string, composeYaml: string): Promise<void> {
  await fs.mkdir(composeProjectPath(name), { recursive: true });
  const draft = path.join(composeProjectPath(name), ".docker-compose.new.yml");
  try {
    await writeFileAtomic(draft, composeYaml, { mode: 0o600 });
    await compose(name, ["config", "--quiet"], draft);
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr?.trim();
    throw new Error(`Invalid compose file: ${stderr || (error as Error).message}`);
  } finally {
    await fs.rm(draft, { force: true });
  }
}

function validateServiceName(value: unknown): string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value)) throw new Error("Invalid compose service name");
  return value;
}

/** Read a project's compose file, or throw if it does not exist. */
async function composeRead(name: string): Promise<string> {
  if (!(await composeProjectExists(name))) {
    throw new Error(`Compose project '${name}' does not exist`);
  }
  return fs.readFile(composeFilePath(name), "utf8");
}

async function composeUp(p: Record<string, unknown>) {
  const name = validateComposeProject(p.name);
  const composeYaml = p.composeYaml as string;
  await ensureDockerDaemonReady();
  // Persist the file first (so `up` and later `down`/`ps` share the same source),
  // then deploy from the stable path.
  if (composeYaml) {
    await assertValidCompose(name, String(composeYaml));
    await composeSave({ name, composeYaml });
  } else if (!(await composeProjectExists(name))) {
    throw new Error(`Compose project '${name}' does not exist and no composeYaml was provided`);
  }
  await compose(name, ["up", "-d"]);
  return { ok: true, name };
}

async function composeDown(p: Record<string, unknown>) {
  const name = validateComposeProject(p.name);
  await ensureDockerDaemonReady();
  await composeRead(name);
  const removeVolumes = Boolean(p.removeVolumes);
  await compose(name, removeVolumes ? ["down", "-v"] : ["down"]);
  return { ok: true, name };
}

async function composePs(p: Record<string, unknown>) {
  const name = validateComposeProject(p.name);
  await ensureDockerDaemonReady();
  await composeRead(name);
  const { stdout } = await compose(name, ["ps", "--format", "{{json .}}"]);
  return stdout.trim().split("\n").filter(Boolean).map((line) => {
    try {
      const entry = JSON.parse(line) as Record<string, string>;
      return {
        name: entry.Name ?? "",
        service: entry.Service ?? "",
        state: normalizeState(entry.State ?? ""),
        status: entry.Status ?? "",
        ports: entry.Ports ?? "",
      };
    } catch {
      return null;
    }
  }).filter(Boolean);
}

async function composeLogs(p: Record<string, unknown>) {
  const name = validateComposeProject(p.name);
  await ensureDockerDaemonReady();
  await composeRead(name);
  const args = ["logs", "--tail", String(clampTail(p.tail)), "--timestamps"];
  if (p.service) args.push(validateServiceName(p.service));
  const { stdout } = await compose(name, args);
  return stdout;
}

async function composeConfig(p: Record<string, unknown>) {
  const name = validateComposeProject(p.name);
  await ensureDockerDaemonReady();
  await composeRead(name);
  const { stdout } = await compose(name, ["config"]);
  return stdout;
}

async function composeRestart(p: Record<string, unknown>) {
  const name = validateComposeProject(p.name);
  await ensureDockerDaemonReady();
  await composeRead(name);
  await compose(name, p.service ? ["restart", validateServiceName(p.service)] : ["restart"]);
  return { ok: true, name };
}

/** List all persisted compose projects with their file path and last-modified time. */
async function composeList() {
  await ensureComposeDir();
  let entries: string[] = [];
  try {
    entries = await fs.readdir(COMPOSE_DIR);
  } catch {
    return [];
  }
  const projects: Array<{ name: string; path: string; modifiedAt: string }> = [];
  for (const entry of entries) {
    const filePath = composeFilePath(entry);
    try {
      const stat = await fs.stat(filePath);
      if (stat.isFile()) {
        projects.push({ name: entry, path: filePath, modifiedAt: stat.mtime.toISOString() });
      }
    } catch { /* not a project dir */ }
  }
  return projects.sort((a, b) => a.name.localeCompare(b.name));
}

async function composeDelete(p: Record<string, unknown>) {
  const name = validateComposeProject(p.name);
  await ensureDockerDaemonReady();
  if (await composeProjectExists(name)) {
    // Bring the stack down first. A file broken since is no obstacle: Compose
    // also finds the containers by their labels. The file only goes with them,
    // otherwise the stack keeps running with nothing left to manage it.
    await compose(name, ["down"]).catch(() => compose(name, ["down"], null)).catch(() => {});
    const left = (await docker("ps", "-aq", "--filter", `label=com.docker.compose.project=${name}`)).trim();
    if (left) throw new Error(`Compose project '${name}' could not be stopped: its containers are still there, the project is kept`);
    await fs.rm(composeFilePath(name), { force: true });
    // `./data:/var/lib/mysql` puts the database right next to the file: like
    // the named volumes, it outlives the project.
    const removed = await fs.rmdir(composeProjectPath(name)).then(() => true, () => false);
    if (!removed) return { ok: true, name, keptDirectory: composeProjectPath(name) };
  }
  return { ok: true, name };
}

// ── Docker volumes ────────────────────────────────────────────────────────────
async function listVolumes() {
  const out = await docker("volume", "ls", "--format", "{{json .}}");
  return out.trim().split("\n").filter(Boolean).map((line) => {
    try {
      const v = JSON.parse(line) as Record<string, string>;
      return { name: v.Name, driver: v.Driver, mountpoint: v.Mountpoint };
    } catch {
      return null;
    }
  }).filter(Boolean);
}

async function createVolume(p: Record<string, unknown>) {
  const name = validateDockerName(p.name as string, "volume name");
  const driver = p.driver ? validateRef(p.driver, "volume driver") : "local";
  const args = ["volume", "create", "--driver", driver];
  if (p.label) args.push("--label", String(p.label));
  args.push(name);
  const id = (await docker(...args)).trim();
  return { ok: true, name: id };
}

async function deleteVolume(name: string) {
  await docker("volume", "rm", name);
  return { ok: true };
}

// ── docker exec ────────────────────────────────────────────────────────────────
async function execInContainer(p: Record<string, unknown>) {
  const id = validateDockerName(p.id as string, "container id");
  const command = p.command as string;
  if (!command || typeof command !== "string") throw new Error("command is required");
  const args = ["exec", id, ...splitCommandArgs(command)];
  // The caller stopped waiting after two minutes: a `tail -f` must not stay forever.
  const { stdout, stderr } = await dockerExec(args, 120_000);
  return { stdout, stderr };
}

// ── prune ─────────────────────────────────────────────────────────────────────
async function prune(p: Record<string, unknown>) {
  const target = typeof p.target === "string" ? p.target : "all";
  const results: Record<string, string> = {};
  const run = async (label: string, args: string[]) => {
    const { stdout } = await dockerExec(args);
    results[label] = stdout.trim();
  };
  if (target === "all" || target === "containers") await run("containers", ["container", "prune", "-f"]);
  if (target === "all" || target === "images") await run("images", ["image", "prune", "-f"]);
  if (target === "all" || target === "volumes") await run("volumes", ["volume", "prune", "-f"]);
  if (target === "all" || target === "networks") await run("networks", ["network", "prune", "-f"]);
  return { ok: true, results };
}

async function listImages() {
  const out = await docker("images", "--format", "{{json .}}");
  return out.trim().split("\n").filter(Boolean).map((line) => {
    try {
      const img = JSON.parse(line) as Record<string, string>;
      return {
        id: img.ID,
        repoTags: [`${img.Repository ?? ""}:${img.Tag ?? "latest"}`],
        size: parseBytes(img.Size ?? "0"),
        created: Date.now(),
      };
    } catch {
      return null;
    }
  }).filter(Boolean);
}

async function deleteImage(id: string) {
  await docker("rmi", "-f", id);
  return { ok: true };
}

async function searchHub(query: string, limit: number) {
  // Try Docker Hub API v2 first — richer data (description, pull count)
  try {
    const url = `https://hub.docker.com/v2/search/repositories/?query=${encodeURIComponent(query)}&page_size=${Math.min(limit, 100)}`;
    const resp = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    if (resp.ok) {
      const data = await resp.json() as { results?: Array<Record<string, unknown>> };
      const results = (data.results ?? []).map((r) => ({
        name: String(r.repo_name ?? ""),
        description: String(r.short_description ?? ""),
        stars: Number(r.star_count ?? 0),
        pulls: Number(r.pull_count ?? 0),
        isOfficial: Boolean(r.is_official),
        isAutomated: Boolean(r.is_automated),
      })).filter((r) => r.name);
      if (results.length > 0) return results;
    }
  } catch { /* fallback to docker CLI */ }

  // Fallback: docker search CLI
  const out = await docker("search", "--limit", String(Math.min(limit, 100)), "--format", "{{json .}}", "--", query);
  return out.trim().split("\n").filter(Boolean).map((line) => {
    try {
      const entry = JSON.parse(line) as Record<string, string | number>;
      return {
        name: String(entry.Name ?? ""),
        description: String(entry.Description ?? ""),
        stars: Number(entry.StarCount ?? entry.Stars ?? 0),
        pulls: 0,
        isOfficial: String(entry.IsOfficial ?? entry.Official ?? "").toLowerCase() === "ok",
        isAutomated: String(entry.IsAutomated ?? entry.Automated ?? "").toLowerCase() === "ok",
      };
    } catch {
      return null;
    }
  }).filter(Boolean);
}

async function fetchHubDetail(imageName: string): Promise<{ exposedPorts: string[]; fullDescription?: string }> {
  // Normalize: official images are under library/
  const parts = imageName.split("/");
  const ns = parts.length === 1 ? "library" : parts[0];
  const repoName = parts.length === 1 ? imageName : parts.slice(1).join("/");
  const repo = `${ns}/${repoName}`;

  const exposedPorts: string[] = [];
  let fullDescription: string | undefined;

  // Fetch full description from Docker Hub API
  try {
    const hubResp = await fetch(`https://hub.docker.com/v2/repositories/${repo}/`, { signal: AbortSignal.timeout(8_000) });
    if (hubResp.ok) {
      const hubData = await hubResp.json() as Record<string, unknown>;
      const desc = String(hubData.full_description ?? "").trim();
      if (desc) fullDescription = desc.substring(0, 3000);
    }
  } catch { /* ignore */ }

  // Fetch exposed ports from Docker Registry API v2 (no pull required)
  try {
    // Get anonymous pull token
    const tokenResp = await fetch(
      `https://auth.docker.io/token?service=registry.docker.io&scope=repository:${repo}:pull`,
      { signal: AbortSignal.timeout(8_000) },
    );
    if (!tokenResp.ok) return { fullDescription, exposedPorts };
    const { token } = await tokenResp.json() as { token: string };

    // Fetch manifest (may be a manifest list for multi-arch)
    const manifestResp = await fetch(`https://registry-1.docker.io/v2/${repo}/manifests/latest`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: [
          "application/vnd.docker.distribution.manifest.list.v2+json",
          "application/vnd.oci.image.index.v1+json",
          "application/vnd.docker.distribution.manifest.v2+json",
          "application/vnd.oci.image.manifest.v1+json",
        ].join(","),
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (!manifestResp.ok) return { fullDescription, exposedPorts };

    const manifest = await manifestResp.json() as {
      config?: { digest?: string };
      manifests?: Array<{ digest?: string; platform?: { os?: string; architecture?: string } }>;
    };

    let configDigest = manifest.config?.digest;

    // Multi-arch manifest list: pick amd64 linux first, then arm64, then any linux
    if (!configDigest && manifest.manifests) {
      const pick =
        manifest.manifests.find((m) => m.platform?.os === "linux" && m.platform?.architecture === "amd64") ??
        manifest.manifests.find((m) => m.platform?.os === "linux" && m.platform?.architecture === "arm64") ??
        manifest.manifests.find((m) => m.platform?.os === "linux") ??
        manifest.manifests[0];
      if (pick?.digest) {
        const platformResp = await fetch(
          `https://registry-1.docker.io/v2/${repo}/manifests/${pick.digest}`,
          {
            headers: {
              Authorization: `Bearer ${token}`,
              Accept: [
                "application/vnd.docker.distribution.manifest.v2+json",
                "application/vnd.oci.image.manifest.v1+json",
              ].join(","),
            },
            signal: AbortSignal.timeout(10_000),
          },
        );
        if (platformResp.ok) {
          const pm = await platformResp.json() as { config?: { digest?: string } };
          configDigest = pm.config?.digest;
        }
      }
    }

    if (!configDigest) return { fullDescription, exposedPorts };

    // Fetch config blob — contains ExposedPorts
    const configResp = await fetch(
      `https://registry-1.docker.io/v2/${repo}/blobs/${configDigest}`,
      { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) },
    );
    if (!configResp.ok) return { fullDescription, exposedPorts };

    const config = await configResp.json() as { config?: { ExposedPorts?: Record<string, unknown> } };
    const ports = config.config?.ExposedPorts;
    if (ports) exposedPorts.push(...Object.keys(ports).sort());
  } catch { /* ignore */ }

  return { fullDescription, exposedPorts };
}

interface NetworkInspect {
  Id: string;
  Name: string;
  Driver?: string;
  IPAM?: { Config?: Array<{ Subnet?: string; Gateway?: string; IPRange?: string }> | null };
  Options?: Record<string, string> | null;
  Containers?: Record<string, { Name?: string }> | null;
}

async function inspectNetworks(): Promise<NetworkInspect[]> {
  try {
    const networks = await dockerGet<NetworkInspect[]>("/networks");
    // The list leaves the attached containers out.
    return await Promise.all(networks.map((n) => dockerGet<NetworkInspect>(`/networks/${n.Id}`).catch(() => n)));
  } catch {
    const ids = (await docker("network", "ls", "-q", "--no-trunc")).trim().split("\n").filter(Boolean);
    if (ids.length === 0) return [];
    return JSON.parse(await docker("network", "inspect", ...ids)) as NetworkInspect[];
  }
}

async function listNetworks() {
  return (await inspectNetworks()).map((network) => {
    const ipam = network.IPAM?.Config?.[0] ?? {};
    return {
      id: network.Id.slice(0, 12),
      name: network.Name,
      driver: network.Driver,
      subnet: ipam.Subnet,
      gateway: ipam.Gateway,
      ipRange: ipam.IPRange,
      parent: network.Options?.parent,
      containers: Object.values(network.Containers ?? {}).map((entry) => entry.Name ?? "").filter(Boolean),
    };
  }).sort((a, b) => a.name.localeCompare(b.name));
}

async function createNetwork(p: Record<string, unknown>) {
  const name = validateDockerNetworkName(p.name);
  const driver = validateNetworkDriver(p.driver);
  const subnet = validateSubnet(p.subnet as string | undefined);
  const gateway = validateIpv4Address(p.gateway, "Docker network gateway");
  const ipRange = validateSubnet(p.ipRange as string | undefined);
  const parent = validateParentInterface(p.parent);
  if ((driver === "macvlan" || driver === "ipvlan") && !parent) {
    throw new Error(`${driver} Docker networks require a parent interface or bridge`);
  }
  await ensureDockerDaemonReady();
  const args = ["network", "create", "--driver", driver];
  if (subnet) args.push("--subnet", subnet);
  if (gateway) args.push("--gateway", gateway);
  if (ipRange) args.push("--ip-range", ipRange);
  if (parent) args.push("-o", `parent=${parent}`);
  args.push(name);
  const id = (await docker(...args)).trim();
  return { ok: true, id };
}

async function deleteNetwork(id: string) {
  await docker("network", "rm", id);
  return { ok: true };
}

// ── Per-container network attachments (multi-NIC) ───────────────────────────
async function listContainerNetworks(id: string) {
  const cid = validateDockerName(id, "container id");
  const data = await inspectRaw(cid);
  const netSettings = (data.NetworkSettings as Record<string, unknown>) ?? {};
  const networks = (netSettings.Networks as Record<string, Record<string, unknown>>) ?? {};
  const entries = Object.entries(networks);
  return entries.map(([networkName, info], idx) => ({
    network: networkName,
    primary: idx === 0,                     // first attachment = primary (protected)
    ipAddress: (info.IPAddress as string) || undefined,
    ipPrefixLen: (info.IPPrefixLen as number) || undefined,
    gateway: (info.Gateway as string) || undefined,
    macAddress: (info.MacAddress as string) || undefined,
    aliases: (info.Aliases as string[] | null) ?? [],
    networkId: (info.NetworkID as string) || undefined,
  }));
}

async function connectContainerNetwork(p: Record<string, unknown>) {
  const cid = validateDockerName(p.id, "container id");
  const network = validateDockerNetworkName(p.network);
  const args = ["network", "connect"];
  const ip = (p.ipv4 as string | undefined)?.trim();
  if (ip) {
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) throw new Error("Invalid IPv4 address");
    args.push("--ip", ip);
  }
  const mac = validateMacAddress(p.macAddress);
  if (mac) args.push("--mac-address", mac);
  args.push(network, cid);
  await docker(...args);
  return { ok: true };
}

async function disconnectContainerNetwork(id: string, network: string) {
  const cid = validateDockerName(id, "container id");
  const net = validateDockerNetworkName(network);
  // Never leave a container with zero networks (protect the last/primary one).
  const current = await listContainerNetworks(cid);
  if (current.length <= 1) throw new Error("Cannot disconnect the only remaining network of a container");
  if (current[0]?.network === net) throw new Error("The primary network cannot be disconnected");
  await docker("network", "disconnect", net, cid);
  return { ok: true };
}
