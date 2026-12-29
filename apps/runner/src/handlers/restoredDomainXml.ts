import { attributeOf, canonicalizeXml, childElements, parseStrictXml, type XmlElement } from "./strictXml.js";

/**
 * Audit H2 — a VM backup archive is user-supplied (upload, remote pool...),
 * and its embedded libvirt XML used to be re-defined almost verbatim. That XML
 * can make libvirt (running as root) or QEMU open arbitrary host paths, pass
 * host devices through, run a script or a custom emulator, or inject raw QEMU
 * arguments. This sanitizer keeps the VM's hardware shape (CPU, RAM, machine,
 * NIC models, video...) but drops everything that references the host.
 *
 * The document is first rewritten in canonical form (strictXml.ts): the regex
 * passes below only see the layout libvirt writes, and `</hostdev >` or
 * `dev = '&#47;dev/sda'` used to go straight through them.
 *
 * Fail-closed: the result is parsed again and checked as a tree — any host path
 * left in an attribute or a text node, any unexpected device or disk source,
 * refuses the restore.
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
const SAFE_GRAPHICS_TYPES = new Set(["vnc", "spice"]);
const SAFE_DEVICES = new Set([
  "disk", "interface", "controller", "serial", "console", "channel", "input", "graphics", "sound", "audio",
  "video", "memballoon", "rng", "tpm", "watchdog", "redirdev", "redirfilter", "hub", "panic", "iommu", "memory",
]);

/** Restored images are always converted to qcow2: never let the archive claim "raw" (the guest could then rewrite the image header). */
function forceQcow2Driver(block: string): string {
  if (!/<driver\b/i.test(block)) return block.replace(/(<disk\b[^>]*>)/i, `$1<driver name='qemu' type='qcow2'/>`);
  return block.replace(/<driver\b[^>]*>/i, (tag) => (/\btype=/.test(tag)
    ? tag.replace(/\btype=(['"])[^'"]*\1/, "type='qcow2'")
    : tag.replace(/<driver\b/i, "<driver type='qcow2'")));
}

/** `extraDiskPaths`: further disks of the same backup, already restored to these paths. */
export function sanitizeRestoredDomainXml(rawXml: string, primaryDiskPath: string, extraDiskPaths: string[] = []): string {
  let xml: string;
  try {
    xml = canonicalizeXml(rawXml);
  } catch (error) {
    throw new Error(`Backup XML refused: ${error instanceof Error ? error.message : String(error)}`);
  }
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
    "blkiotune", "launchSecurity", "vsock", "lease", "pstore", "crypto",
    // <os><acpi><table>PATH</table></acpi>: libvirt chowns that host file to QEMU.
    "table",
  ]) {
    out = removeElements(out, tag);
  }

  // Firmware: only distribution firmware images.
  out = out.replace(/\s*<loader\b([^>]*)>([^<]*)<\/loader>/gi, (full, _attrs: string, body: string) => {
    const p = body.trim();
    return p.startsWith("/usr/share/") && !p.includes("..") ? full : "";
  });

  // Disks: keep the restored disks; empty CD/floppy trays; drop everything else.
  const remaining = new Set([primaryDiskPath, ...extraDiskPaths]);
  out = mapBlocks(out, "disk", (block) => {
    const device = openingAttr(block, "device") ?? "disk";
    if (device === "cdrom" || device === "floppy") {
      return removeElements(removeElements(block, "source"), "backingStore")
        .replace(/^<disk\b([^>]*)\btype=['"][^'"]*['"]/i, "<disk$1type='file'");
    }
    const type = openingAttr(block, "type") ?? "file";
    const source = block.match(/<source\b[^>]*\bfile=['"]([^'"]+)['"]/i)?.[1];
    if (device === "disk" && type === "file" && source !== undefined && remaining.delete(source)) {
      return forceQcow2Driver(removeElements(removeElements(block, "backingStore"), "mirror"));
    }
    return null;
  });
  if (remaining.has(primaryDiskPath)) {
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
      return removeElements(block, "log")
        .replace(/(<source\b[^>]*?)\s+path=['"][^'"]*['"]/gi, "$1")
        // A backup of a running VM carries the live pty: <console type='pty' tty='/dev/pts/2'>.
        .replace(/^(<[^>]*?)\s+tty=['"][^'"]*['"]/i, "$1");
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
  // Consoles are reached through the panel's proxy: loopback only, whatever the archive says.
  out = mapBlocks(out, "graphics", (block) => {
    if (!SAFE_GRAPHICS_TYPES.has(openingAttr(block, "type") ?? "")) return null;
    return block
      .replace(/\s+(socket|rendernode|websocket)=['"][^'"]*['"]/gi, "")
      .replace(/(\blisten=)(['"])[^'"]*\2/gi, (_m, head: string, q: string) => `${head}${q}127.0.0.1${q}`)
      .replace(/\s*<listen\b[^>]*type=['"](?:socket|network|none)['"][^>]*\/>/gi, "")
      .replace(/(<listen\b[^>]*\baddress=)(['"])[^'"]*\2/gi, (_m, head: string, q: string) => `${head}${q}127.0.0.1${q}`);
  });

  const allowed = new Set([primaryDiskPath, ...extraDiskPaths]);
  assertNoHostPathAttributes(out, primaryDiskPath, extraDiskPaths);
  assertSafeRestoredTree(parseStrictXml(out), allowed);
  return out;
}

function mayHoldPathText(element: XmlElement, parent: XmlElement | undefined, text: string): boolean {
  if (element.name === "title" || element.name === "description") return true;
  if (element.name === "loader") return text.startsWith("/usr/share/") && !text.includes("..");
  if (element.name === "backend" && parent?.name === "rng") return text === "/dev/urandom";
  return element.name === "partition" && parent?.name === "resource";
}

/** Last check, on the parsed document rather than on text patterns. */
function assertSafeRestoredTree(domain: XmlElement, allowedDisks: Set<string>): void {
  if (domain.name !== "domain" || attributeOf(domain, "xmlns") !== undefined) throw new Error("Backup XML is not a libvirt domain — restore refused");
  const visit = (element: XmlElement, parent: XmlElement | undefined): void => {
    if (element.name === "metadata" && parent === domain) return;
    for (const { name, value } of element.attrs) {
      if (value.trim().startsWith("/") && !allowedDisks.has(value)) {
        throw new Error(`Backup XML references host path '${value}' (${name}=) — restore refused`);
      }
    }
    for (const child of element.children) {
      if (typeof child !== "string") visit(child, element);
      else if (child.trim().startsWith("/") && !mayHoldPathText(element, parent, child.trim())) {
        throw new Error(`Backup XML references host path '${child.trim()}' (<${element.name}>) — restore refused`);
      }
    }
  };
  visit(domain, undefined);
  for (const devices of childElements(domain, "devices")) {
    for (const device of childElements(devices)) {
      if (!SAFE_DEVICES.has(device.name)) throw new Error(`Backup XML contains an unsupported device <${device.name}> — restore refused`);
      if (device.name !== "disk") continue;
      const sources = childElements(device, "source");
      const tray = ["cdrom", "floppy"].includes(attributeOf(device, "device") ?? "disk");
      const ok = tray
        ? sources.length === 0
        : attributeOf(device, "type") === "file" && sources.length === 1 && childElements(sources[0]).length === 0
          && allowedDisks.has(attributeOf(sources[0], "file") ?? "")
          && ["dev", "dir", "volume", "pool", "protocol"].every((name) => attributeOf(sources[0], name) === undefined);
      if (!ok) throw new Error("Backup XML has an unexpected disk source — restore refused");
    }
  }
}

/** Fail-closed: no attribute (outside <metadata>) may still point at a host path. */
export function assertNoHostPathAttributes(xml: string, allowedPath: string, moreAllowed: string[] = []): void {
  const withoutMetadata = xml.replace(/<metadata\b[\s\S]*?<\/metadata>/gi, "");
  const re = /\b([A-Za-z_:-]+)=['"](\/[^'"]*)['"]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(withoutMetadata))) {
    if (m[2] === allowedPath || moreAllowed.includes(m[2])) continue;
    throw new Error(`Backup XML references host path '${m[2]}' (${m[1]}=) — restore refused`);
  }
}
