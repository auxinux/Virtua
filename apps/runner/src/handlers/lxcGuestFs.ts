/**
 * Host-root file access inside a container's root filesystem.
 *
 * Everything below the rootfs belongs to the container's root, who may swap a
 * directory for a symlink to the host at any time, including between a check
 * and the write that follows it. Directories are therefore opened one by one
 * without following links and kept open: files are reached through the
 * descriptor (/proc/self/fd/N), so a later swap changes nothing.
 */
import { spawn } from "child_process";
import * as fs from "fs/promises";
import * as path from "path";

const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK, O_WRONLY, O_CREAT, O_EXCL } = fs.constants;

export class GuestPathError extends Error {}

async function openGuestDir(root: string, relDir: string, create: boolean): Promise<fs.FileHandle> {
  // The root itself is named by the host's config: an administrator's symlink is fine.
  let current = await fs.open(root, O_RDONLY | O_DIRECTORY);
  try {
    for (const segment of relDir.split("/").filter(Boolean)) {
      if (segment === "." || segment === "..") throw new GuestPathError(`Invalid path in the container: ${relDir}`);
      const child = `/proc/self/fd/${current.fd}/${segment}`;
      const open = () => fs.open(child, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
      const next = await open().catch(async (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT" && create) {
          await fs.mkdir(child).catch((e: NodeJS.ErrnoException) => { if (e.code !== "EEXIST") throw e; });
          // Unprivileged container: the new directory must belong to container
          // root (its parent's owner), not to host root (= nobody inside).
          const parent = await current.stat();
          const made = await open();
          await made.chown(parent.uid, parent.gid);
          return made;
        }
        if (error.code === "ELOOP" || error.code === "ENOTDIR") {
          throw new GuestPathError(`Refus d'accéder à ${path.join(root, relDir)} : symlink ou non-répertoire dans le rootfs du conteneur`);
        }
        throw error;
      });
      await current.close();
      current = next;
    }
    return current;
  } catch (error) {
    await current.close().catch(() => {});
    throw error;
  }
}

/**
 * Run `fn` with a path that keeps naming the same directory of the rootfs
 * whatever the container does meanwhile. The rootfs itself must exist: it is
 * never created, a missing one means its storage is not mounted.
 */
export async function withGuestDir<T>(root: string, relDir: string, opts: { create?: boolean }, fn: (dir: string) => Promise<T>): Promise<T> {
  const handle = await openGuestDir(root, relDir, opts.create === true);
  try {
    return await fn(`/proc/self/fd/${handle.fd}`);
  } finally {
    await handle.close();
  }
}

/** Largest guest file the runner reads (os-release, hosts, interfaces...). */
const GUEST_FILE_MAX_BYTES = 1024 * 1024;

/**
 * B16 — read a small file from a tenant-controlled rootfs without letting the
 * tenant block the runner: O_NOFOLLOW (no symlink), O_NONBLOCK (a FIFO in
 * place of /etc/os-release used to block the open forever), then fstat on the
 * opened descriptor (no TOCTOU) and refuse anything that is not a regular file
 * or is too large. Returns null on any refusal.
 */
