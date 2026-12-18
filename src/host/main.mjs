import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createJsonLineReader, writeJsonLine } from "../shared/ndjson.mjs";
import { createEgo } from "./ego.mjs";

let nextCallId = 0;
const pending = new Map();
const sdkCache = new Map();
let roundChain = Promise.resolve();

const { ego, setSpaceId } = createEgo({ call });
globalThis.ego = ego;

function call(method, args, spaceId, opts = {}) {
  return new Promise((resolve) => {
    const callId = opts.fireAndForget ? null : ++nextCallId;
    if (callId !== null) pending.set(callId, resolve);
    writeJsonLine(process.stdout, { type: "egoCall", callId, method, args, spaceId });
  });
}

const defaultSdkPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../vendor/ego-sdk/index.js",
);

function loadSdk(requested) {
  const sdkPath = requested || defaultSdkPath;
  if (!sdkCache.has(sdkPath)) sdkCache.set(sdkPath, import(pathToFileURL(sdkPath).href));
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

const OUT_CHUNK = 64 * 1024;

async function runRound({ id, sdkPath, script, caller }) {
  setSpaceId(null);
  globalThis.FNAB_SCREENSHOT_BASE64_DEFAULT = !!(caller && caller.kind === "remote");
  const writer = (stream) => ({
    write(chunk) {
      const text = String(chunk);
      for (let i = 0; i < text.length; i += OUT_CHUNK) {
        writeJsonLine(process.stdout, { type: "out", id, stream, chunk: text.slice(i, i + OUT_CHUNK) });
      }
    },
  });
  const stdout = writer("stdout");
  const stderr = writer("stderr");
  let code = 0;
  try {
    const mod = await loadSdk(sdkPath);
    const result = await mod.runMain({ argv: [], stdinText: script, stdout, stderr });
    if (typeof result === "number" && result !== 0) code = result;
  } catch (error) {
    code = 1;
    writeJsonLine(process.stdout, {
      type: "out",
      id,
      stream: "stderr",
      chunk: `${(error && error.stack) || String(error)}\n`,
    });
  } finally {
    setSpaceId(null);
    globalThis.FNAB_SCREENSHOT_BASE64_DEFAULT = false;
  }
  writeJsonLine(process.stdout, { type: "done", id, code });
}

createJsonLineReader(process.stdin, (msg) => {
  switch (msg.type) {
    case "round":
      roundChain = roundChain.then(() => runRound(msg)).catch((error) => {
        writeJsonLine(process.stdout, {
          type: "out",
          id: msg.id,
          stream: "stderr",
          chunk: `${(error && error.stack) || String(error)}\n`,
        });
        writeJsonLine(process.stdout, { type: "done", id: msg.id, code: 1 });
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
