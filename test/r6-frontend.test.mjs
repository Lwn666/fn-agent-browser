import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const indexHtml = readFileSync(path.join(root, "web/index.html"), "utf8");
const authCallbackHtml = readFileSync(path.join(root, "web/auth-callback.html"), "utf8");

function extractFunction(source, name) {
  const re = new RegExp(`  function ${name}\\([\\s\\S]*?\\n  \\}\\n`);
  const match = re.exec(source);
  assert.ok(match, `function ${name} not found in web/index.html`);
  return match[0];
}

// Run the real gesture functions from web/index.html inside a vm context with
// controllable clock / rects / input sink.
function makeGestureRuntime({ scale = 1, now = 1000 } = {}) {
  const names = ["sendWheel", "gestureStart", "gestureMove", "gestureEnd", "stagePointXY", "releaseAllPointers"];
  const src = names.map((name) => extractFunction(indexHtml, name)).join("\n");
  const stageRect = { left: 0, top: 0, right: 390, bottom: 844, width: 390, height: 844 };
  const frameRectVal = { left: 0, top: 0, right: 390, bottom: 390 * (800 / 1280), width: 390, height: 390 * (800 / 1280) };
  const ctx = {
    TOUCH_SLOP: 8,
    MOUSE_SLOP: 14,
    TAP_MAX_MS: 1200,
    CURSOR_SPEED: 1,
    pointers: new Map(),
    drag: null,
    gesture: null,
    selectMode: false,
    mouseMode: false,
    cursorPos: null,
    chromeHidden: true,
    lastWheelAt: 0,
    inertiaToken: 0, setTimeout() {},
    view: { zoom: 1, panX: 0, panY: 0, fitW: 390, fitH: 390 * (800 / 1280), baseX: 0, baseY: 0 },
    frameInfo: { width: 390 * scale, height: 390 * (800 / 1280) * scale },
    sent: [],
    captured: [],
    inertiaStopped: 0,
    stage: {
      getBoundingClientRect: () => stageRect,
      setPointerCapture: (id) => ctx.captured.push(["set", id]),
      releasePointerCapture: (id) => ctx.captured.push(["release", id]),
    },
    frame: { getBoundingClientRect: () => frameRectVal },
    frameRect: () => frameRectVal,
    sendInput: (e) => ctx.sent.push(e),
    isUserControl: () => true,
    centerCursor: () => {},
    noteChromeInteraction: () => {},
    clampView: () => {},
    applyTransform: () => {},
    placeCursor: () => {},
    clickAtCursor: () => ctx.sent.push({ type: "click", source: "cursor" }),
    checkFocusAfterClick: () => {},
    remotePoint: (x, y) => ({ x, y, inside: true }),
    startInertia: (v) => ctx.sent.push({ type: "inertia", v }),
    stopInertia: () => { ctx.inertiaStopped += 1; },
    Date: { now: () => ctx.now },
    now,
  };
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  ctx.advance = (ms) => { ctx.now += ms; };
  return ctx;
}

test("R6-1: overshooting the stage then releasing never flushes a spurious wheel (vertical/horizontal, scale 1 & 2.8, immediate & pause)", () => {
  for (const scale of [1, 2.8]) {
    for (const dir of ["up", "right"]) {
      for (const pause of [10, 300]) {
        const rt = makeGestureRuntime({ scale });
        rt.gestureStart(1, 100, 100, false);
        if (dir === "up") rt.gestureMove(1, 100, -82); // 82px above the stage top
        else rt.gestureMove(1, 615, 100); // 225px past the stage right edge (390)
        rt.sent.length = 0;
        rt.advance(pause);
        if (dir === "up") rt.gestureEnd(1, 100, -82);
        else rt.gestureEnd(1, 615, 100);
        const wheels = rt.sent.filter((e) => e.type === "wheel");
        assert.equal(wheels.length, 0, `scale=${scale} dir=${dir} pause=${pause} leaked ${JSON.stringify(wheels)}`);
        assert.equal(rt.sent.filter((e) => e.type === "click").length, 0);
        assert.equal(rt.pointers.size, 0);
        assert.equal(rt.drag, null);
      }
    }
  }
});

test("R6-1: in-bounds release after a real drag still flushes remaining scroll", () => {
  const rt = makeGestureRuntime({ scale: 1 });
  rt.gestureStart(1, 100, 100, false);
  rt.gestureMove(1, 100, 160); // in-bounds move, flushes one wheel
  rt.sent.length = 0;
  rt.advance(100);
  rt.gestureEnd(1, 100, 200); // moved further before releasing in-bounds
  const wheels = rt.sent.filter((e) => e.type === "wheel");
  assert.equal(wheels.length, 1, "in-bounds release should flush the remaining delta");
  assert.equal(rt.pointers.size, 0);
});

test("R6-1: cancelled release never clicks or starts inertia; normal tap clicks", () => {
  const cancelled = makeGestureRuntime();
  cancelled.gestureStart(1, 100, 100, true);
  cancelled.advance(100);
  cancelled.gestureEnd(1, undefined, undefined, true);
  assert.equal(cancelled.sent.filter((e) => e.type === "click").length, 0);
  assert.equal(cancelled.sent.filter((e) => e.type === "inertia").length, 0);
  assert.equal(cancelled.pointers.size, 0);

  const cancelledAfterMove = makeGestureRuntime();
  cancelledAfterMove.gestureStart(2, 100, 100, true);
  cancelledAfterMove.gestureMove(2, 100, 150);
  cancelledAfterMove.advance(100);
  cancelledAfterMove.sent.length = 0;
  cancelledAfterMove.gestureEnd(2, undefined, undefined, true);
  assert.equal(cancelledAfterMove.sent.filter((e) => e.type === "inertia").length, 0);
  assert.equal(cancelledAfterMove.sent.filter((e) => e.type === "click").length, 0);

  const tap = makeGestureRuntime();
  tap.gestureStart(3, 100, 100, true);
  tap.advance(100);
  tap.gestureEnd(3, 100, 100);
  assert.equal(tap.sent.filter((e) => e.type === "click").length, 1);
});

