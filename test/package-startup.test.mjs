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
  const server = net.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const port = server.address().port;
  const env = { ...process.env, TRIM_APPDEST: app, TRIM_PKGVAR: app, TRIM_TEMP_LOGFILE: app + "/error", FNAB_REMOTE_PORT: String(port) };
  await assert.rejects(promisify(execFile)("bash", [root + "fpk/cmd/main", "start"], { env }), { code: 1 });
  assert.match(await readFile(app + "/error", "utf8"), new RegExp(port + " 已被占用"));
  assert.ok(server.listening);
  for (const file of ["app.pid", "watchdog.enabled"]) await assert.rejects(stat(app + "/" + file), { code: "ENOENT" });
});
