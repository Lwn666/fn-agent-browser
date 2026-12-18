# 0a 桥接探针端到端验收结果

日期：2026-12-18
本仓库提交：`8f722b7`（分支 `0a-bridge-probe`，含终审修复后复跑结果）
ego-lite 提交：`aa6659cf86bb3e0e16625baa1d5785bbad0e38f5`（MIT）
浏览器：Google Chrome for Testing 159.0.8154.112（`chrome-linux64`，`--headless=new`）
运行命令：`node scripts/run-e2e.mjs`；判定检查：`node scripts/check-0a.mjs`（只看必须通过的 82 个用例是否全过，退出码 0 即过）

## 摘要（运行器原始输出）

```
== E2E Summary ==
  Passed:   91/92  (99%)
  Failed:   1/92
  Total time: 280.5s
  Assertions: 1504
```

## 判定

- 必须通过（82 个，见设计文档 §6）：**82/82 通过**。
- 不计入（10 个）：1 个失败（`pagePdfViewerDownload`），其余 9 个通过（pageMediaPlayback、pageRefUploadPrepare、pageRefUploadResume、pageDownload、concurrentTaskSpaceDownload、concurrentPageSlowDownload、pageDownloadPrepareRound、pageDownloadResumeRound、pageAutomationHooks）。
- **结论：方案 A 成立。** 必须通过的用例全部通过，桥接层可在标准 Chrome 159 上驱动锁定的 ego-lite 驱动完成 0a 范围的能力。

## 失败明细

  Page Chromium PDF viewer download: page.waitForEvent("download") timed out after 10000ms

`pagePdfViewerDownload` 属于设计文档 §6 明确「不计入」的一类（内置 PDF 查看器下载流程依赖 Chromium 自带的 PDF 扩展行为，`--headless=new` 下不触发页面下载事件）。不影响 0a 判定。

## 相对计划与设计文档的偏差（逐条记录）

1. **浏览器从 chrome-headless-shell 换成完整 Chrome for Testing 159（`chrome-linux64`，`--headless=new`）**。原因：`chrome-headless-shell` 不请求 `<link rel="icon">` 声明的 favicon（`pageLoadStates` 必须通过）；完整 Chrome 新版无头模式会。启动参数加 `--site-per-process`（跨站 iframe 成为独立 CDP target，驱动依赖它）和 `--window-size=1280,800`（新版无头默认内容区只有 780×437，导致视口相关断言失败）。
2. **锁定驱动打了一个小补丁** `patches/001-linux-keyboard-paste.patch`（`scripts/build-sdk.mjs` 构建时自动应用，已应用则跳过）。原因：驱动 `page.keyboard.paste` 的系统剪贴板实现只支持 macOS/Windows，Linux 直接抛错。补丁在非 macOS/Windows 上用页面内 `document.execCommand("insertText"/"insertHTML")` 替代表按键，覆盖必须通过的 `pageKeyboardInterface`。
3. **桥接层替身实现了 `egoAutomated` 域名**（`bindings.mjs`）：`ping` 返回 `{result:"pong"}`，`enable`/`disable` 切换「对该会话屏蔽 `Runtime.consoleAPICalled` 事件」的开关。`pageLoadStates` 会显式调用 `egoAutomated.disable` 并要求随后能收到控制台事件；`pageAutomationHooks`（不计入）也因此通过。与闭源内核的真实实现不完全等价（控制台调用栈采集等未模拟）。
4. **`handOffTaskSpace` 后 ownership 记为 `agentDelegatedToUser`**（不是保持 `agent`）：驱动在 takeOver 时只有看到该值才会捕获「用户边界时处于活动状态的标签页」（`userPage()`）。
5. **`listTabs` 会接纳带 `openerId` 指向本空间标签页的弹出页**并返回 `openerId` 字段：驱动靠它发现 `window.open` 弹窗（四个与 popup 相关的必须通过用例依赖）。
6. **快照细节**：链接行元数据附 `url=<href>`（`pageSnapshotLocator` 依赖）；视口过滤的坐标基于视口相对坐标（`DOM.getBoxModel` 的坐标不随滚动偏移），且只对顶层框架的节点做盒子判断；视口裁剪的根判断只保留顶层 `root`；跨站 iframe（OOPIF）通过 `Target.attachToTarget` 到 iframe target 拉取无障碍树，ref 的 `frameId` 用该帧的 frame id。
7. **启动清理**：启动前删除残留的 `DevToolsActivePort`、清理孤儿 `SingletonLock`；已有桥接服务在监听时新进程直接退出。

## 终审修复后的复跑

