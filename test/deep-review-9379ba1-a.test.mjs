import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { createSpace, createState } from "../src/bridge/state.mjs";
import { createBindings } from "../src/bridge/bindings.mjs";
import { createViewer } from "../src/bridge/viewer.mjs";
import { createDisabledStaging, createStaging } from "../src/bridge/staging.mjs";
import { captureSnapshot } from "../src/bridge/snapshot/capture.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------- viewer

function makeViewer({ fetchFails = () => false, navFails = () => false } = {}) {
  const state = createState({ stateFile: null });
  const space = createSpace({ id: 1, name: "s", profileId: "default", profileName: "Default", tabs: ["tabA", "tabB"] });
  space.control = "user";
  state.addSpace(space);
  const sent = [];
  let sessionSeq = 0;
  let eventHandler = null;
  const cdp = {
    onEvent(fn) { eventHandler = fn; },
    async send(method, params, sid) {
      sent.push({ method, params, sid });
      if (method === "Target.attachToTarget") return { sessionId: `s${++sessionSeq}` };
      if (method === "Fetch.enable") {
        const failure = fetchFails();
        if (failure) throw failure instanceof Error ? failure : new Error("synthetic fetch");
      }
      if (method === "Page.getNavigationHistory" && navFails()) throw new Error("session dead");
      if (method === "Page.getNavigationHistory") return { entries: [{}], currentIndex: 0 };
      if (method === "Runtime.evaluate") return { result: { value: "complete" } };
      return {};
    },
  };
  const viewer = createViewer({ state, cdp });
  const count = (method) => sent.filter((s) => s.method === method).length;
  return { viewer, state, space, sent, count, emit: (msg) => eventHandler(msg) };
}

test("N10-C1: Fetch.enable failure keeps and reuses the session, then backs off", async () => {
  let failing = true;
  const { viewer, count } = makeViewer({ fetchFails: () => failing });
  // First two retries are immediate (existing review-1212 behaviour).
  await assert.rejects(viewer.attach("tabA"), /synthetic fetch/);
  await assert.rejects(viewer.attach("tabA"), /synthetic fetch/);
  await assert.rejects(viewer.attach("tabA"), /synthetic fetch/);
  assert.equal(count("Target.attachToTarget"), 1, "must reuse the same session, not attach per poll");
  assert.equal(count("Fetch.enable"), 3);
  assert.equal(count("Target.detachFromTarget"), 0);
  // Third consecutive failure starts the backoff: polls fail locally.
  await assert.rejects(viewer.attach("tabA"), /synthetic fetch/);
  await assert.rejects(viewer.navigate(1, "status").then((r) => { throw new Error(r.error || "ok"); }), /navigation failed/);
  assert.equal(count("Fetch.enable"), 3, "backoff window must not touch CDP");
  assert.equal(count("Target.attachToTarget"), 1);
  // After the backoff the same session retries and can succeed.
  await delay(600);
  failing = false;
  const entry = await viewer.attach("tabA");
  assert.equal(entry.sessionId, "s1");
  assert.equal(count("Target.attachToTarget"), 1);
  assert.equal(count("Fetch.enable"), 4);
});

test("N10-C1: 10 consecutive policy failures forget and detach, allowing a fresh session", async (t) => {
  let failing = true;
  const { viewer, sent, count } = makeViewer({ fetchFails: () => failing });
  t.mock.timers.enable({ apis: ["Date"] });
  try {
    for (let i = 0; i < 10; i++) {
      await assert.rejects(viewer.attach("tabA"), /synthetic fetch/);
      t.mock.timers.tick(20000);
    }
  } finally {
    t.mock.timers.reset();
  }
  assert.equal(count("Fetch.enable"), 10);
  assert.equal(count("Target.attachToTarget"), 1);
  assert.deepEqual(
    sent.filter((s) => s.method === "Target.detachFromTarget").map((s) => s.params.sessionId),
    ["s1"],
    "the exhausted session must be detached exactly once",
  );
  failing = false;
  const entry = await viewer.attach("tabA");
  assert.equal(entry.sessionId, "s2", "a fresh session is attached after the cap");
  assert.equal(count("Target.attachToTarget"), 2);
});

