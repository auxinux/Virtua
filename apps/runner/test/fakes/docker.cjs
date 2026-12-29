#!/usr/bin/env node
/** Fake of the docker command. State: $FAKE_DOCKER/containers.json, one line per call in calls.log. */
const fs = require("fs");
const path = require("path");
const dir = process.env.FAKE_DOCKER;
const args = process.argv.slice(2);
fs.appendFileSync(path.join(dir, "calls.log"), `${JSON.stringify(args)}\n`);
const file = path.join(dir, "containers.json");
const load = () => JSON.parse(fs.readFileSync(file, "utf8"));
const save = (list) => fs.writeFileSync(file, JSON.stringify(list));
const fail = (message) => { process.stderr.write(`${message}\n`); process.exit(1); };
const env = (name) => process.env[`FAKE_DOCKER_${name}`];
if (env("DOWN")) fail("Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?");
const list = load();
const find = (id) => list.find((c) => c.Id === id || c.Name === `/${id}`) ?? fail(`Error response from daemon: No such container: ${id}`);
const last = args[args.length - 1];

switch (args[0]) {
  case "info": break;
  case "create": {
    const name = args[args.indexOf("--name") + 1];
    if (list.some((c) => c.Name === `/${name}`)) fail(`Conflict. The container name "/${name}" is already in use`);
    const id = `${"new".padEnd(8, "0")}${list.length}`;
    save([...list, { Id: id, Name: `/${name}`, State: { Status: "created" }, args }]);
    console.log(id);
    break;
  }
  case "start": {
    const c = find(last);
    if (c.args && env("START_FAIL")) fail("Bind for 0.0.0.0:80 failed: port is already allocated");
    const crashed = c.args && env("CRASH");
    c.State = crashed ? { Status: "exited", Running: false, ExitCode: 127 } : { Status: "running", Running: true };
    save(list);
    break;
  }
  case "stop": { const c = find(last); c.State = { Status: "exited", Running: false, ExitCode: 0 }; save(list); break; }
  case "rename": find(args[1]).Name = `/${args[2]}`; save(list); break;
  case "update": find(last); break;
  case "rm": { const c = find(last); if (!env("RM_FAIL")) save(list.filter((x) => x !== c)); break; }
  case "inspect": console.log(JSON.stringify([find(last)])); break;
  case "logs": process.stdout.write("2026-01-01T00:00:01.5Z out1\n2026-01-01T00:00:03Z out2\n"); process.stderr.write("2026-01-01T00:00:01.123456789Z err1\n2026-01-01T00:00:02Z err2\n"); break;
  case "image":
    if (args[1] === "inspect") console.log(JSON.stringify([{ Config: JSON.parse(env("IMAGE") ?? "{}") }]));
    break;
  case "network":
    if (args[1] === "inspect") console.log("[]");
    break;
  case "ps":
    if (args.includes("--filter")) { if (env("COMPOSE_LEFT")) console.log("abc"); break; }
    for (const c of list) console.log(JSON.stringify({ ID: c.Id, Names: c.Name.slice(1), Image: "x", State: "running", Status: "Up", CreatedAt: "2026-07-01 10:00:00 +0200 CEST", Ports: "0.0.0.0:8080->80/tcp, [::]:8080->80/tcp, 127.0.0.1:9000-9001->9000-9001/tcp" }));
    break;
  case "save": fs.writeFileSync(args[2], "partial"); if (env("SAVE_FAIL")) fail("no space left on device"); break;
  case "compose":
    if (args.includes("config") && fs.readFileSync(args[args.indexOf("-f") + 1], "utf8").includes("broken")) fail("yaml: line 3: mapping values are not allowed");
    break;
  default: break;
}
