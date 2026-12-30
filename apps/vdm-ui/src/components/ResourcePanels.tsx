import { useState } from "react";
import { tr } from "@/lib/i18n";
import { Select } from "@/components/ui/Select";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "@/api/client";
import { useConfirm, usePrompt } from "@/hooks/useDialog";
import { NumberInput } from "@/components/ui/NumberInput";
import { SearchSelect } from "@/components/ui/SearchSelect";
import type { VdmVmInfo } from "@/types/vdm";
import { cpuLabel, cpuModelsForArch, isVintageCpu, machineChoice, nicModelsForArch } from "./vmHardwareOptions";
import { formatDateTime } from "@/lib/format";

// =============================================================================
//  Config editors + multi-NIC managers + LXC snapshots for the VDM detail panels
//  All wire to the VDM proxy endpoints (which forward to each node's runner).
// =============================================================================

function SavedHint({ saved, error }: { saved: boolean; error?: string }) {
  if (error) return <span className="text-xs text-vdm-danger">{error}</span>;
  if (saved) return <span className="text-xs text-vdm-success">{tr("Saved · restart to apply where needed")}</span>;
  return null;
}

// ── VM config ────────────────────────────────────────────────────────────────
export function VmConfigForm({ node, name, vm }: { node: string; name: string; vm: Record<string, unknown> }) {
  const qc = useQueryClient();
  const [vcpus, setVcpus] = useState<number>(Number(vm.vcpus) || 1);
  const [memoryMb, setMemoryMb] = useState<number>(Number(vm.memoryMb) || 512);
  const [autostart, setAutostart] = useState<boolean>(!!vm.autostart);
  const [qemuAgent, setQemuAgent] = useState<boolean>(!!vm.qemuAgentEnabled);
  const [tpm, setTpm] = useState<boolean>(!!vm.tpmEnabled);
  const arch = typeof vm.arch === "string" ? vm.arch : "x86_64";
  const x86 = arch !== "aarch64";
  const initialMachine = machineChoice(vm.machine);
  const initialCpu = typeof vm.cpuModel === "string" ? vm.cpuModel : "auto";
  const [machine, setMachine] = useState<string>(initialMachine);
  const [cpuModel, setCpuModel] = useState<string>(initialCpu);
  const [periodSpeed, setPeriodSpeed] = useState<boolean>(!!vm.periodSpeed);
  const [err, setErr] = useState("");

  const save = useMutation({
    mutationFn: () => api.put(`/api/vdm/vms/${encodeURIComponent(node)}/${encodeURIComponent(name)}/config`, {
      vcpus, memoryMb, autostart, qemuAgentEnabled: qemuAgent, tpmEnabled: tpm,
      // Sent only when changed: a chipset switch re-addresses every PCI device.
      ...(x86 && (machine === "q35" || machine === "pc") && machine !== initialMachine ? { machine } : {}),
      ...(cpuModel !== initialCpu ? { cpuModel } : {}),
      ...(periodSpeed !== !!vm.periodSpeed ? { periodSpeed } : {}),
    }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["vdm-vm", node, name] }),
    onError: (e: Error) => setErr(e.message),
  });

  return (
    <div className="vdm-card p-4 space-y-3 max-w-md">
      <h3 className="text-xs font-semibold text-vdm-textMuted">{tr("Configuration")}</h3>
      <div className="grid grid-cols-2 gap-3">
        <div><label className="vdm-label">vCPUs</label><NumberInput min={1} value={vcpus} onChange={setVcpus} /></div>
        <div><label className="vdm-label">{tr("Memory (MB)")}</label><NumberInput min={128} step={128} value={memoryMb} onChange={setMemoryMb} /></div>
      </div>
      <div className="grid grid-cols-2 gap-3">
        {x86 && (
          <div><label className="vdm-label">{tr("Machine type")}</label>
            <Select className="vdm-input" value={machine} onChange={(e) => setMachine(e.target.value)}>
              {machine !== "q35" && machine !== "pc" && <option value={machine}>{machine || "—"}</option>}
              <option value="q35">q35 (PCIe)</option>
              <option value="pc">{tr("pc — i440FX (IDE)")}</option>
            </Select>
          </div>
        )}
        <div><label className="vdm-label">{tr("CPU model")}</label>
          <SearchSelect ariaLabel={tr("CPU model")} value={cpuModel}
            options={[...(cpuModelsForArch(arch).includes(cpuModel) ? [] : [cpuModel]), ...cpuModelsForArch(arch)].map((c) => ({ value: c, label: cpuLabel(c) }))}
            onChange={(c) => { setCpuModel(c); if (!isVintageCpu(c)) setPeriodSpeed(false); }} />
        </div>
      </div>
      {x86 && (
        <label className={`flex items-center gap-2 text-sm text-vdm-text ${isVintageCpu(cpuModel) ? "" : "opacity-50"}`}>
          <input type="checkbox" checked={periodSpeed} disabled={!isVintageCpu(cpuModel)} onChange={(e) => setPeriodSpeed(e.target.checked)} /> {" "}{tr("Period speed (emulated, throttled CPU)")}
        </label>
      )}
      {x86 && machine !== initialMachine && (
        <p className="text-xs text-vdm-warning">{tr("Changing the chipset re-addresses every PCI device (applies at next start). q35 has no IDE; Secure Boot needs q35.")}</p>
      )}
      <label className="flex items-center gap-2 text-sm text-vdm-text"><input type="checkbox" checked={autostart} onChange={(e) => setAutostart(e.target.checked)} /> {" "}{tr("Autostart")}</label>
      <label className="flex items-center gap-2 text-sm text-vdm-text"><input type="checkbox" checked={qemuAgent} onChange={(e) => setQemuAgent(e.target.checked)} /> {" "}{tr("QEMU guest agent")}</label>
      <label className="flex items-center gap-2 text-sm text-vdm-text"><input type="checkbox" checked={tpm} onChange={(e) => setTpm(e.target.checked)} /> TPM 2.0</label>
      <div className="flex items-center gap-3">
        <button className="vdm-btn-primary" disabled={save.isPending} onClick={() => { setErr(""); save.mutate(); }}>{save.isPending ? tr("Saving…") : tr("Save")}</button>
        <SavedHint saved={save.isSuccess} error={err || undefined} />
      </div>
    </div>
  );
}

