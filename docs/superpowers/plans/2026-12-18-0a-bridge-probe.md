# 0a 桥接探针 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让 ego-lite 的开源驱动（`ego-browser`）跑在飞牛 NAS 上：自写 `globalThis.ego` 绑定层接到无头 Chromium 159，并用它自带的 92 个端到端用例逐条记录通过/失败，据此判定设计文档方案 A 是否成立。

**Architecture:** 三个进程。薄客户端 `bin/fn-agent-browser` 把标准输入里的脚本经 Unix Socket 送给桥接服务；桥接服务（常驻、Node 22+、开发期以 `ClaudeCode` 用户运行）拥有 Chromium 与 CDP 连接、Space/Profile 状态，并启动一个宿主子进程；宿主进程常驻、加载锁定的 ego-lite 驱动包、把 `globalThis.ego` 的调用经标准输入输出转发回桥接服务后调用 `runMain()` 执行脚本。宿主的父进程号由此稳定（驱动按父进程号索引跨轮状态）。

**Tech Stack:** Node.js ≥ 22（ESM，无第三方依赖；Node 内置 `WebSocket` 与 `node:test`）；Chromium headless shell 159.0.8154.112（Chrome for Testing）；ego-lite 提交 `aa6659cf86bb3e0e16625baa1d5785bbad0e38f5` 的 `dist/out`（MIT）。

**Spec:** `/vol1/1000/Claude/fn-agent-browser/docs/superpowers/specs/2026-12-18-agent-browser-design.md`

**驱动契约参考（实现时以这些文件为准）：**
- `/vol1/1000/Claude/fn-agent-browser/vendor/ego-lite/package/ego-browser/scripts/real-browser-e2e/`（端到端用例与运行器）
- `/vol1/1000/Claude/_thirdparty/ego-lite/repo/docs/native-bindings-api.md`（`globalThis.ego` 各方法与错误码）
- `/vol1/1000/Claude/_thirdparty/ego-lite/repo/docs/native-snapshot-ref-requirement.md`（快照要求）
- `/vol1/1000/Claude/_thirdparty/ego-lite/repo/docs/ego-browser-skill-command.md`（`skill` 子命令契约）

## Global Constraints

- Node ≥ 22。本机 PATH 上的 node 是 v26.15.0；飞牛 `nodejs_v22` 应用是 v22.24.0（`/var/apps/nodejs_v22/target/bin/node`）。两者都要能跑。
- 只用 Node 标准库，不引入任何 npm 运行时依赖（驱动包的构建依赖装在 `vendor/ego-lite` 内，不进本项目）。
- 目标机器 x86_64。开发期以 `ClaudeCode` 用户运行，不用 root，不用 sudo。
- 驱动包锁定提交 `aa6659cf86bb3e0e16625baa1d5785bbad0e38f5`；保留 MIT 许可声明。
- Chromium 固定 `159.0.8154.112`，下载地址 `https://storage.googleapis.com/chrome-for-testing-public/159.0.8154.112/linux64/chrome-headless-shell-linux64.zip`（131,970,436 字节；官方未提供校验文件，以 `--version` 输出核对版本）。
- `vendor/`、`node_modules/`、`dist/` 已在 `.gitignore` 中，不提交。
- 走 HTTPS 的 git 操作必须用系统 git：`PATH=/usr/bin:$PATH`（或直接调用 `/usr/bin/git`）。
- 不实现 `egoAutomated.enable`（驱动对它失败会静默忽略）。0a 不屏蔽回环地址（端到端样例站点在 127.0.0.1），回环屏蔽留到阶段 3。
- Space 编号用磁盘上的递增计数器，永不复用。0a 不做多调用方鉴权（只用目录权限 0700/0600 保护 Socket）。
- 错误码与返回形状照 `native-bindings-api.md`；SDK 的 `invokeEgo` 对「reject」和「resolve `{error, error_code}`」都认，但 `snapshot` 必须 reject（`Error` 带 `error_code` 属性）。

## Review Focus

1. 脚本没调用 `useTaskSpace` 就调用任务级接口（`createTab` / `listTabs` / `snapshot` / `sendCDPMessage`）：应得到 `EGO_TASK_SPACE_NOT_SELECTED`，不能崩溃，也不能落到别的空间。→ Task 4、Task 7、Task 8 的测试。
2. 同名 Space 冲突：再建同名 Space 得到 `EGO_TASK_SPACE_NAME_IN_USE`（消息含 `already exists`）；关掉之后同名可以重建。→ Task 7 测试。
3. 一轮脚本抛错（或语法错误）之后，下一轮仍能正常工作，且不会沿用上一轮选中的空间。→ Task 4、Task 5 测试。
4. 用户控制期间（`handOffTaskSpace` 之后）`sendCDPMessage` 通过 `onSendCDPMessageError` 报 `EGO_TASK_SPACE_USER_IN_CONTROL`，不抛异常、不静默丢弃。→ Task 8 测试。
5. 原始 CDP 指令 `Target.closeTarget` / `Target.activateTarget` 指向别的空间的标签页时被拒绝（`EGO_OPERATION_FAILED`），目标不受影响。→ Task 8 测试。

---

### Task 1: 工程骨架与共享工具

**Files:**
- Create: `package.json`
- Create: `src/shared/paths.mjs`
- Create: `src/shared/ndjson.mjs`
- Test: `test/shared.test.mjs`

**Interfaces:**
- Produces:
  - `paths.mjs`: `fnbHome(): string`、`socketPath(): string`、`stateFile(): string`、`pidFile(): string`、`chromeProfileDir(): string`
  - `ndjson.mjs`: `createJsonLineReader(stream, onMessage): void`、`writeJsonLine(stream, obj): void`

- [ ] **Step 1: 写失败测试**

