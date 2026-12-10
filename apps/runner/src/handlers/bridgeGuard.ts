/**
 * Audit B11 — remote access rule: the servers are reached only over the
 * network (SSH + web UI). Deleting a bridge that carries the host's default
 * route or the address the panel is reached on cuts the server off for good
 * (the delete path never moves the address back onto the uplink).
 */

export interface BridgeDeletionContext {
  name: string;
  /** Global addresses on the bridge, "a.b.c.d/nn" or "x::y/nn". */
  addresses: string[];
  /** Interfaces carrying a default route (IPv4 and IPv6). */
  defaultRouteDevs: string[];
  /** Addresses the caller must keep (e.g. the local address of the panel request). */
  protectedAddresses: string[];
  /** Ports enslaved to the bridge. */
  members: string[];
  /** Which of those ports are physical NICs / bonds / VLANs (host uplinks). */
  uplinkMembers: string[];
}

function bareAddress(cidr: string): string {
  return cidr.split("/")[0].toLowerCase().replace(/^::ffff:/, "");
}

/** Reason the bridge must not be deleted, or null when it is safe. */
export function bridgeDeletionBlocker(ctx: BridgeDeletionContext): string | null {
  if (ctx.defaultRouteDevs.includes(ctx.name)) {
    return `Bridge ${ctx.name} carries the host's default route — deleting it would cut SSH and the web interface. Move the host address back to the physical interface first.`;
  }
  const own = new Set(ctx.addresses.map(bareAddress));
  const hit = ctx.protectedAddresses.map(bareAddress).find((addr) => own.has(addr));
  if (hit) {
    return `Bridge ${ctx.name} carries ${hit}, the address this panel is reached on — deleting it would cut remote access.`;
  }
  if (ctx.uplinkMembers.length > 0 && ctx.addresses.length > 0) {
    return `Bridge ${ctx.name} carries the host address ${ctx.addresses[0]} on uplink ${ctx.uplinkMembers.join(", ")} — deleting it would leave the host without that address. Move the address back to the physical interface first.`;
  }
  return null;
}

/** Parse `ip -j addr show dev X` output into global addresses. */
export function globalAddressesFromIpJson(json: string): string[] {
  try {
    const data = JSON.parse(json) as Array<{ addr_info?: Array<{ family?: string; local?: string; prefixlen?: number; scope?: string }> }>;
    return (data[0]?.addr_info ?? [])
      .filter((a) => (a.family === "inet" || a.family === "inet6") && a.scope !== "link" && a.scope !== "host" && a.local)
      .map((a) => `${a.local}/${a.prefixlen ?? (a.family === "inet" ? 32 : 128)}`);
  } catch {
    return [];
  }
}

/** Parse `ip -j route show default` (v4 or v6) into device names. */
export function defaultRouteDevsFromIpJson(json: string): string[] {
  try {
    const data = JSON.parse(json) as Array<{ dev?: string; nexthops?: Array<{ dev?: string }> }>;
    const out = new Set<string>();
    for (const r of data) {
      if (r.dev) out.add(r.dev);
      for (const nh of r.nexthops ?? []) if (nh.dev) out.add(nh.dev);
    }
    return [...out];
  } catch {
    return [];
  }
}
