import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import path from "node:path";
import os from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { makeHome, runCli, stopBridge, SDK_PATH } from "./helpers.mjs";
import { CdpConnection } from "../src/bridge/cdp.mjs";
import { createBridge } from "../src/bridge/server.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REMOTE_CLIENT = path.join(root, "remote-client.mjs");

function freePort() {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

async function api(port, method, apiPath, body) {
  const res = await fetch(`http://127.0.0.1:${port}${apiPath}`, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

test("D1: bridge CDP send rejects after its timeout instead of hanging", async () => {
  const transport = {
    setHandlers() {},
    send() {},
    close() {},
  };
  const conn = new CdpConnection(transport);
  const started = Date.now();
  // The fake transport has no socket to keep the unref'ed CDP deadline alive.
  const keepAlive = setTimeout(() => {}, 5000);
  try {
    await assert.rejects(conn.send("Runtime.evaluate", { expression: "1" }, undefined, 60), /timed out after 60ms/);
  } finally {
    clearTimeout(keepAlive);
  }
  assert.ok(Date.now() - started >= 40, "timeout should wait for the configured delay");
});

test("D1: a hung round is killed by the round timeout and the caller can run again", async (t) => {
  const home = await makeHome();
  t.after(() => stopBridge(home));
  const env = { FNAB_HOME: home, FNAB_ROUND_TIMEOUT_MS: "2000" };
  const hung = await runCli(["nodejs", "--sdk-path", SDK_PATH, "--json"], {
    env,
    input: "await new Promise(() => {});",
    timeoutMs: 15000,
  });
  assert.equal(hung.status, 1, hung.stdout + hung.stderr);
  const doc = JSON.parse(hung.stdout.trim());
  assert.equal(doc.ok, false);
  assert.equal(doc.errorCode, "FNAB_ROUND_TIMEOUT");
  assert.match(doc.stderr, /round timed out after 2000ms/);
  // The caller's queue must still work after the timed-out round.
  const after = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
    env,
    input: 'console.log("AFTER=" + (await listTaskSpaces()).length)',
  });
  assert.equal(after.status, 0, after.stdout + after.stderr);
  assert.match(after.stdout, /AFTER=0/);
});

test("D1: CLI and standalone remote client time out when the bridge never answers", async (t) => {
  const server = net.createServer((socket) => {
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.type === "auth") {
          socket.write(`${JSON.stringify({ type: "authed", name: "fake", id: "t1" })}\n`);
        }
        // Never answer "run" — simulate a wedged bridge.
      }
    });
    socket.on("error", () => {});
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const cli = await runCli(
    ["nodejs", "--remote", `127.0.0.1:${port}`, "--token", "fnab_x", "--json", "-e", "1"],
    { env: { FNAB_HOME: "/nonexistent-use-remote", FNAB_CLI_TIMEOUT_MS: "300" }, timeoutMs: 10000 },
  );
  assert.equal(cli.status, 1, cli.stdout + cli.stderr);
  const doc = JSON.parse(cli.stdout.trim());
  assert.equal(doc.ok, false);
  assert.equal(doc.errorCode, "FNAB_CLI_TIMEOUT");

  const client = await new Promise((resolve) => {
    const child = spawn(process.execPath, [REMOTE_CLIENT, "--remote", `127.0.0.1:${port}`, "--token", "fnab_x"], {
      env: { ...process.env, FNAB_CLI_TIMEOUT_MS: "300" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const timer = setTimeout(() => child.kill("SIGKILL"), 10000);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stderr });
    });
    child.stdin.end("console.log(1)");
  });
  assert.equal(client.code, 1, client.stderr);
  assert.match(client.stderr, /round timed out after 300ms/);
});

test("remote client exits nonzero when an authenticated one-shot round closes without done", async (t) => {
  const server = net.createServer((socket) => {
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.type === "auth") socket.write(`${JSON.stringify({ type: "authed", name: "fake", id: "t1" })}\n`);
        else if (msg.type === "run") socket.end();
      }
    });
    socket.on("error", () => {});
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const child = spawn(process.execPath, [REMOTE_CLIENT, "--remote", `127.0.0.1:${server.address().port}`, "--token", "fnab_x"], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  child.stdin.end("console.log(1)");
  const code = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`remote client timed out: ${stderr}`)); }, 5000);
    child.on("close", (value) => { clearTimeout(timer); resolve(value); });
  });
  assert.equal(code, 1);
});

test("remote client preserves UTF-8 when a response frame splits a multibyte character", async (t) => {
  const server = net.createServer((socket) => {
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.type === "auth") {
          socket.write(`${JSON.stringify({ type: "authed", name: "fake", id: "t1" })}\n`);
        } else if (msg.type === "run") {
          const wire = Buffer.from(JSON.stringify({ type: "out", stream: "stdout", chunk: "你好吗\n" }) + "\n");
          const split = wire.indexOf(Buffer.from("好")) + 1;
          socket.write(wire.subarray(0, split));
          // Separate the writes so loopback TCP does not coalesce the split.
          setTimeout(() => {
            socket.write(wire.subarray(split));
            socket.write(`${JSON.stringify({ type: "done", code: 0 })}\n`);
          }, 50);
        }
      }
    });
    socket.on("error", () => {});
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const child = spawn(process.execPath, [REMOTE_CLIENT, "--remote", `127.0.0.1:${server.address().port}`, "--token", "fnab_x"], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "", stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  child.stdin.end("console.log(1)");
  const code = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`remote client timed out: ${stderr}`)); }, 5000);
    child.on("close", (value) => { clearTimeout(timer); resolve(value); });
  });
  assert.equal(code, 0, stderr);
  assert.equal(stdout, "你好吗\n");
});

