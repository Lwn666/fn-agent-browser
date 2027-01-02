# 当前状态（交接用）

更新于 2027-01-02。前两节记录开发机复核结果与操作方式，历史记录仅供追溯。

## 版本与交付判定

- 开发机已于 2026-12-30 从 `1.2.47` 覆盖升级至 **1.2.50**。2027-01-01 复核时，安装版本和 `9c0304f` 的清单一致，安装目录 `src/` 与该提交逐文件相同。其他设备及商店状态须另行核实。
- 首轮 **1.2.51** 签名候选以 `9c0304f` 为起点，路径 `dist/signed/fn-agent-browser-1.2.51-signed-local.fpk`。旧包及其验收记录保留。B2.2 对应 **1.2.52** 本地签名候选，包含 B2.1 的弱网交接修复，目标文件 `dist/signed/fn-agent-browser-1.2.52-signed-local.fpk`。不能拿旧包验证新改动。构建步骤见 [BUILD.md](../BUILD.md)，下一轮见 [路线和维护规范](ROADMAP.md)。
- 验收文档：`docs/BETA.md`、`docs/QA.md`（1.2.53，手机阅读与断线提示联合候选，未实装）。B2.2 的实际包摘要、源码指纹和隔离测试证据单独记录在 `../runs/B2.2-JxDzQY/`，不将本地运行记录写入安装包。
- 复审基线为 9379ba1，见 [复审结果和待验项](QA-1247-review.md)。实际交付以提交和包摘要为准。

### B2.1 弱网交接（2027-01-02，工作树增量）

- 以两个隔离 Chromium、开发网关与回环表单验证。首测扩展版 8 个场景有 7 个失败；修复后 9 个场景全部通过。同步时防止切页打断末字；不确定的输入保持本窗口只读，核对后手动解除；交接校验原标签，迟到的输入校验接管轮次。标记不保存正文，不替代其他设备的控制权管理。
- Node 22 完整回归 389/389，0 跳过、失败、取消。日志 `../runs/20270102-023534-full-IrJV3s/browser/test.tap`，首测和验收记录 `../runs/B2.1-1JMhiM/`。步骤见 [QA](QA.md)。
- 与首轮包比对的 42 个运行相关文件中，`web/index.html`、`src/bridge/gateway.mjs`、`src/bridge/viewer.mjs` 三个不同。旧包及旧记录摘要不变。本轮没有构建、安装、重启或推送。后续先用新版本号另建候选并验证，再安排可恢复的覆盖升级与手机真机复验。

### 1.2.51 本地验证（2027-01-02）

- 工作分支 `fix/mobile-handoff-1251`，含迁移后已有的修改，尚未提交或推送。签名候选 SHA-256：`a885194cb038eae28a43ec8e0808e888cdaac47d8cd0f8bb15d058175d14d943`。`fnpack` 证书指纹与包内一致，应用归档 108 个普通文件逐一核对；未做 fnOS 平台信任验证。
- 本机开发目录下，`../runs/20270102-005218-full-aAesCT/browser/test.tap` 为 Node 22 全量 379/379。`../runs/mobile-1251-Q3i4X7/` 下 `before*.tap` 为修复前现场，`checked.tap` 为宿主尺寸模拟复验，`recheck26.tap` 为 Node 26 专项 59/59，`staged.tap` 为打包副本启动、接管与中文读回结果。路径从仓库根计算；重复测试不累计计数。
- 未改动现有安装。待实机确认覆盖升级、iOS / Android 输入法与宿主菜单、旧 fnOS 共享文件夹授权。自动化检查发现 1 条系统最低版本警告，见 [路线](ROADMAP.md)。

### B3.1 后台返回与 bfcache（2027-01-02，工作树增量）

- 真实 Chromium 复现：延迟输入确认时切后台、切任务、切标签、交还途中切后台，均不重放、不串写，核对提示保持；发现「退出查看」后离开页面再从 bfcache 后退返回会自动重连并清除暂停。`web/index.html` 的 `pageshow` 已改为暂停时只刷新状态、不重连；新增 `test/background-recovery.test.mjs` 与 `deep-review-9379ba1-c` 单元回归。
- 未改版本号、未安装、未推送；正式新包与维护另单。10 项体检与后续缺口见 `../runs/B3.1-xrA9GkU3/README.md`。

### B3.2 个人浏览多标签阅读位置（2027-01-02，工作树增量）

- 复现「保存 A 位置 → 激活 B → 保存 B」后 A 位置被清零；根因是网关会话快照只带入单个标签位置、其余标签写 0，且未保存标签身份。网关改为按空间内 `targetId` 保留各标签位置，导航换页按安全 URL 重置，敏感页不落盘，关闭/调序/同 URL/跨空间/迟到回执按目标隔离；前端位置回执携带清理后的页面 URL 以拒绝旧页迟到回执。新增 `test/personal-positions.test.mjs`（5 项）。
- 持久化格式未新增敏感字段；未改版本号、未安装、未推送。失败基线、隔离回归与复验步骤见 `../runs/B3.2-992iMXxl/README.md`。

### B3.4 手机界面与交互集中检查（2027-01-03，工作树增量）

- 用真实 Chromium 与合成 API 探针检查 390×844 竖屏、320×568 窄屏、844×390 横屏、弹层、快捷访问、首次引导、断线恢复和模拟键盘弹出：修复关闭标签、地址栏刷新、弹层关闭、更多面板关闭、引导/恢复按钮、快捷访问库内按钮/搜索/开关、横屏顶栏等小于 44px 的命中区域；键盘弹出时 toast 改到键盘可视区域上方，不再被遮挡。
- 新增 `test/mobile-ui-polish.test.mjs`（静态 CSS 规则 + 真实 Chromium 布局回归 2 项）；未改版本号、未安装、未推送。证据与失败基线见 `../runs/B3.4-gIcKxeQq/README.md`。

## 现行指令：怎么装/重启（开发侧）

1. 先核对已安装版本、候选版本、签名与包摘要。保留旧包和必要备份，确认可以中断现有会话后，再通过应用中心「手动安装」选择同名、更高版本的包，核对升级提示和向导。
2. 避免使用 `appcenter-cli install-local` 覆盖升级，它可能先卸载并清理应用数据。本机对已安装应用执行 `install-fpk` 曾返回成功但保留旧版。遇到这种情况应检查实际版本，勿卸载重装。
3. 升级后核对应用中心版本、安装目录的 `version.txt` 及 CLI 版本。再确认入口可打开，执行 [QA.md](QA.md) 里的启动、浏览、接管与授权回归。单看命令退出码或进程状态不足以判定升级成功。

以下命令仅查询本机状态。

