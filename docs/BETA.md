# 小范围内测说明

候选版本为 1.2.50（基于已实测 1.2.49 与已合入 main `fd9099f` 含 PR #11 1.2.48 顺延升版，含打包权限归一化与测试打磨），尚待 NAS 复测与 1.2.47→1.2.50 升级验证；既有已验收生产包保留 1.2.47 历史口径。请记录提交、包类型和 SHA-256。桌面顶栏提供后退、前进、刷新和新建标签，手机可从更多菜单操作。
定位：可独立浏览、也可一键交给 AI Agent 的真实浏览器（跑在飞牛 NAS 上），人在飞牛 App 里观察、接管或暂停。

## 1. 内测范围与前提

- **网络**：远程端口默认只监听本机 `127.0.0.1`。需要从局域网其他机器用令牌接入时，在应用「设置 → 安全」打开「允许局域网其他设备访问远程端口（18770）」；它是明文 TCP，**不要**直接映射到公网；外网访问请走 SSH 隧道或 VPN（见 §5）。
- **参与者**：3–5 个可信的人。独立浏览无需令牌。接入 AI 时每人一个远程令牌（每个令牌在面板创建时新建独立浏览器环境），或由管理员在「授权」勾选 NAS 系统用户。
- **权限**：普通用户可打开应用独立浏览。只有 fnOS 管理员能创建/吊销令牌、改授权、管理浏览器环境。
- **安装**：应用中心 → 安装签名版 `dist/signed/fn-agent-browser-1.2.50-signed-local.fpk`（依赖 `nodejs_v22` 会自动安装；包体 158MB，内含 Chrome for Testing 159，不联网下载）。安装/升级向导会展示用户协议与隐私说明（生效日期 2026-12-30，待维护方确认），需同意后才能继续，处理目的变化时升级向导会重新确认、不同意则不安装/不升级；安装引导含用途、首次使用三步、默认安全设置与数据位置；卸载时会显示「卸载 Agent 浏览器」向导，可选择**保留数据（默认）**或**删除全部数据**（授权、令牌、登录态、日志、截图），共享目录 `应用文件/fn-agent-browser` 里的下载文件不受影响。
- **Agent 技能说明（skill）获取方式**：① 应用「更多 → 帮助」点「复制 Agent 技能说明」直接复制；② NAS 上已授权用户运行 `fn-agent-browser skill`（完整 SDK 参考加 `--sdk`）；③ 应用目录 `/vol1/@appcenter/fn-agent-browser/skill/SKILL.md`。MCP 方式不需要 skill 文本（工具带说明）。
- **验收**：逐项过 `docs/QA.md`（按 P0/P1/P2 分级，含步骤与预期结果），结果按 §9 表格反馈。

## 2. 开通步骤

1. 安装并启动「Agent 浏览器」，在飞牛 App 中打开。
2. 底部「更多」→「设置」：
   - **授权**：勾选允许运行 `fn-agent-browser` 命令的 NAS 用户（如你的管理员账号）。
   - **令牌**：输入名称 → 创建 → 复制一次性显示的 `fnab_...` 令牌和接入命令。面板创建的新令牌会新建独立浏览器环境（看不到本机默认环境的登录态）；令牌页会显示绑定的环境。仅当通过 API 将多个令牌绑定到同一 `profileId` 时才共享该环境的 Cookie/登录态，此时令牌页标记「共享」。
   - **安全**：
     - 「允许局域网其他设备访问远程端口（18770）」：默认关闭（仅本机）；要从另一台电脑连远程 Agent 时打开。
     - 「允许访问本机回环地址」默认关闭，仅在 Agent 需要访问 NAS 本机服务时临时打开，用完关掉。
     - 「允许 Agent 下载/上传文件」默认关闭；下载目录可用「选择文件夹授权…」调用飞牛官方目录选择器授权文件夹并一键设为下载目录（旧版飞牛 App 会自动打开网页版授权页）。
     - 「浏览器环境」：可新建/删除独立环境，本机 Agent 可用 `createTaskSpace("名称", { profileId })` 指定。
     - 「MCP 服务」：默认关闭；打开后 Claude Code / Codex / Cursor 等 MCP 客户端可用 `POST /mcp`（端口 18771，Bearer 令牌）调用类型化工具（snapshot/goto/click/fill/screenshot…）；敏感工具（evaluate/cdp/Cookie/Storage/route/视口/PDF）需单独打开。详见 `docs/6-mcp.md`。
