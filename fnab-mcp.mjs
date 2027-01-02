#!/usr/bin/env node
// fn-agent-browser MCP server (single file, Node >= 18, no dependencies).
//
// Exposes the fn-agent-browser bridge as MCP tools instead of arbitrary
// scripts, so MCP clients (Claude Code, Codex, Cursor, ...) can drive the NAS
// browser with a typed tool whitelist. The bridge protocol and `fnab_` token
// auth are reused as-is; this file only translates tools to SDK snippets and
// parses the result envelope back.
//
// stdio:  node fnab-mcp.mjs --stdio --remote <NAS>:18770 --token fnab_...
// http :  node fnab-mcp.mjs --http --port 18771 --host 127.0.0.1
//         (each request carries Authorization: Bearer fnab_...)
//
// Sensitive tools (evaluate/cdp/cookies/storage/route/viewport/pdf) are only
// registered with --allow-sensitive or FNAB_MCP_SENSITIVE=1.

import { readFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SERVER_NAME = "fn-agent-browser";
function readServerVersion() {
  if (process.env.FNAB_MCP_VERSION) return process.env.FNAB_MCP_VERSION;
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const rel of ["version.txt", "fpk/manifest"]) {
    try {
      const text = readFileSync(path.join(here, rel), "utf8");
      const match = text.match(/^version\s*=\s*(\S+)/m) || text.match(/^v?(\d+\.\d+\.\d+\S*)$/m);
      if (match) return match[1];
    } catch {
      // try next
    }
  }
  return "0.0.0";
}
const SERVER_VERSION = readServerVersion();
const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const MARKER = "__FNAB_MCP__";
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_HTTP_BODY = 8 * 1024 * 1024;
const MAX_PDF_BYTES = 5 * 1024 * 1024;
const MAX_LOG_ENTRIES = 200;
const IDLE_CLOSE_MS = 30_000;

const INSTRUCTIONS = [
  "fn-agent-browser drives a real Chrome on the NAS (persistent logins, NAS network location).",
  "Recommended flow: create_task_space -> goto -> snapshot -> act by ref/selector -> screenshot to verify.",
  "A task space (space) and a page label (page, default \"p1\") carry state between calls; reuse the same space name for one task.",
  "On EGO_TASK_SPACE_USER_IN_CONTROL, wait_for_agent_control. After hand-back, list_pages, confirm the intended label, and take a fresh snapshot before acting. Never blindly replay a submission.",
  "Screenshots come back as images; large text results are truncated (see truncated/totalLength).",
].join("\n");

// ---------------------------------------------------------------------------
// Script generation
// ---------------------------------------------------------------------------

