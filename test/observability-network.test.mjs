import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeHome, runCli, stopBridge, SDK_PATH } from "./helpers.mjs";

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

async function api(port, method, apiPath, body) {
  const res = await fetch(`http://127.0.0.1:${port}${apiPath}`, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

test("G5: bridgeInfo reports version, caller and own space count", async (t) => {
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
  const local = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
    env,
    input: `
    const info = await bridgeInfo();
    console.log("LOCAL=" + JSON.stringify(info));
    await createTaskSpace("info-space");
    const info2 = await bridgeInfo();
    console.log("LOCAL2=" + JSON.stringify(info2));
    `,
  });
  assert.equal(local.status, 0, local.stdout + local.stderr);
  const info = JSON.parse((local.stdout.match(/LOCAL=(.*)/) || [])[1]);
  assert.equal(info.app, "fn-agent-browser");
  assert.match(info.version, /^\d+\.\d+\.\d+$/);
  // Dev/test bridges connect without SO_PEERCRED, so the caller is "dev";
  // the installed app reports kind "local" with "uid <n>".
  assert.ok(["local", "dev"].includes(info.caller.kind), info.caller.kind);
  assert.match(info.caller.name, /^(uid \d+|dev)$/);
  assert.equal(typeof info.uptimeSec, "number");
  assert.match(String(info.chromeVersion), /Chrome/);
  assert.equal(info.spaces.mine, 0);
  assert.equal(info.remote.port, remotePort);
  const info2 = JSON.parse((local.stdout.match(/LOCAL2=(.*)/) || [])[1]);
  assert.equal(info2.spaces.mine, 1);

  const created = await api(gatewayPort, "POST", "/api/tokens", { name: "info-agent" });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const remote = await runCli(
    ["nodejs", "--remote", `127.0.0.1:${remotePort}`, "--token", created.data.token],
    { env: { FNAB_HOME: home }, input: 'console.log("REMOTE=" + JSON.stringify(await bridgeInfo()))' },
  );
  assert.equal(remote.status, 0, remote.stdout + remote.stderr);
  const rinfo = JSON.parse((remote.stdout.match(/REMOTE=(.*)/) || [])[1]);
  assert.equal(rinfo.caller.kind, "remote");
  assert.equal(rinfo.caller.name, "info-agent");
  // The remote caller does not see the local caller's space.
  assert.equal(rinfo.spaces.mine, 0);
});

