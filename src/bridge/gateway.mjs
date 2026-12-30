import { allowedFolder } from "./file-access.mjs";
import http from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { chmod, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import { uaPresetList } from "../shared/ua.mjs";

const PREFIX = "/app/fn-agent-browser";
const MAX_BODY = 1024 * 1024;

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(text),
  });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) return resolve({});
      let parsed;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        reject(new Error("invalid JSON body"));
        return;
      }
      // M5: every endpoint here expects a JSON object; `null`, arrays and
      // primitives used to slip through and blow up on body.xxx (500).
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        reject(new Error("JSON body must be an object"));
        return;
      }
      resolve(parsed);
    });
    req.on("error", reject);
  });
}

async function readPasswdNames() {
  const names = new Map();
  try {
    const text = await readFile("/etc/passwd", "utf8");
    for (const line of text.split("\n")) {
      const parts = line.split(":");
      if (parts.length < 3) continue;
      const uid = Number(parts[2]);
      if (Number.isInteger(uid)) names.set(uid, parts[0]);
    }
  } catch {
    // no passwd
  }
  return names;
}

async function readSystemUsers() {
  try {
    const text = await readFile("/etc/passwd", "utf8");
    const users = [];
    for (const line of text.split("\n")) {
      const parts = line.split(":");
      if (parts.length < 7) continue;
      const name = parts[0];
      const uid = Number(parts[2]);
      const shell = parts[6];
      if (!Number.isInteger(uid)) continue;
      if (uid !== 0 && uid < 1000 && uid !== process.getuid()) continue;
      users.push({ name, uid });
    }
    return users;
  } catch {
    return [];
  }
}

function clientLabel(client) {
  if (client === "mcp") return "MCP";
  if (client === "cli") return "CLI";
  if (client === "script") return "脚本";
  return client ? String(client) : "";
}

function decorateAudit(entry, tokenName, passwd, spaces) {
  const out = { ...entry };
  const caller = entry.caller;
  if (caller && typeof caller === "object") {
    if (caller.tokenName) out.callerName = caller.tokenName;
    else if (caller.tokenId) out.callerName = tokenName.get(caller.tokenId) || "已吊销令牌";
    else if (Number.isInteger(caller.uid)) {
      out.callerName = passwd.get(caller.uid) ? `${passwd.get(caller.uid)} (uid ${caller.uid})` : `uid ${caller.uid}`;
    } else out.callerName = "本机";
    const label = clientLabel(caller.client);
    if (label) out.callerName = `${out.callerName} · ${label}`;
  }
  if (!out.callerName && entry.user !== undefined && entry.user !== "") {
    const uid = Number(entry.user);
    out.callerName = Number.isInteger(uid) && passwd.get(uid) ? `${passwd.get(uid)} (uid ${uid})` : `飞牛用户 ${entry.user}`;
  }
  if (out.space !== undefined && out.space !== null && Array.isArray(spaces)) {
    const space = spaces.find((s) => s.id === out.space);
    if (space) out.spaceName = space.name;
  }
  return out;
}

function stripPrefix(urlPath) {
  if (urlPath === PREFIX) return "/";
  if (urlPath.startsWith(`${PREFIX}/`)) return urlPath.slice(PREFIX.length);
  return urlPath;
}

