import { useEffect, useState } from "react";
import { tr } from "@/lib/i18n";
import { Select } from "@/components/ui/Select";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { api } from "@/api/client";
import type { VdmNode, VdmSharedStorage, VdmNodePool } from "@/types/vdm";
import { Modal } from "@/components/ui/Dialogs";
import { NumberInput } from "@/components/ui/NumberInput";
import { SearchSelect } from "@/components/ui/SearchSelect";
import { parsePorts } from "@/lib/ports";
import { cpuLabel, cpuModelsForArch, isVintageCpu, nicModelsForArch } from "./vmHardwareOptions";

type CreateType = "vm" | "lxc" | "docker";

interface PoolEntry { name: string }
interface IsoEntry { filename: string; displayName?: string; type: string }
interface TemplateEntry { name: string; dist: string; release: string; arch: string; variant: string; description?: string; cached?: boolean }
interface ImageEntry { id: string; repoTags?: string[] }
interface BridgeEntry { name: string }
interface DockerNetEntry { name: string; driver?: string }

/** Unified "create resource" modal (VM / LXC / Docker) for a chosen node. */
export function CreateResourceModal({ open, onClose, type }: { open: boolean; onClose: () => void; type: CreateType }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const nodesQuery = useQuery<VdmNode[]>({ queryKey: ["vdm-nodes"], queryFn: () => api.get("/api/vdm/nodes"), enabled: open });
  const onlineNodes = (nodesQuery.data ?? []).filter((n) => n.enabled && n.status === "online");

  const [node, setNode] = useState("");
  const [name, setName] = useState("");
  const [error, setError] = useState("");

  // Storage: local node pool OR shared storage
  const [storageKind, setStorageKind] = useState<"local" | "shared">("local");
  const [storagePool, setStoragePool] = useState("");
  const [sharedStorageName, setSharedStorageName] = useState("");

  // Common resources
  const [cpu, setCpu] = useState(type === "docker" ? 1 : 2);
  const [memory, setMemory] = useState(type === "lxc" ? 1024 : type === "docker" ? 512 : 2048);
  const [disk, setDisk] = useState(type === "lxc" ? 8 : 20);
  const [bridge, setBridge] = useState("");

  // VM
  const [osType, setOsType] = useState("linux");
  const [isoFile, setIsoFile] = useState("");
  const [floppyFile, setFloppyFile] = useState("");
  // VM hardware (old PCs): chipset, CPU, period speed, disk bus, NIC.
  const [machine, setMachine] = useState("q35");
  const [cpuModel, setCpuModel] = useState("auto");
  const [periodSpeed, setPeriodSpeed] = useState(false);
  const [diskBus, setDiskBus] = useState("virtio");
  const [networkModel, setNetworkModel] = useState("virtio");
  // LXC
  const [templateName, setTemplateName] = useState("");
  const [password, setPassword] = useState("");
  // Docker
  const [image, setImage] = useState("");
  const [dockerNet, setDockerNet] = useState("");
  const [ports, setPorts] = useState("");

  useEffect(() => {
    if (open && !node && onlineNodes.length > 0) setNode(onlineNodes[0].name);
  }, [open, onlineNodes, node]);

  // Pools, bridges, images… belong to one node: a choice made for another node was
  // still sent although the list no longer showed it.
  const changeNode = (next: string) => {
    setNode(next);
    setStoragePool(""); setBridge(""); setIsoFile(""); setFloppyFile(""); setTemplateName(""); setDockerNet("");
  };

  // Per-node catalogs (only fetched for the relevant type)
  const pools = useQuery<VdmNodePool[]>({ queryKey: ["vdm-node-pools", node], queryFn: () => api.get(`/api/vdm/nodes/${encodeURIComponent(node)}/storage`), enabled: open && !!node });
  const storagesQuery = useQuery<VdmSharedStorage[]>({ queryKey: ["vdm-storage"], queryFn: () => api.get("/api/vdm/storage"), enabled: open });
  const isos = useQuery<IsoEntry[]>({ queryKey: ["vdm-node-isos", node], queryFn: () => api.get(`/api/vdm/nodes/${encodeURIComponent(node)}/isos`), enabled: open && !!node && type === "vm" });
  const templates = useQuery<TemplateEntry[]>({ queryKey: ["vdm-node-templates", node], queryFn: () => api.get(`/api/vdm/nodes/${encodeURIComponent(node)}/lxc-templates`), enabled: open && !!node && type === "lxc" });
  const images = useQuery<ImageEntry[]>({ queryKey: ["vdm-node-images", node], queryFn: () => api.get(`/api/vdm/nodes/${encodeURIComponent(node)}/docker-images`), enabled: open && !!node && type === "docker" });
  const bridges = useQuery<BridgeEntry[]>({ queryKey: ["vdm-node-bridges", node], queryFn: () => api.get(`/api/vdm/nodes/${encodeURIComponent(node)}/bridges`), enabled: open && !!node && (type === "vm" || type === "lxc") });
  const dockerNets = useQuery<DockerNetEntry[]>({ queryKey: ["vdm-node-dnets", node], queryFn: () => api.get(`/api/vdm/nodes/${encodeURIComponent(node)}/docker-networks`), enabled: open && !!node && type === "docker" });

  const create = useMutation({
    mutationFn: () => {
      let body: Record<string, unknown>;
      if (type === "vm") {
        if (storageKind === "local" && !storagePool) throw new Error(tr("Select a storage pool"));
        if (storageKind === "shared" && !sharedStorageName) throw new Error(tr("Select a shared storage"));
        if (diskBus === "ide" && machine === "q35") throw new Error(tr("The IDE disk bus needs the i440FX (pc) machine type"));
        body = {
          name, vcpus: cpu, memoryMb: memory, diskGb: disk,
          os: osType || "linux",
          machine, cpuModel, periodSpeed: periodSpeed && isVintageCpu(cpuModel), diskBus, networkModel,
          ...(storageKind === "local" ? { storagePool } : { sharedStorageName }),
          ...(isoFile ? { isoFile } : {}),
          ...(floppyFile ? { floppyFile } : {}),
          ...(bridge ? { bridge } : {}),
        };
      } else if (type === "lxc") {
        const tpl = (templates.data ?? []).find((t) => t.name === templateName);
        if (!tpl) throw new Error(tr("Select a template"));
        if (password.length < 6) throw new Error(tr("Password must be at least 6 characters"));
        if (storageKind === "local" && !storagePool) throw new Error(tr("Select a storage pool"));
        if (storageKind === "shared" && !sharedStorageName) throw new Error(tr("Select a shared storage"));
        body = {
          name, dist: tpl.dist, release: tpl.release, arch: tpl.arch, variant: tpl.variant,
          cpuCores: cpu, memoryMb: memory, diskGb: disk, password,
          ...(storageKind === "local" ? { storagePool } : { sharedStorageName }),
          ...(bridge ? { bridge } : {}),
        };
      } else {
        if (!image.trim()) throw new Error(tr("An image is required"));
        if (storageKind === "local" && !storagePool) throw new Error(tr("Select a storage pool"));
        if (storageKind === "shared" && !sharedStorageName) throw new Error(tr("Select a shared storage"));
        body = {
          name, image: image.trim(),
          ...(storageKind === "local" ? { storagePool } : { sharedStorageName }),
          ...(cpu ? { cpuLimit: cpu } : {}),
          ...(memory ? { memoryMb: memory } : {}),
          ...(dockerNet ? { network: dockerNet } : {}),
          ...(ports.trim() ? { ports: parsePorts(ports) } : {}),
        };
      }
      return api.post(`/api/vdm/${type}/${encodeURIComponent(node)}`, body);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: [`vdm-${type === "vm" ? "vms" : type}`] });
      onClose();
      navigate("/tasks");
    },
    onError: (e: Error) => setError(e.message),
  });

  if (!open) return null;
  const label = type === "vm" ? tr("Create a virtual machine") : type === "lxc" ? tr("Create an LXC container") : tr("Create a Docker container");

  return (
    <Modal open onClose={onClose} maxWidth="max-w-lg" closeOnBackdrop={false} className="p-4 sm:p-5 space-y-3">
        <h3 className="text-base font-semibold text-vdm-text">{label}</h3>

        <div>
          <label className="vdm-label">{tr("Target node")}</label>
          <Select className="vdm-input" value={node} onChange={(e) => changeNode(e.target.value)}>
            {onlineNodes.length === 0 && <option value="">{tr("No online node")}</option>}
            {onlineNodes.map((n) => <option key={n.name} value={n.name}>{n.displayName}</option>)}
          </Select>
        </div>

        <div>
          <label className="vdm-label">{tr("Name")}</label>
          <input className="vdm-input font-mono" value={name} onChange={(e) => setName(e.target.value)} placeholder={type === "docker" ? "my-app" : "my-machine"} />
        </div>

        {/* Storage: local node pool OR shared storage */}
        <div>
          <label className="vdm-label">{tr("Storage")}</label>
          <div className="grid grid-cols-2 gap-2">
            <button type="button" onClick={() => setStorageKind("local")}
              className={`rounded-lg border px-3 py-2 text-sm font-medium transition-colors ${storageKind === "local" ? "border-vdm-accent bg-vdm-accent/10 text-vdm-accent" : "border-vdm-border text-vdm-textMuted hover:border-vdm-accent/50"}`}>
              {tr("Local storage")}
            </button>
            <button type="button" onClick={() => setStorageKind("shared")}
              className={`rounded-lg border px-3 py-2 text-sm font-medium transition-colors ${storageKind === "shared" ? "border-vdm-accent bg-vdm-accent/10 text-vdm-accent" : "border-vdm-border text-vdm-textMuted hover:border-vdm-accent/50"}`}>
              {tr("Shared storage")}
            </button>
          </div>
          {storageKind === "local" ? (
            <Select className="vdm-input mt-2" value={storagePool} onChange={(e) => setStoragePool(e.target.value)}>
              <option value="">{tr("Select local pool…")}</option>
              {(pools.data ?? []).filter((p) => {
                const networkTypes = new Set(["nfs", "nfs4", "cifs", "smbfs", "glusterfs", "s3"]);
                if (!networkTypes.has(p.type ?? "")) return true;
                return p.mounted !== false;
              }).map((p) => <option key={p.name} value={p.name}>{p.name}</option>)}
            </Select>
          ) : (
            <Select className="vdm-input mt-2" value={sharedStorageName} onChange={(e) => setSharedStorageName(e.target.value)}>
              <option value="">{tr("Select shared storage…")}</option>
              {(storagesQuery.data ?? []).map((s) => <option key={s.name} value={s.name}>{s.displayName} ({s.type})</option>)}
            </Select>
          )}
        </div>

        {type === "vm" && (
          <>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="vdm-label">{tr("OS type")}</label>
                <input className="vdm-input" value={osType} onChange={(e) => setOsType(e.target.value)} placeholder="linux" />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="vdm-label">{tr("Machine type")}</label>
                <Select className="vdm-input" value={machine} onChange={(e) => { const m = e.target.value; setMachine(m); if (m === "q35" && diskBus === "ide") setDiskBus("sata"); }}>
                  <option value="q35">q35 (PCIe)</option>
                  <option value="pc">{tr("pc — i440FX (PCI + ISA, IDE)")}</option>
                </Select>
              </div>
              <div>
                <label className="vdm-label">{tr("CPU model")}</label>
                <SearchSelect ariaLabel={tr("CPU model")} value={cpuModel}
                  options={cpuModelsForArch("x86_64").map((c) => ({ value: c, label: cpuLabel(c) }))}
                  onChange={(c) => { setCpuModel(c); if (!isVintageCpu(c)) setPeriodSpeed(false); }} />
              </div>
              <div>
                <label className="vdm-label">{tr("Disk bus")}</label>
                <Select className="vdm-input" value={diskBus} onChange={(e) => { const b = e.target.value; setDiskBus(b); if (b === "ide") setMachine("pc"); }}>
                  <option value="virtio">virtio</option>
                  <option value="sata">SATA</option>
                  <option value="ide">{tr("IDE (needs i440FX)")}</option>
                  <option value="scsi">SCSI</option>
                </Select>
              </div>
              <div>
                <label className="vdm-label">{tr("Network card")}</label>
                <Select className="vdm-input" value={networkModel} onChange={(e) => setNetworkModel(e.target.value)}>
                  {nicModelsForArch("x86_64").map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
                </Select>
              </div>
            </div>
            <label className={`flex items-center gap-2 text-sm text-vdm-text ${isVintageCpu(cpuModel) ? "" : "opacity-50"}`}>
              <input type="checkbox" checked={periodSpeed} disabled={!isVintageCpu(cpuModel)} onChange={(e) => setPeriodSpeed(e.target.checked)} />
              {tr("Period speed (emulated CPU throttled to its era — DOS games)")}
            </label>
            <div>
              <label className="vdm-label">{tr("Install ISO (optional)")}</label>
              <SearchSelect ariaLabel={tr("Install ISO")} value={isoFile} onChange={setIsoFile} placeholder={tr("None")}
                options={(isos.data ?? []).filter((f) => f.type === "iso").map((f) => ({ value: f.filename, label: f.displayName ?? f.filename }))} />
            </div>
            <div>
              <label className="vdm-label">{tr("Floppy A: (optional)")}</label>
              <SearchSelect ariaLabel={tr("Floppy A:")} value={floppyFile} onChange={setFloppyFile} placeholder={tr("None")}
                options={(isos.data ?? []).filter((f) => f.type === "floppy").map((f) => ({ value: f.filename, label: f.displayName ?? f.filename }))} />
            </div>
          </>
        )}

        {type === "lxc" && (
          <>
            <div>
              <label className="vdm-label">{tr("Template")}</label>
              <SearchSelect ariaLabel={tr("Template")} value={templateName} onChange={setTemplateName}
                placeholder={templates.isLoading ? tr("Loading…") : tr("Select…")}
                options={(templates.data ?? []).map((t) => ({ value: t.name, label: `${t.dist} ${t.release} (${t.arch})${t.variant && t.variant !== "default" ? ` ${t.variant}` : ""}${t.cached ? " ✓" : ""}` }))} />
              {templates.isError && <p className="mt-1 text-xs text-vdm-danger">{templates.error.message}</p>}
            </div>
            <div>
              <label className="vdm-label">{tr("Root password")}</label>
              <input className="vdm-input font-mono" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" placeholder={tr("min 6 chars")} />
            </div>
          </>
        )}

        {type === "docker" && (
          <>
            <div>
              <label className="vdm-label">{tr("Image")}</label>
              <input className="vdm-input font-mono" value={image} onChange={(e) => setImage(e.target.value)} placeholder="nginx:latest" list="vdm-docker-images" />
              <datalist id="vdm-docker-images">
                {(images.data ?? []).flatMap((i) => (i.repoTags ?? []).filter((t) => t && !t.startsWith("<none>"))).map((t) => <option key={t} value={t} />)}
              </datalist>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="vdm-label">{tr("Network")}</label>
                <Select className="vdm-input" value={dockerNet} onChange={(e) => setDockerNet(e.target.value)}>
                  <option value="">{tr("Default ({{name}})", { name: "bridge" })}</option>
                  {(dockerNets.data ?? []).filter((n) => n.name !== "host" && n.name !== "none").map((n) => <option key={n.name} value={n.name}>{n.name}</option>)}
                </Select>
              </div>
              <div>
                <label className="vdm-label">{tr("Ports (host:container)")}</label>
                <input className="vdm-input font-mono" value={ports} onChange={(e) => setPorts(e.target.value)} placeholder="8080:80,443:443" />
              </div>
            </div>
          </>
        )}

        {/* Resources */}
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
          <div>
            <label className="vdm-label">{type === "docker" ? tr("CPU limit") : "vCPU"}</label>
            <NumberInput min={1} value={cpu} onChange={setCpu} />
          </div>
          <div>
            <label className="vdm-label">{tr("Memory (MB)")}</label>
            <NumberInput min={64} step={64} value={memory} onChange={setMemory} />
          </div>
          {type !== "docker" && (
            <div>
              <label className="vdm-label">{tr("Disk (GB)")}</label>
              <NumberInput min={1} value={disk} onChange={setDisk} />
            </div>
          )}
        </div>

        {(type === "vm" || type === "lxc") && (
          <div>
            <label className="vdm-label">{tr("Network bridge")}</label>
            <Select className="vdm-input" value={bridge} onChange={(e) => setBridge(e.target.value)}>
              <option value="">{tr("Default ({{name}})", { name: type === "vm" ? "virbr0" : "lxcbr0" })}</option>
              {(bridges.data ?? []).map((b) => <option key={b.name} value={b.name}>{b.name}</option>)}
            </Select>
          </div>
        )}

        {error && <p role="alert" className="text-sm text-vdm-danger break-words">{error}</p>}

        <div className="flex items-center justify-end gap-2 pt-1">
          <button className="vdm-btn-ghost" onClick={onClose}>{tr("Cancel")}</button>
          <button
            className="vdm-btn-primary"
            disabled={create.isPending || !node || !name.trim()}
            onClick={() => { setError(""); create.mutate(); }}
          >
            {create.isPending ? tr("Creating…") : tr("Create")}
          </button>
        </div>
    </Modal>
  );
}