test("R6-1: releaseAllPointers clears held pointers, drag and inertia", () => {
  const rt = makeGestureRuntime();
  rt.gestureStart(1, 100, 100, false);
  rt.gestureMove(1, 100, 140);
  rt.releaseAllPointers();
  assert.equal(rt.pointers.size, 0);
  assert.equal(rt.drag, null);
  assert.equal(rt.gesture, null);
  assert.equal(rt.inertiaStopped, 2, "new contact and cancellation both stop inertia");
  assert.ok(rt.captured.some(([op, id]) => op === "release" && id === 1));
});

// ---- R6-3: CSRF state validation ----

function mockStorage({ map = {}, throws = false } = {}) {
  const store = new Map(Object.entries(map));
  return {
    map: store,
    getItem(k) {
      if (throws) throw new Error("SecurityError");
      return store.has(k) ? store.get(k) : null;
    },
    setItem(k, v) {
      if (throws) throw new Error("SecurityError");
      store.set(k, String(v));
    },
    removeItem(k) {
      if (throws) throw new Error("SecurityError");
      store.delete(k);
    },
  };
}

async function runAuthCallback({ result, stored = null, storageThrows = false, now = Date.now() }) {
  const scriptMatch = /<script type="module">([\s\S]*?)<\/script>/.exec(authCallbackHtml);
  assert.ok(scriptMatch, "auth-callback module script not found");
  let code = scriptMatch[1];
  const importRe = /var mod = await import\(base \+ "vendor\/trim-web-app\.js"\);\s*var sdk = new mod\.TrimApp\(\);/;
  assert.match(code, importRe, "auth-callback SDK import shape changed");
  code = code.replace(
    importRe,
    "var sdk = { parseAppAuthCallback: function () { return window.__CALLBACK_RESULT; } };",
  );
  const elements = {
    title: { textContent: "" },
    desc: { textContent: "" },
    back: { setAttribute() {} },
  };
  const doc = { getElementById: (id) => elements[id] || { textContent: "", setAttribute() {} } };
  const session = mockStorage({ map: stored ? { "fnab:auth-state": stored } : {}, throws: storageThrows });
  const local = mockStorage();
  const location = { href: "http://nas/app/fn-agent-browser/auth-callback.html?x=1", origin: "http://nas", pathname: "/app/fn-agent-browser/auth-callback.html", replace() {} };
  const win = {
    __CALLBACK_RESULT: result,
    location,
    opener: null,
    close() {},
  };
  const RealDate = Date;
  class FakeDate extends RealDate {
    static now() { return now; }
  }
  const runner = new Function(
    "window", "document", "sessionStorage", "localStorage", "location", "URL", "setTimeout", "console", "Date",
    `return (async () => {\n${code}\n})();`,
  );
  await runner(win, doc, session, local, location, URL, () => 0, console, FakeDate);
  const storedResult = local.map.get("fnab:auth-result");
  return {
    title: elements.title.textContent,
    desc: elements.desc.textContent,
    result: storedResult ? JSON.parse(storedResult).result : null,
    session,
  };
}

test("R6-3: auth-callback accepts only a valid un-expired, matching state", async () => {
  const now = 1_700_000_000_000;
  const stored = JSON.stringify({ value: "state-abc", at: now - 60_000 });
  const ok = await runAuthCallback({
    stored,
    now,
    result: { status: "success", path: ["/share/a"], state: "state-abc" },
  });
  assert.equal(ok.title, "目录已授权");
  assert.equal(ok.result.status, "success");
  assert.equal(ok.session.map.has("fnab:auth-state"), false, "state must be consumed on first read");

  const missing = await runAuthCallback({ now, result: { status: "success", path: ["/x"], state: "state-abc" } });
  assert.equal(missing.title, "授权已失效");
  assert.match(missing.desc, /登录已失效，请重新开始/);
  assert.equal(missing.result.status, "error");
  assert.equal(missing.result.error, "state_mismatch");

  const mismatch = await runAuthCallback({
    stored,
    now,
    result: { status: "success", path: ["/x"], state: "state-other" },
  });
  assert.equal(mismatch.result.error, "state_mismatch");

  const expired = await runAuthCallback({
    stored: JSON.stringify({ value: "state-abc", at: now - 11 * 60 * 1000 }),
    now,
    result: { status: "success", path: ["/x"], state: "state-abc" },
  });
  assert.equal(expired.result.error, "state_mismatch");

  const future = await runAuthCallback({
    stored: JSON.stringify({ value: "state-abc", at: now + 60_000 }),
    now,
    result: { status: "success", path: ["/x"], state: "state-abc" },
  });
  assert.equal(future.result.error, "state_mismatch");

  const blocked = await runAuthCallback({
    storageThrows: true,
    now,
    result: { status: "success", path: ["/x"], state: "state-abc" },
  });
  assert.equal(blocked.title, "授权已失效");
  assert.match(blocked.desc, /登录已失效，请重新开始/);
  assert.equal(blocked.result.error, "state_mismatch");
});

function loadHandleAuthResult() {
  const src = extractFunction(indexHtml, "handleAuthResult");
  return (globals) =>
    new Function(
      "AUTH_STATE_TTL_MS", "sessionStorage", "toast", "state", "saveFiles",
      `${src}\nreturn handleAuthResult;`,
    )(globals.AUTH_STATE_TTL_MS, globals.sessionStorage, globals.toast, globals.state, globals.saveFiles);
}

