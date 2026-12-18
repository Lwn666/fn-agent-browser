#!/usr/bin/env node
import { spawn } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const runnerDir = path.join(root, "vendor", "ego-lite", "package", "ego-browser");
const runner = path.join(runnerDir, "scripts", "run-real-browser-e2e.mjs");
const home = path.join(root, ".dev", "fnb-home");

function parseArgs(argv) {
  let only = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--only" && i + 1 < argv.length) {
      only = argv[++i];
    } else {
      throw new Error(`Unknown argument: ${argv[i]}`);
    }
  }
  return { only };
}

async function stopBridge() {
  try {
    const pid = Number((await readFile(path.join(home, "bridge.pid"), "utf8")).trim());
    if (pid > 0) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // not running
      }
    }
  } catch {
    // no pid file
  }
}

const { only } = parseArgs(process.argv.slice(2));
await mkdir(home, { recursive: true, mode: 0o700 });
await stopBridge();

const env = {
  ...process.env,
  PATH: `${path.dirname(process.execPath)}:${process.env.PATH || ""}`,
  EGO_BROWSER_REAL_E2E_CLI: path.join(root, "bin", "fn-agent-browser"),
  EGO_BROWSER_REAL_E2E_FORCE: "1",
  FNAB_HOME: home,
  FNAB_ALLOW_LOOPBACK: "1",
};
if (only) env.EGO_BROWSER_REAL_E2E_ONLY = only;

const child = spawn(process.execPath, [runner], { cwd: runnerDir, env, stdio: "inherit" });
const code = await new Promise((resolve) => child.on("close", resolve));
await stopBridge();
process.exit(code ?? 1);
