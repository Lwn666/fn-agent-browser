import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { EventEmitter } from "node:events";
import { link, mkdir, readFile, readdir, stat, symlink, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { createStaging } from "../src/bridge/staging.mjs";
import { createBindings } from "../src/bridge/bindings.mjs";
import { createSpace, createState } from "../src/bridge/state.mjs";
import { makeHome, runCli, stopBridge } from "./helpers.mjs";

test("local staging, cached query during a round, SPA readiness and offscreen hints", async t => {
  const home = await makeHome();
  const env = { FNAB_HOME: home };
  const path = home + "/demo.fpk";
  // Escaped control characters plus base64 inflate the paused CDP event
  // past 64 MiB if the bridge forwards its redundant body.
  const data = Buffer.alloc(10 * 1024 ** 2 + 1, 31);
  await writeFile(path, data);
  await writeFile(home + "/state.json", JSON.stringify({ allowUploads: true }));
  let received, posts = 0, notify;
  const started = new Promise(resolve => { notify = resolve; });
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  const server = http.createServer(async (req, res) => {
    if (req.method === "POST") {
      posts++;
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      received = Buffer.concat(chunks);
      notify();
      await wait;
      res.end("parsed");
      return;
    }
    res.setHeader("content-type", "text/html");
    res.end(`<title>Receiving</title><body><input type=file onchange="this.files[0].arrayBuffer().then(body=>fetch('/post',{method:'POST',body})).then(r=>r.text()).then(t=>document.title=t)">
      <div style="position:absolute;left:-10180px" role="dialog"><button>Captcha</button></div>
      <button style="position:absolute;top:3000px">Below</button>
      <script>setTimeout(()=>document.body.insertAdjacentHTML('beforeend','<button id="ready">Ready</button>'),200)</script>`);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { release(); server.close(); await stopBridge(home); });
  const run = runCli(["nodejs", "--upload", path, "--json", "-e", `
    const t = await createTaskSpace("slow");
    const p = t.page("p1");
    await p.goto("http://127.0.0.1:${server.address().port}/");
    await p.waitForSelector("#ready", {state:"visible", timeout:5000});
    console.log(await p.snapshot({scope:"full_page"}));
    await p.route("*unused*", "abort");
    await p.setInputFiles("input", globalThis.FNAB_UPLOAD_PATH);
    await p.waitForFunction(()=> document.title === "parsed", undefined, {timeout:10000});
    globalThis.FNAB_RELEASE_UPLOAD();
  `], { env });
  await Promise.race([started, run.then(r => assert.fail(r.stderr + r.stdout))]);
  // The receiver will not reply until the queries complete. Only standalone
  // list requests may bypass the round. Compound scripts must stay queued.
  const list = "console.log(JSON.stringify(await listTaskSpaces()))";
  const request = (...args) => runCli(["nodejs", "--json", ...args], { env, timeoutMs: 3500 });
  const queued = request("-e", list + '; console.log("compound")');
  const results = await Promise.all([
    request("--spaces"), request("--spaces-live"), request("-e", "await listTaskSpaces();"),
    request("-e", list), request("-e", "console.log(await listTaskSpaces())"),
  ]);
  release();
  for (const result of results) assert.equal(result.status, 0, result.stderr + result.stdout);
  const [cached, fresh, silent, array, inspected] = results.map(r => JSON.parse(r.stdout).stdout);
  assert.equal(JSON.parse(cached).taskSpaces[0].tabInfoCached, true);
  assert.deepEqual(JSON.parse(fresh).taskSpaces[0].recentTabTitles, ["Receiving"]);
  assert.equal(silent, "");
  assert.deepEqual(JSON.parse(array)[0].recentTabTitles, ["Receiving"]);
  assert.match(inspected, /Receiving/);
  const compound = await queued;
  assert.equal(compound.status, 0, compound.stderr);
  assert.match(JSON.parse(compound.stdout).stdout, /parsed.*\ncompound/);
  const r = await run;
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const doc = JSON.parse(r.stdout);
  assert.ok(doc.stderr.includes(`staged ${data.length}/${data.length}`));
  assert.match(doc.stderr, /browser selected file/);
  assert.match(doc.stdout, /Captcha.*possibly hidden/);
  assert.match(doc.stdout, /Below/);
  assert.doesNotMatch(doc.stdout, /Below.*possibly hidden/);
  assert.equal(posts, 1);
  assert.deepEqual(received, data);
  await symlink(path, home + "/link");
  for (const [file, reason] of [[path, /abort/], [home + "/link", /cannot stage/]]) {
    const failed = await runCli(["nodejs", "--json", "--upload", file, "-e", "throw Error('abort')"], { env });
    assert.equal(failed.status, 1);
    assert.match(JSON.parse(failed.stdout).stderr, reason);
  }
  for (let i = 0; i < 50 && (await readdir(home + "/cli-staging")).length; i++) await delay(20);
  assert.deepEqual(await readdir(home + "/cli-staging"), []);
  assert.deepEqual(await readFile(path), data);
});

test("staging rejects traversal, incomplete files and revoked callers, with private leases", async t => {
  const home = await makeHome();
  t.after(() => stopBridge(home));
  const root = home + "/staging";
  const allowed = new Set([11, 12]);
  const staging = await createStaging(root, uid => allowed.has(uid));
  const socket = () => Object.assign(new EventEmitter(), {
    write() {}, end(message) { this.error = JSON.parse(message).message; }, destroy() { this.emit("close"); },
  });
  const start = async (uid, name = "test.fpk", size = 1) => {
    const s = socket();
    const stage = staging(s, { kind: "local", uid });
    await stage.receive({ type: "stage", name, size });
    return { stage, s };
  };
  assert.match((await start(11, "../test")).s.error, /invalid/);
  assert.match((await start(11, "file", 513 * 1024 ** 2)).s.error, /size/);
  assert.match((await start(13)).s.error, /authorization/);
  const partial = await start(11);
  assert.equal(partial.stage.take(), null);
  partial.s.destroy();
  const a = await start(11), b = await start(12);
  for (const { stage } of [a, b]) await stage.receive({ type: "stageChunk", data: "QQ==" });
  const first = a.stage.take(), second = b.stage.take();
  assert.notEqual(first, second);
  assert.equal(a.stage.take(), null);
  assert.equal((await stat(root)).mode & 0o777, 0o700);
  assert.equal((await stat(first)).mode & 0o777, 0o600);
  a.stage.selected();
  a.s.destroy();
  assert.equal(await readFile(first, "utf8"), "A");
  allowed.delete(11);
  await staging.policyChanged();
  await assert.rejects(readFile(first), { code: "ENOENT" });
  assert.equal(await readFile(second, "utf8"), "A");
  await staging.stop();
  assert.deepEqual(await readdir(root), []);
});

test("upload paths are scoped to one caller and one round, with actionable errors", async t => {
  const home = await makeHome();
  t.after(() => stopBridge(home));
  const state = createState({ stateFile: null });
  state.setAllowUploads(true);
  state.addSpace(createSpace({ id: 1, name: "test", profileId: "default", tabs: ["tab"] }));
  let event, delivered, forwarded = 0;
  const cdp = {
    onEvent() {}, onSdkResponse() {}, onSdkSendError() {},
    onSdkMessage(fn) { event = fn; },
    async send() { return {}; },
    forwardSdkMessage(raw) { delivered = JSON.parse(raw).params.files[0]; forwarded++; },
  };
  const staging = await createStaging(home + "/private", () => true);
  const bindings = createBindings({ staging, cdp, state, allowLoopback: true, uploadRootsFor: key => [home + "/" + key] });
  const errors = [];
  const ctx = { caller: { kind: "local", uid: 11 }, sendToHost: m => {
    if (m.type === "cdpSendError") errors.push(m.message);
  } };
  await bindings.handleEgoCall({ method: "listTaskSpaces" }, ctx);
  event(JSON.stringify({ method: "Target.attachedToTarget", params: {
    sessionId: "page", targetInfo: { type: "page", targetId: "tab" },
  } }));
  const file = home + "/staging/file-a/package.fpk";
  const send = (context, files) => bindings.handleEgoCall({
    method: "sendCDPMessage", spaceId: 1,
    args: [JSON.stringify({ method: "DOM.setFileInputFiles", sessionId: "page", params: { files } })],
  }, context);
  await send({ ...ctx, upload: file, stage: { selected() {} } }, [file]);
  await mkdir(home + "/uid:11");
  await writeFile(home + "/uid:11/own.fpk", "ok");
  await send(ctx, [home + "/uid:11/own.fpk"]);
  assert.ok(delivered.startsWith(home + "/private/file-"));
  await writeFile(home + "/uid:11/own.fpk", "changed");
  assert.equal(await readFile(delivered, "utf8"), "ok");
  await staging.stop();
  await assert.rejects(readFile(delivered), { code: "ENOENT" });
  await symlink(home + "/uid:11/own.fpk", home + "/uid:11/sym");
  await link(home + "/uid:11/own.fpk", home + "/uid:11/hard");
  for (const name of ["sym", "hard", "../uid:11/own.fpk", "missing"]) {
    await send(ctx, [home + "/uid:11/" + name]);
    assert.match(errors.pop(), /local file uploads/);
  }
  assert.equal(forwarded, 2);
  await send(ctx, [file]);
  assert.match(errors.pop(), /local file uploads: use nodejs --upload FILE.*uid:11/);
  await send({ ...ctx, caller: { kind: "local", uid: 12 } }, [file]);
  assert.match(errors.pop(), /local file uploads:.*uid:12/);
  await send({ ...ctx, caller: { kind: "remote", tokenId: "fake" } }, [file]);
  assert.match(errors.pop(), /remote file uploads:.*EGO_BROWSER_OUTPUT_DIR.*token:fake/);
  state.setAllowUploads(false);
  await send({ ...ctx, upload: file }, [file]);
  assert.match(errors.pop(), /disabled/);
  assert.equal(forwarded, 2);
});

test("live listing queries only visible profiles and never substitutes stale counts", async () => {
  const state = createState({ stateFile: null });
  for (const uid of [11, 12]) {
    const space = createSpace({ id: uid, name: "test", profileId: String(uid), tabs: ["tab"] });
    space.caller = "uid:" + uid;
    state.addSpace(space);
  }
  const probes = [];
  const cdp = {
    forProfile(id) {
      return {
        async send(method, params, session, timeout) {
          probes.push([id, method, timeout]);
          throw new Error("busy");
        },
      };
    },
  };
  const bindings = createBindings({ cdp, state });
  const caller = { kind: "local", uid: 11 };
  const list = ctx => bindings.handleEgoCall({ method: "listTaskSpaces", args: [] }, { caller, ...ctx });
  const failed = await list({ liveOnly: true });
  assert.equal(failed.ok, false);
  assert.equal(failed.code, "FNAB_SPACES_UNAVAILABLE");
  const cached = await list({ cachedOnly: true });
  assert.deepEqual(cached.value.taskSpaces.map(s => [s.id, s.tabInfoCached]), [[11, true]]);
  assert.deepEqual(probes, [["11", "Target.getTargets", 750]]);
});

test("global reservations, total receive limit and a separate completed queue lease", async t => {
  const home = await makeHome();
  t.after(() => stopBridge(home));
  const staging = await createStaging(home + "/stage", () => true,
    { maxBytes: 3, idleMs: 100, receiveMs: 160, queueMs: 500 });
  const start = async (uid, size) => {
    const socket = Object.assign(new EventEmitter(), {
      write() {}, end(raw) { this.error = JSON.parse(raw).message; }, destroy() { this.emit("close"); },
    });
    const stage = staging(socket, { kind:"local", uid });
    await stage.receive({ type:"stage", name:"fixture", size });
    return { stage, socket };
  };
  const a = await start(11, 3);
  assert.match((await start(12, 1)).socket.error, /capacity/);
  const chunk = { type:"stageChunk", data:"YQ==" };
  await delay(65); await a.stage.receive(chunk);
  await delay(65); await a.stage.receive(chunk);
  await delay(65);
  assert.match(a.socket.error, /deadline/);
  const b = await start(12, 1);
  await b.stage.receive(chunk);
  await delay(200);
  assert.equal(await readFile(b.stage.take(), "utf8"), "a");
  await staging.stop();
  assert.deepEqual(await readdir(home + "/stage"), []);
});

test("snapshot refuses a changed source identity before allocating a lease", async t => {
  const home = await makeHome();
  t.after(() => stopBridge(home));
  const staging = await createStaging(home + "/stage", () => true);
  const source = home + "/source";
  await writeFile(source, "verified");
  const checked = { expected: source, stat: await stat(source, { bigint:true }) };
  const { rename } = await import("node:fs/promises");
  await rename(source, home + "/previous");
  await writeFile(source, "replacement");
  await assert.rejects(staging.snapshot(source, checked, 11), /invalid upload source/);
  assert.deepEqual(await readdir(home + "/stage"), []);
});

test("snapshot leases leave four CLI slots and capacity for another caller", async t => {
  const home = await makeHome();
  t.after(() => stopBridge(home));
  const staging = await createStaging(home + "/stage", () => true);
  const source = home + "/source";
  await writeFile(source, "");
  const checked = { expected: source, stat: await stat(source, { bigint:true }) };
  for (let i = 0; i < 24; i++) await staging.snapshot(source, checked, 11);
  await assert.rejects(staging.snapshot(source, checked, 11), /caller capacity/);
  const start = async (uid, size = 0) => {
    const socket = Object.assign(new EventEmitter(), {
      write() {}, end(raw) { this.error = JSON.parse(raw).message; }, destroy() { this.emit("close"); },
    });
    const stage = staging(socket, { kind:"local", uid });
    await stage.receive({ type:"stage", name:"fixture", size });
    return socket.error;
  };
  for (let i = 0; i < 4; i++) assert.equal(await start(11), undefined);
  assert.match(await start(11), /slot busy/);
  assert.equal(await start(12), undefined);
  await staging.revoke(11);
  assert.equal((await readdir(home + "/stage")).length, 1);
  for (let i = 0; i < 2; i++) assert.equal(await start(11, 512 * 1024 ** 2), undefined);
  assert.match(await start(11, 1), /caller capacity/);
  assert.equal(await start(12, 1), undefined);
  await staging.stop();
  assert.deepEqual(await readdir(home + "/stage"), []);
});