test("R6-3: index handleAuthResult rejects missing/mismatch/expired/malformed/blocked state and accepts valid or already-consumed same-tab callback", async () => {
  const now = 1_700_000_000_000;
  const RealDate = Date;
  class FakeDate extends RealDate {
    static now() { return now; }
  }
  const originalDate = globalThis.Date;
  globalThis.Date = FakeDate;
  try {
    const make = (rawMap, throws = false) => {
      const toasts = [];
      const apiCalls = [];
      const session = mockStorage({ map: rawMap, throws });
      const handle = loadHandleAuthResult();
      const fn = handle({
        AUTH_STATE_TTL_MS: 600_000,
        sessionStorage: session,
        toast: (m) => toasts.push(m),
        state: {},
        saveFiles: (patch, checkbox, done) => { apiCalls.push(patch); done({ downloadDir: "/d" }); },
      });
      return { fn, toasts, apiCalls, session };
    };
    const flush = () => new Promise((r) => setTimeout(r, 0));

    // Same-tab redirect: auth-callback already consumed the key → empty key is normal.
    const consumed = make({});
    consumed.fn({ status: "success", path: ["/x"], state: "S1" });
    await flush();
    assert.equal(consumed.toasts.some((t) => /登录已失效/.test(t)), false);
    assert.equal(consumed.apiCalls.length, 1);
    assert.equal(consumed.apiCalls[0].downloadDir, "/x");

    // Opener/popup flow: stored state still present and matching.
    const valid = make({ "fnab:auth-state": JSON.stringify({ value: "S1", at: now - 1000 }) });
    valid.fn({ status: "success", path: ["/y"], state: "S1" });
    await flush();
    assert.equal(valid.toasts.some((t) => /登录已失效/.test(t)), false);
    assert.equal(valid.apiCalls.length, 1);
    assert.equal(valid.session.map.has("fnab:auth-state"), false);

    for (const [label, raw, resultState, expectedApi] of [
      ["mismatch", JSON.stringify({ value: "S1", at: now }), "S2", 0],
      ["expired", JSON.stringify({ value: "S1", at: now - 11 * 60 * 1000 }), "S1", 0],
      ["future", JSON.stringify({ value: "S1", at: now + 5000 }), "S1", 0],
      ["empty value", JSON.stringify({ value: "", at: now }), "", 0],
      ["malformed", "{not-json", "S1", 0],
    ]) {
      const bad = make({ "fnab:auth-state": raw });
      bad.fn({ status: "success", path: ["/z"], state: resultState });
      await flush();
      assert.ok(bad.toasts.some((t) => /登录已失效/.test(t)), `${label}: expected failure toast, got ${JSON.stringify(bad.toasts)}`);
      assert.equal(bad.apiCalls.length, expectedApi, `${label}: must not apply the result`);
    }

    // sessionStorage blocked (Block All Cookies): fail closed, never apply.
    const blocked = make({}, true);
    blocked.fn({ status: "success", path: ["/z"], state: "S1" });
    await flush();
    assert.ok(blocked.toasts.some((t) => /登录已失效/.test(t)));
    assert.equal(blocked.apiCalls.length, 0);

    // Callback error result surfaces the same message.
    const cbErr = make({});
    cbErr.fn({ status: "error", error: "state_mismatch" });
    await flush();
    assert.ok(cbErr.toasts.some((t) => /登录已失效，请重新开始/.test(t)));
  } finally {
    globalThis.Date = originalDate;
  }
});

function makeClampViewRuntime({ width, height, fitW, fitH, zoom, panX = 0, panY = 0 }) {
  const src = extractFunction(indexHtml, "clampView");
  const stage = { left: 0, top: 0, right: width, bottom: height, width, height };
  const ctx = {
    view: {
      fitW, fitH, zoom, panX, panY,
      baseX: (width - fitW) / 2,
      baseY: (height - fitH) / 2,
    },
    stage: { getBoundingClientRect: () => stage },
  };
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  const box = () => ({
    left: ctx.view.baseX + ctx.view.panX,
    top: ctx.view.baseY + ctx.view.panY,
    right: ctx.view.baseX + ctx.view.panX + fitW * ctx.view.zoom,
    bottom: ctx.view.baseY + ctx.view.panY + fitH * ctx.view.zoom,
  });
  return { ctx, stage, box };
}