```bash
sudo -n /usr/trim/bin/appcenter-cli status fn-agent-browser
cat /var/apps/fn-agent-browser/target/version.txt
/usr/local/bin/fn-agent-browser --version
```

## 现行指令：接入

- 本机：`/usr/local/bin/fn-agent-browser nodejs <<'JS' … JS`（uid 白名单，设置页「本机授权」）
- 远程：`fn-agent-browser nodejs --remote <NAS>:18770 --token fnab_...`，或单文件 `remote-client.mjs`
- 远程截图：远程调用方 `page.screenshot()` 默认返回 base64；显式传 `path`（`globalThis.EGO_BROWSER_OUTPUT_DIR` 内）则写文件并返回路径

## 历史记录（以下安装、待办与界面描述仅适用于当时的版本）

- 1.2.12：补安装引导 wizard/install 与卸载向导 wizard/uninstall（保留/删除数据），uninstall_init 停服务、uninstall_callback 按选择清理数据；1.2.11 处理了 1914 报告附带观察（跨宿主迟到回答串线等），已安装。
- 1.2.8 复验（1923 报告）：Z14/Z15 复验通过，无新发现、无回归；Z10/Z11 在 1.2.8 私有实例复测仍成立。Z8 结论不变（远程 total 只算自己的空间）。`docs/QA.md`（QA 独立版，§9 结果表分「开发自测 / 内测结果」两列）、`docs/6-mcp.md`（MCP 接入）。
- 交付判定：有对应版本的签名包、`应用目录 version.txt` 等于该版本、仓库工作区干净、`run/bridge.sock` 存在。
- 测试报告：由维护者按轮次记录（内部流程，不在仓库内）。
- 1.2.13–1.2.46 在本文件无逐版记录；该区间版本变化见 `docs/RELEASE.md` 的历史版本段，不要据本文件历史段推断现行行为。

## 1.0.20 已完成（对应报告勾选）

- C2 输出流式：SDK 补丁 004 + host 默认 `FNAB_STREAM_OUTPUT=1`；`console.log`/`cliLog` 实时到达，`FNAB_STREAM_OUTPUT=0` 恢复缓冲
- R3 `page.goto()` 返回 `{url,title,status}`（补丁 005，保留 popups/dialog）
- U1 `listTaskSpaces()` 带 `recentTabTitles`/`tabCount`/`control`/`lastActiveAt`
- U2/U3 错误码统一（补丁 006/007）：`EGO_TASK_SPACE_NOT_FOUND`、`EGO_PAGE_LABEL_NOT_FOUND`、`EGO_ACTION_TIMEOUT`、`EGO_ELEMENT_NOT_FOUND`、`EGO_NAVIGATION_TIMEOUT`、`EGO_NAVIGATION_FAILED`；`claimTaskSpace` 缺失空间带提示
- G21 接管推送：hand-off/hand-back 时向该空间调用方运行中的连接写 stderr 提示行；`waitForAgentControl` 等待交还

## 1.0.21 已完成（对应 20261219-0216 报告）

- N1 高危 `page.cdp()` 隔离绕过：页面会话禁止 Browser.*/Fetch.*/Target.sendMessageToTarget 等；Target 类目标寻址命令无论有无 sessionId 都校验空间归属；未知 session 拒绝
- N3 高危回环域名绕过：netpolicy 增加 IP 分类 + DNS 解析校验（10s 缓存），Fetch 全量拦截 http/https/ws/wss
- N4 脚本直写 process.stdout/stderr：host 接管写入，按轮次 out 帧转发
- N5 重装遗留 peercred 代理：桥接启动时按 socket 路径清理
- N6 goto 空正文 403/500：返回 {url,title,status}（补丁 008）
- N7 截图 0600（host umask 077）
- U1 lastActiveAt 本地时间；G5 getBrowserVersion 返回真实版本
- D3/U2 剩余错误码：EGO_NOT_SUPPORTED / EGO_ACTION_TIMEOUT(waitForSelector) / EGO_EVALUATION_FAILED / EGO_PAGE_DIALOG_OPENED（补丁 009）
- N2 部分缓解：远程调用方禁止 getAllCookies / Storage.getCookies
- 测试 81/81；补丁 004–009；安装版逐项实测

## 1.0.22 已完成（对应 20261219-0729 报告）

- M1 高危 CDP 串线：cdp.mjs 按调用方路由响应（meta.callerKey）与事件（session→target→space→caller），bindings 用 hostSenders Map 替代模块级 sendToHost；拦截错误只发给请求所属调用方
- M2 15 秒超时：随 M1 路由修复消除
- M3：远程调用方禁止 Network.getCookies / setCookie(s) / clearBrowserCookies / Storage.*；内部 socket 增加代理握手密钥（随机 secret 经 stdin 传给 peercred-proxy，冒充 uid 被拒）
- M4：禁止脚本修改下载策略（Page/Browser.setDownloadBehavior 均拒绝）
- M5：Target.attachToTarget 要求 flatten:true
- 副作用修复：被策略拦截的子资源不再中止当前轮次（仅 Document 请求发 cdpSendError）
- 测试 85/85；安装版实测：双调用方并发 30/30 各自正确、POLICY 全拒、冒充 uid 返回 missing peer credentials、子资源拦截后轮次继续

## 1.0.23 已完成（对应 20261219-0812 报告）

- P1 高危回归（事件全丢）：`cdp.setEventOwnerResolver(bindings.resolveEventOwner)` 已在 main.mjs 接线；无归属的浏览器级事件广播给各调用方；安装版实测双调用方下 popup/dialog/drainEvents 恢复
- K1 网关 socket：app.sock 经 SO_PEERCRED 代理（`--reject-uid <应用uid>`），远程脚本伪造 X-Trim-Isadmin 连接被拒；nginx/root 仍可访问（实测 5666 网关 200）
- K2 公共 socket：代理同样拒绝应用自身 uid，远程脚本不能冒充本机调用方；本机授权用户（984）正常
- K3/S2/S3：远程调用方宿主在 Node 权限模型下运行（`--permission`，只读应用代码 + 自己的状态/输出目录，禁止子进程），实测读 state.json/audit.log/chrome-profile/`/etc/passwd`/execSync 均 ERR_ACCESS_DENIED；远程截图写入独立目录
- 测试 89/89

## 1.0.24 已交付（ROADMAP 新功能 + 0905 报告修复）

