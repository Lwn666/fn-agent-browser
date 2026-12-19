# 开发计划与进度（截至 2026-12-19 08:50，v1.0.23 已交付 / v1.0.24 已构建）

> 进度口径：以测试报告（`fnab-remote-review-*.md`）实测为准。✅ 已完成并实测；🟡 部分完成；⬜ 未开始；⏸ 等待外部条件（证书/真机/测试）。

## 总览

| 阶段 | 主题 | 状态 | 进度 |
|---|---|---|---|
| 0 | 技术验证（ego-lite 桥接、手机 WebView 探针） | ✅ | 100% |
| 1 | 可安装 fpk + 观察/接管 UI + 远程接入 | ✅ | 100% |
| 2 | 远程 Agent 体验与稳定性（1.0.17–1.0.20） | ✅ | 100% |
| 3 | 安全加固（1.0.21–1.0.22，三轮测试报告） | ✅ 主要项完成 | 90% |
| 4 | 远程开发体验（G2/G3/G5/G6） | ⬜ 下一批 | 15% |
| 5 | 浏览器高阶能力（G10–G16） | ⬜ | 0% |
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

### 安全加固（1.0.21–1.0.22）
- [x] `page.cdp()` 隔离绕过修复（N1）
- [x] CDP 响应/事件/策略错误按调用方路由，消除跨调用方泄漏与 15s 超时（M1/M2）
- [x] 远程禁读共享 cookie（`Network.getCookies`/`setCookie`/`Storage.*`），N2 部分缓解（M3）
- [x] 内部 socket 代理握手密钥，防冒充本机 uid（M3）
- [x] 禁止脚本改下载策略（M4）、`attachToTarget` 必须 flatten（M5）
- [x] 重装遗留 peercred 代理清理（N5）
- [x] 被拦截子资源不再中止轮次

---

## 未完成清单（按优先级）

### P0 — 安全收口（解决报告仍标「未解决」的项）
- [ ] **S2/S3 远程脚本沙箱**：远程令牌脚本目前以 fn-agent-browser 用户运行任意 Node 代码，可读 `state.json`/`audit.log`、直连内部 socket。方案：远程调用方用受限运行上下文（禁 `node:` 内置模块 / 仅暴露 SDK 白名单 + 受控 fetch）或独立低权限用户 + 文件系统隔离。预计 2–3 个版本。
- [ ] **N2 根治：多 Profile（G10）**：`listProfiles()`/`createTaskSpace(name,{profileId})` 支持多个独立 Chrome Profile 目录，远程令牌绑定 Profile，看不到本机默认 Profile 的登录态。依赖下方 G10。
- [ ] **D6 远程链路**：文档明确仅 LAN/隧道暴露；可选 `FNAB_REMOTE_HOST` 默认改 `127.0.0.1`（需管理员显式开启），或支持 TLS 终止说明。

### P1 — 远程开发体验（低成本高收益，下一批 1.0.23）
- [x] **G6 `--json` 结构化输出**：`fn-agent-browser nodejs --json` 把脚本返回值/错误码/耗时/空间列表输出为 JSON。
- [x] **G2 令牌自助管理**：CLI/API 增加 `token list/create/revoke`（管理员经网关，或本机管理员 uid），不再只能手机面板操作。
- [ ] **G5 远程可观测性**：远程调用方可通过 SDK 查询版本/健康状态/自身调用统计；`/api/state` 已有基础。
- [ ] **G3/U5 长驻客户端/REPL**：`remote-client.mjs` 支持一条连接多轮（`--repl` 或批量脚本），省去每轮 ~0.1s 启动开销。
- [x] **G17 Chrome 崩溃自动拉起**：bridge 检测 CDP 断开后重启 Chrome 并恢复会话。
- [ ] **R2 视口一致性**：`--window-size` 与 `screen` 尺寸对齐，减少指纹矛盾；R1 UA/WebGL 在文档说明（不主动伪装）。

### P2 — 浏览器高阶能力（G10–G16）
- [ ] **G10 多 Profile**（同时根治 N2）
- [ ] **G11 Cookie/Storage 高层 API**：`page.cookies()/setCookie()/clearCookies()`、`page.storage()`（受调用方隔离约束）
- [ ] **G12 网络拦截/监听**：`page.route()`/`onRequest()`/HAR 导出便利封装（内部走既有 Fetch/CDP，注意不削弱安全策略）
- [x] **G13 控制台日志转发**：页面 `console.*` 可订阅并回传调用方
- [ ] **G14 设备/视口模拟**：`page.setViewport({width,height,deviceScaleFactor,mobile})`、`page.emulateDevice()` 高层 API
- [x] **G15 PDF/打印**：`page.pdf({path?,encoding})` 封装 `Page.printToPDF`
- [ ] **G16 可读文本抽取**：`page.readableText()` 基于快照/正文提取
- [ ] **G8 上传/下载（可选）**：若上架审核或用户需要，提供显式开关 + 下载目录白名单

### P3 — 上架与验收
- [ ] **G20 fpk 签名打包**：⏸ 需开发者在飞牛开发者中心申请证书（`developer.key/csr → crt` → `fnpack cert import` → 签名 build）。当前 `--nosign` 仅本地调试。
- [ ] **G18/T1 真机验收**：⏸ 飞牛 App 内触屏/输入法/全屏/接管 UI 实机确认（需用户手机）。
- [ ] **T2/T3/T4**：多令牌隔离、重启后 Profile 持久、回环开关实操复测（待测试对话覆盖）。
- [ ] **G19 操作日志 UI**：审计已接入设置页，待真机视觉验收。
- [ ] **上架素材**：应用介绍、截图、审核说明（安全模型/鉴权/权限说明）、更新日志规范化。

---

## 下一批计划（1.0.23，预计本轮开发）

1. G6 `--json` 输出
2. G2 令牌自助管理（CLI + 网关 API）
3. G17 Chrome 崩溃自动拉起
4. G13 页面控制台日志转发 / G15 `page.pdf()`
5. 补齐 U2 剩余错误码、D2b 文档

之后按测试报告优先级继续；G20 签名需用户提供开发者证书。
