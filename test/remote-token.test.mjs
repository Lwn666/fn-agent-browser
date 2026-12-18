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

async function api(port, method, apiPath, body) {
  const res = await fetch(`http://127.0.0.1:${port}${apiPath}`, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

test("remote agents authenticate with a token over a TCP port", async (t) => {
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

  const created = await api(gatewayPort, "POST", "/api/tokens", { name: "test-agent" });
  assert.equal(created.status, 200);
  assert.match(created.data.token, /^fnab_/);
  assert.equal(created.data.tokens[0].name, "test-agent");

  const wrong = await runCli(["nodejs", "--remote", `127.0.0.1:${remotePort}`, "--token", "fnab_wrong"], {
    env: { FNAB_HOME: home },
    input: 'console.log("should not run")',
  });
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /invalid or revoked token/);
  assert.doesNotMatch(wrong.stdout, /should not run/);

  const ok = await runCli(
    ["nodejs", "--remote", `127.0.0.1:${remotePort}`, "--token", created.data.token],
    { env: { FNAB_HOME: "/nonexistent-use-remote" }, input: 'console.log("hello remote")' },
  );
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /hello remote/);

  const after = await api(gatewayPort, "GET", "/api/state");
  assert.equal(after.data.tokens[0].lastUsedAt !== null, true);

  const revoked = await api(gatewayPort, "DELETE", `/api/tokens/${created.data.id}`);
  assert.equal(revoked.status, 200);
  const later = await runCli(["nodejs", "--remote", `127.0.0.1:${remotePort}`, "--token", created.data.token], {
    env: { FNAB_HOME: home },
    input: 'console.log("should not run")',
  });
  assert.equal(later.status, 1);
  assert.match(later.stderr, /invalid or revoked token/);
});

test("spaces are isolated per caller identity", async (t) => {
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

  const a = (await api(gatewayPort, "POST", "/api/tokens", { name: "agent-a" })).data;
  const b = (await api(gatewayPort, "POST", "/api/tokens", { name: "agent-b" })).data;

  const createA = await runCli(
    ["nodejs", "--remote", `127.0.0.1:${remotePort}`, "--token", a.token],
    { input: 'await createTaskSpace("only-a"); console.log("A_CREATED=" + (await listTaskSpaces()).map(s => s.name).join(","))' },
  );
  assert.equal(createA.status, 0, createA.stdout + createA.stderr);
  assert.match(createA.stdout, /A_CREATED=only-a/);

  const viewB = await runCli(
    ["nodejs", "--remote", `127.0.0.1:${remotePort}`, "--token", b.token],
    { input: 'const list = await listTaskSpaces(); console.log("B_SEES=" + list.length); const own = await createTaskSpace("only-b"); console.log("B_CREATED=" + own.id)' },
  );
  assert.equal(viewB.status, 0, viewB.stdout + viewB.stderr);
  assert.match(viewB.stdout, /B_SEES=0/);

  // Token A cannot reach token B's space by numeric id either.
  const steal = await runCli(
    ["nodejs", "--remote", `127.0.0.1:${remotePort}`, "--token", a.token],
    { input: `
      const all = await listTaskSpaces();
      console.log("A_SEES=" + all.map(s => s.name).join(","));
      try { await claimTaskSpace(all[0].id + 1); console.log("CLAIM=unexpected"); }
      catch (e) { console.log("CLAIM_ERR=" + (e.error_code || e.code || "") + " " + e.message); }
    ` },
  );
  assert.equal(steal.status, 0, steal.stdout + steal.stderr);
  assert.match(steal.stdout, /A_SEES=only-a/);
  assert.match(steal.stdout, /CLAIM_ERR=EGO_TASK_SPACE_NOT_FOUND/);
  assert.match(steal.stdout, /was not found/i);
});
