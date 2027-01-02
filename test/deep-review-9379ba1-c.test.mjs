import test from "node:test";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

// Deep-review 9379ba1, lane C: UI regressions (A-I2/A-I5) plus the
// documentation/manifest wording fixed in the same round. UI functions are
// extracted from web/index.html and executed against mocks where feasible;
// the remaining checks assert exact wiring/wording, not loose patterns.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(path.join(root, rel), "utf8");
const html = read("web/index.html");

function extractFunction(source, name) {
  const re = new RegExp(`  (?:async )?function ${name}\\([\\s\\S]*?\\n  \\}\\n`);
  const match = re.exec(source);
  assert.ok(match, `function ${name} not found in web/index.html`);
  return match[0];
}

function sliceBetween(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `marker not found: ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  assert.ok(end > start, `end marker not found after: ${startMarker}`);
  return source.slice(start, end);
}

function makeEl(tag) {
  return {
    tagName: String(tag).toUpperCase(),
    children: [],
    dataset: {},
    style: {},
    attrs: {},
    className: "",
    textContent: "",
    hidden: false,
    disabled: false,
    scrollTop: 0,
    appendChild(child) { this.children.push(child); return child; },
    replaceChildren() { this.children = []; },
    setAttribute(name, value) { this.attrs[name] = String(value); },
    getAttribute(name) { return this.attrs[name]; },
    insertAdjacentHTML() {},
    focus() { this.focused = true; },
    querySelectorAll() { return []; },
  };
}

function findByTag(el, tag, out = []) {
  for (const child of el.children || []) {
    if (child.tagName === tag) out.push(child);
    findByTag(child, tag, out);
  }
  return out;
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

// ---- A-I2: favQuick loading-period tab pollution ----

test("A-I2: favQuick response restores shelf.list=favorites and passes explicit list to libraryEdit", async () => {
  const snippet = sliceBetween(
    html,
    'if ($("favQuickBtn")) $("favQuickBtn").addEventListener("click", function () {',
    "\n  // ---- more panel ----",
  );
  let clickHandler = null;
  let resolveRead = null;
  const requests = [];
  const editCalls = [];
  const tabs = ["shortcuts", "favorites", "history", "files"].map((list) => {
    const el = makeEl("button");
    el.dataset.list = list;
    el.attrs["aria-pressed"] = list === "history" ? "true" : "false";
    return el;
  });
  const elements = {
    favQuickBtn: { addEventListener: (type, fn) => { assert.equal(type, "click"); clickHandler = fn; } },
    homeBtn: { hidden: false },
    libraryBody: makeEl("div"),
    libraryError: makeEl("div"),
    libraryTabs: {
      querySelectorAll: (sel) => { assert.equal(sel, "[data-list]"); return tabs; },
    },
  };
  const space = {
    id: "s1",
    libraryScope: "scope-1",
    tabs: [{ targetId: "t1", url: "https://example.com/page?x=1#frag" }],
  };
  const ctx = {
    $: (id) => elements[id],
    isUserControl: () => true,
    selectedSpace: () => space,
    currentTarget: () => "t1",
    showDialog: () => {},
    shelf: null,
    libraryRequest: (reqCtx, fields) => {
      requests.push([reqCtx, fields]);
      return new Promise((resolve) => { resolveRead = resolve; });
    },
    libraryEdit: (...args) => editCalls.push(args),
  };
  vm.createContext(ctx);
  vm.runInContext(snippet, ctx);
  assert.equal(typeof clickHandler, "function");

  clickHandler();
  assert.equal(ctx.shelf.list, "favorites");
  assert.deepEqual(
    tabs.map((t) => t.attrs["aria-pressed"]),
    ["false", "true", "false", "false"],
    "favQuick open must sync #libraryTabs highlight to favorites",
  );
  assert.equal(requests.length, 1);
  assert.equal(requests[0][1].action, "read");

  // A library tab clicked while the read is in flight retargets shelf.list
  // (stale onclick from a previous drawLibrary). The response must undo it.
  ctx.shelf.list = "history";
  tabs[1].attrs["aria-pressed"] = "false";
  tabs[2].attrs["aria-pressed"] = "true";
  resolveRead({ favorites: [], shortcuts: [], history: [] });
  await flush();
  assert.equal(ctx.shelf.list, "favorites", "favQuick response must restore the favorites list");
  assert.deepEqual(
    tabs.map((t) => t.attrs["aria-pressed"]),
    ["false", "true", "false", "false"],
    "favQuick response must restore #libraryTabs highlight to favorites",
  );
  assert.deepEqual(ctx.shelf.data, { favorites: [], shortcuts: [], history: [] });
  assert.equal(editCalls.length, 1);
  assert.equal(editCalls[0][0], undefined);
  assert.equal(editCalls[0][1], "https://example.com/page");
  assert.equal(editCalls[0][2], "favorites");

  // A superseded shelf (user moved on before the response) is left alone.
  clickHandler();
  const superseded = ctx.shelf;
  ctx.shelf = { list: "shortcuts", data: { shortcuts: [] } };
  resolveRead({ favorites: [{ id: "x" }] });
  await flush();
  assert.equal(editCalls.length, 1, "stale favQuick response must not open the editor");
  assert.equal(ctx.shelf.list, "shortcuts");
  assert.equal(superseded.data, undefined);
});

test("A-I2: libraryEdit title and save use the captured explicit list, not shelf.list", () => {
  const src = ["libraryElement", "libraryInput", "libraryEdit"]
    .map((name) => extractFunction(html, name)).join("\n");
  const body = makeEl("div");
  const saves = [];
  const ctx = {
    $: (id) => { assert.equal(id, "libraryBody"); return body; },
    document: { createElement: makeEl },
    shelf: { list: "history" }, // polluted before the editor opens
    drawLibrary: () => {},
    updateLibrary: (fields) => saves.push(fields),
  };
  vm.createContext(ctx);
  vm.runInContext(src, ctx);

  ctx.libraryEdit(undefined, "https://example.com/", "favorites");
  let form = body.children[0];
  assert.equal(findByTag(form, "H3")[0].textContent, "添加收藏");
  let inputs = findByTag(form, "INPUT");
  inputs[0].value = "示例";
  inputs[1].value = "https://example.com/";
  ctx.shelf.list = "shortcuts"; // tab click while the editor is open
  form.onsubmit({ preventDefault() {} });
  assert.equal(saves.at(-1).action, "save");
  assert.equal(saves.at(-1).list, "favorites");
  assert.equal(saves.at(-1).id, undefined);
  assert.equal(saves.at(-1).name, "示例");
  assert.equal(saves.at(-1).url, "https://example.com/");

  // Editing a shortcut keeps writing to shortcuts even if shelf moves on.
  ctx.shelf.list = "shortcuts";
  ctx.libraryEdit({ id: "a1", name: "旧名", url: "https://a.example/" }, undefined, "shortcuts");
  form = body.children[0];
  assert.equal(findByTag(form, "H3")[0].textContent, "编辑快捷入口");
  ctx.shelf.list = "favorites";
  form.onsubmit({ preventDefault() {} });
  assert.equal(saves.at(-1).list, "shortcuts");
  assert.equal(saves.at(-1).id, "a1");

  // Without an override the current shelf list is used (existing callers).
  ctx.shelf.list = "favorites";
  ctx.libraryEdit(undefined, "");
  form = body.children[0];
  assert.equal(findByTag(form, "H3")[0].textContent, "添加收藏");
  form.onsubmit({ preventDefault() {} });
  assert.equal(saves.at(-1).list, "favorites");
});

test("A-I2/A-I5: drawLibrary guards missing data and tab clicks do not retarget a loading shelf", () => {
  const src = ["libraryElement", "libraryInput", "libIcon", "libHash", "libHost", "libGlyph", "libClock", "drawLibrary"]
    .map((name) => extractFunction(html, name)).join("\n");
  const tabs = ["shortcuts", "favorites", "history", "files"].map((list) => {
    const el = makeEl("button");
    el.dataset.list = list;
    return el;
  });
  const body = makeEl("div");
  const elements = {
    libraryBody: body,
    libraryError: makeEl("div"),
    libraryTabs: {
      querySelectorAll: (sel) => { assert.equal(sel, "[data-list]"); return tabs; },
    },
  };
  const ctx = {
    $: (id) => elements[id],
    document: { createElement: makeEl },
    shelf: {
      list: "favorites", managing: true,
      data: { shortcuts: [], favorites: [], history: [] },
    },
    TILE_COLORS: [], TILE_ICONS: [], ROW_COLORS: [],
    libraryEdit: () => {}, libraryGo: () => {},
    updateLibrary: () => {}, showConfirm: () => {},
    selectedSpace: () => ({ tabs: [] }),
    filePanel: () => { throw new Error("files panel must not render here"); },
  };
  vm.createContext(ctx);
  vm.runInContext(src, ctx);

  ctx.drawLibrary();
  assert.deepEqual(
    tabs.map((t) => t.attrs["aria-pressed"]),
    ["false", "true", "false", "false"],
  );
  assert.ok(tabs.every((t) => typeof t.onclick === "function"));

  // Loading a fresh shelf: data not ready yet, stale tab handler must no-op.
  ctx.shelf.data = null;
  ctx.shelf.managing = true;
  tabs[0].onclick(); // 首页 tab
  assert.equal(ctx.shelf.list, "favorites", "tab click during load must not change shelf.list");
  assert.equal(ctx.shelf.managing, true);

  // Once data is ready the same handler switches lists and redraws.
  ctx.shelf.data = { shortcuts: [], favorites: [], history: [] };
  tabs[0].onclick();
  assert.equal(ctx.shelf.list, "shortcuts");
  assert.equal(ctx.shelf.managing, false);
  assert.ok(body.children.length > 0, "home list should render after switching");

  // drawLibrary itself is a no-op without a shelf or without data.
  ctx.$ = () => { throw new Error("drawLibrary touched the DOM without data"); };
  ctx.shelf = null;
  ctx.drawLibrary();
  ctx.shelf = { list: "favorites", data: null };
  ctx.drawLibrary();
});

test("A-I5: address bar uses #i-globe and no #i-lock reference or lock class remains", () => {
  const symbolIds = new Set([...html.matchAll(/<symbol id="(i-[a-z-]+)"/g)].map((m) => m[1]));
  assert.ok(symbolIds.has("i-globe"), "#i-globe symbol must exist");
  assert.ok(!symbolIds.has("i-lock"), "i-lock symbol must be removed");
  assert.ok(!html.includes("#i-lock"), "no #i-lock reference may remain");
  assert.ok(!html.includes('"i-lock"'), "no i-lock name may remain");
  assert.ok(!html.includes('class="lock'), "dead lock class must be removed");
  assert.ok(!/\.lock(?![a-zA-Z])/.test(html), "dead .lock CSS rule must be removed");
  assert.match(html, /<svg class="addr-ico ico" aria-hidden="true"><use href="#i-globe"\/><\/svg>/);
  assert.match(html, /\.omnibox \.addr-ico \{[^}]*width: 13px/);

  // Every icon referenced from markup or JS must resolve to a symbol.
  const refs = new Set([
    ...[...html.matchAll(/href="#(i-[a-z-]+)"/g)].map((m) => m[1]),
    ...[...html.matchAll(/"(i-[a-z-]+)"/g)].map((m) => m[1]),
  ]);
  for (const ref of refs) {
    assert.ok(symbolIds.has(ref), `icon reference ${ref} has no symbol definition`);
  }
});

test("A-I5: visibilitychange aborts on hide and re-checks state/actions on return", async () => {
  const snippet = sliceBetween(
    html,
    'document.addEventListener("visibilitychange"',
    'window.addEventListener("pagehide"',
  );
  let handler = null;
  let aborts = 0;
  const order = [];
  const counters = { invalidate: 0, render: 0 };
  const ctx = {
    document: {
      hidden: true,
      addEventListener: (type, fn) => { assert.equal(type, "visibilitychange"); handler = fn; },
    },
    stateRequest: { controller: { abort: () => { aborts += 1; } } },
    stateStatus: "ok",
    invalidateView: () => { counters.invalidate += 1; },
    renderWorkspace: () => { counters.render += 1; },
    refreshState: async () => { order.push("refresh"); },
    checkActions: () => { order.push("check"); },
  };
  vm.createContext(ctx);
  vm.runInContext(snippet, ctx);
  assert.equal(typeof handler, "function");

  handler(); // hidden
  assert.equal(aborts, 1);
  assert.equal(ctx.stateRequest, null);
  assert.equal(ctx.stateStatus, "loading");
  assert.deepEqual(counters, { invalidate: 1, render: 1 });
  assert.deepEqual(order, [], "no refresh while hidden");

  ctx.document.hidden = false;
  handler(); // visible again: refresh, then re-check actions
  await flush();
  assert.deepEqual(order, ["refresh", "check"]);
});

test("A-I5: bfcache pageshow keeps an explicit leave-view pause and only refreshes state", () => {
  const snippet = sliceBetween(
    html,
    'window.addEventListener("pageshow"',
    'window.addEventListener("blur"',
  );
  let handler = null;
  const calls = [];
  const ctx = {
    window: { addEventListener: (type, fn) => { assert.equal(type, "pageshow"); handler = fn; } },
    paused: true,
    refreshState: async () => { calls.push("refresh"); },
    reconnect: () => { calls.push("reconnect"); },
  };
  vm.createContext(ctx);
  vm.runInContext(snippet, ctx);
  assert.equal(typeof handler, "function");

  handler({ persisted: false });
  assert.deepEqual(calls, [], "normal load must not reconnect");
  handler({ persisted: true });
  assert.deepEqual(calls, ["refresh"], "bfcache restore must not clear an explicit leave-view pause");
  ctx.paused = false;
  handler({ persisted: true });
  assert.deepEqual(calls, ["refresh", "reconnect"], "ordinary bfcache return still resumes viewing");
});

test("A-I5: mobile morePanel nav wiring, status fetch while menu open, loading label flips back to 刷新", async () => {
  // The more panel carries the mobile nav controls with their labels.
  const panel = sliceBetween(html, '<div id="morePanel"', '<div id="sheet"');
  for (const [id, label] of [
    ["navBackBtn", "后退"], ["navFwdBtn", "前进"],
    ["navTopBtn", "回顶"], ["navReloadBtn", "刷新"],
  ]) {
    assert.match(panel, new RegExp(`<button id="${id}">[\\s\\S]*?${label}</button>`), `${id} in morePanel`);
  }
  assert.ok(html.includes('$("navBackBtn").addEventListener("click", function () { navAction("back"); });'));
  assert.ok(html.includes('$("navFwdBtn").addEventListener("click", function () { navAction("forward"); });'));
  assert.ok(html.includes('$("navTopBtn").addEventListener("click", function () { navAction("top"); });'));
  assert.ok(html.includes(
    '$("navReloadBtn").addEventListener("click", function () { navAction(session && session.nav && session.nav.loading ? "stop" : "reload"); closeMore(); });',
  ));

  // updateActions: loading shows 停止, finished loading flips back to 刷新.
  const updateSrc = extractFunction(html, "updateActions");
  const elements = {};
  for (const id of ["others", "navBackBtn", "navFwdBtn", "navReloadBtn",
    "navBackHeader", "navFwdHeader", "navReloadHeader", "addrReloadMobile", "favQuickBtn"]) {
    elements[id] = makeEl("button");
  }
  elements.navReloadBtn.lastChild = { nodeValue: "刷新" };
  const ctx = {
    $: (id) => elements[id],
    document: { querySelectorAll: () => [] },
    isUserControl: () => true,
    selectedSpace: () => ({ tabs: [{}, {}] }),
    session: { nav: { back: true, forward: false, loading: true } },
  };
  vm.createContext(ctx);
  vm.runInContext(updateSrc, ctx);
  ctx.updateActions();
  assert.equal(elements.navBackBtn.disabled, false);
  assert.equal(elements.navFwdBtn.disabled, true);
  assert.equal(elements.navReloadBtn.lastChild.nodeValue, "停止");
  assert.equal(elements.navReloadHeader.title, "停止");

  ctx.session.nav = { back: true, forward: true, loading: false };
  ctx.updateActions();
  assert.equal(elements.navReloadBtn.lastChild.nodeValue, "刷新", "label must flip back after loading");
  assert.equal(elements.navReloadHeader.title, "刷新");
  assert.equal(elements.navFwdBtn.disabled, false);

  ctx.session.nav = null;
  ctx.updateActions();
  assert.equal(elements.navReloadBtn.lastChild.nodeValue, "刷新");
  assert.equal(elements.navBackBtn.disabled, true);
  assert.equal(elements.navFwdBtn.disabled, true);

  // checkActions fetches nav status when the more menu is open even though
  // the desktop header nav is not laid out (mobile), and applies the result.
  const checkSrc = extractFunction(html, "checkActions");
  const morePanel = { id: "morePanel" };
  const apiCalls = [];
  const applied = [];
  const owner = {
    id: "s1", target: "t1", navRequest: null, checking: false,
    nav: { back: false, forward: false, loading: true },
  };
  const ctx2 = {
    session: owner,
    isUserControl: () => true,
    document: { hidden: false, activeElement: null },
    topDialog: () => morePanel,
    $: (id) => (id === "morePanel" ? morePanel : { offsetWidth: 0 }),
    focusTicket: 0,
    pointers: new Set(),
    api: async (apiPath, opts) => {
      apiCalls.push([apiPath, JSON.parse(opts.body)]);
      return { back: true, forward: true, loading: false };
    },
    updateActions: () => applied.push(owner.nav && owner.nav.loading),
    AbortController,
    setTimeout, clearTimeout,
  };
  vm.createContext(ctx2);
  vm.runInContext(checkSrc, ctx2);
  await ctx2.checkActions();
  await flush();
  assert.deepEqual(apiCalls, [["space/s1/nav", { action: "status", targetId: "t1" }]]);
  assert.deepEqual(owner.nav, { back: true, forward: true, loading: false });
  assert.deepEqual(applied, [false], "updateActions runs with loading=false so the label flips to 刷新");
  assert.equal(owner.navRequest, null);
});

// ---- Documentation / manifest wording ----

test("docs: PRIVACY staging quotas and cli-staging degradation wording", () => {
  const privacy = read("docs/PRIVACY.md");
  for (const needle of ["1 GiB", "24 件", "768 MiB", "独立的 4 个槽位", "512 MiB", "2 GiB", "64 件"]) {
    assert.ok(privacy.includes(needle), `PRIVACY must state quota ${needle}`);
  }
  assert.match(privacy, /每个 UID 或令牌总量最多 1 GiB/);
  assert.match(privacy, /路径快照最多 24 件、合计最多 768 MiB/);
  assert.match(privacy, /全局上限为 2 GiB、64 件/);
  assert.ok(!privacy.includes("最多同时保留 4 份"), "old standalone 4-copy quota must be gone");
  assert.match(privacy, /cli-staging 目录异常[\s\S]*降级运行：禁用 CLI 上传暂存，其余功能照常/);
  assert.match(privacy, /不会因暂存目录异常整桥拒绝启动/);
});

test("docs: TERMS/PRIVACY effective date, consent gate and manifest version", () => {
  const version = read("fpk/manifest").match(/^version\s*=\s*(\S+)/m)[1];
  // This release retains the 1.2.52 consent texts byte for byte.
  assert.equal(version, "1.2.53");
  const texts = {
    "docs/TERMS.md": "d5a06d599fd2f4967a64e0e8827e877237c5d8122954b173cce2f809faba4a3b",
    "docs/PRIVACY.md": "51057879bc7a30b9414163b473ee470901eafd1e57202bd1473ae80148a8de18",
  };
  for (const [rel, digest] of Object.entries(texts)) {
    assert.equal(createHash("sha256").update(readFileSync(path.join(root, rel))).digest("hex"), digest, rel);
    const doc = read(rel);
    assert.equal(doc.match(/^版本：(\S+)$/m)?.[1], "1.2.52", `${rel} version`);
    assert.ok(doc.includes("生效日期：2026-12-30（待维护方确认）"), `${rel} effective date`);
    assert.match(doc, /安装或升级向导[\s\S]*需(?:阅读并)?同意/, `${rel} wizard consent`);
    assert.match(doc, /处理目的变化时，升级向导会重新请你确认/, `${rel} re-consent on purpose change`);
    assert.ok(doc.includes("不同意则不安装、不升级"), `${rel} refusal consequence`);
    assert.match(doc, /1\.2\.49/, `${rel} 1.2.49 history note`);
    assert.match(doc, /1\.2\.48（PR #11）/, `${rel} PR #11 history note`);
    assert.match(doc, /1\.2\.47/, `${rel} production version note`);
  }
});

