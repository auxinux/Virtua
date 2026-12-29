/**
 * What `docker inspect` says about a container, turned back into `docker
 * create` arguments. Editing a container re-creates it: everything the editor
 * does not show (user, labels, entrypoint, health check, added hosts,
 * capabilities…) used to be lost without a word.
 */

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? v as Obj : {});
const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const text = (v: unknown): string => (typeof v === "string" ? v : "");
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** Split a command string into argv tokens respecting quoted strings. */
export function splitCommandArgs(cmd: string): string[] {
  const args: string[] = [];
  let current = "";
  let started = false;
  let quote = "";
  for (const char of cmd) {
    if (quote ? char === quote : char === "'" || char === '"') {
      quote = quote ? "" : char;
      started = true; // '' is an (empty) argument
    } else if (!quote && /\s/.test(char)) {
      if (started) args.push(current);
      current = "";
      started = false;
    } else {
      current += char;
      started = true;
    }
  }
  if (started) args.push(current);
  return args;
}

/** The inverse: `sh -c "a b"` shown as `sh -c a b` came back as another command. */
export function joinCommandArgs(argv: string[]): string {
  return argv.map((arg) => {
    if (arg && !/[\s'"]/.test(arg)) return arg;
    if (!arg.includes("'")) return `'${arg}'`;
    if (!arg.includes('"')) return `"${arg}"`;
    return arg.split("'").map((part) => `'${part}'`).join(`"'"`);
  }).join(" ");
}

export interface PreservedConfig {
  args: string[];
  /** Placed between the image and the command (rest of a multi-word entrypoint). */
  entrypointRest: string[];
  /** An entrypoint on the command line makes Docker forget the image's default command. */
  explicitEntrypoint: boolean;
  /** Settings only an administrator could have given; a non-admin may not re-run the container with them. */
  elevated: string[];
}

/**
 * @param inspect one element of `docker inspect <container>`
 * @param imageConfig `Config` of the image it was created from (its defaults are left out)
 */
export function preservedConfig(inspect: Obj, imageConfig: Obj | null): PreservedConfig {
  const cfg = obj(inspect.Config);
  const host = obj(inspect.HostConfig);
  const image = obj(imageConfig);
  const args: string[] = [];
  const elevated: string[] = [];
  const flag = (name: string, value: string | number) => { args.push(name, String(value)); };

  if (text(cfg.User) && text(cfg.User) !== text(image.User)) flag("--user", text(cfg.User));
  if (text(cfg.WorkingDir) && text(cfg.WorkingDir) !== text(image.WorkingDir)) flag("--workdir", text(cfg.WorkingDir));
  const networkMode = text(host.NetworkMode);
  const ownHostname = text(cfg.Hostname) && !text(inspect.Id).startsWith(text(cfg.Hostname));
  if (ownHostname && networkMode !== "host" && !networkMode.startsWith("container:")) flag("--hostname", text(cfg.Hostname));
  const imageLabels = obj(image.Labels);
  for (const [key, value] of Object.entries(obj(cfg.Labels))) if (imageLabels[key] !== value) flag("--label", `${key}=${String(value)}`);
  if (cfg.Tty === true) args.push("--tty");
  if (cfg.OpenStdin === true) args.push("--interactive");
  if (text(cfg.StopSignal) && text(cfg.StopSignal) !== text(image.StopSignal)) flag("--stop-signal", text(cfg.StopSignal));
  if (typeof cfg.StopTimeout === "number") flag("--stop-timeout", cfg.StopTimeout);

  const health = obj(cfg.Healthcheck);
  if (cfg.Healthcheck && !same(cfg.Healthcheck, image.Healthcheck)) {
    const [kind, ...test] = list(health.Test);
    if (kind === "NONE") args.push("--no-healthcheck");
    else if (kind === "CMD-SHELL") flag("--health-cmd", test.join(" "));
    else if (kind === "CMD") flag("--health-cmd", joinCommandArgs(test));
    if (kind !== "NONE") {
      for (const [key, name] of [["Interval", "--health-interval"], ["Timeout", "--health-timeout"], ["StartPeriod", "--health-start-period"]] as const) {
        if (Number(health[key]) > 0) flag(name, `${Number(health[key])}ns`);
      }
      if (Number(health.Retries) > 0) flag("--health-retries", Number(health.Retries));
    }
  }

  const entrypoint = list(cfg.Entrypoint);
  const explicitEntrypoint = !same(entrypoint, list(image.Entrypoint));
  if (explicitEntrypoint) flag("--entrypoint", entrypoint[0] ?? "");

  for (const cap of list(host.CapAdd)) { flag("--cap-add", cap); elevated.push(`capability ${cap}`); }
  for (const cap of list(host.CapDrop)) flag("--cap-drop", cap);
  for (const opt of list(host.SecurityOpt)) {
    // `--privileged` sets label=disable by itself.
    if (host.Privileged === true && opt === "label=disable") continue;
    flag("--security-opt", opt);
    if (opt !== "no-new-privileges" && opt !== "no-new-privileges:true") elevated.push(`security option ${opt}`);
  }
  for (const device of Array.isArray(host.Devices) ? host.Devices.map(obj) : []) {
    flag("--device", `${text(device.PathOnHost)}:${text(device.PathInContainer)}:${text(device.CgroupPermissions) || "rwm"}`);
    elevated.push(`device ${text(device.PathOnHost)}`);
  }
  for (const request of Array.isArray(host.DeviceRequests) ? host.DeviceRequests.map(obj) : []) {
    const isGpu = Array.isArray(request.Capabilities) && request.Capabilities.some((set) => list(set).includes("gpu"));
    if (!isGpu) continue;
    const ids = list(request.DeviceIDs);
    flag("--gpus", ids.length > 0 ? `"device=${ids.join(",")}"` : Number(request.Count) > 0 ? Number(request.Count) : "all");
  }
  for (const [key, name] of [["PidMode", "--pid"], ["IpcMode", "--ipc"], ["UTSMode", "--uts"], ["UsernsMode", "--userns"]] as const) {
    const mode = text(host[key]);
    if (!mode || mode === "private") continue;
    flag(name, mode);
    if (mode !== "shareable") elevated.push(`${name} ${mode}`);
  }
  for (const source of list(host.VolumesFrom)) { flag("--volumes-from", source); elevated.push(`volumes of ${source}`); }
  for (const entry of list(host.ExtraHosts)) flag("--add-host", entry);
  for (const entry of list(host.Dns)) flag("--dns", entry);
  for (const entry of list(host.DnsSearch)) flag("--dns-search", entry);
  for (const entry of list(host.DnsOptions)) flag("--dns-option", entry);
  for (const entry of list(host.GroupAdd)) flag("--group-add", entry);
  for (const [target, options] of Object.entries(obj(host.Tmpfs))) flag("--tmpfs", text(options) ? `${target}:${text(options)}` : target);
  for (const mount of Array.isArray(host.Mounts) ? host.Mounts.map(obj) : []) if (mount.Type === "tmpfs") flag("--tmpfs", text(mount.Target));
  for (const [key, value] of Object.entries(obj(host.Sysctls))) flag("--sysctl", `${key}=${String(value)}`);
  for (const limit of Array.isArray(host.Ulimits) ? host.Ulimits.map(obj) : []) flag("--ulimit", `${text(limit.Name)}=${Number(limit.Soft)}:${Number(limit.Hard)}`);
  if (Number(host.ShmSize) > 0 && Number(host.ShmSize) !== 64 * 1024 * 1024) flag("--shm-size", Number(host.ShmSize));
  if (host.Init === true) args.push("--init");
  if (host.ReadonlyRootfs === true) args.push("--read-only");
  if (Number(host.PidsLimit) > 0) flag("--pids-limit", Number(host.PidsLimit));
  if (Number(host.CpuShares) > 0) flag("--cpu-shares", Number(host.CpuShares));
  if (text(host.CpusetCpus)) flag("--cpuset-cpus", text(host.CpusetCpus));
  if (Number(host.MemoryReservation) > 0) flag("--memory-reservation", Number(host.MemoryReservation));
  if (text(host.Runtime) && text(host.Runtime) !== "runc") flag("--runtime", text(host.Runtime));
  const log = obj(host.LogConfig);
  const logOptions = Object.entries(obj(log.Config));
  if (text(log.Type) && (text(log.Type) !== "json-file" || logOptions.length > 0)) {
    flag("--log-driver", text(log.Type));
    for (const [key, value] of logOptions) flag("--log-opt", `${key}=${String(value)}`);
  }

  return { args, entrypointRest: explicitEntrypoint ? entrypoint.slice(1) : [], explicitEntrypoint, elevated };
}
