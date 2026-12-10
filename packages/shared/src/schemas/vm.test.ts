import { describe, expect, it } from "vitest";
import { CloneVmSchema, CreateSnapshotSchema, ResizeDiskSchema } from "./vm";
import { DesktopSnapshotSchema } from "./desktop";

describe("snapshot names never look like options", () => {
  it.each(["-rf", "--help", "-"])("refuses %s", (name) => {
    expect(CreateSnapshotSchema.safeParse({ name }).success).toBe(false);
    expect(DesktopSnapshotSchema.safeParse({ name }).success).toBe(false);
  });
  it.each(["snap1", "before-upgrade", "_auto"])("accepts %s", (name) => {
    expect(CreateSnapshotSchema.safeParse({ name }).success).toBe(true);
  });
});

describe("VM hardware schemas", () => {
  it("validates resize input", () => {
    expect(ResizeDiskSchema.safeParse({ device: "vda", sizeGb: 40 }).success).toBe(true);
    expect(ResizeDiskSchema.safeParse({ device: "nvme0n1", sizeGb: 40 }).success).toBe(true);
    expect(ResizeDiskSchema.safeParse({ device: "--shrink", sizeGb: 40 }).success).toBe(false);
    expect(ResizeDiskSchema.safeParse({ device: "vda\"[\\s\\S]*", sizeGb: 40 }).success).toBe(false);
    expect(ResizeDiskSchema.safeParse({ device: "vda", sizeGb: "40" }).success).toBe(false);
    expect(ResizeDiskSchema.safeParse({ device: "vda", sizeGb: 0 }).success).toBe(false);
  });
  it("validates clone names", () => {
    expect(CloneVmSchema.safeParse({ newName: "web-2" }).success).toBe(true);
    expect(CloneVmSchema.safeParse({ newName: "-x" }).success).toBe(false);
    expect(CloneVmSchema.safeParse({}).success).toBe(false);
  });
});
