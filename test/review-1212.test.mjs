import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createState, createSpace } from "../src/bridge/state.mjs";
import { createBindings } from "../src/bridge/bindings.mjs";
import { isBlockedAddress, isBlockedUrl, isBlockedHostResolved } from "../src/bridge/netpolicy.mjs";
import { CdpConnection } from "../src/bridge/cdp.mjs";
import { createBridge } from "../src/bridge/server.mjs";
import { createHostLink } from "../src/bridge/host-link.mjs";
import { validateArgs } from "../fnab-mcp.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const python = "/usr/bin/python3";

test("H1: deleteProfile refuses a profile bound to a remote token and never rebinds", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fnb-h1-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const state = createState({ stateFile: path.join(dir, "state.json") });
  const p = state.createProfile("Work");
  const tok = state.createToken("agent", p.id);
  assert.equal(tok.profileId, p.id);
  assert.equal(state.profileTokenBound(p.id), true);
  assert.equal(state.deleteProfile(p.id), false);
  assert.equal(state.profileTokenBound(p.id), true);
  assert.equal(state.tokens()[0].profileId, p.id, "token must keep its profile");
  // A free profile can still be deleted.
  const q = state.createProfile("Free");
  assert.equal(state.deleteProfile(q.id), true);
});

test("C-6: revoking a token removes only its task spaces before profile deletion", async () => {
  const state = createState({ stateFile: null });
  const remote = createSpace({ id: 1, name: "remote", profileId: "p1", profileName: "P1", tabs: ["remote-tab"] });
  remote.caller = "token:t1";
  const local = createSpace({ id: 2, name: "local", profileId: "p1", profileName: "P1", tabs: ["local-tab"] });
  local.caller = "uid:0";
  state.addSpace(remote);
  state.addSpace(local);
  const closed = [];
  const cdp = {
    onEvent() {}, onSdkMessage() {}, onSdkSendError() {}, onSdkResponse() {},
    async send(method, params) {
      if (method === "Target.closeTarget") closed.push(params.targetId);
      return { targetInfos: [{ targetId: "remote-tab" }, { targetId: "local-tab" }] };
    },
  };
  const bindings = createBindings({ state, cdp, allowLoopback: true });
  await bindings.cleanupSpacesForCaller("token:t1");
  assert.deepEqual(closed, ["remote-tab"]);
  assert.equal(state.getSpace(1), undefined);
  assert.ok(state.getSpace(2), "a shared profile's local space must survive");
});

for (const shared of [false, true]) {
  test(`BUG-02: profile deletion after revoking ${shared ? "two tokens in order" : "the only token"}`, async () => {
    const { createGateway } = await import("../src/bridge/gateway.mjs");
    const { readFile } = await import("node:fs/promises");
    const { runInNewContext } = await import("node:vm");
    const state = createState({});
    const first = state.createToken("first");
    const profileId = first.profileId;
    const second = shared && state.createToken("second", profileId);
    const removed = [];
    const cdp = {
      onEvent() {}, onSdkMessage() {}, onSdkSendError() {}, onSdkResponse() {},
      send: async () => ({}), remove: async (id) => { removed.push(id); },
    };
    const bindings = createBindings({ state, cdp });
    for (const [i, token] of [first, second].filter(Boolean).entries()) {
      const space = createSpace({ id: i + 1, name: token.name, profileId, tabs: [`tab-${i}`] });
      space.caller = `token:${token.id}`;
      state.addSpace(space);
    }
    // Run the actual callback without booting the daemon or touching profile directories.
    const main = await readFile(path.join(root, "src/bridge/main.mjs"), "utf8");
    const callback = /onTokenRevoked: (async \(token\) => \{[\s\S]*?\n        \}),/.exec(main)[1];
    const onTokenRevoked = runInNewContext(callback, { state, cdp, staging: { revoke() {} }, bindingsRef: bindings, bridge: { forgetCaller() {} } });
    const gateway = createGateway({ state, bindings, onTokenRevoked, requireAdmin: false });
    const del = async (route) => (await gateway.request({ method: "DELETE", path: `/api/${route}` })).status;
    assert.equal(await del(`tokens/${first.id}`), 200);
    if (shared) {
      assert.equal(await del(`profiles/${profileId}`), 409);
      assert.deepEqual(removed, []);
      assert.ok(state.getSpace(2));
      assert.equal(await del(`tokens/${second.id}`), 200);
    }
    assert.equal(await del(`profiles/${profileId}`), 200);
    assert.deepEqual(removed, [profileId]);
  });
}

