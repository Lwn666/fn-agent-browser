function argError(message) {
  return Object.assign(new TypeError(message), { error_code: "EGO_INVALID_ARGUMENT" });
}

function noArgs(name) {
  return (args) => {
    if (args.length > 0) throw argError(`${name} takes no arguments`);
  };
}

const VALIDATORS = {
  listProfiles: noArgs("listProfiles"),
  listTaskSpaces: noArgs("listTaskSpaces"),
  closeTaskSpace: noArgs("closeTaskSpace"),
  completeTaskSpace: noArgs("completeTaskSpace"),
  handOffTaskSpace: noArgs("handOffTaskSpace"),
  takeOverTaskSpace: noArgs("takeOverTaskSpace"),
  listTabs: noArgs("listTabs"),
  getBrowserVersion: noArgs("getBrowserVersion"),
  bridgeInfo: noArgs("bridgeInfo"),
  setRoute(args) {
    if (args.length !== 2) throw argError("setRoute takes a pattern and an action");
    const [pattern, action] = args;
    const patternOk = (typeof pattern === "string" && pattern.length > 0) ||
      (pattern && typeof pattern === "object" && typeof pattern.source === "string");
    if (!patternOk) throw argError("setRoute pattern must be a non-empty string or RegExp");
    const actionOk = action === "abort" || action === "continue" ||
      (action && typeof action === "object" && !Array.isArray(action));
    if (!actionOk) throw argError("setRoute action must be 'abort', 'continue' or an object");
  },
  clearRoutes(args) {
    if (args.length > 1) throw argError("clearRoutes takes at most a pattern");
    if (args.length === 1 && args[0] !== undefined) {
      const pattern = args[0];
      const ok = (typeof pattern === "string" && pattern.length > 0) ||
        (pattern && typeof pattern === "object" && typeof pattern.source === "string");
      if (!ok) throw argError("clearRoutes pattern must be a non-empty string or RegExp");
    }
  },
  createTaskSpace(args) {
    if (args.length < 1 || args.length > 2) throw argError("createTaskSpace takes a name and an optional profileId");
    if (typeof args[0] !== "string" || args[0].length === 0) throw argError("createTaskSpace name must be a non-empty string");
    if (args.length === 2 && typeof args[1] !== "string") throw argError("createTaskSpace profileId must be a string");
  },
  claimTaskSpace(args) {
    if (args.length < 1 || args.length > 2) throw argError("claimTaskSpace takes an id and an optional name");
    if (typeof args[0] !== "number" || !Number.isFinite(args[0])) throw argError("claimTaskSpace id must be a number");
    if (args.length === 2 && typeof args[1] !== "string") throw argError("claimTaskSpace name must be a string");
  },
  createTab(args) {
    if (args.length !== 1 || typeof args[0] !== "string") throw argError("createTab takes a url string");
  },
  snapshot(args) {
    if (args.length > 1) throw argError("snapshot takes at most one options object");
    if (args.length === 1 && (args[0] === null || typeof args[0] !== "object")) {
      throw argError("snapshot options must be an object");
    }
  },
  setAgentTaskState(args) {
    if (args.length !== 1 || typeof args[0] !== "string") throw argError("setAgentTaskState takes a string");
  },
  animationHighlightMouseToPosition(args) {
    if (args.length !== 2 || typeof args[0] !== "number" || typeof args[1] !== "number") {
      throw argError("animationHighlightMouseToPosition takes two numbers");
    }
  },
  setUserAgent(args) {
    if (args.length < 1 || args.length > 2 || typeof args[0] !== "string" || !args[0].trim()) {
      throw argError("setUserAgent takes a preset/user-agent string and optional options");
    }
    if (args.length === 2 && (!args[1] || typeof args[1] !== "object" || Array.isArray(args[1]))) {
      throw argError("setUserAgent options must be an object");
    }
  },
  getUserAgent(args) {
    if (args.length !== 0) throw argError("getUserAgent takes no arguments");
  },
  resetUserAgent(args) {
    if (args.length > 1) throw argError("resetUserAgent takes at most one options object");
    if (args.length === 1 && (!args[0] || typeof args[0] !== "object" || Array.isArray(args[0]))) {
      throw argError("resetUserAgent options must be an object");
    }
  },
};

export function createEgo({ call }) {
  let selectedSpaceId = null;

  const ego = {
    onCDPMessage: undefined,
    onSendCDPMessageError: undefined,
    useTaskSpace(id) {
      if (arguments.length !== 1 || typeof id !== "number" || !Number.isFinite(id)) {
        throw argError("useTaskSpace requires a numeric id");
      }
      selectedSpaceId = id;
      return id;
    },
    sendCDPMessage(message) {
      if (typeof message !== "string") throw argError("sendCDPMessage requires a string");
      call("sendCDPMessage", [message], selectedSpaceId, { fireAndForget: true });
      return undefined;
    },
  };

  for (const method of Object.keys(VALIDATORS)) {
    ego[method] = async (...args) => {
      VALIDATORS[method](args);
      const result = await call(method, args, selectedSpaceId);
      if (!result.ok) {
        if (method === "snapshot") {
          throw Object.assign(new Error(result.message), { error_code: result.code });
        }
        return { error: result.message, error_code: result.code };
      }
      return result.value;
    };
  }

  return {
    ego,
    setSpaceId(id) {
      selectedSpaceId = id;
    },
  };
}