test("D2: a synchronous failure during round setup does not poison the caller's queue", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fnb-d2-"));
  const socketPath = path.join(dir, "bridge.sock");
  const bridge = createBridge({
    socketPath,
    hostScript: "unused.mjs",
    handleEgoCall: async () => ({ ok: true, value: null }),
    // spawn(123, ...) throws synchronously inside the round-setup callback.
    spawnForCaller: () => ({ command: 123 }),
  });
  await bridge.listen();
  const socket = net.createConnection(socketPath);
  t.after(async () => {
    socket.destroy();
    await bridge.close();
    await rm(dir, { recursive: true, force: true });
  });
  const lines = [];
  let waiting = null;
  let buf = "";
  socket.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      lines.push(JSON.parse(line));
      if (waiting) {
        const w = waiting;
        waiting = null;
        w();
      }
    }
  });
  await new Promise((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  const waitForDone = async () => {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const done = lines.find((m) => m.type === "done");
      if (done) return done;
      await new Promise((resolve) => {
        waiting = resolve;
        setTimeout(resolve, 100);
      });
    }
    throw new Error("timed out waiting for done");
  };

  socket.write(`${JSON.stringify({ type: "run", sdkPath: null, script: "1" })}\n`);
  const first = await waitForDone();
  assert.equal(first.code, 1);
  assert.match(lines.filter((m) => m.type === "out").map((m) => m.chunk).join(""), /round failed/);
  lines.length = 0;

  // Second round on the same caller must still execute.
  socket.write(`${JSON.stringify({ type: "run", sdkPath: null, script: "2" })}\n`);
  const second = await waitForDone();
  assert.equal(second.code, 1);
  assert.match(lines.filter((m) => m.type === "out").map((m) => m.chunk).join(""), /round failed/);
});

test("D5: phone manual takeover blocks agent claim/takeOver until hand-back", async (t) => {
  const home = await makeHome();
  const gatewayPort = await freePort();
  const env = {
    FNAB_HOME: home,
    FNAB_GATEWAY_PORT: String(gatewayPort),
    FNAB_GATEWAY_DEV: "1",
    FNAB_WWW_DIR: path.join(root, "web"),
  };
  t.after(() => stopBridge(home));

  const created = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
    env,
    input: 'const task = await useOrCreateTaskSpace("d5-space"); console.log("ID=" + task.id);',
  });
  assert.equal(created.status, 0, created.stdout + created.stderr);
  const id = Number(created.stdout.match(/ID=(\d+)/)[1]);

  const off = await api(gatewayPort, "POST", `/api/space/${id}/hand-off`, {});
  assert.equal(off.status, 200);
  assert.equal(off.data.control, "user");

  const blocked = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
    env,
    input: `
      globalThis.ego.useTaskSpace(${id});
      const a = await globalThis.ego.takeOverTaskSpace();
      console.log("TAKEOVER=" + (a && a.error_code ? a.error_code : "ok"));
      const b = await globalThis.ego.claimTaskSpace(${id});
      console.log("CLAIM=" + (b && b.error_code ? b.error_code : "ok"));
    `,
  });
  assert.equal(blocked.status, 0, blocked.stdout + blocked.stderr);
  assert.match(blocked.stdout, /TAKEOVER=EGO_TASK_SPACE_USER_IN_CONTROL/);
  assert.match(blocked.stdout, /CLAIM=EGO_TASK_SPACE_USER_IN_CONTROL/);

  const back = await api(gatewayPort, "POST", `/api/space/${id}/hand-back`, {});
  assert.equal(back.status, 200);
  assert.equal(back.data.control, "agent");

  const allowed = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
    env,
    input: `
      globalThis.ego.useTaskSpace(${id});
      const a = await globalThis.ego.takeOverTaskSpace();
      console.log("TAKEOVER2=" + (a && a.error_code ? a.error_code : "ok"));
    `,
  });
  assert.equal(allowed.status, 0, allowed.stdout + allowed.stderr);
  assert.match(allowed.stdout, /TAKEOVER2=ok/);

  // Agent-initiated handOff still resumes with takeOverTaskSpace (SDK flow).
  const agentFlow = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
    env,
    input: `
      const task = await useOrCreateTaskSpace("d5-agent-flow");
      await handOffTaskSpace();
      const r = await takeOverTaskSpace();
      console.log("AGENT_TAKEOVER=" + (r && r.error_code ? r.error_code : "ok"));
    `,
  });
  assert.equal(agentFlow.status, 0, agentFlow.stdout + agentFlow.stderr);
  assert.match(agentFlow.stdout, /AGENT_TAKEOVER=ok/);
});
