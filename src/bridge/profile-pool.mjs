import { notifyListeners } from "./cdp.mjs";
import { createCdpHub } from "./cdp-hub.mjs";

/**
 * G10: one Chrome process per browser profile.
 *
 * The default profile keeps the historical `chrome-profile` directory (and its
 * saved logins). Any other profile gets its own user-data-dir under
 * `<home>/profiles/<id>/chrome-profile`, its own Chrome process and its own CDP
 * hub, so cookies and storage never cross profiles. Remote tokens are bound to
 * their own profile (see state.mjs), so a remote agent cannot read the default
 * profile's login state.
 *
 * This object exposes the same surface as a single cdp-hub (send, forwardSdkMessage,
 * onEvent, ...) routing by sessionId / context, plus explicit `forProfile()` and
 * `ensure()` for browser-level commands that need a profile context.
 */
export function createProfilePool({ onRemove, launch, onRestart, onHubCreated, onHubReady, onHubClose = null }) {
  const entries = new Map(); // profileId -> { hub, chrome }
  const listeners = { event: [], sdk: [], sdkSendError: [], sdkResponse: [], close: [] };
  const sessionHub = new Map();
  let ownerResolver = null;
  let hubCreatedHook = typeof onHubCreated === "function" ? onHubCreated : null;
  let closing = false;

  function rememberSession(msg) {
    if (!msg || typeof msg !== "object") return;
    if (typeof msg.sessionId === "string" && msg.sessionId) {
      const hub = msg.__hub;
      if (hub) sessionHub.set(msg.sessionId, hub);
    }
  }

  function forgetSession(msg, hub) {
    if (!msg || typeof msg !== "object" || msg.method !== "Target.detachedFromTarget") return;
    const sid = msg.params && msg.params.sessionId;
    if (typeof sid === "string" && sessionHub.get(sid) === hub) sessionHub.delete(sid);
  }

  function forgetHubSessions(hub) {
    for (const [sid, h] of [...sessionHub.entries()]) {
      if (h === hub) sessionHub.delete(sid);
    }
  }

  function attachHub(profileId, hub) {
    hub.onEvent((msg) => {
      if (msg && typeof msg === "object" && msg.sessionId) sessionHub.set(msg.sessionId, hub);
      forgetSession(msg, hub);
      notifyListeners(listeners.event, msg);
    });
    hub.onSdkMessage((message, owner) => {
      try {
        const parsed = JSON.parse(message);
        if (parsed && typeof parsed === "object") {
          if (parsed.sessionId) sessionHub.set(parsed.sessionId, hub);
          if (parsed.params && typeof parsed.params.sessionId === "string") {
            sessionHub.set(parsed.params.sessionId, hub);
          }
          forgetSession(parsed, hub);
        }
      } catch {
        // not JSON; forward as-is
      }
      notifyListeners(listeners.sdk, message, owner);
    });
    hub.onClose?.(() => {
      // S-L1: Chrome exit invalidates every session belonging to this hub.
      forgetHubSessions(hub);
      if (typeof onHubClose === "function") {
        try { onHubClose(profileId, hub); } catch { /* ignore */ }
      }
    });
    hub.onSdkSendError((message, code) => {
      notifyListeners(listeners.sdkSendError, message, code);
    });
    hub.onSdkResponse((meta, response) => {
      if (response && response.result && typeof response.result.sessionId === "string") {
        sessionHub.set(response.result.sessionId, hub);
      }
      notifyListeners(listeners.sdkResponse, meta, response);
    });
    if (ownerResolver) hub.setEventOwnerResolver(ownerResolver);
    if (hubCreatedHook) {
      try {
        hubCreatedHook(profileId, hub);
      } catch {
        // hook errors must not break hub creation
      }
    }
  }

  function forProfile(profileId) {
    const id = typeof profileId === "string" && profileId ? profileId : "default";
    let entry = entries.get(id);
    if (entry) return entry.hub;
    entry = { hub: null, chrome: null };
    const hub = createCdpHub({
      launch: async () => {
        if (closing) throw new Error("bridge is closing");
        const chrome = await launch(id);
        entry.chrome = chrome;
        return chrome;
      },
      onReady: () => {
        // Runs once per attached connection, including automatic recovery.
        if (typeof onHubReady === "function") {
          try { onHubReady(id, hub); } catch { /* policy hooks are best effort */ }
        }
      },
      onRestart: () => {
        if (onRestart) onRestart(id);
      },
    });
    entry.hub = hub;
    entries.set(id, entry);
    attachHub(id, hub);
    return hub;
  }

  async function ensure(profileId) {
    const id = typeof profileId === "string" && profileId ? profileId : "default";
    const hub = forProfile(id);
    if (!hub.connected) await hub.ensure();
    if (!hub.connected) throw new Error(`browser profile ${id} failed to start`);
    return hub;
  }

  function defaultHub() {
    return forProfile("default");
  }

  function hubForSession(sessionId) {
    if (sessionId && sessionHub.has(sessionId)) return sessionHub.get(sessionId);
    return defaultHub();
  }

  // Every hub created through this pool is wired in attachHub(), which forwards
  // its events to these listener lists, so registering only appends the fn.
  function register(list, fn) {
    if (typeof fn !== "function") return;
    list.push(fn);
  }

  async function dispose(entry) {
    // close() marks the hub closed synchronously. A launch already in flight
    // can still publish its Chrome handle before the recovery promise settles.
    try { await entry.hub.close(); } catch { /* best effort */ }
    try { await entry.chrome?.close(); } catch { /* best effort */ }
  }

  const facade = {
    forProfile,
    ensure,
    profiles() {
      return [...entries.keys()];
    },
    connected() {
      return defaultHub().connected;
    },
    get current() {
      return defaultHub().current;
    },
    send(method, params = {}, sessionId = undefined) {
      return hubForSession(sessionId).send(method, params, sessionId);
    },
    forwardSdkMessage(rawJson, context) {
      const profileId = context && context.space ? context.space.profileId : "default";
      forProfile(profileId).forwardSdkMessage(rawJson, context);
    },
    dropSdkPending(callerKey = null) {
      for (const entry of entries.values()) {
        if (entry.hub) entry.hub.dropSdkPending(callerKey);
      }
    },
    onEvent(fn) {
      register(listeners.event, fn);
    },
    onSdkMessage(fn) {
      register(listeners.sdk, fn);
    },
    onSdkSendError(fn) {
      register(listeners.sdkSendError, fn);
    },
    onSdkResponse(fn) {
      register(listeners.sdkResponse, fn);
    },
    onHubCreated(fn) {
      hubCreatedHook = typeof fn === "function" ? fn : null;
    },
    setEventOwnerResolver(fn) {
      ownerResolver = typeof fn === "function" ? fn : null;
      for (const entry of entries.values()) {
        if (entry.hub) entry.hub.setEventOwnerResolver(ownerResolver);
      }
    },
    async suspend(profileId, connection) {
      const entry = entries.get(profileId);
      if (!entry || entry.hub.current !== connection || !entry.hub.suspend()) return false;
      await entry.chrome.close();
      return true;
    },
    async remove(profileId) {
      if (typeof profileId !== "string" || !profileId || profileId === "default") return false;
      const entry = entries.get(profileId);
      if (!entry) return false;
      onRemove?.(profileId);
      entries.delete(profileId);
      forgetHubSessions(entry.hub);
      await dispose(entry);
      return true;
    },
    async close() {
      closing = true;
      sessionHub.clear();
      await Promise.all([...entries.values()].map(dispose));
    },
  };
  return facade;
}