- G6 `--json`：`nodejs --json` 输出单个 JSON（ok/code/durationMs/mode/stdout/stderr/error/errorCode），host 在 done 帧带 failure{message,errorCode}
- G2 令牌自助：`fn-agent-browser token list|create <name>|revoke <id>`，经 bridge 的 `gateway` 消息代理到网关 HTTP（仅本地调用方，admin 头由 bridge 设置）
- G17 Chrome 崩溃自动拉起：`src/bridge/cdp-hub.mjs`，CDP 断开后重启 Chrome、重挂监听、清空旧会话与空间标签、复位 viewer/bindings
- G13/G15：SDK 补丁 010 —— `page.pdf({path?,encoding?,landscape?,printBackground?,paperWidth?,paperHeight?,scale?})`、`page.consoleLogs({wait?,clear?})`
- `scripts/build-sdk.mjs` 改为在固定提交的干净检出上依次打补丁（不再依赖反向检查）
- 安全加固（针对测试对话在途反馈）：Chrome 改走 `--remote-debugging-pipe`（无 DevTools TCP 端口，远程脚本无法扫描端口直连）；网关内部 socket 要求经 SO_PEERCRED 代理注入随机密钥头（直连被拒）
- Q1（0905 报告）：网关内部 socket 需经代理注入随机密钥头（直连 403）；Q2：Chrome 走 `--remote-debugging-pipe`，无 DevTools 端口；Q3：`page.click`/`mouse.click` 的悬停 `mouseMoved` 改为不阻塞（并发下 popup 1.2s 内，此前 5s+ 或超时），补丁 011
- 网关 `/api/authorized`、`/api/loopback`、`/api/tokens`（创建/吊销）写入审计日志
- 测试 93/93；安装版实测：Q1 直连 403、无 DevTools 端口、`--json`/`token list`/`page.pdf`/`page.consoleLogs` 正常、并发 popup 1213ms

## 1.0.25 已完成（随 1.0.26 一起安装）

- G14 `page.setViewport({width,height,deviceScaleFactor?,mobile?})` / `page.resetViewport()`
- G16 `page.readableText({maxLength?})`
- G11 `page.cookies()` / `setCookie(name,value,{path?,maxAge?,secure?,sameSite?})` / `clearCookies()`、`page.storage()` / `setStorage(key,value,{session?})` / `clearStorage({session?})`（同源，页面上下文；HttpOnly 不可见）
- G3 `--repl`：CLI 与 remote-client 单连接每行一段脚本；`--repl --json` 每行一个 JSON 结果文档；`.exit` 或 EOF 结束
- SDK 补丁 012；测试 96/96（新增 test/capabilities.test.mjs、repl 测试）

## 1.0.26 已完成并安装（1007 报告 R1–R3 + UI 重设计）

- **手机端 UI 重设计**（`web/index.html`）：「播出监视器」方向——石墨蓝底、顶部 3px 状态色条（Agent 控制=琥珀 `#f2b544`、你已接管=珊瑚红 `#ef6350`、空闲=灰）、大号空间名 + 下方状态徽标（脉冲点）、取景器四角随控制方变色、底栏 5 个 SVG 图标按钮（键盘/回车/退格/鼠标/更多）、「更多」与设置/帮助改为底部抽屉、空间条显示令牌名、空状态三步引导；所有旧 id 与脚本逻辑保留（新增 `#brand`/`#pickerChev`/取景器 `.vf`，`body[data-control]` 驱动状态色）；下拉框只显示空间名（控制方在徽标/空间条）
- R1 `--json` 连接前失败也输出 JSON：用法/参数错误、无脚本、脚本文件读不到、非法远程地址、缺令牌（`CLI_USAGE`，rc=2）；桥接未启动、令牌错误/连接失败（`CLI_CONNECT_FAILED`，rc=1）；支持 `fn-agent-browser --json nodejs …` 简写；`--json` 模式下 stderr 实际保持安静，文本进文档的 `stderr` 字段
- R2 `console.warn` / `console.error` 走 stderr：SDK 补丁 013（`output-sink` 缓冲项带流标记、`runMain` 的 stderr writer 独立路由 warn/error；流式/缓冲两种模式一致）；`--json` 文档 `stdout` 只含 `console.log`，`stderr` 含 `[warn]`/`[error]` 行
- R3 远程调用方显式 `path` 生效：SDK 补丁 014——`page.pdf({path})` 与 `page.screenshot({path})` 传了 `path` 就写文件并返回路径（远程写自己输出目录；沙箱外路径报 `ERR_ACCESS_DENIED` 而非静默忽略）；只省略 `path` 时远程才默认 base64
- SDK 补丁 013（console-stderr）、014（explicit-path-overrides-base64）；测试 98/98（新增 R1、R3 测试，G6 测试改为断言 warn/error 进 stderr）

## 1.0.27 已完成并安装（1037 报告 T1–T2 + 主题/横屏 UI）

- **深色/浅色自动跟随**：`web/index.html` 全部颜色改为 CSS 变量令牌，`@media (prefers-color-scheme: light)` 提供浅色主题（浅灰底/白面板/深色文字，琥珀与珊瑚红加深保证对比度，按钮文字在浅色下改白），`theme-color` 提供 dark/light 两个 meta 随系统切换；`color-scheme: dark light` 让原生控件跟随
- **横屏适配**：横屏（orientation: landscape）顶部栏缩成单行（空间名 · 状态徽标 · 接管/交还），底栏按钮横向紧凑（图标+文字一行），空状态引导改双栏；`#empty` 用 `margin:auto` 居中修复长引导被裁剪（截图中 01 步被切的问题）
- **横屏自动隐藏上下栏**：进入横屏（或全屏）自动隐藏 `#topChrome` 与 footer，画面占满整屏；轻点画面恢复工具栏并固定，闲置 4.5 秒或再点画面自动隐藏；恢复工具栏的那次点击不会转发给远程页面；隐藏时底部有「轻点画面显示工具栏」提示（3 秒淡出）；竖屏行为不变；全屏（fs-pseudo）下轻点画面切换工具栏
- T1 `--repl --json` 每行文档补齐字段：`{ok, code, durationMs, mode, stdout, stderr, error?, errorCode?}`；`console.warn/error` 与错误堆栈进入 `stderr` 字段（不再混入 stdout），非 `--json` REPL 仍直写 process.stdout/stderr
- T2 `-e` 与脚本文件同时给出改为报错 `cannot combine -e with a script file`（CLI_USAGE，rc=2，`--json` 时输出 JSON 文档），不再静默忽略脚本文件
- `--json` 只用于 `nodejs`：`--json token list` / `--json --version` / `--json skill` 现在给出明确提示（CLI_USAGE），不再只报 `Unknown command`
- 测试 101/101（新增 T1、T2、--json 命令提示测试）

## 1.0.28 已完成并安装