3. 把技能说明发给 Agent：帮助页「复制 Agent 技能说明」，或 NAS 上 `fn-agent-browser skill`（需先在本机授权勾选该用户）。
4. 接 MCP 客户端（Claude Code / Codex / Cursor 等）：帮助页「MCP 快速接入」里有现成命令与配置，创建令牌后面板也会给出含令牌的 MCP 配置；详见 `docs/6-mcp.md`。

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

远程（另一台机器，Node ≥18 可直接用单文件客户端；先在设置→安全打开「允许局域网访问远程端口」）：

```bash
fn-agent-browser nodejs --remote <NAS-IP>:18770 --token fnab_xxxxxxxx <<'JS'
console.log(await listTaskSpaces());
JS
# 或：node remote-client.mjs --remote <NAS-IP>:18770 --token fnab_... < script.js
```

常用能力：`page.goto/click/fill/snapshot/screenshot/pdf/readableText`、`page.setViewport/resetViewport`、`page.setUserAgent/getUserAgent/resetUserAgent`（按空间联动视口/触控）、`page.cookies/storage`、`page.consoleLogs()`、`page.networkLog()`、`page.route()/unroute()`、`page.goBack()/goForward()`、`profiles()`、`createTaskSpace(name, { profileId })`、`bridgeInfo()`、`--json`、`--repl`。完整列表见 `skill/SKILL.md`。

## 4. 真机验收清单（内测前由管理员在手机上过一遍）

- [ ] 安装后飞牛 App 打开应用，图标为方案 A（深蓝渐变地球轨道与星芒），顶部空间栏与底部 5 个按钮正常
- [ ] Agent 创建空间后画面实时出现，顶部状态徽标显示「Agent 操作中」（控制方名称在徽标提示中），点「接管」后画面可操作
- [ ] 触屏：单指拖动滚动（有惯性）、轻点点击、双指缩放 1×–4×、放大后拖动
- [ ] 「指针」模式：小箭头随滑动移动，轻点点击，双指滚动
- [ ] 「键盘」：点页面输入框弹出手机键盘，中文输入法组合输入有预览条（顶部居中），回车/退格/方向键转发；未聚焦时点「键盘」自动聚焦首个可见输入框；点非输入区域自动收起；假焦点再点一次可重试；旋转后光标重新居中；双指滚动末段补齐
- [ ] 「选字」拖动框选后弹出复制面板；「更多」里后退/前进/回顶/刷新/全屏/UA 切换可用
- [ ] 设置 → 安全 → User-Agent / 视口切换（当前空间）：选「移动端 · iPhone Safari（390×844）」应用后，Agent 打开页面 navigator.userAgent 含 iPhone、视口 390×844 且触控可用；切回默认后恢复；其他空间不受影响
- [ ] 交还后 Agent 继续，接管期间 Agent 的调用被暂停并收到提示
- [ ] 横屏：上下栏自动隐藏、画面占满；顶部「工具栏」按钮可调出/收起；闲置自动隐藏
- [ ] 深浅色：跟随系统/飞牛 App 切换后界面自动变浅色/深色
- [ ] 多空间切换（顶部空间条）与多标签切换（标签条）
- [ ] 设置面板：授权、令牌（创建/吊销、显示绑定浏览器环境、含令牌的 MCP 配置一键复制）、安全开关（回环、接管/Agent 上传下载、局域网远程、浏览器环境管理、目录授权、MCP 服务）、资源、日志、关于
- [ ] 帮助页：脚本接入命令 + 「MCP 快速接入」段（状态、一键启用、HTTP/stdio 命令与配置复制）+「阅读完整说明/阅读隐私说明/用户协议」（/api/docs 路由）
- [ ] MCP：启用后 18771 仅本机监听，`tools/list` 默认 20 个工具，敏感工具默认不出现；`create_task_space → goto → snapshot → screenshot` 通过 MCP 可用
- [ ] 下载目录：「选择文件夹授权…」能打开飞牛目录选择器并设为下载目录（旧版 App 打开网页版授权页）
- [ ] UI v1 视觉验收（桌面 + 手机、深色 + 浅色各过一遍并截图）：胶囊标签不溢出且当前标签可辨；毛玻璃底栏（桌面居中底栏 / 手机浮动操作条）不遮挡画面、文字可读；首页九宫格磁贴对齐、长名称截断、管理与添加入口可达；双卡文件管理（上传卡 / 下载卡）不重叠、进度与开关可点
- [ ] 同意向导：新装与升级均需同意用户协议与隐私说明；不同意则不安装/不升级，旧版与数据不受破坏
- [ ] 收藏快捷入口：点星标后加载完成前点其他 library tab，编辑器仍为「添加收藏」且保存进收藏夹

