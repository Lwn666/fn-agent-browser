import test from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  readlinkSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { parseBuild, checkInputs, checkRootInputFiles, normalizeStagePermissions } from "../scripts/build-fpk.mjs";
import { checkPackage } from "../scripts/check-fpk.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const MAIN = join(root, "fpk/cmd/main");
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function tmp(t, prefix = "fnab-b-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function freePort() {
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function waitFor(fn, label, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (fn()) return;
    await sleep(100);
  }
  assert.fail("timed out waiting for " + label);
}

// A fake bridge: binds the TCP port (exit 98 when occupied, like the real
// bridge), publishes both sockets and bridge.pid, then stays alive.
const FAKE_BRIDGE = `
import net from "node:net";
import fs from "node:fs";
const server = net.createServer();
server.on("error", e => process.exit(e.code === "EADDRINUSE" ? 98 : 1));
server.listen(Number(process.env.FNAB_REMOTE_PORT), "127.0.0.1", () => {
  for (const p of [process.env.FNAB_PUBLIC_SOCKET, process.env.FNAB_GATEWAY_SOCKET]) {
    try { fs.unlinkSync(p); } catch {}
    net.createServer().listen(p);
  }
  fs.writeFileSync(process.env.FNAB_HOME + "/fake.pid", String(process.pid));
  if (process.env.FAKE_STOP_DURING_START)
    fs.writeFileSync(process.env.FNAB_HOME + "/stop.requested", "x");
  fs.writeFileSync(process.env.FNAB_HOME + "/bridge.pid", String(process.pid));
});
setInterval(() => {}, 1000);
`;

