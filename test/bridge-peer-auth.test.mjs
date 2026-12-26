import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createBridge } from "../src/bridge/server.mjs";
import { createJsonLineReader, writeJsonLine } from "../src/shared/ndjson.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("bridge rejects peers whose uid is not authorized", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fnb-peer-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const socketPath = path.join(dir, "internal.sock");
  const bridge = createBridge({
    socketPath,
    hostScript: path.join(root, "src/host/main.mjs"),
    handleEgoCall: async () => ({ ok: true, value: null }),
    authorizePeer: (uid) => uid === 4242 || uid === 0,
    gatewayRequest: async () => ({ status: 200, body: {} }),
  });
  await bridge.listen();
  t.after(() => bridge.close());

  async function exchange(uid, followUp) {
    return await new Promise((resolve, reject) => {
      const socket = net.createConnection(socketPath);
      const messages = [];
      createJsonLineReader(socket, (msg) => {
        messages.push(msg);
        if (msg.type === "fatal" || msg.type === "pong" || msg.type === "gatewayResult") {
          socket.end();
          resolve(messages);
        }
      });
      socket.on("error", reject);
      socket.once("connect", () => {
        writeJsonLine(socket, { type: "peer", uid });
        if (followUp) writeJsonLine(socket, followUp);
      });
    });
  }

  const denied = await exchange(7, { type: "ping" });
  assert.equal(denied[0].type, "fatal");
  assert.match(denied[0].message, /uid 7 is not authorized/);

  const allowed = await exchange(4242, { type: "ping" });
  assert.equal(allowed[0].type, "pong");

  const management = { type: "gateway", method: "GET", path: "/api/tokens" };
  assert.equal((await exchange(4242, management))[0].status, 403);
  assert.equal((await exchange(0, management))[0].status, 200);

  // A peer that does not identify itself is not trusted.
  const anonymous = await new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    createJsonLineReader(socket, (msg) => {
      if (msg.type === "fatal") {
        socket.end();
        resolve(msg);
      }
    });
    socket.on("error", reject);
    socket.once("connect", () => writeJsonLine(socket, { type: "ping" }));
  });
  assert.equal(anonymous.type, "fatal");
  assert.match(anonymous.message, /missing peer credentials/);
});

const python = "/usr/bin/python3";
test(
  "peercred proxy stamps the connecting uid and relays traffic",
  { skip: !existsSync(python) && "python3 not available" },
  async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "fnb-proxy-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const publicPath = path.join(dir, "public.sock");
    const internalPath = path.join(dir, "internal.sock");

    const seen = [];
    const sockets = new Set();
    const internal = net.createServer((conn) => {
      sockets.add(conn);
      conn.on("close", () => sockets.delete(conn));
      createJsonLineReader(conn, (msg) => {
        seen.push(msg);
        if (msg.type === "ping") writeJsonLine(conn, { type: "pong" });
      });
    });
    await new Promise((resolve, reject) => {
      internal.once("error", reject);
      internal.listen(internalPath, resolve);
    });
    const proxy = spawn(python, [path.join(root, "src/fpk/peercred-proxy.py"), publicPath, internalPath], {
      stdio: "ignore",
    });
    let client = null;
    t.after(async () => {
      if (client) client.destroy();
      for (const s of sockets) s.destroy();
      proxy.kill("SIGTERM");
      await new Promise((resolve) => internal.close(resolve));
    });

    // Wait for the public socket to appear.
    for (let i = 0; i < 50 && !client; i++) {
      client = await new Promise((resolve) => {
        const s = net.createConnection(publicPath);
        s.once("connect", () => resolve(s));
        s.once("error", () => resolve(null));
      });
      if (!client) await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(client, "public socket was not created");

    const reply = await new Promise((resolve, reject) => {
      createJsonLineReader(client, (msg) => {
        if (msg.type === "pong") resolve(msg);
      });
      client.on("error", reject);
      writeJsonLine(client, { type: "ping" });
    });
    assert.equal(reply.type, "pong");
    assert.equal(seen[0].type, "peer");
    assert.equal(seen[0].uid, process.getuid());
    assert.equal(seen[1].type, "ping");
    client.destroy();
  },
);

test("bridge rejects a peer that does not carry the proxy secret", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fnb-secret-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const socketPath = path.join(dir, "internal.sock");
  const bridge = createBridge({
    socketPath,
    hostScript: path.join(root, "src/host/main.mjs"),
    handleEgoCall: async () => ({ ok: true, value: null }),
    authorizePeer: () => true,
    peerSecret: "s3cret",
  });
  await bridge.listen();
  t.after(() => bridge.close());

  const exchange = (secret) =>
    new Promise((resolve, reject) => {
      const socket = net.createConnection(socketPath);
      createJsonLineReader(socket, (msg) => {
        if (msg.type === "fatal" || msg.type === "pong") {
          socket.end();
          resolve(msg);
        }
      });
      socket.on("error", reject);
      socket.once("connect", () => {
        const peer = { type: "peer", uid: 4242 };
        if (secret !== undefined) peer.secret = secret;
        writeJsonLine(socket, peer);
        writeJsonLine(socket, { type: "ping" });
      });
    });

  const forged = await exchange(undefined);
  assert.equal(forged.type, "fatal");
  assert.match(forged.message, /missing peer credentials/);

  const wrong = await exchange("nope");
  assert.equal(wrong.type, "fatal");

  const ok = await exchange("s3cret");
  assert.equal(ok.type, "pong");
});

test(
  "peercred proxy rejects the configured uid (remote scripts run as the app user)",
  { skip: !existsSync(python) && "python3 not available" },
  async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "fnb-reject-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const publicPath = path.join(dir, "public.sock");
    const internalPath = path.join(dir, "internal.sock");
    const internal = net.createServer((conn) => {
      conn.on("data", () => {});
    });
    await new Promise((resolve, reject) => {
      internal.once("error", reject);
      internal.listen(internalPath, resolve);
    });
    const proxy = spawn(
      python,
      [path.join(root, "src/fpk/peercred-proxy.py"), publicPath, internalPath, "--reject-uid", String(process.getuid())],
      { stdio: "ignore" },
    );
    let client = null;
    t.after(async () => {
      if (client) client.destroy();
      proxy.kill("SIGTERM");
      await new Promise((resolve) => internal.close(resolve));
    });
    for (let i = 0; i < 50 && !client; i++) {
      client = await new Promise((resolve) => {
        const s = net.createConnection(publicPath);
        s.once("connect", () => resolve(s));
        s.once("error", () => resolve(null));
      });
      if (!client) await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(client, "public socket was not created");
    const reply = await new Promise((resolve, reject) => {
      createJsonLineReader(client, (msg) => resolve(msg));
      // UID rejection happens on connect. Writing after the proxy closes can
      // destroy the client before it reads the fatal message.
      client.once("error", reject);
      client.once("close", () => reject(new Error("proxy closed without a rejection")));
    });
    assert.equal(reply.type, "fatal");
    assert.match(reply.message, /not available to the application user/);
  },
);
