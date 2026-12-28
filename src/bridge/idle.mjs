import { createHmac, randomBytes } from "node:crypto";
import { isBlockedUrlResolved, fetchPatterns } from "./netpolicy.mjs";

function publicError(publicReason) { return Object.assign(new Error(publicReason), { publicReason }); }

export function idleTimeout(value = process.env.FNAB_IDLE_MINUTES ?? "30") {
  const ms = Number(value) * 60000;
  return Number.isFinite(ms) && ms >= 1000 ? ms : 0;
}

// Only administrator-specified, read-only landing pages may be opened again.
// Never save arbitrary target URLs, history, form data or request bodies.
function landingPages(raw) {
  const urls = new Set(["about:blank"]);
  for (const item of raw.split(",")) {
    try {
      const url = new URL(item.trim());
      if (/^https?:$/.test(url.protocol) && !url.username && !url.password &&
          !/[?#]/.test(url.href) && url.pathname === "/") urls.add(url.href);
    } catch { /* ignore invalid entries */ }
  }
  return urls;
}

// Exact, temporary consent only. Never return an additional URL in resource status.
function readable(raw) {
  try {
    const u = new URL(raw);
    return u.href === raw && /^https?:$/.test(u.protocol) && !u.username && !u.password &&
      !/[?#]/.test(raw) && /^\/(?:[a-zA-Z0-9_-]{1,28}\/)*[a-zA-Z0-9_-]{0,28}(?:\.html?)?$/.test(u.pathname) &&
      !/auth|login|logout|sign|token|key|secret|pass|session|reset|confirm|verify|pay|cart|checkout|delete|remove|revoke|submit|action|callback|invite|activate|unsubscribe|download|admin|oauth|redirect|edit|create|update|order|\d{7}/i.test(u.pathname);
  } catch { return false; }
}

async function cleanPage(hub, targetId, url) {
  const { sessionId } = await hub.send("Target.attachToTarget", { targetId, flatten: true });
  try {
    const { frameTree } = await hub.send("Page.getFrameTree", {}, sessionId);
    if (frameTree.childFrames?.length || frameTree.frame.url !== url || frameTree.frame.urlFragment) return false;
    const { executionContextId } = await hub.send("Page.createIsolatedWorld", { frameId: frameTree.frame.id }, sessionId);
    const { result } = await hub.send("Runtime.evaluate", {
      contextId: executionContextId,
      expression: `document.readyState === "complete" && document.designMode === "off" &&
        !document.querySelector("input,textarea,select,[contenteditable],iframe,frame,canvas,object,embed,video,audio") &&
        !Array.from(document.querySelectorAll("*")).some(el => el.shadowRoot) &&
        (location.href !== "about:blank" || (!document.body?.hasChildNodes() && !document.head?.hasChildNodes()))`,
    }, sessionId);
    return result?.value === true;
  } finally {
    await hub.send("Target.detachFromTarget", { sessionId });
  }
}

export function createIdleManager({ cdp, state, allowLoopback, hasOverrides = () => false, timeout = idleTimeout(),
  pages = process.env.FNAB_IDLE_ORIGINS || "", now = Date.now }) {
  const allowed = landingPages(pages);
  const records = new Map();
  const secret = randomBytes(32);
  const proof = (id, target, url) => createHmac("sha256", secret).update(JSON.stringify([id, target, url])).digest("hex");
  const locked = process.env.FNAB_IDLE_MINUTES !== undefined;
  // A deployment allowlist is a ceiling. UI grants cannot extend it.
  const grantsAllowed = process.env.FNAB_IDLE_ORIGINS === undefined && !(locked && !timeout);
  const config = id => (!locked && state.resourceConfig?.(id)) || { enabled: !!timeout, minutes: timeout ? timeout / 60000 : 30 };
  const delay = id => config(id).enabled ? config(id).minutes * 60000 : 0;
  const spacesFor = id => state.spaces().filter(s => s.profileId === id);
  function obstacle(id, r) {
    if (r.transition) return "正在切换状态";
    if (rounds) return "AI 正在执行";
    if (r.transfers.size) return "文件传输中";
    if (spacesFor(id).some(s => s.control !== "agent" || s.userHold)) return "请先交还控制权";
    if (locked && !timeout) return "管理员已禁用休眠";
    if (r.busy || r.viewUntil > now()) return "仍在观看或等待上一帧结束（最多约 15 秒）";
    if (spacesFor(id).some(s => hasOverrides(s.id))) return "保留自定义路由、UA 或视口";
    return "";
  }
  let rounds = 0;
  let epoch = 0;
  let checking = false;

  function record(id) {
    if (!records.has(id)) records.set(id, { transfers: new Set(), grants: new Map(), reason: "", last: now(), busy: 0, epoch: 0, asleep: null, transition: null });
    return records.get(id);
  }

  async function restore(id, r) {
    const hub = await cdp.ensure(id);
    r.reason = "";
    r.grants.clear();
    for (const { space, urls, active } of r.asleep) {
      if (state.getSpace(space.id) !== space || space.profileId !== id) continue;
      space.tabs = [];
      space.activeTargetId = null;
      for (const url of urls) {
        try {
          const { targetId } = await hub.send("Target.createTarget", { url: "about:blank" });
          if (state.getSpace(space.id) !== space) {
            await hub.send("Target.closeTarget", { targetId });
            break;
          }
          space.tabs.push(targetId);
          if (url === "about:blank") continue;
          if (!allowLoopback() && await isBlockedUrlResolved(url)) throw new Error("blocked");
          const { sessionId } = await hub.send("Target.attachToTarget", { targetId, flatten: true });
          if (!allowLoopback()) await hub.send("Fetch.enable", { patterns: fetchPatterns() }, sessionId);
          if (state.getSpace(space.id) !== space || !space.tabs.includes(targetId)) continue;
          const result = await hub.send("Page.navigate", { url }, sessionId);
          if (result.errorText) throw new Error("navigation failed");
          if (!allowed.has(url)) r.grants.set(targetId, proof(id, targetId, url));
        } catch { r.reason = "部分页面恢复失败，请手动检查"; }
      }
      space.activeTargetId = space.tabs[active] || space.tabs[0] || null;
    }
    r.asleep = null;
  }

  async function wake(id) {
    const r = record(id);
    if (r.transition) await r.transition;
    if (r.asleep && !r.transition) {
      r.transition = restore(id, r).finally(() => { r.transition = null; });
    }
    if (r.transition) await r.transition;
  }

  // Register before the first await. A probe racing a round or viewer request
  // must abort even when that request finishes before the probe does.
  async function run(ids, work, round = false) {
    const profiles = [...new Set(ids)];
    const selected = profiles.map(record);
    for (const r of selected) { r.busy++; r.epoch++; }
    // A local round may select another profile after it starts.
    if (round) { rounds++; epoch++; }
    try {
      await Promise.all(profiles.map(wake));
      return await work();
    } finally {
      if (round) rounds--;
      for (const r of selected) { r.busy--; r.last = now(); }
    }
  }

  async function sweep(manual) {
    if (checking || rounds) return;
    checking = true;
    const start = epoch;
    try {
      for (const id of cdp.profiles()) {
        if (manual && id !== manual) continue;
        const r = record(id);
        const hub = cdp.forProfile(id);
        const connection = hub.current;
        if (!connection || r.asleep || obstacle(id, r) || (!manual && (!delay(id) || now() - r.last < delay(id)))) continue;
        r.reason = "页面状态变化或存在未归属标签";
        const version = r.epoch;
        const spaces = state.spaces().filter(s => s.profileId === id);
        const held = () => spaces.some(s => s.control !== "agent" || s.userHold || hasOverrides(s.id) || state.getSpace(s.id) !== s);
        if (held()) continue;
        const list = async () => (await hub.send("Target.getTargets")).targetInfos.filter(t => t.type === "page");
        const tabs = await list();
        const owners = spaces.flatMap(s => s.tabs);
        if (new Set(owners).size !== owners.length || tabs.some(t => !owners.includes(t.targetId) &&
            !["chrome://newtab/", "about:blank"].includes(t.url))) continue;
        const byId = new Map(tabs.map(t => [t.targetId, t.url]));
        if (owners.some(t => !allowed.has(byId.get(t)) && (!readable(byId.get(t)) || r.grants.get(t) !== proof(id, t, byId.get(t))))) {
          r.reason = "有未授权或无法安全恢复的网址";
          continue;
        }
        r.reason = "页面含输入控件、媒体或无法确认安全";
        let clean = true;
        for (const t of byId.keys()) {
          if (byId.get(t) === "chrome://newtab/") continue;
          if (epoch !== start || !await cleanPage(hub, t, byId.get(t))) { clean = false; break; }
        }
        if (!clean) continue;
        const after = await list();
        if (after.length !== tabs.length || after.some(t => byId.get(t.targetId) !== t.url)) continue;
        if (rounds || epoch !== start) return;
        if (r.busy || version !== r.epoch || held() || records.get(id) !== r) continue;
        const current = spaces.flatMap(s => s.tabs);
        if (current.length !== owners.length || current.some((t, i) => owners[i] !== t)) continue;
        const snapshot = spaces.map(space => ({
          space, urls: space.tabs.map(t => byId.get(t)), active: space.tabs.indexOf(space.activeTargetId),
        }));
        r.transition = cdp.suspend(id, connection).then(ok => {
          if (ok) { r.asleep = snapshot; r.reason = ""; r.grants.clear(); }
        }).finally(() => { r.transition = null; });
        await r.transition;
      }
    } finally { checking = false; }
  }

  for (const id of cdp.profiles()) record(id);
  const timer = setInterval(() => sweep().catch(() => {}), Math.min(timeout || 30000, 30000));
  if (timer) timer.unref();
  return {
    sweep, run, wake,
    watching(id) { record(id).viewUntil = now() + 2000; },
    sleeping(id) { const r = records.get(id); return !!(r?.asleep || r?.transition); },
    describe(descriptions) {
      return state.profiles().map(({ id, name }) => {
        const r = record(id);
        const running = cdp.profiles().includes(id) && !!cdp.forProfile(id).current;
        const status = r.transition ? "切换中" : r.asleep ? "已休眠" : running ? "运行中" : "未启动";
        const tabs = [];
        for (const space of spacesFor(id)) {
          const desc = descriptions.find(d => d.id === space.id);
          if (!desc) continue;
          desc.resourceId = id;
          desc.sleeping = !!(r.asleep || r.transition);
          if (desc.sleeping) continue;
          desc.tabs.forEach(({ targetId, url }, index) => {
            if (allowed.has(url)) return;
            const key = grantsAllowed && readable(url) ? proof(id, targetId, url) : "";
            tabs.push({ space: space.name, index: index + 1, targetId, key, approved: !!key && r.grants.get(targetId) === key });
          });
        }
        const reason = running ? obstacle(id, r) || r.reason || (tabs.some(t => !t.key) ? (grantsAllowed ? "含敏感或不支持的网址" : "不在管理员指定的重开范围内") :
          tabs.some(t => !t.approved) ? "请确认只读页面" : "休眠前将再次检查页面") : "";
        return { id, name, status, reason, tabs, locked, ...config(id), count: spacesFor(id).length };
      });
    },
    async manage({ id, action, enabled, minutes, targetId, key }) {
      if (!state.profiles().some(p => p.id === id)) throw publicError("浏览器环境不存在");
      const r = record(id);
      if (r.transition) throw publicError("请等待状态切换完成");
      if (action === "save") {
        if (locked) throw publicError("管理员已通过环境变量锁定");
        if (typeof enabled !== "boolean" || !Number.isInteger(minutes) || minutes < 1 || minutes > 1440) throw publicError("请输入 1 至 1440 的整数分钟");
        state.saveResources(id, { enabled, minutes });
        r.epoch++;
      } else if (action === "approve" || action === "revoke") {
        if (!grantsAllowed) throw publicError("管理员策略不允许扩展重开范围");
        if (r.asleep || !spacesFor(id).some(s => s.tabs.includes(targetId))) throw publicError("标签已变化");
        const { targetInfo } = await cdp.forProfile(id).send("Target.getTargetInfo", { targetId });
        if (records.get(id) !== r || r.asleep || r.transition || !readable(targetInfo.url) || key !== proof(id, targetId, targetInfo.url)) throw publicError("网址已变化或不支持");
        if (action === "approve") r.grants.set(targetId, key);
        else r.grants.delete(targetId);
        r.epoch++;
        r.reason = "";
      } else if (action === "sleep") {
        if (locked && !timeout) throw publicError("管理员已禁用休眠");
        if (r.asleep) return;
        const reason = obstacle(id, r);
        if (reason) throw publicError(reason);
        await sweep(id);
        if (!r.asleep) throw publicError(obstacle(id, r) || r.reason || "检查中，请稍后重试");
      } else if (action === "wake") {
        await run([id], async () => {});
      } else throw publicError("无效操作");
    },
    transfer(id, key, active) {
      const r = record(id);
      if (active) r.transfers.add(key);
      else if (!r.transfers.delete(key)) return;
      r.epoch++;
      r.last = now();
    },
    disconnected(id) {
      const r = record(id);
      r.transfers.clear();
      r.epoch++;
      r.last = now();
    },
    round(key, profile, work) {
      const ids = state.spaces().filter(s => s.caller === key).map(s => s.profileId);
      return run([...ids, profile || "default"], work, true);
    },
    forget(id) { epoch++; records.delete(id); },
    stop() { clearInterval(timer); epoch++; },
  };
}
