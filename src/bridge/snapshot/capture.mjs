import { INTERACTIVE_ROLES, isRefNode, renderAxTree } from "./tree.mjs";

// R2: cache per CDP hub object, so a Chrome restart only drops the sessions of
// that profile (resetSnapshotSessions(hubFor(profileId))) and other profiles'
// snapshots keep their warm sessions.
const sessionCaches = new WeakMap();
const knownCdps = new Set(); // WeakRef<cdp>, so tracking never keeps a hub alive

function sessionCacheFor(cdp) {
  let cache = sessionCaches.get(cdp);
  if (!cache) {
    cache = new Map();
    sessionCaches.set(cdp, cache);
    for (const ref of knownCdps) {
      const known = ref.deref();
      if (!known) knownCdps.delete(ref);
      else if (known === cdp) return cache;
    }
    knownCdps.add(new WeakRef(cdp));
  }
  return cache;
}

/** R2: drop cached page sessions for one hub, or all hubs when omitted. */
export function resetSnapshotSessions(cdp) {
  if (cdp) {
    sessionCaches.delete(cdp);
    for (const ref of knownCdps) if (ref.deref() === cdp) knownCdps.delete(ref);
    return;
  }
  for (const ref of knownCdps) {
    const c = ref.deref();
    if (c) sessionCaches.delete(c);
  }
  knownCdps.clear();
}

const ROLE_MAP = new Map([
  ["RootWebArea", "root"],
  ["WebArea", "root"],
  ["StaticText", "text"],
  ["InlineTextBox", null],
  ["Iframe", "iframe"],
  ["SvgRoot", "svg_root"],
  ["none", "container"],
  ["generic", "container"],
  ["group", "container"],
  ["paragraph", "container"],
  ["LabelText", "container"],
  ["section", "container"],
  ["main", "container"],
  ["article", "container"],
  ["region", "container"],
]);

function snapshotError(message, code = "EGO_SNAPSHOT_FAILED") {
  return Object.assign(new Error(message), { code });
}

async function ensureSession(cdp, targetId) {
  const cache = sessionCacheFor(cdp);
  let sessionId = cache.get(targetId);
  if (sessionId) return sessionId;
  const attached = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  sessionId = attached.sessionId;
  cache.set(targetId, sessionId);
  return sessionId;
}

function mapRole(axRole) {
  if (!axRole) return "container";
  if (ROLE_MAP.has(axRole)) return ROLE_MAP.get(axRole);
  return axRole;
}

function assignLocators(root) {
  const roleNameCount = new Map();
  const hrefCount = new Map();
  const count = (node) => {
    if (isRefNode(node)) {
      if (node.role && node.name) {
        const key = `${node.role}\u0000${node.name}`;
        roleNameCount.set(key, (roleNameCount.get(key) || 0) + 1);
      }
      if (node.role === "link" && node.href) {
        hrefCount.set(node.href, (hrefCount.get(node.href) || 0) + 1);
      }
    }
    for (const child of node.children) count(child);
  };
  count(root);

  const assign = (node) => {
    if (isRefNode(node)) {
      if (node.role === "link" && node.href && hrefCount.get(node.href) === 1) {
        node.loc = `href:${node.href}`;
      } else if (node.name) {
        const key = `${node.role}\u0000${node.name}`;
        if (roleNameCount.get(key) === 1) {
          node.loc = `role:${node.role}[name=${JSON.stringify(node.name)}]`;
        }
      }
    }
    for (const child of node.children) assign(child);
  };
  assign(root);
}

// I-B4: the offscreen hint is best-effort decoration on the AX tree, so it
// gets a short timeout budget (default 500ms, FNAB_OFFSCREEN_TIMEOUT_MS
// clamped to 0..5000; 0 skips the marking entirely). A slow or wedged
// DOMSnapshot must never hold the snapshot itself hostage.
function offscreenTimeoutMs() {
  const raw = process.env.FNAB_OFFSCREEN_TIMEOUT_MS;
  if (raw === undefined || raw === "") return 500;
  const value = Number(raw);
  if (!Number.isFinite(value)) return 500;
  return Math.min(5000, Math.max(0, Math.floor(value)));
}

