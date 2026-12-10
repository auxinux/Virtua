/**
 * /etc/fstab handling for storage pools (audit B12). Pure helpers, unit-tested.
 *
 * - Virtua's entries are marked with a comment line, so pool deletion only
 *   ever removes its OWN lines (it used to drop any line for the mountpoint,
 *   including the admin's own).
 * - Local block devices are referenced by UUID= (device names move between
 *   boots) and every entry carries `nofail` (+ a short device timeout): a
 *   missing pool disk must never drop the boot into emergency mode, which on a
 *   remote-only server means no SSH and no web UI.
 */

export const FSTAB_MARKER_PREFIX = "# Managed by AuxiNux Virtua (storage pool)";

const NETWORK_FS = new Set(["nfs", "nfs4", "cifs", "smbfs", "glusterfs"]);

export function fstabEscape(value: string): string {
  return value
    .replace(/\\/g, "\\134")
    .replace(/ /g, "\\040")
    .replace(/\t/g, "\\011");
}

export function fstabUnescape(value: string): string {
  return value.replace(/\\([0-7]{3})/g, (_m, oct: string) => String.fromCharCode(parseInt(oct, 8)));
}

function mergeOptions(options: string, extra: string[]): string {
  const parts = options.split(",").map((o) => o.trim()).filter(Boolean);
  const keys = new Set(parts.map((o) => o.split("=")[0].toLowerCase()));
  for (const e of extra) {
    const key = e.split("=")[0].toLowerCase();
    if (!keys.has(key)) { parts.push(e); keys.add(key); }
  }
  return parts.join(",");
}

export interface FstabEntryInput {
  /** Device path or network source used for the live mount. */
  source: string;
  /** Filesystem UUID of a local block device, when known. */
  uuid?: string;
  mountPath: string;
  type: string;
  options: string;
  poolName?: string;
}

/** Marker + entry lines (no trailing newline). */
export function buildFstabEntry(input: FstabEntryInput): string {
  const network = NETWORK_FS.has(input.type);
  const uuid = input.uuid && /^[0-9A-Fa-f-]{4,64}$/.test(input.uuid) ? input.uuid : undefined;
  const source = !network && uuid ? `UUID=${uuid}` : fstabEscape(input.source);
  const options = network
    ? mergeOptions(input.options || "defaults", ["nofail", "_netdev", "x-systemd.mount-timeout=30s"])
    : mergeOptions(input.options || "defaults", ["nofail", "x-systemd.device-timeout=10s"]);
  const label = input.poolName ? ` ${input.poolName.replace(/[^A-Za-z0-9._-]/g, "_")}` : "";
  return [
    `${FSTAB_MARKER_PREFIX}${label}`,
    [source, fstabEscape(input.mountPath), input.type, options, "0", network || input.type === "bind" ? "0" : "2"].join(" "),
  ].join("\n");
}

export interface FstabLine {
  index: number;
  raw: string;
  /** Entry fields; undefined for comments/blank lines. */
  fields?: string[];
  /** True when the line just above is Virtua's marker. */
  managed: boolean;
}

export function parseFstab(content: string): FstabLine[] {
  const lines = content.split("\n");
  return lines.map((raw, index) => {
    const t = raw.trim();
    if (!t || t.startsWith("#")) return { index, raw, managed: false };
    const prev = index > 0 ? lines[index - 1].trim() : "";
    return { index, raw, fields: t.split(/\s+/), managed: prev.startsWith(FSTAB_MARKER_PREFIX) };
  });
}

export function entryMountpoint(line: FstabLine): string | undefined {
  return line.fields?.[1] !== undefined ? fstabUnescape(line.fields[1]) : undefined;
}

export interface OwnershipHints {
  /** Mount source recorded by the API for this pool, when known. */
  mountSource?: string;
  /** Filesystem UUID of that source, when known. */
  uuid?: string;
}

/** Is this entry one Virtua wrote (marked, or a legacy line we can attribute)? */
export function isVirtuaEntry(line: FstabLine, hints: OwnershipHints = {}): boolean {
  if (!line.fields) return false;
  if (line.managed) return true;
  const source = fstabUnescape(line.fields[0]);
  if (hints.mountSource && source === hints.mountSource) return true;
  if (hints.uuid && source === `UUID=${hints.uuid}`) return true;
  // Legacy CIFS entries: only Virtua writes credentials into this directory.
  if (/(^|,)credentials=\/etc\/auxinuxvirtual\/credentials\//.test(line.fields[3] ?? "")) return true;
  return false;
}

/** Remove Virtua's entries (and their markers) for a mountpoint; foreign lines stay. */
export function removeVirtuaEntries(content: string, mountPath: string, hints: OwnershipHints = {}): { content: string; removed: number; foreign: number } {
  const parsed = parseFstab(content);
  const drop = new Set<number>();
  let foreign = 0;
  for (const line of parsed) {
    if (!line.fields || entryMountpoint(line) !== mountPath) continue;
    if (isVirtuaEntry(line, hints)) {
      drop.add(line.index);
      if (line.managed) drop.add(line.index - 1);
    } else {
      foreign += 1;
    }
  }
  // Orphan markers (entry already gone) for this mountpoint are harmless; keep them.
  const kept = parsed.filter((l) => !drop.has(l.index)).map((l) => l.raw);
  let out = kept.join("\n");
  if (content.endsWith("\n") && !out.endsWith("\n")) out += "\n";
  return { content: out, removed: [...drop].filter((i) => parsed[i]?.fields).length, foreign };
}

/** Add/replace Virtua's entry for a mountpoint. Throws if a foreign entry owns it. */
export function upsertVirtuaEntry(content: string, input: FstabEntryInput, hints: OwnershipHints = {}): string {
  const { content: cleaned, foreign } = removeVirtuaEntries(content, input.mountPath, { mountSource: input.source, uuid: input.uuid, ...hints });
  if (foreign > 0) {
    throw Object.assign(
      new Error(`${input.mountPath} is already configured in /etc/fstab by another entry (not created by Virtua); remove it or choose another path`),
      { code: "FSTAB_FOREIGN_ENTRY" },
    );
  }
  const base = cleaned.replace(/\n+$/, "");
  return `${base ? `${base}\n` : ""}${buildFstabEntry(input)}\n`;
}

/** Extended-regex escape for pgrep/pkill patterns. */
export function escapeEre(value: string): string {
  return value.replace(/[.[\]{}()*+?^$|\\]/g, "\\$&");
}

/**
 * pkill -f pattern for exactly one pool's rclone daemon. `rclone.*virtua-data`
 * also matched (and killed) the daemon of pool "data2"; anchor on the exact
 * config file path, which is unique per pool.
 */
export function rclonePkillPattern(configPath: string): string {
  return `(^|/)rclone --config ${escapeEre(configPath)} `;
}
