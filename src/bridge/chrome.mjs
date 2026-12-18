import { spawn } from "node:child_process";
import { mkdir, readFile, readlink, rm } from "node:fs/promises";
import path from "node:path";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function ownsProfile(pid, userDataDir) {
  try {
    const cmdline = await readFile(`/proc/${pid}/cmdline`, "utf8");
    return cmdline.includes(userDataDir);
  } catch {
    return false;
  }
}

export async function clearStaleProfileState(userDataDir) {
  await rm(path.join(userDataDir, "DevToolsActivePort"), { force: true });
  const lockPath = path.join(userDataDir, "SingletonLock");
  try {
    const target = await readlink(lockPath);
    const pid = Number(target.slice(target.lastIndexOf("-") + 1));
    if (Number.isInteger(pid) && pid > 0 && (await ownsProfile(pid, userDataDir))) {
      try {
        process.kill(pid, "SIGTERM");
        const until = Date.now() + 2000;
        while (Date.now() < until) {
          try {
            process.kill(pid, 0);
            await sleep(50);
          } catch {
            break;
          }
        }
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // already gone
        }
      } catch {
        // lock holder is gone
      }
    }
  } catch {
    // no lock
  }
  await rm(lockPath, { force: true });
  await rm(path.join(userDataDir, "SingletonCookie"), { force: true });
  await rm(path.join(userDataDir, "SingletonSocket"), { force: true });
}

export async function launchChromium({ binaryPath, userDataDir, extraArgs = [] }) {
  await mkdir(userDataDir, { recursive: true });
  await clearStaleProfileState(userDataDir);
  const args = [
    "--headless=new",
    "--window-size=1280,800",
    "--remote-debugging-port=0",
    `--user-data-dir=${userDataDir}`,
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--no-first-run",
    "--no-default-browser-check",
    "--hide-scrollbars",
    "--mute-audio",
    "--site-per-process",
    "--lang=zh-CN",
    "--accept-lang=zh-CN,zh,en-US,en",
    "--disable-blink-features=AutomationControlled",
    ...extraArgs,
  ];
  const proc = spawn(binaryPath, args, { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  proc.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk).slice(-4000);
  });

  const portFile = path.join(userDataDir, "DevToolsActivePort");
  let wsUrl = null;
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) break;
    try {
      const text = await readFile(portFile, "utf8");
      const lines = text
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
      if (lines.length >= 2) {
        wsUrl = `ws://127.0.0.1:${lines[0]}${lines[1]}`;
        break;
      }
    } catch {
      // not written yet
    }
    await sleep(50);
  }
  if (!wsUrl) {
    try {
      proc.kill("SIGKILL");
    } catch {
      // already gone
    }
    throw new Error(`Chromium did not start (exit=${proc.exitCode})\n${stderr}`);
  }

  let closed = false;
  return {
    wsUrl,
    proc,
    async close() {
      if (closed) return;
      closed = true;
      if (proc.exitCode === null) {
        proc.kill("SIGTERM");
        const until = Date.now() + 2000;
        while (proc.exitCode === null && Date.now() < until) await sleep(50);
        if (proc.exitCode === null) proc.kill("SIGKILL");
      }
    },
  };
}
