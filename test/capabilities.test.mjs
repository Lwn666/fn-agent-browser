import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { makeHome, runCli, stopBridge, SDK_PATH } from "./helpers.mjs";

test("G14/G16/G11: viewport, readableText, cookies and storage helpers", async (t) => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(
      "<!doctype html><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><title>Caps</title><h1>Heading</h1><p>First   para.</p><p>Second para.</p>",
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const home = await makeHome();
  t.after(async () => {
    await stopBridge(home);
    await new Promise((r) => server.close(r));
  });
  const r = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
    env: { FNAB_HOME: home, FNAB_ALLOW_LOOPBACK: "1" },
    input: `
    const task = await createTaskSpace("caps-test");
    const page = task.page("p1");
    await page.goto(${JSON.stringify(url)});

    await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    const vp = await page.evaluate(() => ({ w: innerWidth, h: innerHeight, dpr: devicePixelRatio }));
    console.log("VP=" + JSON.stringify(vp));
    await page.resetViewport();
    const vp2 = await page.evaluate(() => ({ w: innerWidth }));
    console.log("VP2=" + JSON.stringify(vp2));

    const text = await page.readableText();
    console.log("TEXT=" + JSON.stringify(text));
    const short = await page.readableText({ maxLength: 7 });
    console.log("SHORT=" + JSON.stringify(short));

    await page.setCookie("a", "1", { path: "/" });
    await page.setCookie("b", "two");
    console.log("COOKIES=" + JSON.stringify(await page.cookies()));
    await page.clearCookies();
    console.log("COOKIES_AFTER=" + JSON.stringify(await page.cookies()));

    await page.setStorage("k1", "v1");
    await page.setStorage("s1", "sv1", { session: true });
    console.log("STORAGE=" + JSON.stringify(await page.storage()));
    await page.clearStorage();
    await page.clearStorage({ session: true });
    console.log("STORAGE_AFTER=" + JSON.stringify(await page.storage()));
    `,
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const vp = JSON.parse((r.stdout.match(/VP=(.*)/) || [])[1]);
  assert.deepEqual(vp, { w: 390, h: 844, dpr: 2 });
  assert.match(r.stdout, /VP2=\{"w":1280\}/);
  const text = JSON.parse((r.stdout.match(/TEXT=(.*)/) || [])[1]);
  assert.match(text, /Heading/);
  assert.match(text, /First para\./);
  assert.match(r.stdout, /SHORT="Heading"/);
  assert.match(r.stdout, /COOKIES=\[.*"name":"a","value":"1".*"name":"b","value":"two"/);
  assert.match(r.stdout, /COOKIES_AFTER=\[\]/);
  assert.match(r.stdout, /STORAGE=\{.*"k1":"v1".*"s1":"sv1"/);
  assert.match(r.stdout, /STORAGE_AFTER=\{"localStorage":\{\},"sessionStorage":\{\}\}/);
});

test("U2: option validation errors carry EGO_INVALID_ARGUMENT", async (t) => {
  const home = await makeHome();
  t.after(() => stopBridge(home));
  const r = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
    env: { FNAB_HOME: home },
    input: `
    const task = await createTaskSpace("arg-test");
    const page = task.page("p1");
    for (const [label, fn] of [
      ["zero", () => page.setViewport({ width: 0, height: 600 })],
      ["unknown", () => page.setViewport({ width: 800, height: 600, bogus: 1 })],
      ["badType", () => page.screenshot({ fullPage: "yes" })],
    ]) {
      try { await fn(); console.log(label + "=ok"); }
      catch (e) { console.log(label + "=" + (e.error_code || "none") + ":" + e.name); }
    }
    `,
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /zero=EGO_INVALID_ARGUMENT:TypeError/);
  assert.match(r.stdout, /unknown=EGO_INVALID_ARGUMENT:TypeError/);
  assert.match(r.stdout, /badType=EGO_INVALID_ARGUMENT:TypeError/);
});

test("W2: setViewport/setCookie/cdp argument errors carry EGO_INVALID_ARGUMENT", async (t) => {
  const home = await makeHome();
  t.after(() => stopBridge(home));
  const r = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
    env: { FNAB_HOME: home },
    input: `
    const task = await createTaskSpace("w2-test");
    const page = task.page("p1");
    const out = {};
    try { await page.setViewport({ width: 100 }); out.vp = "ok"; } catch (e) { out.vp = e.error_code; }
    try { await page.setCookie("", "v"); out.cookie = "ok"; } catch (e) { out.cookie = e.error_code; }
    try { await page.cdp("Target.getTargets", { sessionId: "x" }); out.cdp = "ok"; } catch (e) { out.cdp = e.error_code; }
    console.log("W2=" + JSON.stringify(out));
    `,
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const out = JSON.parse((r.stdout.match(/W2=(.*)/) || [])[1]);
  assert.equal(out.vp, "EGO_INVALID_ARGUMENT");
  assert.equal(out.cookie, "EGO_INVALID_ARGUMENT");
  assert.equal(out.cdp, "EGO_INVALID_ARGUMENT");
});