// ── LXC config ───────────────────────────────────────────────────────────────
export function LxcConfigForm({ node, name, ct }: { node: string; name: string; ct: Record<string, unknown> }) {
  const qc = useQueryClient();
  const [cpuCores, setCpuCores] = useState<number>(Number(ct.cpus) || 1);
  const [memoryMb, setMemoryMb] = useState<number>(Number(ct.memoryMb) || 512);
  const currentDiskGb = Number(ct.rootfsSizeGb) || 1;
  const [diskGb, setDiskGb] = useState<number>(Number(ct.rootfsSizeGb) || 8);
  const [autostart, setAutostart] = useState<boolean>(!!ct.autostart);
  const [err, setErr] = useState("");

  const save = useMutation({
    mutationFn: () => api.put(`/api/vdm/lxc/${encodeURIComponent(node)}/${encodeURIComponent(name)}/config`, { cpuCores, memoryMb, diskGb, autostart }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["vdm-lxc", node, name] }),
    onError: (e: Error) => setErr(e.message),
  });

  return (
    <div className="vdm-card p-4 space-y-3 max-w-md">
      <h3 className="text-xs font-semibold text-vdm-textMuted">{tr("Configuration")}</h3>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div><label className="vdm-label">CPUs</label><NumberInput min={1} value={cpuCores} onChange={setCpuCores} /></div>
        <div><label className="vdm-label">{tr("Memory (MB)")}</label><NumberInput min={64} step={64} value={memoryMb} onChange={setMemoryMb} /></div>
        <div><label className="vdm-label">{tr("Disk (GB)")}</label><NumberInput min={currentDiskGb} value={diskGb} onChange={setDiskGb} /></div>
      </div>
      <p className="text-xs text-vdm-textMuted/70">{tr("Disk can only be expanded, not shrunk.")}</p>
      <label className="flex items-center gap-2 text-sm text-vdm-text"><input type="checkbox" checked={autostart} onChange={(e) => setAutostart(e.target.checked)} /> {" "}{tr("Autostart")}</label>
      <div className="flex items-center gap-3">
        <button className="vdm-btn-primary" disabled={save.isPending} onClick={() => { setErr(""); save.mutate(); }}>{save.isPending ? tr("Saving…") : tr("Save")}</button>
        <SavedHint saved={save.isSuccess} error={err || undefined} />
      </div>
    </div>
  );
}

// ── Docker config (full edit → recreate) ─────────────────────────────────
export function DockerConfigForm({ node, id, ct }: { node: string; id: string; ct: Record<string, unknown> }) {
  const qc = useQueryClient();
  const [restartPolicy, setRestartPolicy] = useState<string>(String(ct.restartPolicy ?? "unless-stopped"));
  const [image, setImage] = useState<string>(String(ct.image ?? ""));
  const [command, setCommand] = useState<string>(String(ct.command ?? ""));
  const [memoryMb, setMemoryMb] = useState<number>(0);
  const [cpuLimit, setCpuLimit] = useState<number>(0);
  const [privileged, setPrivileged] = useState<boolean>(Boolean(ct.privileged));
  const { confirm, dialog: confirmDialog } = useConfirm();
  const [err, setErr] = useState("");

  const save = useMutation({
    mutationFn: () => api.put(`/api/vdm/docker/${encodeURIComponent(node)}/${encodeURIComponent(id)}/recreate`, {
      restartPolicy,
      ...(image ? { image } : {}),
      ...(command ? { command } : {}),
      ...(memoryMb ? { memoryMb } : {}),
      ...(cpuLimit ? { cpuLimit } : {}),
      privileged,
    }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["vdm-docker", node, id] }),
    onError: (e: Error) => setErr(e.message),
  });

  return (
    <div className="vdm-card p-4 space-y-3 max-w-md">
      <h3 className="text-xs font-semibold text-vdm-textMuted">{tr("Edit the container (recreates it)")}</h3>
      <p className="text-xs text-vdm-warning bg-vdm-warning/10 border border-vdm-warning/30 rounded px-3 py-2">
        {tr("Editing recreates the container (stop + remove + recreate). Volumes are kept; files written outside a volume are lost.")}
      </p>
      <div>
        <label className="vdm-label">{tr("Image")}</label>
        <input className="vdm-input font-mono" value={image} onChange={(e) => setImage(e.target.value)} />
      </div>
      <div>
        <label className="vdm-label">{tr("Command (optional)")}</label>
        <input className="vdm-input font-mono" value={command} onChange={(e) => setCommand(e.target.value)} />
      </div>
      <div>
        <label className="vdm-label">{tr("Restart policy")}</label>
        <Select className="vdm-input" value={restartPolicy} onChange={(e) => setRestartPolicy(e.target.value)}>
          {["no", "unless-stopped", "always", "on-failure"].map((p) => <option key={p} value={p}>{p}</option>)}
        </Select>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div><label className="vdm-label">{tr("CPU limit (0 = keep)")}</label><NumberInput min={0} value={cpuLimit} onChange={setCpuLimit} /></div>
        <div><label className="vdm-label">{tr("Memory MB (0 = keep)")}</label><NumberInput min={0} value={memoryMb} onChange={setMemoryMb} /></div>
      </div>
      <label className="flex items-center gap-2 cursor-pointer">
        <input type="checkbox" className="accent-vdm-accent" checked={privileged} onChange={(e) => setPrivileged(e.target.checked)} />
        <span className="text-sm text-vdm-text">{tr("Privileged mode")}</span>
      </label>
      <div className="flex items-center gap-3">
        <button className="vdm-btn-primary" disabled={save.isPending} onClick={async () => {
          if (!(await confirm({ title: tr("Recreate this container?"), message: tr("It is stopped, removed and created again with these settings. Files it wrote outside a volume are lost."), confirmLabel: tr("Recreate"), tone: "warning" }))) return;
          setErr("");
          save.mutate();
        }}>{save.isPending ? tr("Recreating…") : tr("Save and recreate")}</button>
        <SavedHint saved={save.isSuccess} error={err || undefined} />
      </div>
      {confirmDialog}
    </div>
  );
}

