# 1.2.47 复审与真机边界

以 `origin/main` 的 `c1193861504d150e77531f71f3b33d94b746d756` 为基线。沿用版本号，必须记录最终提交与安装包 SHA-256。前一轮 QA 中的 2 GiB 全局上限仍有效，单用户新增限制以本轮和 QA.md 为准。

## 复核结论

编号对应附件的 25 项未关闭清单。以下结论只涵盖本地 Linux 环境。

| 项目 | 处理与边界 |
| --- | --- |
| 1 N-A1 | 单 UID 或令牌总量 1 GiB，路径副本 24 件且最多 768 MiB，CLI 另有 4 槽。共用撤权记录与 2 GiB、64 件总额。选择 24 份后仍能暂存四份小文件。两个以上身份仍可能耗尽总量。 |
| 2、22 N1 / C-I5 | 入口比较真实路径，普通导入无副作用。直调和链接调用均测试未确认时拒绝，检查变量支持 1 和 true，未知值拒绝。 |
| 3、9、10 I-47-1 / B-I5 / B-I6 | 启动前删除旧就绪文件，核实进程可执行文件和参数位置。flock 串行化，后台进程不继承锁，待执行的重启需复核 PID 与启用标记。保护范围为误判与竞态，同一系统账号恶意控制全部文件及进程不在保证内。 |
| 4、5 I-47-3 / I-A5 | 私有路径身份和权限检查保留，自动接管异主目录或跟随链接可能暴露登录态和上传文件。停服恢复步骤见 QA.md。 |
| 6、7、20 B-I2 / B-I1 / C-I2 | 检查输入根、目录树、暂存树、签名材料常见后缀和备份名。两层归档禁止链接、特殊文件、路径穿越和重复项，检查关键可执行文件、应用名、版本及 manifest 中提供的 checksum（若有）。该字段只用于发现传输损坏。BUILD.md 补充已有证书路径与指纹比对。隔离测试仅用模拟命令及无效元数据，不推断真实签名格式兼容性、摘要清单完整性或证书信任。仅用干净检出，不把重命名的私钥带入构建目录。 |
| 8 I-B5 及相邻网络项 | SDK 的 Network.enable 显式值也受 64 KiB 限制。URL 屏蔽和 Fetch 分别记成功状态，失败拒绝转发，下次调用补齐，脱离时清空。查看器另行重试 Fetch，网关和审计返回 policyFailed，页面提示会话未应用。 |
| 11 B-I4 | 实际启动检查 CLI 代理 0666、网关 0660、内部目录 0700、公共目录 0755 和日志 0600。CLI 仍由 SO_PEERCRED 与授权名单校验。fnOS 网关组归属及跨账号访问须实测，不扩大网关权限。 |
| 12、14、19、25 | RELEASE、QA、BETA 标明候选状态及界面路径，STATUS 历史分段。历史版本安装记录与旧界面用语保留，未逐条改写。 |
| 15（原第 24 项）、16、17、18、21、23 | 导航状态与焦点检查分离，后台暂停、恢复重查，请求按身份丢弃迟到结果，3.5 秒超时。收藏快捷入口核对面板身份，数据未就绪不绘制。地址栏改通用图标。真实 Chrome 用例覆盖草稿、对话框、超时、文件徽标文本；卸载测试核对隔离替换。未穷举宿主快捷键与设备组合。 |
| 13 I-B4 | 未改变 offscreen 提示时限，附件没有给出当前版本实测阻塞或适当预算，需慢页基准。 |
| 24 C-I8 | 安装向导已有授权及隐私提示。未自行指定协议生效日或添加同意门槛，需维护方确认正式文本、日期与升级处理。 |

## 仍需验证

- 复现命令见 QA-1247-defensive.md。分片用例只使用本地合成文件和延迟响应。并发策略请求共用 CDP 完成时限，调用方取消不会中止共用请求。零会话时路由仅登记，需待附加才应用。已发送的网络请求无法撤回。
- 清理失败仍保守占用额度，重启检查暂存残留。上传站点解析、长队列超过租约、断连后的浏览器持有文件及传输清理失败明细未作新保证。
- 在独立测试 NAS 复核 Bash、flock、应用中心超时与端口冲突、日志与应用账号权限、目录恢复、真实网关、跨 UID、18770 监听范围、桌面与手机切换、覆盖升级和两种卸载路径。无生产验证。
- 独立授权后由开发者按 BUILD.md 重新构建、签名、比对证书指纹与包摘要，安装同一包核验身份。Chrome for Testing 和 Trim 组件再分发风险仍未解除，详见 DISTRIBUTION.md。

## 2026-12-30 本轮修复说明（基线 9379ba1）

本段为追加记录，不改写上方以 c119386 为基线的旧结论；旧表第 24 项（C-I8）所述「未指定生效日/同意门槛」已在本轮补齐，旧行保留为当时记录。本轮沿用版本号 1.2.47 不升版，同版本号多包以提交与安装包 SHA-256 区分；仍为候选版，尚待 fnOS 真机验收。

