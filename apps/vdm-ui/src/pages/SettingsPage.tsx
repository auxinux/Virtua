import { useEffect, useState } from "react";
import { tr } from "@/lib/i18n";
import { Select } from "@/components/ui/Select";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "@/api/client";
import { useVdmAuth } from "@/hooks/useVdmAuth";
import { useSubmit } from "@/hooks/useSubmit";
import { Modal } from "@/components/ui/Dialogs";
import { useConfirm } from "@/hooks/useDialog";
import { DesktopClientsCard } from "@/components/DesktopClientsCard";
import type { VdmUser as AuthUser } from "@/types/vdm";
import { logCategoryLabel } from "@/lib/labels";
import { PageHeader } from "@/components/ui/page";
import { Tabs } from "@/components/ui/Tabs";
import { Plus, Trash2 } from "lucide-react";
import { formatDate } from "@/lib/format";

interface VdmSettings { vdmName?: string; allowSelfSigned?: boolean; }
interface LogsConfig { enabled: boolean; minLevel: "warn" | "error" | "info"; retentionDays: number; categories: string[]; }
interface VdmUser { id: number; username: string; role: string; createdAt: string; }
interface VdmNode { name: string; displayName?: string; enabled: boolean; }
interface VdmHaStatus { enabled: boolean; available: boolean; controlNode: string | null; sharedPath?: string | null; output?: string; error?: string; }

function SectionCard({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="vdm-card p-4 space-y-4">
      <h2 className="text-sm font-semibold text-vdm-text border-b border-vdm-border pb-2">{title}</h2>
      {children}
    </div>
  );
}

function AddUserModal({ onClose, onSave }: { onClose: () => void; onSave: (u: { username: string; password: string; role: string }) => Promise<unknown> }) {
  const { submit, pending, error } = useSubmit(onClose);
  const [form, setForm] = useState({ username: "", password: "", role: "viewer" });
  return (
    <Modal open onClose={onClose} maxWidth="max-w-sm" closeOnBackdrop={false}>
        <h3 className="text-base font-semibold text-vdm-text">{tr("Add a user")}</h3>
        <div><label className="vdm-label">{tr("Username")}</label><input className="vdm-input" value={form.username} onChange={(e) => setForm((f) => ({ ...f, username: e.target.value }))} /></div>
        <div><label className="vdm-label">{tr("Password")}</label><input className="vdm-input" type="password" autoComplete="new-password" value={form.password} onChange={(e) => setForm((f) => ({ ...f, password: e.target.value }))} /></div>
        <div>
          <label className="vdm-label">{tr("Role")}</label>
          <Select className="vdm-input" value={form.role} onChange={(e) => setForm((f) => ({ ...f, role: e.target.value }))}>
            <option value="admin">{tr("Administrator")}</option>
            <option value="viewer">{tr("Viewer")}</option>
          </Select>
          <p className="text-xs text-vdm-textMuted mt-1">{tr("Viewer: read-only, no consoles or container shells (those give full control of the guest).")}</p>
        </div>
        {error && <p role="alert" className="text-sm text-vdm-danger break-words">{error}</p>}
        <div className="flex gap-2 justify-end">
          <button className="vdm-btn-ghost" onClick={onClose}>{tr("Cancel")}</button>
          <button className="vdm-btn-primary" disabled={pending || !form.username || !form.password} onClick={() => void submit(() => onSave(form))}>{pending ? tr("Creating…") : tr("Create")}</button>
        </div>
    </Modal>
  );
}