## 5. 安全边界（D6 / S2 / S3）

- **超时**：一轮脚本默认最长 10 分钟（`FNAB_ROUND_TIMEOUT`）；`page.cdp`/`page.goto` 按调用方传入的 `timeout` 等待；桥接抓帧/冻结页 snapshot 默认 30 秒超时；CLI/remote-client 默认等 11 分钟（超时返回 `FNAB_CLI_TIMEOUT`）。可用 `FNAB_ROUND_TIMEOUT_MS`、`FNAB_CDP_TIMEOUT_MS`、`FNAB_EGO_CALL_TIMEOUT_MS`、`FNAB_CLI_TIMEOUT_MS` 调整（0 关闭）。
- **接管期间**：Agent 的写操作（含 `setRoute`/`clearRoutes`/`claimTaskSpace`/`takeOverTaskSpace`）返回 `EGO_TASK_SPACE_USER_IN_CONTROL`；接管前安装的 `page.route` 在接管期间暂停生效，手机刷新看到真实服务器内容，交还后恢复。

- 远程端口（18770）默认只绑定 `127.0.0.1`；在「设置 → 安全」打开「允许局域网访问远程端口」后才会监听 `0.0.0.0`（明文 TCP、无 TLS，可随时关回）。**只在内网使用**；外网访问用 SSH 隧道（`ssh -L 18770:127.0.0.1:18770 nas`）或 Tailscale/WireGuard。
- 持有远程令牌的 Agent 可以在 NAS 上运行 Node 脚本，但宿主进程运行在独立的用户+网络命名空间里（`unshare -rn`）并受 Node 权限模型限制：**不能直连网络**（访问网页只能通过策略受控的浏览器）、读不到应用私有数据（`state.json`/`audit.log`）、Chrome Profile 与 `/etc/passwd`、不能起子进程。仍只把令牌发给可信的 Agent，不用时及时吊销。
- **已知边界（1.2.50）**：回环拦截在 Node 侧与 Chrome 侧各自解析 DNS，理论上仍受 DNS rebinding（同一域名先后解析到公网/127.0.0.1）影响；浏览器新 iframe/popup 在 `Fetch.enable` 生效前存在极短的初始请求竞态，字面量 `file://`/`127.*` 仍由 `Network.setBlockedURLs` 拦截。远程宿主的网络隔离依赖内核允许 `unshare -rn`；不可用时会在日志与 `bridgeInfo().networkIsolated` / 设置页给出降级提示。远程宿主运行在独立用户+网络命名空间与 Node 权限模型下，但不能读取宿主机文件系统、不能起子进程；文件型 Unix socket 不受 unshare/--permission 限制，因此 `TRIM_API_TOKEN` 等敏感环境变量已在 1.2.31 从宿主/Chrome/MCP 环境中剔除。
- 面板创建的每个远程令牌都会新建独立浏览器环境（独立 user-data-dir 与 Chrome 进程），看不到默认环境的登录态；仅当通过 API 将多个令牌绑定到同一已有 `profileId` 时才共享该环境的 Cookie/登录态（令牌页会标记「共享」）。本机也可在「安全 → 浏览器环境」新建多个环境，用 `createTaskSpace(name, { profileId })` 指定。
- 浏览器默认拦截回环地址、链路本地元数据地址与 `file://`/`chrome://`/`view-source:` 等本地协议；下载/上传默认拒绝，由管理员开关控制。
- 截图/PDF 等文件：本机调用方写入 NAS 上 `shots/`；远程调用方默认返回 base64，显式 `path` 只能写自己的输出目录。
- 审计日志记录空间创建、接管/交还、令牌创建/吊销、授权/回环/文件/远程局域网/Profile 变更等操作。

