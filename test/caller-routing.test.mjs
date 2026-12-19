import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { makeHome, runCli, stopBridge, SDK_PATH, BIN_PATH } from "./helpers.mjs";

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

async function startServer() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><title>Leak Page</title><h1>${req.url.includes("remote") ? "REMOTE" : "LOCAL"}-BODY</h1>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise((r) => server.close(r)) };
}

function startCli(args, env, script) {
  const child = spawn(BIN_PATH, args, { env: { ...process.env, ...env } });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c) => (stdout += c));
  child.stderr.on("data", (c) => (stderr += c));
  child.stdin.end(script);
  return {
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
    wait(ms = 60000) {
      return new Promise((resolve) => {
        const timer = setTimeout(() => child.kill("SIGKILL"), ms);
        child.on("close", (code) => {
          clearTimeout(timer);
          resolve({ code, stdout, stderr });
        });
      });
    },
    kill() {
      child.kill("SIGKILL");
    },
  };
}

test("M1: CDP responses and events stay with the caller that owns the page", async (t) => {
  const server = await startServer();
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
  t.after(async () => {
    await stopBridge(home);
    await server.close();
  });

  const boot = await runCli(["nodejs", "--sdk-path", SDK_PATH], { env, input: "await listTaskSpaces()" });
  assert.equal(boot.status, 0, boot.stdout + boot.stderr);
  const token = (await api(gatewayPort, "POST", "/api/tokens", { name: "leak-agent" })).data.token;

  // Remote caller owns a space with one page; it only idles and reads events.
  const remoteCreate = await runCli(
    ["nodejs", "--remote", `127.0.0.1:${remotePort}`, "--token", token],
    {
      env,
      input: `
        const task = await createTaskSpace("leak-remote");
        const page = task.page("p1");
        await page.goto(${JSON.stringify(server.url)} + "/remote");
        console.log("REMOTE_READY=" + task.id);
      `,
    },
  );
  assert.equal(remoteCreate.status, 0, remoteCreate.stdout + remoteCreate.stderr);

  // Both callers hammer their own page while the other one is active.
  const local = startCli(
    ["nodejs", "--sdk-path", SDK_PATH],
    env,
    `
    const task = await createTaskSpace("leak-local");
    const page = task.page("p1");
    await page.goto(${JSON.stringify(server.url)} + "/local");
    let own = 0;
    let wrong = 0;
    for (let i = 0; i < 30; i++) {
      const text = await page.evaluate(() => document.body.innerText);
      if (/LOCAL-BODY/.test(text)) own += 1;
      else if (/REMOTE-BODY/.test(text)) wrong += 1;
    }
    console.log("LOCAL_OWN=" + own + " LOCAL_WRONG=" + wrong);
    `,
  );
  const remote = startCli(
    ["nodejs", "--remote", `127.0.0.1:${remotePort}`, "--token", token],
    env,
    `
    const list = await listTaskSpaces();
    const id = list.find((s) => s.name === "leak-remote").id;
    const task = await useTaskSpace(id);
    const page = task.page("p1");
    let own = 0;
    let wrong = 0;
    for (let i = 0; i < 30; i++) {
      const text = await page.evaluate(() => document.body.innerText);
      if (/REMOTE-BODY/.test(text)) own += 1;
      else if (/LOCAL-BODY/.test(text)) wrong += 1;
    }
    console.log("REMOTE_OWN=" + own + " REMOTE_WRONG=" + wrong);
    `,
  );
  const [localOut, remoteOut] = await Promise.all([local.wait(), remote.wait()]);
  assert.equal(localOut.code, 0, localOut.stdout + localOut.stderr);
  assert.equal(remoteOut.code, 0, remoteOut.stdout + remoteOut.stderr);
  assert.match(localOut.stdout, /LOCAL_OWN=30 LOCAL_WRONG=0/, localOut.stdout);
  assert.match(remoteOut.stdout, /REMOTE_OWN=30 REMOTE_WRONG=0/, remoteOut.stdout);
});

test("M3/M4: remote callers cannot read the shared cookie jar or re-enable downloads", async (t) => {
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
  const token = (await api(gatewayPort, "POST", "/api/tokens", { name: "policy-agent" })).data.token;

  const r = await runCli(
    ["nodejs", "--remote", `127.0.0.1:${remotePort}`, "--token", token],
    {
      env,
      input: `
      const task = await createTaskSpace("policy-remote");
      const page = task.page("p1");
      const out = {};
      const attempt = async (label, fn) => {
        try { await fn(); out[label] = "ok"; }
        catch (e) { out[label] = "err:" + (e.error_code || ""); }
      };
      await attempt("pageGetCookies", () => page.cdp("Network.getCookies", { urls: ["https://www.bing.com/"] }));
      await attempt("globalGetCookies", () => cdp("Network.getCookies", { urls: ["https://www.bing.com/"] }));
      await attempt("allCookies", () => page.cdp("Network.getAllCookies"));
      await attempt("pageDownloadAllow", () => page.cdp("Page.setDownloadBehavior", { behavior: "allow", downloadPath: "/tmp" }));
      await attempt("globalDownloadAllow", () => task.cdp("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: "/tmp" }));
      const ownTarget = (await task.tabs())[0].targetId;
      await attempt("flattenFalse", () => page.cdp("Target.attachToTarget", { targetId: ownTarget, flatten: false }));
      console.log("POLICY=" + JSON.stringify(out));
      `,
    },
  );
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const line = r.stdout.split("\n").find((l) => l.startsWith("POLICY="));
  assert.ok(line, r.stdout);
  const out = JSON.parse(line.slice(7));
  for (const key of ["pageGetCookies", "globalGetCookies", "allCookies", "pageDownloadAllow", "globalDownloadAllow", "flattenFalse"]) {
    assert.match(out[key], /^err:/, `${key} should be refused: ${out[key]}`);
  }
});