function jsLiteral(value) {
  // JSON is valid JS; escape the two line separators JSON leaves raw so the
  // generated script is always parseable.
  return JSON.stringify(value)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

const PAGE_PROPS = {
  space: { type: "string", description: "Task space name (create_task_space or list_task_spaces)." },
  page: { type: "string", description: "Exact label from list_pages. A missing explicit label stops the operation. Omit for p1, then the first available page, or a new page if empty." },
};

function pageSchema(extra = {}, required = ["space"]) {
  return {
    type: "object",
    properties: { ...PAGE_PROPS, ...extra },
    required,
    additionalProperties: false,
  };
}

function pagePrelude() {
  return [
    "const __task = await useTaskSpace(__a.space);",
    "const __pages = await __task.pages();",
    "const __want = __a.page ?? 'p1';",
    "let __page = __pages.find((p) => p.label === __want);",
    "if (!__page && __a.page !== undefined) throw Object.assign(new Error('Page label not found. Call list_pages, confirm the intended page, then take a fresh snapshot.'), { code: 'EGO_PAGE_LABEL_NOT_FOUND' });",
    "if (!__page && __pages.length) __page = __pages[0];",
    "if (!__page) __page = await __task.newPage();",
    "const __label = __page.label;",
  ].join("\n");
}

/** Build the SDK script for a tool call. `args` are injected as data only. */
export function buildScript(tool, args) {
  const payload = jsLiteral(args || {});
  const lines = [`const __a = ${payload};`, "try {"];
  const body = [];
  if (tool.withPage) body.push(pagePrelude());
  body.push(tool.build(args || {}));
  body.push(
    `console.log(${JSON.stringify(MARKER)} + JSON.stringify({ ok: true, result: __r === undefined ? null : __r, page: typeof __label === "string" ? __label : undefined }));`,
  );
  for (const line of body.join("\n").split("\n")) lines.push(`  ${line}`);
  lines.push(
    "} catch (e) {",
    `  console.log(${JSON.stringify(MARKER)} + JSON.stringify({ ok: false, error: String((e && e.message) || e), errorCode: (e && (e.error_code || e.code)) || null }));`,
    "}",
  );
  return lines.join("\n");
}

/** Extract the last result envelope from a round's stdout. */
export function parseEnvelope(stdout) {
  if (typeof stdout !== "string" || !stdout) return null;
  const lines = stdout.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    const at = line.indexOf(MARKER);
    if (at < 0) continue;
    try {
      return JSON.parse(line.slice(at + MARKER.length));
    } catch {
      return null;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Tool table
// ---------------------------------------------------------------------------

function ok(text) {
  return { content: [{ type: "text", text }], isError: false };
}

function json(value) {
  return ok(JSON.stringify(value === undefined ? null : value, null, 2));
}

function capped(list, note) {
  if (!Array.isArray(list)) return list;
  if (list.length <= MAX_LOG_ENTRIES) return list;
  const trimmed = list.slice(-MAX_LOG_ENTRIES);
  trimmed.push({ truncated: true, totalLength: list.length, note });
  return trimmed;
}

function truncateText(text, maxLength) {
  const value = typeof text === "string" ? text : String(text == null ? "" : text);
  const limit = Number.isInteger(maxLength) && maxLength > 0 ? maxLength : 20000;
  if (value.length <= limit) return { text: value, truncated: false };
  return {
    text: `${value.slice(0, limit)}\n\n[truncated: ${value.length} characters total; pass a larger maxLength or a narrower scope]`,
    truncated: true,
    totalLength: value.length,
  };
}

export const TOOLS = [
  // ---- read-only -----------------------------------------------------------
  {
    name: "bridge_info",
    level: "read",
    description: "Describe the bridge this token talks to: app version, uptime, Chrome version, caller identity, space counts, remote port.",
    inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false },
    build: () => "const __r = await bridgeInfo();",
  },
  {
    name: "list_task_spaces",
    level: "read",
    description: "List the task spaces this token can see, with control state, recent tab titles, tab count and last activity.",
    inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false },
    build: () => "const __r = await listTaskSpaces();",
  },
  {
    name: "list_pages",
    level: "read",
    description: "List usable page labels and active flags without navigating or creating a page. After hand-back, confirm the intended label with snapshot before acting.",
    inputSchema: { type: "object", properties: { space: PAGE_PROPS.space }, required: ["space"], additionalProperties: false },
    build: () => "const __task = await useTaskSpace(__a.space);\nconst __r = (await __task.tabs()).filter(t => t.label).map(t => ({ page: t.label, active: t.active }));",
    render: json,
  },
  {
    name: "snapshot",
    level: "read",
    withPage: true,
    description: "Accessibility snapshot of the page with stable refs (use refs as click/fill targets). Truncated at maxLength characters.",
    inputSchema: pageSchema({
      maxLength: { type: "integer", minimum: 1, description: "Maximum characters to return (default 20000)." },
    }),
    build: () => "const __snap = await __page.snapshot();\nconst __r = { content: __snap && typeof __snap.content === \"string\" ? __snap.content : __snap, page: __label };",
    render: (result, args) => {
      const text = result && typeof result === "object" ? result.content : result;
      const cut = truncateText(text, args && args.maxLength);
      return ok(cut.text);
    },
  },
  {
    name: "readable_text",
    level: "read",
    withPage: true,
    description: "The page body's innerText with whitespace collapsed. Truncated at maxLength characters.",
    inputSchema: pageSchema({
      maxLength: { type: "integer", minimum: 1, description: "Maximum characters to return (default 20000)." },
    }),
    build: () => "const __r = await __page.readableText({ maxLength: __a.maxLength });",
    render: (result, args) => ok(truncateText(result, args && args.maxLength).text),
  },
  {
    name: "screenshot",
    level: "read",
    withPage: true,
    description: "Capture the page as a PNG image.",
    inputSchema: pageSchema({
      fullPage: { type: "boolean", description: "Capture the full scrollable page." },
      clip: {
        type: "object",
        description: "CSS-pixel clipping rectangle.",
        properties: { x: { type: "number" }, y: { type: "number" }, width: { type: "number" }, height: { type: "number" } },
        required: ["x", "y", "width", "height"],
        additionalProperties: false,
      },
    }),
    build: () => "const __shot = await __page.screenshot({ encoding: \"base64\", fullPage: __a.fullPage === true, ...(__a.clip ? { clip: __a.clip } : {}) });\nconst __r = typeof __shot === \"string\" ? __shot : (__shot && __shot.data) || \"\";",
    render: (result) => {
      const data = typeof result === "string" ? result : "";
      if (!data) return { content: [{ type: "text", text: "screenshot returned no image data" }], isError: true };
      return { content: [{ type: "image", data, mimeType: "image/png" }], isError: false };
    },
  },
  {
    name: "console_logs",
    level: "read",
    withPage: true,
    description: "Console messages captured on the page since the last call (up to 200 entries).",
    inputSchema: pageSchema({
      wait: { type: "integer", minimum: 0, description: "Milliseconds to wait for pending messages." },
      clear: { type: "boolean", description: "Clear the buffer after reading (default true)." },
    }),
    build: () => "const __r = await __page.consoleLogs({ wait: __a.wait, clear: __a.clear });",
    render: (result) => json(capped(result, "older console entries omitted")),
  },
  {
    name: "network_log",
    level: "read",
    withPage: true,
    description: "Network requests of the page since the last call (up to 200 entries).",
    inputSchema: pageSchema({
      wait: { type: "integer", minimum: 0, description: "Milliseconds to wait for pending requests." },
      clear: { type: "boolean", description: "Clear the buffer after reading (default true)." },
      filter: {
        description: "Filter: substring, RegExp source {source,flags}, or {url?,resourceType?,method?,status?}.",
        anyOf: [
          { type: "string" },
          { type: "object", properties: { source: { type: "string" }, flags: { type: "string" } }, required: ["source"] },
          {
            type: "object",
            properties: {
              url: { type: "string" },
              resourceType: { type: "string" },
              method: { type: "string" },
              status: { type: "integer" },
            },
          },
        ],
      },
    }),
    build: () => "const __f = __a.filter && typeof __a.filter === \"object\" && typeof __a.filter.source === \"string\" ? new RegExp(__a.filter.source, __a.filter.flags || \"\") : __a.filter;\nconst __r = await __page.networkLog({ wait: __a.wait, clear: __a.clear, filter: __f });",
    render: (result) => json(capped(result, "older network entries omitted")),
  },

  // ---- actions -------------------------------------------------------------
  {
    name: "create_task_space",
    level: "action",
    description: "Create a new task space (one space per task) and return its id and first page label.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Task space name, unique per caller." },
        profileId: { type: "string", description: "Browser profile id (remote tokens are bound to their own profile)." },
      },
      required: ["name"],
      additionalProperties: false,
    },
    build: () => "const __task = __a.profileId ? await createTaskSpace(__a.name, { profileId: __a.profileId }) : await createTaskSpace(__a.name);\nconst __pages = await __task.pages();\nconst __r = { id: __task.id, name: __task.name, pages: __pages.map((p) => p.label) };",
    render: (result) => json(result),
  },
  {
    name: "complete_task_space",
    level: "action",
    description: "Finish a task space. keep=true hands the page to the user; keep=false (default) closes the space and its tabs.",
    inputSchema: {
      type: "object",
      properties: {
        space: { type: "string", description: "Task space name or numeric id." },
        keep: { type: "boolean", description: "Keep the space for the user instead of closing it." },
      },
      required: ["space"],
      additionalProperties: false,
    },
    build: () => "const __r = await completeTaskSpace(__a.space, { keep: __a.keep === true });",
    render: (result) => json(result),
  },
  {
    name: "goto",
    level: "action",
    withPage: true,
    description: "Navigate the page and return the landing {url, title, status}.",
    inputSchema: pageSchema({
      url: { type: "string", description: "Absolute http(s) URL." },
    }, ["space", "url"]),
    build: () => "const __r = await __page.goto(__a.url);",
    render: (result) => json(result),
  },
  {
    name: "click",
    level: "action",
    withPage: true,
    description: "Click an element by snapshot ref or CSS selector.",
    inputSchema: pageSchema({
      target: { type: "string", description: "Snapshot ref (e.g. @12) or CSS selector." },
    }, ["space", "target"]),
    build: () => "const __r = await __page.click(__a.target);",
    render: () => ok("clicked"),
  },
  {
    name: "fill",
    level: "action",
    withPage: true,
    description: "Fill a field by snapshot ref or CSS selector; submit=true presses Enter afterwards.",
    inputSchema: pageSchema({
      target: { type: "string", description: "Snapshot ref or CSS selector." },
      text: { type: "string", description: "Text to type." },
      submit: { type: "boolean", description: "Press Enter after filling." },
    }, ["space", "target", "text"]),
    build: () => "const __r = await __page.fill(__a.target, __a.text);\nif (__a.submit === true) await __page.press(__a.target, \"Enter\");",
    render: () => ok("filled"),
  },
  {
    name: "go_back",
    level: "action",
    withPage: true,
    description: "Go back in page history.",
    inputSchema: pageSchema(),
    build: () => "const __r = await __page.goBack();",
    render: (result) => json(result),
  },
  {
    name: "go_forward",
    level: "action",
    withPage: true,
    description: "Go forward in page history.",
    inputSchema: pageSchema(),
    build: () => "const __r = await __page.goForward();",
    render: (result) => json(result),
  },
  {
    name: "accept_dialog",
    level: "action",
    withPage: true,
    description: "Accept the page's open JavaScript dialog (optionally with prompt text).",
    inputSchema: pageSchema({
      promptText: { type: "string", description: "Text for a prompt() dialog." },
    }),
    build: () => "const __r = await __page.acceptDialog(__a.promptText);",
    render: () => ok("dialog accepted"),
  },
  {
    name: "dismiss_dialog",
    level: "action",
    withPage: true,
    description: "Dismiss the page's open JavaScript dialog.",
    inputSchema: pageSchema(),
    build: () => "const __r = await __page.dismissDialog();",
    render: () => ok("dialog dismissed"),
  },
  {
    name: "wait_for_agent_control",
    level: "action",
    description: "Wait until the user hands control of the space back to the agent.",
    inputSchema: {
      type: "object",
      properties: {
        space: { type: "string", description: "Task space name or numeric id." },
        timeoutSec: { type: "integer", minimum: 1, maximum: 600, description: "Timeout in seconds (default 120)." },
      },
      required: ["space"],
      additionalProperties: false,
    },
    build: () => "const __r = await waitForAgentControl(__a.space, { interval: 1, timeout: __a.timeoutSec || 120 });",
    render: () => ok("agent control restored"),
  },

  {
    name: "set_user_agent",
    level: "action",
    withPage: true,
    description: "Switch this task space's User-Agent and device profile. Presets: default, desktop-chrome, desktop-safari, macos-chrome, linux-chrome, android-chrome, mobile, ios-safari, ipad-safari; or omit preset and pass a custom userAgent. Mobile/tablet presets also emulate viewport and touch by default; applyViewport=false skips that, reload=true reloads open pages.",
    inputSchema: pageSchema({
      preset: { type: "string", description: "Preset id, or \"custom\"." },
      userAgent: { type: "string", description: "Custom UA string when preset is \"custom\" or omitted." },
      acceptLanguage: { type: "string", description: "Accept-Language header." },
      platform: { type: "string", description: "navigator.platform override for custom UA." },
      applyViewport: { type: "boolean", description: "Apply the preset viewport + touch emulation (default true)." },
      reload: { type: "boolean", description: "Reload open pages after applying (default false)." },
      width: { type: "integer", minimum: 1, maximum: 8192, description: "Custom viewport width." },
      height: { type: "integer", minimum: 1, maximum: 8192, description: "Custom viewport height." },
      deviceScaleFactor: { type: "number", description: "Custom viewport deviceScaleFactor (<=8)." },
      mobile: { type: "boolean", description: "Custom viewport mobile flag." },
      touch: { type: "boolean", description: "Custom viewport touch flag." },
    }),
    build: () => "if (__a.preset && __a.preset !== \"custom\" && __a.userAgent) throw Object.assign(new Error(\"preset and userAgent cannot be combined\"), { error_code: \"EGO_INVALID_ARGUMENT\" });\nconst __preset = __a.preset || (__a.userAgent ? \"custom\" : \"\");\nif (!__preset) throw Object.assign(new Error(\"preset or userAgent is required\"), { error_code: \"EGO_INVALID_ARGUMENT\" });\nconst __r = await __page.setUserAgent(__preset, { userAgent: __a.userAgent, acceptLanguage: __a.acceptLanguage, platform: __a.platform, applyViewport: __a.applyViewport, reload: __a.reload, width: __a.width, height: __a.height, deviceScaleFactor: __a.deviceScaleFactor, mobile: __a.mobile, touch: __a.touch });",
    render: (result) => json(result),
  },
  {
    name: "get_user_agent",
    level: "read",
    withPage: true,
    description: "Show this task space's current User-Agent/device profile.",
    inputSchema: pageSchema(),
    build: () => "const __r = await __page.getUserAgent();",
    render: (result) => json(result),
  },
  {
    name: "reset_user_agent",
    level: "action",
    withPage: true,
    description: "Reset this task space to the browser default User-Agent and clear viewport/touch emulation.",
    inputSchema: pageSchema({
      reload: { type: "boolean", description: "Reload open pages after resetting (default false)." },
    }),
    build: () => "const __r = await __page.resetUserAgent({ reload: __a.reload });",
    render: (result) => json(result),
  },

  // ---- sensitive (only with --allow-sensitive) -----------------------------
  {
    name: "evaluate",
    level: "sensitive",
    withPage: true,
    description: "Run JavaScript in the page and return the JSON result.",
    inputSchema: pageSchema({
      expression: { type: "string", description: "Expression or function body evaluated in the page." },
    }, ["space", "expression"]),
    build: () => "const __r = await __page.evaluate(__a.expression);",
    render: (result) => json(result),
  },
  {
    name: "cdp",
    level: "sensitive",
    withPage: true,
    description: "Send a page-session CDP command (browser-level domains are refused by the bridge policy).",
    inputSchema: pageSchema({
      method: { type: "string" },
      params: { type: "object", additionalProperties: true },
    }, ["space", "method"]),
    build: () => "const __r = await __page.cdp(__a.method, __a.params || {});",
    render: (result) => json(result),
  },
  {
    name: "set_cookie",
    level: "sensitive",
    withPage: true,
    description: "Set a same-origin cookie visible to page JavaScript.",
    inputSchema: pageSchema({
      name: { type: "string" },
      value: { type: "string" },
      path: { type: "string" },
      maxAge: { type: "number" },
      secure: { type: "boolean" },
      sameSite: { type: "string", enum: ["Strict", "Lax", "None"] },
    }, ["space", "name", "value"]),
    build: () => "const __r = await __page.setCookie(__a.name, __a.value, { path: __a.path, maxAge: __a.maxAge, secure: __a.secure, sameSite: __a.sameSite });",
    render: () => ok("cookie set"),
  },
  {
    name: "clear_cookies",
    level: "sensitive",
    withPage: true,
    description: "Expire all same-origin cookies visible to page JavaScript.",
    inputSchema: pageSchema(),
    build: () => "const __r = await __page.clearCookies();",
    render: () => ok("cookies cleared"),
  },
  {
    name: "set_storage",
    level: "sensitive",
    withPage: true,
    description: "Write one localStorage (or sessionStorage with session=true) entry.",
    inputSchema: pageSchema({
      key: { type: "string" },
      value: { type: "string" },
      session: { type: "boolean" },
    }, ["space", "key", "value"]),
    build: () => "const __r = await __page.setStorage(__a.key, __a.value, { session: __a.session === true });",
    render: () => ok("storage written"),
  },
  {
    name: "clear_storage",
    level: "sensitive",
    withPage: true,
    description: "Clear localStorage (or sessionStorage with session=true) for the page origin.",
    inputSchema: pageSchema({ session: { type: "boolean" } }),
    build: () => "const __r = await __page.clearStorage({ session: __a.session === true });",
    render: () => ok("storage cleared"),
  },
  {
    name: "route",
    level: "sensitive",
    withPage: true,
    description: "Install a request rule for the page's space: abort, continue, or answer with {status, headers, contentType, body}.",
    inputSchema: pageSchema({
      pattern: {
        description: "URL substring, glob with *, or {source, flags}.",
        anyOf: [
          { type: "string" },
          { type: "object", properties: { source: { type: "string" }, flags: { type: "string" } }, required: ["source"] },
        ],
      },
      action: {
        description: "\"abort\", \"continue\", or a response object.",
        anyOf: [
          { type: "string", enum: ["abort", "continue"] },
          {
            type: "object",
            properties: {
              status: { type: "integer" },
              headers: { type: "object", additionalProperties: { type: "string" } },
              contentType: { type: "string" },
              body: { type: "string" },
            },
          },
        ],
      },
    }, ["space", "pattern", "action"]),
    build: () => "const __p = __a.pattern && typeof __a.pattern === \"object\" ? new RegExp(__a.pattern.source, __a.pattern.flags || \"\") : __a.pattern;\nconst __r = await __page.route(__p, __a.action);",
    render: (result) => json(result),
  },
  {
    name: "unroute",
    level: "sensitive",
    withPage: true,
    description: "Remove one route rule (pattern) or all rules when no pattern is given.",
    inputSchema: pageSchema({
      pattern: {
        anyOf: [
          { type: "string" },
          { type: "object", properties: { source: { type: "string" }, flags: { type: "string" } }, required: ["source"] },
        ],
      },
    }),
    build: () => "const __p = __a.pattern && typeof __a.pattern === \"object\" ? new RegExp(__a.pattern.source, __a.pattern.flags || \"\") : __a.pattern;\nconst __r = await __page.unroute(__p);",
    render: (result) => json(result),
  },
  {
    name: "pdf",
    level: "sensitive",
    withPage: true,
    description: "Print the page to PDF and return it as an embedded resource (max 5 MB).",
    inputSchema: pageSchema({
      landscape: { type: "boolean" },
      printBackground: { type: "boolean" },
      scale: { type: "number" },
    }),
    build: () => "const __r = await __page.pdf({ encoding: \"base64\", landscape: __a.landscape === true, printBackground: __a.printBackground === true, ...(__a.scale !== undefined ? { scale: __a.scale } : {}) });",
    render: (result) => {
      const blob = typeof result === "string" ? result : "";
      const bytes = Math.floor((blob.length * 3) / 4);
      if (!blob) return { content: [{ type: "text", text: "pdf returned no data" }], isError: true };
      if (bytes > MAX_PDF_BYTES) {
        return {
          content: [{ type: "text", text: `pdf is ${Math.round(bytes / 1024)} KB, above the 5 MB MCP limit; use the Skill/CLI path with page.pdf({ path }) to write it on the NAS` }],
          isError: true,
        };
      }
      return {
        content: [{ type: "resource", resource: { uri: `fnab://pdf/${Date.now()}.pdf`, mimeType: "application/pdf", blob } }],
        isError: false,
      };
    },
  },
  {
    name: "set_viewport",
    level: "sensitive",
    withPage: true,
    description: "Emulate a device viewport on the page.",
    inputSchema: pageSchema({
      width: { type: "integer", minimum: 1 },
      height: { type: "integer", minimum: 1 },
      deviceScaleFactor: { type: "number" },
      mobile: { type: "boolean" },
    }, ["space", "width", "height"]),
    build: () => "const __r = await __page.setViewport({ width: __a.width, height: __a.height, deviceScaleFactor: __a.deviceScaleFactor, mobile: __a.mobile });",
    render: () => ok("viewport set"),
  },
  {
    name: "reset_viewport",
    level: "sensitive",
    withPage: true,
    description: "Reset the page viewport to the browser default.",
    inputSchema: pageSchema(),
    build: () => "const __r = await __page.resetViewport();",
    render: () => ok("viewport reset"),
  },
];

