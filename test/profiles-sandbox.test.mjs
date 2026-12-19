import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import os from "node:os";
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

async function startCookieServer() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><title>Cookie</title><p>ok</p>");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return { url: `http://127.0.0.1:${port}/`, close: () => new Promise((r) => server.close(r)) };
}

test("G10/N2: profiles isolate browser cookies and remote tokens are bound to their own profile", async (t) => {
  const server = await startCookieServer();
  const home = await makeHome();
  const gatewayPort = await freePort();
  const remotePort = await freePort();
  const env = {
    FNAB_HOME: home,
    FNAB_ALLOW_LOOPBACK: "1",
    FNAB_GATEWAY_PORT: String(gatewayPort),
    FNAB_GATEWAY_DEV: "1",
    FNAB_WWW_DIR: path.join(root, "web"),
    FNAB_REMOTE_PORT: String(remotePort),
    FNAB_REMOTE_HOST: "127.0.0.1",
  };
  t.after(async () => {
    await stopBridge(home);
    await server.close();
  });

  const boot = await runCli(["nodejs", "--sdk-path", SDK_PATH], { env, input: "await listTaskSpaces()" });
  assert.equal(boot.status, 0, boot.stdout + boot.stderr);

  // Local caller: default profile sets a cookie; a new profile must not see it.
  const created = await api(gatewayPort, "POST", "/api/profiles", { name: "Work" });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const workProfile = created.data.profile;
  assert.ok(workProfile && workProfile.id && workProfile.id !== "default");
  assert.equal(workProfile.isDefault, false);

  const local = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
    env,
    input: `
      const def = await createTaskSpace("g10-default");
      const p1 = def.page("p1");
      await p1.goto(${JSON.stringify(server.url)});
      await p1.evaluate(() => { document.cookie = "who=default; path=/"; });
      const work = await createTaskSpace("g10-work", { profileId: ${JSON.stringify(workProfile.id)} });
      const p2 = work.page("p1");
      await p2.goto(${JSON.stringify(server.url)});
      const seen = await p2.evaluate(() => document.cookie);
      await p2.evaluate(() => { document.cookie = "who=work; path=/"; });
      console.log("WORK_SEES_DEFAULT=" + JSON.stringify(seen));
      console.log("WORK_PROFILE=" + JSON.stringify((await listTaskSpaces()).map((s) => ({ name: s.name, profileId: s.profileId }))));
      const ps = await profiles();
      console.log("PROFILES=" + JSON.stringify(ps.map((p) => p.id)));
    `,
  });
  assert.equal(local.status, 0, local.stdout + local.stderr);
  assert.match(local.stdout, /WORK_SEES_DEFAULT=""/);
  assert.match(local.stdout, /"profileId":"default"/);
  assert.ok(local.stdout.includes(`"profileId":${JSON.stringify(workProfile.id)}`));
  assert.ok(local.stdout.includes(workProfile.id));

  // Token creation binds a dedicated profile (never the default profile).
  const tok = await api(gatewayPort, "POST", "/api/tokens", { name: "remote-agent" });
  assert.equal(tok.status, 200, JSON.stringify(tok.data));
  assert.ok(tok.data.profileId && tok.data.profileId !== "default");
  assert.equal(tok.data.tokens[0].profileId, tok.data.profileId);
  const stateAfter = await api(gatewayPort, "GET", "/api/state");
  assert.ok(stateAfter.data.profiles.some((p) => p.id === tok.data.profileId));

  const remote = await runCli(
    ["nodejs", "--remote", `127.0.0.1:${remotePort}`, "--token", tok.data.token],
    { env: { FNAB_HOME: "/nonexistent-use-remote" }, input: `
      const ps = await profiles();
      console.log("REMOTE_PROFILES=" + JSON.stringify(ps.map((p) => p.id)));
      const task = await createTaskSpace("remote-space");
      const p = task.page("p1");
      await p.goto(${JSON.stringify(server.url)});
      console.log("REMOTE_SEES_DEFAULT=" + JSON.stringify(await p.evaluate(() => document.cookie)));
      const spaces = await listTaskSpaces();
      console.log("REMOTE_SPACE_PROFILE=" + JSON.stringify(spaces.find((s) => s.name === "remote-space").profileId));
      try {
        await createTaskSpace("remote-other", { profileId: "default" });
        console.log("OTHER=ok");
      } catch (e) {
        console.log("OTHER=" + (e.error_code || "err"));
      }
    ` },
  );
  assert.equal(remote.status, 0, remote.stdout + remote.stderr);
  assert.match(remote.stdout, new RegExp(`REMOTE_PROFILES=\\[${JSON.stringify(tok.data.profileId).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\]`));
  assert.match(remote.stdout, /REMOTE_SEES_DEFAULT=""/);
  assert.ok(remote.stdout.includes(`REMOTE_SPACE_PROFILE=${JSON.stringify(tok.data.profileId)}`));
  assert.match(remote.stdout, /OTHER=EGO_OPERATION_FAILED/);
});

