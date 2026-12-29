import { describe, expect, it } from "vitest";
import { existingDiskViolation, libraryDeleteViolation, libraryWriteViolation, type LibraryFileRow } from "./library.js";

const row = (patch: Partial<LibraryFileRow> = {}): LibraryFileRow => ({ type: "iso", owner_id: 7, is_public: 0, storage_pool: null, ...patch });

describe("existing disk", () => {
  it("refuses a disk nobody registered and another user's private disk", () => {
    expect(existingDiskViolation(7, undefined)).toMatch(/administrator/);
    expect(existingDiskViolation(7, row({ type: "vm_disk", owner_id: 1 }))).toMatch(/private/);
  });
  it("accepts own, public and unowned library disks", () => {
    expect(existingDiskViolation(7, row({ type: "vm_disk" }))).toBeNull();
    expect(existingDiskViolation(7, row({ type: "vm_disk", owner_id: 1, is_public: 1 }))).toBeNull();
    expect(existingDiskViolation(7, row({ type: "vm_disk", owner_id: null }))).toBeNull();
  });
});

describe("library write", () => {
  const base = { admin: false, userId: 7, filename: "debian.iso", type: "iso", storagePool: null, rowFileExists: false, destinationExists: false };

  it("lets a user add a new file and replace their own", () => {
    expect(libraryWriteViolation(base)).toBeNull();
    expect(libraryWriteViolation({ ...base, row: row(), rowFileExists: true, destinationExists: true })).toBeNull();
  });
  it("refuses a file already in the pool without a library entry (a VM disk)", () => {
    expect(libraryWriteViolation({ ...base, filename: "web01.qcow2", type: "vm_disk", destinationExists: true })).toMatch(/exists/);
  });
  it("refuses another owner's name, even under another type", () => {
    expect(libraryWriteViolation({ ...base, row: row({ owner_id: 1 }), rowFileExists: true })).toMatch(/exists/);
    expect(libraryWriteViolation({ ...base, row: row({ owner_id: 1, type: "vm_disk" }) })).toMatch(/exists/);
    expect(libraryWriteViolation({ ...base, row: row({ owner_id: null }) })).toMatch(/exists/);
  });
  it("refuses the same name in a second pool: only the last copy would be counted", () => {
    expect(libraryWriteViolation({ ...base, storagePool: "nas", row: row(), rowFileExists: true })).toMatch(/exists/);
  });
  it("keeps the guest tools image out of users' hands", () => {
    expect(libraryWriteViolation({ ...base, filename: "Virtio-Win.iso" })).toMatch(/reserved/);
    expect(libraryWriteViolation({ ...base, admin: true, filename: "virtio-win.iso" })).toBeNull();
  });
  it("stops an administrator only when another type would lose its entry", () => {
    expect(libraryWriteViolation({ ...base, admin: true, row: row({ owner_id: 3 }), rowFileExists: true, destinationExists: true })).toBeNull();
    expect(libraryWriteViolation({ ...base, admin: true, row: row({ type: "floppy" }), rowFileExists: true })).toMatch(/exists/);
    expect(libraryWriteViolation({ ...base, admin: true, row: row({ type: "floppy" }) })).toBeNull();
  });
});

describe("library delete", () => {
  const base = { admin: false, storageManager: false, userId: 7, type: "iso" };
  it("allows own and unowned media, refuses somebody else's", () => {
    expect(libraryDeleteViolation({ ...base, row: row() })).toBeNull();
    expect(libraryDeleteViolation(base)).toBeNull();
    expect(libraryDeleteViolation({ ...base, row: row({ owner_id: 1, is_public: 1 }) })).toMatch(/another user/);
    expect(libraryDeleteViolation({ ...base, storageManager: true, row: row({ owner_id: 1 }) })).toBeNull();
  });
  it("refuses an unknown VM disk", () => {
    expect(libraryDeleteViolation({ ...base, type: "vm_disk" })).toMatch(/administrator/);
  });
});