const TOOL_BY_NAME = new Map(TOOLS.map((tool) => [tool.name, tool]));

function visibleTools({ sensitive = false } = {}) {
  return TOOLS.filter((tool) => sensitive || tool.level !== "sensitive");
}

// ---------------------------------------------------------------------------
// Bridge client (NDJSON over TCP, one connection per token, runs serialized)
// ---------------------------------------------------------------------------

export class BridgeClient {
  constructor({ host, port, token, connectTimeoutMs = 10_000 }) {
    this.host = host;
    this.port = port;
    this.token = token;
    this.connectTimeoutMs = connectTimeoutMs;
    this.socket = null;
    this.connected = false;
    this.chain = Promise.resolve();
    this.pending = null;
    this.idleTimer = null;
  }

  ensureAuth() {
    return this.#connect();
  }

  /**
   * M4: re-validate a pooled connection's token. Sends a fresh `auth` message
   * over the existing socket; the bridge re-verifies the token and answers
   * `authed` or `fatal`. A token revoked while the connection sat idle in the
   * 30s pool window is therefore rejected on the very next HTTP request
   * (including initialize / tools/list, which never reach a round).
   */
  verify(timeoutMs = 5000) {
    const next = this.chain.then(() => this.#reauth(timeoutMs));
    this.chain = next.catch(() => {});
    return next;
  }

  async #reauth(timeoutMs) {
    const wasConnected = !!(this.socket && this.connected);
    await this.#connect();
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (!wasConnected) {
      // a fresh #connect() just authenticated with the bridge; no need to
      // send a second auth message in the same round-trip.
      if (this.socket && this.connected) {
        this.idleTimer = setTimeout(() => this.close(), IDLE_CLOSE_MS);
        this.idleTimer.unref?.();
      }
      return;
    }
    const socket = this.socket;
    return await new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.pending = null;
        if (error) reject(error);
        else resolve();
      };
      const timer = setTimeout(() => {
        // timeout must drop the socket: a late `authed` must not leak into
        // the next request on this pooled connection.
        this.close();
        finish(Object.assign(new Error("bridge re-auth timed out"), { code: "FNAB_MCP_TIMEOUT" }));
      }, timeoutMs);
      timer.unref?.();
      this.pending = (msg) => {
        if (msg.type === "authed") {
          finish();
        } else if (msg.type === "fatal") {
          const auth = /invalid or revoked token|authentication required/i.test(msg.message || "");
          this.close();
          finish(Object.assign(new Error(msg.message || "bridge error"), { code: auth ? "FNAB_MCP_UNAUTHORIZED" : "FNAB_MCP_BRIDGE_ERROR" }));
        } else if (msg.type === "close") {
          finish(Object.assign(new Error("bridge closed the connection"), { code: "FNAB_MCP_BRIDGE_ERROR" }));
        }
      };
      socket.write(`${JSON.stringify({ type: "auth", token: this.token, client: "mcp" })}\n`);
    }).finally(() => {
      if (this.socket && this.connected) {
        this.idleTimer = setTimeout(() => this.close(), IDLE_CLOSE_MS);
        this.idleTimer.unref?.();
      }
    });
  }

  async #connect() {
    if (this.socket && this.connected) return;
    await new Promise((resolve, reject) => {
      const socket = net.createConnection({ host: this.host, port: this.port });
      this.socket = socket;
      socket.setEncoding("utf8");
      let buffer = "";
      let settled = false;
      const finish = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) {
          try { socket.destroy(); } catch { /* ignore */ }
          reject(error);
        } else {
          resolve();
        }
      };
      const timer = setTimeout(() => finish(Object.assign(new Error("bridge did not answer within 10s"), { code: "FNAB_MCP_TIMEOUT" })), this.connectTimeoutMs);
      socket.on("connect", () => {
        socket.write(`${JSON.stringify({ type: "auth", token: this.token, client: "mcp" })}\n`);
      });
      socket.on("data", (chunk) => {
        if (this.socket !== socket) return;
        buffer += chunk;
        let index;
        while ((index = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, index).trim();
          buffer = buffer.slice(index + 1);
          if (!line) continue;
          let msg;
          try { msg = JSON.parse(line); } catch { continue; }
          if (msg.type === "authed") {
            if (!this.connected) {
              this.connected = true;
              finish();
            } else if (this.pending) {
              this.pending(msg);
            }
          } else if (msg.type === "fatal" && !this.connected) {
            const auth = /invalid or revoked token|authentication required/i.test(msg.message || "");
            finish(Object.assign(new Error(msg.message || "bridge refused the connection"), { code: auth ? "FNAB_MCP_UNAUTHORIZED" : "FNAB_MCP_BRIDGE_ERROR" }));
          } else if (this.pending) {
            this.pending(msg);
          }
        }
      });
      socket.on("error", (error) => {
        if (this.socket === socket) this.connected = false;
        finish(Object.assign(new Error(`bridge connection failed: ${error.message}`), { code: "FNAB_MCP_BRIDGE_ERROR" }));
      });
      socket.on("close", () => {
        finish(Object.assign(new Error("bridge connection closed"), { code: "FNAB_MCP_BRIDGE_ERROR" }));
        if (this.socket !== socket) return;
        this.connected = false;
        this.socket = null;
        if (this.pending) {
          const notify = this.pending;
          this.pending = null;
          notify({ type: "close" });
        }
      });
    });
  }

  async #run(script, timeoutMs) {
    await this.#connect();
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const socket = this.socket;
    return new Promise((resolve, reject) => {
      let stdout = "";
      let stderr = "";
      let settled = false;
      const finish = (result, error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.pending = null;
        if (error) reject(error);
        else resolve(result);
      };
      const timer = setTimeout(() => {
        try { socket.destroy(); } catch { /* ignore */ }
        this.connected = false;
        this.socket = null;
        finish(null, Object.assign(new Error(`tool call timed out after ${timeoutMs}ms`), { code: "FNAB_MCP_TIMEOUT" }));
      }, timeoutMs);
      this.pending = (msg) => {
        if (msg.type === "out") {
          if (msg.stream === "stderr") stderr += msg.chunk || "";
          else stdout += msg.chunk || "";
        } else if (msg.type === "done") {
          finish({ code: msg.code || 0, stdout, stderr, failure: msg.failure || null });
        } else if (msg.type === "fatal") {
          const auth = /invalid or revoked token|authentication required/i.test(msg.message || "");
          finish(null, Object.assign(new Error(msg.message || "bridge error"), { code: auth ? "FNAB_MCP_UNAUTHORIZED" : "FNAB_MCP_BRIDGE_ERROR" }));
        } else if (msg.type === "close") {
          finish(null, Object.assign(new Error("bridge closed the connection during the call"), { code: "FNAB_MCP_BRIDGE_ERROR" }));
        }
      };
      socket.write(`${JSON.stringify({ type: "run", sdkPath: null, script })}\n`);
    }).finally(() => {
      if (this.socket) {
        this.idleTimer = setTimeout(() => this.close(), IDLE_CLOSE_MS);
        this.idleTimer.unref?.();
      }
    });
  }

  run(script, timeoutMs = DEFAULT_TIMEOUT_MS) {
    const next = this.chain.then(() => this.#run(script, timeoutMs));
    this.chain = next.catch(() => {});
    return next;
  }

  close() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const socket = this.socket;
    this.socket = null;
    this.connected = false;
    if (socket) {
      // The old socket's close handler must not settle a subsequent call.
      const notify = this.pending;
      if (notify) queueMicrotask(() => { if (this.pending === notify) notify({ type: "close" }); });
      try { socket.destroy(); } catch { /* ignore */ }
    }
  }
}

