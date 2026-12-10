/**
 * LXC USB passthrough config blocks (audit §6).
 *
 * The "persistent" mode used to bind the WHOLE /dev/bus/usb tree into the
 * container and allow every USB character device (`c 189:* rwm`): the tenant
 * could talk to every USB device of the host (other tenants' keys, the
 * server's own HSM/UPS...). Every mode now exposes only the selected device:
 * one device node bind-mounted and one cgroup rule for its exact minor.
 * "Persistent" means the runner re-resolves the device by vendor:product
 * (it gets a new bus/device number when replugged) before starting the
 * container, and rewrites the block.
 */

export interface UsbBlock {
  vendorId: string;
  productId: string;
  bus?: string;
  device?: string;
  persistent: boolean;
}

/** Linux USB device minor: (bus - 1) * 128 + (device - 1). */
export function usbMinor(bus: string, device: string): number {
  const b = parseInt(bus, 10);
  const d = parseInt(device, 10);
  if (!Number.isInteger(b) || !Number.isInteger(d) || b < 1 || d < 1 || d > 128) {
    throw new Error(`Invalid USB address ${bus}/${device}`);
  }
  return (b - 1) * 128 + (d - 1);
}

export function buildUsbConfigBlock(block: Required<Pick<UsbBlock, "vendorId" | "productId" | "bus" | "device">> & { persistent: boolean }): string {
  const { vendorId, productId, bus, device, persistent } = block;
  if (!/^[0-9a-f]{4}$/.test(vendorId) || !/^[0-9a-f]{4}$/.test(productId)) throw new Error("Invalid USB id");
  if (!/^\d{3}$/.test(bus) || !/^\d{3}$/.test(device)) throw new Error("Invalid USB address");
  return [
    `# auxinux.usb ${vendorId}:${productId} bus=${bus} device=${device} persistent=${persistent ? "true" : "false"}`,
    `lxc.cgroup2.devices.allow = c 189:${usbMinor(bus, device)} rwm`,
    `lxc.mount.entry = /dev/bus/usb/${bus}/${device} dev/bus/usb/${bus}/${device} none bind,optional,create=file 0 0`,
  ].join("\n");
}

/** Regex source matching one Virtua USB block (legacy and current formats). */
function blockRe(vendorId = "[0-9a-f]{4}", productId = "[0-9a-f]{4}", busDevice = "(?:\\s+bus=\\d{3}\\s+device=\\d{3})?"): RegExp {
  return new RegExp(
    `^#\\s*auxinux\\.usb\\s+(${vendorId}):(${productId})${busDevice}(?:\\s+persistent=(?:true|false))?[^\\n]*\\n?` +
      `(?:lxc\\.cgroup2\\.devices\\.allow\\s*=\\s*c\\s+189:(?:\\*|\\d+)\\s+rwm[^\\n]*\\n?)?` +
      `(?:lxc\\.mount\\.entry\\s*=\\s*\\S+\\s+dev/bus/usb(?:/\\d{3}/\\d{3})?\\s+none\\s+bind,optional,create=(?:file|dir)\\s+0\\s+0[^\\n]*\\n?)?`,
    "gim",
  );
}

/** Remove the block(s) of one device (optionally only the one at bus/device). */
export function removeUsbBlocks(cfg: string, vendorId: string, productId: string, bus?: string, device?: string): string {
  const busDevice = bus && device ? `\\s+bus=${bus}\\s+device=${device}` : undefined;
  return cfg.replace(blockRe(vendorId, productId, busDevice), "");
}

export function parseUsbMarkers(cfg: string): UsbBlock[] {
  return [...cfg.matchAll(/^#\s*auxinux\.usb\s+([0-9a-f]{4}):([0-9a-f]{4})(?:\s+bus=(\d{3})\s+device=(\d{3}))?(?:\s+persistent=(true|false))?/gim)]
    .map((m) => ({ vendorId: m[1].toLowerCase(), productId: m[2].toLowerCase(), bus: m[3], device: m[4], persistent: m[5] !== "false" }));
}

/**
 * Rewrite every Virtua USB block to the per-device format. `resolve` maps a
 * persistent device to its CURRENT bus/device (undefined: keep what the block
 * records). Legacy whole-bus rules (`c 189:* rwm`, bind of /dev/bus/usb) are
 * dropped. A legacy persistent block whose device cannot be located is
 * removed rather than left exposing the whole bus.
 */
export function rewriteUsbBlocks(cfg: string, resolve: (vendorId: string, productId: string) => { bus: string; device: string } | undefined): string {
  const markers = parseUsbMarkers(cfg);
  if (markers.length === 0) return cfg;
  let out = cfg.replace(blockRe(), "");
  out = out.replace(/^lxc\.cgroup2\.devices\.allow\s*=\s*c\s+189:\*\s+rwm[^\n]*\n?/gim, "");
  out = out.replace(/^lxc\.mount\.entry\s*=\s*\/dev\/bus\/usb\s+dev\/bus\/usb\s+none\s+bind[^\n]*\n?/gim, "");
  const blocks: string[] = [];
  const seen = new Set<string>();
  for (const m of markers) {
    const current = m.persistent ? resolve(m.vendorId, m.productId) : undefined;
    const bus = current?.bus ?? m.bus;
    const device = current?.device ?? m.device;
    if (!bus || !device) continue;
    const key = `${m.vendorId}:${m.productId}:${bus}:${device}`;
    if (seen.has(key)) continue;
    seen.add(key);
    blocks.push(buildUsbConfigBlock({ vendorId: m.vendorId, productId: m.productId, bus, device, persistent: m.persistent }));
  }
  out = out.replace(/\n{3,}/g, "\n\n").trimEnd();
  return blocks.length ? `${out}\n${blocks.join("\n")}\n` : `${out}\n`;
}