// ── Docker exec ───────────────────────────────────────────────────────────
export function DockerExec({ node, id }: { node: string; id: string }) {
  const [command, setCommand] = useState("");
  const [output, setOutput] = useState("");
  const [err, setErr] = useState("");
  const run = useMutation({
    mutationFn: () => api.post<{ stdout: string; stderr: string }>(`/api/vdm/docker/${encodeURIComponent(node)}/${encodeURIComponent(id)}/exec`, { command }),
    onSuccess: (res) => { setOutput([res.stdout, res.stderr].filter(Boolean).join("\n")); setErr(""); },
    onError: (e: Error) => setErr(e.message),
  });
  return (
    <div className="vdm-card p-4 space-y-3 max-w-2xl">
      <h3 className="text-xs font-semibold text-vdm-textMuted">{tr("Execute")}</h3>
      <div className="flex gap-2">
        <input className="vdm-input font-mono flex-1" placeholder={tr("e.g. ls -la /app")} value={command} onChange={(e) => setCommand(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && command.trim() && !run.isPending) run.mutate(); }} />
        <button className="vdm-btn-primary" disabled={run.isPending || !command.trim()} onClick={() => run.mutate()}>{run.isPending ? tr("Running…") : tr("Run")}</button>
      </div>
      {err && <p className="text-xs text-vdm-danger">{err}</p>}
      {output && <pre className="bg-surface-950 rounded-lg p-3 text-xs font-mono text-vdm-textMuted overflow-auto max-h-72 whitespace-pre-wrap break-all">{output}</pre>}
    </div>
  );
}

/**
 * Bridge list of a network card form. The lists arrive after the form: the value
 * it started with (or one the node does not list) must be the one displayed.
 */
function useBridgeChoice(bridges: Array<{ name: string }>, current: string | undefined, fallback: string) {
  const [picked, setPicked] = useState<string | null>(null);
  const names = bridges.map((b) => b.name);
  const value = picked ?? current ?? names[0] ?? fallback;
  return { value, setValue: setPicked, options: names.includes(value) ? names : [value, ...names] };
}

// ── LXC multi-NIC ─────────────────────────────────────────────────────────
interface LxcNic { index: number; primary?: boolean; type: string; link: string; hwaddr?: string; ipv4?: string; ipv4Gateway?: string; }

export function LxcNetworks({ node, name }: { node: string; name: string }) {
  const qc = useQueryClient();
  const base = `/api/vdm/lxc/${encodeURIComponent(node)}/${encodeURIComponent(name)}/networks`;
  const nics = useQuery<LxcNic[]>({ queryKey: ["vdm-lxc-nics", node, name], queryFn: () => api.get(base) });
  const bridges = useQuery<Array<{ name: string }>>({ queryKey: ["vdm-node-bridges", node], queryFn: () => api.get(`/api/vdm/nodes/${encodeURIComponent(node)}/bridges`) });
  const [adding, setAdding] = useState(false);
  const [editIndex, setEditIndex] = useState<number | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ["vdm-lxc-nics", node, name] });
  const remove = useMutation({ mutationFn: (i: number) => api.delete(`${base}/${i}`), onSuccess: refresh });
  const { confirm, dialog: confirmDialog } = useConfirm();

  return (
    <div className="space-y-3 max-w-2xl">
      <p className="text-xs text-vdm-textMuted bg-vdm-warning/10 border border-vdm-warning/30 rounded px-3 py-2">
        {tr("Network changes take effect after the container is restarted.")}
      </p>
      {(nics.data ?? []).map((nic) => editIndex === nic.index ? (
        <LxcNicForm key={nic.index} base={base} bridges={bridges.data ?? []} nic={nic} onDone={() => { setEditIndex(null); refresh(); }} onCancel={() => setEditIndex(null)} />
      ) : (
        <NicCard key={nic.index} title={`eth${nic.index}`} primary={!!nic.primary || nic.index === 0}
          rows={[[tr("Bridge"), nic.link], ["MAC", nic.hwaddr || "—"], ["IP", nic.ipv4 || "DHCP"], ...(nic.ipv4Gateway ? [[tr("Gateway"), nic.ipv4Gateway] as [string, string]] : [])]}
          onEdit={() => setEditIndex(nic.index)} onDelete={async () => {
            if (await confirm({ title: tr("Remove eth{{index}}?", { index: nic.index }), message: tr("The container {{name}} loses its network card on {{link}} at its next start.", { name, link: nic.link }), confirmLabel: tr("Remove") })) remove.mutate(nic.index);
          }} deleting={remove.isPending} />
      ))}
      {remove.error && <p className="text-xs text-vdm-danger">{(remove.error as Error).message}</p>}
      {adding
        ? <LxcNicForm base={base} bridges={bridges.data ?? []} onDone={() => { setAdding(false); refresh(); }} onCancel={() => setAdding(false)} />
        : <button className="vdm-btn-ghost" onClick={() => setAdding(true)}>{tr("+ Add network card")}</button>}
      {confirmDialog}
    </div>
  );
}

