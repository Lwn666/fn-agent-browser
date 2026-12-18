import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { makeHome, runCli, stopBridge, SDK_PATH } from "./helpers.mjs";

async function startServer() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(
      '<!doctype html><title>Snap</title><h1>Title</h1><button id="b">Press</button><input aria-label="Name">',
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return { url: `http://127.0.0.1:${port}/`, close: () => new Promise((r) => server.close(r)) };
}

function run(home, script) {
  return runCli(["nodejs", "--sdk-path", SDK_PATH], { input: script, env: { FNAB_HOME: home } });
}

test("snapshot on the main document", async (t) => {
  const home = await makeHome();
  const server = await startServer();
  t.after(async () => {
    await stopBridge(home);
    await server.close();
  });
  const uniq = () => `fnb-snap-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;

  await t.test("content includes page roles and refs point at backend nodes", async () => {
    const name = uniq();
    const r = await run(
      home,
      `
      const task = await taskSpace(${JSON.stringify(name)});
      const page = task.page("p1");
      await page.goto(${JSON.stringify(server.url)});
      const s = await snapshot({ scope: "full_page" });
      console.log("CONTENT=" + JSON.stringify(s.content));
      console.log("REFS=" + JSON.stringify(s.refs));
      const btn = (s.refs || []).find((x) => x.role === "button");
      console.log("BTN=" + JSON.stringify({ backend: typeof btn?.backendNodeId, refId: btn?.refId, printed: btn ? s.content.includes("[ref=" + btn.refId) : false }));
      console.log("HASNAME=" + s.content.includes("Name"));
      `,
    );
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /heading \\"Title\\"/);
    assert.match(r.stdout, /button \\"Press\\"/);
    assert.match(r.stdout, /"backend":"number"/);
    assert.match(r.stdout, /"printed":true/);
    assert.match(r.stdout, /HASNAME=true/);
  });

  await t.test("viewport scope returns content and maxResultLength truncates", async () => {
    const name = uniq();
    const r = await run(
      home,
      `
      const task = await taskSpace(${JSON.stringify(name)});
      const page = task.page("p1");
      await page.goto(${JSON.stringify(server.url)});
      const v = await snapshot({ scope: "only_within_viewport" });
      console.log("VIEW=" + (v.content || "").includes("Title"));
      const tiny = await snapshot({ maxResultLength: 1 });
      console.log("TINY=" + (tiny.content || "").length);
      `,
    );
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /VIEW=true/);
    assert.match(r.stdout, /TINY=[01]/);
  });

  await t.test("snapshot during user control rejects with USER_IN_CONTROL", async () => {
    const name = uniq();
    const r = await run(
      home,
      `
      const task = await taskSpace(${JSON.stringify(name)});
      const page = task.page("p1");
      await page.goto(${JSON.stringify(server.url)});
      const id = task.spaceId;
      await globalThis.ego.handOffTaskSpace();
      try { await globalThis.ego.snapshot({ scope: "full_page" }); console.log("NOERR"); }
      catch (e) { console.log("ERR=" + e.error_code); }
      `,
    );
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /ERR=EGO_TASK_SPACE_USER_IN_CONTROL/);
  });
});
