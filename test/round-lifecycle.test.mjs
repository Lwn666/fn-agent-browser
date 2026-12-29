import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { createBridge } from "../src/bridge/server.mjs";
import { createBindings } from "../src/bridge/bindings.mjs";
import { createState } from "../src/bridge/state.mjs";
import { CdpConnection } from "../src/bridge/cdp.mjs";
import { createCdpHub } from "../src/bridge/cdp-hub.mjs";
import { createProfilePool } from "../src/bridge/profile-pool.mjs";

const host = "127.0.0.1";
const timeout = 10000;
const noop = () => {};

async function startBridge(t, options) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fnab-round-"));
  const hostScript = path.join(dir, "host.mjs");
  const socketPath = path.join(dir, "bridge.sock");
  await writeFile(hostScript, `
    import { createInterface } from "node:readline";
    for await (const line of createInterface({ input: process.stdin })) {
      const msg = JSON.parse(line);
      if (msg.type === "round") {
        console.log(JSON.stringify({ type: "egoCall", round: msg.id, callId: msg.id,
          method: "createTaskSpace", args: [msg.script] }));
      } else if (msg.type === "egoResult") {
        console.log(JSON.stringify({ type: "done", id: msg.callId, code: msg.ok ? 0 : 1 }));
      }
    }
  `);
  const bridge = createBridge({ socketPath, hostScript, ...options });
  t.after(async () => {
    await bridge.close();
    await rm(dir, { recursive: true, force: true });
  });
  await bridge.listen();
  return { bridge, socketPath };
}

async function remotePort(bridge) {
  const server = net.createServer().listen(0, host);
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return bridge.listenRemote({ port, host });
}

function connect(address) {
  const socket = net.connect(address);
  const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
  return {
    socket,
    send: (msg) => socket.write(JSON.stringify(msg) + "\n"),
    read: async () => JSON.parse((await lines.next()).value),
  };
}

function fixture(overrides) {
  const state = createState({});
  const cdp = { onEvent: noop, onSdkMessage: noop, onSdkResponse: noop, onSdkSendError: noop, ...overrides };
  return { state, ...createBindings({ state, cdp }) };
}

test("a queued round is denied if its token was revoked before dispatch", { timeout }, async (t) => {
  const state = createState({});
  const token = state.createToken("queue");
  const calls = [];
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const { bridge } = await startBridge(t, {
    remote: state,
    async handleEgoCall({ args }) {
      calls.push(args[0]);
      started.resolve();
      await gate.promise;
      return { ok: true };
    },
  });
  const address = await remotePort(bridge);
  const first = connect(address);
  const second = connect(address);
  for (const client of [first, second]) {
    client.send({ type: "auth", token: token.token });
    assert.equal((await client.read()).type, "authed");
  }
  first.send({ type: "run", script: "first" });
  await started.promise;
  second.send({ type: "run", script: "second" });
  second.send({ type: "ping" });
  assert.equal((await second.read()).type, "pong"); // queued before revocation
  state.revokeToken(token.id);
  gate.resolve();
  assert.equal((await first.read()).code, 0);
  assert.match((await second.read()).message, /revoked/);
  assert.deepEqual(calls, ["first"]);
});

test("BUG-02: forgetting a revoked caller cancels in-flight space creation", { timeout }, async (t) => {
  const state = createState({});
  const token = state.createToken("pending");
  const started = Promise.withResolvers(), proceed = Promise.withResolvers(), finished = Promise.withResolvers();
  const { bridge } = await startBridge(t, {
    remote: state,
    async handleEgoCall(msg, ctx) {
      started.resolve();
      await proceed.promise;
      if (!ctx.signal.aborted) state.addSpace({ id: 1, profileId: token.profileId });
      finished.resolve();
      return { ok: true };
    },
  });
  const client = connect(await remotePort(bridge));
  client.send({ type: "auth", token: token.token });
  assert.equal((await client.read()).type, "authed");
  client.send({ type: "run", script: "pending" });
  await started.promise;
  state.revokeToken(token.id);
  bridge.forgetCaller(`token:${token.id}`);
  proceed.resolve();
  await finished.promise;
  assert.deepEqual(state.spaces(), []);
});