const POOL_MAX = 64;
const POOL_TTL_MS = 10 * 60 * 1000;

function poolFor({ host, port }) {
  const pool = new Map(); // token -> { client, lastUsed }
  function sweep() {
    const now = Date.now();
    for (const [token, entry] of pool) {
      if (now - entry.lastUsed > POOL_TTL_MS) {
        entry.client.close();
        pool.delete(token);
      }
    }
    while (pool.size > POOL_MAX) {
      const oldest = pool.keys().next().value;
      const entry = pool.get(oldest);
      try { entry.client.close(); } catch { /* ignore */ }
      pool.delete(oldest);
    }
  }
  return {
    get(token) {
      sweep();
      let entry = pool.get(token);
      if (!entry) {
        entry = { client: new BridgeClient({ host, port, token }), lastUsed: Date.now() };
        pool.set(token, entry);
      }
      entry.lastUsed = Date.now();
      return entry.client;
    },
    delete(token, client = null) {
      const entry = pool.get(token);
      if (!entry || (client && entry.client !== client)) return;
      try { entry.client.close(); } catch { /* ignore */ }
      pool.delete(token);
    },
    close() {
      for (const entry of pool.values()) entry.client.close();
      pool.clear();
    },
  };
}

// ---------------------------------------------------------------------------
// Tool execution
// ---------------------------------------------------------------------------