整体代码评审（独立评审者）提出 1 个严重、5 个重要问题，已全部修复并各配回归测试（`test/cdp-forward.test.mjs`、`test/bindings.test.mjs`、`test/cli-bridge.test.mjs`、`test/chrome-cdp.test.mjs`，共 50 个单元/集成测试通过）：

- 原始 CDP 指令按所选空间做归属检查（会话→目标映射；`Target.*`/`Browser.*` 白名单；跨空间的 attach / 带会话指令 / 关闭浏览器被拒，返回 `EGO_OPERATION_FAILED`）。
- `createTaskSpace` 在 await 之前先占名与编号，同名并发创建只有一个成功。
- 宿主进程异常退出时当前轮次立即失败（退出码 1），后续轮次可继续；宿主管道错误不再崩溃桥接服务。
- 清理残留 `SingletonLock` 前核对 `/proc/<pid>/cmdline` 确认是本配置目录的 Chrome；关闭时删除 pid 文件；启动中途失败会关闭已启动的 Chrome。
- `bin/fn-agent-browser` 在 git 中记录为可执行（100755）；构建驱动包时附带 ego-lite 的 MIT `LICENSE` 与 `PATCHES.txt`。
- 复跑结果：91/92 通过，必须通过 82/82，`pagePdfViewerDownload` 仍失败（不计入）。

## 逐用例结果