test("P3#5: explicit dead-session Fetch errors forget and detach immediately without backoff", async () => {
  for (const message of ["Session with given id not found.", "Target closed"]) {
    let fetchError = new Error(message);
    const { viewer, sent, count } = makeViewer({ fetchFails: () => fetchError });
    await assert.rejects(viewer.attach("tabA"), new RegExp(message.replace(".", "\\.")));
    assert.equal(count("Fetch.enable"), 1);
    assert.deepEqual(
      sent.filter((s) => s.method === "Target.detachFromTarget").map((s) => s.params.sessionId),
      ["s1"],
      `${message} must immediately forget and detach`,
    );
    fetchError = false;
    const entry = await viewer.attach("tabA");
    assert.equal(entry.sessionId, "s2", `${message} must attach a fresh session immediately`);
    assert.equal(count("Target.attachToTarget"), 2);
  }
});

test("N10-C1: dead-session errors forget+detach; reset/closeTab detach; detached event does not", async () => {
  let navDead = false;
  const { viewer, sent, count, emit } = makeViewer({ navFails: () => navDead });
  await viewer.attach("tabA");
  navDead = true;
  const result = await viewer.navigate(1, "status");
  assert.match(result.error, /session dead/);
  assert.deepEqual(
    sent.filter((s) => s.method === "Target.detachFromTarget").map((s) => s.params.sessionId),
    ["s1"],
  );
  navDead = false;
  const entry = await viewer.attach("tabA");
  assert.equal(entry.sessionId, "s2", "dead session is replaced");
  // Chrome-initiated detach: no second detach is sent.
  emit({ method: "Target.detachedFromTarget", params: { sessionId: "s2" } });
  assert.equal(count("Target.detachFromTarget"), 1);
  // closeTab detaches the closed tab's viewer session.
  await viewer.attach("tabB");
  const closed = await viewer.closeTab(1, "tabB");
  assert.equal(closed.ok, true);
  assert.deepEqual(
    sent.filter((s) => s.method === "Target.detachFromTarget").map((s) => s.params.sessionId),
    ["s1", "s3"],
  );
  // reset detaches everything it forgets.
  await viewer.attach("tabA");
  viewer.reset();
  assert.deepEqual(
    sent.filter((s) => s.method === "Target.detachFromTarget").map((s) => s.params.sessionId),
    ["s1", "s3", "s4"],
  );
});

// -------------------------------------------------------------- bindings

function makeFakeBindings({ allowLoopback = true } = {}) {
  const state = createState({ stateFile: null });
  state.addSpace(createSpace({ id: 1, name: "s", profileId: "default", profileName: "Default", tabs: ["tabA"] }));
  const sent = [];
  const handlers = { sdk: [], response: [] };
  const forwarded = [];
  const cdp = {
    onEvent() {},
    onSdkMessage(fn) { handlers.sdk.push(fn); },
    onSdkSendError() {},
    onSdkResponse(fn) { handlers.response.push(fn); },
    send: async (method, params, sid) => {
      sent.push({ method, params, sid });
      return { targetInfos: [] };
    },
    forwardSdkMessage(raw) { forwarded.push(JSON.parse(raw)); },
    profiles: () => ["default"],
  };
  const bindings = createBindings({ state, cdp, allowLoopback });
  return { bindings, state, sent, handlers, forwarded, cdp };
}

