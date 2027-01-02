# 从源码构建（可复现）

本仓库是 fn-agent-browser 的完整源码；签名发布包由对应版本提交用下面步骤构建（默认不带参数仅生成本地未签名调试包）。

## 环境要求

- Node.js ≥ 22（与飞牛 `nodejs_v22` 一致；构建脚本用 `node` 和 `npm`）
- git、curl/unzip（或脚本自带的下载逻辑）
- `fnpack`（飞牛官方打包 CLI，需自行安装并加入 PATH）
- 首次构建需要联网：下载 Chrome for Testing、克隆 ego-lite 并 `npm ci`
- 不需要任何私钥/证书（`--nosign` 未签名本地包；正式签名需自己的开发者证书，见 README）

## 步骤

```bash
git clone <本仓库地址> fn-agent-browser && cd fn-agent-browser
git checkout <版本对应的提交，例如 v1.2.4 的提交号>

npm run fetch-chromium   # 下载 Chrome for Testing 159.0.8154.112 到 vendor/chromium
npm run build-sdk        # 克隆 ego-lite 锁定提交 aa6659cf86bb3e0e16625baa1d5785bbad0e38f5，
                         # 依次应用 patches/ 下全部补丁并构建到 vendor/ego-sdk
npm run build-fpk        # 打包为 dist/debug/fn-agent-browser-<version>-unsigned-debug.fpk
npm test                 # 单元/集成测试（需要本机有 Chrome 二进制，已在 vendor/chromium）
```

## 可核对的构建输入

- `patches/`：对 ego-lite SDK 的全部本地补丁（001–025，按文件名顺序应用，内容可逐行审查）
- `scripts/fetch-chromium.mjs`：固定 Chrome for Testing `159.0.8154.112`（googleapis 官方源）
- `scripts/build-sdk.mjs`：固定 ego-lite 提交 `aa6659cf86bb3e0e16625baa1d5785bbad0e38f5`
- `fpk/`：应用包结构（manifest、cmd、config、app/ui、图标）
- `src/`、`web/`、`fnab-mcp.mjs`、`remote-client.mjs`：应用代码（bridge / 手机端页面 / MCP 服务器 / 远程客户端）

### 已备依赖的本地复验

可直接使用经核对的 `vendor/chromium` 和 `vendor/ego-sdk`，不要求额外保留 ego-lite 检出目录。`build-fpk` 根据 SDK 随附的 `PATCHES.txt` 检查上游提交、补丁名称、顺序和逐项摘要，并检查 Acorn 版本、许可摘要与作者文件。校验不等于从上游独立重建；依赖来源和 SDK 入口摘要仍须记录。变更任何补丁后重新运行 `build-sdk`，不可手改清单。打包会复制 Chromium 再调整权限，不更改依赖目录；预留足够的暂存空间。

## 与发布包核对

对同一个提交执行 `npm run build-fpk` 后，对比 `dist/debug/fn-agent-browser-<版本>-unsigned-debug.fpk` 的 SHA-256 与发布方给出的值。
注意：`fnpack build --nosign` 的 归档元数据里可能带构建时间戳，若哈希不一致，可比较解包后的文件树（`tar tzf` 或解包后逐文件 `sha256sum`）；代码与资源应完全一致。

## 商店候选检查

执行 `FNAB_STORE_CHECK=1 npm run build-fpk` 或 `node scripts/build-fpk.mjs store` 时，脚本会输出 Google Chrome for Testing 与 `@trimjs/web-app` 的未确认再分发风险提示。默认拒绝继续；若维护者决定保留现有内核与 SDK 并自行承担残留风险，需显式传入 `--accept-redistribution-risk`（或环境变量 `FNAB_ACCEPT_REDISTRIBUTION_RISK=1`）才可继续构建，且其余签名、密钥排除、哈希与完整性校验全部保持启用。详见 `docs/DISTRIBUTION.md`。

## 1.2.53 本机签名与验收

打包前确认目标文件不存在，保留所有旧候选。构建根目录和 `TMPDIR` 应放在私有父目录（0700）内，且其文件系统应能按 `umask 022` 生成 0755 目录和 0644 文件。某些 NAS 路径即使设置该掩码也会把新目录建成 0700。若发生此情况，应在权限行为正常的本机临时盘上复制已校验的源码和依赖、独立构建，不能就地改签名包。以归档内实际权限为准，不仅看暂存副本。

