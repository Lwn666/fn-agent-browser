import http from "node:http";

// fnOS 应用开放平台「应用共享授权路径」后端 API。
// 文档: https://developer.fnnas.com/api/authorization/shared-access/
// 应用服务端通过 Unix Socket /var/run/trim_open_gateway_apiscope.socket
// 调用 POST /api/v1/trimapp，认证用系统注入到进程环境变量里的 TRIM_API_TOKEN。
// token 可能随重装/环境变化而更新，所以每次调用都从环境变量现读，不落盘、不发给前端。
const DEFAULT_SOCKET = "/var/run/trim_open_gateway_apiscope.socket";
const TRIMAPP_PATH = "/api/v1/trimapp";

export function createTrimApi(options = {}) {
  const resolveSocket = () => {
    if (typeof options.socketPath === "function") return options.socketPath();
    if (typeof options.socketPath === "string" && options.socketPath) return options.socketPath;
    return process.env.FNAB_TRIM_API_SOCKET || DEFAULT_SOCKET;
  };
  const resolveToken = () => {
    if (typeof options.token === "function") return String(options.token() || "").trim();
    if (typeof options.token === "string") return options.token.trim();
    return String(process.env.TRIM_API_TOKEN || "").trim();
  };
  const resolveAppName = () => {
    if (typeof options.appName === "function") return options.appName();
    if (typeof options.appName === "string" && options.appName) return options.appName;
    return process.env.TRIM_APPNAME || "fn-agent-browser";
  };
  const timeoutMs = options.timeoutMs || 8000;
  let seq = 0;

  function call(req, data = {}) {
    return new Promise((resolve) => {
      const token = resolveToken();
      if (!token) {
        resolve({
          ok: false,
          code: "NO_TOKEN",
          error: "飞牛开放平台令牌不可用：请确认应用已声明 api-scope 并重启应用",
        });
        return;
      }
      const payload = JSON.stringify({
        reqId: `${Date.now()}-${++seq}`,
        req,
        appName: resolveAppName(),
        data,
      });
      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      let request;
      try {
        request = http.request(
          {
            socketPath: resolveSocket(),
            path: TRIMAPP_PATH,
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Content-Length": Buffer.byteLength(payload),
              Authorization: `Bearer ${token}`,
            },
            timeout: timeoutMs,
          },
          (res) => {
            const chunks = [];
            res.on("data", (chunk) => chunks.push(chunk));
            res.on("end", () => {
              let json = null;
              try {
                json = JSON.parse(Buffer.concat(chunks).toString("utf8"));
              } catch {
                json = null;
              }
              if (!json || typeof json !== "object") {
                finish({ ok: false, code: res.statusCode || "BAD_RESPONSE", error: "飞牛开放平台返回了无法解析的响应" });
                return;
              }
              if (json.code === 0) {
                finish({ ok: true, code: 0, data: json.data && typeof json.data === "object" ? json.data : {} });
              } else {
                finish({
                  ok: false,
                  code: json.code,
                  error: typeof json.msg === "string" && json.msg ? json.msg : `飞牛开放平台返回错误码 ${json.code}`,
                });
              }
            });
            res.on("error", (error) => finish({ ok: false, code: "BAD_RESPONSE", error: error.message }));
          },
        );
      } catch (error) {
        finish({ ok: false, code: "UNAVAILABLE", error: `无法调用飞牛开放平台接口：${error.message}` });
        return;
      }
      request.on("timeout", () => request.destroy(new Error("timeout")));
      request.on("error", (error) => {
        const message = error && error.message === "timeout" ? "飞牛开放平台接口超时" : `无法连接飞牛开放平台接口：${error.message}`;
        finish({ ok: false, code: "UNAVAILABLE", error: message });
      });
      request.end(payload);
    });
  }

  async function listSharedFolders() {
    const result = await call("trim.file.getSharedAccessibleFolders", {});
    if (!result.ok) return result;
    const paths = Array.isArray(result.data.paths)
      ? result.data.paths.filter((p) => typeof p === "string" && p)
      : [];
    return { ok: true, paths };
  }

  async function deleteSharedFolder(pathValue) {
    const result = await call("trim.file.delSharedAccessibleFolder", { path: pathValue });
    if (!result.ok) return result;
    return { ok: true, suc: !!result.data.suc };
  }

  async function convertPaths(paths, language = "zh-CN") {
    if (!Array.isArray(paths) || paths.length === 0) return { ok: true, map: {} };
    const result = await call("trim.file.convertPath", { path: paths, language: language || "zh-CN" });
    if (!result.ok) return result;
    const map = {};
    const items = Array.isArray(result.data)
      ? result.data
      : Array.isArray(result.data.result)
        ? result.data.result
        : [];
    for (const item of items) {
      if (item && typeof item.path === "string" && typeof item.semanticPath === "string") {
        map[item.path] = item.semanticPath;
      }
    }
    return { ok: true, map };
  }

  return { call, listSharedFolders, deleteSharedFolder, convertPaths };
}
