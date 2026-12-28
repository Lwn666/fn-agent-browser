import test from "node:test";
import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { makeHome, stopBridge } from "./helpers.mjs";
import { createState } from "../src/bridge/state.mjs";
import { createGateway } from "../src/bridge/gateway.mjs";
import { savedAddress, changeLibrary } from "../src/bridge/library.mjs";

test("library isolation, persistent storage, sleep, handback and environment cleanup", async t => {
  const home = await makeHome();
  t.after(() => stopBridge(home));
  const stateFile = join(home, "state.json");
  const state = createState({ stateFile });
  const custom = state.createProfile("private").id;
  const spaces = ["default", custom].map((profileId, id) =>
    ({ profileId, id: id + 1, control: "user", tabs: ["tab"], activeTargetId: "tab" }));
  spaces.forEach(space => state.addSpace(space));
  let sleeping = false;
  const gateway = createGateway({ state, requireAdmin: true, bindings: { describeSpaces: async () => spaces },
    idle: { describe: () => [], sleeping: () => sleeping } });
  const headers = { "x-trim-isadmin": "1", "x-trim-userid": "25", "x-fnab-library": "1" };
  const get = async h => (await gateway.request({ path: "/api/state", headers: h })).body.spaces.map(s => s.libraryScope);
  const scopes = await get(headers);
  assert.notEqual(scopes[0], scopes[1]);
  assert.deepEqual(await get({ "x-trim-isadmin": "1" }), [null, null]);
  const call = (action, fields = {}, h = headers) => gateway.request({ path: "/api/library", method: "POST", headers: h,
    body: { action, scope: scopes[1], spaceId: 2, targetId: "tab", list: "favorites", ...fields } });
  const url = "https://example.org/article?key=private-value#hidden";
  const saved = await call("save", { url, title: "sensitive-title" });
  assert.equal(saved.status, 200);
  assert.equal((await call("read", { spaceId: 1 })).status, 403);
  assert.equal((await call("read", {}, { ...headers, "x-trim-isadmin": "0" })).status, 403);
  assert.equal((await call("read", {}, { ...headers, "x-trim-userid": "26" })).status, 403);
  assert.deepEqual((await call("read", { spaceId: 1, scope: scopes[0] })).body.favorites, []);
  const id = saved.body.favorites[0].id;
  assert.equal((await call("save", { url })).status, 400);
  assert.equal((await call("save", { id, url, name: "文档" })).body.favorites[0].name, "文档");
  await call("visit", { list: "history", url });
  await call("save", { list: "shortcuts", url });
  assert.doesNotMatch(await readFile(stateFile, "utf8"), /private-value|hidden|sensitive-title/);
  assert.equal((await stat(stateFile)).mode & 0o777, 0o600);
  const restored = createState({ stateFile }).library(scopes[1], custom, { action: "read" });
  assert.equal(restored.favorites[0].name, "文档");
  assert.equal(restored.history[0].url, "https://example.org/article");
  assert.equal(restored.shortcuts[0].name, "example.org");
  assert.deepEqual((await call("delete", { id })).body.favorites, []);
  sleeping = true;
  assert.equal((await call("read")).status, 409);
  sleeping = false;
  spaces[1].control = "agent";
  assert.equal((await call("clear", { list: "history" })).status, 409);
  state.deleteProfile(custom);
  assert.doesNotMatch(await readFile(stateFile, "utf8"), /example.org/);
});

test("saved URL policy, history deduplication, bounds and deletion", () => {
  for (const url of ["file:///etc", "javascript:void(0)", "https://me:password@site/", "https://site/login",
    "https://site/%74oken/key", "https://site/reset/abcd", "https://site/abcdefghijklmnopqrst"]) assert.equal(savedAddress(url), null);
  assert.equal(savedAddress("192.168.1.1:8080/docs?a#b"), "http://192.168.1.1:8080/docs");
  let data;
  function change(action, fields) { data = changeLibrary(data, { list: "history", action, ...fields }); }
  for (let i = 0; i <= 200; i++) change("visit", { url: "https://example.org/" + i });
  change("visit", { url: "https://example.org/1?q=a" });
  assert.equal(data.history.length, 200);
  assert.equal(data.history[0].url, "https://example.org/1");
  change("delete", { id: data.history[0].id });
  assert.equal(data.history.length, 199);
  change("clear");
  assert.deepEqual(data.history, []);
});
