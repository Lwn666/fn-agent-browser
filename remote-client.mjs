#!/usr/bin/env node
// Standalone fn-agent-browser remote client (single file, Node >= 18, no deps).
// Usage: node fnab-remote.mjs --remote host:port --token fnab_xxx < script.js
// Or:    FNAB_REMOTE=host:port FNAB_TOKEN=fnab_xxx node fnab-remote.mjs < script.js
import net from "node:net";

function usage() {
  process.stderr.write(
    "usage: node fnab-remote.mjs --remote host:port --token <token> < script.js\n" +
      "       (or set FNAB_REMOTE and FNAB_TOKEN; script is read from stdin)\n",
  );
}

const argv = process.argv.slice(2);
let remote = process.env.FNAB_REMOTE || "";
let token = process.env.FNAB_TOKEN || "";
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--remote" && i + 1 < argv.length) remote = argv[++i];
  else if (argv[i] === "--token" && i + 1 < argv.length) token = argv[++i];
  else if (argv[i] === "--help" || argv[i] === "-h") { usage(); process.exit(0); }
  else { usage(); process.exit(2); }
}
const idx = remote.lastIndexOf(":");
if (idx <= 0 || !token) { usage(); process.exit(2); }
const host = remote.slice(0, idx).replace(/^\[|\]$/g, "");
const port = Number(remote.slice(idx + 1));
if (!Number.isInteger(port) || port <= 0) { usage(); process.exit(2); }

let script = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) script += chunk;

const socket = net.createConnection({ host, port });
let buf = "";
let settled = false;
const timer = setTimeout(() => { if (!settled) { process.stderr.write("remote bridge did not answer within 10s\n"); socket.destroy(); process.exitCode = 1; } }, 10000);

function send(obj) { socket.write(JSON.stringify(obj) + "\n"); }
function onLine(line) {
  const text = line.trim();
  if (!text) return;
  let msg;
  try { msg = JSON.parse(text); } catch { return; }
  if (msg.type === "authed") {
    settled = true;
    clearTimeout(timer);
    return;
  }
  if (msg.type === "out") {
    (msg.stream === "stderr" ? process.stderr : process.stdout).write(msg.chunk);
    return;
  }
  if (msg.type === "done") {
    socket.end();
    process.exitCode = msg.code || 0;
    return;
  }
  if (msg.type === "fatal") {
    process.stderr.write((msg.message || "remote error") + "\n");
    socket.end();
    process.exitCode = 1;
  }
}

socket.on("connect", () => {
  send({ type: "auth", token });
  // send run right after; bridge processes auth first (order preserved)
  send({ type: "run", sdkPath: null, script });
});
socket.on("data", (chunk) => {
  buf += chunk.toString("utf8");
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    onLine(buf.slice(0, i));
    buf = buf.slice(i + 1);
  }
});
socket.on("error", (error) => {
  clearTimeout(timer);
  process.stderr.write(`remote connection failed: ${error.message}\n`);
  process.exitCode = 1;
});
socket.on("close", () => {
  clearTimeout(timer);
  if (!settled && !process.exitCode) process.exitCode = 1;
});
