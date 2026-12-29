#!/usr/bin/env node
// Fake qemu-img: an "image" is a JSON file ({"format","virtual-size","backing-filename"}).
const fs = require("fs");
const path = require("path");
const argv = process.argv.slice(2);
fs.appendFileSync(path.join(process.env.FAKE_LIBVIRT, "calls.log"), `qemu-img ${argv.join(" ")}\n`);
const opt = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
const last = argv[argv.length - 1];
const read = (file) => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return { format: "raw", "virtual-size": 1 << 30 }; } };
switch (argv[0]) {
  case "info": {
    const chain = [];
    for (let f = last; f; f = read(f)["backing-filename"]) chain.push({ filename: f, ...read(f) });
    console.log(JSON.stringify(argv.includes("--backing-chain") ? chain : chain[0]));
    break;
  }
  case "measure": console.log(JSON.stringify({ required: 1000, "fully-allocated": 1000 })); break;
  case "convert": {
    if (process.env.FAKE_CONVERT_FAIL) { fs.writeFileSync(last, "partial"); console.error("No space left on device"); process.exit(1); }
    const { "backing-filename": _b, ...flat } = read(argv[argv.length - 2]);
    const delay = Number(process.env.FAKE_CONVERT_DELAY ?? 0);
    if (delay) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
    fs.writeFileSync(last, JSON.stringify({ ...flat, format: opt("-O"), origin: read(argv[argv.length - 2]).origin }));
    break;
  }
  case "create": fs.writeFileSync(opt("-b") ? last : argv[argv.length - 2], JSON.stringify({ format: "qcow2", "virtual-size": 1 << 30, ...(opt("-b") ? { "backing-filename": opt("-b") } : {}) })); break;
  case "resize": case "commit": case "check": break;
  default: process.exit(1);
}
