import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeHome, runCli, stopBridge, SDK_PATH } from "./helpers.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function freePort() {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

test("one slow caller does not block another caller", async (t) => {
  const home = await makeHome();
  const gatewayPort = await freePort();
  const remotePort = await freePort();
  const env = {
    FNAB_HOME: home,
    FNAB_GATEWAY_PORT: String(gatewayPort),
    FNAB_GATEWAY_DEV: "1",
    FNAB_WWW_DIR: path.join(root, "web"),
    FNAB_REMOTE_PORT: String(remotePort),
    FNAB_REMOTE_HOST: "127.0.0.1",
  };
  t.after(() => stopBridge(home));
  const boot = await runCli(["nodejs", "--sdk-path", SDK_PATH], { env, input: "await listTaskSpaces()" });
  assert.equal(boot.status, 0, boot.stdout + boot.stderr);
  const mk = async (name) =>
    (await fetch(`http://127.0.0.1:${gatewayPort}/api/tokens`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    }).then((r) => r.json())).token;
  const tokenA = await mk("slow");
  const tokenB = await mk("fast");

  const slow = runCli(
    ["nodejs", "--remote", `127.0.0.1:${remotePort}`, "--token", tokenA],
    { input: 'await new Promise(r => setTimeout(r, 2500)); console.log("SLOW_DONE")' },
  );
  await new Promise((r) => setTimeout(r, 400));
  const started = Date.now();
  const fast = await runCli(
    ["nodejs", "--remote", `127.0.0.1:${remotePort}`, "--token", tokenB],
    { input: 'console.log("FAST=" + (await listTaskSpaces()).length)' },
  );
  const elapsed = Date.now() - started;
  assert.equal(fast.status, 0, fast.stdout + fast.stderr);
  assert.match(fast.stdout, /FAST=/);
  assert.ok(elapsed < 2000, `fast caller took ${elapsed}ms (should not wait for slow caller)`);
  const slowResult = await slow;
  assert.match(slowResult.stdout, /SLOW_DONE/);
});