test("remote rebind closes idle remote sockets and keeps the local listener usable", { timeout }, async (t) => {
  const { bridge, socketPath } = await startBridge(t, { remote: { verifyToken: () => ({ id: "x" }) } });
  const address = await remotePort(bridge);
  const idle = connect(address);
  idle.send({ type: "auth", token: "t" });
  assert.equal((await idle.read()).type, "authed");
  const local = connect(socketPath);
  const closed = once(idle.socket, "close");
  await Promise.all([bridge.rebindRemote({ host }), bridge.rebindRemote({ host }), closed]);
  const fresh = connect(address);
  fresh.send({ type: "auth", token: "t" });
  assert.equal((await fresh.read()).type, "authed");
  local.send({ type: "ping" });
  assert.equal((await local.read()).type, "pong");
});

for (const reason of ["timeout", "disconnect"]) {
  test(`${reason} cancels pending page creation and releases the space name`, { timeout }, async (t) => {
    const started = Promise.withResolvers();
    const gate = Promise.withResolvers();
    const finished = Promise.withResolvers();
    const aborted = Promise.withResolvers();
    const commands = [];
    const { state, handleEgoCall } = fixture({
      async ensure() {
        if (reason === "timeout") {
          started.resolve();
          await gate.promise;
        }
      },
      async send(method, params) {
        commands.push([method, params]);
        if (method === "Target.createTarget") {
          started.resolve();
          await gate.promise;
          return { targetId: "late" };
        }
      },
    });
    const previous = process.env.FNAB_ROUND_TIMEOUT_MS;
    process.env.FNAB_ROUND_TIMEOUT_MS = reason === "timeout" ? "1000" : "0";
    t.after(() => {
      if (previous === undefined) delete process.env.FNAB_ROUND_TIMEOUT_MS;
      else process.env.FNAB_ROUND_TIMEOUT_MS = previous;
    });
    const { socketPath } = await startBridge(t, {
      handleEgoCall(msg, ctx) {
        ctx.signal.addEventListener("abort", () => aborted.resolve(), { once: true });
        return handleEgoCall(msg, ctx).finally(finished.resolve);
      },
    });
    const client = connect(socketPath);
    client.send({ type: "run", script: "late" });
    await started.promise;
    if (reason === "disconnect") client.socket.destroy();
    else {
      assert.equal((await client.read()).type, "out");
      assert.equal((await client.read()).failure.errorCode, "FNAB_ROUND_TIMEOUT");
    }
    await aborted.promise;
    assert.equal(state.spaces().length, 0);
    gate.resolve();
    await finished.promise;
    assert.equal(state.spaces().length, 0);
    assert.deepEqual(commands, reason === "timeout" ? [] : [
      ["Target.createTarget", { url: "about:blank" }], ["Target.closeTarget", { targetId: "late" }],
    ]);
  });
}

test("partial close preserves live tabs and supports retry", async () => {
  const live = new Set(["a", "b"]);
  let fail = true;
  const { state, handleEgoCall } = fixture({
    async send(method, { targetId } = {}) {
      if (method === "Target.getTargets") return { targetInfos: [...live].map((targetId) => ({ targetId })) };
      if (targetId === "b" && fail) throw new Error("failed");
      live.delete(targetId);
      return { success: true };
    },
  });
  state.addSpace({ id: 1, profileId: "default", tabs: ["a", "b"], activeTargetId: "a" });
  const close = () => handleEgoCall({ method: "closeTaskSpace", spaceId: 1, args: [] }, {});
  assert.equal((await close()).code, "EGO_OPERATION_FAILED");
  assert.deepEqual(state.getSpace(1).tabs, ["b"]);
  assert.equal(state.getSpace(1).activeTargetId, "b");
  fail = false;
  assert.equal((await close()).ok, true);
  assert.equal(state.getSpace(1), undefined);
});

function chrome() {
  return { readStream: new PassThrough(), writeStream: new PassThrough(), close: noop };
}

test("first launch applies profile policy but only recovery reports a restart", async t => {
  const events = [];
  const pool = createProfilePool({
    launch: async () => chrome(),
    onHubReady: id => events.push(`ready:${id}`),
    onRestart: id => events.push(`restart:${id}`),
  });
  t.after(() => pool.close());
  const hub = await pool.ensure("p");
  await pool.ensure("p");
  assert.deepEqual(events, ["ready:p"]);
  hub.current.close();
  await pool.ensure("p");
  assert.deepEqual(events, ["ready:p", "ready:p", "restart:p"]);
});

test("concurrent ensure calls share recovery and never receive the dead connection", async () => {
  const gate = Promise.withResolvers();
  let launches = 0;
  const hub = createCdpHub({ launch: () => { launches++; return gate.promise; } });
  const old = CdpConnection.fromPipe(new PassThrough(), new PassThrough());
  await hub.connect(old);
  old.close();
  assert.equal(hub.connected, false);
  const pending = [hub.ensure(), hub.ensure()];
  gate.resolve(chrome());
  const [a, b] = await Promise.all(pending);
  assert.equal(launches, 1);
  assert.ok(a && a !== old);
  assert.equal(a, b);
  await hub.close();
});

