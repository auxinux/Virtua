import { localVirtua, type EngineInstallPrompt } from "@/api/localVirtua";
import { proxmoxClient } from "@/api/proxmoxClient";
import { virtuaClient } from "@/api/virtuaClient";
import { SetupRequiredError, errorText } from "@/api/errors";
import { cloudDisposableApi, localDisposableApi } from "@/api/disposable";
import type { InventorySource } from "@/inventory";
import type { PowerAction, ResourceKind, VirtuaNode, VirtuaResource } from "@/types";

function nodesFromResources(resources: VirtuaResource[]): VirtuaNode[] {
  const nodes = new Map<string, VirtuaNode>();
  for (const { node: name, kind } of resources) {
    let node = nodes.get(name);
    if (!node) {
      node = { id: name, name, host: name, role: "worker", status: "online", cpuUsage: 0, memoryUsage: 0, storageUsage: 0, vmCount: 0, lxcCount: 0, dockerCount: 0 };
      nodes.set(name, node);
    }
    if (kind === "vm") node.vmCount += 1;
    else if (kind === "lxc") node.lxcCount += 1;
    else node.dockerCount += 1;
  }
  return [...nodes.values()];
}

const kindOrder: Record<ResourceKind, number> = { vm: 0, lxc: 1, docker: 2 };
const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/**
 * By node, then kind, then name ("web2" before "web10"). Servers list machines
 * in an order that changes: running ones first, and for a VDM the nodes as
 * they answer. The lists on screen moved at every refresh.
 */
export function inFixedOrder(resources: VirtuaResource[]): VirtuaResource[] {
  return [...resources].sort((a, b) => byName.compare(a.node, b.node)
    || kindOrder[a.kind] - kindOrder[b.kind]
    || byName.compare(a.displayName, b.displayName)
    || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export const localSource: InventorySource = {
  key: "local",
  local: true,
  async load({ first }) {
    // The engine and the host architecture cannot change while a view is
    // open: asked once.
    let hostArch: string | undefined;
    if (first) {
      const diagnostics = await localVirtua.diagnostics().catch((error) => {
        throw new SetupRequiredError(errorText(error));
      });
      if (!diagnostics.ready) throw new SetupRequiredError("");
      hostArch = diagnostics.hostArch;
    }
    const [found, metrics] = await Promise.all([
      localVirtua.listResources(),
      localVirtua.hostMetrics().catch(() => null),
    ]);
    const resources = inFixedOrder(found);
    return {
      user: localVirtua.getUser(),
      connection: localVirtua.getConnection(),
      nodes: localVirtua.nodesFromResources(resources, metrics),
      resources,
      tasks: localVirtua.listTasks(),
      ...(hostArch ? { hostArch } : {}),
    };
  },
  knownTasks: () => localVirtua.listTasks(),
};

/** A saved Virtua server or VDM. */
export function cloudSource(connectionId: string): InventorySource {
  return {
    key: connectionId,
    local: false,
    async load({ signal, withTasks }) {
      const loaded = await virtuaClient.load({ signal, withTasks });
      const resources = inFixedOrder(loaded.resources);
      return { ...loaded, resources, nodes: nodesFromResources(resources) };
    },
    knownTasks: () => virtuaClient.knownTasks(),
  };
}

export function proxmoxSource(connectionId: string): InventorySource {
  return {
    key: connectionId,
    local: false,
    load: ({ withTasks }) => proxmoxClient.load({ withTasks }),
    knownTasks: () => proxmoxClient.knownTasks(),
  };
}

const engineLabels = { qemu: "QEMU", lxc: "LXC (Incus)", docker: "Docker" } as const;

/**
 * Local mode installs what a requested feature needs — but an installation can
 * raise an administrator prompt, so it is always the user's call.
 */
const confirmEngineInstall: EngineInstallPrompt = (engine, detail) =>
  window.confirm(
    `${engineLabels[engine]} est requis pour cette action.\n\n${detail}\n\n` +
      "Installer et preparer maintenant ? Votre systeme peut demander une autorisation administrateur.",
  );

type QuickOs = "windows11" | "debian13";

/**
 * What the pages do, per mode. Constants on purpose: with a new function at
 * every render, no page could tell that nothing had changed.
 */
export const localActions = {
  run: (id: string, action: PowerAction) => localVirtua.runAction(id, action),
  createOptions: (type: ResourceKind) => localVirtua.listCreateOptions(type),
  create: (payload: Parameters<typeof localVirtua.createResource>[0]) => localVirtua.createResource(payload, confirmEngineInstall),
  quickCreate: (os: QuickOs, name?: string, language?: "fr-CA" | "en-CA") => localVirtua.quickCreate(os, name, language),
  update: (id: string, payload: Parameters<typeof localVirtua.updateResource>[1]) => localVirtua.updateResource(id, payload),
  remove: (id: string, deleteDisks?: boolean) => localVirtua.deleteResource(id, Boolean(deleteDisks)),
  snapshots: (id: string) => localVirtua.listSnapshots(id),
  createSnapshot: (id: string, name: string) => localVirtua.createSnapshot(id, name),
  deleteSnapshot: (id: string, snapshotId: string) => localVirtua.deleteSnapshot(id, snapshotId),
  rollbackSnapshot: (id: string, snapshotId: string) => localVirtua.rollbackSnapshot(id, snapshotId),
  clearTasks: () => localVirtua.clearTasks(),
  disposable: localDisposableApi,
};

export const cloudActions = {
  run: (id: string, action: PowerAction) => virtuaClient.runAction(id, action),
  quickCreate: (os: QuickOs, name?: string) => virtuaClient.quickCreate(os, name),
  createSnapshot: (id: string, name: string) => virtuaClient.snapshot(id, name),
  clearTasks: () => virtuaClient.clearTasks(),
  disposable: cloudDisposableApi,
};

export const proxmoxActions = {
  run: (id: string, action: PowerAction) => proxmoxClient.runAction(id, action),
};