const DEFAULT_TOOL_TIMEOUT_MS = 60_000;

export function toolTimeoutMs(tool, args) {
  if (tool.name === "wait_for_agent_control") {
    const seconds = Number.isInteger(args && args.timeoutSec) ? args.timeoutSec : 120;
    return Math.min(Math.max(seconds, 1), 600) * 1000 + 5_000;
  }
  return DEFAULT_TOOL_TIMEOUT_MS;
}

function typeOk(value, type) {
  if (type === "string") return typeof value === "string";
  if (type === "boolean") return typeof value === "boolean";
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  if (type === "integer") return Number.isInteger(value);
  if (type === "object") return value !== null && typeof value === "object" && !Array.isArray(value);
  if (type === "array") return Array.isArray(value);
  return true;
}

function validateSchemaValue(schema, value, prefix) {
  const at = (key) => (prefix ? `${prefix}.${key}` : key);
  if (!schema || typeof schema !== "object") return null;
  // M4: anyOf — the value must satisfy at least one branch.
  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    let matched = false;
    for (const branch of schema.anyOf) {
      if (!validateSchemaValue(branch, value, prefix)) {
        matched = true;
        break;
      }
    }
    if (!matched) return `argument ${prefix || "value"} does not match any allowed form`;
  }
  if (schema.type && !typeOk(value, schema.type)) {
    return `argument ${prefix || "value"} must be of type ${schema.type}`;
  }
  if (schema.enum && !schema.enum.includes(value)) {
    return `argument ${prefix || "value"} must be one of: ${schema.enum.join(", ")}`;
  }
  if (schema.minimum !== undefined && typeof value === "number" && value < schema.minimum) {
    return `argument ${prefix || "value"} must be >= ${schema.minimum}`;
  }
  if (schema.maximum !== undefined && typeof value === "number" && value > schema.maximum) {
    return `argument ${prefix || "value"} must be <= ${schema.maximum}`;
  }
  if (schema.items && Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) {
      const err = validateSchemaValue(schema.items, value[index], `${prefix || "value"}[${index}]`);
      if (err) return err;
    }
  }
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const props = schema.properties || {};
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.prototype.hasOwnProperty.call(props, key)) {
          return `unknown argument: ${at(key)}`;
        }
      }
    }
    for (const key of schema.required || []) {
      if (value[key] === undefined || value[key] === null) {
        return `missing required argument: ${at(key)}`;
      }
    }
    for (const [key, prop] of Object.entries(props)) {
      const given = value[key];
      if (given === undefined || given === null) continue;
      const err = validateSchemaValue(prop, given, at(key));
      if (err) return err;
    }
  }
  return null;
}

