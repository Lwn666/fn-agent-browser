import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, lstat, mkdtemp, mkdir, readFile, readlink, rm } from "node:fs/promises";
import path from "node:path";
import { sanitizedEnv } from "../shared/env.mjs";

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

// fnOS package accounts may have no writable login home. Keep Crashpad
// and XDG state private to this profile, including on automatic relaunch.
async function browserEnv(profile) {
  const HOME = path.resolve(profile, ".browser-home");
  const env = {
    HOME,
    XDG_CONFIG_HOME: path.join(HOME, "config"),
    XDG_CACHE_HOME: path.join(HOME, "cache"),
    XDG_DATA_HOME: path.join(HOME, "data"),
    XDG_STATE_HOME: path.join(HOME, "state"),
    XDG_RUNTIME_DIR: path.join(HOME, "run"),
  };
  for (const dir of [profile, ...Object.values(env)]) {
    await mkdir(dir, { mode: 0o700 }).catch(error => {
      if (error.code !== "EEXIST") throw error;
    });
    const stat = await lstat(dir);
    if (!stat.isDirectory() || stat.uid !== process.getuid()) {
      throw new Error(`Unsafe browser directory: ${dir}`);
    }
    await chmod(dir, 0o700);
    await rm(await mkdtemp(path.join(dir, ".probe-")), { recursive: true });
  }
  return env;
}

export async function launchChromium({ binaryPath, userDataDir, extraArgs = [], sandbox = true }) {
  await mkdir(userDataDir, { recursive: true, mode: 0o700 });
  const privateEnv = await browserEnv(userDataDir);
  await clearStaleProfileState(userDataDir);
  const args = [
    "--headless=new",
    "--window-size=1280,800",
    // R2: keep screen/avail size in step with the window instead of Chrome's
    // default 800x600, so screen.width/outerWidth and screen.height/outerHeight
    // do not contradict each other.
    "--ozone-override-screen-size=1280,800",
    // CDP over a pipe (fds 3/4) instead of a TCP port: there is no DevTools
    // port for another local process to find and drive directly.
    "--remote-debugging-pipe",
    `--user-data-dir=${userDataDir}`,
    ...(sandbox ? [] : ["--no-sandbox"]),
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--no-first-run",
    "--no-default-browser-check",
    "--hide-scrollbars",
    "--mute-audio",
    "--site-per-process",
    "--lang=zh-CN",
    "--accept-lang=zh-CN,zh,en-US,en",
    // C1: keep the embedded browser from making background network requests
    // (component updates, sync, metrics, pings, domain reliability, default
    // apps) so the "no data leaves the NAS" statement in RELEASE/PRIVACY is true.
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-sync",
    "--disable-default-apps",
    "--no-pings",
    "--metrics-recording-only",
    "--disable-domain-reliability",
    "--disable-features=OptimizationHints,MediaRouter,Translate,InterestFeedContentSuggestions",
    ...extraArgs,
  ];
  const proc = spawn(binaryPath, args, {
    stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"],
    // Z6: without a UTF-8 locale Chromium names every non-ASCII download
    // "download"; the app user's environment usually has no LANG at all.
    // S-H1: never hand the fnOS open-platform token (or other credentials) to
    // the browser process.
    env: {
      ...sanitizedEnv(privateEnv),
      LANG: process.env.LANG || "C.UTF-8",
      LC_ALL: process.env.LC_ALL || "C.UTF-8",
    },
  });
  // A failed exec emits 'error', not 'exit'. Reject with the original
  // ENOENT/EACCES rather than letting the bridge's uncaught handler see it.
  await once(proc, "spawn");
  let stderr = "";
  proc.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk).slice(-4000);
  });
  const writeStream = proc.stdio[3];
  const readStream = proc.stdio[4];
  writeStream.on("error", () => {});
  readStream.on("error", () => {});

  // Wait for Chrome to answer one CDP command over the pipe before returning.
  const ready = await new Promise((resolve) => {
    let buffer = "";
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      readStream.removeListener("data", onData);
      resolve(ok);
    };
    const onData = (chunk) => {
      buffer += chunk.toString("utf8");
      const index = buffer.indexOf("\0");
      if (index >= 0) {
        const text = buffer.slice(0, index);
        try {
          const msg = JSON.parse(text);
          if (msg.id === 0) finish(true);
        } catch {
          // ignore garbage
        }
      }
    };
    readStream.on("data", onData);
    const timer = setTimeout(() => finish(false), 10000);
    const probe = () => {
      if (done) return;
      if (proc.exitCode !== null) return finish(false);
      try {
        writeStream.write(`${JSON.stringify({ id: 0, method: "Browser.getVersion" })}\0`);
      } catch {
        // retry on the next tick
      }
    };
    probe();
    const retry = setInterval(() => {
      if (done) {
        clearInterval(retry);
        return;
      }
      if (proc.exitCode !== null) {
        clearInterval(retry);
        finish(false);
        return;
      }
      if (buffer.length === 0) probe();
    }, 200);
    retry.unref?.();
    readStream.once("close", () => finish(false));
  });
  if (!ready) {
    try {
      proc.kill("SIGKILL");
    } catch {
      // already gone
    }
    if (sandbox && /No usable sandbox|Failed to move to new namespace|Running as root without --no-sandbox|Failed to unshare.*[Nn]amespace/i.test(stderr)
        && process.env.FNAB_REQUIRE_CHROME_SANDBOX !== "1") {
      process.stderr.write("[chrome] OS sandbox unavailable, continuing without Chrome sandbox\n");
      return launchChromium({ binaryPath, userDataDir, extraArgs, sandbox: false });
    }
    throw new Error(`Chromium did not start (exit=${proc.exitCode})\n${stderr}`);
  }

  let closed = false;
  return {
    proc,
    readStream,
    writeStream,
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
