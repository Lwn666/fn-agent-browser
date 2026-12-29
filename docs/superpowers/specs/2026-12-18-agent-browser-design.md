# 飞牛 Agent 浏览器：设计文档

日期：2026-12-18
状态：待用户确认
位置：本仓库 `docs/superpowers/specs/`（私有）

> **历史设计稿（2026-12-18）**：本文记录第一版设计；后续版本已实现多项当时“非目标”（多标签页管理界面、受管理员开关控制的下载/上传、多浏览器环境、MCP 等），并扩大了接口。仅作历史设计参考，当前行为以 `README.md`、`skill/SKILL.md` 与 `docs/BETA.md` 为准。

## 1. 意图

给跑在 NAS 上、或能连到 NAS 的 AI Agent 一个真实浏览器：带持久登录态，能访问只有 NAS 够得着的网页。人随时能在飞牛 App 里看到 Agent 在干什么，碰到登录、验证码时接手。

### 为什么

Agent 做网页任务时，缺的不是「能打开网页」，而是三样东西：

- **登录态**：用户在某个网站已经登录，Agent 不必重新登录。
- **网络位置**：内网管理页、`.local` 设备、NAS 所在网络的出口，只有 NAS 够得着。
- **人的介入**：登录、验证码、付款确认这些环节需要人接手，而且是在手机上。

### 成功标准

第一版要同时满足：

1. Agent 在一个真实网站上完成一个多步任务（打开、读取页面、点击、填表），全程不需要人操作。
2. 人在飞牛 App 里能看到 Agent 当前所在的页面。
3. 人能在手机上接管，输入中文后交还，Agent 从原处接着跑。

## 2. 目标、非目标、反目标

### 目标

- Agent 通过 `fn-agent-browser` 命令行驱动浏览器，接口和用法与 ego-lite 一致。
- 每个 Agent 任务有独立的工作区（Space），互不干扰。
- 浏览器 Profile 持久化在 NAS 上，Cookie 和登录态跨任务保留。
- 手机端：观察、接管、交还；接管时支持触屏和手机输入法。
- 接入飞牛统一网关，FN Connect 外网可用，不暴露独立端口给手机端。

### 非目标（第一版不做）

- 不做日常手机浏览器（刷视频、阅读、书签）。
- 不做扩展、下载、文件上传、摄像头/麦克风、DRM 视频。
- 不做 ARM 版本。
- 不做多标签页管理界面。
- 不做由人自己创建、Agent 来认领的空间。
- 不绕过网站的反自动化检测。

### 反目标（做出来也算失败）

- Agent 在人不知情的情况下使用人的登录态。
- 以 root 运行长期服务。
- 存在不经鉴权就能驱动浏览器的入口。
- 手机端把延迟隐藏起来，让人误以为是原生浏览器。

## 3. 约束

### 已核实的事实

| 项 | 事实 |
|---|---|
| 本机 | fnOS v1.2.1202，x86_64，4 核 15G，137G 可用 |
| 权限 | 以普通系统用户（非 root）登录，无 sudo；`appcenter-cli` 不可用 |
| 打包 | `fnpack` 1.3.3，支持 `fnpack build --nosign`（仅本地调试） |
| 安装 | 每一版都要用户在「应用中心 → 手动安装」上传 |
| 上架 | 需要开发者中心账号和证书签名；第一版不上架 |
| Node | 飞牛 `nodejs_v22` 应用是 v22.23.5，满足 ego-lite 驱动要求的 ≥22 |
| Chromium | 官方 Chrome for Testing headless shell 159.0.8154.112，下载地址可达，约 128M 下载 / 300M 安装 |
| 现有应用 | `fn-browser`（MIT，自带 Chromium 136 headless shell，手机远程浏览器）；`fygo-browser`（自带 Chromium 157，X 桌面 + VNC） |

### 飞牛平台规则（来自官方开发文档）

