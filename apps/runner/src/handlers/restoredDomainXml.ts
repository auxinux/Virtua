/**
 * Audit H2 — a VM backup archive is user-supplied (upload, remote pool...),
 * and its embedded libvirt XML used to be re-defined almost verbatim. That XML
 * can make libvirt (running as root) or QEMU open arbitrary host paths, pass
 * host devices through, run a script or a custom emulator, or inject raw QEMU
 * arguments. This sanitizer keeps the VM's hardware shape (CPU, RAM, machine,
 * NIC models, video...) but drops everything that references the host.
 *
 * Fail-closed: if, after sanitizing, any attribute outside <metadata> still
 * holds an absolute path other than the restored disk, the restore is refused.
 */

function removeElements(xml: string, tag: string): string {
  // Self-closing first, so the paired form cannot swallow a following element.
  return xml
    .replace(new RegExp(`\\s*<${tag}\\b[^>]*/>`, "gi"), "")
    .replace(new RegExp(`\\s*<${tag}\\b[^>]*>[\\s\\S]*?</${tag}>`, "gi"), "");
}

/** Replace each <tag ...>...</tag> or <tag .../> block via `fn` (null removes it). */
function mapBlocks(xml: string, tag: string, fn: (block: string) => string | null): string {
  const re = new RegExp(`(\\s*)(<${tag}\\b[^>]*/>|<${tag}\\b[^>]*>[\\s\\S]*?</${tag}>)`, "gi");
  return xml.replace(re, (_m, ws: string, block: string) => {
    const next = fn(block);
    return next === null ? "" : `${ws}${next}`;
  });
}

function openingAttr(block: string, attr: string): string | undefined {
  const open = block.match(/^<[^>]*>/)?.[0] ?? "";
  return open.match(new RegExp(`\\b${attr}=['"]([^'"]*)['"]`, "i"))?.[1];
}

const SAFE_CHARDEV_TYPES = new Set(["pty", "spicevmc", "unix", "qemu-vdagent", "spiceport"]);
const SAFE_INTERFACE_TYPES = new Set(["bridge", "network"]);
const SAFE_AUDIO_TYPES = new Set(["spice", "none"]);

export function sanitizeRestoredDomainXml(xml: string, primaryDiskPath: string): string {
  if (/xmlns:qemu\b|<\s*qemu:/i.test(xml)) {
    throw new Error("Backup XML contains raw QEMU passthrough (qemu:commandline) — restore refused");
  }
  const domainType = xml.match(/<domain\b[^>]*\btype=['"]([^'"]+)['"]/i)?.[1];
  if (domainType && domainType !== "kvm" && domainType !== "qemu") {
    throw new Error(`Backup XML has an unsupported domain type '${domainType}'`);
  }

  let out = xml;
  for (const tag of [
    "hostdev", "filesystem", "smartcard", "shmem", "parallel",
    "seclabel", "emulator", "kernel", "initrd", "cmdline", "dtb", "nvram", "sysinfo", "smbios",
    "blkiotune", "launchSecurity", "vsock",
  ]) {
    out = removeElements(out, tag);
  }

  // Firmware: only distribution firmware images.
  out = out.replace(/\s*<loader\b([^>]*)>([^<]*)<\/loader>/gi, (full, _attrs: string, body: string) => {
    const p = body.trim();
    return p.startsWith("/usr/share/") && !p.includes("..") ? full : "";
  });

  // Disks: keep the restored disk; empty CD/floppy trays; drop everything else.
  let primaryKept = 0;
  out = mapBlocks(out, "disk", (block) => {
    const device = openingAttr(block, "device") ?? "disk";
    if (device === "cdrom" || device === "floppy") {
      return removeElements(removeElements(block, "source"), "backingStore")
        .replace(/^<disk\b([^>]*)\btype=['"][^'"]*['"]/i, "<disk$1type='file'");
    }
    const type = openingAttr(block, "type") ?? "file";
    const source = block.match(/<source\b[^>]*\bfile=['"]([^'"]+)['"]/i)?.[1];
    if (device === "disk" && type === "file" && source === primaryDiskPath && primaryKept === 0) {
      primaryKept++;
      return removeElements(block, "backingStore");
    }
    return null;
  });
  if (primaryKept === 0) {
    throw new Error("Backup XML does not reference the restored disk — restore refused");
  }

  // NICs: bridge/network only, without script / custom tap / backend paths.
  out = mapBlocks(out, "interface", (block) => {
    const type = openingAttr(block, "type") ?? "";
    if (!SAFE_INTERFACE_TYPES.has(type)) return null;
    let b = removeElements(block, "script");
    b = removeElements(b, "backend");
    b = removeElements(b, "target");
    return b;
  });

  // Character devices: no file/dev/pipe/tcp/udp backends, no explicit paths.
  for (const tag of ["serial", "console", "channel"]) {
    out = mapBlocks(out, tag, (block) => {
      const type = openingAttr(block, "type") ?? "pty";
      if (!SAFE_CHARDEV_TYPES.has(type)) return null;
      return removeElements(block, "log").replace(/(<source\b[^>]*?)\s+path=['"][^'"]*['"]/gi, "$1");
    });
  }

  // SPICE USB redirection (client-side devices) is fine; tcp/file backends are not.
  out = mapBlocks(out, "redirdev", (block) => (openingAttr(block, "type") === "spicevmc" ? block : null));
  out = mapBlocks(out, "input", (block) => {
    const type = openingAttr(block, "type") ?? "";
    return type === "evdev" || type === "passthrough" ? null : block;
  });
  out = mapBlocks(out, "tpm", (block) => (/<backend\b[^>]*type=['"]passthrough['"]/i.test(block) ? null : block));
  out = mapBlocks(out, "rng", (block) => {
    if (/<backend\b[^>]*model=['"]egd['"]/i.test(block)) return null;
    return block.replace(/(<backend\b[^>]*model=['"]random['"][^>]*>)[^<]*(<\/backend>)/i, "$1/dev/urandom$2");
  });
  out = mapBlocks(out, "audio", (block) => (SAFE_AUDIO_TYPES.has(openingAttr(block, "type") ?? "") ? block : null));
  out = mapBlocks(out, "graphics", (block) =>
    block
      .replace(/\s+(socket|rendernode)=['"][^'"]*['"]/gi, "")
      .replace(/\s*<listen\b[^>]*type=['"]socket['"][^>]*\/>/gi, ""),
  );

  assertNoHostPathAttributes(out, primaryDiskPath);
  return out;
}

/** Fail-closed: no attribute (outside <metadata>) may still point at a host path. */
export function assertNoHostPathAttributes(xml: string, allowedPath: string): void {
  const withoutMetadata = xml.replace(/<metadata\b[\s\S]*?<\/metadata>/gi, "");
  const re = /\b([A-Za-z_:-]+)=['"](\/[^'"]*)['"]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(withoutMetadata))) {
    if (m[2] === allowedPath) continue;
    throw new Error(`Backup XML references host path '${m[2]}' (${m[1]}=) — restore refused`);
  }
}