test("S2: remote host process runs without network access and cannot read app private data", async (t) => {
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
  const tok = await api(gatewayPort, "POST", "/api/tokens", { name: "sandbox-agent" });
  assert.equal(tok.status, 200);

  const remote = await runCli(
    ["nodejs", "--remote", `127.0.0.1:${remotePort}`, "--token", tok.data.token],
    { env: { FNAB_HOME: "/nonexistent-use-remote" }, input: `
      let netResult = "ok";
      try {
        await fetch("http://1.1.1.1/", { signal: AbortSignal.timeout(2000) });
      } catch (e) {
        netResult = "blocked:" + ((e && e.cause && e.cause.code) || (e && e.code) || (e && e.name) || "err");
      }
      console.log("NET=" + netResult);
      try {
        const fs = await import("node:fs");
        fs.readFileSync(${JSON.stringify(path.join(home, "state.json"))});
        console.log("STATE=read");
      } catch (e) {
        console.log("STATE=" + (e.code || e.message));
      }
      try {
        const cp = await import("node:child_process");
        cp.execSync("id");
        console.log("EXEC=ok");
      } catch (e) {
        console.log("EXEC=" + (e.code || "denied"));
      }
      console.log("STILL_WORKS=" + (await listTaskSpaces()).length);
    ` },
  );
  assert.equal(remote.status, 0, remote.stdout + remote.stderr);
  assert.match(remote.stdout, /NET=blocked:/);
  assert.match(remote.stdout, /STATE=(ERR_ACCESS_DENIED|Access to this API has been restricted)/);
  assert.match(remote.stdout, /EXEC=(ERR_ACCESS_DENIED|denied)/);
  assert.match(remote.stdout, /STILL_WORKS=\d+/);
});

test("D6: remote port listens on loopback by default; admin can opt in to LAN", async (t) => {
  const home = await makeHome();
  const gatewayPort = await freePort();
  const remotePort = await freePort();
  const env = {
    FNAB_HOME: home,
    FNAB_GATEWAY_PORT: String(gatewayPort),
    FNAB_GATEWAY_DEV: "1",
    FNAB_WWW_DIR: path.join(root, "web"),
    FNAB_REMOTE_PORT: String(remotePort),
  };
  delete env.FNAB_REMOTE_HOST;
  t.after(() => stopBridge(home));
  const boot = await runCli(["nodejs", "--sdk-path", SDK_PATH], { env, input: "await listTaskSpaces()" });
  assert.equal(boot.status, 0, boot.stdout + boot.stderr);

  const lanIp = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === "IPv4" && !i.internal)?.address;
  const connectTo = (host) =>
    new Promise((resolve) => {
      const s = net.createConnection({ host, port: remotePort });
      const done = (ok) => { try { s.destroy(); } catch {} resolve(ok); };
      s.once("connect", () => done(true));
      s.once("error", () => done(false));
      setTimeout(() => done(false), 1500);
    });

  // Loopback always works.
  assert.equal(await connectTo("127.0.0.1"), true);
  const st0 = await api(gatewayPort, "GET", "/api/state");
  assert.equal(st0.data.allowRemoteLan, false);

  if (lanIp) {
    assert.equal(await connectTo(lanIp), false, "LAN IP should not be reachable while loopback-only");
  }

  const toggled = await api(gatewayPort, "POST", "/api/remote-lan", { allow: true });
  assert.equal(toggled.status, 200, JSON.stringify(toggled.data));
  assert.equal(toggled.data.allowRemoteLan, true);
  assert.equal(toggled.data.remoteHost, "0.0.0.0");
  if (lanIp) {
    assert.equal(await connectTo(lanIp), true, "LAN IP should be reachable after opt-in");
  }
  assert.equal(await connectTo("127.0.0.1"), true);

  const back = await api(gatewayPort, "POST", "/api/remote-lan", { allow: false });
  assert.equal(back.status, 200, JSON.stringify(back.data));
  assert.equal(back.data.remoteHost, "127.0.0.1");
  if (lanIp) {
    assert.equal(await connectTo(lanIp), false, "LAN IP should be closed again");
  }
});