- 应用以包用户运行；长期服务用 root 的不能上架。
- 统一网关：入口声明 `gatewayPrefix` + `gatewaySocket`，服务监听 `target/app.sock`；网关校验登录后转发，并附 `X-Trim-Userid`、`X-Trim-Isadmin`、`X-Trim-Username`；支持 WebSocket。
- 文档提到「公开回调路径应保持窄而明确」，但没有说明在入口配置里怎么声明未鉴权路径。
- `usr-local-linker` 可以把应用的可执行文件链接到 `/usr/local/bin/`，供其他用户和其他程序使用。
- 要用前端 JS SDK 须在 manifest 声明 `micro_app=true`；飞牛 App 内嵌页里 `isWeb` 为 false，主题/语言变化监听不可用。
- `feature.app` 可配置飞牛 App 的 WebUI 容器（导航栏、状态栏、方向、`desktopMode`），需飞牛 App 1.36.0+。
- 生命周期脚本失败时把用户能看懂的原因写进 `TRIM_TEMP_LOGFILE` 再非零退出。
- 用 `TRIM_APPDEST`、`TRIM_PKGVAR` 等环境变量定位目录，不硬编码路径。

### ego-lite 的事实

- 仓库：`citrolabs/ego-lite`，MIT。开源的是驱动层（Node 写的 CDP 驱动，约 2.4 万行 TypeScript，39 个测试文件），**浏览器本体闭源，只有 macOS 和 Windows**。
- 驱动只通过 `globalThis.ego` 这组绑定与浏览器通信，`docs/native-bindings-api.md` 有 905 行规格；源码中实际调用的方法约 18 个。
- 驱动支持 `--sdk-path` 加载外部构建包，测试里有 `FakeEgo` 替身。
- 端到端测试通过 `EGO_BROWSER_REAL_E2E_CLI` 指定命令行程序，调用 `ego-browser nodejs --sdk-path <包>` 并从标准输入读脚本，**共 92 个用例**。
- **驱动把跨调用的状态按父进程号索引**：`runtimeInstanceId()` 返回 `browser-host:<父进程号>`（`src/page-ledger.ts:110`），状态文件名里带这个标识；标识对不上时旧状态被当作别人的，直接丢弃。ego lite 自己也是让所有调用共用一个常驻 Node 进程。
- 驱动跨调用的状态存在磁盘上（默认 `~/.ego-browser/state`，可用 `EGO_BROWSER_STATE_DIR` 改）。
- 空间编号在每个浏览器实例里都从 1 重新开始（`src/page-ledger.ts` 注释）。
- 页面快照 `ego.snapshot()` 返回带 `backendNodeId`、跨 iframe 的 `frameId`、角色、名称、稳定定位符的结构化文本；其文档写明跨渲染进程重复节点 ID 的元数据必须由浏览器原生提供。
- 驱动会用 `ego.snapshot({ maxResultLength: 1 })` 探测控制权，所以 `maxResultLength` 必须实现。
- 驱动会发送私有指令 `egoAutomated.enable` 来规避自动化检测；标准 Chromium 不认识，只能让它失败后静默降级。
- 契约规定：空间交到人手里后，改变浏览器状态的调用返回 `EGO_TASK_SPACE_USER_IN_CONTROL`，驱动把它当作硬停止。

### 我无法在本机验证的事

- 飞牛 App 的 WebView 对多点触控、主动拉起键盘、输入法组合过程的支持程度。需要用户的手机实测。
- 标准 headless shell 159 在包用户下能否启用沙箱（用户命名空间是否可用）。不能则要 `--no-sandbox`，这意味着不受信任的网页内容以包用户身份无沙箱运行。
- Chromium 159 访问内网地址时是否弹「本地网络访问」授权（实现者提出，我未核实）。
- 桥接层能通过 92 个端到端用例中的多少。
- 统一网关怎么声明不需要登录的路径（远程 Agent 接入要用）。

## 4. 方案对比

### A. 实现 `ego` 绑定，原样复用 ego-lite 驱动（用户已选定）

自己写一个桥接层接到无头 Chromium 上，实现 `globalThis.ego` 约 18 个方法，随包发一个命令行程序，Agent 的用法与 ego-lite 一致。

- 优点：「在真实网站上能跑通」交给一套已验证的驱动；验收标准现成（它的端到端测试）。
- 代价：要实现并维护绑定层；快照质量不如定制内核；依赖上游演进（需锁定版本）；需要 Node 22 运行时。

### B. 自己写一套 Agent 接口

只借鉴思路，快照、元素定位、iframe 会话、弹窗、文件选择全部自己实现。

- 优点：不依赖上游，体积小。
- 代价：等于把人家两万多行踩坑代码重写一遍，真实网站上最容易在这里翻车。

### C. 只做手机浏览器

回到更早的路线。已被用户否掉。

## 5. 设计

### 5.1 组成