test("R6: clampView uses the real transform-origin: 0 0 edges (vertical pan unlocked, no blank gaps)", () => {
  // Portrait 390×592: the 1280×657 page fits as a 390×200 strip centred at y=196.
  const p = makeClampViewRuntime({ width: 390, height: 592, fitW: 390, fitH: 200, zoom: 2.6 });
  // A pinch centred on the stage asks for panX=-312, panY=-160; it must stick
  // (the old ±(sh-r.height)/2 clamp pinned panY to 0).
  p.ctx.view.panX = -312; p.ctx.view.panY = -160;
  p.ctx.clampView();
  assert.equal(p.ctx.view.panX, -312);
  assert.equal(p.ctx.view.panY, -160);
  let b = p.box();
  assert.ok(b.left <= 0 && b.right >= 390, `zoomed width must cover the stage: ${JSON.stringify(b)}`);
  assert.ok(b.top >= 0 && b.bottom <= 592, `shorter-than-stage height must stay inside the stage: ${JSON.stringify(b)}`);

  // Horizontal bounds with origin 0 0: image covers [0,390] => left ∈ [-624, 0].
  p.ctx.view.panX = 9999; p.ctx.clampView();
  assert.equal(p.ctx.view.panX, 0);
  b = p.box(); assert.equal(b.left, 0); assert.ok(b.right >= 390);
  p.ctx.view.panX = -9999; p.ctx.clampView();
  assert.equal(p.ctx.view.panX, -624);
  b = p.box(); assert.equal(b.right, 390); assert.ok(b.left <= 0);

  // Vertical bounds while shorter than the stage: top stays inside [0,72].
  p.ctx.view.panY = 9999; p.ctx.clampView();
  assert.equal(p.ctx.view.panY, -124);
  b = p.box(); assert.equal(b.top, 72); assert.equal(b.bottom, 592);
  p.ctx.view.panY = -9999; p.ctx.clampView();
  assert.equal(p.ctx.view.panY, -196);
  b = p.box(); assert.equal(b.top, 0); assert.equal(b.bottom, 520);

  // Taller than the stage (zoom 4): top covers the stage => top ∈ [-208, 0].
  p.ctx.view.zoom = 4;
  p.ctx.view.panY = 9999; p.ctx.clampView();
  assert.equal(p.ctx.view.panY, -196);
  b = p.box(); assert.equal(b.top, 0); assert.ok(b.bottom >= 592);
  p.ctx.view.panY = -9999; p.ctx.clampView();
  assert.equal(p.ctx.view.panY, -404);
  b = p.box(); assert.equal(b.bottom, 592); assert.ok(b.top <= 0);

  // Unzoomed portrait: vertical only allowed inside the stage (baseY ± 196), no horizontal pan.
  const u = makeClampViewRuntime({ width: 390, height: 592, fitW: 390, fitH: 200, zoom: 1 });
  u.ctx.view.panY = 9999; u.ctx.clampView();
  assert.equal(u.ctx.view.panY, 196);
  u.ctx.view.panY = -9999; u.ctx.clampView();
  assert.equal(u.ctx.view.panY, -196);
  u.ctx.view.panX = 9999; u.ctx.clampView();
  assert.equal(u.ctx.view.panX, 0);

  // Landscape 844×390: fit 760×390 at baseX=42. At zoom 1.5 (1140×585) the
  // zoomed image must cover the stage on both axes: left ∈ [-296, 0], top ∈ [-195, 0].
  const l = makeClampViewRuntime({ width: 844, height: 390, fitW: 760, fitH: 390, zoom: 1.5 });
  l.ctx.view.panX = 9999; l.ctx.clampView();
  assert.equal(l.ctx.view.panX, -42);
  b = l.box(); assert.equal(b.left, 0); assert.ok(b.right >= 844);
  l.ctx.view.panX = -9999; l.ctx.clampView();
  assert.equal(l.ctx.view.panX, -338);
  b = l.box(); assert.equal(b.right, 844); assert.ok(b.left <= 0);
  l.ctx.view.panY = 9999; l.ctx.clampView();
  assert.equal(l.ctx.view.panY, 0);
  b = l.box(); assert.equal(b.top, 0); assert.ok(b.bottom >= 390);
  l.ctx.view.panY = -9999; l.ctx.clampView();
  assert.equal(l.ctx.view.panY, -195);
  b = l.box(); assert.equal(b.bottom, 390); assert.ok(b.top <= 0);
});

test("R6: two-finger touchpad scroll flushes its tail and the leftover finger never jumps the cursor", () => {
  const rt = makeGestureRuntime({ scale: 3 });
  rt.mouseMode = true;
  const placed = [];
  rt.placeCursor = (x, y) => placed.push([x, y]);
  rt.centerCursor = () => {};
  rt.clampCursor = (x, y) => ({ x, y });
  rt.gestureStart(1, 100, 100, true);
  rt.gestureStart(2, 200, 100, true);
  rt.sent.length = 0;
  rt.gestureMove(1, 100, 80); // mid y = 90, first throttled wheel
  rt.gestureMove(2, 200, 60); // mid y = 70, throttled (same tick)
  const during = rt.sent.filter((e) => e.type === "wheel");
  assert.equal(during.length, 1);
  assert.equal(during[0].dy, 30); // 10px * scale 3
  rt.advance(100);
  rt.gestureEnd(2, 200, 60); // lift one finger; flush remaining 20px
  const flushed = rt.sent.filter((e) => e.type === "wheel");
  assert.equal(flushed.length, 2, "two-finger scroll must flush the last throttled delta");
  assert.equal(Math.abs(flushed[1].dx), 0);
  assert.equal(flushed[1].dy, 60);
  assert.equal(rt.pointers.size, 1);
  assert.ok(rt.drag && rt.drag.mouse === false, "remaining finger must not act as touchpad cursor");
  assert.equal(placed.length, 0, "two-finger scroll must not move the cursor");
  // Remaining finger drag keeps scrolling the page instead of moving the cursor.
  rt.advance(100);
  rt.sent.length = 0;
  rt.gestureMove(1, 100, 50);
  const after = rt.sent.filter((e) => e.type === "wheel");
  assert.equal(after.length, 1, "remaining finger continues vertical wheel scroll");
  assert.equal(after[0].dy, 90);
  assert.equal(placed.length, 0);
});

test("R6: a stale touchpad cursor position is clamped before applying a drag delta", () => {
  const rt = makeGestureRuntime({ scale: 1 });
  rt.mouseMode = true;
  rt.cursorPos = { x: 999, y: 999 }; // e.g. left over from the previous orientation
  const placed = [];
  rt.placeCursor = (x, y) => placed.push([x, y]);
  rt.clampCursor = (x, y) => ({ x: Math.max(2, Math.min(388, x)), y: 50 });
  rt.gestureStart(1, 100, 100, true);
  rt.gestureMove(1, 90, 100); // 10px left
  assert.equal(placed.length, 1);
  assert.equal(placed[0][0], 378, "delta must start from the clamped in-frame anchor, not the stale 999");
  assert.equal(placed[0][1], 50);
});

