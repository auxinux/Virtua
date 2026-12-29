/**
 * Snapshot input hardening (audit §6): the description used to be inserted
 * raw into the <domainsnapshot> XML, and names starting with "-" were parsed
 * by virsh as options.
 */

export function escapeXmlText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** New snapshot names: what the API schema allows, minus a leading "-" / ".". */
const NEW_SNAPSHOT_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;
/** Existing snapshot names (rollback/delete) — a bit wider, never an option-looking token. */
const EXISTING_SNAPSHOT_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.:+-]{0,127}$/;

export function validateSnapshotName(value: unknown, existing = false): string {
  if (typeof value !== "string") throw new Error("Invalid snapshot name");
  const re = existing ? EXISTING_SNAPSHOT_NAME : NEW_SNAPSHOT_NAME;
  if (!re.test(value)) {
    throw new Error("Invalid snapshot name: letters, digits, '_', '.', '-' only, and it must not start with '-'");
  }
  return value;
}

/** Libvirt domain names handed to virsh must never look like an option. */
export function assertNotOptionLike(value: unknown, field: string): void {
  if (typeof value === "string" && (value.startsWith("-") || /[\0\n\r]/.test(value))) {
    throw new Error(`Invalid ${field}: must not start with '-' or contain control characters`);
  }
}

/**
 * Name of an existing guest, whatever tool created it. It ends up in paths
 * (`<data>/rdp/<name>`, logs, NVRAM): "..", "" or a slash would make a delete
 * remove a whole directory tree.
 */
export function assertGuestName(value: unknown, field: string): string {
  if (typeof value !== "string" || !value || value.length > 255 || value === "." || value === ".."
    || value.startsWith("-") || /[/\u0000-\u001f\u007f]/.test(value)) {
    throw new Error(`Invalid ${field}: must not be empty, start with '-' or contain '/' or control characters`);
  }
  return value;
}

/** Trim, drop control characters (except tab), cap the length. */
export function sanitizeSnapshotDescription(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, " ").trim().slice(0, 500);
}

export function buildSnapshotXml(snapName: string, description: string): string {
  const name = validateSnapshotName(snapName);
  const desc = sanitizeSnapshotDescription(description);
  const descriptionBlock = desc ? `<description>${escapeXmlText(desc)}</description>` : "";
  return `<domainsnapshot><name>${escapeXmlText(name)}</name>${descriptionBlock}</domainsnapshot>`;
}
