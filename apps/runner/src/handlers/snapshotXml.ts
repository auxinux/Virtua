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
