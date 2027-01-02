# MCP 接入说明（fn-agent-browser 1.2.53）

MCP 让 Claude Code、Codex、Cursor 等 MCP 客户端用**类型化工具**驱动 NAS 上的浏览器，
而不是让远程 Agent 执行任意 JS 脚本。协议与 `fnab_` 令牌鉴权、调用方隔离、审计、沙箱
全部复用现有 bridge，MCP 层只做“工具 → SDK 片段 → 结果信封”的翻译。

## 1. 两种接入方式

### stdio（本机 / 同网机器，Codex 等只支持 stdio 的客户端）

```bash
node fnab-mcp.mjs --stdio --remote <NAS-IP>:18770 --token fnab_xxxxxxxx
# 或（NAS 上已装应用时）：
fn-agent-browser mcp --stdio --remote 127.0.0.1:18770 --token fnab_xxxxxxxx
# 也支持环境变量 FNAB_REMOTE / FNAB_TOKEN
```

Claude Code / Cursor 配置：

```json
{ "mcpServers": { "fn-agent-browser": {
  "command": "node", "args": ["/path/to/fnab-mcp.mjs", "--stdio"],
  "env": { "FNAB_REMOTE": "<NAS-IP>:18770", "FNAB_TOKEN": "fnab_xxxxxxxx" } } } }
```

Codex（`~/.codex/config.toml`）：

```toml
[mcp_servers.fn-agent-browser]
command = "node"
args = ["/path/to/fnab-mcp.mjs", "--stdio"]
env = { FNAB_REMOTE = "<NAS-IP>:18770", FNAB_TOKEN = "fnab_xxxxxxxx" }
```

> 远程端口 18770 默认只监听 NAS 本机 127.0.0.1；从另一台机器连 stdio 时，先在
> 「设置 → 安全」打开「允许局域网其他设备访问远程端口」（或改用 HTTP 模式）。

### HTTP（Streamable HTTP，随应用常驻）

在应用「设置 → 安全 → MCP 服务」打开「启用 MCP 服务」（默认关闭）：

- 端口默认 `18771`；默认只监听 `127.0.0.1`，需要局域网其他机器接入时再打开「允许局域网访问 MCP 端口」。
- 客户端把令牌放在请求头：`Authorization: Bearer fnab_xxxxxxxx`。
- 端点：`POST http://<NAS>:18771/mcp`（无状态 JSON 响应；`GET /health` 可探活）。

Claude Code：

```bash
claude mcp add --transport http fn-agent-browser http://<NAS-IP>:18771/mcp \
  --header "Authorization: Bearer fnab_xxxxxxxx"
```

```json
{ "mcpServers": { "fn-agent-browser": {
  "type": "http", "url": "http://<NAS-IP>:18771/mcp",
  "headers": { "Authorization": "Bearer fnab_xxxxxxxx" } } } }
```

## 2. 工具清单

页面级工具都需要 `space`（任务空间名）。省略 `page` 时先找 `p1`，再复用第一页，空间为空才新建。自 1.2.51 起，**显式指定的标签必须存在**；否则返回 `EGO_PAGE_LABEL_NOT_FOUND`，不跳到其他页面。

**只读（默认开）**

| 工具 | 参数 | 说明 |
|---|---|---|
| `bridge_info` | — | 版本 / 运行时长 / Chrome 版本 / 调用方 / 空间数 |
| `list_task_spaces` | — | 可见任务空间（控制状态、最近标签、最后活动时间） |
| `list_pages` | `space` | 列出可用标签及是否处于活动状态，如 `[{"page":"p2","active":true}]`；不返回网址、标题和内部标识，不导航 |
| `snapshot` | `space,page?,maxLength?` | 可访问性快照（ref 用于 click/fill；默认截断 20000 字符） |
| `readable_text` | `space,page?,maxLength?` | 页面正文 innerText |
| `screenshot` | `space,page?,fullPage?,clip?` | 返回 PNG image 内容 |
| `console_logs` | `space,page?,wait?,clear?` | 控制台日志（最多 200 条） |
| `network_log` | `space,page?,wait?,clear?,filter?` | 网络请求日志（最多 200 条） |

**操作（默认开）**

| 工具 | 参数 | 说明 |
|---|---|---|
| `create_task_space` | `name,profileId?` | 新建任务空间，返回 id 与页面标签 |
| `complete_task_space` | `space,keep?` | 结束空间；`keep=true` 留给用户，默认关闭 |
| `goto` | `space,page?,url` | 返回 `{url,title,status}` |
| `click` | `space,page?,target` | ref 或 CSS 选择器 |
| `fill` | `space,page?,target,text,submit?` | 填表，`submit=true` 回车提交 |
| `go_back` / `go_forward` | `space,page?` | 历史前进/后退 |
| `accept_dialog` / `dismiss_dialog` | `space,page?,promptText?` | 处理 JS 对话框 |
| `wait_for_agent_control` | `space,timeoutSec?` | 等待用户交还控制（默认 120s） |

**敏感（默认不注册；`--allow-sensitive` 或设置页「允许敏感工具」才出现在 `tools/list`）**

`evaluate`、`cdp`、`set_cookie`、`clear_cookies`、`set_storage`、`clear_storage`、
`route`、`unroute`、`pdf`（base64 内嵌资源，>5MB 报错）、`set_viewport`、`reset_viewport`。

