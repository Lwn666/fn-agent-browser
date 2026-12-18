# 当前状态（交接用）

更新时间：2026-12-19 00:20（+08:00）

## 版本与交付判定

- 当前版本 **1.0.20**，包 `dist/fn-agent-browser-1.0.20.fpk`（158MB），已安装运行于 NAS。
- 交付判定（测试轮询用）：`dist/` 有比 `.fnab-test-state.json` 更新的 fpk、`/vol1/@appcenter/fn-agent-browser/version.txt` 等于该版本、仓库工作区干净、`run/bridge.sock` 存在。
- 测试报告：`/vol1/1000/Claude/fnab-remote-review.md`（由测试对话维护，勾选 `[x]`）。

## 怎么装/重启（开发侧）

```bash
node scripts/build-fpk.mjs
sudo -n /usr/trim/bin/appcenter-cli uninstall fn-agent-browser
sudo -n /usr/trim/bin/appcenter-cli install-fpk dist/fn-agent-browser-1.0.20.fpk
sudo -n /usr/trim/bin/appcenter-cli start fn-agent-browser   # 常报 10500，以 status 为准
sudo -n /usr/trim/bin/appcenter-cli status fn-agent-browser
```

## 接入

- 本机：`/usr/local/bin/fn-agent-browser nodejs <<'JS' … JS`（uid 白名单，设置页「本机授权」）
- 远程：`fn-agent-browser nodejs --remote <NAS>:18770 --token fnab_...`，或单文件 `remote-client.mjs`
- 远程截图：远程调用方 `page.screenshot()` 默认返回 base64

## 1.0.20 已完成（对应报告勾选）

- C2 输出流式：SDK 补丁 004 + host 默认 `FNAB_STREAM_OUTPUT=1`；`console.log`/`cliLog` 实时到达，`FNAB_STREAM_OUTPUT=0` 恢复缓冲
- R3 `page.goto()` 返回 `{url,title,status}`（补丁 005，保留 popups/dialog）
- U1 `listTaskSpaces()` 带 `recentTabTitles`/`tabCount`/`control`/`lastActiveAt`
- U2/U3 错误码统一（补丁 006/007）：`EGO_TASK_SPACE_NOT_FOUND`、`EGO_PAGE_LABEL_NOT_FOUND`、`EGO_ACTION_TIMEOUT`、`EGO_ELEMENT_NOT_FOUND`、`EGO_NAVIGATION_TIMEOUT`、`EGO_NAVIGATION_FAILED`；`claimTaskSpace` 缺失空间带提示
- G21 接管推送：hand-off/hand-back 时向该空间调用方运行中的连接写 stderr 提示行；`waitForAgentControl` 等待交还

## 已知未完成（按报告优先级）

- G20 fpk 签名上架（需开发者证书）
- G2/G5/G6 令牌自助管理、远程可观测性、`--json` 输出
- G10–G17 多 Profile、Cookie/Storage 高阶 API、网络拦截、设备模拟、PDF 等

## 手机端功能速查

Agent 条显示每个空间由哪个 Agent 控制；接管后顶部绿条可交还；底栏 5 个主按钮 + 「更多」面板；设置（本机授权/远程令牌/安全/操作日志/关于）与帮助是两个独立可关闭弹窗；日志为 NAS 本地时间并显示 Agent 名与空间名。