test("M6: IPv6 link-local / expanded IPv4-mapped / trailing-dot localhost are blocked", async () => {
  for (const addr of ["fe80::1", "fe90::1", "febf::1", "0:0:0:0:0:ffff:127.0.0.1", "0:0:0:0:0:ffff:7f00:1", "::ffff:127.0.0.1"]) {
    assert.equal(isBlockedAddress(addr), true, addr);
  }
  assert.equal(isBlockedAddress("fec0::1"), false);
  assert.equal(isBlockedUrl("http://localhost./"), true);
  assert.equal(isBlockedUrl("http://localhost.:8080/"), true);
  // DNS failure fails closed.
  const blocked = await isBlockedHostResolved("example.invalid", { lookup: async () => { throw new Error("ENOTFOUND"); } });
  assert.equal(blocked, true);
});

test("M4: validateArgs enforces anyOf and nested properties", () => {
  const routeTool = {
    inputSchema: {
      type: "object",
      properties: {
        space: { type: "string" },
        pattern: { anyOf: [{ type: "string" }, { type: "object", properties: { source: { type: "string" } }, required: ["source"], additionalProperties: false }] },
        action: {
          anyOf: [
            { type: "string", enum: ["abort", "continue"] },
            { type: "object", properties: { status: { type: "integer" }, body: { type: "string" } }, additionalProperties: false },
          ],
        },
      },
      required: ["space", "pattern", "action"],
      additionalProperties: false,
    },
  };
  assert.equal(validateArgs(routeTool, { space: "s", pattern: "*/a", action: "abort" }), null);
  assert.equal(validateArgs(routeTool, { space: "s", pattern: { source: "/a$" }, action: { status: 200, body: "x" } }), null);
  assert.match(validateArgs(routeTool, { space: "s", pattern: "*/a", action: "nope" }), /does not match any allowed form/);
  assert.match(validateArgs(routeTool, { space: "s", pattern: { source: 1 }, action: "abort" }), /does not match any allowed form/);
  assert.match(validateArgs(routeTool, { space: "s", pattern: { source: "/a$", extra: 1 }, action: "abort" }), /does not match any allowed form/);
  assert.match(validateArgs(routeTool, { space: "s", pattern: "x", action: { status: "200" } }), /does not match any allowed form/);
  // Nested object properties without anyOf.
  const nested = {
    inputSchema: {
      type: "object",
      properties: {
        meta: {
          type: "object",
          properties: { name: { type: "string" }, extra: { type: "integer" } },
          required: ["name"],
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
  };
  assert.equal(validateArgs(nested, { meta: { name: "a", extra: 1 } }), null);
  assert.match(validateArgs(nested, { meta: { name: 2 } }), /argument meta\.name must be of type string/);
  assert.match(validateArgs(nested, { meta: {} }), /missing required argument: meta\.name/);
  assert.match(validateArgs(nested, { meta: { name: "a", nope: 1 } }), /unknown argument: meta\.nope/);
});

test("M8: cdp.send rejects immediately once closed and when the transport throws", async () => {
  const transport = {
    setHandlers() {},
    send() {
      throw new Error("broken pipe");
    },
    close() {},
  };
  const cdp = new CdpConnection(transport);
  await assert.rejects(cdp.send("Browser.getVersion"), /broken pipe/);
  const dead = {
    setHandlers() {},
    send() {},
    close() {},
  };
  const cdp2 = new CdpConnection(dead);
  cdp2.close();
  const started = Date.now();
  await assert.rejects(cdp2.send("Browser.getVersion"), /CDP connection closed/);
  assert.ok(Date.now() - started < 500, "closed connection must not wait for the 30s timeout");
});

test("M2: a stale host exit does not run the new host's onExit", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fnb-m2-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const script = path.join(dir, "host.mjs");
  await writeFile(script, "process.stdin.resume();\n");
  const exits = [];
  const link = createHostLink({ hostScript: script, onMessage() {}, onExit: (code) => exits.push(code) });
  link.send({ type: "ping" });
  const firstPid = link.pid;
  link.kill();
  link.send({ type: "ping" }); // spawns a second, live host
  assert.notEqual(link.pid, firstPid);
  // Give the old process time to finish exiting.
  await new Promise((r) => setTimeout(r, 400));
  assert.deepEqual(exits, [], "old host exit must not trigger onExit for the new host");
  link.kill();
});

test("M7: bridge.close() does not hang on an open idle connection", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fnb-m7-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const socketPath = path.join(dir, "bridge.sock");
  const bridge = createBridge({
    socketPath,
    hostScript: "unused.mjs",
    handleEgoCall: async () => ({ ok: true, value: null }),
    authorizePeer: () => true,
  });
  await bridge.listen();
  const socket = net.createConnection(socketPath);
  await new Promise((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  const closed = await Promise.race([
    bridge.close().then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 2000)),
  ]);
  assert.equal(closed, true, "bridge.close() must destroy idle connections");
  socket.destroy();
});

test(
  "R7: peercred proxy times out a client that never sends an HTTP head",
  { skip: !existsSync(python) && "python3 not available" },
  async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "fnb-r7-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const publicPath = path.join(dir, "public.sock");
    const internalPath = path.join(dir, "internal.sock");
    const internal = net.createServer((conn) => conn.on("data", () => {}));
    await new Promise((resolve, reject) => {
      internal.once("error", reject);
      internal.listen(internalPath, resolve);
    });
    const proxy = spawn(
      python,
      [path.join(root, "src/fpk/peercred-proxy.py"), publicPath, internalPath, "--no-inject-peer", "--http-header", "X-Test"],
      { stdio: ["pipe", "ignore", "ignore"], env: { ...process.env, FNAB_PROXY_HEADER_TIMEOUT: "0.3" } },
    );
    proxy.stdin.end("s3cret\n");
    t.after(async () => {
      proxy.kill("SIGTERM");
      await new Promise((resolve) => internal.close(resolve));
    });
    const conn = await new Promise((resolve, reject) => {
      const started = Date.now();
      const tryConnect = () => {
        const s = net.createConnection(publicPath);
        s.once("connect", () => resolve(s));
        s.once("error", () => {
          if (Date.now() - started > 3000) reject(new Error("proxy socket did not appear"));
          else setTimeout(tryConnect, 30);
        });
      };
      tryConnect();
    });
    // Send nothing: the proxy should close us after the short header timeout.
    const closed = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 2500);
      conn.once("close", () => { clearTimeout(timer); resolve(true); });
      conn.once("error", () => { clearTimeout(timer); resolve(true); });
      conn.resume();
    });
    assert.equal(closed, true, "proxy must time out an idle HTTP header read");
    conn.destroy();
  },
);

