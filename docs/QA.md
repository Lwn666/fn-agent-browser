# 内测 QA 清单（fn-agent-browser 1.2.1）

适用版本：`dist/fn-agent-browser-1.2.1.fpk`（未签名本地包，应用中心手动安装）
使用方式：按顺序过一遍；每条记录「通过 / 失败 / 跳过」与现象，失败请附截图与步骤（反馈模板见 `docs/BETA.md` §6）。
说明：**P0** = 必须通过才能继续内测；**P1** = 影响体验或安全边界；**P2** = 锦上添花。

## 0. 环境与安装（P0）

| 编号 | 步骤 | 预期 |
|---|---|---|
| QA-001 | 应用中心 → 手动安装 `fn-agent-browser-1.2.1.fpk`，等待依赖 `nodejs_v22` 自动安装完成 | 安装成功；应用「关于」显示版本 1.2.1 |
| QA-002 | 点「启动」并打开应用（飞牛 App 或桌面网页） | 打开手机端观察页；空状态显示三步引导与「复制接入命令」 |
| QA-003 | 看桌面/启动器图标 | 新图标：深色取景框 + 琥珀色指针（不是飞牛图标） |
| QA-004 | `fn-agent-browser --version`（NAS 终端，已授权用户） | 输出 `1.2.1` |
| QA-005 | 应用中心停止再启动应用 | 正常恢复；设置（令牌、开关、Profile）保留 |

## 1. 首次开通（P0）

| 编号 | 步骤 | 预期 |
|---|---|---|
| QA-010 | 设置 → 本机授权：勾选一个 NAS 用户 → 保存授权 | 该用户可运行 `fn-agent-browser nodejs`；未勾选用户运行被拒并提示未授权 |
| QA-011 | 设置 → 远程令牌：输入名称 → 创建 | 只显示一次 `fnab_...` 令牌 + 脚本接入命令 + **MCP 快速接入**（HTTP 命令 / JSON 配置 / stdio 命令 / Codex 配置）四个复制按钮 |
| QA-012 | 复制令牌后点「吊销」 | 该令牌立刻失效（远程连接返回 invalid or revoked token） |
| QA-013 | 帮助页（「更多」→ 帮助） | 看到「MCP 快速接入」段：状态行、HTTP/stdio 命令与复制按钮；未启用时显示「立即启用」 |
| QA-014 | 帮助页点「立即启用」 | toast「MCP 服务已启用」，状态变为已启用，显示监听地址与端口 18771 |

## 2. 本机 Agent 接入（P0）

| 编号 | 步骤 | 预期 |
|---|---|---|
| QA-020 | 运行 `fn-agent-browser nodejs <<'JS'` 建空间 → `goto https://example.com/` → `snapshot` | 返回标题 Example Domain、快照文本；观察页出现空间与页面画面 |
| QA-021 | `fn-agent-browser nodejs --json -e 'console.log(1+1)'` | 输出单个 JSON 文档：`ok:true`、`stdout` 含 `2`、`durationMs` 等 |
| QA-022 | `fn-agent-browser nodejs --repl --json`，逐行输入两条脚本，再输入 `.exit` | 每行输出一个 JSON 文档；`.exit` 后进程立即退出 |
| QA-023 | `fn-agent-browser token list` | 列出令牌（含创建时间/最近使用），不含令牌明文 |

## 3. 远程 Agent 接入（P1）

| 编号 | 步骤 | 预期 |
|---|---|---|
| QA-030 | 设置 → 安全：「允许局域网其他设备访问远程端口（18770）」默认关闭；从另一台电脑连 18770 | 连接被拒（仅本机监听） |
| QA-031 | 打开该开关；从另一台电脑用令牌连接 `--remote <NAS>:18770 --token fnab_...` | 连接成功；`listTaskSpaces()` 返回自己的空间 |
| QA-032 | 远程调用 `createTaskSpace("测试")`，再 `page.goto` / `snapshot` / `screenshot` | 正常工作；截图默认返回 base64 |
| QA-033 | 远程脚本里 `fetch("http://1.1.1.1/")`、读 `state.json`、`child_process.execSync` | 网络失败（断网沙箱）、`ERR_ACCESS_DENIED`、起子进程被拒 |
| QA-034 | 两个不同令牌各自建空间 | 互相看不到对方空间；各自绑定独立 Profile（设置→安全 的 Profile 列表可见 `远程：<令牌名>`） |
| QA-035 | 测试完关闭「允许局域网访问远程端口」 | 端口立即回到仅本机；已建立的连接断开 |

## 4. 多 Profile 与登录态隔离（P1）

| 编号 | 步骤 | 预期 |
|---|---|---|
| QA-040 | 设置 → 安全 → 浏览器 Profile：新建「Work」 | 列表出现 Work（非默认，可删除） |
| QA-041 | 本机脚本：默认 Profile 里在某站点登录/设 cookie；用 `createTaskSpace("x",{profileId:"<Work id>"})` 打开同一站点 | 新 Profile 看不到默认 Profile 的 Cookie/登录态 |
| QA-042 | 远程令牌打开站点 | 看不到默认 Profile 的登录态 |
| QA-043 | 删除一个未使用的 Profile | 删除成功；仍被空间占用的 Profile 删除时提示先关闭空间 |