export function createGateway({ onUploadPolicyChange, transfers, idle, state, bindings, viewer, wwwDir, requireAdmin = true, remotePort = 0, audit = null, version = "", onControlChange = null, secret = null, downloadDir = null, trimApi = null, onRemoteLanChange = null, mcp = null, networkIsolated = null, onProfileDeleted = null, onTokenRevoked = null }) {
  const effectiveDownloadDir = () => (typeof downloadDir === "function" ? downloadDir() : "");
  let server = null;
  let socketPath = null;
  const SECRET_HEADER = "x-fnab-gateway-secret";

  // On the Unix socket the gateway is reached through a SO_PEERCRED proxy that
  // injects a per-process secret header. A direct connection (e.g. a remote
  // agent script running as the app user) cannot know it, so it is refused.
  function connectionAuthorized(req) {
    if (!secret) return true;
    const sock = req.socket;
    if (sock && sock.__fnabGatewayAuthed) return true;
    const given = Buffer.from(String(req.headers[SECRET_HEADER] || ""), "utf8");
    const expected = Buffer.from(secret, "utf8");
    const ok = given.length === expected.length && timingSafeEqual(given, expected);
    if (ok && sock) sock.__fnabGatewayAuthed = true;
    return ok;
  }

  function fileUid(req) {
    const value = req.headers["x-trim-userid"];
    return /^\d+$/.test(value || "") ? Number(value) : null;
  }

  function libraryScope(req, space) {
    const uid = fileUid(req) ?? (!requireAdmin ? "dev" : null);
    if (!space || (uid !== "dev" && !Number.isSafeInteger(uid))) return null;
    return createHash("sha256").update(JSON.stringify([uid, space.profileId || "default"])).digest("hex");
  }

  function isAdmin(req) {
    if (!requireAdmin) return true;
    const value = String(req.headers["x-trim-isadmin"] || "").trim().toLowerCase();
    return value === "true" || value === "1" || value === "yes";
  }

  async function handle(req, res) {
    let pathname;
    try {
      pathname = decodeURIComponent(new URL(req.url, "http://gateway").pathname);
    } catch {
      return sendJson(res, 400, { error: "bad request url" });
    }
    pathname = stripPrefix(pathname);

    if (!connectionAuthorized(req)) {
      return sendJson(res, 403, { error: "forbidden" });
    }

    const STATIC_FILES = {
      "/": { file: "index.html", type: "text/html; charset=utf-8" },
      "/index.html": { file: "index.html", type: "text/html; charset=utf-8" },
      "/auth-callback.html": { file: "auth-callback.html", type: "text/html; charset=utf-8" },
      "/vendor/trim-web-app.js": { file: "vendor/trim-web-app.js", type: "text/javascript; charset=utf-8" },
    };
    if (req.method === "GET" && STATIC_FILES[pathname]) {
      const entry = STATIC_FILES[pathname];
      try {
        const data = await readFile(path.join(wwwDir, entry.file));
        res.writeHead(200, {
          "Content-Type": entry.type,
          "Cache-Control": "no-store",
          "Content-Length": data.length,
        });
        res.end(data);
      } catch {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("not found");
      }
      return;
    }

    if (!pathname.startsWith("/api/")) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("not found");
      return;
    }

    if (!isAdmin(req)) {
      return sendJson(res, 403, { error: "admin access required" });
    }

    {
      const docMatch = /^\/api\/docs\/([^/]+)$/.exec(pathname);
      if (docMatch && req.method === "GET") {
        const name = path.basename(docMatch[1]);
        const allowed = new Set(["README.md", "PRIVACY.md", "TERMS.md", "BETA.md", "QA.md", "RELEASE.md", "6-mcp.md"]);
        if (!allowed.has(name)) return sendJson(res, 404, { error: "document not found" });
        try {
          const text = await readFile(path.join(wwwDir, "..", "docs", name), "utf8");
          return sendJson(res, 200, { name, text });
        } catch {
          return sendJson(res, 404, { error: "document not found" });
        }
      }
    }

    if (req.method === "POST" && pathname === "/api/library") {
      if (req.headers["x-fnab-library"] !== "1" || req.headers["sec-fetch-site"] === "cross-site")
        return sendJson(res, 403, { error: "需要管理员页面操作" });
      let body;
      try { body = await readBody(req); }
      catch { return sendJson(res, 400, { error: "无效请求" }); }
      const space = state.getSpace(body?.spaceId);
      const scope = libraryScope(req, space);
      if (!scope || scope !== body.scope) return sendJson(res, 403, { error: "用户或环境已变化" });
      const profile = space.profileId || "default";
      if (space.control !== "user" || space.activeTargetId !== body.targetId || !space.tabs.includes(body.targetId) ||
          idle?.sleeping(profile) || !state.profileById(profile))
        return sendJson(res, 409, { error: "请先接管当前标签" });
      try {
        const data = state.library(scope, profile, body);
        return sendJson(res, 200, body.action === "visit" ? { ok: true } : data);
      } catch (error) {
        return sendJson(res, 400, { error: error.code ? "保存失败" : error.message });
      }
    }

    if (idle && req.method === "POST" && pathname === "/api/resources") {
      if (req.headers["x-fnab-resource"] !== "1" || req.headers["sec-fetch-site"] === "cross-site")
        return sendJson(res, 403, { error: "需要管理员页面操作" });
      try {
        const body = await readBody(req);
        await idle.manage(body);
        return sendJson(res, 200, { ok: true });
      } catch (error) {
        return sendJson(res, 409, { error: error.publicReason || "资源操作失败，请重新检查状态" });
      }
    }

    if (req.method === "GET" && pathname === "/api/state") {
      const rawSpaces = await bindings.describeSpaces();
      const users = await readSystemUsers();
      const passwd = await readPasswdNames();
      const tokens = state.tokens();
      const tokenName = new Map(tokens.map((t) => [t.id, t.name]));
      const resources = idle?.describe(rawSpaces);
      const spaces = rawSpaces.map((s) => {
        let callerName = "";
        const caller = s.caller || "";
        if (caller.startsWith("token:")) {
          callerName = tokenName.get(caller.slice(6)) || "已吊销令牌";
        } else if (caller.startsWith("uid:")) {
          const uid = Number(caller.slice(4));
          callerName = passwd.get(uid) ? `${passwd.get(uid)} (uid ${uid})` : `uid ${uid}`;
        } else if (caller === "dev") {
          callerName = "本机开发模式";
        }
        const label = clientLabel(s.callerClient);
        if (label) callerName = callerName ? `${callerName} · ${label}` : label;
        return { ...s, callerName, libraryScope: libraryScope(req, state.getSpace(s.id)) };
      });
      const decorate = (entry) => decorateAudit(entry, tokenName, passwd, spaces);
      return sendJson(res, 200, {
        spaces, resources,
        users,
        authorizedUids: state.authorizedUids(),
        packageUid: process.getuid ? process.getuid() : null,
        tokens: state.tokens(),
        remotePort: remotePort || null,
        allowLoopback: state.allowLoopback(),
        ...state.manualFiles(),
        allowUploads: state.allowUploads(),
        allowDownloads: state.allowDownloads(),
        allowRemoteLan: state.allowRemoteLan(),
        mcp: state.mcp(),
        mcpRunning: !!(mcp && mcp.running),
        downloadDir: requireAdmin && state.downloadDir() &&
          !await allowedFolder(trimApi, fileUid(req), state.downloadDir()) ? "" : effectiveDownloadDir(),
        profiles: state.profiles(),
        version,
        networkIsolated: typeof networkIsolated === "function" ? !!networkIsolated() : networkIsolated === null ? null : !!networkIsolated,
        userAgentPresets: uaPresetList(),
        audit: audit ? audit.recent(50).map(decorate) : [],
        auditTail: audit ? audit.recent(100).map(decorate) : [],
      });
    }

    if (req.method === "POST" && pathname === "/api/authorized") {
      let body;
      try {
        body = await readBody(req);
      } catch (error) {
        return sendJson(res, 400, { error: error.message });
      }
      if (!Array.isArray(body.uids)) return sendJson(res, 400, { error: "uids array required" });
      // M5: only real non-negative integers — Number(null)=0, Number("")=0,
      // Number(true)=1 used to silently authorize uid 0/1.
      if (!body.uids.every((u) => typeof u === "number" && Number.isInteger(u) && u >= 0)) {
        return sendJson(res, 400, { error: "uids must be non-negative integers" });
      }
      const previous = state.authorizedUids();
      const uids = state.setAuthorizedUids(body.uids);
      let cleanupFailed = false;
      try { await onUploadPolicyChange?.(previous.filter(uid => !uids.includes(uid))); }
      catch { cleanupFailed = true; }
      if (audit) audit.record({ event: "admin.authorized", user: String(req.headers["x-trim-userid"] || ""), uids, cleanupFailed });
      return sendJson(res, 200, { authorizedUids: uids, cleanupFailed });
    }

    if (req.method === "POST" && pathname === "/api/loopback") {
      let body;
      try {
        body = await readBody(req);
      } catch (error) {
        return sendJson(res, 400, { error: error.message });
      }
      const allow = state.setAllowLoopback(!!body.allow);
      const results = await Promise.allSettled([bindings, viewer].map(async service =>
        service?.refreshNetworkPolicy?.()));
      const policyFailed = results.some(result => result.status === "rejected" || result.value === false);
      if (audit) audit.record({ event: "admin.loopback", user: String(req.headers["x-trim-userid"] || ""), allow, policyFailed });
      return sendJson(res, 200, { allowLoopback: allow, policyFailed });
    }

    const spaceUaMatch = /^\/api\/space\/([^/]+)\/user-agent$/.exec(pathname);
    if (spaceUaMatch) {
      const spaceId = Number(spaceUaMatch[1]);
      if (!Number.isInteger(spaceId) || !state.getSpace(spaceId)) {
        return sendJson(res, 404, { error: "task space not found" });
      }
      if (req.method === "GET") {
        return sendJson(res, 200, { spaceId, userAgent: bindings.getUserAgentForSpace(spaceId), userAgentPresets: uaPresetList() });
      }
      if (req.method === "POST") {
        if (idle?.sleeping(state.getSpace(spaceId).profileId)) return sendJson(res, 409, { error: "请先唤醒环境" });
        let body;
        try {
          body = await readBody(req);
        } catch (error) {
          return sendJson(res, 400, { error: error.message });
        }
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          return sendJson(res, 400, { error: "body must be a JSON object" });
        }
        for (const key of ["preset", "userAgent", "platform", "acceptLanguage"]) {
          if (body[key] !== undefined && typeof body[key] !== "string") {
            return sendJson(res, 400, { error: `${key} must be a string` });
          }
        }
        for (const key of ["applyViewport", "reload"]) {
          if (body[key] !== undefined && typeof body[key] !== "boolean") {
            return sendJson(res, 400, { error: `${key} must be a boolean` });
          }
        }
        if (body.viewport !== undefined && (!body.viewport || typeof body.viewport !== "object" || Array.isArray(body.viewport))) {
          return sendJson(res, 400, { error: "viewport must be an object" });
        }
        const input = {
          preset: body.preset,
          userAgent: body.userAgent,
          platform: body.platform,
          acceptLanguage: body.acceptLanguage,
          applyViewport: body.applyViewport,
          viewport: body.viewport,
        };
        const saved = bindings.setUserAgentForSpace(spaceId, input);
        if (!saved.ok) return sendJson(res, 400, { error: saved.message });
        await bindings.applyUserAgentToSpace(spaceId, { reload: body.reload === true });
        const summary = bindings.getUserAgentForSpace(spaceId);
        if (audit) {
          audit.record({
            event: "admin.space.user_agent",
            user: String(req.headers["x-trim-userid"] || ""),
            spaceId,
            preset: saved.config.preset,
            custom: saved.config.preset === "custom",
            applyViewport: saved.config.applyViewport !== false,
          });
        }
        return sendJson(res, 200, { spaceId, userAgent: summary, userAgentPresets: uaPresetList() });
      }
    }

    if (req.method === "POST" && pathname === "/api/files") {
      let body;
      try {
        body = await readBody(req);
      } catch (error) {
        return sendJson(res, 400, { error: error.message });
      }
      if ((body.manualUploads !== undefined || body.manualDownloads !== undefined) &&
          (!/^application\/json(?:;|$)/i.test(req.headers["content-type"] || "") ||
           (requireAdmin && !Number.isSafeInteger(fileUid(req))))) {
        return sendJson(res, 403, { error: "需要管理员身份和 JSON 请求" });
      }
      if (typeof body.downloadDir === "string") {
        const dir = body.downloadDir.trim();
        if (dir) {
          if (!path.isAbsolute(dir)) {
            return sendJson(res, 400, { error: "downloadDir must be an absolute path" });
          }
          if (requireAdmin && !await allowedFolder(trimApi, fileUid(req), dir)) {
            return sendJson(res, 403, { error: "请选择已授权且当前用户可读写的共享目录" });
          }
          state.setDownloadDir(dir, fileUid(req));
        } else {
          // Empty string resets to the default directory (应用文件/fn-agent-browser).
          state.setDownloadDir("");
        }
      }
      if (requireAdmin && typeof body.downloadDir !== "string" && (body.allowDownloads || body.allowUploads)
          && state.downloadDir() && !await allowedFolder(trimApi, fileUid(req), state.downloadDir())) {
        return sendJson(res, 403, { error: "共享目录授权失效，请重新选择或清空目录" });
      }
      if (body.allowUploads !== undefined) {
        state.setAllowUploads(!!body.allowUploads);
      }
      if (body.manualUploads !== undefined || body.manualDownloads !== undefined) state.setManualFiles(body);
      if (body.allowDownloads !== undefined) state.setAllowDownloads(!!body.allowDownloads);
      let cleanupFailed = false;
      try { transfers?.policyChanged(); } catch { cleanupFailed = true; }
      if (body.allowUploads !== undefined) {
        try { await onUploadPolicyChange?.(); } catch { cleanupFailed = true; }
      }
      if (state.allowDownloads() && (!requireAdmin || !state.downloadDir())) {
        try { mkdirSync(effectiveDownloadDir(), { recursive: true, mode: 0o700 }); } catch { /* ignore */ }
      }
      const files = {
        cleanupFailed,
        ...state.manualFiles(),
        allowUploads: state.allowUploads(),
        allowDownloads: state.allowDownloads(),
        downloadDir: requireAdmin && state.downloadDir() &&
          !await allowedFolder(trimApi, fileUid(req), state.downloadDir()) ? "" : effectiveDownloadDir(),
      };
      if (audit) audit.record({ event: "admin.files", user: String(req.headers["x-trim-userid"] || ""), ...files });
      try { viewer.refreshDownloadPolicy(); } catch { /* best effort */ }
      return sendJson(res, 200, files);
    }

    // fnOS 应用共享授权路径（管理员通过官方目录选择器授权给本应用的文件夹）。
    async function sharedPathsPayload(req) {
      if (!trimApi) return { ok: false, paths: [], error: "飞牛开放平台接口未初始化" };
      const listed = await trimApi.listSharedFolders();
      if (!listed.ok) {
        return { ok: false, paths: [], error: listed.error || "读取授权目录失败", code: listed.code };
      }
      const paths = [];
      for (const dir of listed.paths || []) {
        if (!requireAdmin || await allowedFolder(trimApi, fileUid(req), dir, listed)) paths.push(dir);
      }
      let display = {};
      if (paths.length) {
        const accept = String(req.headers["accept-language"] || "");
        const language = /^\s*en/i.test(accept) ? "en-US" : "zh-CN";
        try {
          const converted = await trimApi.convertPaths(paths, language);
          if (converted.ok) display = converted.map || {};
        } catch {
          // 展示路径只是辅助信息，转换失败时退回原始路径
        }
      }
      return {
        ok: true,
        paths: paths.map((p) => ({ path: p, displayPath: display[p] || p })),
      };
    }

    if (req.method === "GET" && pathname === "/api/shared-paths") {
      const payload = await sharedPathsPayload(req);
      return sendJson(res, 200, payload);
    }

    if (req.method === "POST" && pathname === "/api/shared-paths/delete") {
      let body;
      try {
        body = await readBody(req);
      } catch (error) {
        return sendJson(res, 400, { error: error.message });
      }
      const target = typeof body.path === "string" ? body.path.trim() : "";
      if (!target || !path.isAbsolute(target)) {
        return sendJson(res, 400, { error: "path must be an absolute path" });
      }
      if (!trimApi) return sendJson(res, 503, { ok: false, error: "飞牛开放平台接口未初始化" });
      if (requireAdmin && !await allowedFolder(trimApi, fileUid(req), target)) {
        return sendJson(res, 403, { error: "当前用户无权操作此授权目录" });
      }
      const removed = await trimApi.deleteSharedFolder(target);
      if (!removed.ok) {
        return sendJson(res, 502, { ok: false, error: removed.error || "移除授权失败", code: removed.code });
      }
      if (removed.suc && state.downloadDir() === target) {
        state.setDownloadDir("");
        viewer.refreshDownloadPolicy();
      }
      if (audit) audit.record({ event: "admin.shared.remove", user: String(req.headers["x-trim-userid"] || ""), path: target });
      const payload = await sharedPathsPayload(req);
      return sendJson(res, 200, payload);
    }

    if (req.method === "GET" && pathname === "/api/profiles") {
      return sendJson(res, 200, { profiles: state.profiles() });
    }

    if (req.method === "POST" && pathname === "/api/profiles") {
      let body;
      try {
        body = await readBody(req);
      } catch (error) {
        return sendJson(res, 400, { error: error.message });
      }
      const profile = state.createProfile(body.name);
      if (audit) audit.record({ event: "admin.profile.create", user: String(req.headers["x-trim-userid"] || ""), profileId: profile.id, name: profile.name });
      return sendJson(res, 200, { profile, profiles: state.profiles() });
    }

    const profileMatch = /^\/api\/profiles\/([^/]+)$/.exec(pathname);
    if (profileMatch && req.method === "DELETE") {
      const profileId = profileMatch[1];
      const inUse = state.spaces().some((s) => (s.profileId || "default") === profileId);
      if (inUse) return sendJson(res, 409, { error: "该浏览器环境仍有任务空间在使用，先关闭空间再删除" });
      // H1: a profile bound to a remote token cannot be deleted — the token
      // would silently fall back to the default profile (N2 isolation bypass).
      if (state.profileTokenBound(profileId)) {
        return sendJson(res, 409, { error: "该浏览器环境仍绑定远程令牌，先吊销令牌再删除" });
      }
      if (!/^(?:p-[0-9a-f]{8}|token-[0-9a-f]{12})$/.test(profileId)) {
        return sendJson(res, 404, { error: "无法确认浏览器环境，不能删除" });
      }
      let ok;
      try {
        ok = await state.removeProfileData(profileId, onProfileDeleted);
      } catch {
        return sendJson(res, 500, { error: "浏览器环境清理未完成，请检查后重试" });
      }
      if (!ok) return sendJson(res, 404, { error: "浏览器环境不存在或无法删除" });
      if (audit) audit.record({ event: "admin.profile.delete", user: String(req.headers["x-trim-userid"] || ""), profileId });
      return sendJson(res, 200, { ok: true, profiles: state.profiles() });
    }

    if (req.method === "POST" && pathname === "/api/mcp") {
      let body;
      try {
        body = await readBody(req);
      } catch (error) {
        return sendJson(res, 400, { error: error.message });
      }
      // M5: reject a bad port instead of silently keeping the old value.
      if (body.port !== undefined && !(typeof body.port === "number" && Number.isInteger(body.port) && body.port > 0 && body.port < 65536)) {
        return sendJson(res, 400, { error: "port must be an integer between 1 and 65535" });
      }
      const next = state.setMcp({
        enabled: body.enabled,
        port: body.port,
        lan: body.lan,
        sensitive: body.sensitive,
      });
      let running = false;
      if (mcp) {
        try {
          if (next.enabled) await mcp.start({ ...next, bridgePort: remotePort || 18770 });
          else await mcp.stop();
          running = mcp.running;
        } catch (error) {
          return sendJson(res, 500, { error: `MCP 设置已保存，但启动失败：${error.message}`, mcp: next, mcpRunning: false });
        }
      }
      if (audit) audit.record({ event: "admin.mcp", user: String(req.headers["x-trim-userid"] || ""), ...next });
      return sendJson(res, 200, { mcp: next, mcpRunning: running });
    }

    if (req.method === "POST" && pathname === "/api/remote-lan") {
      let body;
      try {
        body = await readBody(req);
      } catch (error) {
        return sendJson(res, 400, { error: error.message });
      }
      const allow = !!body.allow;
      let remoteHost = allow ? "0.0.0.0" : "127.0.0.1";
      if (audit) audit.record({ event: "admin.remote_lan", user: String(req.headers["x-trim-userid"] || ""), allow });
      if (typeof onRemoteLanChange === "function") {
        try {
          const result = await onRemoteLanChange(allow);
          if (result && result.host) remoteHost = result.host;
        } catch (error) {
          return sendJson(res, 500, { error: `重新绑定远程端口失败（已保留原设置）：${error.message}`, allowRemoteLan: state.allowRemoteLan() });
        }
      }
      state.setAllowRemoteLan(allow);
      return sendJson(res, 200, { allowRemoteLan: allow, remoteHost });
    }

    if (req.method === "GET" && pathname === "/api/help") {
      let skill = "";
      try {
        skill = await readFile(path.resolve(wwwDir, "../skill/SKILL.md"), "utf8");
      } catch {
        skill = "";
      }
      return sendJson(res, 200, { skill, remotePort: remotePort || null, host: String(req.headers.host || "") });
    }

    if (req.method === "GET" && pathname === "/api/audit") {
      const passwd = await readPasswdNames();
      const tokenName = new Map(state.tokens().map((t) => [t.id, t.name]));
      const spaces = state.spaces().map((s) => ({ id: s.id, name: s.name }));
      return sendJson(res, 200, { audit: audit ? audit.recent(200).map((e) => decorateAudit(e, tokenName, passwd, spaces)) : [] });
    }

    if (req.method === "POST" && pathname === "/api/tokens") {
      let body;
      try {
        body = await readBody(req);
      } catch (error) {
        return sendJson(res, 400, { error: error.message });
      }
      const created = state.createToken(body.name, typeof body.profileId === "string" ? body.profileId : undefined);
      if (!created) return sendJson(res, 400, { error: "profile not found" });
      if (audit) audit.record({ event: "admin.token.create", user: String(req.headers["x-trim-userid"] || ""), tokenId: created.id, name: created.name, profileId: created.profileId });
      return sendJson(res, 200, { token: created.token, id: created.id, name: created.name, profileId: created.profileId, profiles: state.profiles(), tokens: state.tokens() });
    }

    const tokenMatch = /^\/api\/tokens\/([^/]+)$/.exec(pathname);
    if (tokenMatch && req.method === "DELETE") {
      const tokenId = tokenMatch[1];
      const revoked = state.tokens().find((t) => t.id === tokenId) || null;
      const ok = state.revokeToken(tokenId);
      if (!ok) return sendJson(res, 404, { error: "token not found" });
      if (audit) audit.record({ event: "admin.token.revoke", user: String(req.headers["x-trim-userid"] || ""), tokenId });
      let cleanupFailed = false;
      if (revoked && typeof onTokenRevoked === "function") {
        try { await onTokenRevoked(revoked); } catch { cleanupFailed = true; }
      }
      return sendJson(res, 200, { ok: true, revokedProfileId: revoked.profileId, cleanupFailed, profiles: state.profiles(), tokens: state.tokens() });
    }

    const spaceMatch = /^\/api\/space\/([^/]+)\/(frame|input|transfer|hand-off|hand-back|activate-tab|close-tab|focus|select|nav)$/.exec(pathname);
    if (!spaceMatch) return sendJson(res, 404, { error: "not found" });
    const spaceId = Number(spaceMatch[1]);
    const action = spaceMatch[2];
    const space = state.getSpace(spaceId);
    if (!space) return sendJson(res, 404, { error: "space not found" });

    if (idle?.sleeping(space.profileId)) return sendJson(res, 409, { error: "环境休眠中，请先唤醒" });
    const perform = () => handleSpace(req, res, spaceId, action, space);
    return idle ? idle.run([space.profileId], perform) : perform();
  }

  async function handleSpace(req, res, spaceId, action, space) {
    if (state.getSpace(spaceId) !== space) return sendJson(res, 404, { error: "space not found" });
    if (req.method === "GET" && action === "frame") {
      let query;
      try {
        query = new URL(req.url, "http://gateway").searchParams;
      } catch {
        query = new URLSearchParams();
      }
      const since = Number(query.get("since"));
      const waitMs = Number(query.get("wait"));
      idle?.watching(space.profileId);
      const controller = new AbortController();
      res.once?.("close", () => controller.abort());
      const frame = await viewer.captureFrame(spaceId, {
        quality: query.get("quality"),
        signal: controller.signal,
        since: Number.isFinite(since) ? since : -1,
        waitMs: Number.isFinite(waitMs) ? waitMs : 0,
      });
      if (frame.error) return sendJson(res, frame.status || 500, { error: frame.error });
      return sendJson(res, 200, frame);
    }

    if (req.method !== "POST") return sendJson(res, 405, { error: "method not allowed" });
    let body;
    try {
      body = await readBody(req);
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }

    if (action === "transfer") {
      const uid = fileUid(req) ?? (requireAdmin ? null : 0);
      if (!Number.isSafeInteger(uid) || !transfers || req.headers["x-fnab-transfer"] !== "1")
        return sendJson(res, 403, { error: "需要管理员身份" });
      try {
        return sendJson(res, 200, await transfers.request(space, uid, body));
      } catch (error) {
        return sendJson(res, 409, { error: error.publicMessage || "传输失败，请检查页面、权限和剩余空间" });
      }
    }
    if (action === "hand-off") {
      transfers?.claim(space, fileUid(req) ?? (requireAdmin ? null : 0));
      space.control = "user";
      space.controlReason = "manual_takeover";
      space.ownership = "agentDelegatedToUser";
      space.userHold = true;
      if (audit) audit.record({ event: "takeover.hand-off", space: space.id, name: space.name, user: String(req.headers["x-trim-userid"] || "") });
      if (onControlChange) onControlChange(space, "user", space.controlReason);
      return sendJson(res, 200, { ok: true, control: space.control });
    }
    if (action === "hand-back") {
      transfers?.release(space);
      space.control = "agent";
      space.controlReason = null;
      space.ownership = "agent";
      space.userHold = false;
      if (audit) audit.record({ event: "takeover.hand-back", space: space.id, name: space.name, user: String(req.headers["x-trim-userid"] || "") });
      if (onControlChange) onControlChange(space, "agent", null);
      return sendJson(res, 200, { ok: true, control: space.control });
    }
    if (action === "activate-tab" || action === "close-tab") {
      const result = action === "close-tab"
        ? await viewer.closeTab(spaceId, body.targetId)
        : await viewer.activateTab(spaceId, body.targetId);
      if (result.error) return sendJson(res, result.status || 400, { error: result.error });
      return sendJson(res, 200, result);
    }
    if (action === "input") {
      const result = await viewer.input(spaceId, body);
      if (result.error) return sendJson(res, result.status || 400, { error: result.error });
      return sendJson(res, 200, result);
    }
    if (action === "focus") {
      const result = await viewer.focusState(spaceId);
      if (result.error) return sendJson(res, result.status || 400, { error: result.error });
      return sendJson(res, 200, result);
    }
    if (action === "select") {
      const result = await viewer.selectText(spaceId, body);
      if (result.error) return sendJson(res, result.status || 400, { error: result.error });
      return sendJson(res, 200, result);
    }
    if (action === "nav") {
      const result = await viewer.navigate(spaceId, String(body.action || ""), body);
      if (result.error) return sendJson(res, result.status || 400, { error: result.error });
      return sendJson(res, 200, result);
    }
    return sendJson(res, 404, { error: "not found" });
  }

  return {
    /**
     * Call the gateway HTTP handler directly (in-process) for bridge-proxied
     * management calls from the local CLI.
     */
    async request({ method = "GET", path: apiPath = "/", body = undefined, headers = {} } = {}) {
      return await new Promise((resolve) => {
        const payload = body === undefined ? "" : JSON.stringify(body);
        const req = new http.IncomingMessage(null);
        req.method = method;
        req.url = apiPath;
        req.headers = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
        // In-process calls come from the bridge itself, not the SO_PEERCRED proxy.
        if (secret) req.headers[SECRET_HEADER] = secret;
        req.push(payload);
        req.push(null);
        let status = 200;
        const chunks = [];
        const res = {
          writeHead(code) {
            status = code;
          },
          end(chunk) {
            if (chunk !== undefined) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
            const text = Buffer.concat(chunks).toString("utf8");
            let parsed = {};
            try {
              parsed = JSON.parse(text);
            } catch {
              parsed = { raw: text };
            }
            resolve({ status, body: parsed });
          },
          setHeader() {},
          get headersSent() {
            return false;
          },
        };
        handle(req, res).catch((error) => resolve({ status: 500, body: { error: String((error && error.message) || error) } }));
      });
    },
    async listen({ socket, port, host = "127.0.0.1" }) {
      server = http.createServer((req, res) => {
        handle(req, res).catch((error) => {
          if (!res.headersSent) sendJson(res, 500, { error: String((error && error.message) || error) });
          else res.end();
        });
      });
      if (socket) {
        socketPath = socket;
        await rm(socketPath, { force: true });
        await new Promise((resolve, reject) => {
          server.once("error", reject);
          server.listen(socketPath, () => {
            server.removeListener("error", reject);
            resolve();
          });
        });
        // B-I4: verify the socket mode instead of swallowing chmod
        // failures. Warn loudly on mismatch (fail-closed direction: the
        // operator must see it) but do not block startup. Group ownership
        // on the real fnOS device is not covered here.
        try {
          await chmod(socketPath, 0o660);
          const info = await stat(socketPath);
          if ((info.mode & 0o777) !== 0o660) {
            process.stderr.write(`[gateway] warning: socket ${socketPath} mode is 0${(info.mode & 0o777).toString(8)}, expected 0660\n`);
          }
        } catch (error) {
          process.stderr.write(`[gateway] warning: could not set/verify socket permissions on ${socketPath}: ${(error && error.message) || error}\n`);
        }
      } else {
        await new Promise((resolve, reject) => {
          server.once("error", reject);
          server.listen(port, host, () => {
            server.removeListener("error", reject);
            resolve();
          });
        });
      }
    },
    async close() {
      if (!server) return;
      await new Promise((resolve) => server.close(() => resolve()));
      server = null;
      if (socketPath) {
        await rm(socketPath, { force: true }).catch(() => {});
        socketPath = null;
      }
    },
  };
}