function makeFakeApp(t) {
  const base = mkdtempSync(join(tmpdir(), "fnab-b-app-"));
  const app = join(base, "app"), data = join(base, "data");
  mkdirSync(join(app, "src/bridge"), { recursive: true });
  mkdirSync(join(app, "vendor/chromium"), { recursive: true });
  mkdirSync(data, { recursive: true });
  const mainMjs = join(app, "src/bridge/main.mjs");
  writeFileSync(mainMjs, FAKE_BRIDGE);
  writeFileSync(join(app, "vendor/chromium/chrome"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  t.after(() => {
    for (const name of ["app.pid", "bridge.pid", "watchdog.pid", "fake.pid"]) {
      try { process.kill(Number(readFileSync(join(data, name), "utf8").trim()), "SIGKILL"); } catch {}
    }
    rmSync(base, { recursive: true, force: true });
  });
  return { base, app, data, mainMjs };
}

function runMain(fx, port, args, extra = {}, mainPath = MAIN) {
  return spawnSync("bash", [mainPath, ...args], {
    encoding: "utf8",
    timeout: 20000,
    env: {
      PATH: "/usr/bin:/bin", TRIM_APPDEST: fx.app, TRIM_PKGVAR: fx.data,
      FNAB_NODE_BIN: process.execPath, FNAB_REMOTE_HOST: "127.0.0.1",
      FNAB_REMOTE_PORT: String(port), ...extra,
    },
  });
}

const readPid = file => Number(readFileSync(file, "utf8").trim());

test("N10-B1: bridge identity survives a NODE_BIN path change and rejects argv forgeries", async t => {
  const fx = makeFakeApp(t), port = await freePort();
  assert.equal(runMain(fx, port, ["start"]).status, 0);
  const pid = readPid(join(fx.data, "app.pid"));
  const watchdog = readPid(join(fx.data, "watchdog.pid"));
  const moved = { FNAB_NODE_BIN: "/nonexistent/node-v99/bin/node" };
  assert.equal(runMain(fx, port, ["status"], moved).status, 0);
  assert.equal(runMain(fx, port, ["is-bridge", String(pid)], moved).status, 0);

  // `yes` with a forged argv must not pass: its exe basename is not node*.
  const yes = spawn("yes", [process.execPath, fx.mainMjs], { stdio: "ignore" });
  t.after(() => yes.kill("SIGKILL"));
  await sleep(100);
  assert.equal(runMain(fx, port, ["is-bridge", String(yes.pid)]).status, 1);

  // Shebang/wrapper form node <node-path> <main.mjs> still passes.
  const wrapper = join(fx.base, "node");
  writeFileSync(wrapper, "setInterval(() => {}, 1000);\n");
  const wrapped = spawn(process.execPath, [wrapper, fx.mainMjs], { stdio: "ignore" });
  t.after(() => wrapped.kill("SIGKILL"));
  await sleep(100);
  assert.equal(runMain(fx, port, ["is-bridge", String(wrapped.pid)]).status, 0);

  // A configured wrapper runtime not named node* (argv[1] == NODE_BIN) also
  // passes, but an arbitrary middle element does not.
  const runtime = join(fx.base, "runtime");
  writeFileSync(runtime, "setInterval(() => {}, 1000);\n");
  const viaRuntime = spawn(process.execPath, [runtime, fx.mainMjs], { stdio: "ignore" });
  t.after(() => viaRuntime.kill("SIGKILL"));
  await sleep(100);
  assert.equal(runMain(fx, port, ["is-bridge", String(viaRuntime.pid)], { FNAB_NODE_BIN: runtime }).status, 0);
  assert.equal(runMain(fx, port, ["is-bridge", String(viaRuntime.pid)]).status, 1);

  assert.equal(runMain(fx, port, ["stop"], moved).status, 0);
  await waitFor(() => !alive(pid), "bridge to stop");
  await waitFor(() => !alive(watchdog), "watchdog to stop", 5000);
});

test("N10-B1: stop keeps the pid file and errors for a possible orphan bridge", async t => {
  const fx = makeFakeApp(t), port = await freePort();
  const yes = spawn("yes", [process.execPath, fx.mainMjs], { stdio: "ignore" });
  t.after(() => yes.kill("SIGKILL"));
  await sleep(100);
  writeFileSync(join(fx.data, "app.pid"), String(yes.pid));
  const stop = runMain(fx, port, ["stop"]);
  assert.equal(stop.status, 1);
  assert.match(stop.stderr, /manual intervention|人工处理/);
  assert.equal(readPid(join(fx.data, "app.pid")), yes.pid);
  assert.ok(alive(yes.pid));

  // A wholly unrelated pid is still left alone and its pid file removed.
  const unrelated = spawn("sleep", ["30"], { stdio: "ignore" });
  t.after(() => unrelated.kill("SIGKILL"));
  writeFileSync(join(fx.data, "app.pid"), String(unrelated.pid));
  assert.equal(runMain(fx, port, ["stop"]).status, 0);
  assert.ok(!existsSync(join(fx.data, "app.pid")));
  assert.ok(alive(unrelated.pid));
});

test("N10-B1: bridge.pid directory fails start with guidance; port 98 keeps the live bridge", async t => {
  const fx = makeFakeApp(t), port = await freePort();
  mkdirSync(join(fx.data, "bridge.pid"));
  const blocked = runMain(fx, port, ["start"]);
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /bridge\.pid is a directory/);
  assert.match(blocked.stderr, /remove it manually/);
  assert.ok(!existsSync(join(fx.data, "app.pid")));
  rmSync(join(fx.data, "bridge.pid"), { recursive: true });

  assert.equal(runMain(fx, port, ["start"]).status, 0);
  const first = readPid(join(fx.data, "bridge.pid"));
  // Simulate a lost app.pid while the bridge (and watchdog) keep running:
  // the retry child dies with 98 and must not delete the live bridge's
  // pid files or watchdog flag.
  rmSync(join(fx.data, "app.pid"));
  const retry = runMain(fx, port, ["start"]);
  assert.equal(retry.status, 1);
  assert.match(retry.stderr, /已被占用/);
  assert.equal(readPid(join(fx.data, "bridge.pid")), first);
  assert.equal(readPid(join(fx.data, "app.pid")), first);
  assert.ok(existsSync(join(fx.data, "watchdog.enabled")));
  assert.ok(alive(first));
  assert.equal(runMain(fx, port, ["status"]).status, 0);
  assert.equal(runMain(fx, port, ["stop"]).status, 0);
  await waitFor(() => !alive(first), "bridge to stop");
});

test("P3#2: non-98 child exit keeps live existing bridge pidfiles when app.pid is lost", async t => {
  const fx = makeFakeApp(t), port = await freePort();
  assert.equal(runMain(fx, port, ["start"]).status, 0);
  const first = readPid(join(fx.data, "bridge.pid"));
  // Swap main.mjs for a script that exits with code 1 (non-98) so the retry
  // child fails without hitting EADDRINUSE while `first` is still alive.
  writeFileSync(fx.mainMjs, "process.exit(1);\n");
  rmSync(join(fx.data, "app.pid"));
  const retry = runMain(fx, port, ["start"]);
  assert.equal(retry.status, 1);
  assert.match(retry.stderr, /keeping live existing bridge/);
  assert.equal(readPid(join(fx.data, "bridge.pid")), first);
  assert.equal(readPid(join(fx.data, "app.pid")), first);
  assert.ok(alive(first));
  assert.equal(runMain(fx, port, ["status"]).status, 0);
  assert.equal(runMain(fx, port, ["stop"]).status, 0);
  await waitFor(() => !alive(first), "bridge to stop");
});

test("P3#3: start_watchdog re-checks stop.requested before creating watchdog.enabled", async t => {
  const fx = makeFakeApp(t), port = await freePort();
  // Create stop.requested right before start_watchdog is called on startup.
  const instrumented = join(fx.base, "main");
  writeFileSync(
    instrumented,
    readFileSync(MAIN, "utf8").replace(
      'log_msg "running (pid=$child)"\n            start_watchdog',
      'log_msg "running (pid=$child)"\n            printf "raced\\n" > "$STOP_REQUESTED"\n            start_watchdog',
    ),
    { mode: 0o755 },
  );
  const start = runMain(fx, port, ["start"], {}, instrumented);
  assert.equal(start.status, 0, start.stderr);
  assert.ok(existsSync(join(fx.data, "stop.requested")));
  assert.ok(!existsSync(join(fx.data, "watchdog.enabled")), "watchdog.enabled must not be created when stop.requested exists");
  assert.ok(!existsSync(join(fx.data, "watchdog.pid")), "no spinning watchdog should be spawned");
  assert.equal(runMain(fx, port, ["stop"]).status, 0);
});

test("B-I6: lifecycle.lock symlink and directories are handled without following or truncating", async t => {
  const fx = makeFakeApp(t), port = await freePort();
  const lock = join(fx.data, "lifecycle.lock");
  const target = join(fx.base, "target");
  writeFileSync(target, "keep");
  symlinkSync(target, lock);
  assert.equal(runMain(fx, port, ["stop"]).status, 0);
  assert.equal(readFileSync(target, "utf8"), "keep");
  assert.ok(lstatSync(lock).isFile() && !lstatSync(lock).isSymbolicLink());

  rmSync(lock);
  mkdirSync(lock);
  assert.equal(runMain(fx, port, ["stop"]).status, 0);
  assert.ok(lstatSync(lock).isFile());

  rmSync(lock);
  mkdirSync(lock);
  writeFileSync(join(lock, "inner"), "keep");
  const blocked = runMain(fx, port, ["stop"]);
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /lifecycle\.lock is a non-empty directory/);
  assert.match(blocked.stderr, /remove it manually/);
  assert.equal(readFileSync(join(lock, "inner"), "utf8"), "keep");
});