## 5. 手机端观察 / 接管 UI（P0/P1）

| 编号 | 步骤 | 预期 |
|---|---|---|
| QA-050 | 观察模式：Agent 打开页面 | 画面实时更新；顶部显示空间名与「<Agent名> 控制中」；观察模式下点画面不操作页面 |
| QA-051 | 点「接管」 | 顶部变为「你已接管」高亮条；Agent 的调用被暂停并收到提示（stderr）；「交还」按钮出现 |
| QA-052 | 触屏：单指拖动滚动、轻点点击、双指缩放 1×–4×、放大后单指拖动 | 滚动有惯性；点击不失效；缩放以两指中点为锚点；不越界 |
| QA-053 | 「鼠标」模式：滑动移动小箭头，轻点点击，双指滚动 | 箭头跟随、点击生效、页面滚动 |
| QA-054 | 「键盘」：点页面输入框 | 弹出手机键盘；中文输入法有组合预览；回车/退格/方向键转发正确 |
| QA-055 | 「选字」：在页面上拖动框选 → 复制 | 弹出复制面板；可复制选中文字 |
| QA-056 | 「更多」：后退 / 前进 / 回顶 / 刷新 / 全屏 | 均生效；全屏失败时进入沉浸模式，可退出 |
| QA-057 | 点「交还」 | Agent 继续执行；Agent 不再收到暂停提示 |
| QA-058 | 横屏：旋转手机 | 上下栏自动隐藏、画面占满；左上角半透明「工具栏」按钮可调出/收起；闲置约 4.5 秒自动隐藏；点画面始终转发给页面 |
| QA-059 | 深浅色：切换系统/飞牛 App 深色/浅色 | 界面跟随切换；浅色下文字对比度足够 |
| QA-060 | 多空间/多标签切换 | 顶部空间条与标签条可切换，画面随之切换 |
| QA-061 | 设置面板各页：本机授权 / 远程令牌 / 安全 / 操作日志 / 关于 | 内容完整；操作日志显示本地时间、Agent 名与空间名 |

## 6. 安全开关与文件（P1）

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

## 7. MCP 接入（P1）

| 编号 | 步骤 | 预期 |
|---|---|---|
| QA-080 | 设置 → 安全 → MCP 服务：默认关闭、端口 18771、仅本机 | 默认状态正确；关闭时 18771 未监听 |
| QA-081 | 打开「启用 MCP 服务」 | 18771 监听 127.0.0.1；`curl http://127.0.0.1:18771/health` 返回 `{"ok":true,...}` |
| QA-082 | HTTP：`curl -X POST -H "Authorization: Bearer <令牌>" -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' http://127.0.0.1:18771/mcp` | 返回 17 个工具（不含 evaluate/cdp/cookie/storage/route/pdf/viewport） |
| QA-083 | HTTP 无令牌 / 错误令牌 / 错误 Origin | 分别 401 / 401 / 403 |
| QA-084 | 打开「允许敏感工具」后重新 `tools/list` | 工具数变为 28（出现 evaluate、cdp、set_cookie、pdf 等） |
| QA-085 | Claude Code：按帮助页的 `claude mcp add --transport http ...` 添加后，在客户端里调用 `create_task_space → goto → snapshot → screenshot` | 全链路成功；screenshot 以图片显示；观察页同步显示画面 |
| QA-086 | stdio：`node fnab-mcp.mjs --stdio --remote <NAS>:18770 --token <令牌>`（或 Codex 配置） | initialize / tools/list / tools/call 正常 |
| QA-087 | 接管中点 MCP 工具 | 返回 `EGO_TASK_SPACE_USER_IN_CONTROL`；`wait_for_agent_control` 在交还后返回成功 |
| QA-088 | 吊销该令牌后再调 MCP | HTTP 返回 401；stdio 连接被拒（invalid or revoked token） |
| QA-089 | 关闭「启用 MCP 服务」 | 18771 立即停止监听 |

## 8. 稳定性与恢复（P2）

| 编号 | 步骤 | 预期 |
|---|---|---|
| QA-090 | 强制杀掉应用自己的 Chrome 进程（`pkill -f user-data-dir=.*chrome-profile` 仅限测试环境） | 桥接自动拉起 Chrome；新调用可建空间继续用；旧空间标签清空 |
| QA-091 | 同一调用方连续发 20 次简单脚本 | 全部成功、耗时稳定（无累积变慢） |
| QA-092 | 两个令牌同时操作不同空间 | 互不阻塞、画面各自正确（不串画面） |
| QA-093 | 应用重启后查看任务空间/Profile/令牌 | 令牌、设置、Profile 保留；任务空间按设计清空（新会话重新创建） |

## 9. 结果记录表

| 编号 | 结果（通过/失败/跳过） | 现象 / 截图 / 备注 |
|---|---|---|
| QA-001 | | |
| QA-002 | | |
| … | | |

反馈请附：版本号、设备与系统、编号、步骤、期望/实际结果、截图或 `--json` 输出。
