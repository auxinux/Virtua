import { WebSocket } from "ws";

/**
 * Relay between a console client (browser or Desktop) and the node's console
 * WebSocket.
 *
 * - Neither side can make the VDM buffer without bound: the faster side is
 *   paused until the slower one has caught up.
 * - A peer that vanished without closing (laptop asleep, node power loss) is
 *   found by a ping and both sockets are closed.
 * - Closing while the node connection is still being set up is safe: ws then
 *   emits an "error", which crashed through as an uncaught exception.
 */
export interface ConsoleRelayOptions {
  openUpstream: () => Promise<WebSocket>;
  onUpstreamError: (error: unknown) => void;
  pingIntervalMs?: number;
}

const MAX_PENDING_FRAMES = 64;
const MAX_PENDING_BYTES = 4 * 1024 * 1024;
const HIGH_WATER_BYTES = 4 * 1024 * 1024;
const LOW_WATER_BYTES = 1024 * 1024;

function sizeOf(data: WebSocket.RawData): number {
  return Array.isArray(data) ? data.reduce((total, chunk) => total + chunk.length, 0) : data.byteLength;
}

/** Forward frames from `source` to `sink`, pausing `source` while `sink` is behind. */
function forward(source: WebSocket, sink: WebSocket): (data: WebSocket.RawData, binary: boolean) => void {
  let inFlight = 0;
  let paused = false;
  return (data, binary) => {
    if (sink.readyState !== WebSocket.OPEN) return;
    const size = sizeOf(data);
    inFlight += size;
    if (!paused && inFlight > HIGH_WATER_BYTES) { paused = true; source.pause(); }
    sink.send(data, { binary }, () => {
      inFlight -= size;
      if (paused && inFlight <= LOW_WATER_BYTES) { paused = false; source.resume(); }
    });
  };
}

/** Close codes an endpoint may send; the reserved ones only exist locally. */
function sendableCode(code: number): number | undefined {
  return (code >= 1000 && code <= 1014 && ![1004, 1005, 1006].includes(code)) || (code >= 3000 && code <= 4999) ? code : undefined;
}

export function relayConsole(client: WebSocket, opts: ConsoleRelayOptions): void {
  let upstream: WebSocket | null = null;
  let toUpstream: ((data: WebSocket.RawData, binary: boolean) => void) | null = null;
  let closed = false;
  const pending: Array<{ data: WebSocket.RawData; binary: boolean }> = [];
  let pendingBytes = 0;

  const alive = new WeakSet<WebSocket>();
  const watch = (ws: WebSocket) => { alive.add(ws); ws.on("pong", () => alive.add(ws)); };
  const ping = setInterval(() => {
    for (const ws of [client, upstream]) {
      if (!ws || ws.readyState !== WebSocket.OPEN) continue;
      // A paused socket cannot answer: its peer is alive, the other side is slow.
      if (!alive.has(ws) && !ws.isPaused) { shutdown(1011); return; }
      alive.delete(ws);
      try { ws.ping(); } catch { /* closing */ }
    }
  }, opts.pingIntervalMs ?? 30_000);
  ping.unref();

  function closeSocket(ws: WebSocket | null, code: number | undefined, reason?: Buffer): void {
    if (!ws || ws.readyState === WebSocket.CLOSED) return;
    try {
      if (ws.readyState === WebSocket.CONNECTING) { ws.terminate(); return; }
      ws.resume();
      ws.close(code, reason?.toString());
    } catch { ws.terminate(); }
  }

  function shutdown(code?: number, reason?: Buffer): void {
    if (closed) return;
    closed = true;
    clearInterval(ping);
    pending.length = 0;
    const usable = code === undefined ? undefined : sendableCode(code);
    closeSocket(client, usable, usable ? reason : undefined);
    closeSocket(upstream, usable, usable ? reason : undefined);
  }

  watch(client);
  client.on("message", (data, binary) => {
    if (closed) return;
    if (toUpstream) { toUpstream(data, binary); return; }
    // The client may talk before the node connection is ready.
    pendingBytes += sizeOf(data);
    if (pending.length >= MAX_PENDING_FRAMES || pendingBytes > MAX_PENDING_BYTES) {
      opts.onUpstreamError(new Error("client sent too much before the node console was ready"));
      shutdown(1009);
      return;
    }
    pending.push({ data, binary });
  });
  client.on("close", (code, reason) => shutdown(code, reason));
  client.on("error", () => shutdown());

  opts.openUpstream().then((ws) => {
    upstream = ws;
    // First of all: closing a connecting socket emits "error".
    ws.on("error", (error) => {
      if (!closed) opts.onUpstreamError(error);
      shutdown(1011);
    });
    if (closed) { closeSocket(ws, undefined); return; }
    ws.on("open", () => {
      watch(ws);
      const send = forward(client, ws);
      for (const frame of pending.splice(0)) send(frame.data, frame.binary);
      toUpstream = send;
    });
    const toClient = forward(ws, client);
    ws.on("message", (data, binary) => toClient(data, binary));
    ws.on("close", (code, reason) => shutdown(code, reason));
  }).catch((error: unknown) => {
    if (!closed) opts.onUpstreamError(error);
    shutdown(1011);
  });
}