```js
// test/shared.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { Readable, Writable } from "node:stream";
import { createJsonLineReader, writeJsonLine } from "../src/shared/ndjson.mjs";
import { fnbHome, socketPath, stateFile, pidFile, chromeProfileDir } from "../src/shared/paths.mjs";

test("ndjson reader handles split lines, multiple lines per chunk, and blank lines", () => {
  const seen = [];
  const s = new Readable({ read() {} });
  createJsonLineReader(s, (m) => seen.push(m));
  s.push('{"a":1}\n{"b"');
  s.push(':2}\n\n{"c":3}\n');
  s.push(null);
  assert.deepEqual(seen, [{ a: 1 }, { b: 2 }, { c: 3 }]);
});

test("writeJsonLine writes one JSON object plus newline", () => {
  let out = "";
  const w = new Writable({ write(c, _e, cb) { out += c; cb(); } });
  writeJsonLine(w, { x: 1 });
  writeJsonLine(w, { y: "z" });
  assert.equal(out, '{"x":1}\n{"y":"z"}\n');
});

test("paths honour FNAB_HOME and FNAB_SOCKET", () => {
  const prevHome = process.env.FNAB_HOME;
  const prevSock = process.env.FNAB_SOCKET;
  try {
    process.env.FNAB_HOME = "/tmp/fnb-home";
    delete process.env.FNAB_SOCKET;
    assert.equal(fnbHome(), "/tmp/fnb-home");
    assert.equal(socketPath(), "/tmp/fnb-home/bridge.sock");
    assert.equal(stateFile(), "/tmp/fnb-home/state.json");
    assert.equal(pidFile(), "/tmp/fnb-home/bridge.pid");
    assert.equal(chromeProfileDir(), "/tmp/fnb-home/chrome-profile");
    process.env.FNAB_SOCKET = "/tmp/other.sock";
    assert.equal(socketPath(), "/tmp/other.sock");
  } finally {
    if (prevHome === undefined) delete process.env.FNAB_HOME; else process.env.FNAB_HOME = prevHome;
    if (prevSock === undefined) delete process.env.FNAB_SOCKET; else process.env.FNAB_SOCKET = prevSock;
  }
});
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test test/shared.test.mjs`
Expected: FAIL，找不到 `../src/shared/*.mjs`

- [ ] **Step 3: 实现**

`package.json`（无 dependencies）：

```json
{
  "name": "fn-agent-browser",
  "private": true,
  "type": "module",
  "engines": { "node": ">=22" },
  "scripts": {
    "test": "node --test test/",
    "fetch-chromium": "node scripts/fetch-chromium.mjs",
    "build-sdk": "node scripts/build-sdk.mjs",
    "e2e": "node scripts/run-e2e.mjs"
  }
}
```

`paths.mjs`：`fnbHome()` 返回 `process.env.FNAB_HOME || path.join(os.homedir(), ".fn-agent-browser")`；`socketPath()` 返回 `process.env.FNAB_SOCKET || path.join(fnbHome(), "bridge.sock")`；其余三个为 `fnbHome()` 下的 `state.json`、`bridge.pid`、`chrome-profile`。

`ndjson.mjs`：`createJsonLineReader` 以 utf8 累积缓冲，按 `\n` 切行，跳过空行，每行 `JSON.parse` 后调 `onMessage(obj)`；`writeJsonLine` 写 `JSON.stringify(obj) + "\n"`。

- [ ] **Step 4: 运行确认通过**

Run: `node --test test/shared.test.mjs`
Expected: PASS（3 个测试）

- [ ] **Step 5: 提交**

```bash
git add package.json src/shared test/shared.test.mjs
git commit -m "feat: project skeleton with shared NDJSON and path helpers"
```

---

### Task 2: 取得 Chromium 159 headless shell

**Files:**
- Create: `scripts/fetch-chromium.mjs`
- 产物（不提交）：`vendor/chromium/chrome-headless-shell`

**Interfaces:**
- Produces: `vendor/chromium/chrome-headless-shell`（可执行）；脚本可重复运行（已存在且版本正确则直接退出 0）。

- [ ] **Step 1: 写脚本**

`scripts/fetch-chromium.mjs` 导出常量 `CHROMIUM_VERSION = "159.0.8154.112"`、`ZIP_BYTES = 131970436`、`ZIP_URL`（见 Global Constraints）。行为：
1. 若 `vendor/chromium/chrome-headless-shell` 存在且 `execFileSync(bin, ["--version"]).toString()` 含 `Chromium ${CHROMIUM_VERSION}`，打印版本并退出 0。
2. `fetch(ZIP_URL)` 下载到 `vendor/chromium.zip.tmp`，核对字节数等于 `ZIP_BYTES`（不等则删掉并报错退出 1）。
3. 用 `/usr/bin/unzip -q -o vendor/chromium.zip.tmp -d vendor/` 解压；把解出的 `vendor/chrome-headless-shell-linux64/` 重命名为 `vendor/chromium/`；`chmod 0o755` 二进制；删除 zip。
4. 再跑一次 `--version`，不含版本号则退出 1。
5. 打印 `vendor/chromium/chrome-headless-shell — <版本行>`。

- [ ] **Step 2: 运行**

Run: `node scripts/fetch-chromium.mjs`
Expected: 打印 `Chromium 159.0.8154.112` 并退出 0；`vendor/chromium/chrome-headless-shell` 存在可执行。

- [ ] **Step 3: 再跑一次确认幂等**

Run: `node scripts/fetch-chromium.mjs`
Expected: 不重新下载（直接打印版本退出 0）。

- [ ] **Step 4: 提交**

```bash
git add scripts/fetch-chromium.mjs
git commit -m "feat: fetch pinned Chromium headless shell 159"
```

---

### Task 3: 构建锁定的 ego-lite 驱动包

**Files:**
- Create: `scripts/build-sdk.mjs`
- 产物（不提交）：`vendor/ego-lite/`（克隆）、`vendor/ego-sdk/`（`dist/out` 的副本）

**Interfaces:**
- Produces: `vendor/ego-sdk/index.js`（驱动单文件包）、`vendor/ego-sdk/ego-browser/SKILL.md`（使用指南）。

- [ ] **Step 1: 写脚本**

`scripts/build-sdk.mjs`：常量 `EGO_LITE_COMMIT = "aa6659cf86bb3e0e16625baa1d5785bbad0e38f5"`、`EGO_LITE_URL = "https://github.com/citrolabs/ego-lite.git"`。行为：
1. `vendor/ego-lite/.git` 不存在则 `execFileSync("/usr/bin/git", ["clone", EGO_LITE_URL, "vendor/ego-lite"], { stdio: "inherit" })`。
2. `rev-parse HEAD` 不等于锁定提交时：`git -C vendor/ego-lite fetch --depth 1 origin <commit>` 然后 `checkout --detach <commit>`；再核对 `rev-parse HEAD`，不等则退出 1。
3. 在 `vendor/ego-lite/package/ego-browser` 里：`npm ci --ignore-scripts --no-audit --no-fund`（PATH 前面加上 `path.dirname(process.execPath)` 保证用同一个 node 的 npm），再 `node scripts/build.mjs`。
4. 清空并复制 `dist/out` → `vendor/ego-sdk/`。
5. 核对 `vendor/ego-sdk/index.js` 存在且 > 100000 字节、`vendor/ego-sdk/ego-browser/SKILL.md` 存在，否则退出 1。

- [ ] **Step 2: 运行**

Run: `node scripts/build-sdk.mjs`
Expected: 退出 0；`ls vendor/ego-sdk` 有 `index.js`、`ego-browser/`、`agent-skills/`。

- [ ] **Step 3: 验证模块可加载且导出 runMain**

