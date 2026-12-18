# 阶段 3（部分）：远程 Agent 接入与令牌鉴权

日期：2026-12-18

## 现在的三条接入路径

1. **本机 Agent（NAS 上的系统用户）**：`/usr/local/bin/fn-agent-browser nodejs <<'JS' … JS`
   - 走 Unix socket `/vol1/@appcenter/fn-agent-browser/run/bridge.sock` → Python SO_PEERCRED 代理读取真实 uid → 桥接层按 `authorizedUids` 表放行（包用户、root 始终允许）。
   - 管理员在页面「授权」面板勾选 uid 或填写额外 uid；当前已授权 ClaudeCode（984）。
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

## 待办（阶段 3 剩余）

- 默认屏蔽回环/链路本地地址的 Profile 配置（当前仍允许浏览器访问 127.0.0.1 等，用于测试）。
- 操作日志、签名打包。
- 远程令牌按调用方身份做空间隔离（当前所有授权调用方看到同一个空间表）。
