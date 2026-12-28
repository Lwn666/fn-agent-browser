import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { CHROMIUM_BIN, makeHome, stopBridge } from "./helpers.mjs";
import { createIdleManager, idleTimeout } from "../src/bridge/idle.mjs";
import { createProfilePool } from "../src/bridge/profile-pool.mjs";
import { launchChromium } from "../src/bridge/chrome.mjs";
import { createState, createSpace } from "../src/bridge/state.mjs";
import { createGateway } from "../src/bridge/gateway.mjs";
import { createViewer } from "../src/bridge/viewer.mjs";
import { sanitizedEnv } from "../src/shared/env.mjs";

test("idle timeout supports minutes and fail-closed disable", () => {
  assert.equal(idleTimeout("30"), 1800000);
  assert.deepEqual(sanitizedEnv({}, { FNAB_IDLE_ORIGINS: "https://private.example/" }), {});
  for (const raw of ["0", "-1", "invalid", "Infinity"]) assert.equal(idleTimeout(raw), 0);
});

test("capture expires independently and reconnect requests fresh pixels", async () => {
  const calls = [];
  const cdp = { onEvent() {}, async send(method) {
    calls.push(method);
    return { sessionId: "sid", data: "jpeg" };
  }};
  const state = { getSpace: () => ({ tabs: ["t"], activeTargetId: "t" }) };
  const viewer = createViewer({ cdp, state, castIdleMs: 30 });
  await viewer.captureFrame(1);
  await viewer.captureFrame(1);
  await wait(60);
  await viewer.captureFrame(1);
  assert.deepEqual(calls.filter(s => s.endsWith("Screencast")), [
    "Page.startScreencast", "Page.stopScreencast", "Page.startScreencast",
  ]);
  viewer.reset();
});

