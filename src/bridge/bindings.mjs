import path from "node:path";
import { lstatSync, realpathSync } from "node:fs";
import { controlStateOf, createSpace } from "./state.mjs";
import { isSensitiveUrl, safeRestoreUrl } from "../shared/safety.mjs";
import { BLOCKED_URL_PATTERNS, fetchPatterns, isBlockedScheme, isBlockedUrl, isBlockedUrlResolved } from "./netpolicy.mjs";
import { captureSnapshot, resetSnapshotSessions } from "./snapshot/capture.mjs";
import { localIso } from "../shared/time.mjs";
import { buildUaConfig, DEFAULT_UA_PROFILE, isCustomUaProfile, isKnownUaProfile, uaConfigSummary, uaOverrideParams, uaPresetList } from "../shared/ua.mjs";

const GATED_METHODS = new Set([
  "listTabs",
  "createTab",
  "snapshot",
  "closeTaskSpace",
  "completeTaskSpace",
  "setAgentTaskState",
  "animationHighlightMouseToPosition",
  "sendCDPMessage",
  // Z16: a manual takeover must also freeze route changes and re-handoff.
  "setRoute",
  "clearRoutes",
  "handOffTaskSpace",
  "setUserAgent",
  "resetUserAgent",
]);

const TASK_SCOPED = new Set([
  "setRoute",
  "clearRoutes",
  "listTabs",
  "createTab",
  "snapshot",
  "closeTaskSpace",
  "completeTaskSpace",
  "handOffTaskSpace",
  "takeOverTaskSpace",
  "setAgentTaskState",
  "animationHighlightMouseToPosition",
  "sendCDPMessage",
  "setUserAgent",
  "getUserAgent",
  "resetUserAgent",
]);

const BROWSER_LEVEL_ALLOWED = new Set([
  "Target.getTargets",
  "Target.setDiscoverTargets",
  "Target.attachToTarget",
  "Target.detachFromTarget",
  "Target.getTargetInfo",
  "Target.setAutoAttach",
  "Target.activateTarget",
  "Target.closeTarget",
  "Target.createTarget",
  "Browser.getVersion",
  "Browser.cancelDownload",
  "Browser.grantPermissions",
  "Browser.resetPermissions",
  "Browser.setPermission",
]);

const TARGET_ADDRESSED = new Set([
  "Target.attachToTarget",
  "Target.getTargetInfo",
  "Target.closeTarget",
  "Target.activateTarget",
]);

function fail(message, code) {
  return { ok: false, message, code };
}

const MAX_ROUTE_BODY_BYTES = 2 * 1024 * 1024;
const MAX_ROUTE_RULES = 100;

// S-H2: strict target ownership classification. "in" is the only value that
// authorizeSdkCdp accepts; unknown/out both fail closed (except explicit
// browser-level commands which do not name a target).
export function classifyTarget(space, targetId, infos) {
  if (!space || !Array.isArray(space.tabs)) return "unknown";
  if (space.tabs.includes(targetId)) return "in";
  const byId = new Map((infos || []).map((t) => [t.targetId, t]));
  let current = byId.get(targetId);
  if (!current) return "unknown";
  let steps = 0;
  while (current && steps++ < 16) {
    if (space.tabs.includes(current.targetId)) return "in";
    const parent = current.parentFrameId;
    if (!parent || space.tabs.includes(parent)) return parent ? "in" : "out";
    current = byId.get(parent);
  }
  return "out";
}

const AUDITED_METHODS = new Set([
  "createTaskSpace",
  "claimTaskSpace",
  "closeTaskSpace",
  "handOffTaskSpace",
  "takeOverTaskSpace",
  "createTab",
  "snapshot",
  "sendCDPMessage",
  "setUserAgent",
  "resetUserAgent",
]);

