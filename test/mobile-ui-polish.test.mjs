import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

const executable = process.env.FNAB_TEST_CHROMIUM;
const page = await readFile(new URL("../web/index.html", import.meta.url));
const url = "http://127.0.0.1/app/fn-agent-browser/";

// B3.4: phone hit targets and keyboard-safe toast. Static checks run everywhere;
// the layout checks use a disposable Chromium with an offline synthetic API.
test("mobile UI CSS keeps 44px targets and lifts toast above the keyboard", () => {
  const html = page.toString("utf8");
  for (const snippet of [
    ".closeTab { width: 44px; height: 44px; margin-right: 2px; }",
    "#addrReloadMobile { display: inline-grid; width: 44px; height: 44px; }",
    "#libraryTabs #libraryClose { right: 10px; width: 44px; height: 44px; min-height: 44px; }",
    "#sheetBox #sheetClose { width: 44px; height: 44px; top: 2px; right: 8px; font-size: 22px; }",
    ".delegate-head .sheet-close { position: static; flex: none; width: 44px; height: 44px; font-size: 22px; }",
    "#morePanel .close-row button { width: 100%; height: 44px;",
    "#connection button { margin: 4px; min-height: 44px;",
    ".guide .btns button { flex: 1; min-height: 44px;",
    ".lib-search .enter-btn {\n    height: 44px; min-width: 44px;",
    ".row-ico-btn {\n    width: 44px; height: 44px;",
    ".save-pill { height: 44px;",
    "#controlBtn { min-width: 44px; height: 44px; min-height: 44px;",
    "toastEl.style.bottom = Math.max(12, Math.round(layoutH - vvBottom + 12)) + \"px\";",
  ]) assert.ok(html.includes(snippet), `missing mobile UI rule: ${snippet}`);
  assert.match(html, /#helpClose \{[^}]*width: 44px; height: 44px;/);
  assert.match(html, /\.guide-browse-cta button\.primary \{\s*min-height: 44px;/);
});

async function launch(t) {
  const home = await mkdtemp(join(tmpdir(), "fnab-mobile-ui-"));
  const browser = spawn(executable, [
    "--headless", "--disable-gpu", "--no-first-run", "--disable-sync", "--disable-extensions",
    "--disable-component-update", "--disable-background-networking", "--disable-default-apps",
    "--host-resolver-rules=MAP * ~NOTFOUND", "--proxy-server=127.0.0.1:1",
    "--remote-debugging-pipe", `--user-data-dir=${home}/profile`, "about:blank",
  ], { env: { HOME: home, LANG: "C.UTF-8", PATH: "/usr/bin:/bin" }, stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"] });
  let seq = 0, buffer = "", sessionId, mode = "normal";
  const pending = new Map(), errors = [];
  browser.stderr.on("data", () => {});
  const exit = once(browser, "exit");
  exit.then(() => { for (const { reject } of pending.values()) reject(Error("Chromium exited")); });
  function rpc(method, params = {}, sid = sessionId) {
    return new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      browser.stdio[3].write(JSON.stringify({ id, sessionId: sid, method, params }) + "\0");
    });
  }
  t.after(async () => {
    if (browser.exitCode === null && !browser.signalCode) {
      const timer = setTimeout(() => browser.kill("SIGKILL"), 1800);
      rpc("Browser.close").catch(() => {});
      await exit;
      clearTimeout(timer);
    }
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    assert.deepEqual(errors, []);
  });
  const spaces = [{
    id: 1, control: "user", libraryScope: "fixture-1",
    name: "一个非常非常长的任务名称用于检查窄屏顶部空间选择器是否会溢出或遮挡",
    activeTargetId: "1-1",
    tabs: [
      { targetId: "1-1", title: "项目记录", url: "http://192.168.31.2:8080/docs" },
      { targetId: "1-2", title: "参考资料", url: "http://192.168.31.2:8080/ref" },
    ],
  }];
  const images = {};
  browser.stdio[4].setEncoding("utf8").on("data", chunk => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf("\0")) !== -1) {
      const msg = JSON.parse(buffer.slice(0, end));
      const { id, method, params, result, error } = msg;
      buffer = buffer.slice(end + 1);
      if (id) {
        const p = pending.get(id);
        pending.delete(id);
        if (error) p.reject(Error(error.message)); else p.resolve(result);
      } else if (method === "Runtime.exceptionThrown") {
        errors.push(params.exceptionDetails.exception?.description || params.exceptionDetails.text);
      } else if (method === "Fetch.requestPaused") {
        const { requestId, request } = params;
        function send(data, responseCode = 200) {
          return rpc("Fetch.fulfillRequest", {
            requestId, responseCode,
            responseHeaders: [{ name: "Content-Type", value: (data === page ? "text/html" : "application/json") + ";charset=utf-8" }],
            body: (data === page ? page : Buffer.from(JSON.stringify(data))).toString("base64"),
          }).catch(() => {});
        }
        if (request.url === url) send(page);
        else if (request.url.startsWith(url + "api/")) {
          const route = request.url.slice(url.length + 4);
          const [path] = route.split("?");
          if (path === "state") {
            if (mode === "err") return send({ error: "服务暂不可用" }, 502);
            return send({
              isAdmin: true, hasPersonalSpace: mode !== "empty", canBrowse: true,
              spaces: mode === "empty" ? [] : structuredClone(spaces),
              users: [{ uid: 1001, name: "本机示例用户" }], authorizedUids: [], tokens: [],
              downloadDir: "/share/original", auditTail: [], agents: [],
            });
          }
          if (path === "library") return send({
            favorites: [{ id: "f1", name: "示例收藏", url: "https://example.invalid/page" }],
            shortcuts: [{ id: "s1", name: "示例快捷", url: "https://example.invalid/" }], history: [],
          });
          const [, sid, action] = path.split("/");
          const s = spaces.find(x => x.id === Number(sid));
          if (!s) return send({});
          if (action === "frame") {
            if (mode === "err") return send({ error: "frame failed" }, 502);
            return send({ targetId: s.activeTargetId, jpeg: images[s.activeTargetId] || images["1-1"], seq: 1, width: 1280, height: 720 });
          }
          if (action === "nav" && request.postData && JSON.parse(request.postData).action === "status") {
            return send({ back: true, forward: false, loading: false });
          }
          return send({ ok: true });
        } else send({}, 404);
      }
    }
  });
  const { targetId } = await rpc("Target.createTarget", { url: "about:blank" });
  ({ sessionId } = await rpc("Target.attachToTarget", { targetId, flatten: true }));
  await rpc("Page.enable");
  await rpc("Runtime.enable");
  await rpc("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
  await rpc("Page.addScriptToEvaluateOnNewDocument", { source: `
    (() => {
      const listeners = { resize: [], scroll: [] };
      const state = { width: 390, height: 844, offsetTop: 0, offsetLeft: 0, scale: 1 };
      const fakeVV = {
        get width() { return state.width; }, get height() { return state.height; },
        get offsetTop() { return state.offsetTop; }, get offsetLeft() { return state.offsetLeft; },
        get scale() { return state.scale; },
        addEventListener(type, fn) { if (listeners[type]) listeners[type].push(fn); },
        removeEventListener(type, fn) { if (listeners[type]) listeners[type] = listeners[type].filter(x => x !== fn); },
      };
      Object.defineProperty(window, "visualViewport", { configurable: true, get: () => fakeVV });
      window.__setVV = (next) => { Object.assign(state, next); for (const fn of listeners.resize) fn(); for (const fn of listeners.scroll) fn(); };
    })();
  ` });
  const ev = async expression => {
    const x = await rpc("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (x.exceptionDetails) throw Error(x.exceptionDetails.exception?.description || x.exceptionDetails.text);
    return x.result.value;
  };
  async function until(cond, timeout = 6000) {
    const deadline = Date.now() + timeout;
    while (!(await (typeof cond === "string" ? ev(cond) : cond()))) {
      if (Date.now() > deadline) throw Error("timeout: " + cond);
      await wait(25);
    }
  }
  async function size(w, h) {
    await rpc("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: true });
    await rpc("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
    await rpc("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }, { name: "prefers-reduced-motion", value: "reduce" }] });
    await ev(`window.__setVV && window.__setVV({width:${w},height:${h},offsetTop:0,offsetLeft:0,scale:1})`).catch(() => {});
    await wait(160);
  }
  async function load() {
    await rpc("Page.navigate", { url });
    await wait(160);
    await until('document.readyState === "complete" && !!document.getElementById("stage")');
  }
  async function tap(sel) {
    const [x, y] = await ev(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
    await rpc("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y, id: 0 }] });
    await rpc("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await wait(130);
  }
  return { rpc, ev, until, size, load, tap, images, errors, setMode: m => { mode = m; } };
}

const scan = `(() => {
  const out = { innerWidth, innerHeight, overflowX: document.documentElement.scrollWidth > innerWidth, small: [] };
  const visible = el => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden'; };
  for (const el of document.querySelectorAll('button, [role=button], select, input, a')) {
    if (el.id === 'ime' || el.closest('[hidden]') || el.closest('.sprite') || el.disabled) continue;
    if (el.matches('input[type=checkbox], input[type=radio]')) continue; // wrapped by a full-row label
    if (!visible(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 44 || r.height < 44) out.small.push({ id: el.id || el.className || el.tagName, w: Math.round(r.width), h: Math.round(r.height), text: (el.innerText || el.getAttribute('aria-label') || '').trim().slice(0, 18) });
  }
  return out;
})()`;

const noSmall = (scanResult, label) => {
  assert.equal(scanResult.overflowX, false, `${label}: horizontal overflow`);
  assert.deepEqual(scanResult.small, [], `${label}: controls smaller than 44px`);
};

test("real Chromium: phone portrait/landscape, dialogs, onboarding, error and keyboard toast", { skip: !executable, timeout: 120000 }, async t => {
  const h = await launch(t);
  for (const id of ["1-1", "1-2"]) {
    h.images[id] = await h.ev(`(() => { const c = document.createElement('canvas'); c.width = 1280; c.height = 720; const g = c.getContext('2d'); g.fillStyle = '#f2f6fc'; g.fillRect(0, 0, 1280, 720); return c.toDataURL('image/jpeg').split(',')[1]; })()`);
  }
  const ready = () => h.until("!stage.hidden && document.getElementById('frame').naturalWidth === 1280");

  await h.size(390, 844);
  await h.load();
  await ready();
  await wait(250);
  noSmall(await h.ev(scan), "390 portrait main");
  // Address editing exposes the go button; it must also be 44px.
  await h.ev("address.focus()");
  await wait(120);
  noSmall(await h.ev(scan), "390 portrait address focus");
  await h.ev("address.blur()");
  const header = await h.ev(`(() => { const s = spaceSelect.getBoundingClientRect(), b = modeBadge.getBoundingClientRect(), c = controlBtn.getBoundingClientRect(); return { overflow: topChrome.scrollWidth > innerWidth, overlap: b.right > c.left + 1, selectW: s.width, controlH: c.height }; })()`);
  assert.equal(header.overflow, false);
  assert.equal(header.overlap, false);
  assert.ok(header.selectW > 0 && header.controlH >= 44, JSON.stringify(header));

  // More panel
  await h.tap("#moreBtn");
  await h.until("morePanel.classList.contains('open')");
  await wait(150);
  noSmall(await h.ev(scan), "390 more panel");
  const more = await h.ev(`(() => { const p = morePanel.getBoundingClientRect(), c = moreClose.getBoundingClientRect(); return { fits: p.top >= 0 && p.bottom <= innerHeight + 1, closeH: c.height, overflowX: morePanel.scrollWidth > innerWidth }; })()`);
  assert.ok(more.fits && more.closeH >= 44 && !more.overflowX, JSON.stringify(more));
  await h.tap("#moreClose");

  // Settings sheet
  await h.tap("#settingsBtn");
  await h.until("sheet.classList.contains('open')");
  await wait(150);
  noSmall(await h.ev(scan), "390 settings sheet");
  assert.ok(await h.ev("sheetBody.scrollWidth <= sheetBody.clientWidth"));
  await h.tap("#sheetClose");

  // Library on 390 and 320
  for (const [w, hgt] of [[390, 844], [320, 568]]) {
    await h.size(w, hgt);
    await wait(200);
    await h.tap("#homeBtn");
    await h.until("library.classList.contains('open') && !!libraryBody.querySelector('.libAdd')");
    await wait(180);
    noSmall(await h.ev(scan), `${w} library`);
    assert.ok(await h.ev("libraryBody.scrollWidth <= libraryBody.clientWidth && libraryBox.scrollWidth <= innerWidth"), `${w} library overflow`);
    await h.tap("#libraryClose");
    await h.until("!library.classList.contains('open')");
  }

  // Landscape toolbar and dock
  await h.size(844, 390);
  await wait(400);
  if (await h.ev("document.body.classList.contains('chrome-hidden')")) await h.tap("#chromeToggleBtn");
  await wait(300);
  noSmall(await h.ev(scan), "844 landscape toolbar");

  // Keyboard open: toast must remain above the IME.
  await h.size(390, 844);
  await wait(300);
  await h.ev(`(() => { ime.focus(); window.__setVV({ height: 460, offsetTop: 0, scale: 1 }); return true; })()`);
  await h.until("document.body.classList.contains('kb-open')");
  await h.ev(`(() => { toast.textContent = '已切回触屏模式'; toast.style.display = 'block'; window.__setVV({ height: 460, offsetTop: 0, scale: 1 }); return true; })()`);
  await wait(150);
  const kb = await h.ev(`(() => { const t = toast.getBoundingClientRect(), hd = topChrome.firstElementChild.getBoundingClientRect(); return { vvH: visualViewport.height, top: t.top, bottom: t.bottom, headerBottom: hd.bottom }; })()`);
  assert.ok(kb.bottom <= kb.vvH && kb.top >= kb.headerBottom, `toast must be visible above keyboard: ${JSON.stringify(kb)}`);
  await h.ev(`(() => { toast.style.display = 'none'; ime.blur(); window.__setVV({ width: 390, height: 844, offsetTop: 0, offsetLeft: 0, scale: 1 }); return true; })()`);
  await h.until("!document.body.classList.contains('kb-open')");

  // Onboarding (no space) at portrait and landscape
  h.setMode("empty");
  for (const [w, hgt] of [[390, 844], [320, 568], [844, 390]]) {
    await h.size(w, hgt);
    await h.load();
    await h.until("empty.offsetHeight > 0");
    await wait(200);
    noSmall(await h.ev(scan), `${w} onboarding`);
  }

  // Error recovery entry
  h.setMode("err");
  await h.size(390, 844);
  await h.load();
  await h.until("connectionTitle.innerText.length > 0 && !connection.hidden");
  await wait(250);
  noSmall(await h.ev(scan), "390 error recovery");
  assert.ok(await h.ev("retryBtn.getBoundingClientRect().height >= 44"));
});
