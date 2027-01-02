import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const indexHtml = readFileSync(path.join(root, "web/index.html"), "utf8");
const executable = process.env.FNAB_TEST_CHROMIUM;
const shots = process.env.FNAB_TEST_SCREENSHOTS;

function extractFunction(source, name) {
  const re = new RegExp(`  function ${name}\\([\\s\\S]*?\\n  \\}\\n`);
  const match = re.exec(source);
  assert.ok(match, `function ${name} not found in web/index.html`);
  return match[0];
}

test("hand-back icon uses clean inline SVG instead of system emoji", () => {
  assert.ok(!indexHtml.includes("↩"), "no U+21A9 / emoji arrow may remain in web/index.html");
  assert.match(indexHtml, /<symbol id="i-handback" viewBox="0 0 24 24">.*<path /);
  assert.match(indexHtml, /<symbol id="i-takeover" viewBox="0 0 24 24">/);
  assert.match(indexHtml, /id="controlBtn"[^>]*><svg class="ico"[^>]*><use id="controlIcon" href="#i-takeover"\/><\/svg><span id="controlLabel">接管<\/span><\/button>/);
  const btnCss = /#controlBtn \{([^}]*)\}/.exec(indexHtml);
  assert.ok(btnCss, "#controlBtn CSS block present");
  assert.match(btnCss[1], /display:\s*inline-flex/);
  assert.match(btnCss[1], /align-items:\s*center/);
  assert.match(btnCss[1], /gap:\s*[56]px/);
  assert.doesNotMatch(indexHtml, /#controlBtn::before/);
  assert.match(indexHtml, /ctlIcon\.setAttribute\("href", user \? "#i-handback" : "#i-takeover"\)/);
});

test("frame CSS prevents distortion and sheetGrip does not shadow stage drag", () => {
  const frameCss = /#frame \{([^}]*)\}/.exec(indexHtml);
  assert.ok(frameCss, "#frame CSS block present");
  assert.match(frameCss[1], /object-fit:\s*contain/);
  assert.match(frameCss[1], /max-width:\s*none/);
  assert.match(frameCss[1], /max-height:\s*none/);
  assert.match(frameCss[1], /display:\s*block/);
  const dragDecls = indexHtml.match(/\bvar\s+[^;]*\bdrag\s*=/g) || [];
  assert.equal(dragDecls.length, 1, `expected only one drag declaration, got: ${JSON.stringify(dragDecls)}`);
  assert.match(indexHtml, /var grip = \$\("sheetGrip"\), sheetDrag = null;/);
});

test("layoutFrame preserves natural aspect ratio even when metadata disagrees and top-aligns on portrait keyboard", () => {
  const src = [
    extractFunction(indexHtml, "kbTopAlign"),
    extractFunction(indexHtml, "visibleStageHeight"),
    extractFunction(indexHtml, "layoutFrame"),
    extractFunction(indexHtml, "clampView"),
    extractFunction(indexHtml, "applyTransform"),
  ].join("\n");
  const classes = new Set();
  const frameStyle = {};
  const stageR = { left: 0, top: 60, width: 390, height: 784, right: 390, bottom: 844 };
  const ctx = {
    view: { zoom: 1, panX: 0, panY: 0, fitW: 0, fitH: 0, baseX: 0, baseY: 0 },
    frameInfo: { width: 1280, height: 657 }, // stale desktop metadata
    imageInfo: { width: 390, height: 844 },
    frame: { naturalWidth: 390, naturalHeight: 844, style: frameStyle },
    stage: { getBoundingClientRect: () => stageR },
    document: { body: { classList: { contains: (c) => classes.has(c) } } },
    window: { innerWidth: 390, innerHeight: 844, visualViewport: { width: 390, height: 844, offsetTop: 0, scale: 1 } },
  };
  vm.createContext(ctx);
  vm.runInContext(src, ctx);

  // Even though frameInfo is stale 1280x657, naturalWidth/Height (390x844) must drive layout.
  ctx.layoutFrame();
  const renderedRatio = ctx.view.fitW / ctx.view.fitH;
  assert.ok(Math.abs(renderedRatio - 390 / 844) < 0.002, `expected portrait ratio, got ${renderedRatio}`);
  assert.ok(ctx.view.fitH > 700, `portrait image must not be squashed into a strip (fitH=${ctx.view.fitH})`);
  assert.equal(ctx.view.baseY, 0, "full-height portrait image fills stage vertically");

  // Desktop 1280x720 image in portrait: centered when keyboard is closed, top-aligned when open.
  ctx.frame.naturalWidth = 1280;
  ctx.frame.naturalHeight = 720;
  ctx.imageInfo = { width: 1280, height: 720 };
  ctx.layoutFrame();
  assert.ok(Math.abs(ctx.view.fitW / ctx.view.fitH - 1280 / 720) < 0.002);
  assert.ok(ctx.view.baseY > 250, `expected centered baseY when kb closed, got ${ctx.view.baseY}`);

  classes.add("kb-open");
  ctx.window.visualViewport = { width: 390, height: 460, offsetTop: 0, scale: 1 };
  ctx.layoutFrame();
  assert.equal(ctx.view.baseY, 0, "portrait keyboard-open must default-align frame to top");
  assert.ok(Math.abs(ctx.view.fitW / ctx.view.fitH - 1280 / 720) < 0.002);
  assert.match(frameStyle.transform, /translate\(0px,0px\) scale\(1\)/);

  // Tall mobile page with keyboard open: baseY=0 and clampView allows panning up to see bottom above IME.
  ctx.frame.naturalWidth = 390;
  ctx.frame.naturalHeight = 844;
  ctx.imageInfo = { width: 390, height: 844 };
  ctx.view.panY = 0;
  ctx.layoutFrame();
  assert.equal(ctx.view.baseY, 0);
  // visible height = 460 - 60 = 400; image height = 784 => panY can go down to -384.
  ctx.view.panY = -999;
  ctx.clampView();
  assert.equal(ctx.view.panY, -384);
  ctx.view.panY = 999;
  ctx.clampView();
  assert.equal(ctx.view.panY, 0);

  // Keyboard closes: baseY returns to centered for 1280x720.
  classes.delete("kb-open");
  ctx.window.visualViewport = { width: 390, height: 844, offsetTop: 0, scale: 1 };
  ctx.frame.naturalWidth = 1280;
  ctx.frame.naturalHeight = 720;
  ctx.imageInfo = { width: 1280, height: 720 };
  ctx.view.panY = 0;
  ctx.layoutFrame();
  assert.ok(ctx.view.baseY > 250);
});

test("updateViewportBox tracks visualViewport.offsetTop during keyboard open and resets panY", () => {
  const src = [
    extractFunction(indexHtml, "fullForOrient"),
    extractFunction(indexHtml, "keyboardHeight"),
    extractFunction(indexHtml, "isKeyboardOpen"),
    extractFunction(indexHtml, "updateViewportBox"),
  ].join("\n");
  const classes = new Set();
  const compose = { style: {} };
  const topChrome = { getBoundingClientRect: () => ({ bottom: 92 }) };
  const ctx = {
    fullViewport: { P: { w: 0, h: 0 }, L: { w: 0, h: 0 } },
    lastKbOpen: false,
    view: { zoom: 1, panX: 0, panY: -80 },
    app: { style: {} },
    positionControl() {},
    layoutFrame() {},
    $: (id) => (id === "composeBar" ? compose : id === "topChrome" ? topChrome : null),
    document: { activeElement: { tagName: "INPUT" }, body: { classList: { toggle: (n, on) => on ? classes.add(n) : classes.delete(n) } } },
    window: { innerWidth: 390, innerHeight: 844, visualViewport: { width: 390, height: 844, offsetTop: 0, offsetLeft: 0, scale: 1 } },
  };
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  ctx.updateViewportBox();
  assert.equal(ctx.app.style.top, "0px");
  assert.equal(ctx.lastKbOpen, false);

  ctx.window.visualViewport = { width: 390, height: 460, offsetTop: 28, offsetLeft: 0, scale: 1 };
  ctx.updateViewportBox();
  assert.equal(classes.has("kb-open"), true);
  assert.equal(ctx.app.style.top, "28px");
  assert.equal(ctx.app.style.height, "844px");
  assert.equal(ctx.view.panY, 0, "opening keyboard resets panY so frame snaps to top");
  assert.equal(compose.style.top, "100px", "composeBar tracks wrapped header bottom");

  ctx.window.visualViewport = { width: 390, height: 844, offsetTop: 0, offsetLeft: 0, scale: 1 };
  ctx.updateViewportBox();
  assert.equal(classes.has("kb-open"), false);
  assert.equal(ctx.app.style.top, "0px");
  assert.equal(compose.style.top, "");
});

test("imageRect and remotePoint exclude object-fit contain letterboxing", () => {
  const src = [
    extractFunction(indexHtml, "imageRect"),
    extractFunction(indexHtml, "remotePoint"),
  ].join("\n");
  // Box is 390x200 (ratio 1.95), natural image is 390x844 (ratio 0.462) => pillarboxed.
  const ctx = {
    frame: {
      naturalWidth: 390,
      naturalHeight: 844,
      getBoundingClientRect: () => ({ left: 0, top: 100, width: 390, height: 200, right: 390, bottom: 300 }),
    },
  };
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  const ir = ctx.imageRect();
  assert.ok(Math.abs(ir.width / ir.height - 390 / 844) < 0.002);
  assert.ok(ir.left > 100, "pillarbox leaves left margin");
  assert.equal(ctx.remotePoint(10, 200).inside, false, "click inside letterbox margin is outside image");
  const center = ctx.remotePoint(195, 200);
  assert.equal(center.inside, true);
  assert.ok(Math.abs(center.x - 0.5) < 0.002);
  assert.ok(Math.abs(center.y - 0.5) < 0.002);
});

test("touchpad tap wobble within MOUSE_SLOP restores starting cursor point", () => {
  const names = ["sendWheel", "gestureStart", "gestureMove", "gestureEnd", "stagePointXY", "releaseAllPointers"];
  const src = names.map((n) => extractFunction(indexHtml, n)).join("\n");
  const rect = { left: 0, top: 0, right: 390, bottom: 844, width: 390, height: 844 };
  const placed = [];
  const sent = [];
  const ctx = {
    TOUCH_SLOP: 8, MOUSE_SLOP: 14, TAP_MAX_MS: 1200, CURSOR_SPEED: 1.7,
    pointers: new Map(), drag: null, gesture: null, selectMode: false, mouseMode: true,
    cursorPos: { x: 180, y: 240 }, chromeHidden: true, lastWheelAt: 0, inertiaToken: 0,
    view: { zoom: 1, panX: 0, panY: 0, fitW: 390, fitH: 219, baseX: 0, baseY: 0 },
    frameInfo: { width: 1280, height: 720 },
    stage: { getBoundingClientRect: () => rect, setPointerCapture() {}, releasePointerCapture() {} },
    frame: { getBoundingClientRect: () => rect },
    frameRect: () => rect,
    clampCursor: (x, y) => ({ x, y }),
    placeCursor: (x, y) => { ctx.cursorPos = { x, y }; placed.push([x, y]); },
    clickAtCursor: () => sent.push({ type: "click", x: ctx.cursorPos.x, y: ctx.cursorPos.y }),
    checkFocusAfterClick() {},
    centerCursor() {}, noteChromeInteraction() {}, clampView() {}, applyTransform() {},
    remotePoint: (x, y) => ({ x, y, inside: true }), sendInput: (e) => sent.push(e),
    isUserControl: () => true, startInertia() {}, stopInertia() {},
    Date: { now: () => ctx.now }, now: 1000,
  };
  vm.createContext(ctx);
  vm.runInContext(src, ctx);

  ctx.gestureStart(1, 200, 300, true);
  ctx.gestureMove(1, 206, 304); // wobble ~7.2px (< MOUSE_SLOP=14)
  ctx.now += 80;
  ctx.gestureEnd(1, 206, 304);
  const click = sent.find((e) => e.type === "click");
  assert.ok(click, "wobble tap must still click");
  assert.equal(click.x, 180, "must restore cursor X to pointerdown position");
  assert.equal(click.y, 240, "must restore cursor Y to pointerdown position");
});

test("real Chromium: SVG hand-back icon, aspect ratio, keyboard-open top alignment, coords, touch/mouse reliability", { skip: !executable, timeout: 90000 }, async (t) => {
  const page = await readFile(path.join(root, "web/index.html"));
  const url = "http://127.0.0.1/app/fn-agent-browser/";
  const home = await mkdtemp(join(tmpdir(), "fnab-iosfix-"));
  const browser = spawn(executable, [
    "--headless", "--disable-gpu", "--no-first-run", "--disable-sync", "--disable-extensions",
    "--disable-component-update", "--disable-background-networking", "--disable-default-apps",
    "--host-resolver-rules=MAP * ~NOTFOUND", "--proxy-server=127.0.0.1:1",
    "--remote-debugging-pipe", `--user-data-dir=${home}/profile`, "about:blank",
  ], { env: { HOME: home, LANG: "C.UTF-8", PATH: "/usr/bin:/bin" }, stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"] });
  let seq = 0, buffer = "", sessionId, stderr = "";
  const pending = new Map(), errors = [], inputs = [];
  let frameMeta = { width: 1280, height: 720, jpeg: "" };
  let space = { id: 1, control: "user", name: "Bing 搜索", activeTargetId: "t1", tabs: [{ targetId: "t1", title: "Bing 搜索" }] };
  let frameSeq = 1;
  browser.stderr.on("data", (d) => { stderr = (stderr + d).slice(-600); });
  const exit = once(browser, "exit");
  exit.then(() => { for (const { reject } of pending.values()) reject(Error(`Chromium exited: ${stderr}`)); });
  function rpc(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      browser.stdio[3].write(JSON.stringify({ id, sessionId, method, params }) + "\0");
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
  browser.stdio[4].setEncoding("utf8").on("data", (chunk) => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf("\0")) !== -1) {
      const { id, method, params, result, error } = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      if (id) {
        const p = pending.get(id);
        pending.delete(id);
        if (error) p.reject(Error(error.message)); else p.resolve(result);
      } else if (method === "Runtime.exceptionThrown") {
        errors.push(params.exceptionDetails.exception?.description || params.exceptionDetails.text);
      } else if (method === "Fetch.requestPaused") {
        const { requestId, request } = params;
        const send = (data, responseCode = 200) => rpc("Fetch.fulfillRequest", {
          requestId, responseCode,
          responseHeaders: [{ name: "Content-Type", value: (data === page ? "text/html" : "application/json") + ";charset=utf-8" }],
          body: (data === page ? page : Buffer.from(JSON.stringify(data))).toString("base64"),
        }).catch(() => {});
        if (request.url === url) send(page);
        else if (request.url.startsWith(url + "api/state")) send({ spaces: [space], users: [], authorizedUids: [] });
        else if (request.url.startsWith(url + "api/help")) send({ host: "127.0.0.1", remotePort: 18770 });
        else if (request.url.includes("/frame?")) {
          const qs = new URLSearchParams(request.url.split("?")[1] || "");
          if (Number(qs.get("since")) === frameSeq) {
            setTimeout(() => send({ targetId: "t1", seq: frameSeq, jpeg: frameMeta.jpeg, width: frameMeta.width, height: frameMeta.height }), 400).unref();
          } else {
            send({ targetId: "t1", seq: frameSeq, jpeg: frameMeta.jpeg, width: frameMeta.width, height: frameMeta.height });
          }
        } else if (request.url.includes("/input")) {
          const body = JSON.parse(request.postData || "{}");
          inputs.push(body);
          send({ ok: true, editable: body.type === "hitEditable" ? false : undefined });
        } else if (request.url.includes("/focus")) {
          send({ editable: false });
        } else send({ ok: true });
      }
    }
  });
  const { targetId } = await rpc("Target.createTarget", { url: "about:blank" });
  ({ sessionId } = await rpc("Target.attachToTarget", { targetId, flatten: true }));
  await rpc("Page.enable");
  await rpc("Runtime.enable");
  await rpc("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
  await rpc("Emulation.setUserAgentOverride", {
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FNAppType/iOS",
  });
  // Make visualViewport controllable for simulating the iOS Chinese 9-key IME.
  await rpc("Page.addScriptToEvaluateOnNewDocument", {
    source: `
      (() => {
        const listeners = { resize: [], scroll: [] };
        const state = { width: 390, height: 844, offsetTop: 0, offsetLeft: 0, scale: 1 };
        const fakeVV = {
          get width() { return state.width; },
          get height() { return state.height; },
          get offsetTop() { return state.offsetTop; },
          get offsetLeft() { return state.offsetLeft; },
          get scale() { return state.scale; },
          addEventListener(type, fn) { if (listeners[type]) listeners[type].push(fn); },
          removeEventListener(type, fn) { if (listeners[type]) listeners[type] = listeners[type].filter(x => x !== fn); },
        };
        Object.defineProperty(window, "visualViewport", { configurable: true, get: () => fakeVV });
        window.__setVV = (next) => {
          Object.assign(state, next);
          for (const fn of listeners.resize) fn();
          for (const fn of listeners.scroll) fn();
        };
      })();
    `,
  });

  const ev = async (expression) => {
    const x = await rpc("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (x.exceptionDetails) throw Error(x.exceptionDetails.exception?.description || x.exceptionDetails.text);
    return x.result.value;
  };
  const until = async (expr, timeout = 4000) => {
    const deadline = Date.now() + timeout;
    while (!(await ev(expr))) {
      if (Date.now() > deadline) assert.fail(`timeout: ${expr}`);
      await wait(30);
    }
  };
  const shot = async (name, clip) => {
    if (!shots) return;
    await mkdir(shots, { recursive: true });
    await wait(120);
    const params = clip ? { clip: { ...clip, scale: 2 } } : {};
    const { data } = await rpc("Page.captureScreenshot", params);
    await writeFile(join(shots, `${name}.png`), Buffer.from(data, "base64"));
  };

  async function makeBingJpeg(w, h) {
    return ev(`(() => {
      const c = document.createElement('canvas'); c.width = ${w}; c.height = ${h};
      const g = c.getContext('2d');
      g.fillStyle = '#ffffff'; g.fillRect(0, 0, ${w}, ${h});
      g.fillStyle = '#0078d4'; g.fillRect(0, 0, ${w}, ${Math.round(h * 0.08)});
      g.fillStyle = '#ffffff'; g.font = 'bold ${Math.round(Math.min(w, h) * 0.05)}px sans-serif';
      g.fillText('Bing', 20, ${Math.round(h * 0.055)});
      // Search box
      g.strokeStyle = '#0078d4'; g.lineWidth = 3;
      g.fillStyle = '#f5f7fa';
      const sy = ${Math.round(h * 0.13)}, sh = ${Math.round(h * 0.09)};
      g.fillRect(20, sy, ${w - 40}, sh); g.strokeRect(20, sy, ${w - 40}, sh);
      g.fillStyle = '#222'; g.font = '${Math.round(Math.min(w, h) * 0.045)}px sans-serif';
      g.fillText('飞牛 NAS Agent 浏览器', 36, sy + sh * 0.65);
      // Sample search results + circle to make any aspect distortion obvious
      const r = ${Math.round(Math.min(w, h) * 0.07)};
      g.strokeStyle = '#1b8a5a'; g.lineWidth = 4;
      g.beginPath(); g.arc(${w} - r - 30, sy + sh + r + 24, r, 0, Math.PI * 2); g.stroke();
      for (let i = 0; i < 4; i++) {
        const y = sy + sh + 40 + i * ${Math.round(h * 0.16)};
        if (y > ${h} - 20) break;
        g.fillStyle = '#1a0dab'; g.font = 'bold ${Math.round(Math.min(w, h) * 0.042)}px sans-serif';
        g.fillText('搜索结果示例 ' + (i + 1) + ' — 保持 1:1 比例', 24, y);
        g.fillStyle = '#4d5156'; g.font = '${Math.round(Math.min(w, h) * 0.032)}px sans-serif';
        g.fillText('圆形指示器应为正圆，文字不得纵向压扁或拉长。', 24, y + ${Math.round(h * 0.05)});
      }
      return c.toDataURL('image/jpeg', 0.85).split(',')[1];
    })()`);
  }

  await rpc("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await rpc("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  await rpc("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
  const desktopJpeg = await makeBingJpeg(1280, 720);
  const mobileJpeg = await makeBingJpeg(390, 844);
  frameMeta = { width: 1280, height: 720, jpeg: desktopJpeg };

  await rpc("Page.navigate", { url });
  await until("document.getElementById('stage') && !stage.hidden && frame.naturalWidth === 1280");

  // 1. Verify bottom 交还 button SVG icon & spacing
  const btnInfo = await ev(`(() => {
    const btn = document.getElementById('controlBtn');
    const svg = btn.querySelector('svg.ico');
    const use = svg && svg.querySelector('use');
    const cs = getComputedStyle(btn);
    const before = getComputedStyle(btn, '::before').content;
    const br = btn.getBoundingClientRect();
    const sr = svg.getBoundingClientRect();
    const lr = document.getElementById('controlLabel').getBoundingClientRect();
    return {
      text: btn.innerText,
      inHeader: document.getElementById('topChrome').contains(btn),
      href: use && use.getAttribute('href'),
      gap: cs.gap,
      display: cs.display,
      before,
      iconToLabelGap: lr.left - sr.right,
      clip: { x: Math.max(0, br.x - 16), y: Math.max(0, br.y - 12), width: Math.min(390, br.width + 32), height: br.height + 24 },
    };
  })()`);
  assert.equal(btnInfo.text, "交还");
  assert.equal(btnInfo.inHeader, true);
  assert.equal(btnInfo.href, "#i-handback");
  assert.match(btnInfo.display, /^(inline-)?flex$/);
  assert.equal(btnInfo.before, "none");
  assert.ok(btnInfo.iconToLabelGap >= 4, `expected spacing >= 4px, got ${btnInfo.iconToLabelGap}`);
  await shot("ios-handback-bottom");
  await shot("ios-handback-bottom-closeup", btnInfo.clip);

  await ev("address.focus(); address.value='192.168.31.2:8080/docs'; window.__setVV({height:460,offsetTop:0,scale:1})");
  await until("document.body.classList.contains('kb-open')");
  assert.ok(await ev("address.offsetHeight >= 44 && addressBar.scrollWidth <= innerWidth && document.activeElement === address"));
  await shot("ios-address-edit");
  await ev("address.blur(); window.__setVV({height:844,offsetTop:0,scale:1})");
  await until("!document.body.classList.contains('kb-open')");

  // 2. Simulate iPhone portrait soft keyboard (visualViewport height 844 -> 460) with desktop 1280x720 page
  await ev(`(() => {
    ime.focus();
    window.__setVV({ height: 460, offsetTop: 0, scale: 1 });
  })()`);
  await wait(160);
  const kbDesktop = await ev(`(() => {
    const h = topChrome.firstElementChild.getBoundingClientRect();
    const s = stage.getBoundingClientRect();
    const f = frame.getBoundingClientRect();
    const btn = controlBtn.getBoundingClientRect();
    return {
      kbOpen: document.body.classList.contains('kb-open'),
      headerHeight: h.height,
      inHeader: topChrome.contains(controlBtn),
      topGap: f.top - s.top,
      ratio: f.width / f.height,
      naturalRatio: frame.naturalWidth / frame.naturalHeight,
      btnHref: controlBtn.querySelector('use').getAttribute('href'),
      btnText: controlBtn.innerText,
      btnClip: { x: Math.max(0, btn.x - 16), y: Math.max(0, btn.y - 10), width: Math.min(390, btn.width + 32), height: btn.height + 20 },
    };
  })()`);
  assert.equal(kbDesktop.kbOpen, true);
  assert.ok(kbDesktop.headerHeight <= 68, `expected single-row header during kb-open, got ${kbDesktop.headerHeight}px`);
  assert.equal(kbDesktop.inHeader, true);
  assert.equal(kbDesktop.btnHref, "#i-handback");
  assert.equal(kbDesktop.btnText, "交还");
  assert.ok(Math.abs(kbDesktop.topGap) <= 1, `expected frame top-aligned with stage, gap=${kbDesktop.topGap}`);
  assert.ok(Math.abs(kbDesktop.ratio - kbDesktop.naturalRatio) < 0.01, `ratio mismatch ${kbDesktop.ratio} vs ${kbDesktop.naturalRatio}`);
  await shot("ios-handback-top-closeup", kbDesktop.btnClip);

  // Add a visual-only mock iOS keyboard overlay just for screenshot readability, then remove it
  if (shots) {
    await ev(`(() => {
      const k = document.createElement('div');
      k.id = '__mockKb';
      k.style.cssText = 'position:fixed;left:0;right:0;bottom:0;height:384px;background:#d1d5db;border-top:1px solid #9ca3af;display:grid;place-items:center;color:#374151;font:600 16px -apple-system,sans-serif;z-index:99;pointer-events:none';
      k.textContent = '模拟 iOS 中文九宫格软键盘 (384px)';
      document.body.appendChild(k);
    })()`);
    await shot("ios-kb-open-desktop-page");
    await ev("document.getElementById('__mockKb')?.remove()");
  }

  // Verify coordinate mapping accuracy while keyboard is open & top-aligned
  inputs.length = 0;
  for (const [fx, fy] of [[0.25, 0.25], [0.5, 0.5], [0.75, 0.8]]) {
    const pt = await ev(`(() => { const f = frame.getBoundingClientRect(); return { x: f.left + f.width * ${fx}, y: f.top + f.height * ${fy} }; })()`);
    await rpc("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: pt.x, y: pt.y, id: 1 }] });
    await rpc("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await wait(60);
  }
  const clicks = inputs.filter((e) => e.type === "click");
  assert.equal(clicks.length, 3);
  [[0.25, 0.25], [0.5, 0.5], [0.75, 0.8]].forEach(([fx, fy], i) => {
    assert.ok(Math.abs(clicks[i].x - fx) < 0.01 && Math.abs(clicks[i].y - fy) < 0.01, `tap ${i} expected (${fx},${fy}) got (${clicks[i].x},${clicks[i].y})`);
  });

  // 3. Stale metadata mismatch (server reports 1280x657, JPEG is 390x844 mobile portrait) while kb is open
  frameSeq++;
  frameMeta = { width: 1280, height: 657, jpeg: mobileJpeg };
  await until("frame.naturalWidth === 390 && frame.naturalHeight === 844");
  const kbMobile = await ev(`(() => {
    const s = stage.getBoundingClientRect();
    const f = frame.getBoundingClientRect();
    return {
      topGap: f.top - s.top,
      ratio: f.width / f.height,
      naturalRatio: frame.naturalWidth / frame.naturalHeight,
    };
  })()`);
  assert.ok(Math.abs(kbMobile.topGap) <= 1, `mobile frame must top-align during kb-open, gap=${kbMobile.topGap}`);
  assert.ok(Math.abs(kbMobile.ratio - kbMobile.naturalRatio) < 0.01, `mobile image squashed: ${kbMobile.ratio} vs ${kbMobile.naturalRatio}`);
  if (shots) {
    await ev(`(() => {
      const k = document.createElement('div');
      k.id = '__mockKb';
      k.style.cssText = 'position:fixed;left:0;right:0;bottom:0;height:384px;background:#d1d5db;border-top:1px solid #9ca3af;display:grid;place-items:center;color:#374151;font:600 16px -apple-system,sans-serif;z-index:99;pointer-events:none';
      k.textContent = '模拟 iOS 中文九宫格软键盘 (384px)';
      document.body.appendChild(k);
    })()`);
    await shot("ios-kb-open-mobile-page");
    await ev("document.getElementById('__mockKb')?.remove()");
  }

  // 4. Close keyboard: frame returns centered, footer returns
  frameSeq++;
  frameMeta = { width: 1280, height: 720, jpeg: desktopJpeg };
  await ev("ime.blur(); window.__setVV({ height: 844, offsetTop: 0, scale: 1 });");
  await until("frame.naturalWidth === 1280 && !document.body.classList.contains('kb-open')");
  await wait(160);
  const closed = await ev(`(() => {
    const s = stage.getBoundingClientRect();
    const f = frame.getBoundingClientRect();
    return {
      inHeader: topChrome.contains(controlBtn),
      topGap: f.top - s.top,
      bottomGap: s.bottom - f.bottom,
      ratio: f.width / f.height,
    };
  })()`);
  assert.equal(closed.inHeader, true);
  assert.ok(closed.topGap > 0 && Math.abs(closed.topGap - closed.bottomGap) < 1, `expected centered desktop frame after kb closes, topGap=${closed.topGap}`);
  assert.ok(Math.abs(closed.ratio - 1280 / 720) < 0.01);
  await shot("ios-kb-closed");

  // 5. Stuck pointer self-heal & mouse mode toggle
  await ev(`stage.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 99, pointerType: 'touch', isPrimary: false, clientX: 50, clientY: 50, bubbles: true }));`);
  inputs.length = 0;
  const mid = await ev(`(() => { const f = frame.getBoundingClientRect(); return { x: f.left + f.width * 0.5, y: f.top + f.height * 0.5 }; })()`);
  await rpc("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: mid.x, y: mid.y, id: 2 }] });
  await rpc("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await wait(100);
  assert.equal(inputs.filter((e) => e.type === "click").length, 1, "primary touch must self-heal stuck pointer and click once");

  await ev("document.getElementById('mouseBtn').click()");
  await wait(80);
  assert.equal(await ev("cursor.classList.contains('on')"), true);
  assert.match(await ev("toast.innerText"), /触摸板模式/);
  await shot("ios-mouse-mode");
  await ev("document.getElementById('mouseBtn').click()");
  await wait(80);
  assert.equal(await ev("cursor.classList.contains('on')"), false);
  assert.match(await ev("toast.innerText"), /已切回触屏模式/);

  // 6. Early lostpointercapture before pointerup must NOT swallow a single-finger tap
  inputs.length = 0;
  await ev(`(() => {
    const f = frame.getBoundingClientRect();
    const x = f.left + f.width * 0.4, y = f.top + f.height * 0.6;
    stage.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 201, pointerType: 'touch', isPrimary: true, clientX: x, clientY: y, bubbles: true, cancelable: true }));
    stage.dispatchEvent(new PointerEvent('lostpointercapture', { pointerId: 201, pointerType: 'touch', bubbles: true }));
    stage.dispatchEvent(new PointerEvent('pointerup', { pointerId: 201, pointerType: 'touch', isPrimary: true, clientX: x, clientY: y, bubbles: true, cancelable: true }));
  })()`);
  await wait(80);
  const lpcClicks = inputs.filter((e) => e.type === "click");
  assert.equal(lpcClicks.length, 1, "early lostpointercapture before pointerup must not swallow tap click");
  assert.ok(Math.abs(lpcClicks[0].x - 0.4) < 0.01 && Math.abs(lpcClicks[0].y - 0.6) < 0.01);

  // 7. Orphan lostpointercapture without pointerup cleans up with no phantom click
  inputs.length = 0;
  await ev(`(() => {
    const f = frame.getBoundingClientRect();
    const x = f.left + f.width * 0.5, y = f.top + f.height * 0.5;
    stage.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 202, pointerType: 'touch', isPrimary: true, clientX: x, clientY: y, bubbles: true, cancelable: true }));
    stage.dispatchEvent(new PointerEvent('lostpointercapture', { pointerId: 202, pointerType: 'touch', bubbles: true }));
  })()`);
  await wait(60);
  assert.equal(inputs.filter((e) => e.type === "click").length, 0, "orphan lostpointercapture must not fire a phantom click");

  // 8. Slight 10px thumb wobble during tap (within TOUCH_SLOP=12) still emits click
  inputs.length = 0;
  const wob = await ev(`(() => { const f = frame.getBoundingClientRect(); return { x: f.left + f.width * 0.3, y: f.top + f.height * 0.4 }; })()`);
  await rpc("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: wob.x, y: wob.y, id: 5 }] });
  await rpc("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: wob.x + 8, y: wob.y + 6, id: 5 }] });
  await rpc("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await wait(80);
  const wobClicks = inputs.filter((e) => e.type === "click");
  assert.equal(wobClicks.length, 1, "10px thumb wobble tap must still click");
  assert.ok(Math.abs(wobClicks[0].x - 0.3) < 0.01 && Math.abs(wobClicks[0].y - 0.4) < 0.01);

  // 9. Ghost pointer cleared by window touchend (touches.length === 0) so next single-finger tap clicks (does not zoom)
  await ev(`(() => {
    const f = frame.getBoundingClientRect();
    stage.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 303, pointerType: 'touch', isPrimary: true, clientX: f.left + 40, clientY: f.top + 40, bubbles: true, cancelable: true }));
    const evEnd = new Event('touchend', { bubbles: true });
    Object.defineProperty(evEnd, 'touches', { value: [] });
    window.dispatchEvent(evEnd);
  })()`);
  await wait(80);
  inputs.length = 0;
  const afterGhost = await ev(`(() => { const f = frame.getBoundingClientRect(); return { x: f.left + f.width * 0.7, y: f.top + f.height * 0.3 }; })()`);
  await rpc("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: afterGhost.x, y: afterGhost.y, id: 6 }] });
  await rpc("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await wait(80);
  const afterGhostClicks = inputs.filter((e) => e.type === "click");
  assert.equal(afterGhostClicks.length, 1, "single-finger tap after ghost touchend must click");

  // 10. Two-finger pinch zoom followed by zoomed single-finger tap still clicks accurately
  const zc = await ev(`(() => { const f = frame.getBoundingClientRect(); return { x: f.left + f.width * 0.5, y: f.top + f.height * 0.5 }; })()`);
  await rpc("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: zc.x - 40, y: zc.y, id: 7 }, { x: zc.x + 40, y: zc.y, id: 8 }] });
  await rpc("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: zc.x - 90, y: zc.y, id: 7 }, { x: zc.x + 90, y: zc.y, id: 8 }] });
  await rpc("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await wait(80);
  assert.ok(await ev("frame.getBoundingClientRect().width > window.innerWidth"), "pinch zoom must enlarge frame");
  inputs.length = 0;
  await rpc("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: zc.x, y: zc.y, id: 9 }] });
  await rpc("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await wait(80);
  assert.equal(inputs.filter((e) => e.type === "click").length, 1, "single-finger tap while zoomed must still click");
});