## 6. 内测 QA 清单（也单独见 `docs/QA.md`）

### 0. 环境与安装（P0）

| 编号 | 步骤 | 预期 |
|---|---|---|
| QA-001 | 应用中心 → 安装 `fn-agent-browser-1.2.50-signed-local.fpk`，等待依赖 `nodejs_v22` 自动安装完成 | 安装成功；应用「关于」显示版本 1.2.50 |
| QA-002 | 点「启动」并打开应用（飞牛 App 或桌面网页） | 管理员见「开始独立浏览」与三步 AI 引导；普通用户自动进入或一键开启独立浏览 |
| QA-003 | 看桌面/启动器图标 | 方案 A：深蓝渐变地球轨道与星芒 |
| QA-004 | `fn-agent-browser --version`（NAS 终端，已授权用户） | 输出 `1.2.50` |
| QA-005 | 应用中心停止再启动应用 | 正常恢复；设置（令牌、开关、浏览器环境）保留 |

### 1. 首次开通（P0）

| 编号 | 步骤 | 预期 |
|---|---|---|
| QA-010 | 设置 → 授权：勾选一个 NAS 用户 → 保存授权 | 该用户可运行 `fn-agent-browser nodejs`；未勾选用户运行被拒并提示未授权 |
| QA-011 | 设置 → 令牌：输入名称 → 创建 | 只显示一次 `fnab_...` 令牌 + 脚本接入命令 + **MCP 快速接入**（HTTP 命令 / JSON 配置 / stdio 命令 / Codex 配置）四个复制按钮 |
| QA-012 | 复制令牌后点「吊销」 | 该令牌立刻失效（远程连接返回 invalid or revoked token） |
| QA-013 | 帮助页（「更多」→ 帮助） | 看到「MCP 快速接入」段：状态行、HTTP/stdio 命令与复制按钮；未启用时显示「立即启用」 |
| QA-014 | 帮助页点「立即启用」 | toast「MCP 服务已启用」，状态变为已启用，显示监听地址与端口 18771 |

### 2. 本机 Agent 接入（P0）

| 编号 | 步骤 | 预期 |
|---|---|---|
| QA-020 | 运行 `fn-agent-browser nodejs <<'JS'` 建空间 → `goto https://example.com/` → `snapshot` | 返回标题 Example Domain、快照文本；观察页出现空间与页面画面 |
| QA-021 | `fn-agent-browser nodejs --json -e 'console.log(1+1)'` | 输出单个 JSON 文档：`ok:true`、`stdout` 含 `2`、`durationMs` 等 |
| QA-022 | `fn-agent-browser nodejs --repl --json`，逐行输入两条脚本，再输入 `.exit` | 每行输出一个 JSON 文档；`.exit` 后进程立即退出 |
| QA-023 | `fn-agent-browser token list` | 列出令牌（含创建时间/最近使用），不含令牌明文 |

### 3. 远程 Agent 接入（P1）

| 编号 | 步骤 | 预期 |
|---|---|---|
| QA-030 | 设置 → 安全：「允许局域网其他设备访问远程端口（18770）」默认关闭；从另一台电脑连 18770 | 连接被拒（仅本机监听） |
| QA-031 | 打开该开关；从另一台电脑用令牌连接 `--remote <NAS>:18770 --token fnab_...` | 连接成功；`listTaskSpaces()` 返回自己的空间 |
| QA-032 | 远程调用 `createTaskSpace("测试")`，再 `page.goto` / `snapshot` / `screenshot` | 正常工作；截图默认返回 base64 |
| QA-033 | 远程脚本里 `fetch("http://1.1.1.1/")`、读 `state.json`、`child_process.execSync` | 网络失败（断网沙箱）、`ERR_ACCESS_DENIED`、起子进程被拒 |
| QA-034 | 两个不同令牌各自建空间 | 互相看不到对方空间；面板创建时各自绑定独立浏览器环境（在「设置 → 令牌」页的令牌行可核对绑定环境；仅通过 API 将多个令牌绑定到同一 profileId 时显示共享标记） |
| QA-035 | 测试完关闭「允许局域网访问远程端口」 | 端口立即回到仅本机；已建立的连接断开 |