export function createBindings({ staging, receiving = () => false, idle, state, cdp, chrome, allowLoopback = false, audit = null, version = "", remotePort = 0, remoteHost = "", checkCustomDownload = null, downloadRoots = () => [], downloadRootsFor = null, uploadRootsFor = null, networkIsolated = null }) {
  const loopbackAllowed = () => (typeof allowLoopback === "function" ? !!allowLoopback() : !!allowLoopback);
  // S-H5: single URL policy used by every target creation/navigation entry.
  async function checkTargetUrl(url) {
    if (typeof url !== "string" || !url) return null;
    if (isBlockedScheme(url)) return `navigation to blocked scheme blocked by policy: ${url}`;
    if (!loopbackAllowed()) {
      let blocked = isBlockedUrl(url);
      if (!blocked) blocked = await isBlockedUrlResolved(url).catch(() => true);
      if (blocked) return `navigation to loopback/metadata address blocked by policy: ${url}`;
    }
    return null;
  }
  // G10: cdp is a profile pool (one Chrome per browser profile). Older callers
  // (tests) may pass a single hub; fall back to it for every profile.
  const hubFor = (profileId) => (typeof cdp.forProfile === "function" ? cdp.forProfile(profileId || "default") : cdp);
  const ensureProfile = async (profileId) => {
    if (typeof cdp.ensure === "function") return cdp.ensure(profileId || "default");
    return cdp;
  };
  let sdkWired = false;
  let fetchWired = false;
  const policyApplied = new Set();
  const urlsBlocked = new Set();
  const policyPending = new Map();
  // G12 page.route(): declarative per-space request rules applied inside the
  // existing Fetch interception, after the loopback policy so a route can
  // never re-open a blocked address.
  const routesBySpace = new Map();

  // R1: route patterns run on every intercepted request URL; reject inputs that
  // are trivially able to hang the event loop (nested quantifiers / huge /
  // overlapping alternations under a quantifier like (a|aa)+).
  function looksCatastrophic(source) {
    if (typeof source !== "string" || source.length > 512) return true;
    // nested quantifier heuristic: (a+)+, ((a+))+, (.*)*, (\d+){2,}, etc.
    if (/\((?:\\.|[^()\\])*[+*](?:\\.|[^()\\])*\)\s*(?:[+*]|\{\d+,?\d*\})/.test(source)) return true;
    if (/(?:[+*]|\{\d+,?\d*\})\s*(?:[+*]|\{\d+,?\d*\})/.test(source)) return true;
    // quantified alternation whose branches share a prefix/suffix: (a|aa)+
    const alt = /\(([^()|]+)\|([^()|]+)\)\s*(?:[+*]|\{\d+,?\d*\})/g;
    let match;
    while ((match = alt.exec(source))) {
      const a = match[1], b = match[2];
      if (a.startsWith(b) || b.startsWith(a) || a.endsWith(b) || b.endsWith(a)) return true;
    }
    // Unroll inner groups: a quantified group whose content already contains
    // a quantifier is catastrophic even when wrapped in extra parentheses
    // (e.g. ((a+))+): reduce (x) -> x until no more groups.
    let unrolled = source;
    for (let i = 0; i < 32; i++) {
      const inner = /\(([^()]*)\)(\s*(?:[+*]|\{\d+,?\d*\}))?/.exec(unrolled);
      if (!inner) break;
      if (inner[2] && /[+*]|\{\d+,?\d*\}/.test(inner[1])) return true;
      unrolled = `${unrolled.slice(0, inner.index)}${inner[1]}${unrolled.slice(inner.index + inner[0].length)}`;
    }
    return false;
  }

  // R1: linear-time glob matching for string patterns with `*` (no backtracking).
  function matchGlob(pattern, text) {
    const parts = pattern.split("*");
    if (parts.length === 1) return text === pattern;
    if (!text.startsWith(parts[0])) return false;
    let pos = parts[0].length;
    for (let i = 1; i < parts.length - 1; i++) {
      const part = parts[i];
      if (!part) continue;
      const idx = text.indexOf(part, pos);
      if (idx < 0) return false;
      pos = idx + part.length;
    }
    const last = parts[parts.length - 1];
    return text.endsWith(last) && pos <= text.length - last.length;
  }

  function compileRoute(pattern, action) {
    let matcher = null;
    if (typeof pattern === "string" && pattern.length > 0) {
      if (pattern.includes("*")) {
        const collapsed = pattern.replace(/\*+/g, "*").toLowerCase();
        if (collapsed.length > 512) return null;
        matcher = { glob: collapsed };
      } else {
        if (pattern.length > 2048) return null;
        matcher = { needle: pattern.toLowerCase() };
      }
    } else if (pattern && typeof pattern === "object" && typeof pattern.source === "string") {
      if (looksCatastrophic(pattern.source)) return null;
      try {
        // Y2: g/y make RegExp.test stateful across requests; strip them.
        const flags = (typeof pattern.flags === "string" ? pattern.flags : "").replace(/[gy]/g, "");
        matcher = { regex: new RegExp(pattern.source, flags) };
      } catch {
        return null;
      }
    }
    if (!matcher) return null;
    let normalized = null;
    if (action === "abort" || (action && action.abort === true)) {
      normalized = { type: "abort" };
    } else if (action === "continue") {
      normalized = { type: "continue" };
    } else if (action && typeof action === "object" && (action.status !== undefined || action.body !== undefined || action.fulfill)) {
      const f = action.fulfill && typeof action.fulfill === "object" ? action.fulfill : action;
      normalized = {
        type: "fulfill",
        status: Number.isInteger(f.status) ? f.status : 200,
        contentType: typeof f.contentType === "string" ? f.contentType : undefined,
        headers: f.headers && typeof f.headers === "object" ? f.headers : {},
        body: f.body === undefined ? "" : String(f.body),
      };
    }
    if (!normalized) return null;
    if (normalized.type === "fulfill" && Buffer.byteLength(normalized.body, "utf8") > MAX_ROUTE_BODY_BYTES) {
      return null;
    }
    return { matcher, action: normalized };
  }

  function matchRoute(spaceId, url) {
    const rules = routesBySpace.get(spaceId);
    if (!rules || rules.length === 0) return null;
    for (const rule of rules) {
      const m = rule.matcher;
      if (m.regex ? m.regex.test(url) : m.glob ? matchGlob(m.glob, url.toLowerCase()) : url.toLowerCase().includes(m.needle)) {
        return rule.action;
      }
    }
    return null;
  }

  function spaceForSession(sessionId) {
    const targetId = sessionId ? sessionToTarget.get(sessionId) : undefined;
    if (!targetId) return null;
    for (const space of state.spaces()) {
      if (space.tabs.includes(targetId)) return space;
    }
    return null;
  }

  // Every caller has its own host process; CDP responses, events and policy
  // errors must go back to the caller that produced or owns them.
  const hostSenders = new Map();
  let fallbackSender = null;
  let fallbackSenderKey = null;

  function rememberSender(ctx) {
    if (!ctx || typeof ctx.sendToHost !== "function") return;
    const key = callerKey(ctx);
    hostSenders.set(key, ctx.sendToHost);
    fallbackSender = ctx.sendToHost;
    fallbackSenderKey = key;
  }

  // C-2: a sender bound to a host that exited must be forgotten, otherwise a
  // broadcast would call host.send() and silently spawn a brand-new host for a
  // caller whose round was already killed/timed out.
  function forgetSender(key) {
    if (!key) return;
    hostSenders.delete(key);
    if (fallbackSenderKey === key) {
      fallbackSender = null;
      fallbackSenderKey = null;
    }
  }

  function sendToCaller(key, payload, { broadcast = false } = {}) {
    if (key) {
      const sender = hostSenders.get(key);
      if (sender) {
        sender(payload);
        return true;
      }
      // The owner is known but not connected right now: dropping is correct.
      return false;
    }
    if (broadcast && hostSenders.size > 0) {
      // Browser-wide events (no page/session owner) go to every caller; each
      // host's SDK keeps only the events for its own sessions.
      for (const sender of hostSenders.values()) sender(payload);
      return true;
    }
    if (fallbackSender) {
      fallbackSender(payload);
      return true;
    }
    return false;
  }

  /** Which caller owns the space that contains this target (if any). */
  function ownerOfTarget(targetId) {
    if (!targetId) return null;
    for (const space of state.spaces()) {
      if (space.tabs.includes(targetId)) return space.caller || null;
    }
    return null;
  }

  /**
   * Map a CDP event to its owning caller key. Session-scoped events resolve
   * through the session's target; target-scoped browser events through the
   * target's space. Anything else returns null (broadcast to all callers).
   */
  function resolveEventOwner(msg) {
    if (!msg || typeof msg !== "object") return null;
    if (msg.sessionId) {
      const targetId = sessionToTarget.get(msg.sessionId);
      const owner = ownerOfTarget(targetId);
      if (owner) return owner;
      return null;
    }
    if (msg.params && typeof msg.params.sessionId === "string") {
      const owner = ownerOfTarget(sessionToTarget.get(msg.params.sessionId));
      if (owner) return owner;
    }
    const info = msg.params && msg.params.targetInfo;
    if (info && typeof info.targetId === "string") {
      const direct = ownerOfTarget(info.targetId);
      if (direct) return direct;
      if (typeof info.openerId === "string") return ownerOfTarget(info.openerId);
      return null;
    }
    if (msg.params && typeof msg.params.targetId === "string") {
      return ownerOfTarget(msg.params.targetId);
    }
    return null;
  }

  function wireFetch(ctx) {
    rememberSender(ctx);
    if (fetchWired) return;
    fetchWired = true;
    cdp.onEvent((msg) => {
      if (!msg || msg.method !== "Fetch.requestPaused") return;
      const id = msg.params && msg.params.requestId;
      const url = msg.params && msg.params.request && msg.params.request.url;
      if (!id) return;
      const allow = async () => {
        let blocked = false;
        if (!loopbackAllowed()) {
          blocked = await isBlockedUrlResolved(url).catch(() => isBlockedUrl(url));
        }
        if (blocked) {
          cdp.send("Fetch.failRequest", { requestId: id, errorReason: "BlockedByClient" }, msg.sessionId).catch(() => {});
          // Only a blocked document load is reported: a blocked image or script
          // must not abort the caller's pending calls (and the error goes to the
          // caller whose page made the request, never to a third party).
          const resourceType = msg.params && msg.params.resourceType;
          if (resourceType === "Document") {
            sendToCaller(resolveEventOwner(msg), {
              type: "cdpSendError",
              message: `request to loopback address blocked by policy: ${url}`,
              code: "EGO_OPERATION_FAILED",
            });
          }
        } else {
          // Route rules run after the loopback policy so they can never
          // bypass it. The first matching rule of the owning space wins.
          // Z16: while a human holds the space, routes are suspended so the
          // user reloads see the real server, not agent-forged responses.
          const space = spaceForSession(msg.sessionId);
          const route = space && space.control !== "user" ? matchRoute(space.id, url) : null;
          if (route && route.type === "abort") {
            cdp.send("Fetch.failRequest", { requestId: id, errorReason: "Aborted" }, msg.sessionId).catch(() => {});
            if ((msg.params && msg.params.resourceType) === "Document") {
              sendToCaller(resolveEventOwner(msg), {
                type: "cdpSendError",
                message: `request aborted by page.route: ${url}`,
                code: "EGO_OPERATION_FAILED",
              });
            }
          } else if (route && route.type === "fulfill") {
            const remoteCaller = String(space.caller || "").startsWith("token:");
            const headers = Object.entries(route.headers || {})
              // Y1: remote callers cannot set cookies via Network.setCookie, so a
              // route fulfill must not plant them through Set-Cookie either.
              .filter(([name]) => !(remoteCaller && name.toLowerCase() === "set-cookie"))
              .map(([name, value]) => ({ name, value: String(value) }));
            if (route.contentType && !headers.some((h) => h.name.toLowerCase() === "content-type")) {
              headers.push({ name: "Content-Type", value: route.contentType });
            }
            cdp.send(
              "Fetch.fulfillRequest",
              {
                requestId: id,
                responseCode: route.status,
                responseHeaders: headers,
                body: Buffer.from(route.body, "utf8").toString("base64"),
              },
              msg.sessionId,
            ).catch(() => {});
          } else {
            cdp.send("Fetch.continueRequest", { requestId: id }, msg.sessionId).catch(() => {});
          }
        }
      };
      void allow().catch(() => {
        cdp.send("Fetch.failRequest", { requestId: id, errorReason: "BlockedByClient" }, msg.sessionId).catch(() => {});
      });
    });
  }

  function spaceHasRoutes(sessionId) {
    const space = spaceForSession(sessionId);
    return !!(space && space.control !== "user" && (routesBySpace.get(space.id) || []).length > 0);
  }

  function applyNetworkPolicy(sessionId) {
    if (!sessionId) return true;
    if (policyPending.has(sessionId)) return policyPending.get(sessionId);
    const blocked = !loopbackAllowed();
    const enable = blocked || spaceHasRoutes(sessionId);
    const changes = [];
    if (blocked !== urlsBlocked.has(sessionId))
      changes.push([urlsBlocked, blocked, "Network.setBlockedURLs", { urls: blocked ? BLOCKED_URL_PATTERNS : [] }]);
    if (enable !== policyApplied.has(sessionId))
      changes.push([policyApplied, enable, enable ? "Fetch.enable" : "Fetch.disable", enable ? { patterns: fetchPatterns() } : {}]);
    if (!changes.length) return true;
    const pending = (async () => {
      const results = await Promise.allSettled(changes.map(async ([,, method, params]) =>
        cdp.send(method, params, sessionId)));
      if (policyPending.get(sessionId) !== pending) return false;
      for (const [i, [applied, value]] of changes.entries()) {
        if (results[i].status !== "fulfilled") continue;
        if (value) applied.add(sessionId);
        else applied.delete(sessionId);
      }
      if (results.some(result => result.status === "rejected")) return false;
      policyPending.delete(sessionId);
      return applyNetworkPolicy(sessionId);
    })().finally(() => {
      if (policyPending.get(sessionId) === pending) policyPending.delete(sessionId);
    });
    policyPending.set(sessionId, pending);
    return pending;
  }

  async function refreshNetworkPolicy(spaceId) {
    // Never reject: fire-and-forget callers (clearRoutes, control changes)
    // must not produce unhandled rejections; false means "not applied".
    try {
      const sessions = [...sessionToTarget.keys()].filter(sid => spaceId === undefined || spaceForSession(sid)?.id === spaceId);
      return (await Promise.all(sessions.map(applyNetworkPolicy))).every(Boolean);
    } catch {
      return false;
    }
  }
  const automationSuppressed = new Set();
  const sessionToTarget = new Map();
  // Per-space UA/device emulation: spaceId -> resolved config. Other spaces and
  // other callers are never touched when one space switches its UA.
  const uaBySpace = new Map();
  const uaApplied = new Map(); // sessionId -> config signature
  // U-B: remember the last manually-set viewport per space (page.setViewport via
  // CDP), so resetUserAgent can restore it instead of clearing to Chrome default.
  const manualViewportBySpace = new Map();
  const manualTouchBySpace = new Map();
  const UA_OPTION_KEYS = new Set(["userAgent", "acceptLanguage", "platform", "applyViewport", "reload", "width", "height", "deviceScaleFactor", "mobile", "touch", "viewport", "preset"]);

  function defaultUaConfig() {
    return buildUaConfig({ preset: DEFAULT_UA_PROFILE }).config;
  }

  function spaceUaConfig(spaceId) {
    return (spaceId !== null && spaceId !== undefined && uaBySpace.get(spaceId)) || defaultUaConfig();
  }

  function uaSignature(config) {
    return JSON.stringify([config.preset, config.userAgent, config.platform, config.acceptLanguage, config.applyViewport, config.viewport, config.metadata ? 1 : 0]);
  }

  function spaceIdForSession(sessionId) {
    const targetId = sessionId ? sessionToTarget.get(sessionId) : undefined;
    if (!targetId) return null;
    for (const space of state.spaces()) {
      if (Array.isArray(space.tabs) && space.tabs.includes(targetId)) return space.id;
    }
    return null;
  }

  async function applyUaToSession(sessionId, config, { force = false, signal } = {}) {
    if (!sessionId) return;
    const sig = uaSignature(config);
    if (!force && uaApplied.get(sessionId) === sig) return;
    try {
      signal?.throwIfAborted();
      await cdp.send("Emulation.setUserAgentOverride", uaOverrideParams(config), sessionId);
      if (config.applyViewport !== false) {
        if (config.viewport) {
          const vp = config.viewport;
          signal?.throwIfAborted();
          await cdp.send("Emulation.setDeviceMetricsOverride", {
            width: vp.width,
            height: vp.height,
            deviceScaleFactor: vp.deviceScaleFactor ?? 1,
            mobile: !!vp.mobile,
          }, sessionId);
          const touchParams = { enabled: !!vp.touch };
          if (vp.touch) touchParams.maxTouchPoints = 5;
          signal?.throwIfAborted();
          await cdp.send("Emulation.setTouchEmulationEnabled", touchParams, sessionId);
        } else {
          signal?.throwIfAborted();
          await cdp.send("Emulation.clearDeviceMetricsOverride", {}, sessionId);
          signal?.throwIfAborted();
          await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false }, sessionId);
        }
      }
      signal?.throwIfAborted();
      uaApplied.set(sessionId, sig);
    } catch {
      // Do not record the signature: a later call can retry the CDP sequence.
    }
  }

  async function applyUaForSession(sessionId, signal) {
    if (!sessionId) return;
    const spaceId = spaceIdForSession(sessionId);
    if (spaceId === null || spaceId === undefined) return;
    const config = uaBySpace.get(spaceId);
    // A neutral space (no explicit device override) must never clear a
    // viewport/touch state set manually by page.setViewport/setTouch.
    if (!config || config.preset === DEFAULT_UA_PROFILE) return;
    await applyUaToSession(sessionId, config, { signal });
  }

  async function applyUaToSpace(spaceId, { force = true, reload = false, signal } = {}) {
    const space = state.getSpace(spaceId);
    if (!space) return;
    let config = spaceUaConfig(spaceId);
    let restoreViewport = null;
    // U-B: returning to the default preset keeps a manually set viewport.
    if (config.preset === DEFAULT_UA_PROFILE && manualViewportBySpace.has(spaceId)) {
      config = { ...config, applyViewport: false };
      restoreViewport = manualViewportBySpace.get(spaceId);
    }
    const targets = new Set(Array.isArray(space.tabs) ? space.tabs : []);
    for (const [sessionId, targetId] of [...sessionToTarget.entries()]) {
      if (!targets.has(targetId)) continue;
      await applyUaToSession(sessionId, config, { force, signal });
      signal?.throwIfAborted();
      if (restoreViewport) {
        try {
          await cdp.send("Emulation.setDeviceMetricsOverride", restoreViewport, sessionId);
          const touchParams = manualTouchBySpace.get(spaceId) || { enabled: false };
          signal?.throwIfAborted();
          await cdp.send("Emulation.setTouchEmulationEnabled", touchParams, sessionId);
        } catch { /* best effort */ }
      }
      signal?.throwIfAborted();
      if (reload) {
        try { await cdp.send("Page.reload", {}, sessionId); } catch { /* best effort */ }
      }
    }
  }

  function setUserAgentForSpace(spaceId, input) {
    const built = buildUaConfig(input);
    if (!built.ok) return built;
    uaBySpace.set(spaceId, built.config);
    return { ok: true, config: built.config };
  }

  function wireSdk(ctx) {
    rememberSender(ctx);
    if (sdkWired) return;
    sdkWired = true;
    wireFetch(ctx);
    cdp.onSdkMessage((message, owner) => {
      try {
        const parsed = JSON.parse(message);
        // Browser events carry GUIDs and local paths without a session owner.
        // SDK download waiters use Page events on their own sessions.
        if (/^Browser\.download/.test(parsed.method)) return;
        if (/^Page\.download/.test(parsed.method)) {
          const s = spaceForSession(parsed.sessionId);
          if (!s || s.userHold || !owner) return;
        }
        if (parsed.method === "Target.attachedToTarget") {
          const sid = parsed.params && parsed.params.sessionId;
          const info = parsed.params && parsed.params.targetInfo;
          if (sid && info) {
            // M1: record the session's target before applying the network
            // policy — applyNetworkPolicy -> spaceHasRoutes -> spaceForSession
            // looks the session up in sessionToTarget, so calling it first
            // skipped Fetch.enable for every newly attached tab/iframe.
            const parent = parsed.sessionId ? sessionToTarget.get(parsed.sessionId) : undefined;
            // S-H2: iframe/OOPIF sessions inherit the owning page target (the
            // parent session's target), so strict target classification keeps
            // legitimate nested frames inside the space while unknown/foreign
            // targets fail closed.
            sessionToTarget.set(sid, parent || info.targetId);
            applyNetworkPolicy(sid);
            void applyUaForSession(sid);
          }
        } else if (parsed.method === "Target.detachedFromTarget") {
          const sid = parsed.params && parsed.params.sessionId;
          if (sid) {
            sessionToTarget.delete(sid);
            policyPending.delete(sid);
            policyApplied.delete(sid);
            urlsBlocked.delete(sid);
            uaApplied.delete(sid);
            automationSuppressed.delete(sid);
          }
        }
        if (
          parsed.method === "Runtime.consoleAPICalled" &&
          parsed.sessionId &&
          automationSuppressed.has(parsed.sessionId)
        ) {
          return;
        }
      } catch {
        // forward as-is
      }
      sendToCaller(owner || null, { type: "cdpEvent", message }, { broadcast: true });
    });
    cdp.onSdkSendError((message, code) => {
      sendToCaller(null, { type: "cdpSendError", message, code });
    });
    cdp.onSdkResponse((meta, response) => {
      if (response.error) for (const copy of meta.context?.copies || []) void copy.cancel().catch(console.error);
      if (meta.context?.uploadStage) meta.context.uploadStage.confirm(!response.error);
      if (meta.method === "Target.attachToTarget" && response.result && response.result.sessionId) {
        const targetId = meta.params && meta.params.targetId;
        if (typeof targetId === "string") {
          sessionToTarget.set(response.result.sessionId, targetId);
          applyNetworkPolicy(response.result.sessionId);
          void applyUaForSession(response.result.sessionId);
        }
      } else if (!response.error && meta.method === "Target.detachFromTarget" && meta.params && meta.params.sessionId) {
        sessionToTarget.delete(meta.params.sessionId);
        policyPending.delete(meta.params.sessionId);
        policyApplied.delete(meta.params.sessionId);
        urlsBlocked.delete(meta.params.sessionId);
        uaApplied.delete(meta.params.sessionId);
        automationSuppressed.delete(meta.params.sessionId);
      } else if (meta.method === "Target.getTargets" && response && response.result && Array.isArray(response.result.targetInfos)) {
        // S-M3: do not expose other callers' spaces in shared-profile
        // Target.getTargets results (own tabs, iframes and unknown targets stay).
        const callerKey = meta.context && meta.context.callerKey;
        if (callerKey) {
          const hidden = new Set();
          for (const s of state.spaces()) {
            if (s.caller && s.caller !== callerKey) {
              for (const id of s.tabs) hidden.add(id);
            }
          }
          if (hidden.size) {
            let grew = true;
            while (grew) {
              grew = false;
              for (const info of response.result.targetInfos) {
                if (hidden.has(info.targetId)) continue;
                if (
                  (info.parentFrameId && hidden.has(info.parentFrameId)) ||
                  (info.openerId && hidden.has(info.openerId)) ||
                  (info.openerFrameId && hidden.has(info.openerFrameId))
                ) {
                  hidden.add(info.targetId);
                  grew = true;
                }
              }
            }
            response.result.targetInfos = response.result.targetInfos.filter((info) => !hidden.has(info.targetId));
          }
        }
      } else if (meta.method === "Target.createTarget" && response.result && response.result.targetId) {
        const space = meta.context && meta.context.space;
        const stale = !space || state.getSpace(space.id) !== space || space.control !== "agent" || space.paused ||
          (meta.context.callerKey && space.caller !== meta.context.callerKey) ||
          (meta.context.revision !== undefined && (space.revision || 0) !== meta.context.revision);
        if (stale) {
          const hub = space ? hubFor(space.profileId) : cdp;
          hub.send("Target.closeTarget", { targetId: response.result.targetId }).catch(() => {});
          return;
        }
        if (!space.tabs.includes(response.result.targetId)) {
          space.tabs.push(response.result.targetId);
          if (!space.activeTargetId) space.activeTargetId = response.result.targetId;
        }
      }
    });
  }

  // A cancelled round cannot publish a target that Chrome created after the
  // caller left. Use the original hub even if its profile has been removed.
  async function createOwnedTarget(space, url, ctx) {
    ctx?.signal?.throwIfAborted();
    const hub = hubFor(space.profileId);
    const { targetId } = await hub.send("Target.createTarget", { url }, undefined, undefined, ctx?.signal);
    if (ctx?.signal?.aborted || state.getSpace(space.id) !== space) {
      await hub.send("Target.closeTarget", { targetId }).catch(() => {});
      throw new Error("Task space or round no longer active");
    }
    space.tabs.push(targetId);
    if (!space.activeTargetId) space.activeTargetId = targetId;
    return targetId;
  }

  function callerKey(ctx) {
    const caller = ctx && ctx.caller;
    if (caller && caller.tokenId) return `token:${caller.tokenId}`;
    if (caller && Number.isInteger(caller.uid)) return `uid:${caller.uid}`;
    return "dev";
  }

  function visibleTo(space, ctx) {
    return !space.caller || space.caller === callerKey(ctx);
  }

  function resolveSpace(spaceId, ctx) {
    if (spaceId === null || spaceId === undefined) {
      return { error: fail("Task space not selected", "EGO_TASK_SPACE_NOT_SELECTED") };
    }
    const space = state.getSpace(spaceId);
    if (!space || !visibleTo(space, ctx)) {
      return { error: fail(`Task space not found: ${spaceId}`, "EGO_TASK_SPACE_NOT_FOUND") };
    }
    return { space };
  }

  async function targetInfos(profileId, timeout) {
    const hub = hubFor(profileId);
    if (hub.connected === false) throw new Error("browser disconnected");
    const result = await hub.send("Target.getTargets", {}, undefined, timeout);
    if (!Array.isArray(result?.targetInfos)) throw new Error("Invalid Target.getTargets response");
    return result.targetInfos;
  }

  // Read only the caller's profiles. Keep per-profile maps so a target id
  // from another browser can never supply a title or a tab count here.
  async function listSpaces(ctx) {
    const spaces = state.spaces().filter(s => visibleTo(s, ctx));
    const profiles = new Set(spaces.map(s => s.profileId || "default"));
    const targets = new Map();
    if (!ctx?.cachedOnly) {
      await Promise.all([...profiles].map(async id => {
        try {
          const infos = await targetInfos(id, 750);
          targets.set(id, new Map(infos.map(info => [info.targetId, info])));
        } catch {
          // A normal SDK call can still use explicitly marked cached counts.
        }
      }));
      if (ctx?.liveOnly && targets.size !== profiles.size) {
        return fail("Live task list unavailable (browser busy or disconnected). Use nodejs --spaces for cached counts.",
          "FNAB_SPACES_UNAVAILABLE");
      }
    }
    const taskSpaces = spaces.filter(s => visibleTo(s, ctx)).map(s => {
      const byTarget = targets.get(s.profileId || "default");
      const live = byTarget ? s.tabs.filter(id => byTarget.has(id)) : s.tabs;
      const active = live.includes(s.activeTargetId) ? s.activeTargetId : live[0];
      const ordered = active ? [active, ...live.filter(id => id !== active)] : live;
      return {
        id: s.id, taskId: s.name, name: s.name, createdBy: s.createdBy,
        ownership: s.ownership, control: s.control, controlState: controlStateOf(s), paused: !!s.paused,
        revision: s.revision || 0, delegated: !!s.delegatedTo,
        profileId: s.profileId, profileName: s.profileName,
        recentTabTitles: ordered.map(id => byTarget?.get(id)?.title || byTarget?.get(id)?.url || "").filter(Boolean).slice(0, 5),
        tabCount: live.length,
        ...(!byTarget ? { tabInfoCached: true } : {}),
        lastActiveAt: s.lastActiveAt || null,
      };
    });
    return { ok: true, value: { taskSpaces } };
  }

  // A popup is owned through its opener even if listTabs has never run.
  // Follow nested openers, but never claim a tab assigned to another space.
  function reconcileTabs(space, infos) {
    const byId = new Map(infos.map((t) => [t.targetId, t]));
    const known = new Set(space.tabs);
    const reserved = new Set(state.spaces().filter((s) => s !== space).flatMap((s) => s.tabs));
    let previousSize;
    do {
      previousSize = known.size;
      for (const info of infos) {
        if (info.type === "page" && info.openerId && known.has(info.openerId) && !reserved.has(info.targetId)) {
          known.add(info.targetId);
        }
      }
    } while (known.size !== previousSize);
    space.tabs = [...known].filter((id) => byId.has(id));
    if (!space.tabs.includes(space.activeTargetId)) space.activeTargetId = space.tabs[0] || null;
    return byId;
  }

  // Browser-wide domains that are never valid on a page session, and methods
  // that would weaken the network policy or dump profile-wide state.
  const SESSION_DENIED_DOMAINS = ["Browser.", "Fetch."];
  const SESSION_DENIED_METHODS = new Set([
    "Target.sendMessageToTarget",
    "Network.setBlockedURLs",
    "Network.setRequestInterception",
    "Network.setCacheDisabled",
    "Storage.clearDataForOrigin",
    "Storage.clearCookies",
  ]);
  const REMOTE_DENIED_METHODS = new Set([
    "Network.getAllCookies",
    "Network.getCookies",
    "Network.setCookie",
    "Network.setCookies",
    "Network.setExtraHTTPHeaders",
    "Network.clearBrowserCookies",
    "Network.clearBrowserCache",
    "Storage.getCookies",
    "Storage.setCookies",
    "Storage.clearDataForOrigin",
    "Storage.clearDataForStorageKey",
  ]);
  // G8: downloads are denied by default; when the admin switch is on, a script
  // may set a download behavior whose downloadPath is inside a whitelisted
  // directory (the configured download directory or the app's state area).
  const DOWNLOAD_POLICY_METHODS = new Set(["Page.setDownloadBehavior", "Browser.setDownloadBehavior"]);

  function isInsideDir(root, candidate) {
    if (!root || typeof candidate !== "string") return false;
    const rel = path.relative(path.resolve(root), path.resolve(candidate));
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  }

  // Resolve symlinks before comparing so a link inside a whitelisted directory
  // cannot point the download at an arbitrary location (Z5). A path that does
  // not exist yet resolves through its nearest existing parent.
  function realpathLoose(target) {
    let current = path.resolve(target);
    const tail = [];
    for (let i = 0; i < 40; i++) {
      try {
        const real = realpathSync(current);
        return tail.length ? path.join(real, ...tail.reverse()) : real;
      } catch {
        const parent = path.dirname(current);
        if (parent === current) return path.resolve(target);
        tail.push(path.basename(current));
        current = parent;
      }
    }
    return path.resolve(target);
  }

  function isInsideDirResolved(root, candidate) {
    return isInsideDir(realpathLoose(root), realpathLoose(candidate));
  }

  function downloadRootsForCtx(ctx) {
    const caller = ctx && ctx.caller;
    if (caller && (caller.kind === "remote" || caller.uid > 0) && typeof downloadRootsFor === "function") {
      return downloadRootsFor(ctx) || [];
    }
    return downloadRoots() || [];
  }

  function checkDownloadPolicy(method, params, ctx) {
    if (!state.allowDownloads()) {
      return `CDP method ${method} is not allowed (downloads are disabled; enable them in 设置 → 安全)`;
    }
    const behavior = params && params.behavior;
    const caller = ctx && ctx.caller;
    const remote = !!(caller && (caller.kind === "remote" || caller.uid > 0));
    if (behavior === "default") {
      // Z5: "default" writes to Chrome's own download folder, outside the
      // whitelist. Remote callers may only use an explicit whitelisted path;
      // local callers keep it (trusted, and the SDK resets to default).
      return remote ? `${method}: behavior "default" is not available to remote callers; pass a downloadPath inside your download directory` : null;
    }
    if (behavior !== "allow" && behavior !== "allowAndName") {
      return `CDP method ${method}: unsupported behavior ${String(behavior)}`;
    }
    const dir = params && params.downloadPath;
    if (typeof dir !== "string" || !path.isAbsolute(dir)) {
      return `${method} needs an absolute downloadPath inside the download directory whitelist`;
    }
    const roots = downloadRootsForCtx(ctx);
    if (!roots.some((root) => isInsideDirResolved(root, dir))) {
      return `${method}: downloadPath is outside the download directory whitelist (${roots.join(", ")})`;
    }
    return null;
  }

  function ownUploadFile(root, file) {
    // Unlike a download destination, the source must already exist. Check
    // both lexical and physical paths and reject links within caller roots.
    if (!path.isAbsolute(file) || !isInsideDir(root, file) || file.split(path.sep).includes("..")) return false;
    try {
      const expected = path.join(realpathSync.native(root), path.relative(root, file));
      if (realpathSync.native(file) !== expected) return false;
      const stat = lstatSync(file, { bigint: true });
      return stat.isFile() && stat.nlink === 1n && { expected, stat };
    } catch {
      return false;
    }
  }

  function checkUploadFiles(params, ctx, sources) {
    if (!state.allowUploads()) {
      return "file uploads are disabled (enable them in 设置 → 安全)";
    }
    const caller = ctx && ctx.caller;
    const restricted = caller?.kind === "remote" || caller?.uid > 0;
    if (!Array.isArray(params.files)) return "invalid upload list";
    const files = params.files;
    const roots = uploadRootsFor ? uploadRootsFor(callerKey(ctx)) || [] : [];
    for (const file of files) {
      if (ctx.upload && file === ctx.upload) continue;
      if (typeof file !== "string") return "invalid upload path";
      const directories = restricted ? roots : [path.dirname(file)];
      const source = directories.map(root => ownUploadFile(root, file)).find(Boolean);
      if (source) sources.set(file, source);
      else {
        const hint = caller?.kind === "remote"
          ? "remote file uploads: use a file under globalThis.EGO_BROWSER_OUTPUT_DIR"
          : "local file uploads: use nodejs --upload FILE and globalThis.FNAB_UPLOAD_PATH";
        return hint + "; allowed directories: " + roots.join(", ");
      }
    }
    return null;
  }

  async function authorizeSdkCdp(msg, space, ctx, sources) {
    const params = msg.params || {};
    let infos = null;
    const loadInfos = async () => {
      if (infos === null) {
        infos = (await hubFor(space.profileId).send("Target.getTargets")).targetInfos || [];
      }
      return infos;
    };
    const method = String(msg.method);

    if ((DOWNLOAD_POLICY_METHODS.has(method) || method === "Browser.cancelDownload") && receiving(space.profileId))
      return "Manual download in progress";
    if (DOWNLOAD_POLICY_METHODS.has(method) && checkCustomDownload && state.downloadDir() &&
        ctx?.caller?.kind === "local" && ctx.caller.uid === 0 && !await checkCustomDownload()) {
      return "Download folder authorization expired";
    }
    if (msg.sessionId) {
      const targetId = sessionToTarget.get(msg.sessionId);
      if (!targetId) {
        return `CDP session ${msg.sessionId} is not a known page session`;
      }
      // A session on one of this space's own tabs is the common case: no need
      // to enumerate every browser target on the shared CDP connection for it.
      if (!space.tabs.includes(targetId)) {
        let targets;
        try {
          targets = (await hubFor(space.profileId).send("Target.getTargets")).targetInfos || [];
        } catch (error) {
          // H2: fail closed. Returning null here let a cross-space CDP session
          // through whenever Target.getTargets failed (e.g. a wedged/busy hub).
          return `Unable to verify CDP session ${msg.sessionId} ownership for task space ${space.id}: ${(error && error.message) || error}`;
        }
        infos = targets;
        if ((await classifyTarget(space, targetId, targets)) !== "in") {
          return `CDP session ${msg.sessionId} does not belong to task space ${space.id}`;
        }
      }
      // A page session is scoped to its own target: browser-wide domains and
      // policy controls are refused; target-addressed commands still have to
      // name a target of this space (checked below).
      if (SESSION_DENIED_DOMAINS.some((prefix) => method.startsWith(prefix))) {
        return `CDP method ${method} is not allowed on a page session; use task.cdp() for browser-level commands`;
      }
      if (SESSION_DENIED_METHODS.has(method)) {
        return `CDP method ${method} is not allowed`;
      }
      if (DOWNLOAD_POLICY_METHODS.has(method)) {
        const verdict = checkDownloadPolicy(method, params, ctx);
        if (verdict) return verdict;
      }
    } else {
      if (DOWNLOAD_POLICY_METHODS.has(method)) {
        const verdict = checkDownloadPolicy(method, params, ctx);
        if (verdict) return verdict;
      } else if (!BROWSER_LEVEL_ALLOWED.has(method)) {
        return `CDP method ${method} is not allowed`;
      }
      if (method.startsWith("Fetch.")) {
        return `CDP method ${method} is not allowed`;
      }
    }
    if (method === "DOM.setFileInputFiles") {
      const verdict = checkUploadFiles(params, ctx, sources);
      if (verdict) return verdict;
    }

    if (method === "Target.attachToTarget" && params.flatten !== true) {
      return "Target.attachToTarget requires { flatten: true } so the session stays tracked";
    }
    if (TARGET_ADDRESSED.has(method)) {
      if (typeof params.targetId === "string" && !space.tabs.includes(params.targetId)) {
        const verdict = await classifyTarget(space, params.targetId, await loadInfos());
        if (verdict !== "in") {
          return `Target ${params.targetId} does not belong to task space ${space.id}`;
        }
      }
    }
    if (method === "Target.detachFromTarget" && typeof params.sessionId === "string") {
      const targetId = sessionToTarget.get(params.sessionId);
      if (targetId) {
        const verdict = await classifyTarget(space, targetId, await loadInfos());
        if (verdict !== "in") {
          return `CDP session ${params.sessionId} does not belong to task space ${space.id}`;
        }
      }
    }
    if (ctx && ctx.caller && ctx.caller.kind === "remote" && REMOTE_DENIED_METHODS.has(method)) {
      return `CDP method ${method} is not available to remote callers`;
    }
    return null;
  }

  async function handleSendCdp(message, spaceId, ctx) {
    const sendError = (text, code) => {
      const send = (ctx && ctx.sendToHost) || null;
      if (send) send({ type: "cdpSendError", message: text, code });
    };
    const resolved = resolveSpace(spaceId, ctx);
    if (resolved.error) {
      sendError(resolved.error.message, resolved.error.code);
      return { ok: true, value: null };
    }
    const space = resolved.space;
    if (space.control === "user" || space.paused) {
      sendError(space.controlReason || (space.paused ? "paused" : "manual_takeover"), "EGO_TASK_SPACE_USER_IN_CONTROL");
      return { ok: true, value: null };
    }
    const callRevision = space.revision || 0;
    const callCaller = space.caller;
    let msg;
    try {
      msg = JSON.parse(message);
    } catch {
      sendError("Invalid CDP message", "EGO_INVALID_ARGUMENT");
      return { ok: true, value: null };
    }
    if (!msg || typeof msg !== "object" || typeof msg.method !== "string") {
      sendError("Invalid CDP message", "EGO_INVALID_ARGUMENT");
      return { ok: true, value: null };
    }
    if (msg.method.startsWith("egoAutomated.")) {
      const send = (ctx && ctx.sendToHost) || null;
      const key = msg.sessionId || "browser";
      let result = {};
      if (msg.method === "egoAutomated.ping") result = { result: "pong" };
      else if (msg.method === "egoAutomated.enable") automationSuppressed.add(key);
      else if (msg.method === "egoAutomated.disable") automationSuppressed.delete(key);
      if (send && msg.id !== undefined) {
        send({
          type: "cdpEvent",
          message: JSON.stringify({ id: msg.id, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}), result }),
        });
      }
      return { ok: true, value: null };
    }
    const params = msg.params || {};
    {
      const path = msg.method === "Page.navigate" ? params.url : msg.method === "Target.createTarget" ? params.url : undefined;
      const blockedMessage = path ? await checkTargetUrl(path) : null;
      if (blockedMessage) {
        const send = (ctx && ctx.sendToHost) || null;
        if (send) send({ type: "cdpSendError", message: blockedMessage, code: "EGO_OPERATION_FAILED" });
        return { ok: true, value: null };
      }
    }
    ctx?.signal?.throwIfAborted();
    const sources = msg.method === "DOM.setFileInputFiles" ? new Map() : null;
    let denied;
    try {
      denied = await authorizeSdkCdp(msg, space, ctx, sources);
    } catch (error) {
      // H2: any unexpected failure while verifying session ownership must deny.
      denied = `Unable to verify CDP session ${msg.sessionId || "(browser)"} ownership: ${(error && error.message) || error}`;
    }
    if (denied) {
      sendError(denied, "EGO_OPERATION_FAILED");
      return { ok: true, value: null };
    }
    ctx?.signal?.throwIfAborted();
    if (msg.sessionId && !await applyNetworkPolicy(msg.sessionId)) {
      ctx?.signal?.throwIfAborted();
      sendError("Network policy update failed, retry the operation", "EGO_OPERATION_FAILED");
      return { ok: true, value: null };
    }
    if (msg.sessionId) await applyUaForSession(msg.sessionId, ctx?.signal);
    ctx?.signal?.throwIfAborted();
    if (msg.sessionId && msg.method === "Emulation.setDeviceMetricsOverride") {
      const sid = spaceIdForSession(msg.sessionId);
      if (sid !== null && sid !== undefined) {
        manualViewportBySpace.set(sid, {
          width: params.width, height: params.height,
          deviceScaleFactor: params.deviceScaleFactor ?? 1, mobile: params.mobile !== false,
        });
      }
    } else if (msg.sessionId && msg.method === "Emulation.clearDeviceMetricsOverride") {
      const sid = spaceIdForSession(msg.sessionId);
      if (sid !== null && sid !== undefined) manualViewportBySpace.delete(sid);
    } else if (msg.sessionId && msg.method === "Emulation.setTouchEmulationEnabled") {
      const sid = spaceIdForSession(msg.sessionId);
      if (sid !== null && sid !== undefined) {
        const touch = { enabled: params.enabled === true };
        if (touch.enabled && typeof params.maxTouchPoints === "number" && Number.isFinite(params.maxTouchPoints)) {
          touch.maxTouchPoints = params.maxTouchPoints;
        }
        manualTouchBySpace.set(sid, touch);
      }
    }
    if (hubFor(space.profileId).connected === false) {
      sendError("CDP connection closed", "EGO_OPERATION_FAILED");
      return { ok: true, value: null };
    }
    if (state.getSpace(spaceId) !== space || space.control !== "agent" || space.paused ||
        space.caller !== callCaller || (space.revision || 0) !== callRevision) {
      sendError(
        space.caller !== callCaller ? `Task space not found: ${spaceId}` : (space.controlReason || (space.paused ? "paused" : "manual_takeover")),
        space.caller !== callCaller ? "EGO_TASK_SPACE_NOT_FOUND" : "EGO_TASK_SPACE_USER_IN_CONTROL",
      );
      return { ok: true, value: null };
    }
    if (msg.method === "Target.activateTarget") space.activeTargetId = params.targetId;
    // Bound inline request bodies on SDK network events. The HTTP upload
    // itself stays entirely between Chrome and the destination. The buffer
    // sizes get the same treatment (N10-A1): a caller asking Chrome to
    // retain 2^40 bytes of network buffers must not be forwarded as-is.
    if (msg.method === "Network.enable") {
      const clampBuffer = (value, cap, min = 0) =>
        Number.isSafeInteger(value) && value >= min && value <= cap ? value : cap;
      const bounded = {
        ...params,
        // Chrome 159 treats maxPostDataSize: 0 as unlimited instead of empty,
        // so require at least 1 and clamp 0/invalid/oversized values to 64 KiB.
        maxPostDataSize: clampBuffer(params.maxPostDataSize, 64 * 1024, 1),
        maxResourceBufferSize: clampBuffer(params.maxResourceBufferSize, 16 * 1024 ** 2),
        maxTotalBufferSize: clampBuffer(params.maxTotalBufferSize, 64 * 1024 ** 2),
      };
      if (bounded.maxPostDataSize !== params.maxPostDataSize ||
          bounded.maxResourceBufferSize !== params.maxResourceBufferSize ||
          bounded.maxTotalBufferSize !== params.maxTotalBufferSize) {
        message = JSON.stringify({ ...msg, params: bounded });
      }
    }
    if (msg.method === "Browser.setDownloadBehavior") {
      message = JSON.stringify({ ...msg, params: { ...params, eventsEnabled: true } });
    }
    const uploadStage = msg.method === "DOM.setFileInputFiles" && ctx?.upload &&
      Array.isArray(params.files) && params.files.includes(ctx.upload) ? ctx.stage : undefined;
    const copies = [];
    if (sources?.size) {
      try {
        const files = [];
        for (const file of params.files) {
          if (file === ctx.upload) { files.push(file); continue; }
          const copy = await staging.snapshot(file, sources.get(file), ctx.caller?.uid ?? callerKey(ctx), ctx.signal);
          copies.push(copy);
          files.push(copy.file);
        }
        ctx.signal?.throwIfAborted();
        if (!state.allowUploads()) throw new Error("disabled");
        message = JSON.stringify({ ...msg, params: { ...params, files } });
      } catch (error) {
        await Promise.allSettled(copies.map(copy => copy.cancel()));
        // Keep the reason (e.g. disabled staging points at docs/QA.md).
        sendError(`Unable to isolate upload files: ${(error && error.message) || error}`, "EGO_OPERATION_FAILED");
        return { ok: true, value: null };
      }
    }
    uploadStage?.selected();
    cdp.forwardSdkMessage(message, { space, callerKey: callerKey(ctx), revision: callRevision, uploadStage, copies });
    return { ok: true, value: null };
  }

  async function handleEgoCall(call, ctx) {
    const id = call.method === "claimTaskSpace" ? call.args[0] : call.spaceId;
    const space = state.getSpace(id);
    if (!space || !visibleTo(space, ctx)) return dispatch(call, ctx);
    space.agentCalls = (space.agentCalls || 0) + 1;
    const before = space.control;
    const beforePaused = !!space.paused;
    try {
      return await dispatch(call, ctx);
    } finally {
      space.agentCalls--;
      if (before !== space.control || beforePaused !== !!space.paused) space.revision = (space.revision || 0) + 1;
    }
  }

  async function dispatch({ method, args, spaceId }, ctx) {
    ctx?.signal?.throwIfAborted();
    if (!ctx?.cachedOnly && !ctx?.liveOnly) wireSdk(ctx);
    if (method === "sendCDPMessage") {
      const result = await handleSendCdp(args[0], spaceId, ctx);
      if (audit) {
        let cdpMethod = "";
        try {
          cdpMethod = JSON.parse(args[0]).method || "";
        } catch {
          cdpMethod = "invalid";
        }
        audit.record({ event: "cdp", caller: ctx && ctx.caller, space: spaceId, method: cdpMethod });
      }
      return result;
    }
    if (audit && AUDITED_METHODS.has(method)) {
      const result = await handleEgoCallInner({ method, args, spaceId }, ctx);
      audit.record({
        event: "egoCall",
        caller: ctx && ctx.caller,
        space: spaceId,
        method,
        ok: !!(result && result.ok),
        code: result && result.code,
      });
      return result;
    }
    return handleEgoCallInner({ method, args, spaceId }, ctx);
  }

  async function handleEgoCallInner({ method, args, spaceId }, ctx) {
    const isTaskScoped = TASK_SCOPED.has(method);
    let space = null;
    if (isTaskScoped) {
      const resolved = resolveSpace(spaceId, ctx);
      if (resolved.error) return resolved.error;
      space = resolved.space;
      if (ctx && ctx.caller && ctx.caller.client) space.callerClient = ctx.caller.client;
      space.lastActiveAt = localIso();
      if (GATED_METHODS.has(method) && (space.control === "user" || space.paused)) {
        return fail(space.controlReason || (space.paused ? "paused" : "manual_takeover"), "EGO_TASK_SPACE_USER_IN_CONTROL");
      }
    }

    switch (method) {
      case "setUserAgent": {
        const first = typeof args[0] === "string" ? args[0].trim() : "";
        const opts = args[1] && typeof args[1] === "object" && !Array.isArray(args[1]) ? args[1] : {};
        for (const key of Object.keys(opts)) {
          if (!UA_OPTION_KEYS.has(key)) return fail(`unknown user-agent option: ${key}`, "EGO_INVALID_ARGUMENT");
        }
        // U-A: an unknown preset name must fail instead of silently becoming a
        // custom UA; custom UAs require the explicit "custom" preset + userAgent.
        if (!isKnownUaProfile(first) && !isCustomUaProfile(first)) {
          return fail(`unknown user-agent preset: ${first || "(empty)"} (use preset name, or "custom" with { userAgent })`, "EGO_INVALID_ARGUMENT");
        }
        const input = { ...opts, preset: first };
        if (opts.userAgent !== undefined) input.userAgent = opts.userAgent;
        if (opts.width !== undefined || opts.height !== undefined) {
          input.viewport = { width: opts.width, height: opts.height, deviceScaleFactor: opts.deviceScaleFactor, mobile: opts.mobile, touch: opts.touch };
        }
        const built = setUserAgentForSpace(space.id, input);
        if (!built.ok) return fail(built.message, "EGO_INVALID_ARGUMENT");
        const reload = opts.reload === true;
        await applyUaToSpace(space.id, { force: true, signal: ctx?.signal, reload });
        return { ok: true, value: uaConfigSummary(built.config) };
      }
      case "getUserAgent":
        return { ok: true, value: uaConfigSummary(spaceUaConfig(space.id)) };
      case "resetUserAgent": {
        const opts = args[0] && typeof args[0] === "object" && !Array.isArray(args[0]) ? args[0] : {};
        uaBySpace.delete(space.id);
        await applyUaToSpace(space.id, { force: true, signal: ctx?.signal, reload: opts.reload === true });
        return { ok: true, value: uaConfigSummary(defaultUaConfig()) };
      }
      case "listProfiles": {
        const caller = ctx && ctx.caller;
        if (caller && caller.tokenId) {
          const bound = caller.profileId || "default";
          const profiles = state.profiles().filter((p) => p.id === bound);
          return { ok: true, value: { profiles } };
        }
        return { ok: true, value: { profiles: state.profiles().filter(p => !p.id.startsWith("browse-")) } };
      }

      case "setRoute": {
        const [pattern, action] = args;
        const rule = compileRoute(pattern, action);
        if (!rule) return fail("page.route needs a pattern (string with * or RegExp) and an action: 'abort' | 'continue' | { status?, headers?, contentType?, body? }", "EGO_INVALID_ARGUMENT");
        const rules = routesBySpace.get(space.id) || [];
        if (rules.length >= MAX_ROUTE_RULES) {
          return fail(`page.route supports at most ${MAX_ROUTE_RULES} rules per task space`, "EGO_INVALID_ARGUMENT");
        }
        rules.push(rule);
        routesBySpace.set(space.id, rules);
        if (!await refreshNetworkPolicy(space.id)) {
          rules.splice(rules.indexOf(rule), 1);
          void refreshNetworkPolicy(space.id).catch(() => {});
          return fail("Network policy update failed, retry page.route", "EGO_OPERATION_FAILED");
        }
        return { ok: true, value: { rules: rules.length } };
      }

      case "clearRoutes": {
        const pattern = args[0];
        if (pattern === undefined) {
          routesBySpace.delete(space.id);
          void refreshNetworkPolicy().catch(() => {});
          return { ok: true, value: { rules: 0 } };
        }
        const probe = compileRoute(pattern, "continue");
        if (!probe) return fail("page.unroute needs a pattern string or RegExp", "EGO_INVALID_ARGUMENT");
        const rules = (routesBySpace.get(space.id) || []).filter((rule) => {
          const a = rule.matcher, b = probe.matcher;
          if (a.regex && b.regex) return a.regex.source !== b.regex.source || a.regex.flags !== b.regex.flags;
          if (a.glob && b.glob) return a.glob !== b.glob;
          if (a.needle && b.needle) return a.needle !== b.needle;
          return true;
        });
        if (rules.length) routesBySpace.set(space.id, rules);
        else routesBySpace.delete(space.id);
        void refreshNetworkPolicy().catch(() => {});
        return { ok: true, value: { rules: rules.length } };
      }

      case "getBrowserVersion":
        return { ok: true, value: { currentVersion: version || "unknown", updateAvailable: false } };

      // G5: what a caller can see about the bridge it is talking to. Only the
      // caller's own identity and space counts are included.
      case "bridgeInfo": {
        let chromeVersion = null;
        try {
          const info = await cdp.send("Browser.getVersion");
          chromeVersion = (info && info.product) || null;
        } catch {
          // browser briefly unavailable (restarting)
        }
        const caller = (ctx && ctx.caller) || {};
        const mine = state.spaces().filter((s) => visibleTo(s, ctx));
        return {
          ok: true,
          value: {
            app: "fn-agent-browser",
            version: version || "unknown",
            uptimeSec: Math.round(process.uptime()),
            chromeVersion,
            caller: {
              kind: caller.kind || (caller.tokenId ? "remote" : "local"),
              name: caller.tokenName || (Number.isInteger(caller.uid) ? `uid ${caller.uid}` : "dev"),
              client: caller.client || "",
            },
            // Z8: a remote caller only sees its own space count; the total is
            // other callers' business.
            spaces: caller.kind === "remote"
              ? { total: mine.length, mine: mine.length }
              : { total: state.spaces().length, mine: mine.length },
            remote: remotePort ? { host: (typeof remoteHost === "function" ? remoteHost() : remoteHost), port: remotePort } : null,
            networkIsolated: typeof networkIsolated === "function" ? !!networkIsolated() : networkIsolated === null ? null : !!networkIsolated,
            userAgentPresets: uaPresetList(),
          },
        };
      }

      case "listTaskSpaces":
        return listSpaces(ctx);

      case "createTaskSpace": {
        const name = args[0];
        const requestedProfile = args[1];
        const caller = ctx && ctx.caller;
        let profileId = "default";
        if (caller && caller.tokenId) {
          // N2: a remote token is bound to its own browser profile and cannot
          // create spaces in (or see) the default profile.
          profileId = caller.profileId || "default";
          if (requestedProfile !== undefined && requestedProfile !== "" && requestedProfile !== profileId) {
            return fail("Remote tokens are bound to their own browser profile", "EGO_OPERATION_FAILED");
          }
        } else if (requestedProfile !== undefined && requestedProfile !== "" && requestedProfile !== "default") {
          const match = state.profiles().find((p) => p.id === requestedProfile);
          if (!match || match.id.startsWith("browse-")) return fail("Profile not found", "EGO_PROFILE_NOT_FOUND");
          profileId = match.id;
        }
        const profile = state.profiles().find((p) => p.id === profileId);
        if (!profile) return fail("Profile not found", "EGO_PROFILE_NOT_FOUND");
        const clash = state.spaces().some((s) => visibleTo(s, ctx) && s.name === name);
        if (clash) {
          return fail(`A task space named "${name}" already exists`, "EGO_TASK_SPACE_NAME_IN_USE");
        }
        const id = state.allocateSpaceId();
        const newSpace = createSpace({
          id,
          name,
          profileId: profile.id,
          profileName: profile.name,
          tabs: [],
        });
        newSpace.caller = callerKey(ctx);
        if (caller && caller.client) newSpace.callerClient = caller.client;
        // Reserve the name while Chrome starts. Release it synchronously on
        // abort so the next round can retry before this launch completes.
        state.addSpace(newSpace);
        const discard = () => state.removeSpace(id);
        ctx?.signal?.addEventListener("abort", discard, { once: true });
        try {
          if (idle) await idle.wake(profile.id);
          await ensureProfile(profile.id);
          await createOwnedTarget(newSpace, "about:blank", ctx);
        } catch (error) {
          discard();
          return fail(`Could not create a tab: ${(error && error.message) || error}`, "EGO_OPERATION_FAILED");
        } finally {
          ctx?.signal?.removeEventListener("abort", discard);
        }
        return { ok: true, value: { taskId: name, id, name } };
      }

      case "claimTaskSpace": {
        const id = args[0];
        const target = state.getSpace(id);
        if (!target || !visibleTo(target, ctx)) {
          return fail(`Task space not found: ${id}`, "EGO_TASK_SPACE_NOT_FOUND");
        }
        // D5: a manual takeover or pause holds control until the user hands
        // back or resumes; the agent cannot claim it back on its own.
        if (target.userHold || target.paused) {
          return fail(target.controlReason || (target.paused ? "paused" : "manual_takeover"), "EGO_TASK_SPACE_USER_IN_CONTROL");
        }
        target.ownership = "agent";
        target.control = "agent";
        target.paused = false;
        target.pausedFrom = null;
        target.controlReason = null;
        target.revision = (target.revision || 0) + 1;
        if (typeof args[1] === "string" && target.browserUid === undefined) {
          target.name = args[1];
          target.taskId = args[1];
        }
        return { ok: true, value: { taskId: target.name, id: target.id, name: target.name } };
      }

      case "closeTaskSpace": {
        if (space.browserUid !== undefined) {
          return fail("Personal browsing space cannot be closed by an agent; call handOffTaskSpace or completeTaskSpace instead", "EGO_OPERATION_FAILED");
        }
        const infos = await targetInfos(space.profileId);
        ctx?.signal?.throwIfAborted();
        reconcileTabs(space, infos);
        const failed = new Set();
        for (const targetId of space.tabs) {
          ctx?.signal?.throwIfAborted();
          try {
            const result = await hubFor(space.profileId).send("Target.closeTarget", { targetId });
            if (result?.success === false) failed.add(targetId);
          } catch {
            failed.add(targetId);
          }
        }
        ctx?.signal?.throwIfAborted();
        if (failed.size) {
          // A target may already have disappeared between listing and closing.
          const remaining = await targetInfos(space.profileId);
          ctx?.signal?.throwIfAborted();
          const stillLive = new Set(remaining.map((t) => t.targetId));
          space.tabs = space.tabs.filter((id) => stillLive.has(id));
          if (!space.tabs.includes(space.activeTargetId)) space.activeTargetId = space.tabs[0] || null;
          if (space.tabs.some((id) => failed.has(id))) {
            return fail("Could not close all tabs. Retry closing the task space.", "EGO_OPERATION_FAILED");
          }
        }
        const id = space.id;
        removeSpace(id);
        void refreshNetworkPolicy().catch(() => {});
        return { ok: true, value: `${id} task space closed.` };
      }

      case "completeTaskSpace": {
        space.ownership = "user";
        space.control = "user";
        space.paused = false;
        space.pausedFrom = null;
        space.controlReason = "manual_takeover";
        space.userHold = space.browserUid !== undefined;
        space.revision = (space.revision || 0) + 1;
        return { ok: true, value: `${space.id} task space completed.` };
      }

      case "handOffTaskSpace": {
        space.control = "user";
        space.paused = false;
        space.pausedFrom = null;
        space.controlReason = "manual_takeover";
        space.ownership = "agentDelegatedToUser";
        space.revision = (space.revision || 0) + 1;
        return { ok: true, value: `${space.id} has been handed off to the user.` };
      }

      case "takeOverTaskSpace": {
        // D5: takeOverTaskSpace is the documented resume path after an
        // agent-initiated handOffTaskSpace, but it must not override a manual
        // takeover or pause made from the UI.
        if (space.userHold || space.paused) {
          return fail(space.controlReason || (space.paused ? "paused" : "manual_takeover"), "EGO_TASK_SPACE_USER_IN_CONTROL");
        }
        space.control = "agent";
        space.paused = false;
        space.pausedFrom = null;
        space.controlReason = null;
        space.ownership = "agent";
        space.revision = (space.revision || 0) + 1;
        return { ok: true, value: `${space.id} has been taken over by the agent.` };
      }

      case "setAgentTaskState": {
        space.agentState = args[0];
        return { ok: true, value: `${space.id} state updated.` };
      }

      case "animationHighlightMouseToPosition":
        return { ok: true, value: `${space.id} mouse highlight shown.` };

      case "listTabs": {
        const infos = await targetInfos(space.profileId);
        ctx?.signal?.throwIfAborted();
        const byId = reconcileTabs(space, infos);
        return {
          ok: true,
          value: {
            tabs: space.tabs.map((targetId, index) => {
              const info = byId.get(targetId);
              const tab = {
                index,
                targetId,
                url: info?.url || "",
                title: info?.title || "",
                active: targetId === space.activeTargetId,
              };
              if (info?.openerId) tab.openerId = info.openerId;
              return tab;
            }),
          },
        };
      }

      case "createTab": {
        const url = args[0] || "about:blank";
        const blockedMessage = await checkTargetUrl(url);
        if (blockedMessage) return fail(blockedMessage, "EGO_OPERATION_FAILED");
        const targetId = await createOwnedTarget(space, url, ctx);
        return { ok: true, value: { targetId } };
      }

      case "snapshot": {
        const targetId = space.activeTargetId;
        if (!targetId) return fail("No active tab in task space", "EGO_WEB_CONTENTS_UNAVAILABLE");
        try {
          const value = await captureSnapshot({ cdp: hubFor(space.profileId), targetId, options: args[0] || {} });
          return { ok: true, value };
        } catch (error) {
          return fail(
            (error && error.message) || String(error),
            (error && error.code) || "EGO_SNAPSHOT_FAILED",
          );
        }
      }

      default:
        return fail(`Unknown method: ${method}`, "EGO_OPERATION_FAILED");
    }
  }

  async function describeSpaces() {
    // A failed profile enumeration must not look like a successful empty list.
    const pending = new Map();
    const descriptions = new Map();
    for (const space of state.spaces()) {
      const id = space.profileId || "default";
      if (!pending.has(id)) pending.set(id, targetInfos(id).catch(() => null));
      descriptions.set(space, { tabs: [...space.tabs], active: space.activeTargetId });
    }
    const results = new Map(await Promise.all([...pending].map(async ([id, task]) => [id, await task])));
    return state.spaces().map((space) => {
      const infos = results.get(space.profileId || "default");
      const before = descriptions.get(space);
      // Don't overwrite a newer tab selection or creation with an old poll.
      const unchanged = before && before.active === space.activeTargetId && before.tabs.length === space.tabs.length
        && before.tabs.every((id, i) => id === space.tabs[i]);
      const byId = infos && unchanged ? reconcileTabs(space, infos) : new Map();
      return {
        id: space.id,
        name: space.name,
        control: space.control,
        controlState: controlStateOf(space),
        paused: !!space.paused,
        pausedFrom: space.pausedFrom || null,
        revision: space.revision || 0,
        browserUid: space.browserUid ?? null,
        isPersonal: space.browserUid !== undefined,
        delegatedTo: space.delegatedTo || null,
        profileId: space.profileId || "default",
        profileName: space.profileName || "",
        ownership: space.ownership,
        controlReason: space.controlReason,
        agentState: space.agentState,
        caller: space.caller || null,
        callerClient: space.callerClient || "",
        lastActiveAt: space.lastActiveAt || null,
        userAgent: uaConfigSummary(spaceUaConfig(space.id)),
        activeTargetId: space.activeTargetId,
        tabs: space.tabs.map((targetId) => {
          const info = byId.get(targetId);
          const url = info?.url || "";
          return {
            targetId,
            url,
            title: info?.title || "",
            active: targetId === space.activeTargetId,
            sensitive: isSensitiveUrl(url),
          };
        }),
      };
    });
  }

  function removeSpace(id) {
    state.removeSpace(id);
    routesBySpace.delete(id);
    uaBySpace.delete(id);
    manualViewportBySpace.delete(id);
    manualTouchBySpace.delete(id);
  }

  function cancelPendingForSpace(space) {
    if (!space) return 0;
    try {
      return hubFor(space.profileId).current?.dropSdkPendingForSpace?.(space) || 0;
    } catch {
      return 0;
    }
  }

  function reclaimPersonalSpace(space) {
    if (!space || space.browserUid === undefined) return;
    cancelPendingForSpace(space);
    space.caller = `browser:${space.browserUid}`;
    space.delegatedTo = null;
    space.control = "user";
    space.paused = false;
    space.pausedFrom = null;
    space.userHold = true;
    space.ownership = "user";
    space.controlReason = "manual_takeover";
    space.revision = (space.revision || 0) + 1;
  }

  async function cleanupSpacesForCaller(key) {
    if (!key) return;
    const owned = state.spaces().filter((s) => s.caller === key);
    let cleanupFailed = false;
    await Promise.all(owned.map(async (space) => {
      if (space.browserUid !== undefined) {
        reclaimPersonalSpace(space);
        return;
      }
      // An exclusive profile will be stopped wholesale. In a shared browser
      // close only the departing caller's pages, including known popups.
      const shared = key.startsWith("uid:") || state.profileTokenBound(space.profileId) ||
        state.spaces().some((s) => s.profileId === space.profileId && s.caller !== key);
      try {
        if (!shared) return;
        const hub = hubFor(space.profileId);
        const result = await hub.send("Target.getTargets", {}, undefined, 2000).catch(() => null);
        if (Array.isArray(result?.targetInfos)) reconcileTabs(space, result.targetInfos);
        await Promise.all(space.tabs.map((targetId) =>
          hub.send("Target.closeTarget", { targetId }, undefined, 2000).catch(() => { cleanupFailed = true; })));
      } finally {
        removeSpace(space.id);
      }
    }));
    if (owned.length) void refreshNetworkPolicy().catch(() => {});
    if (cleanupFailed) throw new Error("caller tab cleanup incomplete");
  }

  // Z11: reset only the sessions that belong to one profile's spaces. A new
  // profile's first Chrome launch must not wipe the other profiles' sessions
  // (that silently interrupted their running rounds).
  function resetSessions(profileId) {
    // R2: only the restarted profile's hub loses its snapshot sessions.
    try {
      if (profileId) resetSnapshotSessions(hubFor(profileId));
      else resetSnapshotSessions();
    } catch { /* ignore */ }
    if (!profileId) {
      sessionToTarget.clear();
      policyApplied.clear();
      urlsBlocked.clear();
      policyPending.clear();
      uaApplied.clear();
      manualViewportBySpace.clear();
      manualTouchBySpace.clear();
      automationSuppressed.clear();
      routesBySpace.clear();
      return;
    }
    const targets = new Set();
    for (const space of state.spaces()) {
      if ((space.profileId || "default") !== profileId) continue;
      for (const targetId of space.tabs) targets.add(targetId);
    }
    for (const [sessionId, targetId] of [...sessionToTarget.entries()]) {
      if (!targets.has(targetId)) continue;
      sessionToTarget.delete(sessionId);
      policyPending.delete(sessionId);
      policyApplied.delete(sessionId);
      urlsBlocked.delete(sessionId);
      uaApplied.delete(sessionId);
      automationSuppressed.delete(sessionId);
    }
    for (const spaceId of [...routesBySpace.keys()]) {
      const space = state.getSpace(spaceId);
      if (!space || (space.profileId || "default") === profileId) routesBySpace.delete(spaceId);
    }
  }

  const browsePending = new Map();

  async function openBrowse(uid) {
    const profileId = state.personalProfile(uid);
    const existing = state.spaces().find(s => s.profileId === profileId && s.browserUid === uid);
    if (existing) {
      if (idle?.sleeping(profileId)) {
        await idle.wake(profileId);
      }
      if (existing.tabs.length) {
        return { space: existing, restored: false, skippedSensitive: 0, positions: {} };
      }
    }
    const space = existing || createSpace({ id: state.allocateSpaceId(), name: "独立浏览", profileId, profileName: "独立浏览", tabs: [] });
    if (!existing) {
      Object.assign(space, {
        browserUid: uid,
        caller: "browser:" + uid,
        delegatedTo: null,
        mode: "browse",
        control: "user",
        paused: false,
        pausedFrom: null,
        userHold: true,
        ownership: "user",
        controlReason: "manual_takeover",
        starting: true,
        revision: 1,
      });
      state.addSpace(space);
    } else {
      space.starting = true;
    }
    try {
      await idle?.wake(profileId);
      await ensureProfile(profileId);
      const saved = state.getBrowseSession?.(uid) || null;
      let skippedSensitive = saved?.skippedSensitive || 0;
      const positions = {};
      if (saved && saved.tabs.length > 0) {
        for (const tab of saved.tabs) {
          const safeUrl = safeRestoreUrl(tab.url);
          if (!safeUrl) {
            skippedSensitive += 1;
            const id = await createOwnedTarget(space, "about:blank");
            positions[id] = { scrollX: 0, scrollY: 0, skippedSensitive: true };
            continue;
          }
          let openUrl = safeUrl;
          if (openUrl !== "about:blank" && await checkTargetUrl(openUrl)) {
            openUrl = "about:blank";
          }
          const id = await createOwnedTarget(space, openUrl);
          if (openUrl !== "about:blank") {
            positions[id] = { scrollX: tab.scrollX || 0, scrollY: tab.scrollY || 0 };
          }
        }
        space.activeTargetId = space.tabs[saved.activeIndex] || space.tabs[0] || null;
        return { space, restored: true, skippedSensitive, positions };
      }
      await createOwnedTarget(space, "about:blank");
      return { space, restored: false, skippedSensitive: 0, positions };
    } catch (error) {
      if (!existing) removeSpace(space.id);
      throw error;
    } finally {
      space.starting = false;
    }
  }

  return {
    handleEgoCall,
    cancelPendingForSpace,
    reclaimPersonalSpace,
    busy: space => !!(space.agentCalls > 0 || hubFor(space.profileId).current?.hasPendingFor?.(space)),
    browse(uid) {
      if (browsePending.has(uid)) return browsePending.get(uid);
      const p = openBrowse(uid).finally(() => browsePending.delete(uid));
      browsePending.set(uid, p);
      return p;
    },
    describeSpaces,
    hasSessionOverrides(id) {
      return routesBySpace.has(id) || uaBySpace.has(id) || manualViewportBySpace.has(id) || manualTouchBySpace.has(id);
    },
    refreshNetworkPolicy,
    resolveEventOwner,
    resetSessions,
    cleanupSpacesForCaller,
    forgetSender,
    setUserAgentForSpace,
    async resetUserAgentForSpace(spaceId, { reload = false } = {}) {
      uaBySpace.delete(spaceId);
      await applyUaToSpace(spaceId, { force: true, reload });
      return { ok: true, config: defaultUaConfig() };
    },
    applyUserAgentToSpace: (spaceId, opts) => applyUaToSpace(spaceId, opts || {}),
    getUserAgentForSpace(spaceId) {
      if (!spaceId || !state.getSpace(spaceId)) return null;
      return uaConfigSummary(spaceUaConfig(spaceId));
    },
  };
}
