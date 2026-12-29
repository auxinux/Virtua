/**
 * One operation at a time on a guest. A rollback during a backup, a delete
 * during a clone, two backups at once… each used to start and work on the same
 * disks. Short conflicts wait for their turn, long ones are refused with a
 * message naming the operation in progress.
 */
export type GuestKind = "vm" | "ct";

export interface GuestOp {
  readonly label: string;
  readonly since: number;
  /** The guest may be started while this runs (live backup of a running VM). */
  allowStart: boolean;
}

export class GuestBusyError extends Error {
  readonly code = "BUSY";
}

const running = new Map<string, GuestOp>();
const waiters = new Map<string, Set<() => void>>();

/** Long enough for a config change or an attach to finish, short enough to answer the user. */
const DEFAULT_WAIT_MS = 15_000;

function busyError(kind: GuestKind, name: string, op: GuestOp): GuestBusyError {
  const minutes = Math.floor((Date.now() - op.since) / 60_000);
  const since = minutes > 0 ? `, started ${minutes} min ago` : "";
  return new GuestBusyError(`${kind === "vm" ? "VM" : "Container"} '${name}' is busy: ${op.label} in progress${since}. Try again when it is done.`);
}

function release(key: string) {
  running.delete(key);
  for (const wake of [...(waiters.get(key) ?? [])]) wake();
}

function waitForRelease(key: string, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const set = waiters.get(key) ?? new Set<() => void>();
    waiters.set(key, set);
    const finish = () => {
      clearTimeout(timer);
      set.delete(finish);
      if (set.size === 0) waiters.delete(key);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    set.add(finish);
  });
}

export async function withGuestOp<T>(
  kind: GuestKind,
  names: string | string[],
  label: string,
  fn: (op: GuestOp) => Promise<T>,
  opts: { waitMs?: number; starting?: boolean } = {},
): Promise<T> {
  const wanted = [...new Set(Array.isArray(names) ? names : [names])];
  const deadline = Date.now() + (opts.waitMs ?? DEFAULT_WAIT_MS);
  const op: GuestOp = { label, since: Date.now(), allowStart: false };
  for (;;) {
    const blocking = wanted.find((name) => running.has(`${kind}:${name}`));
    if (blocking === undefined) break;
    const key = `${kind}:${blocking}`;
    const other = running.get(key)!;
    if (opts.starting && other.allowStart) return fn(op);
    const left = deadline - Date.now();
    if (left <= 0) throw busyError(kind, blocking, other);
    await waitForRelease(key, left);
  }
  // No await between the check above and here: all names are taken together.
  for (const name of wanted) running.set(`${kind}:${name}`, op);
  try {
    return await fn(op);
  } finally {
    for (const name of wanted) release(`${kind}:${name}`);
  }
}

/** Serialize work on a key (queue, no refusal): shared state files, read-modify-write cycles. */
const chains = new Map<string, Promise<unknown>>();
export function withKeyedLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = chains.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.then(() => undefined, () => undefined);
  chains.set(key, tail);
  void tail.then(() => {
    if (chains.get(key) === tail) chains.delete(key);
  });
  return run;
}
