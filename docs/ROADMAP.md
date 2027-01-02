# Agent 浏览器 · 开发路线与维护约定

更新：2027-01-02。安装与交付状态见 [STATUS](STATUS.md)，候选变化见 [RELEASE](RELEASE.md)，可复现步骤见 [QA](QA.md)。下方 1.2.3 记录仅供追溯。

## 产品要解决什么

用户需要从手机打开只有 NAS 能访问的网页，登录、确认、阅读或传文件；也能把**同一任务**交给指定的 Agent，随时暂停和接回。Agent 需要知道谁能操作、目标标签是否还在、上次提交是否生效。任务空间管理页面和控制权，浏览器环境（Profile）管理站点数据与资源，两者不是同一个隔离单位。不能将「切换任务」理解为「切换账号」。

三个首要验收问题：手指操作的是否是眼前区域？交接时最后一次输入送达了吗？AI 恢复后操作的还是原本那一页吗？

## 本轮选择与依据

- [Browserbase Live View](https://docs.browserbase.com/platform/browser/observability/session-live-view) 把实时观察与人工输入放在同一会话。这里保留更明确的「接管 / 交还」边界，交接前等输入确认，允许随时暂停，不引入云端回放。
- [Playwright MCP](https://github.com/microsoft/playwright-mcp#tools) 将标签管理与基于快照引用的操作分开。这里让 Agent 先列可操作的标签，再对明确标签取快照；不把标题、完整网址或底层标识加入新工具。以上为官方文档对照，不是竞品付费实测。
- 本地双 Chromium 实测：旧端在右栏滑动后侧栏仍为 0，正文从 420 变为 711；MCP 指定不存在的 `p99` 时，旧端在 `p1` 完成了错误导航。离线界面还复现了延迟回车、输入法选词多发回车、输入未确认即交还、滚动积压。先修这些实测问题，再扩展功能。

## 路线与完成条件

| 优先级 | 工作 | 可判定结果 |
|---|---|---|
| P0 · 1.2.51 本地候选 | 触摸与指针滚动落点、重复回车、交接时序、失效标签、窄屏宿主空间、离线打包 | `workspace-browser`、`p0-1248`、`ios-viewer-fixes`、`mcp`、`store-preflight` 有对应回归。安装前仍需下项 |
| P0 · 真机准入 | 可中断且已备份的设备上手动覆盖升级；飞牛 App 的 iOS / Android 输入法、横竖屏、后台返回，旧系统的共享目录降级 | [QA](QA.md) 逐条记录。版本、签名身份、登录态、文件、授权和接管均通过；未验证项不算成功 |
| P1 · 阅读与弱网 | 竖屏观看宽桌面页正文过小。评估一键局部放大、复位和放大后继续滚动，不默认改变远端 UA、视口或重载。扩大慢网场景到反向滚动、断网恢复和多端交接。B3.2 修复个人浏览多标签阅读位置：按 `targetId` 保留各标签滚动位置，覆盖调序、关闭、同 URL、导航换页、敏感页、跨空间与迟到回执，见 `test/personal-positions.test.mjs`。B3.4 手机界面集中检查：竖屏/横屏/弹层/引导/错误恢复/快捷访问命中区域不小于 44px，键盘弹出时 toast 避开键盘，见 `test/mobile-ui-polish.test.mjs` | 小屏可读、点位不偏、无误提交；切换/恢复标签不清零其他标签；手机端关键控件可点且提示不被键盘遮挡；分别记录输入到确认及首帧耗时的中位数与高分位，区分静止长轮询 |
| P1 · 交还恢复 | B2.1 已在隔离网关覆盖延迟、回执丢失、标签切换及关闭新开，见 [QA](QA.md)。B3.1 补充 `visibilitychange`/`pagehide`/`pageshow`（bfcache）与延迟确认交错，见 `test/background-recovery.test.mjs`。后续验证两个真实设备、同一标签内导航和客户端版本混用 | 旧引用不自动重试写操作；切换任务、撤回授权和挂起不导致自动交还 |
| P2 · 可维护性 | 先让移动端事件测试能独立运行，再分拆输入队列、手势和视图状态；后续单独处理网关路由拆分 | 每次只抽取一个边界；离线页面、实际网关和最终包均能加载，不引入外部 CDN |

## 架构与复查入口

| 关注点 | 入口和约束 |
|---|---|
| 人的操作 | `web/index.html` → `src/bridge/gateway.mjs` → `viewer.mjs` → Chromium。页面用视图代次丢弃迟到事件，网关负责可见范围、控制状态和版本冲突。画面就绪前不发输入；输入确认不是网站业务成功证明 |
| Agent 操作 | `src/cli/main.mjs`、`fnab-mcp.mjs` → `server.mjs` → `src/host/` 与 `bindings.mjs` → SDK / CDP。区分调用方、空间、页面标签和快照引用；人工持有时不抢控制。远端单文件 MCP 客户端要同步更新 |
| 登录态与资源 | `state.mjs`、`profile-pool.mjs`、`idle.mjs`、`cdp-hub.mjs`。复验崩溃恢复、用户数据目录独立性和休眠条件；不把关闭标签当作清除站点数据 |
| 文件与边界 | `transfers.mjs`、`staging.mjs`、`trim-api.mjs`。保持默认关闭、应用授权与用户读写权限双重检查、失效后清理。`os_min_version=1.2.0` 早于开放 API 的 1.2.0401；未证实旧系统表现，先保留默认目录并实测，不直接提高最低版本 |
| 发布 | `fpk/` 是模板，`scripts/build-fpk.mjs` 生成完整包。检查输入摘要、两层归档、证书有效期和实际包内文件。结构校验不等于系统信任或再分发许可 |

## 每轮工作约定

1. 先读 `../README.md`（开发工作区入口，从仓库根计算）、本仓库 README 和 STATUS。核对并行会话、`git status -sb`、`git diff`、远端主分支和已装版本；不覆盖未提交修改，不改其他项目。改动保留在独立分支，提交、推送、发布另行授权。
2. 写出旧版可复现的失败和正确结果。模拟网关测延迟、乱序和故障；真实桥接用一次性 HOME、测试站点、临时端口和浏览器目录。不得使用日常 Profile；样图只用合成内容。上传中不刷新或重试。
3. 在仓库根执行 `bash ../verify.sh browser quick`。交付前执行 `BROWSER_NODE=/var/apps/nodejs_v22/target/bin/node bash ../verify.sh browser full`，并检查 TAP 末尾的失败、取消、跳过和总数。无汇总不能报通过。保留首次失败，注明复测范围。没有迁移工作区脚本时按 [BUILD](../BUILD.md) 执行仓库测试并指定 `FNAB_TEST_CHROMIUM`。
4. 审查变更和已有防护的回归：不输出令牌、私钥、真实网址、输入正文或用户资料；不增加默认权限；同一操作失败后先确认是否已执行。检查 `git diff --check`，仅保留必要代码、文档和测试。独立运行记录放工作树外，清除本轮自己的样张、临时用户目录和构建暂存。
5. 版本按 `fpk/manifest` 统一；同步安装说明、MCP 清单、协议与隐私版本、QA 和交接记录。按 [BUILD](../BUILD.md) 构建。清理 `.build/` 之前运行 `node scripts/smoke-staged.mjs`，使用刚构建的程序、独立临时目录和回环站点检查启动、导航、中文输入及交还后的原页读回；它不检查安装向导或平台签名信任。明确区分本地签名候选、真机已验和对外发布。升级前先备份并确认恢复路径，不卸载重装，不为测试打断在用服务。

---

## 历史：开发计划与进度（截至 2026-12-19 18:00，v1.2.3 已安装）

> 进度口径：以测试报告（`fnab-remote-review-*.md`）实测为准。✅ 已完成并实测；🟡 部分完成；⬜ 未开始；⏸ 等待外部条件（证书/真机/测试）。

> **历史进度快照**：本文停在 2026-12-19 的 v1.2.3；后续 1.2.24–1.2.44 已完成多轮功能与安全变更（G5 随后已完成，UA 按空间切换、MCP 工具扩充、文件传输、资源休眠、UI v1 等）。下表仅保留当时计划记录，当前状态以 `docs/STATUS.md` 与 `README.md` 为准。

## 总览

| 阶段 | 主题 | 状态 | 进度 |
|---|---|---|---|
| 0 | 技术验证（ego-lite 桥接、手机 WebView 探针） | ✅ | 100% |
| 1 | 可安装 fpk + 观察/接管 UI + 远程接入 | ✅ | 100% |
| 2 | 远程 Agent 体验与稳定性（1.0.17–1.0.20） | ✅ | 100% |
| 3 | 安全加固（1.0.21–1.0.24、1.1.0 沙箱/多 Profile/D6） | ✅ | 100% |
| 4 | 远程开发体验（G2/G3/G5/G6） | ✅ G2/G3/G5/G6 已完成 | 100% |
| 5 | 浏览器高阶能力（G10–G16） | ✅ | 100% |
| 6 | 上架准备（G20、真机验收、文档/素材） | 🟡 | 60% |

---

## 已完成（按报告编号）

### 核心与接入
- [x] fpk 打包安装、生命周期、统一网关、手机观察/接管 UI、screencast 帧流、输入法/键盘/鼠标触摸板、选字复制、全屏
- [x] 本机 SO_PEERCRED 鉴权、远程令牌（哈希存储/吊销）、调用方空间隔离、每调用方独立宿主与队列（C1）
- [x] 操作日志（本地时间、调用方/空间名）、回环开关、网络策略（协议白名单 + 回环 + DNS 解析，S1/N3）
- [x] 输出流式（C2）、大输出分块（C3）、截图 base64 远程默认（E2）、截图清理（E1）、截图 0600（N7）
- [x] CLI：`--version`、`-e`、脚本文件、空 stdin rc=2（U4）
- [x] 远程客户端分发（G1，`remote-client.mjs`）、不带 `--sdk-path` 远程可用（D1）
- [x] 接管推送 stderr + `waitForAgentControl`（G21）

### 体验与错误语义（1.0.20）
- [x] `goto()` 返回 `{url,title,status}`，重定向/404/空正文 403/500 正确（R3/N6）
- [x] `listTaskSpaces()` 带最近标签标题/标签数/控制状态/本地时间（U1）
- [x] 错误码统一：空间不存在/页面标签/元素超时/导航/不支持/求值/弹窗（U2/U3/D3）
- [x] `getBrowserVersion()` 返回真实版本（G5）
- [x] 上传/下载 API 明确抛 `EGO_NOT_SUPPORTED`（D3）

### 安全加固（1.0.21–1.0.24）
- [x] `page.cdp()` 隔离绕过修复（N1）
- [x] CDP 响应/事件/策略错误按调用方路由，消除跨调用方泄漏与 15s 超时（M1/M2）
- [x] 远程禁读共享 cookie（`Network.getCookies`/`setCookie`/`Storage.*`），N2 部分缓解（M3）
- [x] 内部 socket 代理握手密钥，防冒充本机 uid（M3）
- [x] 禁止脚本改下载策略（M4）、`attachToTarget` 必须 flatten（M5）
- [x] 重装遗留 peercred 代理清理（N5）
- [x] 被拦截子资源不再中止轮次
- [x] 网关 socket 与公共 socket 经 SO_PEERCRED 代理并拒绝应用自身 uid（K1/K2）
- [x] 远程宿主 Node 权限模型沙箱：读不到私有文件/Chrome Profile、禁子进程（K3）
- [x] 网关内部 socket 需代理注入随机密钥头，直连 403（Q1）
- [x] Chrome 走 CDP pipe，无 DevTools 端口（Q2）
- [x] click 前悬停 mouseMoved 不阻塞，并发下 popup/click 不卡顿（Q3）
- [x] 网关管理接口（授权/回环/令牌）写审计日志

### 远程开发体验与高阶能力（1.0.24–1.0.28）
- [x] G6 `--json` 结构化输出
- [x] G2 令牌自助管理 CLI（`token list/create/revoke`）
- [x] G17 Chrome 崩溃自动拉起（cdp-hub）
- [x] G13 `page.consoleLogs()`
- [x] G15 `page.pdf()`（含 base64）
- [x] G14 `page.setViewport()/resetViewport()`
- [x] G16 `page.readableText()`
- [x] G11 `page.cookies()/setCookie()/clearCookies()`、`page.storage()/setStorage()/clearStorage()`
- [x] G3/U5 `--repl` 长驻会话（CLI 与 remote-client，`--repl --json`）
- [x] R1 `--json` 连接前失败也输出 JSON 文档（`CLI_USAGE` / `CLI_CONNECT_FAILED`），支持 `--json nodejs` 简写
- [x] R2 `console.warn`/`console.error` 走 stderr，不再混入 stdout / `--json` 文档（补丁 013）
- [x] R3 远程 `page.pdf({path})` / `page.screenshot({path})` 显式路径生效（补丁 014）
- [x] 手机端 UI 重设计（播出监视器风格：状态色条、取景器角标、SVG 图标底栏、底部抽屉）
- [x] 深色/浅色主题跟随系统（prefers-color-scheme + CSS 令牌）；横屏紧凑栏 + 自动隐藏上下栏 + 点击恢复
- [x] T1 `--repl --json` 文档补齐字段并分流 stderr；T2 `-e` 与脚本文件冲突报错；`--json` 仅限 nodejs 提示
- [x] 横屏工具栏改为专用透明按钮（点击画面不再弹出工具栏）
- [x] G5 `bridgeInfo()` 远程可观测性
- [x] G12 `page.networkLog()` 网络请求日志（补丁 015）
- [x] V1 主题对比度 AA、V2 横屏工具栏交互统一、V3 `--version --json`、V4 SKILL 文档、R2 screen 尺寸一致（1.0.29）
- [x] 触摸/鼠标手势重做（touch/pointer 互斥、锚点缩放、增量平移、边界收紧）与 W1–W3（1.0.30）
- [x] G12 剩余：`page.route()`/`page.unroute()`（1.0.31）
- [x] G8 上传/下载可选开关 + 下载目录白名单；F1–F5、Y1–Y3、M1 goBack/goForward（1.0.32）
- [x] 下载目录官方授权：飞牛开放平台「应用共享授权路径」api-scope + 官方目录选择器（pickSharedFile / openAppAuth）+ 授权列表/移除（1.0.34）
- [x] G10/N2 多浏览器 Profile（独立 Chrome 进程与 user-data-dir、令牌绑定 Profile、设置页 Profile 管理）（1.1.0）
- [x] S2/S3 远程沙箱：远程宿主进程 unshare -rn 网络隔离 + Node 权限模型（1.1.0）
- [x] D6 远程端口默认 127.0.0.1 + 设置页「允许局域网访问远程端口」即时开关（1.1.0）
- [x] 应用图标重新设计（深色取景框 + 琥珀色指针，不再使用飞牛图标）（1.1.0）
- [x] MCP 接入：`fnab-mcp.mjs` 单文件（stdio + Streamable HTTP、类型化工具白名单、敏感工具默认关）+ 设置页 MCP 服务开关（1.2.0）
- [x] 帮助页 MCP 快速接入 + 创建令牌后含令牌的 MCP 配置一键复制（1.2.1）
- [x] MCP 1.2.1 报告 A1–A4 修复 + 接管提示进入工具结果 + 接入类型（MCP/CLI/脚本）可见（1.2.2）
- [x] 综合报告 20261219-1619 Z1–Z9 修复（远程下载隔离、realpath 白名单、locale、Origin、bridgeInfo、SKILL 文档）（1.2.3）
- [x] 内测文档：`docs/BETA.md`（1.2.3，含 QA 清单）、`docs/QA.md`（结果表分开发自测/内测两列）、`docs/6-mcp.md`

---

## 未完成清单（按优先级）

### P0 — 安全收口（解决报告仍标「未解决」的项）
- [x] **S2/S3 远程脚本沙箱**：远程宿主进程 `unshare -rn` 网络命名空间 + Node 权限模型（1.1.0）
- [x] **N2 根治：多 Profile（G10）**：独立 Chrome 进程/目录，远程令牌绑定 Profile（1.1.0）
- [x] **D6 远程链路**：默认 127.0.0.1，管理员可显式开启局域网，文档说明隧道（1.1.0）

### P1 — 远程开发体验（低成本高收益，下一批 1.0.23）
- [x] **G6 `--json` 结构化输出**：`fn-agent-browser nodejs --json` 把脚本返回值/错误码/耗时/空间列表输出为 JSON。
- [x] **G2 令牌自助管理**：CLI/API 增加 `token list/create/revoke`（管理员经网关，或本机管理员 uid），不再只能手机面板操作。
- [x] **G5 远程可观测性**：`bridgeInfo()` 返回版本/运行时长/Chrome 版本/调用方身份/空间数/远程端口（1.0.28）。
- [x] **G3/U5 长驻客户端/REPL**：`remote-client.mjs` 支持一条连接多轮（`--repl` 或批量脚本），省去每轮 ~0.1s 启动开销。
- [x] **G17 Chrome 崩溃自动拉起**：bridge 检测 CDP 断开后重启 Chrome 并恢复会话。
- [x] **R2 视口一致性**：`--ozone-override-screen-size=1280,800`，screen/avail 与窗口一致（1.0.29）；1.2.25 起提供按空间 User-Agent/视口/触控兼容模拟（仅用于站点兼容，不用于绕过风控或反检测）；WebGL 不主动伪装。

### P2 — 浏览器高阶能力（G10–G16）
- [x] **G10 多 Profile**（同时根治 N2）（1.1.0）
- [x] **G11 Cookie/Storage 高层 API**：`page.cookies()/setCookie()/clearCookies()`、`page.storage()`（受调用方隔离约束）
- [x] **G12 网络拦截/监听**：`page.networkLog()` 请求日志（1.0.28）；`page.route()`/`page.unroute()` 声明式拦截 abort/fulfill/continue（1.0.31，走既有 Fetch 策略）
- [x] **G13 控制台日志转发**：页面 `console.*` 可订阅并回传调用方
- [x] **G14 设备/视口模拟**：`page.setViewport({width,height,deviceScaleFactor,mobile})`；1.2.25 起 `page.setUserAgent(...)` 按空间预设联动视口与触控（default/desktop/chrome·safari/android·mobile/ios/ipad），MCP 提供 set_user_agent/get_user_agent/reset_user_agent。
- [x] **G15 PDF/打印**：`page.pdf({path?,encoding})` 封装 `Page.printToPDF`
- [x] **G16 可读文本抽取**：`page.readableText()` 基于快照/正文提取
- [x] **G8 上传/下载（可选开关）**：设置 → 安全里有上传/下载开关（默认关）+ 下载目录白名单；开启后 setInputFiles/waitForFileChooser/waitForEvent("download") 可用（1.0.32；后续扩展为接管与 Agent 共四个独立文件开关）

### P3 — 上架与验收
- [ ] **G20 fpk 签名打包**：⏸ 需开发者在飞牛开发者中心申请证书（`developer.key/csr → crt` → `fnpack cert import` → 签名 build）。当前 `--nosign` 仅本地调试。
- [ ] **G18/T1 真机验收**：⏸ 飞牛 App 内触屏/输入法/全屏/接管 UI 实机确认（需用户手机）。
- [ ] **T2/T3/T4**：多令牌隔离、重启后 Profile 持久、回环开关实操复测（待测试对话覆盖）。
- [ ] **G19 操作日志 UI**：审计已接入设置页，待真机视觉验收。
- [ ] **上架素材**：应用介绍、截图、审核说明（安全模型/鉴权/权限说明）、更新日志规范化。

---

## 下一批建议（1.3.0 / 上架）

1. **G18/T1 真机验收 + T2/T3/T4 复测**：需用户手机/内测者（触屏、输入法、横屏、接管、目录选择器、多令牌隔离、重启持久、回环开关）；QA 清单 `docs/QA.md` §9 待内测者填右列。
2. **G20 签名上架**：⏸ 需飞牛开发者中心证书；随后补上架素材（真机截图、审核说明、更新日志）。
3. **可选优化**：MCP 二期（resources/prompts、方案 B 内嵌 bridge）、G14 触屏注入（viewer Input.dispatchTouchEvent）、WebGL 兼容说明。
