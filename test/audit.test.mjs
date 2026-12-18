import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createAuditLog } from "../src/bridge/audit.mjs";

test("audit log keeps a bounded in-memory tail and appends JSONL", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fnb-audit-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "audit.log");

  const audit = createAuditLog({ file, keep: 3 });
  audit.record({ event: "egoCall", method: "snapshot", caller: { uid: 984 } });
  audit.record({ event: "egoCall", method: "createTab", caller: { uid: 984 } });
  audit.record({ event: "takeover.hand-off", space: 2 });
  audit.record({ event: "egoCall", method: "sendCDPMessage" });

  const recent = audit.recent(10);
  assert.equal(recent.length, 3);
  assert.equal(recent[2].method, "sendCDPMessage");
  assert.ok(recent.every((entry) => typeof entry.at === "string"));

  const lines = (await readFile(file, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(lines.length, 4);
  assert.equal(lines[0].caller.uid, 984);
});

test("audit log rotates when the file grows past the limit", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fnb-audit-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "audit.log");
  const audit = createAuditLog({ file, maxBytes: 200 });
  for (let i = 0; i < 20; i++) audit.record({ event: "egoCall", method: "snapshot", i });
  const rotated = await readFile(`${file}.1`, "utf8").catch(() => "");
  assert.ok(rotated.length > 0, "expected a rotated audit file");
  const current = await readFile(file, "utf8");
  assert.ok(current.length < 400);
});

test("audit failures never throw", () => {
  const audit = createAuditLog({ file: "/proc/definitely-not-writable/audit.log" });
  assert.doesNotThrow(() => audit.record({ event: "egoCall", method: "snapshot" }));
  assert.equal(audit.recent(5).length, 1);
});
