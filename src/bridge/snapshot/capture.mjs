import { INTERACTIVE_ROLES, renderAxTree } from "./tree.mjs";

const sessionCache = new Map();

const ROLE_MAP = new Map([
  ["RootWebArea", "root"],
  ["WebArea", "root"],
  ["StaticText", "text"],
  ["InLineTextBox", null],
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

async function ensureSession(cdp, targetId) {
  let sessionId = sessionCache.get(targetId);
  if (sessionId) return sessionId;
  const attached = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  sessionId = attached.sessionId;
  sessionCache.set(targetId, sessionId);
  return sessionId;
}

function mapRole(axRole) {
  if (!axRole) return "container";
  if (ROLE_MAP.has(axRole)) return ROLE_MAP.get(axRole);
  return axRole;
}

function axTreeToNodes(nodes, frameId) {
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const rootAx = nodes.find((n) => n.parentId === undefined || n.parentId === null);
  if (!rootAx) throw new Error("accessibility tree has no root");

  function convert(node) {
    const role = mapRole(node.role && node.role.value);
    if (role === null) return [];
    const children = [];
    for (const childId of node.childIds || []) {
      const child = byId.get(childId);
      if (!child) continue;
      children.push(...convert(child));
    }
    const item = {
      role: node.ignored ? "container" : role,
      name: (node.name && node.name.value) || "",
      backendNodeId: node.backendDOMNodeId,
      ignored: Boolean(node.ignored),
      interactive: INTERACTIVE_ROLES.has(role),
      children,
    };
    return [item];
  }

  const converted = convert(rootAx);
  const root = converted[0];
  if (!root) throw new Error("accessibility tree produced no nodes");
  root.role = "root";
  root.ignored = false;
  return root;
}

async function filterToViewport(cdp, session, root) {
  let viewport = null;
  try {
    const evaluated = await cdp.send(
      "Runtime.evaluate",
      {
        expression:
          "JSON.stringify({x: window.scrollX, y: window.scrollY, w: window.innerWidth, h: window.innerHeight})",
        returnByValue: true,
      },
      session,
    );
    viewport = JSON.parse(evaluated.result.value);
  } catch {
    return root;
  }
  if (!viewport || !(viewport.w > 0) || !(viewport.h > 0)) return root;

  await cdp.send("DOM.getDocument", { depth: 0 }, session).catch(() => {});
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
    if (node.role !== "text" && node.backendNodeId !== undefined) {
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

  function prune(node) {
    const children = node.children.map(prune).filter(Boolean);
    if (node.visible || node.role === "root" || children.length > 0) {
      node.children = children;
      return node;
    }
    return null;
  }
  return prune(root) || root;
}

export async function captureSnapshot({ cdp, targetId, options = {} }) {
  const scope = options.scope || "full_page";
  if (scope === "subtree" || options.root !== undefined) {
    const error = new Error("subtree scope not implemented");
    error.code = "EGO_SNAPSHOT_FAILED";
    throw error;
  }

  let session;
  try {
    session = await ensureSession(cdp, targetId);
  } catch (error) {
    const wrapped = new Error(`Target attach failed: ${error.message}`);
    wrapped.code = "EGO_WEB_CONTENTS_UNAVAILABLE";
    throw wrapped;
  }

  await cdp.send("Accessibility.enable", {}, session).catch(() => {});
  const { frameTree } = await cdp.send("Page.getFrameTree", {}, session);
  const mainFrameId = frameTree.frame.id;
  const { nodes } = await cdp.send("Accessibility.getFullAXTree", { frameId: mainFrameId }, session);

  let root = axTreeToNodes(nodes, undefined);
  if (scope === "only_within_viewport") {
    root = await filterToViewport(cdp, session, root);
  }

  return renderAxTree([root], {
    interactiveOnly: Boolean(options.interactiveOnly),
    includeStableLocator: options.includeStableLocator !== false,
    maxResultLength: Number(options.maxResultLength) || 0,
  });
}
