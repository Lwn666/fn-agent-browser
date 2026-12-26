import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeHome, runCli, stopBridge, SDK_PATH } from "./helpers.mjs";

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

async function api(port, method, apiPath, body) {
  const res = await fetch(`http://127.0.0.1:${port}${apiPath}`, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

test("Z10: a remote script calling process.exit() ends only its round, not the bridge", async (t) => {
  const home = await makeHome();
  const gatewayPort = await freePort();
  const remotePort = await freePort();
  const env = {
    FNAB_HOME: home,
    FNAB_GATEWAY_PORT: String(gatewayPort),
    FNAB_GATEWAY_DEV: "1",
    FNAB_WWW_DIR: path.join(root, "web"),
    FNAB_REMOTE_PORT: String(remotePort),
    FNAB_REMOTE_HOST: "127.0.0.1",
  };
  t.after(() => stopBridge(home));
  const boot = await runCli(["nodejs", "--sdk-path", SDK_PATH], { env, input: "await listTaskSpaces()" });
  assert.equal(boot.status, 0, boot.stdout + boot.stderr);
  const tok = await api(gatewayPort, "POST", "/api/tokens", { name: "z10" });
  assert.equal(tok.status, 200);
  const exited = await runCli(
    ["nodejs", "--remote", `127.0.0.1:${remotePort}`, "--token", tok.data.token],
    { env: { FNAB_HOME: "/nonexistent-use-remote" }, input: 'console.log("Z10 before exit"); process.exit(0);' },
  );
  assert.match(exited.stdout, /Z10 before exit/);
  // The bridge must still answer afterwards.
  const after = await runCli(["nodejs", "--sdk-path", SDK_PATH], { env, input: 'console.log("ALIVE=" + (await listTaskSpaces()).length)' });
  assert.equal(after.status, 0, after.stdout + after.stderr);
  assert.match(after.stdout, /ALIVE=\d+/);
  const st = await api(gatewayPort, "GET", "/api/state");
  assert.equal(st.status, 200);
});

test("Z12: the MCP server exits when its parent bridge disappears", async (t) => {
  const port = await freePort();
  // Spawn a dummy "parent" that we kill right after the MCP server starts.
  const parent = spawn(process.execPath, ["-e", "setTimeout(()=>{}, 60000)"], { stdio: "ignore" });
  const child = spawn(process.execPath, [MCP_SCRIPT, "--http", "--host", "127.0.0.1", "--port", String(port), "--remote", "127.0.0.1:1"], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, FNAB_MCP_PARENT_PID: String(parent.pid) },
  });
  t.after(() => {
    try { parent.kill("SIGKILL"); } catch { /* ignore */ }
    try { child.kill("SIGKILL"); } catch { /* ignore */ }
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("mcp did not start")), 10000);
    child.stderr.on("data", (chunk) => {
      if (String(chunk).includes("listening")) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  parent.kill("SIGKILL");
  const code = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve("timeout"), 10000);
    child.once("exit", (c) => {
      clearTimeout(timer);
      resolve(c);
    });
  });
  assert.notEqual(code, "timeout", "MCP server should exit when its parent is gone");
});

test("MCP HTTP: OPTIONS preflight only allows same-origin requests", async (t) => {
  const port = await freePort();
  const child = spawn(process.execPath, [MCP_SCRIPT, "--http", "--host", "127.0.0.1", "--port", String(port), "--remote", "127.0.0.1:1"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => child.kill("SIGKILL"));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("mcp did not start")), 10000);
    child.stderr.on("data", (chunk) => {
      if (String(chunk).includes("listening")) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  const bad = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "OPTIONS",
    headers: { Origin: "http://127.0.0.1:9999", "Access-Control-Request-Method": "POST" },
  });
  assert.equal(bad.status, 204);
  assert.equal(bad.headers.get("access-control-allow-origin"), null);
  const good = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "OPTIONS",
    headers: { Origin: `http://127.0.0.1:${port}`, "Access-Control-Request-Method": "POST" },
  });
  assert.equal(good.status, 204);
  assert.equal(good.headers.get("access-control-allow-origin"), `http://127.0.0.1:${port}`);
});

