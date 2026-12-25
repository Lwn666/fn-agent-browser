const SDK_ID_BASE = 10_000_000;
const DEFAULT_CDP_TIMEOUT_MS = 30000;

function cdpTimeoutMs() {
  const raw = process.env.FNAB_CDP_TIMEOUT_MS;
  if (raw === undefined || raw === "") return DEFAULT_CDP_TIMEOUT_MS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_CDP_TIMEOUT_MS;
}

class WebSocketTransport {
  #ws;
  #onMessage = () => {};
  #onClose = () => {};
  constructor(ws) {
    this.#ws = ws;
    ws.addEventListener("message", (event) => this.#onMessage(String(event.data)));
    ws.addEventListener("close", () => this.#onClose());
  }
  setHandlers(onMessage, onClose) {
    this.#onMessage = onMessage;
    this.#onClose = onClose;
  }
  send(text) {
    this.#ws.send(text);
  }
  close() {
    try {
      this.#ws.close();
    } catch {
      // already closed
    }
  }
}

/**
 * CDP over Chrome's --remote-debugging-pipe: commands go to fd 3 and responses
 * come from fd 4, NUL-delimited. There is no listening port at all, so a local
 * process (a remote agent script running as the app user) cannot scan for the
 * DevTools port and drive the browser directly, bypassing the bridge policy.
 */
class PipeTransport {
  #write;
  #read;
  #onMessage = () => {};
  #onClose = () => {};
  #buffer = "";
  constructor(readStream, writeStream) {
    this.#write = writeStream;
    this.#read = readStream;
    readStream.setEncoding("utf8");
    readStream.on("data", (chunk) => {
      this.#buffer += chunk;
      let index;
      while ((index = this.#buffer.indexOf("\0")) >= 0) {
        const text = this.#buffer.slice(0, index);
        this.#buffer = this.#buffer.slice(index + 1);
        if (text) this.#onMessage(text);
      }
    });
    const closed = () => this.#onClose();
    readStream.on("end", closed);
    readStream.on("close", closed);
    readStream.on("error", closed);
    writeStream.on("error", () => {});
  }
  setHandlers(onMessage, onClose) {
    this.#onMessage = onMessage;
    this.#onClose = onClose;
  }
  send(text) {
    this.#write.write(`${text}\0`);
  }
  close() {
    try {
      this.#write.end();
    } catch {
      // already closed
    }
  }
}

export class CdpConnection {
  static connect(wsUrl) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      ws.addEventListener("open", () => resolve(new CdpConnection(new WebSocketTransport(ws))), { once: true });
      ws.addEventListener(
        "error",
        () => reject(new Error(`CDP connection failed: ${wsUrl}`)),
        { once: true },
      );
    });
  }

  /** Connect over the remote-debugging pipe (Chrome's stdio fds 3 and 4). */
  static fromPipe(readStream, writeStream) {
    return new CdpConnection(new PipeTransport(readStream, writeStream));
  }

  #transport;
  #nextId = 1;
  #nextSdkId = SDK_ID_BASE;
  #pending = new Map();
  #sdkPending = new Map();
  // Retain only the wire id, never a cancelled caller or its space.
  #abandonedCreates = new Set();
  #eventListeners = [];
  #sdkListeners = [];
  #sdkSendErrorListeners = [];
  #sdkResponseListeners = [];
  #closeListeners = [];
  // Resolves which caller (uid/token key) owns a CDP event, so responses and
  // events reach the host process that produced them instead of whichever
  // caller happened to speak last.
  #eventOwner = null;
  #closed = false;

  constructor(transport) {
    this.#transport = transport;
    transport.setHandlers(
      (text) => this.#onMessage(text),
      () => this.#finishClose(),
    );
  }

