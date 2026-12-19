import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeHome, runCli, stopBridge, SDK_PATH } from "./helpers.mjs";
import { buildScript, parseEnvelope, handleRpc, TOOLS, BridgeClient } from "../fnab-mcp.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MCP_SCRIPT = path.join(root, "fnab-mcp.mjs");

function freePort() {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

// Minimal NDJSON bridge stand-in: auth + run (returns canned envelope).
function startMockBridge({ token = "fnab_test", onRun = null } = {}) {
  const runs = [];
  const server = net.createServer((socket) => {
    let buffer = "";
    let authed = false;
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let i;
      while ((i = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, i).trim();
        buffer = buffer.slice(i + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.type === "auth") {
          if (msg.token !== token) {
            socket.write(`${JSON.stringify({ type: "fatal", message: "invalid or revoked token" })}\n`);
            socket.end();
            return;
          }
          authed = true;
          socket.write(`${JSON.stringify({ type: "authed", name: "mock", id: "x" })}\n`);
          continue;
        }
        if (!authed) {
          socket.write(`${JSON.stringify({ type: "fatal", message: "authentication required" })}\n`);
          socket.end();
          return;
        }
        if (msg.type === "run") {
          runs.push(msg.script);
          if (onRun) {
            onRun({ msg, socket });
            continue;
          }
          const envelope = { ok: true, result: { echo: true }, page: "p1" };
          socket.write(`${JSON.stringify({ type: "out", stream: "stdout", chunk: `__FNAB_MCP__${JSON.stringify(envelope)}\n` })}\n`);
          socket.write(`${JSON.stringify({ type: "done", code: 0 })}\n`);
        }
      }
    });
    socket.on("error", () => {});
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        port: server.address().port,
        runs,
        close: () => new Promise((r) => {
          try { server.closeAllConnections?.(); } catch { /* ignore */ }
          server.close(r);
        }),
      });
    });
  });
}

test("MCP: generated scripts inject arguments as data and parse as JS", () => {
  const nasty = {
    space: "s\"]); process.exit(1); //",
    page: "p1",
    target: "a\"b'c`d${e}\\f\ng\u2028h",
    text: "hello\nworld'); require('fs'); //",
    url: "https://example.com/?q=\"1\"&x='2'",
  };
  const sample = {
    space: nasty.space,
    page: "p1",
    target: nasty.target,
    text: nasty.text,
    expression: nasty.text,
    url: nasty.url,
    name: "n\"ame",
    value: nasty.text,
    key: "k'ey",
    pattern: "p*",
    action: "abort",
    method: "Runtime.evaluate",
    width: 10,
    height: 10,
    maxLength: 10,
    promptText: nasty.text,
    profileId: "p-1",
    source: "a\"b",
  };
  for (const tool of TOOLS) {
    const args = {};
    for (const key of Object.keys(tool.inputSchema.properties || {})) {
      if (sample[key] !== undefined) args[key] = sample[key];
    }
    for (const key of tool.inputSchema.required || []) {
      if (args[key] === undefined) args[key] = key === "width" || key === "height" || key === "maxLength" ? 10 : "x";
    }
    const script = buildScript(tool, args);
    // The script must parse (top-level await allowed inside an async function).
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    assert.doesNotThrow(() => new AsyncFunction(script), `script for ${tool.name} must parse`);
    // The arguments must round-trip as data from the first literal.
    const firstLine = script.split("\n")[0];
    const literal = firstLine.slice("const __a = ".length, -1);
    assert.deepEqual(JSON.parse(literal), args, `args for ${tool.name} must round-trip`);
  }
});

test("MCP: parseEnvelope picks the last envelope line and tolerates noise", () => {
  const env = { ok: true, result: 42 };
  const out = `noise\n__FNAB_MCP__${JSON.stringify({ ok: true, result: 1 })}\nmore noise\n__FNAB_MCP__${JSON.stringify(env)}\n`;
  assert.deepEqual(parseEnvelope(out), env);
  assert.equal(parseEnvelope("nothing here"), null);
  assert.equal(parseEnvelope("__FNAB_MCP__{broken"), null);
});