- 横屏工具栏按钮：`#chromeToggle` 改为常驻半透明「工具栏」按钮（仅上下栏隐藏或全屏时显示）；点击画面（含鼠标模式点击）不再调出上下栏；点按钮调出并固定，闲置 4.5 秒自动隐藏；竖屏不变
- G5 `bridgeInfo()`：返回 `{ app, version, uptimeSec, chromeVersion, caller: { kind, name }, spaces: { total, mine }, remote: { host, port } }`（`src/host/ego.mjs` + `src/bridge/bindings.mjs` + `main.mjs`）
- G12 `page.networkLog({ wait?, clear?, filter? })`：SDK 补丁 015（`Page.networkLog` + `peekPageEvents` 播种页面缓冲事件），返回 `{ id, url, method, resourceType?, status?, statusText?, mimeType?, ok?, error?, bytes?, startedAt? }`，按页面会话隔离、调用后清空（`clear:false` 保留）
- U2 补充：API 选项校验的 TypeError 统一带 `error_code: "EGO_INVALID_ARGUMENT"`（SDK 补丁 016）
- 测试 104/104（新增 `test/observability-network.test.mjs` 2 项 + capabilities 的 EGO_INVALID_ARGUMENT 1 项）；安装版实测：bridgeInfo 返回 1.0.28/Chrome 159/调用方 uid/remote 0.0.0.0:18770，page.networkLog 抓到 example.com Document+Script 200，setViewport 非法参数 error_code=EGO_INVALID_ARGUMENT

## 1.0.29 已完成开发（待安装）

- V1 浅色/深色主题对比度：浅色 `--faint #4f5c68`、`--muted #52606d`、`--agent #7d4a05`、`--you #b8392a`、`--you-strong #a83225`；深色 `--faint #7e8d9c`、`--muted #9dacba`。预览下空状态/Agent 控制/用户接管 × 浅/深 四组 190 个可见文字元素全部 ≥4.5:1（大字 ≥3:1）
- V2 横屏工具栏：只有 `#chromeToggleBtn`「工具栏」按钮切换上下栏（隐藏→显示，显示→隐藏）；点画面始终转发给页面；闲置 4.5 秒自动隐藏；按钮上的触摸事件不转发
- V3 `--version --json` / `-v --json` / `help --json` / `--help --json` 与 `--json --version` 一致：CLI_USAGE JSON 提示（rc=2）
- V4 SKILL.md：`remote-client.mjs` 支持 `--repl` 但不支持 `--json`（已注明）
- R2 视口一致性：Chrome 启动参数加 `--ozone-override-screen-size=1280,800`，screen/avail 与窗口 1280×800 一致（`test/observability-network.test.mjs` 的 R2 测试）
- 测试 106/106（新增 V3 测试、R2 测试）

## 1.0.30 已完成并安装（1151 报告 W1–W3 + 触摸/鼠标交互重做，含 1.0.29 的 V1–V4/R2）

- **触摸/鼠标交互重做**：触摸只走 touch 事件（pointerType=touch 的 pointer 事件忽略），鼠标/触控笔走 pointer 事件 —— 同一根手指不再被算成两个指针（此前会变成幽灵双指缩放，点击丢失）；双指缩放以手指中点为锚点（内容不滑走）；放大后单指拖动改为增量平移并按阶段尺寸收紧边界（不再把画面拖出屏幕）；双指结束后剩余手指继续平移、不误触点击；tap 时长上限 1200ms、鼠标模式滑动阈值 14px；输入请求失败重试一次；横屏「工具栏」按钮移到左上角避免挡住画面中央
- W1 `page.networkLog` 的 `ok` 以请求成败为准：`loadingFailed` 后不再被 `loadingFinished` 覆盖为 true；HTTP ≥400 记 `ok:false`；失败请求不记录错误页 `bytes`
- W2 `setViewport` 缺 height、`setCookie` 空名字、`cdp()` 在 params 里放 sessionId 三类参数错误带 `EGO_INVALID_ARGUMENT`
- W3 `networkLog({filter})`：字符串不区分大小写（URL 子串或 resourceType），也接受 RegExp 或 `{ url?, resourceType?, method?, status? }` 对象
- 包含 1.0.29 的 V1–V4 与 R2（对比度 AA、横屏工具栏只由按钮切换、`--version --json`、SKILL 措辞、screen 尺寸 1280×800）
- SDK 补丁 017；测试 108/108

## 1.0.31 已完成并安装（G12 剩余：page.route + 1222 报告 X1–X3）

- `page.route(pattern, action)` / `page.unroute(pattern?)`：按空间存储请求规则，在 bridge 的 Fetch 拦截里（回环策略之后）执行；pattern 为 URL 子串、带 `*` 的通配符或 RegExp；action 为 `"abort"`、`"continue"` 或 `{ status?, headers?, contentType?, body? }`（也接受 `{ fulfill: {...} }`）直接返回响应；首条匹配生效
- 规则挂在 space 上，调用方只能操作自己的空间；清空后若回环被允许则恢复关闭 Fetch 拦截
- X1：`networkLog` 的 RegExp filter 不再受 g/y 标志 lastIndex 影响（无状态测试）；对象 `{url: /…/g}` 同样
- X2：去掉页面输入请求的失败重试（502 时不再重复发送点击），失败仍 toast 提示
- X3：重定向时用 `redirectResponse` 补齐前一条目（3xx status / ok / redirectedTo），不再留下无状态条目
- SDK 补丁 018、019；测试 110/110（新增 `test/route.test.mjs`、X1/X3 测试）

## 1.0.32 已完成并安装（G8 上传/下载开关 + 1253 报告 Y1–Y3 + 内测前报告 F1–F5）

- **G8**：state 增加 `allowUploads` / `allowDownloads` / `downloadDir`；gateway `POST /api/files`（审计 `admin.files`），`/api/state` 带 `downloadDir`（默认 `<data>/downloads`）；设置 → 安全 增加下载/上传开关与下载目录输入
  - 开启下载：viewer 设 `Browser.setDownloadBehavior allow` 到白名单目录；`page.waitForEvent("download")` 可用；bindings 仅放行白名单目录（downloadDir 或 ego-state 根）内的 `Page/Browser.setDownloadBehavior`
  - 开启上传：`page.setInputFiles` / `waitForFileChooser` 可用；远程令牌只能上传自己 stateDir/outputDir/下载目录内文件（`DOM.setFileInputFiles` 校验）；关闭时 `DOM.setFileInputFiles` 也拒绝
  - 开关按 round 通过 host globals（FNAB_ALLOW_UPLOADS / FNAB_ALLOW_DOWNLOADS）生效，实时切换
