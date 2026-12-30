import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHash } from "node:crypto";
import { appendFile, writeFile } from "node:fs/promises";
import { makeHome, runCli, stopBridge } from "./helpers.mjs";

test("159 MiB upload keeps same-page CDP responsive while another CLI round queues", { timeout: 150000 }, async t => {
  const home = await makeHome();
  const env = { FNAB_HOME: home };
  const path = home + "/fixture.bin";
  const expected = createHash("sha256"), received = createHash("sha256");
  const sizes = Array.from({ length: 20 }, (_, i) => (i === 19 ? 7 : 8) * 1024 ** 2);
  for (const [i, size] of sizes.entries()) {
    const bytes = Buffer.alloc(size, i);
    expected.update(bytes);
    await appendFile(path, bytes);
  }
  await writeFile(home + "/state.json", JSON.stringify({ allowUploads: true }));
  const parts = [];
  let started, release;
  const first = new Promise(resolve => { started = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  const server = http.createServer(async (req, res) => {
    if (req.method === "POST") {
      let size = 0;
      for await (const chunk of req) { size += chunk.length; received.update(chunk); }
      parts.push([req.url, size]);
      if (parts.length === 1 && req.url === "/0") { started(); await held; }
      res.end("ok");
      return;
    }
    if (req.url === "/__first-chunk") {
      await first;
      res.end("ready");
      return;
    }
    res.setHeader("Content-Type", "text/html");
    res.end(`<title>fixture</title><input type=file><script>
      window.progress = 0;
      document.querySelector("input").onchange = async function () {
        const f = this.files[0], step = 8388608;
        for (let offset = 0; offset < f.size; offset += step) {
          const r = await fetch("/" + progress, { method:"POST", body:f.slice(offset,offset+step) });
          if (!r.ok) return;
          progress++;
        }
        document.title = "complete";
      };
    </script>`);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { started(); release(); server.close(); server.closeAllConnections?.(); await stopBridge(home); });
  const url = "http://127.0.0.1:" + server.address().port + "/";
  const run = runCli(["nodejs", "--upload", path, "-e", `
    const t = await createTaskSpace("chunked");
    const p = t.page("p1");
    await p.goto("${url}");
    await p.route("*unused*", "abort");
    await p.setInputFiles("input", globalThis.FNAB_UPLOAD_PATH);
    await p.evaluate(() => fetch("/__first-chunk").then(r => { if (!r.ok) throw new Error("first-chunk sync failed"); }));
    const start = Date.now();
    const t0 = Date.now();
    const progressVal = await p.evaluate(() => window.progress);
    const evaluateMs = Date.now() - t0;
    const t1 = Date.now();
    const urlVal = await p.url();
    const urlMs = Date.now() - t1;
    const t2 = Date.now();
    const titleVal = await p.title();
    const titleMs = Date.now() - t2;
    const values = [progressVal, urlVal, titleVal];
    console.log("probe", JSON.stringify(values), Date.now()-start, JSON.stringify({ evaluateMs, urlMs, titleMs }));
    await new Promise(resolve => setTimeout(resolve, 2000));
  `], { env, timeoutMs: 120000 });
  await Promise.race([first, run.then(r => assert.fail(r.stderr + r.stdout))]);
  const start = Date.now();
  let finished = false;
  const queued = runCli(["nodejs", "-e", `
    const p = (await useTaskSpace("chunked")).page("p1");
    const start = Date.now();
    const t0 = Date.now();
    const progressVal = await p.evaluate(() => window.progress);
    const evaluateMs = Date.now() - t0;
    const t1 = Date.now();
    const urlVal = await p.url();
    const urlMs = Date.now() - t1;
    const t2 = Date.now();
    const titleVal = await p.title();
    const titleMs = Date.now() - t2;
    const values = [progressVal, urlVal, titleVal];
    console.log("independent", JSON.stringify(values), Date.now()-start, JSON.stringify({ evaluateMs, urlMs, titleMs }));
  `], { env, timeoutMs: 15000 }).then(r => { finished = true; return r; });
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal(finished, false);
  const r = await run;
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const next = await queued;
  assert.equal(next.status, 0, next.stderr + next.stdout);
  assert.equal(parts.length, 1);
  t.diagnostic("queued round finished after " + (Date.now() - start) + "ms");
  for (const result of [r, next]) {
    t.diagnostic(result.stdout.trim());
    assert.ok(result.stdout.includes(JSON.stringify([0, url, "fixture"])));
    assert.ok(Number(result.stdout.match(/fixture"\]\s+(\d+)/)?.[1]) < 2000);
    const splitMatch = result.stdout.match(/(\{"evaluateMs":\d+,"urlMs":\d+,"titleMs":\d+\})/);
    assert.ok(splitMatch, `missing split timings in: ${result.stdout}`);
  }
  release();
  const completed = await runCli(["nodejs", "-e", `
    const p = (await useTaskSpace("chunked")).page("p1");
    await p.waitForFunction(()=>document.title === "complete", undefined, {timeout:60000});
    console.log("parts", await p.evaluate(()=>window.progress));
  `], { env, timeoutMs: 70000 });
  assert.equal(completed.status, 0, completed.stderr);
  assert.match(completed.stdout, /parts 20/);
  assert.deepEqual(parts, sizes.map((size, i) => ["/" + i, size]));
  assert.equal(received.digest("hex"), expected.digest("hex"));
});
