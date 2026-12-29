/**
 * Read-only client of the Docker Engine socket for polled data. The `docker`
 * command costs a process per call (and two seconds for `docker stats`); the
 * daemon answers the same questions directly in a few milliseconds.
 */
import * as http from "http";

const socketPath = () => process.env.DOCKER_SOCKET ?? "/var/run/docker.sock";

export class DockerApiError extends Error {
  constructor(message: string, readonly status?: number) { super(message); }
}

export function dockerGet<T>(path: string, timeoutMs = 20_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: socketPath(), path, method: "GET", headers: { Host: "docker" } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        if (res.statusCode !== 200) {
          let message = body.trim();
          try { message = (JSON.parse(body) as { message?: string }).message ?? message; } catch { /* plain text */ }
          reject(new DockerApiError(message || `Docker answered ${res.statusCode}`, res.statusCode));
          return;
        }
        try {
          resolve((res.headers["content-type"]?.includes("json") ? JSON.parse(body) : body) as T);
        } catch (error) {
          reject(error);
        }
      });
    });
    // Whole exchange, not just the first byte: a stuck daemon must not hold the caller.
    const timer = setTimeout(() => req.destroy(new DockerApiError("The Docker daemon does not answer")), timeoutMs);
    req.on("close", () => clearTimeout(timer));
    req.on("error", reject);
    req.end();
  });
}

interface ApiPort { IP?: string; PrivatePort: number; PublicPort?: number; Type: string }
export interface ApiContainer {
  Id: string;
  Names?: string[];
  Image?: string;
  State?: string;
  Status?: string;
  Created?: number;
  Ports?: ApiPort[] | null;
}

export interface PublishedPort { hostPort: number; containerPort: number; protocol: "tcp" | "udp"; hostIp?: string }

/** A port published on every address is reported twice (0.0.0.0 and ::): keep one. */
export function dropIpv6Duplicates(ports: PublishedPort[]): PublishedPort[] {
  const key = (p: PublishedPort) => `${p.hostPort}:${p.containerPort}/${p.protocol}`;
  const v4 = new Set(ports.filter((p) => !p.hostIp?.includes(":")).map(key));
  return ports.filter((p) => !p.hostIp?.includes(":") || !v4.has(key(p)));
}

export function publishedPorts(ports: ApiPort[] | null | undefined): PublishedPort[] {
  return dropIpv6Duplicates((ports ?? []).filter((p) => p.PublicPort).map((p) => ({
    hostIp: p.IP || undefined,
    hostPort: p.PublicPort!,
    containerPort: p.PrivatePort,
    protocol: p.Type === "udp" ? "udp" as const : "tcp" as const,
  })));
}

/** The part of GET /containers/<id>/stats Virtua shows. */
export interface ApiStats {
  read?: string;
  cpu_stats?: { cpu_usage?: { total_usage?: number }; system_cpu_usage?: number; online_cpus?: number };
  memory_stats?: { usage?: number; limit?: number; stats?: Record<string, number> };
  networks?: Record<string, { rx_bytes?: number; tx_bytes?: number }>;
  blkio_stats?: { io_service_bytes_recursive?: Array<{ op?: string; value?: number }> | null };
  pids_stats?: { current?: number };
}

/** Same formulas as `docker stats`, between two samples. */
export function statsFromSamples(previous: ApiStats, last: ApiStats) {
  const cpuDelta = (last.cpu_stats?.cpu_usage?.total_usage ?? 0) - (previous.cpu_stats?.cpu_usage?.total_usage ?? 0);
  const systemDelta = (last.cpu_stats?.system_cpu_usage ?? 0) - (previous.cpu_stats?.system_cpu_usage ?? 0);
  const cpuPercent = cpuDelta > 0 && systemDelta > 0 ? (cpuDelta / systemDelta) * (last.cpu_stats?.online_cpus || 1) * 100 : 0;
  const usage = last.memory_stats?.usage ?? 0;
  // Page cache the kernel can take back is not counted as used (cgroup v2 / v1 names).
  const cache = last.memory_stats?.stats?.inactive_file ?? last.memory_stats?.stats?.total_inactive_file ?? 0;
  const memUsedBytes = cache < usage ? usage - cache : usage;
  const memLimitBytes = last.memory_stats?.limit ?? 0;
  const nets = Object.values(last.networks ?? {});
  const blkio = (op: string) => (last.blkio_stats?.io_service_bytes_recursive ?? [])
    .filter((entry) => entry.op?.toLowerCase() === op).reduce((sum, entry) => sum + (entry.value ?? 0), 0);
  return {
    cpuPercent: Math.round(cpuPercent * 100) / 100,
    memUsedBytes,
    memLimitBytes,
    memPercent: memLimitBytes > 0 ? Math.round((memUsedBytes / memLimitBytes) * 100) : 0,
    netRxBytes: nets.reduce((sum, net) => sum + (net.rx_bytes ?? 0), 0),
    netTxBytes: nets.reduce((sum, net) => sum + (net.tx_bytes ?? 0), 0),
    blockRdBytes: blkio("read"),
    blockWrBytes: blkio("write"),
    pids: last.pids_stats?.current ?? 0,
  };
}
