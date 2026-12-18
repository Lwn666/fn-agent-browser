const SDK_ID_BASE = 10_000_000;

export class CdpConnection {
  static connect(wsUrl) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      ws.addEventListener("open", () => resolve(new CdpConnection(ws)), { once: true });
      ws.addEventListener(
        "error",
        () => reject(new Error(`CDP connection failed: ${wsUrl}`)),
        { once: true },
      );
    });
  }

  #ws;
  #nextId = 1;
  #nextSdkId = SDK_ID_BASE;
  #pending = new Map();
  #sdkPending = new Map();
  #eventListeners = [];
  #sdkListeners = [];
  #sdkSendErrorListeners = [];

  constructor(ws) {
    this.#ws = ws;
    ws.addEventListener("message", (event) => this.#onMessage(String(event.data)));
    ws.addEventListener("close", () => {
      for (const { reject } of this.#pending.values()) reject(new Error("CDP connection closed"));
      this.#pending.clear();
    });
  }

  #onMessage(text) {
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (msg.id !== undefined) {
      const internal = this.#pending.get(msg.id);
      if (internal) {
        this.#pending.delete(msg.id);
        if (msg.error) internal.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else internal.resolve(msg.result);
        return;
      }
      const sdkId = this.#sdkPending.get(msg.id);
      if (sdkId !== undefined) {
        this.#sdkPending.delete(msg.id);
        msg.id = sdkId;
        this.#emitSdk(JSON.stringify(msg));
      }
      return;
    }
    for (const fn of this.#eventListeners) fn(msg);
    this.#emitSdk(text);
  }

  #emitSdk(text) {
    for (const fn of this.#sdkListeners) fn(text);
  }

  #emitSdkSendError(message, code) {
    for (const fn of this.#sdkSendErrorListeners) fn(message, code);
  }

  send(method, params = {}, sessionId = undefined) {
    const id = this.#nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#ws.send(JSON.stringify(payload));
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

  forwardSdkMessage(rawJson) {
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
      this.#ws.send(rawJson);
      return;
    }
    const sdkId = msg.id;
    const browserId = this.#nextSdkId++;
    this.#sdkPending.set(browserId, sdkId);
    this.#ws.send(JSON.stringify({ ...msg, id: browserId }));
  }

  close() {
    try {
      this.#ws.close();
    } catch {
      // already closed
    }
  }
}