### 4. 多 Profile 与登录态隔离（P1）

| 编号 | 步骤 | 预期 |
|---|---|---|
| QA-040 | 设置 → 安全 → 浏览器环境：新建「Work」 | 列表出现 Work（非默认，可删除） |
| QA-041 | 本机脚本：默认 Profile 里在某站点登录/设 cookie；用 `createTaskSpace("x",{profileId:"<Work id>"})` 打开同一站点 | 新 Profile 看不到默认 Profile 的 Cookie/登录态 |
| QA-042 | 远程令牌打开站点 | 看不到默认 Profile 的登录态 |
| QA-043 | 删除一个未使用的 Profile | 删除成功；仍被空间占用的 Profile 删除时提示先关闭空间 |

### 5. 手机端观察 / 接管 UI（P0/P1）

| 编号 | 步骤 | 预期 |
|---|---|---|
| QA-050 | 观察模式：Agent 打开页面 | 画面实时更新；顶部空间选择显示空间名，状态徽标显示「Agent 操作中」（控制方名称在徽标提示中）；观察模式下点画面不操作页面 |
| QA-051 | 点「接管」 | 顶部徽标变为「你已接管」（桌面宽屏附「 · Agent 暂停」，提示中显示「已暂停调用 · 控制方」），只保留唯一「交还」按钮；Agent 的调用被暂停并收到提示（stderr） |
| QA-052 | 触屏：单指拖动滚动、轻点点击、双指缩放 1×–4×、放大后单指拖动 | 滚动有惯性；点击不失效；缩放以两指中点为锚点；不越界 |
| QA-053 | 「指针」模式：滑动移动小箭头，轻点点击，双指滚动 | 箭头跟随、点击生效、页面滚动 |
| QA-054 | 「键盘」：点页面输入框 / 未聚焦时点「键盘」 | 弹出手机键盘；中文输入法组合预览在顶部居中；回车/退格/方向键转发；默认聚焦首个可见输入框；点非输入区自动收起；假焦点重试；旋转后光标重居中；双指滚动末段补齐 |
| QA-055 | 「选字」：在页面上拖动框选 → 复制 | 弹出复制面板；可复制选中文字 |
| QA-056 | 「更多」：后退 / 前进 / 回顶 / 刷新 / 全屏 | 均生效；全屏失败时进入沉浸模式，可退出 |
| QA-057 | 点「交还」 | Agent 继续执行；Agent 不再收到暂停提示 |
| QA-058 | 横屏：旋转手机 | 上下栏自动隐藏、画面占满；顶部半透明「工具栏」按钮可调出/收起；闲置约 4.5 秒自动隐藏；点画面始终转发给页面 |
| QA-059 | 深浅色：切换系统/飞牛 App 深色/浅色 | 界面跟随切换；浅色下文字对比度足够 |
| QA-060 | 多空间/多标签切换 | 顶部空间条与标签条可切换，画面随之切换 |
| QA-061 | 设置面板各页：授权 / 令牌 / 安全 / 资源 / 日志 / 关于 | 内容完整；操作日志显示本地时间、Agent 名与空间名 |

### 6. 安全开关与文件（P1）

