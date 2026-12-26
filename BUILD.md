# 从源码构建（可复现）

本仓库是 fn-agent-browser 的完整源码；发布包 `dist/fn-agent-browser-<版本>.fpk` 就是由本仓库的对应提交用下面步骤构建出来的。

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
npm run build-fpk        # 打包为 dist/fn-agent-browser-<version>.fpk
npm test                 # 219 项单元/集成测试（需要本机有 Chrome 二进制，已在 vendor/chromium）
```

## 可核对的构建输入

- `patches/`：对 ego-lite SDK 的全部本地补丁（001–024，按文件名顺序应用，内容可逐行审查）
- `scripts/fetch-chromium.mjs`：固定 Chrome for Testing `159.0.8154.112`（googleapis 官方源）
- `scripts/build-sdk.mjs`：固定 ego-lite 提交 `aa6659cf86bb3e0e16625baa1d5785bbad0e38f5`
- `fpk/`：应用包结构（manifest、cmd、config、app/ui、图标）
- `src/`、`web/`、`fnab-mcp.mjs`、`remote-client.mjs`：应用代码（bridge / 手机端页面 / MCP 服务器 / 远程客户端）

## 与发布包核对

对同一个提交执行 `npm run build-fpk` 后，对比 `dist/fn-agent-browser-<版本>.fpk` 的 SHA-256 与发布方给出的值。
注意：`fnpack build --nosign` 的 归档元数据里可能带构建时间戳，若哈希不一致，可比较解包后的文件树（`tar tzf` 或解包后逐文件 `sha256sum`）；代码与资源应完全一致。

## 商店候选检查

本地构建仅供测试。使用 `FNAB_STORE_CHECK=1 npm run build-fpk` 检查分发阻断项。当前包包含 Google Chrome for Testing 和飞牛前端 SDK，许可未确认时检查应失败。不得直接把本地包作为商店包。见 docs/DISTRIBUTION.md。
