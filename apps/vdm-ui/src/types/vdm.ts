// VDM types

export type NodeStatus = "online" | "degraded" | "offline" | "unknown";
export type ResourceState = "running" | "stopped" | "paused" | "suspended" | "crashed" | "unknown";
export type TaskStatus = "pending" | "running" | "completed" | "completed-with-warning" | "failed" | "cancelled" | "recovery-required";
export type TaskKind = "migrate" | "clone" | "backup" | "restore" | "action" | "storage" | "pbs-backup" | "pbs-restore" | "pbs-client-install" | "other";
export type StorageType = "nfs" | "smb" | "cifs" | "glusterfs" | "s3";

export interface VdmUser {
  id: number;
  username: string;
  role: "admin" | "viewer";
  displayName: string | null;
  mustChangePassword?: boolean;
}

export interface VdmNode {
  id: number;
  name: string;
  displayName: string;
  apiUrl: string;
  enabled: boolean;
  status: NodeStatus;
  lastSeenAt: string | null;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
  virtuaVersion?: string | null;
  compatibility?: "compatible" | "incompatible" | "unknown";
  lastError?: string | null;
  failureCount?: number;
  latencyMs?: number | null;
  /** http:// to a remote host: the node token crosses the network in clear. */
  insecureTransport?: boolean;
  /** SHA-256 of the pinned node TLS certificate (https nodes). */
  tlsFingerprint?: string | null;
}

export interface VdmJoinToken {
  id: number;
  token: string;
  note: string | null;
  expiresAt: string;
  createdAt: string;
}

export interface VdmNodeSummary {
  /** The node does not answer: the figures are the last known ones, or absent. */
  stale?: boolean;
  staleSince?: string;
  node: {
    name: string;
    displayName: string;
    status: NodeStatus;
    lastSeenAt: string | null;
  };
  systemInfo?: {
    hostname: string;
    os: string;
    kernel: string;
    cpuModel: string;
    cpuCores: number;
    memoryTotal: number;
  };
  systemStats?: {
    cpuUsagePercent: number;
    memoryUsedBytes: number;
    memoryTotalBytes: number;
    loadAvg: number[];
  };
  resources?: {
    vms: number;
    lxc: number;
    docker: number;
  };
}

export interface VdmVm {
  /** The node does not answer: this row is its last known state. */
  stale?: boolean;
  staleSince?: string;
  name: string;
  state: ResourceState;
  /** Operator-chosen label overriding `name`; does not rename the resource. */
  displayName?: string;
  vcpus?: number;
  memoryMb?: number;
  autostart?: boolean;
  nodeName: string;
  nodeDisplayName: string;
  description?: string | null;
  tags?: string[];
  userId?: number | null;
}

export interface VdmVmStats {
  cpuUsagePercent: number;
  memoryUsedMb: number;
  memoryTotalMb: number;
  diskReadBytes: number;
  diskWriteBytes: number;
  netRxBytes: number;
  netTxBytes: number;
  uptimeSeconds?: number;
  guestAgentEnabled?: boolean;
  guestAgentConnected?: boolean;
  guestAgentRunning?: boolean;
  guestAgentStatus?: "running" | "stopped" | "not-installed" | "unknown";
  spiceAgentPresent?: boolean;
  spiceAgentConnected?: boolean;
  ipAddresses?: string[];
}

export interface VdmVmInfo extends VdmVm {
  arch?: string;
  machine?: string;
  uefi?: boolean;
  tpmEnabled?: boolean;
  qemuAgentEnabled?: boolean;
  videoModel?: string;
  bootDevice?: string;
  // Shapes below mirror what the runner's qemu_info actually returns: the disk
  // path is `source` and a NIC's bridge is `source` too — the previous
  // `path`/`bridge` fields never existed on the wire.
  disks?: Array<{ device: string; deviceType?: string; bus?: string; source: string; sizeBytes: number; format: string; readonly: boolean }>;
  networks?: Array<{ index?: number; mac: string; model: string; source: string; type?: string }>;
  usbDevices?: Array<{ vendorId?: string; productId?: string; description?: string }>;
  mountedIso?: string | null;
  /** Image in floppy drive A: (basename), null when empty or no drive. */
  mountedFloppy?: string | null;
  floppyDrive?: boolean;
  floppyReadonly?: boolean | null;
}

