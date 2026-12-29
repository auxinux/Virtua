import * as fs from "fs/promises";

/** A pool filled to the last byte pauses or corrupts the guests living on it. */
const RESERVE_BYTES = 256 * 1024 * 1024;

function gib(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
}

export async function freeBytes(dir: string): Promise<number | null> {
  try {
    const st = await fs.statfs(dir);
    // Some FUSE/network filesystems report 0 blocks: unknown, not full.
    if (!st.blocks) return null;
    return st.bavail * st.bsize;
  } catch {
    return null;
  }
}

/** Refuse before writing when `neededBytes` cannot fit in `dir` (unknown free space passes). */
export async function assertFreeSpace(dir: string, neededBytes: number, what: string): Promise<void> {
  const free = await freeBytes(dir);
  if (free === null || !Number.isFinite(neededBytes)) return;
  const needed = Math.max(0, neededBytes) + Math.min(RESERVE_BYTES, Math.max(0, neededBytes) * 0.05);
  if (free < needed) {
    throw Object.assign(new Error(`Not enough free space for ${what}: ${gib(neededBytes)} needed, ${gib(free)} available in ${dir}`), { code: "NO_SPACE" });
  }
}