/** Validate arguments against the tool's JSON schema subset (required, types, anyOf, nested). */
export function validateArgs(tool, args) {
  const schema = tool.inputSchema || {};
  const value = args && typeof args === "object" ? args : {};
  return validateSchemaValue(schema, value, "");
}

export async function callTool({ tool, args, client, sensitive }) {
  if (!tool) {
    return { content: [{ type: "text", text: "Unknown tool" }], isError: true };
  }
  if (tool.level === "sensitive" && !sensitive) {
    return { content: [{ type: "text", text: "Sensitive tools are disabled on this server (start it with --allow-sensitive)." }], isError: true };
  }
  const invalid = validateArgs(tool, args || {});
  if (invalid) {
    return {
      content: [{ type: "text", text: JSON.stringify({ errorCode: "EGO_INVALID_ARGUMENT", message: invalid }) }],
      isError: true,
    };
  }
  const script = buildScript(tool, args || {});
  let round;
  try {
    round = await client.run(script, toolTimeoutMs(tool, args || {}));
  } catch (error) {
    return {
      content: [{ type: "text", text: JSON.stringify({ errorCode: error.code || "FNAB_MCP_BRIDGE_ERROR", message: String(error.message || error) }) }],
      isError: true,
    };
  }
  const envelope = parseEnvelope(round.stdout);
  if (!envelope) {
    const failure = round.failure || {};
    const diagnostics = [round.stderr, round.stdout].filter(Boolean).join("\n").trim().slice(-2000);
    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          errorCode: failure.errorCode || "FNAB_MCP_NO_RESULT",
          message: failure.message || "the tool did not return a result",
          ...(diagnostics ? { diagnostics } : {}),
        }),
      }],
      isError: true,
    };
  }
  // stderr carries bridge notices (e.g. "[fn-agent-browser] ... user took
  // control ...") and tool-side warnings; surface them alongside the result.
  const notice = typeof round.stderr === "string" ? round.stderr.trim() : "";
  const wantedPage = args && typeof args.page === "string" && args.page ? args.page : "p1";
  const pageNote = tool.withPage && envelope.page && envelope.page !== wantedPage
    ? `[page] requested page label ${JSON.stringify(wantedPage)} does not exist; using page ${JSON.stringify(envelope.page)}`
    : "";
  const extraText = [notice, pageNote].filter(Boolean).join("\n");
  const withNotice = (result) => {
    if (!extraText) return result;
    const content = Array.isArray(result.content) ? result.content.slice() : [];
    content.push({ type: "text", text: extraText.slice(0, 2000) });
    return { ...result, content };
  };
  if (!envelope.ok) {
    return withNotice({
      content: [{ type: "text", text: JSON.stringify({
        errorCode: envelope.errorCode || "EGO_OPERATION_FAILED", message: envelope.error,
        ...(envelope.errorCode === "EGO_TASK_SPACE_USER_IN_CONTROL" ? {
          nextSteps: ["wait_for_agent_control", "list_pages", "snapshot"],
        } : {}),
      }) }],
      isError: true,
    });
  }
  try {
    return withNotice(tool.render ? tool.render(envelope.result, args || {}, envelope) : ok(JSON.stringify(envelope.result)));
  } catch (error) {
    return withNotice({ content: [{ type: "text", text: `failed to render result: ${(error && error.message) || error}` }], isError: true });
  }
}

