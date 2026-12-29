import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, statSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createState } from "../src/bridge/state.mjs";
import { checkPackage } from "../scripts/check-fpk.mjs";

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "fnab-upgrade-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const dir = join(root, "@appdata/fn-agent-browser");
  mkdirSync(dir, { recursive: true });
  const hook = (name, action = "") => {
    const result = spawnSync("bash", ["fpk/cmd/" + name, "status"], {
      env: { PATH: "/usr/bin:/bin", TRIM_PKGVAR: dir, TRIM_APPDEST: root, wizard_data_action: action },
    });
    assert.equal(result.status, name === "main" ? 3 : 0, String(result.stderr));
  };
  return { dir, root, hook, stateFile: join(dir, "state.json") };
}

test("fresh install and upgrade preserve profile, credentials, consent and restrictive defaults", async t => {
  const { dir, hook, stateFile } = setup(t);
  hook("install_init"); hook("install_callback");
  const old = process.env.FNAB_PREVIOUS_STATE ? await import(process.env.FNAB_PREVIOUS_STATE) : { createState };
  const state = old.createState({ stateFile });
  for (const key of ["allowLoopback", "allowRemoteLan", "allowUploads", "allowDownloads"]) assert.equal(state[key](), false);
  assert.deepEqual(state.manualFiles(), { manualDownloads: false, manualUploads: false });
  assert.equal(state.mcp().enabled, false);
  assert.deepEqual(state.authorizedUids(), []);
  state.setAuthorizedUids([101]);
  state.setManualFiles({ manualDownloads: true });
  const remote = state.createToken("demo");
  const before = readFileSync(stateFile);
  const log = join(dir, "bridge.log");
  writeFileSync(log, "old", { mode: 0o644 });
  hook("upgrade_init"); hook("upgrade_callback"); hook("main");
  assert.deepEqual(readFileSync(stateFile), before);
  assert.equal(statSync(log).mode & 0o777, 0o600);
  const current = createState({ stateFile });
  assert.equal(current.verifyToken(remote.token).profileId, remote.profileId);
  assert.deepEqual(current.authorizedUids(), [101]);
  assert.equal(current.manualFiles().manualDownloads, true);
  assert.equal(current.allowDownloads(), false);
});

test("uninstall keeps data by default and deletes only private files on request", t => {
  const { dir, root, hook } = setup(t);
  const shared = join(root, "shared");
  writeFileSync(shared, "keep");
  for (const name of ["state.json", ".hidden", "..hidden"]) writeFileSync(join(dir, name), "data");
  // Exercise an isolated copy without touching the host CLI link.
  const source = readFileSync("fpk/cmd/uninstall_callback", "utf8");
  const run = action => {
    const result = spawnSync("bash", ["-c", source.replace("LINK=/usr/local/bin/fn-agent-browser", "LINK=" + shared)], {
      env: { PATH: "/usr/bin:/bin", TRIM_PKGVAR: dir, wizard_data_action: action },
    });
    assert.equal(result.status, 0);
  };
  run(""); hook("install_callback");
  assert.equal(readdirSync(dir).length, 3);
  run("delete");
  assert.deepEqual(readdirSync(dir), []);
  assert.equal(readFileSync(shared, "utf8"), "keep");
});

test("store gate warns and requires explicit confirmation flag, unknown build flags fail closed, unsigned archive fails signed check", t => {
  const denied = spawnSync(process.execPath, ["scripts/build-fpk.mjs", "store"], { encoding: "utf8" });
  assert.equal(denied.status, 1);
  assert.match(denied.stderr, /Redistribution risk notice/);
  assert.match(denied.stderr, /--accept-redistribution-risk/);

  const deniedEnv = spawnSync(process.execPath, ["scripts/build-fpk.mjs", "debug"], {
    encoding: "utf8",
    env: { ...process.env, FNAB_STORE_CHECK: "1", FNAB_ACCEPT_REDISTRIBUTION_RISK: "" },
  });
  assert.equal(deniedEnv.status, 1);
  assert.match(deniedEnv.stderr, /FNAB_ACCEPT_REDISTRIBUTION_RISK=1/);

  // With explicit confirmation flag, the risk notice is printed and execution
  // advances past the license gate (still enforcing fnpack cert check).
  const ack = spawnSync(process.execPath, ["scripts/build-fpk.mjs", "store", "--accept-redistribution-risk"], { encoding: "utf8" });
  assert.match(ack.stderr, /WARNING: Proceeding with explicit redistribution risk acknowledgment/);
  assert.doesNotMatch(ack.stderr, /Refusing to proceed without explicit risk acknowledgment/);

  assert.equal(spawnSync(process.execPath, ["scripts/build-fpk.mjs", "--signed"]).status, 1);

  const { root, dir } = setup(t);
  mkdirSync(join(dir, "cmd"));
  for (const name of ["manifest", "app.tgz", "ICON.PNG", "cmd/main"]) writeFileSync(join(dir, name), "fixture");
  const file = join(root, "fixture.fpk");
  assert.equal(spawnSync("tar", ["-czf", file, "-C", dir, "."]).status, 0);
  assert.throws(() => checkPackage(file, "signed"), /signature.json/);
});

test("stale watchdog pid never terminates an unrelated process", async t => {
  const { dir, root } = setup(t);
  const { spawn } = await import("node:child_process");
  const child = spawn("sleep", ["30"]);
  t.after(() => child.kill());
  writeFileSync(join(dir, "watchdog.pid"), String(child.pid));
  mkdirSync(join(root, "src"));
  const stop = spawnSync("bash", ["fpk/cmd/main", "stop"], {
    env: { PATH: "/usr/bin:/bin", TRIM_PKGVAR: dir, TRIM_APPDEST: root },
  });
  assert.equal(stop.status, 0);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(child.signalCode, null);
  assert.equal(child.exitCode, null);
});

test("file badge label is rendered as text node, never concatenated into innerHTML", () => {
  const html = readFileSync("web/index.html", "utf8");
  assert.ok(!/bEl\.innerHTML\s*=\s*libIcon\([^)]*\)\s*\+\s*badge\.label/.test(html));
  assert.match(html, /bEl\.appendChild\(document\.createTextNode\(badge\.label\)\)/);
});
