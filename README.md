# Agent 浏览器（fn-agent-browser）

在飞牛 NAS 上运行的真实浏览器。可以自己打开网页，也可以让已授权的 AI Agent 在同一页面继续操作。网页从 NAS 发起访问，能使用 NAS 可达的内网服务。需要登录或人工确认时，在飞牛 App 里接管，完成后再交还。

支持**按任务空间切换 User-Agent 与视口/触控模拟**（默认 / 桌面 Chrome·Safari / Android·通用 Mobile / iPhone·iPad Safari，默认联动对应视口与触控）：手机端在「设置 → 安全 → User-Agent / 视口切换」选择当前空间预设，Agent 用 `page.setUserAgent("ios-safari")`、`page.getUserAgent()`、`page.resetUserAgent()`，MCP 用普通级别工具 `set_user_agent` / `get_user_agent` / `reset_user_agent`。不影响其他空间与 Cookie/登录态。

接管后点地址栏左侧「首页」，可输入网址或 IP、管理最多 12 个常用快捷入口、重访最近 5 个网址。点「收藏夹 → 收藏当前页」，核对名称和网址后保存，可编辑、删除或点击访问。点「历史」按网址查找、单条删除或清空。访问会在当前标签打开。首页是本地面板，不会自动替换任务页面。

列表按飞牛用户和浏览器环境分别保存。同一用户在同一环境的多个任务间共用。自动记录仅限接管时看到的当前标签，保留最近 200 个不同网址。不会保存查询参数、片段或网页标题，一些敏感或复杂路径也会跳过。依赖参数的网址请用地址栏直接访问。详见 [隐私说明](docs/PRIVACY.md)。

## 接管时传文件

1. 管理员在「设置 → 安全」按需开启接管上传或接管下载。两个开关默认关闭，与 Agent 文件权限分开。
2. 手机或电脑接管后，在目标网页打开上传表单，点「首页 → 文件 → 选择文件」。多个可用控件时按页面顺序选择。文件会交给当前网页，部分网站还需在网页中提交。仅支持 HTTP(S) 主文档中前 20 个可用的标准文件控件。
3. 下载前先点「首页 → 文件 → 接收下载」，再回网页点击下载链接。重新打开「文件」查看进度或取消，完成后选择应用文件目录或当前管理员已获读写授权的共享目录，点「保存」。共享目录可先在「设置 → 安全」授权。同名文件不会覆盖。保存目录需支持硬链接。
4. 单文件上限 64 MiB，同时最多暂存 8 项。接收窗口和暂存期限各 10 分钟。接收期间同一环境只接收当前标签主框架的下载，避免同时运行其他下载任务。切换标签、交还控制权、撤销权限或关闭服务会清理相关暂存，请先提交或保存。网页接收文件后清除暂存不能撤回网页已读取的数据。

## 安装

1. 优先通过飞牛应用中心安装已签名的正式包 `fn-agent-browser-<版本>.fpk`；本地调试或手动安装签名包时，可选择 `dist/signed/fn-agent-browser-<版本>-signed-local.fpk`（开发调试可使用 `npm run build-fpk` 生成未签名调试包）。
2. 安装会自动带上依赖 `nodejs_v22`。首次安装约 345MB 磁盘、158MB 包体（内含 Chrome for Testing 159，不联网下载）。
3. 安装后在应用中心启动「Agent 浏览器」，桌面/手机打开即可。

> 管理功能仅供管理员使用。升级前备份配置、浏览器数据和必要的任务信息，并确认可以中断当前会话。使用应用中心手动覆盖升级，不要先卸载。升级后核对版本、授权与登录态，不能假定进行中的任务会恢复。
> 从 1.2.29 或 1.2.30 升级前，请先结束任务并备份应用数据。旧版自定义下载目录若缺少授权用户 UID，或未通过共享目录及读写权限校验，升级后将重置目录并关闭下载。请由管理员重新授权、选择目录并开启下载。已授权的普通本机用户只能运行隔离任务，不能再通过本机接口管理应用。
>
> 安装时会显示「安装 Agent 浏览器」引导页（用途、首次使用步骤、默认安全设置与数据位置）；卸载时会显示「卸载 Agent 浏览器」向导，可选择**保留数据（默认）**或**删除全部数据**（应用数据目录 `@appdata/fn-agent-browser`：授权、令牌、浏览器登录态、日志、截图；共享目录里的下载文件不受影响）。

## 首次设置