```
NAS 宿主机上的 Agent                       远程 Agent
  │ fn-agent-browser nodejs <<'JS'           │ fn-agent-browser --remote <地址> --token <令牌>
  │ Unix Socket，内核提供进程身份              │ TCP，应用自己的令牌
  ▼                                           ▼
桥接服务 bridge（Node 22，包用户，常驻）
  ├── 调用方身份 → 授权表（身份 → Profile）
  ├── 每个调用方一个常驻 Node 宿主进程（跑 ego-lite 驱动，父进程号稳定）
  ├── Space / 交接状态 / 操作日志
  └── Chromium headless shell 159（包用户）
        ▲
        │ app.sock（统一网关，HTTP + WebSocket）
        ▼
飞牛 App / 桌面网页（观察、接管、交还）
```

### 5.2 各部分

**`fn-agent-browser` 命令行程序（薄客户端）**

- `nodejs [--sdk-path <文件>]`：把标准输入里的脚本送给桥接服务，桥接服务转给它为这个调用方启动的宿主进程执行；把输出和退出码原样送回。
- `skill`：输出使用指南（见下）。
- `help`：列出子命令。
- 通过 `usr-local-linker` 链接到 `/usr/local/bin/`，让宿主机上任何系统用户都能调用。

**Node 宿主进程**

- 由桥接服务启动并持有，这样父进程号在整个桥接服务生命周期内稳定，驱动的跨轮状态（页面标签、引用、轮次状态）才不会丢。
- 每个调用方身份一个，互不共享内存；不随空闲回收（见 5.5）。
- 加载随包发的驱动包（ego-lite 锁定提交构建的单文件包，只依赖 acorn）。

**桥接服务 bridge**

- 以包用户常驻，监听三处：
  - Agent 用的 Unix Socket：靠 `SO_PEERCRED` 取调用方 uid 判断身份，不接受自报身份。
  - 远程 Agent 用的 TCP 端口：应用自己的令牌鉴权。
  - `target/app.sock`：给统一网关用，读取 `X-Trim-*` 头判断飞牛用户。
- 管理 Chromium 进程、CDP 会话、Profile 目录、Space、交接状态、操作日志。
- 映射关系（待 0a 验证）：**Profile = 一个 Chromium 用户数据目录；Space = 该目录里的一个窗口**，同一 Profile 的 Space 共享 Cookie，Space 之间标签页隔离。

**手机 / 桌面网页**

- 观察模式：只读显示某个 Space 的画面。
- 接管模式：人操作该 Space，Agent 的调用被拒绝。
- 交还：Agent 恢复控制。
- 画面和键盘部分基于 `fn-browser` 的开源代码（MIT，从其公开仓库取，保留许可声明），补上真触屏事件。

**fpk 打包**

- `manifest`：`install_dep_apps=nodejs_v22`，`micro_app=true`，`checkport=false`，平台 `x86`。
- `config/privilege`：`run-as=package`。
- `config/resource`：只声明实际用到的能力；`usr-local-linker` 暴露命令行程序。
- `app/ui/config`：`iframe` 入口 + `gatewayPrefix` + `gatewaySocket`，`allUsers=false` + `control.accessPerm=readonly`（仅管理员可见），配 `feature.app`。
- `cmd/*`：启停、升级、卸载；失败写 `TRIM_TEMP_LOGFILE`。

### 5.3 隔离与鉴权

- **授权**：管理员在界面上把「某个调用方身份」授权到「某个 Profile」。本机身份是系统 uid；远程身份是管理员签发的令牌（只存哈希）。
- **空间隔离由桥接层强制**，不靠约定：每个调用方只能看到、认领、操作自己的 Space；`listTabs` 只返回已选 Space 里的标签页；原始 CDP 指令里凡是指向具体标签页或影响整个浏览器的（`Target.*`、`Browser.*`），桥接层都要检查目标是否属于已选 Space，不属于就拒绝。
- **第一版不做人创建的空间**：`claim` / `complete` 只是交接记账，不存在「人建的空间等 Agent 来认领」这种状态。
- **Agent 能读到它所驱动 Profile 的 Cookie**，这是「复用登录态」的固有代价。授权界面和使用说明要明说。

### 5.4 接管