清单更新说明中的 PR 号用 `PR 11` 这类格式。`fnpack` 会把井号后的内容当作注释。验包时解析最终 `manifest` 的有效字段，除工具生成的 `checksum` 与等号周围空白外，所有字段（包括完整更新记录）都应与 `fpk/manifest` 相同。

> **版本号提示**：`1.2.43`（`v1.2.43-rc.1`）与 `1.2.44`（`v1.2.44-rc.1`）均已作为未签名预发布包发布至 GitHub Pre-release 与 FnDepot 外部源。按 FnDepot V2 规范已发布版本不可同版本替换，正式签名版自 `1.2.45` 起编号。

默认构建输出到 `dist/debug/`（标记 `unsigned-debug`，仅限本地调试，不要重命名为正式包）。正式签名构建输出到 `dist/signed/`（`signed-local`），带风险确认的商店构建输出到 `dist/store/`（`store-signed`）。

Linux 构建需 Python 3.9+、tar、OpenSSL 和支持 cert 的 fnpack。本次核对 1.3.4。Chrome 首次构建会在本机临时配置下导出 chrome://credits 到 .build/credits.html 并验证摘要。若环境不支持沙箱，请在支持沙箱的隔离构建机导出。摘要不符请核对浏览器版本、语言和原文，勿跳过检查。

只在开发者本人受控电脑操作，使用可信工具、加密磁盘与全新空目录，勿把密钥放到仓库、共享盘、日志、聊天或构建服务。已有有效证书时跳过生成，并将第二段的 dir 改为现有独立目录。先完成上方 Chromium、SDK 构建和调试包回归。以下为 Bash 示例，第一组命令任何一步失败均停止。

```bash
(
  set -eu
  umask 077
  mkdir -m 700 "$HOME/fnos-signing-1247"
  cd "$HOME/fnos-signing-1247"
  openssl req -new -newkey rsa:2048 -nodes -keyout developer.key -out developer.csr -subj "/CN=fnOS Development/O=fnOS/OU=P1"
  chmod 600 developer.key
)
```

私钥没有口令，请加密离线备份。仅将 CSR 交给开发者中心。将签发的 developer.crt 放回同一独立目录。核对平台账号和证书归属。下列命令在仓库根执行，导入会更新 fnpack 本地存储，先确认不会覆盖其他身份。签名模式只调用官方 CLI，不接受命令行传入密钥内容。失败应立即停止，不会自动回落到调试包。

```bash
(
  set -eu
  umask 077
  dir="$HOME/fnos-signing-1247"
  test -s "$dir/developer.key" && test -s "$dir/developer.crt" || exit 1
  fnpack cert import -key "$dir/developer.key" -crt "$dir/developer.crt"
  fnpack cert status
  openssl x509 -in "$dir/developer.crt" -noout -fingerprint -sha256 -dates
  npm run build-fpk -- signed
  pkg=dist/signed/fn-agent-browser-1.2.53-signed-local.fpk
  node scripts/check-fpk.mjs signed "$pkg"
  tar -xOzf "$pkg" META-INF/developer.crt | openssl x509 -noout -fingerprint -sha256 -dates
  git rev-parse HEAD
  sha256sum "$pkg" > "$pkg.sha256"
  sha256sum -c "$pkg.sha256"
)
```

逐字对比导入证书与包内证书的 SHA-256 指纹。fnpack 导入检查配对、用途和有效期（官方 `fnpack` 文档同时列出了 `fnpack build --key ./developer.key --cert ./developer.crt`，但推荐使用 `fnpack cert import` 以避免密钥路径留在命令历史中）。检查脚本检查两层归档路径与类型、关键文件、应用名与版本一致性、签名元数据 JSON 对象及证书可解析与到期时间。文件名检查不能识别任意改名的密钥，请用干净检出并审查新增文件。摘要用于确认测试文件相同。本机版本未提供独立 verify 子命令，不能由这些检查推出签名有效、证书未注销或平台信任。须用同一最终包在目标 fnOS 手动安装核查签名身份、警告及安装日志，拒绝任何异常，完成新装、升级、卸载和功能回归。日后获准提交且阻塞清除后再由开发者中心解析校验归属和签名。不要手改包。泄露须注销并重新生成。

官方依据见[应用签名](https://developer.fnnas.com/docs/quick-started/app-signing/)、[fnpack](https://developer.fnnas.com/docs/cli/fnpack/)与[上架应用](https://developer.fnnas.com/docs/quick-started/publish-application/)。