- Y1：远程调用方 route fulfill 的 `Set-Cookie` 头被丢弃（与 Network.setCookie 拒绝一致）
- Y2：route 的 RegExp pattern 去掉 g/y 标志
- Y3：`page.route()` / `page.unroute()` 返回 `{ rules }`；关闭空间与 resetSessions 时清理 routesBySpace
- F1：CLI 与 remote-client 的 `--repl` 在 `.exit` 后 `rl.close()` 立即退出
- F2：CLI 与 remote-client 对 stdout/stderr 安装 EPIPE 监听，`| head` 不再吐堆栈
- F3：screenshot/pdf 写沙箱外路径改报 `EGO_INVALID_ARGUMENT` 并提示 `EGO_BROWSER_OUTPUT_DIR`
- F4：`--repl` 与 `-e`/脚本文件同时给出报 `CLI_USAGE`
- F5：`token` 子命令拒绝 `--remote/--token` 并说明只在本机运行
- M1：新增 `page.goBack()` / `page.goForward()`（返回 `{moved, url?, title?}`）；M3/M7 文档修正；SKILL 增补 route 限制（磁盘缓存、跨源 iframe）与上传/下载开关说明
- SDK 补丁 020、021；测试 117/117（新增 `test/prebeta-fixes.test.mjs` 7 项）

## 1.0.33 已完成并安装（下载目录接入飞牛应用文件目录）

- `fpk/config/resource` 增加 `data-share: {shares:[{name:"fn-agent-browser"}]}` → 安装后 fnOS 创建 `/vol1/@appshare/fn-agent-browser`（飞牛「文件」→ 应用文件，应用用户自动可写）
- 默认下载目录：优先 `/vol*/@appshare/fn-agent-browser`（存在时），否则 `<data>/downloads`；`/api/state.downloadDir` 反映当前生效目录
- 设置→安全 说明更新：其他文件夹到飞牛「应用设置 → 可访问文件」用官方目录选择器授权后填其路径（该页由 manifest `disable_authorization_path = false` 提供，第三方页面无法直接调起飞牛内部选择器）
- SDK 补丁 022：`waitForEvent("download")` 的落盘目录改用页面传下来的白名单下载目录（`globalThis.FNAB_DOWNLOAD_DIR`，默认 应用文件/fn-agent-browser）；远程沙箱对该目录加只读允许；`POST /api/files {downloadDir:""}` 可恢复默认目录
- 测试 117/117

## 1.0.34 已完成并安装（下载目录接入飞牛开放平台「应用共享授权路径」）

- `fpk/config/resource` 增加 `api-scope: ["trim.file.sharedAccess", "trim.file.path"]` → 安装后系统把应用用户加入 `TrimApiUsers` 组并向 `cmd/main`/bridge 注入 `TRIM_API_TOKEN`
- 新增 `src/bridge/trim-api.mjs`：经 Unix Socket `/var/run/trim_open_gateway_apiscope.socket` 调 `POST /api/v1/trimapp`（每次现读 `TRIM_API_TOKEN`，不落盘、不发前端）：
  - `trim.file.getSharedAccessibleFolders` 查询管理员授权给本应用的文件夹
  - `trim.file.delSharedAccessibleFolder` 移除授权
  - `trim.file.convertPath` 把 `/vol1/...` 转成展示路径（`language` 必填）
- gateway：`GET /api/shared-paths`（管理员）返回 `{ok, paths:[{path, displayPath}]}`；`POST /api/shared-paths/delete` 移除授权并审计 `admin.shared.remove`；静态提供 `/vendor/trim-web-app.js` 与 `/auth-callback.html`
- 前端：`web/vendor/trim-web-app.js`（官方 `@trimjs/web-app@0.7.0`，52 KB）；设置→安全 新增「选择文件夹授权…」：
  - 飞牛 App/桌面宿主内直接调 `sdk.pickSharedFile()` 打开官方目录选择器，选完自动设为下载目录并刷新列表
  - 独立浏览器（`isStandaloneWeb`）走 `sdk.openAppAuth("pickSharedFile", {redirectUri: "<app>/auth-callback.html"})`，回调页 `parseAppAuthCallback` 解析结果后 `postMessage` / 本地存储回传并返回应用
  - 旧版飞牛 App（宿主桥 `appApi < v1.0`，`pickSharedFile` 报 `requires appApi >= v1.0`）自动回退为打开飞牛网页版授权页 `/app-auth/pick-shared-file?...&redirectUri=<app>/auth-callback.html`，授权完成后回调返回应用
  - 列出已授权文件夹（语义化展示路径），可「设为下载目录」或「移除」；移除当前下载目录时恢复默认目录
- 实测：安装版 `app.sock` 调 `/app/fn-agent-browser/api/shared-paths` 返回 `{"ok":true,"paths":[]}`（真实开放平台接口连通）；`TrimApiUsers` 已包含 `fn-agent-browser`、bridge 环境变量有 `TRIM_API_TOKEN`；独立浏览器点击授权按钮跳到 `/app-auth/pick-shared-file?...`
- 测试 120/120（新增 `test/shared-paths.test.mjs` 3 项）

## 1.1.0 已完成并安装（阶段 3 安全收口 + 阶段 5 多 Profile + 图标 + 内测包）

- **G10 / N2 多 Profile**：新增 `src/bridge/profile-pool.mjs`（每个 Profile 独立 Chrome 进程 + user-data-dir + CDP hub；默认 Profile 沿用 `chrome-profile`，其余在 `<home>/profiles/<id>/chrome-profile`）；`state.profiles()/createProfile()/deleteProfile()` 持久化；gateway `GET/POST /api/profiles`、`DELETE /api/profiles/:id`；`createTaskSpace(name,{profileId})` 用对应 Profile 的 Chrome；bindings/viewer 按 space.profileId 路由；每个远程令牌自动绑定独立 Profile（旧令牌自动迁移），`listProfiles` 只返回自己 Profile，远程跨 Profile 建空间被拒
- **S2 / S3 沙箱**：远程令牌宿主进程在 `unshare -rn` 的独立用户+网络命名空间运行（`sandbox.mjs` `remoteSandboxNetwork()` + `host-link`/`server` 支持 wrapper），不能直连网络（fetch/loopback 均失败）；Node 权限模型不变（读不到 state.json/audit.log/Chrome Profile/系统文件、不能起子进程）
- **D6**：远程端口默认只监听 `127.0.0.1`（`cmd/main` 不再默认 0.0.0.0，`FNAB_REMOTE_HOST` 可覆盖）；gateway `POST /api/remote-lan {allow}` 即时重绑（`bridge.rebindRemote`），设置→安全 新增「允许局域网其他设备访问远程端口」开关；外网建议 SSH 隧道/VPN（BETA.md §5）
- **图标**：重新设计 `fpk/ICON.PNG`（64）、`fpk/ICON_256.PNG`（256）、`fpk/app/ui/images/icon_64.png`、`icon_256.png`——深色取景框 + 琥珀色指针，不再使用飞牛图标
- **内测包与文档**：`dist/fn-agent-browser-1.1.0.fpk`；`docs/BETA.md` 更新到 1.1.0（含局域网远程开关、多 Profile、沙箱、目录授权说明）；`docs/RELEASE.md` 更新到 1.1.0
- 测试 123/123（新增 `test/profiles-sandbox.test.mjs` 3 项：多 Profile Cookie 隔离 + 令牌绑定 Profile；远程沙箱断网/禁读；远程端口默认 loopback + 管理员开启局域网）

