// Real Chromium + local HTTP fake gateway. Covers visibilitychange/pagehide/
// pageshow (bfcache) interleaved with delayed input acknowledgements.
// Opt-in, offline: FNAB_TEST_CHROMIUM=<path> node --test test/background-recovery.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

const executable = process.env.FNAB_TEST_CHROMIUM;
const pageHtml = await readFile(new URL("../web/index.html", import.meta.url));

function task(id) {
  return { id, control: "user", libraryScope: "fixture-" + id, name: `任务 ${id}`, activeTargetId: `${id}-1`,
    tabs: [{ targetId: `${id}-1`, title: "项目记录", url: "http://192.168.31.2:8080/docs" }, { targetId: `${id}-2`, title: "参考资料" }] };
}

test("background return: delayed input, task/tab switch, leave view and bfcache restore", { skip: !executable, timeout: 120000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), "fnab-background-"));
  const spaces = [task(1), task(2)];
  const inputs = [], changes = [], frames = [];
  let hold = null, holdType = null, jpeg = "";
  const server = createServer(async (req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    const p = u.pathname;
    if (p === "/app/fn-agent-browser/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(pageHtml);
      return;
    }
    if (p === "/other") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<!doctype html><title>Other</title><h1>Other</h1>");
      return;
    }
    if (p.startsWith("/app/fn-agent-browser/api/")) {
      const route = p.slice("/app/fn-agent-browser/api/".length).split("?")[0];
      let raw = "";
      for await (const c of req) raw += c;
      const body = raw ? JSON.parse(raw) : {};
      const send = (data, code = 200) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(data)); };
      if (route === "state") return send({ spaces, isAdmin: true });
      if (route === "help") return send({ host: "127.0.0.1", remotePort: 18770 });
      const m = /^space\/(\d+)\/(.+)$/.exec(route);
      if (!m) return send({ ok: true });
      const id = Number(m[1]), action = m[2];
      const s = spaces.find(x => x.id === id);
      if (action === "frame") {
        frames.push(id);
        return send({ targetId: s.activeTargetId, jpeg, seq: 1, width: 1280, height: 720 });
      }
      if (action === "input") {
        inputs.push({ id, ...body });
        const kind = body.type === "key" ? body.key : body.type;
        if (holdType === kind) {
          holdType = null;
          await new Promise(resolve => { hold = { resolve, kind }; });
          hold = null;
        }
        return send({ ok: true, focused: true });
      }
      if (action === "focus") return send({ editable: false });
      if (action === "nav") return send(body.action === "status" ? { back: false, forward: false, loading: false } : { ok: true });
      if (action === "activate-tab") {
        changes.push([id, "activate-tab", body.targetId]);
        s.activeTargetId = body.targetId;
        return send({ ok: true });
      }
      if (action === "hand-back" || action === "hand-off" || action === "pause" || action === "resume") {
        changes.push([id, action]);
        s.control = action === "hand-off" ? "user" : action === "hand-back" ? "agent" : s.control;
        return send({ ok: true, control: s.control });
      }
      return send({ ok: true });
    }
    res.writeHead(404); res.end("not found");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  const url = base + "/app/fn-agent-browser/";

  const browser = spawn(executable, [
    "--headless=new", "--disable-gpu", "--no-first-run", "--disable-sync", "--disable-extensions",
    "--disable-component-update", "--disable-background-networking", "--disable-default-apps",
    "--remote-debugging-pipe", `--user-data-dir=${home}/profile`, "about:blank",
  ], { env: { HOME: home, LANG: "C.UTF-8", PATH: "/usr/bin:/bin" }, stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"] });
  let seq = 0, buf = "";
  const pending = new Map();
  const errors = [];
  browser.stdio[4].setEncoding("utf8").on("data", c => {
    buf += c; let e;
    while ((e = buf.indexOf("\0")) !== -1) {
      const m = JSON.parse(buf.slice(0, e)); buf = buf.slice(e + 1);
      if (m.id) {
        const p = pending.get(m.id); pending.delete(m.id);
        if (m.error) p.reject(Error(m.error.message)); else p.resolve(m.result);
      } else if (m.method === "Runtime.exceptionThrown") {
        errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
      }
    }
  });
  t.after(async () => {
    if (hold) { const h = hold; hold = null; h.resolve(); }
    if (browser.exitCode === null && !browser.signalCode) {
      const timer = setTimeout(() => browser.kill("SIGKILL"), 1800);
      rpc("Browser.close").catch(() => {});
      await once(browser, "exit");
      clearTimeout(timer);
    }
    server.close();
    await rm(home, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
    assert.deepEqual(errors, []);
  });
  function rpc(method, params = {}, sid) {
    return new Promise((resolve, reject) => {
      const id = ++seq; pending.set(id, { resolve, reject });
      const msg = { id, method, params };
      if (sid) msg.sessionId = sid;
      browser.stdio[3].write(JSON.stringify(msg) + "\0");
    });
  }
  const viewer = await rpc("Target.createTarget", { url: "about:blank" });
  const as = (await rpc("Target.attachToTarget", { targetId: viewer.targetId, flatten: true })).sessionId;
  const spare = await rpc("Target.createTarget", { url: "about:blank" });
  await rpc("Target.activateTarget", { targetId: viewer.targetId });
  const bs = (await rpc("Target.attachToTarget", { targetId: spare.targetId, flatten: true })).sessionId;
  await rpc("Page.enable", {}, as);
  await rpc("Runtime.enable", {}, as);
  const ev = async expression => {
    const r = await rpc("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, as);
    if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  const until = async (expr, ms = 8000) => {
    const end = Date.now() + ms;
    while (!(await ev(expr))) {
      assert.ok(Date.now() < end, "timeout: " + expr);
      await wait(30);
    }
  };
  const gen = await rpc("Runtime.evaluate", { expression: `(()=>{const c=document.createElement('canvas');c.width=1280;c.height=720;const g=c.getContext('2d');g.fillStyle='#eef';g.fillRect(0,0,1280,720);return c.toDataURL('image/jpeg').split(',')[1]})()`, returnByValue: true }, bs);
  jpeg = gen.result.value;
  const activateViewer = async () => { await rpc("Target.activateTarget", { targetId: viewer.targetId }); await wait(150); };
  const hideViewer = async () => { await rpc("Target.activateTarget", { targetId: spare.targetId }); await wait(150); };
  const writes = () => inputs.filter(x => !["hitEditable", "focusEditable", "move", "wheel"].includes(x.type));
  const resetCounts = () => { inputs.length = 0; changes.length = 0; frames.length = 0; };
  async function reloadViewer() {
    await activateViewer();
    await ev("window.__old=true").catch(() => {});
    await rpc("Page.navigate", { url }, as);
    await wait(200);
    await until("!window.__old && document.readyState==='complete' && !!document.getElementById('stage')");
    await until("!stage.hidden && document.querySelector('#frame').naturalWidth>0 && !kbdBtn.disabled");
  }
  async function openKeyboard() {
    await ev("kbdBtn.click()");
    await until("document.activeElement===ime");
    await wait(120);
  }
  async function waitHeld() {
    const end = Date.now() + 4000;
    while (!hold && Date.now() < end) await wait(20);
    assert.ok(hold, "input request was not held");
  }
  const release = async () => { const h = hold; hold = null; h.resolve(); await wait(250); };

  await reloadViewer();

  await t.test("delayed text then background: no replay and review blocks until acknowledged", async () => {
    resetCounts();
    await openKeyboard();
    holdType = "text";
    await rpc("Input.insertText", { text: "确认" }, as);
    await waitHeld();
    assert.deepEqual(writes().map(x => [x.type, x.text]), [["text", "确认"]]);
    await hideViewer();
    assert.equal(await ev("document.hidden"), true);
    assert.ok(await ev("stage.hidden && JSON.stringify(JSON.parse(sessionStorage.getItem('fnab:input-review:v1'))) === JSON.stringify([[1,'1-1']])"));
    await release();
    await activateViewer();
    await until("!stage.hidden && document.querySelector('#frame').naturalWidth>0");
    assert.ok(await ev("!inputReview.hidden && reviewInputText.innerText.includes('勿重复提交') && kbdBtn.disabled && controlBtn.disabled && !reviewInputBtn.disabled"));
    assert.deepEqual(writes().map(x => [x.type, x.text, x.targetId]), [["text", "确认", "1-1"]], "background return must not replay input");
    await ev("reviewInputBtn.click()");
    await until("inputReview.hidden && !kbdBtn.disabled && !controlBtn.disabled");
    assert.equal(writes().length, 1);
    assert.equal(await ev("sessionStorage.getItem('fnab:input-review:v1')"), null);
  });

  await t.test("delayed Enter then task switch: review stays per task and never writes to the other task", async () => {
    resetCounts();
    await reloadViewer();
    await openKeyboard();
    await rpc("Input.insertText", { text: "确认" }, as);
    await wait(150);
    holdType = "Enter";
    for (const type of ["keyDown", "keyUp"]) await rpc("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }, as);
    await waitHeld();
    await ev("spaceSelect.value='2'; spaceSelect.dispatchEvent(new Event('change'))");
    await until("spaceSelect.value==='2' && !stage.hidden && document.querySelector('#frame').naturalWidth>0");
    await release();
    assert.deepEqual(writes().map(x => [x.id, x.type]), [[1, "text"], [1, "key"]], "no writes to task 2");
    await ev("spaceSelect.value='1'; spaceSelect.dispatchEvent(new Event('change'))");
    await until("spaceSelect.value==='1' && !stage.hidden && document.querySelector('#frame').naturalWidth>0");
    await until("!inputReview.hidden && !reviewInputBtn.disabled");
    assert.ok(await ev("reviewInputText.innerText.includes('勿重复提交') && kbdBtn.disabled && controlBtn.disabled"));
    assert.deepEqual(writes().map(x => [x.id, x.type]), [[1, "text"], [1, "key"]]);
    await ev("reviewInputBtn.click()");
    await until("inputReview.hidden && !kbdBtn.disabled");
  });

  await t.test("delayed text then tab switch: review requires returning to the original tab", async () => {
    resetCounts();
    await reloadViewer();
    await openKeyboard();
    holdType = "text";
    await rpc("Input.insertText", { text: "标签" }, as);
    await waitHeld();
    await ev("document.querySelector('.tab:not(.active)').click()");
    await until("document.querySelector('.tab.active').innerText.includes('参考资料') && !stage.hidden");
    await release();
    await until("!inputReview.hidden && reviewInputBtn.disabled");
    assert.ok(await ev("reviewInputText.innerText.includes('请切回原标签') && kbdBtn.disabled"));
    await ev("document.querySelector('.tab:not(.active)').click()");
    await until("document.querySelector('.tab.active').innerText.includes('项目记录') && !stage.hidden && !reviewInputBtn.disabled");
    assert.deepEqual(changes.map(x => x[1]), ["activate-tab", "activate-tab"]);
    assert.deepEqual(writes().map(x => [x.type, x.text, x.targetId]), [["text", "标签", "1-1"]]);
    await ev("reviewInputBtn.click()");
    await until("inputReview.hidden && !kbdBtn.disabled");
  });

  await t.test("delayed hand-back drain then background: hand-back is cancelled, not sent later", async () => {
    resetCounts();
    await reloadViewer();
    await openKeyboard();
    holdType = "text";
    await rpc("Input.insertText", { text: "交还" }, as);
    await waitHeld();
    await ev("controlBtn.click()");
    await until("controlLabel.innerText==='同步中…'");
    await hideViewer();
    await release();
    await activateViewer();
    await until("!stage.hidden && document.querySelector('#frame').naturalWidth>0");
    assert.deepEqual(changes, [], "hand-back must not be sent after leaving");
    assert.deepEqual(writes().map(x => [x.type, x.text]), [["text", "交还"]]);
    await until("!inputReview.hidden && !reviewInputBtn.disabled");
    await ev("reviewInputBtn.click()");
    await until("inputReview.hidden && !kbdBtn.disabled");
    assert.deepEqual(changes, []);
  });

  await t.test("leave view then bfcache back keeps the paused state until manual reconnect", async () => {
    resetCounts();
    await reloadViewer();
    await ev("leaveBtn.click()");
    await until("connectionTitle.innerText==='已退出查看' && stage.hidden");
    assert.ok(await ev("!retryBtn.hidden && kbdBtn.disabled"));
    await ev("window.__ps=[]; addEventListener('pageshow', e=>__ps.push(e.persisted)); true");
    const pausedFrames = frames.length;
    await rpc("Page.navigate", { url: base + "/other" }, as);
    await until("location.pathname==='/other' && document.readyState==='complete'");
    await rpc("Runtime.evaluate", { expression: "history.back()" }, as);
    await until("location.pathname==='/app/fn-agent-browser/' && document.readyState==='complete' && !!document.getElementById('stage')");
    await wait(900);
    assert.ok(await ev("Array.isArray(window.__ps) && window.__ps.includes(true)"), "page was not restored from bfcache");
    assert.ok(await ev("stage.hidden && connectionTitle.innerText==='已退出查看' && !retryBtn.hidden && kbdBtn.disabled && !document.getElementById('frame').naturalWidth"), "bfcache restore must not clear an explicit leave-view pause");
    assert.equal(frames.length, pausedFrames, "paused view must not restart frame polling on restore");
    assert.deepEqual(writes(), []);
    await ev("retryBtn.click()");
    await until("!stage.hidden && document.querySelector('#frame').naturalWidth>0 && !kbdBtn.disabled");
    assert.deepEqual(writes(), []);
  });
});
