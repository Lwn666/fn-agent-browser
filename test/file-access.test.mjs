import test from "node:test";
import assert from "node:assert/strict";
import { allowedFolder, canonicalFolder } from "../src/bridge/file-access.mjs";

test("download grant must match both application and current user's ACL", async () => {
  const dir = "/vol1/shared";
  const api = {
    listSharedFolders: async () => ({ ok: true, paths: [dir] }),
    call: async (method, { uid, path }) => {
      assert.equal(method, "trim.file.checkUserACL");
      return { ok: true, data: [{ path, readable: true, writable: uid === 1000 }] };
    },
  };
  const check = (uid, target = dir) => allowedFolder(api, uid, target, null, () => true);
  assert.equal(await check(1000), true);
  for (const uid of [null, 1001, -1, "1000"]) assert.equal(await check(uid), false);
  assert.equal(await check(1000, dir + "-other"), false);
  api.call = async () => ({ ok: false });
  assert.equal(await check(1000), false);
  for (const value of ["/tmp", "/vol1/../etc", "/volume/share", "/vol1/"]) assert.equal(canonicalFolder(value), false);
});

import { createGateway } from "../src/bridge/gateway.mjs";
import { createState } from "../src/bridge/state.mjs";

test("admin header alone cannot register arbitrary existing absolute paths", async () => {
  const state = createState({});
  const gateway = createGateway({ state, viewer: {}, trimApi: null });
  const result = await gateway.request({ method: "POST", path: "/api/files",
    headers: { "x-trim-isadmin": "1" }, body: { downloadDir: "/tmp", allowDownloads: true } });
  assert.equal(result.status, 403);
  assert.equal(state.downloadDir(), "");
  assert.equal(state.allowDownloads(), false);
});

test("download ownership survives restart and is never inferred for legacy paths", async t => {
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const home = await mkdtemp(join(tmpdir(), "fnab-grant-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const stateFile = join(home, "state.json");
  const load = () => createState({ stateFile });
  await writeFile(stateFile, JSON.stringify({ downloadDir: "/vol1/docs", authorizedUids: [1000] }));
  assert.equal(load().downloadUid(), null);
  load().setDownloadDir("/vol1/docs", 1000);
  assert.equal(load().downloadUid(), 1000);
  load().setDownloadDir("");
  assert.equal(load().downloadUid(), null);
  assert.deepEqual(load().authorizedUids(), [1000]);
});