export async function readGuestRegularFile(fullPath: string): Promise<string | null> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(fullPath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const st = await handle.stat();
    if (!st.isFile() || st.size > GUEST_FILE_MAX_BYTES) return null;
    const buf = Buffer.alloc(Math.min(st.size, GUEST_FILE_MAX_BYTES));
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** Read `<rootfs>/<relDir>/<file>`; null when absent or not a plain file. */
export async function readGuestFile(root: string, relDir: string, file: string): Promise<string | null> {
  return withGuestDir(root, relDir, {}, (dir) => readGuestRegularFile(`${dir}/${file}`)).catch(() => null);
}

/** Write a file in a directory given by withGuestDir. */
export async function writeGuestFile(dir: string, fileName: string, content: string, mode = 0o644): Promise<void> {
  const filePath = `${dir}/${fileName}`;
  // Retire un éventuel symlink existant (ex: stub systemd-resolved) ; O_EXCL
  // refuse ensuite d'ouvrir à travers un lien recréé entre-temps.
  await fs.rm(filePath, { force: true }).catch(() => {});
  const handle = await fs.open(filePath, O_WRONLY | O_CREAT | O_EXCL, mode);
  try {
    // Same owner as the directory: in an unprivileged container that is the
    // shifted container root, so the guest can still edit the file.
    const dirStat = await fs.stat(`${dir}/.`);
    await handle.chown(dirStat.uid, dirStat.gid);
    await handle.chmod(mode);
    await handle.writeFile(content);
  } finally {
    await handle.close();
  }
}

const COPY_TAR = ["--numeric-owner", "--acls", "--xattrs", "--xattrs-include=*"];

function run(cmd: string, args: string[], okCodes: number[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-4000); });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== null && okCodes.includes(code)) resolve();
      else reject(new Error(`${cmd} failed (${code ?? "killed"}): ${stderr.trim().slice(-1500)}`));
    });
  });
}

/**
 * Copy a container tree to `target`, which must not exist.
 *
 * `live`: the container is running. Files vanish while they are read, which
 * makes `cp` fail, and cp walks by path, so a directory swapped for a symlink
 * would pull host files into the copy. tar reads through directory descriptors
 * and only warns (exit 1) about files that changed.
 */
export async function copyContainerTree(source: string, target: string, live: boolean): Promise<void> {
  if (await fs.lstat(target).then(() => true, () => false)) throw new Error(`${target} already exists`);
  if (!live) return run("cp", ["-a", "-T", "--", source, target], [0]);
  await fs.mkdir(target, { recursive: true });
  await new Promise<void>((resolve, reject) => {
    const read = spawn("tar", ["--warning=no-file-changed", "--warning=no-file-removed", "--sparse", ...COPY_TAR, "-C", source, "-cf", "-", "."], { stdio: ["ignore", "pipe", "pipe"] });
    const write = spawn("tar", [...COPY_TAR, "-p", "-C", target, "-xf", "-"], { stdio: ["pipe", "ignore", "pipe"] });
    let failure: Error | undefined;
    let pending = 2;
    const fail = (error: Error) => {
      failure ??= error;
      read.kill("SIGKILL");
      write.kill("SIGKILL");
    };
    const watch = (child: typeof read | typeof write, name: string, maxCode: number) => {
      let stderr = "";
      child.stderr!.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-4000); });
      child.on("error", fail);
      child.on("close", (code) => {
        if (code === null || code > maxCode) fail(new Error(`Copy failed while ${name} (${code ?? "killed"}): ${stderr.trim().slice(-1500)}`));
        pending -= 1;
        if (pending === 0) {
          if (failure) reject(failure);
          else resolve();
        }
      });
    };
    watch(read, "reading", 1);
    watch(write, "writing", 0);
    write.stdin!.on("error", () => { /* reported by the exit code */ });
    read.stdout!.pipe(write.stdin!);
  });
}

/** Bytes a container tree holds; undefined when it cannot be measured. */
export async function treeSizeBytes(dir: string): Promise<number | undefined> {
  return new Promise((resolve) => {
    // du exits 1 when files vanish under it (running container): the total is still printed.
    const child = spawn("du", ["-sb", "--", dir], { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString(); });
    child.on("error", () => resolve(undefined));
    child.on("close", () => {
      const bytes = parseInt(out.trim().split(/\s+/)[0], 10);
      resolve(Number.isFinite(bytes) && bytes > 0 ? bytes : undefined);
    });
  });
}

/** False when the directory is missing, unreadable or empty (storage not mounted). */
export async function isPopulatedDir(dir: string): Promise<boolean> {
  return fs.readdir(dir).then((names) => names.length > 0, () => false);
}
