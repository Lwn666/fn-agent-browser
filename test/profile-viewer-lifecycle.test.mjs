import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { createState } from "../src/bridge/state.mjs";
import { createBindings } from "../src/bridge/bindings.mjs";
import { createProfilePool } from "../src/bridge/profile-pool.mjs";
import { createViewer } from "../src/bridge/viewer.mjs";

const noop = () => {};

function tabFixture(infos) {
  const state = createState({});
  const space = { id: 1, profileId: "default", tabs: ["a", "b"], activeTargetId: "a", control: "user" };
  state.addSpace(space);
  const closed = [];
  const cdp = {
    onEvent: noop, onSdkMessage: noop, onSdkResponse: noop, onSdkSendError: noop,
    async send(method, params) {
      if (method === "Target.getTargets") return { targetInfos: await infos() };
      if (method === "Target.attachToTarget") {
        if (params.targetId !== "b") throw new Error("target gone");
        return { sessionId: "session-b" };
      }
      if (method === "Page.captureScreenshot") return { data: "jpeg-b" };
      if (method === "Target.closeTarget") closed.push(params.targetId);
      return {};
    },
  };
  const bindings = createBindings({ state, cdp });
  const viewer = createViewer({ state, cdp });
  return { state, space, bindings, viewer, closed };
}

test("BUG-04: after the active tab closes, state, frame and input agree without listTabs", async () => {
  const { bindings, viewer } = tabFixture(() => [{ targetId: "b", type: "page" }]);
  const [desc] = await bindings.describeSpaces();
  assert.equal(desc.activeTargetId, "b");
  const frame = await viewer.captureFrame(1);
  assert.equal(frame.targetId, "b", frame.error);
  assert.deepEqual(desc.tabs.map((tab) => tab.active), [true]);
  // The phone can still be showing the last frame of A until the state response arrives.
  assert.equal((await viewer.input(1, { type: "wheel", dy: 1, targetId: "a" })).status, 409);
  assert.equal((await viewer.input(1, { type: "wheel", dy: 1 })).ok, true);
});

test("BUG-04: failed enumeration is not evidence of closure, an empty list is", async () => {
  let failed = true;
  const { bindings, space, viewer } = tabFixture(() => {
    if (failed) throw new Error("temporary");
    return [];
  });
  const [desc] = await bindings.describeSpaces();
  assert.equal(space.activeTargetId, "a");
  assert.deepEqual(space.tabs, ["a", "b"]);
  assert.equal(desc.activeTargetId, "a");
  failed = false;
  await bindings.describeSpaces();
  assert.equal(space.activeTargetId, null);
  assert.equal((await viewer.captureFrame(1)).status, 404);
});

test("BUG-04: a late enumeration cannot discard a concurrently opened tab", async () => {
  const gate = Promise.withResolvers();
  const { bindings, space } = tabFixture(() => gate.promise);
  const polling = bindings.describeSpaces();
  space.tabs.push("new");
  space.activeTargetId = "new";
  gate.resolve([{ targetId: "b", type: "page" }]);
  await polling;
  assert.equal(space.activeTargetId, "new");
  assert.ok(space.tabs.includes("new"));
});

test("BUG-08: closing without listTabs closes popup descendants, not other spaces or iframes", async () => {
  const { bindings, state, closed } = tabFixture(() => [
    { targetId: "nested", type: "page", openerId: "popup" },
    { targetId: "popup", type: "page", openerId: "a" },
    { targetId: "a", type: "page" }, { targetId: "b", type: "page" },
    { targetId: "frame", type: "iframe", openerId: "a" },
    { targetId: "other", type: "page", openerId: "a" },
    { targetId: "unrelated", type: "page" },
  ]);
  state.getSpace(1).control = "agent";
  state.addSpace({ id: 2, profileId: "default", tabs: ["other"], activeTargetId: "other" });
  const result = await bindings.handleEgoCall({ method: "closeTaskSpace", spaceId: 1, args: [] }, {});
  assert.equal(result.ok, true);
  assert.deepEqual(closed.sort(), ["a", "b", "nested", "popup"]);
  assert.ok(state.getSpace(2));
});

for (const restart of [false, true]) {
  test(`BUG-07: apply current download policy on ${restart ? "automatic recovery" : "new profile"} only`, async (t) => {
    const sent = [];
    const pool = createProfilePool({
      launch: async (id) => {
        const readStream = new PassThrough(), writeStream = new PassThrough();
        writeStream.on("data", (chunk) => {
          const msg = JSON.parse(chunk.toString().slice(0, -1));
          if (msg.method === "Browser.setDownloadBehavior") sent.push([id, msg.params]);
          queueMicrotask(() => readStream.write(JSON.stringify({ id: msg.id, result: {} }) + "\0"));
        });
        return { readStream, writeStream, close: noop };
      },
      onRestart: (id) => viewer?.reset(id),
      onHubReady: (id) => viewer?.refreshDownloadPolicy(id),
    });
    t.after(() => pool.close());
    let viewer;
    await pool.ensure("default");
    let allow = true;
    viewer = createViewer({ cdp: pool, state: { spaces: () => [], allowDownloads: () => allow }, downloadDir: () => "/mock/downloads" });
    sent.length = 0;
    const hub = await pool.ensure("other");
    if (restart) {
      allow = false;
      sent.length = 0;
      hub.current.close();
      await hub.ensure(); // join automatic recovery, without another pool.ensure()
      assert.deepEqual(sent, [["other", { behavior: "deny", eventsEnabled: true }]]);
    } else {
      await pool.ensure("other"); // reusing a connection is not a restart
      assert.deepEqual(sent, [["other", { behavior: "allow", downloadPath: "/mock/downloads", eventsEnabled: true }]]);
    }
  });
}