不暴露：`setInputFiles` / `waitForFileChooser` / `waitForEvent("download")`（文件进出
NAS 的面太大，留给 Skill + 管理员开关）、浏览器级 CDP、令牌管理。

## 3. 接入类型、接管提示与日志

- **接入类型**：MCP 连接在 bridge 认证时标记 `client: "mcp"`（CLI 远程为 `cli`，`remote-client.mjs` 为 `script`）。`bridge_info` 的 `caller.client` 返回该值；手机端空间条与操作日志（`/api/state`、`/api/audit`）显示为「令牌名 · MCP / CLI / 脚本」。
- **接管提示**：用户在手机端「接管」或交还空间时，bridge 向该调用方推送 `[fn-agent-browser] ... user took control ...` 通知。MCP 调用期间的通知随该次工具结果以额外 text 内容返回；MCP 空闲期间的通知会在下一次工具结果里补发（bridge 按调用方排队，最多 20 条）。`wait_for_agent_control` 每秒轮询，交还后返回成功并附带交还通知。
- **日志**：页面 `console_logs` / `network_log` 工具返回页面控制台与网络请求日志；bridge 审计（操作日志）记录每轮与 egoCall 方法名、调用方与接入类型。
- **交还后再定位**：操作返回 `EGO_TASK_SPACE_USER_IN_CONTROL` 时按 `nextSteps` 先等待 `wait_for_agent_control`，再 `list_pages`，最后对目标 `page` 执行 `snapshot`。活动页可能已改变，不要沿用旧 ref 或重复提交。注意同步更新其他机器上单独复制的 `fnab-mcp.mjs`。
- **参数校验**：按 `inputSchema` 预校验必填与类型，错误统一返回 `EGO_INVALID_ARGUMENT`。
- **令牌校验**：所有 HTTP 方法（含 `initialize` / `tools/list`）都先校验令牌；已吊销令牌即使连接仍存活，下一次调用也会被拒（401）。

## 4. 安全边界

- **凭证**：HTTP 的 Bearer 令牌就是 `fnab_` 令牌；MCP 原样转发给 bridge 做 auth，吊销后新请求 401。
- **隔离**：与脚本路径相同的调用方隔离、Profile 绑定（令牌只能看到自己的 Profile/空间）、
  审计（bridge 记录每轮 `round.start/end`；网关记录 `admin.mcp` 设置变更）。
- **沙箱**：MCP 工具在 bridge 里仍以远程调用方身份执行（Node 权限模型 + 独立网络命名空间）。
- **参数注入**：工具参数一律 `JSON.stringify` 注入为数据，不拼代码；调用方无法借参数执行任意 JS。
- **HTTP 暴露**：默认只监听 `127.0.0.1`；监听局域网需管理员显式开启；校验 `Origin`（存在且不同源则 403）；明文 HTTP 只在 LAN/Tailscale/WireGuard/SSH 隧道内使用。
- **敏感工具**：默认不在 `tools/list` 出现；开启后 `evaluate`/`cdp` 仍受 bridge 的 CDP 管控与远程 Cookie 禁读规则约束。

## 5. 验收清单

1. `node --test test/mcp.test.mjs` 全绿（脚本注入、信封解析、JSON-RPC、stdio/HTTP、真 bridge 端到端）。
2. 安装版打开「设置 → 安全 → MCP 服务」：开关 + 端口 + 局域网 + 敏感工具；
   `curl -H "Authorization: Bearer <令牌>" -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' http://127.0.0.1:18771/mcp` 返回 21 个工具（开敏感后 32 个）。
3. Claude Code（stdio 或 HTTP）：`create_task_space → goto → snapshot → click → screenshot` 全链路。
4. 接管中调用返回 `EGO_TASK_SPACE_USER_IN_CONTROL`；`wait_for_agent_control` 交还后恢复。
5. 吊销令牌后 HTTP 立即 401；关闭 MCP 开关后端口不再监听。

## 6. 已知限制

- HTTP 传输为无状态 JSON 响应（不提供 SSE 流 / resources / prompts）。
- 工具调用超时（默认 60s，`wait_for_agent_control` 按 timeoutSec+5s）会断开该次 bridge 连接并终止 NAS 侧这一轮。
- 远程端口 18770 若关闭，MCP 服务无法连接 bridge（设置里保持远程端口开启即可）。

## User-Agent / 设备模拟工具（普通级别）

- `set_user_agent`：参数 `{ space, preset? | userAgent?, applyViewport?, reload? }`；预设 `default`、`desktop-chrome`、`desktop-safari`、`macos-chrome`、`linux-chrome`、`android-chrome`（412×915）、`mobile`、`ios-safari`（390×844）、`ipad-safari`（820×1180）。默认联动设置视口与触控；`applyViewport:false` 只改 UA；只影响该任务空间。
- `get_user_agent`：`{ space }` 返回当前空间的 UA/视口配置。
- `reset_user_agent`：`{ space, reload? }` 恢复默认 Chrome UA 并清除预设的视口/触控模拟（若此前有 `page.setViewport` 记录的手动视口则保留）。

补充（1.2.27）：`set_user_agent` 支持自定义视口参数 `width`/`height`/`deviceScaleFactor`/`mobile`/`touch`；未知预设会返回 `EGO_INVALID_ARGUMENT`（自定义 UA 可只给 `userAgent`，也可同时给 `preset:"custom"` 与 `userAgent`）；`reset_user_agent` 会恢复默认 UA，并保留此前由 `page.setViewport` 手动设置的视口。
