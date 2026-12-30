import { tr } from "@/lib/i18n";
import type { VdmSharedOverview } from "@/types/vdm";

const TYPES: Record<string, string> = { nfs: "NFS", smb: "SMB", cifs: "SMB", glusterfs: "GlusterFS", s3: "S3", directory: tr("Folder"), lvm: "LVM" };
export const storageTypeLabel = (type: string) => TYPES[type] ?? type.toUpperCase();

const CONTENT: Record<string, string> = {
  iso: "ISO", vm: "VM", vm_disk: tr("VM disk"), backup: tr("Backup"), template: tr("Template"), lxc_template: tr("LXC template"), disk: tr("Disk"),
  archive: tr("Archive"), snapshot: tr("Snapshot"), docker: "Docker", docker_image: tr("Docker image"), lxc: "LXC", container: "LXC", floppy: tr("Floppy"), file: tr("File"),
};
export const contentTypeLabel = (type: string) => CONTENT[type] ?? type.toUpperCase();

/** Mounts of a share: how many nodes have it, out of those it can be asked to. */
export function mountCount(share: Pick<VdmSharedOverview, "mounts">) {
  const known = share.mounts.filter((mount) => mount.state !== "unknown");
  return { mounted: known.filter((mount) => mount.mounted).length, known: known.length, total: share.mounts.length };
}
