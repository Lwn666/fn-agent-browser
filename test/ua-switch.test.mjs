import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { UA_PRESETS, uaPreset, uaOverrideParams, uaPresetList, isKnownUaProfile, buildUaConfig, validateCustomUa } from "../src/shared/ua.mjs";
import { createBindings } from "../src/bridge/bindings.mjs";

test("UA presets: canonical list, aliases, Client Hints and default viewports", () => {
  for (const id of ["default", "desktop-chrome", "desktop-safari", "macos-chrome", "linux-chrome", "android-chrome", "mobile", "ios-safari", "ipad-safari"]) {
    assert.equal(isKnownUaProfile(id), true, id);
  }
  assert.equal(uaPreset("auto").id, "default");
  assert.equal(uaPreset("ios").id, "ios-safari");
  assert.equal(uaPreset("android").id, "android-chrome");
  assert.ok(UA_PRESETS.length >= 9);
  const ios = buildUaConfig({ preset: "ios-safari" });
  assert.equal(ios.ok, true);
  assert.deepEqual(ios.config.viewport, { width: 390, height: 844, deviceScaleFactor: 3, mobile: true, touch: true });
  assert.equal(ios.config.applyViewport, true);
  assert.match(uaOverrideParams(ios.config).userAgent, /iPhone/);
  const android = buildUaConfig({ preset: "android-chrome" });
  assert.equal(android.config.viewport.width, 412);
  assert.equal(android.config.viewport.height, 915);
  assert.equal(android.config.viewport.touch, true);
  const desktop = buildUaConfig({ preset: "desktop-chrome" });
  assert.equal(desktop.config.viewport.mobile, false);
  assert.equal(desktop.config.viewport.touch, false);
  const params = uaOverrideParams(desktop.config);
  assert.match(params.userAgent, /Windows NT 10\.0/);
  assert.equal(params.userAgentMetadata.mobile, false);
  assert.equal(params.userAgentMetadata.platform, "Windows");
  assert.match(params.userAgentMetadata.fullVersionList.find((b) => b.brand === "Google Chrome").version, /^159\./);
  const iosMeta = uaOverrideParams(ios.config);
  assert.equal(iosMeta.platform, "iPhone");
  assert.equal(iosMeta.userAgentMetadata, undefined, "Safari profile must not claim Chromium Client Hints");
  const noVp = buildUaConfig({ preset: "ios-safari", applyViewport: false });
  assert.equal(noVp.config.applyViewport, false);
  assert.equal(uaOverrideParams(buildUaConfig({ preset: "default" }).config).userAgent, "");
  assert.ok(uaPresetList().some((p) => p.id === "android-chrome" && p.viewport.width === 412));
  assert.equal(uaOverrideParams(ios.config).acceptLanguage, "zh-CN,zh,en-US,en", "F-3: default language list must not carry q-values");
  const customLang = buildUaConfig({ preset: "custom", userAgent: "X/1", acceptLanguage: "en-US,en;q=0.9" });
  assert.equal(customLang.config.acceptLanguage, "en-US,en");
  assert.equal(uaOverrideParams(customLang.config).acceptLanguage, "en-US,en");
});

test("UA validation rejects CR/LF/control chars, overlong UA and unknown presets", () => {
  assert.equal(validateCustomUa("Custom/1.0 (X11)").ok, true);
  assert.equal(validateCustomUa("bad\r\nX-Injected: 1").ok, false);
  assert.equal(validateCustomUa("bad\n").ok, false);
  assert.equal(validateCustomUa("bad\u0000").ok, false);
  assert.equal(validateCustomUa("bad\u2028").ok, false);
  assert.equal(validateCustomUa("x".repeat(513)).ok, false);
  assert.equal(validateCustomUa("").ok, false);
  assert.equal(buildUaConfig({ preset: "nope" }).ok, false);
  assert.equal(buildUaConfig({ preset: "custom", userAgent: "a\r\nb" }).ok, false);
  assert.equal(buildUaConfig({ preset: "custom", userAgent: "ok", platform: "bad\r\n" }).ok, false);
  assert.equal(buildUaConfig({ preset: "custom", userAgent: "ok", platform: "p".repeat(65) }).ok, false);
  assert.equal(buildUaConfig({ preset: "ios-safari", viewport: { width: 9000, height: 844 } }).ok, false);
  assert.equal(buildUaConfig({ preset: "ios-safari", viewport: { width: 390, height: 844, deviceScaleFactor: 9 } }).ok, false);
  assert.equal(buildUaConfig({ preset: "ios-safari", userAgent: "Mozilla/5.0 Other" }).ok, false, "preset and custom UA must not be combined");
  const custom = buildUaConfig({ preset: "custom", userAgent: "MyUA/1.0", platform: "X11", acceptLanguage: "en-US" });
  assert.equal(custom.ok, true);
  assert.equal(custom.config.userAgent, "MyUA/1.0");
  assert.equal(uaOverrideParams(custom.config).userAgent, "MyUA/1.0");
});