| 编号 | 步骤 | 预期 |
|---|---|---|
| QA-070 | 「允许浏览器访问本机回环地址」默认关闭；脚本 `goto http://127.0.0.1:5000/` | 被拦截（loopback 策略） |
| QA-071 | 打开回环开关再试 | 可访问；用完关掉后恢复拦截 |
| QA-072 | `goto file:///etc/passwd` | 始终被拦截（不受回环开关影响） |
| QA-073 | 「允许 Agent 下载」默认关闭：`page.waitForEvent("download")` | 报 `EGO_NOT_SUPPORTED` |
| QA-074 | 打开下载；设置下载目录：点「选择文件夹授权…」 | 飞牛宿主内打开官方目录选择器；选完后该文件夹出现在授权列表并可「设为下载目录」；旧版 App 自动打开网页版授权页并回调 |
| QA-075 | 下载一个文件（`page.waitForEvent("download")`） | 文件落在设定的下载目录（默认「应用文件/fn-agent-browser」，飞牛「文件」里可见） |
| QA-076 | 授权列表点「移除」 | 该文件夹从列表消失；若为当前下载目录则恢复默认目录 |
| QA-077 | 「允许 Agent 上传」默认关闭：`page.setInputFiles` | 报 `EGO_NOT_SUPPORTED`；打开后本机可用、远程只能上传自己目录里的文件 |

### 7. MCP 接入（P1）

| 编号 | 步骤 | 预期 |
|---|---|---|
| QA-080 | 设置 → 安全 → MCP 服务：默认关闭、端口 18771、仅本机 | 默认状态正确；关闭时 18771 未监听 |
| QA-081 | 打开「启用 MCP 服务」 | 18771 监听 127.0.0.1；`curl http://127.0.0.1:18771/health` 返回 `{"ok":true,...}` |
| QA-082 | HTTP：`curl -X POST -H "Authorization: Bearer <令牌>" -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' http://127.0.0.1:18771/mcp` | 返回 20 个工具（不含 evaluate/cdp/cookie/storage/route/pdf/viewport） |
| QA-083 | HTTP 无令牌 / 错误令牌 / 错误 Origin | 分别 401 / 401 / 403 |
| QA-084 | 打开「允许敏感工具」后重新 `tools/list` | 工具数变为 31（默认 20 个基础上增加 11 个敏感工具，出现 evaluate、cdp、set_cookie、pdf 等） |
| QA-085 | Claude Code：按帮助页的 `claude mcp add --transport http ...` 添加后，在客户端里调用 `create_task_space → goto → snapshot → screenshot` | 全链路成功；screenshot 以图片显示；观察页同步显示画面 |
| QA-086 | stdio：`node fnab-mcp.mjs --stdio --remote <NAS>:18770 --token <令牌>`（或 Codex 配置） | initialize / tools/list / tools/call 正常 |
| QA-087 | 接管中点 MCP 工具 | 返回 `EGO_TASK_SPACE_USER_IN_CONTROL`；`wait_for_agent_control` 在交还后返回成功 |
| QA-088 | 吊销该令牌后再调 MCP | HTTP 返回 401；stdio 连接被拒（invalid or revoked token） |
| QA-089 | 关闭「启用 MCP 服务」 | 18771 立即停止监听 |

### 8. 稳定性与恢复（P2）

| 编号 | 步骤 | 预期 |
|---|---|---|
| QA-090 | 强制杀掉应用自己的 Chrome 进程（`pkill -f user-data-dir=.*chrome-profile` 仅限测试环境） | 桥接自动拉起 Chrome；新调用可建空间继续用；旧空间标签清空 |
| QA-091 | 同一调用方连续发 20 次简单脚本 | 全部成功、耗时稳定（无累积变慢） |
| QA-092 | 两个令牌同时操作不同空间 | 互不阻塞、画面各自正确（不串画面） |
| QA-093 | 应用重启后查看任务空间/Profile/令牌 | 令牌、设置、Profile 保留；任务空间按设计清空（新会话重新创建） |

### 9. 结果记录表

| 编号 | 结果（通过/失败/跳过） | 现象 / 截图 / 备注 |
|---|---|---|
| QA-001 | | |
| QA-002 | | |
| … | | |

反馈请附：版本号、设备与系统、编号、步骤、期望/实际结果、截图或 `--json` 输出。

---

## 7. 反馈方式

请附：版本号（应用「关于」或 `fn-agent-browser --version`）、手机型号与系统、操作步骤、期望/实际结果；涉及 Agent 的请附脚本片段与 `--json` 输出。

---