// ---------------------------------------------------------------------------
// JSON-RPC / MCP dispatch
// ---------------------------------------------------------------------------

function rpcError(id, code, message) {
  return { jsonrpc: "2.0", id: id === undefined ? null : id, error: { code, message } };
}

function rpcResult(id, result) {
  return { jsonrpc: "2.0", id: id === undefined ? null : id, result };
}

function negotiateVersion(requested) {
  if (typeof requested === "string" && PROTOCOL_VERSIONS.includes(requested)) return requested;
  return PROTOCOL_VERSIONS[0];
}

/**
 * Handle one JSON-RPC message. Returns a response object, or null for
 * notifications. `getClient(token)` supplies a bridge client for tool calls.
 */
export async function handleRpc(message, { sensitive = false, getClient, serverInfo = {} } = {}) {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return rpcError(null, -32600, "Invalid Request");
  }
  const { id, method, params } = message;
  const isNotification = id === undefined || id === null;
  if (typeof method !== "string") return isNotification ? null : rpcError(id, -32600, "Invalid Request");

  if (isNotification) {
    // notifications/initialized, notifications/cancelled: nothing to do.
    return null;
  }

  switch (method) {
    case "initialize":
      return rpcResult(id, {
        protocolVersion: negotiateVersion(params && params.protocolVersion),
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version: serverInfo.version || SERVER_VERSION },
        instructions: INSTRUCTIONS,
      });
    case "ping":
      return rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, {
        tools: visibleTools({ sensitive }).map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
        })),
      });
    case "tools/call": {
      const name = params && params.name;
      const args = (params && params.arguments) || {};
      const tool = TOOL_BY_NAME.get(name);
      if (!tool) return rpcError(id, -32602, `Unknown tool: ${String(name)}`);
      if (tool.level === "sensitive" && !sensitive) {
        return rpcResult(id, { content: [{ type: "text", text: "Sensitive tools are disabled on this server." }], isError: true });
      }
      let client;
      try {
        client = await getClient();
      } catch (error) {
        return rpcResult(id, {
          content: [{ type: "text", text: JSON.stringify({ errorCode: error.code || "FNAB_MCP_BRIDGE_ERROR", message: String(error.message || error) }) }],
          isError: true,
        });
      }
      return rpcResult(id, await callTool({ tool, args, client, sensitive }));
    }
    default:
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

// ---------------------------------------------------------------------------
// Transports
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const options = {
    mode: "",
    host: "127.0.0.1",
    port: 18771,
    remote: process.env.FNAB_REMOTE || "127.0.0.1:18770",
    token: process.env.FNAB_TOKEN || "",
    sensitive: process.env.FNAB_MCP_SENSITIVE === "1",
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--stdio") options.mode = "stdio";
    else if (arg === "--http") options.mode = "http";
    else if (arg === "--host" && i + 1 < argv.length) options.host = argv[++i];
    else if (arg === "--port" && i + 1 < argv.length) options.port = Number(argv[++i]);
    else if (arg === "--remote" && i + 1 < argv.length) options.remote = argv[++i];
    else if (arg === "--token" && i + 1 < argv.length) options.token = argv[++i];
    else if (arg === "--allow-sensitive") options.sensitive = true;
    else if (arg === "--help" || arg === "-h") options.mode = "help";
    else if (arg === "--version") options.mode = "version";
    else {
      process.stderr.write(`unknown argument: ${arg}\n`);
      options.mode = "help";
    }
  }
  return options;
}

function remoteHostPort(remote) {
  const index = String(remote).lastIndexOf(":");
  if (index <= 0) return null;
  const host = String(remote).slice(0, index).replace(/^\[|\]$/g, "");
  const port = Number(String(remote).slice(index + 1));
  if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { host, port };
}

