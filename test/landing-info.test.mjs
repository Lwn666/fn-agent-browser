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

async function startServer() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><title>Landing Title</title><h1>Landing</h1><button id=\"b\">Press</button>");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return { url: `http://127.0.0.1:${port}/`, close: () => new Promise((r) => server.close(r)) };
}

function run(home, script, extraEnv = {}) {
  return runCli(["nodejs", "--sdk-path", SDK_PATH], {
    input: script,
    env: { FNAB_HOME: home, ...extraEnv },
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

test("goto returns landing info, listTaskSpaces is informative, errors carry codes", async (t) => {
  const home = await makeHome();
  const server = await startServer();
  t.after(async () => {
    await stopBridge(home);
    await server.close();
  });
  const name = `fnb-land-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;

  await t.test("page.goto returns { url, title, status }", async () => {
    const r = await run(
      home,
      `
      const task = await taskSpace(${JSON.stringify(name)});
      const page = task.page("p1");
      const landed = await page.goto(${JSON.stringify(server.url)});
      console.log("LANDED=" + JSON.stringify({ url: landed && landed.url, title: landed && landed.title, status: landed && landed.status }));
      `,
    );
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const line = r.stdout.split("\n").find((l) => l.startsWith("LANDED="));
    assert.ok(line, r.stdout);
    const info = JSON.parse(line.slice("LANDED=".length));
    assert.equal(info.url, server.url);
    assert.equal(info.title, "Landing Title");
    assert.equal(info.status, 200);
  });

  await t.test("listTaskSpaces reports tab titles, control and last activity", async () => {
    const r = await run(
      home,
      `
      const list = await listTaskSpaces();
      const space = list.find((s) => s.name === ${JSON.stringify(name)});
      console.log("SPACE=" + JSON.stringify({ titles: space.recentTabTitles, control: space.control, hasLast: typeof space.lastActiveAt === "string" }));
      `,
    );
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const line = r.stdout.split("\n").find((l) => l.startsWith("SPACE="));
    assert.ok(line, r.stdout);
    const info = JSON.parse(line.slice("SPACE=".length));
    assert.ok(Array.isArray(info.titles) && info.titles.includes("Landing Title"), JSON.stringify(info));
    assert.equal(info.control, "agent");
    assert.equal(info.hasLast, true);
  });

  await t.test("unknown page label and missing element carry stable error_code", async () => {
    const r = await run(
      home,
      `
      const task = await taskSpace(${JSON.stringify(name)});
      try { await task.page("nope").evaluate(() => 1); } catch (e) { console.log("LABEL=" + e.error_code); }
      const page = task.page("p1");
      try { await page.click("#does-not-exist", { timeout: 600 }); } catch (e) { console.log("CLICK=" + e.error_code); }
      `,
    );
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /LABEL=EGO_PAGE_LABEL_NOT_FOUND/);
    assert.match(r.stdout, /CLICK=EGO_(ACTION_TIMEOUT|ELEMENT_NOT_FOUND)/);
  });

  await t.test("claimTaskSpace on a missing space is friendly and coded", async () => {
    const r = await run(
      home,
      `
      try { await claimTaskSpace("definitely-missing-space"); }
      catch (e) { console.log("CLAIM=" + e.error_code + "|" + /listTaskSpaces/.test(e.message)); }
      `,
    );
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /CLAIM=EGO_TASK_SPACE_NOT_FOUND\|true/);
  });
});

test("takeover is pushed to a running remote round", async (t) => {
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
  const token = (await api(gatewayPort, "POST", "/api/tokens", { name: "push-agent" })).data.token;

  const create = await runCli(["nodejs", "--remote", `127.0.0.1:${remotePort}`, "--token", token], {
    env: { FNAB_HOME: home },
    input: 'const t = await createTaskSpace("push-space"); console.log("ID=" + t.id)',
  });
  assert.equal(create.status, 0, create.stdout + create.stderr);
  const id = Number((create.stdout.match(/ID=(\d+)/) || [])[1]);
  assert.ok(id > 0);

  // Start a long remote round, wait until it is actually connected and
  // running, then hand control to the user mid-round.
  const { spawn } = await import("node:child_process");
  const bin = path.join(root, "bin/fn-agent-browser");
  const child = spawn(
    bin,
    ["nodejs", "--remote", `127.0.0.1:${remotePort}`, "--token", token],
    { env: { ...process.env, FNAB_HOME: home } },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c) => (stdout += c));
  child.stderr.on("data", (c) => (stderr += c));
  child.stdin.end(`
    await useTaskSpace(${id});
    console.log("RUNNING");
    await new Promise((r) => setTimeout(r, 1500));
    console.log("DONE_WAIT");
  `);
  for (let i = 0; i < 80 && !/RUNNING/.test(stdout); i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.match(stdout, /RUNNING/, "round should be running before hand-off");
  const res = await api(gatewayPort, "POST", `/api/space/${id}/hand-off`, {});
  assert.equal(res.status, 200, JSON.stringify(res.data));
  const status = await new Promise((resolve) => child.on("close", resolve));
  assert.equal(status, 0, stdout + stderr);
  assert.match(stderr, /user took control/i);
  assert.match(stderr, new RegExp(`push-space.*${id}`));
  assert.match(stdout, /DONE_WAIT/);
});
