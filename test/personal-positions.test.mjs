import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createState } from "../src/bridge/state.mjs";
import { createGateway } from "../src/bridge/gateway.mjs";

async function setup(t, { requireAdmin = false } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fnab-positions-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, "state.json");
  const state = createState({ stateFile });
  const spaces = new Map();
  const urls = new Map();
  const calls = [];
  const addSpace = (id, browserUid, tabs, active = tabs[0]) => {
    const space = { id, browserUid, control: "user", activeTargetId: active, tabs: [...tabs] };
    spaces.set(id, space);
    urls.set(id, new Map(tabs.map((tid) => [tid, `https://example.invalid/docs/${tid}`])));
    state.addSpace(space);
    return space;
  };
  const bindings = {
    async describeSpaces() {
      return [...spaces.values()].map((s) => ({
        id: s.id,
        activeTargetId: s.activeTargetId,
        tabs: s.tabs.map((tid) => ({ targetId: tid, url: urls.get(s.id).get(tid) || "about:blank" })),
      }));
    },
  };
  const viewer = {
    async activateTab(id, targetId) {
      const s = spaces.get(Number(id));
      if (!s || !s.tabs.includes(targetId)) return { error: "tab not in task space", status: 404 };
      s.activeTargetId = targetId;
      return { ok: true };
    },
    async closeTab(id, targetId) {
      const s = spaces.get(Number(id));
      if (!s || !s.tabs.includes(targetId)) return { error: "tab not in task space", status: 404 };
      const i = s.tabs.indexOf(targetId);
      s.tabs.splice(i, 1);
      if (s.activeTargetId === targetId) s.activeTargetId = s.tabs[i] || s.tabs.at(-1) || null;
      return { ok: true };
    },
    async navigate(id, action, body) {
      const s = spaces.get(Number(id));
      if (!s) return { error: "space not found", status: 404 };
      if (action === "goto") {
        if (body.targetId !== s.activeTargetId) return { error: "stale", status: 409 };
        urls.get(s.id).set(s.activeTargetId, body.url);
        return { ok: true };
      }
      if (action === "new") {
        const tid = `new-${s.tabs.length + 1}-${calls.length}`;
        s.tabs.push(tid);
        urls.get(s.id).set(tid, "about:blank");
        s.activeTargetId = tid;
        return { ok: true };
      }
      return { ok: true };
    },
    async getPosition(id, targetId) {
      const s = spaces.get(Number(id));
      const tid = targetId || s?.activeTargetId;
      if (!s || !tid || !s.tabs.includes(tid)) return { error: "tab not in task space", status: 404 };
      return { targetId: tid, scrollX: 0, scrollY: 0, url: urls.get(s.id).get(tid) || "" };
    },
    async setPosition() {
      return { ok: true };
    },
    async input() {
      calls.push("input");
      return { ok: true };
    },
    async focusState() { return { editable: false }; },
    async selectText() { return { ok: true, text: "" }; },
  };
  const gateway = createGateway({ state, bindings, viewer, requireAdmin, wwwDir: path.resolve("web") });
  const headersFor = (uid) => (requireAdmin ? { "x-trim-userid": String(uid), "x-trim-isadmin": "false" } : {});
  const post = (spaceId, action, body, uid = 1001) => gateway.request({
    method: "POST",
    path: `/api/space/${spaceId}/${action}`,
    body,
    headers: { "content-type": "application/json", ...headersFor(uid) },
  });
  const get = (spaceId, action, uid = 1001) => gateway.request({
    method: "GET", path: `/api/space/${spaceId}/${action}`, headers: headersFor(uid),
  });
  const saved = (uid) => createState({ stateFile }).getBrowseSession(uid);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 25));
  return { dir, stateFile, state, spaces, urls, calls, addSpace, gateway, post, get, saved, settle, bindings, viewer };
}