test("N10-A1: Network.enable buffer sizes are clamped like maxPostDataSize", async () => {
  const { bindings, handlers, forwarded } = makeFakeBindings();
  const ctx = { caller: { kind: "local" }, sendToHost() {} };
  await bindings.handleEgoCall({ method: "listTaskSpaces", args: [] }, ctx);
  handlers.sdk[0](JSON.stringify({ method: "Target.attachedToTarget", params: { sessionId: "s", targetInfo: { targetId: "tabA", type: "page" } } }));
  const send = (params) => bindings.handleEgoCall(
    { method: "sendCDPMessage", spaceId: 1, args: [JSON.stringify({ id: 1, method: "Network.enable", sessionId: "s", params })] },
    ctx,
  );
  const MiB = 1024 ** 2;
  const cases = [
    // [input, expected maxResourceBufferSize, expected maxTotalBufferSize]
    [{ maxResourceBufferSize: 2 ** 40, maxTotalBufferSize: 2 ** 40 }, 16 * MiB, 64 * MiB],
    [{ maxResourceBufferSize: 0, maxTotalBufferSize: 0 }, 0, 0],
    [{ maxResourceBufferSize: 1024, maxTotalBufferSize: 2048 }, 1024, 2048],
    [{ maxResourceBufferSize: -1, maxTotalBufferSize: -5 }, 16 * MiB, 64 * MiB],
    [{ maxResourceBufferSize: "1000000", maxTotalBufferSize: 1.5 }, 16 * MiB, 64 * MiB],
    [{}, 16 * MiB, 64 * MiB],
    [{ maxResourceBufferSize: 16 * MiB, maxTotalBufferSize: 64 * MiB }, 16 * MiB, 64 * MiB],
    [{ maxResourceBufferSize: 16 * MiB + 1, maxTotalBufferSize: 64 * MiB + 1 }, 16 * MiB, 64 * MiB],
  ];
  for (const [params, resource, total] of cases) {
    await send(params);
    const got = forwarded.at(-1).params;
    assert.equal(got.maxResourceBufferSize, resource, JSON.stringify(params));
    assert.equal(got.maxTotalBufferSize, total, JSON.stringify(params));
    assert.equal(got.maxPostDataSize, 64 * 1024, "maxPostDataSize logic unchanged");
  }
  // A legal maxPostDataSize still passes through alongside clamped buffers.
  await send({ maxPostDataSize: 1024, maxResourceBufferSize: 2 ** 40 });
  assert.equal(forwarded.at(-1).params.maxPostDataSize, 1024);
  assert.equal(forwarded.at(-1).params.maxResourceBufferSize, 16 * MiB);
  // M1: Chrome 159 treats maxPostDataSize: 0 as unlimited, so 0/negative/
  // invalid/oversized values must clamp to 64 KiB while 1 passes through.
  for (const bad of [0, -1, "1024", 1.5, 64 * 1024 + 1]) {
    await send({ maxPostDataSize: bad, maxResourceBufferSize: 0, maxTotalBufferSize: 0 });
    const got = forwarded.at(-1).params;
    assert.equal(got.maxPostDataSize, 64 * 1024, `maxPostDataSize=${String(bad)}`);
    assert.equal(got.maxResourceBufferSize, 0);
    assert.equal(got.maxTotalBufferSize, 0);
  }
  await send({ maxPostDataSize: 1 });
  assert.equal(forwarded.at(-1).params.maxPostDataSize, 1);
});

test("edge: automationSuppressed clears on both detach paths", async () => {
  const { bindings, handlers } = makeFakeBindings();
  const host = [];
  const ctx = { caller: { kind: "local" }, sendToHost: (m) => host.push(m) };
  await bindings.handleEgoCall({ method: "listTaskSpaces", args: [] }, ctx);
  const attach = () => handlers.sdk[0](JSON.stringify({ method: "Target.attachedToTarget", params: { sessionId: "s", targetInfo: { targetId: "tabA", type: "page" } } }));
  const consoleEvent = () => handlers.sdk[0](JSON.stringify({ method: "Runtime.consoleAPICalled", sessionId: "s", params: {} }));
  const consoleForwarded = () => host.filter((m) => m.type === "cdpEvent" && m.message.includes("consoleAPICalled")).length;
  const suppress = () => bindings.handleEgoCall(
    { method: "sendCDPMessage", spaceId: 1, args: [JSON.stringify({ id: 1, method: "egoAutomated.enable", sessionId: "s", params: {} })] },
    ctx,
  );

  attach();
  await suppress();
  consoleEvent();
  assert.equal(consoleForwarded(), 0, "suppressed while attached");
  // Path 1: Target.detachedFromTarget event.
  handlers.sdk[0](JSON.stringify({ method: "Target.detachedFromTarget", params: { sessionId: "s" } }));
  attach();
  consoleEvent();
  assert.equal(consoleForwarded(), 1, "suppression cleared by detachedFromTarget event");

  await suppress();
  consoleEvent();
  assert.equal(consoleForwarded(), 1, "suppressed again after re-enable");
  // Path 2: SDK Target.detachFromTarget response.
  handlers.response[0]({ method: "Target.detachFromTarget", params: { sessionId: "s" } }, { result: {} });
  attach();
  consoleEvent();
  assert.equal(consoleForwarded(), 2, "suppression cleared by SDK detach response");
});