test("M5: gateway rejects malformed JSON bodies and bad authorized/mcp inputs", async (t) => {
  const { createGateway } = await import("../src/bridge/gateway.mjs");
  const dir = await mkdtemp(path.join(os.tmpdir(), "fnb-m5-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const state = createState({ stateFile: path.join(dir, "state.json") });
  const gateway = createGateway({
    state,
    bindings: { describeSpaces: async () => [], handleEgoCall: async () => ({ ok: true, value: null }), refreshNetworkPolicy() {} },
    viewer: {},
    wwwDir: path.join(root, "web"),
    requireAdmin: false,
  });
  const port = await new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
  await gateway.listen({ port });
  t.after(() => gateway.close());
  const call = async (method, apiPath, body, raw = false) => {
    const res = await fetch(`http://127.0.0.1:${port}${apiPath}`, {
      method,
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
    });
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };
  assert.equal((await call("POST", "/api/authorized", "null", true)).status, 400);
  assert.equal((await call("POST", "/api/authorized", { uids: [null, "", true] })).status, 400);
  assert.equal((await call("POST", "/api/authorized", { uids: [0, 1] })).status, 200);
  assert.equal((await call("POST", "/api/mcp", { port: "nope" })).status, 400);
  assert.equal((await call("POST", "/api/mcp", { port: 70000 })).status, 400);
  // DELETE a profile bound to a token → 409 (H1).
  const prof = state.createProfile("Bound");
  const tok = state.createToken("t", prof.id);
  assert.ok(tok);
  assert.equal((await call("DELETE", `/api/profiles/${prof.id}`)).status, 409);
  assert.equal((await call("GET", "/api/profiles")).data.profiles.some((p) => p.id === prof.id), true);
});

test("M4: re-auth on a pooled remote connection cannot switch token identity", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fnb-m4b-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const socketPath = path.join(dir, "bridge.sock");
  const tokens = { tokA: { id: "A", name: "a", profileId: "pa" }, tokB: { id: "B", name: "b", profileId: "pb" } };
  let revoked = false;
  const bridge = createBridge({
    socketPath,
    hostScript: "unused.mjs",
    handleEgoCall: async () => ({ ok: true, value: null }),
    remote: { verifyToken: (tok) => (revoked ? null : tokens[tok] || null) },
  });
  await bridge.listen();
  const port = await new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
  await bridge.listenRemote({ port, host: "127.0.0.1" });
  t.after(() => bridge.close());

  const connect = () =>
    new Promise((resolve, reject) => {
      const s = net.createConnection({ host: "127.0.0.1", port });
      const lines = [];
      let buf = "";
      s.on("data", (c) => {
        buf += c;
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          lines.push(JSON.parse(buf.slice(0, i)));
          buf = buf.slice(i + 1);
        }
      });
      s.once("connect", () => resolve({ socket: s, lines }));
      s.once("error", reject);
    });
  const waitFor = async (lines, pred, ms = 2000) => {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      const found = lines.find(pred);
      if (found) return found;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`timeout; lines=${JSON.stringify(lines)}`);
  };

  const c1 = await connect();
  c1.socket.write(`${JSON.stringify({ type: "auth", token: "tokA", client: "mcp" })}\n`);
  const first = await waitFor(c1.lines, (m) => m.type === "authed");
  assert.equal(first.id, "A");
  // Same connection re-auth with a *different* valid token must be refused.
  c1.socket.write(`${JSON.stringify({ type: "auth", token: "tokB", client: "mcp" })}\n`);
  const mismatch = await waitFor(c1.lines, (m) => m.type === "fatal");
  assert.match(mismatch.message, /token mismatch/);
  c1.socket.destroy();

  const c2 = await connect();
  c2.socket.write(`${JSON.stringify({ type: "auth", token: "tokA", client: "mcp" })}\n`);
  await waitFor(c2.lines, (m) => m.type === "authed");
  // Same token re-auth works, but once revoked it is rejected.
  c2.socket.write(`${JSON.stringify({ type: "auth", token: "tokA", client: "mcp" })}\n`);
  await waitFor(c2.lines, (m, i) => m.type === "authed" && c2.lines.indexOf(m) >= 1);
  revoked = true;
  c2.socket.write(`${JSON.stringify({ type: "auth", token: "tokA", client: "mcp" })}\n`);
  const revokedFatal = await waitFor(c2.lines, (m) => m.type === "fatal");
  assert.match(revokedFatal.message, /invalid or revoked token/);
  c2.socket.destroy();
});