function LxcNicForm({ base, bridges, nic, onDone, onCancel }: {
  base: string; bridges: Array<{ name: string }>; nic?: LxcNic; onDone: () => void; onCancel: () => void;
}) {
  const editing = !!nic;
  const { value: bridge, setValue: setBridge, options: bridgeOptions } = useBridgeChoice(bridges, nic?.link || undefined, "lxcbr0");
  const [mac, setMac] = useState(nic?.hwaddr || "");
  const [mode, setMode] = useState<"dhcp" | "static">(nic?.ipv4 ? "static" : "dhcp");
  const [ip, setIp] = useState(nic?.ipv4 || "");
  const [gw, setGw] = useState(nic?.ipv4Gateway || "");
  const save = useMutation({
    mutationFn: () => {
      const body = { bridge, macAddress: mac || undefined, ipv4: mode === "dhcp" ? "dhcp" : ip || undefined, ipv4Gateway: mode === "dhcp" ? "" : gw || undefined };
      return editing ? api.put(`${base}/${nic!.index}`, body) : api.post(base, body);
    },
    onSuccess: onDone,
  });
  return (
    <div className="vdm-card p-4 space-y-3 border border-vdm-accent/40">
      <h4 className="text-sm font-semibold text-vdm-text">{editing ? tr("Edit eth{{index}}", { index: nic!.index }) : tr("Add network card")}</h4>
      <div className="grid grid-cols-2 gap-3">
        <div><label className="vdm-label">{tr("Bridge")}</label>
          <Select className="vdm-input" value={bridge} onChange={(e) => setBridge(e.target.value)}>
            {bridgeOptions.map((b) => <option key={b} value={b}>{b}</option>)}
          </Select>
        </div>
        <div><label className="vdm-label">MAC</label><input className="vdm-input font-mono" value={mac} onChange={(e) => setMac(e.target.value.toLowerCase())} placeholder="auto" /></div>
        <div><label className="vdm-label">{tr("Mode")}</label>
          <Select className="vdm-input" value={mode} onChange={(e) => setMode(e.target.value as "dhcp" | "static")}><option value="dhcp">DHCP</option><option value="static">{tr("Static")}</option></Select>
        </div>
        <div><label className="vdm-label">IP (CIDR)</label><input className="vdm-input font-mono" value={ip} onChange={(e) => setIp(e.target.value)} placeholder="192.168.1.50/24" disabled={mode === "dhcp"} /></div>
        <div className="col-span-2"><label className="vdm-label">{tr("Gateway")}</label><input className="vdm-input font-mono" value={gw} onChange={(e) => setGw(e.target.value)} placeholder="192.168.1.1" disabled={mode === "dhcp"} /></div>
      </div>
      {save.error && <p className="text-xs text-vdm-danger">{(save.error as Error).message}</p>}
      <div className="flex gap-2"><button className="vdm-btn-primary" disabled={save.isPending} onClick={() => save.mutate()}>{editing ? tr("Save") : tr("Add")}</button><button className="vdm-btn-ghost" onClick={onCancel}>{tr("Cancel")}</button></div>
    </div>
  );
}

// ── Docker multi-NIC ───────────────────────────────────────────────────────
interface DockerNic { network: string; primary: boolean; ipAddress?: string; ipPrefixLen?: number; gateway?: string; macAddress?: string; }

export function DockerNetworks({ node, id }: { node: string; id: string }) {
  const qc = useQueryClient();
  const base = `/api/vdm/docker/${encodeURIComponent(node)}/${encodeURIComponent(id)}/networks`;
  const nics = useQuery<DockerNic[]>({ queryKey: ["vdm-docker-nics", node, id], queryFn: () => api.get(base) });
  const allNets = useQuery<Array<{ name: string }>>({ queryKey: ["vdm-node-dnets", node], queryFn: () => api.get(`/api/vdm/nodes/${encodeURIComponent(node)}/docker-networks`) });
  const [adding, setAdding] = useState(false);
  const [network, setNetwork] = useState("");
  const [ipv4, setIpv4] = useState("");
  const refresh = () => qc.invalidateQueries({ queryKey: ["vdm-docker-nics", node, id] });
  const connect = useMutation({ mutationFn: () => api.post(base, { network, ...(ipv4 ? { ipv4 } : {}) }), onSuccess: () => { setAdding(false); setNetwork(""); setIpv4(""); refresh(); } });
  const { confirm, dialog: confirmDialog } = useConfirm();
  const disconnect = useMutation({ mutationFn: (n: string) => api.delete(`${base}/${encodeURIComponent(n)}`), onSuccess: refresh });

  const attached = new Set((nics.data ?? []).map((n) => n.network));
  const available = (allNets.data ?? []).map((n) => n.name).filter((n) => !attached.has(n) && n !== "host" && n !== "none");
  const canDelete = (nics.data ?? []).length > 1;

  return (
    <div className="space-y-3 max-w-2xl">
      {(nics.data ?? []).map((nic) => (
        <NicCard key={nic.network} title={nic.network} primary={nic.primary || !canDelete}
          rows={[["IP", nic.ipAddress ? `${nic.ipAddress}${nic.ipPrefixLen ? `/${nic.ipPrefixLen}` : ""}` : "—"], [tr("Gateway"), nic.gateway || "—"], ["MAC", nic.macAddress || "—"]]}
          onDelete={async () => {
            if (await confirm({ title: tr("Disconnect from {{network}}?", { network: nic.network }), message: tr("The container leaves this network at once; its connections through it are cut."), confirmLabel: tr("Disconnect") })) disconnect.mutate(nic.network);
          }} deleting={disconnect.isPending} />
      ))}
      {disconnect.error && <p className="text-xs text-vdm-danger">{(disconnect.error as Error).message}</p>}
      {adding ? (
        <div className="vdm-card p-4 space-y-3 border border-vdm-accent/40">
          <h4 className="text-sm font-semibold text-vdm-text">{tr("Connect to a network")}</h4>
          <div className="grid grid-cols-2 gap-3">
            <div><label className="vdm-label">{tr("Network")}</label>
              <Select className="vdm-input" value={network} onChange={(e) => setNetwork(e.target.value)}><option value="">{tr("Choose…")}</option>{available.map((n) => <option key={n} value={n}>{n}</option>)}</Select>
            </div>
            <div><label className="vdm-label">{tr("IPv4 (optional)")}</label><input className="vdm-input font-mono" value={ipv4} onChange={(e) => setIpv4(e.target.value)} placeholder="172.20.0.10" /></div>
          </div>
          {connect.error && <p className="text-xs text-vdm-danger">{(connect.error as Error).message}</p>}
          <div className="flex gap-2"><button className="vdm-btn-primary" disabled={connect.isPending || !network} onClick={() => connect.mutate()}>{tr("Connect")}</button><button className="vdm-btn-ghost" onClick={() => setAdding(false)}>{tr("Cancel")}</button></div>
        </div>
      ) : (
        <button className="vdm-btn-ghost" disabled={available.length === 0} onClick={() => setAdding(true)}>{tr("+ Connect to a network")}</button>
      )}
      {confirmDialog}
    </div>
  );
}