test("edge: refreshNetworkPolicy returns false instead of rejecting; clearRoutes stays quiet", async () => {
  let explode = false;
  const { bindings, handlers } = makeFakeBindings({ allowLoopback: () => { if (explode) throw new Error("boom"); return true; } });
  const ctx = { caller: { kind: "local" }, sendToHost() {} };
  await bindings.handleEgoCall({ method: "listTaskSpaces", args: [] }, ctx);
  handlers.sdk[0](JSON.stringify({ method: "Target.attachedToTarget", params: { sessionId: "s", targetInfo: { targetId: "tabA", type: "page" } } }));
  explode = true;
  assert.equal(await bindings.refreshNetworkPolicy(), false);
  const cleared = await bindings.handleEgoCall({ method: "clearRoutes", spaceId: 1, args: [] }, ctx);
  assert.equal(cleared.ok, true);
  // Let any fire-and-forget refresh settle; an unhandled rejection would
  // fail this test file under node --test.
  await delay(20);
});

// ------------------------------------------------------------------ main

test("N10-A2: token revocation cleans up default/profile-less tokens, closes only non-default profiles", async () => {
  const main = await readFile(path.join(root, "src/bridge/main.mjs"), "utf8");
  const callback = /onTokenRevoked: (async \(token\) => \{[\s\S]*?\n        \}),/.exec(main)[1];
  for (const profileId of ["default", undefined, "p1"]) {
    const calls = [];
    const state = {
      profileTokenBound: () => false,
      spaces: () => [],
    };
    const onTokenRevoked = runInNewContext(callback, {
      state,
      cdp: { remove: async (id) => calls.push(["remove", id]) },
      staging: { revoke: async (key) => calls.push(["revoke", key]) },
      bindingsRef: { cleanupSpacesForCaller: async (key) => calls.push(["cleanup", key]) },
      bridge: { forgetCaller: (key) => calls.push(["forget", key]) },
    });
    await onTokenRevoked({ id: "t1", profileId });
    assert.deepEqual(calls.filter(([name]) => name !== "remove"), [
      ["forget", "token:t1"],
      ["revoke", "token:t1"],
      ["cleanup", "token:t1"],
    ], `cleanup must run for profileId=${profileId}`);
    assert.deepEqual(
      calls.filter(([name]) => name === "remove"),
      profileId === "p1" ? [["remove", "p1"]] : [],
      `profile close only for non-default (profileId=${profileId})`,
    );
  }
  // A still-bound or still-occupied non-default profile is not closed.
  for (const state of [
    { profileTokenBound: () => true, spaces: () => [] },
    { profileTokenBound: () => false, spaces: () => [{ profileId: "p1" }] },
  ]) {
    const removed = [];
    const onTokenRevoked = runInNewContext(callback, {
      state,
      cdp: { remove: async (id) => removed.push(id) },
      staging: { revoke: async () => {} },
      bindingsRef: { cleanupSpacesForCaller: async () => {} },
      bridge: { forgetCaller() {} },
    });
    await onTokenRevoked({ id: "t2", profileId: "p1" });
    assert.deepEqual(removed, []);
  }
});