function makeFakeBindings({ failTargets = false, allowLoopback = true } = {}) {
  const state = createState({ stateFile: null });
  state.addSpace(createSpace({ id: 1, name: "s", profileId: "default", profileName: "Default", tabs: ["tabA"] }));
  const sent = [];
  const handlers = { sdk: [] };
  let forwarded = 0;
  const cdp = {
    onEvent() {},
    onSdkMessage(fn) { handlers.sdk.push(fn); },
    onSdkSendError() {},
    onSdkResponse() {},
    send: async (method, params, sid) => {
      sent.push({ method, sid });
      if (method === "Target.getTargets" && failTargets) throw new Error("hub busy");
      return { targetInfos: [] };
    },
    forwardSdkMessage() { forwarded += 1; },
    profiles: () => ["default"],
  };
  const bindings = createBindings({ state, cdp, allowLoopback });
  return { cdp, bindings, state, sent, handlers, forwarded: () => forwarded };
}

test("H2: authorizeSdkCdp fails closed when Target.getTargets throws", async () => {
  const { bindings, handlers, forwarded } = makeFakeBindings({ failTargets: true });
  // First call wires the SDK listener.
  await bindings.handleEgoCall({ method: "getBrowserVersion" }, { caller: { kind: "local" } });
  handlers.sdk[0](JSON.stringify({ method: "Target.attachedToTarget", params: { sessionId: "sidX", targetInfo: { type: "page", targetId: "tabOther" } } }));
  const sentToHost = [];
  const result = await bindings.handleEgoCall(
    { method: "sendCDPMessage", spaceId: 1, args: [JSON.stringify({ id: 1, method: "Runtime.evaluate", sessionId: "sidX", params: { expression: "1" } })] },
    { caller: { kind: "local" }, sendToHost: (m) => sentToHost.push(m) },
  );
  const err = sentToHost.find((m) => m.type === "cdpSendError");
  assert.ok(err, "must deny with an error");
  assert.match(err.message, /Unable to verify CDP session sidX ownership/);
  assert.equal(forwarded(), 0, "must not forward the CDP message");
  assert.ok(result.ok);
});