test("B-I6: a flock-timed-out stop leaves intent that blocks watchdog-start but not explicit start", async t => {
  const fx = makeFakeApp(t), port = await freePort();
  writeFileSync(join(fx.data, "watchdog.enabled"), "");
  const lock = join(fx.data, "lifecycle.lock");
  const holder = spawn("bash", ["-c", 'exec 9>"$1"; flock 9; sleep 10', "_", lock], { stdio: "ignore" });
  t.after(() => holder.kill("SIGKILL"));
  await waitFor(() => spawnSync("flock", ["-n", lock, "true"]).status !== 0, "lock to be held", 5000);

  // Compress only the flock timeout, as in package-startup's stalled test.
  const compressed = join(fx.base, "main");
  writeFileSync(compressed, readFileSync(MAIN, "utf8").replace("-w 110", "-w 1"), { mode: 0o755 });
  const stop = runMain(fx, port, ["stop"], {}, compressed);
  assert.equal(stop.status, 1);
  assert.match(stop.stderr, /timed out waiting for lifecycle lock/);
  assert.ok(!existsSync(join(fx.data, "watchdog.enabled")));
  assert.ok(existsSync(join(fx.data, "stop.requested")));

  holder.kill("SIGKILL");
  await sleep(200);
  assert.equal(runMain(fx, port, ["watchdog-start", "12345"]).status, 0);
  assert.ok(!existsSync(join(fx.data, "app.pid")));

  assert.equal(runMain(fx, port, ["start"]).status, 0);
  assert.ok(!existsSync(join(fx.data, "stop.requested")));
  assert.equal(runMain(fx, port, ["stop"]).status, 0);
});

test("B-I6: stop intent arriving during start stops the new bridge instead of declaring success", async t => {
  const fx = makeFakeApp(t), port = await freePort();
  const start = runMain(fx, port, ["start"], { FAKE_STOP_DURING_START: "1" });
  assert.equal(start.status, 1);
  assert.match(start.stderr, /stop requested during start/);
  const child = readPid(join(fx.data, "fake.pid"));
  await waitFor(() => !alive(child), "new bridge to be stopped");
  assert.ok(!existsSync(join(fx.data, "app.pid")));
  assert.ok(!existsSync(join(fx.data, "watchdog.enabled")));
  // The intent remains for the queued stop; an explicit start clears it.
  assert.ok(existsSync(join(fx.data, "stop.requested")));
  assert.equal(runMain(fx, port, ["start"]).status, 0);
  assert.ok(!existsSync(join(fx.data, "stop.requested")));
  assert.equal(runMain(fx, port, ["stop"]).status, 0);
});

test("B-I5: watchdog token is 0600 and exact-argv forgeries are not killed", async t => {
  const fx = makeFakeApp(t), port = await freePort();
  assert.equal(runMain(fx, port, ["start"]).status, 0);
  const realWatchdog = readPid(join(fx.data, "watchdog.pid"));
  t.after(() => { try { process.kill(realWatchdog, "SIGKILL"); } catch {} });
  const tokenFile = join(fx.data, "watchdog.token");
  assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
  assert.ok(readFileSync(tokenFile, "utf8").trim().length >= 32);

  const forgeArgs = token => ["-c", "sleep 30", "_", MAIN, join(fx.data, "watchdog.enabled"),
    join(fx.data, "app.pid"), join(fx.data, "bridge.log"), fx.mainMjs, ...(token ? [token] : [])];
  const forged = spawn("bash", forgeArgs("wrong-token"), { stdio: "ignore" });
  t.after(() => forged.kill("SIGKILL"));
  await sleep(100);
  writeFileSync(join(fx.data, "watchdog.pid"), String(forged.pid));
  assert.equal(runMain(fx, port, ["stop"]).status, 0);
  assert.ok(alive(forged.pid), "wrong-token watchdog forgery must not be killed");
  assert.ok(!existsSync(tokenFile));
  assert.ok(!existsSync(join(fx.data, "watchdog.enabled")));

  // Old format (no token in argv, no token file) is not recognised either.
  const old = spawn("bash", forgeArgs(null), { stdio: "ignore" });
  t.after(() => old.kill("SIGKILL"));
  await sleep(100);
  writeFileSync(join(fx.data, "watchdog.pid"), String(old.pid));
  assert.equal(runMain(fx, port, ["stop"]).status, 0);
  assert.ok(alive(old.pid), "old-format watchdog must not be killed");
});

test("B-I4: already-running start and the watchdog loop repair socket-dir modes; watchdog uses strict identity", async t => {
  const fx = makeFakeApp(t), port = await freePort();
  const compressed = join(fx.base, "main");
  writeFileSync(compressed, readFileSync(MAIN, "utf8").replace("sleep 15", "sleep 0.2"), { mode: 0o755 });
  assert.equal(runMain(fx, port, ["start"], {}, compressed).status, 0);
  const appRun = join(fx.app, "run"), dataRun = join(fx.data, "run");
  chmodSync(appRun, 0o777); chmodSync(dataRun, 0o755);
  assert.equal(runMain(fx, port, ["start"], {}, compressed).status, 0);
  assert.equal(statSync(appRun).mode & 0o777, 0o755);
  assert.equal(statSync(dataRun).mode & 0o777, 0o700);

  chmodSync(appRun, 0o777); chmodSync(dataRun, 0o777);
  await waitFor(() => (statSync(appRun).mode & 0o777) === 0o755 &&
    (statSync(dataRun).mode & 0o777) === 0o700, "watchdog to repair run modes");

  // A forged pid whose cmdline merely contains the main.mjs string must not
  // count as a live bridge: the watchdog restarts the real bridge.
  const bridge = readPid(join(fx.data, "app.pid"));
  process.kill(bridge, "SIGKILL");
  const forged = spawn("sleep", ["30"], { argv0: fx.mainMjs, stdio: "ignore" });
  t.after(() => forged.kill("SIGKILL"));
  writeFileSync(join(fx.data, "app.pid"), String(forged.pid));
  await waitFor(() => readPid(join(fx.data, "app.pid")) !== forged.pid &&
    runMain(fx, port, ["status"], {}, compressed).status === 0, "watchdog to restart bridge");
  assert.equal(runMain(fx, port, ["stop"], {}, compressed).status, 0);
});

