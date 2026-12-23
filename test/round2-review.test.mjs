import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { sanitizedEnv } from "../src/shared/env.mjs";
import { createBindings, classifyTarget } from "../src/bridge/bindings.mjs";
import { createCdpHub } from "../src/bridge/cdp-hub.mjs";
import { createBridge } from "../src/bridge/server.mjs";

function freePort() {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

function bindingHarness({ loopback = false } = {}) {
  const hubCalls = [];
  const forwarded = [];
  const listeners = { response: null };
  const hub = {
    connected: true,
    async send(method, params) {
      hubCalls.push({ method, params });
      if (method === "Target.createTarget") return { targetId: "T-new" };
      return {};
    },
  };
  const cdp = {
    forProfile: () => hub,
    ensure: async () => hub,
    profiles: () => [],
    onEvent: () => {},
    onSdkMessage: () => {},
    onSdkSendError: () => {},
    onSdkResponse: (fn) => { listeners.response = fn; },
    setEventOwnerResolver: () => {},
    forwardSdkMessage: (raw, ctx) => forwarded.push({ raw, ctx }),
    send: async () => ({}),
  };
  const spaces = [
    { id: 1, name: "mine", caller: "uid:1000", profileId: "default", tabs: ["T1"], activeTargetId: "T1", control: "agent" },
    { id: 2, name: "other", caller: "uid:2000", profileId: "default", tabs: ["T9"], activeTargetId: "T9", control: "agent" },
  ];
  const state = {
    spaces: () => spaces,
    getSpace: (id) => spaces.find((s) => s.id === id),
    allowDownloads: () => false,
    allowUploads: () => false,
    isAuthorized: () => true,
  };
  const bindings = createBindings({
    state, cdp, chrome: null, allowLoopback: () => loopback,
    networkIsolated: () => false,
  });
  const ctx = { caller: { kind: "local", uid: 1000 }, sendToHost: () => {} };
  return { bindings, spaces, ctx, hubCalls, forwarded, listeners };
}

test("S-H1: sanitizedEnv strips fnOS/API credentials from host/Chrome/MCP environments", () => {
  const env = sanitizedEnv(
    { FNAB_SHOTS_DIR: "/tmp/shots", FNAB_MCP_SENSITIVE: "1" },
    {
      PATH: "/usr/bin", HOME: "/tmp", FNAB_SHOTS_DIR: "/old", FNAB_MCP_SENSITIVE: "0",
      TRIM_API_TOKEN: "trim-secret", FNAB_TOKEN: "fnab_secret", FNAB_GATEWAY_SECRET: "gw",
      OPENAI_API_KEY: "sk", MY_PASSWORD: "pw", SSH_AUTH_SOCK: "/tmp/sock",
    },
  );
  assert.equal(env.PATH, "/usr/bin");
  assert.equal(env.HOME, "/tmp");
  assert.equal(env.FNAB_SHOTS_DIR, "/tmp/shots");
  assert.equal(env.FNAB_MCP_SENSITIVE, "1");
  for (const key of ["TRIM_API_TOKEN", "FNAB_TOKEN", "FNAB_GATEWAY_SECRET", "OPENAI_API_KEY", "MY_PASSWORD"]) {
    assert.equal(key in env, false, `${key} must be stripped`);
  }
});

test("S-H2: classifyTarget is strict and resolves nested iframe parentFrameId chains", () => {
  const space = { tabs: ["T-root"] };
  const infos = [
    { targetId: "T-root", type: "page" },
    { targetId: "T-c1", type: "iframe", parentFrameId: "T-root" },
    { targetId: "T-c2", type: "iframe", parentFrameId: "T-c1" },
    { targetId: "T-other", type: "page" },
  ];
  assert.equal(classifyTarget(space, "T-root", infos), "in");
  assert.equal(classifyTarget(space, "T-c1", infos), "in");
  assert.equal(classifyTarget(space, "T-c2", infos), "in", "nested OOPIF chain must stay in");
  assert.equal(classifyTarget(space, "T-other", infos), "out");
  assert.equal(classifyTarget(space, "T-missing", infos), "unknown");
  // authorizeSdkCdp only accepts "in" (fail closed on unknown/out).
  const { bindings, ctx } = bindingHarness();
  const sent = [];
  ctx.sendToHost = (m) => sent.push(m);
  return bindings.handleEgoCall({
    method: "sendCDPMessage",
    args: [JSON.stringify({ id: 1, method: "Target.attachToTarget", params: { targetId: "T-unknown", flatten: true } })],
    spaceId: 1,
  }, ctx).then((res) => {
    assert.equal(res.ok, true);
    assert.ok(sent.some((m) => /does not belong|unknown|Target/.test(m.message || "")), JSON.stringify(sent));
  });
});

test("S-H5: createTab and Page.navigate reject file:// and loopback URLs when loopback is off", async () => {
  const { bindings, ctx, hubCalls, forwarded } = bindingHarness({ loopback: false });
  for (const url of ["http://127.0.0.1:4455/secret", "file:///etc/passwd", "chrome://settings", "http://localhost:8/"]) {
    const res = await bindings.handleEgoCall({ method: "createTab", args: [url], spaceId: 1 }, ctx);
    assert.equal(res.ok, false, url);
    assert.equal(res.code, "EGO_OPERATION_FAILED");
  }
  assert.equal(hubCalls.filter((c) => c.method === "Target.createTarget").length, 0);
  const ok = await bindings.handleEgoCall({ method: "createTab", args: ["about:blank"], spaceId: 1 }, ctx);
  assert.equal(ok.ok, true);
  assert.equal(ok.value.targetId, "T-new");

  const nav = await bindings.handleEgoCall({
    method: "sendCDPMessage",
    args: [JSON.stringify({ id: 1, method: "Page.navigate", params: { url: "file:///etc/passwd" } })],
    spaceId: 1,
  }, ctx);
  assert.equal(nav.ok, true);
  assert.equal(forwarded.length, 0, "blocked navigation must not be forwarded");

  // With loopback allowed, loopback is permitted but local schemes stay blocked.
  const open = bindingHarness({ loopback: true });
  const loop = await open.bindings.handleEgoCall({ method: "createTab", args: ["http://127.0.0.1:4455/"], spaceId: 1 }, open.ctx);
  assert.equal(loop.ok, true);
  const file = await open.bindings.handleEgoCall({ method: "createTab", args: ["file:///etc/passwd"], spaceId: 1 }, open.ctx);
  assert.equal(file.ok, false);
});

test("S-H4: route body size and per-space rule count are bounded", async () => {
  const { bindings, ctx } = bindingHarness();
  const big = "x".repeat(2 * 1024 * 1024 + 1);
  const res = await bindings.handleEgoCall({
    method: "setRoute",
    args: ["https://example.com/*", { status: 200, body: big }],
    spaceId: 1,
  }, ctx);
  assert.equal(res.ok, false);
  assert.equal(res.code, "EGO_INVALID_ARGUMENT");
  for (let i = 0; i < 100; i++) {
    const r = await bindings.handleEgoCall({ method: "setRoute", args: [`https://e${i}.example/*`, "abort"], spaceId: 1 }, ctx);
    assert.equal(r.ok, true, `rule ${i}`);
  }
  const over = await bindings.handleEgoCall({ method: "setRoute", args: ["https://overflow.example/*", "abort"], spaceId: 1 }, ctx);
  assert.equal(over.ok, false);
  assert.match(over.message, /at most 100 rules/);
});

test("S-M3: Target.getTargets results are filtered to the caller's own spaces", async () => {
  const { bindings, ctx, listeners } = bindingHarness();
  await bindings.handleEgoCall({ method: "listTaskSpaces", args: [], spaceId: null }, ctx);
  assert.equal(typeof listeners.response, "function");
  const response = {
    id: 5,
    result: {
      targetInfos: [
        { targetId: "T1", type: "page", url: "https://mine.example/" },
        { targetId: "T9", type: "page", url: "https://other.example/" },
        { targetId: "T9-child", type: "iframe", parentFrameId: "T9" },
        { targetId: "T1-child", type: "iframe", parentFrameId: "T1" },
        { targetId: "T-orphan", type: "page" },
      ],
    },
  };
  listeners.response({ method: "Target.getTargets", context: { callerKey: "uid:1000" } }, response);
  const ids = response.result.targetInfos.map((t) => t.targetId);
  assert.ok(ids.includes("T1"));
  assert.ok(ids.includes("T1-child"));
  assert.equal(ids.includes("T9"), false);
  assert.equal(ids.includes("T9-child"), false);
});

test("S-M6: cdp-hub clears conn after failed recovery so a later ensure retries", async () => {
  let launches = 0;
  let closeCb = null;
  const fake = {
    setEventOwnerResolver() {}, onEvent() {}, onSdkMessage() {}, onSdkSendError() {}, onSdkResponse() {},
    onClose(fn) { closeCb = fn; }, close() {},
    send() { return Promise.reject(new Error("CDP connection closed")); },
  };
  const hub = createCdpHub({ launch: async () => { launches += 1; throw new Error("launch fail"); }, retryDelayMs: 1, maxRetries: 0 });
  await hub.connect(fake);
  assert.equal(hub.connected, true);
  closeCb();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(hub.connected, false, "failed recovery must not remain connected");
  await hub.ensure();
  assert.equal(launches, 2, "a later ensure() must retry the launch");
});

test("S-H3: remote run messages force sdkPath to null", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fnb-sdkpath-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const outFile = path.join(dir, "round.json");
  const hostScript = path.join(dir, "host.mjs");
  await writeFile(hostScript, `import { writeFileSync } from "node:fs";
let buf = "";
process.stdin.on("data", (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    writeFileSync(process.env.TEST_ROUND_OUT, JSON.stringify(msg));
    process.stdout.write(JSON.stringify({ type: "done", id: msg.id, code: 0 }) + "\\n");
  }
});
`);
  const port = await freePort();
  const bridge = createBridge({
    socketPath: path.join(dir, "unused.sock"),
    hostScript,
    handleEgoCall: async () => ({ ok: true, value: null }),
    authorizePeer: () => true,
    remote: { verifyToken: () => ({ id: "tok1", name: "remote", profileId: "p-1" }) },
    stateDirForCaller: () => ({ TEST_ROUND_OUT: outFile }),
    nodeArgsForCaller: () => [],
  });
  await bridge.listenRemote({ port, host: "127.0.0.1" });
  t.after(async () => { await bridge.close().catch(() => {}); });
  const socket = net.createConnection({ host: "127.0.0.1", port });
  t.after(() => socket.destroy());
  const lines = [];
  let buf = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (line.trim()) lines.push(JSON.parse(line));
    }
  });
  await new Promise((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
  socket.write(JSON.stringify({ type: "auth", token: "tok", client: "script" }) + "\n");
  for (let i = 0; i < 100 && !lines.some((m) => m.type === "authed"); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(lines.some((m) => m.type === "authed"));
  socket.write(JSON.stringify({ type: "run", sdkPath: "/tmp/evil.mjs", script: "1" }) + "\n");
  for (let i = 0; i < 100 && !lines.some((m) => m.type === "done"); i++) await new Promise((r) => setTimeout(r, 10));
  const received = JSON.parse(await readFile(outFile, "utf8"));
  assert.equal(received.sdkPath, null, "remote callers may not override the host SDK path");
});

test("S-M1/bridgeInfo: exposes networkIsolated state", async () => {
  const { bindings, ctx } = bindingHarness();
  const info = (await bindings.handleEgoCall({ method: "bridgeInfo", args: [], spaceId: null }, ctx)).value;
  assert.equal(info.networkIsolated, false);
});
