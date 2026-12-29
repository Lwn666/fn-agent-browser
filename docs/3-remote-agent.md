# 阶段 3（部分）：远程 Agent 接入与令牌鉴权

日期：2026-12-18

> **历史快照（2026-12-18）**：本文记录阶段 3 当时的远程接入与鉴权实现；后续版本已变更——远程端口现默认仅监听 `127.0.0.1`（需在「设置 → 安全」开启局域网访问才会监听 `0.0.0.0`），回环访问已有界面开关，令牌入口已改为「设置 → 令牌」，已支持 MCP 与受管理员开关控制的文件上传/下载，操作日志已接入「日志」标签页。仅作历史记录，当前使用说明见 `README.md` 与 `docs/BETA.md`。

## 现在的三条接入路径

1. **本机 Agent（NAS 上的系统用户）**：`/usr/local/bin/fn-agent-browser nodejs <<'JS' … JS`
   - 走 Unix socket `/vol1/@appcenter/fn-agent-browser/run/bridge.sock` → Python SO_PEERCRED 代理读取真实 uid → 桥接层按 `authorizedUids` 表放行（包用户、root 始终允许）。
   - 管理员在页面「授权」面板勾选 uid 或填写额外 uid；当前已授权运行测试的系统用户。
2. **远程 Agent（另一台机器）**：`fn-agent-browser nodejs --remote <NAS地址>:18770 --token fnab_…`
   - 应用在 `0.0.0.0:18770`（`FNAB_REMOTE_PORT` 可改）监听 NDJSON 协议；首帧必须发送 `{type:"auth", token}`，令牌校验失败或吊销后立即 `fatal` 断开。
   - 令牌由管理员在页面「授权 → 远程 Agent 令牌」创建，明文只显示一次，服务端只存 SHA-256 哈希，可随时吊销；记录创建时间与最近使用时间。
   - 令牌或地址也可用环境变量 `FNAB_TOKEN` / `FNAB_REMOTE` 传入。
3. **手机/网页观察与接管**：飞牛统一网关 → `app.sock` → `/api/*` 要求 `X-Trim-Isadmin`。

## 给 Agent 的技能

- `fn-agent-browser skill` 打印 fnOS 版使用指南（`skill/SKILL.md`，随 fpk 打包），说明三条连接方式、接管规则、不支持下载上传。
- `fn-agent-browser skill --sdk` 打印完整 ego-browser SDK API 参考（vendor 内原始指南）。
- 不建议第一版另做 MCP 包装：CLI + Skill 与 ego-lite 同构、零协议层；后续若需要可做薄 MCP 转发（一次调用 = 一个 nodejs 脚本）。

## 验证

- 单元测试：`node --test test/` 56/56 通过；新增 `test/remote-token.test.mjs`（创建令牌、错误令牌拒绝、正确令牌远程执行、吊销后拒绝、`lastUsedAt` 更新）。
- 安装版实测：`0.0.0.0:18770` 已监听；用错误令牌返回 `invalid or revoked token`；用创建的正确令牌远程执行 `listTaskSpaces()` 成功；吊销后同一令牌立刻被拒。

## 回环与元数据地址屏蔽（已完成）

- 浏览器默认阻止访问 `127.0.0.0/8`、`localhost`、`::1`、`169.254.169.254`、`fd00:ec2::254`（含 ws/wss）：在 CDP 会话上启用 `Fetch.enable` 拦截并 `failRequest(BlockedByClient)`，同时在 `Page.navigate` / `Target.createTarget` 提前拒绝；`test/network-policy.test.mjs` 覆盖默认拒绝和 `FNAB_ALLOW_LOOPBACK=1` 放行（开发与 e2e 测试显式打开该开关）。
- 安装版默认关闭回环访问；阶段 3 前面板「按 Profile 打开」尚未做界面开关，当前只能通过环境变量 `FNAB_ALLOW_LOOPBACK=1` 启动应用。

## 操作日志与调用方隔离（已完成）

- 审计日志（`src/bridge/audit.mjs`）：`$FNAB_HOME/audit.log` JSONL，4MB 轮转到 `.1`；记录每轮开始/结束（调用方 uid 或令牌 id/名称、round、退出码）、受控 ego 调用（createTaskSpace/claimTaskSpace/closeTaskSpace/handOff/takeOver/createTab/snapshot/sendCDPMessage 及结果码）、原始 CDP 方法名；界面「授权」面板显示最近操作（`GET /api/audit`）。写日志失败不影响调用。
- 调用方隔离（`src/bridge/bindings.mjs`）：每个空间记录创建者 `caller`（`uid:<n>` / `token:<id>` / 开发模式 `dev`）；`listTaskSpaces` 只看自己的、`createTaskSpace` 重名按调用方判断、`resolveSpace`/`claimTaskSpace` 对别人的空间返回 not found；网关（管理员/手机）仍能看到全部。已由 `test/remote-token.test.mjs` 覆盖（令牌 B 看不到 A 的空间、令牌 A 不能 claim B 的空间）。
- 回环放行开关：面板「允许浏览器访问本机回环地址」通过 `POST /api/loopback` 持久化到 `state.json`，并即时对已挂 CDP 会话 `Fetch.enable/disable`（SDK 会话与画面会话都刷新）；`FNAB_ALLOW_LOOPBACK=1` 仍可强制打开。`test/network-policy.test.mjs` 覆盖开关前后与实机验证。

## 待办（阶段 3 剩余）

- 签名打包（需要管理员在开发者中心申请证书并用 `fnpack cert import` 导入；目前 fpk 未签名）。
- 把操作日志接进手机端 UI（目前只在授权面板/接口可查）。

