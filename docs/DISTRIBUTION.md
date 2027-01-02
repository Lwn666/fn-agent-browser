# 1.2.53 第三方许可、商店先例与再分发风险记录

本次未变更第三方运行组件。下文保留早期审查证据；现行 SDK 共 25 个补丁，以随包 `licenses/ego-lite-PATCHES.txt` 为准。本地签名不代表商店审核或获得再分发许可。

当前**未取得 Google 或飞牛对以下两项第三方组件的书面再分发授权**。根据维护者决策，`1.2.45` 保留现有 Chrome for Testing 内核与 `@trimjs/web-app` 桥接 SDK，并由维护者在知悉残留风险的前提下承担提交审核风险。`scripts/build-fpk.mjs` 的 `store` 模式与 `FNAB_STORE_CHECK=1` 会输出完整风险提示；默认拒绝继续，仅在显式传入 `--accept-redistribution-risk`（或 `FNAB_ACCEPT_REDISTRIBUTION_RISK=1`）时允许继续打包，其余签名、密钥排除、哈希与完整性校验全部保留。

## 0. 用户提供的商店先例与差异说明

以下先例来源于用户对飞牛应用中心的观察说明（非本仓库独立解包审计，亦未取得对应应用的授权协议或审核回执）：

| 先例应用名称 | 来源 | 已知特征与差异 | 合规推断边界 |
| --- | --- | --- | --- |
| `Chrome浏览器` | 用户提供的飞牛应用中心观察 | 面向桌面用户的独立浏览器应用；与本项目“内嵌 Chrome for Testing 159 + AI Agent 自动化 + 飞牛微应用 SDK”在打包形式（容器/桌面 VNC vs 原生 FPK）与产品用途上存在差异。 | **不可**推断 Google 或飞牛已向本项目授予再分发许可，亦**不保证**本项目审核通过。 |
| `chenping浏览器` | 用户提供的飞牛应用中心观察 | 第三方浏览器类条目；具体内核版本、打包方式、是否包含闭源组件或外部下载均未在本仓库核实。 | **不可**推断本项目满足相同许可条件或审核结果。 |
| `Web浏览器` | 用户提供的飞牛应用中心观察 | 常见基于容器/远程桌面的 Web 浏览器应用；公开社区资料亦多为 `linuxserver/chromium` 等容器方案，与本项目原生内嵌 Chrome for Testing 二进制不同。 | **不可**推断原生 FPK 内嵌 CfT 二进制已获许可或保证通过。 |
| `AI浏览器` | 用户提供的飞牛应用中心观察 | AI 相关浏览器条目；未公开其底层引擎、授权方式及与本项目的差异。 | 仅作产品品类参考，**不可**推断授权或保证过审。 |

### 当前风险与应对策略
- **Google Chrome for Testing `159.0.8154.112` (linux64)**：Google 通用条款与 `Chrome/ChromeOS/GooglebookOS Additional Terms of Service` 限制可执行代码再分发，CfT 官方博客声明其仅用于自动化测试与可信内容；另存 `product_logo_48.png` 商标与 AVC 专利说明风险。当前策略：剔除 `WidevineCdm/`，随包附 `CHROMIUM-ABOUT` 与离线 `CHROME-CREDITS.html`，显式风险确认后保留现有内核提交审核；如审核要求替换，再评估开源可再分发 Chromium 构建或先向飞牛确认《应用上架协议》§4.2 后评估按需安装。
- **`@trimjs/web-app 0.7.0`**：npm 包缺少 `license` 字段与 `LICENSE` 文件，声明仓库不可公开访问。当前策略：保持固定 SHA-256 校验，显式风险确认后继续提交审核并同步保留询证草稿；如飞牛官方给出新许可版本或宿主注入方案，优先切换。

## 1. 实际 FPK 产物与固定上游核对