## 1.2.0 已完成并安装（MCP 接入：方案 A 单文件 fnab-mcp.mjs）

- 新增 `fnab-mcp.mjs`（仓库根目录，单文件零依赖）：stdio + Streamable HTTP 两种传输，手写 JSON-RPC 子集（initialize / ping / tools/list / tools/call），协议版本协商 2025-06-18 / 2025-03-26 / 2024-11-05
- 工具表：只读 7 个（bridge_info、list_task_spaces、snapshot、readable_text、screenshot、console_logs、network_log）；操作 10 个（create_task_space、complete_task_space、goto、click、fill、go_back、go_forward、accept_dialog、dismiss_dialog、wait_for_agent_control）；敏感 11 个（evaluate、cdp、set_cookie、clear_cookies、set_storage、clear_storage、route、unroute、pdf、set_viewport、reset_viewport）默认不注册，`--allow-sensitive` 或设置页开关开启
- 参数一律 JSON.stringify 注入为数据；结果经 `__FNAB_MCP__` 信封回读；错误映射 bridge 的 `failure.errorCode`
- 设置 → 安全 新增「MCP 服务」：启用开关（默认关）、端口（默认 18771）、允许局域网（默认仅 127.0.0.1）、允许敏感工具；gateway `POST /api/mcp` + 审计 `admin.mcp`；bridge `mcp-server.mjs` 管理子进程（启停/重启/退出）
- CLI 新增 `fn-agent-browser mcp --stdio ...`；HTTP 校验 Bearer 令牌（无效/吊销 401）与 Origin（不同源 403）；`GET /health` 探活
- 文档：`docs/6-mcp.md`（工具表、客户端配置、安全边界、验收清单）；README / SKILL.md / BETA / RELEASE 更新
- 测试 129/129（新增 `test/mcp.test.mjs` 6 项：脚本注入安全、信封解析、JSON-RPC 分发、stdio/HTTP mock、真 bridge 端到端）

## 1.2.1 已完成并安装（帮助页 MCP 快速接入）

- 帮助页新增「MCP 快速接入」段：显示 MCP 服务当前状态（未启用/已保存未运行/已启用 + 监听地址），未启用时提供「立即启用」一键开关
- 方式一 Streamable HTTP：`claude mcp add --transport http ...` 命令 + JSON 配置，一键复制
- 方式二 stdio：`node fnab-mcp.mjs --stdio ...` 命令 + Codex 配置，一键复制
- 「MCP 设置」「去创建令牌」快捷入口
- 创建远程令牌后的面板追加含令牌的 MCP 命令/配置（HTTP 命令、JSON 配置、stdio 命令、Codex 配置）四个一键复制按钮，与原有脚本接入命令并列
- 实测：本地预览页帮助面板显示正确、点「立即启用」后 toast「MCP 服务已启用」且状态刷新为已启用；安装版 1.2.1 的 www/index.html 含新段
- 测试 129/129

## 1.2.2 已完成并安装（MCP 1.2.1 测试报告 A1–A4 + 接管提示/接入类型）

- A1：MCP HTTP 在 dispatch 前先校验令牌（initialize/tools/list 也 401）；bridge 每次 run 前复检令牌，已吊销令牌对已建立连接立即失效
- A2：MCP `serverInfo.version` / `/health` 版本从 `version.txt`（或 `fpk/manifest`）动态读取
- A3：`page` 标签不存在时复用空间第一页并在结果附 `[page] ... using page "p1"` 说明，不再每次 newPage
- A4：MCP 层按 `inputSchema` 预校验必填/类型/枚举/范围，错误统一 `EGO_INVALID_ARGUMENT`
- 接管提示：bridge 空闲时排队通知并在下一轮以 stderr 返回；`wait_for_agent_control` 改为 1s 轮询，交还后返回并附交还通知
- 接入类型：auth 携带 `client`（mcp/cli/script）；`bridge_info.caller.client`；空间 callerName 与操作日志显示「令牌名 · MCP/CLI/脚本」
- 测试 131/131（mcp.test.mjs 8 项）

## 1.2.3 已完成并安装（综合报告 20261219-1619 Z1–Z9）

- Z1：远程调用方下载目录改为独立暂存 `<home>/remote-downloads/<token_key>/`（仅该目录在其白名单内），不再共享 `ego-state` 根；无法指向其他调用方目录
- Z2：`isInsideDirResolved` 用 realpath 解析后比较（下载 + 上传），符号链接逃逸被拒；远程宿主 `--allow-fs-read=<其暂存目录>` + `--allow-fs-write=<暂存目录>/waiters`（只读父目录，无法建链接）；上传白名单远程不再含共享下载目录
- Z3：远程 `page.waitForEvent("download")` 可用（waiters/ 可写）；文件落在自己的暂存目录
- Z4：`remoteSandboxArgs` 只给远程自己的暂存目录读权限（开关关闭时同样存在但为空/无共享数据），不再给共享下载目录
- Z5：`behavior: "default"` 对远程调用方拒绝；白名单校验用 realpath
- Z6：Chrome 启动 env 补 `LANG/LC_ALL=C.UTF-8`
- Z7：MCP HTTP `sameOrigin` 比较协议+主机+端口
- Z8：`bridgeInfo().spaces.total` 对远程 = 自己的空间数
- Z9：SKILL.md 更正宿主 fetch 断网、18770 默认仅本机、默认下载目录、MCP 文档引用（`skill --mcp` 说明）
- MCP：`additionalProperties: false` 生效（多余参数报 `EGO_INVALID_ARGUMENT`）
- 测试 132/132

## 1.2.5 已完成并安装（1.2.4 报告 Z10–Z12 + 残留项）

