#!/usr/bin/env node
/** Fake of the disk tools (called through symlinks). $FAKE_STORAGE: lsblk.json, mounts.json, mdadm.txt, calls.log */
const fs = require("fs");
const path = require("path");
const cmd = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const dir = process.env.FAKE_STORAGE;
const read = (name, fallback) => { try { return fs.readFileSync(path.join(dir, name), "utf8"); } catch { return fallback; } };
const mounts = () => JSON.parse(read("mounts.json", "[]"));
const saveMounts = (list) => fs.writeFileSync(path.join(dir, "mounts.json"), JSON.stringify(list));
const fail = (message) => { process.stderr.write(`${message}\n`); process.exit(1); };
if (!["lsblk", "findmnt", "blkid", "virsh"].includes(cmd)) fs.appendFileSync(path.join(dir, "calls.log"), `${[cmd, ...args].join(" ")}\n`);
const target = args[args.length - 1];
switch (cmd) {
  case "lsblk": {
    const tree = JSON.parse(read("lsblk.json", "[]"));
    if (args.includes("SIZE")) { console.log(8e12); break; }
    if (!target.startsWith("/dev/")) { console.log(JSON.stringify({ blockdevices: tree })); break; }
    const flat = (nodes) => nodes.flatMap((n) => [n, ...flat(n.children ?? [])]);
    const node = flat(tree).find((n) => n.path === target);
    if (!node) fail(`lsblk: ${target}: not a block device`);
    console.log(JSON.stringify({ blockdevices: [node] }));
    break;
  }
  case "findmnt": {
    const m = mounts().filter((x) => x.target === target).pop();
    if (!m) process.exit(1);
    console.log(args.includes("TARGET") ? m.target : `${m.source} ${m.fstype}`);
    break;
  }
  case "mount":
    if (process.env.FAKE_MOUNT_FAIL) fail("mount: wrong fs type");
    setTimeout(() => saveMounts([...mounts(), { target, source: args[args.length - 2], fstype: args[args.indexOf("-t") + 1] }]), 100);
    break;
  case "fusermount": case "fusermount3": case "umount":
    if (process.env.FAKE_BUSY && !args.some((a) => /^-u?[zl]/.test(a))) fail("target is busy");
    saveMounts(mounts().filter((x) => x.target !== target));
    break;
  case "virsh": {
    if (args[0] === "list") { console.log(read("domains.txt", "")); break; }
    const token = args[0].match(/echo (==virtua-\w+-)0==/)[1];
    console.log(`${token}0==\n${read("domain.xml", "")}\n${token}end==`);
    break;
  }
  case "mdadm":
    if (args[0] === "--detail" && args[1] !== "--scan") console.log(read("mdadm.txt", ""));
    // As the real one: asks when it is not told to go ahead.
    if (args[0] === "--create" && !args.includes("--run")) fs.readFileSync(0);
    break;
}