function uaHarness() {
  const sent = [];
  const forwarded = [];
  let responseListener = null;
  const hub = { connected: true, async send() { return {}; } };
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
  const spaces = [
    { id: 1, name: "mine", caller: "uid:1000", profileId: "default", tabs: ["T1"], activeTargetId: "T1", control: "agent" },
    { id: 2, name: "other", caller: "uid:1000", profileId: "default", tabs: ["T2"], activeTargetId: "T2", control: "agent" },
  ];
  const state = {
    spaces: () => spaces,
    getSpace: (id) => spaces.find((s) => s.id === id),
    allowDownloads: () => false,
    allowUploads: () => false,
  };
  const bindings = createBindings({ state, cdp, chrome: null, allowLoopback: () => false, networkIsolated: () => false });
  const ctx = { caller: { kind: "local", uid: 1000 }, sendToHost: () => {} };
  return { bindings, spaces, ctx, sent, forwarded, state, attach: (targetId, sessionId) => responseListener({ method: "Target.attachToTarget", params: { targetId } }, { result: { sessionId } }) };
}

test("per-space UA applies UA + viewport + touch, isolates other spaces, inherits new sessions and resets", async () => {
  const h = uaHarness();
  await h.bindings.handleEgoCall({ method: "bridgeInfo", args: [], spaceId: null }, h.ctx);
  h.attach("T1", "S1");
  h.attach("T2", "S2");
  await new Promise((r) => setTimeout(r, 0));

  const set = h.bindings.setUserAgentForSpace(1, { preset: "ios-safari" });
  assert.equal(set.ok, true);
  await h.bindings.applyUserAgentToSpace(1, {});
  const s1 = h.sent.filter((x) => x.sessionId === "S1");
  assert.ok(s1.some((x) => x.method === "Emulation.setUserAgentOverride" && /iPhone/.test(x.params.userAgent)));
  assert.ok(s1.some((x) => x.method === "Emulation.setDeviceMetricsOverride" && x.params.width === 390 && x.params.height === 844 && x.params.mobile === true));
  assert.ok(s1.some((x) => x.method === "Emulation.setTouchEmulationEnabled" && x.params.enabled === true));
  // Space 2 must not have received the iPhone profile.
  const s2 = h.sent.filter((x) => x.sessionId === "S2");
  assert.equal(s2.some((x) => /iPhone/.test(x.params.userAgent)), false);

  // A new session on the same space inherits the space's UA.
  h.attach("T1", "S3");
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(h.sent.some((x) => x.sessionId === "S3" && x.method === "Emulation.setUserAgentOverride" && /iPhone/.test(x.params.userAgent)));

  // applyViewport=false skips metrics/touch.
  h.bindings.setUserAgentForSpace(1, { preset: "android-chrome", applyViewport: false });
  const before = h.sent.length;
  await h.bindings.applyUserAgentToSpace(1, {});
  const after = h.sent.slice(before).filter((x) => x.sessionId === "S1");
  assert.ok(after.some((x) => /Android 14/.test(x.params.userAgent)));
  assert.equal(after.some((x) => x.method === "Emulation.setDeviceMetricsOverride"), false);

  // default resets UA + viewport + touch.
  const def = h.bindings.setUserAgentForSpace(1, { preset: "default" });
  assert.equal(def.ok, true);
  const beforeReset = h.sent.length;
  await h.bindings.applyUserAgentToSpace(1, {});
  const reset = h.sent.slice(beforeReset).filter((x) => x.sessionId === "S1");
  assert.ok(reset.some((x) => x.method === "Emulation.setUserAgentOverride" && x.params.userAgent === ""));
  assert.ok(reset.some((x) => x.method === "Emulation.clearDeviceMetricsOverride"));
  assert.ok(reset.some((x) => x.method === "Emulation.setTouchEmulationEnabled" && x.params.enabled === false));

  // Ego methods work per space and get returns the summary.
  const egoSet = await h.bindings.handleEgoCall({ method: "setUserAgent", args: ["android-chrome"], spaceId: 1 }, h.ctx);
  assert.equal(egoSet.ok, true);
  assert.equal(egoSet.value.preset, "android-chrome");
  const got = await h.bindings.handleEgoCall({ method: "getUserAgent", args: [], spaceId: 1 }, h.ctx);
  assert.equal(got.value.preset, "android-chrome");
  assert.equal(got.value.viewport.width, 412);
  const got2 = await h.bindings.handleEgoCall({ method: "getUserAgent", args: [], spaceId: 2 }, h.ctx);
  assert.equal(got2.value.preset, "default", "space 2 keeps its own default");
  const bad = await h.bindings.handleEgoCall({ method: "setUserAgent", args: ["bad\r\nUA"], spaceId: 1 }, h.ctx);
  assert.equal(bad.ok, false);
  assert.equal(bad.code, "EGO_INVALID_ARGUMENT");
  const typo = await h.bindings.handleEgoCall({ method: "setUserAgent", args: ["ios-safri"], spaceId: 1 }, h.ctx);
  assert.equal(typo.ok, false, "U-A: unknown preset must not become a custom UA");
  assert.equal(typo.code, "EGO_INVALID_ARGUMENT");
  const custom = await h.bindings.handleEgoCall({ method: "setUserAgent", args: ["custom", { userAgent: "MyUA/1.0" }], spaceId: 1 }, h.ctx);
  assert.equal(custom.ok, true);
  assert.equal(custom.value.preset, "custom");
  assert.equal(custom.value.userAgent, "MyUA/1.0");
  const shorthand = await h.bindings.handleEgoCall({ method: "setUserAgent", args: ["MyUA/2.0"], spaceId: 1 }, h.ctx);
  assert.equal(shorthand.ok, false, "U-A: custom UA must be explicit");
  const unknownOpt = await h.bindings.handleEgoCall({ method: "setUserAgent", args: ["custom", { userAgent: "X/1", widdth: 500 }], spaceId: 1 }, h.ctx);
  assert.equal(unknownOpt.ok, false, "unknown ego option key is rejected");
  assert.equal(unknownOpt.code, "EGO_INVALID_ARGUMENT");
  const vpObj = await h.bindings.handleEgoCall({ method: "setUserAgent", args: ["custom", { userAgent: "X/2", viewport: { width: 500, height: 700, deviceScaleFactor: 2, mobile: true, touch: true } }], spaceId: 1 }, h.ctx);
  assert.equal(vpObj.ok, true, "ego viewport object option is accepted");
  assert.deepEqual(vpObj.value.viewport, { width: 500, height: 700, deviceScaleFactor: 2, mobile: true, touch: true });
  const customViewport = await h.bindings.handleEgoCall({ method: "setUserAgent", args: ["ios-safari", { width: 500, height: 700, deviceScaleFactor: 2, mobile: true, touch: true }], spaceId: 1 }, h.ctx);
  assert.equal(customViewport.ok, true);
  assert.deepEqual(customViewport.value.viewport, { width: 500, height: 700, deviceScaleFactor: 2, mobile: true, touch: true });
  await h.bindings.handleEgoCall({ method: "resetUserAgent", args: [{}], spaceId: 1 }, h.ctx);
  assert.equal((await h.bindings.handleEgoCall({ method: "getUserAgent", args: [], spaceId: 1 }, h.ctx)).value.preset, "default");
});

