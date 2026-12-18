# 当前状态（交接用）

更新时间：2026-12-18 23:50（+08:00）

## 版本与交付判定

- 当前版本 **1.0.19**，包 `dist/fn-agent-browser-1.0.19.fpk`（158MB），已安装运行于 NAS。
- 交付判定（测试轮询用）：`dist/` 有比 `.fnab-test-state.json` 更新的 fpk、`/vol1/@appcenter/fn-agent-browser/version.txt` 等于该版本、仓库工作区干净、`run/bridge.sock` 存在。
- 测试报告：`/vol1/1000/Claude/fnab-remote-review.md`（由测试对话维护，勾选 `[x]`）。

## 怎么装/重启（开发侧）

```bash
node scripts/build-fpk.mjs
sudo -n /usr/trim/bin/appcenter-cli uninstall fn-agent-browser
sudo -n /usr/trim/bin/appcenter-cli install-fpk dist/fn-agent-browser-1.0.19.fpk
sudo -n /usr/trim/bin/appcenter-cli start fn-agent-browser   # 常报 10500，以 status 为准
sudo -n /usr/trim/bin/appcenter-cli status fn-agent-browser
```

## 接入

- 本机：`/usr/local/bin/fn-agent-browser nodejs <<'JS' … JS`（uid 白名单，设置页「本机授权」）
- 远程：`fn-agent-browser nodejs --remote <NAS>:18770 --token fnab_...`，或单文件 `remote-client.mjs`
- 远程截图：远程调用方 `page.screenshot()` 默认返回 base64

## 已知未完成（按报告优先级）

- C2 输出流式（SDK 默认 round 结束才 flush）
- R3 `goto()` 返回 `{url,title,status}`
- U1 `listTaskSpaces()` 增加最近标签/最后活动时间
- U2/U3 错误码统一、`claimTaskSpace` 报错更友好
- G21 接管状态主动通知远程 Agent
- G20 fpk 签名上架（需开发者证书）
- G2/G5/G6 令牌自助管理、远程可观测性、`--json` 输出
- G10–G17 多 Profile、Cookie/Storage 高阶 API、网络拦截、设备模拟、PDF 等

## 手机端功能速查

Agent 条显示每个空间由哪个 Agent 控制；接管后顶部绿条可交还；底栏 5 个主按钮 + 「更多」面板；设置（本机授权/远程令牌/安全/操作日志/关于）与帮助是两个独立可关闭弹窗；日志为 NAS 本地时间并显示 Agent 名与空间名。
