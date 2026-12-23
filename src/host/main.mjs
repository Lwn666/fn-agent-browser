import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createJsonLineReader, writeJsonLine } from "../shared/ndjson.mjs";
import { createEgo } from "./ego.mjs";

let nextCallId = 0;
const pending = new Map();
const sdkCache = new Map();
let roundChain = Promise.resolve();

// The host's stdout is the NDJSON control channel. Scripts that write to
// process.stdout / process.stderr directly must not corrupt it (or stall the
// round with a half line): capture the real write first, send protocol frames
// through it, then route process.std* writes into the active round's output.
// Files created by the host (screenshots) are private to the app user.
try {
  process.umask(0o077);
} catch {
  // ignore
}

const controlWrite = process.stdout.write.bind(process.stdout);
let activeRoundId = null;

function sendFrame(obj) {
  controlWrite(`${JSON.stringify(obj)}\n`);
}

function routeScriptWrite(stream, chunk, encoding, callback) {
  let text;
  if (typeof chunk === "string") text = chunk;
  else if (Buffer.isBuffer(chunk)) text = chunk.toString(typeof encoding === "string" ? encoding : "utf8");
  else text = String(chunk);
  if (activeRoundId !== null && text) {
    for (let i = 0; i < text.length; i += OUT_CHUNK) {
      sendFrame({ type: "out", id: activeRoundId, stream, chunk: text.slice(i, i + OUT_CHUNK) });
    }
  }
  if (typeof encoding === "function") encoding();
  else if (typeof callback === "function") callback();
  return true;
}

const OUT_CHUNK = 64 * 1024;

process.stdout.write = (chunk, encoding, callback) => routeScriptWrite("stdout", chunk, encoding, callback);
process.stderr.write = (chunk, encoding, callback) => routeScriptWrite("stderr", chunk, encoding, callback);

const { ego, setSpaceId } = createEgo({ call });
globalThis.ego = ego;

const DEFAULT_EGO_CALL_TIMEOUT_MS = 120000;
function egoCallTimeoutMs() {
  const raw = process.env.FNAB_EGO_CALL_TIMEOUT_MS;
  if (raw === undefined || raw === "") return DEFAULT_EGO_CALL_TIMEOUT_MS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_EGO_CALL_TIMEOUT_MS;
}

function call(method, args, spaceId, opts = {}) {
  return new Promise((resolve) => {
    const callId = opts.fireAndForget ? null : ++nextCallId;
    if (callId === null) {
      sendFrame({ type: "egoCall", callId, method, args, spaceId });
      return;
    }
    let timer = null;
    const settle = (result) => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (pending.get(callId) === settle) pending.delete(callId);
      resolve(result);
    };
    pending.set(callId, settle);
    const limit = egoCallTimeoutMs();
    if (limit > 0) {
      // D1: do not let a wedged bridge hang the host script forever.
      timer = setTimeout(() => {
        settle({ ok: false, message: `bridge call ${method} timed out after ${limit}ms`, code: "EGO_OPERATION_FAILED" });
      }, limit);
      timer.unref?.();
    }
    sendFrame({ type: "egoCall", callId, method, args, spaceId });
  });
}

const defaultSdkPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../vendor/ego-sdk/index.js",
);

const SDK_CACHE_LIMIT = 8;
function loadSdk(requested) {
  const sdkPath = requested || defaultSdkPath;
  if (!sdkCache.has(sdkPath)) {
    // S-L2: bounded cache — a long-lived host / repl must not retain every
    // import attempt forever.
    if (sdkCache.size >= SDK_CACHE_LIMIT) {
      sdkCache.delete(sdkCache.keys().next().value);
    }
    const loaded = import(pathToFileURL(sdkPath).href);
    sdkCache.set(sdkPath, loaded);
    loaded.catch(() => { if (sdkCache.get(sdkPath) === loaded) sdkCache.delete(sdkPath); });
  }
  return sdkCache.get(sdkPath);
}

if (process.env.FNAB_SHOTS_DIR) {
  globalThis.EGO_BROWSER_OUTPUT_DIR = process.env.FNAB_SHOTS_DIR;
}

// Stream console/cliLog output as the script produces it (patch 004) unless
// explicitly disabled. FNAB_STREAM_OUTPUT=0 restores round-end buffering.
if (process.env.FNAB_STREAM_OUTPUT === undefined) {
  process.env.FNAB_STREAM_OUTPUT = "1";
}

async function runRound({ id, sdkPath, script, caller, files }) {
  setSpaceId(null);
  globalThis.FNAB_SCREENSHOT_BASE64_DEFAULT = !!(caller && caller.kind === "remote");
  // G8: admin-controlled upload/download switch, read fresh on every round.
  globalThis.FNAB_ALLOW_UPLOADS = !!(files && files.allowUploads);
  globalThis.FNAB_ALLOW_DOWNLOADS = !!(files && files.allowDownloads);
  globalThis.FNAB_DOWNLOAD_DIR = files && typeof files.downloadDir === "string" ? files.downloadDir : null;
  activeRoundId = id;
  const writer = (stream) => ({
    write(chunk) {
      const text = String(chunk);
      for (let i = 0; i < text.length; i += OUT_CHUNK) {
        sendFrame({ type: "out", id, stream, chunk: text.slice(i, i + OUT_CHUNK) });
      }
    },
  });
  const stdout = writer("stdout");
  const stderr = writer("stderr");
  let code = 0;
  let failure = null;
  try {
    const mod = await loadSdk(sdkPath);
    const result = await mod.runMain({ argv: [], stdinText: script, stdout, stderr });
    if (typeof result === "number" && result !== 0) code = result;
  } catch (error) {
    code = 1;
    failure = {
      message: String((error && error.message) || error),
      errorCode: (error && (error.error_code || error.code)) || null,
    };
    sendFrame({
      type: "out",
      id,
      stream: "stderr",
      chunk: `${(error && error.stack) || String(error)}\n`,
    });
  } finally {
    setSpaceId(null);
    globalThis.FNAB_SCREENSHOT_BASE64_DEFAULT = false;
  }
  // `failure` lets --json callers branch on the error code without parsing stderr.
  sendFrame({ type: "done", id, code, ...(failure ? { failure } : {}) });
  activeRoundId = null;
}

createJsonLineReader(process.stdin, (msg) => {
  switch (msg.type) {
    case "round":
      roundChain = roundChain.then(() => runRound(msg)).catch((error) => {
        sendFrame({
          type: "out",
          id: msg.id,
          stream: "stderr",
          chunk: `${(error && error.stack) || String(error)}\n`,
        });
        sendFrame({ type: "done", id: msg.id, code: 1 });
      });
      break;
    case "egoResult": {
      const resolve = pending.get(msg.callId);
      if (resolve) {
        pending.delete(msg.callId);
        resolve(msg);
      }
      break;
    }
    case "cdpEvent":
      setImmediate(() => {
        const fn = ego.onCDPMessage;
        if (typeof fn === "function") fn(msg.message);
      });
      break;
    case "cdpSendError":
      setImmediate(() => {
        const fn = ego.onSendCDPMessageError;
        if (typeof fn === "function") fn(msg.message, msg.code);
      });
      break;
    default:
      break;
  }
});
