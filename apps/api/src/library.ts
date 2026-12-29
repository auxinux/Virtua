/**
 * Who may use, overwrite or delete a file of the managed library. Pure rules:
 * the routes (upload, from-url, attach disk, create VM, delete) all go through
 * them, so one of them cannot forget a check its siblings have.
 */

export interface LibraryFileRow {
  type: string;
  owner_id: number | null;
  is_public: number;
  storage_pool: string | null;
}

/** Library files the panel itself installs: a user upload under that name would run in other users' guests. */
export const RESERVED_LIBRARY_FILES = new Set(["virtio-win.iso"]);

/**
 * Attaching an existing disk gives the machine its whole content, and deleting
 * the machine deletes it. `row` is the library entry of this very file. A disk
 * without one is unknown (left by a deleted machine, copied by hand): only an
 * administrator knows whose data it holds. Unlike an ISO, a private disk of an
 * administrator is never shared implicitly.
 */
export function existingDiskViolation(userId: number, row: LibraryFileRow | undefined): string | null {
  if (!row) return "This disk is not in the library: ask an administrator to attach it";
  if (row.owner_id === null || row.owner_id === userId || row.is_public) return null;
  return "This disk is private to another user";
}

export interface LibraryWriteRequest {
  admin: boolean;
  userId: number;
  filename: string;
  type: string;
  storagePool: string | null;
  /** Library row already using this file name (names are unique in the library). */
  row?: LibraryFileRow;
  /** The file described by `row` still exists. */
  rowFileExists: boolean;
  /** A file already exists at the destination. */
  destinationExists: boolean;
}

/** Reason to refuse writing a library file under this name, or null. */
export function libraryWriteViolation(req: LibraryWriteRequest): string | null {
  const taken = "A file with this name already exists in the library";
  const { row } = req;
  // One row per name: replacing another type's row would leave its file unowned.
  if (row && row.type !== req.type && row.type !== "" && (req.rowFileExists || !req.admin)) return taken;
  if (req.admin) return null;
  if (RESERVED_LIBRARY_FILES.has(req.filename.toLowerCase())) return "This file name is reserved";
  if (row) {
    if (row.owner_id !== req.userId) return taken;
    if (row.storage_pool !== req.storagePool && req.rowFileExists) return taken;
    return null;
  }
  // No row but a file: a VM disk of the pool, or an administrator's import.
  return req.destinationExists ? "A file with this name already exists in this storage" : null;
}

export interface LibraryDeleteRequest {
  admin: boolean;
  /** allow_storage_manage: may already delete any pool content. */
  storageManager: boolean;
  userId: number;
  type: string;
  row?: LibraryFileRow;
}

/** Reason to refuse deleting a library file to a holder of allow_iso_delete, or null. */
export function libraryDeleteViolation(req: LibraryDeleteRequest): string | null {
  if (req.admin || req.storageManager) return null;
  if (req.row && req.row.owner_id === req.userId) return null;
  if (req.row && req.row.owner_id !== null) return "This file belongs to another user";
  if (req.type === "vm_disk") return "Only an administrator can delete this disk";
  return null;
}
