# 隐私说明（fn-agent-browser）

版本：1.2.31

本应用在飞牛 NAS 本地运行，应用未设置运营方遥测。授权 Agent 可通过脚本或 MCP 取得页面正文、截图和操作结果，并可能将其传至你配置的第三方服务。请自行核对接收方的保存和删除规则。下面列出主要数据、位置、保留时间与删除方式。

## 1. 保存什么

- **应用设置 `state.json`**：已授权的 NAS 用户 uid、远程令牌的 SHA-256 哈希（不保存令牌明文）、令牌名称与绑定的浏览器 Profile、各安全开关、下载目录、最近使用时间。位于 `/volN/@appdata/fn-agent-browser/state.json`（目录 0700，文件仅应用用户可读写）。
- **操作日志 `audit.log`**：时间、调用方（uid 或令牌名称）、方法名、任务空间名称与结果码。位于 `/volN/@appdata/fn-agent-browser/audit.log`（0600）；单文件到 4 MB 轮转，保留 1 份历史文件。
- **浏览器 Profile（每个 Profile 一个 Chrome user-data-dir）**：Cookie、登录态、缓存、LocalStorage 等，用于保持登录；默认 Profile 在 `/volN/@appdata/fn-agent-browser/chrome-profile/`，其他 Profile 在 `/volN/@appdata/fn-agent-browser/profiles/<id>/chrome-profile/`。
- **截图与临时文件**：Agent 或手机端截取的画面，位于 `/volN/@appdata/fn-agent-browser/shots/`（以及各远程调用方自己的输出目录）。
- **远程 Agent 通过浏览器访问的页面数据**：属于被访问网站的常规浏览器数据，只存在上述 Profile 目录中。

## 2. 存在哪里

配置和浏览器数据默认位于 NAS 本机的应用数据目录 `/volN/@appdata/fn-agent-browser/`（0700，仅应用运行用户可访问）。卷号 N 由安装位置决定。下载也可能位于共享目录。

## 3. 保留多久

- 设置的授权用户、远程令牌与 Profile：一直保留到你在设置中吊销/删除，或卸载时选择「删除全部数据」。
- 操作日志：按 4 MB 轮转，最多保留当前文件与 1 份历史文件。
- 截图：启动时与运行中自动清理超过 24 小时的旧文件。
- 下载目录（默认 `应用文件/fn-agent-browser`）：由你管理，卸载时保留，需在文件管理中手动删除。

## 4. 怎么删除

- 设置 → 远程令牌：吊销单个令牌（解除其 Profile 绑定）。吊销不会删除该 Profile 的目录与登录态（便于新建令牌继续使用）；不再需要时请到「设置 → 安全 → 浏览器 Profile」手动删除。
- 设置 → 安全 → 浏览器 Profile：删除不再使用的 Profile（会关闭对应 Chrome 进程并删除目录与 Cookie/登录态）。
- 卸载应用：在应用中心的卸载向导选择「删除全部数据」，会清空 `/volN/@appdata/fn-agent-browser/`；选择「保留数据」则保留，以便重装后继续使用。
- 共享目录 `应用文件/fn-agent-browser` 里的下载文件不受卸载影响，请自行在文件管理中删除。

## 5. 对外网络请求

- 应用自身不发起任何统计、遥测或更新检查请求，也不向飞牛或第三方上传日志。
- 内嵌的 Chrome for Testing 159 用于加载 Agent 指定的网站；应用以 `--disable-background-networking`、`--disable-component-update`、`--disable-sync`、`--no-pings`、`--metrics-recording-only`、`--disable-domain-reliability` 等参数关闭 Chrome 自身的后台更新、同步与指标请求。访问具体网站时产生的常规请求由该网站按其自身隐私政策处理。
- 飞牛开放平台授权（`trim.file.sharedAccess`、`trim.file.path`、`trim.file.userAcl`）用于选择目录、展示路径、复核应用授权和当前用户权限。启动和操作时也可能调用 NAS 本地 API。

## 5.1 User-Agent / 设备模拟说明

应用提供按任务空间的 User-Agent 与视口/触控模拟（桌面、Android、iPhone、iPad 等预设），仅用于让网站在 NAS 浏览器上返回兼容的页面版本，不用于绕过网站风控、登录校验或反自动化检测。切换只改变浏览器向站点声明的 UA/视口/触控能力，不改变 IP 地址、Cookie/登录态或网络策略；每空间配置只存在内存中，重启后恢复默认。不修改其他浏览器指纹（window.chrome、vendor、WebGL、插件列表等仍保留 Chromium 特征），也不用于反检测。接管时手机端目前通过鼠标事件注入，某些只认真实触摸事件的控件可能不响应。

## 6. 远程 Agent 的可见范围

- 本机已授权用户可驱动默认 Profile 与为其创建的任务空间。
- 每个远程令牌默认新建 Profile，复用同一 Profile 会共享登录态；持有该令牌的 Agent 只能看到自己 Profile 下的页面内容、截图与任务空间，看不到默认 Profile 的登录态或其他调用方的空间。
- 远程令牌持有者可在 NAS 上以应用用户身份运行脚本（受 Node 权限模型限制，系统不支持 unshare 时网络隔离会降级）；请只把令牌发给可信的 Agent，不用时及时吊销。

## 7. 清理边界

关闭任务空间不会清除 Profile。卸载默认保留应用数据。删除前请备份仍需保留的文件，再选择删除应用数据，并检查卸载结果。另行清理已导出的截图、共享目录、备份及远程工具缓存。应用运行日志 bridge.log 与受限调用者的临时下载可能一直保留到删除应用数据，不能按截图的 24 小时策略推断其他文件已删除。接管会暂停后续浏览器操作，不会撤回已发出的网络请求或清除已保存的站点数据。
