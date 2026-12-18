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

async function runRound({ id, sdkPath, script }) {
  setSpaceId(null);
  const writer = (stream) => ({
    write(chunk) {
      writeJsonLine(process.stdout, { type: "out", id, stream, chunk: String(chunk) });
    },
  });
  const stdout = writer("stdout");
  const stderr = writer("stderr");
  let code = 0;
  try {
    const mod = await loadSdk(sdkPath);
    await mod.runMain({ argv: [], stdinText: script, stdout, stderr });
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