test("R6: clickAtCursor clamps a stale cursor point into the live frame before clicking", () => {
  const src = extractFunction(indexHtml, "clickAtCursor");
  const sent = [];
  const ctx = {
    cursorPos: { x: 999, y: 999 },
    clampCursor: () => ({ x: 388, y: 200 }),
    remotePoint: (x, y) => ({ x: x / 390, y: y / 243.75, inside: x <= 390 && y <= 243.75 }),
    sendInput: (e) => sent.push(e),
  };
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  ctx.clickAtCursor();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, "click");
  assert.ok(Math.abs(sent[0].x - 388 / 390) < 1e-9);
  assert.equal(ctx.cursorPos.x, 388);
});

test("R6: PointerEvent path blocks native vertical scroll with a non-passive touchmove on the stage", () => {
  // iOS WKWebView can rubber-band the WebView vertically and cancel the
  // pointer stream; the touchmove blocker keeps vertical drags (zoomed and
  // unzoomed) flowing to gestureMove.
  assert.match(indexHtml, /html, body \{[^}]*overscroll-behavior: none/);
  const pointerBlockStart = indexHtml.indexOf("if (window.PointerEvent) {");
  const blockerSnippet = 'stage.addEventListener("touchmove", function (ev) {\n      if (ev.cancelable) ev.preventDefault();\n    }, { passive: false });';
  assert.ok(pointerBlockStart > 0 && indexHtml.includes(blockerSnippet), "touchmove blocker must exist in the PointerEvent path");
  const moveHandler = indexHtml.indexOf('stage.addEventListener("pointermove"', pointerBlockStart);
  assert.match(indexHtml.slice(moveHandler, moveHandler + 180), /ev\.preventDefault\(\)/);
});

test("R6: orientation change releases stale pointers and re-centres the touchpad cursor after relayout", () => {
  const src = extractFunction(indexHtml, "relayoutSoon");
  const calls = [];
  const timers = [];
  const ctx = {
    lastOrientationLandscape: false,
    orientationEpoch: 0,
    mouseMode: true,
    isLandscape: () => true,
    releaseAllPointers: () => calls.push("release"),
    centerCursor: () => calls.push("center"),
    applyOrientationChrome: () => calls.push("chrome"),
    updateViewportBox: () => calls.push("viewport"),
    requestAnimationFrame: (fn) => { calls.push("raf"); return 1; },
    setTimeout: (fn, ms) => { timers.push([fn, ms]); return timers.length; },
  };
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  ctx.relayoutSoon(); // portrait -> landscape
  assert.deepEqual(calls.slice(0, 5), ["release", "chrome", "viewport", "center", "raf"]);
  assert.equal(ctx.orientationEpoch, 1);
  // The deferred 400ms pass runs after iOS settles and re-centres again.
  calls.length = 0;
  const late = timers.find(([, ms]) => ms === 400);
  assert.ok(late, "orientation change should schedule a post-relayout pass");
  late[0]();
  assert.deepEqual(calls, ["viewport", "center"]);

  // A follow-up resize with the same orientation must not keep resetting.
  calls.length = 0;
  ctx.relayoutSoon();
  assert.ok(!calls.includes("release"), "no pointer reset for same-orientation resizes");
  assert.ok(!calls.includes("center"));
  assert.deepEqual(calls.slice(0, 2), ["chrome", "raf"]);

  // The initial orientation must be seeded from the real viewport state, not
  // null: the first event after load must already be able to detect a change.
  assert.match(indexHtml, /var lastOrientationLandscape = isLandscape\(\);/);
  // A rotation that only arrives as a visualViewport resize must still reset
  // the gesture/cursor geometry (dsh D4).
  assert.match(indexHtml, /visualViewport\.addEventListener\("resize", relayoutSoon\)/);
});