test("B-I2: checkInputs rejects expanded signing material, hardlinks and non-regular root files", t => {
  const names = ["id_rsa", "id_ed25519", "id_ecdsa", "id_ecdsa_sk", "id_ed25519_sk", "id_xmss",
    ".env", ".env.local", "credentials.json", "credentials", "a.ppk", "a.asc", "a.gpg",
    "a.pkcs12", "a.p7b", "a.pem~", "a.key-", "a.key ", "sub/id_rsa", "a.key/secret.txt"];
  for (const name of names) {
    const dir = tmp(t);
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), "dummy");
    assert.throws(() => checkInputs(dir), /signing material/, name);
  }
  const benign = tmp(t);
  for (const name of ["id_rsa.pub", ".envrc", "credentials.md", "monkey.txt", "normal.mjs"])
    writeFileSync(join(benign, name), "dummy");
  checkInputs(benign);

  const linked = tmp(t);
  writeFileSync(join(linked, "orig.txt"), "dummy");
  linkSync(join(linked, "orig.txt"), join(linked, "copy.txt"));
  assert.throws(() => checkInputs(linked), /Hard-linked/);
  checkInputs(linked, { allowHardlinksIn: [""] });

  const stage = tmp(t);
  mkdirSync(join(stage, "app/vendor/chromium"), { recursive: true });
  mkdirSync(join(stage, "app/src"), { recursive: true });
  writeFileSync(join(stage, "app/vendor/chromium/chrome"), "dummy");
  linkSync(join(stage, "app/vendor/chromium/chrome"), join(stage, "app/vendor/chromium/chrome2"));
  checkInputs(stage, { allowHardlinksIn: ["app/vendor/chromium"] });
  assert.throws(() => checkInputs(stage), /Hard-linked/);
  // Signing material is still rejected inside the hardlink-exempt subtree,
  // and a hardlink elsewhere is still rejected with the exemption present.
  writeFileSync(join(stage, "app/vendor/chromium/a.pem"), "dummy");
  assert.throws(() => checkInputs(stage, { allowHardlinksIn: ["app/vendor/chromium"] }), /signing material/);
  rmSync(join(stage, "app/vendor/chromium/a.pem"));
  writeFileSync(join(stage, "app/src/x.txt"), "dummy");
  linkSync(join(stage, "app/src/x.txt"), join(stage, "app/src/y.txt"));
  assert.throws(() => checkInputs(stage, { allowHardlinksIn: ["app/vendor/chromium"] }), /Hard-linked/);

  const pkgRoot = tmp(t);
  for (const name of ["fnab-mcp.mjs", "LICENSE", "README.md", "BUILD.md"])
    writeFileSync(join(pkgRoot, name), "dummy");
  mkdirSync(join(pkgRoot, ".build"));
  writeFileSync(join(pkgRoot, ".build/credits.html"), "dummy");
  checkRootInputFiles(pkgRoot);
  rmSync(join(pkgRoot, "fnab-mcp.mjs"));
  assert.equal(spawnSync("mkfifo", [join(pkgRoot, "fnab-mcp.mjs")]).status, 0);
  assert.throws(() => checkRootInputFiles(pkgRoot), /regular file: fnab-mcp\.mjs/);
  rmSync(join(pkgRoot, "fnab-mcp.mjs"));
  writeFileSync(join(pkgRoot, "fnab-mcp.mjs"), "dummy");
  rmSync(join(pkgRoot, ".build/credits.html"));
  assert.equal(spawnSync("mkfifo", [join(pkgRoot, ".build/credits.html")]).status, 0);
  assert.throws(() => checkRootInputFiles(pkgRoot), /regular file: \.build\/credits\.html/);
  rmSync(join(pkgRoot, "LICENSE"));
  assert.throws(() => checkRootInputFiles(pkgRoot), /regular file|Missing/);
  // P3#1: root files and .build/credits.html must also reject hard links.
  writeFileSync(join(pkgRoot, "LICENSE"), "dummy");
  rmSync(join(pkgRoot, ".build/credits.html"));
  writeFileSync(join(pkgRoot, ".build/credits.html"), "dummy");
  linkSync(join(pkgRoot, "README.md"), join(pkgRoot, "README.hardlink"));
  assert.throws(() => checkRootInputFiles(pkgRoot), /Hard-linked.*README\.md/);
  rmSync(join(pkgRoot, "README.hardlink"));
  linkSync(join(pkgRoot, ".build/credits.html"), join(pkgRoot, ".build/credits.hardlink"));
  assert.throws(() => checkRootInputFiles(pkgRoot), /Hard-linked.*\.build\/credits\.html/);
  rmSync(join(pkgRoot, ".build/credits.hardlink"));
  checkRootInputFiles(pkgRoot);
});

test("B-I2: FNAB_ACCEPT_REDISTRIBUTION_RISK accepts 1/true and rejects other non-empty values", () => {
  assert.equal(parseBuild(["store"], { FNAB_ACCEPT_REDISTRIBUTION_RISK: "true" }, () => {}), "store");
  assert.equal(parseBuild(["store"], { FNAB_ACCEPT_REDISTRIBUTION_RISK: "1" }, () => {}), "store");
  for (const value of ["yes", "0", "false", "TRUE"])
    assert.throws(() => parseBuild(["store"], { FNAB_ACCEPT_REDISTRIBUTION_RISK: value }),
      /Invalid FNAB_ACCEPT_REDISTRIBUTION_RISK/, value);
  assert.throws(() => parseBuild(["debug"], { FNAB_ACCEPT_REDISTRIBUTION_RISK: "yes" }),
    /Invalid FNAB_ACCEPT_REDISTRIBUTION_RISK/);
});

