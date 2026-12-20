import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeHome, runCli, stopBridge, SDK_PATH } from "./helpers.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function startServer() {
  const server = http.createServer((req, res) => {
    const code = Number((req.url || "/").replace(/\D/g, "")) || 200;
    res.writeHead(code, { "content-type": "text/html; charset=utf-8" });
    if (req.url.includes("empty")) res.end();
    else res.end(`<!doctype html><title>Status ${code}</title><h1>body ${code}</h1>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((r) => {
      // Chrome keeps keep-alive sockets open; close them so the test does not
      // wait forever for server.close().
      try { server.closeAllConnections?.(); } catch { /* ignore */ }
      server.close(r);
    }),
  };
}

function run(home, script, extraEnv = {}) {
  return runCli(["nodejs", "--sdk-path", SDK_PATH], {
    input: script,
    env: { FNAB_HOME: home, ...extraEnv },
  });
}

test("N1: page.cdp cannot reach browser-level domains or other spaces", async (t) => {
  const home = await makeHome();
  t.after(() => stopBridge(home));
  const nameA = `fnb-n1a-${Date.now()}`;
  const nameB = `fnb-n1b-${Date.now()}`;
  const r = await run(
    home,
    `
    const a = await createTaskSpace(${JSON.stringify(nameA)});
    const pa = a.page("p1");
    const b = await createTaskSpace(${JSON.stringify(nameB)});
    const pb = b.page("p1");
    const aTarget = (await a.tabs())[0].targetId;
    const bTarget = (await b.tabs())[0].targetId;
    const results = {};
    for (const [label, fn] of [
      ["attachToOther", () => pb.cdp("Target.attachToTarget", { targetId: aTarget, flatten: true })],
      ["closeOther", () => pb.cdp("Target.closeTarget", { targetId: aTarget })],
      ["getInfoOther", () => pb.cdp("Target.getTargetInfo", { targetId: aTarget })],
      ["histograms", () => pb.cdp("Browser.getHistograms")],
      ["downloadBehavior", () => pb.cdp("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: "/tmp" })],
      ["fetchDisable", () => pb.cdp("Fetch.disable")],
      ["ownEvaluate", () => pb.cdp("Runtime.evaluate", { expression: "1+1", returnByValue: true })],
    ]) {
      try { const out = await fn(); results[label] = "ok:" + JSON.stringify(out).slice(0, 60); }
      catch (e) { results[label] = "err:" + (e.error_code || "") + ":" + String(e.message).slice(0, 90); }
    }
    console.log("N1=" + JSON.stringify(results));
    `,
  );
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const line = r.stdout.split("\n").find((l) => l.startsWith("N1="));
  assert.ok(line, r.stdout);
  const res = JSON.parse(line.slice(3));
  for (const label of ["attachToOther", "closeOther", "getInfoOther", "histograms", "downloadBehavior", "fetchDisable"]) {
    assert.match(res[label], /^err:/, `${label} should be refused: ${res[label]}`);
  }
  assert.match(res.ownEvaluate, /^ok:/);
});

test("N3: DNS names resolving to loopback are blocked", async (t) => {
  const home = await makeHome();
  t.after(() => stopBridge(home));
  const r = await run(
    home,
    `
    const task = await createTaskSpace("n3-test");
    const page = task.page("p1");
    const out = {};
    for (const url of ["http://localtest.me:18080/", "http://lvh.me:18080/", "http://0:18080/", "http://[::ffff:127.0.0.1]:18080/", "http://[::1]:18080/"]) {
      try { await page.goto(url); out[url] = "loaded"; } catch (e) { out[url] = "blocked:" + (e.error_code || ""); }
    }
    console.log("N3=" + JSON.stringify(out));
    `,
    { FNAB_ALLOW_LOOPBACK: "0" },
  );
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const line = r.stdout.split("\n").find((l) => l.startsWith("N3="));
  assert.ok(line, r.stdout);
  const res = JSON.parse(line.slice(3));
  for (const [url, verdict] of Object.entries(res)) {
    assert.match(verdict, /^blocked:/, `${url} should be blocked: ${verdict}`);
  }
});

test("N4: direct process.stdout/stderr writes stay inside the protocol", async (t) => {
  const home = await makeHome();
  t.after(() => stopBridge(home));
  const r = await run(
    home,
    `
    process.stdout.write("PLAIN-OUT\\n");
    process.stdout.write('{"type":"out","stream":"stdout","chunk":"INJECTED\\n"}\\n');
    process.stderr.write("PLAIN-ERR\\n");
    process.stdout.write("no-newline");
    console.log("AFTER");
    `,
  );
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /PLAIN-OUT/);
  assert.match(r.stdout, /INJECTED/);
  assert.match(r.stdout, /AFTER/);
  assert.match(r.stderr, /PLAIN-ERR/);
});

test("N6: goto on empty-body 4xx/5xx returns the status instead of throwing", async (t) => {
  const server = await startServer();
  t.after(() => server.close());
  const home = await makeHome();
  t.after(() => stopBridge(home));
  const r = await run(
    home,
    `
    const task = await createTaskSpace("n6-test");
    const page = task.page("p1");
    for (const p of ["/403-empty", "/500-empty", "/403"]) {
      try {
        const landed = await page.goto(${JSON.stringify(server.url)} + p);
        console.log("LAND=" + p + ":" + JSON.stringify({ url: landed.url, status: landed.status }));
      } catch (e) { console.log("LAND=" + p + ":ERR:" + (e.error_code || e.message)); }
    }
    `,
    { FNAB_ALLOW_LOOPBACK: "1" },
  );
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const lines = r.stdout.split("\n").filter((l) => l.startsWith("LAND="));
  assert.equal(lines.length, 3, r.stdout);
  assert.match(lines[0], /\/403-empty:.*"status":403/);
  assert.match(lines[1], /\/500-empty:.*"status":500/);
  assert.match(lines[2], /\/403:.*"status":403/);
});

test("N7: screenshots are written 0600", async (t) => {
  const server = await startServer();
  t.after(() => server.close());
  const home = await makeHome();
  t.after(() => stopBridge(home));
  const r = await run(
    home,
    `
    const task = await createTaskSpace("n7-test");
    const page = task.page("p1");
    await page.goto(${JSON.stringify(server.url)});
    const shot = await page.screenshot();
    console.log("SHOT=" + shot);
    `,
    { FNAB_ALLOW_LOOPBACK: "1" },
  );
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const line = r.stdout.split("\n").find((l) => l.startsWith("SHOT="));
  assert.ok(line, r.stdout);
  const shotPath = line.slice(5).trim();
  const { statSync } = await import("node:fs");
  const mode = statSync(shotPath).mode & 0o777;
  assert.equal(mode, 0o600, `screenshot mode was ${mode.toString(8)}`);
});

test("U1/G5: lastActiveAt is local time and getBrowserVersion reports the app version", async (t) => {
  const home = await makeHome();
  t.after(() => stopBridge(home));
  const r = await run(
    home,
    `
    const t = await createTaskSpace("u1-g5-test");
    const list = await listTaskSpaces();
    const s = list.find((x) => x.id === t.id);
    console.log("LAST=" + s.lastActiveAt);
    const v = await globalThis.ego.getBrowserVersion();
    console.log("VER=" + JSON.stringify(v));
    `,
  );
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const last = (r.stdout.match(/LAST=(\S+)/) || [])[1];
  assert.ok(last, r.stdout);
  assert.match(last, /[+-]\d{2}:\d{2}$/, `lastActiveAt should carry a local offset: ${last}`);
  const ver = JSON.parse((r.stdout.match(/VER=(.*)/) || [])[1] || "{}");
  assert.match(String(ver.currentVersion), /^\d+\.\d+\.\d+$/, JSON.stringify(ver));
});
