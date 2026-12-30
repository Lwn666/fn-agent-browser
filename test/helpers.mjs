import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const SDK_PATH = path.join(root, "vendor/ego-sdk/index.js");
export const BIN_PATH = path.join(root, "bin/fn-agent-browser");
export const CHROMIUM_BIN = path.join(root, "vendor/chromium/chrome");

export async function makeHome() {
  return mkdtemp(path.join(os.tmpdir(), "fnb-home-"));
}

export function runCli(args, { input = "", env = {}, timeoutMs = 60000 } = {}) {
  return new Promise((resolve) => {
    const childEnv = {
      ...process.env,
      FNAB_ALLOW_LOOPBACK: "1",
      PATH: `${path.dirname(process.execPath)}:${process.env.PATH || ""}`,
      ...env,
    };
    // Avoid Node 22's experimental NODE_USE_ENV_PROXY stderr warning polluting
    // local CLI --json stderr assertions when inherited from the host shell.
    if (!Object.hasOwn(env, "NODE_USE_ENV_PROXY")) delete childEnv.NODE_USE_ENV_PROXY;
    const child = spawn(BIN_PATH, args, { env: childEnv });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
    child.stdin.end(input);
  });
}

export async function stopBridge(home) {
  try {
    const pid = Number((await readFile(path.join(home, "bridge.pid"), "utf8")).trim());
    if (pid > 0) process.kill(pid, "SIGTERM");
    const started = Date.now();
    while (Date.now() - started < 5000) {
      try {
        process.kill(pid, 0);
        await new Promise((r) => setTimeout(r, 50));
      } catch {
        break;
      }
    }
  } catch {
    // no bridge running for this home
  }
  // Chrome can still be flushing its profile dir right as the bridge exits;
  // retry the removal instead of failing the test with ENOTEMPTY.
  await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}
