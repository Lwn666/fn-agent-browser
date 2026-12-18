import test from "node:test";
import assert from "node:assert/strict";
import { makeHome, runCli, stopBridge, SDK_PATH } from "./helpers.mjs";

function run(home, script) {
  return runCli(["nodejs", "--sdk-path", SDK_PATH], { input: script, env: { FNAB_HOME: home } });
}

test("raw CDP forwarding with per-space ownership checks", async (t) => {
  const home = await makeHome();
  t.after(() => stopBridge(home));
  const uniq = () => `fnb-cdp-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;

  await t.test("a forwarded command returns with its original id", async () => {
    const name = uniq();
    const r = await run(
      home,
      `
      const t = await globalThis.ego.createTaskSpace(${JSON.stringify(name)});
      globalThis.ego.useTaskSpace(t.id);
      const got = await new Promise((resolve) => {
        globalThis.ego.onCDPMessage = (raw) => {
          const m = JSON.parse(raw);
          if (m.id === 42) resolve(m);
        };
        globalThis.ego.sendCDPMessage(JSON.stringify({ id: 42, method: "Browser.getVersion" }));
      });
      console.log("PRODUCT=" + got.result.product);
      `,
    );
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /PRODUCT=.*159\.0\.8154\.112/);
  });

  await t.test("sending without a selected space reports NOT_SELECTED", async () => {
    const r = await run(
      home,
      `
      let code = null;
      globalThis.ego.onSendCDPMessageError = (m, c) => { code = c; };
      globalThis.ego.sendCDPMessage(JSON.stringify({ id: 1, method: "Browser.getVersion" }));
      await new Promise((r) => setTimeout(r, 300));
      console.log("ERR=" + code);
      `,
    );
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /ERR=EGO_TASK_SPACE_NOT_SELECTED/);
  });

  await t.test("sending during user control reports USER_IN_CONTROL", async () => {
    const name = uniq();
    const r = await run(
      home,
      `
      const t = await globalThis.ego.createTaskSpace(${JSON.stringify(name)});
      globalThis.ego.useTaskSpace(t.id);
      await globalThis.ego.handOffTaskSpace();
      let code = null;
      globalThis.ego.onSendCDPMessageError = (m, c) => { code = c; };
      globalThis.ego.sendCDPMessage(JSON.stringify({ id: 1, method: "Browser.getVersion" }));
      await new Promise((r) => setTimeout(r, 300));
      console.log("ERR=" + code);
      `,
    );
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /ERR=EGO_TASK_SPACE_USER_IN_CONTROL/);
  });

  await t.test("closing a tab owned by another space is refused", async () => {
    const aName = uniq();
    const bName = uniq();
    const r = await run(
      home,
      `
      const a = await globalThis.ego.createTaskSpace(${JSON.stringify(aName)});
      globalThis.ego.useTaskSpace(a.id);
      const ltA = await globalThis.ego.listTabs();
      const aTarget = ltA.tabs[0].targetId;
      const b = await globalThis.ego.createTaskSpace(${JSON.stringify(bName)});
      globalThis.ego.useTaskSpace(b.id);
      let code = null;
      globalThis.ego.onSendCDPMessageError = (m, c) => { code = c; };
      globalThis.ego.sendCDPMessage(JSON.stringify({ id: 1, method: "Target.closeTarget", params: { targetId: aTarget } }));
      await new Promise((r) => setTimeout(r, 300));
      console.log("ERR=" + code);
      globalThis.ego.useTaskSpace(a.id);
      const ltA2 = await globalThis.ego.listTabs();
      console.log("STILL=" + ltA2.tabs.some((tab) => tab.targetId === aTarget));
      `,
    );
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /ERR=EGO_OPERATION_FAILED/);
    assert.match(r.stdout, /STILL=true/);
  });

  await t.test("activateTarget in the selected space marks the tab active", async () => {
    const name = uniq();
    const r = await run(
      home,
      `
      const a = await globalThis.ego.createTaskSpace(${JSON.stringify(name)});
      globalThis.ego.useTaskSpace(a.id);
      const created = await globalThis.ego.createTab("about:blank");
      globalThis.ego.sendCDPMessage(JSON.stringify({ id: 5, method: "Target.activateTarget", params: { targetId: created.targetId } }));
      await new Promise((r) => setTimeout(r, 300));
      const lt = await globalThis.ego.listTabs();
      const found = lt.tabs.find((tab) => tab.targetId === created.targetId);
      console.log("ACTIVE=" + Boolean(found && found.active));
      `,
    );
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /ACTIVE=true/);
  });
});
