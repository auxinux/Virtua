/**
 * SSH brute-force guard (0.8.18).
 *
 * Bans are decided from sshd's own journal, never from packet counts: a failed
 * login needs a completed TCP handshake, so nobody can get someone else's
 * address banned by spoofing packets (which a SYN counter allows). The ban that
 * results is SSH-only (see firewall.ts, BanScope "ssh"): the web UI stays
 * reachable from that address, so a mistake never closes both doors.
 *
 * Counting is per CONNECTION: several lines about the same attempt ("Invalid
 * user" + "Failed password for invalid user", or several passwords typed in one
 * session) count once. An address that logs in successfully is not counted for
 * 24 h.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "child_process";
import * as readline from "readline";

export interface SshLogEvent {
  kind: "fail" | "accept";
  ip: string;
  port: number | null;
}

const ADDR = "([0-9A-Fa-f:.]+)";
const PATTERNS: Array<[RegExp, SshLogEvent["kind"]]> = [
  [new RegExp(`^Accepted \\S+ for .+ from ${ADDR} port (\\d+)`), "accept"],
  [new RegExp(`^Failed (?:password|keyboard-interactive/pam|none) for .* from ${ADDR} port (\\d+)`), "fail"],
  [new RegExp(`^Invalid user .* from ${ADDR} port (\\d+)`), "fail"],
  [new RegExp(`maximum authentication attempts exceeded for .* from ${ADDR} port (\\d+)`), "fail"],
  [new RegExp(`^(?:Connection closed|Disconnected) by (?:authenticating|invalid) user .* ${ADDR} port (\\d+) \\[preauth\\]`), "fail"],
];

/** Parse one sshd / sshd-session journal message (`journalctl -o cat`). */
export function parseSshLogLine(line: string): SshLogEvent | null {
  const text = line.trim();
  for (const [re, kind] of PATTERNS) {
    const m = text.match(re);
    if (!m) continue;
    const ip = m[1].replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i, "$1");
    if (!/[.:]/.test(ip)) return null;
    const port = Number(m[2]);
    return { kind, ip, port: Number.isInteger(port) ? port : null };
  }
  return null;
}

const MAX_TRACKED = 10_000;

/** Failed connections per source within a sliding window. */
export class SshFailureTracker {
  private readonly fails = new Map<string, Map<string, number>>();
  private readonly accepted = new Map<string, number>();

  constructor(private readonly windowMs = 10 * 60_000, private readonly acceptMemoryMs = 24 * 3600_000) {}

  /** Returns the address to ban when `threshold` failed connections are reached. */
  record(event: SshLogEvent, threshold: number, now = Date.now()): string | null {
    const { ip } = event;
    if (event.kind === "accept") {
      this.accepted.delete(ip);
      this.accepted.set(ip, now);
      this.fails.delete(ip);
      this.trim(this.accepted);
      return null;
    }
    if (threshold <= 0) return null;
    const acceptedAt = this.accepted.get(ip);
    if (acceptedAt !== undefined && now - acceptedAt < this.acceptMemoryMs) return null;
    const conns = this.fails.get(ip) ?? new Map<string, number>();
    for (const [key, at] of conns) if (now - at > this.windowMs) conns.delete(key);
    conns.set(event.port !== null ? String(event.port) : `t${now}`, now);
    this.fails.delete(ip);
    this.fails.set(ip, conns);
    this.trim(this.fails);
    if (conns.size >= threshold) {
      this.fails.delete(ip);
      return ip;
    }
    return null;
  }

  private trim(map: Map<string, unknown>) {
    while (map.size > MAX_TRACKED) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }
}

export interface SshGuardHooks {
  /** Current threshold (0 = counting off). Read on every event. */
  threshold(): number;
  /** Ban `ip` from SSH (the caller applies the exemptions). */
  onBan(ip: string): Promise<unknown>;
}

type Spawner = (cmd: string, args: string[]) => ChildProcessWithoutNullStreams;

/**
 * Follow sshd's journal and call `onBan`. Restarts journalctl if it exits.
 * Returns a stop function.
 */
export function startSshGuard(hooks: SshGuardHooks, spawner: Spawner = (c, a) => spawn(c, a)): () => void {
  const tracker = new SshFailureTracker();
  let child: ChildProcessWithoutNullStreams | null = null;
  let stopped = false;
  let restartTimer: NodeJS.Timeout | null = null;

  const launch = () => {
    if (stopped) return;
    try {
      child = spawner("journalctl", [
        "-f", "-n", "0", "-o", "cat", "--no-pager",
        // _UID is set by journald itself: any local account can write lines
        // that claim to be sshd (`logger -t sshd`) and get an address banned.
        "SYSLOG_IDENTIFIER=sshd", "_UID=0", "+", "SYSLOG_IDENTIFIER=sshd-session", "_UID=0", "+", "SYSLOG_IDENTIFIER=sshd-auth", "_UID=0",
      ]);
    } catch (err) {
      console.warn("[ssh-guard] cannot start journalctl:", err instanceof Error ? err.message : err);
      restartTimer = setTimeout(launch, 60_000);
      restartTimer.unref?.();
      return;
    }
    const rl = readline.createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      const event = parseSshLogLine(line);
      if (!event) return;
      const ip = tracker.record(event, hooks.threshold());
      if (ip) {
        void hooks.onBan(ip).catch((err) => console.warn("[ssh-guard] ban failed:", err instanceof Error ? err.message : err));
      }
    });
    child.stderr.on("data", () => {});
    child.on("error", () => {});
    child.on("exit", () => {
      rl.close();
      child = null;
      if (stopped) return;
      restartTimer = setTimeout(launch, 10_000);
      restartTimer.unref?.();
    });
  };
  launch();

  return () => {
    stopped = true;
    if (restartTimer) clearTimeout(restartTimer);
    child?.kill();
    child = null;
  };
}
