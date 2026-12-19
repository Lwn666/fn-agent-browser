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

test("G6: --json emits one structured result document", async (t) => {
  const home = await makeHome();
  t.after(() => stopBridge(home));
  const env = { FNAB_HOME: home };

  const ok = await runCli(["nodejs", "--sdk-path", SDK_PATH, "--json", "-e", 'console.log("hello"); console.error("note")'], { env });
  assert.equal(ok.status, 0, ok.stderr + ok.stdout);
  const doc = JSON.parse(ok.stdout.trim());
  assert.equal(doc.ok, true);
  assert.equal(doc.code, 0);
  assert.equal(doc.mode, "local");
  assert.match(doc.stdout, /hello/);
  // The SDK's round console writes warn/error into the stdout stream with a prefix.
  assert.match(doc.stdout, /note/);
  assert.equal(typeof doc.durationMs, "number");

  const bad = await runCli(
    ["nodejs", "--sdk-path", SDK_PATH, "--json", "-e", 'try { await taskSpace("x").page("p1").evaluate(() => 1) } catch (e) { console.log("CAUGHT=" + e.error_code) }'],
    { env },
  );
  assert.equal(bad.status, 0, bad.stderr + bad.stdout);
  const doc2 = JSON.parse(bad.stdout.trim());
  assert.equal(doc2.ok, true);
  assert.match(doc2.stdout, /CAUGHT=/);

  const thrown = await runCli(
    ["nodejs", "--sdk-path", SDK_PATH, "--json", "-e", 'throw Object.assign(new Error("boom"), { error_code: "EGO_TEST_CODE" })'],
    { env },
  );
  assert.equal(thrown.status, 1);
  const doc3 = JSON.parse(thrown.stdout.trim());
  assert.equal(doc3.ok, false);
  assert.equal(doc3.code, 1);
  assert.equal(doc3.errorCode, "EGO_TEST_CODE");
  assert.match(doc3.error, /boom/);
});

test("G2: token list/create/revoke through the CLI", async (t) => {
  const home = await makeHome();
  const gatewayPort = await freePort();
  const env = { FNAB_HOME: home, FNAB_GATEWAY_PORT: String(gatewayPort), FNAB_GATEWAY_DEV: "1", FNAB_WWW_DIR: path.join(root, "web") };
  t.after(() => stopBridge(home));

  const boot = await runCli(["nodejs", "--sdk-path", SDK_PATH], { env, input: "await listTaskSpaces()" });
  assert.equal(boot.status, 0, boot.stdout + boot.stderr);

  const created = await runCli(["token", "create", "cli-agent"], { env });
  assert.equal(created.status, 0, created.stderr + created.stdout);
  const token = created.stdout.trim();
  assert.match(token, /^fnab_/);

  const list = await runCli(["token", "list"], { env });
  assert.equal(list.status, 0, list.stderr + list.stdout);
  assert.match(list.stdout, /cli-agent/);
  const id = list.stdout.split("\n").find((l) => l.includes("cli-agent")).split("\t")[0];
  assert.ok(id);

  // The created token actually authenticates on the remote port.
  const remotePort = await freePort();
  const env2 = { ...env, FNAB_REMOTE_PORT: String(remotePort), FNAB_REMOTE_HOST: "127.0.0.1" };
  await stopBridge(home);
  const home2 = await makeHome();
  t.after(() => stopBridge(home2));
  const boot2 = await runCli(["nodejs", "--sdk-path", SDK_PATH], { env: { ...env2, FNAB_HOME: home2 }, input: "await listTaskSpaces()" });
  assert.equal(boot2.status, 0, boot2.stdout + boot2.stderr);
  const created2 = await runCli(["token", "create", "cli-agent-2"], { env: { ...env2, FNAB_HOME: home2 } });
  assert.equal(created2.status, 0, created2.stderr + created2.stdout);
  const token2 = created2.stdout.trim();
  const remote = await runCli(["nodejs", "--remote", `127.0.0.1:${remotePort}`, "--token", token2, "-e", 'console.log("REMOTE_OK")'], {
    env: { FNAB_HOME: home2 },
  });
  assert.equal(remote.status, 0, remote.stdout + remote.stderr);
  assert.match(remote.stdout, /REMOTE_OK/);

  const list2 = await runCli(["token", "list"], { env: { ...env2, FNAB_HOME: home2 } });
  const id2 = list2.stdout.split("\n").find((l) => l.includes("cli-agent-2")).split("\t")[0];
  const revoked = await runCli(["token", "revoke", id2], { env: { ...env2, FNAB_HOME: home2 } });
  assert.equal(revoked.status, 0, revoked.stderr + revoked.stdout);
  const after = await runCli(["nodejs", "--remote", `127.0.0.1:${remotePort}`, "--token", token2, "-e", 'console.log("SHOULD_NOT_RUN")'], {
    env: { FNAB_HOME: home2 },
  });
  assert.equal(after.status, 1);
  assert.match(after.stderr, /invalid or revoked token/);
});

test("G3: --repl runs one script per line on one connection", async (t) => {
  const home = await makeHome();
  t.after(() => stopBridge(home));
  const env = { FNAB_HOME: home };
  const r = await runCli(["nodejs", "--sdk-path", SDK_PATH, "--repl"], {
    env,
    input: 'console.log("one")\nconsole.log("two")\n.exit\n',
  });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /one/);
  assert.match(r.stdout, /two/);
});

test("G3: --repl keeps state across lines and --json prints one doc per line", async (t) => {
  const home = await makeHome();
  t.after(() => stopBridge(home));
  const env = { FNAB_HOME: home };
  const r = await runCli(["nodejs", "--sdk-path", SDK_PATH, "--repl", "--json"], {
    env,
    input: 'await createTaskSpace("repl-space"); console.log("A")\nconsole.log("B=" + (await listTaskSpaces()).length)\n',
  });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const lines = r.stdout.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].ok, true);
  assert.match(lines[0].stdout, /A/);
  assert.match(lines[1].stdout, /B=1/);
});
