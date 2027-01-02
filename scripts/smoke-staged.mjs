#!/usr/bin/env node
// Exercise the local build, not /var/apps or an imported third-party archive.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const app = fileURLToPath(new URL("../.build/fpk/app/", import.meta.url));
const version = (await readFile(join(app, "version.txt"), "utf8")).trim();
const manifest = await readFile(new URL("../fpk/manifest", import.meta.url), "utf8");
assert.equal(version, manifest.match(/^version\s*=\s*(\S+)/m)[1]);
const home = await mkdtemp(join(tmpdir(), "fnab-stage-"));
const env = {
  HOME: home, LANG: "C.UTF-8", PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
  FNAB_NODE_BIN: process.execPath, FNAB_HOME: join(home, "private"), FNAB_WWW_DIR: join(app, "www"),
  FNAB_GATEWAY_DEV: "1", FNAB_ALLOW_LOOPBACK: "1",
};
const site = createServer((_, res) => {
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end('<!doctype html><title>Local check</title><h1>本地演示</h1><input id="note" autofocus>');
});
async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}
async function cli(script) {
  const child = spawn(join(app, "bin/fn-agent-browser"), ["nodejs"], { env, timeout: 35000 });
  let out = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { out += chunk; });
  child.stderr.resume();
  child.stdin.end(script);
  const [code] = await once(child, "close");
  assert.equal(code, 0, "staged CLI failed");
  return out;
}
let bridge, exited;
try {
  const pagePort = await listen(site);
  const probe = createServer();
  const port = await listen(probe);
  await new Promise(resolve => probe.close(resolve));
  env.FNAB_GATEWAY_PORT = String(port);
  const url = `http://127.0.0.1:${port}/`;
  async function api(route, body) {
    const res = await fetch(url + "api/" + route, {
      method: body ? "POST" : "GET", body: JSON.stringify(body),
      headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(10000),
    });
    assert.equal(res.status, 200, route);
    return res.json();
  }
  bridge = spawn(process.execPath, [join(app, "src/bridge/main.mjs")], { env, stdio: "ignore" });
  exited = once(bridge, "exit");
  const socket = join(env.FNAB_HOME, "bridge.sock");
  const deadline = Date.now() + 30000;
  while (!(await stat(socket).catch(() => null))?.isSocket()) {
    assert.ok(bridge.exitCode === null && Date.now() < deadline, "private bridge failed to start");
    await delay(100);
  }
  const ui = await fetch(url, { signal: AbortSignal.timeout(10000) });
  assert.equal(await ui.text() === await readFile(join(app, "www/index.html"), "utf8"), true, "wrong UI");
  console.log(`PASS ${version}: private bridge and packaged UI`);
  const first = await cli(`
    const task = await createTaskSpace("local-check");
    const page = task.page("p1");
    await page.goto("http://127.0.0.1:${pagePort}/article");
    const snap = await page.snapshot();
    console.log("VERSION=" + (await bridgeInfo()).version);
    console.log("SNAP=" + typeof snap + ":" + String(snap?.content ?? snap).includes("本地演示"));
  `);
  assert.ok(first.includes(`VERSION=${version}`), "CLI reports wrong version");
  assert.match(first, /SNAP=\w+:true/);
  console.log(`PASS navigation and snapshot (${first.match(/SNAP=(\w+)/)[1]})`);
  const [space] = (await api("state")).spaces;
  const route = `space/${space.id}/`;
  const held = await api(route + "hand-off", { revision: space.revision });
  assert.equal(held.control, "user");
  const targetId = space.activeTargetId;
  assert.ok(targetId);
  assert.ok((await api(route + "input", { type: "focusEditable", targetId })).focused);
  assert.ok((await api(route + "input", { type: "text", text: "确认接续", targetId })).ok);
  assert.equal((await api(route + "hand-back", { revision: held.revision })).control, "agent");
  const result = await cli(`
    const task = await useTaskSpace("local-check");
    console.log("INTACT=" + await task.page("p1").evaluate(() => document.querySelector("#note").value === "确认接续"));
  `);
  assert.match(result, /INTACT=true/);
  console.log("PASS manual takeover, Chinese input, hand-back and Agent read on original page");
} finally {
  if (bridge && bridge.exitCode === null && !bridge.signalCode) {
    bridge.kill("SIGTERM");
    const timer = setTimeout(() => bridge.kill("SIGKILL"), 15000);
    try { await exited; } finally { clearTimeout(timer); }
  }
  site.close();
  await rm(home, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
}