test("focus check waits for queued input, never fakes async IME focus, and blurs on non-editable taps", async () => {
  const src = extractFunction(indexHtml, "checkFocusAfterClick");
  const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)); };

  // 1) Synchronous tap focus already set activeElement=#ime: /focus confirms
  //    editable -> keep it, no extra focus/toast/hint.
  let releaseInput;
  const inputDone = new Promise((resolve) => { releaseInput = resolve; });
  let inputFinished = false;
  let apiCalled = false;
  let focusCalls = 0;
  let blurCalls = 0;
  let hintCalls = 0;
  const toasts = [];
  const doc = { activeElement: null };
  const ime = { focus() { focusCalls += 1; doc.activeElement = ime; }, blur() { blurCalls += 1; doc.activeElement = { tagName: "BODY" }; } };
  doc.activeElement = ime;
  const ctx = {
    isUserControl: () => true, inputEpoch: 1, focusTicket: 0, selectedSpace: () => ({ id: 7, control: "user" }),
    inputChain: inputDone.then(() => { inputFinished = true; }),
    api: (url, opts) => {
      assert.equal(inputFinished, true, "/focus must not be queried before the click/move queue drains");
      assert.equal(url, "space/7/focus");
      assert.equal(opts && opts.method, "POST");
      apiCalled = true;
      return Promise.resolve({ editable: true });
    },
    ime,
    document: doc,
    toast: (m) => toasts.push(m),
    hintKeyboardButton: () => { hintCalls += 1; },
    sendInput: () => {},
    setTimeout: (fn) => { fn(); return 0; },
  };
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  ctx.checkFocusAfterClick();
  await Promise.resolve(); await Promise.resolve();
  assert.equal(apiCalled, false, "focus query must wait for inputChain");
  releaseInput();
  await flush();
  assert.equal(apiCalled, true);
  assert.equal(focusCalls, 0, "must not call ime.focus() asynchronously");
  assert.equal(blurCalls, 0);
  assert.equal(hintCalls, 0);
  assert.equal(toasts.length, 0);
  assert.equal(doc.activeElement, ime);

  // 2) No synchronous focus happened: remote is editable -> do NOT fake focus
  //    (that only lights #kbdBtn on iOS); highlight the button and toast.
  const noFocusDoc = { activeElement: { tagName: "BODY" } };
  const noFocusToasts = [];
  let noFocusFocusCalls = 0;
  let noFocusHint = 0;
  const noFocus = {
    isUserControl: () => true, inputEpoch: 1, focusTicket: 0, selectedSpace: () => ({ id: 8, control: "user" }),
    inputChain: Promise.resolve(),
    api: () => Promise.resolve({ editable: true }),
    ime: { focus() { noFocusFocusCalls += 1; }, blur() {} },
    document: noFocusDoc,
    toast: (m) => noFocusToasts.push(m),
    hintKeyboardButton: () => { noFocusHint += 1; },
    sendInput: () => {},
    setTimeout: (fn) => { fn(); return 0; },
  };
  vm.createContext(noFocus);
  vm.runInContext(src, noFocus);
  noFocus.checkFocusAfterClick();
  await flush();
  assert.equal(noFocusFocusCalls, 0, "async focus would light the button without raising the IME");
  assert.equal(noFocusHint, 1);
  assert.equal(noFocusToasts.length, 1);
  assert.match(noFocusToasts[0], /键盘/);

  // 3) Tap landed on a non-editable area: dismiss an open/optimistic keyboard.
  const nonEditDoc = { activeElement: null };
  let nonEditBlur = 0;
  const nonEditIme = { focus() {}, blur() { nonEditBlur += 1; nonEditDoc.activeElement = { tagName: "BODY" }; } };
  nonEditDoc.activeElement = nonEditIme;
  const nonEdit = {
    isUserControl: () => true, inputEpoch: 1, focusTicket: 0, selectedSpace: () => ({ id: 9, control: "user" }),
    inputChain: Promise.resolve(),
    api: () => Promise.resolve({ editable: false }),
    ime: nonEditIme,
    document: nonEditDoc,
    toast: () => {},
    hintKeyboardButton: () => {},
    sendInput: () => {},
    setTimeout: (fn) => { fn(); return 0; },
  };
  vm.createContext(nonEdit);
  vm.runInContext(src, nonEdit);
  nonEdit.checkFocusAfterClick();
  await flush();
  assert.equal(nonEditBlur, 1);
});

test("queued input and delayed focus from an older view are dropped even on return to the same task", async () => {
  const sent = [];
  let finish;
  const ctx = {
    inputEpoch: 1, focusTicket: 0, stateStatus: "ok", paused: false,
    session: { target: "tab1", ready: true, control: "user" }, selectedSpace: () => ({ id: 1 }),
    inputChain: new Promise(resolve => { finish = resolve; }),
    withDeadline: work => work,
    api: async (path, options) => { sent.push([path, JSON.parse(options.body)]); return { ok: true }; },
    document: { hidden: false }, setTimeout: fn => fn(), toast() {},
  };
  vm.createContext(ctx);
  for (const fn of ["frameReady", "isUserControl", "sendInput", "checkFocusAfterClick"]) {
    vm.runInContext(extractFunction(indexHtml, fn), ctx);
  }
  const queued = ctx.sendInput({ type: "click" });
  ctx.checkFocusAfterClick();
  ctx.inputEpoch++;
  finish();
  await queued;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sent, []);
  for (const [property, value] of [["ready", false], ["control", "agent"]]) {
    const old = ctx.session[property];
    ctx.session[property] = value;
    await ctx.sendInput({ type: "key" });
    ctx.session[property] = old;
  }
  ctx.stateStatus = "error";
  await ctx.sendInput({ type: "text" });
  ctx.stateStatus = "ok";
  await ctx.sendInput({ type: "key", key: "Enter" });
  assert.deepEqual(sent, [["space/1/input", { type: "key", key: "Enter", targetId: "tab1" }]]);
});

test("tap hit-test prefetches editable target for synchronous IME focus on pointerup", async () => {
  const src = extractFunction(indexHtml, "probeTapEditable");
  let posted;
  const ctx = {
    session: { target: "tab5" }, isUserControl: () => true, inputEpoch: 1, focusTicket: 0, selectedSpace: () => ({ id: 5, control: "user" }),
    remotePoint: () => ({ x: 0.5, y: 0.25, inside: true }),
    api: (url, opts) => {
      assert.equal(url, "space/5/input");
      posted = JSON.parse(opts.body);
      return Promise.resolve({ ok: true, editable: true });
    },
  };
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  const drag = {};
  ctx.probeTapEditable(drag, 100, 100);
  assert.equal(drag.hit.known, false);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(posted.type, "hitEditable");
  assert.equal(posted.targetId, "tab5");
  assert.equal(posted.x, 0.5);
  assert.equal(posted.y, 0.25);
  assert.equal(drag.hit.known, true);
  assert.equal(drag.hit.editable, true);

  // Out-of-frame taps do not send a probe; non-editable responses are false.
  const noHit = { session: ctx.session, isUserControl: () => true, inputEpoch: 1, focusTicket: 0, selectedSpace: () => ({ id: 5, control: "user" }), remotePoint: () => ({ inside: false }), api: () => { throw new Error("should not call"); } };
  vm.createContext(noHit); vm.runInContext(src, noHit);
  const d2 = {}; noHit.probeTapEditable(d2, 0, 0); assert.equal(d2.hit, undefined);

  const notEdit = { session: ctx.session, isUserControl: () => true, inputEpoch: 1, focusTicket: 0, selectedSpace: () => ({ id: 5, control: "user" }), remotePoint: () => ({ x: 0, y: 0, inside: true }), api: () => Promise.resolve({ ok: true, editable: false }) };
  vm.createContext(notEdit); vm.runInContext(src, notEdit);
  const d3 = {}; notEdit.probeTapEditable(d3, 1, 1);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(d3.hit.known, true); assert.equal(d3.hit.editable, false);
});

