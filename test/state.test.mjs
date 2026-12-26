import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createState } from "../src/bridge/state.mjs";

test("space ids come from a persisted monotonic counter", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fnb-state-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "state.json");

  const a = createState({ stateFile: file });
  assert.equal(a.allocateSpaceId(), 1);
  assert.equal(a.allocateSpaceId(), 2);

  const b = createState({ stateFile: file });
  assert.equal(b.allocateSpaceId(), 3);
  assert.deepEqual(b.profiles(), [{ id: "default", name: "Default", isDefault: true }]);

  b.addSpace({ id: 3, name: "x" });
  assert.equal(b.findByName("x").id, 3);
  assert.equal(b.getSpace(3).name, "x");
  assert.equal(b.getSpace(99), undefined);
  b.removeSpace(3);
  assert.equal(b.getSpace(3), undefined);
  assert.equal(b.findByName("x"), undefined);
});

test("remote cleanup waits for removal, excludes new bindings and preserves failed records", async (t) => {
  const { createGateway } = await import("../src/bridge/gateway.mjs");
  const dir = await mkdtemp(path.join(os.tmpdir(), "fnab-cleanup-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const options = { stateFile: path.join(dir, "state.json") };
  const state = createState(options);
  const local = state.createProfile("远程：工作");
  const token = state.createToken("工作");
  const { profileId } = token;
  const started = Promise.withResolvers(), removal = Promise.withResolvers();
  let attempts = 0;
  const gateway = createGateway({
    state,
    onTokenRevoked: async () => { throw Error("cannot close"); },
    onProfileDeleted: async id => {
      assert.equal(id, profileId);
      if (++attempts === 1) {
        started.resolve();
        await removal.promise;
      }
    },
  });
  const del = (path, admin = true) => gateway.request({
    method: "DELETE", path: "/api/" + path, headers: admin ? { "x-trim-isadmin": "1" } : {},
  });
  const route = "profiles/" + profileId;
  assert.equal((await del(route, false)).status, 403);
  assert.equal((await del(route)).status, 409);
  assert.equal((await del("profiles/default")).status, 404);
  const revoked = await del("tokens/" + token.id);
  assert.equal(revoked.body.cleanupFailed, true);
  assert.equal(revoked.body.revokedProfileId, profileId);
  assert.deepEqual(revoked.body.tokens, []);
  assert.equal(state.verifyToken(token.token), null);
  state.addSpace({ id: 1, profileId });
  assert.equal((await del(route)).status, 409);
  state.removeSpace(1);
  const first = del(route);
  await started.promise;
  assert.equal(state.createToken("new", profileId), null);
  assert.equal(state.profileById(profileId), null);
  assert.ok(createState(options).profileById(profileId));
  assert.equal((await del(route)).status, 404);
  removal.reject(Error("disk failure"));
  assert.equal((await first).status, 500);
  assert.ok(state.profileById(profileId));
  assert.equal((await del(route)).status, 200);
  assert.equal(attempts, 2);
  const restored = createState(options);
  assert.equal(restored.profileById(profileId), null);
  assert.ok(restored.profileById(local.id));
});