// AX includes dialogs parked far outside the document. Use document-space
// bounds, not viewport rectangles: scrolling past a control must not label it
// hidden. Preserve refs and use a hint because nested scrollers can move it.
async function markOffscreen(cdp, session, root) {
  const timeoutMs = offscreenTimeoutMs();
  if (timeoutMs === 0) return;
  try {
    let timer;
    const { documents } = await Promise.race([
      cdp.send("DOMSnapshot.captureSnapshot", { computedStyles: [] }, session, timeoutMs),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("offscreen marking timed out")), timeoutMs);
        timer.unref?.();
      }),
    ]).finally(() => clearTimeout(timer));
    const { nodes, layout, contentWidth, contentHeight } = documents[0];
    const outside = new Set();
    layout.bounds.forEach(([x, y, w, h], i) => {
      if (x + w < -Math.max(1000, contentWidth) || y + h < -Math.max(1000, contentHeight)) {
        const backendNodeId = nodes.backendNodeId[layout.nodeIndex[i]];
        // Malformed layout data must not mislabel a node as offscreen.
        if (Number.isInteger(backendNodeId) && backendNodeId > 0) outside.add(backendNodeId);
      }
    });
    function walk(node, inherited) {
      node.offscreen = inherited || (node.frameId === undefined && outside.has(node.backendNodeId));
      for (const child of node.children) walk(child, node.offscreen);
    }
    walk(root, false);
  } catch {
    // Older CDP implementations can still return their normal AX tree.
  }
}

async function filterToViewport(cdp, session, root) {
  let viewport = null;
  try {
    const evaluated = await cdp.send(
      "Runtime.evaluate",
      {
        expression: "JSON.stringify({w: window.innerWidth, h: window.innerHeight})",
        returnByValue: true,
      },
      session,
    );
    const size = JSON.parse(evaluated.result.value);
    viewport = size ? { x: 0, y: 0, w: size.w, h: size.h } : null;
  } catch {
    return root;
  }
  if (!viewport || !(viewport.w > 0) || !(viewport.h > 0)) return root;

  const boxCache = new Map();
  async function boxOf(backendNodeId) {
    if (boxCache.has(backendNodeId)) return boxCache.get(backendNodeId);
    let box = null;
    try {
      const model = await cdp.send("DOM.getBoxModel", { backendNodeId }, session);
      const q = model.model && model.model.border;
      if (q && q.length === 8) {
        const xs = [q[0], q[2], q[4], q[6]];
        const ys = [q[1], q[3], q[5], q[7]];
        box = {
          x1: Math.min(...xs),
          y1: Math.min(...ys),
          x2: Math.max(...xs),
          y2: Math.max(...ys),
        };
      }
    } catch {
      box = null;
    }
    boxCache.set(backendNodeId, box);
    return box;
  }

  async function annotate(node, parentVisible) {
    let visible = parentVisible;
    if (
      node.role !== "text" &&
      node.role !== "root" &&
      node.backendNodeId !== undefined &&
      node.frameId === undefined
    ) {
      const box = await boxOf(node.backendNodeId);
      if (box) {
        visible =
          box.x2 > viewport.x &&
          box.x1 < viewport.x + viewport.w &&
          box.y2 > viewport.y &&
          box.y1 < viewport.y + viewport.h;
      }
    }
    node.visible = visible;
    for (const child of node.children) await annotate(child, visible);
  }
  await annotate(root, true);

  function prune(node, isRoot) {
    const children = node.children.map((child) => prune(child, false)).filter(Boolean);
    if (node.visible || isRoot || children.length > 0) {
      node.children = children;
      return node;
    }
    return null;
  }
  return prune(root, true) || root;
}