test("personal position: saving B after switching preserves A, active tab and disk state", async (t) => {
  const h = await setup(t);
  const uid = 0;
  h.addSpace(1, uid, ["A", "B"], "A");
  let r = await h.post(1, "position", { targetId: "A", scrollX: 5, scrollY: 321 }, uid);
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  let s = h.saved(uid);
  assert.deepEqual(s.tabs.map((x) => [x.scrollX, x.scrollY]), [[5, 321], [0, 0]]);
  assert.equal(s.activeIndex, 0);

  r = await h.post(1, "activate-tab", { targetId: "B" }, uid);
  assert.equal(r.status, 200);
  await h.settle();
  s = h.saved(uid);
  assert.equal(s.activeIndex, 1);
  assert.deepEqual(s.tabs.map((x) => x.scrollY), [321, 0], "switch must not zero the other tab");

  r = await h.post(1, "position", { targetId: "B", scrollX: 2, scrollY: 654 }, uid);
  assert.equal(r.status, 200);
  s = h.saved(uid);
  assert.deepEqual(s.tabs.map((x) => [x.scrollX, x.scrollY]), [[5, 321], [2, 654]]);
  assert.equal(s.activeIndex, 1, "B must remain active");
  assert.deepEqual(h.calls, [], "position saving must not send remote input");
});

test("personal position: reorder, close, same-URL tabs and late acknowledgements", async (t) => {
  const h = await setup(t);
  const uid = 0;
  const sp = h.addSpace(1, uid, ["A", "B", "C"], "A");
  const same = "https://example.invalid/docs/same";
  h.urls.get(1).set("A", same);
  h.urls.get(1).set("B", same);
  for (const [tid, y] of [["A", 11], ["B", 22], ["C", 33]]) {
    assert.equal((await h.post(1, "position", { targetId: tid, scrollX: 1, scrollY: y }, uid)).status, 200);
  }
  // Reorder in space state (same target ids, different order).
  sp.tabs = ["C", "A", "B"];
  sp.activeTargetId = "A";
  assert.equal((await h.post(1, "activate-tab", { targetId: "A" }, uid)).status, 200);
  await h.settle();
  let s = h.saved(uid);
  assert.deepEqual(s.tabs.map((x) => x.scrollY), [33, 11, 22], "positions follow target identity, not index or URL");
  assert.equal(s.activeIndex, 1);

  // Close B (same URL as A): A must keep 11, C keep 33.
  assert.equal((await h.post(1, "close-tab", { targetId: "B" }, uid)).status, 200);
  await h.settle();
  s = h.saved(uid);
  assert.deepEqual(s.tabs.map((x) => [x.scrollX, x.scrollY]), [[1, 33], [1, 11]]);
  assert.equal(s.activeIndex, 1);

  // Late ack for closed B must be ignored, and late ack for A while C is active
  // must update A only without clearing C.
  assert.equal((await h.post(1, "position", { targetId: "B", scrollX: 9, scrollY: 999 }, uid)).status, 200);
  s = h.saved(uid);
  assert.deepEqual(s.tabs.map((x) => x.scrollY), [33, 11]);
  assert.equal((await h.post(1, "activate-tab", { targetId: "C" }, uid)).status, 200);
  await h.settle();
  assert.equal((await h.post(1, "position", { targetId: "A", scrollX: 3, scrollY: 77 }, uid)).status, 200);
  s = h.saved(uid);
  assert.deepEqual(s.tabs.map((x) => [x.scrollX, x.scrollY]), [[1, 33], [3, 77]]);
  assert.equal(s.activeIndex, 0, "late ack must not change active tab");
});

test("personal position: navigation resets old page position and ignores stale URL acknowledgements", async (t) => {
  const h = await setup(t);
  const uid = 0;
  h.addSpace(1, uid, ["A", "B"], "A");
  await h.post(1, "position", { targetId: "A", scrollX: 0, scrollY: 321 }, uid);
  await h.post(1, "activate-tab", { targetId: "B" }, uid);
  await h.post(1, "position", { targetId: "B", scrollX: 0, scrollY: 654 }, uid);
  await h.settle();
  assert.equal((await h.post(1, "activate-tab", { targetId: "A" }, uid)).status, 200);
  await h.settle();
  const next = "https://example.invalid/docs/next";
  assert.equal((await h.post(1, "nav", { action: "goto", targetId: "A", url: next }, uid)).status, 200);
  await h.settle();
  let s = h.saved(uid);
  assert.deepEqual(s.tabs.map((x) => [x.url, x.scrollY]), [[next, 0], ["https://example.invalid/docs/B", 654]]);

  // Late ack captured on the old page URL must not attach 321 to the new page.
  assert.equal((await h.post(1, "position", { targetId: "A", scrollX: 0, scrollY: 321, url: "https://example.invalid/docs/A" }, uid)).status, 200);
  s = h.saved(uid);
  assert.deepEqual(s.tabs.map((x) => x.scrollY), [0, 654]);

  // Fresh ack for the new page URL is accepted.
  assert.equal((await h.post(1, "position", { targetId: "A", scrollX: 0, scrollY: 88, url: next }, uid)).status, 200);
  s = h.saved(uid);
  assert.deepEqual(s.tabs.map((x) => x.scrollY), [88, 654]);
});

