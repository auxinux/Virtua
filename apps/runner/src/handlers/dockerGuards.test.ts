import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import * as path from "path";
import { joinCommandArgs, preservedConfig, splitCommandArgs } from "./dockerRecreate";

vi.setConfig({ testTimeout: 30_000 });

/** End-to-end tests of the Docker handler: fake docker command and fake engine socket. */
const root = fs.mkdtempSync(path.join(os.tmpdir(), "virtua-docker-"));
const bin = path.join(root, "bin");
const state = path.join(root, "state");
const composeDir = path.join(root, "compose");
const savedEnv = { ...process.env };
let docker: typeof import("./docker.js");
let run: (action: string, params?: unknown) => Promise<any>;
let routes: Record<string, unknown> = {};
const requests: string[] = [];
const server = http.createServer((req, res) => {
  requests.push(req.url!);
  const body = routes[req.url!];
  res.writeHead(body === undefined ? 404 : 200, { "content-type": "application/json" });
  res.end(JSON.stringify(typeof body === "function" ? body() : body ?? { message: "No such container: x" }));
});

const calls = (): string[][] => (fs.existsSync(path.join(state, "calls.log")) ? fs.readFileSync(path.join(state, "calls.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
const containers = (): any[] => JSON.parse(fs.readFileSync(path.join(state, "containers.json"), "utf8"));
const setContainers = (list: unknown[]) => fs.writeFileSync(path.join(state, "containers.json"), JSON.stringify(list));
const useSocket = (on: boolean) => { process.env.DOCKER_SOCKET = on ? path.join(root, "docker.sock") : path.join(root, "none.sock"); };

const web = (over: Record<string, any> = {}) => ({
  Id: "0123456789abcdef", Name: "/web", Image: "sha256:old", Created: "2026-01-01T00:00:00Z",
  State: { Status: "running", Running: true },
  Mounts: [], NetworkSettings: { Ports: {}, Networks: { bridge: {} } },
  ...over,
  Config: { Image: "nginx:1", Env: ["PATH=/bin", "TOKEN=a b"], Cmd: ["sh", "-c", "echo a b"], Hostname: "0123456789ab", ...over.Config },
  HostConfig: { NetworkMode: "default", RestartPolicy: { Name: "always" }, PortBindings: { "80/tcp": [{ HostIp: "127.0.0.1", HostPort: "8080" }] }, ...over.HostConfig },
});
const created = () => containers().find((c) => c.args)?.args as string[];

beforeAll(async () => {
  for (const dir of [bin, state, composeDir]) fs.mkdirSync(dir);
  fs.symlinkSync(path.resolve(__dirname, "../../test/fakes/docker.cjs"), path.join(bin, "docker"));
  fs.writeFileSync(path.join(bin, "ip"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "systemctl"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  Object.assign(process.env, { PATH: `${bin}:${process.env.PATH}`, FAKE_DOCKER: state, AUXINUX_COMPOSE_DIR: composeDir, DOCKER_RECOVERY_WAIT_MS: "300" });
  await new Promise<void>((resolve) => server.listen(path.join(root, "docker.sock"), resolve));
  docker = await import("./docker.js");
  run = docker.handleDocker;
});
afterAll(() => {
  server.close();
  process.env = savedEnv;
  fs.rmSync(root, { recursive: true, force: true });
});
beforeEach(async () => {
  for (const key of Object.keys(process.env)) if (key.startsWith("FAKE_DOCKER_")) delete process.env[key];
  useSocket(false);
  setContainers([]);
  await run("docker_image_delete", { id: "x" }); // drops the cached reads
  fs.rmSync(path.join(state, "calls.log"), { force: true });
  routes = { "/_ping": "OK" };
  requests.length = 0;
});

describe("parameters", () => {
  it("never passes an option in place of an id", async () => {
    for (const action of ["docker_delete", "docker_action", "docker_stats", "docker_logs", "docker_inspect", "docker_volume_delete", "docker_image_delete", "docker_network_delete", "docker_recreate"]) {
      await expect(run(action, { id: "--help", action: "stop" })).rejects.toThrow(/Invalid/);
    }
    await expect(run("docker_compose_logs", { name: "../x" })).rejects.toThrow(/Invalid/);
    await expect(run("docker_update_config", { id: "web", restartPolicy: "always --x" })).rejects.toThrow(/Invalid/);
    expect(calls()).toEqual([]);
  });

  it("accepts dotted variable names and never exports the root service's own environment", async () => {
    await run("docker_run", { name: "es", image: "elastic", env: ["discovery.type=single-node", "SECRET"], trustedCaller: true });
    expect(created()).toEqual(expect.arrayContaining(["discovery.type=single-node", "SECRET="]));
  });
});

describe("polled reads", () => {
  it("lists through the socket, without any process", async () => {
    useSocket(true);
    routes["/containers/json?all=1"] = [{ Id: "a", Names: ["/other/alias", "/web"], Image: "nginx", State: "running", Status: "Up", Created: 1_780_000_000,
      Ports: [{ IP: "0.0.0.0", PrivatePort: 80, PublicPort: 8080, Type: "tcp" }, { IP: "::", PrivatePort: 80, PublicPort: 8080, Type: "tcp" }, { PrivatePort: 443, Type: "tcp" }] }];
    const [a, b] = await Promise.all([run("docker_containers"), run("docker_containers")]);
    expect(a).toEqual([{ id: "a", name: "web", image: "nginx", state: "running", status: "Up", createdAt: new Date(1_780_000_000_000).toISOString(),
      ports: [{ hostIp: "0.0.0.0", hostPort: 8080, containerPort: 80, protocol: "tcp" }] }]);
    expect(b).toEqual(a);
    expect(requests).toEqual(["/containers/json?all=1"]);
    expect(calls()).toEqual([]);
  });

  it("falls back to the command, whatever the time zone of the host", async () => {
    setContainers([web()]);
    const [c] = await run("docker_containers");
    expect(c.createdAt).toBe("2026-07-01T08:00:00.000Z");
    expect(c.ports.map((p: any) => `${p.hostIp}:${p.hostPort}:${p.containerPort}`)).toEqual(["0.0.0.0:8080:80", "127.0.0.1:9000:9000", "127.0.0.1:9001:9001"]);
  });

  it("measures the statistics like docker stats, without a process", async () => {
    useSocket(true);
    let n = 0;
    routes["/containers/web/json"] = { Id: "full", State: { Running: true, StartedAt: new Date(Date.now() - 60_000).toISOString() } };
    routes["/containers/full/stats?stream=false&one-shot=true"] = () => {
      n += 1;
      return { cpu_stats: { cpu_usage: { total_usage: n * 100 }, system_cpu_usage: n * 800, online_cpus: 4 }, memory_stats: { usage: 300, limit: 1000, stats: { inactive_file: 100 } },
        networks: { eth0: { rx_bytes: 5, tx_bytes: 6 } }, blkio_stats: { io_service_bytes_recursive: [{ op: "read", value: 7 }] }, pids_stats: { current: 3 } };
    };
    const stats = await run("docker_stats", { id: "web" });
    expect(stats).toMatchObject({ cpuPercent: 50, memUsedBytes: 200, memPercent: 20, netRxBytes: 5, netTxBytes: 6, blockRdBytes: 7, pids: 3 });
    expect(stats.uptimeSeconds).toBeGreaterThanOrEqual(60);
    await expect(run("docker_stats", { id: "gone" })).rejects.toThrow(/No such container/);
    expect(calls()).toEqual([]);
  });

  it("shows what the container writes on stderr, in order", async () => {
    expect((await run("docker_logs", { id: "web" })).match(/(out|err)\d/g)).toEqual(["err1", "out1", "err2", "out2"]);
  });
});

describe("daemon down", () => {
  it("does not report an unreachable container as deleted, nor restart services on every poll", async () => {
    setContainers([web()]);
    process.env.FAKE_DOCKER_DOWN = "1";
    await expect(run("docker_delete", { id: "web" })).rejects.toThrow(/daemon is unavailable/);
    const before = Date.now();
    await expect(run("docker_containers")).rejects.toThrow(/daemon is unavailable/);
    expect(Date.now() - before).toBeLessThan(5000);
    expect(containers()).toHaveLength(1);
  });
});

describe("creation", () => {
  it("removes the container that could not start", async () => {
    process.env.FAKE_DOCKER_START_FAIL = "1";
    await expect(run("docker_run", { name: "web", image: "nginx", ports: [{ hostPort: 80, containerPort: 80, protocol: "tcp" }] })).rejects.toThrow(/already allocated/);
    expect(containers()).toEqual([]);
  });

  it("follows the links of a folder that does not exist yet", async () => {
    fs.symlinkSync("/etc", path.join(root, "link"));
    await expect(run("docker_run", { name: "x", image: "nginx", volumes: [{ hostPath: path.join(root, "link", "systemd/system/nope.service.d"), containerPath: "/x", mode: "rw" }] }))
      .rejects.toThrow(/reserved to administrators/);
    expect(containers()).toEqual([]);
  });
});

describe("recreate", () => {
  it("keeps the command, the address of the ports and the hidden settings of a stopped container", async () => {
    process.env.FAKE_DOCKER_IMAGE = JSON.stringify({ Env: ["PATH=/bin"], Cmd: ["nginx"] });
    setContainers([web({ State: { Status: "exited" }, Config: { User: "1000", Labels: { a: "b c" } }, HostConfig: { ExtraHosts: ["db:10.0.0.2"], CapDrop: ["ALL"] } })]);
    const shown = await run("docker_inspect", { id: "web" });
    expect(shown.command).toBe("sh -c 'echo a b'");
    // What the editor sends back: every field, ports without their address.
    await run("docker_recreate", { id: "web", command: shown.command, env: shown.env, ports: shown.ports.map(({ hostIp: _ip, ...p }: any) => p) });
    const args = created();
    expect(args.slice(args.indexOf("nginx:1"))).toEqual(["nginx:1", "sh", "-c", "echo a b"]);
    expect(args.join(" ")).toContain("-p 127.0.0.1:8080:80/tcp");
    for (const pair of ["--user 1000", "--label a=b c", "--add-host db:10.0.0.2", "--cap-drop ALL", "-e TOKEN=a b"]) expect(args.join(" ")).toContain(pair);
    expect(args).not.toContain("PATH=/bin");
    expect(args).not.toContain("--hostname");
    expect(containers()).toHaveLength(1);
  });

  it("puts the old container back when the new one dies at once", async () => {
    setContainers([web()]);
    process.env.FAKE_DOCKER_CRASH = "1";
    await expect(run("docker_recreate", { id: "web", command: "typo" })).rejects.toThrow(/previous container restored.*exit code 127/s);
    expect(containers()).toEqual([expect.objectContaining({ Id: "0123456789abcdef", Name: "/web", State: expect.objectContaining({ Running: true }) })]);
  });

  it("refuses a container that stopping would delete, and elevated ones for a normal user", async () => {
    setContainers([web({ HostConfig: { AutoRemove: true } })]);
    await expect(run("docker_recreate", { id: "web", trustedCaller: true })).rejects.toThrow(/--rm/);
    setContainers([web({ HostConfig: { CapAdd: ["SYS_ADMIN"] } })]);
    await expect(run("docker_recreate", { id: "web" })).rejects.toThrow(/reserved to administrators/);
    expect(calls().some((c) => c[0] === "stop")).toBe(false);
  });

  it("splits and joins commands without loss", () => {
    for (const argv of [["a"], ["sh", "-c", "a 'b' \"c\""], ["", "x y"], ["it's"], []]) expect(splitCommandArgs(joinCommandArgs(argv))).toEqual(argv);
    expect(preservedConfig({ Config: { Entrypoint: ["tini", "--", "app"] }, HostConfig: {} }, { Entrypoint: ["app"] })).toMatchObject({ args: ["--entrypoint", "tini"], entrypointRest: ["--", "app"] });
  });
});

describe("compose", () => {
  const file = path.join(composeDir, "app", "docker-compose.yml");
  it("keeps the running file when the new one is invalid, and hides it from other users", async () => {
    await run("docker_compose_up", { name: "app", composeYaml: "services: {}" });
    await expect(run("docker_compose_up", { name: "app", composeYaml: "broken" })).rejects.toThrow(/Invalid compose file: yaml: line 3/);
    expect(fs.readFileSync(file, "utf8")).toBe("services: {}");
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(path.dirname(file))).toEqual(["docker-compose.yml"]);
  });

  it("keeps the project while containers are left, then the data stored next to the file", async () => {
    await run("docker_compose_save", { name: "app", composeYaml: "services: {}" });
    process.env.FAKE_DOCKER_COMPOSE_LEFT = "1";
    await expect(run("docker_compose_delete", { name: "app" })).rejects.toThrow(/still there/);
    expect(fs.existsSync(file)).toBe(true);
    delete process.env.FAKE_DOCKER_COMPOSE_LEFT;
    fs.mkdirSync(path.join(composeDir, "app", "db"));
    fs.writeFileSync(path.join(composeDir, "app", "db", "ibdata1"), "precious");
    expect(await run("docker_compose_delete", { name: "app" })).toMatchObject({ ok: true, keptDirectory: path.join(composeDir, "app") });
    expect(fs.existsSync(path.join(composeDir, "app", "db", "ibdata1"))).toBe(true);
    expect(await run("docker_compose_list")).toEqual([]);
  });
});

it("removes the partial archive of a failed export", async () => {
  setContainers([web()]);
  process.env.FAKE_DOCKER_SAVE_FAIL = "1";
  const archivePath = path.join(root, "x.tar");
  await expect(run("docker_migration_export", { id: "web", targetName: "web2", archivePath })).rejects.toThrow(/no space left/);
  expect(fs.existsSync(archivePath)).toBe(false);
});