export default function SettingsPage() {
  const { isAdmin, user } = useVdmAuth();
  const qc = useQueryClient();
  const { confirm, dialog: confirmDialog } = useConfirm();
  const [view, setView] = useState<"account" | "datacenter" | "users" | "log" | "ha">("account");
  const [showAddUser, setShowAddUser] = useState(false);
  const [pwForm, setPwForm] = useState({ current: "", next: "", confirm: "" });
  const [pwMsg, setPwMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [haPath, setHaPath] = useState("");
  const [haNode, setHaNode] = useState("");

  const settingsQuery = useQuery<VdmSettings>({
    queryKey: ["vdm-settings"],
    queryFn: () => api.get("/api/vdm/settings"),
    enabled: isAdmin,
  });
  const usersQuery = useQuery<VdmUser[]>({
    queryKey: ["vdm-users"],
    queryFn: () => api.get("/api/vdm/users"),
    enabled: isAdmin,
  });
  const nodesQuery = useQuery<VdmNode[]>({ queryKey: ["vdm-nodes"], queryFn: () => api.get("/api/vdm/nodes"), enabled: isAdmin });
  const haQuery = useQuery<VdmHaStatus>({ queryKey: ["vdm-ha"], queryFn: () => api.get("/api/vdm/ha"), enabled: isAdmin });
  const logsConfigQuery = useQuery<LogsConfig>({ queryKey: ["vdm-logs-config"], queryFn: () => api.get("/api/vdm/logs/config"), enabled: isAdmin });
  const saveLogsConfigMut = useMutation({
    mutationFn: (data: Partial<LogsConfig>) => api.put("/api/vdm/logs/config", data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["vdm-logs-config"] }),
  });

  useEffect(() => {
    if (haQuery.data?.sharedPath) setHaPath(haQuery.data.sharedPath);
    if (haQuery.data?.controlNode) setHaNode(haQuery.data.controlNode);
  }, [haQuery.data?.sharedPath, haQuery.data?.controlNode]);

  const saveSettingsMut = useMutation({
    mutationFn: (data: VdmSettings) => api.put("/api/vdm/settings", data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["vdm-settings"] }),
  });
  const addUserMut = useMutation({
    mutationFn: (data: { username: string; password: string; role: string }) => api.post("/api/vdm/users", data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["vdm-users"] }),
  });
  const deleteUserMut = useMutation({
    mutationFn: (id: number) => api.delete(`/api/vdm/users/${id}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["vdm-users"] }),
  });
  const haMut = useMutation({
    mutationFn: (enabled: boolean) => api.put("/api/vdm/ha", { enabled, controlNode: haNode, sharedPath: haPath }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["vdm-ha"] }),
  });

  const [changingPassword, setChangingPassword] = useState(false);
  async function changePassword() {
    if (changingPassword) return;
    if (pwForm.next !== pwForm.confirm) { setPwMsg({ ok: false, text: tr("The two passwords differ") }); return; }
    setChangingPassword(true);
    try {
      await api.post("/api/vdm/auth/change-password", { currentPassword: pwForm.current, newPassword: pwForm.next });
      qc.setQueryData<AuthUser | null>(["vdm-me"], (current) => current ? { ...current, mustChangePassword: false } : current);
      setPwMsg({ ok: true, text: tr("Password changed") });
      setPwForm({ current: "", next: "", confirm: "" });
    } catch (e) {
      setPwMsg({ ok: false, text: e instanceof Error ? e.message : tr("The password was not changed. Check the current one.") });
    } finally {
      setChangingPassword(false);
    }
  }

  const settings = settingsQuery.data ?? {};
  const users = usersQuery.data ?? [];

  return (
    <div className="space-y-4">
      <PageHeader title={tr("Settings")} />
      {isAdmin && <Tabs value={view} onChange={setView} tabs={[["account", tr("My account")], ["datacenter", tr("Datacenter")], ["users", tr("Users")], ["log", tr("Log")], ["ha", tr("High availability")]]} />}
      <div className="max-w-2xl space-y-4">
      {user?.mustChangePassword && <div className="rounded-lg border border-vdm-warning/40 bg-vdm-warning/10 px-3 py-2 text-sm text-vdm-warning">{tr("Change the temporary password before managing resources or opening consoles.")}</div>}

      {(view === "account" || !isAdmin) && <>
      <SectionCard title={tr("Change password")}>
        <div className="space-y-3">
          <div><label className="vdm-label">{tr("Current password")}</label><input className="vdm-input" type="password" autoComplete="current-password" value={pwForm.current} onChange={(e) => setPwForm((f) => ({ ...f, current: e.target.value }))} /></div>
          <div><label className="vdm-label">{tr("New password")}</label><input className="vdm-input" type="password" autoComplete="new-password" value={pwForm.next} onChange={(e) => setPwForm((f) => ({ ...f, next: e.target.value }))} /></div>
          <div><label className="vdm-label">{tr("Confirm the new password")}</label><input className="vdm-input" type="password" autoComplete="new-password" value={pwForm.confirm} onChange={(e) => setPwForm((f) => ({ ...f, confirm: e.target.value }))} /></div>
          {pwMsg && <p className={`text-sm ${pwMsg.ok ? "text-vdm-success" : "text-vdm-danger"}`}>{pwMsg.text}</p>}
          <button className="vdm-btn-primary" disabled={changingPassword || !pwForm.current || !pwForm.next} onClick={() => void changePassword()}>{changingPassword ? tr("Updating…") : tr("Change password")}</button>
          <p className="text-xs text-vdm-textMuted">{tr("Your other sessions and paired Desktop clients are signed out.")}</p>
        </div>
      </SectionCard>

      {/* Every account pairs its own Desktop clients, admin or not. */}
      <SectionCard title={tr("Virtua Desktop client")}>
        <DesktopClientsCard />
      </SectionCard>
      </>}

      {/* Admin-only sections */}
      {isAdmin && (
        <>
          {view === "datacenter" && <SectionCard title={tr("Datacenter")}>
            <div className="space-y-3">
              <div>
                <label className="vdm-label">{tr("Name of this VDM")}</label>
                {/* Keyed on the stored name: the field used to keep the default shown while
                    the settings were loading, and leaving it overwrote the real name. */}
                <input key={settings.vdmName ?? ""} className="vdm-input" defaultValue={settings.vdmName ?? "AuxiNux VDM"} disabled={!settingsQuery.data}
                  onBlur={(e) => { const name = e.target.value.trim(); if (name && name !== (settings.vdmName ?? "AuxiNux VDM")) saveSettingsMut.mutate({ ...settings, vdmName: name }); }} />
              </div>
              <label className="flex items-center gap-2 text-sm text-vdm-text cursor-pointer">
                <input type="checkbox" className="rounded" checked={settings.allowSelfSigned ?? true} disabled={!settingsQuery.data || saveSettingsMut.isPending}
                  onChange={(e) => saveSettingsMut.mutate({ ...settings, allowSelfSigned: e.target.checked })} />
                {tr("Allow self-signed TLS certificates when connecting to nodes")}
              </label>
              <p className="text-xs text-vdm-textMuted -mt-1">
                {tr("The certificate of each https node is pinned (SHA-256) on first contact and checked on every request and console; a different certificate is refused. Unchecked: only certificates signed by a public CA are accepted. Nodes reached over plain http are not protected — prefer https.")}
              </p>
            </div>
          </SectionCard>}

          {view === "log" && <SectionCard title={tr("Log")}>
            {logsConfigQuery.isLoading ? (
              <p className="text-sm text-vdm-textMuted">{tr("Loading…")}</p>
            ) : (
              <div className="space-y-3">
                <p className="text-sm text-vdm-textMuted">
                  {tr("Records the warnings and errors of the VDM and its nodes (mounts, backups, migrations, nodes that stop answering). They are shown in the Logs page, in your time zone.")}
                </p>
                <label className="flex items-center gap-2 text-sm text-vdm-text cursor-pointer">
                  <input type="checkbox" className="rounded" checked={logsConfigQuery.data?.enabled ?? true}
                    onChange={(e) => saveLogsConfigMut.mutate({ enabled: e.target.checked })} />
                  {tr("Record the log")}
                </label>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="vdm-label">{tr("Lowest level recorded")}</label>
                    <Select className="vdm-input" value={logsConfigQuery.data?.minLevel ?? "warn"}
                      onChange={(e) => saveLogsConfigMut.mutate({ minLevel: e.target.value as LogsConfig["minLevel"] })}>
                      <option value="warn">{tr("Warnings and errors (recommended)")}</option>
                      <option value="error">{tr("Errors only")}</option>
                      <option value="info">{tr("Information, warnings and errors")}</option>
                    </Select>
                  </div>
                  <div>
                    <label className="vdm-label">{tr("Kept for (days, 1–365)")}</label>
                    <input className="vdm-input" type="number" min={1} max={365} defaultValue={logsConfigQuery.data?.retentionDays ?? 30}
                      onBlur={(e) => { const v = Number.parseInt(e.target.value, 10); if (v >= 1 && v <= 365 && v !== logsConfigQuery.data?.retentionDays) saveLogsConfigMut.mutate({ retentionDays: v }); }} />
                  </div>
                </div>
                <div>
                  <label className="vdm-label">{tr("Recorded categories")}</label>
                  <div className="flex gap-2 flex-wrap">
                    {["storage", "backup", "migration", "nodes", "system"].map((c) => {
                      const active = logsConfigQuery.data?.categories?.includes(c) ?? true;
                      return (
                        <button key={c} type="button"
                          className={`vdm-chip rounded-md border px-3 py-1.5 text-xs font-medium transition-colors ${active
                            ? "border-vdm-accent bg-vdm-accent/10 text-vdm-accent"
                            : "border-vdm-border text-vdm-textMuted hover:border-vdm-accent/40"}`}
                          onClick={() => {
                            const cur = logsConfigQuery.data?.categories ?? [];
                            const next = cur.includes(c) ? cur.filter((x) => x !== c) : [...cur, c];
                            if (next.length) saveLogsConfigMut.mutate({ categories: next });
                          }}>
                          {logCategoryLabel(c)}
                        </button>
                      );
                    })}
                  </div>
                </div>
                {saveLogsConfigMut.isError && <p className="text-sm text-vdm-danger">{tr("Not saved: {{message}}", { message: (saveLogsConfigMut.error as Error).message })}</p>}
              </div>
            )}
          </SectionCard>}

          {view === "ha" && <SectionCard title={tr("High availability")}>
            <div className="space-y-3">
              <p className="text-sm text-vdm-textMuted">
                {tr("Pacemaker moves the single VDM LXC to another node when its active node fails. Quorum, fencing and cluster storage are mandatory.")}
              </p>
              <div>
                <label className="vdm-label">{tr("Control node")}</label>
                <Select className="vdm-input" value={haNode} onChange={(e) => setHaNode(e.target.value)} disabled={haQuery.data?.enabled}>
                  <option value="">{tr("Select a node")}</option>
                  {(nodesQuery.data ?? []).filter((n) => n.enabled).map((n) => <option key={n.name} value={n.name}>{n.displayName || n.name}</option>)}
                </Select>
              </div>
              <div>
                <label className="vdm-label">{tr("Cluster storage path on every node")}</label>
                <input className="vdm-input" value={haPath} onChange={(e) => setHaPath(e.target.value)} placeholder="/srv/virtua-ha/lxc" disabled={haQuery.data?.enabled} />
              </div>
              <div className="flex items-center justify-between gap-3">
                <span className={`text-sm font-medium ${haQuery.data?.enabled ? "text-vdm-success" : "text-vdm-textMuted"}`}>
                  {haQuery.isLoading ? tr("Checking HA…") : haQuery.data?.enabled ? tr("HA active") : tr("HA inactive")}
                </span>
                {haQuery.data?.enabled ? (
                  <button className="vdm-btn-danger" disabled={haMut.isPending} onClick={async () => { if (await confirm({ title: tr("Disable automatic VDM failover?"), message: tr("Failover will no longer be automatic."), confirmLabel: tr("Disable HA") })) haMut.mutate(false); }}>{tr("Disable HA")}</button>
                ) : (
                  <button className="vdm-btn-primary" disabled={haMut.isPending || !haNode || !haPath} onClick={async () => { if (await confirm({ title: tr("Enable VDM HA?"), message: tr("Quorum, fencing and cluster storage will be validated before enabling."), confirmLabel: tr("Enable HA"), tone: "primary" })) haMut.mutate(true); }}>{tr("Enable HA")}</button>
                )}
              </div>
              {(haMut.error || haQuery.data?.error) && <p className="text-sm text-vdm-danger">{haMut.error instanceof Error ? haMut.error.message : haQuery.data?.error}</p>}
              {haQuery.data?.output && <pre className="text-xs text-vdm-textMuted whitespace-pre-wrap max-h-32 overflow-auto">{haQuery.data.output}</pre>}
            </div>
          </SectionCard>}

          {view === "users" && <SectionCard title={tr("Users")}>
            <div className="divide-y divide-vdm-border/50">
              {users.length === 0 ? (
                <p className="px-4 py-4 text-sm text-vdm-textMuted">{tr("No users")}</p>
              ) : users.map((u) => (
                <div key={u.id} className="flex items-center gap-3 py-2">
                  <div className="flex-1 min-w-0 break-all">
                    <span className="font-medium text-vdm-text text-sm">{u.username}</span>
                    {u.username === user?.username && <span className="ml-2 text-xs text-vdm-accent">{tr("(you)")}</span>}
                  </div>
                  <span className="pill-gray">{u.role === "admin" ? tr("Administrator") : u.role === "viewer" ? tr("Viewer") : u.role}</span>
                  <span className="text-xs text-vdm-textMuted hidden sm:block">{formatDate(u.createdAt)}</span>
                  {u.username !== user?.username && (
                    <button className="icon-btn hover:!text-vdm-danger" aria-label={tr("Delete {{name}}", { name: u.username })} onClick={async () => { if (await confirm({ title: tr("Delete user {{username}}?", { username: u.username }), message: tr("{{username}} can no longer sign in; open sessions end at once.", { username: u.username }), confirmLabel: tr("Delete") })) deleteUserMut.mutate(u.id); }}><Trash2 className="h-4 w-4" /></button>
                  )}
                </div>
              ))}
            </div>
            <button className="vdm-btn-secondary" onClick={() => setShowAddUser(true)}><Plus className="h-4 w-4" />{tr("Add a user")}</button>
            {showAddUser && <AddUserModal onClose={() => setShowAddUser(false)} onSave={(data) => addUserMut.mutateAsync(data)} />}
          </SectionCard>}
        </>
      )}

      </div>
      <div className="text-xs text-vdm-textMuted px-1">AuxiNux Virtua VDM {__APP_VERSION__}</div>
      {confirmDialog}
    </div>
  );
}
