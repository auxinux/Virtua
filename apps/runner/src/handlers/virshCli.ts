import { execFile } from "child_process";
import { promisify } from "util";
import { randomBytes } from "crypto";

const execFileAsync = promisify(execFile);

const VIRSH_MAX_BUFFER = 64 * 1024 * 1024;
/**
 * A hung libvirtd used to leave every polled `virsh` waiting forever: the API
 * gave up after two minutes, the processes piled up. Only commands whose
 * duration depends on the amount of data run without a limit.
 */
const UNBOUNDED = new Set([
  "blockcommit", "blockcopy", "blockpull", "snapshot-create", "snapshot-create-as", "snapshot-delete",
  "snapshot-revert", "blockresize", "managedsave", "save", "restore",
]);
const READ_ONLY = new Set([
  "list", "dominfo", "dumpxml", "domstate", "domstats", "domname", "domblkinfo", "vncdisplay", "domifaddr",
  "snapshot-list", "snapshot-current", "snapshot-info", "snapshot-dumpxml", "net-info", "net-dumpxml", "net-list",
]);
const READ_TIMEOUT_MS = 45_000;
const WRITE_TIMEOUT_MS = 5 * 60_000;

function timeoutFor(command: string): number {
  if (UNBOUNDED.has(command)) return 0;
  return READ_ONLY.has(command) ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS;
}

export async function virsh(...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("virsh", args, { maxBuffer: VIRSH_MAX_BUFFER, timeout: timeoutFor(args[0] ?? "") });
  return stdout;
}

/** One word of a virsh command string (same quoting rules as a shell, but no shell is involved). */
export function quoteVirshWord(word: string): string {
  if (/[\0\n\r]/.test(word)) throw new Error("Invalid character in a virsh argument");
  return /^[A-Za-z0-9_./:=,+@%-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;
}

const BATCH_SIZE = 80;
const BATCH_PARALLEL = 3;

async function runBatch(commands: string[][]): Promise<string[]> {
  // The marker is random: guest-controlled text (a VM description) cannot forge it.
  const token = `==virtua-${randomBytes(9).toString("hex")}-`;
  const script = commands.map((words, i) => `echo ${token}${i}==; ${words.map(quoteVirshWord).join(" ")}`).join("; ");
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync("virsh", [`${script}; echo ${token}end==`], { maxBuffer: VIRSH_MAX_BUFFER, timeout: READ_TIMEOUT_MS }));
  } catch (error) {
    stdout = String((error as { stdout?: string }).stdout ?? "");
    if (!stdout.includes(`${token}end==`)) throw error;
  }
  const sections = commands.map(() => "");
  for (const part of stdout.split(token).slice(1)) {
    const m = part.match(/^(\d+)==\r?\n?/);
    // A failed command still prints an empty line.
    if (m && part.slice(m[0].length).trim()) sections[parseInt(m[1], 10)] = part.slice(m[0].length);
  }
  return sections;
}

/**
 * Run many read commands with a few virsh processes instead of one each
 * (virsh takes `cmd; cmd; …`). Returns one output per command, "" when that
 * command failed; throws when libvirt itself cannot be reached.
 */
export async function virshBatch(commands: string[][]): Promise<string[]> {
  const chunks: string[][][] = [];
  for (let i = 0; i < commands.length; i += BATCH_SIZE) chunks.push(commands.slice(i, i + BATCH_SIZE));
  const results: string[][] = new Array(chunks.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(BATCH_PARALLEL, chunks.length) }, async () => {
    for (let i = next++; i < chunks.length; i = next++) results[i] = await runBatch(chunks[i]);
  }));
  return results.flat();
}

export async function listDomainNames(): Promise<string[]> {
  return (await virsh("list", "--all", "--name")).split("\n").map((line) => line.trim()).filter(Boolean);
}

/**
 * False only when libvirt says the domain does not exist. An unreachable
 * libvirtd (package upgrade, crash) throws: answering "gone" made the caller
 * forget the VM, or delete its disks.
 */
export async function domainExists(name: string): Promise<boolean> {
  try {
    await virsh("dominfo", name);
    return true;
  } catch (error) {
    const text = `${(error as { stderr?: string }).stderr ?? ""}\n${error instanceof Error ? error.message : String(error)}`;
    if (/failed to get domain|domain not found|no domain with matching/i.test(text)) return false;
    throw error;
  }
}
