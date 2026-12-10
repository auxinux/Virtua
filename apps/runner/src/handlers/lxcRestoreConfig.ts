/**
 * Audit H2 — LXC backup archives are user-supplied, and the restore used to
 * keep the archive's `config` almost verbatim: `lxc.hook.*` (commands run as
 * root on the host), `lxc.mount.entry` of host paths, `lxc.apparmor.profile =
 * unconfined`, cleared `lxc.cap.drop`, `lxc.cgroup2.devices.allow`, a `phys`
 * NIC that would steal the host's uplink (and with it SSH + the web UI)...
 *
 * The restored config is rebuilt from an allow-list: only keys describing the
 * container's own shape survive; everything else is dropped and reported.
 */

export interface SanitizedLxcConfig {
  config: string;
  dropped: string[];
}

const NUM = /^\d{1,10}$/;
const TOKEN = /^[A-Za-z0-9._:/-]{1,128}$/;

type Rule = (value: string, ctx: { templateDir: string }) => boolean;

const EXACT_RULES: Record<string, Rule> = {
  "lxc.include": (v, { templateDir }) => {
    const dir = templateDir.replace(/\/+$/, "");
    return v.startsWith(`${dir}/`) && /^[A-Za-z0-9._-]+\.conf$/.test(v.slice(dir.length + 1));
  },
  "lxc.arch": (v) => /^[a-z0-9_]{1,16}$/.test(v),
  "lxc.uts.name": (v) => /^[A-Za-z0-9][A-Za-z0-9.-]{0,62}$/.test(v),
  "lxc.rootfs.path": () => true, // always rewritten by the restore
  "lxc.rootfs.options": (v) => /^size=\d{1,6}[KMGT]?$/i.test(v),
  "lxc.idmap": (v) => /^[ug] \d{1,10} \d{1,10} \d{1,10}$/.test(v),
  "lxc.cgroup2.cpu.max": (v) => /^(?:max|\d{1,12})(?: \d{1,12})?$/.test(v),
  "lxc.cgroup2.cpu.weight": (v) => NUM.test(v),
  "lxc.cgroup2.cpuset.cpus": (v) => /^[0-9,-]{1,64}$/.test(v),
  "lxc.cgroup2.memory.max": (v) => /^(?:max|\d{1,15}[KMGT]?)$/i.test(v),
  "lxc.cgroup2.memory.high": (v) => /^(?:max|\d{1,15}[KMGT]?)$/i.test(v),
  "lxc.cgroup2.memory.swap.max": (v) => /^(?:max|\d{1,15}[KMGT]?)$/i.test(v),
  "lxc.cgroup2.pids.max": (v) => /^(?:max|\d{1,10})$/.test(v),
  "lxc.start.auto": (v) => v === "0" || v === "1",
  "lxc.start.delay": (v) => NUM.test(v),
  "lxc.start.order": (v) => /^-?\d{1,6}$/.test(v),
  "lxc.apparmor.profile": (v) => v === "generated",
  "lxc.apparmor.allow_nesting": (v) => v === "0" || v === "1",
  "lxc.tty.max": (v) => NUM.test(v),
  "lxc.pty.max": (v) => NUM.test(v),
  "lxc.signal.halt": (v) => /^[A-Z0-9+]{1,16}$/.test(v),
  "lxc.signal.reboot": (v) => /^[A-Z0-9+]{1,16}$/.test(v),
  "lxc.signal.stop": (v) => /^[A-Z0-9+]{1,16}$/.test(v),
};

const NET_RULES: Record<string, Rule> = {
  type: (v) => v === "veth",
  link: (v) => /^[A-Za-z0-9_.-]{1,15}$/.test(v),
  flags: (v) => v === "up",
  hwaddr: (v) => /^[0-9a-fA-Fx]{2}(?::[0-9a-fA-Fx]{2}){5}$/.test(v),
  name: (v) => /^[A-Za-z0-9_.-]{1,15}$/.test(v),
  mtu: (v) => NUM.test(v),
  "ipv4.address": (v) => TOKEN.test(v),
  "ipv4.gateway": (v) => TOKEN.test(v),
  "ipv6.address": (v) => TOKEN.test(v),
  "ipv6.gateway": (v) => TOKEN.test(v),
};

export function sanitizeRestoredLxcConfig(cfg: string, templateDir: string): SanitizedLxcConfig {
  const lines = cfg.split(/\r?\n/);
  const dropped: string[] = [];
  const kept: Array<{ line: string; netIndex?: string }> = [];
  const netTypes = new Map<string, string>();

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) { kept.push({ line: "" }); continue; }
    if (line.startsWith("#")) {
      // Virtua's device-passthrough markers describe entries that are dropped.
      if (/^#\s*auxinux\.(?:usb|gpu)\b/i.test(line)) { dropped.push(line); continue; }
      kept.push({ line });
      continue;
    }
    const m = line.match(/^([a-z0-9_.]+)\s*=\s*(.*)$/);
    if (!m) { dropped.push(line); continue; }
    const [, key, value] = m;
    const ctx = { templateDir };
    const net = key.match(/^lxc\.net\.(\d{1,2})\.(.+)$/);
    if (net) {
      const [, index, sub] = net;
      const rule = NET_RULES[sub];
      if (!rule || !rule(value, ctx)) { dropped.push(line); continue; }
      if (sub === "type") netTypes.set(index, value);
      kept.push({ line: `${key} = ${value}`, netIndex: index });
      continue;
    }
    const rule = EXACT_RULES[key];
    if (!rule || !rule(value, ctx)) { dropped.push(line); continue; }
    kept.push({ line: `${key} = ${value}` });
  }

  // A NIC index without an accepted `type = veth` (phys, macvlan, vlan,
  // none...) is dropped entirely: a `phys` NIC would move a host interface
  // into the container and cut the server off the network.
  const out: string[] = [];
  for (const entry of kept) {
    if (entry.netIndex !== undefined && netTypes.get(entry.netIndex) !== "veth") {
      dropped.push(entry.line);
      continue;
    }
    out.push(entry.line);
  }
  // Rejected `lxc.net.N.type` lines were already reported; keep the order stable.
  let config = out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  if (!/^lxc\.net\.0\.type\s*=/m.test(config)) {
    // The restore sets lxc.net.0.link to the chosen bridge: give it a veth.
    config = `${config}\nlxc.net.0.type = veth\nlxc.net.0.flags = up`;
  }
  if (!/^lxc\.include\s*=/m.test(config)) {
    config = `lxc.include = ${templateDir.replace(/\/+$/, "")}/common.conf\n${config}`;
  }
  return { config: `${config}\n`, dropped };
}
