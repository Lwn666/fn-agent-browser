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
  const names = ["gestureStart", "gestureMove", "gestureEnd", "stagePointXY", "releaseAllPointers"];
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
    inertiaToken: 0,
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
  assert.equal(rt.inertiaStopped, 1);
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
      "AUTH_STATE_TTL_MS", "sessionStorage", "toast", "state", "api",
      `${src}\nreturn handleAuthResult;`,
    )(globals.AUTH_STATE_TTL_MS, globals.sessionStorage, globals.toast, globals.state, globals.api);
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
        api: (url) => { apiCalls.push(url); return Promise.resolve({ allowUploads: false, allowDownloads: false, downloadDir: "/d" }); },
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

test("R6: clampView allows vertical pan when the zoomed page is shorter than the stage", () => {
  const src = extractFunction(indexHtml, "clampView");
  const ctx = {
    view: { fitW: 390, fitH: 200, zoom: 2.8, panX: 0, panY: 0 },
    stage: { getBoundingClientRect: () => ({ left: 0, top: 0, right: 390, bottom: 600, width: 390, height: 600 }) },
  };
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  ctx.view.panY = 50;
  ctx.clampView();
  assert.ok(ctx.view.panY > 0, "vertical pan must not be pinned to 0 when the page is shorter than the stage");
  ctx.view.panY = 9999;
  ctx.clampView();
  assert.equal(ctx.view.panY, 20);
  // When the zoomed page is taller than the stage, the usual edge clamp applies.
  ctx.view.zoom = 4; // 200*4 = 800 > 600
  ctx.view.panY = 9999;
  ctx.clampView();
  assert.equal(ctx.view.panY, 100);
  ctx.view.panX = 9999;
  ctx.clampView();
  assert.equal(ctx.view.panX, Math.abs(390 * 4 - 390) / 2);
});