function packageFixture(t) {
  const base = tmp(t, "fnab-b-pkg-");
  const outer = join(base, "outer"), inner = join(base, "inner"), file = join(base, "fixture.fpk");
  const put = (dir, name, data = "fixture") => {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), data, { mode: 0o755 });
  };
  const tar = (dir, output) => assert.equal(spawnSync("tar", ["-czf", output, "-C", dir, "."]).status, 0);
  for (const name of ["www/index.html", "src/bridge/main.mjs", "vendor/ego-sdk/index.js",
    "vendor/chromium/chrome", "bin/fn-agent-browser"]) put(inner, name);
  put(inner, "version.txt", "1.2.48");
  const manifest = "appname = fn-agent-browser\nversion = 1.2.48\n";
  put(outer, "manifest", manifest);
  for (const name of ["ICON.PNG", "cmd/main"]) put(outer, name);
  const pack = () => { tar(inner, join(outer, "app.tgz")); tar(outer, file); };
  const digest = (path, algo) => createHash(algo).update(readFileSync(path)).digest("hex");
  return { base, outer, inner, file, put, pack, manifest, digest };
}

test("B-I1/B-I2: check-payload reads the whole manifest and checks every path segment", t => {
  const fx = packageFixture(t);
  fx.pack();
  checkPackage(fx.file, "debug");
  const padding = ("# " + "x".repeat(100) + "\n").repeat(800); // > 64 KiB
  fx.put(fx.outer, "manifest", fx.manifest + padding + "checksum = incorrect\n");
  fx.pack();
  assert.throws(() => checkPackage(fx.file, "debug"), /checksum mismatch/);
  const md5 = fx.digest(join(fx.outer, "app.tgz"), "md5");
  fx.put(fx.outer, "manifest", fx.manifest + padding + `checksum = ${md5}\n`);
  fx.pack();
  checkPackage(fx.file, "debug");

  fx.put(fx.outer, "manifest", fx.manifest + ("# " + "x".repeat(100) + "\n").repeat(11000)); // > 1 MiB
  fx.pack();
  assert.throws(() => checkPackage(fx.file, "debug"), /oversized/);
  fx.put(fx.outer, "manifest", fx.manifest);

  for (const name of ["a.key/secret.txt", ".env", ".env.local", "id_rsa", "credentials.json", "x.ppk", "a.pem~"]) {
    fx.put(fx.inner, name);
    fx.pack();
    assert.throws(() => checkPackage(fx.file, "debug"), /signing material/, name);
    rmSync(join(fx.inner, name.split("/")[0]), { recursive: true, force: true });
  }
  fx.put(fx.outer, "credentials");
  fx.pack();
  assert.throws(() => checkPackage(fx.file, "debug"), /signing material/);
  rmSync(join(fx.outer, "credentials"));
  fx.pack();
  checkPackage(fx.file, "debug");
});

test("B-I1: checksums.json digest maps are cross-checked; unknown structures keep the object check", t => {
  const fx = packageFixture(t);
  const key = join(fx.base, "key.pem"), cert = join(fx.base, "cert.pem");
  const gen = spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-keyout", key,
    "-out", cert, "-days", "1", "-nodes", "-subj", "/CN=fnab-test"], { encoding: "utf8" });
  assert.equal(gen.status, 0, gen.stderr);
  fx.put(fx.outer, "META-INF/signature.json", '{"fixture":true}');
  fx.put(fx.outer, "META-INF/developer.crt", readFileSync(cert, "utf8"));
  fx.pack();
  const good = {
    "app.tgz": fx.digest(join(fx.outer, "app.tgz"), "sha256"),
    "manifest": fx.digest(join(fx.outer, "manifest"), "md5"),
  };
  fx.put(fx.outer, "META-INF/checksums.json", JSON.stringify(good));
  fx.pack();
  checkPackage(fx.file, "signed");

  fx.put(fx.outer, "META-INF/checksums.json", JSON.stringify({ "app.tgz": "0".repeat(64) }));
  fx.pack();
  assert.throws(() => checkPackage(fx.file, "signed"), /checksums\.json digest mismatch/);

  // Keys that do not all match outer entries (e.g. fnpack inner paths) are
  // an unrecognised format: never reject a real signed package over a guess.
  fx.put(fx.outer, "META-INF/checksums.json", JSON.stringify({ "nope.txt": good["app.tgz"] }));
  fx.pack();
  checkPackage(fx.file, "signed");
  fx.put(fx.outer, "META-INF/checksums.json", JSON.stringify({ ...good, "src/bridge/main.mjs": good["app.tgz"] }));
  fx.pack();
  checkPackage(fx.file, "signed");

  fx.put(fx.outer, "META-INF/checksums.json", '{"fixture":true}');
  fx.pack();
  checkPackage(fx.file, "signed");
});

test("H1: verifyChecksums streams >1 MiB app.tgz without ENOBUFS and fails on tampered digest", t => {
  const fx = packageFixture(t);
  const key = join(fx.base, "key.pem"), cert = join(fx.base, "cert.pem");
  const gen = spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-keyout", key,
    "-out", cert, "-days", "1", "-nodes", "-subj", "/CN=fnab-test"], { encoding: "utf8" });
  assert.equal(gen.status, 0, gen.stderr);
  fx.put(fx.outer, "META-INF/signature.json", '{"fixture":true}');
  fx.put(fx.outer, "META-INF/developer.crt", readFileSync(cert, "utf8"));
  // >1 MiB incompressible payload so compressed app.tgz exceeds execFileSync's 1 MiB default maxBuffer.
  fx.put(fx.inner, "blob.bin", randomBytes(2 * 1024 * 1024));
  fx.pack();
  const appTgz = join(fx.outer, "app.tgz");
  assert.ok(statSync(appTgz).size > 1024 * 1024, "fixture app.tgz must exceed 1 MiB");
  const sha = fx.digest(appTgz, "sha256");
  const md5 = fx.digest(join(fx.outer, "manifest"), "md5");
  fx.put(fx.outer, "META-INF/checksums.json", JSON.stringify({ "app.tgz": sha, "manifest": md5 }));
  fx.pack();
  checkPackage(fx.file, "signed");

  const tampered = (sha[0] === "0" ? "1" : "0") + sha.slice(1);
  fx.put(fx.outer, "META-INF/checksums.json", JSON.stringify({ "app.tgz": tampered, "manifest": md5 }));
  fx.pack();
  assert.throws(() => checkPackage(fx.file, "signed"), /checksums\.json digest mismatch: app\.tgz/);
});