test("landscape chrome: stale #ime focus no longer blocks idle hide; enabling touchpad collapses bars; cursor uses GPU transform without filter", () => {
  // chromeBlocked must key off the real IME state, not document.activeElement.
  const src = extractFunction(indexHtml, "chromeBlocked");
  let kb = false;
  const ctx = {
    pointers: new Map(),
    drag: null,
    $: () => ({ classList: { contains: () => false } }),
    document: { activeElement: { id: "ime" } },
    isKeyboardOpen: () => kb,
  };
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  assert.equal(ctx.chromeBlocked(), false, "stale activeElement=ime must not pin landscape bars");
  kb = true;
  assert.equal(ctx.chromeBlocked(), true, "an actually open IME still blocks hiding");
  kb = false;
  ctx.pointers.set(1, {});
  assert.equal(ctx.chromeBlocked(), true);
  ctx.pointers.clear();
  ctx.drag = {};
  assert.equal(ctx.chromeBlocked(), true);
  // Enabling mouse mode in landscape collapses the bars immediately.
  assert.match(indexHtml, /if \(immersive\(\)\) setChromePinned\(false\);/);

  // Cursor painting must use a compositor transform (no left/top, no filter).
  const paintSrc = extractFunction(indexHtml, "paintCursor");
  const style = {};
  const added = [];
  const pctx = {
    cursorFrac: { x: 0.5, y: 0.5 },
    cursorPos: null,
    cursorEl: { style, classList: { add: (c) => added.push(c) } },
    frameRect: () => ({ left: 10, top: 20, width: 200, height: 100 }),
    stageRect: () => ({ left: 0, top: 0 }),
    clampCursor: (x, y) => ({ x, y }),
  };
  vm.createContext(pctx);
  vm.runInContext(paintSrc, pctx);
  pctx.paintCursor();
  assert.equal(style.transform, "translate3d(110px,70px,0)");
  assert.equal(style.webkitTransform, "translate3d(110px,70px,0)");
  assert.equal(style.left, undefined, "must not animate left");
  assert.equal(style.top, undefined, "must not animate top");
  assert.equal(added.includes("on"), true);
  assert.equal((indexHtml.match(/id="cursor"/g) || []).length, 1, "exactly one cursor node");
  const cursorCss = /#cursor \{([^}]*)\}/.exec(indexHtml);
  assert.ok(cursorCss, "#cursor CSS present");
  assert.ok(!/drop-shadow/.test(cursorCss[1]), "no CSS filter drop-shadow on the moving cursor");
  assert.match(cursorCss[1], /will-change: transform/);
  assert.match(cursorCss[1], /backface-visibility: hidden/);
});

test("top chrome: single ownership status and responsive control button, distinct task and tab navigation", () => {
  // The old separate takeover strip and its second 交还 button are gone from
  // DOM, CSS and JS.
  assert.ok(!/takeoverBar/.test(indexHtml), "no stale takeoverBar DOM/CSS/JS references");
  assert.ok(!/barBackBtn/.test(indexHtml), "no stale barBackBtn listener/DOM");
  assert.equal((indexHtml.match(/id="controlBtn"/g) || []).length, 1);
  assert.equal((indexHtml.match(/>交还</g) || []).length, 0, "交还 text is set dynamically on #controlBtn only");
  assert.match(indexHtml, /user \? "你已接管" : "Agent 操作中"/);
  assert.match(indexHtml, /"已暂停调用 · "/);
  assert.match(indexHtml, /aria-label="选择任务空间"/);
  assert.match(indexHtml, /aria-label="网页标签"/);
  const badgeCss = /\.badge \{([^}]*)\}/.exec(indexHtml);
  assert.ok(badgeCss);
  assert.match(badgeCss[1], /white-space: nowrap/);
  assert.match(badgeCss[1], /text-overflow: ellipsis/);
  assert.match(badgeCss[1], /overflow: hidden/);
  assert.doesNotMatch(indexHtml, /id="agentsBar"/, "native picker replaces duplicate chip row");
});

