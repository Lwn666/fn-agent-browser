import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createJsonLineReader, writeJsonLine } from "../shared/ndjson.mjs";
import { socketPath } from "../shared/paths.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const defaultSdkPath = path.join(root, "vendor/ego-sdk/index.js");
const bridgeMain = path.resolve(here, "../bridge/main.mjs");

const USAGE = `fn-agent-browser — drive a headless browser on fnOS from an agent

Usage:
  fn-agent-browser nodejs [--sdk-path <bundle>]   run the script on stdin
  fn-agent-browser skill [--sdk-path <bundle>]    print the usage guide
  fn-agent-browser help                           show this text
`;

function connectOnce() {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath());
    socket.once("connect", () => resolve(socket));
    socket.once("error", reject);
  });
}

async function ensureBridge() {
  try {
    return await connectOnce();
  } catch {
    // not running yet
  }
  if (process.env.FNAB_NO_AUTOSTART === "1") {
    throw new Error(`bridge is not running at ${socketPath()}; start the fn-agent-browser app first`);
  }
  const child = spawn(process.execPath, [bridgeMain], {
    detached: true,
    stdio: "ignore",
    env: process.env,
  });
  child.unref();
  for (let i = 0; i < 100; i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    try {
      return await connectOnce();
    } catch {
      // keep waiting
    }
  }
  throw new Error(`bridge did not start at ${socketPath()}`);
}

async function readStdin() {
  let text = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

function parseSdkPathArgs(args) {
  let sdkPath = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--sdk-path" && i + 1 < args.length) {
      sdkPath = path.resolve(args[++i]);
    } else {
      return { error: true };
    }
  }
  return { error: false, sdkPath: sdkPath || defaultSdkPath };
}

async function runNodejs(args) {
  const parsed = parseSdkPathArgs(args);
  if (parsed.error) {
    process.stderr.write(USAGE);
    return 2;
  }
  const script = await readStdin();
  let socket;
  try {
    socket = await ensureBridge();
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 1;
  }
  return await new Promise((resolve) => {
    createJsonLineReader(socket, (msg) => {
      if (msg.type === "out") {
        (msg.stream === "stderr" ? process.stderr : process.stdout).write(msg.chunk);
      } else if (msg.type === "done") {
        socket.end();
        resolve(msg.code);
      } else if (msg.type === "fatal") {
        process.stderr.write(`${msg.message}\n`);
        socket.end();
        resolve(1);
      }
    });
    socket.on("close", () => resolve(1));
    writeJsonLine(socket, { type: "run", sdkPath: parsed.sdkPath, script });
  });
}

async function runSkill(args) {
  const parsed = parseSdkPathArgs(args);
  if (parsed.error) {
    process.stderr.write(USAGE);
    return 2;
  }
  const dir = path.dirname(parsed.sdkPath);
  const guideDir = path.join(dir, "ego-browser");
  const guide = path.join(guideDir, "SKILL.md");
  if (parsed.sdkPath !== defaultSdkPath) {
    process.stdout.write(`[ego-browser:skill] source=sdk-path dir=${guideDir}\n`);
  }
  try {
    process.stdout.write(await readFile(guide, "utf8"));
    return 0;
  } catch {
    process.stderr.write(`usage guide not found: ${guide}\n`);
    return 1;
  }
}

export async function main(argv) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "help" || cmd === "-h" || cmd === "--help") {
    process.stdout.write(USAGE);
    return 0;
  }
  if (cmd === "skill") return runSkill(rest);
  if (cmd === "nodejs") return runNodejs(rest);
  process.stderr.write(`Unknown command: ${cmd}\n${USAGE}`);
  return 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
