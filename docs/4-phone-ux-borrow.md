# 阶段 2/3 借鉴（参考 my-nas-tool / fn-browser）

日期：2026-12-18

> **历史快照（2026-12-18）**：本文是阶段 2/3 对 fn-browser 的借鉴记录；其中“没采纳/不在路线”的地址栏、新标签、收藏/历史、下载、多浏览器环境等已在后续 1.2.x 版本实现（下载/上传仍默认关闭，需管理员在设置中开启；viewer 默认仍以 `Browser.setDownloadBehavior: deny` 启动，但开启后改为白名单目录）。仅作历史参考，当前行为见 `README.md`。

参考：https://github.com/zyx2402/my-nas-tool（本机安装的 fn-browser 1.2.5 源码，MIT）。只借鉴做法和交互，代码按本仓库结构重写，未照搬。

## 已采纳

| 借鉴点 | fn-browser 做法 | 我们的实现 |
|---|---|---|
| 帧流 | `Page.startScreencast` + `Page.screencastFrame` + Ack，长轮询取最新帧 | `src/bridge/viewer.mjs` 改为 screencast（JPEG 62，1280×800），`/api/space/:id/frame?since=&wait=` 长轮询返回 `{seq, jpeg, width, height}`；页面改用 `since=seq` 长轮询，不再每 160–650ms 截图 |
| 视口尺寸来自帧元数据 | 帧 metadata 的 `deviceWidth/Height` | 帧宽高取自 metadata，点击坐标换算按帧尺寸归一化（保持 0..1） |
| 点输入框自动弹键盘 | 点击后调 `/api/remote/focus`，可编辑才 `focus()` 本地键盘 | `POST /api/space/:id/focus` 用 `document.activeElement` 检测可编辑；页面点击后 260ms 查询，可编辑则聚焦隐藏输入框拉起键盘，否则不弹 |
| 选字复制 | `/api/remote/select` 用 caretPositionFromPoint 选取两点的文字，弹复制面板 | `POST /api/space/:id/select` 同样用 caretPositionFromPoint/caretRangeFromPoint + 词边界扩展；页面底栏「选字」进入框选模式，显示复制面板（Clipboard API + execCommand 兜底） |
| 全屏降级 | 原生 Fullscreen 失败时用 `pseudo-fullscreen` 类隐藏界面，浮层控制 | 页面「全屏」按钮先原生 `requestFullscreen`，失败/无 API 时加 `fs-pseudo` 类（隐藏头部）并显示右上「退出全屏」 |
| 按点滚动 | 拖动时按触点位置发 wheel（-步骤×1.6） | 拖动滚动轮询发送带可选取位置的 wheel（保留坐标缩放），新增松手惯性衰减 |
| 禁止下载 | `Browser.setDownloadBehavior: deny` | viewer 初始化时 `Browser.setDownloadBehavior {behavior:"deny"}` |
| 拖动阈值/防误触 | 10px 拖动阈值、双指后抑制点击、放大时拖动平移 | 已有（7px 阈值、pinch 后不点击、放大平移），增加松手惯性 |
| 导航按钮（手机端） | 后退/前进/刷新按钮 | 仅加「后退」「回顶」（Agent 任务中人为跳转受控，不给地址栏和任意导航） |

## 没采纳及原因

- 地址栏 / 前进 / 刷新、新标签、书签、历史、下载、翻译、二维码、多用户数据同步：这是「手机日常浏览器」能力，与产品定位（Agent 驱动、人观察/接管）不符，第一版非目标。
- 空闲自动停浏览器 5 分钟：我们的规则是 30 分钟，且由 Agent 空间生命周期管理，不在 viewer 里做。
- 用户 Agent 空间持久化列表、使用指引弹窗、`runtime` 选择：实现成本高且我们已有更简单的空间模型。
- 远程桌面 X11/VNC、多 Profile：不在路线内。

## 验证

- 页面在开发网关 + 真实 Chrome 手工自动化验证：接管 → 点输入框 1.5s 后本地输入框自动获得焦点；「选字」框选 `Hello selectable world of text` 弹出复制面板；全屏进入/退出正常。
- 单元测试：`node --test test/` 65/65 通过（新增：screencast 帧 seq 递增、focus 返回 editable）。
