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
