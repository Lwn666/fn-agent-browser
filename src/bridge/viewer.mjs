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
};

export function createViewer({ cdp, state }) {
  const sessions = new Map();
  const attaching = new Map();
  const layouts = new Map();

  async function attach(targetId) {
    const existing = sessions.get(targetId);
    if (existing) return existing;
    if (attaching.has(targetId)) return attaching.get(targetId);
    const task = (async () => {
      const res = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
      const entry = { sessionId: res.sessionId };
      sessions.set(targetId, entry);
      cdp.send("Page.enable", {}, entry.sessionId).catch(() => {});
      return entry;
    })().finally(() => attaching.delete(targetId));
    attaching.set(targetId, task);
    return task;
  }

  function forget(targetId) {
    sessions.delete(targetId);
    layouts.delete(targetId);
  }

  function activeTarget(space) {
    return space.activeTargetId || space.tabs[0] || null;
  }

  async function layoutFor(targetId, entry) {
    const cached = layouts.get(targetId);
    if (cached) return cached;
    const metrics = await cdp.send("Page.getLayoutMetrics", {}, entry.sessionId).catch(() => null);
    const vp = metrics && metrics.cssLayoutViewport;
    const layout = {
      width: (vp && vp.clientWidth) || 1280,
      height: (vp && vp.clientHeight) || 800,
    };
    layouts.set(targetId, layout);
    return layout;
  }

  async function captureFrame(spaceId) {
    const space = state.getSpace(spaceId);
    if (!space) return { error: "space not found", status: 404 };
    const targetId = activeTarget(space);
    if (!targetId) return { error: "no active tab", status: 404 };
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const entry = await attach(targetId);
        const shot = await cdp.send(
          "Page.captureScreenshot",
          { format: "jpeg", quality: 60, fromSurface: true },
          entry.sessionId,
        );
        const layout = await layoutFor(targetId, entry);
        return {
          jpeg: shot.data,
          width: layout.width,
          height: layout.height,
          targetId,
        };
      } catch (error) {
        forget(targetId);
        if (attempt === 1) {
          return { error: `frame capture failed: ${(error && error.message) || error}`, status: 502 };
        }
      }
    }
    return { error: "frame capture failed", status: 502 };
  }

  async function input(spaceId, event) {
    const space = state.getSpace(spaceId);
    if (!space) return { error: "space not found", status: 404 };
    if (space.control !== "user") {
      return { error: "task space is controlled by the agent; take over first", status: 409 };
    }
    const targetId = activeTarget(space);
    if (!targetId) return { error: "no active tab", status: 404 };
    if (!event || typeof event !== "object") return { error: "invalid input event", status: 400 };
    try {
      const entry = await attach(targetId);
      const layout = await layoutFor(targetId, entry);
      const sid = entry.sessionId;
      const px = (value) => Math.max(0, Math.min(layout.width, Number(value) * layout.width));
      const py = (value) => Math.max(0, Math.min(layout.height, Number(value) * layout.height));
      switch (event.type) {
        case "click": {
          const x = px(event.x);
          const y = py(event.y);
          await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, sid);
          await cdp.send(
            "Input.dispatchMouseEvent",
            { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 },
            sid,
          );
          await cdp.send(
            "Input.dispatchMouseEvent",
            { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 },
            sid,
          );
          return { ok: true };
        }
        case "move": {
          const x = px(event.x);
          const y = py(event.y);
          await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, sid);
          return { ok: true };
        }
        case "wheel": {
          await cdp.send(
            "Input.dispatchMouseEvent",
            {
              type: "mouseWheel",
              x: layout.width / 2,
              y: layout.height / 2,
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
          await cdp.send("Input.dispatchKeyEvent", down, sid);
          await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...base }, sid);
          return { ok: true };
        }
        case "text": {
          const text = String(event.text || "");
          if (!text) return { ok: true };
          await cdp.send("Input.insertText", { text }, sid);
          return { ok: true };
        }
        case "compose": {
          const text = String(event.text || "");
          await cdp.send(
            "Input.imeSetComposition",
            { text, selectionStart: text.length, selectionEnd: text.length },
            sid,
          );
          return { ok: true };
        }
        default:
          return { error: `unsupported input type: ${event.type}`, status: 400 };
      }
    } catch (error) {
      forget(targetId);
      return { error: `input failed: ${(error && error.message) || error}`, status: 502 };
    }
  }

  async function setViewport(spaceId, options) {
    const space = state.getSpace(spaceId);
    if (!space) return { error: "space not found", status: 404 };
    const width = Math.round(Number(options && options.width));
    const height = Math.round(Number(options && options.height));
    const dpr = Math.min(3, Math.max(1, Number(options && options.dpr) || 1));
    if (!Number.isFinite(width) || !Number.isFinite(height) || width < 200 || height < 200 || width > 3840 || height > 3840) {
      return { error: "invalid viewport size", status: 400 };
    }
    const targetId = activeTarget(space);
    if (!targetId) return { error: "no active tab", status: 404 };
    try {
      const entry = await attach(targetId);
      await cdp.send(
        "Emulation.setDeviceMetricsOverride",
        {
          width,
          height,
          deviceScaleFactor: dpr,
          mobile: false,
          screenWidth: width,
          screenHeight: height,
        },
        entry.sessionId,
      );
      layouts.delete(targetId);
      return { ok: true, width, height, dpr };
    } catch (error) {
      forget(targetId);
      return { error: `viewport failed: ${(error && error.message) || error}`, status: 502 };
    }
  }

  async function activateTab(spaceId, targetId) {
    const space = state.getSpace(spaceId);
    if (!space) return { error: "space not found", status: 404 };
    if (typeof targetId !== "string" || !space.tabs.includes(targetId)) {
      return { error: "tab not in task space", status: 404 };
    }
    try {
      await cdp.send("Target.activateTarget", { targetId });
    } catch {
      // activation is best-effort for screenshots
    }
    space.activeTargetId = targetId;
    return { ok: true };
  }

  return { captureFrame, input, activateTab, setViewport };
}