1. 打开应用 → 底部「更多」→「设置」→「授权」。
2. **本机 Agent**：勾选要允许运行命令行的系统用户（例如你的管理员账号），保存。普通授权 UID 仅可运行任务，命令行管理限 root，也可使用管理员面板。
3. **远程 Agent**：在「令牌」页输入名称 → 创建令牌，复制只显示一次的 `fnab_...` 令牌和连接命令。可随时吊销。
4. 安全开关：「允许浏览器访问本机回环地址」默认关闭；只在需要访问 NAS 本机服务时临时打开。

## 怎么接入 Agent

### 本机（NAS 上的任意已授权系统用户）

```bash
fn-agent-browser nodejs <<'JS'
const task = await createTaskSpace("查一下价格");
const page = task.page("p1");
await page.goto("https://example.com/");
console.log(await page.snapshot());
JS
```

- 命令在 `/usr/local/bin/fn-agent-browser`（由应用自动链接）。
- 脚本 API 与 ego-lite 的 ego-browser 一致：`createTaskSpace/useTaskSpace`、`page.goto/click/fill/snapshot`、弹窗、对话框、iframe 等。运行 `fn-agent-browser skill` 查看 fnOS 使用指南，`fn-agent-browser skill --sdk` 查看完整 SDK 参考。
- 一个脚本一轮；跨轮状态靠空间名（`useTaskSpace("名字")`）保持。
- 机器可读输出：`fn-agent-browser nodejs --json` 输出单个 JSON 文档（含错误码）；`--repl` 单连接逐行执行脚本。`await bridgeInfo()` 可查询版本、Chrome 版本、调用方身份与空间数。
- 超时：一轮脚本默认最长 10 分钟（超时返回 `FNAB_ROUND_TIMEOUT`）；`page.cdp`/`page.goto` 按你传入的 `timeout` 等待，不受 30 秒限制；桥接自身抓帧/冻结页 snapshot 等 CDP 调用默认 30 秒超时；CLI / remote-client 等待一轮默认 11 分钟（超时返回 `FNAB_CLI_TIMEOUT`）。管理员可用环境变量 `FNAB_ROUND_TIMEOUT_MS`、`FNAB_CDP_TIMEOUT_MS`、`FNAB_EGO_CALL_TIMEOUT_MS`、`FNAB_CLI_TIMEOUT_MS` 调整（0 关闭）。

### 远程（另一台机器）

```bash
fn-agent-browser nodejs --remote <NAS地址>:18770 --token fnab_xxxxxxxx <<'JS'
console.log(await listTaskSpaces());
JS
```

- 也可用环境变量 `FNAB_REMOTE=host:port`、`FNAB_TOKEN=...`。
- 远端机器不需要安装整个仓库：拷贝仓库根目录的 `remote-client.mjs`，`node remote-client.mjs --remote host:18770 --token fnab_... < script.js` 即可（Node ≥18，无依赖）。
- 远程调用方截图默认返回 base64 PNG；显式传 `path` 时写入自己的输出目录并返回路径（本机调用方默认写入 NAS 的 `shots/` 并返回文件路径，可用 `encoding: "base64"` 取 base64）。
- 18770 为明文 TCP，默认只监听 NAS 本机 127.0.0.1；需要局域网其他机器接入时在「设置 → 安全」打开「允许局域网访问远程端口」。外网请走 SSH 隧道 / Tailscale / WireGuard。
- 安全提示：持有令牌的远程 Agent 可以在 NAS 上以 `fn-agent-browser` 用户身份运行任意 Node 脚本（受该用户文件权限限制），请只发给可信的 Agent，用完及时吊销。
- 每个令牌/系统用户只能看到自己的任务空间。

- MCP 接入（1.2.0 起）：`fnab-mcp.mjs`（仓库根目录，单文件无依赖）对外提供 stdio 与 Streamable HTTP 两种传输，把浏览器能力暴露为类型化工具（snapshot/goto/click/fill/screenshot 等，敏感工具默认关闭）。
  - stdio：`node fnab-mcp.mjs --stdio --remote <NAS>:18770 --token fnab_...`（或 `fn-agent-browser mcp --stdio ...`）。
  - HTTP：应用「设置 → 安全 → MCP 服务」启用（默认关，端口 18771，默认仅本机），客户端用 `Authorization: Bearer <令牌>` 调 `POST /mcp`。
  - 交还后使用 `list_pages` 确认当前标签，以指定 `page` 重新取快照。若标签已关闭，不会再误用另一页。详见 `docs/6-mcp.md`。