test("MCP: JSON-RPC dispatch covers initialize, tools/list, sensitive gating and unknown tools", async () => {
  const client = { run: async () => ({ code: 0, stdout: `__FNAB_MCP__${JSON.stringify({ ok: true, result: null })}\n`, stderr: "" }) };
  const init = await handleRpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }, { getClient: async () => client });
  assert.equal(init.result.protocolVersion, "2025-03-26");
  assert.ok(init.result.capabilities.tools);

  const list = await handleRpc({ jsonrpc: "2.0", id: 2, method: "tools/list" }, { getClient: async () => client });
  const names = list.result.tools.map((t) => t.name);
  assert.ok(names.includes("goto"));
  assert.ok(names.includes("screenshot"));
  assert.ok(!names.includes("evaluate"), "sensitive tools must be hidden by default");
  for (const tool of list.result.tools) {
    assert.equal(tool.inputSchema.type, "object");
    assert.ok(Array.isArray(tool.inputSchema.required));
  }

  const sensitiveList = await handleRpc({ jsonrpc: "2.0", id: 3, method: "tools/list" }, { sensitive: true, getClient: async () => client });
  const sensitiveNames = sensitiveList.result.tools.map((t) => t.name);
  assert.ok(sensitiveNames.includes("evaluate"));
  assert.ok(sensitiveNames.includes("pdf"));

  const blocked = await handleRpc({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "evaluate", arguments: { space: "s", expression: "1" } } }, { getClient: async () => client });
  assert.equal(blocked.result.isError, true);

  const unknown = await handleRpc({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "nope", arguments: {} } }, { getClient: async () => client });
  assert.equal(unknown.error.code, -32602);

  const badMethod = await handleRpc({ jsonrpc: "2.0", id: 6, method: "resources/list" }, { getClient: async () => client });
  assert.equal(badMethod.error.code, -32601);

  // Notifications get no response.
  assert.equal(await handleRpc({ jsonrpc: "2.0", method: "notifications/initialized" }, { getClient: async () => client }), null);
});

test("MCP stdio: initialize, tools/list and tools/call over a mock bridge", async (t) => {
  const bridge = await startMockBridge();
  t.after(() => bridge.close());
  const child = spawn(process.execPath, [MCP_SCRIPT, "--stdio", "--remote", `127.0.0.1:${bridge.port}`, "--token", "fnab_test"], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => child.kill("SIGKILL"));
  const lines = [];
  let buf = "";
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      lines.push(JSON.parse(buf.slice(0, i)));
      buf = buf.slice(i + 1);
    }
  });
  const send = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`);
  send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "bridge_info", arguments: {} } });
  const waitFor = async (pred, ms = 15000) => {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      const found = lines.find(pred);
      if (found) return found;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`timeout waiting; got ${JSON.stringify(lines).slice(0, 500)}`);
  };
  const init = await waitFor((m) => m.id === 1);
  assert.equal(init.result.protocolVersion, "2025-06-18");
  const list = await waitFor((m) => m.id === 2);
  assert.ok(list.result.tools.length >= 15);
  const call = await waitFor((m) => m.id === 3);
  assert.equal(call.result.isError, false);
  assert.equal(bridge.runs.length, 1);
  child.stdin.end();
});

test("MCP HTTP: bearer auth, origin check, tools/call and 401 on a revoked token", async (t) => {
  const bridge = await startMockBridge({ token: "fnab_ok" });
  const port = await freePort();
  const child = spawn(process.execPath, [MCP_SCRIPT, "--http", "--host", "127.0.0.1", "--port", String(port), "--remote", `127.0.0.1:${bridge.port}`], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => {
    child.kill("SIGKILL");
    await bridge.close();
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("mcp http did not start")), 10000);
    child.stderr.on("data", (chunk) => {
      if (String(chunk).includes("listening")) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  const post = (body, headers = {}) =>
    fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });

  const noAuth = await post({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(noAuth.status, 401);

  const badOrigin = await post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { Authorization: "Bearer fnab_ok", Origin: "http://evil.example" });
  assert.equal(badOrigin.status, 403);

  const okOrigin = await post({ jsonrpc: "2.0", id: 2, method: "tools/list" }, { Authorization: "Bearer fnab_ok", Origin: `http://127.0.0.1:${port}` });
  assert.equal(okOrigin.status, 200);
  const list = await okOrigin.json();
  assert.ok(list.result.tools.some((tool) => tool.name === "goto"));

  const call = await post({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "bridge_info", arguments: {} } }, { Authorization: "Bearer fnab_ok" });
  assert.equal(call.status, 200);
  const called = await call.json();
  assert.equal(called.result.isError, false);

  const wrong = await post({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "bridge_info", arguments: {} } }, { Authorization: "Bearer fnab_wrong" });
  assert.equal(wrong.status, 401);

  const notification = await post({ jsonrpc: "2.0", method: "notifications/initialized" }, { Authorization: "Bearer fnab_ok" });
  assert.equal(notification.status, 202);
});

