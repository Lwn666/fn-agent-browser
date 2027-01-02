import { parseBuild, checkInputs, checkSdkNotices } from "../scripts/build-fpk.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { symlinkSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, statSync, readdirSync } from "node:fs";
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

test("offline packaging uses the bundled SDK notices and rejects stale patches or licenses", t => {
  const { root } = setup(t);
  for (const dir of ["patches", "licenses", "vendor/ego-sdk"]) mkdirSync(join(root, dir), { recursive: true });
  const patches = readdirSync("patches").filter(name => name.endsWith(".patch"));
  for (const file of [...patches.map(name => `patches/${name}`), "licenses/acorn-AUTHORS",
    "vendor/ego-sdk/PATCHES.txt", "vendor/ego-sdk/acorn-LICENSE", "vendor/ego-sdk/acorn-AUTHORS"]) {
    writeFileSync(join(root, file), readFileSync(file));
  }
  assert.deepEqual(checkSdkNotices(root), { acornVersion: "8.17.0", patchCount: patches.length });
  const patch = join(root, "patches", patches[0]);
  writeFileSync(patch, "changed");
  assert.throws(() => checkSdkNotices(root), /patches differ/);
  writeFileSync(patch, readFileSync(join("patches", patches[0])));
  writeFileSync(join(root, "vendor/ego-sdk/acorn-LICENSE"), "");
  assert.throws(() => checkSdkNotices(root), /Acorn/);
});

test("fresh install and upgrade preserve state, token and authorization and restrictive defaults", async t => {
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
  assert.ok(source.includes("LINK=/usr/local/bin/fn-agent-browser"));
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
  assert.throws(() => parseBuild(["store"]), /Redistribution risk notice[\s\S]*--accept-redistribution-risk/);
  assert.throws(() => parseBuild(["debug"], { FNAB_STORE_CHECK: "1" }), /FNAB_ACCEPT_REDISTRIBUTION_RISK=1/);
  const warnings = [];
  assert.equal(parseBuild(["store", "--accept-redistribution-risk"], {}, w => warnings.push(w)), "store");
  assert.match(warnings[0], /WARNING: Proceeding with explicit redistribution risk acknowledgment/);
  assert.throws(() => parseBuild(["--signed"]), /Usage/);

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
  const child = spawn("sleep", ["30"], { argv0: join(dir, "watchdog.enabled") });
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

test("direct and linked store CLI fail before fnpack, imports stay inert", t => {
  const { root, dir } = setup(t);
  const script = join(process.cwd(), "scripts/build-fpk.mjs");
  const link = join(root, "build.mjs");
  symlinkSync(script, link);
  for (const file of [script, link]) {
    const result = spawnSync(process.execPath, [file, "store"], { env:{ HOME:root, PATH:dir } });
    assert.equal(result.status, 1);
    assert.match(String(result.stderr), /Redistribution risk notice/);
  }
  assert.equal(spawnSync(process.execPath, ["-e", 'import("./scripts/build-fpk.mjs")'], { env:{ HOME:root, PATH:dir } }).status, 0);
  assert.throws(() => parseBuild([], { FNAB_STORE_CHECK:"true" }), /Redistribution/);
  assert.equal(parseBuild(["store"], { FNAB_ACCEPT_REDISTRIBUTION_RISK:"1" }, () => {}), "store");
  writeFileSync(join(dir, "fixture.KEY.bak"), "dummy");
  assert.throws(() => checkInputs(dir), /signing material/);
  symlinkSync(dir, join(root, "linked"));
  assert.throws(() => checkInputs(join(root, "linked")), /Unsafe/);
  assert.throws(() => checkInputs(root), /Links/);
});

test("package checks reject stale inner versions, links and synthetic signature metadata", t => {
  const { root, dir } = setup(t);
  const app = join(root, "inner"), file = join(root, "fixture.fpk");
  const put = (base, name, data = "fixture") => {
    const path = join(base, name);
    mkdirSync(join(path, ".."), { recursive:true });
    writeFileSync(path, data, { mode:0o755 });
  };
  const tar = (base, output) => {
    const result = spawnSync("tar", ["-czf", output, "-C", base, "."]);
    assert.equal(result.status, 0, String(result.stderr));
  };
  put(dir, "manifest", "appname = fn-agent-browser\nversion = 1.2.47");
  for (const name of ["ICON.PNG", "cmd/main"]) put(dir, name);
  for (const name of ["www/index.html", "src/bridge/main.mjs", "vendor/ego-sdk/index.js",
    "vendor/chromium/chrome", "bin/fn-agent-browser"]) put(app, name);
  const pack = () => { tar(app, join(dir, "app.tgz")); tar(dir, file); };
  put(app, "version.txt", "1.2.47");
  pack();
  checkPackage(file, "debug");
  const manifest = readFileSync(join(dir, "manifest"), "utf8");
  put(dir, "manifest", manifest + "\nchecksum = incorrect");
  pack();
  assert.throws(() => checkPackage(file, "debug"), /checksum mismatch/);
  put(dir, "manifest", manifest);
  put(app, "version.txt", "1.2.46");
  pack();
  assert.throws(() => checkPackage(file, "debug"), /version mismatch/);
  put(app, "version.txt", "1.2.47");
  symlinkSync("version.txt", join(app, "linked"));
  pack();
  assert.throws(() => checkPackage(file, "debug"), /unsafe or duplicate/);
  rmSync(join(app, "linked"));
  put(dir, "META-INF/signature.json", "[]");
  pack();
  assert.throws(() => checkPackage(file, "debug"));
  assert.throws(() => checkPackage(file, "signed"), { code:"ERR_ASSERTION", message:"META-INF/signature.json" });
  put(dir, "META-INF/signature.json", '{"fixture":true}');
  put(dir, "META-INF/checksums.json", '{"fixture":true}');
  put(dir, "META-INF/developer.crt", "invalid fixture");
  pack();
  assert.throws(() => checkPackage(file, "signed"), /openssl/);
});