test("U-B: resetUserAgent restores a manually set viewport instead of clearing it", async () => {
  const h = uaHarness();
  await h.bindings.handleEgoCall({ method: "bridgeInfo", args: [], spaceId: null }, h.ctx);
  h.attach("T1", "S1");
  await new Promise((r) => setTimeout(r, 0));
  // Simulate page.setViewport({width:500,height:700}) arriving as a page CDP message.
  await h.bindings.handleEgoCall({
    method: "sendCDPMessage",
    args: [JSON.stringify({ id: 1, method: "Emulation.setDeviceMetricsOverride", params: { width: 500, height: 700, deviceScaleFactor: 1, mobile: false }, sessionId: "S1" })],
    spaceId: 1,
  }, h.ctx);
  await h.bindings.handleEgoCall({ method: "setUserAgent", args: ["ios-safari"], spaceId: 1 }, h.ctx);
  const before = h.sent.length;
  const reset = await h.bindings.handleEgoCall({ method: "resetUserAgent", args: [{}], spaceId: 1 }, h.ctx);
  assert.equal(reset.ok, true);
  const after = h.sent.slice(before).filter((x) => x.sessionId === "S1");
  assert.ok(after.some((x) => x.method === "Emulation.setUserAgentOverride" && x.params.userAgent === ""));
  assert.ok(after.some((x) => x.method === "Emulation.setDeviceMetricsOverride" && x.params.width === 500 && x.params.height === 700), "U-B: manual 500x700 viewport restored");
  assert.equal(after.some((x) => x.method === "Emulation.clearDeviceMetricsOverride"), false);
});