深挖复审 20 件处理方式（按路归类）：

- 代码路：上传暂存配额统一（每 UID/令牌总量 1 GiB、路径快照最多 24 件/768 MiB、CLI 独立 4 槽、单件 512 MiB、全局 2 GiB/64 件），cli-staging 异常改为降级禁用上传、其余功能照常；viewer 策略失败不累积 CDP session；网关 socket 组归属、flock/管理器超时、NODE_BIN 变化后 stop 回收等启停可靠性；安装/升级同意向导。
- UI 路：收藏快捷入口（favQuick）加载期点 library tab 污染 shelf.list 的修复——响应到达时恢复 `shelf.list="favorites"` 并给 `libraryEdit` 传显式 list（标题与保存用捕获的 list），library tab 在数据未就绪时点击不改 list；清理无引用的 i-lock 图标残留，地址栏为通用地球图标。新增 `test/deep-review-9379ba1-c.test.mjs` 覆盖上述 UI 路径与文档口径。
- 文档路：PRIVACY 配额数字与 cli-staging 降级口径更新；TERMS/PRIVACY 标注生效日期 2026-12-30 与同意门禁（安装/升级向导需同意、处理目的变化时重新确认、不同意则不安装/不升级）；manifest 标注候选待真机；RELEASE 顶部基线更新为 9379ba1、历史「正式」口径改为当时标注、尾部审核说明与商店显式风险确认口径对齐；QA/BETA 增加 UI v1 视觉验收（胶囊标签、毛玻璃底栏、首页九宫格、双卡文件管理，桌面+手机、深浅色）与本轮真机待验项；STATUS 现行指令前置、历史段只放历史、补 1.2.13–1.2.46 无逐版记录说明。

未覆盖面（本轮未验证，不得据此宣称通过）：

- fnOS 真机安装/升级/卸载、同意向导在应用中心向导中的实际呈现与拒绝路径。
- 网关 socket 组归属与跨账号访问、flock 与应用管理器超时、NODE_BIN 变化后 stop 的真机行为。
- viewer 策略失败在真实 Chrome 下的 session 累积与恢复、UI v1 视觉在桌面/手机深浅色下的实际呈现。
- 签名身份、商店构建与审核结果；Chrome for Testing 与 Trim 组件再分发风险仍按 DISTRIBUTION.md 的显式风险确认口径处理。

## 2026-12-30 PR #11 复审补修与升版 1.2.48

本段为追加记录，不改写上方历史结论。基于复审结论完成以下补修并将 PR #11 升版为 `1.2.48`（既有已验收 `1.2.47` 生产包保留历史口径，PR #6 将顺延 `1.2.49`；`TERMS`/`PRIVACY` 生效日期 `2026-12-30` 维持待维护方确认标注）：

- **[P1/H1]** `scripts/check-fpk.mjs` 的 `verifyChecksums()` 移除 `execFileSync` 整文件缓冲读取，改为 `spawn tar -xOzf --` 流式管道喂给 `crypto.createHash`（严检退出码/信号/stderr/流错误，保持 `checkPackage` 同步接口），新增 >1 MiB 随机 `app.tgz` 的通过与篡改失败测试。
- **[P2/M1]** `src/bridge/bindings.mjs` 的 `clampBuffer` 为 `maxPostDataSize` 增加最小值 `1`（`0`/负数/非法值/超上限钳位至 `64 * 1024`），`maxResourceBufferSize`/`maxTotalBufferSize` 保留 `>= 0`，补单测与真 Chrome 159 `maxPostDataSize=0` 实测。
- **[P3#1]** `scripts/build-fpk.mjs` 的 `checkRootInputFiles()` 同步拒绝硬链接（`st.nlink > 1`）并补测。
- **[P3#2]** `fpk/cmd/main` 在 `app.pid` 丢失但 `bridge.pid` 指向存活 `existing` 时，若新 child 非 98 退出或终止超时，恢复 `existing` 的 pidfile 跟踪并补测。
- **[P3#3]** `fpk/cmd/main` 的 `start_watchdog()` 创建 `watchdog.enabled` 前复查 `stop.requested`，避免 `flock` 超时窗口留存空转 watchdog 并补测。
- **[P3#5]** `src/bridge/viewer.mjs` 对明确 session 失效错误（如 `Session with given id not found` / `Target closed`）立即 `forget()` 并 detach，不再等待 10 次退避（普通网络/策略错误保持指数退避）并补测。
- **[P3#6]** `web/index.html` 的 `favQuickBtn` 在打开及复位 `shelf.list="favorites"` 时同步更新 `#libraryTabs` 的 `aria-pressed` 高亮并补 UI 回归断言。
- **[P3#8]** `src/bridge/snapshot/capture.mjs` 的 `backendNodeId` 守卫收紧为 `Number.isInteger(backendNodeId) && backendNodeId > 0` 并补测。
- **[P3#4 / P3#7]** 保留既有兼容设计并补简短说明注释。