Run: `node -e "import('./vendor/ego-sdk/index.js').then(m => console.log(typeof m.runMain))"`
Expected: `function`

- [ ] **Step 4: 提交**

```bash
git add scripts/build-sdk.mjs
git commit -m "feat: build pinned ego-lite SDK bundle"
```

---

### Task 4: 宿主进程与 ego 绑定外壳

**Files:**
- Create: `src/host/main.mjs`
- Create: `src/host/ego.mjs`
- Test: `test/host.test.mjs`

**Interfaces:**
- Consumes: `src/shared/ndjson.mjs`。
- Produces（与桥接服务之间的 NDJSON 消息，宿主侧）：
  - 收：`{type:"round", id:number, sdkPath:string, script:string}`、`{type:"egoResult", callId:number, ok:true, value:any}`、`{type:"egoResult", callId:number, ok:false, message:string, code:string}`、`{type:"cdpEvent", message:string}`、`{type:"cdpSendError", message:string, code:string}`
  - 发：`{type:"out", id:number, stream:"stdout"|"stderr", chunk:string}`、`{type:"done", id:number, code:0|1}`、`{type:"egoCall", callId:number|null, method:string, args:any[], spaceId:number|null}`
  - `createEgo({ call })` 返回 `globalThis.ego` 对象（见 Step 3）。

- [ ] **Step 1: 写失败测试**

`test/host.test.mjs`：起子进程 `node src/host/main.mjs`，用 NDJSON 按上面的形状收发（`sdkPath` 用 `vendor/ego-sdk/index.js` 绝对路径）。断言：

1. 发 `round` 脚本 `console.log(1 + 1)` → 收到含 `2` 的 `out(stdout)` 帧，随后 `done(code 0)`。
2. 发 `round` 脚本 `throw new Error("boom")` → `done(code 1)`，且至少一个 `out` 帧（任一 stream）含 `boom`。
3. 发 `round` 脚本 `console.log(typeof listTabs, typeof snapshotText, typeof useTaskSpace)` → stdout 含 `function function function`（驱动已加载、helper 已注入）。
4. 发 `round` 脚本：
   ```js
   try { await listTabs(); } catch (e) { console.log("CODE=" + e.error_code); }
   ```
   测试侧对收到的 `egoCall`（method `listTabs`, spaceId `null`）回 `{ok:false, message:"Task space not selected", code:"EGO_TASK_SPACE_NOT_SELECTED"}` → stdout 含 `CODE=EGO_TASK_SPACE_NOT_SELECTED`。
5. 两轮之间选中空间不延续：第一轮脚本 `useTaskSpace(5); console.log("A")`（测试侧回任意 `egoCall`），第二轮脚本 `console.log("SPACE=" + JSON.stringify(typeof useTaskSpace))` 不发 egoCall——更直接的断言：第一轮后紧接的 `round` 里脚本调 `await listTabs()`，测试侧收到的 `egoCall.spaceId` 必须为 `null`。

- [ ] **Step 2: 运行确认失败**

Run: `node --test test/host.test.mjs`
Expected: FAIL（`src/host/main.mjs` 不存在）

- [ ] **Step 3: 实现**

`src/host/ego.mjs`：`export function createEgo({ call })`，`call(method, args, spaceId)` 返回 Promise。
- `get selectedSpaceId()` / `setSpaceId(id)`（宿主在每轮开始时设为 `null`）。
- 同步方法：
  - `useTaskSpace(id)`：`id` 必须是有限数字且只传 1 个参数，否则 `throw argError("useTaskSpace requires a numeric id")`；设置选中并返回 `id`。**不发 egoCall**。
  - `sendCDPMessage(message)`：`message` 必须是字符串否则 `argError`；发 `call("sendCDPMessage", [message], selectedSpaceId, {fireAndForget: true})`；返回 `undefined`。
  - `argError(msg)` = `Object.assign(new TypeError(msg), { error_code: "EGO_INVALID_ARGUMENT" })`。
- 异步方法（均经 `call`，`ok:false` 时 `snapshot` reject 带 `error_code` 的 `Error`，其余 resolve `{ error: message, error_code: code }`）：`listProfiles()`、`listTaskSpaces()`、`createTaskSpace(name, profileId?)`、`claimTaskSpace(id, name?)`、`closeTaskSpace()`、`completeTaskSpace()`、`handOffTaskSpace()`、`takeOverTaskSpace()`、`listTabs()`、`createTab(url)`、`snapshot(options?)`、`setAgentTaskState(state)`、`animationHighlightMouseToPosition(x, y)`、`getBrowserVersion()`。
  参数校验（抛 `argError`）：`createTaskSpace` 的 `name` 非空字符串、`profileId` 若给出必须是字符串、其余多余参数拒绝；`claimTaskSpace` 的 `id` 必须是数字、`name` 若给出是字符串；`createTab` 的 `url` 是字符串；`setAgentTaskState` 的 `state` 是字符串；`animationHighlightMouseToPosition` 两个数字；`snapshot` 无参或对象。
- 属性：`onCDPMessage`、`onSendCDPMessageError`（可赋函数，赋非函数视为清除）。宿主收到 `cdpEvent` 帧时 `setImmediate(() => { const f = ego.onCDPMessage; if (typeof f === "function") f(msg); })`；收到 `cdpSendError` 同理调 `ego.onSendCDPMessageError(message, code)`。

`src/host/main.mjs`：
- 顶部先 `globalThis.ego = createEgo(...)`，再按需 `import(pathToFileURL(sdkPath).href)`（按路径缓存模块，同一路径只 import 一次）。
- 收到 `round`：`setSpaceId(null)`；构造 `stdout`/`stderr` 写入器（`{ write(chunk) { writeJsonLine(process.stdout, {type:"out", id, stream, chunk: String(chunk)}) } }`）；`try { const mod = await loadSdk(sdkPath); await mod.runMain({ argv: [], stdinText: script, stdout, stderr }); code = 0 } catch (e) { writeJsonLine(process.stdout, {type:"out", id, stream:"stderr", chunk: (e && e.stack) || String(e) + "\n"}); code = 1 }`；最后发 `{type:"done", id, code}`。
- 收到 `egoResult`：按 `callId` 兑现挂起的 Promise。收到 `cdpEvent`/`cdpSendError`：交给 ego 的异步回调。
- 注意：`runMain` 返回 0 表示成功；`argv` 传 `[]`。

- [ ] **Step 4: 运行确认通过**

Run: `node --test test/host.test.mjs`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/host test/host.test.mjs
git commit -m "feat: host process that loads the ego-lite SDK and exposes globalThis.ego"
```

---

### Task 5: 桥接服务与薄客户端

**Files:**
- Create: `src/bridge/host-link.mjs`
- Create: `src/bridge/server.mjs`
- Create: `src/bridge/main.mjs`
- Create: `src/cli/main.mjs`
- Create: `bin/fn-agent-browser`（可执行，shebang `#!/usr/bin/env node`）
- Create: `test/helpers.mjs`
- Test: `test/cli-bridge.test.mjs`

