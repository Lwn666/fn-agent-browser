# 小范围内测说明

版本：1.0.30（未签名本地包，手动安装）
定位：给 AI Agent 用的真实浏览器（跑在飞牛 NAS 上），人在飞牛 App 里观察与接管。

## 1. 内测范围与前提

- **网络**：仅局域网 / Tailscale / WireGuard 内使用。远程端口 18770 是明文 TCP，**不要**直接映射到公网；需要外网访问请走 SSH 隧道或 VPN（见 §5）。
- **参与者**：3–5 个可信的人。每人一个远程令牌，或由管理员在「本机授权」勾选 NAS 系统用户。
- **权限**：只有 fnOS 管理员能打开应用面板、创建/吊销令牌、改授权。
- **安装**：应用中心 → 手动安装 → `dist/fn-agent-browser-1.0.30.fpk`（依赖 `nodejs_v22` 会自动安装；包体 158MB，内含 Chrome for Testing 159，不联网下载）。

## 2. 开通步骤

1. 安装并启动「Agent 浏览器」，在飞牛 App 中打开。
2. 底部「更多」→「设置」：
   - **本机授权**：勾选允许运行 `fn-agent-browser` 命令的 NAS 用户（如 ClaudeCode）。
   - **远程令牌**：输入名称 → 创建 → 复制一次性显示的 `fnab_...` 令牌和接入命令。
   - **安全**：「允许访问本机回环地址」默认关闭，仅在 Agent 需要访问 NAS 本机服务时临时打开，用完关掉。
3. 把 `fn-agent-browser skill` 的输出发给 Agent 作为使用说明。

## 3. 给 Agent 的接入方式

本机（NAS 上的已授权用户）：

```bash
fn-agent-browser nodejs <<'JS'
const task = await createTaskSpace("查一下价格");
const page = task.page("p1");
await page.goto("https://example.com/");
console.log(await page.snapshot());
JS
```

远程（另一台机器，Node ≥18 可直接用单文件客户端）：

```bash
fn-agent-browser nodejs --remote <NAS-IP>:18770 --token fnab_xxxxxxxx <<'JS'
console.log(await listTaskSpaces());
JS
# 或：node remote-client.mjs --remote <NAS-IP>:18770 --token fnab_... < script.js
```

常用能力：`page.goto/click/fill/snapshot/screenshot/pdf/readableText`、`page.setViewport/resetViewport`、`page.cookies/storage`、`page.consoleLogs()`、`page.networkLog()`、`bridgeInfo()`、`--json`、`--repl`。完整列表见 `skill/SKILL.md`。

## 4. 真机验收清单（内测前由管理员在手机上过一遍）

- [ ] 安装后飞牛 App 打开应用，能正常看到顶部空间栏与底部 5 个按钮
- [ ] Agent 创建空间后画面实时出现，顶部显示「<Agent名> 控制中」，点「接管」后画面可操作
- [ ] 触屏：单指拖动滚动（有惯性）、轻点点击、双指缩放 1×–4×、放大后拖动
- [ ] 「鼠标」模式：小箭头随滑动移动，轻点点击，双指滚动
- [ ] 「键盘」：点页面输入框弹出手机键盘，中文输入法组合输入有预览条，回车/退格/方向键转发
- [ ] 「选字」拖动框选后弹出复制面板；「更多」里后退/前进/回顶/刷新/全屏可用
- [ ] 交还后 Agent 继续，接管期间 Agent 的调用被暂停并收到提示
- [ ] 横屏：上下栏自动隐藏、画面占满；顶部「工具栏」按钮可调出/收起；闲置自动隐藏
- [ ] 深浅色：跟随系统/飞牛 App 切换后界面自动变浅色/深色
- [ ] 多空间切换（顶部空间条）与多标签切换（标签条）
- [ ] 设置面板：本机授权、远程令牌（创建/吊销）、安全开关、操作日志、关于

## 5. 安全边界（D6）

- 18770 明文 TCP、无 TLS。**只在内网使用**；外网访问用 SSH 隧道（`ssh -L 18770:127.0.0.1:18770 nas`）或 Tailscale/WireGuard。
- 持有远程令牌的 Agent 可以在 NAS 上以 `fn-agent-browser` 用户身份运行任意 Node 脚本（受该用户文件权限与 Node 权限模型限制：读不到应用私有数据、Chrome Profile、`/etc/passwd`，不能起子进程），但**能访问 NAS 网络**。只把令牌发给可信的 Agent，不用时及时吊销。
- 远程令牌与浏览器共享同一个 Chrome Profile（登录态、Cookie）。**不要**把令牌发给不可信或互相隔离要求的 Agent（多 Profile 在后续版本提供）。
- 浏览器默认拦截回环地址、链路本地元数据地址与 `file://`/`chrome://`/`view-source:` 等本地协议；下载默认拒绝；上传/下载 API 明确报错。
- 截图/PDF 等文件：本机调用方写入 NAS 上 `shots/`；远程调用方默认返回 base64，显式 `path` 只能写自己的输出目录。
- 审计日志记录空间创建、接管/交还、令牌创建/吊销、授权/回环开关变更等操作。

## 6. 反馈方式

请附：版本号（应用「关于」或 `fn-agent-browser --version`）、手机型号与系统、操作步骤、期望/实际结果；涉及 Agent 的请附脚本片段与 `--json` 输出。
