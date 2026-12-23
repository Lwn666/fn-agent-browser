import { spawn } from "node:child_process";
import { createJsonLineReader, writeJsonLine } from "../shared/ndjson.mjs";
import { sanitizedEnv } from "../shared/env.mjs";

export function createHostLink({ hostScript, onMessage, onExit, env, nodeArgs = [], command = process.execPath }) {
  let proc = null;

  function ensure() {
    if (proc && proc.exitCode === null && !proc.killed) return proc;
    const child = spawn(command, [...nodeArgs, hostScript], {
      stdio: ["pipe", "pipe", "pipe"],
      env: sanitizedEnv(env || {}),
    });
    proc = child;
    // C-1: frames from an old child that was killed/replaced must never reach
    // the current round or spawn a host again.
    createJsonLineReader(
      child.stdout,
      (msg) => {
        if (proc !== child) return;
        onMessage(msg);
      },
      (info) => {
        if (info && info.overflow) process.stderr.write(`host output overflow: ${info.message}\n`);
      },
    );
    child.stderr.on("data", (chunk) => {
      if (proc !== child) return;
      process.stderr.write(chunk);
    });
    // M2: exit and error share one deduplicated handler, and an old child that
    // exits after a newer one was spawned must not tear down the new host's
    // rounds (proc !== child).
    let finished = false;
    const handleGone = (code, signal) => {
      if (finished) return;
      finished = true;
      if (proc !== child) return;
      proc = null;
      if (onExit) onExit(code, signal);
    };
    child.on("exit", (code, signal) => handleGone(code, signal));
    child.on("error", (error) => {
      process.stderr.write(`host spawn error: ${error.message}\n`);
      handleGone(null, null);
    });
    child.stdin.on("error", () => {});
    child.stdout.on("error", () => {});
    return child;
  }

  return {
    send(msg) {
      const child = ensure();
      writeJsonLine(child.stdin, msg);
      return true;
    },
    kill() {
      const child = proc;
      proc = null;
      if (!child) return;
      try {
        child.stdout?.removeAllListeners("data");
        child.stdout?.destroy();
        child.stderr?.removeAllListeners("data");
        child.stderr?.destroy();
        child.stdin?.end();
      } catch {
        // already closed
      }
      if (child.exitCode === null && !child.killed) {
        try {
          child.kill("SIGTERM");
        } catch {
          // already gone
        }
        // C-1: a host that ignores SIGTERM (or is blocked in native code) must
        // still die; escalate after a short grace period.
        const timer = setTimeout(() => {
          if (child.exitCode === null) {
            try {
              child.kill("SIGKILL");
            } catch {
              // already gone
            }
          }
        }, 1000);
        timer.unref?.();
      }
    },
    // C-3: let the bridge apply backpressure to a host that produces output
    // faster than the client socket can consume it.
    pause() {
      try {
        proc?.stdout?.pause();
      } catch {
        // stream already closed
      }
    },
    resume() {
      try {
        proc?.stdout?.resume();
      } catch {
        // stream already closed
      }
    },
    get pid() {
      return proc ? proc.pid : null;
    },
  };
}