**Interfaces:**
- Consumes: Task 4 的消息形状；`src/shared/*`。
- Produces（CLI ↔ 桥接服务，Unix Socket 上的 NDJSON）：
  - CLI 发：`{type:"run", sdkPath:string, script:string}`、`{type:"ping"}`
  - 桥接发：`{type:"out", stream, chunk}`、`{type:"done", code}`、`{type:"pong"}`、`{type:"fatal", message}`
- Produces:
  - `server.mjs`: `createBridge({ socketPath, hostScript, handleEgoCall })` → `{ listen(): Promise<void>, close(): Promise<void>, sendToHost(msg): boolean }`；`handleEgoCall({ method, args, spaceId }, { sendToHost })` 返回 `{ok:true, value} | {ok:false, message, code}`。
  - `helpers.mjs`: `makeHome(): Promise<string>`（mkdtemp）、`runCli(args, {input, env}): Promise<{status, stdout, stderr}>`、`stopBridge(home): Promise<void>`；`SDK_PATH`、`BIN_PATH` 常量。

- [ ] **Step 1: 写失败测试**

`test/cli-bridge.test.mjs`：
1. `runCli(["nodejs","--sdk-path", SDK_PATH], { input: 'console.log("hello from bridge")', env: { FNAB_HOME: home } })` → `status === 0`，`stdout` 含 `hello from bridge`。
2. 脚本 `throw new Error("boom")` → `status === 1`，`stdout + stderr` 含 `boom`。
3. 同一 `home` 下再跑一次脚本 `console.log("second")` → status 0，输出含 `second`（桥接服务复用，不重复启动）。
4. `runCli(["skill","--sdk-path", SDK_PATH], {env:{FNAB_HOME: home}})` → status 0，`stdout` 含 `[ego-browser:skill] end of guide`。
5. `runCli(["bogus"], …)` → status 2。
每个测试的 `after` 调 `stopBridge(home)`（读 `bridge.pid` 发 SIGTERM，等进程退出）。

`test/helpers.mjs` 的 `runCli` 用 `spawn(BIN_PATH, args, { env: { ...process.env, PATH: path.dirname(process.execPath) + ":" + process.env.PATH, ...env } })`，写 `input` 到 stdin，收集 stdout/stderr 与退出码。

- [ ] **Step 2: 运行确认失败**

Run: `node --test test/cli-bridge.test.mjs`
Expected: FAIL（`bin/fn-agent-browser` 不存在）

- [ ] **Step 3: 实现**

`host-link.mjs`：`spawnHost({hostScript, onMessage, onExit})` → `{ send(msg) }`。用 `spawn(process.execPath, [hostScript], { stdio: ["pipe","pipe","pipe"] })`；stdin 写 NDJSON；stdout 用 `createJsonLineReader` 读；stderr 原样打到桥接自己的 stderr。子进程退出时清空引用（下次 `send` 时重新拉起）。

`server.mjs`：`net.createServer` 监听 `socketPath`（先 unlink 旧文件，listen 后 `chmod 0o600`）。每个连接：读 `run` → 若正在跑别的轮次就排队（Promise 链，串行）；确保宿主已启动，发 `{type:"round", id, sdkPath, script}`；转发 `out` 帧到该连接；`done` 帧后发 `{type:"done", code}`。`ping` → `pong`。宿主发来的 `egoCall`：`callId !== null` 时 `await handleEgoCall({method, args, spaceId}, {sendToHost})` 并回 `egoResult`；`callId === null`（`sendCDPMessage`）只调用不回复。`close()`：关闭连接、杀宿主、关闭 server。

`main.mjs`：`mkdir -p fnbHome` 且 `chmod 0o700`；`handleEgoCall` 先用占位实现：`async () => ({ok:false, message:"not implemented", code:"EGO_OPERATION_FAILED"})`（Task 7 换成真实绑定）；`listen()`；写 `pidFile`（pid + `\n`）；`SIGTERM`/`SIGINT` → `close()`、unlink socket 与 pid、退出 0。启动失败把原因写到 stderr 并退出 1。

`cli/main.mjs`：`export async function main(argv)`。
- `[]` / `help` / `-h` / `--help` → 用法文本，0。
- `skill [--sdk-path P]` → 指南文件 = `path.join(path.dirname(sdkPath), "ego-browser", "SKILL.md")`（Linux 用全平台那份）；`sdkPath` 默认 = `path.resolve(here, "../../vendor/ego-sdk/index.js")`；用默认之外的路径时先打印 `[ego-browser:skill] source=sdk-path dir=<目录>`；文件不存在 → stderr 说明并 1；否则原样写到 stdout，0。
- `nodejs [--sdk-path P]`（未知参数 → stderr 用法，2）→ 读完整 stdin → `ensureBridge()` → 连 socket，发 `run`，转发 `out` 到对应流，收到 `done` 返回 `code`；收到 `fatal` 打到 stderr 返回 1。连接或自动启动失败返回 1。
- `ensureBridge()`：先尝试连接 `socketPath()`；失败则 `spawn(process.execPath, [bridgeMain], { detached: true, stdio: "ignore", env: process.env })` + `unref()`，每 50ms 重试连接，最多 100 次（5 秒）。
- `bin/fn-agent-browser`：`#!/usr/bin/env node`，`import { main } from "../src/cli/main.mjs"; process.exitCode = await main(process.argv.slice(2));`；`chmod 0o755`。

- [ ] **Step 4: 运行确认通过**

Run: `node --test test/cli-bridge.test.mjs test/host.test.mjs`
Expected: PASS

- [ ] **Step 5: 手工验证自动拉起**

Run: `FNAB_HOME=$(mktemp -d) node bin/fn-agent-browser nodejs --sdk-path "$PWD/vendor/ego-sdk/index.js" <<< 'console.log("ok", process.version)'`
Expected: 打印 `ok v…`，退出码 0；`$FNAB_HOME/bridge.sock` 存在；用 pid 文件杀掉桥接进程。

- [ ] **Step 6: 提交**

```bash
git add src/bridge src/cli bin test/helpers.mjs test/cli-bridge.test.mjs
git commit -m "feat: bridge server and thin CLI with auto-start"
```

---

### Task 6: Chromium 启动与 CDP 连接

**Files:**
- Create: `src/bridge/chrome.mjs`
- Create: `src/bridge/cdp.mjs`
- Test: `test/chrome-cdp.test.mjs`

