import * as fs from "fs/promises";

/** Start time of a process (USER_HZ ticks since boot): tells a live pid from a recycled one. */
export async function processStartTicks(pid: number): Promise<number | undefined> {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    const stat = await fs.readFile(`/proc/${pid}/stat`, "utf8");
    // Field 22; the command name (field 2) may contain spaces.
    const ticks = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
    return Number.isFinite(ticks) ? ticks : undefined;
  } catch {
    return undefined;
  }
}

/** Elapsed running time (seconds) of a host process, from /proc (no `ps` per poll). */
export async function processUptimeSeconds(pid: number): Promise<number | undefined> {
  const [ticks, uptime] = await Promise.all([processStartTicks(pid), fs.readFile("/proc/uptime", "utf8").catch(() => "")]);
  if (ticks === undefined) return undefined;
  const secs = Math.floor(parseFloat(uptime) - ticks / 100);
  return Number.isFinite(secs) && secs >= 0 ? secs : undefined;
}

/** Last lines of a log without loading all of it (a chatty guest log can reach gigabytes). */
export async function readFileTail(file: string, lines: number, maxBytes = 2 * 1024 * 1024): Promise<string> {
  const handle = await fs.open(file, "r");
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, maxBytes);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, size - length);
    const all = buffer.subarray(0, bytesRead).toString("utf8").split("\n");
    if (size > length) all.shift(); // cut line
    return all.slice(-lines).join("\n");
  } finally {
    await handle.close();
  }
}

/** A caller-supplied line count, bounded. */
export function clampTail(value: unknown, fallback = 100): number {
  return Math.min(Math.max(1, Math.floor(Number(value)) || fallback), 10_000);
}