test("personal position: sensitive pages are not persisted and cross-space saves stay isolated", async (t) => {
  const h = await setup(t, { requireAdmin: true });
  h.addSpace(1, 1001, ["A", "B"], "A");
  h.addSpace(2, 1002, ["X", "Y"], "X");
  await h.post(1, "position", { targetId: "A", scrollX: 0, scrollY: 321 }, 1001);
  const sensitive = "https://example.invalid/login?token=secret123";
  h.urls.get(1).set("B", sensitive);
  assert.equal((await h.post(1, "activate-tab", { targetId: "B" }, 1001)).status, 200);
  await h.settle();
  let s1 = h.saved(1001);
  assert.deepEqual(s1.tabs.map((x) => [x.url, x.scrollY]), [["https://example.invalid/docs/A", 321], ["about:blank", 0]]);
  assert.equal(s1.skippedSensitive, 1);
  const raw = await readFile(h.stateFile, "utf8");
  assert.ok(!raw.includes("token=secret123") && !raw.includes("/login"), "sensitive URL must not reach disk");
  assert.equal((await h.post(1, "position", { targetId: "B", scrollX: 0, scrollY: 444 }, 1001)).status, 200);
  s1 = h.saved(1001);
  assert.deepEqual(s1.tabs.map((x) => x.scrollY), [321, 0]);

  assert.equal((await h.post(2, "position", { targetId: "X", scrollX: 0, scrollY: 77 }, 1002)).status, 200);
  const s2 = h.saved(1002);
  assert.deepEqual(s2.tabs.map((x) => x.scrollY), [77, 0]);
  assert.deepEqual(h.saved(1001).tabs.map((x) => x.scrollY), [321, 0], "other user's space untouched");
  const denied = await h.post(1, "position", { targetId: "A", scrollX: 0, scrollY: 999 }, 1002);
  assert.equal(denied.status, 404);
  assert.deepEqual(h.saved(1001).tabs.map((x) => x.scrollY), [321, 0]);
});

test("personal position: restored session positions survive tab activation before restore ack", async (t) => {
  const h = await setup(t);
  const uid = 0;
  const restoredSpace = { id: 9, browserUid: uid, control: "user", activeTargetId: "N1", tabs: ["N1", "N2"] };
  h.spaces.set(9, restoredSpace);
  h.urls.set(9, new Map([["N1", "https://example.invalid/docs/N1"], ["N2", "https://example.invalid/docs/N2"]]));
  h.state.addSpace(restoredSpace);
  h.bindings.browse = async () => ({
    space: restoredSpace,
    restored: true,
    skippedSensitive: 0,
    positions: { N1: { scrollX: 0, scrollY: 321 }, N2: { scrollX: 0, scrollY: 654 } },
  });
  const opened = await h.gateway.request({ method: "POST", path: "/api/browse", body: {}, headers: { "x-fnab-browse": "1" } });
  assert.equal(opened.status, 200);
  assert.equal(opened.body.spaceId, 9);
  assert.equal((await h.post(9, "activate-tab", { targetId: "N2" }, uid)).status, 200);
  await h.settle();
  const s = h.saved(uid);
  assert.deepEqual(s.tabs.map((x) => x.scrollY), [321, 654], "restored positions must not be cleared by tab switch");
  assert.equal(s.activeIndex, 1);
});