  #finishClose() {
    if (this.#closed) return;
    this.#closed = true;
    for (const { reject } of this.#pending.values()) reject(new Error("CDP connection closed"));
    this.#pending.clear();
    this.#sdkPending.clear();
    this.#abandonedCreates.clear();
    for (const fn of this.#closeListeners) {
      try {
        fn();
      } catch {
        // a close listener must not break the others
      }
    }
  }

  #onMessage(text) {
    if (this.#closed) return;
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (msg.id !== undefined) {
      if (this.#abandonedCreates.delete(msg.id)) {
        const targetId = msg.result?.targetId;
        if (targetId) this.send("Target.closeTarget", { targetId }).catch(() => {});
        return;
      }
      const internal = this.#pending.get(msg.id);
      if (internal) {
        this.#pending.delete(msg.id);
        if (msg.error) internal.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else internal.resolve(msg.result);
        return;
      }
      const pendingEntry = this.#sdkPending.get(msg.id);
      if (pendingEntry !== undefined) {
        this.#sdkPending.delete(msg.id);
        const sdkId = pendingEntry.sdkId;
        msg.id = sdkId;
        for (const fn of this.#sdkResponseListeners) fn(pendingEntry.meta, msg);
        this.#emitSdk(JSON.stringify(msg), pendingEntry.callerKey || null);
      }
      return;
    }
    for (const fn of this.#eventListeners) fn(msg);
    let owner = null;
    if (this.#eventOwner) {
      try {
        owner = this.#eventOwner(msg) || null;
      } catch {
        owner = null;
      }
    }
    this.#emitSdk(text, owner);
  }

  #emitSdk(text, owner = null) {
    for (const fn of this.#sdkListeners) fn(text, owner);
  }

  #emitSdkSendError(message, code) {
    for (const fn of this.#sdkSendErrorListeners) fn(message, code);
  }

  /** Set the resolver that maps a CDP event to its owning caller key. */
  setEventOwnerResolver(fn) {
    this.#eventOwner = typeof fn === "function" ? fn : null;
  }

  send(method, params = {}, sessionId = undefined, timeoutMs = undefined, signal = undefined) {
    // M8: a closed connection must fail immediately instead of waiting out the
    // full 30s CDP timeout.
    if (this.#closed) return Promise.reject(new Error("CDP connection closed"));
    if (signal?.aborted) return Promise.reject(signal.reason);
    const id = this.#nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    const limit = timeoutMs === undefined ? cdpTimeoutMs() : timeoutMs;
    return new Promise((resolve, reject) => {
      let timer = null;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const entry = {
        resolve(value) { cleanup(); resolve(value); },
        reject(error) { cleanup(); reject(error); },
      };
      const abandon = (error) => {
        if (!this.#pending.delete(id)) return;
        if (method === "Target.createTarget") this.#abandonedCreates.add(id);
        entry.reject(error);
      };
      const onAbort = () => abandon(signal.reason);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (limit > 0) {
        // D1: a frozen page or wedged Chrome must not leave a bridge-side CDP
        // call pending forever.
        timer = setTimeout(() => {
          const error = new Error(`CDP command ${method} timed out after ${limit}ms`);
          error.code = "EGO_OPERATION_FAILED";
          abandon(error);
        }, limit);
        timer.unref?.();
      }
      this.#pending.set(id, entry);
      try {
        this.#transport.send(JSON.stringify(payload));
      } catch (error) {
        // M8: a synchronous write failure (e.g. broken pipe) also rejects now
        // rather than leaving the entry pending until the timeout.
        this.#pending.delete(id);
        entry.reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  onEvent(fn) {
    this.#eventListeners.push(fn);
  }

  onSdkMessage(fn) {
    this.#sdkListeners.push(fn);
  }

  onSdkSendError(fn) {
    this.#sdkSendErrorListeners.push(fn);
  }

  onSdkResponse(fn) {
    this.#sdkResponseListeners.push(fn);
  }

  /** Called once when the underlying transport closes (Chrome exited). */
  onClose(fn) {
    this.#closeListeners.push(fn);
  }

  /**
   * Drop forwarded SDK requests belonging to a caller (or all when callerKey
   * is null). Called when that caller's host process is replaced or a round
   * ends: a late CDP response must not be delivered to a new host whose SDK
   * restarts its request ids from 1.
   */
  dropSdkPending(callerKey = null) {
    for (const [id, entry] of [...this.#sdkPending.entries()]) {
      if (callerKey !== null && entry.callerKey !== callerKey) continue;
      if (entry.meta.method === "Target.createTarget") this.#abandonedCreates.add(id);
      this.#sdkPending.delete(id);
    }
  }

  forwardSdkMessage(rawJson, context) {
    if (this.#closed) {
      this.#emitSdkSendError("CDP connection closed", "EGO_OPERATION_FAILED");
      return;
    }
    let msg;
    try {
      msg = JSON.parse(rawJson);
    } catch {
      this.#emitSdkSendError("Invalid CDP message", "EGO_INVALID_ARGUMENT");
      return;
    }
    if (!msg || typeof msg !== "object" || typeof msg.method !== "string") {
      this.#emitSdkSendError("Invalid CDP message", "EGO_INVALID_ARGUMENT");
      return;
    }
    if (msg.id === undefined) {
      this.#transport.send(rawJson);
      return;
    }
    const browserId = this.#nextSdkId++;
    // Z17: forwarded SDK requests are timed by the SDK itself (its own
    // per-request timeout, including long page.cdp / page.goto waits), so the
    // bridge must not drop the bookkeeping entry on a 30s timer — that would
    // swallow the late response and fail the call early.
    this.#sdkPending.set(browserId, {
      sdkId: msg.id,
      callerKey: context && context.callerKey ? context.callerKey : null,
      meta: { method: msg.method, params: msg.params || {}, context },
    });
    this.#transport.send(JSON.stringify({ ...msg, id: browserId }));
  }

  close() {
    if (this.#closed) return;
    this.#finishClose();
    this.#transport.close();
  }
}
