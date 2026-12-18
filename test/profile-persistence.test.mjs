import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { makeHome, runCli, stopBridge, SDK_PATH } from "./helpers.mjs";

async function stopBridgeKeepHome(home) {
  try {
    const pid = Number((await readFile(path.join(home, "bridge.pid"), "utf8")).trim());
    if (pid > 0) process.kill(pid, "SIGTERM");
    const started = Date.now();
    while (Date.now() - started < 5000) {
      try {
        process.kill(pid, 0);
        await new Promise((r) => setTimeout(r, 50));
      } catch {
        break;
      }
    }
  } catch {
    // no bridge running
  }
}

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.url === "/set") {
        res.setHeader("Set-Cookie", "fnb_persist=yes; Max-Age=86400; Path=/");
        res.setHeader("Content-Type", "text/html");
        res.end("<html><body>set</body></html>");
        return;
      }
      res.setHeader("Content-Type", "text/html");
      res.end("<html><body>get</body></html>");
    });
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, url: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

test("profile data (cookies, localStorage) persists across bridge restarts", async (t) => {
  const home = await makeHome();
  const { server, url } = await startServer();
  const env = { FNAB_HOME: home };
  t.after(async () => {
    await stopBridge(home);
    server.close();
  });

  const first = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
    env,
    input: `
      const task = await taskSpace("persist-1");
      const page = task.page("p1");
      await page.goto(${JSON.stringify(url + "/set")});
      await page.evaluate(() => localStorage.setItem("fnb-ls", "kept"));
      console.log("C1=" + await page.evaluate(() => document.cookie));
    `,
  });
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.match(first.stdout, /C1=fnb_persist=yes/);

  await stopBridgeKeepHome(home);

  const second = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
    env,
    input: `
      const spacesBefore = await listTaskSpaces();
      console.log("SPACES_AFTER_RESTART=" + spacesBefore.length);
      const task = await taskSpace("persist-2");
      const page = task.page("p1");
      await page.goto(${JSON.stringify(url + "/get")});
      console.log("C2=" + await page.evaluate(() => document.cookie));
      console.log("LS=" + await page.evaluate(() => localStorage.getItem("fnb-ls")));
      const spaces = await listTaskSpaces();
      console.log("IDS=" + spaces.map((s) => s.id).join(","));
    `,
  });
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.match(second.stdout, /SPACES_AFTER_RESTART=0/);
  assert.match(second.stdout, /C2=fnb_persist=yes/);
  assert.match(second.stdout, /LS=kept/);
  // The second space got a fresh id (counter survived the restart).
  assert.match(second.stdout, /IDS=2/);
});
