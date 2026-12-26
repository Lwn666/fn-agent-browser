#!/usr/bin/env node
// Standalone fn-agent-browser remote client (single file, Node >= 18, no deps).
// Usage: node fnab-remote.mjs --remote host:port --token fnab_xxx < script.js
// Or:    FNAB_REMOTE=host:port FNAB_TOKEN=fnab_xxx node fnab-remote.mjs < script.js
//        node fnab-remote.mjs --remote host:port --token fnab_xxx --repl  (one script per line)
import net from "node:net";
import readline from "node:readline";
import { StringDecoder } from "node:string_decoder";

for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", (error) => { if (error && error.code === "EPIPE") process.exit(0); });
}

function usage() {
  process.stderr.write(
    "usage: node fnab-remote.mjs --remote host:port --token <token> < script.js\n" +
      "       (or set FNAB_REMOTE and FNAB_TOKEN; script is read from stdin)\n",
  );
}

const argv = process.argv.slice(2);
let remote = process.env.FNAB_REMOTE || "";
let token = process.env.FNAB_TOKEN || "";
let repl = false;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--remote" && i + 1 < argv.length) remote = argv[++i];
  else if (argv[i] === "--token" && i + 1 < argv.length) token = argv[++i];
  else if (argv[i] === "--repl") repl = true;
  else if (argv[i] === "--help" || argv[i] === "-h") { usage(); process.exit(0); }
  else { usage(); process.exit(2); }
}
const idx = remote.lastIndexOf(":");
if (idx <= 0 || !token) { usage(); process.exit(2); }
const host = remote.slice(0, idx).replace(/^\[|\]$/g, "");
const port = Number(remote.slice(idx + 1));
if (!Number.isInteger(port) || port <= 0 || port > 65535) { usage(); process.exit(2); }

let script = "";
if (!repl) {
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) script += chunk;
}

const socket = net.createConnection({ host, port });
const decoder = new StringDecoder("utf8");
let buf = "";
let settled = false;
let completed = false;
let authed = false;
let roundResolve = null;
let replClosed = false;
let rlHandle = null;
const timer = setTimeout(() => { if (!settled) { process.stderr.write("remote bridge did not answer within 10s\n"); socket.destroy(); process.exitCode = 1; } }, 10000);
const DEFAULT_ROUND_TIMEOUT_MS = 11 * 60 * 1000;
const ROUND_TIMEOUT_MS = (() => {
  const raw = process.env.FNAB_CLI_TIMEOUT_MS;
  if (raw === undefined || raw === "") return DEFAULT_ROUND_TIMEOUT_MS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_ROUND_TIMEOUT_MS;
})();
let roundTimer = null;
function clearRoundTimer() {
  if (roundTimer) { clearTimeout(roundTimer); roundTimer = null; }
}
function armRoundTimer() {
  clearRoundTimer();
  if (ROUND_TIMEOUT_MS <= 0) return;
  roundTimer = setTimeout(() => {
    process.stderr.write(`round timed out after ${ROUND_TIMEOUT_MS}ms waiting for the bridge\n`);
    // L1 (Z18): the bridge still owes a late `done`; drop the connection and
    // end the REPL instead of attributing it to the next input line.
    replClosed = true;
    socket.destroy();
    process.exitCode = 1;
    try { rlHandle?.close(); } catch { /* ignore */ }
    if (roundResolve) { const r = roundResolve; roundResolve = null; r(1); }
  }, ROUND_TIMEOUT_MS);
}

function send(obj) {
  if (socket.destroyed) return;
  socket.write(JSON.stringify(obj) + "\n");
}
function onLine(line) {
  const text = line.trim();
  if (!text) return;
  let msg;
  try { msg = JSON.parse(text); } catch { return; }
  if (msg.type === "authed") {
    settled = true;
    authed = true;
    clearTimeout(timer);
    if (roundResolve) { const r = roundResolve; roundResolve = null; r(true); }
    return;
  }
  if (msg.type === "out") {
    (msg.stream === "stderr" ? process.stderr : process.stdout).write(msg.chunk);
    return;
  }
  if (msg.type === "done") {
    completed = true;
    clearRoundTimer();
    if (repl) {
      if (roundResolve) { const r = roundResolve; roundResolve = null; r(msg.code || 0); }
      return;
    }
    socket.end();
    process.exitCode = msg.code || 0;
    return;
  }
  if (msg.type === "fatal") {
    clearRoundTimer();
    replClosed = true;
    process.stderr.write((msg.message || "remote error") + "\n");
    socket.end();
    process.exitCode = 1;
    if (roundResolve) { const r = roundResolve; roundResolve = null; r(1); }
  }
}

socket.on("connect", () => {
  send({ type: "auth", token, client: "script" });
  // send run right after; bridge processes auth first (order preserved)
  if (!repl) {
    armRoundTimer();
    send({ type: "run", sdkPath: null, script });
  }
});
socket.on("data", (chunk) => {
  buf += decoder.write(chunk);
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    onLine(buf.slice(0, i));
    buf = buf.slice(i + 1);
  }
});
socket.on("error", (error) => {
  clearTimeout(timer);
  clearRoundTimer();
  process.stderr.write(`remote connection failed: ${error.message}\n`);
  process.exitCode = 1;
});
socket.on("close", () => {
  clearTimeout(timer);
  clearRoundTimer();
  if ((!settled || (authed && !completed && !repl)) && !process.exitCode) process.exitCode = 1;
  replClosed = true;
  if (roundResolve) { const r = roundResolve; roundResolve = null; r(1); }
});

if (repl) {
  await new Promise((resolve) => { if (authed) resolve(); else roundResolve = resolve; });
  roundResolve = null;
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  rlHandle = rl;
  for await (const rawLine of rl) {
    if (replClosed || socket.destroyed) break;
    const line = rawLine.trim();
    if (!line) continue;
    if (line === ".exit" || line === "exit") break;
    await new Promise((resolve) => {
      roundResolve = resolve;
      armRoundTimer();
      send({ type: "run", sdkPath: null, script: line });
    });
    if (replClosed || socket.destroyed) break;
  }
  rl.close();
  if (!socket.destroyed) socket.end();
  if (replClosed) process.exit(process.exitCode || 1);
}
