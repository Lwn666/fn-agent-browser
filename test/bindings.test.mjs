import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { makeHome, runCli, stopBridge, SDK_PATH } from "./helpers.mjs";

async function startServer() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><title>T</title><p>ok</p>");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return { url: `http://127.0.0.1:${port}/`, close: () => new Promise((r) => server.close(r)) };
}

function run(home, script) {
  return runCli(["nodejs", "--sdk-path", SDK_PATH], { input: script, env: { FNAB_HOME: home } });
}

test("spaces, tabs, profiles and control handoff", async (t) => {
  const home = await makeHome();
  const server = await startServer();
  t.after(async () => {
    await stopBridge(home);
    await server.close();
  });
  const uniq = () => `fnb-test-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;

  await t.test("profiles and listTaskSpaces describe a created space", async () => {
    const name = uniq();
    const r = await run(
      home,
      `
      const ps = await profiles();
      console.log("PROFILES=" + JSON.stringify(ps));
      const task = await useOrCreateTaskSpace(${JSON.stringify(name)});
      console.log("TASK=" + JSON.stringify({ id: task.id, name: task.name }));
      const list = await listTaskSpaces();
      console.log("LISTED=" + list.some((s) => s.id === task.id && s.name === ${JSON.stringify(name)}));
      `,
    );
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /"isDefault":true/);
    assert.match(r.stdout, /"id":\d+/);
    assert.match(r.stdout, /LISTED=true/);
  });

  await t.test("a new space starts with one tab and createTab adds another", async () => {
    const name = uniq();
    const r = await run(
      home,
      `
      const task = await useOrCreateTaskSpace(${JSON.stringify(name)});
      const tabs = await listTabs();
      console.log("COUNT=" + tabs.length);
      const created = await globalThis.ego.createTab(${JSON.stringify(server.url)});
      console.log("CREATED=" + Boolean(created && created.targetId));
      const after = await listTabs();
      console.log("AFTER=" + after.some((tab) => tab.targetId === created.targetId));
      `,
    );
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /COUNT=1/);
    assert.match(r.stdout, /CREATED=true/);
    assert.match(r.stdout, /AFTER=true/);
  });

  await t.test("duplicate space names fail with EGO_TASK_SPACE_NAME_IN_USE", async () => {
    const name = uniq();
    const r = await run(
      home,
      `
      const first = await globalThis.ego.createTaskSpace(${JSON.stringify(name)});
      const second = await globalThis.ego.createTaskSpace(${JSON.stringify(name)});
      console.log("DUP=" + second.error_code + "|" + /already exists/.test(second.error || ""));
      `,
    );
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /DUP=EGO_TASK_SPACE_NAME_IN_USE\|true/);
  });

  await t.test("closing a space closes its tabs and later calls report NOT_FOUND", async () => {
    const name = uniq();
    const a = await run(
      home,
      `
      const task = await useOrCreateTaskSpace(${JSON.stringify(name)});
      const created = await globalThis.ego.createTab(${JSON.stringify(server.url)});
      const tabs = await listTabs({ includeChrome: false });
      console.log("ID=" + task.id);
      console.log("URL=" + (tabs.find((tab) => tab.targetId === created.targetId) || {}).url);
      await completeTaskSpace(${JSON.stringify(name)}, { keep: false });
      `,
    );
    assert.equal(a.status, 0, a.stderr + a.stdout);
    const id = Number((a.stdout.match(/ID=(\d+)/) || [])[1]);
    assert.ok(id > 0);
    assert.match(a.stdout, new RegExp(`URL=${server.url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    const b = await run(
      home,
      `
      globalThis.ego.useTaskSpace(${id});
      const r = await globalThis.ego.listTabs();
      console.log("R=" + r.error_code);
      `,
    );
    assert.equal(b.status, 0, b.stderr + b.stdout);
    assert.match(b.stdout, /R=EGO_TASK_SPACE_NOT_FOUND/);
  });

  await t.test("handoff blocks mutating calls until takeover", async () => {
    const name = uniq();
    const r = await run(
      home,
      `
      await useOrCreateTaskSpace(${JSON.stringify(name)});
      await handOffTaskSpace();
      const blocked = await globalThis.ego.createTab("about:blank");
      console.log("BLOCKED=" + blocked.error_code + ":" + blocked.error);
      await takeOverTaskSpace();
      const allowed = await globalThis.ego.createTab("about:blank");
      console.log("ALLOWED=" + Boolean(allowed && allowed.targetId));
      `,
    );
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /BLOCKED=EGO_TASK_SPACE_USER_IN_CONTROL:manual_takeover/);
    assert.match(r.stdout, /ALLOWED=true/);
  });

  await t.test("task-scoped calls without a selected space report NOT_SELECTED", async () => {
    const r = await run(
      home,
      `
      try { await listTabs(); console.log("NOERR"); }
      catch (e) { console.log("CODE=" + e.error_code); }
      `,
    );
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /CODE=EGO_TASK_SPACE_NOT_SELECTED/);
  });

  await t.test("concurrent creation of the same name lets only one succeed", async () => {
    const name = uniq();
    const r = await run(
      home,
      `
      const [x, y] = await Promise.all([
        globalThis.ego.createTaskSpace(${JSON.stringify(name)}),
        globalThis.ego.createTaskSpace(${JSON.stringify(name)}),
      ]);
      const okCount = [x, y].filter((v) => v && v.id !== undefined && !v.error).length;
      const dup = [x, y].find((v) => v && v.error_code === "EGO_TASK_SPACE_NAME_IN_USE");
      console.log("OK=" + okCount + " DUP=" + Boolean(dup));
      `,
    );
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /OK=1 DUP=true/);
  });
});