test("Z11: a new profile's Chrome cold start does not interrupt another caller's running round", async (t) => {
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
  t.after(() => stopBridge(home));
  const boot = await runCli(["nodejs", "--sdk-path", SDK_PATH], { env, input: "await listTaskSpaces()" });
  assert.equal(boot.status, 0, boot.stdout + boot.stderr);
  const tok = await api(gatewayPort, "POST", "/api/tokens", { name: "z11" });
  assert.equal(tok.status, 200);

  // Use a local page so this concurrency check doesn't depend on Internet access.
  const http = await import("node:http");
  const page = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<!doctype html><title>Z11</title>");
  });
  await new Promise((resolve) => page.listen(0, "127.0.0.1", resolve));
  t.after(() => page.close());

  // Local caller: long-running round (about 8s of ticks) on the default profile.
  const local = spawn(path.join(root, "bin/fn-agent-browser"), ["nodejs", "--sdk-path", SDK_PATH], {
    env: { ...process.env, FNAB_HOME: home, FNAB_ALLOW_LOOPBACK: "1" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  // Register before any await: a failed round may close before the remote one starts.
  const localClosed = new Promise((resolve) => local.once("close", resolve));
  let localOut = "";
  local.stdout.on("data", (c) => (localOut += c));
  local.stderr.on("data", (c) => (localOut += c));
  local.stdin.end(`
    const task = await createTaskSpace("z11-local");
    const p = task.page("p1");
    await p.goto("http://127.0.0.1:${page.address().port}/");
    for (let i = 0; i < 8; i++) {
      await p.title();
      await new Promise((r) => setTimeout(r, 1000));
      console.log("TICK=" + i);
    }
  `);
  await new Promise((r) => setTimeout(r, 1500));
  // Remote token: first use cold-starts its own profile's Chrome.
  const remote = await runCli(
    ["nodejs", "--remote", `127.0.0.1:${remotePort}`, "--token", tok.data.token],
    { env: { FNAB_HOME: "/nonexistent-use-remote" }, input: 'const task = await createTaskSpace("z11-remote"); console.log("REMOTE_OK");' },
  );
  assert.equal(remote.status, 0, remote.stdout + remote.stderr);
  assert.match(remote.stdout, /REMOTE_OK/);
  const localCode = await localClosed;
  assert.equal(localCode, 0, localOut);
  assert.match(localOut, /TICK=7/, localOut);
});

test("Z13: symlinks in subdirectories of remote-readable dirs are scrubbed before a round", async (t) => {
  const home = await makeHome();
  const gatewayPort = await freePort();
  const remotePort = await freePort();
  const env = {
    FNAB_HOME: home,
    FNAB_GATEWAY_PORT: String(gatewayPort),
    FNAB_GATEWAY_DEV: "1",
    FNAB_WWW_DIR: path.join(root, "web"),
    FNAB_REMOTE_PORT: String(remotePort),
    FNAB_REMOTE_HOST: "127.0.0.1",
  };
  t.after(() => stopBridge(home));
  const boot = await runCli(["nodejs", "--sdk-path", SDK_PATH], { env, input: "await listTaskSpaces()" });
  assert.equal(boot.status, 0, boot.stdout + boot.stderr);
  const tok = await api(gatewayPort, "POST", "/api/tokens", { name: "z13" });
  assert.equal(tok.status, 200);
  const key = `token_${tok.data.id}`;
  const { mkdir, symlink } = await import("node:fs/promises");
  const { existsSync } = await import("node:fs");
  const targets = [
    path.join(home, "ego-state", key, "sub", "lnk"),
    path.join(home, "remote-downloads", key, "sub", "lnk"),
    path.join(home, "remote-downloads", key, "waiters", "sub", "lnk"),
    path.join(home, "shots", key, "sub", "lnk"),
  ];
  for (const link of targets) {
    await mkdir(path.dirname(link), { recursive: true });
    await symlink(path.join(home, "state.json"), link).catch(() => {});
  }
  const remote = await runCli(
    ["nodejs", "--remote", `127.0.0.1:${remotePort}`, "--token", tok.data.token],
    { env: { FNAB_HOME: "/nonexistent-use-remote" }, input: `
      const fs = await import("node:fs/promises");
      const path = await import("node:path");
      const own = process.env.EGO_BROWSER_STATE_DIR;
      try { const t = await fs.readFile(path.join(own, "sub", "lnk"), "utf8"); console.log("READ=" + t.length); } catch (e) { console.log("READ=" + e.code); }
    ` },
  );
  assert.equal(remote.status, 0, remote.stdout + remote.stderr);
  assert.match(remote.stdout, /READ=ENOENT/);
  for (const link of targets) assert.equal(existsSync(link), false, `link should be removed: ${link}`);
});

test("Z14: a non-empty directory in waiters/ does not crash the remote host on download cleanup", async (t) => {
  const http = await import("node:http");
  const server = http.createServer((req, res) => {
    if (req.url === "/file") {
      res.writeHead(200, { "content-type": "application/octet-stream", "content-disposition": 'attachment; filename="hello.txt"' });
      res.end("downloaded-content");
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end('<!doctype html><title>Files</title><a id="dl" href="/file" download="hello.txt">dl</a>');
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const home = await makeHome();
  const gatewayPort = await freePort();
  const remotePort = await freePort();
  const { mkdtemp } = await import("node:fs/promises");
  const os = await import("node:os");
  const downloadDir = await mkdtemp(path.join(os.tmpdir(), "fnb-dl-"));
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
    await new Promise((r) => server.close(r));
    const { rm } = await import("node:fs/promises");
    await rm(downloadDir, { recursive: true, force: true });
  });
  const boot = await runCli(["nodejs", "--sdk-path", SDK_PATH], { env, input: "await listTaskSpaces()" });
  assert.equal(boot.status, 0, boot.stdout + boot.stderr);
  const tok = await api(gatewayPort, "POST", "/api/tokens", { name: "z14" });
  assert.equal(tok.status, 200);
  await api(gatewayPort, "POST", "/api/files", { allowDownloads: true, downloadDir });
  const remote = await runCli(
    ["nodejs", "--remote", `127.0.0.1:${remotePort}`, "--token", tok.data.token],
    { env: { FNAB_HOME: "/nonexistent-use-remote" }, input: `
      const fs = await import("node:fs/promises");
      const path = await import("node:path");
      const task = await createTaskSpace("z14");
      const p = task.page("p1");
      await p.goto(${JSON.stringify(base + "/")});
      const dir = path.join(globalThis.FNAB_DOWNLOAD_DIR, "waiters", "evil-sub");
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, "x"), "x");
      const pending = p.waitForEvent("download", { timeout: 8000 });
      await p.click("#dl");
      const dl = await pending;
      console.log("DL=" + dl.suggestedFilename() + " FAIL=" + (await dl.failure()));
      console.log("AFTER=" + (await p.title()));
      await fs.rm(dir, { recursive: true, force: true });
    ` },
  );
  assert.equal(remote.status, 0, remote.stdout + remote.stderr);
  assert.match(remote.stdout, /DL=hello\.txt FAIL=null/);
  assert.match(remote.stdout, /AFTER=Files/);
});
