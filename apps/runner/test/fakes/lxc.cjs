#!/usr/bin/env node
/** Stateful fake of the lxc-* tools (called through symlinks). State: $FAKE_LXC/<name>.state */
const fs = require("fs");
const path = require("path");
const cmd = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const dir = process.env.LXC_DIR;
const stateDir = process.env.FAKE_LXC;
fs.appendFileSync(path.join(stateDir, "calls.log"), `${[cmd, ...args].join(" ")}\n`);
const opt = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const name = opt("-n");
const file = (n) => path.join(stateDir, `${n}.state`);
const state = (n) => (fs.existsSync(file(n)) ? fs.readFileSync(file(n), "utf8") : "STOPPED");
const config = (n) => path.join(dir, n, "config");
const fail = (message) => { process.stderr.write(`${message}\n`); process.exit(1); };
const pid = process.env.FAKE_LXC_PID ?? "-";
if (name && cmd !== "lxc-create" && !fs.existsSync(config(name))) fail(`${name} doesn't exist`);

switch (cmd) {
  case "lxc-ls": {
    if (process.env.FAKE_LXC_LS_FAIL) fail("lxc-ls: broken");
    console.log("NAME STATE PID IPV4 IPV6");
    for (const n of fs.readdirSync(dir).filter((e) => !e.startsWith(".") && fs.existsSync(config(e)))) {
      if (/^lxc\.bogus/m.test(fs.readFileSync(config(n), "utf8"))) continue;
      const running = state(n) !== "STOPPED";
      console.log(`${n} ${state(n)} ${running ? pid : "-"} ${running ? "172.17.0.1, 10.0.3.5" : "-"} - `);
    }
    break;
  }
  case "lxc-info":
    if (args.includes("-sH")) console.log(state(name));
    else console.log(`Name:           ${name}\nState:          ${state(name)}${state(name) === "STOPPED" ? "" : `\nPID:            ${pid}\nIP:             10.0.3.5`}`);
    break;
  case "lxc-start":
    if (process.env.FAKE_LXC_START_FAIL) fail("start failed");
    fs.writeFileSync(file(name), "RUNNING");
    break;
  case "lxc-stop":
    if (state(name) === "STOPPED") fail(`${name} is not running`);
    if (process.env.FAKE_LXC_STOP_FAIL) fail("stop failed");
    fs.writeFileSync(file(name), "STOPPED");
    break;
  case "lxc-freeze": fs.writeFileSync(file(name), "FROZEN"); break;
  case "lxc-unfreeze": fs.writeFileSync(file(name), "RUNNING"); break;
  case "lxc-destroy": {
    if (state(name) !== "STOPPED") fail(`${name} is running`);
    const rootfs = /^lxc\.rootfs\.path\s*=\s*dir:(.+)$/m.exec(fs.readFileSync(config(name), "utf8"));
    if (rootfs) fs.rmSync(rootfs[1], { recursive: true, force: true });
    fs.rmSync(path.join(dir, name), { recursive: true, force: true });
    break;
  }
  case "lxc-create":
    fs.mkdirSync(path.join(dir, name, "rootfs", "etc"), { recursive: true });
    fs.mkdirSync(path.join(dir, name, "rootfs", "usr"), { recursive: true });
    fs.writeFileSync(config(name), `${fs.readFileSync(opt("-f"), "utf8")}lxc.include = /usr/share/lxc/config/common.conf\nlxc.rootfs.path = dir:${path.join(dir, name, "rootfs")}\nlxc.uts.name = ${name}\n`);
    break;
  case "lxc-attach":
    if (args.includes("chpasswd")) fs.writeFileSync(path.join(stateDir, "chpasswd"), fs.readFileSync(0));
    else if (args.includes("cat")) console.log("aa:aa:aa:aa:aa:aa");
    break;
  case "lxc-snapshot": break;
  default: fail(`fake ${cmd}: not implemented`);
}