test("I-A5: main degrades to disabled staging instead of failing startup", async () => {
  const main = await readFile(path.join(root, "src/bridge/main.mjs"), "utf8");
  assert.match(main, /staging = createDisabledStaging\(error\)/);
  assert.match(main, /\[staging\] upload staging unavailable, uploads disabled/);
  assert.match(main, /Promise\.resolve\(bindings\.refreshNetworkPolicy\(\)\)\.catch/);
});

// --------------------------------------------------------------- staging

function fakeSocket() {
  return Object.assign(new EventEmitter(), {
    write() {},
    end(message) { this.error = JSON.parse(message).message; },
    destroy() { this.emit("close"); },
  });
}

// Root ignores chmod, so force rm() to fail with an over-deep tree instead.
const SEGMENT = "a".repeat(200);
async function makeDeep(dir) {
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    for (let i = 0; i < 30; i++) {
      await mkdir(SEGMENT);
      process.chdir(SEGMENT);
    }
    await writeFile("leaf", "x");
  } finally {
    process.chdir(cwd);
  }
}
async function removeDeep(dir) {
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    for (let i = 0; i < 30; i++) process.chdir(SEGMENT);
    await rm("leaf", { force: true });
    for (let i = 0; i < 30; i++) {
      process.chdir("..");
      await rm(SEGMENT, { recursive: true, force: true });
    }
  } finally {
    process.chdir(cwd);
  }
}

test("I-A5: disabled staging explains the outage; unsafe staging points at docs/QA.md", async (t) => {
  const disabled = createDisabledStaging(new Error("unsafe CLI staging directory"));
  await assert.rejects(disabled.snapshot("/x", {}, 11), /upload unavailable.*docs\/QA\.md/);
  const socket = fakeSocket();
  const stage = disabled(socket, { kind: "local", uid: 11 });
  await stage.receive({ type: "stage", name: "f", size: 1 });
  assert.match(socket.error, /upload unavailable.*docs\/QA\.md/);
  assert.equal(stage.take(), null);
  await disabled.revoke(11);
  await disabled.policyChanged();
  await disabled.stop();

  const home = await mkdtemp(path.join(os.tmpdir(), "fnb-stage-unsafe-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bad = path.join(home, "cli-staging");
  await mkdir(bad);
  // A restrictive umask would otherwise turn the unsafe fixture into a private directory.
  await chmod(bad, 0o755);
  await assert.rejects(createStaging(bad, () => true), /unsafe CLI staging directory.*docs\/QA\.md/);
});

test("I-A5 edge: stop() rejects new snapshot/receive leases", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "fnb-stage-stop-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const staging = await createStaging(path.join(home, "stage"), () => true);
  const source = path.join(home, "source");
  await writeFile(source, "x");
  const checked = { expected: source, stat: await stat(source, { bigint: true }) };
  await staging.stop();
  await assert.rejects(staging.snapshot(source, checked, 11), /staging stopped/);
  const socket = fakeSocket();
  await staging(socket, { kind: "local", uid: 11 }).receive({ type: "stage", name: "f", size: 1 });
  assert.match(socket.error, /staging stopped/);
});

test("I-A5 edge: failed CLI cleanup is retryable and holds quota until rm succeeds", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "fnb-stage-retry-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const staging = await createStaging(path.join(home, "stage"), () => true, { maxBytes: 1 });
  const start = async () => {
    const socket = fakeSocket();
    const stage = staging(socket, { kind: "local", uid: 11 });
    await stage.receive({ type: "stage", name: "fixture", size: 1 });
    return { stage, socket };
  };
  const first = await start();
  await first.stage.receive({ type: "stageChunk", data: "YQ==" });
  const file = first.stage.take();
  assert.ok(file);
  await makeDeep(path.dirname(file));
  await assert.rejects(staging.revoke(11), /cleanup incomplete/);
  // Quota is still held while the directory exists.
  assert.match((await start()).socket.error, /capacity/);
  await removeDeep(path.dirname(file));
  await staging.revoke(11);
  assert.deepEqual(await readdir(path.join(home, "stage")), []);
  // Quota released after the successful retry.
  const again = await start();
  assert.equal(again.socket.error, undefined);
  await again.stage.receive({ type: "stageChunk", data: "YQ==" });
  await staging.stop();
});

