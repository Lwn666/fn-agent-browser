import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, copyFile, chmod } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WIZARD_INSTALL = path.join(root, "fpk/wizard/install");
const WIZARD_UNINSTALL = path.join(root, "fpk/wizard/uninstall");
const UNINSTALL_INIT = path.join(root, "fpk/cmd/uninstall_init");
const UNINSTALL_CALLBACK = path.join(root, "fpk/cmd/uninstall_callback");

test("wizard files: install guide and uninstall data choice are present and valid", async () => {
  const install = JSON.parse(await readFile(WIZARD_INSTALL, "utf8"));
  assert.ok(Array.isArray(install) && install.length > 0);
  assert.equal(typeof install[0].stepTitle, "string");
  const installTips = install[0].items.filter((item) => item.type === "tips" && item.helpText);
  assert.ok(installTips.length >= 1, "install wizard should show guidance tips");
  assert.ok(installTips.some((item) => /授权/.test(item.helpText) && /令牌/.test(item.helpText)));

  const uninstall = JSON.parse(await readFile(WIZARD_UNINSTALL, "utf8"));
  assert.ok(Array.isArray(uninstall) && uninstall.length > 0);
  const radio = uninstall[0].items.find((item) => item.type === "radio" && item.field === "wizard_data_action");
  assert.ok(radio, "uninstall wizard should ask about data retention");
  assert.equal(radio.initValue, "keep");
  const values = radio.options.map((o) => o.value);
  assert.deepEqual(values, ["keep", "delete"]);
});

test("uninstall_callback: keeps data by default, deletes only when chosen", async (t) => {
  const base = await mkdtemp(path.join(os.tmpdir(), "fnb-wizard-"));
  const dataDir = path.join(base, "@appdata", "fn-agent-browser");
  await mkdir(path.join(dataDir, "chrome-profile"), { recursive: true });
  await writeFile(path.join(dataDir, "state.json"), '{"tokens":[]}');
  await writeFile(path.join(dataDir, "chrome-profile", "Cookies"), "cookie-data");
  await writeFile(path.join(dataDir, ".hidden"), "x");
  t.after(() => rm(base, { recursive: true, force: true }));

  const run = (env) =>
    spawnSync("bash", [UNINSTALL_CALLBACK], {
      env: { PATH: process.env.PATH, TRIM_PKGVAR: dataDir, ...env },
      encoding: "utf8",
    });

  // Default / explicit keep: files stay.
  let r = run({});
  assert.equal(r.status, 0, r.stderr);
  assert.ok((await readdir(dataDir)).includes("state.json"));
  r = run({ wizard_data_action: "keep" });
  assert.equal(r.status, 0, r.stderr);
  assert.ok((await readdir(dataDir)).includes("chrome-profile"));

  // A TRIM_PKGVAR that is not our app data dir must never be wiped.
  const other = path.join(base, "unrelated");
  await mkdir(other, { recursive: true });
  await writeFile(path.join(other, "keep.txt"), "must stay");
  r = spawnSync("bash", [UNINSTALL_CALLBACK], {
    env: { PATH: process.env.PATH, TRIM_PKGVAR: other, wizard_data_action: "delete" },
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.ok((await readdir(other)).includes("keep.txt"));

  // Explicit delete: app data dir is emptied (including hidden files).
  r = run({ wizard_data_action: "delete" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(await readdir(dataDir), []);
});

test("uninstall_init stops the app via cmd/main before files are removed", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fnb-uninit-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await copyFile(UNINSTALL_INIT, path.join(dir, "uninstall_init"));
  await chmod(path.join(dir, "uninstall_init"), 0o755);
  const marker = path.join(dir, "stopped");
  await writeFile(path.join(dir, "main"), `#!/bin/bash\necho "$1" > ${JSON.stringify(marker)}\n`);
  await chmod(path.join(dir, "main"), 0o755);
  const r = spawnSync("bash", [path.join(dir, "uninstall_init")], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(await readFile(marker, "utf8"), "stop\n");
});

test("uninstall refuses a linked data directory", async (t) => {
  const { symlink } = await import("node:fs/promises");
  const base = await mkdtemp(path.join(os.tmpdir(), "fnab-link-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const target = path.join(base, "shared");
  const dir = path.join(base, "@appdata", "fn-agent-browser");
  await mkdir(target);
  await mkdir(path.dirname(dir));
  await writeFile(path.join(target, "keep"), "shared");
  await symlink(target, dir);
  const result = spawnSync("bash", [UNINSTALL_CALLBACK], {
    env: { PATH: process.env.PATH, TRIM_PKGVAR: dir, wizard_data_action: "delete" },
  });
  assert.equal(result.status, 1);
  assert.deepEqual(await readdir(target), ["keep"]);
});