test("default preset never clears a manually set viewport; applyViewport=false default only clears UA; touch=false uses enabled:false", async () => {
  const h = uaHarness();
  await h.bindings.handleEgoCall({ method: "bridgeInfo", args: [], spaceId: null }, h.ctx);
  h.attach("T1", "S1");
  await new Promise((r) => setTimeout(r, 0));
  // Neutral space: attach/forward must not send clearDeviceMetricsOverride or touch calls.
  assert.equal(h.sent.some((x) => x.sessionId === "S1" && (x.method === "Emulation.clearDeviceMetricsOverride" || x.method === "Emulation.setDeviceMetricsOverride" || x.method === "Emulation.setTouchEmulationEnabled")), false);
  // Explicit default with applyViewport:false clears UA only, preserving viewport/touch.
  h.bindings.setUserAgentForSpace(1, { preset: "ios-safari" });
  await h.bindings.applyUserAgentToSpace(1, {});
  assert.ok(h.sent.some((x) => x.sessionId === "S1" && x.method === "Emulation.setDeviceMetricsOverride"));
  const before = h.sent.length;
  h.bindings.setUserAgentForSpace(1, { preset: "default", applyViewport: false });
  await h.bindings.applyUserAgentToSpace(1, {});
  const delta = h.sent.slice(before).filter((x) => x.sessionId === "S1");
  assert.ok(delta.some((x) => x.method === "Emulation.setUserAgentOverride" && x.params.userAgent === ""));
  assert.equal(delta.some((x) => x.method === "Emulation.clearDeviceMetricsOverride"), false);
  assert.equal(delta.some((x) => x.method === "Emulation.setTouchEmulationEnabled"), false);
  // Desktop preset sends touch { enabled: false } without enabling it.
  h.bindings.setUserAgentForSpace(1, { preset: "desktop-chrome" });
  const b2 = h.sent.length;
  await h.bindings.applyUserAgentToSpace(1, {});
  const d2 = h.sent.slice(b2).filter((x) => x.sessionId === "S1" && x.method === "Emulation.setTouchEmulationEnabled");
  assert.ok(d2.length >= 1);
  assert.equal(d2.every((x) => x.params.enabled === false), true);
  assert.equal(d2.some((x) => "maxTouchPoints" in x.params), false);
});

test("bundled SDK, MCP tools, docs and web UI expose UA switching", () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const sdk = readFileSync(path.join(root, "vendor/ego-sdk/index.js"), "utf8");
  for (const name of ["Page.setUserAgent", "Page.getUserAgent", "Page.resetUserAgent"]) {
    assert.match(sdk, new RegExp(`name: "${name.replace(".", "\\.")}"`));
  }
  assert.match(sdk, /ego\.setUserAgent\(profileOrUserAgent, options\)/);
  const mcp = readFileSync(path.join(root, "fnab-mcp.mjs"), "utf8");
  for (const name of ["set_user_agent", "get_user_agent", "reset_user_agent"]) {
    const re = new RegExp(`name: "${name}"[\\s\\S]{0,80}level: "(action|read)"`);
    assert.match(mcp, re, `${name} must be a normal (non-sensitive) tool`);
  }
  const mcpBlock = mcp.slice(mcp.indexOf('name: "set_user_agent"'), mcp.indexOf('name: "get_user_agent"'));
  assert.match(mcpBlock, /__a\.userAgent/);
  assert.doesNotMatch(mcpBlock, /\+\s*__a\.userAgent|__a\.userAgent\s*\+/);
  assert.match(mcpBlock, /preset and userAgent cannot be combined/);
  const web = readFileSync(path.join(root, "web/index.html"), "utf8");
  assert.match(web, /id="uaProfile"/);
  assert.match(web, /api\("space\/" \+ sp\.id \+ "\/user-agent"/);
  const skill = readFileSync(path.join(root, "skill/SKILL.md"), "utf8");
  assert.match(skill, /page\.setUserAgent/);
  assert.match(skill, /set_user_agent/);
});

