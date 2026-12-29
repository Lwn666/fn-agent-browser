import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { makeHome, runCli, stopBridge, SDK_PATH } from "./helpers.mjs";
import { createTrimApi } from "../src/bridge/trim-api.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function freePort() {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

// Minimal mock of fnOS /var/run/trim_open_gateway_apiscope.socket.
async function startMockTrimApi(socketPath, { authorized = ["/vol1/1000/Media"] } = {}) {
  const calls = [];
  const paths = new Set(authorized);
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      calls.push({ url: req.url, auth: req.headers.authorization || "", body });
      const send = (obj) => {
        const text = JSON.stringify(obj);
        res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) });
        res.end(text);
      };
      if (req.url !== "/api/v1/trimapp") return send({ code: 404, msg: "not found", data: null });
      if (req.headers.authorization !== "Bearer test-trim-token") {
        return send({ code: 200004, msg: "Unauthorized", data: null });
      }
      if (body.appName !== "fn-agent-browser") return send({ code: 200001, msg: "bad appName", data: null });
      if (body.req === "trim.file.getSharedAccessibleFolders") {
        return send({ reqId: body.reqId, code: 0, msg: "", data: { paths: [...paths] } });
      }
      if (body.req === "trim.file.convertPath") {
        const list = Array.isArray(body.data.path) ? body.data.path : [body.data.path];
        if (body.data.language !== "zh-CN" && body.data.language !== "en-US") {
          return send({ reqId: body.reqId, code: 200001, msg: "language required", data: null });
        }
        return send({
          reqId: body.reqId,
          code: 0,
          msg: "",
          data: {
            status: 0,
            result: list.map((p) => ({ path: p, semanticPath: p.replace("/vol1/1000/", "存储空间1/admin 的文件/") })),
          },
        });
      }
      if (body.req === "trim.file.delSharedAccessibleFolder") {
        const removed = paths.delete(body.data.path);
        return send({ reqId: body.reqId, code: 0, msg: "", data: { suc: removed } });
      }
      return send({ reqId: body.reqId, code: 200005, msg: "Not Found", data: null });
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  return { server, calls, paths };
}

test("trim-api: calls the official shared-access backend API over the unix socket", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fnb-trim-"));
  const socketPath = path.join(dir, "apiscope.sock");
  const mock = await startMockTrimApi(socketPath);
  t.after(async () => {
    await new Promise((r) => mock.server.close(r));
    await rm(dir, { recursive: true, force: true });
  });

  const noToken = createTrimApi({ socketPath, token: "", appName: "fn-agent-browser" });
  const missing = await noToken.listSharedFolders();
  assert.equal(missing.ok, false);
  assert.equal(missing.code, "NO_TOKEN");

  const api = createTrimApi({ socketPath, token: "test-trim-token", appName: "fn-agent-browser" });
  const listed = await api.listSharedFolders();
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.paths, ["/vol1/1000/Media"]);

  const converted = await api.convertPaths(["/vol1/1000/Media"], "zh-CN");
  assert.equal(converted.ok, true);
  assert.equal(converted.map["/vol1/1000/Media"], "存储空间1/admin 的文件/Media");

  const removed = await api.deleteSharedFolder("/vol1/1000/Media");
  assert.equal(removed.ok, true);
  assert.equal(removed.suc, true);
  const after = await api.listSharedFolders();
  assert.deepEqual(after.paths, []);

  assert.ok(mock.calls.length >= 4);
  assert.ok(mock.calls.every((c) => c.url === "/api/v1/trimapp"));
  assert.ok(mock.calls.every((c) => c.auth === "Bearer test-trim-token"));
  assert.equal(mock.calls[0].body.appName, "fn-agent-browser");
});

test("gateway: shared-paths lists/removes authorized folders and serves the SDK + callback page", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fnb-trim-"));
  const socketPath = path.join(dir, "apiscope.sock");
  const mock = await startMockTrimApi(socketPath, { authorized: ["/vol1/1000/Media", "/vol1/1000/Downloads"] });
  const dlDir = await mkdtemp(path.join(os.tmpdir(), "fnb-dl-"));
  const home = await makeHome();
  const gatewayPort = await freePort();
  const env = {
    FNAB_HOME: home,
    FNAB_GATEWAY_PORT: String(gatewayPort),
    FNAB_GATEWAY_DEV: "1",
    FNAB_WWW_DIR: path.join(root, "web"),
    FNAB_TRIM_API_SOCKET: socketPath,
    TRIM_API_TOKEN: "test-trim-token",
    TRIM_APPNAME: "fn-agent-browser",
  };
  t.after(async () => {
    await stopBridge(home);
    await new Promise((r) => mock.server.close(r));
    await rm(dir, { recursive: true, force: true });
    await rm(dlDir, { recursive: true, force: true });
  });

  const started = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
    env,
    input: `console.log("SPACES=" + (await listTaskSpaces()).length);`,
  });
  assert.equal(started.status, 0, started.stdout + started.stderr);

  const listed = await fetch(`http://127.0.0.1:${gatewayPort}/api/shared-paths`);
  assert.equal(listed.status, 200);
  const listBody = await listed.json();
  assert.equal(listBody.ok, true);
  assert.deepEqual(listBody.paths, [
    { path: "/vol1/1000/Media", displayPath: "存储空间1/admin 的文件/Media" },
    { path: "/vol1/1000/Downloads", displayPath: "存储空间1/admin 的文件/Downloads" },
  ]);

  const badDelete = await fetch(`http://127.0.0.1:${gatewayPort}/api/shared-paths/delete`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path: "relative/path" }),
  });
  assert.equal(badDelete.status, 400);

  const removed = await fetch(`http://127.0.0.1:${gatewayPort}/api/shared-paths/delete`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path: "/vol1/1000/Media" }),
  });
  assert.equal(removed.status, 200, await removed.clone().text());
  const removedBody = await removed.json();
  assert.equal(removedBody.ok, true);
  assert.deepEqual(removedBody.paths.map((p) => p.path), ["/vol1/1000/Downloads"]);

  // The admin-selected folder can then be used as the download directory.
  const setDir = await fetch(`http://127.0.0.1:${gatewayPort}/api/files`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ downloadDir: dlDir }),
  });
  assert.equal(setDir.status, 200, await setDir.clone().text());
  assert.equal((await setDir.json()).downloadDir, dlDir);

  const sdk = await fetch(`http://127.0.0.1:${gatewayPort}/vendor/trim-web-app.js`);
  assert.equal(sdk.status, 200);
  assert.match(sdk.headers.get("content-type") || "", /javascript/);
  assert.match(await sdk.text(), /pickSharedFile/);

  const callback = await fetch(`http://127.0.0.1:${gatewayPort}/auth-callback.html`);
  assert.equal(callback.status, 200);
  assert.match(await callback.text(), /parseAppAuthCallback/);

  const html = await (await fetch(`http://127.0.0.1:${gatewayPort}/`)).text();
  assert.match(html, /pickSharedFolder/);
  assert.match(html, /shared-paths/);
});

