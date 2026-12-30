import { useState } from "react";
import { tr } from "@/lib/i18n";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Info } from "lucide-react";
import { api } from "@/api/client";
import { Modal } from "@/components/ui/Dialogs";
import { Select } from "@/components/ui/Select";
import { useSubmit } from "@/hooks/useSubmit";

interface StorageForm {
  name: string;
  displayName: string;
  type: "nfs" | "smb" | "cifs" | "glusterfs" | "s3";
  source: string;
  localMountPath: string;
  smbUsername: string;
  smbPassword: string;
  smbDomain: string;
  smbVersion: string;
  nfsVersion: string;
  s3Endpoint: string;
  s3Bucket: string;
  s3Region: string;
  s3AccessKey: string;
  s3SecretKey: string;
  s3Provider: string;
  s3VfsCacheMode: string;
  notes: string;
}

const DEFAULT_FORM: StorageForm = {
  name: "", displayName: "", type: "nfs", source: "",
  localMountPath: "/mnt/vdm-shared", smbUsername: "", smbPassword: "",
  smbDomain: "", smbVersion: "", nfsVersion: "",
  s3Endpoint: "", s3Bucket: "", s3Region: "", s3AccessKey: "", s3SecretKey: "",
  s3Provider: "generic", s3VfsCacheMode: "writes", notes: "",
};

