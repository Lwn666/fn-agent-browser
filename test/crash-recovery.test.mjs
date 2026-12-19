import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import http from "node:http";
import { makeHome, runCli, stopBridge, SDK_PATH } from "./helpers.mjs";

function findChromePid(home) {
  const marker = `${home}/chrome-profile`;
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const cmdline = readFileSync(`/proc/${name}/cmdline`, "utf8");
      if (cmdline.includes(marker) && !cmdline.includes("--type=")) return Number(name);
    } catch {
      // process gone
    }
  }
  return null;
}

async function waitForChrome(home, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const pid = findChromePid(home);
    if (pid) return pid;
    await new Promise((r) => setTimeout(r, 100));
  }
  return null;
}

test("G17: bridge recovers after Chrome exits", async (t) => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><title>Recovered</title><h1>ok</h1>");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const home = await makeHome();
  t.after(async () => {
    await stopBridge(home);
    await new Promise((r) => server.close(r));
  });
  const env = { FNAB_HOME: home, FNAB_ALLOW_LOOPBACK: "1" };

  const first = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
    env,
    input: `
    const task = await createTaskSpace("crash-test");
    const page = task.page("p1");
    await page.goto(${JSON.stringify(url)});
    console.log("BEFORE=" + (await page.evaluate(() => document.title)));
    `,
  });
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.match(first.stdout, /BEFORE=Recovered/);

  const pid = await waitForChrome(home);
  assert.ok(pid, "chrome pid not found");
  process.kill(pid, "SIGKILL");

  // Wait for the hub to relaunch Chrome, then run a new round.
  let ok = false;
  let last = null;
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline && !ok) {
    await new Promise((r) => setTimeout(r, 500));
    last = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
      env,
      timeoutMs: 30000,
      input: `
      const list = await listTaskSpaces();
      const found = list.find((s) => s.name === "crash-test");
      if (!found) { console.log("NO_SPACE"); }
      else {
        const task = await useTaskSpace(found.id);
        const page = await task.newPage();
        await page.goto(${JSON.stringify(url)});
        console.log("AFTER=" + (await page.evaluate(() => document.title)));
      }
      `,
    });
    ok = last.status === 0 && /AFTER=Recovered/.test(last.stdout);
  }
  assert.ok(ok, `round did not recover; last=${last && (last.stdout + last.stderr)}`);
});