test("pool removal and shutdown await and dispose a late Chrome exactly once", async () => {
  for (const action of ["remove", "close"]) {
    const gate = Promise.withResolvers();
    let closed = 0;
    const pool = createProfilePool({ launch: () => gate.promise });
    const failed = assert.rejects(pool.ensure("p"), /failed to start/);
    const cleanup = pool[action]("p");
    gate.resolve({ ...chrome(), close() { closed++; } });
    await Promise.all([cleanup, failed]);
    assert.equal(closed, 1);
  }
});

test("CDP explicitly closes pending calls and reclaims abandoned SDK targets", async () => {
  let receive;
  const sent = [];
  let closes = 0;
  const cdp = new CdpConnection({
    setHandlers(fn) { receive = fn; },
    send(text) { sent.push(JSON.parse(text)); },
    close: noop,
  });
  cdp.onClose(() => closes++);
  cdp.forwardSdkMessage('{"id":1,"method":"Target.createTarget"}', { callerKey: "a" });
  cdp.dropSdkPending("a");
  receive(JSON.stringify({ id: sent[0].id, result: { targetId: "late" } }));
  assert.equal(sent[1].method, "Target.closeTarget");
  assert.equal(sent[1].params.targetId, "late");
  const controller = new AbortController();
  const creating = cdp.send("Target.createTarget", {}, undefined, 0, controller.signal);
  controller.abort();
  await assert.rejects(creating, { name: "AbortError" });
  receive(JSON.stringify({ id: sent[2].id, result: { targetId: "cancelled" } }));
  assert.equal(sent[3].method, "Target.closeTarget");
  assert.equal(sent[3].params.targetId, "cancelled");
  const pending = cdp.send("Page.enable", {}, undefined, 0);
  cdp.close();
  cdp.close();
  await assert.rejects(pending, /connection closed/);
  assert.equal(closes, 1);
});

test("revoking a UID aborts its active and queued rounds only", { timeout }, async t => {
  const started = Promise.withResolvers(), gate = Promise.withResolvers();
  const calls = [];
  const { bridge, socketPath } = await startBridge(t, {
    authorizePeer: uid => [11, 12].includes(uid),
    async handleEgoCall({ args }, ctx) {
      calls.push(args[0]);
      if (args[0] === "first") { started.resolve(ctx.signal); await gate.promise; }
      return { ok: true };
    },
  });
  const run = (uid, script) => {
    const client = connect(socketPath);
    client.send({ type: "peer", uid });
    client.send({ type: "run", script });
    return client;
  };
  const first = run(11, "first");
  const signal = await started.promise;
  const queued = run(11, "queued");
  queued.send({ type: "ping" });
  assert.equal((await queued.read()).type, "pong");
  const closed = Promise.all([first, queued].map(c => once(c.socket, "close")));
  const other = run(12, "other");
  bridge.forgetCaller("uid:11");
  assert.ok(signal.aborted);
  gate.resolve();
  await closed;
  assert.equal((await other.read()).code, 0);
  assert.deepEqual(calls, ["first", "other"]);
});

test("CDP isolates listeners and answers failed writes and disconnects once per owner", () => {
  let receive, close, id;
  const conn = new CdpConnection({
    setHandlers(fn, end) { receive = fn; close = end; },
    send(raw) { id = JSON.parse(raw).id; if (JSON.parse(raw).method === "fail") throw Error("synthetic"); },
  });
  const replies = [];
  for (const register of ["onEvent", "onSdkResponse", "onSdkMessage"]) conn[register](() => { throw Error("observer"); });
  conn.onSdkMessage((raw, owner) => replies.push([JSON.parse(raw).id, owner, !!JSON.parse(raw).error]));
  const send = (id, method) => conn.forwardSdkMessage(JSON.stringify({ id, method }), { callerKey: "uid:" + id });
  send(1, "fail");
  receive(JSON.stringify({ id, result: {} }));
  send(2, "ok");
  receive(JSON.stringify({ id, result: {} }));
  receive('{"method":"event"}');
  send(3, "pending");
  close(); close();
  assert.deepEqual(replies, [[1,"uid:1",true],[2,"uid:2",false],[undefined,null,false],[3,"uid:3",true]]);
});
