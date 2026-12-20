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

test("Z16: phone takeover blocks setRoute/clearRoutes and suspends existing routes", async (t) => {
  let onlyHits = 0;
  const server = http.createServer((req, res) => {
    if (req.url === "/only") {
      onlyHits += 1;
      res.writeHead(404, { "content-type": "text/html; charset=utf-8" });
      res.end("<h1>SERVER</h1>");
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<h1>HOME</h1>");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const home = await makeHome();
  const gatewayPort = await freePort();
  const env = {
    FNAB_HOME: home,
    FNAB_ALLOW_LOOPBACK: "1",
    FNAB_GATEWAY_PORT: String(gatewayPort),
    FNAB_GATEWAY_DEV: "1",
    FNAB_WWW_DIR: path.join(root, "web"),
  };
  t.after(async () => {
    await stopBridge(home);
    await new Promise((r) => server.close(r));
  });

  const setup = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
    env,
    input: `
      const task = await createTaskSpace("z16");
      console.log("ID=" + task.id);
      const page = task.page("p1");
      await page.route("**/only*", { status: 200, contentType: "text/html", body: "<h1>ROUTED</h1>" });
      await page.goto(${JSON.stringify(base + "/only")});
      console.log("ROUTED=" + (await page.evaluate(() => document.body.innerText)));
    `,
  });
  assert.equal(setup.status, 0, setup.stdout + setup.stderr);
  assert.match(setup.stdout, /ROUTED=ROUTED/);
  const id = Number(setup.stdout.match(/ID=(\d+)/)[1]);
  assert.equal(onlyHits, 0, "a fulfilled route must not reach the server");

  const off = await api(gatewayPort, "POST", `/api/space/${id}/hand-off`, {});
  assert.equal(off.status, 200);
  assert.equal(off.data.control, "user");

  const blocked = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
    env,
    input: `
      globalThis.ego.useTaskSpace(${id});
      const a = await globalThis.ego.setRoute("**/x*", { status: 200, contentType: "text/html", body: "X" });
      console.log("SET=" + (a && a.error_code ? a.error_code : "ok"));
      const b = await globalThis.ego.clearRoutes();
      console.log("CLEAR=" + (b && b.error_code ? b.error_code : "ok"));
      const c = await globalThis.ego.handOffTaskSpace();
      console.log("HANDOFF=" + (c && c.error_code ? c.error_code : "ok"));
    `,
  });
  assert.equal(blocked.status, 0, blocked.stdout + blocked.stderr);
  assert.match(blocked.stdout, /SET=EGO_TASK_SPACE_USER_IN_CONTROL/);
  assert.match(blocked.stdout, /CLEAR=EGO_TASK_SPACE_USER_IN_CONTROL/);
  assert.match(blocked.stdout, /HANDOFF=EGO_TASK_SPACE_USER_IN_CONTROL/);

  // The phone reloads while holding control: the existing route must be
  // suspended, so the real server answers.
  const nav = await api(gatewayPort, "POST", `/api/space/${id}/nav`, { action: "reload" });
  assert.equal(nav.status, 200);
  for (let i = 0; i < 40 && onlyHits === 0; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(onlyHits, 1, "the user's reload should hit the real server");

  const back = await api(gatewayPort, "POST", `/api/space/${id}/hand-back`, {});
  assert.equal(back.status, 200);
  assert.equal(back.data.control, "agent");

  const check = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
    env,
    input: `
      const task = await useTaskSpace("z16");
      const page = task.page("p1");
      console.log("USER_SAW=" + (await page.evaluate(() => document.body.innerText)));
      await page.goto(${JSON.stringify(base + "/only")});
      console.log("AGENT_SAW=" + (await page.evaluate(() => document.body.innerText)));
    `,
  });
  assert.equal(check.status, 0, check.stdout + check.stderr);
  assert.match(check.stdout, /USER_SAW=SERVER/);
  assert.match(check.stdout, /AGENT_SAW=ROUTED/);
});

test("Z17: forwarded SDK CDP requests longer than FNAB_CDP_TIMEOUT_MS still resolve", async (t) => {
  const home = await makeHome();
  t.after(() => stopBridge(home));
  const env = { FNAB_HOME: home, FNAB_ALLOW_LOOPBACK: "1", FNAB_CDP_TIMEOUT_MS: "500" };
  const r = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
    env,
    input: `
      const task = await createTaskSpace("z17");
      const page = task.page("p1");
      await page.goto("data:text/html,<h1>z17</h1>");
      const t0 = Date.now();
      const r = await page.cdp("Runtime.evaluate", {
        expression: "new Promise((resolve) => setTimeout(() => resolve(42), 1200))",
        awaitPromise: true,
        returnByValue: true,
      }, { timeout: 5000 });
      console.log("Z17=" + r.result.value + "|ms=" + (Date.now() - t0));
    `,
    timeoutMs: 30000,
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /Z17=42/);
});

test("Z18: CLI --repl ends the connection on FNAB_CLI_TIMEOUT instead of misaligning results", async (t) => {
  const home = await makeHome();
  t.after(() => stopBridge(home));
  const env = { FNAB_HOME: home, FNAB_ALLOW_LOOPBACK: "1", FNAB_CLI_TIMEOUT_MS: "400" };
  const input = [
    'await new Promise((r) => setTimeout(r, 1500)); console.log("L1-DONE")',
    'console.log("L2-DONE")',
    'console.log("L3-DONE")',
    ".exit",
    "",
  ].join("\n");
  const r = await runCli(["nodejs", "--sdk-path", SDK_PATH, "--repl", "--json"], { env, input, timeoutMs: 20000 });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const docs = r.stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  assert.equal(docs.length, 1, r.stdout);
  assert.equal(docs[0].ok, false);
  assert.equal(docs[0].errorCode, "FNAB_CLI_TIMEOUT");
  assert.doesNotMatch(r.stdout, /L1-DONE|L2-DONE|L3-DONE/);
});