test("M1: Target.attachedToTarget registers the session before Fetch.enable", async () => {
  const { bindings, handlers, sent } = makeFakeBindings();
  await bindings.handleEgoCall({ method: "setRoute", spaceId: 1, args: ["*/x", "abort"] }, { caller: { kind: "local" } });
  handlers.sdk[0](JSON.stringify({ method: "Target.attachedToTarget", params: { sessionId: "sidNew", targetInfo: { type: "page", targetId: "tabA" } } }));
  assert.ok(sent.some((s) => s.method === "Fetch.enable" && s.sid === "sidNew"), "Fetch.enable must be sent for the new session");
});

test("L1: remote-client --repl stops after a round timeout", async (t) => {
  let runs = 0;
  let sock = null;
  const server = net.createServer((socket) => {
    sock = socket;
    let buf = "";
    socket.on("data", (c) => {
      buf += c;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.type === "auth") socket.write(`${JSON.stringify({ type: "authed", name: "m", id: "x" })}\n`);
        else if (msg.type === "run") runs += 1;
      }
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(async () => {
    try { sock?.destroy(); } catch { /* ignore */ }
    await new Promise((r) => server.close(r));
  });
  const child = spawn(
    process.execPath,
    [path.join(root, "remote-client.mjs"), "--repl", "--remote", `127.0.0.1:${server.address().port}`, "--token", "fnab_x"],
    { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, FNAB_CLI_TIMEOUT_MS: "250" } },
  );
  t.after(() => { try { child.kill("SIGKILL"); } catch { /* ignore */ } });
  let stderr = "";
  child.stderr.on("data", (c) => (stderr += c));
  child.stdin.write("console.log(1)\nconsole.log(2)\nconsole.log(3)\n");
  const code = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve("timeout"), 5000);
    child.once("exit", (c) => { clearTimeout(timer); resolve(c); });
  });
  assert.equal(code, 1, `expected rc=1, stderr=${stderr}`);
  assert.equal((stderr.match(/round timed out/g) || []).length, 1);
  assert.equal(runs, 1, "must not send further lines after timeout");
});

test("L3: uninstall_callback rejects dot-dot paths and removes ..?* entries", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fnb-l3-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const script = path.join(root, "fpk/cmd/uninstall_callback");
  const appdata = path.join(dir, "@appdata", "fn-agent-browser");
  await mkdir(path.join(appdata, "sub"), { recursive: true });
  for (const name of ["keep.txt", ".hidden", "..dotdot", "sub/x"]) await writeFile(path.join(appdata, name), "x");
  const del = spawnSync("bash", [script], {
    env: { ...process.env, TRIM_PKGVAR: appdata, wizard_data_action: "delete" },
    encoding: "utf8",
  });
  assert.equal(del.status, 0);
  assert.equal(existsSync(path.join(appdata, "keep.txt")), false);
  assert.equal(existsSync(path.join(appdata, ".hidden")), false);
  assert.equal(existsSync(path.join(appdata, "..dotdot")), false);
  // A path containing /../ is refused even when it ends with the expected suffix.
  await writeFile(path.join(appdata, "marker.txt"), "keep");
  const sneaky = `${appdata}/../fn-agent-browser`;
  const bad = spawnSync("bash", [script], {
    env: { ...process.env, TRIM_PKGVAR: sneaky, wizard_data_action: "delete" },
    encoding: "utf8",
  });
  assert.equal(bad.status, 0);
  assert.match(bad.stdout, /路径异常/);
  assert.equal(existsSync(path.join(appdata, "marker.txt")), true);
});

