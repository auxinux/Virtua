import React, { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiDelete, apiGet, apiPost, apiPut } from "../../api/client";
import { ConfirmModal, Modal } from "../ui/Modal";
import { FirewallProtectionPanel } from "./FirewallProtectionPanel";
import type { FirewallChangeResult, FirewallRule, FirewallStatus } from "@auxinux/shared";
import { Select } from "../ui/Select";
import { DataTable } from "../ui/DataTable";
import { confirmAction } from "../ui/confirmAction";
import { tr } from "../../i18nText";

interface FirewallRulesPanelProps {
  title?: string;
  linkedResourceType?: "vm" | "lxc" | "docker" | "host";
  linkedResourceName?: string;
  defaultTargetIp?: string;
  showHostControls?: boolean;
}

type RuleForm = {
  enabled: boolean;
  type: "allow" | "forward";
  protocol: "tcp" | "udp";
  hostPort: string;
  targetIp: string;
  targetPort: string;
  sourceCidr: string;
  description: string;
  relation: string;
};

const emptyForm = (defaultTargetIp?: string): RuleForm => ({
  enabled: true,
  type: "allow",
  protocol: "tcp",
  hostPort: "",
  targetIp: defaultTargetIp ?? "",
  targetPort: "",
  sourceCidr: "",
  description: "",
  relation: "",
});