function signedPackageFixture(t, { largeApp = false } = {}) {
  const fx = packageFixture(t);
  const key = join(fx.base, "key.pem"), cert = join(fx.base, "cert.pem");
  const gen = spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-keyout", key,
    "-out", cert, "-days", "1", "-nodes", "-subj", "/CN=fnab-test"], { encoding: "utf8" });
  assert.equal(gen.status, 0, gen.stderr);
  fx.put(fx.outer, "META-INF/signature.json", '{"fixture":true}');
  fx.put(fx.outer, "META-INF/developer.crt", readFileSync(cert, "utf8"));
  if (largeApp) fx.put(fx.inner, "blob.bin", randomBytes(2 * 1024 * 1024));
  fx.pack();
  const appTgz = join(fx.outer, "app.tgz");
  if (largeApp) assert.ok(statSync(appTgz).size > 1024 * 1024, "fixture app.tgz must exceed 1 MiB");
  const writeChecksums = obj => {
    fx.put(fx.outer, "META-INF/checksums.json", JSON.stringify(obj));
    fx.pack();
  };
  return { ...fx, appTgz, writeChecksums };
}

test("fnpack checksums.json: files array streams >1 MiB app.tgz, checks algorithms and catches tampering", t => {
  const fx = signedPackageFixture(t, { largeApp: true });
  const appSha256 = fx.digest(fx.appTgz, "sha256");
  const manifestSha256 = fx.digest(join(fx.outer, "manifest"), "sha256");
  const cmdSha256 = fx.digest(join(fx.outer, "cmd/main"), "sha256");

  // Valid sha256 manifest including ./ prefix normalization and uppercase hex.
  fx.writeChecksums({
    version: 1,
    hash: "sha256",
    files: [
      { path: "app.tgz", sha256: appSha256 },
      { path: "./manifest", sha256: manifestSha256.toUpperCase() },
      { path: "cmd/main", sha256: cmdSha256 },
    ],
  });
  const cliOk = spawnSync(process.execPath, ["scripts/check-fpk.mjs", "signed", fx.file], { encoding: "utf8" });
  assert.equal(cliOk.status, 0, cliOk.stderr);
  assert.doesNotMatch(cliOk.stderr, /warning/i);

  // Valid sha512 and md5 manifests.
  fx.writeChecksums({
    version: 1,
    hash: "sha512",
    files: [{ path: "app.tgz", sha512: fx.digest(fx.appTgz, "sha512") }],
  });
  checkPackage(fx.file, "signed");

  fx.writeChecksums({
    version: 1,
    hash: "md5",
    files: [{ path: "manifest", md5: fx.digest(join(fx.outer, "manifest"), "md5") }],
  });
  checkPackage(fx.file, "signed");

  // Tampered app.tgz fails verification.
  fx.writeChecksums({
    version: 1,
    hash: "sha256",
    files: [{ path: "app.tgz", sha256: appSha256 }],
  });
  fx.put(fx.inner, "blob.bin", randomBytes(2 * 1024 * 1024));
  fx.pack();
  assert.throws(() => checkPackage(fx.file, "signed"), /checksums\.json digest mismatch: app\.tgz/);
});

test("fnpack checksums.json: validates version, algorithm, files, paths, presence and digest format", t => {
  const fx = signedPackageFixture(t);
  const appSha256 = fx.digest(fx.appTgz, "sha256");
  const manifestSha256 = fx.digest(join(fx.outer, "manifest"), "sha256");

  // Missing tar entry must fail rather than silently skipping.
  fx.writeChecksums({
    version: 1,
    hash: "sha256",
    files: [{ path: "missing.bin", sha256: "0".repeat(64) }],
  });
  assert.throws(() => checkPackage(fx.file, "signed"), /missing entry in package: missing\.bin/);

  // Duplicate paths (exact and normalized ./ variant).
  fx.writeChecksums({
    version: 1,
    hash: "sha256",
    files: [
      { path: "app.tgz", sha256: appSha256 },
      { path: "./app.tgz", sha256: appSha256 },
    ],
  });
  assert.throws(() => checkPackage(fx.file, "signed"), /duplicate path: app\.tgz/);

  fx.writeChecksums({
    version: 1,
    hash: "sha256",
    files: [
      { path: "manifest", sha256: manifestSha256 },
      { path: "manifest", sha256: manifestSha256 },
    ],
  });
  assert.throws(() => checkPackage(fx.file, "signed"), /duplicate path: manifest/);

  // Unsafe or invalid paths.
  for (const badPath of ["", "./", ".", "/app.tgz", ".//app.tgz", "../app.tgz", "./../app.tgz", "cmd/../manifest", "cmd\\main", "a\0b"]) {
    fx.writeChecksums({
      version: 1,
      hash: "sha256",
      files: [{ path: badPath, sha256: appSha256 }],
    });
    assert.throws(() => checkPackage(fx.file, "signed"), /checksums\.json/, JSON.stringify(badPath));
  }

  // Unsupported version and empty files array.
  for (const version of [0, 2, "1", undefined]) {
    fx.writeChecksums({
      ...(version === undefined ? {} : { version }),
      hash: "sha256",
      files: [{ path: "app.tgz", sha256: appSha256 }],
    });
    assert.throws(() => checkPackage(fx.file, "signed"), /unsupported version/, String(version));
  }
  fx.writeChecksums({ version: 1, hash: "sha256", files: [] });
  assert.throws(() => checkPackage(fx.file, "signed"), /must be non-empty/);

  // Unsupported hash algorithm.
  for (const hash of ["sha1", "SHA256", "blake2b", "", undefined]) {
    fx.writeChecksums({
      version: 1,
      ...(hash === undefined ? {} : { hash }),
      files: [{ path: "app.tgz", sha256: appSha256 }],
    });
    assert.throws(() => checkPackage(fx.file, "signed"), /unsupported hash algorithm/, String(hash));
  }

  // Wrong digest length / mismatched field name / non-hex characters.
  const badDigestCases = [
    { hash: "sha256", entry: { path: "app.tgz", sha256: fx.digest(fx.appTgz, "md5") } },
    { hash: "sha256", entry: { path: "app.tgz", md5: fx.digest(fx.appTgz, "md5") } },
    { hash: "sha256", entry: { path: "app.tgz", sha256: "z".repeat(64) } },
    { hash: "sha512", entry: { path: "app.tgz", sha512: appSha256 } },
    { hash: "md5", entry: { path: "app.tgz", md5: appSha256 } },
  ];
  for (const { hash, entry } of badDigestCases) {
    fx.writeChecksums({ version: 1, hash, files: [entry] });
    assert.throws(() => checkPackage(fx.file, "signed"), /invalid .* digest/, JSON.stringify({ hash, entry }));
  }

  // Non-object entry inside files array.
  fx.writeChecksums({ version: 1, hash: "sha256", files: ["app.tgz"] });
  assert.throws(() => checkPackage(fx.file, "signed"), /files\[0\] must be an object/);
});