test("M3: a done carrying an unknown round id is ignored; the real done completes the round", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fnb-m3-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const hostScript = path.join(dir, "host.mjs");
  await writeFile(
    hostScript,
    `let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === "round") {
      process.stdout.write(JSON.stringify({ type: "done", id: 999999, code: 0 }) + "\\n");
      setTimeout(() => process.stdout.write(JSON.stringify({ type: "done", id: msg.id, code: 7 }) + "\\n"), 60);
    }
  }
});
`,
  );
  const socketPath = path.join(dir, "bridge.sock");
  const bridge = createBridge({
    socketPath,
    hostScript,
    handleEgoCall: async () => ({ ok: true, value: null }),
    authorizePeer: () => true,
  });
  await bridge.listen();
  t.after(() => bridge.close());
  const lines = [];
  const socket = net.createConnection(socketPath);
  t.after(() => socket.destroy());
  let buf = "";
  socket.on("data", (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) lines.push(JSON.parse(line));
    }
  });
  await new Promise((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  socket.write(`${JSON.stringify({ type: "peer", uid: 4242 })}\n`);
  socket.write(`${JSON.stringify({ type: "run", sdkPath: null, script: "1" })}\n`);
  const until = Date.now() + 3000;
  while (Date.now() < until && !lines.some((m) => m.type === "done")) await new Promise((r) => setTimeout(r, 20));
  const dones = lines.filter((m) => m.type === "done");
  assert.equal(dones.length, 1, `expected exactly one done, got ${JSON.stringify(lines)}`);
  assert.equal(dones[0].code, 7);
});

test("Fetch failure blocks forwarding, retries and clears on detach", async () => {
  const { bindings, handlers, sent, forwarded, cdp } = makeFakeBindings();
  const ctx = { caller: { kind: "local" }, sendToHost() {} };
  const send = cdp.send;
  let reject = true;
  cdp.send = async (...args) => {
    const result = await send(...args);
    if (args[0] === "Fetch.enable" && reject) throw Error("synthetic");
    return result;
  };
  await bindings.handleEgoCall({ method: "setRoute", spaceId: 1, args: ["*/x", "abort"] }, ctx);
  const event = method => handlers.sdk[0](JSON.stringify({ method, params: { sessionId: "s", targetInfo: { targetId: "tabA", type: "page" } } }));
  const probe = () => bindings.handleEgoCall({ method: "sendCDPMessage", spaceId: 1,
    args: [JSON.stringify({ id: 1, method: "Runtime.evaluate", sessionId: "s", params: {} })] }, ctx);
  event("Target.attachedToTarget");
  await probe();
  assert.equal(forwarded(), 0);
  reject = false;
  await probe();
  assert.equal(forwarded(), 1);
  const attempts = () => sent.filter(x => x.method === "Fetch.enable").length;
  const before = attempts();
  event("Target.detachedFromTarget");
  event("Target.attachedToTarget");
  assert.equal(attempts(), before + 1);
});

test("saved policy, cleanup warning and audit agree after hook rejection", async () => {
  const { createGateway } = await import("../src/bridge/gateway.mjs");
  const state = createState({});
  state.setAuthorizedUids([11,12]);
  const events = [], removed = [];
  const gateway = createGateway({ state, requireAdmin: false, audit: { record: e => events.push(e) },
    onUploadPolicyChange: async uids => { if (uids) removed.push(...uids); throw Error("synthetic"); } });
  for (const [name, body] of [["authorized", { uids:[12] }], ["files", { allowUploads:true, manualUploads:true }]]) {
    const result = await gateway.request({ method:"POST", path:"/api/"+name, body, headers:{"content-type":"application/json"} });
    assert.equal(result.status, 200);
    assert.equal(result.body.cleanupFailed, true);
    assert.equal(events.at(-1).event, "admin."+name);
    assert.equal(events.at(-1).cleanupFailed, true);
  }
  assert.deepEqual(removed, [11]);
  assert.deepEqual(state.authorizedUids(), [12]);
  assert.ok(state.allowUploads() && state.manualFiles().manualUploads);
});

