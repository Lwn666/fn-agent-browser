import test from "node:test";
import assert from "node:assert/strict";
import { createViewer } from "../src/bridge/viewer.mjs";

// Fake CDP hub for viewer.input() unit tests (no browser needed).
function makeViewer({ layout = { clientWidth: 1280, clientHeight: 657 }, focusValue = true } = {}) {
  const calls = [];
  let currentLayout = layout;
  const hub = {
    async send(method, params, sessionId) {
      calls.push({ method, params, sessionId });
      if (method === "Target.attachToTarget") return { sessionId: "S-1" };
      if (method === "Page.getLayoutMetrics") return { cssLayoutViewport: currentLayout };
      if (method === "Runtime.evaluate") return { result: { type: "boolean", value: focusValue } };
      return {};
    },
  };
  const cdp = {
    send: async () => ({}),
    onEvent: () => {},
    forProfile: () => hub,
    profiles: () => [],
    onHubCreated: () => {},
  };
  const space = { id: 1, name: "t", control: "user", profileId: "default", activeTargetId: "T-1", tabs: ["T-1"] };
  const state = { getSpace: (id) => (id === 1 ? space : null) };
  const viewer = createViewer({ cdp, state, isLoopbackAllowed: () => true });
  return { viewer, calls, space, setLayout: (next) => { currentLayout = next; } };
}

test("viewer focusEditable: asks the page to focus the first visible editable and reports focus", async () => {
  const { viewer, calls } = makeViewer({ focusValue: true });
  const res = await viewer.input(1, { type: "focusEditable" });
  assert.deepEqual(res, { ok: true, focused: true });
  const evalCall = calls.find((c) => c.method === "Runtime.evaluate");
  assert.ok(evalCall, "focusEditable must evaluate focus logic in the page");
  assert.equal(evalCall.sessionId, "S-1");
  assert.ok(evalCall.params.expression.includes('querySelectorAll(\'input,textarea,[contenteditable]:not([contenteditable="false"])\')'));
  assert.match(evalCall.params.expression, /document\.activeElement/);
  assert.match(evalCall.params.expression, /el\.focus\(\)/);
  assert.match(evalCall.params.expression, /setSelectionRange\(el\.value\.length, el\.value\.length\)/);
  assert.match(evalCall.params.expression, /scrollIntoView\(\{ block: 'start', inline: 'nearest' \}\)/);
  assert.ok(evalCall.params.expression.includes("!editable(el)"), "non-text inputs (checkbox/hidden) must be skipped");
  assert.equal(evalCall.params.returnByValue, true);

  const noFocus = makeViewer({ focusValue: false });
  assert.deepEqual(await noFocus.viewer.input(1, { type: "focusEditable" }), { ok: true, focused: false });
  assert.equal(noFocus.calls.filter((c) => c.method === "Input.dispatchMouseEvent").length, 0);
});

test("viewer hitEditable: hit-tests the remote element at the tap point for synchronous IME focus", async () => {
  const { viewer, calls } = makeViewer({ focusValue: true });
  const res = await viewer.input(1, { type: "hitEditable", x: 0.25, y: 0.5 });
  assert.deepEqual(res, { ok: true, editable: true });
  const evalCall = calls.find((c) => c.method === "Runtime.evaluate");
  assert.ok(evalCall);
  assert.equal(evalCall.params.returnByValue, true);
  const expr = evalCall.params.expression;
  assert.ok(expr.includes("document.elementFromPoint(320, 328.5)"), "must map normalized point to layout CSS px");
  assert.ok(expr.includes("el.control"), "labels wrapping an editable input count as editable");
  assert.ok(expr.includes("input,textarea,[contenteditable]"));
  assert.ok(expr.includes("['text','search','email','password','tel','url','number']"));

  const no = makeViewer({ focusValue: false });
  assert.deepEqual(await no.viewer.input(1, { type: "hitEditable", x: 0.5, y: 0.5 }), { ok: true, editable: false });
});

test("viewer wheel: dispatches mouseWheel with dx/dy and layout-based coordinates", async () => {
  const { viewer, calls } = makeViewer();
  const res = await viewer.input(1, { type: "wheel", dx: 0, dy: 120 });
  assert.deepEqual(res, { ok: true });
  const w = calls.find((c) => c.method === "Input.dispatchMouseEvent");
  assert.equal(w.params.type, "mouseWheel");
  assert.equal(w.params.x, 640); // layout.width / 2
  assert.equal(w.params.y, 328.5); // layout.height / 2
  assert.equal(w.params.deltaX, 0);
  assert.equal(w.params.deltaY, 120);

  // Explicit normalized coordinates scale by the live layout for both axes.
  await viewer.input(1, { type: "wheel", x: 0.25, y: 0.5, dx: -10, dy: 60 });
  const wheels = calls.filter((c) => c.method === "Input.dispatchMouseEvent");
  assert.equal(wheels.length, 2);
  assert.equal(wheels[1].params.x, 320);
  assert.equal(wheels[1].params.y, 328.5);
  assert.equal(wheels[1].params.deltaX, -10);
  assert.equal(wheels[1].params.deltaY, 60);
  // S-M7: layout metrics are re-read so viewport changes cannot leave stale
  // coordinates behind.
  await viewer.input(1, { type: "wheel", dx: 0, dy: 30 });
  assert.equal(calls.filter((c) => c.method === "Page.getLayoutMetrics").length, 3);
});

test("S-M7: wheel/click coordinates follow a viewport change (no stale layout cache)", async () => {
  const { viewer, calls, setLayout } = makeViewer();
  await viewer.input(1, { type: "wheel", dx: 0, dy: 10 });
  let wheel = calls.find((c) => c.method === "Input.dispatchMouseEvent");
  assert.equal(wheel.params.x, 640);
  assert.equal(wheel.params.y, 328.5);
  setLayout({ clientWidth: 390, clientHeight: 844 });
  await viewer.input(1, { type: "click", x: 0.5, y: 0.5 });
  const mouse = calls.filter((c) => c.method === "Input.dispatchMouseEvent");
  assert.equal(mouse[mouse.length - 1].params.x, 195);
  assert.equal(mouse[mouse.length - 1].params.y, 422);
});

test("S-M2: viewer rejects non-finite coordinates and focusState checks user control", async () => {
  const { viewer, calls, space } = makeViewer();
  for (const event of [
    { type: "click", x: "NaN", y: 0.5 },
    { type: "move", x: 0.5, y: undefined },
    { type: "wheel", x: "nope", y: 0.5, dy: 10 },
    { type: "hitEditable", x: 0.5, y: null },
    { type: "hitEditable", y: 0.5 },
  ]) {
    const res = await viewer.input(1, event);
    assert.equal(res.status, 400, JSON.stringify(event));
  }
  assert.equal(calls.filter((c) => c.method === "Input.dispatchMouseEvent").length, 0);
  const sel = await viewer.selectText(1, { x1: 0.1, y1: "bad", x2: 0.2, y2: 0.2 });
  assert.equal(sel.status, 400);
  const okFocus = await viewer.focusState(1);
  assert.equal(okFocus.editable, true);
  space.control = "agent";
  const blocked = await viewer.focusState(1);
  assert.equal(blocked.status, 409);
});

test("viewer input: rejects control not held by the user", async () => {
  const { viewer, space } = makeViewer();
  space.control = "agent";
  const res = await viewer.input(1, { type: "wheel", dy: 50 });
  assert.equal(res.status, 409);
});
