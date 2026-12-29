import * as http from "http";
import type { AddressInfo } from "net";
import { WebSocket, WebSocketServer } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { relayConsole } from "./consoleRelay.js";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0)) fn(); });

async function wsServer(onConnection: (ws: WebSocket) => void): Promise<string> {
  const server = http.createServer();
  const wss = new WebSocketServer({ server });
  wss.on("connection", onConnection);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => { for (const c of wss.clients) c.terminate(); server.close(); });
  return `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const closeOf = (ws: WebSocket) => new Promise<number>((resolve) => ws.on("close", (code) => resolve(code)));

describe("console relay", () => {
  it("relays both ways, keeps text and binary apart, and buffers early input", async () => {
    const seen: Array<{ text: string; binary: boolean }> = [];
    const node = await wsServer((ws) => ws.on("message", (data, binary) => {
      seen.push({ text: data.toString(), binary });
      ws.send(binary ? Buffer.from("bin") : "txt", { binary });
    }));
    const relay = await wsServer((ws) => relayConsole(ws, {
      openUpstream: async () => { await new Promise((r) => setTimeout(r, 100)); return new WebSocket(node); },
      onUpstreamError: () => {},
    }));
    const client = new WebSocket(relay);
    const answers: Array<{ text: string; binary: boolean }> = [];
    client.on("message", (data, binary) => answers.push({ text: data.toString(), binary }));
    client.on("open", () => { client.send("early"); client.send(Buffer.from([1])); });
    await vi.waitFor(() => expect(answers).toEqual([{ text: "txt", binary: false }, { text: "bin", binary: true }]));
    expect(seen.map((m) => m.binary)).toEqual([false, true]);
    client.close(1000);
    await closeOf(client);
  });

  it("survives a client that leaves while the node connection is being opened", async () => {
    const uncaught = vi.fn();
    process.on("uncaughtException", uncaught);
    cleanup.push(() => { process.off("uncaughtException", uncaught); });
    // Accepts the TCP connection and never answers the handshake.
    const mute = http.createServer();
    mute.on("upgrade", () => {});
    await new Promise<void>((resolve) => mute.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => { mute.closeAllConnections(); mute.close(); });
    let upstream: WebSocket | null = null;
    const relay = await wsServer((ws) => relayConsole(ws, {
      openUpstream: async () => (upstream = new WebSocket(`ws://127.0.0.1:${(mute.address() as AddressInfo).port}`)),
      onUpstreamError: () => {},
    }));
    const client = new WebSocket(relay);
    await new Promise((resolve) => client.on("open", resolve));
    await vi.waitFor(() => expect(upstream).not.toBeNull());
    client.terminate();
    await vi.waitFor(() => expect(upstream!.readyState).toBe(WebSocket.CLOSED));
    expect(uncaught).not.toHaveBeenCalled();
  });

  it("closes both sides when one stops answering pings", async () => {
    let nodeSide: Promise<number> | null = null;
    const node = await wsServer((ws) => { nodeSide = closeOf(ws); });
    const relay = await wsServer((ws) => relayConsole(ws, { openUpstream: async () => new WebSocket(node), onUpstreamError: () => {}, pingIntervalMs: 50 }));
    const client = new WebSocket(relay, { autoPong: false });
    await closeOf(client);
    expect(nodeSide).not.toBeNull();
    await nodeSide;
  });

  it("slows the node down instead of buffering for a client that does not read", async () => {
    let nodeWs: WebSocket | null = null;
    const node = await wsServer((ws) => { nodeWs = ws; });
    let relayedUpstream: WebSocket | null = null;
    const relay = await wsServer((ws) => relayConsole(ws, {
      openUpstream: async () => (relayedUpstream = new WebSocket(node)),
      onUpstreamError: () => {},
    }));
    const client = new WebSocket(relay);
    await new Promise((resolve) => client.on("open", resolve));
    await vi.waitFor(() => expect(nodeWs).not.toBeNull());
    client.pause();
    const frame = Buffer.alloc(1024 * 1024, 7);
    for (let i = 0; i < 64; i += 1) nodeWs!.send(frame);
    await vi.waitFor(() => expect(relayedUpstream!.isPaused).toBe(true), 5000);
    let received = 0;
    client.on("message", (data) => { received += (data as Buffer).length; });
    client.resume();
    await vi.waitFor(() => expect(received).toBe(64 * frame.length), 10_000);
    client.close();
  });

  it("closes the client when the node refuses the console", async () => {
    const errors: unknown[] = [];
    const relay = await wsServer((ws) => relayConsole(ws, { openUpstream: async () => new WebSocket("ws://127.0.0.1:1"), onUpstreamError: (e) => errors.push(e) }));
    expect(await closeOf(new WebSocket(relay))).toBe(1011);
    expect(errors).toHaveLength(1);
  });
});