test("gateway per-space /api/space/:id/user-agent switches only that space and pages pick it up", async (t) => {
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
      const task = await taskSpace("ua-space");
      const page = task.page("p1");
      await page.goto("data:text/html;charset=utf-8," + encodeURIComponent("<script>document.title=navigator.userAgent</script>"));
      console.log("UA=" + await page.title());
    `,
  });
  assert.equal(first.status, 0, first.stdout + first.stderr);
  let state = await (await fetch(`http://127.0.0.1:${port}/api/state`)).json();
  assert.ok(state.spaces.length >= 1);
  const space = state.spaces.find((s) => s.name === "ua-space");
  assert.equal(space.userAgent.preset, "default");
  assert.ok(Array.isArray(state.userAgentPresets) && state.userAgentPresets.some((p) => p.id === "ios-safari"));

  const bad = await fetch(`http://127.0.0.1:${port}/api/space/${space.id}/user-agent`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ preset: "bogus" }),
  });
  assert.equal(bad.status, 400);
  for (const badBody of [[], "x", { preset: 7 }, { preset: "ios-safari", applyViewport: "yes" }, { preset: "ios-safari", reload: 1 }, { preset: "default", userAgent: "Mozilla" }]) {
    const r = await fetch(`http://127.0.0.1:${port}/api/space/${space.id}/user-agent`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(badBody),
    });
    assert.equal(r.status, 400, JSON.stringify(badBody));
  }
  const doc = await fetch(`http://127.0.0.1:${port}/api/docs/PRIVACY.md`);
  assert.equal(doc.status, 200);
  const terms = await fetch(`http://127.0.0.1:${port}/api/docs/TERMS.md`);
  assert.equal(terms.status, 200);
  assert.match((await terms.json()).text, /用户协议/);
  assert.match((await doc.json()).text, /隐私/);
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/docs/state.json`)).status, 404);
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/docs/%2e%2e%2fstate.json`)).status, 404);
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/docs/%E0%A4%A`)).status, 400);
  const cust = await fetch(`http://127.0.0.1:${port}/api/space/${space.id}/user-agent`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ preset: "custom", userAgent: "My UA/1.0", viewport: { width: 500, height: 700, deviceScaleFactor: 2, mobile: true, touch: true } }),
  });
  assert.equal(cust.status, 200);
  const custBody = await cust.json();
  assert.equal(custBody.userAgent.preset, "custom");
  assert.deepEqual(custBody.userAgent.viewport, { width: 500, height: 700, deviceScaleFactor: 2, mobile: true, touch: true });
  const unknownPreset = await fetch(`http://127.0.0.1:${port}/api/space/${space.id}/user-agent`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ preset: "ios-safri" }),
  });
  assert.equal(unknownPreset.status, 400);
  const switched = await fetch(`http://127.0.0.1:${port}/api/space/${space.id}/user-agent`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ preset: "ios-safari" }),
  });
  assert.equal(switched.status, 200);
  const sw = await switched.json();
  assert.equal(sw.userAgent.preset, "ios-safari");
  assert.equal(sw.userAgent.viewport.width, 390);
  state = await (await fetch(`http://127.0.0.1:${port}/api/state`)).json();
  assert.equal(state.spaces.find((s) => s.id === space.id).userAgent.preset, "ios-safari");

  const second = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
    env,
    input: `
      const task = await taskSpace("ua-space");
      const page = task.page("p1");
      await page.goto("data:text/html;charset=utf-8," + encodeURIComponent("<script>document.title=navigator.userAgent</script>"));
      console.log("UA=" + await page.title());
      const now = await page.getUserAgent();
      console.log("CFG=" + JSON.stringify(now));
    `,
  });
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.match(second.stdout, /UA=.*iPhone/);
  assert.match(second.stdout, /"preset":"ios-safari"/);
});