- 人接管后，桥接层按契约对 Agent 的调用返回 `EGO_TASK_SPACE_USER_IN_CONTROL`，不挂起等待。驱动会把它当作硬停止，Agent 停下来等用户发话。
- **接管期间保持桌面布局**（用户已选定）：页面不变，Agent 交还后元素引用和坐标不漂移。手机上用双指缩放（1×–4×）和单指拖动来看。
- 权限请求：能拒绝的直接拒绝（通知、定位、摄像头、麦克风、剪贴板等），不因此把控制权交给人。设备选择器（USB、蓝牙、串口、HID）无法在手机上呈现，转交人并提示不支持。
- 待接管或刚交还的空间存在时，不做空闲回收。

### 5.5 我做的决定（用户可推翻）

| 决定 | 理由 |
|---|---|
| 应用名 `fn-agent-browser`，网关前缀 `/app/fn-agent-browser` | 避免和现有 `fn-browser`、`fygo-browser` 冲突 |
| 自备官方 headless shell 159 | 用户已选定；和现有两个应用解耦 |
| 锁定 ego-lite 的提交版本，驱动包随 fpk 分发，保留 MIT 许可；必要时在锁定版本上打少量补丁并逐条记录 | 可复现；不依赖上游构建服务 |
| 宿主进程由桥接服务启动并持有，不随空闲回收 | 驱动的跨轮状态按父进程号索引；回收一次就丢一次页面标签和引用 |
| 空间编号用磁盘上的递增计数器，永不复用 | 编号在浏览器重启后从头开始，复用会把旧状态接到错误的空间上 |
| Chromium 空闲 30 分钟停止；停止后 Cookie 保留，空间、标签页、页面标签不保留，Agent 需要重建空间 | 内存有限；重建成本低 |
| 第一版仅管理员可见 | 浏览器能看到内网，权限敏感 |
| 默认拒绝下载 | 避免文件落到 NAS 上不受控的位置 |
| 默认屏蔽本机回环地址（127.0.0.0/8、::1）和链路本地元数据地址（169.254.169.254）；管理员可按 Profile 打开 | 本机回环上有数据库、缓存等非 HTTP 服务 |
| 子树快照在桥接层实现 | 驱动在调用前已把根节点解析成节点编号加框架编号，桥接层过滤即可；使用指南让 Agent 靠它在 iframe 里操作 |
| 使用指南发修正版：去掉下载和上传，改正安装说明为飞牛环境 | 原版指南假设 macOS / Windows，且介绍了非目标功能 |
| 鉴权从第一个可安装的 fpk 起就做；0a 和阶段 1 以开发进程方式跑在普通系统用户下，不需要安装 | 不让 NAS 上出现任何无鉴权的入口 |
| 远程 Agent：先做应用自己的令牌 + 独立端口（局域网或 Tailscale 可达），统一网关上的免登录路径留作待核实项 | 网关默认校验登录，文档没写怎么声明免登录路径 |
| 输入法：本地隐藏输入框接管手机键盘，把文字和组合状态转发到远程页面 | 远程页面的输入框不在手机上，只能转发；`fn-browser` 现有实现只转发最终文字，中文组合要重做 |

### 5.6 已知风险

1. **快照质量**。用标准 CDP 的无障碍树实现，跨 iframe 的引用需要自己拼框架编号。质量不如 ego lite 的定制内核。
2. **反自动化检测**。`egoAutomated.enable` 无法实现，部分网站可能表现不同。
3. **沙箱**。若包用户下无法启用 Chromium 沙箱，不受信任的网页内容将以包用户身份无沙箱运行。缓解：包用户隔离、不授权用户文件、屏蔽回环地址、默认拒绝下载。
4. **空间与窗口的映射可能不成立**。无头 shell 没有真正的窗口。如果 0a 证明单个 Profile 里无法把标签页按空间隔开，退路是每个空间一个独立浏览器上下文，代价是空间之间不共享 Cookie——这会削弱「复用登录态」的价值，出现时要先报告用户再继续。
5. **上游演进**。ego-lite 仍在更新，绑定契约可能变；需要定期评估是否跟进。
6. **手机端手感**。画面是图片流，外网下有延迟。

## 6. 路线