### 让 Agent 自己知道怎么用

把 `fn-agent-browser skill` 的输出（或 `skill/SKILL.md`）放进 Agent 的系统提示/技能目录即可。

## 手机端操作

- 顶部：选择空间、查看状态，点「接管」或「交还」。窄屏飞牛 App 从「更多 → 设置」打开管理面板。
- 输入后马上交还，若显示「同步中…」，请等最后一次操作送达；仍可暂停。若出现「输入已暂停」，请核对网站的提交结果，确认后再点「已核对，恢复」。恢复不会重发先前的输入。中途切换任务不会把旧的交接请求带到新任务。
- 有独立滚动区时从要阅读的区域开始滑动。指针模式先将箭头移到目标区域再双指滚动。
- 触屏模式：单指拖动滚动（带惯性）、轻点点击、双指捏合 1×–4× 缩放、放大后单指拖动画布。
- 「指针」触摸板模式：小箭头指针，滑动相对移动，轻点点击，双指滑动滚动页面。
- 「键盘」：点页面输入框会自动弹出手机键盘并转发中文输入法；也可手动点「键盘」开关。输入法回车/退格/方向键均转发；组合输入有预览条。
- 「选字」：在页面上拖动框选文字，弹出复制面板。
- 在「更多」选择「沉浸模式」，无需 WebView 支持全屏。也可选择「全屏」，请求失败会回退到沉浸模式。点右上角「退出沉浸」或「退出全屏」返回。
- 沉浸时保留接管状态和「交还」。点「工具栏」显示地址、标签和按键，约 4.5 秒无操作后收起。输入地址、使用键盘或操作弹层时暂停自动收起。
- 外观跟随系统/飞牛 App 深浅色；横屏时上下栏自动隐藏，顶部「工具栏」按钮可调出/收起。
- 观察模式下只能看；点「接管」后才能操作，此时 Agent 的调用会被暂停（包括改/清 `page.route` 与抢回控制权；接管前装的网络路由也会暂停生效，页面刷新看到真实内容），交还后继续。

## 空闲与唤醒

每个标签最后一次收到画面请求约 60 秒后停止推送并释放缓存画面。重新观看会自动恢复。此时页面通常还在运行，后台脚本仍可消耗资源。

### 设置 → 资源

管理员在手机或桌面打开「设置 → 资源」，选择浏览器环境（Profile）。每个环境单独保存自动休眠开关和空闲时间，默认开启、30 分钟，可设 1–1440 整数分钟。点「保存设置」立即生效并写入原有的私有状态文件。关闭自动休眠仍可手动休眠。

1. 查看状态、共享任务数和当前阻止休眠的原因。进入资源页会暂停本机观看。若刚刚还在看画面，请等上一帧请求结束再操作。
2. 默认仅空白页和无任务页面可回收。对于普通只读 HTTP(S) 页面，请先核对任务和标签，确认当前网址可安全重复 GET，再点「授权重开」。授权仅对这个环境、标签和完整网址有效，可撤销，随 bridge 重启失效。只接受简单英文、数字、下划线、连字符路径及可选的 HTML 后缀。含账号密码、参数、片段、转义路径、长标识或常见敏感操作词的地址会被拒绝。
3. 点「立即休眠」并确认，或等待空闲达到阈值（检查周期最长 30 秒）。同一环境下的任务一起休眠。任一任务仍在观看、接管或无法确认安全，整个环境都会保留。执行 AI / MCP 脚本期间暂停所有回收检查。手动休眠也遵守这些保护。
4. 休眠后，查看任务列表、刷新页面和旧画面请求都不会唤醒。点「唤醒环境」、资源页「唤醒」或再次调用 AI 可使用原用户数据目录恢复。标签仍归各自任务。

### 部署限制

显式设置以下变量会覆盖相应的界面权限，修改变量需重启 bridge。**重启服务会清空任务空间**，请先结束工作。

| 变量 | 部署行为 |
| --- | --- |
| `FNAB_IDLE_MINUTES` | 锁定所有环境的自动休眠设置。可用小数，最短 1 秒。设为 `0` 或无效值同时禁用手动和自动休眠，不影响停采集。 |
| `FNAB_IDLE_ORIGINS` | 仅允许管理员指定的只读站点首页及空白页，界面不能扩展范围。用逗号分隔，如 `https://docs.example.org/,https://news.example.org/`。空字符串禁止网页重开。 |

