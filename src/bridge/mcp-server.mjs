import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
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
  let generation = 0;
  let stopPromise = Promise.resolve();

  function stop() {
    generation++; // invalidate even a start queued before it has spawned
    return stopChild();
  }

  function stopChild() {
    const proc = child;
    child = null;
    current = null;
    if (proc?.pid && proc.exitCode === null && proc.signalCode === null) {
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

  async function start(config, requested) {
    if (requested !== generation) return null;
    await stopChild();
    if (requested !== generation || !config?.enabled) return null;
    if (!existsSync(scriptPath)) throw new Error(`server file missing: ${scriptPath}`);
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
      stdio: ["ignore", "ignore", "pipe", "ipc"],
      env: childEnv,
      // Z12: if the bridge dies abnormally (crash / SIGKILL) the MCP child must
      // not keep the port as an orphan serving stale code.
      detached: false,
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
      if (wasCurrent) {
        child = null;
        current = null;
        process.stderr.write(`[mcp] server exited (code=${code}, signal=${signal})\n`);
      }
    });
    child = proc;
    // A spawn event does not mean listen() succeeded. Only this child's
    // readiness message can confirm the port belongs to the new server.
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => finish(new Error("MCP listen timed out")), 10000);
        const onExit = (code, signal) => finish(new Error(`MCP exited before listening (${signal || code})`));
        const onMessage = (msg) => {
          if (msg?.type === "listening") finish();
          if (msg?.type === "listenError") finish(new Error(msg.message));
        };
        function finish(error) {
          clearTimeout(timer);
          proc.off("message", onMessage);
          proc.off("exit", onExit);
          proc.off("error", finish);
          if (error) reject(error);
          else resolve();
        }
        proc.on("message", onMessage);
        proc.once("error", finish);
        proc.once("exit", onExit);
      });
    } catch (error) {
      if (requested !== generation) return null;
      if (child === proc) await stopChild();
      throw error;
    }
    if (requested !== generation || child !== proc) return null;
    current = { ...config };
    return proc;
  }

  let startChain = Promise.resolve();
  function serializedStart(config) {
    const requested = generation;
    const next = startChain.then(() => start(config, requested));
    startChain = next.catch(() => {});
    return next;
  }

  return {
    start: serializedStart,
    stop,
    get running() {
      return !!(current && child && child.exitCode === null);
    },
    get config() {
      return current ? { ...current } : null;
    },
    get pid() {
      return child ? child.pid : null;
    },
  };
}
