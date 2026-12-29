# 阶段 1：Agent 闭环 结果

日期：2026-12-18

> **历史快照（2026-12-18）**：本文为阶段 1 记录；当时只有默认 Profile，后续版本已支持多浏览器环境（Profile）、远程令牌、MCP、文件传输与空闲休眠等。仅作历史记录，当前说明见 `README.md`。

## 交付

阶段 0a 已具备空间隔离、快照、点击输入、弹窗处理；阶段 1 补齐并验证：

- **Profile 持久化**：默认 Profile 的 Chromium 用户数据目录在 `$FNAB_HOME/chrome-profile`，桥接服务重启后 Cookie、localStorage 保留；空间与标签页按设计不保留，空间编号计数器持久化（`state.json`）并继续递增。
- **真实网站多步任务**：`scripts/real-site-task.mjs` 用真实网络跑通：打开 Bing → 中文输入「飞牛 fnOS 官网」→ 回车搜索 → 快照读取结果 → 解析结果链接 ref → 点击（新标签弹窗）→ 在新页面读取目标站点。全部由 Agent 脚本完成，无需人工。
- **回归测试**：`test/profile-persistence.test.mjs` 覆盖跨桥接重启的 Cookie / localStorage 持久化和空间编号递增。

## 验证结果

- `node --test test/`：51/51 通过。
- `node scripts/real-site-task.mjs`（2026-12-18）：

```
PASS chinese query entered
PASS search results shown
PASS result link found
PASS result opened in popup
PASS destination page readable
TYPED=飞牛 fnOS 官网
SEARCH_URL=https://www.bing.com/search?q=飞牛+fnOS+官网...
RESULTS_HAVE_FNOS=true
RESULT_REF=37
POPUP_URL=https://fnnas.com/
POPUP_TITLE=飞牛 fnOS - 强大的 NAS 操作系统
DEST_HAVE_FNOS=true
```

## 说明与决定

- 阶段 1 仍是开发进程（普通系统用户、Unix Socket、无安装、无对外入口），符合设计 5.5 的鉴权约定。
- 本期只有默认 Profile；多 Profile 的选择与授权在阶段 2/3 接入鉴权表时一起做。
- 快照等待：页面跳转/搜索结果是异步渲染的，脚本用 `page.waitForFunction` 等结果内容出现后再快照；`page.snapshot()` 返回带 ref 的文本，解析出的 `[ref=N]` 可直接用 `@N` 点击。
- 点击搜索结果会打开新标签（弹窗），SDK 的 `page.waitForEvent("popup")` 能正确拿到新 Page，空间标签列表同步显示 `p2`。