- 遇到表单控件、可编辑区域、子框架、画布、音视频、可见的 Shadow DOM、未完成加载、未知页面或检查失败会保留进程。自定义路由、UA、视口及触控配置也会阻止回收。在途传输阻止对应环境休眠。完成或取消后恢复常规空闲检查，仍需交还控制权并符合只读页面等条件。
- 浏览器无法可靠识别脚本内存中的草稿、封闭组件或后台工作。不要把编辑器、交易、认证跳转或含敏感信息的站点列入允许列表。恢复只新建标签并请求获准的原网址，不重放表单、点击、历史导航或输入。页面仍需通过当前网络策略。加载失败时可能只剩空白页。
- 恢复清单仅存于 bridge 内存。持久 Cookie 与本地存储通常可复用，临时登录、滚动位置、页面内存、CDP 会话及旧标签 ID 不保证保留。唤醒后请重新获取标签与元素。

## 打包

```bash
npm test                 # 单元/集成测试
npm run fetch-chromium   # 首次：下载 Chrome for Testing 159 到 vendor/chromium
npm run build-sdk        # 首次：按锁定提交构建 ego-lite SDK 到 vendor/ego-sdk
npm run build-fpk        # 本地调试打包：dist/debug/fn-agent-browser-<version>-unsigned-debug.fpk
npm run build-fpk -- signed  # 使用本机开发者证书签名打包：dist/signed/fn-agent-browser-<version>-signed-local.fpk
```

从源码构建的完整说明（环境要求、固定版本、如何核对发布包、商店风险确认参数）见 [`BUILD.md`](BUILD.md)。

正式签名、结构检查和平台验签见 [`BUILD.md`](BUILD.md)；第三方许可风险与商店先例说明见 [`docs/DISTRIBUTION.md`](docs/DISTRIBUTION.md)。

## 使用验收

开通步骤、真机验收清单与安全边界见 [`docs/BETA.md`](docs/BETA.md) 与 [`docs/QA.md`](docs/QA.md)。

## 常见问题

- **打开是空白/等待 Agent 任务**：还没有 Agent 创建空间，让 Agent 先 `createTaskSpace`。
- **命令行提示 uid 未授权**：在应用「授权」面板勾选该用户或填写 uid。
- **远程连不上**：确认端口 18770 可达、令牌未吊销；令牌只在创建时显示一次，丢了就吊销重建。
- **页面打不开内网地址**：默认屏蔽 127.0.0.1/localhost/169.254.169.254；需要时在面板临时允许回环。
- **手机键盘不弹**：先点「接管」。点「键盘」按钮会自动聚焦页面上第一个可见输入框（默认输入目标）；点页面里的输入框可直接弹出；点非输入区域会自动收起键盘；若只是假焦点会再点一次「键盘」重试。
- **为什么包这么大**：内嵌完整 Chrome for Testing（约 300MB 二进制），避免安装时联网下载和版本漂移。

## 许可

本仓库自有代码以 MIT 许可发布（见 `LICENSE`，`Copyright (c) 2026 Lwn666`）。内嵌/依赖的第三方组件及分发核查结论详见 [`docs/DISTRIBUTION.md`](docs/DISTRIBUTION.md)：
- **ego-lite SDK**（`citrolabs/ego-lite`，锁定提交 `aa6659cf86bb3e0e16625baa1d5785bbad0e38f5`，应用本地补丁 `patches/001`–`025`）：MIT，`Copyright (c) 2026 CitroLabs`；随包附 `ego-lite-LICENSE` 与 `ego-lite-PATCHES.txt`（不含其闭源桌面浏览器安装包）。
- **Acorn 8.17.0**（捆绑在 `vendor/ego-sdk/index.js` 中）：MIT，`Copyright (C) 2012-2022 by various contributors (see AUTHORS)`；随包附 `acorn-LICENSE` 与 `acorn-AUTHORS`。
- **Chrome for Testing 159.0.8154.112 linux64**：由 `scripts/fetch-chromium.mjs` 从 Google 官方源下载，打包时已移除 `WidevineCdm`；但二进制再分发许可**尚未取得**，当前候选包仅限本地验证。
- **`web/vendor/trim-web-app.js`（`@trimjs/web-app@0.7.0`）**：来自 npm 公开包，但包内未声明 `license` 且无 LICENSE 文件，随包再分发条件**待向飞牛确认**。