export interface VdmSnapshot {
  name: string;
  description?: string;
  createdAt: string;
  state?: string;
}

export interface VdmLxc {
  /** The node does not answer: this row is its last known state. */
  stale?: boolean;
  staleSince?: string;
  name: string;
  state: ResourceState;
  /** Operator-chosen label overriding `name`; does not rename the resource. */
  displayName?: string;
  os?: string;
  arch?: string;
  cpus?: number;
  memoryMb?: number;
  rootfsSizeGb?: number;
  nodeName: string;
  nodeDisplayName: string;
  description?: string | null;
  userId?: number | null;
}

export interface VdmDockerPort {
  hostPort: number;
  containerPort: number;
  protocol: "tcp" | "udp";
  hostIp?: string;
}

export interface VdmDocker {
  /** The node does not answer: this row is its last known state. */
  stale?: boolean;
  staleSince?: string;
  id: string;
  name: string;
  /** Operator-chosen label overriding `name`; does not rename the resource. */
  displayName?: string;
  image: string;
  state: ResourceState;
  status: string;
  created?: string;
  createdAt?: string;
  ports?: VdmDockerPort[] | string;
  nodeName: string;
  nodeDisplayName: string;
  userId?: number | null;
}

export interface VdmComposeProject {
  name: string;
  modifiedAt: string;
  nodeName: string;
  nodeDisplayName: string;
}

export interface VdmComposeService {
  service: string;
  name: string;
  state: string;
  ports?: string;
}

export interface VdmDockerVolume {
  name: string;
  driver: string;
  mountpoint?: string;
  nodeName: string;
  nodeDisplayName: string;
}

