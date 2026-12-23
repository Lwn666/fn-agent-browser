import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { UA_PRESETS, uaOverrideParams, uaPresetList, isKnownUaProfile } from "../src/shared/ua.mjs";
import { createState } from "../src/bridge/state.mjs";
import { createBindings } from "../src/bridge/bindings.mjs";

test("UA presets cover desktop, Android, iOS and auto with valid overrides", () => {
  for (const id of ["auto", "desktop", "macos", "linux", "android", "mobile", "ios", "ipad"]) {
    assert.equal(isKnownUaProfile(id), true, id);
  }
  assert.ok(UA_PRESETS.length >= 7);
  assert.equal(uaOverrideParams("auto").userAgent, "");
  assert.match(uaOverrideParams("desktop").userAgent, /Windows NT 10\.0/);
  assert.match(uaOverrideParams("android").userAgent, /Android 14/);
  assert.match(uaOverrideParams("ios").userAgent, /iPhone; CPU iPhone OS 18_0/);
  assert.equal(uaOverrideParams("ios").platform, "iPhone");
  assert.equal(uaOverrideParams("auto").userAgentMetadata, undefined);
  assert.ok(uaOverrideParams("desktop").userAgentMetadata);
  assert.equal(uaPresetList().some((p) => p.id === "ios" && p.mobile), true);
  assert.equal(isKnownUaProfile("nope"), false);
});

test("state persists userAgentProfile and rejects unknown profiles", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fnab-ua-state-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "state.json");
  const s1 = createState({ stateFile: file });
  assert.equal(s1.userAgentProfile(), "auto");
  assert.equal(s1.setUserAgentProfile("ios"), "ios");
  assert.equal(s1.setUserAgentProfile("not-a-profile"), null);
  assert.equal(s1.userAgentProfile(), "ios");
  const saved = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(saved.userAgentProfile, "ios");
  const s2 = createState({ stateFile: file });
  assert.equal(s2.userAgentProfile(), "ios");
});

test("bindings apply the global UA override to attached sessions and re-apply on change", async () => {
  let current = "auto";
  const sent = [];
  const forwarded = [];
  let responseListener = null;
  const hub = {
    connected: true,
    async send() { return {}; },
  };
  const cdp = {
    forProfile: () => hub,
    ensure: async () => hub,
    send: async (method, params, sessionId) => { sent.push({ method, params, sessionId }); return {}; },
    onEvent: () => {},
    onSdkMessage: () => {},
    onSdkSendError: () => {},
    onSdkResponse: (fn) => { responseListener = fn; },
    forwardSdkMessage: (message, context) => { forwarded.push({ message, context }); },
    dropSdkPending: () => {},
  };
  const spaces = [{ id: 1, name: "mine", caller: "uid:1000", profileId: "default", tabs: ["T1"], activeTargetId: "T1", control: "agent" }];
  const state = {
    spaces: () => spaces,
    getSpace: (id) => spaces.find((s) => s.id === id),
    allowDownloads: () => false,
    allowUploads: () => false,
  };
  const bindings = createBindings({
    state, cdp, chrome: null, allowLoopback: () => false,
    networkIsolated: () => false,
    userAgentProfile: () => current,
  });
  const ctx = { caller: { kind: "local", uid: 1000 }, sendToHost: () => {} };
  await bindings.handleEgoCall({ method: "bridgeInfo", args: [], spaceId: null }, ctx);
  assert.equal(typeof responseListener, "function");
  responseListener({ method: "Target.attachToTarget", params: { targetId: "T1" } }, { result: { sessionId: "S1" } });
  await new Promise((r) => setTimeout(r, 0));
  const res = await bindings.handleEgoCall({
    method: "sendCDPMessage",
    args: [JSON.stringify({ id: 1, method: "Page.navigate", params: { url: "about:blank" }, sessionId: "S1" })],
    spaceId: 1,
  }, ctx);
  assert.equal(res.ok, true);
  assert.ok(sent.some((x) => x.method === "Emulation.setUserAgentOverride" && x.sessionId === "S1" && x.params.userAgent === ""));
  assert.equal(forwarded.length, 1);

  current = "ios";
  await bindings.applyUserAgentToAll();
  assert.ok(sent.some((x) => x.method === "Emulation.setUserAgentOverride" && x.sessionId === "S1" && /iPhone/.test(x.params.userAgent)));

  const before = sent.length;
  await bindings.applyUserAgentToAll();
  assert.equal(sent.length, before + 1, "applyUserAgentToAll forces one fresh override per session");
  const info = (await bindings.handleEgoCall({ method: "bridgeInfo", args: [], spaceId: null }, ctx)).value;
  assert.equal(info.userAgent.profile, "ios");
  assert.ok(info.userAgent.presets.some((p) => p.id === "android"));
});

test("bundled SDK exposes page.setUserAgent and page.resetUserAgent", () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const sdk = readFileSync(path.join(root, "vendor/ego-sdk/index.js"), "utf8");
  assert.match(sdk, /name: "Page\.setUserAgent"/);
  assert.match(sdk, /name: "Page\.resetUserAgent"/);
  assert.match(sdk, /async setUserAgent\(profileOrUserAgent, options = \{\}\)/);
  assert.match(sdk, /async resetUserAgent\(\)/);
  assert.match(sdk, /Emulation\.setUserAgentOverride/);
  const web = readFileSync(path.join(root, "web/index.html"), "utf8");
  assert.match(web, /id="uaProfile"/);
  assert.match(web, /api\("user-agent"/);
});

test("gateway /api/user-agent switches the browser-wide default and pages pick it up", async (t) => {
  const { makeHome, runCli, stopBridge, SDK_PATH } = await import("./helpers.mjs");
  const net = await import("node:net");
  const home = await makeHome();
  const port = await new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
  const env = { FNAB_HOME: home, FNAB_GATEWAY_PORT: String(port), FNAB_GATEWAY_DEV: "1", FNAB_WWW_DIR: path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "web") };
  t.after(() => stopBridge(home));
  const first = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
    env,
    input: `
      const task = await taskSpace("ua-global");
      const page = task.page("p1");
      await page.goto("data:text/html;charset=utf-8," + encodeURIComponent("<script>document.title=navigator.userAgent</script>"));
      console.log("UA=" + await page.title());
    `,
  });
  assert.equal(first.status, 0, first.stdout + first.stderr);
  let state = await (await fetch(`http://127.0.0.1:${port}/api/state`)).json();
  assert.equal(state.userAgentProfile, "auto");
  assert.ok(Array.isArray(state.userAgentPresets) && state.userAgentPresets.some((p) => p.id === "ios"));

  const bad = await fetch(`http://127.0.0.1:${port}/api/user-agent`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ profile: "bogus" }),
  });
  assert.equal(bad.status, 400);
  const switched = await fetch(`http://127.0.0.1:${port}/api/user-agent`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ profile: "ios" }),
  });
  assert.equal(switched.status, 200);
  state = await (await fetch(`http://127.0.0.1:${port}/api/state`)).json();
  assert.equal(state.userAgentProfile, "ios");

  const second = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
    env,
    input: `
      const task = await taskSpace("ua-global");
      const page = task.page("p1");
      await page.goto("data:text/html;charset=utf-8," + encodeURIComponent("<script>document.title=navigator.userAgent</script>"));
      console.log("UA=" + await page.title());
    `,
  });
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.match(second.stdout, /UA=.*iPhone/);
});