test("blocked subresources do not abort the caller's round", async (t) => {
  const server = await startServer();
  const home = await makeHome();
  t.after(async () => {
    await stopBridge(home);
    await server.close();
  });
  const r = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
    env: { FNAB_HOME: home, FNAB_ALLOW_LOOPBACK: "1" },
    input: `
    const task = await createTaskSpace("subresource-test");
    const page = task.page("p1");
    await page.goto(${JSON.stringify(server.url)} + "/local");
    await page.evaluate(() => {
      const img = document.createElement("img");
      img.src = "http://localtest.me:18080/img.png";
      document.body.appendChild(img);
    });
    await new Promise((r) => setTimeout(r, 800));
    console.log("ROUND_SURVIVED=" + (await page.evaluate(() => document.title)));
    `,
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /ROUND_SURVIVED=Leak Page/);
});

test("P1: events still reach callers after a second caller appears", async (t) => {
  const server = await startServer();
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
  t.after(async () => {
    await stopBridge(home);
    await server.close();
  });
  const boot = await runCli(["nodejs", "--sdk-path", SDK_PATH], { env, input: "await listTaskSpaces()" });
  assert.equal(boot.status, 0, boot.stdout + boot.stderr);
  const token = (await api(gatewayPort, "POST", "/api/tokens", { name: "event-agent" })).data.token;

  // A remote caller connects first so the bridge has seen two callers.
  const remote = await runCli(
    ["nodejs", "--remote", `127.0.0.1:${remotePort}`, "--token", token],
    { env, input: 'await createTaskSpace("event-remote"); console.log("REMOTE_OK")' },
  );
  assert.equal(remote.status, 0, remote.stdout + remote.stderr);

  const local = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
    env,
    input: `
    const task = await createTaskSpace("event-local");
    const page = task.page("p1");
    await page.goto("data:text/html,<button id=go onclick=\\"window.open('about:blank','_blank')\\">go</button>");
    const [popup] = await Promise.all([
      page.waitForEvent("popup", { timeout: 8000 }),
      page.click("#go"),
    ]);
    console.log("POPUP=" + Boolean(popup));
    console.log("EVENTS=" + (await drainEvents()).length >= 0);
    `,
  });
  assert.equal(local.status, 0, local.stdout + local.stderr);
  assert.match(local.stdout, /POPUP=true/, local.stdout);
});

test("P1: a JS dialog can be handled after another caller connected", async (t) => {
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
  const token = (await api(gatewayPort, "POST", "/api/tokens", { name: "dialog-agent" })).data.token;
  const remote = await runCli(
    ["nodejs", "--remote", `127.0.0.1:${remotePort}`, "--token", token],
    { env, input: 'await createTaskSpace("dialog-remote"); console.log("REMOTE_OK")' },
  );
  assert.equal(remote.status, 0, remote.stdout + remote.stderr);

  const local = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
    env,
    input: `
    const task = await createTaskSpace("dialog-local");
    const page = task.page("p1");
    await page.goto("data:text/html,<button id=al onclick=\\"document.title='confirmed';confirm('sure?')\\">al</button>");
    const started = Date.now();
    await page.click("#al");
    const elapsed = Date.now() - started;
    await page.acceptDialog();
    console.log("ELAPSED_UNDER_5S=" + (elapsed < 5000));
    console.log("TITLE=" + (await page.evaluate(() => document.title)));
    `,
  });
  assert.equal(local.status, 0, local.stdout + local.stderr);
  assert.match(local.stdout, /ELAPSED_UNDER_5S=true/, local.stdout);
  assert.match(local.stdout, /TITLE=confirmed/, local.stdout);
});

test("K3: a remote script cannot read app private data or the Chrome profile", async (t) => {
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
  const token = (await api(gatewayPort, "POST", "/api/tokens", { name: "sandbox-agent" })).data.token;

  const r = await runCli(
    ["nodejs", "--remote", `127.0.0.1:${remotePort}`, "--token", token],
    {
      env,
      input: `
      const fs = await import("node:fs");
      const out = {};
      for (const p of [
        ${JSON.stringify(path.join(home, "state.json"))},
        ${JSON.stringify(path.join(home, "audit.log"))},
        ${JSON.stringify(path.join(home, "chrome-profile"))},
        "/etc/passwd",
      ]) {
        try { fs.readFileSync(p); out[p] = "readable"; } catch (e) { out[p] = "blocked:" + e.code; }
      }
      try { (await import("node:child_process")).execSync("id"); out.exec = "allowed"; }
      catch (e) { out.exec = "blocked:" + e.code; }
      console.log("SANDBOX=" + JSON.stringify(out));
      `,
    },
  );
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const line = r.stdout.split("\n").find((l) => l.startsWith("SANDBOX="));
  assert.ok(line, r.stdout);
  const out = JSON.parse(line.slice(8));
  for (const [key, value] of Object.entries(out)) {
    assert.match(value, /^blocked:/, `${key} should be blocked: ${value}`);
  }
});