async function runStdio(options) {
  const target = remoteHostPort(options.remote);
  if (!target || !options.token) {
    process.stderr.write("stdio mode needs --remote host:port and --token (or FNAB_REMOTE / FNAB_TOKEN)\n");
    process.exit(2);
  }
  const pool = poolFor(target);
  const getClient = () => {
    const client = pool.get(options.token);
    return Promise.resolve(client);
  };
  let buffer = "";
  process.stdin.setEncoding("utf8");
  const write = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
  for await (const chunk of process.stdin) {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        write(rpcError(null, -32700, "Parse error"));
        continue;
      }
      if (Array.isArray(message)) {
        const responses = [];
        for (const item of message) {
          const response = await handleRpc(item, { sensitive: options.sensitive, getClient });
          if (response) responses.push(response);
        }
        if (responses.length) write(responses);
      } else {
        const response = await handleRpc(message, { sensitive: options.sensitive, getClient });
        if (response) write(response);
      }
    }
  }
  pool.close();
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_HTTP_BODY) {
        reject(Object.assign(new Error("request body too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // non-browser clients omit Origin
  try {
    const originUrl = new URL(origin);
    // Z7: compare scheme + host + port, not just the host name.
    const hostHeader = String(req.headers.host || "");
    const expected = new URL(`${req.socket && req.socket.encrypted ? "https" : "http"}://${hostHeader}`);
    return (
      originUrl.protocol === expected.protocol &&
      originUrl.hostname === expected.hostname &&
      (originUrl.port || (originUrl.protocol === "https:" ? "443" : "80")) ===
        (expected.port || (expected.protocol === "https:" ? "443" : "80"))
    );
  } catch {
    return false;
  }
}

async function runHttp(options) {
  // Z12: when the bridge started us, exit if it disappears so a crashed bridge
  // cannot leave an orphan MCP server holding the port with stale code.
  const parentPid = Number(process.env.FNAB_MCP_PARENT_PID || 0);
  if (Number.isInteger(parentPid) && parentPid > 0) {
    const watchdog = setInterval(() => {
      try {
        process.kill(parentPid, 0);
      } catch {
        process.stderr.write("[fnab-mcp] parent bridge is gone; exiting\n");
        process.exit(0);
      }
    }, 2000);
    watchdog.unref?.();
  }
  const target = remoteHostPort(options.remote);
  if (!target) {
    process.stderr.write(`invalid --remote: ${options.remote}\n`);
    process.exit(2);
  }
  const pool = poolFor(target);
  const server = http.createServer(async (req, res) => {
    const send = (status, body, headers = {}) => {
      const text = JSON.stringify(body);
      res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": Buffer.byteLength(text),
        "Cache-Control": "no-store",
        ...headers,
      });
      res.end(text);
    };
    if (req.method === "OPTIONS") {
      // Only echo the origin back when it is actually allowed; an arbitrary
      // origin gets a bare 204 without CORS permission.
      const headers = {
        "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept",
        "Access-Control-Allow-Methods": "POST, GET, DELETE, OPTIONS",
        "Access-Control-Max-Age": "600",
      };
      if (sameOrigin(req)) headers["Access-Control-Allow-Origin"] = req.headers.origin || "*";
      res.writeHead(204, headers);
      res.end();
      return;
    }
    // M4: match on the pathname only, so /health?check=1 and /mcp?x=1 work.
    let pathname = "";
    try {
      pathname = new URL(req.url || "/", "http://localhost").pathname;
    } catch {
      pathname = "";
    }
    if (req.method === "GET" && pathname === "/health") {
      return send(200, { ok: true, server: SERVER_NAME, version: SERVER_VERSION });
    }
    if (pathname !== "/mcp") return send(404, { error: "not found" });
    if (!sameOrigin(req)) return send(403, { error: "origin not allowed" });
    if (req.method === "DELETE") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "POST, DELETE, OPTIONS" });
      res.end();
      return;
    }
    const auth = String(req.headers.authorization || "");
    const match = /^Bearer\s+(\S+)$/i.exec(auth);
    if (!match) return send(401, rpcError(null, -32001, "missing bearer token"), { "WWW-Authenticate": "Bearer" });
    const token = match[1];
    let body;
    try {
      body = await readBody(req);
    } catch (error) {
      return send(error.status || 400, rpcError(null, -32700, String(error.message || error)));
    }
    let message;
    try {
      message = JSON.parse(body || "{}");
    } catch {
      return send(400, rpcError(null, -32700, "Parse error"));
    }
    // A1: authenticate before dispatching any method (initialize / tools/list
    // included), so a wrong or revoked token always gets 401.
    const client = pool.get(token);
    try {
      // M4: verify() re-auths/re-pings a pooled connection too, so a token
      // revoked during the 30s idle window is rejected on every method.
      await client.verify();
    } catch (error) {
      if (error && error.code === "FNAB_MCP_UNAUTHORIZED") {
        pool.delete(token, client);
        return send(401, rpcError(null, -32001, "invalid or revoked token"), { "WWW-Authenticate": "Bearer" });
      }
      return send(503, rpcError(null, -32603, String((error && error.message) || error)));
    }
    const getClient = () => Promise.resolve(client);
    const context = { sensitive: options.sensitive, getClient };
    try {
      if (Array.isArray(message)) {
        const responses = [];
        for (const item of message) {
          const response = await handleRpc(item, context);
          if (response) responses.push(response);
        }
        return send(200, responses);
      }
      const response = await handleRpc(message, context);
      if (!response) {
        res.writeHead(202);
        res.end();
        return;
      }
      // Surface an invalid token as 401 instead of an empty tool result.
      const text = response.result && Array.isArray(response.result.content) ? response.result.content.map((c) => c.text || "").join("\n") : "";
      if (response.result && response.result.isError && text.includes("FNAB_MCP_UNAUTHORIZED")) {
        pool.delete(token, client);
        return send(401, rpcError(response.id, -32001, "invalid or revoked token"), { "WWW-Authenticate": "Bearer" });
      }
      return send(200, response);
    } catch (error) {
      return send(500, rpcError(null, -32603, String((error && error.message) || error)));
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", (error) => {
      if (process.connected) process.send({ type: "listenError", message: error.message });
      reject(error);
    });
    server.listen(options.port, options.host, resolve);
  });
  if (process.connected) process.send({ type: "listening" });
  process.stderr.write(`[fnab-mcp] listening on http://${options.host}:${options.port}/mcp -> ${target.host}:${target.port}${options.sensitive ? " (sensitive tools on)" : ""}\n`);
  const shutdown = () => {
    pool.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

function usage() {
  process.stderr.write(
    [
      "fn-agent-browser MCP server",
      "",
      "  node fnab-mcp.mjs --stdio --remote <NAS>:18770 --token fnab_...",
      "  node fnab-mcp.mjs --http --port 18771 --host 127.0.0.1 [--allow-sensitive]",
      "",
      "Options:",
      "  --stdio             JSON-RPC over stdin/stdout (one message per line)",
      "  --http              Streamable HTTP: POST /mcp, Authorization: Bearer fnab_...",
      "  --host <addr>       HTTP bind address (default 127.0.0.1)",
      "  --port <n>          HTTP port (default 18771)",
      "  --remote host:port  Bridge address (default 127.0.0.1:18770, env FNAB_REMOTE)",
      "  --token <token>     Bridge token for stdio mode (env FNAB_TOKEN)",
      "  --allow-sensitive   Register evaluate/cdp/cookie/storage/route/viewport/pdf tools",
      "",
    ].join("\n"),
  );
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.mode === "help" || !options.mode) {
    usage();
    process.exit(options.mode === "help" ? 0 : 2);
  }
  if (options.mode === "version") {
    process.stdout.write(`${SERVER_VERSION}\n`);
    return;
  }
  if (!Number.isInteger(options.port) || options.port <= 0 || options.port > 65535) {
    process.stderr.write("invalid --port\n");
    process.exit(2);
  }
  if (options.mode === "stdio") await runStdio(options);
  else await runHttp(options);
}

const invokedDirectly = (() => {
  try {
    return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  main().catch((error) => {
    process.stderr.write(`${(error && error.stack) || String(error)}\n`);
    process.exit(1);
  });
}