test("blocked URL failures hold SDK calls and retry only the failed policy layer", async () => {
  let allowed = false, reject = true;
  const { bindings, handlers, sent, forwarded, cdp } = makeFakeBindings({ allowLoopback: () => allowed });
  const errors = [];
  const ctx = { caller: { kind:"local" }, sendToHost(e) { errors.push(e); } };
  const send = cdp.send;
  cdp.send = async (...args) => {
    const result = await send(...args);
    if (args[0] === "Network.setBlockedURLs" && reject) throw Error("synthetic");
    return result;
  };
  const probe = () => bindings.handleEgoCall({ method:"sendCDPMessage", spaceId:1,
    args:[JSON.stringify({ id:1, method:"Runtime.evaluate", sessionId:"s", params:{} })] }, ctx);
  await bindings.handleEgoCall({ method:"listTaskSpaces", args:[] }, ctx);
  handlers.sdk[0](JSON.stringify({ method:"Target.attachedToTarget", params:{ sessionId:"s", targetInfo:{ targetId:"tabA", type:"page" } } }));
  await probe();
  assert.equal(forwarded(), 0);
  assert.match(JSON.stringify(errors), /Network policy update failed/);
  const attempts = () => sent.filter(x => x.method === "Network.setBlockedURLs").length;
  const before = attempts();
  reject = false;
  await probe();
  await probe();
  assert.equal(forwarded(), 2);
  assert.equal(attempts(), before + 1);
  assert.equal(sent.filter(x => x.method === "Fetch.enable").length, 1);
  allowed = true;
  assert.equal(await bindings.refreshNetworkPolicy(), true);
  assert.equal(attempts(), before + 2);
});

test("viewer retries failed enable and gateway reports partially applied loopback changes", async () => {
  const { createViewer } = await import("../src/bridge/viewer.mjs");
  const { createGateway } = await import("../src/bridge/gateway.mjs");
  const state = createState({});
  let attempts = 0;
  const viewer = createViewer({ state, cdp:{ onEvent() {}, async send(method) {
    if (method === "Fetch.enable" && ++attempts < 3) throw Error("synthetic");
    return { sessionId:"one" };
  } } });
  await assert.rejects(viewer.attach("target"), /synthetic/);
  const events = [];
  const gateway = createGateway({ state, viewer, requireAdmin:false, audit:{record:e => events.push(e)} });
  const result = await gateway.request({ method:"POST", path:"/api/loopback", body:{allow:false}, headers:{"content-type":"application/json"} });
  assert.equal(result.body.policyFailed, true);
  assert.equal(events.at(-1).policyFailed, true);
  await viewer.attach("target");
  assert.equal(attempts, 3);
});

test("explicit Network.enable payload limit cannot exceed 64 KiB", async () => {
  const { bindings, cdp, handlers } = makeFakeBindings();
  await bindings.handleEgoCall({ method:"listTaskSpaces", args:[] }, { caller:{kind:"local"} });
  handlers.sdk[0](JSON.stringify({ method:"Target.attachedToTarget", params:{ sessionId:"s", targetInfo:{ targetId:"tabA", type:"page" } } }));
  const values = [];
  cdp.forwardSdkMessage = raw => values.push(JSON.parse(raw).params.maxPostDataSize);
  for (const maxPostDataSize of [1024, 1e9, -1, "1000000"]) {
    await bindings.handleEgoCall({ method:"sendCDPMessage", spaceId:1,
      args:[JSON.stringify({ id:1, method:"Network.enable", sessionId:"s", params:{maxPostDataSize} })] },
      { caller:{kind:"local"}, sendToHost() {} });
  }
  assert.deepEqual(values, [1024, 65536, 65536, 65536]);
});