test("G12: page.networkLog records requests for the caller's own page", async (t) => {
  const server = http.createServer((req, res) => {
    if (req.url === "/style.css") {
      res.writeHead(200, { "content-type": "text/css" });
      res.end("h1{color:red}");
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end('<!doctype html><title>Net</title><link rel="stylesheet" href="/style.css"><h1>Net</h1>');
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const home = await makeHome();
  t.after(async () => {
    await stopBridge(home);
    await new Promise((r) => server.close(r));
  });
  const r = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
    env: { FNAB_HOME: home, FNAB_ALLOW_LOOPBACK: "1" },
    input: `
    const task = await createTaskSpace("net-space");
    const page = task.page("p1");
    await page.goto(${JSON.stringify(url)});
    const logs = await page.networkLog({ wait: 300 });
    console.log("LOGS=" + JSON.stringify(logs));
    await page.goto(${JSON.stringify(url + "?again=1")});
    const filtered = await page.networkLog({ filter: "style.css", wait: 200 });
    console.log("FILTERED=" + JSON.stringify(filtered));
    const after = await page.networkLog();
    console.log("AFTER=" + JSON.stringify(after));
    `,
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const logs = JSON.parse((r.stdout.match(/LOGS=(.*)/) || [])[1]);
  const doc = logs.find((e) => e.url === url);
  assert.ok(doc, JSON.stringify(logs));
  assert.equal(doc.method, "GET");
  assert.equal(doc.status, 200);
  assert.equal(doc.ok, true);
  assert.equal(doc.resourceType, "Document");
  const css = logs.find((e) => e.url.endsWith("/style.css"));
  assert.ok(css, JSON.stringify(logs));
  assert.equal(css.status, 200);
  // filter + clear: the reloaded page's stylesheet is the only match; the
  // call drained the buffer, so the following call is empty.
  const filtered = JSON.parse((r.stdout.match(/FILTERED=(.*)/) || [])[1]);
  assert.equal(filtered.length, 1, JSON.stringify(filtered));
  assert.match(filtered[0].url, /style\.css$/);
  assert.equal(filtered[0].resourceType, "Stylesheet");
  const after = JSON.parse((r.stdout.match(/AFTER=(.*)/) || [])[1]);
  assert.deepEqual(after, []);
});

test("R2: viewport, outer and screen sizes are consistent", async (t) => {
  const home = await makeHome();
  t.after(() => stopBridge(home));
  const r = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
    env: { FNAB_HOME: home },
    input: `
    const task = await createTaskSpace("r2-space");
    const page = task.page("p1");
    await page.goto("about:blank");
    const d = await page.evaluate(() => ({ iw: innerWidth, ih: innerHeight, ow: outerWidth, oh: outerHeight, sw: screen.width, sh: screen.height, aw: screen.availWidth, ah: screen.availHeight }));
    console.log("DIMS=" + JSON.stringify(d));
    `,
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const d = JSON.parse((r.stdout.match(/DIMS=(.*)/) || [])[1]);
  assert.equal(d.iw, d.ow, "innerWidth should equal outerWidth");
  assert.equal(d.sw, d.ow, "screen.width should equal outerWidth");
  assert.equal(d.sh, d.oh, "screen.height should equal outerHeight");
  assert.equal(d.aw, d.sw, "availWidth should equal screen.width");
  assert.equal(d.ah, d.sh, "availHeight should equal screen.height");
});

test("W1/W3: networkLog ok reflects success, and filter accepts string/RegExp/object", async (t) => {
  const server = http.createServer((req, res) => {
    if (req.url === "/missing") {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("nope");
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><title>OK</title><h1>OK</h1>");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const home = await makeHome();
  t.after(async () => {
    await stopBridge(home);
    await new Promise((r) => server.close(r));
  });
  const r = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
    env: { FNAB_HOME: home, FNAB_ALLOW_LOOPBACK: "1" },
    input: `
    const task = await createTaskSpace("net-w1");
    const page = task.page("p1");
    await page.goto(${JSON.stringify(base + "/missing")}).catch(() => {});
    const notFound = await page.networkLog({ wait: 300 });
    console.log("NOTFOUND=" + JSON.stringify(notFound.map((e) => ({ url: e.url, status: e.status, ok: e.ok, error: e.error || null }))));
    await page.goto(${JSON.stringify(base + "/ok")});
    const all = await page.networkLog({ wait: 300, clear: false });
    console.log("ALL=" + JSON.stringify(all.map((e) => ({ url: e.url, status: e.status, ok: e.ok }))));
    const byObj = await page.networkLog({ clear: false, filter: { resourceType: "document", status: 200 } });
    console.log("OBJ=" + JSON.stringify(byObj.map((e) => e.url)));
    const byRe = await page.networkLog({ clear: false, filter: /\\/OK$/i });
    console.log("RE=" + JSON.stringify(byRe.map((e) => e.url)));
    const byUpper = await page.networkLog({ filter: "DOCUMENT" });
    console.log("UPPER=" + JSON.stringify(byUpper.map((e) => e.url)));
    `,
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const notFound = JSON.parse((r.stdout.match(/NOTFOUND=(.*)/) || [])[1]);
  const missing = notFound.find((e) => e.url.endsWith("/missing"));
  assert.ok(missing, JSON.stringify(notFound));
  assert.equal(missing.status, 404);
  assert.equal(missing.ok, false, "404 must not be ok:true");
  // A 404 with a body may complete without loadingFailed; ok is false via the
  // HTTP status, and error is only present when Chromium reports one.
  assert.ok(missing.error || missing.status >= 400, "404 should be marked failed");
  const all = JSON.parse((r.stdout.match(/ALL=(.*)/) || [])[1]);
  const okDoc = all.find((e) => e.url.endsWith("/ok"));
  assert.ok(okDoc, JSON.stringify(all));
  assert.equal(okDoc.ok, true);
  assert.equal(okDoc.status, 200);
  const byObj = JSON.parse((r.stdout.match(/OBJ=(.*)/) || [])[1]);
  assert.ok(byObj.some((u) => u.endsWith("/ok")), JSON.stringify(byObj));
  assert.ok(!byObj.some((u) => u.endsWith("/missing")), JSON.stringify(byObj));
  const byRe = JSON.parse((r.stdout.match(/RE=(.*)/) || [])[1]);
  assert.ok(byRe.some((u) => u.endsWith("/ok")), JSON.stringify(byRe));
  const byUpper = JSON.parse((r.stdout.match(/UPPER=(.*)/) || [])[1]);
  assert.ok(byUpper.length > 0, "resourceType filter should be case-insensitive");
});

test("X1/X3: networkLog regex filters are stateless and redirects close the first entry", async (t) => {
  const server = http.createServer((req, res) => {
    if (req.url === "/old") {
      res.writeHead(302, { location: "/new" });
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><title>New</title><h1>New</h1>");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const home = await makeHome();
  t.after(async () => {
    await stopBridge(home);
    await new Promise((r) => server.close(r));
  });
  const r = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
    env: { FNAB_HOME: home, FNAB_ALLOW_LOOPBACK: "1" },
    input: `
    const task = await createTaskSpace("net-x1");
    const page = task.page("p1");
    await page.goto(${JSON.stringify(base + "/old")});
    const all = await page.networkLog({ wait: 300, clear: false });
    console.log("ALL=" + JSON.stringify(all.map((e) => ({ id: e.id, url: e.url, status: e.status, ok: e.ok, to: e.redirectedTo || null }))));
    const g1 = await page.networkLog({ clear: false, filter: /old|new/g });
    const g2 = await page.networkLog({ clear: false, filter: /old|new/g });
    const y1 = await page.networkLog({ clear: false, filter: /old|new/y });
    const objG = await page.networkLog({ filter: { url: /old|new/g } });
    console.log("REGEX=" + JSON.stringify({ g1: g1.length, g2: g2.length, y1: y1.length, objG: objG.length }));
    `,
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const all = JSON.parse((r.stdout.match(/ALL=(.*)/) || [])[1]);
  const first = all.find((e) => e.url.endsWith("/old"));
  const last = all.find((e) => e.url.endsWith("/new"));
  assert.ok(first && last, JSON.stringify(all));
  assert.equal(first.id, last.id);
  assert.equal(first.status, 302);
  assert.equal(first.ok, true);
  assert.match(first.to, /\/new$/);
  assert.equal(last.status, 200);
  assert.equal(last.ok, true);
  const regex = JSON.parse((r.stdout.match(/REGEX=(.*)/) || [])[1]);
  assert.equal(regex.g1, 2, JSON.stringify(regex));
  assert.equal(regex.g2, 2, JSON.stringify(regex));
  assert.equal(regex.y1, 2, JSON.stringify(regex));
  assert.equal(regex.objG, 2, JSON.stringify(regex));
});