test("gateway: shared-paths reports a clear error when no trim token is available", async (t) => {
  const home = await makeHome();
  const gatewayPort = await freePort();
  const env = {
    FNAB_HOME: home,
    FNAB_GATEWAY_PORT: String(gatewayPort),
    FNAB_GATEWAY_DEV: "1",
    FNAB_WWW_DIR: path.join(root, "web"),
    FNAB_TRIM_API_SOCKET: path.join(home, "missing.sock"),
    TRIM_API_TOKEN: "",
  };
  t.after(async () => {
    await stopBridge(home);
  });
  const started = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
    env,
    input: `console.log("OK");`,
  });
  assert.equal(started.status, 0, started.stdout + started.stderr);
  const res = await fetch(`http://127.0.0.1:${gatewayPort}/api/shared-paths`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, false);
  assert.match(body.error, /令牌|api-scope/);
});

test("trim-api: convertPaths handles direct array responses and special characters", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fnb-trim-arr-"));
  const socketPath = path.join(dir, "apiscope.sock");
  const special = "/vol1/1000/资料 100% #1 & 测试";
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      res.setHeader("Content-Type", "application/json");
      if (body.data.path[0] === "wrapped") {
        res.end(JSON.stringify({ code: 0, data: { result: [{ path: special, semanticPath: "存储空间1/资料 100% #1 & 测试" }] } }));
      } else if (body.data.path[0] === "empty") {
        res.end(JSON.stringify({ code: 0, data: {} }));
      } else {
        res.end(JSON.stringify({ code: 0, data: [{ path: special, semanticPath: "存储空间1/直接数组/资料 100% #1 & 测试" }] }));
      }
    });
  });
  await new Promise((r) => server.listen(socketPath, r));
  t.after(async () => {
    await new Promise((r) => server.close(r));
    await rm(dir, { recursive: true, force: true });
  });

  const api = createTrimApi({ socketPath, token: "test-token", appName: "fn-agent-browser" });
  const direct = await api.convertPaths([special], "zh-CN");
  assert.equal(direct.ok, true);
  assert.equal(direct.map[special], "存储空间1/直接数组/资料 100% #1 & 测试");

  const wrapped = await api.convertPaths(["wrapped"], "zh-CN");
  assert.equal(wrapped.ok, true);
  assert.equal(wrapped.map[special], "存储空间1/资料 100% #1 & 测试");

  const empty = await api.convertPaths(["empty"], "zh-CN");
  assert.equal(empty.ok, true);
  assert.deepEqual(empty.map, {});
});

test("gateway: DELETE profile/token does not double-decode percent escapes", async (t) => {
  const home = await makeHome();
  const gatewayPort = await freePort();
  const env = {
    FNAB_HOME: home,
    FNAB_GATEWAY_PORT: String(gatewayPort),
    FNAB_GATEWAY_DEV: "1",
    FNAB_WWW_DIR: path.join(root, "web"),
  };
  t.after(async () => {
    await stopBridge(home);
  });
  const started = await runCli(["nodejs", "--sdk-path", SDK_PATH], { env, input: `console.log("OK");` });
  assert.equal(started.status, 0, started.stdout + started.stderr);

  const req = (rawPath) =>
    new Promise((resolve, reject) => {
      const r = http.request({ host: "127.0.0.1", port: gatewayPort, path: rawPath, method: "DELETE" }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      });
      r.on("error", reject);
      r.end();
    });

  // Single-decoded %25 -> literal '%' (must not throw URIError 500 or double-decode).
  assert.equal(await req("/api/profiles/p-12345678%25"), 404);
  assert.equal(await req("/api/profiles/..%252f.."), 404);
  assert.equal(await req("/api/profiles/bad%ZZ"), 400);
  assert.equal(await req("/api/tokens/tok%25"), 404);
  assert.equal(await req("/api/tokens/..%252fsecret"), 404);
  assert.equal(await req("/api/tokens/bad%ZZ"), 400);
});
