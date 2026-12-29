#!/usr/bin/env node
// Minimal stateful virsh for the runner's tests: domains are files in $FAKE_LIBVIRT.
const fs = require("fs");
const path = require("path");
const dir = process.env.FAKE_LIBVIRT;
const log = (line) => fs.appendFileSync(path.join(dir, "calls.log"), line + "\n");
const argv = process.argv.slice(2);
log(`virsh ${argv.join(" ")}`);
if (fs.existsSync(path.join(dir, "down"))) {
  console.error("error: failed to connect to the hypervisor");
  process.exit(1);
}
const file = (name, ext) => path.join(dir, `${name}.${ext}`);
const state = (name) => fs.readFileSync(file(name, "state"), "utf8").trim();
const has = (name) => name && fs.existsSync(file(name, "xml"));
const domains = () => fs.readdirSync(dir).filter((f) => f.endsWith(".xml")).map((f) => f.slice(0, -4)).sort();
class Fail extends Error {}
function need(name) {
  if (!has(name)) throw new Fail(`failed to get domain '${name}'`);
  return name;
}
function words(command) {
  const out = [];
  command.replace(/'((?:[^'])*)'|(\S+)/g, (_m, q, w) => { out.push(q !== undefined ? q : w); return ""; });
  return out;
}
function run(args) {
  const [cmd, ...rest] = args;
  const pos = rest.filter((a) => !a.startsWith("--"));
  const name = pos[0];
  switch (cmd) {
    case "echo": return `${rest.join(" ")}\n`;
    case "list": return `${domains().join("\n")}\n\n`;
    case "dominfo": need(name); return `Id:             -\nName:           ${name}\nUUID:           u-${name}\nState:          ${state(name)}\nCPU(s):         2\nMax memory:     1048576 KiB\nUsed memory:    1048576 KiB\nAutostart:      disable\n`;
    case "dumpxml": need(name); return `${fs.readFileSync(file(name, "xml"), "utf8")}\n`;
    case "domstate": need(name); return `${state(name)}\n`;
    case "domstats": need(name); return `Domain: '${name}'\n  state.state=${state(name) === "running" ? 1 : 5}\n  cpu.time=1000\n  vcpu.current=2\n  balloon.current=1000\n  balloon.maximum=1000\n  balloon.usable=400\n`;
    case "domname": { const id = path.join(dir, `id-${name}`); return `${fs.existsSync(id) ? fs.readFileSync(id, "utf8").trim() : need(name)}\n`; }
    case "vncdisplay": need(name); if (state(name) !== "running") throw new Fail("Domain is not running"); return "127.0.0.1:2\n";
    case "domifaddr": need(name); return rest.includes("agent") ? " lo ipv4\n eth0 52:54:00:00:00:01 ipv4 10.0.0.9/24\n" : "";
    case "define": {
      const xml = fs.readFileSync(name, "utf8");
      const n = /<name>([^<]*)<\/name>/.exec(xml)[1];
      fs.writeFileSync(file(n, "xml"), xml);
      if (!fs.existsSync(file(n, "state"))) fs.writeFileSync(file(n, "state"), "shut off");
      return "";
    }
    case "undefine": need(name); fs.unlinkSync(file(name, "xml")); return "";
    case "destroy": need(name); if (state(name) !== "running") throw new Fail("domain is not running"); fs.writeFileSync(file(name, "state"), "shut off"); return "";
    case "start": need(name); fs.writeFileSync(file(name, "state"), "running"); return "";
    case "event": {
      if (process.env.FAKE_REBOOT_EVENT === "1") return "event 'reboot' for domain\nevents received: 1\n";
      process.stdout.write("event loop timed out\nevents received: 0\n");
      throw new Fail("");
    }
    case "snapshot-create-as": case "reboot": case "reset": case "blockcommit": case "attach-device": case "detach-disk": case "blockresize": {
      if (fs.existsSync(path.join(dir, `fail-${cmd}`))) throw new Fail(`${cmd} failed`);
      if (cmd === "attach-device") fs.copyFileSync(pos[1], path.join(dir, "attached.device"));
      const delay = Number(process.env[`FAKE_DELAY_${cmd.replace(/-/g, "_")}`] ?? 0);
      if (delay) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
      return "";
    }
    default: throw new Fail(`unsupported ${cmd}`);
  }
}
const commands = argv.length === 1 ? argv[0].split("; ").map(words) : [argv];
let rc = 0;
for (const command of commands) {
  try {
    process.stdout.write(run(command));
    rc = 0;
  } catch (error) {
    if (!(error instanceof Fail)) throw error;
    console.error(`error: ${error.message}`);
    process.stdout.write("\n");
    rc = 1;
  }
}
process.exitCode = rc;
