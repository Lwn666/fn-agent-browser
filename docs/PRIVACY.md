# 隐私说明（fn-agent-browser）

版本：1.2.24

本应用在飞牛 NAS 本地运行，应用自身不收集、不上传任何用户数据。下面列出它会保存的全部数据、位置、保留时间与删除方式。

## 1. 保存什么

- **应用设置 `state.json`**：已授权的 NAS 用户 uid、远程令牌的 SHA-256 哈希（不保存令牌明文）、令牌名称与绑定的浏览器 Profile、各安全开关、下载目录、最近使用时间。位于 `/vol1/@appdata/fn-agent-browser/state.json`（目录 0700，文件仅应用用户可读写）。
- **操作日志 `audit.log`**：时间、调用方（uid 或令牌名称）、方法名、任务空间名称与结果码。位于 `/vol1/@appdata/fn-agent-browser/audit.log`（0600）；单文件到 4 MB 轮转，保留 1 份历史文件。
- **浏览器 Profile（每个 Profile 一个 Chrome user-data-dir）**：Cookie、登录态、缓存、LocalStorage 等，用于保持登录；默认 Profile 在 `/vol1/@appdata/fn-agent-browser/chrome-profile/`，其他 Profile 在 `/vol1/@appdata/fn-agent-browser/profiles/<id>/chrome-profile/`。
- **截图与临时文件**：Agent 或手机端截取的画面，位于 `/vol1/@appdata/fn-agent-browser/shots/`（以及各远程调用方自己的输出目录）。
- **远程 Agent 通过浏览器访问的页面数据**：属于被访问网站的常规浏览器数据，只存在上述 Profile 目录中。

## 2. 存在哪里

全部在 NAS 本机的应用数据目录 `/vol1/@appdata/fn-agent-browser/`（0700，仅应用运行用户可访问）。应用不向任何外部服务器发送这些数据。

## 3. 保留多久

- 设置的授权用户、远程令牌与 Profile：一直保留到你在设置中吊销/删除，或卸载时选择「删除全部数据」。
- 操作日志：按 4 MB 轮转，最多保留当前文件与 1 份历史文件。
- 截图：启动时与运行中自动清理超过 24 小时的旧文件。
- 下载目录（默认 `应用文件/fn-agent-browser`）：由你管理，卸载时保留，需在文件管理中手动删除。

## 4. 怎么删除

- 设置 → 远程令牌：吊销单个令牌（解除其 Profile 绑定）。吊销不会删除该 Profile 的目录与登录态（便于新建令牌继续使用）；不再需要时请到「设置 → 安全 → 浏览器 Profile」手动删除。
- 设置 → 安全 → 浏览器 Profile：删除不再使用的 Profile（会关闭对应 Chrome 进程并删除目录与 Cookie/登录态）。
- 卸载应用：在应用中心的卸载向导选择「删除全部数据」，会清空 `/vol1/@appdata/fn-agent-browser/`；选择「保留数据」则保留，以便重装后继续使用。
- 共享目录 `应用文件/fn-agent-browser` 里的下载文件不受卸载影响，请自行在文件管理中删除。

## 5. 对外网络请求

- 应用自身不发起任何统计、遥测或更新检查请求，也不向飞牛或第三方上传日志。
- 内嵌的 Chrome for Testing 159 用于加载 Agent 指定的网站；应用以 `--disable-background-networking`、`--disable-component-update`、`--disable-sync`、`--no-pings`、`--metrics-recording-only`、`--disable-domain-reliability` 等参数关闭 Chrome 自身的后台更新、同步与指标请求。访问具体网站时产生的常规请求由该网站按其自身隐私政策处理。
- 飞牛开放平台授权（`trim.file.sharedAccess` / `trim.file.path`）只在你点击「选择文件夹授权」时调用，用于把下载目录限定到你显式选择的共享文件夹。

## 5.1 User-Agent / 设备模拟说明

应用提供按任务空间的 User-Agent 与视口/触控模拟（桌面、Android、iPhone、iPad 等预设），仅用于让网站在 NAS 浏览器上返回兼容的页面版本，不用于绕过网站风控、登录校验或反自动化检测。切换只改变浏览器向站点声明的 UA/视口/触控能力，不改变 IP 地址、Cookie/登录态或网络策略；每空间配置只存在内存中，重启后恢复默认。不修改其他浏览器指纹（window.chrome、vendor、WebGL、插件列表等仍保留 Chromium 特征），也不用于反检测。接管时手机端目前通过鼠标事件注入，某些只认真实触摸事件的控件可能不响应。

## 6. 远程 Agent 的可见范围

- 本机已授权用户可驱动默认 Profile 与为其创建的任务空间。
- 每个远程令牌绑定独立的浏览器 Profile；持有该令牌的 Agent 只能看到自己 Profile 下的页面内容、截图与任务空间，看不到默认 Profile 的登录态或其他调用方的空间。
- 远程令牌持有者可在 NAS 上以应用用户身份运行脚本（受限的独立用户/网络命名空间与 Node 权限模型）；请只把令牌发给可信的 Agent，不用时及时吊销。
