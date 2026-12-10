import { describe, expect, it } from "vitest";
import { buildUsbConfigBlock, parseUsbMarkers, removeUsbBlocks, rewriteUsbBlocks, usbMinor } from "./lxcUsb";

const BASE = "lxc.uts.name = ct1\nlxc.net.0.type = veth\n";

describe("LXC USB passthrough blocks (audit §6)", () => {
  it("computes the device minor", () => {
    expect(usbMinor("001", "001")).toBe(0);
    expect(usbMinor("002", "005")).toBe(132);
  });

  it("exposes only the selected device, even in persistent mode", () => {
    const block = buildUsbConfigBlock({ vendorId: "046d", productId: "c52b", bus: "002", device: "005", persistent: true });
    expect(block).toContain("c 189:132 rwm");
    expect(block).not.toContain("189:*");
    expect(block).toContain("lxc.mount.entry = /dev/bus/usb/002/005 dev/bus/usb/002/005 none bind,optional,create=file 0 0");
    expect(block).not.toMatch(/\/dev\/bus\/usb dev\/bus\/usb none/);
  });

  it("migrates a legacy whole-bus persistent block to the current device address", () => {
    const legacy = `${BASE}# auxinux.usb 046d:c52b persistent=true\nlxc.cgroup2.devices.allow = c 189:* rwm\nlxc.mount.entry = /dev/bus/usb dev/bus/usb none bind,optional,create=dir 0 0\n`;
    const out = rewriteUsbBlocks(legacy, () => ({ bus: "003", device: "007" }));
    expect(out).not.toContain("189:*");
    expect(out).not.toContain("/dev/bus/usb dev/bus/usb ");
    expect(out).toContain("# auxinux.usb 046d:c52b bus=003 device=007 persistent=true");
    expect(out).toContain(`c 189:${usbMinor("003", "007")} rwm`);
    expect(out.startsWith(BASE.trimEnd())).toBe(true);
  });

  it("drops a legacy whole-bus block whose device is gone", () => {
    const legacy = `${BASE}# auxinux.usb 046d:c52b persistent=true\nlxc.cgroup2.devices.allow = c 189:* rwm\nlxc.mount.entry = /dev/bus/usb dev/bus/usb none bind,optional,create=dir 0 0\n`;
    const out = rewriteUsbBlocks(legacy, () => undefined);
    expect(out).not.toContain("auxinux.usb");
    expect(out).not.toContain("189:");
  });

  it("follows a persistent device to its new address, keeps a fixed one", () => {
    const cfg = `${BASE}${buildUsbConfigBlock({ vendorId: "aaaa", productId: "bbbb", bus: "001", device: "002", persistent: true })}\n${buildUsbConfigBlock({ vendorId: "cccc", productId: "dddd", bus: "001", device: "003", persistent: false })}\n`;
    const out = rewriteUsbBlocks(cfg, () => ({ bus: "001", device: "009" }));
    const markers = parseUsbMarkers(out);
    expect(markers).toEqual([
      { vendorId: "aaaa", productId: "bbbb", bus: "001", device: "009", persistent: true },
      { vendorId: "cccc", productId: "dddd", bus: "001", device: "003", persistent: false },
    ]);
  });

  it("removes one device's block only", () => {
    const cfg = `${BASE}${buildUsbConfigBlock({ vendorId: "aaaa", productId: "bbbb", bus: "001", device: "002", persistent: true })}\n${buildUsbConfigBlock({ vendorId: "cccc", productId: "dddd", bus: "001", device: "003", persistent: false })}\n`;
    const out = removeUsbBlocks(cfg, "aaaa", "bbbb");
    expect(out).not.toContain("aaaa:bbbb");
    expect(out).not.toContain("189:1 rwm");
    expect(out).toContain("cccc:dddd");
    expect(out).toContain("189:2 rwm");
  });
});
