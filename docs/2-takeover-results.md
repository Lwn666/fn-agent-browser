# 阶段 2：可安装 fpk 与手机接管

日期：2026-12-18

> **历史快照（2026-12-18）**：本文为阶段 2 交付记录；后续画面传输已改为 `Page.startScreencast`（不再逐帧 `Page.captureScreenshot` 轮询），授权/设置界面已拆分为多标签页，任务空间也已支持多浏览器环境与远程令牌。仅作历史记录，当前说明见 `README.md`。

## 交付

第一个可安装的 `fn-agent-browser` fpk（`fpk/` + `scripts/build-fpk.mjs`，产物 `dist/fn-agent-browser-1.0.3.fpk`），已安装并运行在 NAS 上：

- **应用结构**：`manifest`（`install_dep_apps=nodejs_v22`、`micro_app=true`、`checkport=false`）、`config/privilege`（`run-as=package`）、`config/resource`（`usr-local-linker` 把 `bin/fn-agent-browser` 链到 `/usr/local/bin`）、`ui/config`（iframe 入口，`gatewayPrefix=/app/fn-agent-browser`、`gatewaySocket=app.sock`、`allUsers=false`）。
- **运行时**：`cmd/main` 以包用户拉起 Node 桥接服务（`src/bridge/main.mjs`），Chrome for Testing 159、ego SDK、桥接层和网页全部随包；依赖 `nodejs_v22`。驱动跨轮状态目录设为 `$TRIM_PKGVAR/ego-state`（不写用户 home）。
- **统一网关接入**：桥接服务同时在 `$TRIM_APPDEST/app.sock` 提供 HTTP（去掉网关转发过来的 `/app/fn-agent-browser` 前缀）：
  - `GET /` 手机观察/接管页；
  - `GET /api/state` 空间、标签、接管状态、可授权用户；
  - `GET /api/space/:id/frame` CDP `Page.captureScreenshot`（JPEG）逐帧拉取；
  - `POST /api/space/:id/input` 在「用户接管」状态下转发点击、滚轮、文字（`Input.insertText`）、组合输入（`Input.imeSetComposition`）和特殊键（`Input.dispatchKeyEvent`）；
  - `POST /api/space/:id/hand-off` / `hand-back` 交接控制权；`activate-tab` 切标签；
  - `POST /api/authorized` 保存授权调用方 uid。
  - 所有 `/api/*` 要求网关注入的 `X-Trim-Isadmin` 为 true/1/yes，否则 403。
- **CLI 鉴权（SO_PEERCRED）**：对外 socket 由 `src/fpk/peercred-proxy.py` 监听，读取连接进程 uid 后带 `{"type":"peer","uid":N}` 转发到内部 socket；桥接服务按「包用户 / root / 已授权 uid」表决定是否接受，未授权直接回 `fatal` 并断开。授权表持久化在 `$TRIM_PKGVAR/state.json`，管理员可在页面「授权」面板勾选或填写 uid。当前已授权运行测试的系统用户。
- **手机页面（`web/index.html`）**：观察/接管分离（Agent 控制时只读，点「接管」后才能操作）；页面按 `visualViewport` 适配 iOS 键盘弹起（来自 0b 结论）；单指拖动＝滚轮滚动、点按＝点击、双指捏合＝1×–4× 本地缩放并在放大后单指拖动画面；隐藏输入框承接手机键盘和中文输入法（组合中显示预览，上屏后 `insertText`）；底部有回车、退格、Tab、Esc、方向键按钮；右上「授权」面板管理可调用 uid。

## 验证

- 自动化测试：`node --test test/` **55/55 通过**，新增：
  - `test/gateway.test.mjs`：真实桥接 + 临时网关端口，验证状态/画面拉取、未接管时输入被 409 拒绝、接管后点击+中文文字写入远端页面、交还后 Agent 读到值；验证无 `X-Trim-Isadmin` 时 API 403。
  - `test/bridge-peer-auth.test.mjs`：验证未授权 uid 被拒、授权 uid 可 ping、无身份声明的连接被拒；验证 peercred 代理注入真实 uid 并正确中继（修复了中继 `SHUT_RDWR` 导致数据丢失的问题）。
- 安装实测（以 `appcenter-cli` 远程安装并启动）：
  - 未授权时 `/usr/local/bin/fn-agent-browser nodejs` 返回 `caller uid <uid> is not authorized to drive the browser`，退出码 1；
  - 页面授权 984 后，安装版 CLI 正常创建空间、访问 Bing 并返回结果；
  - 网关 socket `app.sock` 返回页面 200、`api/state` 与 `frame` 正常；无管理员头时 API 403（网关 socket 本身 0660 仅包用户可连）。
- 本地（开发 TCP 网关 + 真实 Chrome）用浏览器自动化跑通完整页面流程：点「接管」→ 点页面输入框 → 点「键盘」→ 输入「你好UI」→ 交还；随后用 Agent CLI 读到远端输入框值为 `测试abZ测试你好UI`，滚轮事件使页面滚动 111px。

## 说明与待办

- 安装/重启时 `appcenter-cli start` 第一次偶尔返回 10500，但应用实际已拉起（`status` 为 running）；属 appcenter-cli 即时状态误报，后续以 `status` + socket 检查为准。
- 手机端 UI 尚未在真机飞牛 App 里验收；已准备 `demo-bing` 空间（Bing 首页）供接管测试：打开「Agent 浏览器」→ 接管 → 点搜索框 → 键盘 → 输入中文 → 交还。
- 桌面布局保持不变（接管不切换视口），与设计 5.4 一致；画面为轮询 JPEG（用户接管约 160ms 一帧、纯观察约 650ms 一帧）。
- 多 Profile 与远程 Agent 令牌留到阶段 3；届时再补换用户/换调用方的验证。
