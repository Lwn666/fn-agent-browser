import test from "node:test";
import assert from "node:assert/strict";
import { chmod, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import net from "node:net";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { makeHome, stopBridge, CHROMIUM_BIN } from "./helpers.mjs";
import { launchChromium } from "../src/bridge/chrome.mjs";

test("Chrome repairs owned profile permissions and isolates its home on relaunch", async t => {
  const profile = await makeHome();
  t.after(() => stopBridge(profile));
  const original = process.env;
  process.env = { ...original };
  t.after(() => { process.env = original; });
  await writeFile(profile + "/keep", "cookie");
  // Chrome can overwrite /proc/PID/environ when setting process titles.
  const wrapper = profile + "/launch";
  await writeFile(wrapper, `#!/bin/bash
env -0 | grep -zE "^(HOME|XDG_[A-Z_]+|TRIM_API_TOKEN)=" > "$0.env"
exec "${CHROMIUM_BIN}" "$@"
`, { mode: 0o700 });
  await chmod(profile, 0o500);
  for (const home of ["", undefined, "/proc/nonexistent", "/sys"]) {
    if (home === undefined) delete process.env.HOME;
    else process.env.HOME = home;
    process.env.XDG_CONFIG_HOME = "/sys";
    process.env.TRIM_API_TOKEN = "secret";
    const chrome = await launchChromium({ binaryPath: wrapper, userDataDir: profile });
    try {
      const vars = (await readFile(wrapper + ".env", "utf8")).split("\0");
      assert.ok(!vars.some(v => v.startsWith("TRIM_API_TOKEN=")));
      for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR", "XDG_DATA_HOME", "XDG_STATE_HOME"]) {
        const dir = vars.find(v => v.startsWith(key + "=")).slice(key.length + 1);
        assert.ok(dir.startsWith(profile + "/.browser-home"));
        assert.equal((await stat(dir)).mode & 0o777, 0o700);
      }
    } finally {
      await chrome.close();
    }
    assert.equal(await readFile(profile + "/keep", "utf8"), "cookie");
  }
});

test("Chrome rejects a linked private home", async t => {
  const profile = await makeHome();
  t.after(() => stopBridge(profile));
  await symlink("/tmp", profile + "/.browser-home");
  await assert.rejects(launchChromium({ binaryPath: CHROMIUM_BIN, userDataDir: profile }), /Unsafe browser/);
});

test("package rejects an occupied service port before enabling watchdog", async t => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const manifest = await readFile(root + "fpk/manifest", "utf8");
  assert.match(manifest, /^service_port\s*=\s*18770$/m);
  assert.match(manifest, /^checkport\s*=\s*true$/m);
  const app = await makeHome();
  t.after(() => stopBridge(app));
  for (const dir of ["src", "vendor"]) await symlink(root + dir, app + "/" + dir);
  await writeFile(app + "/bridge.pid", "999999");
  const server = net.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const port = server.address().port;
  const env = { ...process.env, TRIM_APPDEST: app, TRIM_PKGVAR: app, TRIM_TEMP_LOGFILE: app + "/error", FNAB_REMOTE_PORT: String(port) };
  await assert.rejects(promisify(execFile)("bash", [root + "fpk/cmd/main", "start"], { env }), { code: 1 });
  assert.match(await readFile(app + "/error", "utf8"), new RegExp(port + " 已被占用"));
  assert.ok(server.listening);
  for (const file of ["app.pid", "bridge.pid", "watchdog.enabled"]) await assert.rejects(stat(app + "/" + file), { code: "ENOENT" });
});