**Interfaces:**
- Produces:
  - `chrome.mjs`: `launchChromium({ binaryPath, userDataDir })` → `{ wsUrl: string, close(): Promise<void> }`
  - `cdp.mjs`: `CdpConnection.connect(wsUrl)` → `{ send(method, params?, sessionId?): Promise<any>; onEvent(fn): void; forwardSdkMessage(rawJson): void; onSdkMessage(fn): void; onSdkSendError(fn): void; close(): void }`

- [ ] **Step 1: 写失败测试**

`test/chrome-cdp.test.mjs`：
```js
const chrome = await launchChromium({ binaryPath: BIN, userDataDir: await mkdtemp(join(tmpdir(), "fnb-chrome-")) });
const cdp = await CdpConnection.connect(chrome.wsUrl);
const v = await cdp.send("Browser.getVersion");
assert.match(v.product, /159\.0\.8154\.112/);
await cdp.send("Target.createTarget", { url: "about:blank" });
await cdp.close(); await chrome.close();
```
外加一个转发测试：`onSdkMessage` 收到 `forwardSdkMessage(JSON.stringify({id:7, method:"Browser.getVersion"}))` 的响应时，`id` 必须还原为 `7`。

- [ ] **Step 2: 运行确认失败**

Run: `node --test test/chrome-cdp.test.mjs`
Expected: FAIL

- [ ] **Step 3: 实现**

`chrome.mjs`：参数 `--remote-debugging-port=0 --user-data-dir=<dir> --no-sandbox --disable-gpu --disable-dev-shm-usage --no-first-run --no-default-browser-check --hide-scrollbars --mute-audio`。轮询 `<userDataDir>/DevToolsActivePort`（每 50ms，最多 10 秒；超时杀掉进程并把 stderr 尾部拼进错误消息）：第一行端口，第二行是 `/devtools/browser/...` 路径；`wsUrl = ws://127.0.0.1:${port}${line2}`。`close()` 先 SIGTERM，2 秒后 SIGKILL。

`cdp.mjs`：用 Node 内置 `WebSocket`。内部命令 id 从 1 起，SDK 转发消息的 id 重映射到独立范围（如 10_000_000 起）并记映射表 `browserId → sdkId`；收到有 `id` 的消息：属于内部表的兑现 Promise；属于 SDK 表的把 `id` 改回 `sdkId` 后调 `onSdkMessage(JSON.stringify(msg))`；无 `id` 的事件同时给 `onEvent` 和 `onSdkMessage`。`forwardSdkMessage(rawJson)` 解析失败则调 `onSdkSendError("Invalid CDP message", "EGO_INVALID_ARGUMENT")`；`send()` 收到 `error` 响应时 reject `new Error(error.message)`。

- [ ] **Step 4: 运行确认通过**

