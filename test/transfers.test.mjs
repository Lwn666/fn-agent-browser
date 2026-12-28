import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createTransfers } from "../src/bridge/transfers.mjs";
import { createState } from "../src/bridge/state.mjs";

async function setup(t) {
  const home = await mkdtemp(join(tmpdir(), "transfer-"));
  const root = join(home, "staging"), dest = join(home, "downloads");
  const spaces = ["A", "A", "B"].map((profileId, id) => ({
    id, profileId, control: "user", userHold: true, activeTargetId: String(id), tabs: [String(id)],
  }));
  const state = createState({ stateFile: join(home, "settings.json") });
  assert.deepEqual(state.manualFiles(), { manualUploads: false, manualDownloads: false });
  state.setManualFiles({ manualDownloads: true, manualUploads: true });
  assert.deepEqual(createState({ stateFile: join(home, "settings.json") }).manualFiles(), state.manualFiles());
  assert.equal(state.allowUploads() || state.allowDownloads(), false);
  const calls = [], busy = new Set(), dirs = {};
  const hubs = spaces.map(s => ({
    async send(method, params) {
      calls.push(method);
      if (params?.downloadPath) dirs[s.id] = params.downloadPath;
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: s.activeTargetId, loaderId: "doc", url: "https://example.org/" } } };
      if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
      if (method === "DOM.querySelectorAll") return { nodeIds: [2] };
      if (method === "DOM.describeNode") return { node: { backendNodeId: 3 } };
    },
  }));
  const manager = createTransfers({ root, defaultDownloadDir: () => dest,
    viewer: { attach: async target => ({ hub: hubs[target] }), refreshDownloadPolicy() {} },
    idle: { transfer(profile, key, active) { if (active) busy.add(key); else busy.delete(key); } },
    state: { ...state, getSpace: id => spaces[id] },
  });
  t.after(async () => { manager.stop(); await rm(home, { force: true, recursive: true }); });
  spaces.forEach(s => manager.claim(s, 100));
  const run = (i, op, args = {}, uid = 100) => manager.request(spaces[i], uid, { op, targetId: String(i), ...args });
  return { manager, run, calls, state, spaces, root, busy, hubs, dirs, dest };
}

test("manual upload chunks stay bound to the admin, task, document and profile; revoke cleans staging", async t => {
  const { run, state, manager, calls, busy, root, spaces } = await setup(t);
  const job = await run(0, "begin", { name: "notes.txt", size: 2, documentId: "doc", input: 3 });
  assert.ok(busy.has(job.id));
  const part = { ...job, offset: 0, data: "QQ==" };
  await assert.rejects(run(0, "chunk", part, 101));
  await assert.rejects(run(1, "chunk", part));
  await assert.rejects(run(2, "chunk", part));
  assert.deepEqual((await run(1, "list")).jobs, []);
  await run(0, "chunk", part);
  spaces[0].control = "agent";
  await assert.rejects(run(0, "chunk", { ...part, offset: 1 }));
  state.setManualFiles({ manualUploads: false });
  manager.policyChanged();
  assert.equal(busy.size, 0);
  assert.ok(!calls.includes("DOM.setFileInputFiles"));
  for (let i = 0; i < 50 && (await readdir(root)).length; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(await readdir(root), []);
});

test("downloads reject foreign frames, cap size, and refuse links, collisions and ungranted directories", async t => {
  const { run, manager, calls, hubs, dirs, dest } = await setup(t);
  await run(0, "arm");
  await assert.rejects(run(1, "arm"));
  await run(2, "arm");
  const event = data => manager.event("A", hubs[0], data);
  event({ guid: randomUUID(), frameId: "1", suggestedFilename: "foreign" });
  assert.equal(calls.at(-1), "Browser.cancelDownload");
  const guid = randomUUID();
  event({ guid, frameId: "0", suggestedFilename: "large" });
  event({ guid, state: "inProgress", totalBytes: 67108865, receivedBytes: 0 });
  assert.deepEqual((await run(0, "list")).jobs, []);
  const next = randomUUID();
  event({ guid: next, frameId: "0", suggestedFilename: "../escape" });
  await writeFile(join(dirs[0], next), "new");
  event({ guid: next, state: "completed", totalBytes: 3, receivedBytes: 3 });
  const [job] = (await run(0, "list")).jobs;
  assert.equal(job.name, "download.bin");
  const args = { id: job.id, dir: "" };
  await assert.rejects(run(0, "save", { ...args, dir: tmpdir() }));
  await assert.rejects(run(2, "save", args));
  await mkdir(dest);
  const file = join(dest, job.name), original = join(dest, "original");
  await writeFile(original, "old");
  await symlink(original, file);
  await assert.rejects(run(0, "save", args));
  assert.equal(await readFile(original, "utf8"), "old");
  await rm(file);
  await run(0, "save", args);
  assert.equal(await readFile(file, "utf8"), "new");
});
