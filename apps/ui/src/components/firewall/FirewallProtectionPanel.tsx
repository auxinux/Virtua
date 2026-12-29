import React, { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiDelete, apiGet, apiPost, apiPut } from "../../api/client";
import type { FirewallBans, FirewallChangeResult, FirewallStatus } from "@auxinux/shared";
import { Select } from "../ui/Select";
import { DataTable } from "../ui/DataTable";
import { tr } from "../../i18nText";

type Draft = {
  enabled: boolean;
  bruteforcePerMinute: string;
  floodPerMinute: string;
  sshFailuresBeforeBan: string;
  webFailuresBeforeBan: string;
  banMinutes: string;
  trustedSources: string;
  autoTrustLoginDays: string;
  rdpAutoOpen: boolean;
  rdpDefaultSource: string;
};

function draftFrom(status: FirewallStatus): Draft {
  const p = status.protection;
  return {
    enabled: p.enabled,
    bruteforcePerMinute: String(p.bruteforcePerMinute),
    floodPerMinute: String(p.floodPerMinute),
    sshFailuresBeforeBan: String(p.sshFailuresBeforeBan ?? 5),
    webFailuresBeforeBan: String(p.webFailuresBeforeBan ?? 10),
    banMinutes: String(Math.round(p.banSeconds / 60)),
    trustedSources: p.trustedSources.join(", "),
    autoTrustLoginDays: String(p.autoTrustLoginDays),
    rdpAutoOpen: p.rdpAutoOpen,
    rdpDefaultSource: p.rdpDefaultSource,
  };
}

function formatDuration(sec: number): string {
  if (sec >= 86400) return `${Math.floor(sec / 86400)}d ${Math.floor((sec % 86400) / 3600)}h`;
  if (sec >= 3600) return `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`;
  if (sec >= 60) return `${Math.floor(sec / 60)}m`;
  return `${sec}s`;
}

/**
 * Per-IP abuse protection of the host firewall. SSH and the web UI are never
 * rate-limited (spoofed packets could otherwise lock the admin out): bans come
 * only from failed logins and close only the door that was abused. RDP and the
 * other open ports get a per-IP rate limit, without bans.
 */
