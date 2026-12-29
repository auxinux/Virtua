import * as net from "net";
import * as fs from "fs";
import { handleDocker } from "./handlers/docker";
import { handleLxc, logLxcRootfsAudit } from "./handlers/lxc";
import { handleQemu } from "./handlers/qemu";
import { handleStorage } from "./handlers/storage";
import { handleNetwork } from "./handlers/network";
import { startFirewallWatchdog } from "./handlers/firewall";
import { handleSystem } from "./handlers/system";
import { handleVirtuaOs } from "./handlers/virtuaos";
import { handlePbs } from "./handlers/pbs";
import { MAX_PENDING_BYTES, parseRunnerRequestLine } from "./runnerProtocol";

// A stray error must not take the panel down (on a remote-only server it is
// the way in). A burst of them means a corrupted state: exit so that systemd
// (Restart=on-failure) starts a clean process.
{
  let recentErrors: number[] = [];
  const onUncaught = (kind: string) => (err: unknown) => {
    console.error(`[runner] ${kind}:`, err);
    const now = Date.now();
    recentErrors = recentErrors.filter((t) => now - t < 60_000);
    recentErrors.push(now);
    if (recentErrors.length > 20) {
      console.error("[runner] too many uncaught errors in a minute — exiting for a clean restart");
      process.exit(1);
    }
  };
  process.on("uncaughtException", onUncaught("uncaught exception"));
  process.on("unhandledRejection", onUncaught("unhandled rejection"));
}

// Messages and dates of the tools run by the handlers are parsed: always in
// English, whatever the language of the host.
process.env.LC_ALL = "C.UTF-8";
delete process.env.LANGUAGE;

const SOCK_PATH = process.env.AUXINUX_RUNNER_SOCK ?? "/run/auxinuxvirtual.sock";

interface RunnerResponse {
  id: string | number;
  ok: boolean;
  result?: unknown;
  error?: string;
}

/** A live progress update streamed before the final response (same request id). */
export interface ProgressUpdate {
  percent?: number;
  bytesCurrent?: number;
  bytesTotal?: number;
  message?: string;
}
export type ProgressEmitter = (update: ProgressUpdate) => void;

async function dispatch(action: string, params: unknown, emit: ProgressEmitter): Promise<unknown> {
  if (action.startsWith("docker_")) return handleDocker(action, params);
  if (action.startsWith("lxc_")) return handleLxc(action, params, emit);
  if (action.startsWith("qemu_")) return handleQemu(action, params, emit);
  if (action.startsWith("storage_")) return handleStorage(action, params);
  if (action.startsWith("network_")) return handleNetwork(action, params);
  if (action.startsWith("system_")) return handleSystem(action, params);
  if (action.startsWith("virtuaos_")) return handleVirtuaOs(action, params);
  if (action.startsWith("pbs_")) return handlePbs(action, params);
  throw new Error(`Unknown action: ${action}`);
}

function startServer() {
  if (fs.existsSync(SOCK_PATH)) fs.unlinkSync(SOCK_PATH);

  const server = net.createServer((socket) => {
    let buffer = "";
    // Decoded across chunks: an accent cut in two by the socket became "\ufffd\ufffd".
    socket.setEncoding("utf8");
    const send = (payload: unknown): boolean => {
      if (!socket.writable) return false;
      try {
        socket.write(JSON.stringify(payload) + "\n");
        return true;
      } catch (err) {
        console.error("[runner] Failed to write a response:", err instanceof Error ? err.message : err);
        return false;
      }
    };

    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      if (buffer.length > MAX_PENDING_BYTES) {
        console.error("[runner] Dropping a connection: request line too large");
        buffer = "";
        socket.destroy();
        return;
      }

      for (const line of lines) {
        if (!line.trim()) continue;
        // B19: `null`, a number, an array or an object without id/action used
        // to throw inside this handler. Reject them with an error response.
        const parsed = parseRunnerRequestLine(line);
        if (!parsed.ok) {
          if (parsed.id !== undefined) send({ id: parsed.id, ok: false, error: parsed.error } satisfies RunnerResponse);
          else console.error(`[runner] Ignoring malformed request line: ${parsed.error}`);
          continue;
        }
        const req = parsed.request;

        // Stream progress updates on the same socket with the same id; the API
        // client treats lines carrying `progress` as non-final updates.
        const emit: ProgressEmitter = (update) => send({ id: req.id, progress: update });
        let pending: Promise<unknown>;
        try {
          pending = dispatch(req.action, req.params, emit);
        } catch (err) {
          pending = Promise.reject(err);
        }
        pending
          .then((result) => {
            const resp: RunnerResponse = { id: req.id, ok: true, result };
            if (!send(resp) && socket.writable) send({ id: req.id, ok: false, error: "Result could not be serialized" } satisfies RunnerResponse);
          })
          .catch((err) => {
            const resp: RunnerResponse = {
              id: req.id,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            };
            send(resp);
          });
      }
    });

    socket.on("error", (err) => {
      console.error("[runner] Socket error:", err.message);
    });
  });

  server.listen(SOCK_PATH, () => {
    fs.chmodSync(SOCK_PATH, 0o600);
    console.log(`[runner] Listening on ${SOCK_PATH}`);
  });

  server.on("error", (err) => {
    console.error("[runner] Server error:", err);
    process.exit(1);
  });
}

startServer();

// Keep the host firewall deny layer loaded (reboot, `nft flush ruleset`, nftables restart).
startFirewallWatchdog();

// Surface, in the journal, containers damaged by the pre-0.8.3 installer.
logLxcRootfsAudit().catch((err) => {
  console.error("[runner] LXC rootfs audit failed:", err instanceof Error ? err.message : err);
});