export function FirewallRulesPanel({
  title = "Firewall Rules",
  linkedResourceType,
  linkedResourceName,
  defaultTargetIp,
  showHostControls = false,
}: FirewallRulesPanelProps) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<FirewallRule | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<FirewallRule | null>(null);
  const [form, setForm] = useState<RuleForm>(emptyForm(defaultTargetIp));
  const [error, setError] = useState("");

  const query = useMemo(() => {
    const params = new URLSearchParams();
    if (linkedResourceType) params.set("linkedResourceType", linkedResourceType);
    if (linkedResourceName) params.set("linkedResourceName", linkedResourceName);
    return params.toString() ? `/api/firewall/rules?${params.toString()}` : "/api/firewall/rules";
  }, [linkedResourceName, linkedResourceType]);

  const { data: status } = useQuery<FirewallStatus>({
    queryKey: ["firewall", "status"],
    queryFn: () => apiGet<FirewallStatus>("/api/firewall/status"),
    enabled: showHostControls,
    refetchInterval: 10_000,
  });

  const { data: rules = [] } = useQuery<FirewallRule[]>({
    queryKey: ["firewall", "rules", linkedResourceType ?? "all", linkedResourceName ?? "all"],
    queryFn: () => apiGet<FirewallRule[]>(query),
    refetchInterval: 10_000,
  });

  const [notice, setNotice] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [trustedDraft, setTrustedDraft] = useState<string | null>(null);

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["firewall"] });
    qc.invalidateQueries({ queryKey: ["tasks"] });
  };

  /**
   * Every firewall change is applied with a deadline: this browser must confirm
   * it is still connected. If the change cut the admin off, the confirmation
   * never arrives and the server reverts it automatically (~45 s).
   */
  const confirmChange = async (result: FirewallChangeResult | undefined) => {
    if (!result?.changeId) return;
    try {
      await apiPost("/api/firewall/confirm", { changeId: result.changeId });
      setNotice({ tone: "ok", text: tr("Firewall change applied and confirmed.") });
    } catch (err) {
      setNotice({ tone: "error", text: tr("Firewall change not confirmed: {{error}}. It will be reverted automatically.", { error: (err as Error).message }) });
    }
  };

  const saveRule = useMutation({
    mutationFn: () => {
      const payload = {
        enabled: form.enabled,
        type: form.type,
        protocol: form.protocol,
        hostPort: parseInt(form.hostPort, 10),
        targetIp: form.type === "forward" ? (form.targetIp || undefined) : undefined,
        targetPort: form.type === "forward" && form.targetPort ? parseInt(form.targetPort, 10) : undefined,
        sourceCidr: form.sourceCidr || undefined,
        description: form.description || undefined,
        linkedResourceType,
        linkedResourceName,
        relation: form.relation || (linkedResourceName ? `${linkedResourceType?.toUpperCase()} ${linkedResourceName}` : undefined),
      };
      return editing
        ? apiPut<FirewallChangeResult>(`/api/firewall/rules/${editing.id}`, payload)
        : apiPost<FirewallChangeResult>("/api/firewall/rules", payload);
    },
    onSuccess: async (result) => {
      await confirmChange(result);
      setModalOpen(false);
      setEditing(null);
      setForm(emptyForm(defaultTargetIp));
      setError("");
      refresh();
    },
    onError: (err: Error) => setError(err.message),
  });

  const deleteRule = useMutation({
    mutationFn: (ruleId: string) => apiDelete<FirewallChangeResult>(`/api/firewall/rules/${ruleId}`),
    onSuccess: async (result) => {
      await confirmChange(result);
      setDeleteTarget(null);
      refresh();
    },
  });

  const updateFirewall = useMutation({
    mutationFn: (settings: { enabled: boolean; protectSsh?: boolean; trustedInterfaces?: string[] }) =>
      apiPut<FirewallChangeResult>("/api/firewall/settings", settings),
    onSuccess: async (result) => {
      await confirmChange(result);
      setTrustedDraft(null);
      refresh();
    },
    onError: (err: Error) => setNotice({ tone: "error", text: err.message }),
  });

  const syncFirewall = useMutation({
    mutationFn: () => apiPost("/api/firewall/sync", {}),
    onSuccess: () => {
      setNotice({ tone: "ok", text: tr("Configuration re-applied to the kernel.") });
      refresh();
    },
    onError: (err: Error) => setNotice({ tone: "error", text: err.message }),
  });

  useEffect(() => {
    if (!modalOpen) return;
    if (!editing) {
      setForm(emptyForm(defaultTargetIp));
      setError("");
      return;
    }
    setForm({
      enabled: editing.enabled,
      type: editing.type,
      protocol: editing.protocol,
      hostPort: String(editing.hostPort),
      targetIp: editing.targetIp ?? defaultTargetIp ?? "",
      targetPort: editing.targetPort ? String(editing.targetPort) : "",
      sourceCidr: editing.sourceCidr ?? "",
      description: editing.description ?? "",
      relation: editing.relation ?? "",
    });
    setError("");
  }, [defaultTargetIp, editing, modalOpen]);

  const manualRules = rules.filter((rule) => rule.sourceKind === "manual");

  return (
    <div className="space-y-4">
      {notice && (
        <div className={`rounded border px-3 py-2 text-sm ${notice.tone === "ok" ? "border-green-800 bg-green-900/20 text-green-400" : "border-red-800 bg-red-900/30 text-red-400"}`}>
          {notice.text}
        </div>
      )}

      {showHostControls && status && (
        <div className="card p-4 space-y-4">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="min-w-0">
              <h3 className="text-sm font-semibold text-text-200">{title}</h3>
              <div className="mt-2 flex flex-wrap gap-2">
                <span className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium ${status.enforced ? "bg-green-500/15 text-green-400" : "bg-red-500/15 text-red-400"}`}>
                  {status.enforced ? tr("Enforced — default deny (IPv4 + IPv6)") : tr("Not enforced — host ports are not filtered by Virtua")}
                </span>
                <span className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium ${status.inSync ? "bg-green-500/15 text-green-400" : "bg-amber-500/15 text-amber-400"}`}>
                  {status.inSync ? tr("Kernel matches configuration") : tr("Kernel differs from configuration")}
                </span>
              </div>
              <div className="mt-3 space-y-1 text-sm text-text-400">
                <div>{tr("Backend:")} <span className="font-mono text-text-200">{status.backend} (table inet auxinux_virtua)</span></div>
                <div>
                  {tr("Always allowed:")}{" "}
                  <span className="font-mono text-text-200">
                    {status.protectedPorts.map((p) => `${p.port}/${p.protocol} (${p.label})`).join(", ")}
                  </span>
                </div>
                <div>{tr("Blocked packets since last load:")} <span className="font-mono text-text-200">{status.defaultDenyPackets}</span></div>
                <div>{tr("Rules:")} <span className="font-mono text-text-200">{status.rulesCount}</span></div>
                {status.lastAppliedAt && <div>{tr("Last applied:")} <span className="font-mono text-text-200">{status.lastAppliedAt}</span></div>}
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              <button onClick={() => updateFirewall.mutate({ enabled: !status.enabled, protectSsh: status.protectSsh })} disabled={updateFirewall.isPending} className={status.enabled ? "btn-danger" : "btn-primary"}>
                {status.enabled ? tr("Disable Firewall") : tr("Enable Firewall")}
              </button>
              <button
                onClick={async () => {
                  const ports = (status.sshPorts?.length ? status.sshPorts : [status.sshPort]).join(", ");
                  if (status.protectSsh && status.enabled && !await confirmAction({
                    title: t("firewall.closeSshTitle", { ports }),
                    message: t("firewall.closeSshWarning"),
                    confirmLabel: t("firewall.closeSsh"),
                  })) return;
                  updateFirewall.mutate({ enabled: status.enabled, protectSsh: !status.protectSsh });
                }}
                disabled={updateFirewall.isPending}
                className="btn-secondary"
              >
                {(() => {
                  const ports = (status.sshPorts?.length ? status.sshPorts : [status.sshPort]).join(", ");
                  return status.protectSsh ? tr("Close SSH Port ({{ports}})", { ports }) : tr("Open SSH Port ({{ports}})", { ports });
                })()}
              </button>
              <button onClick={() => syncFirewall.mutate()} disabled={syncFirewall.isPending} className="btn-secondary">
                {syncFirewall.isPending ? tr("Syncing...") : tr("Resync")}
              </button>
            </div>
          </div>

          {status.warnings.length > 0 && (
            <div className="rounded border border-amber-800 bg-amber-900/20 px-3 py-2 text-sm text-amber-400 space-y-1">
              {status.warnings.map((w) => <div key={w}>⚠ {w}</div>)}
            </div>
          )}
          {status.lastRollback && (
            <div className="rounded border border-amber-800 bg-amber-900/20 px-3 py-2 text-xs text-amber-400">
              {tr("Last unconfirmed change was reverted automatically at")} {status.lastRollback.at} ({status.lastRollback.reason}).
            </div>
          )}

          <div>
            <label className="label">{tr("Trusted interfaces (all traffic from them reaches the host — e.g.")} <span className="font-mono">wt0</span> {tr("for NetBird)")}</label>
            <div className="flex gap-2">
              <input
                className="input font-mono"
                value={trustedDraft ?? status.trustedInterfaces.join(", ")}
                onChange={(e) => setTrustedDraft(e.target.value)}
                placeholder="none"
              />
              <button
                className="btn-secondary"
                disabled={trustedDraft === null || updateFirewall.isPending}
                onClick={() => updateFirewall.mutate({
                  enabled: status.enabled,
                  protectSsh: status.protectSsh,
                  trustedInterfaces: (trustedDraft ?? "").split(/[\s,]+/).map((v) => v.trim()).filter(Boolean),
                })}
              >
                {tr("Save")}
              </button>
            </div>
            <p className="mt-1 text-xs text-text-500">
              {tr("Guest bridges (")}{status.guestBridges.join(", ")}{tr(") only get DHCP/DNS from the host. VM/LXC/Docker traffic routed through the host (FORWARD) is not affected by these host rules.")}
            </p>
          </div>

          <details className="text-sm">
            <summary className="cursor-pointer text-text-300">{tr("Effective kernel rules (")}{status.effectiveInputRules.length})</summary>
            {status.effectiveInputRules.length === 0 ? (
              <p className="mt-2 text-xs text-text-500">{tr("No Virtua default-deny table is loaded.")}</p>
            ) : (
              <DataTable className="mt-2 w-full text-xs">
                <tbody>
                  {status.effectiveInputRules.map((r, i) => (
                    <tr key={`${r.comment}-${i}`} className="border-b border-surface-700">
                      <td className="px-2 py-1 font-mono text-text-400">{r.comment.replace(/^virtua:/, "")}</td>
                      <td className="px-2 py-1 font-mono text-text-200">{r.expression}</td>
                      <td className="px-2 py-1 text-right text-text-500">{r.packets !== undefined ? `${r.packets} pkts` : ""}</td>
                    </tr>
                  ))}
                </tbody>
              </DataTable>
            )}
          </details>

          {status.thirdPartyInputRules.length > 0 && (
            <details className="text-sm" open={!status.enforced && status.thirdPartyInputRules.some((r) => r.opens)}>
              <summary className="cursor-pointer text-text-300">
                {tr("Rules from other software in INPUT (")}{status.thirdPartyInputRules.length}{tr(") — policy IPv4")} {status.inputPolicy.ipv4 ?? "?"}, IPv6 {status.inputPolicy.ipv6 ?? "?"}
              </summary>
              <ul className="mt-2 space-y-1 text-xs">
                {status.thirdPartyInputRules.map((r, i) => (
                  <li key={`${r.rule}-${i}`} className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-text-300">[{r.family}] {r.rule}</span>
                    {r.opens && (status.enforced
                      ? <span className="rounded bg-green-500/15 px-1.5 text-green-400">{tr("blocked by Virtua default deny")}</span>
                      : <span className="rounded bg-red-500/15 px-1.5 text-red-400">{tr("EXPOSED")}</span>)}
                    {r.legacyInstaller && <span className="rounded bg-amber-500/15 px-1.5 text-amber-400">{tr("left by an old Virtua installer")}</span>}
                  </li>
                ))}
              </ul>
            </details>
          )}

          {status.migrationLog && (
            <details className="text-sm">
              <summary className="cursor-pointer text-text-300">{tr("0.8.16 security migration log")}</summary>
              <pre className="mt-2 whitespace-pre-wrap text-xs text-text-400">{status.migrationLog}</pre>
            </details>
          )}

          <p className="text-xs text-text-500">
            {tr("Every change is applied atomically and must be confirmed by this page; if the confirmation does not arrive (for example because the change cut your access), it is reverted automatically after about 45 seconds. SSH and the web UI ports can never be removed by a rule.")}
          </p>
        </div>
      )}

      {showHostControls && status && (
        <FirewallProtectionPanel status={status} confirmChange={confirmChange} setNotice={setNotice} />
      )}

      <div className="flex items-center justify-between">
        <h3 className="text-sm font-semibold text-text-300">
          {title} ({rules.length})
        </h3>
        <button
          onClick={() => {
            setEditing(null);
            setModalOpen(true);
          }}
          className="btn-primary text-sm"
        >
          {tr("+ Add Rule")}
        </button>
      </div>

      {rules.length === 0 ? (
        <div className="card p-6 text-center text-text-400 text-sm">{tr("No firewall rules configured")}</div>
      ) : (
        <div className="card overflow-hidden">
          <DataTable className="w-full text-sm">
            <thead>
              <tr className="border-b border-surface-600">
                <th className="px-4 py-2 text-left text-text-400 font-medium">{tr("Status")}</th>
                <th className="px-4 py-2 text-left text-text-400 font-medium">Type</th>
                <th className="px-4 py-2 text-left text-text-400 font-medium">Port</th>
                <th className="px-4 py-2 text-left text-text-400 font-medium">{tr("Target")}</th>
                <th className="px-4 py-2 text-left text-text-400 font-medium">{tr("Linked To")}</th>
                <th className="px-4 py-2 text-left text-text-400 font-medium">Source</th>
                <th className="px-4 py-2 text-left text-text-400 font-medium">Description</th>
                <th className="px-4 py-2 text-right text-text-400 font-medium">Actions</th>
              </tr>
            </thead>
            <tbody>
              {rules.map((rule) => (
                <tr key={rule.id} className="border-b border-surface-700">
                  <td className="px-4 py-2">
                    <span className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium ${
                      !rule.enabled ? "bg-surface-600 text-text-400"
                        : rule.appliedState === "applied" ? "bg-green-500/15 text-green-400"
                          : rule.appliedState === "missing" ? "bg-red-500/15 text-red-400"
                            : "bg-amber-500/15 text-amber-400"
                    }`}>
                      {rule.sourceKind === "auto" ? "Auto" : tr("Manual")} · {!rule.enabled ? tr("Disabled")
                        : rule.appliedState === "applied" ? tr("Applied")
                          : rule.appliedState === "missing" ? tr("NOT applied")
                            : tr("Firewall off")}
                    </span>
                  </td>
                  <td className="px-4 py-2 text-text-200 uppercase">{rule.type}</td>
                  <td className="px-4 py-2 font-mono text-text-200">{rule.hostPort}/{rule.protocol}</td>
                  <td className="px-4 py-2 font-mono text-text-300">
                    {rule.type === "forward" ? `${rule.targetIp}:${rule.targetPort}` : tr("Host")}
                  </td>
                  <td className="px-4 py-2 text-text-300">
                    {rule.linkedResourceType && rule.linkedResourceName ? `${rule.linkedResourceType}:${rule.linkedResourceName}` : "—"}
                  </td>
                  <td className="px-4 py-2 font-mono text-text-300">{rule.sourceCidr || tr("any (IPv4 + IPv6)")}</td>
                  <td className="px-4 py-2 text-text-400">{rule.description || rule.relation || "—"}</td>
                  <td className="px-4 py-2">
                    <div className="flex justify-end gap-2">
                      {rule.sourceKind === "manual" && (
                        <>
                          <button onClick={() => { setEditing(rule); setModalOpen(true); }} className="btn-secondary btn-sm">{tr("Edit")}</button>
                          <button onClick={() => setDeleteTarget(rule)} className="btn-danger btn-sm">{tr("Delete")}</button>
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </DataTable>
        </div>
      )}

      <Modal
        open={modalOpen}
        title={editing ? tr("Edit Firewall Rule") : tr("Add Firewall Rule")}
        onClose={() => { setModalOpen(false); setEditing(null); }}
        footer={
          <>
            <button onClick={() => { setModalOpen(false); setEditing(null); }} className="btn-secondary">{tr("Cancel")}</button>
            <button onClick={() => saveRule.mutate()} disabled={saveRule.isPending || !form.hostPort} className="btn-primary">
              {saveRule.isPending ? tr("Saving...") : tr("Save")}
            </button>
          </>
        }
      >
        <div className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="label">{tr("Rule Type")}</label>
              <Select className="select" value={form.type} onChange={(e) => setForm((current) => ({ ...current, type: e.target.value as "allow" | "forward" }))}>
                <option value="allow">{tr("Allow host port")}</option>
                <option value="forward">{tr("Forward to guest")}</option>
              </Select>
            </div>
            <div>
              <label className="label">{tr("Protocol")}</label>
              <Select className="select" value={form.protocol} onChange={(e) => setForm((current) => ({ ...current, protocol: e.target.value as "tcp" | "udp" }))}>
                <option value="tcp">TCP</option>
                <option value="udp">UDP</option>
              </Select>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="label">{tr("Host Port")}</label>
              <input className="input font-mono" value={form.hostPort} onChange={(e) => setForm((current) => ({ ...current, hostPort: e.target.value }))} placeholder="8080" />
            </div>
            <div>
              <label className="label">{tr("Allowed Source (optional)")}</label>
              <input className="input font-mono" value={form.sourceCidr} onChange={(e) => setForm((current) => ({ ...current, sourceCidr: e.target.value }))} placeholder={tr("any, 192.168.1.0/24 or 2001:db8::/32")} />
            </div>
          </div>

          {form.type === "forward" && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="label">{tr("Target IP")}</label>
                <input className="input font-mono" value={form.targetIp} onChange={(e) => setForm((current) => ({ ...current, targetIp: e.target.value }))} placeholder="192.168.122.10" />
              </div>
              <div>
                <label className="label">{tr("Target Port")}</label>
                <input className="input font-mono" value={form.targetPort} onChange={(e) => setForm((current) => ({ ...current, targetPort: e.target.value }))} placeholder="80" />
              </div>
            </div>
          )}

          <div>
            <label className="label">Description</label>
            <input className="input" value={form.description} onChange={(e) => setForm((current) => ({ ...current, description: e.target.value }))} placeholder={tr("Public HTTPS for this VM")} />
          </div>

          {!linkedResourceName && (
            <div>
              <label className="label">Relation</label>
              <input className="input" value={form.relation} onChange={(e) => setForm((current) => ({ ...current, relation: e.target.value }))} placeholder={tr("Host app / VM / service name")} />
            </div>
          )}

          <label className="flex items-center gap-2 cursor-pointer">
            <input type="checkbox" className="w-4 h-4 accent-accent-blue" checked={form.enabled} onChange={(e) => setForm((current) => ({ ...current, enabled: e.target.checked }))} />
            <span className="text-sm text-text-300">{tr("Rule enabled")}</span>
          </label>

          {error && <div className="rounded border border-red-800 bg-red-900/30 px-3 py-2 text-sm text-red-400">{error}</div>}
        </div>
      </Modal>

      <ConfirmModal
        open={!!deleteTarget}
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => deleteTarget && deleteRule.mutate(deleteTarget.id)}
        title={t("modal.deleteFirewallRule")}
        message={tr("Delete firewall rule on port {{port}}/{{protocol}}?", { port: deleteTarget?.hostPort, protocol: deleteTarget?.protocol })}
        confirmLabel={tr("Delete")}
        dangerous
        loading={deleteRule.isPending}
        errorMessage={deleteRule.isError ? (deleteRule.error as Error).message : undefined}
      />
    </div>
  );
}
