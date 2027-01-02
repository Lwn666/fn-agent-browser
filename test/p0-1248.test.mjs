import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

import { createState, createSpace, controlStateOf } from "../src/bridge/state.mjs";
import { createBindings } from "../src/bridge/bindings.mjs";
import { createGateway } from "../src/bridge/gateway.mjs";
import { createViewer } from "../src/bridge/viewer.mjs";
import { isSensitiveUrl, safeRestoreUrl } from "../src/shared/safety.mjs";
import { makeHome, runCli, stopBridge, SDK_PATH } from "./helpers.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const chromiumExe = process.env.FNAB_TEST_CHROMIUM || (path.join(root, "vendor/chromium/chrome"));
const shotsDir = process.env.FNAB_TEST_SCREENSHOTS || "";

function freePort() {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

function startFixtureSite() {
  const counts = { submit: 0, home: 0, login: 0, articleCookies: [] };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    if (u.pathname === "/login") {
      counts.login++;
      res.setHeader("Set-Cookie", [
        "session_demo=alice_logged_in; Path=/; HttpOnly; SameSite=Lax",
        "user_demo=alice; Path=/; SameSite=Lax",
      ]);
      res.end(`<!doctype html><html><head><title>已登录演示</title><style>
        body{font-family:system-ui,sans-serif;margin:0;padding:32px;background:#f5f7fb;color:#141821}
        .card{background:#fff;border-radius:16px;padding:24px;max-width:520px;box-shadow:0 4px 18px rgba(0,0,0,.08)}
        button{padding:10px 16px;border-radius:8px;border:0;background:#3b5bdb;color:#fff;font-size:15px;cursor:pointer}
      </style></head><body><div class="card"><h1>工作台首页</h1><p id="status">登录态已设置</p>
      <p><a href="/article">打开长文章</a></p>
      <form method="POST" action="/submit"><button type="submit">提交表单</button></form></div></body></html>`);
      return;
    }
    if (u.pathname === "/submit") {
      counts.submit++;
      res.end(`<!doctype html><html><head><title>提交结果</title></head><body><h1>提交次数：${counts.submit}</h1></body></html>`);
      return;
    }
    if (u.pathname === "/article") {
      counts.home++;
      counts.articleCookies.push(req.headers.cookie || "");
      const hasLogin = /session_demo=alice_logged_in/.test(req.headers.cookie || "");
      const paragraphs = Array.from({ length: 30 }, (_, i) =>
        `<p style="line-height:1.8;margin:16px 0">第 ${i + 1} 段：这是用于验证独立浏览、AI 接续与断线重连恢复滚动位置的演示内容。</p>`).join("");
      res.end(`<!doctype html><html><head><title>演示文章</title><style>
        body{font-family:system-ui,sans-serif;margin:0;padding:28px;background:#fff;color:#18202c}
        #note{width:100%;max-width:420px;padding:10px;border:1px solid #cbd5e1;border-radius:8px;font-size:15px}
        #cookieOut{font-weight:600;color:#0d8274}
      </style></head><body><h1>演示文章</h1>
      <p>服务端登录态：<span id="cookieOut">${hasLogin ? "已登录 (alice)" : "未登录"}</span></p>
      <input id="note" placeholder="输入笔记内容">
      <div id="agentMark">尚未由 AI 操作</div>
      <aside style="position:fixed;inset:0 0 0 auto;width:26vw;overflow:auto;background:#edf4ff;overscroll-behavior:contain">
        <h2>章节目录</h2><div style="height:500vh">单独滚动区域</div>
      </aside>
      ${paragraphs}</body></html>`);
      return;
    }
    counts.home++;
    res.end(`<!doctype html><html><head><title>欢迎页</title><style>
      body{font-family:system-ui,sans-serif;margin:0;padding:36px;background:#eef2f8;color:#141821}
      .hero{background:#fff;border-radius:18px;padding:28px;max-width:560px;box-shadow:0 6px 24px rgba(15,23,42,.08)}
      a{color:#3b5bdb;font-weight:600}
    </style></head><body><div class="hero"><h1>NAS 独立浏览测试页</h1>
    <p>打开后可直接浏览、登录并随时交给已授权的 AI 继续操作。</p>
    <p><a href="/login">登录演示</a> · <a href="/article">长文章演示</a></p></div></body></html>`);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}`, counts });
    });
  });
}

async function req(port, method, apiPath, body, headers = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${apiPath}`, {
    method,
    headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

test("safety helper marks sensitive/query/credential URLs unsafe for auto-restore", () => {
  assert.equal(isSensitiveUrl("about:blank"), false);
  assert.equal(isSensitiveUrl("https://example.com/docs/intro"), false);
  assert.equal(isSensitiveUrl("http://192.168.1.10:8080/article"), false);
  assert.equal(safeRestoreUrl("https://example.com/docs/intro"), "https://example.com/docs/intro");

  for (const bad of [
    "https://example.com/login",
    "https://example.com/oauth/callback",
    "https://example.com/account?token=abc",
    "https://example.com/page#secret",
    "https://user:pass@example.com/",
    "https://example.com/checkout",
    "https://example.com/reset-password",
    "https://example.com/order/123456789",
    "javascript:alert(1)",
  ]) {
    assert.equal(isSensitiveUrl(bad), true, `expected sensitive: ${bad}`);
    assert.equal(safeRestoreUrl(bad), null, `expected null restore URL: ${bad}`);
  }
});

test("gateway enforces per-user isolation, non-admin browse, control mutual exclusion, conflict & rollback", async () => {
  const home = await makeHome();
  const state = createState({ stateFile: path.join(home, "state.json") });
  state.setAuthorizedUids([1001]);
  const token = state.createToken("ci-remote");

  const fakeHub = {
    connected: true,
    current: { hasPendingFor: () => false, dropSdkPendingForSpace: () => 0 },
    async send(method, params) {
      if (method === "Target.createTarget") return { targetId: `t-${Math.random().toString(36).slice(2, 8)}` };
      if (method === "Target.getTargets") {
        return {
          targetInfos: state.spaces().flatMap((s) =>
            s.tabs.map((id) => ({ targetId: id, type: "page", url: "https://example.com/docs", title: "Docs" })),
          ),
        };
      }
      return {};
    },
    onEvent() {}, onSdkMessage() {}, onSdkSendError() {}, onSdkResponse() {},
  };
  const cdp = { forProfile: () => fakeHub, ensure: async () => fakeHub, profiles: () => ["default"], onEvent() {}, onSdkMessage() {}, onSdkSendError() {}, onSdkResponse() {} };
  const bindings = createBindings({ state, cdp, allowLoopback: () => true });
  const viewer = createViewer({ cdp, state, isLoopbackAllowed: () => true });

  const adminSpace = createSpace({ id: state.allocateSpaceId(), name: "admin-task", profileId: "default", profileName: "Default", tabs: ["adm-1"] });
  adminSpace.caller = "uid:1001";
  state.addSpace(adminSpace);

  const notices = [];
  let failControlHook = false;
  const gateway = createGateway({
    state,
    bindings,
    viewer,
    wwwDir: path.join(root, "web"),
    requireAdmin: true,
    localAgents: () => [{ key: "uid:1001", uid: 1001, active: true, warm: true }],
    authorizeLocalUid: (uid) => uid === 1001,
    onControlChange: (space, control, reason, notifyKey, oldKey) => {
      if (failControlHook) throw new Error("notify failed");
      notices.push({ spaceId: space.id, control, reason, notifyKey, oldKey });
    },
  });

  const adminHdr = { "x-trim-isadmin": "true", "x-trim-userid": "1001" };
  const aliceHdr = { "x-trim-isadmin": "false", "x-trim-userid": "2001" };
  const bobHdr = { "x-trim-isadmin": "false", "x-trim-userid": "2002" };

  // Unauthenticated rejected
  assert.equal((await gateway.request({ path: "/api/state" })).status, 403);

  // Regular user cannot hit admin routes
  for (const p of ["/api/authorized", "/api/tokens", "/api/profiles", "/api/audit", "/api/resources", "/api/help"]) {
    assert.equal((await gateway.request({ path: p, headers: aliceHdr })).status, 403, `expected 403 for ${p}`);
  }

  // Regular user Alice cannot see admin space, can browse independently
  const aliceState0 = await gateway.request({ path: "/api/state", headers: aliceHdr });
  assert.equal(aliceState0.status, 200);
  assert.equal(aliceState0.body.isAdmin, false);
  assert.equal(aliceState0.body.spaces.length, 0);
  assert.equal(aliceState0.body.tokens.length, 0);
  assert.equal(aliceState0.body.agents.length, 0, "Alice is not authorized as local agent and must not see admin tokens");

  // Missing CSRF header rejected
  assert.equal((await gateway.request({ method: "POST", path: "/api/browse", headers: aliceHdr })).status, 403);

  // Concurrent browse creates ONE space
  const [b1, b2] = await Promise.all([
    gateway.request({ method: "POST", path: "/api/browse", headers: { ...aliceHdr, "x-fnab-browse": "1" } }),
    gateway.request({ method: "POST", path: "/api/browse", headers: { ...aliceHdr, "x-fnab-browse": "1" } }),
  ]);
  assert.equal(b1.status, 200);
  assert.equal(b2.status, 200);
  assert.equal(b1.body.spaceId, b2.body.spaceId);
  const aliceSpaceId = b1.body.spaceId;

  // Bob cannot see or touch Alice's personal browsing space (nor admin space!)
  assert.equal((await gateway.request({ path: `/api/space/${aliceSpaceId}/frame`, headers: bobHdr })).status, 404);
  assert.equal((await gateway.request({ method: "POST", path: `/api/space/${aliceSpaceId}/pause`, headers: bobHdr, body: {} })).status, 404);
  assert.equal((await gateway.request({ method: "POST", path: `/api/space/${adminSpace.id}/hand-off`, headers: bobHdr, body: {} })).status, 404);
  assert.equal((await gateway.request({ path: "/api/state", headers: bobHdr })).body.spaces.length, 0);

  // Even admin cannot snoop Alice's private browse space
  assert.equal((await gateway.request({ path: `/api/space/${aliceSpaceId}/frame`, headers: adminHdr })).status, 404);

  // Alice has no available agents -> cannot delegate or hand-back
  assert.equal((await gateway.request({ method: "POST", path: `/api/space/${aliceSpaceId}/hand-back`, headers: aliceHdr, body: {} })).status, 409);
  assert.equal((await gateway.request({ method: "POST", path: `/api/space/${aliceSpaceId}/delegate`, headers: aliceHdr, body: { agentKey: `token:${token.id}` } })).status, 409);

  // Browse profile cannot be listed by agents, bound to tokens, or deleted
  const profList = await bindings.handleEgoCall({ method: "listProfiles", args: [] }, { caller: { uid: 1001 } });
  assert.ok(!profList.value.profiles.some((p) => p.id.startsWith("browse-")));
  assert.equal(state.createToken("bad", "browse-2001"), null);
  assert.equal(state.deleteProfile("browse-2001"), false);
  const badCreate = await bindings.handleEgoCall({ method: "createTaskSpace", args: ["hack", "browse-2001"] }, { caller: { uid: 1001 } });
  assert.equal(badCreate.ok, false);

  // Admin can open own personal browse space and delegate to authorized local agent
  const adminBrowse = await gateway.request({ method: "POST", path: "/api/browse", headers: { ...adminHdr, "x-fnab-browse": "1" } });
  assert.equal(adminBrowse.status, 200);
  const pId = adminBrowse.body.spaceId;
  const rev0 = adminBrowse.body.revision;

  // Pause & Resume mutual exclusion
  const paused = await gateway.request({ method: "POST", path: `/api/space/${pId}/pause`, headers: adminHdr, body: { revision: rev0 } });
  assert.equal(paused.status, 200);
  assert.equal(paused.body.controlState, "paused");
  assert.equal(paused.body.control, "user");
  // Stale revision rejected with 409 CONTROL_CONFLICT
  const conflict = await gateway.request({ method: "POST", path: `/api/space/${pId}/resume`, headers: adminHdr, body: { revision: rev0 } });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.code, "CONTROL_CONFLICT");
  // Manual input rejected while paused
  assert.equal((await viewer.input(pId, { type: "text", text: "blocked" })).status, 409);
  // Resume restores user control
  const resumed = await gateway.request({ method: "POST", path: `/api/space/${pId}/resume`, headers: adminHdr, body: { revision: paused.body.revision } });
  assert.equal(resumed.status, 200);
  assert.equal(resumed.body.controlState, "user");

  // Remote token delegation on personal space requires explicit confirmLoginState
  const needConfirm = await gateway.request({ method: "POST", path: `/api/space/${pId}/delegate`, headers: adminHdr, body: { agentKey: `token:${token.id}`, revision: resumed.body.revision } });
  assert.equal(needConfirm.status, 400);
  assert.equal(needConfirm.body.code, "CONFIRM_LOGIN_STATE_REQUIRED");

  // Rollback if control hook throws
  failControlHook = true;
  const rolledBack = await gateway.request({ method: "POST", path: `/api/space/${pId}/pause`, headers: adminHdr, body: { revision: resumed.body.revision } });
  assert.equal(rolledBack.status, 500);
  assert.equal(controlStateOf(state.getSpace(pId)), "user");
  assert.equal(state.getSpace(pId).revision, resumed.body.revision);
  failControlHook = false;

  // The control revision alone cannot identify the tab being delegated.
  const staleTab = await gateway.request({ method: "POST", path: `/api/space/${pId}/delegate`, headers: adminHdr,
    body: { agentKey: "uid:1001", revision: resumed.body.revision, targetId: "previously-closed" } });
  assert.equal(staleTab.status, 409);
  assert.equal(staleTab.body.code, "TAB_CHANGED");
  assert.equal(controlStateOf(state.getSpace(pId)), "user");
  assert.equal(state.getSpace(pId).revision, resumed.body.revision);

  // Delegate personal space to authorized local agent uid:1001
  const delegated = await gateway.request({ method: "POST", path: `/api/space/${pId}/delegate`, headers: adminHdr,
    body: { agentKey: "uid:1001", revision: resumed.body.revision, targetId: adminBrowse.body.targetId } });
  assert.equal(delegated.status, 200);
  assert.equal(delegated.body.controlState, "agent");
  assert.equal(delegated.body.connected, true);
  assert.equal(delegated.body.delegatedTo, "uid:1001");

  // Agent cannot close a delegated personal browsing space
  const closeAttempt = await bindings.handleEgoCall({ method: "closeTaskSpace", args: [], spaceId: pId }, { caller: { uid: 1001 } });
  assert.equal(closeAttempt.ok, false);

  // Admin state never exposes raw token secret or hash
  const adminState = await gateway.request({ path: "/api/state", headers: adminHdr });
  const rawJson = JSON.stringify(adminState.body);
  assert.ok(!rawJson.includes(token.token), "raw token must never appear in /api/state");
  assert.ok(!rawJson.includes('"hash"'), "token hash must never appear in /api/state");

  // Revoking a delegated remote token reclaims personal space instead of deleting it
  const delegateRemote = await gateway.request({ method: "POST", path: `/api/space/${pId}/hand-off`, headers: adminHdr, body: { revision: delegated.body.revision } });
  assert.equal(delegateRemote.status, 200);
  const toRemote = await gateway.request({
    method: "POST",
    path: `/api/space/${pId}/delegate`,
    headers: adminHdr,
    body: { agentKey: `token:${token.id}`, revision: delegateRemote.body.revision, confirmLoginState: true },
  });
  assert.equal(toRemote.status, 200);
  await bindings.cleanupSpacesForCaller(`token:${token.id}`);
  const reclaimed = state.getSpace(pId);
  assert.ok(reclaimed, "personal space must survive token revocation");
  assert.equal(reclaimed.caller, "browser:1001");
  assert.equal(reclaimed.control, "user");
  assert.equal(reclaimed.delegatedTo, null);

  await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test("E2E real Chromium + authorized CLI: independent browse -> AI handoff with login state -> takeover/pause/resume -> reconnect/refresh recovery", { timeout: 120000 }, async (t) => {
  const home = await makeHome();
  const port = await freePort();
  const { server, baseUrl, counts } = await startFixtureSite();
  const env = {
    FNAB_HOME: home,
    FNAB_GATEWAY_PORT: String(port),
    FNAB_GATEWAY_DEV: "1",
    FNAB_ALLOW_LOOPBACK: "1",
    FNAB_WWW_DIR: path.join(root, "web"),
  };

  let uiBrowser = null, uiProfile;
  t.after(async () => {
    if (uiBrowser && uiBrowser.exitCode === null && !uiBrowser.signalCode) {
      uiBrowser.kill("SIGTERM");
      await Promise.race([once(uiBrowser, "exit"), delay(2000)]);
    }
    await stopBridge(home);
    server.close();
    if (uiProfile) await rm(uiProfile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  // Trigger bridge startup via authorized CLI ping (so bridge is live and warm)
  const warm = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
    env,
    input: `console.log("BRIDGE_READY=" + (await bridgeInfo()).version);`,
  });
  assert.equal(warm.status, 0, warm.stdout + warm.stderr);
  const version = (await readFile(path.join(root, "fpk/manifest"), "utf8")).match(/^version\s*=\s*(\S+)/m)[1];
  assert.equal(warm.stdout.match(/BRIDGE_READY=(\S+)/)?.[1], version);

  // 1. Open personal browsing space directly from gateway (no AI setup / no manual task)
  const opened = await req(port, "POST", "/api/browse", {}, { "x-fnab-browse": "1" });
  assert.equal(opened.status, 200);
  const spaceId = opened.data.spaceId;
  const targetId = opened.data.targetId;
  assert.ok(spaceId > 0 && targetId);

  // Navigate to /login to plant HttpOnly login cookie, then move to /article
  assert.equal((await req(port, "POST", `/api/space/${spaceId}/nav`, { action: "goto", targetId, url: `${baseUrl}/login` })).status, 200);
  await delay(400);
  assert.equal((await req(port, "POST", `/api/space/${spaceId}/nav`, { action: "goto", targetId, url: `${baseUrl}/article` })).status, 200);
  await delay(400);
  // Save scroll position
  assert.equal((await req(port, "POST", `/api/space/${spaceId}/input`, { type: "wheel", x: 0.5, y: 0.5, dx: 0, dy: 420 })).status, 200);
  await delay(250);
  const posBefore = await req(port, "GET", `/api/space/${spaceId}/position?targetId=${encodeURIComponent(targetId)}`);
  assert.equal(posBefore.status, 200);
  assert.ok(posBefore.data.scrollY > 100, `expected scrolled > 100, got ${posBefore.data.scrollY}`);
  await req(port, "POST", `/api/space/${spaceId}/position`, { targetId, scrollX: posBefore.data.scrollX, scrollY: posBefore.data.scrollY });

  // 2. Delegate same page & login state to the authorized local Agent ("dev")
  const st0 = await req(port, "GET", "/api/state");
  const sp0 = st0.data.spaces.find((s) => s.id === spaceId);
  assert.ok(sp0.isPersonal);
  assert.equal(sp0.controlState, "user");
  const delRes = await req(port, "POST", `/api/space/${spaceId}/delegate`, { agentKey: "dev", revision: sp0.revision });
  assert.equal(delRes.status, 200, JSON.stringify(delRes.data));
  assert.equal(delRes.data.controlState, "agent");

  // Authorized CLI actually discovers and continues from SAME page + login cookie!
  const aiContinue = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
    env,
    input: `
      const spaces = await listTaskSpaces();
      const mine = spaces.find(s => s.id === ${spaceId});
      if (!mine) throw new Error("delegated space not visible: " + JSON.stringify(spaces));
      const task = await claimTaskSpace(${spaceId});
      const page = task.page("p1");
      const info = await page.evaluate(() => {
        document.getElementById("agentMark").textContent = "AI 已在原页接续";
        return { url: location.href, note: document.title, scrollY: Math.round(window.scrollY), loginText: document.getElementById("cookieOut").textContent };
      });
      const cookies = await page.cookies();
      const cdpCookies = await page.cdp("Network.getCookies", { urls: [${JSON.stringify(baseUrl)}] });
      console.log("AI_CONT=" + JSON.stringify({
        info,
        hasJsCookie: cookies.some(c => c.name === "user_demo" && c.value === "alice"),
        hasHttpOnlyCookie: (cdpCookies.cookies || []).some(c => c.name === "session_demo" && c.value === "alice_logged_in" && c.httpOnly),
      }));
    `,
  });
  assert.equal(aiContinue.status, 0, aiContinue.stdout + aiContinue.stderr);
  const aiContLine = aiContinue.stdout.match(/AI_CONT=(\{.*\})/);
  assert.ok(aiContLine, aiContinue.stdout + aiContinue.stderr);
  const aiCont = JSON.parse(aiContLine[1]);
  assert.match(aiCont.info.url, /\/article$/);
  assert.equal(aiCont.info.loginText, "已登录 (alice)", "server must have received HttpOnly login cookie");
  assert.equal(aiCont.hasJsCookie, true, "JS cookie must stay intact across handoff");
  assert.equal(aiCont.hasHttpOnlyCookie, true, "HttpOnly login cookie must stay intact in browser context across handoff");
  assert.ok(aiCont.info.scrollY > 100, "scroll position must stay intact across handoff");

  // 3. Human pause blocks AI, resume returns to agent, manual takeover blocks AI, hand-back resumes AI
  const st1 = await req(port, "GET", "/api/state");
  const sp1 = st1.data.spaces.find((s) => s.id === spaceId);
  const pauseRes = await req(port, "POST", `/api/space/${spaceId}/pause`, { revision: sp1.revision });
  assert.equal(pauseRes.status, 200);
  assert.equal(pauseRes.data.controlState, "paused");

  const aiBlockedWhilePaused = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
    env,
    input: `
      try {
        await claimTaskSpace(${spaceId});
        console.log("PAUSED_RES=UNEXPECTED_SUCCESS");
      } catch (e) {
        console.log("PAUSED_RES=" + JSON.stringify({ message: e.message, code: e.error_code || e.code }));
      }
    `,
  });
  assert.match(aiBlockedWhilePaused.stdout + aiBlockedWhilePaused.stderr, /EGO_TASK_SPACE_USER_IN_CONTROL/);

  const resumeRes = await req(port, "POST", `/api/space/${spaceId}/resume`, { revision: pauseRes.data.revision });
  assert.equal(resumeRes.status, 200);
  assert.equal(resumeRes.data.controlState, "agent");

  const offRes = await req(port, "POST", `/api/space/${spaceId}/hand-off`, { revision: resumeRes.data.revision });
  assert.equal(offRes.status, 200);
  assert.equal(offRes.data.controlState, "user");

  const backRes = await req(port, "POST", `/api/space/${spaceId}/hand-back`, { revision: offRes.data.revision });
  assert.equal(backRes.status, 200);
  assert.equal(backRes.data.controlState, "agent");

  // Hand back to user for interactive UI screenshot & verification
  const offAgain = await req(port, "POST", `/api/space/${spaceId}/hand-off`, { revision: backRes.data.revision });
  assert.equal(offAgain.status, 200);

  // 4. Launch real Chromium viewer against live gateway and verify UI + refresh recovery + screenshots
  uiProfile = await mkdtemp(join(tmpdir(), "fnab-p0-ui-"));
  uiBrowser = spawn(chromiumExe, [
    "--headless", "--disable-gpu", "--no-first-run", "--disable-sync", "--disable-extensions",
    "--remote-debugging-pipe", `--user-data-dir=${uiProfile}`, "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"] });
  let seq = 0, buf = "";
  const pending = new Map();
  const pageErrors = [];
  uiBrowser.stdio[4].setEncoding("utf8").on("data", (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf("\0")) !== -1) {
      const msg = JSON.parse(buf.slice(0, idx));
      buf = buf.slice(idx + 1);
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message));
        else p.resolve(msg.result);
      } else if (msg.method === "Runtime.exceptionThrown") {
        pageErrors.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text);
      }
    }
  });
  const rpc = (method, params = {}, sid) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    uiBrowser.stdio[3].write(JSON.stringify({ id, sessionId: sid, method, params }) + "\0");
  });
  const { targetId: uiTid } = await rpc("Target.createTarget", { url: "about:blank" });
  const { sessionId: uiSid } = await rpc("Target.attachToTarget", { targetId: uiTid, flatten: true });
  await rpc("Page.enable", {}, uiSid);
  await rpc("Runtime.enable", {}, uiSid);
  const ev = async (expr) => {
    const r = await rpc("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }, uiSid);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  const until = async (expr, timeout = 8000) => {
    const end = Date.now() + timeout;
    while (!(await ev(expr))) {
      if (Date.now() > end) throw new Error(`timeout waiting for: ${expr}; text=${await ev("document.body.innerText.slice(0,200)")}`);
      await delay(50);
    }
  };
  const shot = async (name) => {
    if (!shotsDir) return;
    await mkdir(shotsDir, { recursive: true });
    await delay(150);
    const { data } = await rpc("Page.captureScreenshot", {}, uiSid);
    await writeFile(path.join(shotsDir, name), Buffer.from(data, "base64"));
  };

  // Desktop view
  await rpc("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }, uiSid);
  await rpc("Page.navigate", { url: `http://127.0.0.1:${port}/` }, uiSid);
  await until("(() => { const s = document.getElementById('stage'), f = document.getElementById('frame'); return !!(s && !s.hidden && f && f.naturalWidth > 0); })()");
  assert.equal(await ev("document.getElementById('modeBadge').innerText"), "你已接管");
  assert.equal(await ev("document.getElementById('pauseBtn').hidden"), false);
  await shot("p0-desktop-browse-takeover.png");

  // Open delegate modal on desktop and screenshot
  await ev("document.getElementById('delegateMoreBtn').click()");
  await until("document.getElementById('delegateSheet').classList.contains('open')");
  await shot("p0-desktop-delegate-modal.png");
  await ev("document.getElementById('delegateClose').click()");

  // Refresh page -> verifies session pointer + live tab + scroll position preserved with zero submit replay
  const submitsBefore = counts.submit;
  await rpc("Page.reload", {}, uiSid);
  await until("(() => { const s = document.getElementById('stage'), f = document.getElementById('frame'); return !!(s && !s.hidden && f && f.naturalWidth > 0); })()");
  assert.equal(counts.submit, submitsBefore, "refresh must not trigger form submit");
  const posAfterRefresh = await req(port, "GET", `/api/space/${spaceId}/position?targetId=${encodeURIComponent(targetId)}`);
  assert.ok(posAfterRefresh.data.scrollY > 100, "scroll position must persist across viewer refresh");

  // Pause via UI button
  await ev("document.getElementById('pauseBtn').click()");
  await until("document.getElementById('modeBadge').innerText === '已暂停'");
  assert.equal(await ev("document.getElementById('controlLabel').innerText"), "继续");
  await shot("p0-desktop-paused.png");

  // Mobile portrait view
  await rpc("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }, uiSid);
  await rpc("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, uiSid);
  await delay(250);
  await shot("p0-mobile-paused.png");

  // Resume on mobile
  await ev("document.getElementById('controlBtn').click()");
  await until("document.getElementById('modeBadge').innerText === '你已接管'");
  await shot("p0-mobile-browse.png");

  // Open delegate modal on mobile
  await ev("document.getElementById('moreBtn').click()");
  await ev("document.getElementById('delegateMoreBtn').click()");
  await until("document.getElementById('delegateSheet').classList.contains('open')");
  await shot("p0-mobile-delegate.png");

  await ev("document.getElementById('delegateClose').click()");
  await until("!stage.hidden && document.getElementById('frame').naturalWidth && !kbdBtn.disabled");
  const touch = (type, ...touchPoints) => rpc("Input.dispatchTouchEvent", { type, touchPoints }, uiSid);
  const box = await ev("window.beforeSwipe = document.getElementById('frame').src; document.getElementById('frame').getBoundingClientRect().toJSON()");
  const at = y => ({ x: box.left + box.width * .86, y: box.top + box.height * y });
  await touch("touchStart", at(.72));
  for (const y of [.60, .48, .36]) await touch("touchMove", at(y));
  await touch("touchEnd");
  // Wait for the scrolled frame, not an arbitrary delay before handing back.
  await until("document.getElementById('frame').src !== window.beforeSwipe");
  const button = await ev("controlBtn.getBoundingClientRect().toJSON()");
  await touch("touchStart", { x: button.left + button.width / 2, y: button.top + button.height / 2 });
  await touch("touchEnd");
  await until("modeBadge.innerText === 'Agent 操作中'");
  const check = await runCli(["nodejs", "--sdk-path", SDK_PATH], { env, input: `
    const task = await claimTaskSpace(${spaceId});
    const pos = await task.page('p1').evaluate(() => [document.querySelector('aside').scrollTop, window.scrollY]);
    console.log('SCROLL=' + JSON.stringify(pos));
  ` });
  assert.equal(check.status, 0, check.stdout + check.stderr);
  const [panel, article] = JSON.parse(check.stdout.match(/SCROLL=(\[.*\])/)[1]);
  t.diagnostic(`scroll after hand-back: panel=${panel}, article=${article}, start=${posAfterRefresh.data.scrollY}`);
  assert.ok(panel > 0 && article === posAfterRefresh.data.scrollY, `panel=${panel}, article=${article}, start=${posAfterRefresh.data.scrollY}`);
  assert.deepEqual(pageErrors, []);
});

function join(...parts) { return path.join(...parts); }