test("checksums.json: warns on stderr when skipping genuinely unknown formats", t => {
  const fx = signedPackageFixture(t);
  const appSha256 = fx.digest(fx.appTgz, "sha256");

  // Unknown JSON object.
  fx.writeChecksums({ fixture: true });
  const unknownObj = spawnSync(process.execPath, ["scripts/check-fpk.mjs", "signed", fx.file], { encoding: "utf8" });
  assert.equal(unknownObj.status, 0, unknownObj.stderr);
  assert.match(unknownObj.stderr, /warning:.*skipping META-INF\/checksums\.json verification/i);

  // Flat map with keys that do not all match outer entries.
  fx.writeChecksums({ "nope.txt": appSha256 });
  const unmatchedMap = spawnSync(process.execPath, ["scripts/check-fpk.mjs", "signed", fx.file], { encoding: "utf8" });
  assert.equal(unmatchedMap.status, 0, unmatchedMap.stderr);
  assert.match(unmatchedMap.stderr, /warning:.*skipping META-INF\/checksums\.json verification/i);
});

test("B-I1: check-fpk CLI reports usage instead of a bare stack", () => {
  for (const args of [[], ["bogus", "x.fpk"], ["debug"], ["debug", "/nonexistent/x.fpk"], ["debug", "a", "b"]]) {
    const result = spawnSync(process.execPath, ["scripts/check-fpk.mjs", ...args], { encoding: "utf8" });
    assert.equal(result.status, 2, args.join(" "));
    assert.match(result.stderr, /Usage: node scripts\/check-fpk\.mjs/);
    assert.doesNotMatch(result.stderr, /\n\s+at /);
  }
});

test("C-I8: install/upgrade wizards require consent and callbacks enforce it when set", () => {
  for (const name of ["install", "upgrade"]) {
    const wizard = JSON.parse(readFileSync(join(root, "fpk/wizard", name), "utf8"));
    const radio = wizard[0].items.find(item => item.type === "radio" && item.field === "wizard_terms_consent");
    assert.ok(radio, name + " wizard consent radio");
    assert.deepEqual(radio.options.map(o => o.value), ["agree", "disagree"]);
    assert.ok(radio.rules.some(rule => rule.required === true), name + " required rule");
    assert.ok(radio.rules.some(rule => rule.pattern === "^agree$"), name + " pattern rule");
    const text = JSON.stringify(wizard);
    assert.match(text, /2026-12-30/);
    assert.match(text, /用户协议/);
    assert.match(text, /隐私说明/);
  }
  for (const name of ["install_callback", "upgrade_callback"]) {
    const run = consent => spawnSync("bash", [join(root, "fpk/cmd", name)], {
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin", ...(consent === undefined ? {} : { wizard_terms_consent: consent }) },
    });
    assert.equal(run(undefined).status, 0, name + " unset is allowed");
    assert.equal(run("agree").status, 0, name + " agree");
    assert.equal(run("disagree").status, 1, name + " disagree");
    assert.equal(run("").status, 1, name + " empty");
    assert.equal(run("yes").status, 1, name + " other");
  }
});

test("C-I7: uninstall_callback removes only its own CLI link", t => {
  const base = tmp(t, "fnab-b-uninstall-");
  const data = join(base, "@appdata/fn-agent-browser");
  mkdirSync(data, { recursive: true });
  const link = join(base, "fn-agent-browser");
  const source = readFileSync(join(root, "fpk/cmd/uninstall_callback"), "utf8");
  assert.ok(source.includes("LINK=/usr/local/bin/fn-agent-browser"));
  const run = () => spawnSync("bash", ["-c", source.replace("LINK=/usr/local/bin/fn-agent-browser", "LINK=" + link)], {
    encoding: "utf8",
    env: { PATH: "/usr/bin:/bin", TRIM_PKGVAR: data, wizard_data_action: "keep" },
  });

  symlinkSync("/vol1/@appcenter/fn-agent-browser/bin/fn-agent-browser", link);
  assert.equal(run().status, 0);
  assert.ok(!existsSync(link) && !lstatSyncSafe(link), "own CLI link removed");

  symlinkSync("/usr/bin/other", link);
  assert.equal(run().status, 0);
  assert.equal(readlinkSync(link), "/usr/bin/other");
  rmSync(link);

  writeFileSync(link, "keep");
  assert.equal(run().status, 0);
  assert.equal(readFileSync(link, "utf8"), "keep");

  function lstatSyncSafe(path) {
    try { return lstatSync(path); } catch { return null; }
  }
});