export interface VdmSharedStorage {
  id: number;
  name: string;
  displayName: string;
  type: StorageType;
  source: string;
  mountOptions: string | null;
  smbDomain: string | null;
  smbUsername: string | null;
  smbVersion: string | null;
  nfsVersion: string | null;
  s3Endpoint: string | null;
  s3Bucket: string | null;
  s3Region: string | null;
  s3Provider: string | null;
  s3VfsCacheMode: string | null;
  s3Configured: boolean;
  localMountPath: string;
  content: string[];
  enabled: boolean;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface VdmStorageContentItem {
  name: string;
  type: string;
  size: number;
  path: string;
  createdAt?: string | null;
  linkedResourceType?: string;
  linkedResourceName?: string;
  relation?: string;
  synthetic?: boolean;
  isLinked?: boolean;
  deletable?: boolean;
}

export interface VdmUsage { totalBytes: number; usedBytes: number; freeBytes: number }

export interface VdmNodePool {
  name: string;
  type: string;
  path: string;
  /** Absent when an older node does not say. */
  mounted?: boolean;
  /** One of the datacenter's shared storages. */
  shared: boolean;
  /** Null when unknown, or for an object store. */
  usage: VdmUsage | null;
}

export interface VdmNodeStorage {
  name: string;
  displayName: string;
  status: NodeStatus;
  stale: boolean;
  error?: string;
  /** Space of the node's own disks, each counted once. */
  local: VdmUsage;
  pools: VdmNodePool[];
}

export interface VdmStorageMount {
  node: string;
  nodeDisplayName: string;
  mounted: boolean;
  state: "mounted" | "down" | "absent" | "unknown";
  error: string | null;
}

export interface VdmSharedOverview {
  name: string;
  displayName: string;
  type: StorageType;
  source: string;
  enabled: boolean;
  usage: VdmUsage | null;
  mounts: VdmStorageMount[];
}

export interface VdmStorageOverview {
  nodes: VdmNodeStorage[];
  shared: VdmSharedOverview[];
}

export interface VdmTask {
  id: string;
  kind: TaskKind;
  label: string;
  sourceNode: string | null;
  targetNode: string | null;
  resourceType: string | null;
  resourceName: string | null;
  status: TaskStatus;
  progress: number;
  message: string | null;
  error: string | null;
  result?: unknown;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface VdmSummary {
  nodes: VdmNodeSummary[];
  activeTasks: number;
}

export interface VdmBackupRepository {
  id: number;
  name: string;
  displayName: string;
  storageName: string;
  enabled: boolean;
  encryptionEnabled: boolean;
  retentionDaily: number;
  retentionWeekly: number;
  retentionMonthly: number;
  quotaBytes: number | null;
}

export interface VdmBackupItem {
  id: string;
  repositoryId: number;
  taskId: string | null;
  resourceType: "vm" | "lxc";
  resourceName: string;
  sourceNode: string;
  filename: string;
  relativePath: string;
  sizeBytes: number;
  format: string;
  compression: string | null;
  checksumSha256: string | null;
  verifiedAt: string | null;
  status: "available" | "missing" | "deleted";
  createdAt: string;
}

export interface VdmBackupJob {
  id: string;
  name: string;
  repositoryId: number;
  resourceType: "vm" | "lxc";
  resourceName: string;
  sourceNode: string;
  schedule: { intervalMinutes: number } | null;
  enabled: boolean;
  compress: boolean;
  nextRunAt: string | null;
  lastRunAt: string | null;
}

// ── Proxmox Backup Server (datacenter-wide) ────────────────────────────────

export interface VdmPbsRemote {
  id: number;
  name: string;
  server: string;
  port: number;
  datastore: string;
  namespace: string;
  authId: string;
  fingerprint: string;
  createdAt: string;
  updatedAt: string;
}

export interface VdmPbsClientStatus {
  node: string;
  displayName: string;
  online: boolean;
  supported: boolean;
  installed: boolean;
  version: string | null;
  error?: string;
}

export interface VdmPbsSnapshotFile { filename: string; sizeBytes?: number; encrypted: boolean }

export interface VdmPbsSnapshot {
  ref: string;
  type: "vm" | "ct";
  id: string;
  time: string;
  sizeBytes?: number;
  comment?: string;
  protected: boolean;
  encrypted: boolean;
  files: VdmPbsSnapshotFile[];
}

export interface VdmPbsVmSpec {
  name?: string;
  vcpus: number;
  memoryMb: number;
  uefi: boolean;
  secureBoot: boolean;
  machine: string;
  tpm?: string;
  ostype?: string;
  onboot: boolean;
  smbiosUuid?: string;
  disks: Array<{ key: string; sizeBytes?: number; inBackup: boolean }>;
  nics: Array<{ key: string; model: string; mac?: string; bridge?: string }>;
  warnings: string[];
}

export interface VdmPbsCtSpec {
  hostname?: string;
  ostype?: string;
  cores?: number;
  memoryMb: number;
  unprivileged: boolean;
  onboot: boolean;
  rootfsSizeGb?: number;
  nics: Array<{ key: string; name: string; bridge?: string; hwaddr?: string; ip?: string }>;
  warnings: string[];
}

export type VdmPbsInspect =
  | { type: "vm"; spec: VdmPbsVmSpec; suggestedName: string }
  | { type: "ct"; spec: VdmPbsCtSpec; suggestedName: string };

export interface VdmPbsJobTargets {
  /** Kinds backed up on every enabled node (resolved at run time). */
  all: Array<"vm" | "lxc">;
  /** Explicit guests, `node:kind:name`. */
  guests: string[];
}

export interface VdmPbsJob {
  id: number;
  name: string;
  remoteId: number;
  targets: VdmPbsJobTargets;
  days: string;
  time: string;
  keepLast?: number;
  keepDaily?: number;
  keepWeekly?: number;
  keepMonthly?: number;
  enabled: boolean;
  running: boolean;
  lastRunAt: string | null;
  lastStatus: string | null;
  lastMessage: string | null;
  createdBy: string | null;
}