export function FirewallProtectionPanel({
  status,
  confirmChange,
  setNotice,
}: {
  status: FirewallStatus;
  confirmChange: (result: FirewallChangeResult | undefined) => Promise<void>;
  setNotice: (n: { tone: "ok" | "error"; text: string } | null) => void;
}) {
  const qc = useQueryClient();
  const [draft, setDraft] = useState<Draft>(() => draftFrom(status));
  const [dirty, setDirty] = useState(false);
  const [banIp, setBanIp] = useState("");
  const [banMinutes, setBanMinutes] = useState("60");
  const [banScope, setBanScope] = useState<"all" | "ssh" | "web">("all");

  useEffect(() => {
    if (!dirty) setDraft(draftFrom(status));
  }, [status, dirty]);

  const { data: bans } = useQuery<FirewallBans>({
    queryKey: ["firewall", "bans"],
    queryFn: () => apiGet<FirewallBans>("/api/firewall/bans"),
    refetchInterval: 10_000,
    enabled: status.enforced,
  });

  const refresh = () => qc.invalidateQueries({ queryKey: ["firewall"] });
  const fail = (err: Error) => setNotice({ tone: "error", text: err.message });
  const edit = (patch: Partial<Draft>) => {
    setDraft((d) => ({ ...d, ...patch }));
    setDirty(true);
  };

  const save = useMutation({
    mutationFn: () => apiPut<FirewallChangeResult>("/api/firewall/protection", {
      enabled: draft.enabled,
      bruteforcePerMinute: parseInt(draft.bruteforcePerMinute, 10),
      floodPerMinute: parseInt(draft.floodPerMinute, 10),
      sshFailuresBeforeBan: parseInt(draft.sshFailuresBeforeBan, 10),
      webFailuresBeforeBan: parseInt(draft.webFailuresBeforeBan, 10),
      banSeconds: parseInt(draft.banMinutes, 10) * 60,
      trustedSources: draft.trustedSources.split(/[\s,]+/).map((v) => v.trim()).filter(Boolean),
      autoTrustLoginDays: parseInt(draft.autoTrustLoginDays, 10),
      rdpAutoOpen: draft.rdpAutoOpen,
      rdpDefaultSource: draft.rdpDefaultSource.trim(),
    }),
    onSuccess: async (result) => {
      await confirmChange(result);
      setDirty(false);
      refresh();
    },
    onError: fail,
  });

  const unban = useMutation({
    mutationFn: (ip: string) => apiDelete(`/api/firewall/bans/${encodeURIComponent(ip)}`),
    onSuccess: refresh,
    onError: fail,
  });
  const untrust = useMutation({
    mutationFn: (ip: string) => apiDelete(`/api/firewall/trusted-logins/${encodeURIComponent(ip)}`),
    onSuccess: refresh,
    onError: fail,
  });
  const ban = useMutation({
    mutationFn: () => apiPost("/api/firewall/bans", { ip: banIp.trim(), minutes: parseInt(banMinutes, 10) || 60, scope: banScope }),
    onSuccess: () => {
      setBanIp("");
      setNotice({ tone: "ok", text: tr("Address banned.") });
      refresh();
    },
    onError: fail,
  });

  const p = status.protection;
  const numberField = (label: string, key: keyof Draft, hint: string) => (
    <div>
      <label className="label">{label}</label>
      <input className="input font-mono" inputMode="numeric" value={draft[key] as string} onChange={(e) => edit({ [key]: e.target.value } as Partial<Draft>)} />
      <p className="mt-1 text-xs text-text-500">{hint}</p>
    </div>
  );

  return (
    <div className="card p-4 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-text-200">{tr("Abuse protection (per-IP limits and bans)")}</h3>
          <div className="mt-2 flex flex-wrap gap-2">
            <span className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium ${p.active ? "bg-green-500/15 text-green-400" : "bg-surface-700 text-text-400"}`}>
              {p.active ? tr("Active in the kernel") : p.enabled ? tr("Inactive — the firewall is off") : tr("Disabled")}
            </span>
            {status.yourIp && (
              <span className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium ${status.yourIpTrusted ? "bg-green-500/15 text-green-400" : "bg-amber-500/15 text-amber-400"}`}>
                {tr("Your IP")} {status.yourIp}: {status.yourIpTrusted ? tr("never banned") : tr("not exempted yet — log in again or add it to trusted sources")}
              </span>
            )}
          </div>
        </div>
        <label className="flex items-center gap-2 text-sm text-text-300">
          <input type="checkbox" checked={draft.enabled} onChange={(e) => edit({ enabled: e.target.checked })} />
          {tr("Enabled")}
        </label>
      </div>

      {p.active && (
        <div className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-5">
          {[
            [tr("Banned now"), p.bannedCount],
            [tr("Packets dropped (banned)"), p.droppedBanned],
            [tr("RDP over limit (dropped)"), p.droppedBruteforce],
            [tr("Other ports over limit"), p.droppedFlood],
            [tr("SSH login watch"), p.sshGuardActive ? tr("on") : tr("off")],
          ].map(([label, value]) => (
            <div key={label as string} className="rounded border border-surface-700 px-2 py-1.5">
              <div className="text-text-500">{label}</div>
              <div className="font-mono text-sm text-text-200">{value}</div>
            </div>
          ))}
        </div>
      )}

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {numberField(tr("SSH: failed logins before an SSH ban"), "sshFailuresBeforeBan", tr("Read from sshd's log, within 10 min. Closes SSH only — the web UI stays reachable. 0 = off."))}
        {numberField(tr("Web: failed logins before a web ban"), "webFailuresBeforeBan", tr("Web + Desktop, within 1 h. Closes the web UI to that IP only (SSH unaffected). Trusted sources and admin login addresses are never banned. 0 = off."))}
        {numberField(tr("Ban duration (minutes)"), "banMinutes", tr("Bans survive reboots, updates and Resync."))}
        {numberField(tr("RDP: new connections / min / IP"), "bruteforcePerMinute", tr("Ports {{ports}} (XRDP, per-VM RDP). The excess is dropped, nobody is banned.", { ports: p.sensitivePorts || "3389-3489" }))}
        {numberField(tr("Other open ports: new connections / min / IP"), "floodPerMinute", tr("VM forwards and your own rules. SSH and the web UI are never limited."))}
        {numberField(tr("Trust admin login address (days)"), "autoTrustLoginDays", tr("After a successful ADMIN login (web or Desktop) that IP is never banned. 0 = off."))}
      </div>

      <div>
        <label className="label">{tr("Trusted sources — never counted, never banned (IPv4/IPv6, CIDR allowed)")}</label>
        <input className="input font-mono" value={draft.trustedSources} onChange={(e) => edit({ trustedSources: e.target.value })} placeholder="e.g. 203.0.113.10, 198.51.100.0/24" />
        <p className="mt-1 text-xs text-text-500">
          {tr("Put your office / home public IP here for a permanent guarantee. Trusted interfaces (NetBird…), guest bridges and localhost are always exempt.")}
        </p>
      </div>

      <div className="rounded border border-surface-700 p-3 space-y-2">
        <div className="text-sm font-medium text-text-300">{tr("VM RDP consoles (ports 3390-3489)")}</div>
        <label className="flex items-center gap-2 text-sm text-text-300">
          <input type="checkbox" checked={draft.rdpAutoOpen} onChange={(e) => edit({ rdpAutoOpen: e.target.checked })} />
          {tr("\"Prepare RDP\" opens the VM's RDP port automatically")}
        </label>
        <div>
          <label className="label">{tr("Default allowed source for new VM RDP rules (empty = anyone)")}</label>
          <input className="input font-mono" value={draft.rdpDefaultSource} onChange={(e) => edit({ rdpDefaultSource: e.target.value })} placeholder="e.g. 203.0.113.0/24" />
        </div>
        {draft.rdpAutoOpen && !draft.rdpDefaultSource.trim() && (
          <p className="text-xs text-amber-400">
            {tr("Warning: with no default source, \"Prepare RDP\" opens the VM's RDP port to the whole Internet and the gateway does not ask the client for credentials. Set your office/VPN address range here, or untick the automatic opening.")}
          </p>
        )}
        <p className="text-xs text-text-500">
          {tr("Existing VM RDP rules are listed below (\"VM RDP Remote\"): edit one to restrict its source or disable it. Preparing RDP again keeps your choice. The host XRDP (3389) is never opened unless you add a rule for it.")}
        </p>
      </div>

      <div className="flex justify-end gap-2">
        {dirty && <button className="btn-secondary" onClick={() => { setDirty(false); setDraft(draftFrom(status)); }}>{tr("Cancel")}</button>}
        <button className="btn-primary" disabled={!dirty || save.isPending} onClick={() => save.mutate()}>
          {save.isPending ? tr("Applying...") : tr("Save protection")}
        </button>
      </div>

      {p.active && (
        <>
          <div>
            <div className="mb-2 text-sm font-medium text-text-300">{tr("Banned addresses (")}{bans?.banned.length ?? 0})</div>
            {bans && bans.banned.length > 0 ? (
              <DataTable className="w-full text-xs">
                <tbody>
                  {bans.banned.map((b) => (
                    <tr key={`${b.ip}:${b.scope ?? "all"}`} className="border-b border-surface-700">
                      <td className="px-2 py-1 font-mono text-text-200">{b.ip}</td>
                      <td className="px-2 py-1 text-text-400">{b.scope === "ssh" ? tr("SSH only") : b.scope === "web" ? tr("web UI only") : tr("all ports")}</td>
                      <td className="px-2 py-1 text-text-500">{tr("expires in")} {formatDuration(b.expiresInSec)}</td>
                      <td className="px-2 py-1 text-right">
                        <button className="text-blue-400 hover:underline" disabled={unban.isPending} onClick={() => unban.mutate(b.ip)}>{tr("Unban")}</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </DataTable>
            ) : (
              <p className="text-xs text-text-500">{tr("No address is banned.")}</p>
            )}
            <div className="mt-2 flex flex-wrap gap-2">
              <input className="input font-mono max-w-xs" value={banIp} onChange={(e) => setBanIp(e.target.value)} placeholder={tr("IP to ban manually")} />
              <input className="input font-mono w-24" value={banMinutes} onChange={(e) => setBanMinutes(e.target.value)} title="Minutes" />
              <Select className="input w-36" value={banScope} onChange={(e) => setBanScope(e.target.value as "all" | "ssh" | "web")}>
                <option value="all">{tr("All ports")}</option>
                <option value="ssh">{tr("SSH only")}</option>
                <option value="web">{tr("Web UI only")}</option>
              </Select>
              <button className="btn-secondary" disabled={!banIp.trim() || ban.isPending} onClick={() => ban.mutate()}>{tr("Ban")}</button>
            </div>
          </div>

          <details className="text-sm">
            <summary className="cursor-pointer text-text-300">{tr("Addresses exempted after a login (")}{bans?.loginTrusted.length ?? 0})</summary>
            {bans && bans.loginTrusted.length > 0 ? (
              <DataTable className="mt-2 w-full text-xs">
                <tbody>
                  {bans.loginTrusted.map((b) => (
                    <tr key={b.ip} className="border-b border-surface-700">
                      <td className="px-2 py-1 font-mono text-text-200">{b.ip}</td>
                      <td className="px-2 py-1 text-text-500">{tr("for {{time}}", { time: formatDuration(b.expiresInSec) })}</td>
                      <td className="px-2 py-1 text-right">
                        <button className="text-blue-400 hover:underline" disabled={untrust.isPending} onClick={() => untrust.mutate(b.ip)}>{tr("Remove")}</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </DataTable>
            ) : (
              <p className="mt-2 text-xs text-text-500">{tr("None.")}</p>
            )}
          </details>
        </>
      )}

      <p className="text-xs text-text-500">
        {tr("Locked out anyway? From the server console or SSH:")} <span className="font-mono">sudo virtua firewall unban &lt;ip&gt;</span> or <span className="font-mono">sudo virtua firewall trust &lt;ip&gt;</span>.
      </p>
    </div>
  );
}