test("keyboard-open layout keeps the full stage size, folds the bars, and does not misdetect rotation", () => {
  const src = [
    extractFunction(indexHtml, "fullForOrient"),
    extractFunction(indexHtml, "keyboardHeight"),
    extractFunction(indexHtml, "isKeyboardOpen"),
    extractFunction(indexHtml, "updateViewportBox"),
  ].join("\n");
  const classes = new Set();
  let layoutCalls = 0;
  const ctx = {
    fullViewport: { P: { w: 0, h: 0 }, L: { w: 0, h: 0 } },
    app: { style: {} },
    positionControl() {},
    layoutFrame: () => { layoutCalls += 1; },
    document: { activeElement: { tagName: "INPUT" }, body: { classList: { toggle: (name, on) => { if (on) classes.add(name); else classes.delete(name); } } } },
    window: { innerWidth: 390, innerHeight: 844, visualViewport: { width: 390, height: 844 } },
  };
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  ctx.updateViewportBox();
  assert.equal(ctx.app.style.height, "844px");
  assert.equal(classes.has("kb-open"), false);
  assert.equal(layoutCalls, 1);

  // Portrait -> landscape WITHOUT a keyboard: the very first frame must not
  // mistake the 844->390 height change for a 454px IME and flash kb-open.
  ctx.window.innerWidth = 844;
  ctx.window.innerHeight = 390;
  ctx.window.visualViewport = { width: 844, height: 390 };
  assert.equal(ctx.isKeyboardOpen(), false, "plain rotation is not an open keyboard");
  ctx.updateViewportBox();
  assert.equal(classes.has("kb-open"), false);
  assert.equal(ctx.app.style.width, "844px");
  assert.equal(ctx.app.style.height, "390px");

  // Back to portrait without keyboard: same rule holds.
  ctx.window.innerWidth = 390;
  ctx.window.innerHeight = 844;
  ctx.window.visualViewport = { width: 390, height: 844 };
  assert.equal(ctx.isKeyboardOpen(), false);
  ctx.updateViewportBox();
  assert.equal(classes.has("kb-open"), false);
  assert.equal(ctx.app.style.height, "844px");

  // A browser page pinch-zoom also shrinks visualViewport.height but sets
  // scale > 1: that must NOT be mistaken for an open IME / kb-open.
  ctx.window.visualViewport = { width: 390, height: 480, scale: 2 };
  assert.equal(ctx.isKeyboardOpen(), false, "page zoom scale must not look like an IME");
  ctx.updateViewportBox();
  assert.equal(classes.has("kb-open"), false);
  assert.equal(ctx.app.style.height, "844px");

  // Portrait + IME: visualViewport shrinks to 390×480 (scale 1); #app stays 390×844.
  ctx.window.visualViewport = { width: 390, height: 480, scale: 1 };
  ctx.updateViewportBox();
  assert.equal(ctx.isKeyboardOpen(), true);
  assert.equal(ctx.app.style.width, "390px");
  assert.equal(ctx.app.style.height, "844px", "keyboard must not miniaturise the remote picture");
  assert.equal(classes.has("kb-open"), true);

  // Landscape + IME: innerHeight also shrunk to 190; cached landscape size
  // 844×390 is used and the stage stays full-height.
  ctx.window.innerWidth = 844;
  ctx.window.innerHeight = 190;
  ctx.window.visualViewport = { width: 844, height: 190 };
  ctx.updateViewportBox();
  assert.equal(ctx.isKeyboardOpen(), true);
  assert.equal(ctx.app.style.width, "844px");
  assert.equal(ctx.app.style.height, "390px");
  assert.equal(classes.has("kb-open"), true);

  // Keyboard closes: back to the real viewport and the bars return.
  ctx.window.innerWidth = 844;
  ctx.window.innerHeight = 390;
  ctx.window.visualViewport = { width: 844, height: 390 };
  ctx.updateViewportBox();
  assert.equal(ctx.isKeyboardOpen(), false);
  assert.equal(ctx.app.style.width, "844px");
  assert.equal(ctx.app.style.height, "390px");
  assert.equal(classes.has("kb-open"), false);

  // Resizing the host window without an active text field is not an IME.
  ctx.document.activeElement = { tagName: "BODY" };
  ctx.window.innerHeight = 580;
  ctx.window.visualViewport = { width: 390, height: 580 };
  ctx.updateViewportBox();
  assert.equal(classes.has("kb-open"), false);
  assert.equal(ctx.app.style.height, "580px");
  ctx.window.innerHeight = 844;

  // Small differences (e.g. URL bar) must not count as an open keyboard.
  ctx.window.innerWidth = 390;
  ctx.window.innerHeight = 844;
  ctx.window.visualViewport = { width: 390, height: 800 };
  ctx.updateViewportBox();
  assert.equal(ctx.isKeyboardOpen(), false);

  // Static structure checks: #ime and #composeBar are outside footer and
  // kb-open rules exist so both stay visible while the IME is open.
  assert.ok(indexHtml.indexOf('<input id="ime"') > indexHtml.indexOf("</footer>"), "#ime must live outside footer");
  assert.ok(indexHtml.indexOf('<div id="composeBar"') > indexHtml.indexOf("</footer>"), "#composeBar must live outside footer");
  assert.match(indexHtml, /body\.kb-open footer/);
  assert.match(indexHtml, /body\.kb-open #topChrome/);
  assert.match(indexHtml, /#ime \{[^}]*position: fixed[^}]*top: 0/);
  assert.match(indexHtml, /#composeBar \{[^}]*position: fixed/);
  // WebKit page-level pinch / double-tap zoom must be blocked on the chrome
  // and globally for multi-touch, so the remote picture cannot be cropped out.
  assert.match(indexHtml, /html, body \{[^}]*touch-action: manipulation/);
  assert.match(indexHtml, /header, footer, #chromeToggle, #toast \{ touch-action: none; \}/);
  assert.match(indexHtml, /#tabs \{[^}]*touch-action: pan-x;/);
  assert.match(indexHtml, /document\.addEventListener\("touchmove", function \(ev\) \{\s*if \(ev\.touches && ev\.touches\.length > 1 && ev\.cancelable\) ev\.preventDefault\(\);/);
});

test("adaptive stream changes tier only on sustained samples, ignoring static polls", () => {
  const ctx = { autoQuality: "balanced" };
  vm.runInNewContext(extractFunction(indexHtml, "adaptStream"), ctx);
  const owner = {};
  for (const [ms, tier] of [[350,"smooth"],[15000,"smooth"],[45,"hd"],[180,"balanced"]]) {
    const before = ctx.autoQuality;
    for (let n = 0; n < 4; n++) ctx.adaptStream(owner, ms);
    assert.equal(ctx.autoQuality, before);
    ctx.adaptStream(owner, ms);
    assert.equal(ctx.autoQuality, tier);
  }
});