test("I-A5 edge: failed snapshot cancel is retryable and holds quota until rm succeeds", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "fnb-snap-retry-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const staging = await createStaging(path.join(home, "stage"), () => true, { maxBytes: 1 });
  const source = path.join(home, "source");
  await writeFile(source, "x");
  const checked = { expected: source, stat: await stat(source, { bigint: true }) };
  const copy = await staging.snapshot(source, checked, 11);
  await makeDeep(path.dirname(copy.file));
  await assert.rejects(copy.cancel());
  await assert.rejects(staging.snapshot(source, checked, 11), /capacity/);
  await removeDeep(path.dirname(copy.file));
  await copy.cancel();
  const again = await staging.snapshot(source, checked, 11);
  await again.cancel();
  await staging.stop();
  assert.deepEqual(await readdir(path.join(home, "stage")), []);
});

// -------------------------------------------------------------- snapshot

function makeSnapshotCdp(domSnapshot) {
  const sent = [];
  return {
    sent,
    async send(method, params, sid, timeoutMs) {
      sent.push({ method, params, sid, timeoutMs });
      switch (method) {
        case "Target.attachToTarget": return { sessionId: "s1" };
        case "Page.getFrameTree": return { frameTree: { frame: { id: "main" } } };
        case "Target.getTargets": return { targetInfos: [] };
        case "Accessibility.getFullAXTree":
          return {
            nodes: [
              { nodeId: "1", role: { value: "RootWebArea" }, name: { value: "" }, childIds: ["2"] },
              { nodeId: "2", parentId: "1", role: { value: "button" }, name: { value: "Go" }, backendDOMNodeId: 42, childIds: [] },
            ],
          };
        case "DOMSnapshot.captureSnapshot": return domSnapshot();
        default: return {};
      }
    },
  };
}

async function withOffscreenEnv(value, fn) {
  const previous = process.env.FNAB_OFFSCREEN_TIMEOUT_MS;
  if (value === undefined) delete process.env.FNAB_OFFSCREEN_TIMEOUT_MS;
  else process.env.FNAB_OFFSCREEN_TIMEOUT_MS = value;
  // Keep the event loop alive while markOffscreen's intentionally unref'd
  // timeout timer runs; otherwise Node 22 cancels the test before it fires.
  const keepAlive = setTimeout(() => {}, 10000);
  try {
    return await fn();
  } finally {
    clearTimeout(keepAlive);
    if (previous === undefined) delete process.env.FNAB_OFFSCREEN_TIMEOUT_MS;
    else process.env.FNAB_OFFSCREEN_TIMEOUT_MS = previous;
  }
}

test("I-B4: offscreen marking has a timeout budget and never blocks the AX tree", async () => {
  await withOffscreenEnv("50", async () => {
    const cdp = makeSnapshotCdp(() => new Promise(() => {})); // wedged
    const started = Date.now();
    const result = await captureSnapshot({ cdp, targetId: "tabA", options: {} });
    assert.ok(Date.now() - started < 2000, "snapshot must not wait on DOMSnapshot");
    assert.match(result.content, /button "Go"/);
    assert.doesNotMatch(result.content, /offscreen/);
    const call = cdp.sent.find((s) => s.method === "DOMSnapshot.captureSnapshot");
    assert.equal(call.timeoutMs, 50, "short timeout is passed to CDP");
  });
  // Default budget is 500ms.
  await withOffscreenEnv(undefined, async () => {
    const cdp = makeSnapshotCdp(() => { throw new Error("no DOMSnapshot"); });
    const result = await captureSnapshot({ cdp, targetId: "tabA", options: {} });
    assert.match(result.content, /button "Go"/);
    assert.equal(cdp.sent.find((s) => s.method === "DOMSnapshot.captureSnapshot").timeoutMs, 500);
  });
  // 0 skips marking entirely; oversized values clamp to 5000.
  await withOffscreenEnv("0", async () => {
    const cdp = makeSnapshotCdp(() => { throw new Error("must not be called"); });
    const result = await captureSnapshot({ cdp, targetId: "tabA", options: {} });
    assert.match(result.content, /button "Go"/);
    assert.equal(cdp.sent.some((s) => s.method === "DOMSnapshot.captureSnapshot"), false);
  });
  await withOffscreenEnv("999999", async () => {
    const cdp = makeSnapshotCdp(() => { throw new Error("no DOMSnapshot"); });
    await captureSnapshot({ cdp, targetId: "tabA", options: {} });
    assert.equal(cdp.sent.find((s) => s.method === "DOMSnapshot.captureSnapshot").timeoutMs, 5000);
  });
});

