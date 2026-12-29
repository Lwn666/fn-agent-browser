import { CdpConnection } from "./cdp.mjs";

/**
 * A stable CDP handle that survives a Chrome restart.
 *
 * The bridge, the viewer and the bindings register listeners and send commands
 * through this object. When Chrome exits, the hub relaunches it and re-applies
 * every listener to the new connection, so a crashed browser no longer leaves
 * the app answering every round with "CDP connection closed" until someone
 * restarts the whole package (finding G17).
 */
export function createCdpHub({ launch, onReady = null, onRestart = null, onLost = null, retryDelayMs = 1000, maxRetries = 5 }) {
  let conn = null;
  let hasConnected = false;
  let closing = false;
  let ownerResolver = null;
  let recovering = null;
  const listeners = {
    event: [],
    sdk: [],
    sdkSendError: [],
    sdkResponse: [],
    close: [],
  };

  function attach(connection) {
    conn = connection;
    hasConnected = true;
    if (ownerResolver && connection.setEventOwnerResolver) connection.setEventOwnerResolver(ownerResolver);
    for (const fn of listeners.event) connection.onEvent(fn);
    for (const fn of listeners.sdk) connection.onSdkMessage(fn);
    for (const fn of listeners.sdkSendError) connection.onSdkSendError(fn);
    for (const fn of listeners.sdkResponse) connection.onSdkResponse(fn);
    connection.onClose(() => {
      if (closing || conn !== connection) return;
      conn = null;
      for (const fn of listeners.close) {
        try {
          fn();
        } catch {
          // keep notifying the rest
        }
      }
      void recover();
    });
  }

  async function recover() {
    if (closing || recovering) return recovering;
    recovering = (async () => {
      if (onLost) onLost();
      for (let attempt = 0; attempt <= maxRetries && !closing; attempt++) {
        try {
          const chrome = await launch();
          const next = CdpConnection.fromPipe(chrome.readStream, chrome.writeStream);
          if (closing) {
            next.close();
            return;
          }
          const restarted = hasConnected;
          attach(next);
          if (onReady) onReady(chrome);
          if (restarted && onRestart) onRestart(chrome);
          return;
        } catch (error) {
          if (closing) return;
          process.stderr.write(`[cdp-hub] restart attempt ${attempt + 1} failed: ${error.message}\n`);
          await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
        }
      }
    })().finally(() => {
      recovering = null;
    });
    return recovering;
  }

  const hub = {
    get connected() {
      return conn !== null;
    },
    get current() {
      return conn;
    },
    async connect(connection) {
      attach(connection);
    },
    /** Used at startup so a failed first launch is not silently ignored. */
    async ensure() {
      if (conn) return conn;
      await recover();
      return conn;
    },
    send(method, params = {}, sessionId = undefined, timeoutMs = undefined, signal = undefined) {
      if (!conn) return Promise.reject(new Error("CDP connection closed"));
      return conn.send(method, params, sessionId, timeoutMs, signal);
    },
    forwardSdkMessage(rawJson, context) {
      if (!conn) return;
      conn.forwardSdkMessage(rawJson, context);
    },
    dropSdkPending(callerKey = null) {
      if (conn) conn.dropSdkPending(callerKey);
    },
    onEvent(fn) {
      listeners.event.push(fn);
      if (conn) conn.onEvent(fn);
    },
    onSdkMessage(fn) {
      listeners.sdk.push(fn);
      if (conn) conn.onSdkMessage(fn);
    },
    onSdkSendError(fn) {
      listeners.sdkSendError.push(fn);
      if (conn) conn.onSdkSendError(fn);
    },
    onSdkResponse(fn) {
      listeners.sdkResponse.push(fn);
      if (conn) conn.onSdkResponse(fn);
    },
    onClose(fn) {
      listeners.close.push(fn);
    },
    setEventOwnerResolver(fn) {
      ownerResolver = fn;
      if (conn && conn.setEventOwnerResolver) conn.setEventOwnerResolver(fn);
    },
    suspend() {
      if (closing || recovering || !conn) return false;
      const previous = conn;
      conn = null; // disarm automatic recovery before closing the pipe
      previous.close();
      for (const fn of listeners.close) {
        try { fn(); } catch { /* notify remaining listeners */ }
      }
      return true;
    },
    close() {
      closing = true;
      if (conn) conn.close();
      conn = null;
      return recovering;
    },
  };
  return hub;
}