// ── Shared NIC card ──────────────────────────────────────────────────────────
function NicCard({ title, primary, rows, onEdit, onDelete, deleting }: {
  title: string; primary: boolean; rows: [string, string][]; onEdit?: () => void; onDelete: () => void; deleting?: boolean;
}) {
  return (
    <div className="vdm-card p-4">
      <div className="flex items-center justify-between mb-2">
        <div className="flex items-center gap-2">
          <span className="text-sm font-semibold text-vdm-text">{title}</span>
          {primary && <span className="pill-blue text-2xs">primary</span>}
        </div>
        <div className="flex items-center gap-2">
          {onEdit && <button className="vdm-btn-ghost text-xs" onClick={onEdit}>{tr("Edit")}</button>}
          <button className="vdm-btn-danger text-xs disabled:opacity-30 disabled:cursor-not-allowed" disabled={primary || deleting}
            title={primary ? tr("The primary card cannot be removed") : undefined} onClick={onDelete}>{tr("Delete")}</button>
        </div>
      </div>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs">
        {rows.map(([k, v]) => (<div key={k} className="contents"><dt className="text-vdm-textMuted">{k}</dt><dd className="font-mono text-vdm-text text-right truncate">{v}</dd></div>))}
      </dl>
    </div>
  );
}

// ── LXC snapshots ──────────────────────────────────────────────────────────
interface VdmSnap { name: string; createdAt: string; description?: string }
export function LxcSnapshots({ node, name }: { node: string; name: string }) {
  const qc = useQueryClient();
  const base = `/api/vdm/lxc/${encodeURIComponent(node)}/${encodeURIComponent(name)}`;
  const snaps = useQuery<VdmSnap[]>({ queryKey: ["vdm-lxc-snaps", node, name], queryFn: () => api.get(`${base}/snapshots`) });
  const refresh = () => qc.invalidateQueries({ queryKey: ["vdm-lxc-snaps", node, name] });
  const create = useMutation({ mutationFn: (snapName: string) => api.post(`${base}/snapshot`, { snapName }), onSuccess: refresh });
  const rollback = useMutation({ mutationFn: (s: string) => api.post(`${base}/snapshot/${encodeURIComponent(s)}/rollback`) });
  const del = useMutation({ mutationFn: (s: string) => api.delete(`${base}/snapshot/${encodeURIComponent(s)}`), onSuccess: refresh });
  const { confirm, dialog: confirmDialog } = useConfirm();
  const { prompt, dialog: promptDialog } = usePrompt();
  const busy = create.isPending || rollback.isPending || del.isPending;

  return (
    <div className="space-y-3">
      <div className="flex justify-end">
        <button className="vdm-btn-primary" disabled={busy} onClick={async () => { const n = await prompt({ title: tr("New snapshot"), label: tr("Snapshot name"), placeholder: "snapshot-name" }); if (n) create.mutate(n); }}>{create.isPending ? tr("Creating…") : tr("+ New snapshot")}</button>
      </div>
      <div className="vdm-card divide-y divide-vdm-border/50">
        {(snaps.data ?? []).length === 0 ? (
          <p className="px-4 py-6 text-sm text-vdm-textMuted text-center">{snaps.isLoading ? tr("Loading…") : snaps.error?.message ?? tr("No snapshots")}</p>
        ) : (snaps.data ?? []).map((s) => (
          <div key={s.name} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
            <span className="font-mono text-sm text-vdm-text flex-1 basis-full sm:basis-0 break-all">{s.name}</span>
            <span className="text-xs text-vdm-textMuted basis-full sm:basis-auto">{formatDateTime(s.createdAt)}</span>
            <button className="vdm-btn-warning text-xs" disabled={busy} onClick={async () => { if (await confirm({ title: tr("Rollback to {{name}}?", { name: s.name }), message: tr("The container state will be reverted to this snapshot."), confirmLabel: tr("Rollback"), tone: "warning" })) rollback.mutate(s.name); }}>{tr("Rollback")}</button>
            <button className="vdm-btn-danger text-xs" disabled={busy} onClick={async () => { if (await confirm({ title: tr("Delete snapshot {{name}}?", { name: s.name }), message: tr("This snapshot will be permanently removed."), confirmLabel: tr("Delete") })) del.mutate(s.name); }}>{tr("Delete")}</button>
          </div>
        ))}
      </div>
      {confirmDialog}
      {promptDialog}
    </div>
  );
}