test("startup polls beyond 20s and escalates a stalled child without an unbounded wait", async t => {
  const app = await makeHome();
  t.after(() => stopBridge(app));
  const root = fileURLToPath(new URL("../", import.meta.url));
  for (const dir of ["src", "vendor"]) await symlink(root + dir, app + "/" + dir);
  const source = await readFile(root + "fpk/cmd/main", "utf8");
  assert.match(source, /while \[ \$i -lt 900 \]/);
  const runtime = app + "/runtime";
  await writeFile(runtime, "#!/bin/bash\ntrap '' TERM\nwhile true; do sleep 0.1; done\n", { mode:0o700 });
  const env = { PATH:"/usr/bin:/bin", TRIM_APPDEST:app, TRIM_PKGVAR:app, FNAB_NODE_BIN:runtime };
  const compressed = source.replace("-lt 900", "-lt 5").replace("i<50", "i<4");
  await assert.rejects(promisify(execFile)("bash", ["-c", compressed, "main", "start"], { env, timeout:5000 }), { code:1 });
  await assert.rejects(stat(app + "/app.pid"), { code:"ENOENT" });
});

test("log chmod failure leaves status and stop available", async t => {
  const app = await makeHome();
  t.after(() => stopBridge(app));
  await writeFile(app + "/bridge.log", "fixture");
  await writeFile(app + "/chmod", "#!/bin/sh\nexit 1\n", { mode:0o700 });
  const env = { PATH:app + ":/usr/bin:/bin", TRIM_PKGVAR:app, TRIM_APPDEST:app };
  const run = command => promisify(execFile)("bash", ["fpk/cmd/main", command], { env });
  await assert.rejects(run("status"), { code:3 });
  assert.match((await run("stop")).stderr, /Cannot secure/);
  await assert.rejects(run("start"), { code:1 });
});

test("package accepts readiness after the old 20 second window", { timeout:40000 }, async t => {
  const app = await makeHome();
  const root = fileURLToPath(new URL("../", import.meta.url));
  for (const dir of ["src", "vendor"]) await symlink(root + dir, app + "/" + dir);
  const runtime = app + "/runtime";
  await writeFile(runtime, `#!${process.execPath}
const net = require("node:net");
setTimeout(() => {
  for (const path of [process.env.FNAB_PUBLIC_SOCKET, process.env.FNAB_GATEWAY_SOCKET]) {
    net.createServer().listen(path);
  }
  require("node:fs").writeFileSync(process.env.FNAB_HOME + "/bridge.pid", String(process.pid));
}, 22000);
`, { mode:0o700 });
  const env = { PATH:"/usr/bin:/bin", TRIM_APPDEST:app, TRIM_PKGVAR:app, FNAB_NODE_BIN:runtime };
  const run = command => promisify(execFile)("bash", ["fpk/cmd/main", command], { env, timeout:30000 });
  t.after(async () => { await run("stop"); await stopBridge(app); });
  await run("start");
  await run("status");
  assert.ok((await stat(app + "/watchdog.enabled")).isFile());
});

test("package applies public and private socket modes and ignores a stopped watchdog restart", { timeout:45000 }, async t => {
  const app = await makeHome(), data = await makeHome();
  const root = fileURLToPath(new URL("../", import.meta.url));
  for (const dir of ["src", "vendor"]) await symlink(root + dir, app + "/" + dir);
  const server = net.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  const env = { PATH:"/usr/bin:/bin", TRIM_APPDEST:app, TRIM_PKGVAR:data,
    FNAB_NODE_BIN:process.execPath, FNAB_REMOTE_HOST:"127.0.0.1", FNAB_REMOTE_PORT:String(port) };
  const run = (...args) => promisify(execFile)("bash", ["fpk/cmd/main", ...args], { env, timeout:30000 });
  t.after(async () => { await run("stop"); await stopBridge(data); await stopBridge(app); });
  await run("start");
  await run("status");
  const watchdog = (await readFile(data + "/watchdog.pid", "utf8")).trim();
  for (const [file, mode] of [[app + "/run", 0o755], [app + "/run/bridge.sock", 0o666],
    [app + "/app.sock", 0o660], [data + "/run", 0o700], [data + "/bridge.log", 0o600]]) {
    assert.equal((await stat(file)).mode & 0o777, mode, file);
  }
  await run("stop");
  await run("watchdog-start", watchdog);
  await assert.rejects(run("status"), { code:3 });
  await assert.rejects(stat(data + "/watchdog.enabled"), { code:"ENOENT" });
});
