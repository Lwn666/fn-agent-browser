import { changeLibrary } from "../src/bridge/library.mjs";
// Opt-in, offline, no npm dependencies. Example (Linux):
// FNAB_TEST_CHROMIUM=/usr/lib/chromium/chromium node --test test/workspace-browser.test.mjs
// Set FNAB_TEST_SCREENSHOTS to an existing directory to save redacted samples.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

const executable = process.env.FNAB_TEST_CHROMIUM;
const shots = process.env.FNAB_TEST_SCREENSHOTS;
const url = "http://127.0.0.1/app/fn-agent-browser/";
const page = await readFile(new URL("../web/index.html", import.meta.url));

// Chromium pipes keep the test local. Intercept even unknown requests, use a
// temporary profile, and don't depend on a live web server or an installed app.
async function launch(t, handle, live) {
  const home = await mkdtemp(join(tmpdir(), "fnab-workspace-"));
  const browser = spawn(executable, [
    "--headless", "--disable-gpu", "--no-first-run", "--disable-sync", "--disable-extensions",
    ...(live?.hideScrollbars ? ["--hide-scrollbars"] : []), // same as bridge/chrome.mjs
    "--disable-component-update", "--disable-background-networking", "--disable-default-apps",
    "--host-resolver-rules=MAP * ~NOTFOUND", "--proxy-server=127.0.0.1:1",
    "--remote-debugging-pipe", `--user-data-dir=${home}/profile`, "about:blank",
  ], { env: { HOME: home, LANG: "C.UTF-8", PATH: "/usr/bin:/bin" }, stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"] });
  let seq = 0, buffer = "", sessionId, stderr = "";
  const pending = new Map(), errors = [];
  browser.stderr.on("data", d => { stderr = (stderr + d).slice(-600); });
  const exit = once(browser, "exit");
  exit.then(() => { for (const { reject } of pending.values()) reject(Error(`Chromium exited: ${stderr}`)); });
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
  browser.stdio[4].setEncoding("utf8").on("data", chunk => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf("\0")) !== -1) {
      const msg = JSON.parse(buffer.slice(0, end));
      const { id, method, params, result, error } = msg;
      if (!id && live) live.event?.(msg);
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
          }).catch(e => { if (!/Invalid InterceptionId|Invalid requestId|Chromium exited/.test(e.message)) errors.push(e.message); });
        }
        if (request.url === url) send(page);
        else if (request.url.startsWith(url + "api/")) handle(request.url.slice(url.length + 4), JSON.parse(request.postData || "{}"), send,
          request.method, () => rpc("Fetch.failRequest", { requestId, errorReason: "InternetDisconnected" }));
        else send({}, 404);
      }
    }
  });
  const { targetId } = await rpc("Target.createTarget", { url: "about:blank" });
  if (live) return { targetId, rpc };
  ({ sessionId } = await rpc("Target.attachToTarget", { targetId, flatten: true }));
  await rpc("Page.enable");
  await rpc("Runtime.enable");
  await rpc("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
  return rpc;
}

function task(id, control = "user") {
  return { id, control, libraryScope: "fixture-" + id, name: `任务 ${String.fromCharCode(64 + id)}`, activeTargetId: `${id}-1`,
    tabs: [{ targetId: `${id}-1`, title: "项目记录", url: "http://192.168.31.2:8080/docs" }, { targetId: `${id}-2`, title: "参考资料" }] };
}

