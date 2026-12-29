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
// C-9: output written after a round finished used to vanish silently. Keep a
// bounded preview plus a dropped-byte count and report it at the next round.
const LATE_OUTPUT_LIMIT = 64 * 1024;
let lateOutput = "";
let lateBytes = 0;
let lateDropped = 0;

function sendFrame(obj) {
  return controlWrite(`${JSON.stringify(obj)}\n`);
}

function captureLateOutput(text) {
  lateBytes += Buffer.byteLength(text, "utf8");
  if (lateOutput.length < LATE_OUTPUT_LIMIT) {
    const room = LATE_OUTPUT_LIMIT - lateOutput.length;
    const piece = text.length > room ? text.slice(0, room) : text;
    lateOutput += piece;
    if (piece.length < text.length) lateDropped += Buffer.byteLength(text.slice(piece.length), "utf8");
  } else {
    lateDropped += Buffer.byteLength(text, "utf8");
  }
}

const MAX_ROUND_OUTPUT = 64 * 1024 * 1024;
let roundOutputBytes = 0;
let roundOutputWarned = false;
function emitRoundOutput(id, stream, text) {
  const bytes = Buffer.byteLength(text, "utf8");
  if (roundOutputBytes + bytes > MAX_ROUND_OUTPUT) {
    if (!roundOutputWarned) {
      roundOutputWarned = true;
      sendFrame({ type: "out", id, stream: "stderr", chunk: "[fn-agent-browser] 单轮输出超过 64MB 上限，后续输出已丢弃\n" });
    }
    return false;
  }
  roundOutputBytes += bytes;
  let ok = true;
  for (let i = 0; i < text.length; i += OUT_CHUNK) {
    ok = sendFrame({ type: "out", id, stream, chunk: text.slice(i, i + OUT_CHUNK) });
  }
  return ok;
}

function routeScriptWrite(stream, chunk, encoding, callback) {
  let text;
  if (typeof chunk === "string") text = chunk;
  else if (Buffer.isBuffer(chunk)) text = chunk.toString(typeof encoding === "string" ? encoding : "utf8");
  else text = String(chunk);
  let ok = true;
  if (text) {
    if (activeRoundId !== null) {
      ok = emitRoundOutput(activeRoundId, stream, text);
    } else {
      captureLateOutput(text);
      // No active round to write to: report false rather than pretending the
      // bytes entered the protocol stream.
      ok = false;
    }
  }
  if (typeof encoding === "function") encoding();
  else if (typeof callback === "function") callback();
  return ok;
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
      sendFrame({ type: "egoCall", round: activeRoundId, callId, method, args, spaceId });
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
    sendFrame({ type: "egoCall", round: activeRoundId, callId, method, args, spaceId });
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
  globalThis.FNAB_UPLOAD_PATH = files?.upload ?? null;
  let releaseUpload = false;
  globalThis.FNAB_RELEASE_UPLOAD = () => { releaseUpload = true; };
  globalThis.FNAB_ALLOW_UPLOADS = !!(files && files.allowUploads);
  globalThis.FNAB_ALLOW_DOWNLOADS = !!(files && files.allowDownloads);
  globalThis.FNAB_DOWNLOAD_DIR = files && typeof files.downloadDir === "string" ? files.downloadDir : null;
  activeRoundId = id;
  roundOutputBytes = 0;
  roundOutputWarned = false;
  if (lateBytes > 0 || lateDropped > 0) {
    sendFrame({
      type: "out",
      id,
      stream: "stderr",
      chunk: `[fn-agent-browser] 上一轮结束后收到迟到输出 ${lateBytes} 字节（最多保留 64KB${lateDropped > 0 ? `，已丢弃 ${lateDropped} 字节` : ""}）：\n${lateOutput}\n`,
    });
    lateOutput = "";
    lateBytes = 0;
    lateDropped = 0;
  }
  const writer = (stream) => ({
    write(chunk) {
      const text = String(chunk);
      return emitRoundOutput(id, stream, text) !== false;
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
  sendFrame({ type: "done", id, code, ...(releaseUpload ? { releaseUpload } : {}), ...(failure ? { failure } : {}) });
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
