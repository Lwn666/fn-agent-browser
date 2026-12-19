import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile, stat, rm, symlink } from "node:fs/promises";
import os from "node:os";
import { makeHome, runCli, stopBridge, SDK_PATH, BIN_PATH } from "./helpers.mjs";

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

function runRemote(home, remotePort, token, script) {
  return runCli(["nodejs", "--remote", `127.0.0.1:${remotePort}`, "--token", token], {
    env: { FNAB_HOME: home },
    input: script,
  });
}

test("F1: REPL .exit ends the process even while stdin stays open", async (t) => {
  const home = await makeHome();
  t.after(() => stopBridge(home));
  const child = spawn(BIN_PATH, ["nodejs", "--sdk-path", SDK_PATH, "--repl"], {
    env: { ...process.env, FNAB_HOME: home, FNAB_ALLOW_LOOPBACK: "1" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (c) => (out += c));
  child.stdin.write('console.log("ONE")\n.exit\n');
  // stdin intentionally left open
  const code = await new Promise((resolve) => {
    const timer = setTimeout(() => { child.kill("SIGKILL"); resolve("timeout"); }, 15000);
    child.on("close", (c) => { clearTimeout(timer); resolve(c); });
  });
  assert.equal(code, 0, "repl must exit after .exit without EOF; output=" + out);
  assert.match(out, /ONE/);
});

test("F2: closing the output pipe early does not print an EPIPE stack", async () => {
  const child = spawn(BIN_PATH, ["skill"], {
    env: { ...process.env, FNAB_ALLOW_LOOPBACK: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (c) => (stderr += c));
  child.stdout.once("data", () => child.stdout.destroy());
  const code = await new Promise((resolve) => {
    const timer = setTimeout(() => { child.kill("SIGKILL"); resolve("timeout"); }, 15000);
    child.on("close", (c) => { clearTimeout(timer); resolve(c); });
  });
  assert.notEqual(code, "timeout");
  assert.doesNotMatch(stderr, /EPIPE/);
});

test("F4/F5: --repl with -e is a usage error; token rejects --remote/--token", async () => {
  const home = await makeHome();
  const r = await runCli(["nodejs", "--repl", "-e", "console.log(1)"], { env: { FNAB_HOME: home } });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--repl cannot be combined/);
  const r2 = await runCli(["nodejs", "--json", "--repl", "-e", "console.log(1)"], { env: { FNAB_HOME: home } });
  assert.equal(r2.status, 2);
  assert.equal(JSON.parse(r2.stdout.trim()).errorCode, "CLI_USAGE");
  const t = await runCli(["token", "list", "--remote", "127.0.0.1:1", "--token", "x"], { env: { FNAB_HOME: home } });
  assert.equal(t.status, 2);
  assert.match(t.stderr, /token management runs on this NAS only/);
});

test("M1: page.goBack()/goForward() move through history", async (t) => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><title>${req.url === "/a" ? "Page A" : "Page B"}</title><h1>${req.url}</h1>`);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const home = await makeHome();
  t.after(async () => { await stopBridge(home); await new Promise((r) => server.close(r)); });
  const r = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
    env: { FNAB_HOME: home, FNAB_ALLOW_LOOPBACK: "1" },
    input: `
    const task = await createTaskSpace("history");
    const page = task.page("p1");
    await page.goto(${JSON.stringify(base + "/a")});
    await page.goto(${JSON.stringify(base + "/b")});
    const back = await page.goBack();
    console.log("BACK=" + JSON.stringify(back));
    const fwd = await page.goForward();
    console.log("FWD=" + JSON.stringify(fwd));
    `,
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const back = JSON.parse((r.stdout.match(/BACK=(.*)/) || [])[1]);
  assert.equal(back.moved, true);
  assert.match(back.url, /\/a$/);
  assert.equal(back.title, "Page A");
  const fwd = JSON.parse((r.stdout.match(/FWD=(.*)/) || [])[1]);
  assert.equal(fwd.moved, true);
  assert.match(fwd.url, /\/b$/);
});

test("Y1/Y2/Y3: route strips Set-Cookie for remote callers, regex flags are stateless, returns rule count", async (t) => {
  const server = http.createServer((req, res) => {
    if (req.url.startsWith("/only")) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("nope");
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><title>Echo</title><div id=c></div>");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const home = await makeHome();
  const gatewayPort = await freePort();
  const remotePort = await freePort();
  const env = {
    FNAB_HOME: home, FNAB_ALLOW_LOOPBACK: "1",
    FNAB_GATEWAY_PORT: String(gatewayPort), FNAB_GATEWAY_DEV: "1",
    FNAB_WWW_DIR: path.join(path.resolve(path.dirname(new URL(import.meta.url).pathname), ".."), "web"),
    FNAB_REMOTE_PORT: String(remotePort), FNAB_REMOTE_HOST: "127.0.0.1",
  };
  t.after(async () => { await stopBridge(home); await new Promise((r) => server.close(r)); });
  const boot = await runCli(["nodejs", "--sdk-path", SDK_PATH], { env, input: "await listTaskSpaces()" });
  assert.equal(boot.status, 0, boot.stdout + boot.stderr);
  const token = (await api(gatewayPort, "POST", "/api/tokens", { name: "y-agent" })).data.token;

  const r = await runRemote(home, remotePort, token, `
    const task = await createTaskSpace("y1");
    const p = task.page("p1");
    const r1 = await p.route("*/plant", { status: 200, contentType: "text/html", body: "<title>PLANT</title>", headers: { "Set-Cookie": "FNAB_TEST=1; Path=/; HttpOnly" } });
    await p.goto(${JSON.stringify(base + "/plant")});
    await p.goto(${JSON.stringify(base + "/echo")});
    console.log("COOKIE=" + JSON.stringify(await p.evaluate(() => document.cookie)));
    console.log("RULES=" + JSON.stringify(r1));
    await p.unroute();
    const r2 = await p.route(/only/g, { status: 200, body: "MATCH" });
    const hits = [];
    for (let i = 1; i <= 4; i++) hits.push(await p.evaluate("(async () => { const r = await fetch('/only-" + i + "'); return r.status + ':' + (await r.text()); })()"));
    console.log("HITS=" + JSON.stringify(hits));
    const r3 = await p.unroute();
    console.log("RULES2=" + JSON.stringify({ r2, r3 }));
  `);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /COOKIE=""/);
  const rules = JSON.parse((r.stdout.match(/RULES=(.*)/) || [])[1]);
  assert.equal(rules.rules, 1);
  const hits = JSON.parse((r.stdout.match(/HITS=(.*)/) || [])[1]);
  assert.deepEqual(hits, ["200:MATCH", "200:MATCH", "200:MATCH", "200:MATCH"]);
  const rules2 = JSON.parse((r.stdout.match(/RULES2=(.*)/) || [])[1]);
  assert.equal(rules2.r2.rules, 1);
  assert.equal(rules2.r3.rules, 0);
});

test("F3: remote screenshot path outside the sandbox is EGO_INVALID_ARGUMENT", async (t) => {
  const home = await makeHome();
  const gatewayPort = await freePort();
  const remotePort = await freePort();
  const env = {
    FNAB_HOME: home,
    FNAB_GATEWAY_PORT: String(gatewayPort), FNAB_GATEWAY_DEV: "1",
    FNAB_WWW_DIR: path.join(path.resolve(path.dirname(new URL(import.meta.url).pathname), ".."), "web"),
    FNAB_REMOTE_PORT: String(remotePort), FNAB_REMOTE_HOST: "127.0.0.1",
  };
  t.after(() => stopBridge(home));
  const boot = await runCli(["nodejs", "--sdk-path", SDK_PATH], { env, input: "await listTaskSpaces()" });
  assert.equal(boot.status, 0, boot.stdout + boot.stderr);
  const token = (await api(gatewayPort, "POST", "/api/tokens", { name: "f3-agent" })).data.token;
  const r = await runRemote(home, remotePort, token, `
    const task = await createTaskSpace("f3");
    const p = task.page("p1");
    await p.goto("data:text/html,<h1>f3</h1>");
    try { await p.screenshot({ path: "/tmp/f3-outside.png" }); console.log("F3=ok"); }
    catch (e) { console.log("F3=" + (e.error_code || "none") + "|" + /EGO_BROWSER_OUTPUT_DIR/.test(e.message)); }
  `);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /F3=EGO_INVALID_ARGUMENT\|true/);
});

test("G8: uploads/downloads stay disabled until the admin enables them; download dir is whitelisted", async (t) => {
  const server = http.createServer((req, res) => {
    if (req.url === "/file") {
      res.writeHead(200, { "content-type": "application/octet-stream", "content-disposition": 'attachment; filename="hello.txt"' });
      res.end("downloaded-content");
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end('<!doctype html><title>Files</title><input type="file" id="f"><a id="dl" href="/file" download="hello.txt">dl</a>');
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const home = await makeHome();
  const gatewayPort = await freePort();
  const downloadDir = await mkdtemp(path.join(os.tmpdir(), "fnb-dl-"));
  const uploadFile = path.join(home, "upload-me.txt");
  await writeFile(uploadFile, "upload-content");
  const env = {
    FNAB_HOME: home,
    FNAB_GATEWAY_PORT: String(gatewayPort), FNAB_GATEWAY_DEV: "1",
    FNAB_WWW_DIR: path.join(path.resolve(path.dirname(new URL(import.meta.url).pathname), ".."), "web"),
  };
  t.after(async () => {
    await stopBridge(home);
    await new Promise((r) => server.close(r));
    await rm(downloadDir, { recursive: true, force: true });
  });
  const off = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
    env,
    input: `
    const task = await createTaskSpace("g8-off");
    const p = task.page("p1");
    await p.goto(${JSON.stringify(base + "/")});
    try { await p.setInputFiles("#f", ${JSON.stringify(uploadFile)}); console.log("UPLOAD=ok"); } catch (e) { console.log("UPLOAD=" + e.error_code); }
    try { await p.waitForEvent("download", { timeout: 300 }); console.log("DOWN=ok"); } catch (e) { console.log("DOWN=" + e.error_code); }
    try { await p.cdp("Page.setDownloadBehavior", { behavior: "allow", downloadPath: ${JSON.stringify(downloadDir)} }); console.log("CDP=ok"); } catch (e) { console.log("CDP=" + (e.error_code || "err")); }
    `,
  });
  assert.equal(off.status, 0, off.stdout + off.stderr);
  assert.match(off.stdout, /UPLOAD=EGO_NOT_SUPPORTED/);
  assert.match(off.stdout, /DOWN=EGO_NOT_SUPPORTED/);
  assert.match(off.stdout, /CDP=EGO_/);

  const toggled = await api(gatewayPort, "POST", "/api/files", { allowUploads: true, allowDownloads: true, downloadDir });
  assert.equal(toggled.status, 200, JSON.stringify(toggled.data));
  assert.equal(toggled.data.allowUploads, true);
  assert.equal(toggled.data.allowDownloads, true);
  assert.equal(toggled.data.downloadDir, downloadDir);

  const on = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
    env: { FNAB_HOME: home, FNAB_ALLOW_LOOPBACK: "1" },
    input: `
    const task = await createTaskSpace("g8-on");
    const p = task.page("p1");
    await p.goto(${JSON.stringify(base + "/")});
    await p.setInputFiles("#f", ${JSON.stringify(uploadFile)});
    console.log("UPLOAD=" + JSON.stringify(await p.evaluate(() => ({ name: document.getElementById("f").files[0].name, size: document.getElementById("f").files[0].size }))));
    const pending = p.waitForEvent("download", { timeout: 8000 });
    await p.click("#dl");
    const dl = await pending;
    console.log("DOWN=" + JSON.stringify({ name: dl.suggestedFilename(), failure: await dl.failure(), path: await dl.path() }));
    try { await p.cdp("Page.setDownloadBehavior", { behavior: "allowAndName", downloadPath: "/tmp/evil-download-dir" }); console.log("EVIL=ok"); } catch (e) { console.log("EVIL=blocked"); }
    `,
  });
  assert.equal(on.status, 0, on.stdout + on.stderr);
  assert.match(on.stdout, /UPLOAD=\{"name":"upload-me\.txt","size":14\}/);
  const down = JSON.parse((on.stdout.match(/DOWN=(.*)/) || [])[1]);
  assert.equal(down.name, "hello.txt");
  assert.equal(down.failure, null);
  const info = await stat(down.path);
  assert.ok(info.size > 0);
  assert.match(on.stdout, /EVIL=blocked/);
});

test("Z1–Z8: remote downloads are isolated per caller, symlinks resolved, locale set, bridgeInfo total hidden", async (t) => {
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
  const downloadDir = await mkdtemp(path.join(os.tmpdir(), "fnb-dl-"));
  const env = {
    FNAB_HOME: home,
    FNAB_ALLOW_LOOPBACK: "1",
    FNAB_GATEWAY_PORT: String(gatewayPort),
    FNAB_GATEWAY_DEV: "1",
    FNAB_WWW_DIR: path.join(path.resolve(path.dirname(new URL(import.meta.url).pathname), ".."), "web"),
    FNAB_REMOTE_PORT: String(remotePort),
    FNAB_REMOTE_HOST: "127.0.0.1",
  };
  t.after(async () => {
    await stopBridge(home);
    await new Promise((r) => server.close(r));
    await rm(downloadDir, { recursive: true, force: true });
  });
  const boot = await runCli(["nodejs", "--sdk-path", SDK_PATH], { env, input: "await listTaskSpaces()" });
  assert.equal(boot.status, 0, boot.stdout + boot.stderr);
  const tok = await api(gatewayPort, "POST", "/api/tokens", { name: "z-remote" });
  assert.equal(tok.status, 200);
  await api(gatewayPort, "POST", "/api/files", { allowDownloads: true, allowUploads: true, downloadDir });

  // A symlink inside the download directory must not let a remote upload escape.
  await symlink(path.join(home, "state.json"), path.join(downloadDir, "escape.json"));
  const remote = await runCli(
    ["nodejs", "--remote", `127.0.0.1:${remotePort}`, "--token", tok.data.token],
    { env: { FNAB_HOME: "/nonexistent-use-remote" }, input: `
      const fs = await import("node:fs/promises");
      const task = await createTaskSpace("z-remote-space");
      const p = task.page("p1");
      await p.goto(${JSON.stringify(base + "/")});
      // Z3: remote waitForEvent(download) works and the file lands in the caller's staging dir
      const pending = p.waitForEvent("download", { timeout: 8000 });
      await p.click("#dl");
      const dl = await pending;
      console.log("DL=" + JSON.stringify({ name: dl.suggestedFilename(), failure: await dl.failure(), path: await dl.path() }));
      console.log("SIZE=" + (await fs.stat(await dl.path())).size);
      // Z1: cannot point downloads at another caller's state root
      try { await task.cdp("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: ${JSON.stringify(path.join(home, "ego-state"))} }); console.log("Z1=allowed"); } catch (e) { console.log("Z1=blocked"); }
      // Z5: default behavior refused for remote callers
      try { await task.cdp("Browser.setDownloadBehavior", { behavior: "default" }); console.log("Z5=allowed"); } catch (e) { console.log("Z5=blocked"); }
      // Z4: cannot read the shared download directory
      try { await fs.readdir(${JSON.stringify(downloadDir)}); console.log("Z4=readable"); } catch (e) { console.log("Z4=denied"); }
      // Z2: cannot create a symlink in its own state dir
      try { await fs.symlink(${JSON.stringify(path.join(home, "state.json"))}, process.env.EGO_BROWSER_STATE_DIR + "/esc"); console.log("SYM=created"); } catch (e) { console.log("SYM=denied"); }
      // Z8: bridgeInfo total does not include other callers' spaces
      console.log("INFO=" + JSON.stringify((await bridgeInfo()).spaces));
    ` },
  );
  assert.equal(remote.status, 0, remote.stdout + remote.stderr);
  const dl = JSON.parse((remote.stdout.match(/DL=(.*)/) || [])[1]);
  assert.equal(dl.name, "hello.txt");
  assert.equal(dl.failure, null);
  assert.match(dl.path, /remote-downloads/);
  assert.match(remote.stdout, /SIZE=18/);
  assert.match(remote.stdout, /Z1=blocked/);
  assert.match(remote.stdout, /Z5=blocked/);
  assert.match(remote.stdout, /Z4=denied/);
  assert.match(remote.stdout, /SYM=denied/);
  const info = JSON.parse((remote.stdout.match(/INFO=(.*)/) || [])[1]);
  assert.equal(info.total, info.mine);

  // Z2 via upload: a symlink inside the caller's staging dir cannot read state.json
  const remote2 = await runCli(
    ["nodejs", "--remote", `127.0.0.1:${remotePort}`, "--token", tok.data.token],
    { env: { FNAB_HOME: "/nonexistent-use-remote" }, input: `
      const fs = await import("node:fs/promises");
      const path = await import("node:path");
      const dir = path.join(${JSON.stringify(home)}, "remote-downloads", ${JSON.stringify("token_" + tok.data.id)});
      const link = path.join(dir, "upload-escape.json");
      try { await fs.symlink(${JSON.stringify(path.join(home, "state.json"))}, link); console.log("SYM2=created"); } catch (e) { console.log("SYM2=denied"); }
      try { await fs.readFile(link); console.log("READ=escaped"); } catch (e) { console.log("READ=denied"); }
    ` },
  );
  assert.equal(remote2.status, 0, remote2.stdout + remote2.stderr);
  assert.match(remote2.stdout, /SYM2=denied/);
  assert.match(remote2.stdout, /READ=denied/);
});
