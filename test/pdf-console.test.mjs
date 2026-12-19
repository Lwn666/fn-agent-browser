import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { makeHome, runCli, stopBridge, SDK_PATH } from "./helpers.mjs";

test("G15/G13: page.pdf and page.consoleLogs", async (t) => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><title>PDF Page</title><h1>Hello PDF</h1>");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const home = await makeHome();
  t.after(async () => { await stopBridge(home); server.close(); });
  const r = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
    env: { FNAB_HOME: home, FNAB_ALLOW_LOOPBACK: "1" },
    input: `
    const task = await createTaskSpace("pdf-console");
    const page = task.page("p1");
    await page.goto(${JSON.stringify(url)});
    const pdfPath = await page.pdf();
    console.log("PDF_PATH=" + pdfPath);
    const b64 = await page.pdf({ encoding: "base64" });
    console.log("PDF_B64=" + b64.startsWith("JVBERi0"));
    await page.evaluate(() => { console.log("hello-log", 42); console.warn("warn-log"); });
    await new Promise((r) => setTimeout(r, 200));
    const logs = await page.consoleLogs();
    console.log("LOGS=" + JSON.stringify(logs));
    `,
  });
  console.log(r.stdout, r.stderr);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const pathMatch = r.stdout.match(/PDF_PATH=(\S+)/);
  assert.ok(pathMatch, r.stdout);
  const { statSync } = await import("node:fs");
  assert.ok(statSync(pathMatch[1]).size > 1000);
  assert.match(r.stdout, /PDF_B64=true/);
  assert.match(r.stdout, /hello-log 42/);
  assert.match(r.stdout, /warn-log/);
});
