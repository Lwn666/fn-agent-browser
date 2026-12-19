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

test("R3: remote callers honor an explicit path in page.pdf and page.screenshot", async (t) => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><title>Remote PDF</title><h1>Hello Remote PDF</h1>");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}/`;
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
  t.after(async () => {
    await stopBridge(home);
    await new Promise((r) => server.close(r));
  });
  const boot = await runCli(["nodejs", "--sdk-path", SDK_PATH], { env, input: "await listTaskSpaces()" });
  assert.equal(boot.status, 0, boot.stdout + boot.stderr);
  const created = await api(gatewayPort, "POST", "/api/tokens", { name: "r3-agent" });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const token = created.data.token;
  assert.match(token, /^fnab_/);

  const r = await runCli(["nodejs", "--remote", `127.0.0.1:${remotePort}`, "--token", token], {
    env: { FNAB_HOME: home },
    input: `
    const fs = await import("node:fs");
    const path = await import("node:path");
    const outDir = globalThis.EGO_BROWSER_OUTPUT_DIR;
    console.log("OUTDIR=" + outDir);
    const task = await createTaskSpace("r3-space");
    const page = task.page("p1");
    await page.goto(${JSON.stringify(url)});
    const pdfDefault = await page.pdf();
    console.log("PDF_DEFAULT_B64=" + pdfDefault.startsWith("JVBERi0"));
    const pdfPath = path.join(outDir, "report.pdf");
    const returned = await page.pdf({ path: pdfPath });
    console.log("PDF_PATH=" + JSON.stringify({ returned, exists: fs.existsSync(pdfPath), size: fs.statSync(pdfPath).size }));
    const pngPath = path.join(outDir, "shot.png");
    const shotReturned = await page.screenshot({ path: pngPath });
    console.log("PNG_PATH=" + JSON.stringify({ returned: shotReturned, exists: fs.existsSync(pngPath), size: fs.statSync(pngPath).size }));
    for (const [label, fn] of [["pdfTmp", () => page.pdf({ path: "/tmp/fnab-r3-probe.pdf" })], ["pngTmp", () => page.screenshot({ path: "/tmp/fnab-r3-probe.png" })]]) {
      try { await fn(); console.log(label + "=returned"); } catch (e) { console.log(label + "=err:" + (e.code || e.error_code || "?")); }
    }
    `,
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /PDF_DEFAULT_B64=true/);
  const pdf = JSON.parse((r.stdout.match(/PDF_PATH=(.*)/) || [])[1]);
  assert.match(pdf.returned, /report\.pdf$/);
  assert.equal(pdf.exists, true);
  assert.ok(pdf.size > 1000);
  const png = JSON.parse((r.stdout.match(/PNG_PATH=(.*)/) || [])[1]);
  assert.match(png.returned, /shot\.png$/);
  assert.equal(png.exists, true);
  assert.ok(png.size > 500);
  assert.match(r.stdout, /pdfTmp=err:/);
  assert.match(r.stdout, /pngTmp=err:/);
  const { existsSync } = await import("node:fs");
  assert.equal(existsSync("/tmp/fnab-r3-probe.pdf"), false);
  assert.equal(existsSync("/tmp/fnab-r3-probe.png"), false);
});
