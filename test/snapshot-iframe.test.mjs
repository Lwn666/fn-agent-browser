import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { makeHome, runCli, stopBridge, SDK_PATH } from "./helpers.mjs";

async function startServer() {
  let port;
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    if (req.url.startsWith("/frame")) {
      res.end('<button aria-label="Run iframe action">Run</button><label>Iframe field <input></label>');
    } else if (req.url.startsWith("/loc")) {
      res.end(
        '<a href="/nav-target?locator=unique">unique link</a>' +
          '<a href="/nav-target?locator=duplicate">dup-A</a>' +
          '<a href="/nav-target?locator=duplicate">dup-B</a>' +
          "<button>Ok</button>",
      );
    } else {
      res.end(
        '<!doctype html><title>Host</title><h1>Host page</h1><button id="main-btn">Main button</button>' +
          `<iframe src="/frame"></iframe><iframe src="http://localhost:${port}/frame"></iframe>`,
      );
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = server.address().port;
  return {
    baseUrl: `http://127.0.0.1:${port}/`,
    locUrl: `http://127.0.0.1:${port}/loc`,
    close: () => new Promise((r) => server.close(r)),
  };
}

function run(home, script) {
  return runCli(["nodejs", "--sdk-path", SDK_PATH], { input: script, env: { FNAB_HOME: home } });
}

const REF_SCRIPT = (name, url, snapshotOpts) => `
  const task = await taskSpace(${JSON.stringify(name)});
  const page = task.page("p1");
  await page.goto(${JSON.stringify(url)});
  const s = await globalThis.ego.snapshot(${JSON.stringify(snapshotOpts)});
  console.log("SNAP=" + JSON.stringify(s));
`;

test("snapshot across frames, subtree scope and stable locators", async (t) => {
  const home = await makeHome();
  const server = await startServer();
  t.after(async () => {
    await stopBridge(home);
    await server.close();
  });
  const uniq = () => `fnb-ifr-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;

  await t.test("child frames contribute content and refs carry frameId", async () => {
    const r = await run(home, REF_SCRIPT(uniq(), server.baseUrl, { scope: "full_page" }));
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const m = r.stdout.match(/SNAP=(\{.*\})/);
    assert.ok(m, r.stdout);
    const snap = JSON.parse(m[1]);
    assert.ok(snap.content.includes("Main button"));
    assert.ok(snap.content.includes("Run iframe action"));
    const iframeRefs = snap.refs.filter((x) => x.role === "button" && x.name === "Run iframe action");
    assert.equal(iframeRefs.length, 2);
    assert.ok(iframeRefs.every((x) => typeof x.frameId === "string" && x.frameId.length > 0));
    const mainBtn = snap.refs.find((x) => x.role === "button" && x.name === "Main button");
    assert.ok(mainBtn);
    assert.equal(mainBtn.frameId, undefined);
    assert.ok(mainBtn.backendNodeId > 0);
  });

  await t.test("subtree scope renders only the selected node's subtree", async () => {
    const r2 = await run(
      home,
      `
      const task = await taskSpace(${JSON.stringify(uniq())});
      const page = task.page("p1");
      await page.goto(${JSON.stringify(server.baseUrl)});
      const full = await globalThis.ego.snapshot({ scope: "full_page" });
      const btn = full.refs.find((r) => r.role === "button" && r.name === "Main button");
      const s = await globalThis.ego.snapshot({ scope: "subtree", root: btn.backendNodeId });
      console.log("SUB=" + JSON.stringify(s));
      `,
    );
    assert.equal(r2.status, 0, r2.stderr + r2.stdout);
    const snap = JSON.parse(r2.stdout.match(/SUB=(\{.*\})/)[1]);
    assert.ok(snap.content.includes("Main button"));
    assert.ok(!snap.content.includes("Run iframe action"));
    assert.ok(!snap.content.includes("Host page"));
    assert.equal(snap.refs[0].refId, 1);
  });

  await t.test("a missing subtree root rejects with EGO_SNAPSHOT_FAILED", async () => {
    const r = await run(
      home,
      `
      const task = await taskSpace(${JSON.stringify(uniq())});
      const page = task.page("p1");
      await page.goto(${JSON.stringify(server.baseUrl)});
      try { await globalThis.ego.snapshot({ scope: "subtree", root: 987654321 }); console.log("NOERR"); }
      catch (e) { console.log("ERR=" + e.error_code); }
      `,
    );
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /ERR=EGO_SNAPSHOT_FAILED/);
  });

  await t.test("stable locators are emitted only when unique", async () => {
    const r = await run(home, REF_SCRIPT(uniq(), server.locUrl, { scope: "full_page", includeStableLocator: true }));
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const snap = JSON.parse(r.stdout.match(/SNAP=(\{.*\})/)[1]);
    assert.ok(snap.content.includes("loc=href:/nav-target?locator=unique"), snap.content);
    assert.ok(!snap.content.includes("href:/nav-target?locator=duplicate"), snap.content);
    assert.ok(snap.content.includes('loc=role:link[name="dup-A"]'), snap.content);
    assert.ok(snap.content.includes('loc=role:link[name="dup-B"]'), snap.content);
    const uniqueLink = snap.refs.find((x) => x.name === "unique link");
    assert.equal(uniqueLink.loc, "href:/nav-target?locator=unique");
  });
});
