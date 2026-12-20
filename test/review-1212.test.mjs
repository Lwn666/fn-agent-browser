import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createState } from "../src/bridge/state.mjs";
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
