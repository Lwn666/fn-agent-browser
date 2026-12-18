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

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end("<html><body><h1>local target</h1></body></html>");
    });
    server.listen(0, "127.0.0.1", () => resolve({ server, url: `http://127.0.0.1:${server.address().port}/` }));
  });
}

test("loopback addresses are blocked unless the operator opts in", async (t) => {
  const { server, url } = await startServer();
  t.after(() => server.close());

  await t.test("default policy refuses localhost", async () => {
    const home = await makeHome();
    t.after(() => stopBridge(home));
    const r = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
      env: { FNAB_HOME: home, FNAB_ALLOW_LOOPBACK: "0" },
      input: `
        const task = await taskSpace("blocked-local");
        const page = task.page("p1");
        let outcome = "loaded";
        try {
          await page.goto(${JSON.stringify(url)});
          const text = await page.evaluate(() => document.body ? document.body.innerText : "");
          outcome = "loaded:" + text;
        } catch (error) {
          outcome = "blocked:" + (error.code || error.message || error);
        }
        console.log("OUTCOME=" + outcome);
      `,
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.doesNotMatch(r.stdout, /OUTCOME=loaded:local target/);
    assert.match(r.stdout, /OUTCOME=blocked:/);
  });

  await t.test("FNAB_ALLOW_LOOPBACK=1 permits localhost", async () => {
    const home = await makeHome();
    t.after(() => stopBridge(home));
    const r = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
      env: { FNAB_HOME: home, FNAB_ALLOW_LOOPBACK: "1" },
      input: `
        const task = await taskSpace("allowed-local");
        const page = task.page("p1");
        await page.goto(${JSON.stringify(url)});
        console.log("TEXT=" + await page.evaluate(() => document.body.innerText.trim()));
      `,
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /TEXT=local target/);
  });
});

test("the admin panel switch toggles loopback access live", async (t) => {
  const { server, url } = await startServer();
  t.after(() => server.close());
  const home = await makeHome();
  const port = await freePort();
  const env = {
    FNAB_HOME: home,
    FNAB_ALLOW_LOOPBACK: "0",
    FNAB_GATEWAY_PORT: String(port),
    FNAB_GATEWAY_DEV: "1",
    FNAB_WWW_DIR: path.join(root, "web"),
  };
  t.after(() => stopBridge(home));
  const script = (label) => `
    const task = await taskSpace("toggle-${label}-" + Date.now());
    const page = task.page("p1");
    let ok = false;
    try { await page.goto(${JSON.stringify(url)}); ok = /local target/.test(await page.evaluate(() => document.body ? document.body.innerText : "")); } catch {}
    console.log("OK_${label}=" + ok);
  `;
  const boot = await runCli(["nodejs", "--sdk-path", SDK_PATH], { env, input: "await listTaskSpaces()" });
  assert.equal(boot.status, 0, boot.stdout + boot.stderr);

  const before = await runCli(["nodejs", "--sdk-path", SDK_PATH], { env, input: script("before") });
  assert.match(before.stdout, /OK_before=false/);

  const on = await fetch(`http://127.0.0.1:${port}/api/loopback`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ allow: true }),
  });
  assert.equal(on.status, 200);
  assert.match(await on.text(), /"allowLoopback":true/);

  const during = await runCli(["nodejs", "--sdk-path", SDK_PATH], { env, input: script("during") });
  assert.match(during.stdout, /OK_during=true/);

  const off = await fetch(`http://127.0.0.1:${port}/api/loopback`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ allow: false }),
  });
  assert.equal(off.status, 200);

  const after = await runCli(["nodejs", "--sdk-path", SDK_PATH], { env, input: script("after") });
  assert.match(after.stdout, /OK_after=false/);
});

test("file:// and chrome:// navigations are blocked", async (t) => {
  const home = await makeHome();
  t.after(() => stopBridge(home));
  const r = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
    env: { FNAB_HOME: home, FNAB_ALLOW_LOOPBACK: "1" },
    input: `
      const task = await taskSpace("blocked-schemes");
      const page = task.page("p1");
      for (const url of ["file:///etc/passwd", "chrome://version", "view-source:https://example.com/"]) {
        let blocked = false;
        try { await page.goto(url); } catch { blocked = true; }
        console.log("BLOCKED=" + url + ":" + blocked);
      }
    `,
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /BLOCKED=file:\/\/\/etc\/passwd:true/);
  assert.match(r.stdout, /BLOCKED=chrome:\/\/version:true/);
  assert.match(r.stdout, /BLOCKED=view-source:https:\/\/example\.com\/:true/);
});