test("docs: manifest candidate label and changelog gate shape", () => {
  const manifest = read("fpk/manifest");
  const field = (name) => {
    const match = manifest.match(new RegExp(`^${name}\\s*=\\s*(.*)$`, "m"));
    assert.ok(match, `manifest field ${name}`);
    return match[1];
  };
  assert.equal(field("version"), "1.2.53");
  assert.match(field("desc"), /候选版，尚待 fnOS 真机验收/);
  const changelog = field("changelog");
  assert.ok(changelog.startsWith(`${field("version")}：`));
  const parts = changelog.split(/(?=\d+\.\d+\.\d+：)/);
  const versions = parts
    .map((part) => (part.match(/^(\d+\.\d+\.\d+)：/) || [])[1])
    .filter(Boolean);
  assert.deepEqual(versions.slice(0, 7), [field("version"), "1.2.52", "1.2.51", "1.2.50", "1.2.49", "1.2.48", "1.2.47"]);
  assert.equal(new Set(versions).size, versions.length, "changelog must not repeat a version");
  assert.match(parts[0] || "", /候选版，尚待 fnOS 真机验收/);
  assert.match(parts[0], /提交结果未知.*不重放输入/);
  // fnpack treats an inline hash as the beginning of a comment, silently
  // moving the remaining history out of the packaged changelog value.
  assert.doesNotMatch(changelog, /#/, "fnpack truncates changelog at a comment marker");
  assert.match(parts[versions.indexOf("1.2.48")], /PR 11/);
  assert.ok(read("docs/RELEASE.md").startsWith(`# Agent 浏览器 ${field("version")}\n`));
  for (const doc of ["BUILD.md", "docs/QA.md", "docs/BETA.md"]) {
    assert.ok(read(doc).includes(`fn-agent-browser-${field("version")}-signed-local.fpk`), doc);
  }
  assert.match(parts[versions.indexOf("1.2.48")] || "", /20 件/);
  assert.match(parts[versions.indexOf("1.2.48")] || "", /流式哈希/);
});

test("docs: RELEASE baseline, historical wording and store-risk tail", () => {
  const release = read("docs/RELEASE.md");
  assert.match(release, /基于已实测的 1\.2\.49（提交 `8ff3eda`）与已合入 main `fd9099f` 的 PR #9、#10、#11（1\.2\.48），基于既有已验收 1\.2\.47 生产包顺延升版为 1\.2\.50/);
  assert.match(release, /记录提交与最终包 SHA-256/);
  assert.match(release, /深挖复审 20 件及 PR #11 复审补修/);
  assert.ok(release.includes("当时称正式上架候选版（现为候选待真机验收）"));
  assert.ok(release.includes("当时称正式文案"));
  assert.ok(!release.includes("本正式版本"), "unqualified 正式版本 wording must be gone");
  assert.ok(!release.includes("候选版仅用于本地验证"), "contradictory local-only sentence must be gone");
  assert.match(release, /显式确认再分发风险后构建/);
  assert.match(release, /仍须完成签名与 fnOS 真机验收后方可提交商店/);
});

test("docs: QA/BETA UI v1 visual acceptance and this round's real-device items", () => {
  for (const rel of ["docs/QA.md", "docs/BETA.md"]) {
    const doc = read(rel);
    for (const needle of ["UI v1 视觉验收", "胶囊标签", "毛玻璃底栏", "首页九宫格", "双卡文件管理", "桌面", "手机", "深色", "浅色"]) {
      assert.ok(doc.includes(needle), `${rel} must cover ${needle}`);
    }
  }
  const qa = read("docs/QA.md");
  assert.match(qa, /cli-staging 异常时降级禁用上传、其余功能照常（不再整桥拒绝启动）/);
  assert.ok(!qa.includes("cli-staging 异常时保持拒绝启动"), "old whole-bridge refusal wording must be gone");
  for (const needle of ["网关 socket 组归属", "flock/管理器超时", "同意向导",
    "NODE_BIN 变化后 stop", "viewer 策略失败不累积 session"]) {
    assert.ok(qa.includes(needle), `QA real-device item: ${needle}`);
  }
});

test("docs: STATUS current instructions precede history, header and tail wording", () => {
  const status = read("docs/STATUS.md");
  assert.match(status, /^更新于 \d{4}-\d{2}-\d{2}。/m);
  const current = status.split("## 历史记录")[0];
  assert.match(current, /从 `1\.2\.47` 覆盖升级至 \*\*1\.2\.50\*\*/);
  assert.match(current, /应用中心「手动安装」/);
  assert.match(current, /target\/version\.txt/);
  assert.doesNotMatch(current, /^\s*(?:sudo\s+(?:-n\s+)?)?(?:\S+\/)?appcenter-cli\s+install-(?:fpk|local)\b/m);
  assert.ok(status.includes("复审基线为 9379ba1"));
  const historyAt = status.indexOf("## 历史记录");
  assert.ok(historyAt > 0);
  for (const heading of ["## 现行指令：怎么装/重启（开发侧）", "## 现行指令：接入"]) {
    const at = status.indexOf(heading);
    assert.ok(at >= 0 && at < historyAt, `${heading} must precede the history section`);
  }
  assert.match(status, /1\.2\.13–1\.2\.46 在本文件无逐版记录；该区间版本变化见 `docs\/RELEASE\.md` 的历史版本段/);
  assert.ok(status.includes("## 已知未完成（现行口径，2026-12-30）"));
  assert.match(status, /签名打包需飞牛开发者中心证书；`--nosign` 仅本地调试/);
  assert.match(status, /fnOS 真机验收待做/);
  assert.ok(status.includes("## 手机端功能速查（1.2.44，历史）"));
});

test("docs: QA-1247-review appends this round without rewriting old conclusions", () => {
  const review = read("docs/QA-1247-review.md");
  assert.ok(review.includes("c1193861504d150e77531f71f3b33d94b746d756"), "old baseline record stays");
  assert.ok(review.includes("## 2026-12-30 本轮修复说明（基线 9379ba1）"));
  assert.match(review, /不改写上方以 c119386 为基线的旧结论/);
  assert.match(review, /深挖复审 20 件处理方式/);
  assert.match(review, /未覆盖面（本轮未验证，不得据此宣称通过）/);
  assert.match(review, /同版本号多包以提交与安装包 SHA-256 区分/);
});