export async function captureSnapshot(args) {
  // R2: detach OOPIF sessions attached for this snapshot in all cases.
  const attached = new Set();
  try {
    return await captureSnapshotInner({ ...args, attached });
  } finally {
    for (const sid of attached) {
      await args.cdp.send("Target.detachFromTarget", { sessionId: sid }).catch(() => {});
    }
  }
}

async function captureSnapshotInner({ cdp, targetId, options = {}, attached = new Set() }) {
  const scope = options.scope || "full_page";

  let session;
  try {
    session = await ensureSession(cdp, targetId);
  } catch (error) {
    throw snapshotError(`Target attach failed: ${error.message}`, "EGO_WEB_CONTENTS_UNAVAILABLE");
  }

  await cdp.send("Accessibility.enable", {}, session).catch(() => {});
  await cdp.send("DOM.enable", {}, session).catch(() => {});
  await cdp.send("DOM.getDocument", { depth: 0 }, session).catch(() => {});

  const { frameTree } = await cdp.send("Page.getFrameTree", {}, session);
  const mainFrameId = frameTree.frame.id;
  const frameSessions = new Map();
  frameSessions.set(mainFrameId, session);
  const addChildFrames = (node, sid) => {
    for (const child of node.childFrames || []) {
      frameSessions.set(child.frame.id, sid);
      addChildFrames(child, sid);
    }
  };
  addChildFrames(frameTree, session);

  const oopifSessions = new Map();
  const collectOopifFrames = async () => {
    for (let round = 0; round < 3; round++) {
      const infos = (await cdp.send("Target.getTargets")).targetInfos.filter((t) => t.type === "iframe");
      let added = false;
      for (const info of infos) {
        const frameId = info.targetId;
        if (frameSessions.has(frameId)) continue;
        added = true;
        let sid = oopifSessions.get(frameId);
        if (!sid) {
          try {
            sid = (await cdp.send("Target.attachToTarget", { targetId: frameId, flatten: true })).sessionId;
          } catch {
            continue;
          }
          oopifSessions.set(frameId, sid);
          attached.add(sid);
          await cdp.send("Accessibility.enable", {}, sid).catch(() => {});
          await cdp.send("DOM.enable", {}, sid).catch(() => {});
          await cdp.send("DOM.getDocument", { depth: 0 }, sid).catch(() => {});
        }
        frameSessions.set(frameId, sid);
        try {
          const childTree = await cdp.send("Page.getFrameTree", {}, sid);
          addChildFrames(childTree.frameTree, sid);
        } catch {
          // frame tree unavailable for this target
        }
      }
      if (!added) break;
    }
  };
  await collectOopifFrames();

  const describeCache = new Map();
  async function describe(backendNodeId, sid) {
    const key = `${sid}:${backendNodeId}`;
    if (describeCache.has(key)) return describeCache.get(key);
    let node = null;
    try {
      node = (await cdp.send("DOM.describeNode", { backendNodeId }, sid)).node;
    } catch {
      node = null;
    }
    describeCache.set(key, node);
    return node;
  }

  async function hrefOf(backendNodeId, sid) {
    const node = await describe(backendNodeId, sid);
    const attrs = node && node.attributes;
    if (Array.isArray(attrs)) {
      for (let i = 0; i + 1 < attrs.length; i += 2) {
        if (attrs[i] === "href") return attrs[i + 1];
      }
    }
    return undefined;
  }

  async function childFrameIdOf(backendNodeId, sid) {
    const node = await describe(backendNodeId, sid);
    if (node && node.frameId && frameSessions.has(node.frameId)) return node.frameId;
    return undefined;
  }

  async function buildFrame(frameId, frameIdForNodes, sid, stack) {
    if (!sid || stack.has(frameId)) return null;
    stack.add(frameId);
    try {
      let ax;
      try {
        ax = await cdp.send("Accessibility.getFullAXTree", { frameId }, sid);
      } catch {
        ax = null;
      }
      if (!ax || !Array.isArray(ax.nodes) || ax.nodes.length === 0) {
        ax = await cdp.send("Accessibility.getFullAXTree", {}, sid).catch(() => null);
      }
      if (!ax || !Array.isArray(ax.nodes) || ax.nodes.length === 0) return null;
      const nodes = ax.nodes;
      const byId = new Map(nodes.map((n) => [n.nodeId, n]));
      const rootAx = nodes.find((n) => n.parentId === undefined || n.parentId === null);
      if (!rootAx) return null;

      const convert = async (node) => {
        const role = mapRole(node.role && node.role.value);
        if (role === null) return [];
        const children = [];
        for (const childId of node.childIds || []) {
          const child = byId.get(childId);
          if (!child) continue;
          children.push(...(await convert(child)));
        }
        let childFrameRoot = null;
        if (role === "iframe" && node.backendDOMNodeId !== undefined) {
          const childFrameId = await childFrameIdOf(node.backendDOMNodeId, sid);
          if (childFrameId) {
            childFrameRoot = await buildFrame(
              childFrameId,
              childFrameId === mainFrameId ? undefined : childFrameId,
              frameSessions.get(childFrameId),
              stack,
            );
          }
        }
        const item = {
          role: node.ignored ? "container" : role,
          name: (node.name && node.name.value) || "",
          backendNodeId: node.backendDOMNodeId,
          ignored: Boolean(node.ignored),
          frameId: frameIdForNodes,
          interactive: INTERACTIVE_ROLES.has(role),
          children: childFrameRoot ? [childFrameRoot] : children,
        };
        if (!node.ignored && role === "link" && node.backendDOMNodeId !== undefined) {
          item.href = await hrefOf(node.backendDOMNodeId, sid);
        }
        return [item];
      };

      const converted = await convert(rootAx);
      const root = converted[0];
      if (!root) return null;
      if (frameId === mainFrameId) {
        root.role = "root";
        root.ignored = false;
        return root;
      }
      return { role: "root", name: "", ignored: false, children: root.children };
    } finally {
      stack.delete(frameId);
    }
  }

  const root = await buildFrame(mainFrameId, undefined, session, new Set());
  if (!root) throw snapshotError("accessibility tree produced no nodes");

  if (scope !== "only_within_viewport") await markOffscreen(cdp, session, root);
  if (options.includeStableLocator !== false) assignLocators(root);

  const renderOptions = {
    interactiveOnly: Boolean(options.interactiveOnly),
    includeStableLocator: options.includeStableLocator !== false,
    maxResultLength: Number(options.maxResultLength) || 0,
  };

  if (scope === "subtree") {
    const rootId = options.root;
    if (typeof rootId !== "number") {
      throw snapshotError("subtree scope requires a numeric root");
    }
    const matches = [];
    const find = (node) => {
      if (node.backendNodeId === rootId) matches.push(node);
      for (const child of node.children) find(child);
    };
    find(root);
    if (options.frameId !== undefined) {
      const inFrame = matches.filter((n) => n.frameId === options.frameId);
      if (inFrame.length === 1) {
        return renderAxTree([inFrame[0]], renderOptions);
      }
      if (inFrame.length > 1) throw snapshotError(`subtree root ${rootId} is ambiguous in frame ${options.frameId}`);
      throw snapshotError(`subtree root ${rootId} was not found`);
    }
    if (matches.length > 1) throw snapshotError(`subtree root ${rootId} is ambiguous across frames`);
    if (matches.length === 0) throw snapshotError(`subtree root ${rootId} was not found`);
    if (matches[0].frameId !== undefined) {
      throw snapshotError(`subtree root ${rootId} is ambiguous across frames`);
    }
    return renderAxTree([matches[0]], renderOptions);
  }

  let tree = root;
  if (scope === "only_within_viewport") {
    tree = await filterToViewport(cdp, session, root);
  }
  return renderAxTree([tree], renderOptions);
}
