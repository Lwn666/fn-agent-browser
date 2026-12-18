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
