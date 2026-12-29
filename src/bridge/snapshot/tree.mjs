export const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "checkbox",
  "radio",
  "combobox",
  "listbox",
  "option",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "slider",
  "spinbutton",
  "switch",
  "tab",
  "treeitem",
  "iframe",
]);

function isInteractive(node) {
  return node.interactive === true || INTERACTIVE_ROLES.has(node.role);
}

export function isRefNode(node) {
  return (
    !node.ignored &&
    node.role !== "root" &&
    node.role !== "text" &&
    node.role !== "container" &&
    node.backendNodeId !== undefined
  );
}

function renderLine(node, includeStableLocator) {
  if (node.role === "root") return "root";
  let line = node.role;
  if (node.name) line += ` ${JSON.stringify(node.name)}`;
  if (node.refId !== undefined) {
    line += ` [ref=${node.refId}`;
    if (includeStableLocator && node.loc) line += `, loc=${node.loc}`;
    if (node.href) line += `, url=${node.href}`;
    line += "]";
  }
  if (node.offscreen) line += " [offscreen: possibly hidden]";
  return line;
}

export function renderAxTree(nodes, options = {}) {
  const {
    interactiveOnly = false,
    includeStableLocator = true,
    maxResultLength = 0,
    startRefId = 1,
  } = options;

  function prepare(children) {
    const out = [];
    for (const raw of children || []) {
      if (!raw) continue;
      const kids = prepare(raw.children);
      if (raw.ignored) {
        out.push(...kids);
        continue;
      }
      const role = raw.role;
      const name = raw.name == null ? "" : String(raw.name);
      if (role === "text") {
        if (name.replace(/[\s\p{Cf}]/gu, "") === "") continue;
        if (interactiveOnly) continue;
        out.push({ role: "text", name, offscreen: raw.offscreen, children: [] });
        continue;
      }
      const node = {
        role,
        name,
        backendNodeId: raw.backendNodeId,
        frameId: raw.frameId,
        loc: raw.loc,
        href: raw.href,
        interactive: raw.interactive,
        offscreen: raw.offscreen,
        children: kids,
      };
      if (role === "container" && !node.name) {
        if (kids.length === 0) continue;
        if (kids.length === 1) {
          out.push(kids[0]);
          continue;
        }
        out.push(node);
        continue;
      }
      if (interactiveOnly && !isInteractive(node) && kids.length === 0 && role !== "root") continue;
      out.push(node);
    }
    return out;
  }

  const prepared = prepare(nodes);
  const lines = [];
  const refs = [];
  let nextRefId = startRefId;

  function walk(node, depth) {
    if (isRefNode(node)) {
      node.refId = nextRefId++;
      const ref = {
        refId: node.refId,
        backendNodeId: node.backendNodeId,
        role: node.role,
        name: node.name,
      };
      if (node.frameId) ref.frameId = node.frameId;
      if (includeStableLocator && node.loc) ref.loc = node.loc;
      refs.push(ref);
    }
    lines.push(`${"  ".repeat(depth)}${renderLine(node, includeStableLocator)}`);
    for (const child of node.children) walk(child, depth + 1);
  }

  for (const node of prepared) walk(node, 0);

  let content = lines.join("\n");
  if (maxResultLength > 0 && content.length > maxResultLength) {
    content = content.slice(0, maxResultLength);
  }
  return { content, refs };
}