- Z10（高）：`server.mjs` 宿主退出处理改为调用 `pending.resolve()` 并清定时器（原来把 `{resolve,timer}` 当函数调 → `resolve is not a function` → 桥接崩溃）；`main.mjs` 加 uncaughtException/unhandledRejection 日志兜底；`fpk/cmd/main` 加 15s 看门狗（异常退出自动拉起，stop 取消）
- Z11：`resetSessions(profileId)` / `viewer.reset(profileId)` 按 Profile 清理，第二个 Profile 的 Chrome 冷启动不再打断其他调用方的 round
- Z12：MCP 子进程带 `FNAB_MCP_PARENT_PID` 看门狗，父进程消失即退出；新桥接启动时清理 ppid=1 的孤儿 `fnab-mcp.mjs --http`
- Z2 残留：每轮远程调用前清理远程可读目录（state/shots/remote-downloads/waiters）中的符号链接
- Z9：SKILL.md 去掉不存在的 `skill --mcp`，改为指向本文档 MCP 段/源码 `docs/6-mcp.md`
- MCP：`OPTIONS` 预检仅对同源回显 `Access-Control-Allow-Origin`
- 测试 136/136（新增 `test/z10-z12.test.mjs` 4 项）

## 1.2.7 已完成并安装（1804 报告 Z13 + 代理退出 + 启动顺序）

- Z13：`scrubSymlinks` 递归清理（深度 ≤ 8），子目录里的符号链接同样在每轮远程调用前清除
- `peercred-proxy.py` 处理 SIGTERM/SIGINT：stop 后代理进程退出并删除 socket
- 启动顺序：先就绪网关再监听调用方 socket，消除刚连上时网关尚未监听的竞态
- 测试 137/137（新增 Z13 用例）

## 1.2.8 已完成并安装（1854 报告 Z14/Z15）

- Z14：SDK 补丁 023（downloads.ts `hasOtherLiveWaiter` 仅删除普通文件，waiters/ 里的非空目录不再触发 EISDIR 使远程宿主崩溃）
- Z15：`main.mjs` 启动最开始注册 SIGTERM/SIGINT；`fpk/cmd/main stop` 按 socket 路径清理遗留 peercred-proxy；启动时残留代理清理覆盖 gateway socket；清理安装版现有 2 个孤儿代理
- 测试 138/138（新增 Z14 用例）

## 1.2.9 已完成并安装（代码复核 D1/D2/D5）

- D1 全链路超时（原：CDP send 无定时、轮次超时默认 0、CLI/remote-client 等待无上限，页面卡死时 Skill 调用方永久假死）：
  - `src/bridge/cdp.mjs`：`send()` 默认 30s 超时（`FNAB_CDP_TIMEOUT_MS`，0 关闭），超时删除 pending 并 reject；`#sdkPending` 30s 清理
  - `src/bridge/server.mjs`：轮次超时默认 10 分钟（`FNAB_ROUND_TIMEOUT_MS=0` 关闭），超时杀宿主并向调用方返回 `done code=1` + `failure.errorCode=FNAB_ROUND_TIMEOUT`
  - `src/host/main.mjs`：ego 调用默认 120s 超时（`FNAB_EGO_CALL_TIMEOUT_MS`），超时返回 `EGO_OPERATION_FAILED`
  - `src/cli/main.mjs`：等待轮次默认 11 分钟（`FNAB_CLI_TIMEOUT_MS`，`--repl` 同样生效；`FNAB_CLI_TIMEOUT`）；自动拉起桥接等待 5s→30s
  - `remote-client.mjs`：等待轮次默认 11 分钟（`FNAB_CLI_TIMEOUT_MS`）
- D2 `src/bridge/server.mjs`：`entry.chain` 的轮次启动包裹 try/catch（错误写 stderr + `done code=1` 并 resolve），链尾追加 `.catch`，一次同步异常不再毒化该调用方后续所有轮次
- D5 接管不可绕过：`state.mjs` 空间新增 `userHold`；手机页面 `hand-off` 置 `true`、`hand-back` 置 `false`；`claimTaskSpace`/`takeOverTaskSpace` 在 `userHold` 时返回 `EGO_TASK_SPACE_USER_IN_CONTROL`；Agent 自己 `handOffTaskSpace()` 后的 `takeOverTaskSpace()` 仍可用（userHold 保持 false）
- 测试 143/143（新增 `test/d1-d2-d5.test.mjs` 5 项）
- 安装版 1.2.9 实测（安装版源码私有实例 + 安装版 CLI）：
  - D1 CLI 等待超时：假桥不回包时 `FNAB_CLI_TIMEOUT_MS=300` → `{"ok":false,"errorCode":"FNAB_CLI_TIMEOUT"}`
  - D1 轮次超时：`FNAB_ROUND_TIMEOUT_MS=3000` 跑 `await new Promise(()=>{})` → `FNAB_ROUND_TIMEOUT` + stderr `round timed out after 3000ms`；同一调用方下一轮 `listTaskSpaces()` 正常（AFTER=0）
  - D1 桥接 CDP 超时：页面 `while(true)` 冻结渲染进程后 `snapshot()` → `SNAP=EGO_OPERATION_FAILED|CDP command Page.getFrameTree timed out after 300ms|ms=1205`（不再挂死）
  - D2 链恢复：`spawn` 同步抛错时两轮均收到 `done code=1`（doneCount=2，调用方队列未被毒化）
  - D5 手机接管：`POST hand-off` 后 `takeOverTaskSpace`/`claimTaskSpace` 均返回 `EGO_TASK_SPACE_USER_IN_CONTROL`；`hand-back` 后 `takeOverTaskSpace` 恢复 ok；Agent 自己 `handOffTaskSpace()` → `takeOverTaskSpace()` 仍 ok

## 1.2.10 已完成并安装（1728 报告 Z16–Z18）

