import { tr } from "@/lib/i18n";

// Words the API sends, as the pages show them.
const STATES: Record<string, string> = {
  running: tr("Running"), stopped: tr("Stopped"), exited: tr("Stopped"), created: tr("Stopped"), paused: tr("Paused"), suspended: tr("Paused"),
  frozen: tr("Paused"), crashed: tr("Crashed"), unknown: tr("Unknown"), restarting: tr("Restarting"), dead: tr("Crashed"),
};
const TASK_STATUSES: Record<string, string> = {
  pending: tr("Waiting"), running: tr("In progress"), completed: tr("Completed"), "completed-with-warning": tr("Completed with a warning"),
  failed: tr("Failed"), cancelled: tr("Cancelled"), "recovery-required": tr("Needs a check"),
};
const TASK_KINDS: Record<string, string> = {
  migrate: tr("Migration"), clone: tr("Cloning"), backup: tr("Backup"), restore: tr("Restoration"), action: tr("Action"), create: tr("Creation"), delete: tr("Deletion"),
  upload: tr("Sending a file"), "url-download": tr("Downloading"), storage: tr("Storage"), "pbs-backup": tr("PBS backup"), "pbs-restore": tr("PBS restore"), "pbs-client-install": tr("PBS client install"), other: tr("Other"),
};
const NODE_STATUSES: Record<string, string> = { online: tr("Online"), degraded: tr("Unstable"), offline: tr("Offline"), unknown: tr("Unknown") };
const LOG_CATEGORIES: Record<string, string> = { storage: tr("Storage"), backup: tr("Backup"), migration: tr("Migration"), nodes: tr("Nodes"), system: tr("System") };

const label = (table: Record<string, string>) => (value: string): string => table[value.toLowerCase()] ?? value;
export const stateLabel = label(STATES);
export const taskStatusLabel = label(TASK_STATUSES);
export const taskKindLabel = label(TASK_KINDS);
export const nodeStatusLabel = label(NODE_STATUSES);
export const logCategoryLabel = label(LOG_CATEGORIES);