test("real Chromium releases PID, restores only safe tabs once and retains persistent cookies", async t => {
  const home = await makeHome();
  const requests = [];
  const server = http.createServer((req, res) => {
    if (req.url === "/docs/intro") requests.push([req.method, req.headers.cookie]);
    res.writeHead(200, { "Content-Type": "text/html", "Set-Cookie": "persist=yes; Path=/; Max-Age=3600" });
    res.end("<title>Read only</title><p>Ready</p>");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = "http://127.0.0.1:" + server.address().port + "/docs/intro";
  const processes = [];
  const state = createState({});
  const cdp = createProfilePool({ launch: async () => {
    const chrome = await launchChromium({ binaryPath: CHROMIUM_BIN, userDataDir: home, sandbox: false });
    processes.push(chrome.proc);
    return chrome;
  }});
  let now = 0;
  let idle;
  t.after(async () => { idle?.stop(); await cdp.close(); server.close(); await stopBridge(home); });
  const hub = await cdp.ensure("default");
  const { targetId } = await hub.send("Target.createTarget", { url });
  const { sessionId } = await hub.send("Target.attachToTarget", { targetId, flatten: true });
  const evaluate = expression => hub.send("Runtime.evaluate", { expression }, sessionId);
  const space = createSpace({ id: 1, name: "test", profileId: "default", tabs: [targetId] });
  state.addSpace(space);
  const blank = await hub.send("Target.createTarget", { url: "about:blank" });
  const other = createSpace({ id: 2, name: "other", profileId: "default", tabs: [blank.targetId] });
  state.addSpace(other);
  idle = createIdleManager({ cdp, state, timeout: 30000, pages: "", now: () => now, allowLoopback: () => true });
  for (let i = 0; i < 100 && !(await evaluate('document.title === "Read only"')).result.value; i++) await wait(25);
  const id = "default";
  const describe = (url) => idle.describe([{ id:1, tabs:[{ targetId, url }] }])[0];
  const grant = { action:"approve", id, targetId, key:describe(url).tabs[0].key };
  assert.ok(grant.key);
  assert.ok(!JSON.stringify(describe(url)).includes(url));
  for (const suffix of ["?key=x", "#secret", "/logout", "/oauth/callback", "/delete", "/payment", "/admin"]) {
    assert.equal(describe(url + suffix).tabs[0].key, "");
  }
  await assert.rejects(idle.manage({ id, action:"sleep" }), /授权/);
  await assert.rejects(idle.manage({ ...grant, key:"wrong" }), /网址/);
  await idle.manage(grant);
  await idle.manage({ ...grant, action:"revoke" });
  await assert.rejects(idle.manage({ id, action:"sleep" }), /授权/);
  await idle.manage(grant);
  now += 31000;
  space.userHold = true;
  await idle.sweep();
  await assert.rejects(idle.manage({ id, action:"sleep" }), /交还/);
  assert.ok(hub.connected);
  space.userHold = false;
  await evaluate("document.body.innerHTML='<textarea>unsaved</textarea>'");
  await idle.sweep();
  await assert.rejects(idle.manage({ id, action:"sleep" }), /输入/);
  assert.ok(hub.connected);
  await evaluate("document.body.innerHTML='ready';history.pushState({},'', '/?secret=x')");
  await idle.sweep();
  assert.ok(hub.connected);
  await evaluate("history.replaceState({},'', '/docs/intro')");
  await idle.run(["default"], async () => {
    await idle.sweep();
    assert.ok(hub.connected);
  });
  now += 31000;
  await idle.sweep();
  assert.equal(hub.connected, false);
  assert.ok(processes[0].exitCode !== null || processes[0].signalCode);
  const gateway = createGateway({ idle, state, requireAdmin:false, bindings:{ describeSpaces: async () => [{ id:1, tabs:[] }] } });
  for (let i=0; i<3; i++) {
    assert.equal((await gateway.request({ path:"/api/state" })).body.resources[0].status, "已休眠");
    assert.equal((await gateway.request({ path:"/api/space/1/frame" })).status, 409);
  }
  assert.equal(processes.length, 1);
  await Promise.all([idle.manage({ id, action:"wake" }), idle.round("dev", "default", async () => {})]);
  assert.equal(processes.length, 2);
  assert.notEqual(space.activeTargetId, targetId);
  assert.notEqual(space.activeTargetId, other.activeTargetId);
  const { targetInfos } = await hub.send("Target.getTargets");
  assert.equal(targetInfos.find(t => t.targetId === other.activeTargetId).url, "about:blank");
  assert.deepEqual(requests, [["GET", undefined], ["GET", "persist=yes"]]);
  t.diagnostic("Chromium PID " + processes[0].pid + " exited, resumed with PID " + processes[1].pid);
});

test("late idle probes cannot close after a short frame request, AI round or active transfer", async t => {
  let now = 0, suspended = 0, pause;
  const state = createState({});
  const hub = {
    current: {},
    async send() {
      if (pause) await pause.promise;
      return { targetInfos: [] };
    },
  };
  const cdp = {
    profiles: () => ["default"],
    forProfile: () => hub,
    suspend: async () => { suspended++; return true; },
  };
  const idle = createIdleManager({ cdp, state, timeout: 60000, now: () => now });
  t.after(() => idle.stop());
  for (const action of [
    () => idle.run(["default"], async () => {}),
    () => idle.round("dev", "other", async () => {}),
    () => idle.transfer("default", "guid", true),
  ]) {
    now += 61000;
    pause = Promise.withResolvers();
    const probe = idle.sweep();
    await action();
    pause.resolve();
    await probe;
    assert.equal(suspended, 0);
  }
  now += 61000;
  await idle.sweep();
  assert.equal(suspended, 0);
  state.setAllowDownloads(true);
  idle.transfer("default", "guid", false);
  idle.transfer("other", "other-guid", true);
  now += 61000;
  await idle.sweep();
  assert.equal(suspended, 1);
});

test("administrator resource changes persist per profile and respect deployment policy", async t => {
  const home = await makeHome();
  const stateFile = home + "/state.json";
  const state = createState({ stateFile });
  const id = state.createProfile("private").id;
  let now = 0, closed = 0;
  const hub = { current: {}, async send() { return { targetInfos: [] }; } };
  const cdp = { profiles: () => [id], forProfile: () => hub, suspend: async () => { closed++; return true; } };
  const idle = createIdleManager({ state, cdp, now:() => now });
  t.after(async () => { idle.stop(); await stopBridge(home); });
  const gateway = createGateway({ idle, state, requireAdmin:true });
  const headers = { "x-trim-isadmin":"1", "x-fnab-resource":"1" };
  const call = (body, h=headers) => gateway.request({ method:"POST", path:"/api/resources", body, headers:h });
  const config = { id, action:"save", enabled:false, minutes:2 };
  assert.equal((await call(config, { "x-fnab-resource":"1" })).status, 403);
  assert.equal((await call(config, { "x-trim-isadmin":"1" })).status, 403);
  for (const minutes of [0, -1, 1.5, 1441, "10"]) assert.equal((await call({ ...config, minutes })).status, 409);
  assert.equal((await call({ ...config, id:"not-a-profile" })).status, 409);
  assert.equal((await call(config)).status, 200);
  assert.deepEqual(createState({ stateFile }).resourceConfig(id), { enabled:false, minutes:2 });
  assert.equal(state.resourceConfig("default"), undefined);
  now = 2000000;
  await idle.sweep();
  assert.equal(closed, 0);
  assert.equal((await call({ ...config, enabled:true })).status, 200);
  idle.watching(id);
  await assert.rejects(idle.manage({ id, action:"sleep" }), /观看/);
  now += 3000;
  await idle.round("dev", id, async () => {
    await assert.rejects(idle.manage({ id, action:"sleep" }), /AI/);
  });
  now += 119000;
  await idle.sweep();
  assert.equal(closed, 0);
  now += 1000;
  await idle.sweep();
  assert.equal(closed, 1);
  const old = process.env.FNAB_IDLE_MINUTES;
  process.env.FNAB_IDLE_MINUTES = "0";
  const locked = createIdleManager({ state, cdp });
  if (old === undefined) delete process.env.FNAB_IDLE_MINUTES;
  else process.env.FNAB_IDLE_MINUTES = old;
  t.after(() => locked.stop());
  await assert.rejects(locked.manage(config), /锁定/);
  await assert.rejects(locked.manage({ id, action:"sleep" }), /禁用/);
});