- Z16（中）接管期间路由冻结：`GATED_METHODS` 加入 `setRoute` / `clearRoutes` / `handOffTaskSpace`（control=user 时返回 `EGO_TASK_SPACE_USER_IN_CONTROL`）；`wireFetch` 与 `spaceHasRoutes` 在 `space.control === "user"` 时跳过路由规则，接管前装好的 page.route 在用户持有期间暂停、手机刷新走真实服务器，交还后恢复；网关 hand-off/hand-back 触发 `refreshNetworkPolicy()`
- Z17（中，1.2.9 引入）移除 `forwardSdkMessage` 对 `#sdkPending` 的 30 秒清理定时器：转发给 SDK 的 CDP 请求由 SDK 自己的 `timeout` 计时，超过 30 秒的 `page.cdp` / `page.goto` 不再被桥接提前丢弃响应；桥接自身 `send()` 的 30 秒超时保留（只影响桥接侧 CDP，如冻结页面的 snapshot/画面抓取）
- Z18（低，1.2.9 引入）CLI `--repl` 在 `FNAB_CLI_TIMEOUT` 时销毁连接、关闭 readline 并以 rc=1 退出，迟到的 `done` 不再算到下一行；与 remote-client 行为一致
- 文档：`skill/SKILL.md` 补充超时说明（10 分钟轮次上限、FNAB_ROUND_TIMEOUT_MS/FNAB_CDP_TIMEOUT_MS/FNAB_EGO_CALL_TIMEOUT_MS/FNAB_CLI_TIMEOUT_MS、page.cdp/page.goto 自带 timeout 不受 30s 限制）与接管规则（setRoute/clearRoutes 被拒、既有路由暂停）；README/BETA/QA 同步
- 测试 146/146（新增 `test/z16-z18.test.mjs` 3 项）
- 安装版 1.2.10 实测：
  - Z16：安装版源码私有实例（网关 dev + 夹具服务器）——接管前 route fulfill `ROUTED`（/only 命中 0）；hand-off 后 `SET=CLEAR=HANDOFF=EGO_TASK_SPACE_USER_IN_CONTROL`；手机 reload 命中真实服务器（hits=1）；hand-back 后页面显示 `SERVER`，再 goto /only 恢复 `ROUTED`
  - Z17：安装版 31 秒 `page.cdp("Runtime.evaluate", awaitPromise, timeout 45000)` → `Z17=31|ms=31011`
  - Z18：安装版 `FNAB_CLI_TIMEOUT_MS=400` 三行 `--repl --json` → 仅 1 个 `FNAB_CLI_TIMEOUT` 文档、无错位输出、rc=1

## 1.2.11 已安装（1914 报告附带观察）

- 跨宿主迟到 CDP 回答串线（1.2.8 与 1.2.10 存在、1.2.9 因 30 秒清理不复现）：`CdpConnection.dropSdkPending(callerKey)` 删除该调用方在 `#sdkPending` 里的记账；`cdp-hub` / `profile-pool` 透传；`server.mjs` 在宿主 `onExit`、轮次超时杀宿主、客户端断开、以及 `done`（一轮结束）时调用 `onCallerIdle(key)`（`main.mjs` 接到 `cdp.dropSdkPending`）。旧宿主迟到的响应被丢弃，不再落到新宿主编号相同的请求上；被放弃请求占用的桥接内存也随轮次/宿主回收
- 客户端中途断开时补写 `round.end`（`reason: "client-disconnect"`），审计不再缺结束事件
- 1914 报告复验：1.2.10 的 Z16/Z17/Z18 全部通过、无新发现
- 测试 148/148（新增 `test/stale-sdk.test.mjs` 2 项；另修了 3 个测试自身在并发下的竞态：`test/helpers.mjs` stopBridge 清理加重试、`bridge-peer-auth` 拒绝用例容忍代理提前关闭）
- 私有实例 1.2.11 实测（仓库源码 + 仓库 CLI）：宿主 1 发 8 秒 `page.cdp` 请求，3.5 秒杀客户端；新宿主同样前缀的 6 秒请求 → `NEW-RESPONSE=222|ms=6007`，审计有 `round.end reason=client-disconnect`；对照安装版 1.2.10 源码同一脚本 → `NEW-RESPONSE=111|ms=5103`（迟到回答串线）且无 client-disconnect 记录
- 安装：`dist/fn-agent-browser-1.2.11.fpk` 已由管理员于 23:11 安装并运行（version.txt=1.2.11）；1.2.12 在此基础上补安装/卸载向导并安装

## 1.2.12 已安装（安装引导 + 卸载数据选择）

- 安装引导：`fpk/wizard/install`（stepTitle「安装 Agent 浏览器」，tips：应用用途 / 首次使用三步 / 默认安全设置与数据位置与卸载默认保留）；`cmd/install_callback` 写入安装日志提示
- 卸载向导：`fpk/wizard/uninstall`（stepTitle「卸载 Agent 浏览器」，radio `wizard_data_action` 默认 `keep`，可选 `delete`；提示保留项与共享目录不受影响）
- 卸载脚本：`cmd/uninstall_init` 先 `main stop` 停桥接/Chrome/看门狗；`cmd/uninstall_callback` 默认保留 `@appdata/fn-agent-browser`，仅 `wizard_data_action=delete` 且路径确认为 `*/@appdata/fn-agent-browser` 时清空（隐藏文件一并清理）
- 测试 151/151（新增 `test/wizard.test.mjs` 3 项：wizard JSON 结构、keep/delete/路径防护、uninstall_init 调用 stop）
- 安装版 1.2.12 实测：`dist/fn-agent-browser-1.2.12.fpk` 含 `wizard/install`、`wizard/uninstall`；安装后 `/var/apps/fn-agent-browser/wizard/{install,uninstall}` 存在且为最新内容；`fn-agent-browser --version`/bridgeInfo 均为 1.2.12、运行正常；appcenter-cli uninstall 现在提示「Failed to uninstall ..., please uninstall it from Web UI.」（说明卸载向导已生效，需在 Web/App 应用中心里选保留/删除数据）；用假数据目录直接跑安装版 `uninstall_callback`：keep 保留全部文件（含隐藏文件）、delete 清空目录
- 注意：因为有了 `wizard/uninstall`，`appcenter-cli uninstall` 不能再非交互卸载；开发侧换包可用 Web UI 卸载（可选保留/删除数据）后 `install-fpk`，或直接 `install-fpk` 覆盖升级

## 已知未完成（现行口径，2026-12-30）

- 签名打包需飞牛开发者中心证书；`--nosign` 仅本地调试，不能替代签名包或商店候选包。商店候选须显式确认再分发风险后构建，仍须签名与真机验收。
- fnOS 真机验收待做：网关 socket 组归属、flock/管理器超时、同意向导、NODE_BIN 变化后 stop、viewer 策略失败不累积 session、UI v1 视觉（胶囊标签/毛玻璃底栏/首页九宫格/双卡文件管理，桌面+手机、深浅色），清单见 `docs/QA.md`、`docs/BETA.md`。
- 多令牌隔离、重启后 Profile 持久、回环开关等复测随真机验收一并完成。
- 上架素材截图需真机拍摄。

## 手机端功能速查（1.2.44，历史）

> 历史界面描述，仅适用于 1.2.44 当时版本；现行 UI v1 以真机验收为准（胶囊标签、毛玻璃底栏、首页九宫格、双卡文件管理，见 `docs/QA.md` / `docs/BETA.md` 视觉验收项）。

顶部为空间选择、状态徽标（控制方名称在徽标提示中）与「接管/交还」按钮；底栏为 键盘 / 回车 / 退格 / 指针 / 更多 5 个按钮；设置页为 授权 / 令牌 / 安全 / 资源 / 日志 / 关于；日志为 NAS 本地时间并显示 Agent 名与空间名。