核查基线：`1.2.45`（所含第三方组件与 `1.2.44-rc.1` SHA-256 完全一致；`fnpack` 签名构建需本机开发者证书）。
1.2.46 源码增量：新增补丁 025，现共 25 个补丁。下表及原核查记录中的 24 个补丁和 SDK 摘要对应 1.2.45。验收时需重新运行 `npm run build-sdk`，以新生成的 `PATCHES.txt` 和实际构建摘要为准。

| 组件 | 固定版本 / 上游来源 | 包内路径 | 校验摘要（SHA-256 / integrity） | 当前状态 |
| --- | --- | --- | --- | --- |
| Google Chrome for Testing linux64 | `159.0.8154.112`；下载自 `storage.googleapis.com/chrome-for-testing-public/159.0.8154.112/linux64/chrome-linux64.zip`（209,036,698 字节） | `app/vendor/chromium/`（已裁剪 `WidevineCdm/`、`hyphen-data/`、`MEIPreload/` 及多余 locale；**保留 `product_logo_48.png` 与 `ABOUT`**） | `chrome`: `24768d3628534b47574b567b2c08b74ccf8ee00a13c60bc1ad5937a47e609467` | **阻断（缺授权）** |
| `@trimjs/web-app` | `0.7.0`；[npm](https://www.npmjs.com/package/@trimjs/web-app/v/0.7.0)；tarball `registry.npmjs.org/@trimjs/web-app/-/web-app-0.7.0.tgz` | `app/www/vendor/trim-web-app.js`（52,128 字节，与 npm `dist/index.js` 逐字节一致） | SHA-256: `589e8d1dd5ffce5ac033b9aab54d61f72d39acab3373fc63eeef6d4ef89b65fd`；npm integrity: `sha512-Kdn6g3tQU7oZK1Q6lUWcWuc5rMaRjCb+dkzyfXmhfx0GixheONt30+H+/H1XM6KN/eyZ2U1kJo+HI9CVdhoRSA==` | **阻断（缺授权）** |
| `ego-lite` (`package/ego-browser` + `skills/ego-browser`) | 锁定提交 [`aa6659cf86bb3e0e16625baa1d5785bbad0e38f5`](https://github.com/citrolabs/ego-lite/tree/aa6659cf86bb3e0e16625baa1d5785bbad0e38f5)（v2.3.0 PR #892，2026-12-08）+ 本地补丁 `patches/001`–`024` | `app/vendor/ego-sdk/`（含 `index.js`、`LICENSE`、`PATCHES.txt`、`acorn-LICENSE`、`acorn-AUTHORS`、`ego-browser/`、`agent-skills/ego-browser/`） | `index.js`: `299f7b839876c13ceab2892e4cc98b199af647d4d2b615194f7f7f9efb12d62d` | **可分发（已补声明）** |
| Acorn（由 `ego-browser` Rollup 捆绑） | `8.17.0`；[npm](https://www.npmjs.com/package/acorn/v/8.17.0)（唯一生产依赖） | 内联于 `app/vendor/ego-sdk/index.js`（约第 819–7054 行） | npm integrity: `sha512-xRQbDb9BnwDafYNn6Vwl839DYVjqXYb1XVGtWAZ1kcDc6iwAL4hg3B1dZlRiuENFeO2H53gFG3in621AdERVAg==`；`AUTHORS`: `509b2d8f739a34ab8cf91c5f75653af633b421ca8913162ccad5271277e68c38` | **可分发（已补 `acorn-AUTHORS`）** |
| 本项目自有代码 (`fn-agent-browser`) | 本仓库 `main` | `app/src/`、`app/www/`（除 `trim-web-app.js`）、`app/fnab-mcp.mjs`、`app/bin/` | 见仓库 `LICENSE`（MIT，`Copyright (c) 2026 Lwn666`） | 自有 MIT |

`app/licenses/` 随包附带：`LICENSE`、`ego-lite-LICENSE`、`ego-lite-PATCHES.txt`、`acorn-LICENSE`、`acorn-AUTHORS`、`CHROMIUM-ABOUT`、`CHROME-CREDITS.html`、`NOTICE`、`THIRD-PARTY.md`。

## 2. 权限矩阵（修改 / 闭源商用 / 随 FPK 再分发）

| 组件 | 允许修改 | 允许闭源商用 | 允许随 FPK 再分发 | 商标 / 附带资产注意 |
| --- | --- | --- | --- | --- |
| Google Chrome for Testing 159.0.8154.112 二进制 | 否（通用条款禁止） | **未获明确授权** | **未获明确授权** | 包内含 `product_logo_48.png`；`WidevineCdm` 已在打包时剔除，严禁携带 |
| `@trimjs/web-app 0.7.0` | **未声明（默认保留所有权利）** | **未声明** | **未声明（待飞牛确认）** | 公开 npm 包无 `license` 字段、无 LICENSE；依赖仓库不可访问 |
| `ego-lite` 开源仓库代码（锁定提交 `aa6659cf...`） | **是**（MIT） | **是**（MIT） | **是**（MIT，须保留版权与许可全文） | **闭源桌面浏览器安装包（macOS `.dmg`/Windows `.exe`）不在 MIT 内**；`agent-skills/` 内含 CitroLabs 品牌图标及未在 fnOS 使用的安装脚本 |
| Acorn `8.17.0`（内联于 `ego-sdk/index.js`） | **是**（MIT） | **是**（MIT） | **是**（MIT，须保留版权、许可与 `AUTHORS`） | 已补齐 `licenses/acorn-AUTHORS` 并随包分发 |

## 3. 官方条款依据与关键核查结论

### 3.1 Google Chrome for Testing 159.0.8154.112 linux64（阻断）

- **官方来源**：
  - [Chrome for Testing 用途说明](https://developer.chrome.com/blog/chrome-for-testing)
  - [GoogleChromeLabs/chrome-for-testing 仓库](https://github.com/GoogleChromeLabs/chrome-for-testing)（Issue [#21](https://github.com/GoogleChromeLabs/chrome-for-testing/issues/21)、[#226](https://github.com/GoogleChromeLabs/chrome-for-testing/issues/226)）
  - [Google 条款](https://policies.google.com/terms)（[中文版](https://policies.google.com/terms?hl=zh-CN)）
  - [Google Chrome and ChromeOS Additional Terms of Service](https://www.google.com/chrome/terms/)（本机二进制内 `chrome://terms` 标注 *Last modified: September 30, 2025*）
- **条款原文摘要**：
  - Google 通用条款：*"You may not copy, modify, distribute, sell or lease any part of our services or software. Also, you may not reverse engineer or attempt to extract any of our source code unless you have our written permission or applicable law lets you do so."*
  - Chrome 附加条款：*"These Google Chrome and ChromeOS Additional Terms of Service apply to the executable code version of Chrome and ChromeOS. Most source code for Chrome is available free of charge under open source software license agreements at chrome://credits."*
  - AVC 专利声明（摘自本机 `chrome://terms`）：*"THIS PRODUCT IS LICENSED UNDER THE AVC PATENT PORTFOLIO LICENSE FOR THE PERSONAL USE OF A CONSUMER OR OTHER USES IN WHICH IT DOES NOT RECEIVE REMUNERATION TO (i) ENCODE VIDEO ... AND/OR (ii) DECODE AVC VIDEO ... NO LICENSE IS GRANTED OR SHALL BE IMPLIED FOR ANY OTHER USE."*
  - `WidevineCdm/LICENSE`（原始下载包内存在，**本 FPK 已剔除**）：*"You may not use, modify, sell, or otherwise distribute the Software without a separate license agreement with Google. The Software is not open source software."*
- **关键区分**：`GoogleChromeLabs/chrome-for-testing` 仓库根 Apache-2.0 **仅覆盖工具与脚本代码，不覆盖下载到的浏览器二进制**。
- **不确定性**：
  1. `chrome://credits`（本机实测导出约 5.37 MB / 104,180 行，含大量 BSD/MIT/Apache/MPL 及 285 处 GPL/LGPL 提及）已离线随 FPK 分发于 licenses/CHROME-CREDITS.html，若未来获得合法二进制分发资格，须一并满足开源告知要求。
  2. `vendor/chromium/product_logo_48.png` 为 Google Chrome 商标图形，随包分发存在商标风险。
  3. 即使改用 Chromium 快照或 `chrome-headless-shell`，商业分发仍涉及 H.264/AVC 等编解码专利风险，以及 `chrome-headless-shell` 本身作为 CfT 变体的许可灰色地带（见 Issue #226）。

### 3.2 `@trimjs/web-app 0.7.0`（阻断）

- **官方来源**：
  - [npm `@trimjs/web-app@0.7.0`](https://www.npmjs.com/package/@trimjs/web-app/v/0.7.0)
  - [飞牛开发者文档（应用上架）](https://developer.fnnas.com/docs/quick-started/publish-application/)
  - [统一网关](https://developer.fnnas.com/docs/core-concepts/gateway-registration/)、[共享授权](https://developer.fnnas.com/api/authorization/shared-access/)、[当前用户 ACL](https://developer.fnnas.com/api/authorization/file-acl/)、[常见问题](https://developer.fnnas.com/docs/faq/)
- **核查发现**：
  - `package.json` **缺少 `license` 字段**，`files` 仅含 `["dist"]`，无 `LICENSE`/`NOTICE` 文件；`dist/index.js` 内无版权或授权注释。
  - `package.json` 声明 `repository.url` 为 `git+https://github.com/fygonas-labs/web-app.git`，公开检索无法访问（疑似私有或已移除）。
  - 同命名空间公开包 `@trimjs/trim-cli` 在 npm 标注为 `UNLICENSED`（[来源](https://www.npmjs.com/package/@trimjs/trim-cli)）。
  - `package.json` `devDependencies` 中存在打包进 `dist/index.js` 的疑似组件：`rxjs`（产物命中 `Observable` 15 次）、`@fn/micro-app-postmate`（命中 `postmate` 1 次）、`@fn/micro-app-event`、`@trimjs/bridge-protocol`；后三者在公共 npm 上无法查到许可证。
- **不确定性**：飞牛文档鼓励开发微应用时引入该 SDK，但**公开发布到 npm 不等于授予开源再分发许可**；未获官方明确许可前按“保留所有权利”保守阻断。

### 3.3 `ego-lite`（锁定提交 + 24 个本地补丁 + 捆绑 Acorn 8.17.0）

- **官方来源**：
  - [仓库主页](https://github.com/citrolabs/ego-lite)
  - [锁定提交 LICENSE（MIT）](https://github.com/citrolabs/ego-lite/blob/aa6659cf86bb3e0e16625baa1d5785bbad0e38f5/LICENSE)
  - [Acorn 8.17.0 npm](https://www.npmjs.com/package/acorn/v/8.17.0)
- **Fork / 补丁核查**：
  - `patches/001`–`024`（共 24 个补丁）在 `aa6659cf86bb3e0e16625baa1d5785bbad0e38f5` 上修改 14 个 TS 文件（`+1269 / -51` 行），`scripts/build-sdk.mjs` 现已在 `vendor/ego-sdk/PATCHES.txt`（并复制为 `app/licenses/ego-lite-PATCHES.txt`）完整写入上游地址、锁定提交、修改说明、每个补丁的 SHA-256 及捆绑 Acorn 信息。
- **构建捆绑依赖核查**：
  - `package/ego-browser/package-lock.json` 共 87 个包：**唯一生产依赖为 `acorn@8.17.0`（MIT）**，其余 86 个均为 `devDependencies`（`MIT` / `0BSD` / `Apache-2.0`）。
  - `scripts/build.mjs` 使用 Rollup 打包，外部仅保留 `node:*` 内置模块；静态扫描 `vendor/ego-sdk/index.js` 确认 `tslib` helper 命中为 **0**，未捆绑 `esbuild`/`rollup`/`typescript`。
- **版权声明完整性发现与修复**：
  - 已发现并修复 `acorn-LICENSE` 引用 `(see AUTHORS)` 但此前 FPK 缺失 `AUTHORS` 的问题：已将 `acorn-AUTHORS` 纳入仓库 `licenses/acorn-AUTHORS`，并在构建时同步写入 `vendor/ego-sdk/acorn-AUTHORS` 和 `app/licenses/acorn-AUTHORS`。
  - 现存注意：`vendor/ego-sdk/index.js` 经 Rollup 打包后未在文件顶部保留 `ego-lite` 版权注释（扫描 `Copyright` 命中为 0，仅保留 Acorn 的一段介绍注释）。为避免本轮改动核心运行时产物 SHA-256，当前通过随包强制附带 `LICENSE`、`PATCHES.txt`、`acorn-LICENSE`、`acorn-AUTHORS` 满足 MIT 条件；后续如需单独拷贝 `index.js` 分发，应在构建配置中增加 Rollup `banner`。
  - `vendor/ego-sdk/agent-skills/ego-browser/` 随包携带了 CitroLabs 的 `logo.png`、`composer-icon.png` 以及面向 macOS/Windows 下载闭源桌面版 `egolite` 的安装脚本（fnOS 不执行）。上述文件位于 MIT 仓库内，但品牌图标商标及 `cdn.ego.app` 闭源桌面安装包**不属于 MIT 授权范围**。
- **不确定性**：
  1. `package/ego-browser/src/driver/page-keyboard.ts` 注释写明 `MAC_EDITING_COMMANDS` *"is the same platform command set used by Playwright's Chromium driver."*；虽然按键命令表可能属于事实/接口兼容数据，但若上游直接复制了 Playwright（Apache-2.0）代码片段且未附 NOTICE，存在轻微第三方声明不确定性。
  2. `vendor/ego-lite` 未提供独立的 `TRADEMARK` 文件；如在应用界面/商店素材使用 “ego lite” 名称或 logo，建议先确认品牌授权（当前应用 UI 仅在「关于」中注明驱动来源）。

## 4. 本轮已完善的声明与预检（保留阻断）

- 新增仓库追踪文件 `licenses/acorn-AUTHORS`（141 行，来自 Acorn 官方贡献者列表，SHA-256 `509b2d8f739a34ab8cf91c5f75653af633b421ca8913162ccad5271277e68c38`）。
- `scripts/fetch-chromium.mjs`：导出并强校验固定 `CHROME_SHA256`。
- `scripts/build-sdk.mjs`：生成包含上游 URL、提交号、修改说明、24 个补丁 SHA-256 及捆绑 Acorn 信息的 `PATCHES.txt`，并复制 `acorn-LICENSE`、`acorn-AUTHORS` 到 `vendor/ego-sdk/`（支持 `--notices-only` 在离线环境仅更新声明而不改动 `index.js`）。
- `scripts/build-fpk.mjs`：
  - 保留 `FNAB_STORE_CHECK=1` 预检阻断，并逐条列出两项未解阻断原因。
  - 校验 `vendor/chromium/chrome` SHA-256 与裁剪后 `WidevineCdm/` 不存在。
  - 强制要求并随包复制 `ego-lite-PATCHES.txt`、`acorn-LICENSE`、`acorn-AUTHORS`。
  - 完善随包 `app/licenses/THIRD-PARTY.md` 内容与哈希记录。
- `README.md` 许可段落与本文档同步。

## 5. 最小可行方案（供决策，不自行变更核心运行时）

### 方案 A：解决 Chrome for Testing 分发许可
1. **（优先）改用开源可再分发的 Chromium 构建并重测**：
   - 评估使用 Debian 官方 `chromium` 包（由 NAS 按需安装或依赖声明）或自行构建/使用不含闭源 DRM 与 Google 商标、带完整 `credits`/LGPL 源码要约的开源 Chromium 构建（禁用专有编解码器可规避 AVC 专利问题）。
   - 同时移除 `product_logo_48.png`，并随包导出对应的 `chrome://credits` 离线声明文件。
2. **（备选）运行时由用户/管理员触发首次下载（需确认 UX 与飞牛审核政策）**：FPK 不内嵌浏览器二进制，避免“随 FPK 再分发”，但仍需在文档中提示网络要求及最终用户适用 Google 条款，且需向飞牛确认是否允许安装后拉取二进制。
3. **（合规成本最高）向 Google 申请书面再分发授权**：适合必须随包绑定 Google 官方 CfT 的商业场景。

### 方案 B：解决 `@trimjs/web-app@0.7.0` 分发许可
1. **（优先）向飞牛官方确认授权或改用明确许可版本**：请飞牛开发者支持在 npm 包补充 SPDX `license` / `LICENSE` 文件，或书面确认第三方 FPK 可原样内嵌 `dist/index.js`（以及是否需附带 RxJS 等子依赖声明）。
2. **（备选）移除内嵌副本**：若飞牛允许通过宿主环境提供或外部 CDN 加载，或若仅使用简单 `postMessage` / `/app-auth/pick-shared-file` URL 跳转即可满足目录授权流程，则可评估在独立改动中移除对 `web/vendor/trim-web-app.js` 的捆绑并复测桌面/App 兼容性。

### 方案 C：`ego-lite` 后续可选加固
- 如未来需要单独拷贝或分发 `vendor/ego-sdk/index.js` 文件本身，建议在独立 PR 中通过 Rollup `banner` 注入 `ego-lite` 与 `Acorn` 的版权和 MIT 许可头。
- 如不需要 `agent-skills/ego-browser/` 内的桌面安装脚本和 logo，可在后续构建清理 PR 中按需裁剪。

## 6. 可直接使用的询证文案（草稿，未外发）

### 6.1 致 Google / Chrome 团队（英文草稿）

```text
Subject: Redistribution inquiry — Chrome for Testing 159.0.8154.112 (linux64) in a third-party NAS app

Hello Chrome for Testing team,

We are developing a third-party NAS application (fn-agent-browser, for fnOS / x86-64 Linux) that uses Google Chrome for Testing 159.0.8154.112 (linux64) downloaded from:
https://storage.googleapis.com/chrome-for-testing-public/159.0.8154.112/linux64/chrome-linux64.zip

We would like to confirm the licensing and redistribution terms before publishing to an app store:
1. Does Google permit bundling the Chrome for Testing linux64 binary (with WidevineCdm removed) inside a downloadable third-party application package (.fpk) distributed via a NAS app store (free or commercial)?
2. Are Google Chrome Terms of Service / Google ToS applicable to Chrome for Testing binaries, or is there a separate redistribution exception?
3. If redistribution is permitted, what exact license notices, credits (chrome://credits), branding/logo restrictions (e.g., product_logo_48.png), and AVC/codec conditions must be satisfied?
4. If redistribution of Chrome for Testing binaries is not permitted, what official Google/Chromium distribution option do you recommend for embedded Linux automation?

Thank you for your guidance.
Best regards,
[Your Name / Maintainer]
[Project URL / Contact]
```

### 6.2 致飞牛 fnOS 开发者支持（中文草稿）

```text
主题：关于在第三方飞牛应用 FPK 中内嵌 @trimjs/web-app@0.7.0 的许可与分发确认

飞牛开发者支持团队您好：

我正在开发面向 fnOS 应用中心的第三方应用「Agent 浏览器」（fn-agent-browser），为支持管理员在应用内调用官方共享目录授权弹窗，按开发者文档在前端静态资源中内嵌了 npm 公开发布包 @trimjs/web-app@0.7.0 的 dist/index.js（SHA-256: 589e8d1dd5ffce5ac033b9aab54d61f72d39acab3373fc63eeef6d4ef89b65fd）。

在上架合规核查中发现：
1. @trimjs/web-app@0.7.0 的 package.json 未声明 license 字段，包内未附带 LICENSE / NOTICE 文件；
2. package.json 指向的仓库 git+https://github.com/fygonas-labs/web-app.git 当前无法公开访问；
3. dist/index.js 构建产物中疑似打包了 rxjs、@fn/micro-app-postmate 等子依赖，但未附带对应的第三方开源声明。

想请教并书面确认：
1. 飞牛是否允许第三方开发者在随 FPK 上架的应用中原样内嵌分发 @trimjs/web-app@0.7.0 的 dist/index.js（含免费与未来可能的商用场景）？
2. 是否需要随包附带特定的版权声明、许可文本或子依赖声明（如 Apache-2.0 / MIT 告知）？
3. 后续版本是否计划在 npm 包中补充 SPDX license 字段及 LICENSE 文件？或者是否有官方推荐的宿主提供方式以免除应用侧内嵌？

感谢支持！
[开发者名称 / 联系邮箱]
[应用名：fn-agent-browser / 当前版本：1.2.53]
```

## 1.2.44–1.2.45 复核与官方条款更新（2026-12-28 / 2026-12-29）

网页使用系统字体栈，不复制主机字体。未发现独立 TTF、OTF、TTC、WOFF 或 WOFF2 文件。Chrome 资源包内嵌内容按对应版本 credits 一并核对，不推断获得额外字体授权。Chrome 附带 ANGLE、SwiftShader、Vulkan、ICU、语言资源及辅助脚本，随原组件核实商标、编解码、源码提供与各项许可义务。未单独拆解压缩资源。Node.js 22、Python、系统字体和构建工具不随包分发。许可文件见 `licenses/THIRD-PARTY.md` 与同目录原文。仍须确认 Chrome 二进制和 Trim SDK 授权，复核 CitroLabs 图标使用范围。

本次通过 HTTPS 实时核查官方页面新增/确认以下要点：
- **Google Chrome 附加条款**（`https://www.google.com/chrome/terms/`）标题现为 `Chrome/ChromeOS/GooglebookOS Additional Terms of Service`，标注 *Last modified: 30 September, 2025*；仍明确适用于 Chrome 可执行代码，大部分源码许可列于 `chrome://credits`，并含 AVC 专利声明。
- **Chrome for Testing 官方说明**（`https://developer.chrome.com/blog/chrome-for-testing`）明确指出：*"Chrome for Testing has been created purely for browser automation and testing purposes. It should only be used to consume trustworthy content."* 作为通用 NAS 浏览器的用途匹配性与风险披露需在审核及用户文档中如实说明。
- **飞牛《应用上架协议》§4.2**（`https://developer.fnnas.com/app-publishing/`）禁止未经审核通过以远程动态加载、热更新、跳转下载等方式规避审核；因此前文方案 A 备选 2（运行时由管理员触发首次下载浏览器二进制）在实施前**必须先取得飞牛官方明确认可**。
- **npm 与 GitHub 实时复核**：`@trimjs/web-app@0.7.0` 仍无 `license` 字段（`null`），`integrity` 一致；`acorn@8.17.0` 为 `MIT`；`ego-lite` 锁定提交 `aa6659cf86bb3e0e16625baa1d5785bbad0e38f5` 的 `LICENSE` 首行为 `MIT License`（1,066 字节）。