test("I-B4: malformed layout backendNodeId cannot mislabel nodes offscreen", async () => {
  await withOffscreenEnv(undefined, async () => {
    const farOutside = {
      documents: [{
        nodes: { backendNodeId: [undefined] },
        layout: { nodeIndex: [0], bounds: [[-100000, 0, 10, 10]] },
        contentWidth: 1000,
        contentHeight: 800,
      }],
    };
    const cdp = makeSnapshotCdp(() => farOutside);
    const result = await captureSnapshot({ cdp, targetId: "tabA", options: {} });
    assert.doesNotMatch(result.content, /offscreen/, "undefined backendNodeId must not match the root");
    // P3#8: 0 and negative backendNodeIds are invalid in CDP and must be ignored.
    for (const badId of [0, -1]) {
      const baseCdp = makeSnapshotCdp(() => ({
        documents: [{
          nodes: { backendNodeId: [badId] },
          layout: { nodeIndex: [0], bounds: [[-100000, 0, 10, 10]] },
          contentWidth: 1000,
          contentHeight: 800,
        }],
      }));
      const badCdp = {
        sent: baseCdp.sent,
        async send(method, params, sid, timeoutMs) {
          if (method === "Accessibility.getFullAXTree") {
            return {
              nodes: [
                { nodeId: "1", role: { value: "RootWebArea" }, name: { value: "" }, childIds: ["2"] },
                { nodeId: "2", parentId: "1", role: { value: "button" }, name: { value: "Go" }, backendDOMNodeId: badId, childIds: [] },
              ],
            };
          }
          return baseCdp.send(method, params, sid, timeoutMs);
        },
      };
      const badResult = await captureSnapshot({ cdp: badCdp, targetId: "tabA", options: {} });
      assert.doesNotMatch(badResult.content, /offscreen/, `backendNodeId=${badId} must not be marked offscreen`);
    }
    // A well-formed far-outside node is still marked.
    const marked = {
      documents: [{
        nodes: { backendNodeId: [42] },
        layout: { nodeIndex: [0], bounds: [[-100000, 0, 10, 10]] },
        contentWidth: 1000,
        contentHeight: 800,
      }],
    };
    const cdp2 = makeSnapshotCdp(() => marked);
    const result2 = await captureSnapshot({ cdp: cdp2, targetId: "tabA", options: {} });
    assert.match(result2.content, /offscreen: possibly hidden/);
  });
});

// --------------------------------------------------------------- gateway

test("B-I4: gateway socket is created with mode 0660", async (t) => {
  const { createGateway } = await import("../src/bridge/gateway.mjs");
  const dir = await mkdtemp(path.join(os.tmpdir(), "fnb-gw-mode-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const state = createState({ stateFile: null });
  const gateway = createGateway({ state, bindings: {}, viewer: {}, requireAdmin: false });
  const socketPath = path.join(dir, "gateway.sock");
  const warnings = [];
  const originalWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk, ...rest) => { warnings.push(String(chunk)); return true; };
  try {
    await gateway.listen({ socket: socketPath });
  } finally {
    process.stderr.write = originalWrite;
  }
  t.after(() => gateway.close());
  assert.equal((await stat(socketPath)).mode & 0o777, 0o660);
  assert.deepEqual(warnings.filter((w) => w.includes("[gateway]")), []);
});