| 阶段 | 交付 | 验证 |
|---|---|---|
| 0a 桥接探针 | 自备 headless shell + 最小 `ego` 绑定 + 宿主进程 + 薄客户端，让 ego-lite 驱动加载起来。以开发进程方式运行，不需要安装 | 用它的 92 个端到端用例跑，逐个记录通过/失败 |
| 0b 手机探针 | 只含测试页的最小 fpk：显示同时触点数、键盘弹起后视口变化、中文输入法能否上屏 | 用户在飞牛 App 里打开，截图。阶段 2 之前任何时候做都行 |
| 1 Agent 闭环 | 空间隔离、Profile 持久化、快照、点击输入、弹窗处理。仍是开发进程，不需要安装 | Agent 在真实网站上完成多步任务 |
| 2 接管 | 第一个可安装的 fpk：网关接入、鉴权与授权、手机观察与接管交接；接入 `fn-browser` 的画面和键盘代码，补真触屏 | 手机上接管、输入中文、交还，Agent 接着跑 |
| 3 安全与远程 | 屏蔽回环地址、操作日志、远程 Agent 接入、签名打包 | 换用户、换调用方、远程各试一遍 |
| 4 Agent 接入 | 随包发入口 Skill 和使用指南 | 全新会话里让 Agent 自己上手 |

### 0a 的判定线

**必须通过**（按用例名前缀）：

- 环境与运行时：`environment`、`runtime`、`runtimeRegression`、`helperSurface`、`pageApiAlignment`、`v1V2ActionParity`、`pureCdpWorkflow`、`snapshotWorkflow`、`visualWorkflow`
- 空间与标签：`taskSpace`、`crossSpaceV2`、`profileSelection`、`eventIsolation`、`pageLabel*`、`pageBudget`、`pageParallelLoad`、`pageAdoptionCompatibility`、`pageClaimContinuation`、`pageUserTabsProtected`、`roundStatus*`
- 导航与加载：`navigation`、`pageLoadStates`、`pagePendingNavigation*`、`pagePopupWaiter`、`pageActionsAndPopup`、`pageDelayedPopup*`、`pageActionPopupReceipt`、`pageActionIdleFailFast`
- 观察与快照：`observation`、`pageSnapshot*`、`pageShadowDom`、`pageTextLocator`、`pageSelectorCompatibility`、`pageRef*`（上传相关除外）、`pageScrolledScreenshot`、`pageRenderBlockedScreenshot`、`pageDefaultScreenshotPath*`
- 输入：`pointer`、`keyboard`、`keyboardRegression`、`pageKeyboardInterface`、`portableKeyboardWorkflow`、`pageClickHitTarget`、`pageActionMotion`、`pageDragAndDraw`、`pageFillCodeEditor`、`pageWheelTrap`、`pageActionability`、`pageBasicOperations`、`pageComplexEvaluate`、`pageFetch`、`pageEvaluateTimeout`
- 弹窗、iframe、worker：`pageJavaScriptDialogHandling`、`pageOopifAction`、`pageOopifRestore`、`pageDedicatedWorker`、`pageAudioWorklet`、`pageSharedWorker`、`pageServiceWorker`

**不计入**（按设计过不了，或不是目标）：`pageAutomationHooks`（自动化检测钩子）、`pageDownload`、`concurrent*Download`、`pagePdfViewerDownload`、`pageDownload*`、`pageRefUpload*`、`pageMediaPlayback`（不作要求）。

**判定**：必须通过的用例全部通过，方案 A 成立。否则先查失败原因：属于驱动对宿主进程的假设（父进程号、环境变量留存）就修桥接层或给锁定的驱动打补丁；属于快照或输入的本质差异，就报告用户并转方案 B。

测试套件的样例站点跑在本机回环地址上，所以验收用的是打开了回环的测试 Profile。它说明不了默认配置，默认配置在阶段 3 单独验证。

## 7. 留给实现者的

- 绑定层每个方法的具体语义：照 `docs/native-bindings-api.md` 实现，以该文档为准。
- 快照的文本格式和引用编号规则：照驱动测试里的样例和 `docs/native-snapshot-ref-requirement.md`。
- 薄客户端和桥接服务之间的协议（分帧、超时、输出流）。
- 桥接服务的进程模型、CDP 连接复用、崩溃恢复。
- 原始 CDP 指令的允许清单和按空间检查的规则。
- 网页界面：基于 `fn-browser` 的 `remote.js` / `remote.py` 改造。
- 构建脚本：从锁定的 ego-lite 提交构建驱动包和修正版指南；下载并校验 headless shell。

## 8. 参考

- 飞牛开发文档：https://developer.fnnas.com/docs/guide
- ego-lite：https://github.com/citrolabs/ego-lite 
- fn-browser：https://github.com/zyx2402/my-nas-tool
- Chrome for Testing：https://googlechromelabs.github.io/chrome-for-testing/
