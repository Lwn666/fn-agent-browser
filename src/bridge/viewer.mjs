import { isIP } from "node:net";
import { fetchPatterns, isBlockedUrlResolved } from "./netpolicy.mjs";

export function addressUrl(value) {
  const raw = typeof value === "string" && value.trim();
  if (!raw || /[\\\x00-\x1f]/.test(raw)) return null;
  const explicit = /^https?:\/\//i.test(raw);
  if (!explicit && (/^[/?#]/.test(raw) || /^[^/:?#]+:(?!\d+(?:[/?#]|$))/.test(raw))) return null;
  try {
    const url = new URL(explicit ? raw : "http://" + raw);
    if (url.username || url.password) return null;
    if (!explicit && !isIP(url.hostname.replace(/^\[|\]$/g, "")) && url.hostname.includes(".")) {
      // Reparse so explicit ports (including :80) survive the scheme choice.
      return new URL("https://" + raw).href;
    }
    return url.href;
  } catch {
    return null;
  }
}

// Only adjust the browser default for this trusted click. Leave JS popups,
// named windows, downloads and authentication links under site control.
function reuseLink() {
  function onClick(event) {
    if (!event.isTrusted || event.defaultPrevented || event.button || event.ctrlKey ||
        event.metaKey || event.shiftKey || event.altKey) return;
    const link = event.composedPath().find(node => node instanceof HTMLAnchorElement);
    if (!link || link.hasAttribute("download") || !/^https?:$/.test(link.protocol)) return;
    const target = link.getAttribute("target") ?? document.querySelector("base[target]")?.target;
    if (target?.toLowerCase() !== "_blank" || link.relList.contains("opener") ||
        /auth|log[-_]?in|sign[-_]?in|sso|passport|saml|openid|accounts[.]/i.test(link.href)) return;
    const original = link.getAttribute("target");
    link.target = "_self";
    setTimeout(() => {
      if (link.target !== "_self") return;
      if (original === null) link.removeAttribute("target");
      else link.target = original;
    }, 0);
  }
  window.addEventListener("click", onClick, { once: true });
  setTimeout(() => window.removeEventListener("click", onClick), 1000);
}

const KEY_CODES = {
  Enter: { code: "Enter", vk: 13, text: "\r" },
  Backspace: { code: "Backspace", vk: 8 },
  Tab: { code: "Tab", vk: 9 },
  Escape: { code: "Escape", vk: 27 },
  ArrowLeft: { code: "ArrowLeft", vk: 37 },
  ArrowUp: { code: "ArrowUp", vk: 38 },
  ArrowRight: { code: "ArrowRight", vk: 39 },
  ArrowDown: { code: "ArrowDown", vk: 40 },
  Delete: { code: "Delete", vk: 46 },
  Home: { code: "Home", vk: 36 },
  End: { code: "End", vk: 35 },
  PageUp: { code: "PageUp", vk: 33 },
  PageDown: { code: "PageDown", vk: 34 },
};

const streams = {
  smooth: { quality: 40, maxWidth: 800, maxHeight: 600, everyNthFrame: 2 },
  balanced: { quality: 62, maxWidth: 1280, maxHeight: 800, everyNthFrame: 1 },
  hd: { quality: 87, maxWidth: 1920, maxHeight: 1200, everyNthFrame: 1 },
};

function finiteNumber(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

export function createViewer({ castIdleMs = 60000, cdp, state, isLoopbackAllowed = () => false, downloadDir = () => "" }) {
  const hubFor = (profileId) => (typeof cdp.forProfile === "function" ? cdp.forProfile(profileId || "default") : cdp);
  const sessions = new Map();
  const attaching = new Map();
  const layouts = new Map();
  const sessionBySid = new Map();

  // Downloads are denied by default; an admin can enable them to the whitelisted
  // download directory (G8).
  function applyDownloadPolicyTo(hub) {
    if (state.allowDownloads && state.allowDownloads()) {
      const dir = downloadDir();
      if (dir) {
        hub.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: dir, eventsEnabled: true }).catch(() => {});
        return;
      }
    }
    hub.send("Browser.setDownloadBehavior", { behavior: "deny", eventsEnabled: true }).catch(() => {});
  }
  function applyDownloadPolicy(profileId) {
    if (profileId) return applyDownloadPolicyTo(hubFor(profileId));
    if (typeof cdp.profiles === "function") {
      const ids = new Set(["default", ...cdp.profiles()]);
      for (const id of ids) applyDownloadPolicyTo(hubFor(id));
      return;
    }
    applyDownloadPolicyTo(cdp);
  }
  // Existing connections here; main refreshes newly attached hubs onHubReady.
  applyDownloadPolicy();

  cdp.onEvent((msg) => {
    if (!msg || typeof msg !== "object") return;
    if (msg.method === "Page.frameStartedLoading" || msg.method === "Page.frameStoppedLoading") {
      const entry = sessionBySid.get(msg.sessionId);
      if (entry) {
        entry.loads ??= new Set();
        if (msg.method === "Page.frameStartedLoading") entry.loads.add(msg.params.frameId);
        else entry.loads.delete(msg.params.frameId);
        entry.loading = entry.loads.size > 0;
      }
    }
    if (msg.method === "Page.screencastFrame") {
      const entry = msg.sessionId ? sessionBySid.get(msg.sessionId) : null;
      if (!entry) return;
      const params = msg.params || {};
      entry.hub.send("Page.screencastFrameAck", { sessionId: params.sessionId }, msg.sessionId).catch(() => {});
      if (!entry.idle) return;
      const meta = params.metadata || {};
      entry.seq += 1;
      entry.frame = {
        jpeg: params.data || "",
        width: Math.round(meta.deviceWidth || entry.width || 1280),
        height: Math.round(meta.deviceHeight || entry.height || 800),
        targetId: entry.targetId,
        seq: entry.seq,
      };
      entry.width = entry.frame.width;
      entry.height = entry.frame.height;
      const waiters = [...entry.waiters];
      entry.waiters.clear();
      for (const resolve of waiters) resolve(entry.frame);
      return;
    }
    if (msg.method === "Target.detachedFromTarget") {
      const sid = msg.params && msg.params.sessionId;
      if (sid) {
        const entry = sessionBySid.get(sid);
        // Chrome already detached this session; do not detach it again.
        if (entry) forget(entry.targetId, { detach: false });
      }
    }
  });

  async function attach(targetId, profileId) {
    const existing = sessions.get(targetId);
    if (existing) return ensurePolicy(existing);
    if (attaching.has(targetId)) return attaching.get(targetId);
    const hub = hubFor(profileId);
    const task = (async () => {
      const res = await hub.send("Target.attachToTarget", { targetId, flatten: true });
      const entry = {
        targetId,
        hub,
        sessionId: res.sessionId,
        seq: 0,
        frame: null,
        width: 1280,
        height: 800,
        waiters: new Set(),
        screencasting: false,
      };
      sessions.set(targetId, entry);
      sessionBySid.set(entry.sessionId, entry);
      hub.send("Page.enable", {}, entry.sessionId).catch(() => {});
      return ensurePolicy(entry);
    })().finally(() => attaching.delete(targetId));
    attaching.set(targetId, task);
    return task;
  }

  function watch(entry) {
    clearTimeout(entry.idle);
    entry.idle = setTimeout(() => {
      entry.idle = null;
      entry.frame = null;
      entry.screencasting = false;
      entry.hub.send("Page.stopScreencast", {}, entry.sessionId).catch(() => {});
    }, castIdleMs);
    entry.idle.unref?.();
  }

  async function startScreencast(entry) {
    if (!entry.idle || entry.screencasting) return;
    entry.screencasting = true;
    await entry.hub.send(
      "Page.startScreencast",
      {
        format: "jpeg",
        ...entry.stream,
      },
      entry.sessionId,
    );
  }

  async function restartScreencast(entry) {
    entry.screencasting = false;
    await entry.hub.send("Page.stopScreencast", {}, entry.sessionId).catch(() => {});
    await startScreencast(entry).catch(() => {});
  }

  function forget(targetId, { detach = true } = {}) {
    const entry = sessions.get(targetId);
    if (entry) {
      clearTimeout(entry.idle);
      entry.idle = null;
      sessionBySid.delete(entry.sessionId);
      for (const resolve of entry.waiters) resolve(null);
      entry.waiters.clear();
      // N10-C1: dropping the local entry without detaching leaks the CDP
      // session in Chrome; every forget path must release it (the
      // detachedFromTarget event path opts out, Chrome already did).
      if (detach && entry.sessionId) {
        try {
          Promise.resolve(entry.hub.send("Target.detachFromTarget", { sessionId: entry.sessionId })).catch(() => {});
        } catch { /* session already gone */ }
      }
    }
    sessions.delete(targetId);
    layouts.delete(targetId);
  }

  // N10-C1: a Fetch policy failure keeps the entry so the next poll retries
  // on the same session (with backoff, see ensurePolicy) instead of
  // attaching a fresh session every ~900ms. Any other failure means the
  // session is dead: forget it and detach.
  function forgetUnlessPolicy(targetId, error) {
    if (!error || !error.policyFailed) forget(targetId);
  }

  function activeTarget(space) {
    return space.activeTargetId || space.tabs[0] || null;
  }

  async function layoutFor(targetId, entry) {
    // S-M7: always ask Chrome for the live viewport. A long-lived cache went
    // stale after page.setViewport / resize / navigation, making phone taps
    // land at the old coordinates.
    const metrics = await entry.hub.send("Page.getLayoutMetrics", {}, entry.sessionId).catch(() => null);
    const vp = metrics && metrics.cssLayoutViewport;
    const layout = {
      width: (vp && vp.clientWidth) || entry.width || 1280,
      height: (vp && vp.clientHeight) || entry.height || 800,
    };
    layouts.set(targetId, layout);
    return layout;
  }

  // Long-poll: waits up to `waitMs` for a frame newer than `since`.
  async function captureFrame(spaceId, { since = -1, waitMs = 0, signal, quality } = {}) {
    const space = state.getSpace(spaceId);
    if (!space) return { error: "space not found", status: 404 };
    const targetId = activeTarget(space);
    if (!targetId) return { error: "no active tab", status: 404 };
    let entry;
    try {
      entry = await attach(targetId, space.profileId);
    } catch (error) {
      forgetUnlessPolicy(targetId, error);
      return { error: `frame capture failed: ${(error && error.message) || error}`, status: 502 };
    }
    watch(entry);
    const stream = Object.hasOwn(streams, quality) ? streams[quality] : streams.balanced;
    if (entry.stream !== stream) {
      entry.stream = stream;
      entry.frame = null;
      if (entry.screencasting) await restartScreencast(entry);
    }
    if (!entry.screencasting) {
      await startScreencast(entry).catch(() => { entry.screencasting = false; });
    }
    const fresh = () => entry.frame && entry.frame.seq > since;
    if (!fresh() && waitMs > 0) {
      const cap = Math.min(Number(waitMs) || 0, 30000);
      await new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          signal?.removeEventListener("abort", finish);
          entry.waiters.delete(finish);
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(finish, cap);
        entry.waiters.add(finish);
        signal?.addEventListener("abort", finish);
        if (signal?.aborted) finish();
      });
    }
    if (signal?.aborted) return { error: "viewer disconnected", status: 499 };
    const frame = entry.frame;
    if (!frame) {
      // The tab may still be starting; fall back to a one-shot capture.
      try {
        const shot = await entry.hub.send(
          "Page.captureScreenshot",
          { format: "jpeg", quality: entry.stream.quality, fromSurface: true },
          entry.sessionId,
        );
        const layout = await layoutFor(targetId, entry);
        return {
          seq: entry.seq,
          jpeg: shot.data,
          width: layout.width,
          height: layout.height,
          targetId,
        };
      } catch (error) {
        return { error: `frame capture failed: ${(error && error.message) || error}`, status: 502 };
      }
    }
    return {
      seq: frame.seq,
      jpeg: frame.jpeg,
      width: frame.width,
      height: frame.height,
      targetId,
    };
  }

  async function input(spaceId, event) {
    const space = state.getSpace(spaceId);
    if (!space) return { error: "space not found", status: 404 };
    if (space.control !== "user" || space.paused) {
      return { error: space.paused ? "已暂停操作，请先点击继续" : "task space is controlled by the agent; take over first", status: 409 };
    }
    const targetId = activeTarget(space);
    if (!targetId) return { error: "no active tab", status: 404 };
    if (!event || typeof event !== "object") return { error: "invalid input event", status: 400 };
    if (event.targetId !== undefined && event.targetId !== targetId) {
      return { error: "active tab changed; wait for the new frame", status: 409 };
    }
    // A hand-back followed by a new takeover can have the same tab and owner.
    const revision = space.revision || 0;
    if (event.revision !== undefined && event.revision !== revision) {
      return { error: "接管状态已变化，未执行旧操作", status: 409 };
    }
    try {
      const entry = await attach(targetId, space.profileId);
      const layout = await layoutFor(targetId, entry);
      const sid = entry.sessionId;
      // S-M2: reject non-finite/missing coordinates instead of letting NaN
      // reach CDP (hitEditable JSON.stringify(NaN) became null -> 0,0).
      const px = (value) => {
        const n = finiteNumber(value);
        return n === null ? null : Math.max(0, Math.min(layout.width, n * layout.width));
      };
      const py = (value) => {
        const n = finiteNumber(value);
        return n === null ? null : Math.max(0, Math.min(layout.height, n * layout.height));
      };
      const badCoords = { error: "invalid coordinates", status: 400 };
      const valid = () => state.getSpace(spaceId) === space && space.control === "user" && !space.paused &&
        (space.revision || 0) === revision && activeTarget(space) === targetId && space.tabs.includes(targetId);
      if (!valid()) return { error: "控制权或页面已变化", status: 409 };
      switch (event.type) {
        case "context":
        case "drag": {
          const x = px(event.x), y = py(event.y);
          const right = event.type === "context";
          const tx = right ? x : px(event.toX), ty = right ? y : py(event.toY);
          if ([x, y, tx, ty].includes(null)) return badCoords;
          const button = right ? "right" : "left";
          const mouse = (type, x, y, buttons) => entry.hub.send("Input.dispatchMouseEvent",
            { type, x, y, button, buttons, clickCount: type === "mouseMoved" ? 0 : 1 }, sid);
          let cx = x, cy = y;
          try {
            await mouse("mousePressed", x, y, right ? 2 : 1);
            for (let i = 1; !right && i <= 10 && valid(); i++) {
              cx = x + (tx - x) * i / 10;
              cy = y + (ty - y) * i / 10;
              await mouse("mouseMoved", cx, cy, 1);
            }
          } finally {
            await mouse("mouseReleased", cx, cy, 0);
          }
          return { ok: true };
        }
        case "click": {
          const x = px(event.x);
          const y = py(event.y);
          if (x === null || y === null) return badCoords;
          await entry.hub.send("Runtime.evaluate", { expression: `(${reuseLink})()` }, sid).catch(() => {});
          await entry.hub.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, sid);
          await entry.hub.send(
            "Input.dispatchMouseEvent",
            { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 },
            sid,
          );
          await entry.hub.send(
            "Input.dispatchMouseEvent",
            { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 },
            sid,
          );
          return { ok: true };
        }
        case "move": {
          const x = px(event.x);
          const y = py(event.y);
          if (x === null || y === null) return badCoords;
          await entry.hub.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, sid);
          return { ok: true };
        }
        case "wheel": {
          const x = event.x === undefined ? layout.width / 2 : px(event.x);
          const y = event.y === undefined ? layout.height / 2 : py(event.y);
          if (x === null || y === null) return badCoords;
          await entry.hub.send(
            "Input.dispatchMouseEvent",
            {
              type: "mouseWheel",
              x,
              y,
              deltaX: Number(event.dx) || 0,
              deltaY: Number(event.dy) || 0,
            },
            sid,
          );
          return { ok: true };
        }
        case "key": {
          const key = String(event.key || "");
          const info = KEY_CODES[key];
          if (!info) return { error: `unsupported key: ${key}`, status: 400 };
          const base = {
            key,
            code: info.code,
            windowsVirtualKeyCode: info.vk,
            nativeVirtualKeyCode: info.vk,
          };
          // A printable key must be sent as keyDown with text so the renderer
          // inserts it; rawKeyDown alone only fires keydown listeners.
          const down = info.text
            ? { type: "keyDown", ...base, text: info.text, unmodifiedText: info.text }
            : { type: "rawKeyDown", ...base };
          await entry.hub.send("Input.dispatchKeyEvent", down, sid);
          await entry.hub.send("Input.dispatchKeyEvent", { type: "keyUp", ...base }, sid);
          return { ok: true };
        }
        case "text": {
          const text = String(event.text || "");
          if (!text) return { ok: true };
          await entry.hub.send("Input.insertText", { text }, sid);
          return { ok: true };
        }
        case "compose": {
          const text = String(event.text || "");
          await entry.hub.send(
            "Input.imeSetComposition",
            { text, selectionStart: text.length, selectionEnd: text.length },
            sid,
          );
          return { ok: true };
        }
        case "focusEditable": {
          // Keyboard button / post-tap: if the page has no editable element
          // focused, focus the first visible one so typing lands in an input
          // box by default. Also bring the focused field to the top of the
          // remote viewport: the phone's IME overlays the lower part of the
          // picture, so a field near the bottom would otherwise be hidden
          // behind the keyboard while typing.
          const expression = `(function(){
            function editable(el) {
              if (!el || el.disabled || el.readOnly) return false;
              if (el.isContentEditable) return true;
              var t = el.tagName;
              if (t === 'TEXTAREA') return true;
              if (t === 'INPUT') {
                var k = (el.type || 'text').toLowerCase();
                return ['text','search','email','password','tel','url','number'].indexOf(k) >= 0;
              }
              return false;
            }
            function reveal(el) {
              try {
                if (el && el.scrollIntoView) el.scrollIntoView({ block: 'start', inline: 'nearest' });
              } catch (e) {}
            }
            if (editable(document.activeElement)) {
              reveal(document.activeElement);
              return true;
            }
            var list = document.querySelectorAll('input,textarea,[contenteditable]:not([contenteditable="false"])');
            for (var i = 0; i < list.length; i++) {
              var el = list[i];
              if (el.disabled || el.readOnly || !editable(el)) continue;
              var r = el.getBoundingClientRect();
              if (r.width > 0 && r.height > 0) {
                try {
                  el.focus();
                  if (el.tagName === 'INPUT' && el.setSelectionRange && typeof el.value === 'string') {
                    el.setSelectionRange(el.value.length, el.value.length);
                  }
                  reveal(el);
                } catch (e) {}
                return editable(document.activeElement);
              }
            }
            return false;
          })()`;
          const result = await entry.hub.send("Runtime.evaluate", { expression, returnByValue: true }, sid);
          return { ok: true, focused: !!(result && result.result && result.result.value) };
        }
        case "hitEditable": {
          // Pointerdown preflight for the mobile UI: is the remote element at
          // this viewport point editable? iOS only raises the IME for focus()
          // inside the user gesture, so the phone uses this to decide whether
          // to focus its hidden input synchronously on pointerup.
          const x = px(event.x);
          const y = py(event.y);
          if (x === null || y === null) return badCoords;
          const expression = `(function(){
            function editable(el) {
              if (!el || el.disabled || el.readOnly) return false;
              if (el.isContentEditable) return true;
              var t = el.tagName;
              if (t === 'TEXTAREA') return true;
              if (t === 'INPUT') {
                var k = (el.type || 'text').toLowerCase();
                return ['text','search','email','password','tel','url','number'].indexOf(k) >= 0;
              }
              return false;
            }
            var el = document.elementFromPoint(${JSON.stringify(x)}, ${JSON.stringify(y)});
            if (el && !editable(el)) {
              if (el.tagName === 'LABEL' && el.control && editable(el.control)) return true;
              if (el.closest) {
                var c = el.closest('input,textarea,[contenteditable]:not([contenteditable="false"])');
                if (c && editable(c)) return true;
              }
            }
            return editable(el);
          })()`;
          const result = await entry.hub.send("Runtime.evaluate", { expression, returnByValue: true }, sid);
          return { ok: true, editable: !!(result && result.result && result.result.value) };
        }
        default:
          return { error: `unsupported input type: ${event.type}`, status: 400 };
      }
    } catch (error) {
      forgetUnlessPolicy(targetId, error);
      return { error: `input failed: ${(error && error.message) || error}`, status: 502 };
    }
  }

  // Whether the remote page currently has an editable element focused; the
  // phone raises its keyboard only when this is true after a tap.
  async function focusState(spaceId) {
    const space = state.getSpace(spaceId);
    if (!space) return { error: "space not found", status: 404 };
    if (space.control !== "user" || space.paused) {
      return { error: space.paused ? "已暂停操作，请先点击继续" : "task space is controlled by the agent; take over first", status: 409 };
    }
    const targetId = activeTarget(space);
    if (!targetId) return { error: "no active tab", status: 404 };
    try {
      const entry = await attach(targetId, space.profileId);
      const expression = `(function(){
        var e = document.activeElement;
        if (!e || e.disabled || e.readOnly) return false;
        if (e.isContentEditable) return true;
        var t = e.tagName;
        if (t === 'TEXTAREA') return true;
        if (t === 'INPUT') {
          var k = (e.type || 'text').toLowerCase();
          return ['text','search','email','password','tel','url','number'].indexOf(k) >= 0;
        }
        return false;
      })()`;
      const result = await entry.hub.send(
        "Runtime.evaluate",
        { expression, returnByValue: true },
        entry.sessionId,
      );
      return { editable: !!(result && result.result && result.result.value) };
    } catch (error) {
      forgetUnlessPolicy(targetId, error);
      return { error: `focus check failed: ${(error && error.message) || error}`, status: 502 };
    }
  }

  // Select text between two normalized points and return the selected string.
  async function selectText(spaceId, points) {
    const space = state.getSpace(spaceId);
    if (!space) return { error: "space not found", status: 404 };
    if (space.control !== "user" || space.paused) {
      return { error: space.paused ? "已暂停操作，请先点击继续" : "task space is controlled by the agent; take over first", status: 409 };
    }
    const targetId = activeTarget(space);
    if (!targetId) return { error: "no active tab", status: 404 };
    try {
      const entry = await attach(targetId, space.profileId);
      const layout = await layoutFor(targetId, entry);
      if (space.control !== "user" || space.paused || state.getSpace(spaceId) !== space || activeTarget(space) !== targetId ||
          (points?.targetId !== undefined && points.targetId !== targetId)) {
        return { error: "当前标签或控制权已变化", status: 409 };
      }
      const c1 = finiteNumber(points && points.x1), c2 = finiteNumber(points && points.y1);
      const c3 = finiteNumber(points && points.x2), c4 = finiteNumber(points && points.y2);
      if (c1 === null || c2 === null || c3 === null || c4 === null) return { error: "invalid coordinates", status: 400 };
      const x1 = Math.max(0, Math.min(layout.width - 1, c1 * layout.width));
      const y1 = Math.max(0, Math.min(layout.height - 1, c2 * layout.height));
      const x2 = Math.max(0, Math.min(layout.width - 1, c3 * layout.width));
      const y2 = Math.max(0, Math.min(layout.height - 1, c4 * layout.height));
      const expression = `(function(x1,y1,x2,y2){
        function pos(x,y){
          if (document.caretPositionFromPoint) { var p = document.caretPositionFromPoint(x,y); if (p) return {n:p.offsetNode, o:p.offset}; }
          if (document.caretRangeFromPoint) { var r = document.caretRangeFromPoint(x,y); if (r) return {n:r.startContainer, o:r.startOffset}; }
          return null;
        }
        var a = pos(x1,y1), b = pos(x2,y2);
        if (!a || !b) return "";
        try {
          if (a.n === b.n) { if (a.o > b.o) { var t = a; a = b; b = t; } }
          else if (a.n.compareDocumentPosition(b.n) & 2) { var u = a; a = b; b = u; }
          function word(ch){ return /[A-Za-z0-9_]/.test(ch); }
          try {
            if (a.n.nodeType === 3) { var ta = a.n.data; while (a.o > 0 && word(ta.charAt(a.o-1))) a.o--; }
            if (b.n.nodeType === 3) { var tb = b.n.data; while (b.o < tb.length && word(tb.charAt(b.o))) b.o++; }
          } catch (e) {}
          var range = document.createRange();
          range.setStart(a.n, a.o); range.setEnd(b.n, b.o);
          var sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range);
          return sel.toString();
        } catch (e) { return ""; }
      })(${x1},${y1},${x2},${y2})`;
      const result = await entry.hub.send(
        "Runtime.evaluate",
        { expression, returnByValue: true },
        entry.sessionId,
      );
      const text = result && result.result ? String(result.result.value || "") : "";
      return { ok: true, text };
    } catch (error) {
      forgetUnlessPolicy(targetId, error);
      return { error: `selection failed: ${(error && error.message) || error}`, status: 502 };
    }
  }

  const closing = new WeakSet();
  async function closeTab(spaceId, targetId) {
    const space = state.getSpace(spaceId);
    if (!space || !space.tabs.includes(targetId)) return { error: "tab not in task space", status: 404 };
    if (space.control !== "user" || space.paused) return { error: space.paused ? "已暂停操作，请先点击继续" : "take over first", status: 409 };
    if (space.tabs.length === 1 || closing.has(space)) return { error: "请保留至少一个标签页", status: 409 };
    closing.add(space);
    try {
      const result = await hubFor(space.profileId).send("Target.closeTarget", { targetId });
      if (result?.success === false) throw Error();
      forget(targetId);
      const index = space.tabs.indexOf(targetId);
      if (index >= 0) space.tabs.splice(index, 1);
      if (space.activeTargetId === targetId) {
        space.activeTargetId = space.tabs[index] || space.tabs.at(-1) || null;
        if (space.activeTargetId) await activateTab(spaceId, space.activeTargetId);
      }
      return { ok: true };
    } catch {
      return { error: "关闭标签页失败", status: 502 };
    } finally {
      closing.delete(space);
    }
  }

  async function navigate(spaceId, action, body = {}) {
    const space = state.getSpace(spaceId);
    if (!space) return { error: "space not found", status: 404 };
    if (space.control !== "user" || space.paused) {
      return { error: space.paused ? "已暂停操作，请先点击继续" : "task space is controlled by the agent; take over first", status: 409 };
    }
    const targetId = activeTarget(space);
    if (!targetId) return { error: "no active tab", status: 404 };
    const valid = () => state.getSpace(spaceId) === space && space.control === "user" && !space.paused &&
      activeTarget(space) === targetId && space.tabs.includes(targetId);
    const stale = { error: "当前标签或控制权已变化", status: 409 };
    if (!valid() || (body.targetId !== undefined && body.targetId !== targetId)) return stale;
    if (action === "new" || action === "others") {
      if (body.targetId !== targetId) return stale;
      try {
        if (action === "others") {
          for (const id of [...space.tabs]) {
            if (id === targetId) continue;
            if (!valid()) return stale;
            const result = await closeTab(spaceId, id);
            if (result.error) return result;
          }
          return { ok: true };
        }
        const hub = hubFor(space.profileId);
        const created = await hub.send("Target.createTarget", { url: "about:blank", background: true });
        if (!created.targetId) throw Error();
        if (!valid()) {
          await hub.send("Target.closeTarget", { targetId: created.targetId });
          return stale;
        }
        space.tabs.push(created.targetId);
        space.activeTargetId = created.targetId;
        await hub.send("Target.activateTarget", { targetId: created.targetId }).catch(() => {});
        return { ok: true };
      } catch {
        return { error: "标签操作失败", status: 502 };
      }
    }
    if (action === "goto") {
      if (body.targetId !== targetId) return { error: "当前标签已变化", status: 409 };
      const url = addressUrl(body.url);
      if (!url) return { error: "请输入有效的 HTTP(S) 网址", status: 400 };
      if (!isLoopbackAllowed() && await isBlockedUrlResolved(url).catch(() => true)) {
        return { error: "安全策略禁止访问该地址", status: 400 };
      }
      try {
        const entry = await attach(targetId, space.profileId);
        if (state.getSpace(spaceId) !== space || space.control !== "user" || space.paused ||
            activeTarget(space) !== targetId || !space.tabs.includes(targetId)) {
          return { error: "当前标签或控制权已变化", status: 409 };
        }
        const result = await entry.hub.send("Page.navigate", { url }, entry.sessionId);
        layouts.delete(targetId);
        if (result.errorText) return { error: result.errorText, status: 502 };
        return { ok: true };
      } catch (error) {
        forgetUnlessPolicy(targetId, error);
        return { error: "无法打开网址", status: 502 };
      }
    }
    if (!["status", "back", "forward", "reload", "stop", "top"].includes(action)) {
      return { error: "unsupported navigation action", status: 400 };
    }
    try {
      const entry = await attach(targetId, space.profileId);
      const send = (method, params = {}) => entry.hub.send(method, params, entry.sessionId);
      if (!valid()) return stale;
      if (["status", "back", "forward"].includes(action)) {
        const { entries, currentIndex } = await send("Page.getNavigationHistory");
        if (!valid()) return stale;
        if (action === "status") {
          const ready = await send("Runtime.evaluate", { expression: "document.readyState", returnByValue: true });
          return { back: currentIndex > 0, forward: currentIndex + 1 < entries.length,
            loading: !!entry.loading || ready.result?.value === "loading" };
        }
        const item = entries[currentIndex + (action === "back" ? -1 : 1)];
        if (!item) return { error: "无可用历史记录", status: 409 };
        await send("Page.navigateToHistoryEntry", { entryId: item.id });
      } else if (action === "top") await send("Runtime.evaluate", { expression: "window.scrollTo(0, 0)" });
      else await send(action === "stop" ? "Page.stopLoading" : "Page.reload");
      layouts.delete(targetId);
      return { ok: true };
    } catch (error) {
      forgetUnlessPolicy(targetId, error);
      return { error: `navigation failed: ${(error && error.message) || error}`, status: 502 };
    }
  }

  async function activateTab(spaceId, targetId) {
    const space = state.getSpace(spaceId);
    if (!space) return { error: "space not found", status: 404 };
    if (typeof targetId !== "string" || !space.tabs.includes(targetId)) {
      return { error: "tab not in task space", status: 404 };
    }
    try {
      await hubFor(space.profileId).send("Target.activateTarget", { targetId });
    } catch {
      // activation is best-effort for screenshots
    }
    if (!space.tabs.includes(targetId)) return { error: "tab closed", status: 404 };
    space.activeTargetId = targetId;
    const previous = sessions.get(targetId);
    if (previous) {
      layouts.delete(targetId);
      restartScreencast(previous).catch(() => {});
    }
    return { ok: true };
  }

  // N10-C1: mark Fetch policy failures so callers keep (and reuse) the
  // session instead of forgetting it and leaking a fresh CDP session on
  // every poll. The first two retries are immediate; from the third
  // consecutive failure the retry backs off exponentially (cap ~15s) and
  // polls inside the backoff window fail without touching CDP. After 10
  // consecutive failures the session is forgotten and detached so a fresh
  // session can be attached.
  function policyError(error) {
    const marked = error instanceof Error
      ? error
      : new Error(String((error && error.message) || error || "Fetch policy update failed"));
    marked.policyFailed = true;
    return marked;
  }

  const DEAD_SESSION_ERROR = /Session with given id not found|Target closed|No target with given id|Target has been closed|Session closed|Inspector\.targetCrashed/i;

  function isDeadSessionError(error) {
    const message = String((error && error.message) || error || "");
    return DEAD_SESSION_ERROR.test(message);
  }

  function notePolicyFailure(entry, error) {
    const marked = policyError(error);
    entry.policyFailures = (entry.policyFailures || 0) + 1;
    entry.policyError = marked;
    // Explicit dead-session errors cannot recover on the same session;
    // forget and detach immediately instead of waiting out 10 backoff rounds.
    if (isDeadSessionError(error) || entry.policyFailures >= 10) {
      forget(entry.targetId);
    } else if (entry.policyFailures > 2) {
      entry.policyRetryAt = Date.now() + Math.min(15000, 500 * 2 ** (entry.policyFailures - 3));
    }
    return marked;
  }

  async function ensurePolicy(entry) {
    while (sessions.get(entry.targetId) === entry) {
      if (!entry.policyPending) {
        const enable = !isLoopbackAllowed();
        if (enable === !!entry.intercepting) {
          entry.policyFailures = 0;
          entry.policyRetryAt = 0;
          entry.policyError = null;
          return entry;
        }
        if (entry.policyRetryAt && entry.policyRetryAt > Date.now()) {
          throw policyError(entry.policyError || new Error("Fetch policy update failed; backing off"));
        }
        entry.policyPending = entry.hub.send(enable ? "Fetch.enable" : "Fetch.disable",
          enable ? { patterns: fetchPatterns() } : {}, entry.sessionId)
          .then(() => {
            entry.intercepting = enable;
            entry.policyFailures = 0;
            entry.policyRetryAt = 0;
            entry.policyError = null;
          }, (error) => { throw notePolicyFailure(entry, error); })
          .finally(() => { entry.policyPending = null; });
      }
      await entry.policyPending;
    }
    throw new Error("Viewer session detached");
  }

  async function refreshNetworkPolicy() {
    const results = await Promise.allSettled([...sessions.values()].map(ensurePolicy));
    return results.every(result => result.status === "fulfilled");
  }

  // Z11: reset only one profile's screencast sessions.
  function reset(profileId) {
    if (!profileId) {
      for (const id of [...sessions.keys()]) forget(id);
      attaching.clear();
      layouts.clear();
      sessionBySid.clear();
      applyDownloadPolicy();
      return;
    }
    const hub = hubFor(profileId);
    for (const [targetId, entry] of [...sessions.entries()]) {
      if (entry.hub !== hub) continue;
      forget(targetId);
    }
  }

  async function getPosition(spaceId, targetId = undefined) {
    const space = state.getSpace(spaceId);
    if (!space) return { error: "space not found", status: 404 };
    const tid = targetId || activeTarget(space);
    if (!tid || !space.tabs.includes(tid)) return { error: "tab not in task space", status: 404 };
    try {
      const entry = await attach(tid, space.profileId);
      const res = await entry.hub.send(
        "Runtime.evaluate",
        {
          expression: `({ scrollX: Math.max(0, Math.round(window.scrollX || 0)), scrollY: Math.max(0, Math.round(window.scrollY || 0)), url: location.href })`,
          returnByValue: true,
        },
        entry.sessionId,
      );
      const val = res?.result?.value || {};
      return {
        targetId: tid,
        scrollX: Number.isFinite(val.scrollX) && val.scrollX >= 0 ? val.scrollX : 0,
        scrollY: Number.isFinite(val.scrollY) && val.scrollY >= 0 ? val.scrollY : 0,
        url: typeof val.url === "string" ? val.url : "",
      };
    } catch {
      return { targetId: tid, scrollX: 0, scrollY: 0, url: "" };
    }
  }

  async function setPosition(spaceId, targetId, scrollX = 0, scrollY = 0) {
    const space = state.getSpace(spaceId);
    if (!space) return { error: "space not found", status: 404 };
    if (space.control !== "user" || space.paused) {
      return { error: space.paused ? "已暂停操作，请先点击继续" : "task space is controlled by the agent; take over first", status: 409 };
    }
    const tid = targetId || activeTarget(space);
    if (!tid || !space.tabs.includes(tid)) return { error: "tab not in task space", status: 404 };
    const x = finiteNumber(scrollX);
    const y = finiteNumber(scrollY);
    if (x === null || y === null || x < 0 || y < 0) return { error: "invalid scroll position", status: 400 };
    try {
      const entry = await attach(tid, space.profileId);
      if (state.getSpace(spaceId) !== space || space.control !== "user" || space.paused || !space.tabs.includes(tid)) {
        return { error: "当前标签或控制权已变化", status: 409 };
      }
      await entry.hub.send(
        "Runtime.evaluate",
        { expression: `window.scrollTo(${Math.round(x)}, ${Math.round(y)})` },
        entry.sessionId,
      );
      return { ok: true, targetId: tid, scrollX: Math.round(x), scrollY: Math.round(y) };
    } catch (error) {
      return { error: `scroll restore failed: ${(error && error.message) || error}`, status: 502 };
    }
  }

  return { attach, captureFrame, input, activateTab, closeTab, focusState, selectText, navigate, getPosition, setPosition, refreshNetworkPolicy, refreshDownloadPolicy: applyDownloadPolicy, reset };
}