Run: `node --test test/chrome-cdp.test.mjs`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/bridge/chrome.mjs src/bridge/cdp.mjs test/chrome-cdp.test.mjs
git commit -m "feat: launch Chromium headless shell and speak CDP"
```

---

### Task 7: Profile、Space、标签页与控制权

**Files:**
- Create: `src/bridge/state.mjs`
- Create: `src/bridge/bindings.mjs`
- Modify: `src/bridge/main.mjs`（接入 state、Chromium、CDP、bindings）
- Test: `test/state.test.mjs`、`test/bindings.test.mjs`

**Interfaces:**
- Consumes: `chrome.mjs`、`cdp.mjs`、`server.mjs`、`host-link.mjs`、`test/helpers.mjs`。
- Produces:
  - `state.mjs`: `createState({ stateFile })` → `{ profiles(): Profile[], spaces(): Space[], getSpace(id): Space|undefined, findByName(name): Space|undefined, allocateSpaceId(): number, addSpace(space): void, removeSpace(id): void }`；`Profile = {id:"default", name:"Default", isDefault:true}`；`Space = { id, name, taskId, createdBy:"agent", ownership:"agent"|"user", profileId:"default", profileName:"Default", tabs:string[], activeTargetId:string|null, control:"agent"|"user", controlReason:string|null, agentState:string }`。计数器文件 `{"nextSpaceId": n}`，`allocateSpaceId` 取当前值后原子写回 n+1（临时文件 + rename）。
  - `bindings.mjs`: `createBindings({ state, cdp, chrome })` → `{ handleEgoCall({method, args, spaceId}, {sendToHost}) }`。

- [ ] **Step 1: 写失败测试**

`test/state.test.mjs`：计数器跨实例递增（新建 `createState` 后 allocate 得到上次值+1）；`findByName`；`removeSpace`。
`test/bindings.test.mjs`（通过 `runCli` 跑脚本，所有用例用独立 `FNAB_HOME` 的同一个桥接，脚本末尾 `closeTaskSpace` 清理）：
1. `profiles()` 返回至少 1 个 `{id, name, isDefault}`；`listTaskSpaces()` 包含刚建的空间。
2. `const t = await createTaskSpace(n); console.log(JSON.stringify(t))` → 输出含数字 `id`、`name`；随后一轮 `const tabs = await listTabs({ includeChrome: false }); console.log(tabs.length)` → 1。
3. `await createTaskSpace(n)` 两次 → 第二次抛错且消息含 `already exists`（判断 `/already exists|NAME_IN_USE/`）。
4. `createTab("data:text/html,<title>T</title>")` 之后 `listTabs` 含该 targetId；`closeTaskSpace()` 之后对同一 id 操作得到 `EGO_TASK_SPACE_NOT_FOUND`。
5. `handOffTaskSpace()` 之后 `createTab("about:blank")` 抛错，`error_code` 为 `EGO_TASK_SPACE_USER_IN_CONTROL`，`error` 为 `manual_takeover`；`takeOverTaskSpace()` 后 `createTab` 成功。
6. 未选空间（新脚本直接 `await listTabs()`）→ `error_code` 为 `EGO_TASK_SPACE_NOT_SELECTED`。

- [ ] **Step 2: 运行确认失败**

Run: `node --test test/state.test.mjs test/bindings.test.mjs`
Expected: FAIL

- [ ] **Step 3: 实现**

`main.mjs` 改为：启动时 `launchChromium({ binaryPath: path.resolve(here, "../../vendor/chromium/chrome-headless-shell"), userDataDir: chromeProfileDir() })`、`CdpConnection.connect(wsUrl)`、`createState({stateFile: stateFile()})`、`createBindings(...)`，`createBridge({socketPath: socketPath(), hostScript, handleEgoCall: bindings.handleEgoCall})`；`close()` 时关 CDP、关 Chromium。

`bindings.mjs` 规则：
- 任务级方法先取空间：`spaceId == null` → `{ok:false, message:"Task space not selected", code:"EGO_TASK_SPACE_NOT_SELECTED"}`；`state.getSpace(spaceId)` 不存在 → `{ok:false, message:\`Task space not found: ${spaceId}\`, code:"EGO_TASK_SPACE_NOT_FOUND"}`。
- 控制权闸门（`space.control === "user"` 时拒绝）：`listTabs`、`createTab`、`snapshot`、`closeTaskSpace`、`completeTaskSpace`、`setAgentTaskState`、`animationHighlightMouseToPosition`、`sendCDPMessage` → `{ok:false, message: space.controlReason || "manual_takeover", code:"EGO_TASK_SPACE_USER_IN_CONTROL"}`。
- 方法与返回：
  - `listProfiles` → `{profiles: state.profiles()}`；`getBrowserVersion` → `{currentVersion:"0.1.0", updateAvailable:false}`。
  - `listTaskSpaces` → `{taskSpaces: state.spaces().map(s => ({id:s.id, taskId:s.name, name:s.name, createdBy:s.createdBy, ownership:s.ownership, profileId:s.profileId, profileName:s.profileName}))}`。
  - `createTaskSpace(name, profileId)`：`profileId` 为 `undefined`/`""`/`"default"` 用默认 profile，否则按 id 查（只认 `"default"`），不认 → `{ok:false, message:"Profile not found", code:"EGO_PROFILE_NOT_FOUND"}`；`state.findByName(name)` 存在 → `{ok:false, message:\`A task space named "\${name}" already exists\`, code:"EGO_TASK_SPACE_NAME_IN_USE"}`；分配 id，**用 `Target.createTarget {url:"about:blank"}` 建默认标签页**，加入空间并设为活动，返回 `{taskId:name, id, name}`。
  - `claimTaskSpace(id, name?)`：找不到 → `{ok:false, message:\`Task space not found: ${id}\`, code:"EGO_TASK_SPACE_NOT_FOUND"}`；设 `ownership="agent"`、`control="agent"`、`controlReason=null`；有 `name` 时改名；返回 `{taskId, id, name}`。
  - `listTabs`：`Target.getTargets` 取 targetInfo，跳过已销毁并从 `space.tabs` 剔除；返回 `{tabs:[{index, targetId, url, title, active: targetId === space.activeTargetId}]}`。
  - `createTab(url)`：`Target.createTarget {url:url || "about:blank"}`；加入 `space.tabs`；无活动页则设为活动；返回 `{targetId}`。
  - `closeTaskSpace`：对每个标签页 `Target.closeTarget`；`state.removeSpace`；返回字符串 `` `${id} task space closed.` ``。
  - `completeTaskSpace`：`ownership="user"`、`control="user"`、`controlReason="manual_takeover"`；返回 `` `${id} task space completed.` ``。
  - `handOffTaskSpace`：`control="user"`、`controlReason="manual_takeover"`；返回 `` `${id} has been handed off to the user.` ``。
  - `takeOverTaskSpace`：`control="agent"`、`controlReason=null`、`ownership="agent"`；返回 `` `${id} has been taken over by the agent.` ``。
  - `setAgentTaskState(s)` → 记录并返回 `` `${id} state updated.` ``；`animationHighlightMouseToPosition(x,y)` → 返回 `` `${id} mouse highlight shown.` ``。
  - `snapshot` 的方法在 Task 9 加入。

- [ ] **Step 4: 运行确认通过**

Run: `node --test test/state.test.mjs test/bindings.test.mjs`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/bridge/state.mjs src/bridge/bindings.mjs src/bridge/main.mjs test/state.test.mjs test/bindings.test.mjs
git commit -m "feat: task spaces, tabs, profiles and control handoff bindings"
```

---

### Task 8: 原始 CDP 转发与空间归属检查

**Files:**
- Modify: `src/bridge/bindings.mjs`（`sendCDPMessage` 分支）
- Test: `test/cdp-forward.test.mjs`

**Interfaces:**
- Consumes: `CdpConnection.forwardSdkMessage / onSdkMessage / onSdkSendError`。
- Produces: `handleEgoCall` 的 `sendCDPMessage` 分支，以及 `cdp.onSdkMessage` → `sendToHost({type:"cdpEvent", message})`、`cdp.onSdkSendError` → `sendToHost({type:"cdpSendError", message, code})` 的接线。`sendToHost` 取自 `handleEgoCall(msg, ctx)` 的 `ctx.sendToHost`：bindings 在第一次收到调用时缓存它并注册那两个 cdp 监听（`createBridge` 每次传的是同一个函数）。

- [ ] **Step 1: 写失败测试**

`test/cdp-forward.test.mjs`（`runCli`）：
1. 选中空间后：
   ```js
   const got = await new Promise((resolve) => {
     ego.onCDPMessage = (raw) => { const m = JSON.parse(raw); if (m.id === 42) resolve(m); };
     ego.sendCDPMessage(JSON.stringify({ id: 42, method: "Browser.getVersion" }));
   });
   console.log("PRODUCT=" + got.result.product);
   ```
   → stdout 含 `PRODUCT=` 与 `159.0.8154.112`。
2. 不选空间直接 `sendCDPMessage` → `ego.onSendCDPMessageError = (m, c) => console.log("ERR=" + c)`，等 200ms，输出 `ERR=EGO_TASK_SPACE_NOT_SELECTED`。
3. `handOffTaskSpace()` 之后 `sendCDPMessage` → `ERR=EGO_TASK_SPACE_USER_IN_CONTROL`。
4. 空间 A 建标签页并记下 targetId；切到空间 B 后发 `{id:1, method:"Target.closeTarget", params:{targetId: A的id}}` → `EGO_OPERATION_FAILED`；切回 A，`listTabs` 仍含该 targetId。
5. 转发 `Target.activateTarget` 指向本空间标签页后，该标签页在 `listTabs` 中 `active` 为 true。

- [ ] **Step 2: 运行确认失败**

Run: `node --test test/cdp-forward.test.mjs`
Expected: FAIL

- [ ] **Step 3: 实现**

`sendCDPMessage`：取空间（同 Task 7 的 `requireSpace`）；控制权闸门失败或未选空间时，用 `sendToHost({type:"cdpSendError", message, code})`；解析 `message` 得到 `{id, method, params, sessionId}`（解析失败 → `EGO_INVALID_ARGUMENT`）。若 `method` 为 `Target.closeTarget` 或 `Target.activateTarget`：`params.targetId` 必须在当前空间 `tabs` 里，否则 `EGO_OPERATION_FAILED`（消息写明目标不属于当前空间）；`activateTarget` 通过时把 `space.activeTargetId` 设为该 targetId。通过后调用 `cdp.forwardSdkMessage(raw)`。`cdp.onSdkMessage` → `sendToHost({type:"cdpEvent", message})`；`cdp.onSdkSendError` → `sendToHost({type:"cdpSendError", message, code})`。

- [ ] **Step 4: 运行确认通过**

Run: `node --test test/cdp-forward.test.mjs`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/bridge/bindings.mjs test/cdp-forward.test.mjs
git commit -m "feat: raw CDP forwarding with per-space ownership checks"
```

---

### Task 9: 快照：主文档

**Files:**
- Create: `src/bridge/snapshot/tree.mjs`
- Create: `src/bridge/snapshot/capture.mjs`
- Modify: `src/bridge/bindings.mjs`（加 `snapshot` 方法）
- Test: `test/snapshot-tree.test.mjs`、`test/snapshot.test.mjs`

**Interfaces:**
- Produces:
  - `tree.mjs`: `renderAxTree(nodes, { interactiveOnly?, includeStableLocator?, maxResultLength?, startRefId? })` → `{ content: string, refs: Array<{refId:number, backendNodeId?:number, frameId?:string, role?:string, name?:string, loc?:string}> }`；`nodes` 为规范化树 `{ role, name, backendNodeId?, frameId?, ignored?, interactive?, children: [] }`。纯函数，无 I/O。
  - `capture.mjs`: `captureSnapshot({ cdp, targetId, options })` → Promise<`{content, refs}`>；`options` = `{scope?: "full_page"|"only_within_viewport"|"subtree", root?: number, interactiveOnly?: boolean, includeActionMarks?: boolean, includeStableLocator?: boolean, maxResultLength?: number}`。
  - `bindings` 的 `snapshot` 方法：取当前空间的 `activeTargetId`，调用 `captureSnapshot`；失败时 `{ok:false, message, code:"EGO_SNAPSHOT_FAILED"}`（宿主对 `snapshot` 会 reject）。

- [ ] **Step 1: 写失败测试（纯函数）**

`test/snapshot-tree.test.mjs`：
1. 树 `root → [heading "Host", button "Continue"(backendNodeId 17)]` → `content === 'root\n  heading "Host"\n  button "Continue" [ref=1]'`，`refs[0]` 为 `{refId:1, backendNodeId:17, role:"button", name:"Continue"}`（`loc` 若无唯一性则缺省）。
2. `interactiveOnly: true` 时 `heading "Host"` 不在 `content` 里，`button` 仍在。
3. `maxResultLength: 12` 时 `content.length <= 12`（`0`/缺省为不限）。
4. 空文本节点（`text ""`、纯空白）被省略；`refId` 从 `startRefId` 起连续递增且唯一。
5. `text` 节点的名字用 `JSON.stringify` 转义（名字含双引号和换行时仍能解析回来）。

- [ ] **Step 2: 写失败测试（集成）**

`test/snapshot.test.mjs`：测试内起一个 `http.createServer` 监听 `127.0.0.1:0`，返回：
```html
<!doctype html><title>Snap</title><h1>Title</h1><button id="b">Press</button><input aria-label="Name">
```
脚本：建空间、`createTab(baseUrl)`、`await snapshot({ scope: "full_page" })`（用 SDK 的 `snapshot()` helper）打印 `JSON.stringify(s)`。断言：
- `content` 含 `heading "Title"`、`button "Press"`、`textbox "Name"`（或 `text field "Name"`——按 Chromium 的无障碍角色输出为准，以实际角色名写断言）。
- `refs` 中有 `role === "button"` 且 `backendNodeId` 为数字的条目，且其 `refId` 出现在 content 对应行 `[ref=<id>]`。
- `snapshot({ scope: "only_within_viewport" })` 也能返回内容。
- `snapshot({ maxResultLength: 1 })` 返回且 `content.length <= 1`（SDK 用它探测控制权）。
- `handOffTaskSpace()` 后 `snapshot()` reject，`error_code === "EGO_TASK_SPACE_USER_IN_CONTROL"`。

- [ ] **Step 3: 运行确认失败**

Run: `node --test test/snapshot-tree.test.mjs test/snapshot.test.mjs`
Expected: FAIL

- [ ] **Step 4: 实现**

`capture.mjs`：对 `targetId` 经浏览器级 CDP 执行 `Target.attachToTarget {targetId, flatten: true}` 得 `sessionId`（按 target 缓存）；`Accessibility.enable` + `Accessibility.getFullAXTree`（带 `sessionId`）取节点；把扁平节点（`nodeId/childIds/role/name/backendDOMNodeId/ignored`）转成树（先按 `childIds`，忽略 `ignored` 节点但保留其子节点）；`only_within_viewport` 时用 `Page.getLayoutMetrics` 或 `Runtime.evaluate` 取视口矩形，并用 `DOM.getBoxModel`（按 backendNodeId，缓存）过滤与视口相交的节点（祖先路径保留，便于分组）；结果交给 `renderAxTree`。本任务先不处理子框架和子树范围（`scope: "subtree"` 或给了 `root` 时返回 `{ok:false, code:"EGO_SNAPSHOT_FAILED", message:"subtree scope not implemented"}`，由 Task 10 补全）。文本行格式、`[ref=N]` 元数据、`loc=` 的解析见 `snapshot-result.ts` 与 `native-snapshot-ref-requirement.md`（驱动会对结果再做一次压缩）。

- [ ] **Step 5: 运行确认通过**

Run: `node --test test/snapshot-tree.test.mjs test/snapshot.test.mjs`
Expected: PASS

- [ ] **Step 6: 提交**

```bash
git add src/bridge/snapshot src/bridge/bindings.mjs test/snapshot-tree.test.mjs test/snapshot.test.mjs
git commit -m "feat: page snapshot from the accessibility tree with refs"
```

---

### Task 10: 快照：iframe、子树、定位符

**Files:**
- Modify: `src/bridge/snapshot/capture.mjs`、`src/bridge/snapshot/tree.mjs`
- Test: `test/snapshot-iframe.test.mjs`

**Interfaces:**
- Consumes: Task 9 的 `captureSnapshot` / `renderAxTree`。
- Produces: `snapshot` 支持 `scope:"subtree"`（`root` 为 `backendNodeId`）、跨框架节点（refs 带 `frameId`）、`loc`（唯一时才输出）。

- [ ] **Step 1: 写失败测试**

`test/snapshot-iframe.test.mjs`：同一测试服务器同时监听 `127.0.0.1:0`（baseUrl）和 `localhost:<同端口>`（跨站名），首页放一个同源 iframe 和一个跨站 iframe（指向 `http://localhost:<port>/frame`，用来产生 OOPIF），每个 iframe 里有一个 `button`：
1. `snapshot({scope:"full_page"})` 的 content 含两个 iframe 里的按钮名；`refs` 中来自 iframe 的条目带 `frameId`（字符串），主文档条目不带或为空。
2. `snapshot({scope:"subtree", root: <主文档按钮的 backendNodeId>})` 只包含该按钮及其子树，不含别的按钮。
3. `root` 不存在 → reject，`error_code === "EGO_SNAPSHOT_FAILED"`。
4. `includeStableLocator: true` 时：唯一的 `role:button[name="…"]` 出现在该行 `, loc=role:button[name="…"]`；同 role 同名的两个按钮不给 `loc`；链接有唯一 `href` 时给 `loc=href:<url>`，重复 `href` 不给。

- [ ] **Step 2: 运行确认失败**

Run: `node --test test/snapshot-iframe.test.mjs`
Expected: FAIL

- [ ] **Step 3: 实现**

子框架：枚举目标页的子框架——经页面会话 `Target.setAutoAttach {autoAttach: true, waitForDebuggerOnStart: false, flatten: true}` 捕获 OOPIF 的 `Target.attachedToTarget`（`targetInfo.type === "iframe"`），对每个子会话取 `Accessibility.getFullAXTree` 并在树里对应位置挂上（同进程 iframe 的 AX 节点按其 `frameId` 归属；具体以实际 CDP 返回为准，按 `native-snapshot-ref-requirement.md` 的「iframe content」要求给每个可操作节点 `refId` 与 `frameId`）。`subtree`：先做全量抓取，再以 `root` 的 `backendNodeId` 定位节点（跨框架同 id 有歧义时失败），只序列化该节点子树，`refId` 从 1 重新编号。`loc`：按 `includeStableLocator` 开关，在全量节点里统计 `role+name` 与 `href` 出现次数，唯一才输出（`role:<role>[name=<JSON 字符串>]` 无引号需求见 `snapshot-result.ts` 的正则与 `element-resolver.ts` 的解析；`href:` 后跟原始地址）。`includeActionMarks` 可忽略（不输出动作标记）。

- [ ] **Step 4: 运行确认通过**

Run: `node --test test/snapshot-iframe.test.mjs test/snapshot.test.mjs test/snapshot-tree.test.mjs`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/bridge/snapshot test/snapshot-iframe.test.mjs
git commit -m "feat: snapshot across frames, subtree scope and stable locators"
```

---

### Task 11: 端到端验收

**Files:**
- Create: `scripts/run-e2e.mjs`
- Create: `docs/0a-e2e-results.md`
- 产物（不提交）：`docs/0a-e2e-results.raw.txt`? 不，原始输出只放临时文件。

**Interfaces:**
- Consumes: Task 1–10；`vendor/ego-lite/package/ego-browser/scripts/run-real-browser-e2e.mjs`。

- [ ] **Step 1: 写运行脚本**

`scripts/run-e2e.mjs`：`--only <逗号分隔的用例名>` 映射到 `EGO_BROWSER_REAL_E2E_ONLY`；环境变量：`EGO_BROWSER_REAL_E2E_CLI = <repo>/bin/fn-agent-browser`、`FNAB_HOME = <repo>/.dev/fnb-home`（确保目录存在且先杀掉残留桥接）、`PATH` 前面加 `path.dirname(process.execPath)`、`EGO_BROWSER_REAL_E2E_FORCE=1`（跳过运行器对上次全量通过的指纹缓存）；用 `spawn(process.execPath, ["scripts/run-real-browser-e2e.mjs"], { cwd: <repo>/vendor/ego-lite/package/ego-browser, stdio: "inherit", env })`，透传退出码。结束后 `stopBridge`。

- [ ] **Step 2: 先跑一小撮冒烟**

Run: `node scripts/run-e2e.mjs --only environment,helperSurface,taskSpace,profileSelection,navigation,observation`
Expected: 全部 PASS（若有失败，按用例名逐个修到过，再继续）。把每轮的 `FAIL` 行记下来。

- [ ] **Step 3: 跑全量并保存原始输出**

Run: `node scripts/run-e2e.mjs > /tmp/0a-e2e.raw 2>&1; tail -120 /tmp/0a-e2e.raw`
Expected: 输出末尾有 `== E2E Summary ==` 与逐用例表。记录 `Passed/Failed` 与每条失败的一行原因。

- [ ] **Step 4: 写结果报告并对照判定线**

`docs/0a-e2e-results.md` 至少包含：
- 日期、本仓库提交号、ego-lite 提交号 `aa6659cf…`、Chromium 版本 `159.0.8154.112`。
- Summary 行原文与逐用例表（PASS/FAIL）。
- 按设计文档 §6 的判定线分类：必须通过（82 个）里失败哪些、原因归类（驱动对宿主进程的假设 / 快照或输入的本质差异 / 我们的实现缺陷）；不计入（10 个：`pageAutomationHooks`、`pageDownload`、`concurrent*Download`、`pagePdfViewerDownload`、`pageDownload*`、`pageRefUpload*`、`pageMediaPlayback`）里实际通过或失败的。
- 结论：方案 A 成立 / 不成立（必须通过的用例全部通过才算成立）；若前者，列出进阶段 1 前要先修的失败。

- [ ] **Step 5: 提交**

```bash
git add scripts/run-e2e.mjs docs/0a-e2e-results.md
git commit -m "test: run ego-lite real-browser e2e against the bridge and record 0a results"
```

---

## Self-Review

**1. Spec coverage（0a 范围）**：设计文档 §6 的 0a 一行（自备 headless shell、最小 ego 绑定、宿主进程、薄客户端、以开发进程运行、92 用例逐个记录、按 §6 判定线判）对应 Task 2、3、4、5、6、7、8、9、10、11。设计文档 §5.2 的绑定方法清单（约 18 个）中除多调用方鉴权（设计明确从第一个可安装的 fpk 起做，0a 不需要）、SO_PEERCRED、回环屏蔽（阶段 3）外，均落在 Task 4/7/8/9/10。§5.5 的「空间编号磁盘递增计数器永不复用」在 Task 7；「宿主进程由桥接服务启动并持有」在 Task 5；「子树快照在桥接层实现」在 Task 10。阶段 1–4 不在本计划范围（0a 结果出来后再写）。

**2. Step scan**：每个 Task 有失败测试 → 实现 → 通过 → 提交；Task 2/3/11 的验证是命令输出（无单元测试的必要）。

**3. Type consistency**：`createBridge`/`handleEgoCall` 签名在 Task 5 定义，Task 7/8 沿用；`createEgo({call})` 的 `call(method, args, spaceId, opts?)` 在 Task 4 定义，`sendCDPMessage` 的 `fireAndForget` 选项在 Task 4 与 Task 8 一致；`renderAxTree`/`captureSnapshot` 的选项名与 `native-bindings-api.md` 的 `ego.snapshot` 选项一致。

**4. Review Focus**：五条各在 Task 4/7/8 的测试里有对应断言（见上方列表）。

**5. Proportion**：本文主要是接口签名、测试断言和文件路径；未贴实现体。