test("build-fpk: normalizeStagePermissions fixes 0700 stage trees and keeps CLI --version readable", t => {
  const stage = tmp(t, "fnab-b-perm-");
  const put = (rel, content = "x", mode = 0o700) => {
    const full = join(stage, rel);
    mkdirSync(join(full, ".."), { recursive: true, mode: 0o700 });
    writeFileSync(full, content, { mode });
    chmodSync(full, mode);
  };
  const setDirModes700 = (dir) => {
    chmodSync(dir, 0o700);
    for (const entry of readdirSync(dir)) {
      const p = join(dir, entry);
      if (lstatSync(p).isDirectory()) setDirModes700(p);
    }
  };

  put("manifest", "appname = fn-agent-browser\nversion = 1.2.50\n", 0o600);
  put("ICON.PNG", "png", 0o700);
  put("config/resource", "{}", 0o700);
  put("wizard/install", "[]", 0o700);
  put("cmd/main", "#!/bin/sh\nexit 0\n", 0o600);
  put("app/version.txt", "1.2.50\n", 0o600);
  put("app/fnab-mcp.mjs", "// mcp\n", 0o700);
  put("app/ui/config", "{}", 0o700);
  put("app/ui/images/icon_64.png", "png", 0o700);
  put("app/skill/SKILL.md", "# skill\n", 0o700);
  put("app/www/index.html", "<html/>\n", 0o700);
  put("app/bin/fn-agent-browser", readFileSync(join(root, "fpk/bin/fn-agent-browser")), 0o600);
  put("app/src/cli/main.mjs", readFileSync(join(root, "src/cli/main.mjs")), 0o700);
  put("app/src/shared/ndjson.mjs", readFileSync(join(root, "src/shared/ndjson.mjs")), 0o700);
  put("app/src/shared/paths.mjs", readFileSync(join(root, "src/shared/paths.mjs")), 0o700);
  put("app/src/fpk/peercred-proxy.py", "#!/usr/bin/env python3\n", 0o600);
  put("app/vendor/ego-sdk/index.js", "// sdk\n", 0o700);
  put("app/vendor/ego-sdk/agent-skills/ego-browser/scripts/install.sh", "#!/bin/sh\n", 0o600);
  put("app/vendor/chromium/chrome", "bin", 0o600);
  put("app/vendor/chromium/libEGL.so", "so", 0o600);
  put("app/vendor/chromium/libvulkan.so.1", "so", 0o600);
  put("app/vendor/chromium/ABOUT", "about", 0o700);
  put("app/licenses/THIRD-PARTY.md", "tp", 0o700);
  put("app/docs/README.md", "readme", 0o700);
  setDirModes700(stage);

  normalizeStagePermissions(stage);

  const modeOf = (rel) => statSync(join(stage, rel)).mode & 0o777;
  assert.equal(modeOf("."), 0o755);
  for (const dir of [
    "config", "wizard", "cmd", "app", "app/ui", "app/ui/images", "app/skill",
    "app/www", "app/bin", "app/src", "app/src/cli", "app/src/shared", "app/src/fpk",
    "app/vendor", "app/vendor/ego-sdk", "app/vendor/chromium", "app/licenses", "app/docs",
  ]) {
    assert.equal(modeOf(dir), 0o755, `dir ${dir} must be 0755`);
  }
  for (const file of [
    "manifest", "ICON.PNG", "config/resource", "wizard/install",
    "app/version.txt", "app/fnab-mcp.mjs", "app/ui/config", "app/ui/images/icon_64.png",
    "app/skill/SKILL.md", "app/www/index.html", "app/src/cli/main.mjs",
    "app/vendor/ego-sdk/index.js", "app/vendor/chromium/ABOUT",
    "app/licenses/THIRD-PARTY.md", "app/docs/README.md",
  ]) {
    assert.equal(modeOf(file), 0o644, `file ${file} must be 0644`);
  }
  for (const execFile of [
    "cmd/main", "app/bin/fn-agent-browser", "app/src/fpk/peercred-proxy.py",
    "app/vendor/ego-sdk/agent-skills/ego-browser/scripts/install.sh",
    "app/vendor/chromium/chrome", "app/vendor/chromium/libEGL.so", "app/vendor/chromium/libvulkan.so.1",
  ]) {
    assert.equal(modeOf(execFile), 0o755, `executable ${execFile} must be 0755`);
  }

  // Verify read-only version.txt is readable by CLI --version (returns 1.2.50, not unknown).
  const verRes = spawnSync(join(stage, "app/bin/fn-agent-browser"), ["--version"], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, FNAB_NODE_BIN: process.execPath },
  });
  assert.equal(verRes.status, 0, verRes.stderr);
  assert.equal(verRes.stdout.trim(), "1.2.50");

  // Also test read-only (0555 dir / 0444 file) access for CLI --version and restore for cleanup.
  chmodSync(join(stage, "app/version.txt"), 0o444);
  chmodSync(join(stage, "app"), 0o555);
  try {
    const roRes = spawnSync(join(stage, "app/bin/fn-agent-browser"), ["--version"], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, FNAB_NODE_BIN: process.execPath },
    });
    assert.equal(roRes.status, 0, roRes.stderr);
    assert.equal(roRes.stdout.trim(), "1.2.50");
  } finally {
    chmodSync(join(stage, "app"), 0o755);
    chmodSync(join(stage, "app/version.txt"), 0o644);
  }

  // Signing material and symlinks are still refused.
  const secretStage = tmp(t, "fnab-b-perm-secret-");
  writeFileSync(join(secretStage, "developer.key"), "secret", { mode: 0o600 });
  assert.throws(() => normalizeStagePermissions(secretStage), /Signing material/);
  assert.equal(statSync(join(secretStage, "developer.key")).mode & 0o777, 0o600);

  const linkStage = tmp(t, "fnab-b-perm-link-");
  symlinkSync("/etc/passwd", join(linkStage, "escape"));
  assert.throws(() => normalizeStagePermissions(linkStage), /Unsafe entry/);
});