test("MCP end to end: stdio server drives the real bridge (create space, goto, snapshot, screenshot)", async (t) => {
  const pageServer = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end('<!doctype html><title>MCP E2E</title><h1>Hello MCP</h1><button id="b">Press</button>');
  });
  await new Promise((r) => pageServer.listen(0, "127.0.0.1", r));
  const pageUrl = `http://127.0.0.1:${pageServer.address().port}/`;
  const home = await makeHome();
  const gatewayPort = await freePort();
  const remotePort = await freePort();
  const env = {
    FNAB_HOME: home,
    FNAB_ALLOW_LOOPBACK: "1",
    FNAB_GATEWAY_PORT: String(gatewayPort),
    FNAB_GATEWAY_DEV: "1",
    FNAB_WWW_DIR: path.join(root, "web"),
    FNAB_REMOTE_PORT: String(remotePort),
    FNAB_REMOTE_HOST: "127.0.0.1",
  };
  t.after(async () => {
    await stopBridge(home);
    await new Promise((r) => pageServer.close(r));
  });
  const boot = await runCli(["nodejs", "--sdk-path", SDK_PATH], { env, input: "await listTaskSpaces()" });
  assert.equal(boot.status, 0, boot.stdout + boot.stderr);
  const created = await fetch(`http://127.0.0.1:${gatewayPort}/api/tokens`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "mcp-e2e" }),
  }).then((r) => r.json());
  const token = created.token;

  const child = spawn(process.execPath, [MCP_SCRIPT, "--stdio", "--remote", `127.0.0.1:${remotePort}`, "--token", token], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => child.kill("SIGKILL"));
  const responses = new Map();
  let buf = "";
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      if (msg.id !== undefined) responses.set(msg.id, msg);
    }
  });
  let nextId = 1;
  const call = async (method, params) => {
    const id = nextId++;
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    const until = Date.now() + 30000;
    while (Date.now() < until) {
      if (responses.has(id)) return responses.get(id);
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`timeout waiting for ${method}`);
  };
  const tool = async (name, args) => (await call("tools/call", { name, arguments: args })).result;

  await call("initialize", { protocolVersion: "2025-06-18" });
  const createdSpace = await tool("create_task_space", { name: "mcp-e2e-space" });
  assert.equal(createdSpace.isError, false, JSON.stringify(createdSpace));
  assert.match(createdSpace.content[0].text, /"name": "mcp-e2e-space"/);
  const goto = await tool("goto", { space: "mcp-e2e-space", url: pageUrl });
  assert.equal(goto.isError, false, JSON.stringify(goto));
  assert.match(goto.content[0].text, /"title": "MCP E2E"/);
  const snap = await tool("snapshot", { space: "mcp-e2e-space" });
  assert.equal(snap.isError, false);
  assert.match(snap.content[0].text, /Hello MCP/);
  const shot = await tool("screenshot", { space: "mcp-e2e-space" });
  assert.equal(shot.isError, false);
  assert.equal(shot.content[0].type, "image");
  assert.equal(shot.content[0].mimeType, "image/png");
  assert.ok(shot.content[0].data.length > 100);
  const sensitive = await tool("evaluate", { space: "mcp-e2e-space", expression: "1+1" });
  assert.equal(sensitive.isError, true);
  const missing = await tool("goto", { space: "no-such-space", url: pageUrl });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /EGO_TASK_SPACE_NOT_FOUND/);
  const done = await tool("complete_task_space", { space: "mcp-e2e-space", keep: false });
  assert.equal(done.isError, false, JSON.stringify(done));
  child.stdin.end();
});