export function AddStorageModal({ onClose }: { onClose: () => void }) {
  const [form, setForm] = useState<StorageForm>(DEFAULT_FORM);
  const qc = useQueryClient();
  const addMut = useMutation({
    mutationFn: (data: StorageForm) => api.post("/api/vdm/storage", {
      name: data.name,
      displayName: data.displayName || undefined,
      type: data.type,
      source: data.source,
      localMountPath: data.localMountPath,
      smbUsername: data.smbUsername || undefined,
      smbPassword: data.smbPassword || undefined,
      smbDomain: data.smbDomain || undefined,
      smbVersion: data.smbVersion || undefined,
      nfsVersion: data.nfsVersion || undefined,
      s3Endpoint: data.s3Endpoint || undefined,
      s3Bucket: data.s3Bucket || undefined,
      s3Region: data.s3Region || undefined,
      s3AccessKey: data.s3AccessKey || undefined,
      s3SecretKey: data.s3SecretKey || undefined,
      s3Provider: data.s3Provider || undefined,
      s3VfsCacheMode: data.s3VfsCacheMode || undefined,
      notes: data.notes || undefined,
    }),
    onSuccess: () => Promise.all([["vdm-storage"], ["vdm-storage-overview"]].map((queryKey) => qc.invalidateQueries({ queryKey }))),
  });
  const { submit, pending: isPending, error } = useSubmit(onClose);

  const set = <K extends keyof StorageForm>(k: K, v: StorageForm[K]) => setForm((f) => ({ ...f, [k]: v }));
  const isSmb = form.type === "smb" || form.type === "cifs";
  const isNfs = form.type === "nfs";
  const isS3 = form.type === "s3";

  const sourceLabel = isNfs ? tr("NFS export (host:/export)") : isSmb ? tr("SMB share (//host/share)") : isS3 ? tr("S3 address (optional for AWS)") : tr("GlusterFS volume (host:/volume)");
  const sourcePlaceholder = isNfs ? "192.168.1.100:/exports/backups" : isSmb ? "//nas.local/backups" : isS3 ? "https://s3.amazonaws.com" : "gluster1:/gv0";

  const handleSave = () => {
    if (!form.name || !form.localMountPath) return;
    if (form.type !== "s3" && !form.source) return;
    if (isS3 && (!form.s3Bucket || !form.s3AccessKey || !form.s3SecretKey)) return;
    void submit(() => addMut.mutateAsync(form));
  };

  return (
    <Modal open onClose={onClose} maxWidth="max-w-xl" closeOnBackdrop={false} className="p-4 sm:p-6 space-y-5">
        <div>
          <h3 className="text-base font-semibold text-vdm-text">{tr("Add a shared storage")}</h3>
          <p className="text-xs text-vdm-textMuted mt-0.5">{tr("NFS, SMB, GlusterFS, or S3 object storage used by VDM for migration and backup operations.")}</p>
        </div>

        {/* Name / Display Name */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label className="vdm-label">{tr("Internal name")}{" "} <span className="text-vdm-danger">*</span></label>
            <input className="vdm-input font-mono" placeholder="nas-backups" value={form.name}
              onChange={(e) => set("name", e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, ""))} />
            <p className="text-xs text-vdm-textMuted mt-1">{tr("Lowercase, a–z, 0–9, - _")}</p>
          </div>
          <div>
            <label className="vdm-label">{tr("Display name")}</label>
            <input className="vdm-input" placeholder={tr("NAS Backups")} value={form.displayName} onChange={(e) => set("displayName", e.target.value)} />
          </div>
        </div>

        {/* Type */}
        <div>
          <label className="vdm-label">{tr("Storage type")}{" "} <span className="text-vdm-danger">*</span></label>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            {(["nfs", "smb", "glusterfs", "s3"] as const).map((t) => (
              <button key={t} type="button"
                className={`rounded-lg border px-3 py-2.5 text-sm font-medium transition-colors ${form.type === t || (t === "smb" && form.type === "cifs")
                  ? "border-vdm-accent bg-vdm-accent/10 text-vdm-accent"
                  : "border-vdm-border text-vdm-textMuted hover:border-vdm-accent/50"}`}
                onClick={() => set("type", t)}>
                {t === "nfs" ? "NFS" : t === "smb" ? "SMB / CIFS" : t === "glusterfs" ? tr("GlusterFS") : tr("S3 object storage")}
              </button>
            ))}
          </div>
        </div>

        {/* Source (NFS/SMB/GlusterFS) */}
        {!isS3 && (
          <div>
            <label className="vdm-label">{sourceLabel} <span className="text-vdm-danger">*</span></label>
            <input className="vdm-input font-mono text-sm" placeholder={sourcePlaceholder}
              value={form.source} onChange={(e) => set("source", e.target.value)} />
          </div>
        )}

        {/* S3 / object storage fields */}
        {isS3 && (
          <div className="rounded-lg border border-vdm-border bg-vdm-bg p-4 space-y-4">
            <p className="text-xs font-semibold text-vdm-textMuted">{tr("S3 object storage")}</p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="vdm-label">{tr("Provider")}</label>
                <Select className="vdm-input" value={form.s3Provider} onChange={(e) => set("s3Provider", e.target.value)}>
                  <option value="generic">{tr("S3 compatible")}</option>
                  <option value="aws">AWS S3</option>
                  <option value="minio">{tr("MinIO")}</option>
                  <option value="b2">{tr("Backblaze B2")}</option>
                </Select>
              </div>
              <div>
                <label className="vdm-label">{tr("Bucket")}{" "} <span className="text-vdm-danger">*</span></label>
                <input className="vdm-input font-mono" placeholder="my-bucket" value={form.s3Bucket} onChange={(e) => set("s3Bucket", e.target.value)} />
              </div>
              <div className="sm:col-span-2">
                <label className="vdm-label">{tr("Endpoint (optional for AWS)")}</label>
                <input className="vdm-input font-mono" placeholder="https://s3.amazonaws.com or http://minio:9000" value={form.s3Endpoint} onChange={(e) => set("s3Endpoint", e.target.value)} />
              </div>
              <div>
                <label className="vdm-label">{tr("Region (optional)")}</label>
                <input className="vdm-input font-mono" placeholder="us-east-1" value={form.s3Region} onChange={(e) => set("s3Region", e.target.value)} />
              </div>
              <div>
                <label className="vdm-label">{tr("VFS Cache")}</label>
                <Select className="vdm-input" value={form.s3VfsCacheMode} onChange={(e) => set("s3VfsCacheMode", e.target.value)}>
                  <option value="off">{tr("Off (read-only — no backups!)")}</option>
                  <option value="minimal">{tr("Minimal")}</option>
                  <option value="writes">{tr("Writes (recommended)")}</option>
                  <option value="full">{tr("Full")}</option>
                </Select>
                <p className="text-xs text-vdm-textMuted mt-1">{tr("Off mounts the bucket read-only: backups and snapshots cannot be written. Use Writes (or Full) for backup storage.")}</p>
              </div>
              <div>
                <label className="vdm-label">{tr("Access key")}{" "} <span className="text-vdm-danger">*</span></label>
                <input className="vdm-input font-mono" autoComplete="off" value={form.s3AccessKey} onChange={(e) => set("s3AccessKey", e.target.value)} />
              </div>
              <div>
                <label className="vdm-label">{tr("Secret key")}{" "} <span className="text-vdm-danger">*</span></label>
                <input className="vdm-input font-mono" type="password" autoComplete="new-password" value={form.s3SecretKey} onChange={(e) => set("s3SecretKey", e.target.value)} />
              </div>
            </div>
          </div>
        )}

        {/* Mount Path */}
        <div>
          <label className="vdm-label">{tr("Mount point (on the nodes)")}{" "} <span className="text-vdm-danger">*</span></label>
          <input className="vdm-input font-mono text-sm" value={form.localMountPath} onChange={(e) => set("localMountPath", e.target.value)} />
        </div>

        {/* NFS version */}
        {isNfs && (
          <div>
            <label className="vdm-label">{tr("NFS version")}</label>
            <div className="flex gap-2 flex-wrap">
              {["", "3", "4", "4.1", "4.2"].map((v) => (
                <button key={v} type="button"
                  className={`vdm-chip rounded-md border px-3 py-1.5 text-xs font-medium transition-colors ${form.nfsVersion === v
                    ? "border-vdm-accent bg-vdm-accent/10 text-vdm-accent"
                    : "border-vdm-border text-vdm-textMuted hover:border-vdm-accent/40"}`}
                  onClick={() => set("nfsVersion", v)}>
                  {v === "" ? tr("Auto") : `NFSv${v}`}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* SMB credentials + version */}
        {isSmb && (
          <div className="rounded-lg border border-vdm-border bg-vdm-bg p-4 space-y-4">
            <p className="text-xs font-semibold text-vdm-textMuted">{tr("SMB protocol version")}</p>
            <div className="flex gap-2 flex-wrap">
              {["", "1.0", "2.0", "2.1", "3.0", "3.1.1"].map((v) => (
                <button key={v} type="button"
                  className={`vdm-chip rounded-md border px-3 py-1.5 text-xs font-medium transition-colors ${form.smbVersion === v
                    ? "border-vdm-accent bg-vdm-accent/10 text-vdm-accent"
                    : "border-vdm-border text-vdm-textMuted hover:border-vdm-accent/40"}`}
                  onClick={() => set("smbVersion", v)}>
                  {v === "" ? tr("Auto") : `SMBv${v}`}
                </button>
              ))}
            </div>
            {form.smbVersion === "1.0" && (
              <div className="flex items-start gap-2 bg-vdm-warning/10 border border-vdm-warning/30 rounded-lg px-3 py-2 text-xs text-vdm-text">
                <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-vdm-warning" />
                {tr("SMBv1 is deprecated and insecure. Use SMBv2 or v3 whenever possible.")}
              </div>
            )}
            <p className="text-xs font-semibold text-vdm-textMuted">{tr("SMB credentials")}</p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="vdm-label">{tr("Username")}</label>
                <input className="vdm-input" autoComplete="off" value={form.smbUsername} onChange={(e) => set("smbUsername", e.target.value)} />
              </div>
              <div>
                <label className="vdm-label">{tr("Password")}</label>
                <input className="vdm-input" type="password" autoComplete="new-password" value={form.smbPassword} onChange={(e) => set("smbPassword", e.target.value)} />
              </div>
              <div className="sm:col-span-2">
                <label className="vdm-label">{tr("Domain (optional)")}</label>
                <input className="vdm-input" placeholder="WORKGROUP" value={form.smbDomain} onChange={(e) => set("smbDomain", e.target.value)} />
              </div>
            </div>
          </div>
        )}

        {/* Notes */}
        <div>
          <label className="vdm-label">{tr("Notes (optional)")}</label>
          <input className="vdm-input" placeholder={tr("e.g. Main NAS for datacenter backups")} value={form.notes} onChange={(e) => set("notes", e.target.value)} />
        </div>

        {error && <p role="alert" className="text-sm text-vdm-danger break-words">{error}</p>}
        <div className="flex gap-2 justify-end pt-1">
          <button className="vdm-btn-ghost" onClick={onClose}>{tr("Cancel")}</button>
          <button className="vdm-btn-primary" disabled={!form.name || !form.localMountPath || isPending || (!isS3 && !form.source) || (isS3 && (!form.s3Bucket || !form.s3AccessKey || !form.s3SecretKey))} onClick={handleSave}>
            {isPending ? tr("Adding…") : tr("Add storage")}
          </button>
        </div>
    </Modal>
  );
}