| 标识 | 用例名 | 结果 | 判定线 |
|---|---|---|---|
| environment | environment initialization | PASS | 必须通过 |
| helperSurface | helper surface | PASS | 必须通过 |
| taskSpace | task spaces and control | PASS | 必须通过 |
| profileSelection | TaskSpace profile selection | PASS | 必须通过 |
| crossSpaceV2 | v2 cross-space routing | PASS | 必须通过 |
| navigation | navigation helpers | PASS | 必须通过 |
| observation | observation helpers | PASS | 必须通过 |
| pointer | pointer and scroll helpers | PASS | 必须通过 |
| keyboard | keyboard and file helpers | PASS | 必须通过 |
| keyboardRegression | keyboard regression | PASS | 必须通过 |
| runtime | wait, fetch, cdp, js, help | PASS | 必须通过 |
| runtimeRegression | runtime regression | PASS | 必须通过 |
| eventIsolation | target-scoped event isolation | PASS | 必须通过 |
| pageLabelCreate | page labels: create | PASS | 必须通过 |
| pageLabelRestore | page labels: restore and reuse | PASS | 必须通过 |
| pageLabelClose | page labels: close and do not reuse | PASS | 必须通过 |
| pageLabelHardStop | page labels: persist before hard stop | PASS | 必须通过 |
| pageLabelHardStopRestore | page labels: restore after hard stop | PASS | 必须通过 |
| pageBudget | page inventory and budget | PASS | 必须通过 |
| pageAdoptionCompatibility | page adopt and release compatibility | PASS | 必须通过 |
| pageClaimContinuation | page labels continue after a claim | PASS | 必须通过 |
| pageUserTabsProtected | finish leaves user Pages open | PASS | 必须通过 |
| pageParallelLoad | Pages of one space load in parallel | PASS | 必须通过 |
| roundStatusFinish | round status: finish keeps a Page | PASS | 必须通过 |
| roundStatusClaim | round status: claim continues | PASS | 必须通过 |
| roundStatusCleanup | round status: v1 cleanup is not reported | PASS | 必须通过 |
| pageBasicOperations | page basic operations | PASS | 必须通过 |
| pageComplexEvaluate | page complex evaluate | PASS | 必须通过 |
| pageFetch | page fetch | PASS | 必须通过 |
| pageActionsAndPopup | page actions and popup adoption | PASS | 必须通过 |
| pageActionPopupReceipt | Page action popup receipts | PASS | 必须通过 |
| pageActionIdleFailFast | Page action idle fail-fast | PASS | 必须通过 |
| pageClickHitTarget | Page click hit target | PASS | 必须通过 |
| pageActionMotion | Page action motion tolerance | PASS | 必须通过 |
| pageDragAndDraw | Page drag and canvas drawing | PASS | 必须通过 |
| pageJavaScriptDialogHandling | Page JavaScript dialog handling | PASS | 必须通过 |
| pageMediaPlayback | Page media playback | PASS | 不计入 |
| pageScrolledScreenshot | Page scrolled screenshot | PASS | 必须通过 |
| pageDefaultScreenshotPathFirstRun | Page default screenshot path: first run | PASS | 必须通过 |
| pageDefaultScreenshotPathSecondRun | Page default screenshot path: second run | PASS | 必须通过 |
| pageSnapshotLocator | Page snapshot locator quality | PASS | 必须通过 |
| pageSnapshotIframeViewport | Page snapshot iframe viewport | PASS | 必须通过 |
| pageSnapshotSubtree | Page snapshot subtree | PASS | 必须通过 |
| pageSnapshotFrameRootCollision | Page snapshot subtree rooted inside a cross-origin iframe | PASS | 必须通过 |
| pageWheelTrap | Page auto-scroll past a wheel trap | PASS | 必须通过 |
| pageSnapshotViewportOverflow | Page snapshot viewport overflow hint | PASS | 必须通过 |
| pageRefIdentity | Page ref identity across partial snapshots | PASS | 必须通过 |
| pageRefPrepareRound | Page refs across rounds: prepare | PASS | 必须通过 |
| pageRefResumeRound | Page refs across rounds: resume | PASS | 必须通过 |
| pageRefDialogWorkflow | Page refs in dialog workflows | PASS | 必须通过 |
| pageRefFailedActionPrepare | Page refs after failed actions: prepare | PASS | 必须通过 |
| pageRefFailedActionResume | Page refs after failed actions: resume | PASS | 必须通过 |
| pageRefUploadPrepare | Page refs after upload: prepare | PASS | 不计入 |
| pageRefUploadResume | Page refs after upload: resume | PASS | 不计入 |
| pageSnapshotLazyIframe | Page snapshot lazy iframe | PASS | 必须通过 |
| pageSnapshotSiblingIframe | Page snapshot sibling iframes | PASS | 必须通过 |
| pageSnapshotNestedIframe | Page snapshot nested iframes | PASS | 必须通过 |
| pageSnapshotReplacedIframe | Page snapshot replaced iframe | PASS | 必须通过 |
| pageShadowDom | Page open Shadow DOM locators | PASS | 必须通过 |
| pageTextLocator | Page text locators | PASS | 必须通过 |
| pageSelectorCompatibility | Page Playwright selector compatibility | PASS | 必须通过 |
| pagePopupWaiter | Page popup waiter and URL diagnostic | PASS | 必须通过 |
| pageDownload | Page download lifecycle | PASS | 不计入 |
| concurrentTaskSpaceDownload | Concurrent TaskSpace downloads | PASS | 不计入 |
| concurrentPageSlowDownload | Concurrent Page downloads: slow response | PASS | 不计入 |
| pagePdfViewerDownload | Page Chromium PDF viewer download | FAIL | 不计入 |
| pageDownloadPrepareRound | Page download across rounds: prepare | PASS | 不计入 |
| pageDownloadResumeRound | Page download across rounds: resume | PASS | 不计入 |
| pageOopifAction | Page OOPIF actions | PASS | 必须通过 |
| pageOopifRestore | Page OOPIF restore and close | PASS | 必须通过 |
| pageLoadStates | Page load states | PASS | 必须通过 |
| pageAutomationHooks | Page automation hooks | PASS | 不计入 |
| pageDedicatedWorker | Page dedicated Worker startup | PASS | 必须通过 |
| pageAudioWorklet | Page AudioWorklet startup | PASS | 必须通过 |
| pageSharedWorker | Page SharedWorker startup | PASS | 必须通过 |
| pageServiceWorker | Page Service Worker startup | PASS | 必须通过 |
| pageApiAlignment | Page API alignment | PASS | 必须通过 |
| pageActionability | Page actionability | PASS | 必须通过 |
| pageFillCodeEditor | Page fill into a code editor | PASS | 必须通过 |
| pageEvaluateTimeout | Page evaluate timeout recovery | PASS | 必须通过 |
| pagePendingNavigation | Page pending navigation: same process | PASS | 必须通过 |
| pagePendingNavigationFreshProcess | Page pending navigation: fresh process | PASS | 必须通过 |
| pagePendingNavigationEvaluateScreenshot | Page pending navigation: evaluate and screenshot | PASS | 必须通过 |
| pageRenderBlockedScreenshot | Page render-blocked screenshot keeps loading | PASS | 必须通过 |
| pageDelayedPopupSchedule | Page delayed popup: schedule | PASS | 必须通过 |
| pageDelayedPopupResume | Page delayed popup: resume | PASS | 必须通过 |
| v1V2ActionParity | v1 and v2 action parity | PASS | 必须通过 |
| portableKeyboardWorkflow | portable keyboard workflow | PASS | 必须通过 |
| pageKeyboardInterface | Page keyboard interface | PASS | 必须通过 |
| pureCdpWorkflow | pure CDP workflow | PASS | 必须通过 |
| snapshotWorkflow | snapshot workflow | PASS | 必须通过 |
| visualWorkflow | visual workflow | PASS | 必须通过 |
