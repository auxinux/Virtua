import * as http from "http";
import * as https from "https";

export interface NodeRequest {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs: number;
}

export interface NodeResponse {
  status: number;
  statusText: string;
  text: string;
}

/** Pages poll these: a frozen node must not hold them for a minute. */
const POLLED = /^\/api\/internal\/(vms|lxc|docker\/containers|node\/resources|system\/(stats|info))$/;

/** Longest wait for another node's answer. `longMs` covers a create, a backup or a restore. */
export function nodeTimeoutMs(method: string, pathName: string, longMs: number): number {
  if (method !== "GET") return longMs;
  return POLLED.test(pathName.split("?")[0]) ? 10_000 : 60_000;
}

/**
 * Request to another node. Not fetch(): it gives up after five minutes without
 * an answer, whatever its caller wants, and a node answers a backup or a
 * restore when it is done — the task was marked failed while the other node
 * carried on.
 */
export async function requestNode(url: string, options: NodeRequest): Promise<NodeResponse> {
  const { redirect, ...response } = await send(url, options);
  if (!redirect) return response;
  // A node saved as http://host redirects to its HTTPS port. Same host only: the
  // headers carry its token.
  const target = new URL(redirect, url);
  if (target.hostname !== new URL(url).hostname || target.protocol !== "https:") return response;
  const { redirect: _again, ...final } = await send(target.href, options);
  return final;
}

function send(url: string, options: NodeRequest): Promise<NodeResponse & { redirect?: string }> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const body = options.body === undefined ? undefined : Buffer.from(options.body);
    const req = (target.protocol === "https:" ? https : http).request(target, {
      method: options.method ?? "GET",
      headers: { ...options.headers, ...(body ? { "content-length": String(body.length) } : {}) },
    });
    const timer = setTimeout(() => req.destroy(new Error(`${target.host} did not answer within ${Math.round(options.timeoutMs / 1000)} s`)), options.timeoutMs);
    const fail = (error: Error) => { clearTimeout(timer); reject(error); };
    // The other node losing power must not look like a long operation.
    req.on("socket", (socket) => socket.setKeepAlive(true, 30_000));
    req.on("error", fail);
    req.on("response", (res) => {
      const redirect = [301, 302, 307, 308].includes(res.statusCode ?? 0) ? res.headers.location : undefined;
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("error", fail);
      res.on("aborted", () => fail(new Error(`${target.host} closed the connection before the end of its answer`)));
      res.on("end", () => {
        clearTimeout(timer);
        resolve({ status: res.statusCode ?? 0, statusText: res.statusMessage ?? "", text: Buffer.concat(chunks).toString("utf8"), redirect });
      });
    });
    req.end(body);
  });
}