test("real workspace with offline API", { skip: !executable, timeout: 360000 }, async t => {
  let spaces = [task(1), task(2)], stateCode = 200, frameCode = 200, holdState, holdFrame, holdInput, holdChange;
  let directory = "/share/original", frameErrors = 0, states = 0, frames = 0, nextImage;
  const images = {}, inputs = [], changes = [], auth = [], transfers = [];
  const docText = "# 示例\n\n见 [docs/DISTRIBUTION.md](docs/DISTRIBUTION.md) 与 [外部](https://example.invalid)。\n" + "长段落与 **重点** <script>\n".repeat(90) + "\n```sh\necho hi\n```\n";
  let tokenFixture, tokenRoute, library, holdNav, canGoBack = true;
  const rpc = await launch(t, (route, body, send) => {
    const [path, query] = route.split("?");
    if (path === "space/1/transfer" && ["begin", "chunk", "cancel"].includes(body.op)) {
      transfers.push(body);
      return send({ id: "local-job" });
    }
    if (path === "space/1/transfer" && body.op === "prepare") return send({ documentId: "fixture", inputs: [3] });
    if (path === "space/1/transfer") return send({ manualUploads: true, manualDownloads: true, armed: true, jobs: [
      { id: "1", status: "下载中", name: "项目附件.zip", total: 16777216, bytes: 9437184 },
      { id: "3", status: "待保存", name: "fixture.<b>", total: 1, bytes: 1 },
      { id: "2", status: "待保存", name: "会议纪要.pdf", total: 1048576, bytes: 1048576 },
    ] });
    if (path === "library") {
      try { library = changeLibrary(library, body); return send(library); }
      catch (e) { return send({ error: e.message }, 400); }
    }
    if (path === "state") {
      states++;
      const data = structuredClone({ spaces, users: [{ uid: 1001, name: "本机示例用户" }], authorizedUids: auth,
        tokens: [{ id: "sample", name: "示例设备" }], downloadDir: directory, auditTail: [{ at: "2026-03-20T13:05:00Z", event: "admin.token.revoke", callerName: "示例管理员" }], ...tokenFixture });
      if (holdState) { holdState.push(() => send(data, stateCode)); return; }
      return send(data, stateCode);
    }
    if (tokenRoute && /^(tokens|profiles)\//.test(path)) return tokenRoute(path, send);
    if (path === "files") {
      if (body.downloadDir === "/share/denied") return send({ error: "请选择已授权的共享目录" }, 403);
      directory = body.downloadDir;
      return send({ downloadDir: directory, ...tokenFixture });
    }
    if (path === "authorized") { auth.push(...body.uids); return send({ authorizedUids: auth }); }
    if (path === "docs/README.md" || path === "docs/PRIVACY.md" || path === "docs/TERMS.md") return send({ text: path + "\n" + docText });
    if (path === "help") return send({ host: "127.0.0.1", remotePort: 18770 });
    const [, id, action] = path.split("/");
    const s = spaces.find(x => x.id === Number(id));
    if (!s) return send({});
    if (action === "frame") {
      frames++;
      const targetId = s.activeTargetId;
      const data = { targetId, jpeg: images[targetId], seq: 1, width: 1280, height: 720, ...nextImage };
      const code = frameCode;
      if (holdFrame) { holdFrame.push(() => send(data, code)); return; }
      if (code !== 200) frameErrors++;
      const poll = new URLSearchParams(query);
      if (poll.get("since") === "1" && poll.get("wait") === "15000") {
        // A normal static long poll returns the same sequence and JPEG.
        if (frames === 2) setTimeout(() => send(data), 15000).unref();
        return;
      }
      return send(data, code);
    }
    if (action === "close-tab") {
      s.tabs = s.tabs.filter(tab => tab.targetId !== body.targetId);
      s.activeTargetId = s.tabs[0].targetId;
      return send({ ok: true });
    }
    if (["hand-off", "hand-back", "delegate", "activate-tab"].includes(action)) {
      changes.push([s.id, action]);
      const finish = (ok = true, status = 502) => {
        if (!ok) return send({ error: "请求失败" }, status);
        if (action === "activate-tab") s.activeTargetId = body.targetId;
        else s.control = action === "hand-off" ? "user" : "agent";
        return send({ ok: true, control: s.control });
      };
      if (holdChange) { holdChange.push(finish); return; }
      return finish();
    }
    if (action === "select") return send({ text:"远程选字" });
    if (action === "nav" && body.action === "status" && holdNav) return holdNav.push(send);
    if (body.action === "status") return send(action === "nav" ? {back:canGoBack,forward:!canGoBack,loading:true} : {});
    if (["input", "focus", "nav", "select"].includes(action)) {
      inputs.push({ id: s.id, action, ...body });
      if (holdInput) { holdInput.push(send); return; }
    }
    return send({ ok: true });
  });
  async function ev(expression) {
    const x = await rpc("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (x.exceptionDetails) throw Error(x.exceptionDetails.exception?.description || x.exceptionDetails.text);
    return x.result.value;
  }
  async function until(condition, timeout = 4000) {
    const deadline = Date.now() + timeout;
    while (!(await (typeof condition === "string" ? ev(condition) : condition()))) {
      if (Date.now() > deadline) assert.fail(`timeout: ${condition}, ${await ev("document.body.innerText.slice(0,200)")}`);
      await wait(25);
    }
  }
  async function size(width, height, mobile = true, dark = false, fallback = false) {
    await rpc("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile });
    await rpc("Emulation.setTouchEmulationEnabled", { enabled: mobile, maxTouchPoints: 5 });
    await rpc("Emulation.setEmulatedMedia", { features: [
      { name: "prefers-color-scheme", value: dark ? "dark" : "light" },
      { name: "prefers-reduced-motion", value: "reduce" },
      { name: "prefers-reduced-transparency", value: fallback ? "reduce" : "no-preference" },
    ] });
    await wait(120);
  }
  async function load() {
    // Each synthetic case reuses space 1. Do not inherit another case's hold;
    // persistence across a real reload is covered by handoff-recovery.test.mjs.
    await ev("try{sessionStorage.removeItem('fnab:session:v1');sessionStorage.removeItem('fnab:input-review:v1');Object.defineProperty(sessionStorage,'setItem',{configurable:true,value:()=>{}})}catch{}").catch(() => {});
    await rpc("Page.navigate", { url });
    await wait(120);
    await until('document.readyState === "complete" && !!document.getElementById("stage")');
    await ev(`window.expected = ${JSON.stringify(images)}`);
  }
  const ready = target => until(`!stage.hidden && document.getElementById('frame').src.endsWith(expected['${target}'])`);
  const switchTo = id => ev(`spaceSelect.value='${id}'; spaceSelect.dispatchEvent(new Event('change'))`);
  const point = sel => ev(`(()=>{const r=document.querySelector('${sel}').getBoundingClientRect(); if(!r.width)throw Error('hidden: ${sel}');return [r.x+r.width/2,r.y+r.height/2]})()`);
  const touch = (type, ...points) => rpc("Input.dispatchTouchEvent", { type, touchPoints: points.map(([x,y], id) => ({ x,y,id })) });
  async function tap(sel, dx = 0) {
    const [x, y] = await point(sel);
    await touch("touchStart", [x + dx, y]); await touch("touchEnd"); await wait(85);
  }
  async function swipe(x, y, dy) {
    await touch("touchStart", [x, y]);
    for (let i = 1; i <= 8; i++) { await touch("touchMove", [x, y + dy*i/8]); await wait(18); }
    await touch("touchEnd"); await wait(220);
  }
  async function click(sel) {
    const [x, y] = await point(sel);
    for (const type of ["mousePressed", "mouseReleased"]) await rpc("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
    await wait(45);
  }
  async function key(key, shift = false) {
    for (const type of ["keyDown", "keyUp"]) await rpc("Input.dispatchKeyEvent", {
      type, key, code: key, text: key === "Enter" && type === "keyDown" ? "\r" : "", modifiers: shift ? 8 : 0, windowsVirtualKeyCode: { Enter: 13, Tab: 9, Escape: 27, " ": 32 }[key],
    });
  }
  async function shot(name) {
    if (!shots) return;
    await wait(100);
    const { data } = await rpc("Page.captureScreenshot");
    await writeFile(join(shots, `${name}.png`), Buffer.from(data, "base64"));
  }
  async function blocked() {
    const n = inputs.length;
    assert.ok(await ev("stage.hidden && !document.getElementById('frame').hasAttribute('src') && kbdBtn.disabled"));
    await ev(`for(const type of ['pointerdown','pointerup']) stage.dispatchEvent(new PointerEvent(type,{clientX:150,clientY:300}));
      stage.dispatchEvent(new WheelEvent('wheel',{deltaY:44})); kbdBtn.click(); document.querySelector('[data-key=Enter]').click();
      ime.value='旧'; ime.dispatchEvent(new InputEvent('input')); ime.dispatchEvent(new CompositionEvent('compositionend',{data:'旧'}));`);
    await key("Enter"); await wait(140);
    assert.equal(inputs.length, n);
  }
  // Test JPEGs are generated in the disposable tab, never shipped in the UI.
  for (const id of [1, 2, 3]) for (const n of [1, 2]) {
    images[`${id}-${n}`] = await ev(`(()=>{let c=document.createElement('canvas'); c.width=1280;c.height=720;
      let g=c.getContext('2d'); g.fillStyle='${id === 1 ? "#f2f6fc" : "#edf8f6"}'; g.fillRect(0,0,1280,720);
      g.fillStyle='#ffffff';g.fillRect(295,170,690,380);g.textAlign='center';g.fillStyle='#233751';g.font='bold 40px sans-serif';
      g.fillText('离线示例 · ${task(id).name}',640,290);g.font='24px sans-serif';g.fillStyle='#526880';
      g.fillText('网页标签 ${n}　/　画面 01',640,342);g.fillRect(625,359,30,2);g.fillRect(639,345,2,30);
      g.fillText('仅用于本地界面验证',640,450);return c.toDataURL('image/jpeg').split(',')[1]})()`);
  }
  // Force a decode race and a late frame response even in Chromium versions
  // where abort would otherwise win. Only affects the explicitly held image.
  await rpc("Page.addScriptToEvaluateOnNewDocument", { source: `
    const decode = Image.prototype.decode;
    Image.prototype.decode = async function(){await decode.call(this); if(window.delayDecode){window.delayDecode=false;await new Promise(r=>window.releaseDecode=r)}};
    const originalFetch = fetch;
    window.fetch=(url,opts)=>{ if(window.ignoreAbort && opts) delete opts.signal; return originalFetch(url,opts) };
  ` });
  await size(1280, 720, false);
  await load(); await ready("1-1");
  await t.test("desktop: static long poll, focus survives polling, idle ownership and coordinates", async () => {
    await ev("tabs.firstChild.firstChild.focus()");
    await until(() => frames >= 2);
    const before = frames;
    await until(() => frames === before + 1, 16500);
    assert.ok(states > 8);
    assert.ok(await ev("document.activeElement===tabs.firstChild.firstChild && !stage.hidden && controlBtn.offsetHeight && modeBadge.innerText==='你已接管' && controlBtn.innerText==='交还'"));
    await ev("tabs.firstChild.firstChild.blur()");
    await shot("desktop");
    await size(1280,720,false,true); await shot("desktop-dark");
    await size(1280,720,false);
    await click("#frame");
    await until(() => inputs.some(x => x.action === "focus"));
    const hit = inputs.find(x => x.type === "click");
    assert.equal(hit.targetId, "1-1");
    assert.ok(Math.abs(hit.x - .5) < .002 && Math.abs(hit.y - .5) < .002);
  });
  await t.test("desktop header tracks history and both quick actions request new tabs", async () => {
    await until("!navBackHeader.disabled && navFwdHeader.disabled && navReloadHeader.title==='停止'");
    await ev("address.focus(); address.value='draft'");
    canGoBack = false;
    await until("navBackHeader.disabled && !navFwdHeader.disabled");
    assert.equal(await ev("address.value"), "draft");
    await ev("address.blur(); homeBtn.click()");
    await until("library.classList.contains('open')");
    holdNav = [];
    await until(() => holdNav.length > 0);
    const stale = holdNav[0];
    holdNav = null;
    canGoBack = true;
    await until("!navBackHeader.disabled && navFwdHeader.disabled", 8000);
    await stale({ back:false, forward:true });
    assert.ok(await ev("!navBackHeader.disabled && navFwdHeader.disabled"));
    await ev("libraryClose.click()");
    const count = () => inputs.filter(e => e.action === "new").length;
    const before = count();
    await ev("homeBtn.hidden=true; newTabQuick.click()");
    await until(() => count() === before + 1);
    await ev("document.dispatchEvent(new KeyboardEvent('keydown',{key:'t',ctrlKey:true}))");
    await until(() => count() === before + 2);
    await load(); await ready("1-1");
  });
  await t.test("library: phone save and search, desktop revisit and clear", async () => {
    await size(375,812,true,true);
    await tap("#homeBtn");
    await until("document.querySelector('.libAdd') !== null");
    await tap(".libAdd");
    await ev("libraryBody.querySelector('input').value='项目文档'; libraryBody.querySelectorAll('input')[1].value='docs.example.com/guide?token=hidden'");
    await tap("#libraryBody .primary");
    await until("libraryBody.innerText.includes('项目文档')");
    assert.ok(await ev("!libraryBody.innerText.includes('hidden') && libraryBox.scrollWidth<=innerWidth"));
    await shot("library-phone");
    await tap("#libraryTabs button:nth-child(4)");
    await until("libraryBody.innerText.includes('会议纪要.pdf')");
    assert.ok(await ev("libraryBody.scrollWidth<=libraryBody.clientWidth && libraryBody.querySelector('progress').value===9437184"));
    assert.ok(await ev("Array.from(libraryBody.querySelectorAll('.file-badge')).some(x => x.textContent.includes('<B>') && !x.querySelector('b'))"));
    await shot("files-phone");
    await ev(`(async () => {
      const dt = new DataTransfer(), picker = libraryBody.querySelector('input[type=file]');
      dt.items.add(new File(["手机内容"], "文档.txt"));
      picker.files = dt.files;
      await picker.onchange();
    })()`);
    assert.equal(transfers[0].name, "文档.txt");
    assert.equal(transfers[0].input, 3);
    assert.equal(transfers[1].id, "local-job");
    assert.equal(Buffer.from(transfers[1].data, "base64").toString(), "手机内容");
    await tap("#libraryBody .libRow button");
    await until(() => transfers.some(b => b.op === "cancel" && b.id === "1"));
    await tap("#libraryTabs button:nth-child(2)");
    await tap(".libAdd");
    await ev("libraryBody.querySelector('input').value='本地资料'");
    await tap("#libraryBody .primary");
    await until("libraryBody.innerText.includes('本地资料')");
    await tap("#libraryBody .libLink + button");
    await ev("libraryBody.querySelector('input').value='本地项目'");
    await tap("#libraryBody .primary");
    await until("libraryBody.innerText.includes('本地项目')");
    await shot("library-phone-favorites");
    await tap("#libraryBody .libLink");
    await until(() => inputs.some(x => x.action === "goto" && x.targetId === "1-1" && x.url.endsWith("/docs")));
    await size(1280,720,false);
    await click("#homeBtn");
    await until("libraryBody.innerText.includes('项目文档')");
    await shot("library-desktop");
    await click("#libraryTabs button:nth-child(4)");
    await until("libraryBody.innerText.includes('会议纪要.pdf')");
    await shot("files-desktop");
    await click("#libraryTabs button:nth-child(3)");
    await shot("library-desktop-history");
    await ev("var searchBox=libraryBody.querySelector('input'); searchBox.value='missing'; searchBox.dispatchEvent(new Event('input'))");
    assert.ok(await ev("libraryBody.innerText.includes('没有匹配')"));
    await click("#libraryBody button");
    await click("#confirmOk");
    await until("libraryBody.querySelector('button').disabled");
    await click("#libraryTabs button:nth-child(2)");
    await click("#libraryBody .row-ico-btn.danger");
    await click("#confirmOk");
    await until("!libraryBody.querySelector('.libLink')");
    await click("#libraryClose");
    await until('!library.classList.contains("open") && !address.closest("[inert]")');
  });
  await t.test("homepage direct entry uses current target", async () => {
    await click("#homeBtn");
    await until("!!libraryBody.querySelector('input')");
    await ev("libraryBody.querySelector('input').value='nas:8080'");
    await click("#libraryBody .primary");
    await until(() => inputs.some(x => x.action === "goto" && x.targetId === "1-1" && x.url === "nas:8080"));
  });
  await t.test("phone address editing survives polling and close switches to the remaining tab", async () => {
    await size(375,812,true,true);
    await shot("phone-address");
    assert.ok(await ev("address.value==='http://192.168.31.2:8080/docs' && addressBar.scrollWidth<=innerWidth"));
    await tap("#address");
    await ev("address.value='192.168.31.2:9000/path'");
    const before = states;
    await until(() => states > before);
    await key("Enter");
    await until(() => inputs.some(x => x.action === "goto" && x.targetId === "1-1" && x.url === "192.168.31.2:9000/path"));
    await tap(".closeTab"); await ready("1-2");
    assert.ok(await ev("tabs.children.length===1 && document.querySelector('.closeTab').hidden"));
    spaces[0] = task(1);
    await size(1280,720,false); await load(); await ready("1-1");
  });
  await t.test("switch with repeated 502, retry and recovery never replays input", async () => {
    await size(390,844);
    frameCode = 502;
    await switchTo(2);
    await until(() => frameErrors >= 3);
    await until("connectionTitle.innerText.includes('中断')");
    assert.ok(await ev("!controlBtn.disabled && controlBtn.innerText==='交还'"));
    await blocked();
    await shot("interrupted");
    const count = inputs.length;
    frameCode = 200;
    await tap("#retryBtn"); await ready("2-1");
    assert.equal(inputs.length, count);
    await shot("recovered");
    await tap("#frame"); await wait(220);
    assert.deepEqual(inputs.slice(count).map(x => x.id), [2,2,2]);
    assert.deepEqual(inputs.slice(count).filter(x => x.action === "input").map(x => x.targetId), ["2-1", "2-1"]);
  });
  await t.test("A/B/A: stale state, JPEG, delayed decode, pending click and composition", async () => {
    await ev("window.ignoreAbort=true");
    for (let i = 0; i < 3; i++) {
      holdState = [];
      spaces[1].control = "agent";
      await switchTo(1); await until(() => holdState.length === 1);
      spaces[1].control = "user";
      const [old] = holdState; holdState = null;
      await switchTo(2); await ready("2-1");
      await old(); await wait(60);
      assert.ok(await ev("!stage.hidden && spaceSelect.value==='2' && !kbdBtn.disabled"));
      holdFrame = [];
      frameCode = i === 1 ? 502 : 200;
      await switchTo(1); await until(() => holdFrame.length);
      frameCode = 200;
      const [stale] = holdFrame; holdFrame = null;
      await ev("window.delayDecode=true");
      await switchTo(2); await until("!!window.releaseDecode");
      await blocked();
      spaces[0].activeTargetId = "1-2";
      await switchTo(1); await ready("1-2");
      if (i % 2) await stale();
      await ev("releaseDecode();delete window.releaseDecode");
      if (!(i % 2)) await stale();
      await wait(100);
      await ready("1-2");
      spaces[0].activeTargetId = "1-1";
      await ready("1-1");
      holdInput = [];
      await tap("#kbdBtn");
      await until(() => holdInput.length > 0);
      const base = inputs.length;
      await ev(`ime.dispatchEvent(new CompositionEvent('compositionstart')); ime.dispatchEvent(new CompositionEvent('compositionend',{data:'旧'}));
        document.querySelector('[data-key=Enter]').click()`);
      await touch("touchStart", await point("#frame"));
      await switchTo(2); await ready("2-1");
      await touch("touchEnd");
      for (const reply of holdInput) await reply({editable:true});
      holdInput = null;
      await ev(`ime.dispatchEvent(new CompositionEvent('compositionend',{data:'旧'}))`);
      await wait(180);
      assert.deepEqual(inputs.slice(base).map(x => x.type), ["hitEditable"]);
    }
    await ev("window.ignoreAbort=false");
  });
  await t.test("wrong target, invalid JPEG, activation success/failure, external active tab", async () => {
    holdChange = holdFrame = holdInput = holdState = null;
    await load(); await ready("1-1"); await switchTo(2); await ready("2-1");
    for (nextImage of [{ targetId:"wrong" }, { jpeg:"invalid" }]) {
      await switchTo(1); await until("connectionTitle.innerText.includes('中断')"); await blocked();
      nextImage = null; await switchTo(2); await ready("2-1");
    }
    holdChange = [];
    await tap("#tabs .tabGroup:last-child .tab"); await until(() => holdChange.length === 1);
    await blocked(); await holdChange[0](false); holdChange = null;
    await ready("2-1");
    await tap("#tabs .tabGroup:last-child .tab"); await ready("2-2");
    spaces[1].activeTargetId = "2-1";
    await ready("2-1");
    spaces.reverse(); await wait(1400);
    assert.equal(await ev("spaceSelect.value"), "2");
    spaces.shift(); await ready("1-1");
  });
  await t.test("keyboard focus follows confirmed controls unless the user moves away", async () => {
    await size(1366,768,false);
    spaces = [task(1,"agent")];
    await load(); await ready("1-1");
    await ev("controlBtn.focus()"); await key("Enter");
    await until("!stage.hidden && controlBtn.innerText==='交还' && document.activeElement===controlBtn");
    await ev("tabs.lastChild.firstChild.focus()"); await key("Enter"); await ready("1-2");
    assert.ok(await ev("document.activeElement===tabs.lastChild.firstChild"));
    holdChange = [];
    await ev("tabs.firstChild.firstChild.focus()"); await key("Enter");
    await until(() => holdChange.length);
    await ev("settingsBtn.focus()");
    await holdChange.shift()(); holdChange = null;
    await ready("1-1");
    assert.ok(await ev("document.activeElement===settingsBtn"));
    holdChange = [];
    await ev("controlBtn.focus()"); await key("Enter");
    await until(() => holdChange.length);
    spaces = [task(2)];
    await holdChange.shift()(); holdChange = null;
    await ready("2-1");
    assert.ok(await ev("document.activeElement!==controlBtn"));
    await size(390,844);
  });
  await t.test("background 409 stays with A until a single explicit retry", async () => {
    await size(320,568);
    spaces = [task(1),task(2,"agent")];
    await load(); await ready("1-1");
    const start = changes.length;
    holdChange = [];
    await tap("#controlBtn"); await switchTo(2); await ready("2-1");
    await holdChange.shift()(false,409);
    await until("toast.innerText.includes('任务 A') && toast.innerText.includes('交还未确认')");
    assert.ok(await ev("kbdBtn.disabled && controlBtn.innerText==='接管' && spaceSelect.firstChild.textContent.includes('交还未确认')"));
    await switchTo(1); await ready("1-1");
    assert.ok(await ev("controlBtn.innerText==='重试交还' && tools.scrollWidth<=innerWidth"));
    await tap("#controlBtn"); await tap("#controlBtn"); await blocked();
    assert.equal(changes.length,start+2);
    await holdChange.shift()(); holdChange = null;
    await ready("1-1");
    assert.ok(await ev("controlBtn.innerText==='接管' && !spaceSelect.firstChild.textContent.includes('未确认') && kbdBtn.disabled"));
    await size(390,844);
  });
  await t.test("slow hand-back and hand-off lock per space, including mid-request polling and failure", async () => {
    nextImage = holdChange = null; spaces = [task(1)];
    await load(); await ready("1-1");
    for (const label of ["交还", "接管", "交还"]) {
      const start = changes.length;
      holdChange = [];
      await tap("#controlBtn"); await tap("#controlBtn"); await key("Enter");
      await wait(1250);
      assert.equal(changes.length, start+1);
      assert.ok(await ev(`controlBtn.disabled && controlBtn.innerText.includes('${label}中')`));
      await blocked();
      if (label === "接管") await shot("pending");
      await holdChange[0](); holdChange = null;
      await ready("1-1");
      assert.equal(await ev("controlBtn.innerText"), label === "交还" ? "接管" : "交还");
    }
    holdChange = [];
    await tap("#controlBtn"); await holdChange[0](false); holdChange = null;
    await ready("1-1");
    assert.ok(await ev("kbdBtn.disabled && controlBtn.innerText==='接管' && toast.innerText.includes('未确认')"));
    const count = inputs.length;
    await tap("#frame"); await wait(240);
    assert.equal(inputs.length, count);
  });
  await t.test("handoff completion on A cannot enable B; switch back mid-request and time out safely", async () => {
    spaces = [task(1,"agent"), task(2,"agent")];
    await load(); await ready("1-1");
    const count = changes.length;
    holdChange = [];
    await tap("#controlBtn");
    await switchTo(2); await ready("2-1");
    await switchTo(1); await until("controlBtn.disabled && controlBtn.innerText.includes('接管中')");
    await switchTo(2); await ready("2-1");
    await holdChange.shift()(); await wait(120);
    assert.ok(await ev("kbdBtn.disabled && controlBtn.innerText==='接管' && spaceSelect.value==='2'"));
    await tap("#controlBtn");
    await until("controlBtn.disabled && controlBtn.innerText.includes('接管中')");
    await until("!stage.hidden && !controlBtn.disabled && toast.innerText.includes('未确认')", 13500);
    assert.equal(changes.length, count+2);
    assert.ok(await ev("kbdBtn.disabled && controlBtn.innerText==='接管'"));
    await holdChange.shift()(false); holdChange = null;
  });
  await t.test("read-only, dark glass, reduced transparency, narrow and rotated control placement", async () => {
    holdChange = null; spaces = [task(1,"agent")];
    await size(360,640,true,true); await load(); await ready("1-1");
    assert.ok(await ev("topChrome.contains(controlBtn) && modeBadge.offsetHeight && getComputedStyle(topChrome.firstElementChild).backdropFilter !== 'none'"));
    await shot("phone-dark");
    await size(320,568,true,false,true);
    assert.ok(await ev("getComputedStyle(tools).backdropFilter==='none' && !getComputedStyle(tools).backgroundColor.startsWith('rgba') && tools.scrollWidth<=innerWidth"));
    const fits = () => ev(`[settingsBtn,spaceSelect,...tabs.children].every(el => {
      const r=el.getBoundingClientRect();
      return r.width>=44 && r.height>=44 && r.left>=0 && r.right<=innerWidth &&
        el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
    }) && topChrome.scrollWidth<=innerWidth && spaceSelect.getBoundingClientRect().right<=modeBadge.getBoundingClientRect().left`);
    assert.ok(await fits());
    await size(568,320); await tap("#chromeToggleBtn");
    assert.ok(await fits());
    await tap("#chromeToggleBtn"); await size(320,568,true,false,true);
    await shot("phone-solid");
    await rpc("Emulation.setEmulatedMedia", { features: [{ name: "prefers-contrast", value: "more" }] });
    assert.ok(await ev("getComputedStyle(tools).backdropFilter==='none' && getComputedStyle(topChrome.firstElementChild).backdropFilter==='none'"));
    await tap("#controlBtn"); await ready("1-1");
    await size(844,390,true,true);
    assert.ok(await ev("!tools.offsetHeight && controlBtn.offsetHeight && modeBadge.offsetHeight && chromeToggleBtn.offsetHeight"));
    await shot("landscape");
    await tap("#chromeToggleBtn");
    assert.ok(await ev("tools.offsetHeight && controlBtn.offsetHeight"));
    await size(390,844);
    const [x,y] = await point("#frame");
    const clicks = inputs.filter(x => x.type === "click").length;
    await touch("touchStart",[x-35,y],[x+35,y]);
    await touch("touchMove",[x-75,y],[x+75,y]); await touch("touchEnd");
    assert.ok(await ev("document.getElementById('frame').getBoundingClientRect().width>innerWidth"));
    await tap("#stage");
    assert.equal(inputs.filter(x => x.type === "click").length, clicks+1);
  });
  await t.test("mobile clipboard requires explicit paste and copy, handles denied reads", async () => {
    spaces = [task(1)];
    await size(390,844); await load(); await ready("1-1");
    await ev(`window.reads=0; window.confirm=()=>true; window.prompt=()=>"手动输入";
      Object.defineProperty(navigator,"clipboard",{value:{
        readText:async()=>{if(++reads>1)throw Error();return "授权输入"},
        writeText:async text=>window.copied=text
      }})`);
    await tap("#moreBtn");
    assert.equal(await ev("reads"),0);
    await tap("#pasteRemote");
    await until(() => inputs.some(e => e.text === "授权输入" && e.targetId === "1-1"));
    await tap("#moreBtn"); await tap("#pasteRemote");
    await until(() => inputs.some(e => e.text === "手动输入"));
    await tap("#moreBtn"); await tap("#selBtn");
    const [x,y] = await point("#frame");
    await touch("touchStart",[x,y]); await touch("touchMove",[x+50,y]); await touch("touchEnd");
    await until("copyDo.offsetHeight");
    assert.equal(await ev("window.copied"),undefined);
    await tap("#copyDo");
    await until("window.copied==='远程选字'");
  });
  await t.test("phone immersion without fullscreen auto-hides tools and keeps hand-back accessible", async () => {
    spaces = [task(1)];
    await size(390,844); await load(); await ready("1-1");
    const [x,y] = await point("#frame");
    const count = inputs.filter(e => e.type === "click").length;
    await touch("touchStart",[x,y]); await wait(700); await touch("touchEnd");
    await until(() => inputs.some(e => e.type === "context"));
    assert.equal(inputs.filter(e => e.type === "click").length, count);
    await tap("#moreBtn"); await until("!navBackBtn.disabled && navFwdBtn.disabled && navReloadBtn.innerText.includes('停止')");
    await shot("phone-tools"); await tap("#dragMode");
    await touch("touchStart",[x,y]); await touch("touchMove",[x+50,y]); await touch("touchEnd");
    await until(() => inputs.some(e => e.type === "drag"));
    await tap("#moreBtn"); await tap("#dragMode");
    await tap("#moreBtn"); await tap("#immersiveBtn");
    await until("fsExit.offsetHeight && !tools.offsetHeight && !document.fullscreenElement");
    await tap("#chromeToggleBtn");
    await until("tools.offsetHeight");
    await until("!tools.offsetHeight && controlBtn.offsetHeight && modeBadge.offsetHeight", 6500);
    await tap("#fsExit");
    await until("tools.offsetHeight && !fsExit.offsetHeight");
  });
  await t.test("immersive mode retains ownership and exit; a late focus result cannot type into another space", async () => {
    spaces = [task(1),task(2)];
    await size(1280,720,false); await load(); await ready("1-1");
    await click("#moreBtn"); await click("#fsBtn");
    await until("fsExit.offsetHeight && modeBadge.offsetHeight && controlBtn.offsetHeight && !tools.offsetHeight");
    await click("#fsExit"); await until("tools.offsetHeight && !fsExit.offsetHeight");
    holdInput = [];
    await click("#frame"); await until(() => holdInput.length === 2);
    await holdInput[0]({ editable:false }); await holdInput[1]({ ok:true });
    await until(() => holdInput.length === 3);
    const [,,lateFocus] = holdInput; holdInput = null;
    await switchTo(2); await ready("2-1");
    const count = inputs.length;
    await lateFocus({ editable:true }); await wait(240);
    assert.equal(inputs.length, count);
    assert.ok(await ev("document.activeElement!==ime && !kbdBtn.classList.contains('kb-hint')"));
    stateCode = 502; await until("connectionTitle.innerText.includes('无法读取')");
    await blocked(); stateCode = 200; await ready("2-1");
  });
  await t.test("warm and cold status 403 are not idle; frame 403, retry and resume", async () => {
    await size(390,844);
    stateCode = 403;
    await until("connectionTitle.innerText.includes('403')"); await blocked();
    await load(); await until("connectionTitle.innerText.includes('403') && !empty.offsetHeight");
    await shot("denied");
    stateCode = 200; frameCode = 403;
    await tap("#retryBtn"); await until("!picker.hidden && connectionTitle.innerText.includes('403')");
    await blocked();
    assert.equal(await ev("modeBadge.innerText"),"无权限");
    await tap("#leaveBtn"); await until("connectionTitle.innerText.includes('退出')");
    stateCode = 403;
    await until("modeBadge.innerText==='无权限' && connectionTitle.innerText.includes('403') && picker.hidden");
    assert.ok(await ev("!connectionDetail.innerText.includes('切换任务') && leaveBtn.hidden && previousBtn.hidden && !retryBtn.hidden"));
    stateCode = frameCode = 200;
    await tap("#retryBtn"); await ready("1-1");
  });
  await t.test("IME confirmation and cancellation, lost control, and edge touch after rotation", async () => {
    await size(390,844); spaces = [task(1)]; await load(); await ready("1-1");
    const count = inputs.length;
    await tap("#kbdBtn");
    await ev(`ime.dispatchEvent(new CompositionEvent('compositionstart')); ime.value='qu';
      ime.dispatchEvent(new CompositionEvent('compositionend',{data:''}));
      ime.dispatchEvent(new CompositionEvent('compositionstart'));
      ime.dispatchEvent(new CompositionEvent('compositionend',{data:'确认'}));
      ime.value='确认'; ime.dispatchEvent(new InputEvent('input',{inputType:'insertFromComposition'}));`);
    await key("Enter"); await key("Escape");
    await until(() => inputs.some((e,i) => i>=count && e.key === "Enter"));
    assert.deepEqual(inputs.slice(count).map(e => e.key || e.text || e.type), ["focusEditable","compose","compose","确认","Enter"]);
    assert.ok(await ev("document.activeElement!==ime"));
    await size(844,390); await size(390,844);
    const [x,y] = await point("#frame");
    await touch("touchStart",[x-184,y]); await touch("touchEnd"); await wait(260);
    const edge = inputs.findLast(e => e.type === "click");
    assert.ok(Math.abs(edge.x - 11/390)<.003 && Math.abs(edge.y-.5)<.003);
    spaces[0].control = "agent";
    await until("!stage.hidden && kbdBtn.disabled && controlBtn.innerText==='接管'");
    const n = inputs.length; await tap("#frame"); await wait(220);
    assert.equal(inputs.length, n);
  });
  await t.test("fnOS phone header leaves room for host controls and keeps task and handoff tappable", async () => {
    await rpc("Emulation.setUserAgentOverride", {userAgent:"Mobile FNAppVer/1.34.0"});
    try {
      for (const width of [320, 360, 390]) {
        spaces = [task(1,"agent")]; await size(width, 720); await load(); await ready("1-1");
        for (const label of ["接管", "交还"]) {
          await until(`controlLabel.innerText==='${label}' && !controlBtn.disabled && !controlBtn.classList.contains('pressed')`);
          assert.ok(await ev(`document.body.classList.contains('fnapp') && [spaceSelect,controlBtn,pauseBtn].every(b=>{
            const r=b.getBoundingClientRect(); return r.width>=44 && r.height>=44 && r.right<=innerWidth-88 &&
              b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
          }) && spaceSelect.getBoundingClientRect().right<=modeBadge.getBoundingClientRect().left`), `${width} ${label}`);
          if (width === 320) await shot(`fnapp-${label}`);
          if (label === "接管") { await tap("#controlBtn"); await ready("1-1"); }
        }
        await tap("#moreBtn"); await tap("#authBtn"); await until("sheet.offsetHeight");
      }
    } finally { await rpc("Emulation.setUserAgentOverride", {userAgent:""}); }
  });
  await t.test("phone: a delegation confirmation belongs to the original tab and revision", async () => {
    spaces = [{...task(1), isPersonal:true, canHandBack:false, revision:1}];
    tokenFixture = { agents: [{kind:"remote", key:"example", name:"示例助手"}] };
    try {
      await size(390,844); await load(); await ready("1-1");
      const before = changes.length;
      await tap("#controlBtn"); await tap(".agent-opt"); await tap("#delegateConfirmLogin");
      assert.ok(await ev("!delegateSubmit.disabled"));
      spaces[0].activeTargetId = "1-2"; spaces[0].revision++;
      await ready("1-2"); await tap("#delegateSubmit");
      await until("!delegateSheet.offsetHeight && toast.textContent.includes('重新选择')");
      assert.equal(changes.length, before);
    } finally { tokenFixture = null; }
  });
  await t.test("phone: slow Enter release and IME confirmation never cause a second submit", async () => {
    spaces = [task(1)]; await size(390,844); await load(); await ready("1-1");
    await tap("#kbdBtn");
    const first = inputs.length;
    await rpc("Input.dispatchKeyEvent", { type:"keyDown", key:"Enter", code:"Enter", windowsVirtualKeyCode:13 });
    await wait(180);
    await rpc("Input.dispatchKeyEvent", { type:"keyUp", key:"Enter", code:"Enter", windowsVirtualKeyCode:13 });
    await wait(150);
    await ev(`ime.dispatchEvent(new CompositionEvent('compositionstart'));
      ime.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true}));
      ime.dispatchEvent(new CompositionEvent('compositionend',{data:'笔记'}));
      ime.dispatchEvent(new KeyboardEvent('keyup',{key:'Enter'}));
      ime.value='结束'; ime.dispatchEvent(new InputEvent('input',{inputType:'insertText'}));`);
    await until(() => inputs.at(-1)?.text === "结束");
    assert.deepEqual(inputs.slice(first).map(e => e.key || e.text || e.type), ["Enter","compose","笔记","结束"]);
  });
  await t.test("phone: hand-back waits for queued text, cancels on failure or switching tasks", async () => {
    for (const outcome of ["success", "failure", "switch"]) {
      spaces = [task(1), task(2)]; await size(390,844); await load(); await ready("1-1");
      const before = changes.length;
      await tap("#kbdBtn"); await until(() => inputs.at(-1)?.type === "focusEditable");
      holdInput = [];
      try {
        await rpc("Input.insertText", {text:"末尾"}); await until(() => holdInput.length === 1);
        await key("Enter"); await tap("#controlBtn");
        assert.equal(changes.length, before, "must not hand back before the text arrives");
        assert.ok(await ev("controlBtn.disabled && controlBtn.getAttribute('aria-busy')==='true' && !pauseBtn.disabled"));
        if (outcome === "switch") { await switchTo(2); await ready("2-1"); }
        const [release] = holdInput; holdInput = null;
        await release(outcome === "failure" ? {error:"未送达"} : {ok:true}, outcome === "failure" ? 502 : 200);
        if (outcome === "success") {
          await until("!controlBtn.disabled && controlLabel.innerText==='接管'");
          assert.deepEqual(changes.slice(before), [[1,"hand-back"]]);
          assert.equal(inputs.at(-1).key, "Enter");
        } else {
          if (outcome === "failure") {
            await until("!stage.hidden && !inputReview.hidden && !reviewInputBtn.disabled");
            assert.ok(await ev("controlBtn.disabled && kbdBtn.disabled && delegateMoreBtn.disabled"));
            await tap("#reviewInputBtn");
          }
          await until("!controlBtn.disabled && controlLabel.innerText==='交还'");
          await wait(140);
          assert.equal(changes.length, before);
          assert.equal(inputs.at(-1).text, "末尾", "Enter must not follow an unconfirmed text or switch");
        }
      } finally { holdInput = null; }
    }
  });
  await t.test("phone: wheel bursts coalesce behind a slow request without losing distance or crossing a key", async () => {
    spaces = [task(1)]; await size(390,844); await load(); await ready("1-1");
    const first = inputs.length;
    holdInput = [];
    try {
      const wheel = `stage.dispatchEvent(new WheelEvent('wheel',{clientX:85,clientY:400,deltaY:3}))`;
      await ev(wheel); await until(() => holdInput.length === 1);
      await ev(`for(let i=0;i<30;i++) ${wheel}; document.querySelector('[data-key=Enter]').click(); ${wheel}`);
      const [release] = holdInput; holdInput = null; await release({ok:true});
      await until(() => inputs.slice(first).some(e => e.key === "Enter") && inputs.at(-1).type === "wheel");
      const sent = inputs.slice(first);
      assert.deepEqual(sent.map(e => e.key || e.type), ["wheel", "wheel", "Enter", "wheel"]);
      assert.ok(Math.abs(sent[1].dy - sent[0].dy * 30) < .01);
    } finally { holdInput = null; }
  });
  await t.test("local keyboard focus, nested cancellation, persisted folder error and successful retry", async () => {
    stateCode = frameCode = 200; spaces = [task(1)];
    await size(1280,800,false); await load(); await ready("1-1");
    const base = inputs.length;
    await ev("settingsBtn.focus()"); await key("Enter");
    assert.ok(await ev("sheetBox.offsetHeight===720 && sheetBox.getBoundingClientRect().top===40"));
    for (let i=0; i<16; i++) {
      await key("Tab",i>10);
      assert.ok(await ev("sheet.contains(document.activeElement) && document.activeElement !== ime"), `Tab ${i}: ${await ev("document.activeElement.id")}`);
    }
    await click("[data-tab=tokens]"); await ev("document.querySelector('[data-revoke]').focus()"); await key("Enter");
    assert.ok(await ev("document.activeElement===confirmCancel"));
    await key("Escape"); assert.ok(await ev("document.activeElement.hasAttribute('data-revoke')"));
    await click("[data-tab=security]");
    await ev("downloadDir.value='/share/denied'; saveDownloadDir.click()"); await wait(5100);
    assert.ok(await ev("dirStatus.innerText.includes('/share/original') && dirStatus.innerText.includes('未保存') && dirStatus.innerText.includes('已授权')"));
    await shot("folder-error");
    await ev("downloadDir.value='/share/new'; saveDownloadDir.click()");
    await until("dirStatus.innerText.includes('/share/new') && !dirStatus.innerText.includes('未保存')");
    await key("Escape"); assert.ok(await ev("document.activeElement===settingsBtn"));
    assert.equal(inputs.length, base);
  });
  spaces = [];
  for (const [w,h] of [[320,568],[360,640],[390,844]]) await t.test(`${w}px onboarding: touch scroll, both entries, about vs close`, async () => {
    await size(w,h,true,w===360); await load(); await until("empty.offsetHeight");
    if (await ev("guideCmd.scrollHeight>guideCmd.clientHeight")) {
      const [x,y] = await point("#guideCmd");
      await swipe(x, Math.min(y,h-20), -100);
      assert.ok(await ev("guideCmd.scrollTop>0"));
    }
    await swipe(22,h-75,-280);
    assert.ok(await ev("empty.scrollHeight<=empty.clientHeight || empty.scrollTop>0"));
    await until("guideSettings.getBoundingClientRect().bottom<=innerHeight");
    if (w === 360) await shot("guide-360");
    await tap("#guideSettings"); await until("sheet.offsetHeight && document.activeElement===sheetClose");
    const geometry = () => ev("[sheetBox.offsetHeight, sheetBox.getBoundingClientRect().top, sheetTabs.offsetTop]");
    const start = await geometry();
    assert.ok(Math.abs(start[0] - h * .85) < 1);
    await ev("extraUids.value='2345'; extraUids.dispatchEvent(new Event('input',{bubbles:true}))");
    for (const tab of ["tokens","security","audit","auth","about"]) {
      await tap(`[data-tab=${tab}]`);
      assert.deepEqual(await geometry(), start);
      assert.ok(await ev("sheetBody.scrollTop===0 && sheetBody.scrollWidth===sheetBody.clientWidth"));
      if (tab === "auth") assert.ok(await ev("extraUids.value==='2345' && saveAuth.offsetHeight>=44"));
      if (tab === "tokens") assert.ok(await ev("document.querySelector('summary') && copyExample.textContent"));
      if (tab === "security") {
        assert.equal(await ev("sheetBody.querySelectorAll('[role=switch]').length"), 9);
        assert.ok(await ev("!manualUploads.checked && !manualDownloads.checked"));
        // A tap during inertial scrolling only stops the fling in Chromium.
        await ev("window.settled=false; sheetBody.addEventListener('scrollend',()=>window.settled=true,{once:true})");
        await swipe(w/2,h-45,-170);
        await until("window.settled");
        assert.ok(await ev("sheetBody.scrollTop>0"));
        assert.deepEqual(await geometry(), start);
      }
      assert.ok(await ev(`sheet.offsetHeight && document.querySelector('[data-tab=${tab}]').classList.contains('active')`));
    }
    if (w === 320) await shot("settings-320");
    await tap("[data-tab=about]",12); assert.ok(await ev("sheet.offsetHeight"));
    await tap("#sheetClose",-16); assert.ok(await ev("!sheet.offsetHeight"));
    await tap("#guideRemote"); assert.ok(await ev("sheet.offsetHeight && tokenCreate.offsetHeight"));
    const [x,y] = await point("#sheetGrip");
    await swipe(x,y,110);
    assert.ok(await ev("!sheet.offsetHeight && document.activeElement===guideRemote"));
  });
  await t.test("both documents scroll independently and copy original Markdown", async () => {
    for (const [w, h, isTouch, minRatio, maxRatio, minTop] of [
      [320, 568, true, 0.56, 0.66, 110],
      [390, 844, true, 0.56, 0.66, 110],
      [844, 390, true, 0.60, 0.80, 80],
      [1280, 800, false, 0.72, 0.88, 60],
    ]) {
      await size(w, h, isTouch); await load(); await until("empty.offsetHeight");
      await ev("Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>window.copied=text}});guideHelp.click()");
      await until("helpDocReadme.offsetHeight && helpCmd.innerText!=='加载中…'");
      for (const [button, file] of [["helpDocReadme","README.md"],["helpDocPrivacy","PRIVACY.md"],["helpDocTerms","TERMS.md"]]) {
        await ev(`helpBody.scrollTop=helpBody.scrollHeight;window.before=helpBody.scrollTop;${button}.click()`);
        await until("reader.offsetHeight && !readerCopy.disabled");
        const layout = await ev(`(() => {
          const box = readerBox.getBoundingClientRect();
          const close = readerClose.getBoundingClientRect();
          const copy = readerCopy.getBoundingClientRect();
          return {
            inert: helpSheet.inert,
            height: box.height,
            top: box.top,
            bottom: box.bottom,
            copyOk: copy.width >= 44 && copy.height >= 44 && copy.top >= box.top && copy.right <= close.left && copy.top >= ${minTop},
            closeOk: close.width >= 44 && close.height >= 44 && close.top >= box.top && close.right <= innerWidth && close.top >= ${minTop},
            scrollOk: readerBody.scrollTop === 0 && readerBody.scrollWidth === readerBody.clientWidth,
            safeMd: !readerBody.querySelector('script,a') && !readerBody.innerText.includes('[docs/DISTRIBUTION.md](') && readerBody.innerText.includes('docs/DISTRIBUTION.md') && readerBody.innerText.includes('外部 (https://example.invalid)'),
            swipeY: Math.floor(readerBody.getBoundingClientRect().top + readerBody.getBoundingClientRect().height * 0.7),
          };
        })()`);
        assert.ok(layout.inert && layout.copyOk && layout.closeOk && layout.scrollOk && layout.safeMd, JSON.stringify({ w, h, button, layout }));
        assert.ok(layout.height >= h * minRatio && layout.height <= h * maxRatio && layout.top >= minTop, JSON.stringify({ w, h, button, layout }));
        if (isTouch) {
          await ev("window.readerSettled=false;readerBody.addEventListener('scrollend',()=>window.readerSettled=true,{once:true})");
          await swipe(150, layout.swipeY, -160);
          await until("readerBody.scrollTop>0 && window.readerSettled");
        }
        await ev("readerBody.scrollTop=readerBody.scrollHeight;readerCopy.click()");
        assert.equal(await ev("window.copied"), "docs/" + file + "\n" + docText);
        await until("readerCopy.innerText.includes('已复制')");
        if (file === "PRIVACY.md") {
          const maskY = Math.max(20, Math.floor(layout.top / 2));
          if (isTouch) {
            await touch("touchStart", [Math.floor(w / 2), maskY]);
            await touch("touchEnd");
            await wait(85);
          } else {
            for (const type of ["mousePressed", "mouseReleased"]) {
              await rpc("Input.dispatchMouseEvent", { type, x: Math.floor(w / 2), y: maskY, button: "left", clickCount: 1 });
            }
            await wait(45);
          }
        } else {
          await (isTouch ? tap("#readerClose") : click("#readerClose"));
        }
        assert.deepEqual(await ev(`({w:${w},h:${h},closed:!reader.offsetHeight,before:window.before,after:helpBody.scrollTop,active:document.activeElement&&document.activeElement.id})`),
          { w, h, closed: true, before: await ev("window.before"), after: await ev("window.before"), active: button });
      }
    }
  });
  await t.test("token cleanup requires explicit consent and a confirmed exclusive release", async () => {
    const id = "0123456789ab", profileId = "token-" + id;
    const name = "X".repeat(60), token = { id, name, profileId };
    const profiles = [{ id: "default", isDefault: true, name: "Default" },
      { id: profileId, name: ("远程：" + name).slice(0, 60) },
      { id: "p-12345678", name: "远程：工作" }, { id: "legacy", name: "远程：工作" }, null];
    await size(320, 640, true, true);
    for (const mode of ["keep", "failed", "missing", "shared", "partial", "delete"]) {
      tokenFixture = { tokens: [token], profiles };
      const requests = [];
      tokenRoute = (path, send) => {
        requests.push(path);
        if (path.startsWith("profiles/")) {
          if (mode === "partial") return send({ error: "环境占用" }, 409);
          tokenFixture.profiles = profiles.filter(p => p && p.id !== profileId);
          return send({ ok: true, profiles: tokenFixture.profiles });
        }
        if (mode === "failed") return send({ error: "模拟失败" }, 500);
        tokenFixture.tokens = mode === "shared" ? [{ ...token, id: "other" }] : [];
        return send(mode === "missing" ? { ok: true, tokens: [] } :
          { ok: true, cleanupFailed: false, revokedProfileId: profileId, ...tokenFixture });
      };
      await load(); await until("empty.offsetHeight");
      await ev("guideSettings.click();extraUids.value='-5';saveAuth.click()");
      assert.ok(await ev("toast.innerText.includes('非负整数')"));
      await ev("document.querySelector('[data-tab=audit]').click()");
      assert.ok(await ev("sheetBody.innerText.includes('吊销令牌') && !sheetBody.innerText.includes('admin.token.revoke')"));
      await ev("document.querySelector('[data-tab=security]').click()");
      assert.ok(await ev("profileList.querySelectorAll('button').length===1 && !profileList.innerText.includes('p-12345678') && !sheetBody.innerText.includes('独立浏览器环境 限制') && downloadDir.placeholder==='留空恢复默认'"));
      await ev("document.querySelector('[data-tab=tokens]').click()");
      assert.ok(await ev("sheetBody.scrollWidth===sheetBody.clientWidth && !sheetBody.querySelector('[data-del-profile]') && sheetBody.innerText.includes('关联待核实') && sheetBody.innerText.includes('异常记录') && sheetBody.querySelectorAll('.settings-card').length>=2"));
      await ev("document.querySelector('[data-revoke]').click();deleteBound.click();confirmCancel.click();document.querySelector('[data-revoke]').click()");
      assert.ok(await ev("!cleanupOption.hidden && !deleteBound.checked"));
      if (mode !== "keep") await ev("deleteBound.click()");
      await ev("confirmOk.click()");
      const message = { keep: "已保留", failed: "吊销未确认", missing: "无法确认解绑", shared: "无法确认解绑", partial: "环境占用", delete: "环境已删除" }[mode];
      await until(`toast.innerText.includes('${message}')`);
      const expected = ["tokens/" + id];
      if (["partial", "delete"].includes(mode)) expected.push("profiles/" + profileId);
      assert.deepEqual(requests, expected);
      if (mode === "partial" || mode === "keep") assert.equal(await ev("document.querySelector('[data-del-profile]').dataset.delProfile"), profileId);
    }
  });
  await t.test("resource tab keeps sleeping workspaces asleep and isolates settings drafts", async () => {
    spaces = [{ ...task(1), control:"agent", sleeping:true, resourceId:"default" }];
    const profile = { id:"default", name:"Default", status:"已休眠", count:1, tabs:[], minutes:45, enabled:true };
    tokenFixture = { resources:[profile, { ...profile, id:"other", name:"Other", minutes:10, enabled:false }] };
    const before = frames;
    await size(320,640); await load(); await until("retryBtn.innerText === '唤醒环境'");
    await tap("#settingsBtn"); await tap("[data-tab=resources]");
    assert.ok(await ev("resourceOn.checked && resourceMinutes.value==='45' && sheetBody.scrollWidth===sheetBody.clientWidth"));
    await ev("resourceMinutes.value=77");
    await wait(1500);
    assert.equal(await ev("resourceMinutes.value"), "77");
    await ev("resourceProfile.value='other'; resourceProfile.dispatchEvent(new Event('change'))");
    assert.ok(await ev("!resourceOn.checked && resourceMinutes.value==='10'"));
    await tap("#sheetClose");
    assert.equal(frames, before);
  });
});

// Offline state/transport, real desktop target, JPEG and viewer.input dispatch.
// Check the actual DOM recipient rather than just round-tripping the UI's own coordinates.
test("QA-052: phone reading zoom, pan, hit, scroll and reset", { skip: !executable, timeout: 45000 }, async t => {
  const { createViewer } = await import("../src/bridge/viewer.mjs");
  const live = { hideScrollbars: true }, { targetId, rpc: remote } = await launch(t, null, live);
  const { sessionId } = await remote("Target.attachToTarget", { targetId, flatten: true });
  const run = async expression => (await remote("Runtime.evaluate", { expression, returnByValue: true }, sessionId)).result.value;
  const metrics = { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false };
  await remote("Emulation.setDeviceMetricsOverride", metrics, sessionId);
  const { frameTree } = await remote("Page.getFrameTree", {}, sessionId);
  await remote("Page.setDocumentContent", { frameId: frameTree.frame.id,
    html: await readFile(new URL("./fixtures/reading.html", import.meta.url), "utf8") }, sessionId);
  const identity = "[navigator.userAgent, innerWidth, innerHeight, performance.timeOrigin, location.href]";
  const original = await run(identity);
  const layout = (await remote("Page.getLayoutMetrics", {}, sessionId)).cssLayoutViewport;
  t.diagnostic(`remote width=${original[1]}, client=${layout.clientWidth}, mark centre=${await run("mark.getBoundingClientRect().x + mark.offsetWidth/2")}`);
  assert.deepEqual([layout.clientWidth, layout.clientHeight], [1280, 720]);
  const { data: jpeg } = await remote("Page.captureScreenshot", { format: "jpeg" }, sessionId);
  const { targetId: spare } = await remote("Target.createTarget", { url: "about:blank", background: true });
  const spareSession = (await remote("Target.attachToTarget", { targetId: spare, flatten: true })).sessionId;
  await remote("Emulation.setDeviceMetricsOverride", metrics, spareSession);
  const { data: blank } = await remote("Page.captureScreenshot", { format: "jpeg" }, spareSession);
  const space = { id: 1, control: "user", tabs: [targetId, spare], activeTargetId: targetId };
  const viewer = createViewer({ cdp: { send: remote, onEvent(fn) { live.event = fn; } }, state: { getSpace: () => space } });
  const inputs = [], changes = [], failed = [];
  const rpc = await launch(t, (route, body, send) => {
    const [path, query] = route.split("?");
    if (path === "state") return send({ spaces: [{ ...space, name: "观测手册", tabs: space.tabs.map((id, i) =>
      ({ targetId: id, title: i ? "附录" : "河口的候鸟" })) }] });
    if (path === "space/1/frame") {
      if (new URLSearchParams(query).get("since") !== "1") send({ targetId: space.activeTargetId,
        jpeg: space.activeTargetId === targetId ? jpeg : blank, seq: 1, width: 1280, height: 720 });
      return;
    }
    if (path === "space/1/input") {
      inputs.push(body.type);
      return viewer.input(1, body).then(result => {
        if (!result.ok) failed.push(body.type);
        send(result, result.status || 200);
      });
    }
    if (/\/(activate-tab|hand-back|hand-off|delegate|nav|layout|ua)$/.test(path) && body.action !== "status") changes.push(path);
    if (path === "space/1/activate-tab") return viewer.activateTab(1, body.targetId).then(result => send(result, result.status || 200));
    if (path === "space/1/hand-back") space.control = "agent";
    send({ ok: true });
  });
  const ev = async expression => {
    const result = await rpc("Runtime.evaluate", { expression, returnByValue: true });
    assert.ok(!result.exceptionDetails, result.exceptionDetails?.text);
    return result.result.value;
  };
  async function until(check) {
    const end = Date.now() + 5000;
    while (!await check()) { assert.ok(Date.now() < end, String(check)); await wait(25); }
  }
  const size = (width, height) => rpc("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: true });
  const touch = (type, ...points) => rpc("Input.dispatchTouchEvent", { type, touchPoints: points.map(([x,y], id) => ({ x, y, id })) });
  const box = sel => ev(`document.querySelector('${sel}').getBoundingClientRect().toJSON()`);
  const frame = () => box("#frame");
  const tap = async sel => {
    const b = await box(sel);
    assert.ok(b.width && b.height, sel);
    await touch("touchStart", [b.x + b.width/2, b.y + b.height/2]); await touch("touchEnd");
    await wait(80);
  };
  const writes = () => inputs.filter(x => x !== "hitEditable");
  await size(320, 680);
  await rpc("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  await rpc("Page.navigate", { url });
  await until(() => ev("!!document.querySelector('#frame')?.naturalWidth && !stage.hidden"));
  const fit = await frame();
  const y = fit.y + fit.height / 2;
  await t.test("existing pinch, then vertical swipe over an enlarged page", async () => {
    await touch("touchStart", [120,y], [200,y]); await touch("touchMove", [80,y], [240,y]); await touch("touchEnd");
    const enlarged = await frame();
    assert.ok(Math.abs(enlarged.width - 2 * fit.width) < 2);
    assert.ok(Math.abs(enlarged.x + enlarged.width/2 - 160) < 2);
    assert.deepEqual(writes(), []);
    await touch("touchStart", [90,y]); await touch("touchMove", [90,y-72]); await touch("touchEnd");
    await wait(220);
    t.diagnostic(`pinch=${enlarged.width/fit.width}, body=${await run("scrollY")}, wheel=${writes().length}`);
    assert.ok(await run("scrollY > 0"), "zoomed swipe should scroll the article, not move into the letterbox");
    assert.ok(writes().every(x => x === "wheel"));
  });
  await t.test("one dock action, off-centre pane, rotation, tab change and hand-back", async () => {
    assert.equal(await ev("document.querySelectorAll('#keys #zoomBtn').length"), 1, "missing one-tap reading control");
    await tap("#zoomBtn"); // reset the preceding pinch
    await until(async () => Math.abs((await frame()).width - fit.width) < 1);
    for (const w of [320, 360, 390]) {
      await size(w, 844); await until(() => ev(`innerWidth === ${w} && stage.clientWidth === ${w}`));
      await wait(180);
      const min = await ev(`Math.min(...Array.from(document.querySelectorAll('#keys button'), b => {
        const r = b.getBoundingClientRect();
        return r.left >= 0 && r.right <= innerWidth && b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)) ? Math.min(r.width,r.height) : 0;
      }))`);
      t.diagnostic(`width=${w}, min dock hit=${min}`);
      assert.ok(min >= 44);
    }
    const before = await frame(), cy = before.y + before.height/2;
    await tap("#zoomBtn");
    const zoomed = await frame();
    assert.ok(zoomed.width >= before.width*1.9 && zoomed.width <= before.width*4+1);
    assert.equal(await ev("zoomBtn.innerText.trim()"), "复位");
    assert.ok(Math.abs(zoomed.left + zoomed.width/2 - 195) < 1);
    const baseline = writes();
    await touch("touchStart", [325,cy]); await touch("touchMove", [95,cy+4]); await touch("touchEnd");
    const moved = await frame();
    assert.ok(moved.left < zoomed.left - 150);
    assert.deepEqual(writes(), baseline);
    const mark = await run("mark.getBoundingClientRect().toJSON()");
    const x = moved.x + (mark.x+mark.width/2) * moved.width/1280;
    const y = moved.y + (mark.y+mark.height/2) * moved.height/720;
    assert.ok(await ev(`document.elementFromPoint(${x},${y}) === stage`));
    if (shots) await writeFile(join(shots,"phone-reading.png"), Buffer.from((await rpc("Page.captureScreenshot")).data,"base64"));
    await touch("touchStart", [x,y]); await touch("touchEnd");
    await until(() => run("hits.length > 0"));
    const article = await run("scrollY");
    await touch("touchStart", [x,y+75]);
    for (const dy of [40,0,-45,-100]) await touch("touchMove", [x,y+dy]);
    await touch("touchEnd");
    await until(() => run("document.querySelector('aside').scrollTop > 0"));
    assert.equal(await run("scrollY"), article);
    assert.deepEqual(writes().filter(x => x !== "wheel"), ["click"]);
    // A shorter portrait window crops the picture vertically. Pan to its
    // bottom first; only leftover motion should reach the remote document.
    await size(390,580); await wait(450);
    await tap("#zoomBtn"); await tap("#zoomBtn");
    const tall = await frame(), short = await box("#stage");
    const edge = tall.bottom - short.bottom, start = short.bottom - 85;
    const wheelsBefore = writes();
    assert.ok(edge > 30 && start - edge - 50 > short.top);
    await touch("touchStart", [90,start]); await touch("touchMove", [90,start-25]);
    assert.ok(Math.abs((await frame()).y - tall.y + 25) < 2);
    assert.deepEqual(writes(), wheelsBefore);
    await touch("touchMove", [90,start-edge-50]); await touch("touchEnd");
    await until(async () => await run("scrollY") > article);
    const residual = await run("scrollY") - article;
    assert.ok(Math.abs(residual - 50 * 1280 / tall.width) < 3, `edge residual=${residual}`);
    assert.ok(Math.abs((await frame()).bottom - short.bottom) < 1);
    t.diagnostic(`local edge=${edge}, remote residual=${residual}`);
    const after = inputs.slice();
    await size(844,390); await until(() => ev("innerWidth===844 && document.body.classList.contains('chrome-hidden')"));
    await wait(450);
    const landscape = await frame(), stageBox = await box("#stage");
    assert.ok(landscape.left <= stageBox.left+1 && landscape.right >= stageBox.right-1);
    assert.ok(landscape.top <= stageBox.top+1 && landscape.bottom >= stageBox.bottom-1);
    await tap("#chromeToggleBtn");
    assert.equal(await ev("zoomBtn.innerText.trim()"), "复位");
    await tap("#zoomBtn");
    assert.ok((await frame()).width < landscape.width / 2);
    await tap("#zoomBtn");
    await size(390,844); await until(() => ev("innerWidth===390 && zoomBtn.offsetWidth > 0")); await wait(450);
    await tap("#zoomBtn");
    assert.deepEqual(await frame(), before);
    assert.equal(await ev("zoomBtn.innerText.trim()"), "放大");
    await tap("#zoomBtn"); await tap(".tab:not(.active)");
    await until(() => ev("!stage.hidden && !kbdBtn.disabled && zoomBtn.innerText.trim()==='放大'"));
    assert.equal(space.activeTargetId, spare);
    assert.ok(await ev(`document.querySelector('#frame').src.endsWith('${blank.slice(-120)}')`));
    await tap("#zoomBtn"); await tap("#controlBtn");
    await until(() => ev("!stage.hidden && controlLabel.innerText==='接管'"));
    assert.equal(await ev("zoomBtn.innerText.trim()"), "放大");
    await tap("#zoomBtn");
    assert.ok((await frame()).width > before.width * 1.9);
    await touch("touchStart", [155,cy]); await touch("touchMove", [155,cy-100]); await touch("touchEnd");
    await tap("#zoomBtn"); await wait(200);
    assert.equal(space.control, "agent");
    assert.deepEqual(changes, ["space/1/activate-tab", "space/1/hand-back"]);
    assert.deepEqual(inputs, after); assert.deepEqual(failed, []);
    assert.deepEqual(await run(identity), original);
    const hits = await run("hits");
    t.diagnostic(`zoom=${zoomed.width/before.width}, pan=${moved.left-zoomed.left}, hits=${JSON.stringify(hits)}, pane=${await run("document.querySelector('aside').scrollTop")}, article=${article}`);
    assert.equal(hits.length, 1); assert.equal(hits[0][0], "mark");
    assert.ok(Math.abs(hits[0][1] - mark.x - mark.width/2) <= 2 && Math.abs(hits[0][2] - mark.y - mark.height/2) <= 2);
  });
});

// P0-4: keep the form alive in a second, offline browser across actual viewer
// reloads. Count attempts before fault injection AND DOM effects after dispatch.
for (const scenario of ["lost request", "lost receipt", "closed on reload", "expired alone", "expired with survivor", "zoomed lost receipt"]) {
  const reading = scenario === "zoomed lost receipt";
  test(reading ? `QA-052 + P0-4: ${scenario}` : `P0-4 recovery: ${scenario}`, { skip: !executable, timeout: 35000 }, async t => {
    const { createViewer } = await import("../src/bridge/viewer.mjs");
    const live = { hideScrollbars: reading }, { targetId, rpc: remote } = await launch(t, null, live);
    const sid = (await remote("Target.attachToTarget", { targetId, flatten: true })).sessionId;
    await remote("Emulation.setDeviceMetricsOverride", { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false }, sid);
    const evalIn = async (rpc, session, expression) => {
      const x = await rpc("Runtime.evaluate", { expression, returnByValue: true }, session);
      assert.ok(!x.exceptionDetails, x.exceptionDetails?.text);
      return x.result.value;
    };
    const form = expr => evalIn(remote, sid, expr);
    await remote("Page.setDocumentContent", { frameId: (await remote("Page.getFrameTree", {}, sid)).frameTree.frame.id,
      html: `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; form-action 'none'; style-src 'unsafe-inline'">
        <style>body{height:1900px}button{position:fixed;left:40%;width:20%;top:40%;height:20%}</style>
        <form><textarea id="draft"></textarea><button>提交一次</button></form>` }, sid);
    await form(`window.submits=0; window.clicks=0; document.onclick=()=>clicks++;
      document.forms[0].onsubmit=e=>{e.preventDefault();submits++}; draft.focus(); true`);
    if (reading) await form(`document.querySelector('button').style.cssText='left:928px;top:282px;width:64px;height:48px';
      window.hits=[]; document.addEventListener('click', e=>hits.push([e.target.tagName,e.clientX,e.clientY])); true`);
    await remote("Input.insertText", { text: "未保存的本地草稿" }, sid);
    await form("scrollTo(0,340)");
    const readDraft = () => form("[draft.value, scrollY, performance.timeOrigin]");
    const draft = await readDraft();
    assert.deepEqual(draft.slice(0, 2), ["未保存的本地草稿", 340]);
    const jpeg = (await remote("Page.captureScreenshot", { format: "jpeg" }, sid)).data;
    const space = { id: 2, control: "user", activeTargetId: targetId, tabs: [targetId] };
    const viewer = createViewer({ cdp: { send: remote, onEvent(fn) { live.event = fn; } }, state: { getSpace: () => space } });
    const current = task(2), other = task(1);
    current.tabs[0].targetId = current.activeTargetId = targetId;
    current.tabs[0].title = "草稿页";
    const writes = [], effects = [], activations = [], historyVisits = [];
    let spaces = [other, current], offline = false, polls = 0, frames = 0;
    const rpc = await launch(t, async (route, body, send, method, disconnect) => {
      const [path, query] = route.split("?");
      const [, id, action] = path.split("/");
      // A library visit updates the viewer's history, not the remote page.
      if (path === "library" && body.action === "visit" && body.list === "history") historyVisits.push(body.spaceId);
      else if (method !== "GET" && !(path === "library" && body.action === "read") &&
          !(action === "input" && body.type === "hitEditable") && action !== "focus" &&
          !(action === "nav" && body.action === "status")) {
        if (action === "activate-tab") activations.push([id, body.targetId]);
        else writes.push([path, body.type, body.targetId === targetId]);
      }
      if (offline) return disconnect();
      if (path === "state") { polls++; return send({ spaces, isAdmin: true }); }
      if (action === "frame") {
        frames++;
        if (new URLSearchParams(query).get("since") === "1") return;
        const active = spaces.find(s => s.id === Number(id)).activeTargetId;
        return send({ targetId: active, jpeg: active === targetId ? jpeg : blank, width: 1280, height: 720, seq: 1 });
      }
      if (action === "activate-tab") current.activeTargetId = body.targetId;
      if (action === "input" && body.type === "click" && writes.length === 1) {
        if (scenario === "lost receipt" || reading) effects.push((await viewer.input(Number(id), body)).ok);
        offline = true;
        return disconnect();
      }
      send({ ok: true });
    });
    const ev = expr => evalIn(rpc, undefined, expr);
    const blank = await ev(`(()=>{const c=document.createElement('canvas');c.width=1280;c.height=720;return c.toDataURL('image/jpeg').split(',')[1]})()`);
    async function until(expr) {
      const end = Date.now()+6000;
      while (!await (typeof expr === "string" ? ev(expr) : expr())) { assert.ok(Date.now()<end, String(expr)); await wait(25); }
    }
    async function tap(selector) {
      const point = await ev(`(()=>{const b=document.querySelector('${selector}').getBoundingClientRect();
        return b.width && b.height && {x:b.x+b.width/2,y:b.y+b.height/2}})()`);
      assert.ok(point, selector);
      await rpc("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
      await rpc("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    }
    async function reload() {
      await ev("window.oldViewer=true");
      await rpc("Page.reload", { ignoreCache: true });
      await until("!window.oldViewer && document.readyState==='complete' && !!document.getElementById('stage')");
    }
    const choose = id => ev(`spaceSelect.value='${id}';spaceSelect.dispatchEvent(new Event('change'))`);
    const ready = id => until(`!stage.hidden && spaceSelect.value==='${id}' && document.querySelector('#frame').naturalWidth`);
    const pointer = "JSON.parse(sessionStorage.getItem('fnab:session:v1'))";
    const hold = "JSON.parse(sessionStorage.getItem('fnab:input-review:v1'))";
    await rpc("Emulation.setDeviceMetricsOverride", { width:390, height:844, deviceScaleFactor:1, mobile:true });
    await rpc("Emulation.setTouchEmulationEnabled", { enabled:true });
    await rpc("Page.navigate", { url });
    await until("!!document.querySelector('#frame')?.naturalWidth");
    await choose(2); await ready(2);
    assert.deepEqual(await ev(`(()=>{const p=${pointer};return [p.spaceId,p.targetId]})()`), [2,targetId]);
    assert.deepEqual(writes, []);
    const unchanged = async count => {
      assert.deepEqual(await readDraft(), draft);
      assert.deepEqual(await form("[clicks,submits]"), [count,count]);
      assert.ok(historyVisits.every(id => id === 1 || id === 2));
      t.diagnostic(`recovery: ${scenario}, attempts=${writes.length}, submissions=${count}, manualTab=${activations.length}, historyVisits=${historyVisits.length}, draftIntact=true`);
    };
    if (scenario === "closed on reload") {
      current.tabs.shift(); current.activeTargetId = "2-2";
      await reload(); await ready(2);
      assert.ok(await ev("document.body.innerText.includes('原标签页已关闭，已切换到当前标签页')"));
      assert.equal(await ev(`${pointer}.targetId`), "2-2");
      const last = polls; await until(() => polls > last);
      assert.deepEqual([writes,activations], [[],[]]);
      await unchanged(0);
      return;
    }
    if (scenario.startsWith("expired")) {
      spaces = scenario === "expired alone" ? [] : [other];
      await reload();
      if (spaces.length) await ready(1); else await until("!empty.hidden");
      assert.equal(await ev(`${pointer}?.spaceId ?? null`), spaces.length ? 1 : null);
      const visible = await ev("document.body.innerText.includes('原会话已失效或已关闭')");
      const checkTarget = await ev("document.body.innerText.includes('请核对当前任务')");
      const last = polls; await until(() => polls > last);
      assert.deepEqual([writes,activations], [[],[]]);
      await unchanged(0);
      t.diagnostic(`recovery: ${scenario}, visible=${visible}, checkTarget=${checkTarget}`);
      assert.ok(visible, "expired previous space must be explained on screen");
      if (spaces.length) assert.ok(checkTarget, "explain the switch to a different task");
      return;
    }
    const rect = () => ev("document.querySelector('#frame').getBoundingClientRect().toJSON()");
    const touch = (type, x, y) => rpc("Input.dispatchTouchEvent", { type, touchPoints: x == null ? [] : [{x,y}] });
    async function tapZoomedSubmit() {
      const fit = await rect();
      assert.equal(await ev("zoomBtn.innerText.trim()"), "放大");
      await tap("#zoomBtn");
      const large = await rect(), cy = large.y + large.height/2;
      assert.ok(large.width >= fit.width*1.9);
      assert.ok(large.x + large.width*928/1280 > 390, "submit starts offscreen");
      await touch("touchStart", 325, cy); await touch("touchMove", 95, cy); await touch("touchEnd");
      const moved = await rect();
      assert.ok(moved.left < large.left - 150);
      const x = moved.x + moved.width*960/1280, y = moved.y + moved.height*306/720;
      assert.ok(await ev(`document.elementFromPoint(${x},${y}) === stage`));
      t.diagnostic(`reading: zoom=${large.width/fit.width}, pan=${moved.left-large.left}, attemptsBeforeTap=${writes.length}`);
      await touch("touchStart", x, y); await touch("touchEnd");
    }
    if (reading) await tapZoomedSubmit(); else await tap("#frame");
    await until("!connection.hidden && connectionDetail.innerText.includes('控制权未知') && kbdBtn.disabled && !leaveBtn.hidden");
    if (reading) {
      const hits = await form("hits");
      t.diagnostic(`reading: hits=${JSON.stringify(hits)}`);
      assert.equal(hits.length, 1);
      const [[tag,x,y]] = hits;
      assert.ok(tag === "BUTTON" && Math.abs(x-960)<=2 && Math.abs(y-306)<=2);
      assert.equal(await form("submits"), 1);
    }
    await tap("#leaveBtn"); await until("connectionTitle.innerText==='已退出查看' && stage.hidden");
    assert.deepEqual(await ev(hold), [[2,targetId]]);
    current.activeTargetId = "2-2";
    const closed = scenario === "lost request";
    if (closed) current.tabs.shift();
    const snapshot = { polls, frames };
    offline = false;
    await until(() => polls > snapshot.polls);
    assert.ok(await ev("stage.hidden && connectionTitle.innerText==='已退出查看' && !retryBtn.hidden"));
    assert.equal(frames, snapshot.frames, "cancel must not restart the frame stream");
    assert.deepEqual(writes, [["space/2/input","click",true]]);
    if (closed) {
      await choose(1); await ready(1);
      assert.deepEqual(await ev(hold), [[2,targetId]]);
      await choose(2);
    } else await tap("#retryBtn");
    await ready(2);
    await until("!inputReview.hidden && reviewInputText.innerText.includes('勿重复提交')");
    assert.deepEqual(activations, []);
    await reload(); await ready(2);
    assert.deepEqual(await ev(hold), [[2,targetId]]);
    assert.ok(await ev("!inputReview.hidden && reviewInputText.innerText.includes('原标签的提交结果未知') && kbdBtn.disabled && controlBtn.disabled"));
    assert.equal(await ev("reviewInputBtn.disabled"), !closed);
    await tap("#frame"); // blocked while the receipt is uncertain
    await choose(1); await ready(1);
    if (reading) {
      assert.deepEqual(await ev(hold), [[2,targetId]]);
      const switched = polls; await until(() => polls > switched);
      assert.equal(await ev("spaceSelect.value==='1' && document.querySelector('#frame').src.split(',')[1]"), blank, "other task frame");
      assert.deepEqual(writes, [["space/2/input","click",true]]);
    }
    await choose(2); await ready(2);
    assert.deepEqual(activations, []);
    if (!closed) {
      assert.ok(await ev("reviewInputText.innerText.includes('请切回原标签')"));
      await tap(".tab:not(.active)");
      await until("!stage.hidden && !reviewInputBtn.disabled && !inputReview.hidden && document.querySelector('.tab.active').innerText.includes('草稿页')");
    }
    if (reading) {
      // Switching targets resets local scale. Inspect again before acknowledging;
      // the same touch must not submit even on the original, now visible tab.
      assert.equal(await ev("document.querySelector('#frame').src.split(',')[1]"), jpeg, "original form frame");
      await tapZoomedSubmit();
      assert.ok(await ev("document.elementFromPoint(195,420)===stage"));
      await touch("touchStart", 195, 420); await touch("touchMove", 195, 330); await touch("touchEnd");
      const beforeReview = polls; await until(() => polls > beforeReview);
      assert.deepEqual(await ev(hold), [[2,targetId]]);
      assert.ok(await ev("!inputReview.hidden && kbdBtn.disabled && controlBtn.disabled && zoomBtn.innerText.trim()==='复位'"));
      assert.deepEqual(writes, [["space/2/input","click",true]]);
      assert.deepEqual(await form("[clicks,submits]"), [1,1]);
    }
    await tap("#reviewInputBtn"); await until("inputReview.hidden && !kbdBtn.disabled");
    if (reading) {
      await tap("#zoomBtn");
      const fit = await rect();
      assert.ok(Math.abs(fit.width-390)<1 && Math.abs(fit.left)<1);
      assert.deepEqual(await ev(`(()=>{const p=${pointer};return [p.spaceId,p.targetId,p.zoom,p.panX,p.panY]})()`), [2,targetId,1,0,0]);
      t.diagnostic(`reading: review blocked tap/swipe, resetWidth=${fit.width}, otherTaskWrites=${writes.filter(([path])=>path.startsWith('space/1/')).length}`);
    }
    const last = polls; await until(() => polls > last);
    assert.equal(await ev(hold), null);
    assert.deepEqual(activations, closed ? [] : [["2",targetId]]);
    assert.deepEqual(writes, [["space/2/input","click",true]]);
    assert.deepEqual(effects, closed ? [] : [true]);
    await unchanged(closed ? 0 : 1);
  });
}

test("live CDP viewer streams, mouse, history and owned tabs", { skip: !executable }, async t => {
  const { createViewer } = await import("../src/bridge/viewer.mjs");
  const live = {}, starts = [];
  const { targetId, rpc } = await launch(t, null, live);
  const space = { id: 1, control: "user", tabs: [targetId], activeTargetId: targetId };
  let sid;
  const cdp = {
    onEvent(fn) { live.event = fn; },
    async send(method, params, session) {
      if (method === "Page.startScreencast") starts.push(params);
      const result = await rpc(method, params, session);
      if (method === "Target.attachToTarget") sid = result.sessionId;
      return result;
    },
  };
  const viewer = createViewer({ cdp, state: { getSpace: () => space }, isLoopbackAllowed: () => true });
  const nav = action => viewer.navigate(1, action, { targetId });
  await nav("status");
  const run = async expression => (await rpc("Runtime.evaluate", { expression, returnByValue:true }, sid)).result.value;
  await rpc("Emulation.setDeviceMetricsOverride", { width:1280, height:800, deviceScaleFactor:1, mobile:false }, sid);
  await run(`document.body.innerHTML='<input>'; document.querySelector('input').focus();
    window.oncontextmenu=e=>{e.preventDefault();window.hit=e.clientX};
    window.onmouseup=e=>window.endX=e.clientX;history.pushState({},'','#test')`);
  assert.equal((await viewer.focusState(1)).editable,true);
  await viewer.input(1,{type:"text",text:"中文"});
  assert.equal(await run("document.activeElement.value"),"中文");
  assert.equal((await nav("status")).back,true);
  for (const quality of ["smooth","balanced","hd"]) {
    const frame = await viewer.captureFrame(1,{quality,waitMs:1500});
    assert.ok(frame.jpeg?.length);
    await run(`(function(){let img=new Image();img.src='data:image/jpeg;base64,${frame.jpeg}';window.probe=img})()`);
    await wait(100);
    assert.equal(await run("probe.naturalWidth"), quality === "smooth" ? 800 : 1280);
  }
  assert.deepEqual(starts.map(s => s.quality),[40,62,87]);
  await viewer.input(1,{type:"context",x:0.5,y:0.5});
  assert.equal(await run("hit"),640);
  await viewer.input(1,{type:"drag",x:0.5,y:0.5,toX:0.75,toY:0.6});
  assert.equal(await run("endX"),960);
  assert.ok((await nav("back")).ok);
  await wait(150);
  assert.equal((await nav("status")).forward,true);
  assert.ok((await nav("forward")).ok);
  assert.ok((await nav("stop")).ok);
  assert.ok((await nav("new")).ok);
  assert.equal(space.tabs.length,2);
  assert.equal((await nav("others")).status,409);
  const keep = space.activeTargetId;
  assert.ok((await viewer.navigate(1,"others",{targetId:keep})).ok);
  assert.deepEqual(space.tabs,[keep]);
  assert.equal((await viewer.closeTab(1,keep)).status,409);
  space.control = "agent";
  assert.equal((await viewer.navigate(1,"new",{targetId:keep})).status,409);
});
