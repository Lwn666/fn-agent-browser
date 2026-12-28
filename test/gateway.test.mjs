import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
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

function startPage() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(`<!doctype html><html><head><title>Gateway Test</title><style>
        body{margin:0} #q{position:absolute;left:10px;top:10px;width:220px;height:40px;font-size:18px}
        #btn{position:absolute;left:10px;top:60px;width:120px;height:40px}
      </style></head><body><input id="q"><button id="btn" onclick="document.getElementById('out').textContent='clicked'">Press</button>
      <div id="out">none</div><div style="height:1500px"></div></body></html>`);
    });
    server.listen(0, "127.0.0.1", () => resolve({ server, url: `http://127.0.0.1:${server.address().port}/` }));
  });
}

async function api(port, method, apiPath, body, headers = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${apiPath}`, {
    method,
    headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

test("gateway serves spaces, frames, and forwards takeover input", async (t) => {
  const home = await makeHome();
  const port = await freePort();
  const { server, url } = await startPage();
  const env = {
    FNAB_HOME: home,
    FNAB_GATEWAY_PORT: String(port),
    FNAB_GATEWAY_DEV: "1",
    FNAB_WWW_DIR: path.join(root, "web"),
  };
  t.after(async () => {
    await stopBridge(home);
    server.close();
  });

  const created = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
    env,
    input: `
      const task = await taskSpace("gateway-test");
      const page = task.page("p1");
      await page.goto(${JSON.stringify(url)});
      const m = await page.evaluate(() => {
        const r = document.getElementById("q").getBoundingClientRect();
        return { vw: innerWidth, vh: innerHeight, q: { x: r.x, y: r.y, w: r.width, h: r.height } };
      });
      console.log("M=" + JSON.stringify(m));
    `,
  });
  assert.equal(created.status, 0, created.stdout + created.stderr);
  const m = JSON.parse(created.stdout.match(/M=(\{.*\})/)[1]);

  const index = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(index.status, 200);
  assert.match(await index.text(), /Agent 浏览器/);

  const st = await api(port, "GET", "/api/state");
  assert.equal(st.status, 200);
  assert.equal(st.data.spaces.length, 1);
  const space = st.data.spaces[0];
  assert.equal(space.name, "gateway-test");
  assert.equal(space.control, "agent");

  const frame = await api(port, "GET", `/api/space/${space.id}/frame`);
  assert.equal(frame.status, 200);
  assert.ok(frame.data.jpeg && frame.data.jpeg.length > 1000);
  assert.ok(frame.data.width >= 300);

  const early = await api(port, "POST", `/api/space/${space.id}/input`, { type: "text", text: "nope" });
  assert.equal(early.status, 409);

  const library = (body, headers = {}) => api(port, "POST", "/api/library", {
    spaceId: space.id, scope: space.libraryScope, targetId: space.activeTargetId, action: "read", ...body,
  }, { "x-fnab-library": "1", ...headers });
  assert.equal((await library()).status, 409);
  const off = await api(port, "POST", `/api/space/${space.id}/hand-off`, {});
  assert.equal(off.status, 200);
  assert.equal(off.data.control, "user");

  assert.equal((await library({ targetId: "stale" })).status, 409);
  const saved = await library({ action: "save", list: "favorites", url: url + "docs?secret=xyz" });
  assert.equal(saved.data.favorites[0].url, url + "docs");
  const other = { "x-trim-userid": "456" };
  assert.equal((await library({}, other)).status, 403);
  const second = await api(port, "GET", "/api/state", undefined, other);
  assert.deepEqual((await library({ scope: second.data.spaces[0].libraryScope }, other)).data.favorites, []);
  assert.equal((await library({}, { "sec-fetch-site": "cross-site" })).status, 403);

  const cx = (m.q.x + m.q.w / 2) / m.vw;
  const cy = (m.q.y + m.q.h / 2) / m.vh;
  const click = await api(port, "POST", `/api/space/${space.id}/input`, { type: "click", x: cx, y: cy });
  assert.equal(click.status, 200);
  const focus = await api(port, "POST", `/api/space/${space.id}/focus`, {});
  assert.equal(focus.status, 200);
  assert.equal(focus.data.editable, true);
  const typed = await api(port, "POST", `/api/space/${space.id}/input`, { type: "text", text: "网关输入" });
  assert.equal(typed.status, 200);
  const newer = await api(port, "GET", `/api/space/${space.id}/frame?since=${frame.data.seq}&wait=2000`);
  assert.equal(newer.status, 200);
  assert.ok(newer.data.seq > frame.data.seq, "typing should produce a newer screencast frame");

  const back = await api(port, "POST", `/api/space/${space.id}/hand-back`, {});
  assert.equal(back.status, 200);
  assert.equal(back.data.control, "agent");

  const check = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
    env,
    input: `
      const task = await taskSpace("gateway-test");
      const page = task.page("p1");
      console.log("VAL=" + await page.evaluate(() => document.getElementById("q").value));
    `,
  });
  assert.equal(check.status, 0, check.stdout + check.stderr);
  assert.match(check.stdout, /VAL=网关输入/);

  const revisit = () => api(port, "POST", `/api/space/${space.id}/nav`, {
    action: "goto", targetId: space.activeTargetId, url: saved.data.favorites[0].url,
  });
  assert.equal((await revisit()).status, 409);
  assert.equal((await api(port, "POST", `/api/space/${space.id}/hand-off`, {})).status, 200);
  const hits = [];
  server.on("request", req => hits.push(req.url));
  assert.equal((await revisit()).status, 200);
  assert.ok(hits.includes("/docs"));
  assert.equal((await api(port, "POST", `/api/space/${space.id}/hand-back`, {})).status, 200);
});

test("a cold profile honors download policy on a real viewer click after switching tabs", async (t) => {
  const home = await makeHome();
  const port = await freePort();
  const env = { FNAB_HOME: home, FNAB_GATEWAY_PORT: String(port), FNAB_GATEWAY_DEV: "1" };
  const downloadDir = path.join(home, "viewer-downloads");
  const payload = Buffer.from("viewer download\n真实落盘\n");
  let downloads = 0;
  const server = http.createServer((req, res) => {
    if (req.url === "/file") {
      downloads++;
      res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Disposition": 'attachment; filename="viewer.txt"' });
      if (downloads === 3) { res.write(Buffer.alloc(65536)); return; }
      return res.end(payload);
    }
    res.writeHead(200, { "Content-Type": "text/html" });
    if (req.url === "/upload") return res.end(`<input type=file>
      <script>document.querySelector("input").onchange = async function () {
        if (await this.files[0].text() === decodeURIComponent("${encodeURIComponent(payload.toString())}"))
          location.href = "/received";
      }</script>`);
    if (req.url === "/links") return res.end('<a style="position:fixed;inset:0" target="_blank" href="/article">Read</a>');
    if (req.url === "/article") return res.end(`<button style="position:fixed;inset:0" onclick="window.open('/login','auth')">Login</button>`);
    res.end('<!doctype html><a style="position:fixed;inset:0" href="/file" download>Download</a>');
  });
  t.after(async () => { await stopBridge(home); server.close(); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  await mkdir(downloadDir);
  const cli = async (input) => {
    const r = await runCli(["nodejs", "--sdk-path", SDK_PATH], { env, input });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  };
  await cli("await listTaskSpaces()");
  const files = await api(port, "POST", "/api/files", { allowDownloads: true, downloadDir });
  assert.equal(files.status, 200);
  const created = await api(port, "POST", "/api/profiles", { name: "viewer-download" });
  assert.equal(created.status, 200);
  // Do not use waitForEvent('download'): the SDK would set its own policy.
  await cli(`
    const task = await createTaskSpace("viewer-click", { profileId: ${JSON.stringify(created.data.profile.id)} });
    const url = "http://127.0.0.1:${server.address().port}/";
    await task.page("p1").goto(url);
    await (await task.newPage()).goto(url);
  `);
  const { spaces } = (await api(port, "GET", "/api/state")).data;
  const space = spaces.find((s) => s.name === "viewer-click");
  assert.equal(space.tabs.length, 2);
  const call = (action, body) => api(port, body ? "POST" : "GET", `/api/space/${space.id}/${action}`, body);
  const previous = (await call("frame")).data.targetId;
  assert.equal(previous, space.activeTargetId);
  const next = space.tabs.find((t) => t.targetId !== previous).targetId;
  const click = (targetId) => call("input", { type: "click", x: 0.5, y: 0.5, targetId });
  assert.equal((await click(previous)).status, 409);
  assert.equal((await call("hand-off", {})).data.control, "user");
  assert.equal((await call("activate-tab", { targetId: next })).status, 200);
  assert.equal((await click(previous)).status, 409);
  const frame = await call("frame");
  assert.equal(frame.data.targetId, next);
  assert.ok(frame.data.jpeg.length > 100);
  assert.equal((await click(next)).status, 200);
  const file = path.join(downloadDir, "viewer.txt");
  const deadline = Date.now() + 8000;
  for (;;) {
    try {
      assert.deepEqual(await readFile(file), payload);
      break;
    } catch (error) {
      if (error.code !== "ENOENT" || Date.now() >= deadline) throw error;
      await delay(100);
    }
  }
  const address = "127.0.0.1:" + server.address().port;
  const tabs = async () => (await api(port, "GET", "/api/state")).data.spaces.find(s => s.id === space.id).tabs;
  async function waitForPage(path) {
    for (let i = 0; i < 80; i++) {
      const current = (await tabs()).find(t => t.url === "http://" + address + path);
      if (current) { await delay(150); return current; }
      await delay(50);
    }
    assert.fail("page did not appear: " + path);
  }
  const transfer = (op, fields = {}, uid = "0") => api(port, "POST", "/api/space/" + space.id + "/transfer",
    { op, targetId: next, ...fields }, { "x-trim-userid": uid, "x-fnab-transfer": "1" });
  const begin = { name: "文档.txt", size: payload.length };
  assert.equal((await transfer("begin", begin)).status, 409);
  const permissions = await api(port, "POST", "/api/files", { allowDownloads: false, manualUploads: true, manualDownloads: true });
  assert.equal(permissions.data.allowUploads, false);
  assert.equal(permissions.data.allowDownloads, false);
  assert.equal((await transfer("list", {}, "11")).status, 409);
  assert.equal((await transfer("list", { targetId: previous })).status, 409);
  assert.equal((await transfer("begin", { ...begin, name: "../escape" })).status, 409);
  assert.equal((await transfer("begin", { ...begin, size: 67108865 })).status, 409);
  assert.equal((await transfer("arm")).status, 200);
  assert.equal((await click(next)).status, 200);
  async function jobWith(status) {
    for (let i = 0; i < 80; i++) {
      const job = (await transfer("list")).data.jobs.find(j => j.status === status);
      if (job) return job;
      await delay(80);
    }
    assert.fail(status);
  }
  const download = await jobWith("待保存");
  assert.equal(download.name, "viewer.txt");
  assert.equal((await transfer("save", { id: download.id, dir: "/tmp" })).status, 409);
  assert.equal((await transfer("save", { id: download.id, dir: "" })).status, 200);
  assert.deepEqual(await readFile(path.join(home, "downloads", "viewer.txt")), payload);
  assert.equal((await click(next)).status, 200);
  const slow = await jobWith("下载中");
  assert.equal((await transfer("cancel", { id: slow.id })).status, 200);
  assert.deepEqual((await transfer("list")).data.jobs, []);
  assert.equal((await transfer("disarm")).status, 200);
  assert.equal((await call("nav", { action: "goto", targetId: next, url: address + "/upload" })).status, 200);
  await waitForPage("/upload");
  assert.equal((await transfer("begin", { ...begin, documentId: "stale" })).status, 409);
  const prepared = (await transfer("prepare")).data;
  begin.documentId = prepared.documentId;
  begin.input = prepared.inputs[0];
  const part = (await transfer("begin", begin)).data;
  assert.ok(part.id);
  assert.equal((await transfer("cancel", part)).status, 200);
  assert.equal((await transfer("chunk", { ...part, offset: 0, data: payload.toString("base64") })).status, 409);
  const upload = (await transfer("begin", begin)).data;
  assert.equal((await transfer("chunk", { ...upload, offset: 0, data: payload.toString("base64") })).status, 200);
  await waitForPage("/received");
  assert.equal((await call("nav", { action: "goto", targetId: next, url: address + "/links" })).status, 200);
  assert.equal((await waitForPage("/links")).targetId, next);
  assert.equal((await click(next)).status, 200);
  assert.equal((await waitForPage("/article")).targetId, next);
  assert.equal((await tabs()).length, 2);
  assert.equal((await click(next)).status, 200);
  const popup = await waitForPage("/login");
  assert.notEqual(popup.targetId, next);
  assert.equal((await call("close-tab", { targetId: popup.targetId })).status, 200);
  assert.equal((await call("close-tab", { targetId: next })).status, 200);
  assert.equal((await call("frame")).data.targetId, previous);
  assert.deepEqual((await tabs()).map(t => t.targetId), [previous]);
  assert.equal((await call("close-tab", { targetId: previous })).status, 409);
  assert.equal((await call("hand-back", {})).data.control, "agent");
  assert.equal((await click(next)).status, 409);
  assert.equal(downloads, 3);
});

test("gateway API requires the fnOS admin header", async (t) => {
  const home = await makeHome();
  const port = await freePort();
  const env = { FNAB_HOME: home, FNAB_GATEWAY_PORT: String(port), FNAB_WWW_DIR: path.join(root, "web") };
  t.after(() => stopBridge(home));

  const started = await runCli(["nodejs", "--sdk-path", SDK_PATH], { env, input: "await listTaskSpaces()" });
  assert.equal(started.status, 0, started.stdout + started.stderr);

  const denied = await api(port, "GET", "/api/state");
  assert.equal(denied.status, 403);
  const allowed = await api(port, "GET", "/api/state", undefined, { "X-Trim-Isadmin": "true" });
  assert.equal(allowed.status, 200);
  assert.ok(Array.isArray(allowed.data.spaces));
});
