import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { launchChromium } from "../src/bridge/chrome.mjs";
import { CdpConnection } from "../src/bridge/cdp.mjs";
import { makeHome, runCli, SDK_PATH, stopBridge } from "./helpers.mjs";

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${server.address().port}`;
}

async function until(check, label) {
  const deadline = Date.now() + 8000;
  while (!await check()) {
    assert.ok(Date.now() < deadline, `timeout: ${label}`);
    await wait(30);
  }
}

// Only the disposable viewer gets this fault injector. Requests either never
// leave it, or reach the real gateway and lose their acknowledgement on return.
function networkFixture() {
  const send = window.fetch.bind(window);
  const probe = window.probe = { events: [], offline: false };
  window.fetch = async (url, options) => {
    const route = String(url).split("?")[0].split("/").pop();
    if (probe.offline) throw new TypeError("fixture offline");
    const body = JSON.parse(options?.body || "{}");
    const type = route === "input" ? body.key || body.type : route;
    if (!["focusEditable", "text", "Enter", "hand-back", "delegate", "activate-tab"].includes(type)) return send(url, options);
    probe.events.push(type);
    const fault = probe.fault;
    if (fault?.type !== type) return send(url, options);
    delete probe.fault;
    const response = fault.after ? await send(url, options) : null;
    await new Promise(resolve => { probe.release = resolve; });
    if (fault.drop) throw new TypeError("fixture receipt lost");
    const result = response || await send(url, options);
    probe.status = result.status;
    return result;
  };
}

const executable = process.env.FNAB_TEST_CHROMIUM;
test("isolated handoff: delayed input, uncertain delivery and tab replacement", { skip: !executable, timeout: 150000 }, async t => {
  const home = await makeHome();
  const submissions = [];
  const site = createServer(async (req, res) => {
    if (req.method === "POST") {
      let body = "";
      req.setEncoding("utf8");
      for await (const part of req) body += part;
      submissions.push({ original: req.url === "/original", complete: body === "前缀末字" });
      return res.end("ok");
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(`<!doctype html><title>Offline form</title><form><input autofocus><button>Send</button></form>
      <script>document.querySelector('form').onsubmit = e => { e.preventDefault();
        fetch(location.pathname, {method:'POST', body:document.querySelector('input').value}); };</script>`);
  });
  let chrome, cdp;
  t.after(async () => {
    cdp?.close();
    await chrome?.close();
    await stopBridge(home);
    site.closeAllConnections(); site.close();
  });
  const demo = await listen(site);
  const probeServer = createServer();
  const url = await listen(probeServer);
  await new Promise(resolve => probeServer.close(resolve));
  const env = { FNAB_HOME: home, FNAB_GATEWAY_DEV: "1", FNAB_WWW_DIR: join(process.cwd(), "web"), FNAB_GATEWAY_PORT: new URL(url).port };
  const boot = await runCli(["nodejs", "--sdk-path", SDK_PATH], { env, input: `
    const task = await createTaskSpace("offline-form");
    await task.page("p1").goto("${demo}/original");
  ` });
  assert.equal(boot.status, 0, "private bridge startup");
  const state = async () => (await (await fetch(url + "/api/state")).json()).spaces[0];
  const { id } = await state();
  async function api(action, body) {
    const r = await fetch(`${url}/api/space/${id}/${action}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000),
    });
    assert.equal(r.status, 200, action);
    return r.json();
  }
  chrome = await launchChromium({ binaryPath: executable, userDataDir: join(home, "viewer", "profile") });
  cdp = CdpConnection.fromPipe(chrome.readStream, chrome.writeStream);
  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  const rpc = (method, params = {}) => cdp.send(method, params, sessionId);
  const errors = [];
  cdp.onEvent(e => { if (e.method === "Runtime.exceptionThrown") errors.push(e.params.exceptionDetails.text); });
  await rpc("Page.enable"); await rpc("Runtime.enable");
  await rpc("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await rpc("Emulation.setTouchEmulationEnabled", { enabled: true });
  await rpc("Page.addScriptToEvaluateOnNewDocument", { source: `(${networkFixture})()` });
  async function ev(expression) {
    const result = await rpc("Runtime.evaluate", { expression, returnByValue: true });
    assert.ok(!result.exceptionDetails, result.exceptionDetails?.text);
    return result.result.value;
  }
  const visible = expression => until(() => ev(expression), expression);
  async function tap(selector) {
    const point = await ev(`(() => { const b = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
      return b.width && {x:b.left+b.width/2, y:b.top+b.height/2}; })()`);
    assert.ok(point, `missing control ${selector}`);
    await rpc("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
    await rpc("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  }
  async function load() {
    await ev("window.previousViewer = true");
    await rpc("Page.navigate", { url: url + "/" });
    await visible("!window.previousViewer && document.readyState==='complete' && !!document.getElementById('stage') && !stage.hidden && !!document.getElementById('frame')?.naturalWidth");
  }
  async function prepare(fault, withSpare = false) {
    await ev(`if (location.origin === '${url}') sessionStorage.clear()`);
    await rpc("Page.navigate", { url: "about:blank" });
    await api("hand-off", {});
    if (withSpare && (await state()).tabs.length < 2) await api("nav", { action: "new", targetId: (await state()).activeTargetId });
    const original = (await state()).activeTargetId;
    await api("nav", { action: "goto", url: demo + "/original", targetId: original });
    await until(async () => (await state()).tabs.some(tab => tab.targetId === original && tab.title === "Offline form"), "form ready");
    await load();
    await visible("!kbdBtn.disabled");
    submissions.length = 0;
    await tap("#kbdBtn");
    await visible("document.activeElement===ime && probe.events.includes('focusEditable')");
    await ev(`probe.fault=${JSON.stringify(fault)}`);
    await rpc("Input.insertText", { text: "前缀" });
    await rpc("Input.insertText", { text: "末字" });
    for (const type of ["keyDown", "keyUp"]) await rpc("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    if (fault.type !== "hand-back") await visible("!!probe.release");
    await tap("#controlBtn"); await visible("!!probe.release");
    return original;
  }
  const release = () => ev("probe.release(); delete probe.release");
  const one = [{original:true, complete:true}];
  await t.test("confirmed delay: both text events precede one submit and one hand-back", async () => {
    await prepare({ type:"text", after:true });
    await visible("controlLabel.innerText.includes('同步')");
    assert.deepEqual(await ev("probe.events"), ["focusEditable", "text"]);
    await release(); await visible("controlLabel.innerText==='接管' && !stage.hidden");
    await until(() => submissions.length, "submit");
    assert.deepEqual(submissions, one);
    assert.deepEqual(await ev("probe.events"), ["focusEditable", "text", "text", "Enter", "hand-back"]);
  });
  await t.test("tap on another tab cannot discard the last queued character while handing back", async () => {
    await prepare({type:"text", after:true}, true);
    await tap(".tab:not(.active)"); await release();
    await visible("!stage.hidden && !controlBtn.disabled");
    assert.deepEqual(await ev("probe.events"), ["focusEditable", "text", "text", "Enter", "hand-back"]);
    await until(() => submissions.length, "submit");
    assert.deepEqual(submissions, one);
  });
  for (const after of [false, true]) await t.test(`lost Enter ${after ? "receipt" : "request"}: reconnect and refresh stay paused until checked`, async () => {
    const original = await prepare({ type:"Enter", after, drop:true }, true);
    if (after) await until(() => submissions.length, "server received submit");
    await ev("probe.offline=true"); await release();
    await visible("connectionTitle.innerText.includes('无法读取')");
    await ev("probe.offline=false"); await tap("#retryBtn");
    await visible("!stage.hidden");
    assert.equal((await state()).control, "user");
    assert.deepEqual(submissions, after ? one : []);
    assert.deepEqual(await ev("probe.events"), ["focusEditable", "text", "text", "Enter"]);
    assert.equal(await ev("kbdBtn.disabled && controlBtn.disabled"), true, "automatic recovery re-enabled writes");
    await load();
    assert.ok(await ev("kbdBtn.disabled && controlBtn.disabled && document.body.innerText.includes('提交')"));
    assert.ok(await ev("inputReview.scrollWidth<=innerWidth && reviewInputBtn.offsetHeight>=44"));
    assert.deepEqual(await ev("JSON.parse(sessionStorage.getItem('fnab:input-review:v1'))"), [[id, original]]);
    if (after) {
      const other = (await state()).tabs.find(tab => tab.targetId !== original).targetId;
      await api("activate-tab", {targetId:other});
      await visible("!stage.hidden && reviewInputBtn.disabled && reviewInputText.innerText.includes('切回原标签')");
      assert.ok(await ev("kbdBtn.disabled && controlBtn.disabled && delegateMoreBtn.disabled"));
      await api("activate-tab", {targetId:original});
      await visible("!stage.hidden && !reviewInputBtn.disabled");
    }
    await tap("#reviewInputBtn"); await visible("!kbdBtn.disabled && !controlBtn.disabled");
    assert.equal(await ev("sessionStorage.getItem('fnab:input-review:v1')"), null);
    assert.deepEqual(await ev("probe.events"), []);
    assert.deepEqual(submissions, after ? one : []);
  });
  await t.test("lost hand-back receipt: re-read ownership without a second hand-back or submission", async () => {
    await prepare({ type:"hand-back", after:true, drop:true });
    await until(() => submissions.length, "submit");
    assert.equal((await state()).control, "agent");
    await release();
    await visible("!stage.hidden && controlLabel.innerText==='接管'");
    assert.ok(await ev("kbdBtn.disabled && inputReview.hidden"));
    assert.deepEqual(await ev("probe.events"), ["focusEditable", "text", "text", "Enter", "hand-back"]);
    assert.deepEqual(submissions, one);
  });
  await t.test("state disconnect before the acknowledgement: late success cannot finish or silently unlock handoff", async () => {
    await prepare({ type:"Enter", after:true });
    await until(() => submissions.length, "submit");
    await ev("probe.offline=true");
    await visible("connectionTitle.innerText.includes('无法读取')");
    await ev("probe.offline=false"); await tap("#retryBtn"); await visible("!stage.hidden");
    await release(); await visible("probe.status === 200");
    assert.deepEqual(submissions, one);
    assert.equal((await state()).control, "user");
    assert.ok(await ev("controlBtn.disabled && kbdBtn.disabled"), "lost state poll discarded the pending input guard");
    await tap("#reviewInputBtn"); await visible("!kbdBtn.disabled");
  });
  await t.test("an old Enter cannot run during a later manual takeover of the same tab", async () => {
    await prepare({ type:"Enter" });
    await api("hand-back", {}); await api("hand-off", {});
    await release(); await visible("!!probe.status");
    assert.equal(await ev("probe.status"), 409, "late Enter was accepted across a control round trip");
    assert.deepEqual(submissions, []);
  });
  for (const replace of [false, true]) await t.test(`delayed hand-back cannot follow ${replace ? "a closed and newly opened tab" : "an external tab switch"}`, async () => {
    const original = await prepare({ type:"hand-back" }, true);
    await until(() => submissions.length, "submit");
    const spare = (await state()).tabs.find(tab => tab.targetId !== original).targetId;
    if (replace) {
      await api("close-tab", {targetId:original});
      await api("nav", {action:"new", targetId:spare});
    } else await api("activate-tab", {targetId:spare});
    const next = (await state()).activeTargetId;
    assert.notEqual(next, original);
    await release(); await visible("!!probe.status && !stage.hidden");
    const current = await state();
    assert.equal(current.activeTargetId, next);
    assert.deepEqual(submissions, one);
    assert.equal(current.control, "user", "stale request handed the new tab to Agent");
    assert.equal(await ev("probe.status"), 409);
    assert.match(await ev("toast.textContent"), /标签/);
  });
  assert.deepEqual(errors, []);
});
