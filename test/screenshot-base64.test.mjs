import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { makeHome, runCli, stopBridge, SDK_PATH } from "./helpers.mjs";

test("page.screenshot({encoding:'base64'}) returns PNG data instead of a path", async (t) => {
  const home = await makeHome();
  const server = http.createServer((req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end("<html><body><h1>shot</h1></body></html>");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}/`;
  t.after(async () => {
    await stopBridge(home);
    server.close();
  });
  const r = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
    env: { FNAB_HOME: home },
    input: `
      const task = await taskSpace("shot-b64");
      const page = task.page("p1");
      await page.goto(${JSON.stringify(url)});
      const b64 = await page.screenshot({ encoding: "base64" });
      console.log("B64=" + b64.length + ":" + b64.slice(0, 8));
      const p = await page.screenshot();
      console.log("PATH=" + p);
    `,
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /B64=\d+:iVBORw0K/);
  assert.match(r.stdout, /PATH=\//);
});