// ── VM hardware (disks / NICs / ISO drive) ──────────────────────────────────
// The VDM panel used to expose only vCPU/RAM/flags for a VM: disks, network
// cards and the ISO drive could be edited from the single-node panel but not
// from the datacenter view. These call the /disk, /network and /iso relays.

function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = n, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return `${v.toFixed(v >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
}

/** qemu_info returns the CD drive alongside the data disks; only the latter
 *  can be resized or detached. */
function isCdrom(disk: { deviceType?: string }): boolean {
  return disk.deviceType === "cdrom";
}

export function VmHardwarePanel({ node, name, vm }: { node: string; name: string; vm: VdmVmInfo }) {
  const qc = useQueryClient();
  const base = `/api/vdm/vms/${encodeURIComponent(node)}/${encodeURIComponent(name)}`;
  const { confirm, dialog: confirmDialog } = useConfirm();
  const { prompt, dialog: promptDialog } = usePrompt();
  const [addDisk, setAddDisk] = useState(false);
  const [addNic, setAddNic] = useState(false);
  const [editNic, setEditNic] = useState<string | null>(null);
  const [err, setErr] = useState("");

  const refresh = () => qc.invalidateQueries({ queryKey: ["vdm-vm", node, name] });
  const fail = (e: Error) => setErr(e.message);

  const pools = useQuery<Array<{ name: string; type?: string }>>({
    queryKey: ["vdm-node-pools", node], queryFn: () => api.get(`/api/vdm/nodes/${encodeURIComponent(node)}/storage`),
  });
  const bridges = useQuery<Array<{ name: string }>>({
    queryKey: ["vdm-node-bridges", node], queryFn: () => api.get(`/api/vdm/nodes/${encodeURIComponent(node)}/bridges`),
  });
  const isos = useQuery<Array<{ filename: string; nodeName: string; sizeBytes: number; type?: string }>>({
    queryKey: ["vdm-isos"], queryFn: () => api.get("/api/vdm/isos"),
  });

  const detachDisk = useMutation({
    mutationFn: (device: string) => api.post(`${base}/disk/detach`, { device }),
    onSuccess: refresh, onError: fail,
  });
  const resizeDisk = useMutation({
    mutationFn: (p: { device: string; sizeGb: number }) => api.post(`${base}/disk/resize`, p),
    onSuccess: refresh, onError: fail,
  });
  const detachNic = useMutation({
    mutationFn: (mac: string) => api.delete(`${base}/network/${encodeURIComponent(mac)}`),
    onSuccess: refresh, onError: fail,
  });
  const attachIso = useMutation({
    mutationFn: (isoFile: string) => api.post(`${base}/iso/attach`, { isoFile }),
    onSuccess: refresh, onError: fail,
  });
  const ejectIso = useMutation({
    mutationFn: () => api.post(`${base}/iso/eject`),
    onSuccess: refresh, onError: fail,
  });
  // Floppy drive A:. When the running VM has no drive yet, the node adds it to
  // the definition and answers pendingRestart (no floppy controller hot-plug).
  const [floppyNote, setFloppyNote] = useState("");
  const onFloppyDone = (res: unknown) => {
    const r = (res ?? {}) as { pendingRestart?: boolean; message?: string };
    setFloppyNote(r.pendingRestart ? (r.message ?? tr("Applies after the next full stop and start.")) : "");
    refresh();
  };
  const attachFloppy = useMutation({
    mutationFn: (floppyFile: string) => api.post(`${base}/floppy/attach`, { floppyFile, readonly: true }),
    onSuccess: onFloppyDone, onError: fail,
  });
  const ejectFloppy = useMutation({
    mutationFn: (remove: boolean) => api.post(`${base}/floppy/eject`, { remove }),
    onSuccess: onFloppyDone, onError: fail,
  });

  const disks = (vm.disks ?? []).filter((d) => !isCdrom(d));
  const nics = vm.networks ?? [];
  const nodeIsos = (isos.data ?? []).filter((i) => i.nodeName === node && i.type !== "floppy");
  const nodeFloppies = (isos.data ?? []).filter((i) => i.nodeName === node && i.type === "floppy");
  // ARM (virt), POWER, s390x have no floppy controller.
  const floppyCapable = !vm.arch || vm.arch === "x86_64" || vm.arch === "i686";
  const running = vm.state === "running";

  return (
    <div className="space-y-5 max-w-3xl">
      {err && <p className="text-xs text-vdm-danger bg-vdm-danger/10 border border-vdm-danger/30 rounded px-3 py-2">{err}</p>}
      <p className="text-xs text-vdm-textMuted bg-vdm-warning/10 border border-vdm-warning/30 rounded px-3 py-2">
        {tr("Hardware changes apply to the VM definition. Attach/detach on a running VM may require a restart to be visible in the guest.")}
      </p>

      {/* ── ISO drive ── */}
      <section className="space-y-2">
        <h3 className="text-xs font-semibold text-vdm-textMuted">{tr("CD/DVD drive")}</h3>
        <div className="vdm-card p-4 space-y-3">
          <div className="flex items-center justify-between gap-3">
            <span className="text-sm font-mono text-vdm-text truncate">{vm.mountedIso || tr("No disc")}</span>
            {vm.mountedIso && (
              <button className="vdm-btn-danger text-xs" disabled={ejectIso.isPending} onClick={() => { setErr(""); ejectIso.mutate(); }}>
                {ejectIso.isPending ? tr("Ejecting…") : tr("Eject")}
              </button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <SearchSelect ariaLabel={tr("Insert an ISO")} className="flex-1" value="" disabled={attachIso.isPending}
              placeholder={nodeIsos.length ? tr("Insert an ISO…") : tr("No ISO available on this node")}
              options={nodeIsos.map((i) => ({ value: i.filename, label: `${i.filename} (${formatBytes(i.sizeBytes)})` }))}
              onChange={(filename) => { if (filename) { setErr(""); attachIso.mutate(filename); } }} />
          </div>
        </div>
      </section>

      {/* ── Floppy drive A: (x86 only) ── */}
      {floppyCapable && (
        <section className="space-y-2">
          <h3 className="text-xs font-semibold text-vdm-textMuted">{tr("Floppy drive (A:)")}</h3>
          <div className="vdm-card p-4 space-y-3">
            <div className="flex items-center justify-between gap-3">
              <span className="text-sm font-mono text-vdm-text truncate">
                {vm.mountedFloppy || (vm.floppyDrive ? tr("Empty drive") : tr("No floppy drive"))}
              </span>
              <div className="flex gap-2">
                {vm.mountedFloppy && (
                  <button className="vdm-btn-danger text-xs" disabled={ejectFloppy.isPending} onClick={() => { setErr(""); ejectFloppy.mutate(false); }}>
                    {ejectFloppy.isPending ? tr("Ejecting…") : tr("Eject")}
                  </button>
                )}
                {vm.floppyDrive && (
                  <button className="vdm-btn-ghost text-xs" disabled={ejectFloppy.isPending} onClick={async () => {
                    if (await confirm({ title: tr("Remove drive A:?"), message: tr("The floppy drive is removed from the VM definition. The image file is kept in the library."), confirmLabel: tr("Remove") })) {
                      setErr(""); ejectFloppy.mutate(true);
                    }
                  }}>{tr("Remove drive")}</button>
                )}
              </div>
            </div>
            <SearchSelect ariaLabel={tr("Insert a floppy")} value="" disabled={attachFloppy.isPending}
              placeholder={nodeFloppies.length ? tr("Insert a floppy image (write-protected)…") : tr("No floppy image on this node")}
              options={nodeFloppies.map((i) => ({ value: i.filename, label: `${i.filename} (${formatBytes(i.sizeBytes)})` }))}
              onChange={(filename) => { if (filename) { setErr(""); attachFloppy.mutate(filename); } }} />
            {floppyNote && <p className="text-xs text-vdm-warning">{floppyNote}</p>}
          </div>
        </section>
      )}

      {/* ── Disks ── */}
      <section className="space-y-2">
        <h3 className="text-xs font-semibold text-vdm-textMuted">{tr("Disks")}</h3>
        {disks.length === 0 && <p className="text-sm text-vdm-textMuted italic">{tr("No disk attached.")}</p>}
        {disks.map((d) => (
          <NicCard
            key={d.device}
            title={d.device}
            primary={false}
            rows={[[tr("Size"), formatBytes(d.sizeBytes)], [tr("Format"), d.format || "—"], [tr("Bus"), d.bus || "—"], [tr("Path"), d.source || "—"], [tr("Mode"), d.readonly ? tr("Read-only") : tr("Read and write")]]}
            onEdit={async () => {
              const currentGb = Math.max(1, Math.round(d.sizeBytes / 1024 ** 3));
              const v = await prompt({ title: tr("Resize {{device}}", { device: d.device }), label: tr("New size in GB (current: {{currentGb}} GB — growing only)", { currentGb }), placeholder: String(currentGb + 10) });
              const sizeGb = Number(v);
              if (!v) return;
              if (!Number.isInteger(sizeGb) || sizeGb * 1024 ** 3 <= d.sizeBytes) { setErr(tr("{{device}}: the new size must be a whole number of GB above {{size}}", { device: d.device, size: formatBytes(d.sizeBytes) })); return; }
              setErr("");
              resizeDisk.mutate({ device: d.device, sizeGb });
            }}
            onDelete={async () => {
              if (await confirm({ title: tr("Detach {{device}}?", { device: d.device }), message: tr("The disk is removed from the VM. Its image file is kept on the storage pool."), confirmLabel: tr("Detach") })) {
                setErr("");
                detachDisk.mutate(d.device);
              }
            }}
            deleting={detachDisk.isPending}
          />
        ))}
        {addDisk
          ? <AttachDiskForm base={base} pools={pools.data ?? []} onDone={() => { setAddDisk(false); refresh(); }} onCancel={() => setAddDisk(false)} />
          : <button className="vdm-btn-ghost" onClick={() => { setErr(""); setAddDisk(true); }}>{tr("+ Add disk")}</button>}
      </section>

      {/* ── Network cards ── */}
      <section className="space-y-2">
        <h3 className="text-xs font-semibold text-vdm-textMuted">{tr("Network cards")}</h3>
        {nics.length === 0 && <p className="text-sm text-vdm-textMuted italic">{tr("No network card.")}</p>}
        {nics.map((n, i) => editNic === n.mac ? (
          <VmNicForm key={n.mac} base={base} bridges={bridges.data ?? []} nic={n} arch={vm.arch} onDone={() => { setEditNic(null); refresh(); }} onCancel={() => setEditNic(null)} />
        ) : (
          <NicCard
            key={n.mac}
            title={`net${i}`}
            primary={false}
            rows={[[tr("Bridge"), n.source || "—"], ["MAC", n.mac], [tr("Model"), n.model || "virtio"]]}
            onEdit={() => { setErr(""); setEditNic(n.mac); }}
            onDelete={async () => {
              if (await confirm({ title: tr("Detach {{mac}}?", { mac: n.mac }), message: running ? tr("The VM is running; the guest will lose this interface.") : tr("This network card will be removed from the VM."), confirmLabel: tr("Detach") })) {
                setErr("");
                detachNic.mutate(n.mac);
              }
            }}
            deleting={detachNic.isPending}
          />
        ))}
        {addNic
          ? <VmNicForm base={base} bridges={bridges.data ?? []} arch={vm.arch} onDone={() => { setAddNic(false); refresh(); }} onCancel={() => setAddNic(false)} />
          : <button className="vdm-btn-ghost" onClick={() => { setErr(""); setAddNic(true); }}>{tr("+ Add network card")}</button>}
      </section>

      {confirmDialog}
      {promptDialog}
    </div>
  );
}

function AttachDiskForm({ base, pools, onDone, onCancel }: {
  base: string; pools: Array<{ name: string; type?: string }>; onDone: () => void; onCancel: () => void;
}) {
  const [sizeGb, setSizeGb] = useState(10);
  const [bus, setBus] = useState<"virtio" | "sata" | "scsi" | "ide">("virtio");
  const [format, setFormat] = useState<"qcow2" | "raw">("qcow2");
  const [pickedPool, setStoragePool] = useState("");
  // The pools may arrive after the form: what is sent is what the list shows.
  const storagePool = pools.some((p) => p.name === pickedPool) ? pickedPool : pools[0]?.name ?? "";
  const save = useMutation({
    mutationFn: () => api.post(`${base}/disk/attach`, { sizeGb, bus, format, ...(storagePool ? { storagePool } : {}) }),
    onSuccess: onDone,
  });
  return (
    <div className="vdm-card p-4 space-y-3 border border-vdm-accent/40">
      <h4 className="text-sm font-semibold text-vdm-text">{tr("Add disk")}</h4>
      <div className="grid grid-cols-2 gap-3">
        <div><label className="vdm-label">{tr("Size (GB)")}</label><NumberInput min={1} value={sizeGb} onChange={setSizeGb} /></div>
        <div><label className="vdm-label">{tr("Storage pool")}</label>
          <Select className="vdm-input" value={storagePool} onChange={(e) => setStoragePool(e.target.value)}>
            {pools.length === 0 && <option value="">default</option>}
            {pools.map((p) => <option key={p.name} value={p.name}>{p.name}{p.type ? ` (${p.type})` : ""}</option>)}
          </Select>
        </div>
        <div><label className="vdm-label">{tr("Bus")}</label>
          <Select className="vdm-input" value={bus} onChange={(e) => setBus(e.target.value as typeof bus)}>
            {(["virtio", "sata", "scsi", "ide"] as const).map((b) => <option key={b} value={b}>{b}</option>)}
          </Select>
        </div>
        <div><label className="vdm-label">{tr("Format")}</label>
          <Select className="vdm-input" value={format} onChange={(e) => setFormat(e.target.value as typeof format)}>
            {(["qcow2", "raw"] as const).map((f) => <option key={f} value={f}>{f}</option>)}
          </Select>
        </div>
      </div>
      {save.error && <p className="text-xs text-vdm-danger">{(save.error as Error).message}</p>}
      <div className="flex gap-2 justify-end">
        <button className="vdm-btn-ghost" onClick={onCancel}>{tr("Cancel")}</button>
        <button className="vdm-btn-primary" disabled={save.isPending} onClick={() => save.mutate()}>{save.isPending ? tr("Attaching…") : tr("Attach")}</button>
      </div>
    </div>
  );
}

function VmNicForm({ base, bridges, nic, arch, onDone, onCancel }: {
  base: string; bridges: Array<{ name: string }>; nic?: { mac: string; source: string; model: string }; arch?: string;
  onDone: () => void; onCancel: () => void;
}) {
  const editing = !!nic;
  const { value: bridge, setValue: setBridge, options: bridgeOptions } = useBridgeChoice(bridges, nic?.source || undefined, "vmbr0");
  const [model, setModel] = useState<string>(nic?.model || "virtio");
  const [mac, setMac] = useState(editing ? nic!.mac : "");
  const save = useMutation({
    mutationFn: () => {
      const macValue = mac.trim();
      if (editing) return api.put(`${base}/network/${encodeURIComponent(nic!.mac)}`, { bridge, model, ...(macValue && macValue !== nic!.mac ? { mac: macValue } : {}) });
      return api.post(`${base}/network/attach`, { bridge, model, ...(macValue ? { mac: macValue } : {}) });
    },
    onSuccess: onDone,
  });
  return (
    <div className="vdm-card p-4 space-y-3 border border-vdm-accent/40">
      <h4 className="text-sm font-semibold text-vdm-text">{editing ? tr("Edit {{mac}}", { mac: nic!.mac }) : tr("Add network card")}</h4>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div><label className="vdm-label">{tr("Bridge")}</label>
          <Select className="vdm-input" value={bridge} onChange={(e) => setBridge(e.target.value)}>
            {bridgeOptions.map((b) => <option key={b} value={b}>{b}</option>)}
          </Select>
        </div>
        <div><label className="vdm-label">{tr("Model")}</label>
          <Select className="vdm-input" value={model} onChange={(e) => setModel(e.target.value)}>
            {nicModelsForArch(arch).map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
          </Select>
        </div>
        <div><label className="vdm-label">MAC {editing ? "" : tr("(optional)")}</label>
          <input className="vdm-input font-mono" placeholder="aa:bb:cc:dd:ee:ff" value={mac} onChange={(e) => setMac(e.target.value)} />
        </div>
      </div>
      {save.error && <p className="text-xs text-vdm-danger">{(save.error as Error).message}</p>}
      <div className="flex gap-2 justify-end">
        <button className="vdm-btn-ghost" onClick={onCancel}>{tr("Cancel")}</button>
        <button className="vdm-btn-primary" disabled={save.isPending} onClick={() => save.mutate()}>{save.isPending ? tr("Saving…") : editing ? tr("Save") : tr("Attach")}</button>
      </div>
    </div>
  );
}
