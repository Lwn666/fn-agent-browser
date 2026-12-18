# 阶段 0b：手机探针 fpk

最小可安装 fpk，用于在飞牛 App 里确认真机 WebView 的触屏、键盘和输入法行为。

- 源码：`probe-0b/`（appname `fnab-probe`，版本 1.0.1，未签名）
- 构建：`fnpack build -d probe-0b --nosign`，产物 `fnab-probe.fpk`（复制到 `dist/fnab-probe-1.0.1.fpk`）
- 后端：`app/server/probe_server.py`，只用系统 `/usr/bin/python3` 标准库，在 `$TRIM_PKGTARGET/app.sock` 上提供静态页（网关 `gatewayPrefix=/app/fnab-probe`）

## 页面显示的内容

1. **同时触点**：大触控区，实时显示当前触点数、本次最大触点数、最近事件；每根手指一个编号圆点。
2. **键盘与视口**：键盘弹起/收起判断（`visualViewport.height < 初始 innerHeight × 0.8`）、`innerWidth/Height`、`visualViewport` 宽高/偏移/缩放、初始与最小视口高度、`screen`/`dpr`、焦点元素。
3. **输入法**：单行输入框 + 多行输入框，显示已上屏值、组合输入状态、`compositionstart/update/end`、`input`、`keydown` 日志。
4. **报告**：一屏纯文本摘要，可点「复制报告」贴出来；下方为事件日志。

## 验收观察点

- 两指/三指同时按住：最大触点数应为 2/3。
- 点输入框：键盘弹起，视口高度应变小，焦点元素为 `INPUT#textInput`。
- 用系统中文输入法打字：`compositionend` 后 `input` 值应为中文，已上屏值同步显示。
- 收起键盘：视口恢复。

## 安装

应用中心 → 手动安装 → 选择 `dist/fnab-probe-1.0.1.fpk`（未签名包，需要允许本地调试包；若被拒，后续用 `fnpack cert` 生成的开发者证书签名）。

## 真机结果（2026-12-18，iOS 16.6.1 / 飞牛 App 1.38.5）

探针 1.0.2 在 iPhone 上打开通过，三项全部符合预期：

- **环境**：`UA ... Mobile/15E148 FNOS/ FNAppType/iOS FNAppVer/1.38.5`，`maxTouchPoints=5`，`screen=428x926 dpr=3`，页面为顶层文档（`iframe=false top=true`），不是嵌在 iframe 里。
- **同时触点**：`touchMax=5`，五指同时按住被页面收到；松开时收到 `touchcancel touches=0 changed=5`。触屏事件可用。
- **键盘与视口**：键盘弹起时 `innerHeight` 保持 827 不变，`visualViewport.height` 从 827 缩到最低 406（约 49%），并伴随 `visualViewport` scroll（offset 0,14）。即 iOS WKWebView 只缩 visual viewport；接管页需要按 visualViewport 布局并处理滚动。键盘状态判定 `< 0.8 × 初始 innerHeight` 有效。
- **中文输入法**：输入框输入 `ok`、多行框输入三行 `测试` 均正常上屏，`input` / `composition*` 事件触发。手机输入法可直接驱动页面输入框。
- **安全区**：`viewport-fit=cover` 下 `env(safe-area-inset-*)` 未取到值（读到空），接管页应改用安全区域兜底（固定边距/JS 读取 `visualViewport` 与屏幕差）。
