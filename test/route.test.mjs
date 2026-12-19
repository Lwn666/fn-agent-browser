import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { makeHome, runCli, stopBridge, SDK_PATH } from "./helpers.mjs";

test("G12: page.route fulfills, aborts, unroutes and never bypasses the loopback policy", async (t) => {
  const server = http.createServer((req, res) => {
    if (req.url === "/api/data") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"source":"network"}');
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><title>Route</title>
      <div id="out">pending</div>
      <script>
        fetch("/api/data").then(r => r.json()).then(j => { document.getElementById("out").textContent = JSON.stringify(j); }).catch(e => { document.getElementById("out").textContent = "ERR:" + e.message; });
      </script>`);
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
    const task = await createTaskSpace("route-space");
    const page = task.page("p1");
    await page.route("*/api/data", { status: 200, contentType: "application/json", body: '{"source":"route"}' });
    await page.goto(${JSON.stringify(base + "/")});
    await page.waitForTimeout(300);
    console.log("FULFILL=" + (await page.evaluate(() => document.getElementById("out").textContent)));
    await page.unroute();
    await page.goto(${JSON.stringify(base + "/")});
    await page.waitForTimeout(300);
    console.log("NETWORK=" + (await page.evaluate(() => document.getElementById("out").textContent)));
    await page.route(/\\/api\\/data$/, "abort");
    await page.goto(${JSON.stringify(base + "/")});
    await page.waitForTimeout(300);
    console.log("ABORT=" + (await page.evaluate(() => document.getElementById("out").textContent)));
    `,
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /FULFILL=\{"source":"route"\}/);
  assert.match(r.stdout, /NETWORK=\{"source":"network"\}/);
  assert.match(r.stdout, /ABORT=ERR:/);

  // With loopback blocked, a route rule must not make 127.0.0.1 reachable.
  const home2 = await makeHome();
  t.after(() => stopBridge(home2));
  const blocked = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
    env: { FNAB_HOME: home2, FNAB_ALLOW_LOOPBACK: "0" },
    input: `
    const task = await createTaskSpace("route-policy");
    const page = task.page("p1");
    await page.route("*", { status: 200, contentType: "text/html", body: "<h1>route</h1>" });
    try { await page.goto(${JSON.stringify(base + "/")}); console.log("POLICY=loaded"); }
    catch (e) { console.log("POLICY=blocked:" + (e.error_code || "")); }
    `,
  });
  assert.equal(blocked.status, 0, blocked.stdout + blocked.stderr);
  assert.match(blocked.stdout, /POLICY=blocked:/);
});
