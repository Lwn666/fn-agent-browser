import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { sanitizedEnv } from "../shared/env.mjs";

/**
 * Run the MCP server (fnab-mcp.mjs) as a managed child of the bridge.
 *
 * The server itself is a standalone single file (repo root) so the same code
 * serves stdio clients and the packaged HTTP endpoint. The bridge owns its
 * lifecycle: it starts it when the admin enables MCP in 设置 → 安全, restarts it
 * when the port/host/sensitive switch changes, and stops it on shutdown.
 */
export function createMcpSupervisor({ scriptPath, bridgePort = 18770, logFile = "" }) {
  let child = null;
  let current = null;
  let stopping = false;
  let stopPromise = Promise.resolve();

  function stop() {
    stopping = true;
    const proc = child;
    child = null;
    current = null;
    if (proc && proc.exitCode === null) {
      // R4: wait for the old process to really exit so its port is free before
      // a restart spawns the new server (otherwise listen gets EADDRINUSE).
      stopPromise = new Promise((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(killTimer);
          clearTimeout(giveUpTimer);
          resolve();
        };
        proc.once("exit", finish);
        const killTimer = setTimeout(() => {
          try { if (proc.exitCode === null) proc.kill("SIGKILL"); } catch { /* ignore */ }
        }, 1200);
        killTimer.unref?.();
        const giveUpTimer = setTimeout(finish, 2500);
        giveUpTimer.unref?.();
        try { proc.kill("SIGTERM"); } catch { finish(); }
      });
    }
    return stopPromise;
  }

  async function start(config) {
    await stop();
    stopping = false;
    if (!config || !config.enabled) return null;
    if (!existsSync(scriptPath)) {
      process.stderr.write(`[mcp] server file missing: ${scriptPath}\n`);
      return null;
    }
    const args = [
      scriptPath,
      "--http",
      "--host", config.lan ? "0.0.0.0" : "127.0.0.1",
      "--port", String(config.port || 18771),
      "--remote", `127.0.0.1:${bridgePort}`,
    ];
    if (config.sensitive) args.push("--allow-sensitive");
    // R4/S-H1: do not hand the fnOS open-platform token or any credential to
    // the MCP child.
    const childEnv = sanitizedEnv({ FNAB_MCP_SENSITIVE: config.sensitive ? "1" : "0", FNAB_MCP_PARENT_PID: String(process.pid) });
    const proc = spawn(process.execPath, args, {
      stdio: ["ignore", "ignore", "pipe"],
      env: childEnv,
      // Z12: if the bridge dies abnormally (crash / SIGKILL) the MCP child must
      // not keep the port as an orphan serving stale code.
      detached: false,
    });
    // Best-effort watchdog on our own pid: the child polls it and exits when
    // the parent disappears (Linux has no parent-death signal by default here).
    proc.on("spawn", () => {
      try {
        proc.stdin?.end?.();
      } catch {
        // ignore
      }
    });
    proc.stderr.on("data", (chunk) => {
      const text = String(chunk);
      process.stderr.write(`[mcp] ${text}`);
      if (logFile) {
        try {
          // Append to the app log so the admin can see MCP start/stop lines.
          import("node:fs").then(({ appendFileSync }) => appendFileSync(logFile, `[mcp] ${text}`)).catch(() => {});
        } catch {
          // logging must never break the supervisor
        }
      }
    });
    proc.on("exit", (code, signal) => {
      // C-8: only report an unexpected exit if this is still the current
      // generation. A child from an earlier stop()/start() must not clear or
      // log against the new process.
      const wasCurrent = child === proc;
      if (wasCurrent) child = null;
      if (wasCurrent && !stopping) process.stderr.write(`[mcp] server exited (code=${code}, signal=${signal})\n`);
    });
    child = proc;
    current = { ...config };
    return proc;
  }

  let startChain = Promise.resolve();
  function serializedStart(config) {
    const next = startChain.then(() => start(config));
    startChain = next.catch(() => {});
    return next;
  }

  return {
    start: serializedStart,
    stop,
    get running() {
      return !!(child && child.exitCode === null);
    },
    get config() {
      return current ? { ...current } : null;
    },
    get pid() {
      return child ? child.pid : null;
    },
  };
}
